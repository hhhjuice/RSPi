from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest
from PIL import Image, ImageDraw

from src.dataset import (
    PRESETS,
    TaskSpec,
    build_prompt,
    extract_input_refs,
    load_tasks,
    prepare_workspace,
)
from src.report import build_summary, make_record, write_reports
from src.rspi_rpc import prepare_isolated_agent_dir, run_task_via_rpc
from src.scorer import (
    calculate_categorical_score,
    extract_judge_json,
    locate_output_file,
    precheck_png,
    score_csv_task,
    score_json_check,
    stitch_images,
)

DATASET_ROOT = Path(os.environ.get("GABENCH_DATASET_ROOT") or (Path(__file__).resolve().parents[4] / "Datasets" / "GABench"))


@pytest.mark.skipif(not DATASET_ROOT.exists(), reason="GABench dataset not present")
def test_all_53_tasks_and_presets_integrity() -> None:
    csv_path = DATASET_ROOT / "benchmark" / "benchmark.csv"
    all_tasks = load_tasks(csv_path, preset="all")
    assert len(all_tasks) == 53

    smoke = load_tasks(csv_path, preset="smoke5")
    assert [t.id for t in smoke] == PRESETS["smoke5"]

    strat = load_tasks(csv_path, preset="stratified18")
    assert len(strat) == 18
    assert len({t.domain for t in strat}) == 6

    for task in all_tasks:
        refs = extract_input_refs(task)
        assert refs, f"Task {task.id} has no input refs"
        for ref in refs:
            assert not ref.startswith("dataset/result"), f"Leaked result ref in Task {task.id}: {ref}"
            assert (DATASET_ROOT / ref).exists(), f"Missing input {ref} for Task {task.id}"


@pytest.mark.skipif(not DATASET_ROOT.exists(), reason="GABench dataset not present")
def test_prepare_workspace_isolates_ground_truth_and_clones_companions(tmp_path: Path) -> None:
    csv_path = DATASET_ROOT / "benchmark" / "benchmark.csv"
    task5 = load_tasks(csv_path, ids=[5])[0]  # Uses shapefile High_Blood_Level_Results.shp
    ws = tmp_path / "ws-5"
    cloned = prepare_workspace(task5, DATASET_ROOT, ws)
    assert cloned
    assert not (ws / "dataset" / "result").exists()

    cloned_names = {p.name for p in cloned}
    assert "High_Blood_Level_Results.shp" in cloned_names
    assert "High_Blood_Level_Results.dbf" in cloned_names
    assert "High_Blood_Level_Results.shx" in cloned_names
    ws_resolved = ws.resolve()
    for p in cloned:
        assert ws_resolved in p.resolve().parents


def test_build_prompt_does_not_leak_thresholds() -> None:
    t27 = TaskSpec(
        id=27,
        domain="Geostatistical Analysis",
        task_description="Predict flow and compute MSE.",
        data_description="dataset/od.csv: OD flows.",
        drawing_style="no style",
        toolchain_length=8,
        result="CHECK:JSON_VALUE:model_performance.json:mse:<6000",
    )
    prompt = build_prompt(t27)
    assert "model_performance.json" in prompt
    assert '"mse"' in prompt
    assert "<6000" not in prompt
    assert "CHECK:" not in prompt
    assert "Required Visualization Style" not in prompt

    t42 = TaskSpec(
        id=42,
        domain="3D Modeling and Analysis",
        task_description="Run 3D LOS.",
        data_description="dataset/buildings.shp: solids.",
        drawing_style="no style",
        toolchain_length=5,
        result="CHECK:JSON_VALUE:los_stats.json:visible:==True",
    )
    p42 = build_prompt(t42)
    assert "los_stats.json" in p42
    assert '"visible"' in p42
    assert "==True" not in p42


def test_prepare_isolated_agent_dir(tmp_path: Path) -> None:
    src = tmp_path / "src_rspi"
    src.mkdir()
    (src / "models.json").write_text('{"providers":{}}', encoding="utf-8")
    (src / "auth.json").write_text("{}", encoding="utf-8")
    (src / "mcp.json").write_text('{"mcpServers":{"my-mcp":{"enabled":true}}}', encoding="utf-8")
    (src / "SYSTEM.md").write_text("custom prompt", encoding="utf-8")
    (src / "agents").mkdir()

    dst = tmp_path / "isolated"
    dst.mkdir()
    legacy_append_src = tmp_path / "legacy_append.md"
    legacy_append_src.write_text("legacy append", encoding="utf-8")
    os.symlink(legacy_append_src, dst / "APPEND_SYSTEM.md")
    prepare_isolated_agent_dir(src, dst)
    assert not (dst / "APPEND_SYSTEM.md").exists()
    assert not (dst / "APPEND_SYSTEM.md").is_symlink()

    mcp = json.loads((dst / "mcp.json").read_text(encoding="utf-8"))
    assert mcp["mcpServers"] == {}
    rspi_cfg = json.loads((dst / "rspi.json").read_text(encoding="utf-8"))
    assert set(rspi_cfg.keys()) == {
        "language",
        "permissions",
        "imageBudget",
        "memory",
        "subagent",
        "limits",
        "web",
        "map",
    }
    assert set(rspi_cfg["permissions"].keys()) == {"rules", "bashAllowlist"}
    assert rspi_cfg["memory"]["reflectOnSessionEnd"] is False
    assert any(r["tool"] == "bash" and r["action"] == "allow" for r in rspi_cfg["permissions"]["rules"])
    assert (dst / "models.json").is_symlink()
    assert (dst / "auth.json").is_symlink()
    assert (dst / "SYSTEM.md").is_symlink()
    assert (dst / "SYSTEM.md").read_text(encoding="utf-8") == "custom prompt"
    assert (dst / "agents").is_symlink()
    assert {p.name for p in dst.iterdir()} == {
        "models.json",
        "auth.json",
        "SYSTEM.md",
        "agents",
        "mcp.json",
        "settings.json",
        "rspi.json",
    }

    # Without custom SYSTEM.md in source, isolated dir omits it so built-in SYSTEM.md takes effect
    (src / "SYSTEM.md").unlink()
    dst_default = tmp_path / "isolated_default"
    prepare_isolated_agent_dir(src, dst_default)
    assert not (dst_default / "SYSTEM.md").exists()


def test_json_csv_and_png_scorers(tmp_path: Path) -> None:
    # JSON checks (including ignoring dataset/)
    ws = tmp_path / "ws"
    (ws / "dataset").mkdir(parents=True)
    (ws / "dataset" / "model_performance.json").write_text('{"mse": 1}', encoding="utf-8")
    found, sc, _, _ = score_json_check("CHECK:JSON_VALUE:model_performance.json:mse:<6000", ws)
    assert not found and sc == 0.0

    (ws / "model_performance.json").write_text('{"mse": 4200.5}', encoding="utf-8")
    found, sc, _, path = score_json_check("CHECK:JSON_VALUE:model_performance.json:mse:<6000", ws)
    assert found and sc == 100.0 and path == ws / "model_performance.json"

    (ws / "sub").mkdir()
    (ws / "sub" / "my_rf_auc_metrics.json").write_text('{"roc_auc": 0.93}', encoding="utf-8")
    found, sc, _, _ = score_json_check("CHECK:JSON_VALUE:*rf_auc_metrics.json:roc_auc:>=0.9", ws)
    assert found and sc == 100.0

    (ws / "los_stats.json").write_text('{"visible": true}', encoding="utf-8")
    found, sc, _, _ = score_json_check("CHECK:JSON_VALUE:los_stats.json:visible:==True", ws)
    assert found and sc == 100.0

    # CSV checks
    gt_csv = tmp_path / "gt.csv"
    gt_csv.write_text("percentage_deforestation\n0.4793110356552816\n", encoding="utf-8")
    pred_csv = tmp_path / "pred.csv"
    pred_csv.write_text("percentage_deforestation\n0.475\n", encoding="utf-8")
    sc_csv, _, extra = score_csv_task(gt_csv, pred_csv)
    assert sc_csv == 100.0 and extra["rel_error"] < 0.02

    pred_csv.write_text("percentage_deforestation\n47.9\n", encoding="utf-8")
    sc_pct, _, extra_pct = score_csv_task(gt_csv, pred_csv)
    assert sc_pct == 100.0 and abs(extra_pct["pred_norm"] - 0.479) < 1e-6

    pred_csv.write_text("percentage_deforestation\n0.1\n", encoding="utf-8")
    sc_bad, _, _ = score_csv_task(gt_csv, pred_csv)
    assert sc_bad == 0.0

    # PNG precheck & stitch
    blank = tmp_path / "blank.png"
    Image.new("RGB", (300, 300), (255, 255, 255)).save(blank)
    ok_blank, _ = precheck_png(blank)
    assert not ok_blank

    tiny = tmp_path / "tiny.png"
    Image.new("RGB", (50, 50), (10, 20, 30)).save(tiny)
    ok_tiny, _ = precheck_png(tiny)
    assert not ok_tiny

    good = tmp_path / "good.png"
    im = Image.new("RGB", (300, 240), (255, 255, 255))
    draw = ImageDraw.Draw(im)
    draw.rectangle([20, 20, 180, 180], fill=(200, 30, 30))
    im.save(good)
    ok_good, _ = precheck_png(good)
    assert ok_good

    stitched = stitch_images(good, good, tmp_path / "comp.jpg")
    assert stitched.is_file() and stitched.stat().st_size > 0

    assert calculate_categorical_score("EXACT", "PERFECT") == 100
    assert calculate_categorical_score("EXACT", "MINOR_DIFF") == 90
    assert calculate_categorical_score("ACCEPTABLE", "MISMATCH") == 50
    assert calculate_categorical_score("FAILURE", "NA") == 0

    parsed = extract_judge_json(
        "Step 1 analysis...\n```json\n{\"data_category\": \"EXACT\", \"style_category\": \"MINOR_DIFF\", \"reason\": \"ok\"}\n```"
    )
    assert parsed["data_category"] == "EXACT"
    assert parsed["style_category"] == "MINOR_DIFF"

    # locate_output_file prefers root over outputs/
    (ws / "outputs" / "t1").mkdir(parents=True)
    (ws / "outputs" / "t1" / "map.png").write_bytes(b"123")
    (ws / "map.png").write_bytes(b"456")
    assert locate_output_file(ws, "map.png") == ws / "map.png"


def test_mock_rpc_runner_handles_ui_dialogs_diagnostics_and_usage(tmp_path: Path) -> None:
    mock_rpc = tmp_path / "mock_rpc.py"
    mock_rpc.write_text(
        """
import json, sys

for raw in sys.stdin:
    msg = json.loads(raw)
    t = msg.get("type")
    if t == "get_state":
        print(json.dumps({"type": "response", "id": msg["id"], "command": "get_state", "success": True, "data": {}}), flush=True)
    elif t == "prompt":
        print(json.dumps({"type": "response", "id": msg["id"], "command": "prompt", "success": True}), flush=True)
        print(json.dumps({"type": "turn_start"}), flush=True)
        print(json.dumps({"type": "tool_execution_start", "toolCallId": "c1", "toolName": "geo_inspect", "args": {"asset": "dataset/a.tif"}}), flush=True)
        print(json.dumps({"type": "tool_execution_end", "toolCallId": "c1", "toolName": "geo_inspect", "isError": False}), flush=True)
        print(json.dumps({"type": "tool_execution_start", "toolCallId": "c2", "toolName": "plan_create", "args": {}}), flush=True)
        print(json.dumps({"type": "extension_ui_request", "id": "ui1", "method": "select", "title": "执行计划", "options": ["执行", "修改", "取消"]}), flush=True)
    elif t == "extension_ui_response":
        if msg["id"] == "ui1":
            assert msg["value"] == "执行"
            print(json.dumps({"type": "tool_execution_end", "toolCallId": "c2", "toolName": "plan_create", "isError": False}), flush=True)
            print(json.dumps({"type": "tool_execution_start", "toolCallId": "c3", "toolName": "bash", "args": {"command": "python fail.py"}}), flush=True)
            print(json.dumps({"type": "extension_ui_request", "id": "ui2", "method": "confirm", "title": "审批", "message": "bash"}), flush=True)
        elif msg["id"] == "ui2":
            assert msg["confirmed"] is True
            print(json.dumps({"type": "tool_execution_end", "toolCallId": "c3", "toolName": "bash", "isError": True}), flush=True)
            print(json.dumps({"type": "tool_execution_start", "toolCallId": "c4", "toolName": "bash", "args": {"command": "python ok.py"}}), flush=True)
            print(json.dumps({"type": "tool_execution_end", "toolCallId": "c4", "toolName": "bash", "isError": False}), flush=True)
            print(json.dumps({"type": "tool_execution_start", "toolCallId": "c5", "toolName": "geo_view", "args": {"asset": "out.png"}}), flush=True)
            print(json.dumps({"type": "tool_execution_end", "toolCallId": "c5", "toolName": "geo_view", "isError": False}), flush=True)
            print(json.dumps({"type": "entry_appended", "entry": {"type": "custom", "customType": "rspi-task", "data": {"taskId": "t1", "status": "done"}}}), flush=True)
            print(json.dumps({"type": "message_end", "message": {"role": "assistant", "content": [{"type": "text", "text": "Done!"}], "usage": {"input": 100, "output": 50, "cacheRead": 20, "cacheWrite": 0, "totalTokens": 170, "cost": {"input": 0.001, "output": 0.002, "cacheRead": 0.0, "cacheWrite": 0.0, "total": 0.003}}}}), flush=True)
            print(json.dumps({"type": "agent_end", "messages": [], "willRetry": False}), flush=True)
            print(json.dumps({"type": "agent_settled", "aborted": False}), flush=True)
    elif t == "get_session_stats":
        print(json.dumps({"type": "response", "id": msg["id"], "command": "get_session_stats", "success": True, "data": {"tokens": {"total": 170}}}), flush=True)
        break
""",
        encoding="utf-8",
    )

    ws = tmp_path / "ws"
    ws.mkdir()
    agent_dir = tmp_path / "agent"
    agent_dir.mkdir()
    trace = tmp_path / "trace.jsonl"
    meta = tmp_path / "meta.json"

    res = run_task_via_rpc(
        task_id=99,
        prompt="test prompt",
        workspace_dir=ws,
        agent_dir=agent_dir,
        trace_path=trace,
        meta_path=meta,
        cli_bin=mock_rpc,
        node_bin=sys.executable,
        extra_cli_args=[],
    )
    assert res.status == "completed"
    assert res.turns == 1
    assert res.usage["totalTokens"] == 170
    assert res.session_stats == {"tokens": {"total": 170}}
    assert res.diagnostics["inspected_before_act"] is True
    assert res.diagnostics["plan_completed"] is True
    assert res.diagnostics["visual_self_check"] is True
    assert res.diagnostics["bash_errors"] == 1
    assert res.diagnostics["bash_recovered"] is True
    assert res.diagnostics["mcp_calls"] == 0
    assert res.diagnostics["ui_decisions"] == ["select:执行", "confirm:true"]
    assert res.final_text == "Done!"

    # Verify report generation on mocked record
    task = TaskSpec(2, "Vector Spatial Analysis", "desc", "data", "style", 3, "map.png")
    from src.scorer import TaskScore
    from dataclasses import asdict

    rec = make_record(
        task,
        asdict(res),
        TaskScore(task_id=2, domain=task.domain, eval_type="png_vlm", artifact_found=True, artifact_path="map.png", score=90.0, data_category="EXACT", style_category="MINOR_DIFF", reason="good"),
    )
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    summary = build_summary("mock-run", {"model": "m", "judge_model": "j", "judge_runs": 1, "skip_vlm": False, "preset": "smoke5"}, [rec])
    s_path, c_path, r_path = write_reports(run_dir, summary, [rec])
    assert s_path.is_file() and c_path.is_file() and r_path.is_file()


def test_mock_rpc_runner_aborts_on_max_turns(tmp_path: Path) -> None:
    mock_rpc = tmp_path / "mock_turns.py"
    mock_rpc.write_text(
        """
import json, sys

for raw in sys.stdin:
    msg = json.loads(raw)
    t = msg.get("type")
    if t == "get_state":
        print(json.dumps({"type": "response", "id": msg["id"], "command": "get_state", "success": True, "data": {}}), flush=True)
    elif t == "prompt":
        print(json.dumps({"type": "response", "id": msg["id"], "command": "prompt", "success": True}), flush=True)
        print(json.dumps({"type": "turn_start"}), flush=True)
        print(json.dumps({"type": "turn_start"}), flush=True)
        print(json.dumps({"type": "turn_start"}), flush=True)
    elif t == "abort":
        print(json.dumps({"type": "agent_settled", "aborted": True}), flush=True)
    elif t == "get_session_stats":
        print(json.dumps({"type": "response", "id": msg["id"], "command": "get_session_stats", "success": True, "data": {}}), flush=True)
        break
""",
        encoding="utf-8",
    )
    ws = tmp_path / "ws"
    ws.mkdir()
    agent_dir = tmp_path / "agent"
    agent_dir.mkdir()
    res = run_task_via_rpc(
        task_id=100,
        prompt="test",
        workspace_dir=ws,
        agent_dir=agent_dir,
        trace_path=tmp_path / "t.jsonl",
        meta_path=tmp_path / "m.json",
        cli_bin=mock_rpc,
        max_turns=2,
        node_bin=sys.executable,
        extra_cli_args=[],
    )
    assert res.status == "max_turns"
    assert res.turns == 3


def test_mock_rpc_runner_marks_error_on_assistant_stop_reason_error(tmp_path: Path) -> None:
    mock_rpc = tmp_path / "mock_err.py"
    mock_rpc.write_text(
        """
import json, sys

for raw in sys.stdin:
    msg = json.loads(raw)
    t = msg.get("type")
    if t == "get_state":
        print(json.dumps({"type": "response", "id": msg["id"], "command": "get_state", "success": True, "data": {}}), flush=True)
    elif t == "prompt":
        print(json.dumps({"type": "response", "id": msg["id"], "command": "prompt", "success": True}), flush=True)
        print(json.dumps({"type": "turn_start"}), flush=True)
        print(json.dumps({"type": "message_end", "message": {"role": "assistant", "content": [], "stopReason": "error", "errorMessage": "429 rate limit"}}), flush=True)
        print(json.dumps({"type": "agent_end", "messages": [], "willRetry": False}), flush=True)
        print(json.dumps({"type": "auto_retry_end", "success": False, "attempt": 3, "finalError": "429 rate limit"}), flush=True)
        print(json.dumps({"type": "agent_settled", "aborted": False}), flush=True)
    elif t == "get_session_stats":
        print(json.dumps({"type": "response", "id": msg["id"], "command": "get_session_stats", "success": True, "data": {}}), flush=True)
        break
""",
        encoding="utf-8",
    )
    ws = tmp_path / "ws"
    ws.mkdir()
    agent_dir = tmp_path / "agent"
    agent_dir.mkdir()
    res = run_task_via_rpc(
        task_id=101,
        prompt="test",
        workspace_dir=ws,
        agent_dir=agent_dir,
        trace_path=tmp_path / "t.jsonl",
        meta_path=tmp_path / "m.json",
        cli_bin=mock_rpc,
        node_bin=sys.executable,
        extra_cli_args=[],
    )
    assert res.status == "error"
    assert res.error_message == "429 rate limit"


def test_diagnostics_and_score_cache_helpers(tmp_path: Path) -> None:
    from src.rspi_rpc import ToolCallRecord, compute_diagnostics
    from src.scorer import TaskScore
    import run_eval

    tcs = [
        ToolCallRecord(tool_call_id="1", tool_name="bash", args={"command": "ls -la && du -h dataset/*"}),
        ToolCallRecord(tool_call_id="2", tool_name="geo_inspect", args={"asset": "dataset/dem.tif"}),
        ToolCallRecord(tool_call_id="3", tool_name="bash", args={"command": "python3 run.py"}),
    ]
    diag = compute_diagnostics(tcs, plan_status="done", ui_decisions=[])
    assert diag["inspected_before_act"] is True
    assert diag["plan_completed"] is False  # implicit plan without plan_create must not count

    assert run_eval._is_rate_limit_error('429: {"code":"1302","message":"您的账户已达到速率限制"}') is True
    assert run_eval._is_rate_limit_error("normal syntax error") is False

    sp = tmp_path / "scores" / "task-2.json"
    ok_score = TaskScore(
        task_id=2,
        domain="Vector Spatial Analysis",
        eval_type="png_vlm",
        artifact_found=True,
        artifact_path="transit_access.png",
        score=85.0,
        data_category="ACCEPTABLE",
        style_category="PERFECT",
        reason="[ACCEPTABLE/PERFECT] good",
    )
    run_eval._save_task_score(sp, ok_score, "zai-coding-cn/glm-5.4")
    reused = run_eval._load_reusable_score(sp, judge_model="zai-coding-cn/glm-5.4", skip_vlm=False)
    assert reused is not None and reused.score == 85.0
    assert run_eval._load_reusable_score(sp, judge_model="other/model", skip_vlm=False) is None

    err_score = TaskScore(
        task_id=3,
        domain="Raster Spatial Analysis",
        eval_type="png_vlm",
        artifact_found=True,
        artifact_path="burn.png",
        score=0.0,
        data_category="VLM_ERROR",
        style_category="NA",
        reason="[VLM_ERROR] 429",
    )
    sp_err = tmp_path / "scores" / "task-3.json"
    run_eval._save_task_score(sp_err, err_score, "zai-coding-cn/glm-5.4")
    assert run_eval._load_reusable_score(sp_err, judge_model="zai-coding-cn/glm-5.4", skip_vlm=False) is None

    # Resume reuses max_turns / timeout traces with cached scores, but skips error traces
    run_dir = tmp_path / "resume_run"
    for tid, st in ((4, "max_turns"), (9, "timeout"), (12, "error")):
        (run_dir / "workspaces" / f"task-{tid}").mkdir(parents=True)
        (run_dir / "traces").mkdir(parents=True, exist_ok=True)
        (run_dir / "traces" / f"task-{tid}.meta.json").write_text(
            json.dumps({"task_id": tid, "status": st, "duration_s": 10.0, "turns": 2, "usage": {}, "diagnostics": {}}),
            encoding="utf-8",
        )
        run_eval._save_task_score(
            run_dir / "scores" / f"task-{tid}.json",
            TaskScore(task_id=tid, domain="Raster Spatial Analysis", eval_type="png_vlm", artifact_found=(tid == 4), artifact_path="x.png" if tid == 4 else None, score=85.0 if tid == 4 else 0.0, data_category="ACCEPTABLE" if tid == 4 else "FAILURE", style_category="PERFECT" if tid == 4 else "NA", reason="ok"),
            "zai-coding-cn/glm-5.4",
        )
    assert run_eval._try_reuse_record(TaskSpec(4, "Raster Spatial Analysis", "d", "d", "", 1, "x.png"), run_dir=run_dir, judge_model="zai-coding-cn/glm-5.4", skip_vlm=False) is not None
    assert run_eval._try_reuse_record(TaskSpec(9, "Vector Spatial Analysis", "d", "d", "", 1, "x.csv"), run_dir=run_dir, judge_model="zai-coding-cn/glm-5.4", skip_vlm=False) is not None
    assert run_eval._try_reuse_record(TaskSpec(12, "Raster Spatial Analysis", "d", "d", "", 1, "x.png"), run_dir=run_dir, judge_model="zai-coding-cn/glm-5.4", skip_vlm=False) is None
