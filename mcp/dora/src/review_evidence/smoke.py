"""Offline FastMCP smoke test, or test an explicitly supplied /review/mcp endpoint."""

import argparse
import asyncio
import base64
import hashlib
import json
import logging
import os
import tempfile
import zlib
from pathlib import Path
from unittest.mock import patch

import numpy as np
from fastmcp import Client, FastMCP
from PIL import Image

from . import engine, register


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


async def exercise(client, scene, local=False, *, paths=None):
    require(
        "review.evidence" in [x.name for x in await client.list_tools()],
        "review.evidence not registered",
    )

    async def call(op, **params):
        res = await client.call_tool(
            "review.evidence", dict(op=op, params=params), timeout=600
        )
        value = res.structured_content or json.loads(res.content[0].text)
        return value.get("result", value)

    source = dict(scene_id=scene) if paths is None else paths
    meta = await call("prepare", percent=100, **source)
    if paths is not None:
        scene = meta["scene_id"]
        require(scene.startswith("path_"), "Expected a transient scene")
    token = meta["token"]
    require(
        meta["scene_id"] == scene
        and len(token) == 32
        and 1 <= meta["count"] <= 5000
        and meta["percent"] == 100
        and meta["budget"] == engine.review_budget(meta["count"], 100),
        "Bad prepare receipt",
    )
    plan = dict(
        target_focus="balanced",
        max_context_jobs=2,
        queue_weights=dict(uncertainty=1.5, destroyed=1, priority=0),
        reason="核对逐栋证据与空间结果",
    )
    req = dict(token=token, mode="combined", plan=plan)
    receipt = await call("execute", **req)
    require(
        receipt["token"] == token and 1 <= receipt["pages"] <= 1024,
        "Bad execute receipt",
    )
    require(await call("execute", **req) == receipt, "Retry changed receipt")
    pages = []
    for i in range(receipt["pages"]):
        p = await call("fetch", token=token, index=i)
        require(
            p["token"] == token and p["index"] == i and len(p["data"]) <= 16000,
            "Bad page",
        )
        pages.append(p)
    raw = b"".join(base64.b64decode(p["data"], validate=True) for p in pages)
    require(
        len(raw) == receipt["bytes"]
        and hashlib.sha256(raw).hexdigest() == receipt["sha256"],
        "Damaged bundle",
    )
    data = json.loads(zlib.decompress(raw))
    require(
        data["plan"] == dict(plan, road_cost=0)
        and all(a["method"] == "context" for a in data["actions"]),
        "Unexpected execution plan",
    )
    rows = data["rows"]
    ids = {r["id"] for r in rows}
    require(
        data["summary"] == meta
        and len(ids) == len(rows) == meta["count"]
        and ids == set(data["geometry"]),
        "Input mismatch",
    )
    require(
        len(data["queue"]) == len(set(data["queue"])) == len(rows) // 10
        and set(data["queue"]) <= ids,
        "Invalid queue",
    )
    require(
        data["budget"] == meta["budget"]
        and len(data["actions"]) <= plan["max_context_jobs"]
        and data["spent"] == sum(x["cost"] for x in data["actions"]) <= meta["budget"],
        "Invalid budget",
    )
    locked = set(data["frozen"] + data["blocked"])
    require(
        locked <= ids
        and all(
            (r["status"] == "modified") == (r["initial"] != r["final"]) for r in rows
        ),
        "Invalid status or unknown building",
    )
    require(
        all(
            r["initial"] == r["final"]
            for r in rows
            if r["id"] in locked or r["initial"] == 3
        ),
        "Grade guard failed",
    )
    sp = data["spatial"]
    pending = (
        locked
        | set(data["queue"])
        | {r["id"] for r in rows if r["hold"] or r["vision_hold"]}
    )
    n = sum(r["final"] == 3 and r["id"] not in pending for r in rows)
    require(
        sp["pending_count"] == len(pending)
        and sp["destroyed_count"] == n
        and bool(sp["destroyed_vector_path"]) == bool(n and sp["pixel_size_m"]),
        "Invalid spatial export",
    )
    if local:
        for k in (
            "pre_image_path",
            "post_image_path",
            "reviewed_vector_path",
            "destroyed_vector_path",
        ):
            if sp[k]:
                require(Path(sp[k]).is_file(), "Missing " + k)
        features = engine.get(sp["reviewed_vector_path"])["features"]
        require(len(features) == len(ids), "Missing geometry")
        if sp["destroyed_vector_path"]:
            from shapely.geometry import shape
            from shapely.ops import unary_union

            expected = unary_union(
                [
                    shape(f["geometry"])
                    for f in features
                    if f["properties"]["final_grade"] == 3
                    and not f["properties"]["pending"]
                ]
            )
            saved = engine.get(sp["destroyed_vector_path"])["features"][0]["geometry"]
            require(shape(saved).equals(expected), "Destroyed union mismatch")
        for op, params in [
            ("prepare", dict(scene_id="../demo", percent=100)),
            ("fetch", dict(token=token, index=-1)),
            ("execute", dict(req, plan=dict(plan, max_context_jobs=0))),
        ]:
            err = await client.call_tool(
                "review.evidence", dict(op=op, params=params), raise_on_error=False
            )
            require(err.is_error, "Unexpected acceptance of invalid " + op)
    print(
        json.dumps(
            dict(
                scene=scene,
                buildings=len(ids),
                queue=len(data["queue"]),
                pending=len(pending),
                destroyed=n,
                actions=len(data["actions"]),
                pages=len(pages),
                verified=True,
            )
        )
    )
    return dict(meta=meta, plan=plan, receipt=receipt, pages=pages)


def fixture(root):
    folder = root / "scenes"
    folder.mkdir()
    img = np.random.default_rng(12).integers(35, 180, (1024, 1024, 3), dtype=np.uint8)
    for stem in ("pre", "post"):
        Image.fromarray(img).save(folder / (stem + ".png"))
    rows = []
    for i in range(20):
        x, y = 50 + (i % 5) * 180, 50 + (i // 5) * 210
        ring = [[x, y], [x + 40, y], [x + 40, y + 40], [x, y + 40], [x, y]]
        rows.append(
            dict(
                type="Feature",
                properties={"building_id": f"B{i:03}"},
                geometry=dict(type="Polygon", coordinates=[ring]),
            )
        )
    engine.put(
        folder / "blocks.geojson",
        dict(width=1024, height=1024, type="FeatureCollection", features=rows),
    )
    engine.put(
        folder / "demo.json",
        dict(pre="pre.png", post="post.png", fp="blocks.geojson", pixel_size_m=0.8),
    )


def test_cache(p, paths, loads):
    """Two requests must share a model and cannot move it during another forward."""
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    pre, post = map(str, paths)
    entered, release, waiting = Event(), Event(), Event()
    original = p.predict_probs
    runner = p._run_on_device

    def paused(model, *args, **kwargs):
        if not entered.is_set():
            entered.set()
            require(release.wait(20), "No concurrent request")
        return original(model, *args, **kwargs)

    def observe(key, fn):
        if entered.is_set():
            waiting.set()
        return runner(key, fn)

    with (
        ThreadPoolExecutor(max_workers=2) as pool,
        patch.object(p, "predict_probs", paused),
        patch.object(p, "_run_on_device", observe),
    ):
        first = pool.submit(p.model_sliding_infer, "building_damage", pre, post)
        try:
            require(entered.wait(20), "Native inference did not start")
            second = pool.submit(engine.grid, paths, "context", (0, 0, 518, 518))
            require(waiting.wait(20), "Review did not reach shared runner")
            require(
                p._MODEL_LOCK.locked() and not second.done(), "Model is not protected"
            )
        finally:
            release.set()
        first.result()
        require(second.result().shape == (4, 518, 518), "Context output shape")
    require(loads == ["building_damage"], "Same model loaded twice")
    engine.grid(paths, "road")
    p.model_sliding_infer("road_damage", pre, post)
    require(loads == ["building_damage", "road_damage"], "Road model loaded twice")

    def fail(model):
        raise RuntimeError("test forward failure")

    try:
        runner("road_damage", fail)
    except RuntimeError as exc:
        require(str(exc) == "test forward failure", "Unexpected failure")
    else:
        raise RuntimeError("Failure was suppressed")
    require(
        not p._MODEL_LOCK.locked() and not p._MODEL_CACHE["road_damage"].active,
        "Failed forward did not clean up",
    )
    engine.grid(paths, "full")
    require(
        loads == ["building_damage", "road_damage", "building_damage"]
        and len(p._MODEL_CACHE) == 1,
        "Expected single-slot eviction",
    )


class SimulatedModel:
    active = False

    def to(self, device):
        require(not self.active, "Model already in use")
        self.active = True
        return self

    def cpu(self):
        self.active = False
        return self


def simulated(model, image, *args, **kwargs):
    import torch

    require(model.active, "Model moved during inference")
    return torch.tensor([0.05, 0.27, 0.28, 0.40])[:, None, None].expand(
        4, *image.shape[:2]
    )


async def main(args):
    if args.url:
        from fastmcp.client.transports import StreamableHttpTransport

        key = os.environ.get("DORA_MCP_TOKEN")
        headers = {"Authorization": "Bearer " + key} if key else {}
        paths = None
        if args.pre_image_path is not None:
            paths = dict(
                pre_image_path=args.pre_image_path,
                post_image_path=args.post_image_path,
                footprints_geojson_path=args.footprints_geojson_path,
                pixel_size_m=args.pixel_size_m,
            )
        async with Client(StreamableHttpTransport(args.url, headers=headers)) as client:
            await exercise(client, args.scene or "demo", paths=paths)
        return
    # Offline negative cases below intentionally provoke three tool errors.
    logging.getLogger("fastmcp.server.server").setLevel(logging.CRITICAL)
    from .workflow import scene_plan

    example = dict(
        target_focus="priority",
        max_context_jobs=1,
        reason="test",
        queue_weights=dict(uncertainty=1, destroyed=1, priority=2),
    )
    require(scene_plan(example, 5)["road_cost"] == 4, "Expected road cost")
    require(engine.review_budget(1660, 100) == 249, "Incorrect budget rounding")
    for extra in ({"unknown": False}, {"max_context_jobs": 2}):
        try:
            scene_plan(dict(example, **extra), 5)
        except ValueError:
            continue
        raise RuntimeError("Invalid plan was accepted")
    with (
        tempfile.TemporaryDirectory() as tmp,
        patch.dict(os.environ, {"REVIEW_USE_SAM": "0", "REVIEW_USE_VLM": "0"}),
    ):
        root = Path(tmp)
        fixture(root)
        from dora import access

        access.WORK_DIR = root
        import cv2

        high = root / "16.png"
        high.write_bytes(
            cv2.imencode(".png", np.full((1024, 1024, 3), 255, np.uint16))[1].tobytes()
        )
        try:
            engine.rgb(high)
        except ValueError:
            pass
        else:
            raise RuntimeError("Expected an error for 16-bit imagery")
        server = FastMCP("Offline")
        register(server, root)
        from dora.tools import perception as p
        from collections import OrderedDict
        import torch

        loads = []

        def load(name, directory):
            loads.append(name)
            return SimulatedModel()

        with (
            patch.object(p, "DEVICE", torch.device("cpu")),
            patch.object(p, "_MODEL_CACHE", OrderedDict()),
            patch.object(p, "load_model", load),
            patch.object(p, "predict_probs", simulated),
            patch.object(engine, "CHECKPOINTS_DIR", root),
        ):
            (root / "seg_building_damage.safetensors").write_bytes(b"synthetic")
            engine.weight_hash.cache_clear()
            require(hasattr(p, "_MODEL_LOCK"), "Shared perception cache missing")
            test_cache(p, (root / "scenes/pre.png", root / "scenes/post.png"), loads)
            async with Client(server) as client:
                await exercise(client, "demo", True)
                folder = root / "scenes"
                paths = dict(
                    pre_image_path=str(folder / "pre.png"),
                    post_image_path=str(folder / "post.png"),
                    footprints_geojson_path=str(folder / "blocks.geojson"),
                    pixel_size_m=0.8,
                )
                await exercise(client, None, True, paths=paths)
                # Same format as review.extract_footprints, uploaded with a
                # long filename whose extension was lost in the HTTP gateway.
                exported = engine.get(folder / "blocks.geojson")["features"]
                for i, feature in enumerate(exported, 1):
                    feature["properties"] = {"id": i}
                upload = root / "uploads" / ("0123456789ab_012345_" + "a" * 80)
                engine.put(upload, dict(type="FeatureCollection", features=exported))
                await exercise(
                    client,
                    None,
                    True,
                    paths=dict(paths, footprints_geojson_path=str(upload)),
                )
                engine.put(
                    upload,
                    dict(type="FeatureCollection", features=exported, crs="world"),
                )
                for bad in (
                    dict(footprints_geojson_path=str(upload)),
                    dict(scene_id="demo"),
                    dict(post_image_path=None),
                    dict(footprints_geojson_path=None),
                    dict(pixel_size_m=-1),
                ):
                    err = await client.call_tool(
                        "review.evidence",
                        dict(op="prepare", params=dict(paths | bad, percent=100)),
                        raise_on_error=False,
                    )
                    require(err.is_error, "Invalid path request accepted")
            require(len(loads) == 3, "Prepared scene reloaded cached model")
            print("Cache, concurrent calls, eviction and failure cleanup passed.")
            engine.weight_hash.cache_clear()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url")
    parser.add_argument("--scene")
    parser.add_argument("--pre-image-path")
    parser.add_argument("--post-image-path")
    parser.add_argument("--footprints-geojson-path")
    parser.add_argument("--pixel-size-m", type=float)
    args = parser.parse_args()
    if any(
        x is not None
        for x in (
            args.pre_image_path,
            args.post_image_path,
            args.footprints_geojson_path,
            args.pixel_size_m,
        )
    ):
        if (
            not args.url
            or args.scene is not None
            or not args.pre_image_path
            or not args.post_image_path
        ):
            parser.error("Provide --url and both image paths, without --scene")
    asyncio.run(main(args))
