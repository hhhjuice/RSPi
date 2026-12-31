import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import prepare  # noqa: E402


class PrepareTest(unittest.TestCase):
    def test_rejects_empty_root_and_double_slash_upload_root(self):
        for bad in ("", "/", "///", "//evil/share", "relative/path", "/a/../b", "/a?b", "/a\nb"):
            with self.subTest(upload_root=bad), tempfile.TemporaryDirectory() as tmp:
                with self.assertRaises(ValueError):
                    prepare.prepare(Path(tmp) / "ws", "https://dora.example.org", upload_root=bad)

    def test_accepts_valid_upload_root_and_creates_expected_workspace(self):
        with tempfile.TemporaryDirectory() as tmp:
            ws = prepare.prepare(
                Path(tmp) / "ws",
                "https://dora.example.org/",
                token_env="DORA_MCP_TOKEN",
                upload_root="/srv/dora/uploads",
            )
            self.assertEqual(
                json.loads((ws / ".pi" / "building-review.json").read_text(encoding="utf-8")),
                {"uploadRoot": "/srv/dora/uploads"},
            )
            mcp = json.loads((ws / ".pi" / "mcp.json").read_text(encoding="utf-8"))
            self.assertEqual(mcp["mcpServers"]["dora-review"]["url"], "https://dora.example.org/review/mcp")
            self.assertEqual(
                mcp["mcpServers"]["dora-review"]["headers"],
                {"Authorization": "Bearer ${DORA_MCP_TOKEN}"},
            )
            self.assertTrue((ws / ".pi" / "APPEND_SYSTEM.md").is_file())
            self.assertTrue((ws / "inputs").is_dir())
            self.assertTrue((ws / "outputs").is_dir())

    def test_endpoint_and_token_name_validation(self):
        self.assertEqual(prepare.endpoint("https://dora.example.org/"), "https://dora.example.org")
        for bad_url in ("ftp://dora.example.org", "https://user@dora.example.org", "https://dora.example.org?a=1", "https://dora.example.org/${X}"):
            with self.subTest(url=bad_url):
                with self.assertRaises(ValueError):
                    prepare.endpoint(bad_url)
        for bad_env in ("123BAD", "sk-live-secret", "TOKEN=1"):
            with self.subTest(token_env=bad_env):
                with self.assertRaises(ValueError):
                    prepare.token_name(bad_env)


if __name__ == "__main__":
    unittest.main()
