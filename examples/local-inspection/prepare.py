"""Prepare an opt-in RSPi workspace; never install models or change global settings."""
from __future__ import annotations

import argparse
import copy
import json
import math
import os
from pathlib import Path

HERE = Path(__file__).resolve().parent
THREAD_ENV_VARS = (
    "OMP_NUM_THREADS",
    "MKL_NUM_THREADS",
    "OPENBLAS_NUM_THREADS",
    "NUMEXPR_NUM_THREADS",
    "VECLIB_MAXIMUM_THREADS",
    "ALI_WORKER_THREADS",
)


def write_json(path: Path, value) -> None:
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    path.chmod(0o600)


def write_text_private(path: Path, text: str) -> None:
    path.write_text(text, encoding="utf-8")
    path.chmod(0o600)


def worker_launcher(path: Path, python: str, threads: int) -> None:
    # The external WorkerManager overwrites OMP/MKL/ALI_WORKER_THREADS with 4.
    # Apply the workspace limit at the actual worker entry, after that overwrite.
    source = (
        "#!/usr/bin/env python3\n"
        "import os, sys\n"
        "env = dict(os.environ)\n"
        f"for name in {THREAD_ENV_VARS!r}:\n"
        f"    env[name] = {json.dumps(str(threads))}\n"
        "env['CUDA_VISIBLE_DEVICES'] = ''\n"
        f"python = {json.dumps(str(python))}\n"
        "os.execve(python, [python, *sys.argv[1:]], env)\n"
    )
    path.write_text(source, encoding="utf-8")
    path.chmod(0o700)


def _is_positive_int(value) -> bool:
    return type(value) is int and value > 0


def _is_positive_finite(value) -> bool:
    return type(value) in (int, float) and math.isfinite(value) and value > 0


def _validate_task_contract(raw_contract, roots: list[str]) -> dict:
    contract = copy.deepcopy(raw_contract)
    if not isinstance(contract, dict) or not all(
        contract.get(key) for key in ("image_uri", "question", "task_type", "budgets")
    ):
        raise ValueError("incomplete task_contract")
    image_uri = contract["image_uri"]
    if not isinstance(image_uri, str):
        raise ValueError("task_contract image must be an existing file under a data root")
    image = Path(image_uri)
    if (
        not image.is_absolute()
        or not image.is_file()
        or not any(image.resolve().is_relative_to(Path(root)) for root in roots)
    ):
        raise ValueError("task_contract image must be an existing file under a data root")
    budget = contract["budgets"]
    if (
        not isinstance(budget, dict)
        or not _is_positive_int(budget.get("max_steps"))
        or not _is_positive_int(budget.get("max_pixels"))
        or not _is_positive_finite(budget.get("max_cu"))
    ):
        raise ValueError("invalid task_contract budget")
    constraints = contract.get("constraints")
    task_type = contract["task_type"]
    requires_region = task_type != "road_graph" and not contract.get("candidate_regions")
    if constraints is not None and not isinstance(constraints, dict):
        raise ValueError("invalid task_contract constraints")
    if requires_region and (not isinstance(constraints, dict) or not constraints.get("region")):
        raise ValueError("missing task_contract region")
    return contract


def prepare(
    workspace,
    service_root,
    python,
    config_path,
    data_roots,
    tool_names,
    threads: int = 1,
    publish_evidence: bool = False,
    inspect_image: bool = False,
) -> Path:
    workspace = Path(workspace).expanduser().resolve()
    service_root = Path(service_root).expanduser().resolve()
    # Keep the virtualenv executable path: resolving its symlink loses that environment.
    python = Path(os.path.abspath(Path(python).expanduser()))
    config_path = Path(config_path).expanduser().resolve()
    if not (service_root / "active_inspect/mcp_runtime/server.py").is_file():
        raise ValueError("service_root must contain the deployed active_inspect MCP server")
    if not python.is_file() or not os.access(python, os.X_OK):
        raise ValueError("python must be the external service executable")
    if not 1 <= threads <= 4:
        raise ValueError("threads must be between 1 and 4")
    roots = [str(Path(p).expanduser().resolve(strict=True)) for p in data_roots]
    if not roots or any(not Path(p).is_dir() for p in roots):
        raise ValueError("provide at least one existing data directory")

    source = json.loads(config_path.read_text(encoding="utf-8"))
    source_tools = source.get("tools")
    if not isinstance(source_tools, dict):
        raise ValueError("external service configuration must define a tools map")
    names = list(dict.fromkeys(name.strip() for name in tool_names if isinstance(name, str) and name.strip()))
    if not names or any(name not in source_tools for name in names):
        raise ValueError("select explicit tools present in the external service configuration")

    config = {
        k: copy.deepcopy(source[k])
        for k in ("pricing", "closing", "parameter_locks", "tool_plugins")
        if k in source
    }
    # The service enforces these fields even when the caller supplies weaker constraints.
    # Never silently turn a bound source into a general-purpose workspace.
    if "task_contract" in source:
        config["task_contract"] = _validate_task_contract(source["task_contract"], roots)

    guided = source.get("guided_task")
    if "guided_task" in source:
        if not isinstance(guided, str) or not guided.strip() or "task_contract" not in config:
            raise ValueError("guided_task requires a named profile and a task_contract")
        guided = guided.strip()
        if not (service_root / "active_inspect/mcp_runtime/guided.py").is_file():
            raise ValueError("guided_task requires a compatible STAR service")
        task = config["task_contract"]
        if task["task_type"] not in ("region_detection", "single_object_box", "counting"):
            raise ValueError("unsupported guided task type")
        if not (task.get("constraints") or {}).get("region"):
            raise ValueError("guided_task requires a region")
        tool_plugins = config.get("tool_plugins")
        if tool_plugins is not None and (
            not isinstance(tool_plugins, list) or not all(isinstance(p, str) for p in tool_plugins)
        ):
            raise ValueError("external service configuration has invalid tool_plugins")
        if any(name.startswith("road_") for name in names) or "active_inspect.tools.road_network" in (tool_plugins or []):
            raise ValueError("guided_task only supports local inspection")
        config["guided_task"] = guided

    config["tools"] = {}
    for name in names:
        tool_cfg = copy.deepcopy(source_tools[name])
        if not isinstance(tool_cfg, dict):
            raise ValueError(f"invalid configuration for tool {name}")
        tool_cfg["enabled"] = True
        if "device" in tool_cfg:
            tool_cfg["device"] = "cpu"
        config["tools"][name] = tool_cfg

    source_tool_providers = source.get("tool_providers", {})
    if not isinstance(source_tool_providers, dict):
        raise ValueError("external service configuration has invalid tool_providers")
    config["tool_providers"] = {n: p for n, p in source_tool_providers.items() if n in names}
    providers = set(config["tool_providers"].values())
    source_providers = source.get("providers")
    if providers and not isinstance(source_providers, dict):
        raise ValueError("external service configuration must define providers")
    config["providers"] = {}
    for provider_name in providers:
        if provider_name not in source_providers or not isinstance(source_providers[provider_name], dict):
            raise ValueError(f"missing provider configuration: {provider_name}")
        provider_cfg = copy.deepcopy(source_providers[provider_name])
        provider_python = provider_cfg.get("python")
        if (
            not isinstance(provider_python, str)
            or not Path(provider_python).is_absolute()
            or ".." in Path(provider_python).parts
            or not Path(provider_python).is_file()
            or not os.access(provider_python, os.X_OK)
        ):
            raise ValueError("provider python paths must be absolute existing executables")
        config["providers"][provider_name] = provider_cfg

    config.update(
        session_root=str(workspace / "outputs/local-inspection/sessions"),
        allowed_image_roots=roots,
        worker_timeout_s=120,
        require_answer_validation=True,
        response_mode="compact",
    )

    # Exclusive creation prevents replacing another project's settings or outputs.
    workspace.mkdir(parents=True, exist_ok=False)
    agent_dir = workspace / ".rspi"
    agent_dir.mkdir(mode=0o700)
    project_pi_dir = workspace / ".pi"
    project_pi_dir.mkdir(mode=0o700)
    launchers = agent_dir / "workers"
    launchers.mkdir(mode=0o700)
    for index, provider in enumerate(config["providers"].values()):
        launcher = launchers / f"provider-{index}.py"
        worker_launcher(launcher, provider["python"], threads)
        provider["python"] = str(launcher)

    write_json(agent_dir / "algorithm-service.json", config)
    write_json(
        agent_dir / "mcp.json",
        {
            "autoEnableCodemode": False,
            "mcpServers": {
                "local-inspection": {
                    "command": str(python),
                    "args": [
                        str(HERE / "serve.py"),
                        "--service-root",
                        str(service_root),
                        "--python",
                        str(python),
                        "--config",
                        str(agent_dir / "algorithm-service.json"),
                        "--threads",
                        str(threads),
                    ],
                    "exposure": "direct" if guided else "deferred",
                    "toolExposure": {} if guided else {
                        n: "direct"
                        for n in (
                            "rs_algorithm_catalog",
                            "rs_inspection_start",
                            "rs_inspection_status",
                            "rs_inspection_finish",
                            "rs_inspection_validate_answer",
                            "rs_inspection_result",
                        )
                    },
                    "timeout": 150,
                    "description": "Optional local inspection algorithms; CPU only, explicit data roots and isolated receipts.",
                }
            },
        },
    )

    extensions: list[str] = []
    if inspect_image:
        extensions.append(str(HERE / "inspect-image.mjs"))
    if publish_evidence:
        extensions.append(str(HERE / "publish-evidence.mjs"))
    settings: dict[str, object] = {"sessionDir": str(workspace / ".pi/sessions")}
    if extensions:
        settings["extensions"] = extensions
    write_json(agent_dir / "settings.json", settings)
    write_json(
        agent_dir / "rspi.json",
        {
            "language": "zh-CN",
            "web": {"dataRoots": [] if (guided and not inspect_image) else roots},
            "subagent": {"maxTasks": 1, "maxConcurrency": 1},
        },
    )
    # Place scenario instructions in project-scoped .pi/APPEND_SYSTEM.md so RSPi's
    # project trust boundary applies and rspi doctor does not flag a legacy global file.
    instructions = "GUIDED.md" if guided else "SCENARIO.md"
    write_text_private(project_pi_dir / "APPEND_SYSTEM.md", (HERE / instructions).read_text(encoding="utf-8"))
    write_json(
        workspace / "integration.json",
        {
            "agent_dir": str(agent_dir),
            "service_config": str(agent_dir / "algorithm-service.json"),
            "service_root": str(service_root),
            "selected_tools": names,
            "threads": threads,
            "extensions": extensions,
            "note": "No model, data, credentials or global RSPi settings were copied. CPU only.",
        },
    )
    return workspace


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", required=True)
    parser.add_argument("--service-root", required=True)
    parser.add_argument("--python", required=True)
    parser.add_argument("--service-config", required=True)
    parser.add_argument("--data-root", action="append", required=True)
    parser.add_argument(
        "--tools",
        required=True,
        help="Comma-separated configured tool names; core crop/overview/merge remain available",
    )
    parser.add_argument("--threads", type=int, default=1)
    parser.add_argument(
        "--inspect-image",
        action="store_true",
        help="Enable the optional RSPi PNG metadata inspection extension",
    )
    parser.add_argument(
        "--publish-evidence",
        action="store_true",
        help="Enable the optional RSPi evidence publishing extension",
    )
    args = parser.parse_args()
    root = prepare(
        args.workspace,
        args.service_root,
        args.python,
        args.service_config,
        args.data_root,
        args.tools.split(","),
        args.threads,
        publish_evidence=args.publish_evidence,
        inspect_image=args.inspect_image,
    )
    print(json.dumps({"workspace": str(root), "agent_dir": str(root / ".rspi")}, ensure_ascii=False))


if __name__ == "__main__":
    main()
