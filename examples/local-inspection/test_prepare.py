import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from prepare import prepare
from serve import resolve_python_executable, service_environment


class PreparationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.service = self.root / "external"
        server = self.service / "active_inspect/mcp_runtime/server.py"
        server.parent.mkdir(parents=True)
        server.write_text("# external fixture only\n", encoding="utf-8")
        self.data = self.root / "data"
        self.data.mkdir()
        # Symlink the real running interpreter so macOS /usr/bin/python3 shims are avoided.
        self.python = self.root / "python3"
        self.python.symlink_to(sys.executable)
        self.config = self.root / "service.json"
        self.source = {
            "tools": {
                "detector": {"enabled": True, "device": "cuda"},
                "vlm": {"enabled": True},
            },
            "providers": {"det": {"python": str(self.python)}},
            "tool_providers": {"detector": "det"},
            "session_root": "/old/output",
            "allowed_image_roots": ["/old/data"],
            "api_key": "must-not-copy",
        }
        self.config.write_text(json.dumps(self.source), encoding="utf-8")
        self.workspace = self.root / "workspace"

    def run_prepare(self, **kw):
        tools = kw.pop("tools", ["detector"])
        return prepare(
            self.workspace,
            self.service,
            self.python,
            self.config,
            [self.data],
            tools,
            **kw,
        )

    def test_guided_mode_requires_binding_and_compatible_service(self):
        self.source["guided_task"] = "largest_field"
        self.config.write_text(json.dumps(self.source), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "task_contract"):
            self.run_prepare()
        image = self.data / "field.png"
        image.touch()
        self.bound_source(image)
        with self.assertRaisesRegex(ValueError, "compatible STAR"):
            self.run_prepare()
        self.assertFalse(self.workspace.exists())

    def test_guided_mode_is_project_scoped(self):
        image = self.data / "field.png"
        image.touch()
        self.source["guided_task"] = "  largest_field  "
        self.source["tool_plugins"] = None
        (self.service / "active_inspect/mcp_runtime/guided.py").touch()
        self.bound_source(image)
        self.run_prepare()
        local = self.workspace / ".rspi"
        server = json.loads((local / "mcp.json").read_text())["mcpServers"]["local-inspection"]
        self.assertEqual(server["exposure"], "direct")
        self.assertEqual(server["toolExposure"], {})
        cfg = json.loads((local / "algorithm-service.json").read_text())
        self.assertEqual(cfg["guided_task"], "largest_field")
        self.assertEqual(cfg["allowed_image_roots"], [str(self.data)])
        self.assertTrue(cfg["require_answer_validation"])
        rspi_cfg = json.loads((local / "rspi.json").read_text())
        self.assertEqual(rspi_cfg["web"]["dataRoots"], [])
        self.assertIn("rs_submit_result", (self.workspace / ".pi/APPEND_SYSTEM.md").read_text(encoding="utf-8"))

        ws_inspect = self.root / "ws-guided-inspect"
        prepare(
            ws_inspect,
            self.service,
            self.python,
            self.config,
            [self.data],
            ["detector"],
            inspect_image=True,
        )
        self.assertEqual(
            json.loads((ws_inspect / ".rspi/rspi.json").read_text())["web"]["dataRoots"],
            [str(self.data)],
        )

    def test_guided_mode_rejects_invalid_profile_task_plugins_and_road_tools(self):
        image = self.data / "field.png"
        image.touch()
        (self.service / "active_inspect/mcp_runtime/guided.py").touch()

        for bad_profile in ("", "   ", None):
            self.source["guided_task"] = bad_profile
            self.bound_source(image)
            with self.assertRaisesRegex(ValueError, "guided_task requires a named profile"):
                self.run_prepare()

        self.source["guided_task"] = "largest_field"
        self.bound_source(image, task_type="road_graph", constraints={})
        with self.assertRaisesRegex(ValueError, "unsupported guided task type"):
            self.run_prepare()

        self.bound_source(image, candidate_regions=[[0, 0, 10, 10]], constraints={})
        with self.assertRaisesRegex(ValueError, "guided_task requires a region"):
            self.run_prepare()

        self.source["tools"]["road_gap_edit"] = {"enabled": True}
        self.bound_source(image)
        with self.assertRaisesRegex(ValueError, "only supports local inspection"):
            self.run_prepare(tools=["road_gap_edit"])
        del self.source["tools"]["road_gap_edit"]

        self.source["tool_plugins"] = ["active_inspect.tools.road_network"]
        self.bound_source(image)
        with self.assertRaisesRegex(ValueError, "only supports local inspection"):
            self.run_prepare()

        for bad_plugins in (123, ["ok", 1]):
            self.source["tool_plugins"] = bad_plugins
            self.bound_source(image)
            with self.assertRaisesRegex(ValueError, "invalid tool_plugins"):
                self.run_prepare()

        self.assertFalse(self.workspace.exists())

    def bound_source(self, image, **overrides):
        task = {
            "image_uri": str(image),
            "question": "Locate the aircraft at the target point",
            "task_type": "single_object_box",
            "target_point": [4, 6],
            "constraints": {"region": [0, 0, 20, 30], "mask_must_not_touch_boundary": True},
            "budgets": {"max_steps": 16, "max_pixels": 3000000, "max_cu": 60},
            **overrides,
        }
        self.config.write_text(json.dumps(dict(self.source, task_contract=task)), encoding="utf-8")
        return task

    def test_isolated_paths_and_cpu_no_credentials(self):
        self.run_prepare(tools=[" detector "])
        cfg = json.loads((self.workspace / ".rspi/algorithm-service.json").read_text(encoding="utf-8"))
        self.assertEqual(cfg["tools"], {"detector": {"enabled": True, "device": "cpu"}})
        self.assertEqual(cfg["allowed_image_roots"], [str(self.data)])
        self.assertTrue(cfg["session_root"].startswith(str(self.workspace)))
        self.assertNotIn("api_key", cfg)
        self.assertEqual(json.loads(self.config.read_text(encoding="utf-8")), self.source)

    def test_scenario_prompt_uses_project_pi_dir_not_legacy_global_append(self):
        self.run_prepare()
        self.assertFalse((self.workspace / ".rspi/APPEND_SYSTEM.md").exists())
        project_append = self.workspace / ".pi/APPEND_SYSTEM.md"
        self.assertTrue(project_append.is_file())
        self.assertIn("asset_inspect_local_image", project_append.read_text(encoding="utf-8"))
        self.assertEqual(stat.S_IMODE(project_append.stat().st_mode), 0o600)

    def test_bound_service_preserves_target_constraints_and_budget(self):
        image = self.data / "input.png"
        image.touch()
        task = self.bound_source(image)
        self.run_prepare()
        cfg = json.loads((self.workspace / ".rspi/algorithm-service.json").read_text(encoding="utf-8"))
        self.assertEqual(cfg["task_contract"], task)
        self.assertTrue(cfg["require_answer_validation"])

    def test_bound_service_allows_road_graph_without_single_region(self):
        image = self.data / "road.png"
        image.touch()
        task = self.bound_source(image, task_type="road_graph", constraints={})
        self.run_prepare()
        cfg = json.loads((self.workspace / ".rspi/algorithm-service.json").read_text(encoding="utf-8"))
        self.assertEqual(cfg["task_contract"], task)

    def test_bound_service_rejects_indirect_path_outside_data_roots(self):
        image = self.data / "outside"
        image.symlink_to(self.config)
        self.bound_source(image)
        with self.assertRaisesRegex(ValueError, "data root"):
            self.run_prepare()
        self.assertFalse(self.workspace.exists())

    def test_missing_or_bad_contract_cannot_enable_unbound_runs(self):
        image = self.data / "input.png"
        image.touch()
        bad_cu = self.bound_source(image)
        bad_cu["budgets"]["max_cu"] = 0
        float_steps = self.bound_source(image)
        float_steps["budgets"]["max_steps"] = 1.5
        missing_region = self.bound_source(image, constraints={})
        for contract in ({}, bad_cu, float_steps, missing_region):
            self.config.write_text(json.dumps(dict(self.source, task_contract=contract)), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "task_contract"):
                self.run_prepare()
        self.assertFalse(self.workspace.exists())

    def test_extensions_are_independent_opt_in_flags(self):
        ws_inspect = self.root / "ws-inspect"
        prepare(ws_inspect, self.service, self.python, self.config, [self.data], ["detector"], inspect_image=True)
        s_inspect = json.loads((ws_inspect / ".rspi/settings.json").read_text(encoding="utf-8"))
        self.assertEqual([Path(p).name for p in s_inspect["extensions"]], ["inspect-image.mjs"])

        ws_publish = self.root / "ws-publish"
        prepare(ws_publish, self.service, self.python, self.config, [self.data], ["detector"], publish_evidence=True)
        s_publish = json.loads((ws_publish / ".rspi/settings.json").read_text(encoding="utf-8"))
        self.assertEqual([Path(p).name for p in s_publish["extensions"]], ["publish-evidence.mjs"])

        self.run_prepare(inspect_image=True, publish_evidence=True)
        s_both = json.loads((self.workspace / ".rspi/settings.json").read_text(encoding="utf-8"))
        self.assertEqual(
            [Path(p).name for p in s_both["extensions"]],
            ["inspect-image.mjs", "publish-evidence.mjs"],
        )
        self.assertTrue(all(Path(p).is_file() for p in s_both["extensions"]))

    def test_provider_validation_checks_missing_provider_and_executable_bit(self):
        missing_provider = dict(self.source, providers={})
        self.config.write_text(json.dumps(missing_provider), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "missing provider"):
            self.run_prepare()

        non_exec = self.root / "not-executable"
        non_exec.write_text("#!/bin/sh\n", encoding="utf-8")
        non_exec.chmod(0o600)
        bad_provider = dict(self.source, providers={"det": {"python": str(non_exec)}})
        self.config.write_text(json.dumps(bad_provider), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "executables"):
            self.run_prepare()
        self.assertFalse(self.workspace.exists())

    def test_existing_workspace_refused(self):
        self.workspace.mkdir()
        marker = self.workspace / "keep"
        marker.write_text("original", encoding="utf-8")
        with self.assertRaises(FileExistsError):
            self.run_prepare()
        self.assertEqual(marker.read_text(encoding="utf-8"), "original")

    def test_venv_python_symlink_is_preserved(self):
        self.run_prepare()
        cfg = json.loads((self.workspace / ".rspi/mcp.json").read_text(encoding="utf-8"))
        self.assertEqual(cfg["mcpServers"]["local-inspection"]["command"], str(self.python))

    def test_worker_limit_survives_dispatcher_override(self):
        self.run_prepare()
        cfg = json.loads((self.workspace / ".rspi/algorithm-service.json").read_text(encoding="utf-8"))
        env = dict(
            os.environ,
            ALI_WORKER_THREADS="4",
            OMP_NUM_THREADS="4",
            VECLIB_MAXIMUM_THREADS="4",
            CUDA_VISIBLE_DEVICES="0",
        )
        command = [
            cfg["providers"]["det"]["python"],
            "-c",
            (
                "import os, json; print(json.dumps([os.environ[k] for k in "
                "('ALI_WORKER_THREADS','OMP_NUM_THREADS','VECLIB_MAXIMUM_THREADS','CUDA_VISIBLE_DEVICES')]))"
            ),
        ]
        result = subprocess.run(command, env=env, check=True, capture_output=True, text=True)
        self.assertEqual(json.loads(result.stdout), ["1", "1", "1", ""])

    def test_bad_resources_rejected_before_writing(self):
        with self.assertRaises(ValueError):
            self.run_prepare(threads=8)
        self.assertFalse(self.workspace.exists())

    def test_environment_contains_no_provider_credentials_and_unifies_threads(self):
        env = service_environment(
            {
                "HOME": "/home/test",
                "PATH": "/bin",
                "DEEPSEEK_API_KEY": "secret",
                "CUSTOM_PROVIDER_TOKEN": "secret",
                "PYTHONPATH": "/another/project",
                "CUDA_VISIBLE_DEVICES": "0",
            },
            self.service,
            2,
        )
        self.assertNotIn("DEEPSEEK_API_KEY", env)
        self.assertNotIn("CUSTOM_PROVIDER_TOKEN", env)
        self.assertEqual(env["PYTHONPATH"], str(self.service))
        self.assertEqual(env["CUDA_VISIBLE_DEVICES"], "")
        self.assertEqual(env["OMP_NUM_THREADS"], "2")
        self.assertEqual(env["VECLIB_MAXIMUM_THREADS"], "2")
        self.assertEqual(env["ALI_WORKER_THREADS"], "2")
        self.assertEqual(env["HF_HUB_OFFLINE"], "1")

    def test_serve_python_resolver_normalizes_relative_symlink_and_rejects_non_exec(self):
        old_cwd = os.getcwd()
        self.addCleanup(os.chdir, old_cwd)
        os.chdir(self.root)
        self.assertEqual(resolve_python_executable("./python3"), str(self.python))

        plain = self.root / "plain.txt"
        plain.write_text("hi", encoding="utf-8")
        plain.chmod(0o600)
        with self.assertRaises(ValueError):
            resolve_python_executable(str(plain))


if __name__ == "__main__":
    unittest.main()
