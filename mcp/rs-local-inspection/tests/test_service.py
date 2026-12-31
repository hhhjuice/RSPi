"""No model or satellite image required."""
import asyncio
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT))
import runtime
from server import definitions, invoke, response, review_omissions

class ContractTest(unittest.TestCase):
    def test_template_and_permissions(self):
        template = runtime.read_json("mcp.example.json")["mcpServers"]["rs-local-inspection"]
        self.assertEqual(template["exposure"],"deferred")
        self.assertEqual(template["toolExposure"], {"rs_inspection_start": "direct"})
        self.assertGreater(template["timeout"],0)
        tools = {d.name:d for d in definitions()}
        self.assertEqual(len(tools),27)
        for name,t in tools.items():
            self.assertRegex(name,r"^rs_[a-z0-9_]+$")
            self.assertTrue(t.description)
            self.assertNotEqual(t.annotations.readOnlyHint,t.annotations.destructiveHint)
        self.assertTrue(tools["rs_algorithm_catalog"].annotations.readOnlyHint)
        self.assertTrue(tools["rs_ship_obb_detector"].annotations.destructiveHint)
        self.assertIn("image_path",tools["rs_inspection_start"].inputSchema["required"])

    def test_cross_provider_tool_schemas(self):
        issues = []

        def visit(node, path, root=False):
            if isinstance(node, list):
                for idx, item in enumerate(node):
                    visit(item, f"{path}[{idx}]")
                return
            if not isinstance(node, dict):
                return
            if root and ("anyOf" in node or "oneOf" in node):
                issues.append(f"{path} has top-level anyOf/oneOf")
            if isinstance(node.get("items"), list):
                issues.append(f"{path}.items must not be tuple")
            if isinstance(node.get("enum"), list) and not isinstance(node.get("type"), str):
                issues.append(f"{path}.enum untyped")
            if "const" in node and not isinstance(node.get("type"), str):
                issues.append(f"{path}.const untyped")
            if isinstance(node.get("anyOf"), list):
                if not node["anyOf"]:
                    issues.append(f"{path}.anyOf empty")
                for idx, branch in enumerate(node["anyOf"]):
                    if not isinstance(branch, dict) or not isinstance(branch.get("type"), str):
                        issues.append(f"{path}.anyOf[{idx}] untyped")
            for k, v in node.items():
                visit(v, f"{path}.{k}")

        for tool in definitions():
            self.assertEqual(tool.inputSchema.get("type"), "object", tool.name)
            visit(tool.inputSchema, tool.name, root=True)
        self.assertEqual(issues, [])

    def test_root_precedence_and_worker_environment(self):
        a,b = ROOT / "one", ROOT / "two"
        self.assertEqual(runtime.weights_root({}), ROOT / "weights")
        env = {"RSPI_MCP_WEIGHTS_DIR":str(a)}
        self.assertEqual(runtime.weights_root(env),a)
        env.update(RSPI_INSPECTION_WEIGHTS_DIR=str(b), API_KEY="test")
        self.assertEqual(runtime.weights_root(env),b)
        safe = runtime.clean_environment(env)
        self.assertNotIn("API_KEY",safe)
        self.assertEqual(safe["CUDA_VISIBLE_DEVICES"],"")

    def test_bad_weights(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            p = root / runtime.WEIGHTS["rs_ship_obb_detector"]
            with self.assertRaisesRegex(ValueError,"weights/README"):
                runtime.verify(root,"rs_ship_obb_detector")
            p.parent.mkdir()
            p.write_bytes(b"bad")
            with self.assertRaisesRegex(ValueError,"校验失败"):
                runtime.verify(root,"rs_ship_obb_detector")
            with patch.object(runtime,"HERE",root):
                (root/"weights").mkdir()
                (root/"weights/SHA256SUMS.txt").write_text(
                    hashlib.sha256(b"bad").hexdigest()+"  "+p.relative_to(root).as_posix())
                runtime.verify(root,"rs_ship_obb_detector")

    def test_root_and_session_boundaries(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root = base / "inputs"
            root.mkdir()
            p = base / "outside.png"
            p.touch()
            with self.assertRaises(ValueError):
                runtime.checked_image(root,"../outside.png")
            with self.assertRaises(ValueError):
                runtime.check_session(root,"../escape")
            try:
                (root/"link.png").symlink_to(p)
            except OSError:
                return
            with self.assertRaises(ValueError):
                runtime.checked_image(root,"link.png")
            # Symlinked parent directory should still resolve valid images and sessions.
            alias = base / "inputs-alias"
            alias.symlink_to(root)
            img = root / "ok.png"
            img.touch()
            self.assertEqual(runtime.checked_image(alias, "ok.png"), str(img.resolve()))
            with self.assertRaises(ValueError):
                runtime.check_session(alias, 12345)

    def test_unknown_tool_cannot_bypass_weight_verification(self):
        with tempfile.TemporaryDirectory() as tmp:
            sessions = Path(tmp).resolve()
            sid = "a" * 32
            (sessions / sid).mkdir()
            (sessions / sid / "session.json").write_text("{}", encoding="utf-8")

            class FakeBackend:
                weights = sessions / "missing-weights"
                inputs = sessions
                outputs = sessions
                vision = None
                def load(self):
                    raise AssertionError("unknown tool must fail before loading backend")

            FakeBackend.sessions = sessions
            with self.assertRaisesRegex(ValueError, "未知工具"):
                invoke(FakeBackend(), "xx_airplane_detector", {"session_id": sid})
            with self.assertRaisesRegex(ValueError, "未知工具"):
                invoke(FakeBackend(), "xx_ship_obb_detector", {"session_id": sid})

    def test_vision_is_loopback_only(self):
        for host in ["https://example.org/v1","http://127.0.0.1:80@other/v1","http://0.0.0.0:88/v1"]:
            with self.assertRaises(ValueError):
                runtime.loopback(host)
        self.assertEqual(runtime.loopback("http://127.0.0.1:8000/v1/"),"http://127.0.0.1:8000/v1")

    def test_size_guard(self):
        r = response(dict(session_id="s",receipt="path",submission_hint="提交格式",event={"action_id":"a002","values":["船"*25000],
            "result":{"structured":{"total_count":117,"n_detections":100,"objects":["船"*25000]}}}))
        self.assertLess(len(r.content[0].text.encode()),20000)
        self.assertEqual(r.structuredContent["receipt"],"path")
        self.assertEqual(r.structuredContent["submission_hint"],"提交格式")
        self.assertEqual(r.structuredContent["event"]["action_id"],"a002")
        self.assertEqual(r.structuredContent["event"]["result"]["structured"],
                         {"total_count":117,"n_detections":100})

    def test_submission_formats_over_stdio(self):
        from PIL import Image

        async def check(root):
            inputs = root / "inputs"
            inputs.mkdir()
            Image.new("RGB", (64, 64)).save(inputs / "test.png")
            proc = StdioServerParameters(
                command=sys.executable, args=["-B", str(ROOT / "server.py")],
                env={"RSPI_INSPECTION_INPUT_DIR": str(inputs),
                     "RSPI_INSPECTION_OUTPUT_DIR": str(root / "out"), "CUDA_VISIBLE_DEVICES": ""},
            )
            async with stdio_client(proc) as streams, ClientSession(*streams) as client:
                await client.initialize()
                for task, fields in (
                    ("single_object_box", ['"bbox"', "整数"]),
                    ("region_detection", ["candidate_ids", "OBB", "零检出"]),
                    ("counting", ["total_count", "rs_merge_count"]),
                ):
                    with self.subTest(task=task):
                        reply = await client.call_tool("rs_inspection_start", {
                            "image_path": "test.png", "task_type": task, "label": "airplane",
                            "region": [0, 0, 64, 64],
                        })
                        self.assertFalse(reply.isError, reply.content)
                        hint = reply.structuredContent["submission_hint"]
                        for field in [*fields, "rs_inspection_validate_answer", "rs_inspection_finish"]:
                            self.assertIn(field, hint)
                        self.assertNotIn("validation_id", reply.structuredContent)

        with tempfile.TemporaryDirectory() as tmp:
            asyncio.run(check(Path(tmp)))

    def test_counting_instructions(self):
        ship = next(t for t in definitions() if t.name=="rs_ship_obb_detector")
        props = ship.inputSchema["properties"]
        self.assertIn("rs_merge_count",ship.description)
        self.assertIn("total_count",props["max_detections"]["description"])
        self.assertIn("分块计数",props["zoom_review"]["description"])
        self.assertFalse(props["dense"]["default"])

    def test_omission_is_advisory(self):
        with tempfile.TemporaryDirectory() as tmp:
            record = {"tool_name":"ship_obb_detector","structured":{"inference":{
                "hull_evidence":{"a002:d0":{"full_support":3},"a002:d1":{"full_support":0}}}}}
            (Path(tmp)/"a002.result.json").write_text(json.dumps(record))
            answer = {"type":"boxes","boxes":[],"candidate_ids":None}
            self.assertEqual(review_omissions(Path(tmp),answer)["count"],1)
            self.assertEqual(answer["boxes"],[])
            answer["candidate_ids"] = ["a002:d0"]
            self.assertFalse(review_omissions(Path(tmp),answer))

    def test_real_stdio(self):
        async def check():
            proc = StdioServerParameters(command=sys.executable,args=["-B",str(ROOT/"server.py")])
            async with stdio_client(proc) as (reader,writer):
                async with ClientSession(reader,writer) as client:
                    await client.initialize()
                    self.assertEqual(len((await client.list_tools()).tools),27)
                    r = await client.call_tool("rs_algorithm_catalog",{})
                    self.assertFalse(r.isError)
                    self.assertEqual(len(r.structuredContent["tools"]),27)
                    denied = await client.call_tool("rs_inspection_start",{"image_path":"../outside.png"})
                    self.assertTrue(denied.isError)
        asyncio.run(check())

if __name__ == "__main__":
    unittest.main()
