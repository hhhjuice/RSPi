"""Offline HTTP checks using ephemeral files, without weights, API keys or a listening socket."""

import json
import os
from pathlib import Path
import secrets
import sys
import tempfile
import unittest

from PIL import Image
from starlette.testclient import TestClient

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE / "src"))
from scripts import dora_mcp_http as gateway


class GatewayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        root = Path(tmp.name)
        cls.work = root / "work"
        cls.inputs = root / "inputs"
        cls.inputs.mkdir()
        cls.other = root / "other.png"
        Image.new("RGB", (128, 128), "white").save(cls.other)
        (cls.inputs / "a.png").write_bytes(cls.other.read_bytes())
        os.environ.update(
            DORA_INPUT_DIR=str(cls.inputs),
            RSPI_MCP_WEIGHTS_DIR=str(root / "empty"),
            REVIEW_USE_SAM="0",
            REVIEW_USE_VLM="0",
            DORA_ALLOW_SUMMARY="0",
        )
        gateway._preconfigure_env(cls.work, "-1")
        import logging

        logging.getLogger("fastmcp.server.server").setLevel(logging.CRITICAL)
        key = secrets.token_hex(24)
        app, _ = gateway.build_app(cls.work, token=key)
        cls.client = cls.enterClassContext(TestClient(app))
        cls.headers = {
            "Authorization": "Bearer " + key,
            "Accept": "application/json, text/event-stream",
        }

    def rpc(self, slug, method, **params):
        res = self.client.post(
            f"/{slug}/mcp",
            headers=self.headers,
            json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params},
        )
        self.assertEqual(res.status_code, 200, res.text[:200])
        if res.headers["content-type"].startswith("text/event-stream"):
            result = json.loads(
                next(
                    line[5:]
                    for line in res.text.splitlines()
                    if line.startswith("data:")
                )
            )
        else:
            result = res.json()
        self.assertNotIn("error", result)
        return result["result"]

    def call(self, slug, name, /, **arguments):
        result = self.rpc(slug, "tools/call", name=name, arguments=arguments)
        self.assertFalse(result.get("isError"), str(result)[:300])
        value = result["content"][0]["text"]
        return json.loads(value)

    def test_inventory(self):
        expected = dict(
            analysis=41, calculate=15, perception=31, vis=11, model=2, poi=8, review=7
        )
        config = json.loads((HERE / "mcp.example.json").read_text(encoding="utf-8"))
        self.assertEqual(self.client.get("/health").json()["total_tools"], 115)
        self.assertEqual(set(config["mcpServers"]), {"dora-" + s for s in expected})
        names = set()
        for slug, count in expected.items():
            entry = config["mcpServers"]["dora-" + slug]
            self.assertTrue(entry["url"].endswith(f"/{slug}/mcp"))
            tools = self.rpc(slug, "tools/list")["tools"]
            self.assertEqual(len(tools), count)
            for t in tools:
                names.add(t["name"])
                a = t["annotations"]
                self.assertNotEqual(a["readOnlyHint"], a["destructiveHint"])
        self.assertEqual(len(names), 115)
        self.assertIn("review.evidence", names)

    def test_upload_and_probe(self):
        self.assertEqual(self.client.post("/files/upload").status_code, 401)
        res = self.client.post(
            "/files/upload",
            headers=self.headers,
            files={"file": ("a.png", self.other.read_bytes(), "image/png")},
        ).json()
        dest = "/files/" + res["file_id"]
        self.assertEqual(self.client.get(dest).status_code, 401)
        self.assertEqual(
            self.client.get(dest, headers=self.headers).content, self.other.read_bytes()
        )
        pair = dict(pre_image_path="a.png", post_image_path=res["local_path"])
        for name in [
            "probe_global_shift",
            "probe_cloud_occlusion",
            "check_box_alignment",
        ]:
            result = self.call("review", "review." + name, **pair)
            self.assertEqual(result["tool"], "review." + name)

    def test_paths_and_provider_opt_in(self):
        for domain, name, kwargs in [
            (
                "review",
                "review.probe_global_shift",
                dict(pre_image_path="../other.png", post_image_path="a.png"),
            ),
            (
                "review",
                "review.evidence",
                dict(op="prepare", params={"pre_image_path": str(self.other)}),
            ),
            (
                "review",
                "review.extract_footprints",
                dict(image_path="a.png", output_dir="../escape"),
            ),
            ("vis", "vis.temporal_panel", dict(image_paths=[str(self.other)])),
            ("analysis", "ras.slope", dict(dem_path="a.png", out_path="../other.png")),
            (
                "analysis",
                "ras.stats",
                dict(image_path="https://example.invalid/file.png"),
            ),
            ("model", "model.summarize", dict(task_question="Test", trajectory=[])),
        ]:
            with self.subTest(name=name):
                result = self.rpc(domain, "tools/call", name=name, arguments=kwargs)
                self.assertTrue(result.get("isError"))
                self.assertRegex(
                    result["content"][0]["text"],
                    "directory|local server path|DORA_ALLOW_SUMMARY",
                )

    def test_loop_and_arithmetic(self):
        values = self.call(
            "analysis",
            "tool.loop",
            calls=[{"call": "calc.add", "args": {"a": 3, "b": 4}}],
            loop_over=[{}],
            show_progress=False,
        )
        self.assertEqual(
            values[0]["last_obs"], self.call("calculate", "calc.add", a=3, b=4)
        )
        from dora.access import nested_tool

        self.assertIsNone(nested_tool("tool.loop"))
        self.assertIsNone(nested_tool("_save_gdf"))
        with self.assertRaises(ValueError):
            nested_tool("ras.stats")(image_path=str(self.other))

    def test_raster_and_vector(self):
        data = self.call(
            "analysis", "ras.sample_point", image_path="a.png", row=3, col=1
        )
        self.assertTrue(data["is_inside"])
        polygon = {
            "type": "Polygon",
            "coordinates": [[[0, 0], [2, 0], [2, 3], [0, 3], [0, 0]]],
        }
        geo = {
            "type": "FeatureCollection",
            "features": [
                {
                    "type": "Feature",
                    "properties": {"id": 1, "name": "Lab"},
                    "geometry": polygon,
                }
            ],
        }
        (self.inputs / "test.geojson").write_text(json.dumps(geo))
        result = self.call(
            "analysis", "vec.max_polygon", vector_path="test.geojson", pixel_size_m=0.5
        )
        self.assertAlmostEqual(result["max_area_m2"], 1.5)
        geo["features"][0]["geometry"] = {"type": "Point", "coordinates": [114.3, 30.5]}
        (self.inputs / "poi.geojson").write_text(json.dumps(geo))
        poi = self.call(
            "poi", "poi.search_by_name", geojson_path="poi.geojson", name="Lab"
        )
        self.assertEqual(poi["total_found"], 1)
        report = self.call("model", "report.extract_evidence", trajectory=[])
        self.assertEqual(report["total_evidence_items"], 0)
        vis = self.call(
            "vis",
            "vis.before_after_panel",
            pre_image_path="a.png",
            post_image_path="a.png",
        )
        self.assertTrue(Path(vis["output_path"]).is_file())

    def footprint_file(self, name, *, scale=0.8, size=(32, 24)):
        props = {"building_id": name, "pending": False, "pixel_size_m": scale}
        feature = {
            "type": "Feature",
            "properties": props,
            "geometry": {
                "type": "Polygon",
                "coordinates": [[[3, 1], [13, 1], [13, 11], [3, 11], [3, 1]]],
            },
        }
        doc = dict(type="FeatureCollection", features=[feature])
        if size:
            doc.update(width=size[0], height=size[1])
        path = self.inputs / (name + ".geojson")
        path.write_text(json.dumps(doc))
        return str(path)

    def filtered(self, path):
        result = self.call(
            "analysis",
            "vec.filter_by_attribute",
            vector_path=path,
            attribute_name="pending",
            allowed_values=["false"],
        )
        return Path(result["vector_path"])

    def test_same_schema_filters_keep_both_outputs(self):
        a = self.filtered(self.footprint_file("a"))
        b = self.filtered(self.footprint_file("b"))
        self.assertNotEqual(a, b)
        for path, name in [(a, "a"), (b, "b")]:
            data = json.loads(path.read_bytes())
            self.assertEqual(data["features"][0]["properties"]["building_id"], name)
            self.assertEqual((data["width"], data["height"]), (32, 24))

    def test_repeated_vector_measurements_keep_both_tables(self):
        import csv

        path = self.footprint_file("perimeter", scale=None)
        tables = []
        for scale in (0.5, 0.8):
            result = self.call(
                "analysis", "vec.perimeter", vector_path=path, pixel_size_m=scale
            )
            tables.append(Path(result["table_path"]))
        self.assertNotEqual(*tables)
        for table, expected in zip(tables, (20.0, 32.0)):
            with table.open(encoding="utf-8", newline="") as stream:
                row = next(csv.DictReader(stream))
                self.assertAlmostEqual(float(row["perimeter_m"]), expected)

    def test_area_scale_can_be_supplied_after_vectorization(self):
        mask = Image.new("L", (32, 32))
        mask.paste(1, (0, 0, 5, 5))
        mask.save(self.inputs / "area.png")
        args = dict(mask_path="area.png", classes=[1])
        reference = self.call("calculate", "ras.area", **args, pixel_size_m=0.8)
        self.assertAlmostEqual(reference["area_m2"], 16)
        raw = self.call("analysis", "ras.vectorize", **args)
        self.assertIsNone(raw["total_area_m2"])
        path = raw["vector_path"]
        props = json.loads(Path(path).read_bytes())["features"][0]["properties"]
        self.assertIsNone(props["area_m2"])
        self.assertEqual(props["pixel_count"], 25)
        unknown = self.call("analysis", "vec.max_polygon", vector_path=path)
        self.assertIsNone(unknown["max_area_m2"])
        self.assertEqual(unknown["max_pixel_count"], 25)
        late = self.call(
            "analysis", "vec.max_polygon", vector_path=path, pixel_size_m=0.8
        )
        early = self.call("analysis", "ras.vectorize", **args, pixel_size_m=0.8)
        self.assertAlmostEqual(late["max_area_m2"], reference["area_m2"])
        self.assertAlmostEqual(early["total_area_m2"], reference["area_m2"])
        self.assertNotEqual(path, early["vector_path"])

    def test_empty_vectorization_preserves_grid(self):
        Image.new("L", (32, 24)).save(self.inputs / "empty.png")
        empty = self.call(
            "analysis", "ras.vectorize", mask_path="empty.png", classes=[1]
        )
        self.assertEqual(empty["count"], 0)
        data = json.loads(Path(empty["vector_path"]).read_bytes())
        self.assertEqual(data["features"], [])
        self.assertEqual((data["width"], data["height"]), (32, 24))

    def test_max_polygon_uses_feature_scale(self):
        path = self.footprint_file("scaled")
        result = self.call("analysis", "vec.max_polygon", vector_path=path)
        self.assertAlmostEqual(result["max_area_m2"], 64)

    def test_legacy_zero_area_can_be_recomputed(self):
        path = Path(self.footprint_file("legacy", scale=None))
        data = json.loads(path.read_bytes())
        data["features"][0]["properties"]["area_m2"] = 0
        path.write_text(json.dumps(data))
        args = dict(vector_path=str(path))
        unknown = self.call("analysis", "vec.max_polygon", **args)
        self.assertIsNone(unknown["max_area_m2"])
        self.assertEqual(unknown["topk_polygons"][0]["area_px2"], 100)
        known = self.call("analysis", "vec.max_polygon", **args, pixel_size_m=0.8)
        self.assertAlmostEqual(known["max_area_m2"], 64)

    def test_projected_raster_uses_crs_and_affine_pixel_area(self):
        import numpy as np
        import rasterio
        from affine import Affine

        # The skewed UTM grid covers 7 square metres per cell.
        with rasterio.open(
            self.inputs / "utm.tif",
            "w",
            driver="GTiff",
            width=5,
            height=5,
            count=1,
            dtype="uint8",
            crs="EPSG:32650",
            transform=Affine(2, 1, 500000, 1, -3, 3000000),
        ) as raster:
            raster.write(np.ones((5, 5), dtype="uint8"), 1)
        output = self.call(
            "analysis", "ras.vectorize", mask_path="utm.tif", classes=[1]
        )
        self.assertEqual(output["total_pixels"], 25)
        self.assertAlmostEqual(output["total_area_m2"], 175)
        largest = self.call(
            "analysis",
            "vec.max_polygon",
            vector_path=output["vector_path"],
            pixel_size_m=0.8,
        )
        self.assertAlmostEqual(largest["max_area_m2"], 175)

    def test_rescue_checks_grid_and_scale_after_filtering(self):
        Image.new("L", (32, 24), 1).save(self.inputs / "road.png")
        args = dict(road_mask_path="road.png", building_grades={"a": 3})
        path = self.filtered(self.footprint_file("a"))
        result = self.call(
            "review",
            "review.rescue_priority",
            footprints_geojson_path=str(path),
            **args,
        )
        self.assertAlmostEqual(result["top_k"][0]["area_m2"], 64)
        for size, scale, supplied, message in [
            ((1024, 1024), 0.8, 0.8, "grid"),
            ((24, 32), 0.8, 0.8, "grid"),
            (None, 0.8, 0.8, "grid"),
            ((32, 24), 0.8, 0.5, "pixel_size_m"),
            ((32, 24), None, None, "pixel_size_m"),
        ]:
            with self.subTest(size=size, scale=scale, supplied=supplied):
                path = self.filtered(self.footprint_file("a", size=size, scale=scale))
                params = dict(args, footprints_geojson_path=str(path))
                if supplied is not None:
                    params["pixel_size_m"] = supplied
                error = self.rpc(
                    "review",
                    "tools/call",
                    name="review.rescue_priority",
                    arguments=params,
                )
                self.assertTrue(error.get("isError"))
                self.assertIn(message, error["content"][0]["text"])

    def test_rescue_rejects_world_and_out_of_grid_geometry(self):
        Image.new("L", (32, 24), 1).save(self.inputs / "roads.png")
        for case in ("world", "outside"):
            with self.subTest(case=case):
                path = Path(self.footprint_file(case))
                data = json.loads(path.read_bytes())
                if case == "world":
                    data["coordinate_space"] = "world"
                else:
                    data["features"][0]["geometry"]["coordinates"][0][1][0] = 33
                path.write_text(json.dumps(data))
                args = dict(
                    road_mask_path="roads.png",
                    building_grades={case: 3},
                    footprints_geojson_path=str(self.filtered(str(path))),
                )
                error = self.rpc(
                    "review",
                    "tools/call",
                    name="review.rescue_priority",
                    arguments=args,
                )
                self.assertTrue(error.get("isError"))
                self.assertIn("grid", error["content"][0]["text"])

    def test_long_upload_preserves_suffix(self):
        for suffix in [".png", ".geojson"]:
            data = self.other if suffix == ".png" else Path(self.footprint_file("long"))
            for length in (78, 120):
                with self.subTest(suffix=suffix, length=length):
                    response = self.client.post(
                        "/files/upload",
                        headers=self.headers,
                        files={"file": ("a" * length + suffix, data.read_bytes())},
                    )
                    self.assertEqual(response.status_code, 200)
                    path = Path(response.json()["local_path"])
                    self.assertEqual(path.suffix, suffix)
                    self.assertLessEqual(len(path.name), 100)
                    self.assertEqual(path.read_bytes(), data.read_bytes())
                    if suffix == ".png":
                        result = self.rpc(
                            "review",
                            "tools/call",
                            name="review.extract_footprints",
                            arguments={"image_path": str(path)},
                        )
                        # The offline worker must pass image validation and stop at CUDA.
                        self.assertIn("requires CUDA", result["content"][0]["text"])

    def test_checkpoint_manifest(self):
        from dora.weights import SUMS, checked
        from dora.tools.segmentation import MODEL_ZOO

        self.assertEqual(
            set(SUMS), {spec[1] for spec in MODEL_ZOO.values()} | {"auto_whumix.pth"}
        )
        path = self.work / "auto_whumix.pth"
        with self.assertRaisesRegex(FileNotFoundError, "weights/README"):
            checked(path, path.name)
        path.write_bytes(b"incomplete")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            checked(path, path.name)


if __name__ == "__main__":
    unittest.main()
