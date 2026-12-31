#!/usr/bin/env python3
"""DORA Streamable HTTP gateway for RSPi.

Endpoints (default port 28800):
  POST/GET /analysis/mcp    (41 tools: raster/vector analysis, routing, loops)
  POST/GET /calculate/mcp   (15 tools: area, volume, distance, arithmetic, logistics)
  POST/GET /perception/mcp  (31 tools: GPU segmentation/change-detection models)
  POST/GET /vis/mcp         (11 tools: overlays, maps, visualization)
  POST/GET /model/mcp       ( 2 tools: evidence extraction & report summary)
  POST/GET /poi/mcp         ( 8 tools: POI search, filter, projection)
  POST/GET /review/mcp      ( 7 tools: shift/cloud probes, alignment, evidence, SAMPolyBuild, VLM, rescue priority)
  GET      /health          (server & tool count summary)
  POST     /files/upload    (optional remote file upload for multi-machine clients)
  GET      /files/{file_id} (optional remote file download)
"""

import argparse
from contextlib import AsyncExitStack, asynccontextmanager
import hashlib
import hmac
import importlib
import json
import os
from pathlib import Path
import re
import sys
from threading import Lock
from typing import Any, Dict, Optional
from uuid import uuid4


REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))


def _preconfigure_env(temp_dir: Path, gpu: Optional[str]) -> None:
    os.environ["DORA_WORK_DIR"] = str(temp_dir)
    os.environ.setdefault("MPLBACKEND", "Agg")
    os.environ.setdefault("NO_ALBUMENTATIONS_UPDATE", "1")
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    os.environ.setdefault("FASTMCP_SHOW_SERVER_BANNER", "false")
    os.environ.setdefault("FASTMCP_CHECK_FOR_UPDATES", "off")
    if gpu is not None:
        os.environ["CUDA_VISIBLE_DEVICES"] = gpu

    temp_dir.mkdir(parents=True, exist_ok=True)


def _build_review_mcp(temp_dir: Path, vlm_config_path: Optional[Path]) -> Any:
    from dora.access import expose
    from fastmcp import FastMCP
    import numpy as np
    from PIL import Image

    from dora.review.quality_probe import (
        probe_cloud_occlusion as _probe_cloud_occlusion,
        probe_global_shift as _probe_global_shift,
    )
    from dora.review.registration import RegistrationPair
    from dora.review.rescue_priority import (
        compute_road_accessibility,
        format_rescue_briefing,
    )
    from dora.review.sampolybuild import extract_buildings
    from dora.review.vlm_verifier import inspect_building_vlm, render_building_quad
    from dora.tools._types import DictAnyAny, OptDictStrAny, OptListInt

    review_mcp = FastMCP("DoraReview")
    vlm_lock = Lock()
    default_vlm_cfg = vlm_config_path

    def _load_rgb(path_or_url: str) -> np.ndarray:
        local = Path(path_or_url)
        with Image.open(local) as im:
            return np.asarray(im.convert("RGB"))

    @expose(review_mcp, name="review.probe_global_shift")
    def probe_global_shift_tool(
        pre_image_path: str,
        post_image_path: str,
        max_shift: int = 24,
    ) -> Dict[str, Any]:
        """Estimate global integer pixel shift (dx, dy) and peak SNR between pre/post RGB images (CPU)."""
        pre = _load_rgb(pre_image_path)
        post = _load_rgb(post_image_path)
        return {
            "tool": "review.probe_global_shift",
            "pre_image_path": pre_image_path,
            "post_image_path": post_image_path,
            **_probe_global_shift(pre, post, max_shift=int(max_shift)),
        }

    @expose(review_mcp, name="review.probe_cloud_occlusion")
    def probe_cloud_occlusion_tool(
        pre_image_path: str,
        post_image_path: str,
        boxes: OptDictStrAny = None,
    ) -> Dict[str, Any]:
        """Estimate newly bright/low-texture cloud occlusion coverage on a pre/post RGB pair (CPU).

        Optional ``boxes`` maps building_id -> [x0, y0, x1, y1] in image pixel coordinates.
        """
        pre = _load_rgb(pre_image_path)
        post = _load_rgb(post_image_path)
        result = _probe_cloud_occlusion(pre, post, boxes or {})
        return {
            "tool": "review.probe_cloud_occlusion",
            "pre_image_path": pre_image_path,
            "post_image_path": post_image_path,
            **result,
        }

    @expose(review_mcp, name="review.check_box_alignment")
    def check_box_alignment_tool(
        pre_image_path: str,
        post_image_path: str,
        box: OptListInt = None,
    ) -> Dict[str, Any]:
        """Estimate local post-minus-pre pixel translation around a target bounding box [x0, y0, x1, y1] (CPU)."""
        pre_p = Path(pre_image_path)
        post_p = Path(post_image_path)
        with Image.open(pre_p) as pre_im:
            size_hw = (pre_im.height, pre_im.width)
        if not box or len(box) != 4:
            h, w = size_hw
            box = [w // 4, h // 4, (3 * w) // 4, (3 * h) // 4]
        pair = RegistrationPair.from_paths(pre_p, post_p, size_hw)
        res = pair.estimate([int(v) for v in box])
        return {
            "tool": "review.check_box_alignment",
            "box": [int(v) for v in box],
            **res,
        }

    @expose(review_mcp, name="review.extract_footprints")
    def extract_footprints_tool(
        image_path: str,
        output_dir: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Extract automatic building polygons from RGB/RGBA using SAMPolyBuild (CUDA).
        PNG outputs use pixels (x right, y down), GeoTIFF uses its CRS. Only pixel vectors
        from the pre-image can be used directly as review.evidence footprints.
        """
        local = Path(image_path)
        out_dir = (
            Path(output_dir)
            if output_dir
            else (temp_dir / f"sampoly_{uuid4().hex[:8]}")
        )
        out_dir.mkdir(parents=True, exist_ok=True)
        res = extract_buildings(local, out_dir)
        return {"tool": "review.extract_footprints", **res}

    @expose(review_mcp, name="review.vlm_inspect_quad")
    def vlm_inspect_quad_tool(
        pre_image_path: str,
        post_image_path: str,
        geometry_geojson: DictAnyAny,
        building_id: str = "B001",
        disaster_type: str = "unknown",
    ) -> Dict[str, Any]:
        """Render a 4-panel pre/post building quad and run visual occlusion/damage verification via VLM."""
        pre_p = Path(pre_image_path)
        post_p = Path(post_image_path)
        if not default_vlm_cfg or not default_vlm_cfg.is_file():
            raise FileNotFoundError(f"Configure a vision provider with --vlm-config")
        work = temp_dir / f"vlm_{uuid4().hex[:8]}"
        work.mkdir(parents=True, exist_ok=True)
        quad = work / "quad.png"
        model_cfg = json.loads(default_vlm_cfg.read_text(encoding="utf-8"))
        with vlm_lock:
            render_building_quad(
                str(pre_p),
                str(post_p),
                {"geometry": geometry_geojson, "disaster_type": disaster_type},
                quad,
            )
            res = inspect_building_vlm(
                quad,
                {"scene_id": pre_p.stem, "building_id": building_id},
                model_cfg,
                work / "vlm_cache",
            )
        return {
            "tool": "review.vlm_inspect_quad",
            "building_id": building_id,
            "quad_path": str(quad),
            **res,
        }

    @expose(review_mcp, name="review.rescue_priority")
    def rescue_priority_tool(
        footprints_geojson_path: str,
        road_mask_path: str,
        building_grades: DictAnyAny,
        pixel_size_m: Optional[float] = None,
        buffer_m: float = 60.0,
        top_k: int = 10,
    ) -> Dict[str, Any]:
        """Rank buildings by grade (1/2/3) and road access (0 background, 1 intact,
        2 flooded, 3 blocked). Use aligned pixel GeoJSON with width and height.
        Supply pixel_size_m unless recorded in the GeoJSON. Scales must agree.
        """
        fp_p = Path(footprints_geojson_path)
        rm_p = Path(road_mask_path)
        footprints = json.loads(fp_p.read_text(encoding="utf-8"))
        if not isinstance(footprints, dict) or footprints.get("type") != "FeatureCollection":
            raise ValueError("Expected a GeoJSON FeatureCollection with pixel grid dimensions")
        with Image.open(rm_p) as raster:
            mask = np.asarray(raster)
        grades = {str(k): int(v) for k, v in building_grades.items()}
        access = compute_road_accessibility(
            footprints, mask, pixel_size_m, float(buffer_m)
        )
        work = temp_dir / f"rescue_{uuid4().hex[:8]}"
        work.mkdir(parents=True, exist_ok=True)
        return {
            "tool": "review.rescue_priority",
            **format_rescue_briefing(
                grades, access, grades, top_k=int(top_k), output_dir=work
            ),
        }

    from review_evidence import register

    register(review_mcp, temp_dir, default_vlm_cfg)
    return review_mcp


def build_app(
    temp_dir: Path,
    token: Optional[str] = None,
    vlm_config: Optional[Path] = None,
) -> Any:
    """Assemble all 7 FastMCP domain servers into one Starlette ASGI app."""
    import asyncio
    from starlette.applications import Starlette
    from starlette.requests import Request as StarletteRequest
    from starlette.responses import FileResponse, JSONResponse
    from starlette.routing import Mount, Route

    native_specs = [
        ("analysis", "dora.tools.analysis"),
        ("calculate", "dora.tools.calculate"),
        ("perception", "dora.tools.perception"),
        ("vis", "dora.tools.vis"),
        ("model", "dora.tools.model"),
        ("poi", "dora.tools.poi"),
    ]

    servers: Dict[str, Any] = {}
    for slug, mod_name in native_specs:
        mod = importlib.import_module(mod_name)
        servers[slug] = mod.mcp
    servers["review"] = _build_review_mcp(temp_dir, vlm_config)

    # Collect exact tool counts once for /health
    tool_counts: Dict[str, int] = {}
    for slug, srv in servers.items():
        tools = asyncio.run(srv.list_tools())
        tool_counts[slug] = len(tools)

    sub_apps = {
        slug: srv.http_app(path="/mcp", stateless_http=True, json_response=True)
        for slug, srv in servers.items()
    }

    @asynccontextmanager
    async def lifespan(app: Starlette):
        async with AsyncExitStack() as stack:
            for sub in sub_apps.values():
                await stack.enter_async_context(sub.lifespan(sub))
            yield

    uploads_dir = temp_dir / "uploads"
    uploads_dir.mkdir(parents=True, exist_ok=True)
    if uploads_dir.resolve().parent != temp_dir.resolve():
        raise ValueError("Uploads directory outside the work directory")
    safe_name_re = re.compile(r"[^A-Za-z0-9._-]+")

    async def health(_request: StarletteRequest):
        return JSONResponse(
            {
                "status": "ok",
                "total_tools": sum(tool_counts.values()),
                "servers": {
                    slug: {"endpoint": f"/{slug}/mcp", "tools": count}
                    for slug, count in tool_counts.items()
                },
                "auth_required": bool(token),
            }
        )

    async def upload_file(request: StarletteRequest):
        from starlette.datastructures import UploadFile
        from starlette.concurrency import run_in_threadpool

        async with request.form(max_files=1) as form:
            upload = form.get("file")
            if not isinstance(upload, UploadFile):
                return JSONResponse({"error": "Expected a file field"}, status_code=400)
            clean_name = safe_name_re.sub("_", Path(upload.filename or "upload.bin").name)
            if len(clean_name) > 80:
                suffix = Path(clean_name).suffix
                if len(suffix) >= 80:
                    return JSONResponse({"error": "File extension too long"}, status_code=400)
                clean_name = clean_name[:80 - len(suffix)] + suffix

            def store():
                import shutil

                digest = hashlib.file_digest(upload.file, "sha256")
                upload.file.seek(0)
                fid = f"{digest.hexdigest()[:12]}_{uuid4().hex[:6]}_{clean_name}"
                dst = uploads_dir / fid
                with dst.open("xb") as stream:
                    shutil.copyfileobj(upload.file, stream)
                return fid, dst

            fid, dst = await run_in_threadpool(store)
        base = str(request.base_url).rstrip("/")
        return JSONResponse(
            {
                "file_id": fid,
                "bytes": dst.stat().st_size,
                "local_path": str(dst),
                "download_url": f"{base}/files/{fid}",
            }
        )

    async def download_file(request: StarletteRequest):
        fid = request.path_params["file_id"]
        if "/" in fid or "\\" in fid or fid in {".", ".."}:
            return JSONResponse({"error": "Invalid file_id"}, status_code=400)
        target = (uploads_dir / fid).resolve()
        if target.parent != uploads_dir.resolve() or not target.is_file():
            return JSONResponse({"error": "File not found"}, status_code=404)
        return FileResponse(target, filename=target.name)

    routes = [
        Route("/health", health, methods=["GET"]),
        Route("/files/upload", upload_file, methods=["POST"]),
        Route("/files/{file_id:str}", download_file, methods=["GET"]),
        *[Mount(f"/{slug}", app=sub) for slug, sub in sub_apps.items()],
    ]

    if os.getenv("DORA_ENABLE_REVIEW_REGISTER") == "1":
        if not token:
            raise ValueError("Scene upload requires gateway Bearer authentication")
        from review_evidence import registration

        routes.append(Route("/register", registration(temp_dir), methods=["POST"]))

    app = Starlette(routes=routes, lifespan=lifespan)

    if token:
        expected = token.encode("utf-8")

        class BearerAuthASGI:
            def __init__(self, inner):
                self.inner = inner

            async def __call__(self, scope, receive, send):
                if scope.get("type") != "http" or scope.get("path") == "/health":
                    await self.inner(scope, receive, send)
                    return
                headers = dict(scope.get("headers") or [])
                auth = headers.get(b"authorization", b"").decode("latin-1")
                if not auth.lower().startswith("bearer "):
                    resp = JSONResponse({"error": "Unauthorized"}, status_code=401)
                    await resp(scope, receive, send)
                    return
                provided = auth[7:].strip().encode("utf-8")
                if not hmac.compare_digest(provided, expected):
                    resp = JSONResponse({"error": "Forbidden"}, status_code=403)
                    await resp(scope, receive, send)
                    return
                await self.inner(scope, receive, send)

        app = BearerAuthASGI(app)

    return app, tool_counts


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=28800)
    parser.add_argument(
        "--temp_dir", default=os.getenv("DORA_WORK_DIR", str(REPO_ROOT.parent / "out"))
    )
    parser.add_argument(
        "--gpu",
        default=None,
        help="CUDA_VISIBLE_DEVICES value (e.g. '1' or '' for CPU)",
    )
    parser.add_argument(
        "--input-dir",
        type=Path,
        help="Additional directory for server-side input files",
    )
    parser.add_argument("--vlm-config", type=Path, default=None)
    args = parser.parse_args()

    token = os.getenv("DORA_MCP_TOKEN", "").strip()
    if not token and args.host not in {"127.0.0.1", "::1"}:
        parser.error("Set DORA_MCP_TOKEN for a non-loopback listener")
    if args.input_dir and not args.input_dir.is_dir():
        parser.error("--input-dir must be an existing directory")
    if args.input_dir:
        os.environ["DORA_INPUT_DIR"] = str(args.input_dir.resolve(strict=True))
    if os.getenv("REVIEW_USE_VLM") == "1" and not args.vlm_config:
        parser.error("REVIEW_USE_VLM requires --vlm-config")
    temp_dir = Path(args.temp_dir).resolve()
    _preconfigure_env(temp_dir, args.gpu)

    import cv2

    cv2.setNumThreads(2)
    app, tool_counts = build_app(
        temp_dir=temp_dir,
        token=token or None,
        vlm_config=args.vlm_config,
    )
    print(
        f"[dora-mcp-http] Ready on http://{args.host}:{args.port} | "
        f"total={sum(tool_counts.values())} tools | {tool_counts}",
        flush=True,
    )

    import uvicorn

    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
