"""From a fresh directory, exercise the real server, state restore and missing weights."""

import json
import sys
import tempfile
import unittest
from pathlib import Path
from PIL import Image
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


class IndependentTest(unittest.IsolatedAsyncioTestCase):
    async def test_session_without_external_backend(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            inputs = root / "原图 inputs"
            inputs.mkdir()
            Image.new("RGB", (256, 256), "blue").save(inputs / "现场一.png")
            # Legacy path settings must not affect the standalone service.
            params = StdioServerParameters(
                command=sys.executable,
                args=["-B", "-s", str(ROOT / "server.py")],
                cwd=directory,
                env={
                    "RSPI_STAR_ROOT": str(root / "absent"),
                    "RSPI_STAR_ENVS": str(root / "absent"),
                    "RSPI_INSPECTION_INPUT_DIR": str(inputs),
                    "RSPI_INSPECTION_OUTPUT_DIR": str(root / "结果 outputs"),
                    "RSPI_MCP_WEIGHTS_DIR": str(root / "no-weights"),
                    "CUDA_VISIBLE_DEVICES": "",
                },
            )
            async with stdio_client(params) as streams, ClientSession(*streams) as client:
                await client.initialize()
                catalog = (await client.call_tool("rs_algorithm_catalog", {})).structuredContent
                self.assertTrue(catalog["backend_present"])
                self.assertFalse(catalog["vision_configured"])
                self.assertFalse(any(catalog["weights"].values()))
                started = await client.call_tool(
                    "rs_inspection_start",
                    {
                        "image_path": "现场一.png",
                        "reason": "检查指定窗口",
                        "label": "ship",
                        "task_type": "counting",
                        "region": [0, 0, 256, 256],
                    },
                )
                self.assertFalse(started.isError, started.content)
                sid = started.structuredContent["session_id"]
                self.assertIn("total_count", started.structuredContent["submission_hint"])
                crop = await client.call_tool("rs_roi_crop", {"session_id": sid, "roi": [0, 0, 128, 128]})
                self.assertFalse(crop.isError, crop.content)
                aid = crop.structuredContent["event"]["action_id"]
            async with stdio_client(params) as streams, ClientSession(*streams) as client:
                await client.initialize()
                reply = await client.call_tool("rs_inspection_status", {"session_id": sid, "reason": "恢复"})
                self.assertFalse(reply.isError, reply.content)
                self.assertEqual(reply.structuredContent["submission_hint"], started.structuredContent["submission_hint"])
                missing = await client.call_tool(
                    "rs_ship_obb_detector", {"session_id": sid, "input_action_id": aid}
                )
                self.assertTrue(missing.isError)
                self.assertIn("weights/README.md", missing.structuredContent["message"])
                invalid = await client.call_tool(
                    "rs_inspection_validate_answer",
                    {
                        "session_id": sid,
                        "answer": {"type": "count", "count": 0},
                        "evidence_refs": [aid],
                        "reason": "裁剪不是计数证据",
                    },
                )
                self.assertTrue(invalid.isError)
                self.assertFalse(invalid.structuredContent["valid"])
                self.assertNotIn("validation_id", invalid.structuredContent)
                self.assertTrue(invalid.structuredContent["session_open"])
                receipt = root / "结果 outputs" / "sessions" / sid / (aid + ".result.json")
                self.assertEqual(json.loads(receipt.read_bytes())["tool_name"], "roi_crop")


class CountEvidenceTest(unittest.TestCase):
    def test_plane_alias_in_live_and_explicit_count_receipts(self):
        from inspection_backend.modules.feedback_stop import EpisodeView, FeedbackAndStop
        from inspection_backend.runtime.evidence import EvidenceState
        from inspection_backend.schemas import Answer, ToolResult

        state = EvidenceState(256, 256, [0, 0, 256, 256])
        state.candidates = [{"label": label} for label in ("airplane", "plane", "ship", "airfield")]
        receipt = ToolResult("a003", "merge_count", "success", "real",
                             structured={"objects_global": state.candidates})
        check = FeedbackAndStop().check_answer
        for label in ("plane", "airplane", " Plane "):
            with self.subTest(label=label):
                count = len(state.candidates_for(label))
                self.assertEqual(count, 2)
                view = EpisodeView("counting", label, 1, 1, True, ["a003"], count,
                                   256, 256, {"a003": receipt}.get)
                for payload in ({"type": "count", "count": 2}, {"total_count": 2}):
                    self.assertTrue(check(Answer(payload, ["a003"]), view)[0])
                self.assertFalse(check(Answer({"total_count": 0}, ["a003"]), view)[0])
                self.assertFalse(check(Answer({"total_count": 4}, ["a003"]), view)[0])
        self.assertEqual(len(state.candidates_for("ship")), 1)
        self.assertEqual(len(state.candidates_for("airfield")), 1)

    def test_count_preview_keeps_total_and_disagreements_without_truncating_evidence(self):
        from inspection_backend.mcp_runtime.compact import compact_response

        objects = [{"bbox": [x, 0, x + 1, 1]} for x in range(10)]
        data = {"total_count": 10, "objects_global": objects,
                "view_comparison": {"disagreements": {"rows": 1}}}
        result = {"event": {"result": {"structured": data}},
                  "observation": {"task": {"task_type": "counting"}}}
        preview = compact_response("rs_merge_count", result)["event"]["result"]["structured"]
        self.assertEqual(preview["pages"]["objects"], {"total": 10, "returned": 3, "has_more": True})
        self.assertEqual(preview["view_comparison"], data["view_comparison"])
        self.assertEqual(preview["total_count"], 10)
        self.assertEqual(len(data["objects_global"]), 10)
        result["observation"]["task"]["task_type"] = "region_detection"
        full = compact_response("rs_merge_count", result)["event"]["result"]["structured"]
        self.assertEqual(len(full["objects_global"]), 10)

    def test_view_disagreements_report_both_directions_without_changing_counts(self):
        from inspection_backend.tools.merge import view_disagreements

        common = {"bbox": [0, 0, 10, 10], "score": 0.8}
        left = {"bbox": [20, 0, 30, 10], "score": 0.7}
        right = {"bbox": [40, 0, 50, 10], "score": 0.6}
        runs = {"full": ([common, left], []), "tiled": ([common, left], []), "dota": ([common, right], [])}
        original = json.dumps(runs)
        check = view_disagreements(runs, "full")
        self.assertEqual(check["rows"], 2)
        self.assertEqual([row["center_not_covered_by"] for row in check["examples"]], [["dota"], ["full"]])
        self.assertEqual(len(view_disagreements(runs, "full", limit=1)["examples"]), 1)
        self.assertEqual(json.dumps(runs), original)

    def test_count_alias_cannot_override_receipts(self):
        from inspection_backend.modules.feedback_stop import EpisodeView, FeedbackAndStop
        from inspection_backend.schemas import Answer, ToolResult

        receipt = ToolResult(
            "a003", "merge_count", "success", "real", structured={"objects_global": [{"label": "ship"}] * 3}
        )
        view = EpisodeView("counting", "ship", 1, 1, True, ["a003"], 3, 256, 256, {"a003": receipt}.get)
        check = FeedbackAndStop().check_answer
        a = Answer({"total_count": 3}, ["a003"])
        self.assertTrue(check(a, view)[0])
        self.assertEqual(a.payload, {"type": "count", "count": 3, "count_source_action_id": "a003"})
        for value in (4, -1, True, "3"):
            self.assertFalse(check(Answer({"total_count": value}, ["a003"]), view)[0])
        self.assertFalse(check(Answer({"total_count": 3}, ["a002"]), view)[0])
        self.assertFalse(check(Answer({"type": "count", "count": 3, "total_count": 4}, ["a003"]), view)[0])
        view.native_coverage = 0
        self.assertFalse(check(Answer({"total_count": 3}, ["a003"]), view)[0])


class AirplaneReviewTest(unittest.TestCase):
    def test_recovery_requires_corroboration_and_an_interior_unoccupied_box(self):
        from inspection_backend.tools.detect import AirplaneDetectorTool

        def row(left, score, top=20):
            return ([left, top, left + 24, top + 18], score, "airplane")

        views = {
            "native": [row(2, 0.95), row(50, 0.78), row(82, 0.87), row(120, 0.8), row(160, 0.9, 0)],
            "vertical_flip": [row(3, 0.6), row(51, 0.46), row(120, 0.5), row(160, 0.7, 0)],
            "inverse": [row(50, 0.82), row(3, 0.72)],
        }
        recover = AirplaneDetectorTool.recover_planes
        result = recover(views, [row(1, 0.61), row(122, 0.4)], 200, 90, 0.25)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0][0], row(50, 0.82)[0])
        self.assertEqual(result[0][3]["view"], "inverse")
        self.assertEqual(len(result[0][3]["scores"]), 3)
        self.assertFalse(recover({"native": [row(90, 0.88), row(90, 0.89)]}, [], 200, 90, 0.25))
        self.assertFalse(recover({"native": [row(80, 0.7)], "zoom": [row(80, 0.65)]}, [], 200, 90, 0.8))

    def test_small_box_needs_scale_or_contrast_support(self):
        from inspection_backend.tools.detect import AirplaneDetectorTool

        recover = AirplaneDetectorTool.recover_planes
        row = ([10, 20, 22, 34], 0.81, "airplane")
        views = {"native": [row], "vertical_flip": [row]}
        self.assertFalse(recover(views, [], 64, 64, 0.25))
        self.assertEqual(len(recover(dict(views, zoom=[row]), [], 64, 64, 0.25)), 1)

    def test_work_estimate_and_review_limits(self):
        from inspection_backend.tools.detect import AirplaneDetectorTool
        from unittest.mock import Mock

        detector = AirplaneDetectorTool()
        ctx = Mock()
        ctx.get_result.return_value.status = "success"
        ctx.get_result.return_value.structured = {"transform": {"local_size": [320, 240]}}
        params = {"input_action_id": "a001"}
        area = 320 * 240
        self.assertEqual(detector.estimate_work(params, ctx), (1, area))
        params["adaptive_count_scale"] = True
        self.assertEqual(detector.estimate_work(params, ctx), (5, 5 * area))
        self.assertEqual(detector.estimate_work(dict(params, count_review=False), ctx), (1, area))
        self.assertFalse(detector.review_modes(params, [[0, 0, 2000, 2000]]))
        self.assertFalse(detector.review_modes(params, [[0, 0, 160, 160]] * 5))


class WorkerTransportTest(unittest.TestCase):
    def worker(self, code):
        import subprocess

        proc = subprocess.Popen(
            [sys.executable, "-B", "-s", "-c", code],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0,
        )
        self.addCleanup(proc.__exit__, None, None, None)
        self.addCleanup(lambda: proc.kill() if proc.poll() is None else None)
        return proc

    def test_utf8_large_and_repeated_responses(self):
        from inspection_backend.mcp_runtime.dispatch import _exchange

        proc = self.worker(
            "import sys\nfor line in sys.stdin.buffer:\n"
            " sys.stdout.buffer.write(line)\n sys.stdout.buffer.flush()"
        )
        for text in ("精查影像" * 30000, "第二次"):
            data = json.dumps({"path": text}, ensure_ascii=False).encode("utf-8") + b"\n"
            self.assertEqual(_exchange(proc, data, "test", 10), {"path": text})

    def test_timeout_terminates_unresponsive_worker(self):
        from inspection_backend.mcp_runtime.dispatch import _exchange

        proc = self.worker("import time; time.sleep(30)")
        with self.assertRaises(TimeoutError):
            _exchange(proc, b"{}\n", "test", 0.3)
        self.assertIsNotNone(proc.poll())

    def test_bounded_and_incomplete_response(self):
        from inspection_backend.mcp_runtime.dispatch import _exchange

        with self.assertRaises(RuntimeError):
            _exchange(self.worker("print('x' * 50)"), b"{}\n", "test", 10, limit=20)
        with self.assertRaises(EOFError):
            _exchange(self.worker("print('{}', end='')"), b"{}\n", "test", 10)
