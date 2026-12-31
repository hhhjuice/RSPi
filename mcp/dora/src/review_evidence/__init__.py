"""Prepare, execute and fetch scene-level building evidence."""

import asyncio
import base64
import copy
import hashlib
import json
import math
import os
import re
import secrets
import threading
import time
import zlib
from pathlib import Path

from shapely.errors import ShapelyError

from .engine import Scene, get, put, rgb, sha, weight_hash
from .workflow import (
    PAGE,
    TOKEN_TTL,
    check,
    checked_inputs,
    encode,
    evidence_bundle,
    scene_plan,
    spatial_outputs,
    summary_for,
)

SCENE = r"[A-Za-z0-9_-]{1,80}"
LOCK = threading.Lock()


def child(root, name, ext):
    check(
        isinstance(name, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,160}\." + ext, name),
        "Invalid input filename",
    )
    p = (root / name).resolve(strict=True)
    check(
        p.parent == root.resolve() and p.is_file(),
        "Expected a file in the scene directory",
    )
    return p


def server_file(value, field):
    """Use the same server filesystem as the review gateway and /files/upload."""
    check(
        isinstance(value, str) and value.strip() and "://" not in value,
        f"Expected a server file path for {field}",
    )
    path = Path(value).expanduser()
    check(path.is_file(), f"Input file not found for {field}")
    return path.resolve()


def path_footprints(path, uploads):
    # Older gateways truncated uploaded extensions and omitted SAM grid sizes.
    # Accept those files after validation without rewriting the original.
    check(
        path.suffix.lower() in (".json", ".geojson")
        or (
            path.parent == uploads.resolve()
            and re.fullmatch(r"[0-9a-f]{12}_[0-9a-f]{6}_[A-Za-z0-9._-]{80}", path.name)
        ),
        "Expected GeoJSON file",
    )
    try:
        doc = get(path)
    except (UnicodeError, json.JSONDecodeError):
        raise ValueError("Invalid footprints GeoJSON") from None
    check(
        isinstance(doc, dict)
        and doc.get("crs") is None
        and doc.get("coordinate_space", "pixel")
        in ("pixel", "image_pixels_x_right_y_down"),
        "Expected footprints in image pixel coordinates",
    )
    doc.setdefault("width", 1024)
    doc.setdefault("height", 1024)
    check(isinstance(doc.get("features"), list), "Expected GeoJSON features")
    for feature in doc["features"]:
        check(
            isinstance(feature, dict) and isinstance(feature.get("properties"), dict),
            "Expected GeoJSON feature properties",
        )
        props = feature["properties"]
        if "building_id" not in props:
            i = props.get("id")
            check(type(i) is int and i > 0, "Expected building_id or SAM polygon id")
            props["building_id"] = f"S{i:03d}"
    return doc


def checked_scale(scale):
    check(
        scale is None
        or (type(scale) in (int, float) and math.isfinite(scale) and scale > 0),
        "Invalid scale",
    )
    return scale


def inputs(folder, doc, uploaded=False):
    def file(k, ext):
        p = child(folder, doc[k], ext)
        if uploaded or k + "_sha" in doc:
            check(sha(p) == doc[k + "_sha"], "File content changed")
        return p

    scale = checked_scale(doc.get("pixel_size_m"))
    paths = (file("pre", "png"), file("post", "png"))
    fp = file("fp", "geojson") if doc.get("fp") is not None else None
    return paths, fp, scale


def registration(temp_dir):
    """Optional, mounted inside the existing authenticated gateway."""
    from starlette.responses import JSONResponse

    root = Path(temp_dir).resolve()

    def validated_manifest(file_id):
        f = child(root / "uploads", file_id, "json")
        check(f.stat().st_size <= 16384, "Manifest too large")
        doc = get(f)
        check(isinstance(doc, dict), "Expected manifest object")
        paths, fp, _ = inputs(root / "uploads", doc, True)
        for path in paths:
            rgb(path)
        if fp:
            checked_inputs(paths, get(fp))
        else:
            check(os.getenv("REVIEW_USE_SAM") == "1", "Missing footprints")
        return doc

    async def add(request):
        try:
            args = await request.json()
            check(isinstance(args, dict), "Expected a JSON object")
            sid = args["scene"]
            check(re.fullmatch(SCENE, sid), "Invalid scene")
            doc = await asyncio.to_thread(validated_manifest, args["file_id"])
            if (root / "scenes" / (sid + ".json")).exists():
                return JSONResponse({"error": "duplicate"}, 409)
            folder = root / "registered"
            folder.mkdir(exist_ok=True)
            with (folder / (sid + ".json")).open("x", encoding="utf8") as h:
                json.dump(doc, h)
        except FileExistsError:
            return JSONResponse({"error": "duplicate"}, 409)
        except (
            ValueError,
            TypeError,
            KeyError,
            OSError,
            AttributeError,
            IndexError,
            OverflowError,
            ShapelyError,
        ):
            return JSONResponse({"error": "Invalid scene manifest or input"}, 400)
        return JSONResponse({"scene": sid})

    return add


class ReviewAPI:
    def __init__(self, temp_dir, vlm_config=None):
        self.root = Path(temp_dir).resolve()
        self.output = self.root / "uploads"
        self.output.mkdir(exist_ok=True, parents=True)
        self.vlm_config = vlm_config
        self.runs = {}

    def sam(self, pre, records, role):
        from dora.review.sampolybuild import extract_buildings

        res = extract_buildings(str(pre), self.root / "sam")
        check(
            res["image_sha256"] == sha(pre)
            and res["coordinate_space"] == "image_pixels_x_right_y_down",
            "Invalid SAM input or coordinates",
        )
        path = Path(res["vector_path"])
        records.append(
            dict(
                kind="sam",
                role=role,
                count=res["count"],
                hash=sha(path),
                capped=res["instance_limit_reached"],
            )
        )
        if role == "rematch":
            return path
        features = [
            dict(
                type="Feature",
                geometry=f["geometry"],
                properties={"building_id": "S%03d" % f["properties"]["id"]},
            )
            for f in get(path)["features"]
        ]
        normalized = path.with_name("review_inputs.geojson")
        put(
            normalized,
            dict(type="FeatureCollection", width=1024, height=1024, features=features),
        )
        return normalized

    def visual(self, scene, bid, role):
        from dora.review.vlm_verifier import inspect_building_vlm, render_building_quad

        path = self.root / ("quad_" + secrets.token_hex(12) + ".png")
        render_building_quad(*scene.image_paths, scene.features[bid], path)
        answer = inspect_building_vlm(
            path,
            dict(scene_id=scene.row["scene_id"], building_id=bid),
            get(self.vlm_config),
            None,
            retries=0,
        )
        check(answer.get("parsed"), "Vision provider failed")
        scene.artifacts = getattr(scene, "artifacts", []) + [
            dict(kind="vlm", id=bid, role=role, hash=sha(path))
        ]
        return answer["parsed"]

    def prepare(
        self,
        scene_id=None,
        percent=None,
        *,
        pre_image_path=None,
        post_image_path=None,
        footprints_geojson_path=None,
        pixel_size_m=None,
    ):
        check(type(percent) is int and 1 <= percent <= 100, "Invalid budget")
        direct = scene_id is None
        if direct:
            paths = (
                server_file(pre_image_path, "pre_image_path"),
                server_file(post_image_path, "post_image_path"),
            )
            fp = (
                server_file(footprints_geojson_path, "footprints_geojson_path")
                if footprints_geojson_path is not None
                else None
            )
            scale = checked_scale(pixel_size_m)
            scene_id = "path_" + secrets.token_hex(12)
        else:
            check(
                all(
                    x is None
                    for x in (
                        pre_image_path,
                        post_image_path,
                        footprints_geojson_path,
                        pixel_size_m,
                    )
                ),
                "Use either scene_id or file paths, not both",
            )
            check(
                isinstance(scene_id, str) and re.fullmatch(SCENE, scene_id),
                "Invalid scene ID",
            )
            path = self.root / "scenes" / (scene_id + ".json")
            uploaded = not path.is_file()
            if uploaded:
                path = self.root / "registered" / path.name
            check(path.is_file(), "Unregistered scene")
            paths, fp, scale = inputs(
                self.output if uploaded else path.parent, get(path), uploaded
            )
        for p in paths:
            rgb(p)
        records = []
        if fp is None:
            check(
                os.getenv("REVIEW_USE_SAM") == "1",
                "Pass review.extract_footprints(image_path=pre_image_path) output "
                "vector_path as footprints_geojson_path, or supply existing pixel GeoJSON",
            )
            weight_hash()
            fp = self.sam(paths[0], records, "initial")
        doc = path_footprints(fp, self.output) if direct else get(fp)
        checked_inputs(paths, doc)
        weight_hash()
        scene = Scene(scene_id, percent, paths, doc["features"])
        scene.artifacts = records
        key = secrets.token_hex(16)
        meta = dict(summary_for(scene, sha(fp)), token=key, percent=percent)
        if len(self.runs) >= 8:
            del self.runs[next(iter(self.runs))]
        self.runs[key] = dict(
            meta=meta, scene=scene, scale=scale, expires=time.monotonic() + TOKEN_TTL
        )
        return meta

    def execute(self, entry, token, mode, plan):
        check(mode == "combined", "Only combined mode is supported")
        fingerprint = hashlib.sha256(
            json.dumps(plan, sort_keys=True, allow_nan=False).encode()
        ).hexdigest()
        if "manifest" in entry:
            check(
                fingerprint == entry["request"],
                "Run already committed with a different plan",
            )
            return entry["manifest"]
        meta = entry["meta"]
        fitted = scene_plan(plan, meta["budget"])
        scene = copy.deepcopy(entry["scene"])
        check(
            [sha(p) for p in scene.image_paths] == meta["images"],
            "Images changed after prepare",
        )

        def rematch(s):
            if not hasattr(s, "artifacts"):
                s.artifacts = []
            return self.sam(s.image_paths[0], s.artifacts, "rematch")

        sam = rematch if os.getenv("REVIEW_USE_SAM") == "1" else None
        visual = self.visual if os.getenv("REVIEW_USE_VLM") == "1" else None
        data = evidence_bundle(scene, fitted, self.output, sam, visual)
        data["spatial"] = spatial_outputs(
            getattr(scene, "recovered", scene), data, entry["scale"], self.output
        )
        raw = encode(dict(summary=meta, **data))
        check(len(raw) <= 64_000_000, "Evidence exceeds client decompression limit")
        payload = zlib.compress(raw)
        check(len(payload) <= 1024 * PAGE, "Evidence exceeds client page limit")
        pages = [
            base64.b64encode(payload[i : i + PAGE]).decode("ascii")
            for i in range(0, len(payload), PAGE)
        ]
        manifest = dict(
            token=token,
            pages=len(pages),
            bytes=len(payload),
            sha256=hashlib.sha256(payload).hexdigest(),
        )
        entry.update(request=fingerprint, manifest=manifest, pages=pages)
        del entry["scene"]
        return manifest

    def call(self, op, params):
        with LOCK:
            for k in list(self.runs):
                if self.runs[k]["expires"] < time.monotonic():
                    del self.runs[k]
            if op == "prepare":
                return self.prepare(**params)
            check(op in ("execute", "fetch"), "Invalid operation")
            token = params["token"]
            check(token in self.runs, "Missing or expired token")
            entry = self.runs[token]
            if op == "execute":
                reply = self.execute(entry, **params)
            else:
                i = params["index"]
                check(
                    "pages" in entry
                    and type(i) is int
                    and 0 <= i < len(entry["pages"]),
                    "Invalid page",
                )
                reply = dict(token=token, index=i, data=entry["pages"][i])
            # A long execution must leave time to collect its evidence.
            entry["expires"] = time.monotonic() + TOKEN_TTL
            self.runs[token] = self.runs.pop(token)
            return reply


def register(mcp, temp_dir, vlm_config=None):
    api = ReviewAPI(temp_dir, vlm_config)

    @mcp.tool(
        name="review.evidence",
        annotations={"readOnlyHint": False, "destructiveHint": True},
    )
    def evidence(op: str, params: dict) -> dict:
        """Optical building damage review (逐栋复核). For op=prepare pass params
        with percent (integer 1-100), pre_image_path, post_image_path (server
        paths or upload local_path, aligned 1024x1024 RGB/RGBA PNG),
        footprints_geojson_path (pixel GeoJSON, e.g. vector_path from
        review.extract_footprints on the pre-image, optional with REVIEW_USE_SAM=1)
        and optional pixel_size_m. Alternatively pass scene_id and percent.
        For execute pass token, mode="combined", plan={target_focus:"balanced"
        |"destroyed"|"priority", max_context_jobs:0..min(100,remaining budget),
        queue_weights:{uncertainty:1,destroyed:1,priority:1},reason:"..."}.
        Priority reserves 4 units when budget >4. For fetch pass token and
        index=0..pages-1. Decode each base64 data page, join in order, verify
        compressed bytes and SHA-256, then zlib-decompress JSON. Spatial results
        include pixel-space GeoJSON (x right, y down) and pending status.
        """
        if op == "prepare" and isinstance(params, dict):
            from dora.access import local_path

            params = dict(params)
            for field in (
                "pre_image_path",
                "post_image_path",
                "footprints_geojson_path",
            ):
                if params.get(field) is not None:
                    params[field] = local_path(params[field])
        return api.call(op, params)

    return api
