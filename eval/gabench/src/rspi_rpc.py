from __future__ import annotations

import json
import os
import queue
import shutil
import subprocess
import threading
import time
from collections import Counter
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any


@dataclass
class ToolCallRecord:
    tool_call_id: str
    tool_name: str
    args: dict[str, Any] = field(default_factory=dict)
    is_error: bool = False
    started_at: float = 0.0
    ended_at: float = 0.0


@dataclass
class AgentRunResult:
    task_id: int
    status: str  # completed | max_turns | timeout | error
    duration_s: float
    turns: int
    usage: dict[str, Any]
    session_stats: dict[str, Any] | None
    tool_calls: list[dict[str, Any]]
    diagnostics: dict[str, Any]
    final_text: str
    error_message: str | None = None


def prepare_isolated_agent_dir(src_agent_dir: Path, target_dir: Path) -> Path:
    """Create an isolated PI_CODING_AGENT_DIR with auth/models/prompts reused and MCP disabled."""
    target_dir.mkdir(parents=True, exist_ok=True)
    for name in ("models.json", "auth.json", "SYSTEM.md", "agents"):
        src = src_agent_dir / name
        dst = target_dir / name
        if dst.is_symlink() or dst.is_file():
            dst.unlink()
        elif dst.is_dir():
            shutil.rmtree(dst)
        if src.exists():
            os.symlink(src.resolve(), dst)

    legacy_append = target_dir / "APPEND_SYSTEM.md"
    if legacy_append.is_symlink() or legacy_append.is_file():
        legacy_append.unlink()

    (target_dir / "mcp.json").write_text(
        json.dumps({"autoEnableCodemode": False, "mcpServers": {}}, indent=2) + "\n",
        encoding="utf-8",
    )
    (target_dir / "settings.json").write_text(
        json.dumps({"sessionDir": ".pi/sessions"}, indent=2) + "\n",
        encoding="utf-8",
    )
    (target_dir / "rspi.json").write_text(
        json.dumps(
            {
                "language": "zh-CN",
                "permissions": {
                    "rules": [
                        {"tool": "bash", "action": "allow"},
                        {"tool": "write", "action": "allow"},
                        {"tool": "edit", "action": "allow"},
                    ],
                    "bashAllowlist": ["ls", "cat", "head", "gdalinfo", "file", "du"],
                },
                "imageBudget": {"keep": 2, "slack": 2},
                "memory": {"reflectOnSessionEnd": False},
                "subagent": {"maxTasks": 8, "maxConcurrency": 4},
                "limits": {"geoIndexMaxPixels": 16000000},
                "web": {"dataRoots": []},
                "map": {"tiandituStyle": "vec"},
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    return target_dir


def _empty_usage() -> dict[str, Any]:
    return {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0,
        "totalTokens": 0,
        "cost": {"input": 0.0, "output": 0.0, "cacheRead": 0.0, "cacheWrite": 0.0, "total": 0.0},
    }


def _add_usage(target: dict[str, Any], delta: dict[str, Any] | None) -> None:
    if not isinstance(delta, dict):
        return
    for key in ("input", "output", "cacheRead", "cacheWrite", "totalTokens"):
        target[key] += int(delta.get(key) or 0)
    cost = delta.get("cost")
    if isinstance(cost, dict):
        for key in ("input", "output", "cacheRead", "cacheWrite", "total"):
            target["cost"][key] += float(cost.get(key) or 0.0)


def _auto_ui_response(event: dict[str, Any]) -> tuple[dict[str, Any] | None, str | None]:
    method = event.get("method")
    req_id = event.get("id")
    if not isinstance(req_id, str):
        return None, None
    if method == "select":
        options = event.get("options") or []
        chosen = "执行" if "执行" in options else (options[0] if options else "")
        return {"type": "extension_ui_response", "id": req_id, "value": chosen}, f"select:{chosen}"
    if method == "confirm":
        return {"type": "extension_ui_response", "id": req_id, "confirmed": True}, "confirm:true"
    if method in ("input", "editor"):
        return {"type": "extension_ui_response", "id": req_id, "cancelled": True}, f"{method}:cancelled"
    return None, None


_READONLY_BASH_BINS = {"ls", "du", "head", "cat", "wc", "file", "pwd", "stat", "gdalinfo"}


def _is_readonly_dir_bash(tc: ToolCallRecord) -> bool:
    if tc.tool_name != "bash":
        return False
    cmd = str(tc.args.get("command") or "").strip()
    if not cmd or any(tok in cmd for tok in (">", "<<", ";", "|", "`", "$(", "python", "node")):
        return False
    segments = [seg.strip() for seg in cmd.split("&&") if seg.strip()]
    if not segments:
        return False
    for seg in segments:
        first = seg.split()[0].rsplit("/", 1)[-1]
        if first not in _READONLY_BASH_BINS:
            return False
    return True


def compute_diagnostics(
    tool_calls: list[ToolCallRecord],
    plan_status: str | None,
    ui_decisions: list[str],
) -> dict[str, Any]:
    counts = Counter(tc.tool_name for tc in tool_calls)
    inspect_tools = {"geo_inspect", "geo_vector_io", "geo_band_stats", "geo_coords", "asset_info"}
    act_tools = {"plan_create", "bash", "write", "edit", "geo_index", "geo_vector_measure", "geo_vector_relate"}

    first_inspect_idx = next((i for i, tc in enumerate(tool_calls) if tc.tool_name in inspect_tools), None)
    first_act_idx = next(
        (i for i, tc in enumerate(tool_calls) if tc.tool_name in act_tools and not _is_readonly_dir_bash(tc)),
        None,
    )
    inspected_before_act = (
        first_inspect_idx is not None and (first_act_idx is None or first_inspect_idx < first_act_idx)
    )

    visual_self_check = any(
        tc.tool_name == "geo_view"
        or (tc.tool_name == "read" and str(tc.args.get("path", "")).lower().endswith((".png", ".jpg", ".jpeg")))
        for tc in tool_calls
    )

    bash_errors = 0
    saw_bash_error = False
    bash_recovered = False
    for tc in tool_calls:
        if tc.tool_name == "bash":
            if tc.is_error:
                bash_errors += 1
                saw_bash_error = True
            elif saw_bash_error:
                bash_recovered = True

    return {
        "total_tool_calls": len(tool_calls),
        "tool_counts": dict(counts),
        "geo_asset_calls": sum(v for k, v in counts.items() if k.startswith(("geo_", "asset_"))),
        "bash_calls": counts.get("bash", 0),
        "mcp_calls": sum(v for k, v in counts.items() if k.startswith("mcp__")),
        "plan_create_calls": counts.get("plan_create", 0),
        "plan_final_status": plan_status,
        "plan_completed": counts.get("plan_create", 0) > 0 and plan_status == "done",
        "dispatch_calls": counts.get("dispatch", 0),
        "used_geo_inspect": counts.get("geo_inspect", 0) > 0,
        "inspected_before_act": inspected_before_act,
        "visual_self_check": visual_self_check,
        "bash_errors": bash_errors,
        "bash_recovered": bash_recovered,
        "ui_decisions": ui_decisions,
    }


def _send_json(proc: subprocess.Popen[str], payload: dict[str, Any]) -> None:
    if proc.stdin and not proc.stdin.closed:
        proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
        proc.stdin.flush()


def _reader_worker(stream: Any, out_q: queue.Queue[str | None]) -> None:
    try:
        for line in stream:
            out_q.put(line)
    finally:
        out_q.put(None)


def run_task_via_rpc(
    task_id: int,
    prompt: str,
    workspace_dir: Path,
    agent_dir: Path,
    trace_path: Path,
    meta_path: Path,
    cli_bin: Path,
    venv_bin: Path | None = None,
    mpl_config_dir: Path | None = None,
    model: str | None = None,
    thinking: str | None = None,
    max_turns: int = 25,
    timeout_s: float = 300.0,
    node_bin: str = "node",
    extra_cli_args: list[str] | None = None,
) -> AgentRunResult:
    """Execute one benchmark task against `rspi --mode rpc` and collect trace + metrics."""
    trace_path.parent.mkdir(parents=True, exist_ok=True)
    meta_path.parent.mkdir(parents=True, exist_ok=True)

    cmd = [node_bin, str(cli_bin)]
    if extra_cli_args is not None:
        cmd.extend(extra_cli_args)
    else:
        cmd.extend(["--mode", "rpc", "--no-session", "--approve"])
        if model:
            cmd.extend(["--model", model])
        if thinking:
            cmd.extend(["--thinking", thinking])

    env = os.environ.copy()
    env["PI_CODING_AGENT_DIR"] = str(agent_dir.resolve())
    env["MPLBACKEND"] = "Agg"
    if mpl_config_dir is not None:
        mpl_config_dir.mkdir(parents=True, exist_ok=True)
        env["MPLCONFIGDIR"] = str(mpl_config_dir.resolve())
    if venv_bin is not None:
        env["PATH"] = f"{venv_bin.resolve()}{os.pathsep}{env.get('PATH', '')}"

    start_ts = time.monotonic()
    proc = subprocess.Popen(
        cmd,
        cwd=str(workspace_dir.resolve()),
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        bufsize=1,
    )

    line_q: queue.Queue[str | None] = queue.Queue()
    reader = threading.Thread(target=_reader_worker, args=(proc.stdout, line_q), daemon=True)
    reader.start()

    stderr_chunks: list[str] = []
    def _stderr_worker() -> None:
        assert proc.stderr is not None
        for chunk in proc.stderr:
            stderr_chunks.append(chunk)
    err_reader = threading.Thread(target=_stderr_worker, daemon=True)
    err_reader.start()

    usage = _empty_usage()
    session_stats: dict[str, Any] | None = None
    tool_calls: list[ToolCallRecord] = []
    active_tools: dict[str, ToolCallRecord] = {}
    ui_decisions: list[str] = []
    turns = 0
    plan_status: str | None = None
    final_text = ""
    stop_status: str | None = None
    error_message: str | None = None
    last_stop_reason: str | None = None
    auto_retry_failed = False

    handshake_done = False
    abort_sent = False
    abort_deadline: float | None = None
    settled = False
    agent_end_at: float | None = None
    stats_requested = False
    stats_deadline: float | None = None

    try:
        _send_json(proc, {"id": "init_1", "type": "get_state"})

        with open(trace_path, "w", encoding="utf-8") as trace_f:
            while True:
                now = time.monotonic()
                if not abort_sent and (now - start_ts) >= timeout_s:
                    stop_status = "timeout"
                    error_message = f"Task exceeded wall-clock timeout ({timeout_s}s)"
                    try:
                        _send_json(proc, {"id": "abort_1", "type": "abort"})
                    except OSError:
                        pass
                    abort_sent = True
                    abort_deadline = now + 5.0

                if abort_sent and abort_deadline is not None and now >= abort_deadline:
                    break
                if stats_requested and stats_deadline is not None and now >= stats_deadline:
                    break
                if agent_end_at is not None and not settled and not stats_requested and (now - agent_end_at) >= 3.0:
                    try:
                        _send_json(proc, {"id": "stats_1", "type": "get_session_stats"})
                        stats_requested = True
                        stats_deadline = now + 3.0
                    except OSError:
                        break

                try:
                    raw_line = line_q.get(timeout=0.25)
                except queue.Empty:
                    if proc.poll() is not None and line_q.empty():
                        break
                    continue

                if raw_line is None:
                    break

                stripped = raw_line.strip()
                if not stripped:
                    continue
                trace_f.write(stripped + "\n")
                trace_f.flush()

                try:
                    event = json.loads(stripped)
                except json.JSONDecodeError:
                    continue

                etype = event.get("type")
                if etype == "extension_ui_request":
                    reply, note = _auto_ui_response(event)
                    if reply is not None:
                        _send_json(proc, reply)
                        if note:
                            ui_decisions.append(note)
                    continue

                if etype == "response":
                    rid = event.get("id")
                    if rid == "init_1":
                        if not event.get("success", False):
                            stop_status = "error"
                            error_message = str(event.get("error") or "get_state failed")
                            break
                        handshake_done = True
                        _send_json(proc, {"id": "prompt_1", "type": "prompt", "message": prompt})
                    elif rid == "prompt_1" and not event.get("success", True):
                        stop_status = "error"
                        error_message = str(event.get("error") or "prompt failed")
                        break
                    elif rid == "stats_1":
                        if event.get("success"):
                            session_stats = event.get("data")
                        break
                    continue

                if not handshake_done:
                    continue

                if etype == "turn_start":
                    turns += 1
                    if turns > max_turns and not abort_sent:
                        stop_status = "max_turns"
                        error_message = f"Exceeded max_turns ({max_turns})"
                        _send_json(proc, {"id": "abort_1", "type": "abort"})
                        abort_sent = True
                        abort_deadline = time.monotonic() + 5.0

                elif etype == "tool_execution_start":
                    tc_id = str(event.get("toolCallId") or f"tc_{len(tool_calls)}")
                    rec = ToolCallRecord(
                        tool_call_id=tc_id,
                        tool_name=str(event.get("toolName") or "unknown"),
                        args=event.get("args") if isinstance(event.get("args"), dict) else {},
                        started_at=time.monotonic() - start_ts,
                    )
                    active_tools[tc_id] = rec
                    tool_calls.append(rec)

                elif etype == "tool_execution_end":
                    tc_id = str(event.get("toolCallId") or "")
                    rec = active_tools.get(tc_id)
                    if rec is not None:
                        rec.is_error = bool(event.get("isError", False))
                        rec.ended_at = time.monotonic() - start_ts

                elif etype == "entry_appended":
                    entry = event.get("entry") or {}
                    if entry.get("type") == "custom" and entry.get("customType") == "rspi-task":
                        data = entry.get("data") or {}
                        if isinstance(data, dict) and "status" in data:
                            plan_status = str(data["status"])

                elif etype == "message_end":
                    msg = event.get("message") or {}
                    if msg.get("role") == "assistant":
                        _add_usage(usage, msg.get("usage"))
                        last_stop_reason = msg.get("stopReason")
                        if last_stop_reason == "error":
                            error_message = str(msg.get("errorMessage") or "assistant stopReason=error")
                        parts = [
                            c.get("text", "")
                            for c in (msg.get("content") or [])
                            if isinstance(c, dict) and c.get("type") == "text"
                        ]
                        joined = "\n".join(p for p in parts if p).strip()
                        if joined:
                            final_text = joined

                elif etype == "auto_retry_end":
                    if event.get("success") is False:
                        auto_retry_failed = True
                        if event.get("finalError"):
                            error_message = str(event["finalError"])

                elif etype == "agent_end":
                    if event.get("willRetry") is False:
                        agent_end_at = time.monotonic()

                elif etype == "agent_settled":
                    settled = True
                    if stop_status is None:
                        if event.get("aborted") or auto_retry_failed or last_stop_reason == "error":
                            stop_status = "error"
                        else:
                            stop_status = "completed"
                    if not stats_requested:
                        _send_json(proc, {"id": "stats_1", "type": "get_session_stats"})
                        stats_requested = True
                        stats_deadline = time.monotonic() + 3.0
    finally:
        if proc.stdin and not proc.stdin.closed:
            try:
                proc.stdin.close()
            except OSError:
                pass
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=3)
        reader.join(timeout=1)
        err_reader.join(timeout=1)

    if stop_status is None:
        if proc.returncode not in (0, None):
            stop_status = "error"
            stderr_tail = "".join(stderr_chunks)[-1500:].strip()
            error_message = error_message or stderr_tail or f"Process exited with code {proc.returncode}"
        else:
            stop_status = "completed"

    duration_s = round(time.monotonic() - start_ts, 2)
    diagnostics = compute_diagnostics(tool_calls, plan_status, ui_decisions)
    tc_dicts = [asdict(tc) for tc in tool_calls]

    result = AgentRunResult(
        task_id=task_id,
        status=stop_status,
        duration_s=duration_s,
        turns=turns,
        usage=usage,
        session_stats=session_stats,
        tool_calls=tc_dicts,
        diagnostics=diagnostics,
        final_text=final_text,
        error_message=error_message,
    )
    meta_path.write_text(json.dumps(asdict(result), indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return result
