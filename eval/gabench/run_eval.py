from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import re
import sys
import time
from dataclasses import asdict
from datetime import datetime
from pathlib import Path
from typing import Any

# Allow running directly as `python eval/gabench/run_eval.py`
_EVAL_ROOT = Path(__file__).resolve().parent
if str(_EVAL_ROOT) not in sys.path:
    sys.path.insert(0, str(_EVAL_ROOT))

from src.dataset import TaskSpec, build_prompt, load_tasks, prepare_workspace  # noqa: E402
from src.report import build_summary, make_record, write_reports  # noqa: E402
from src.rspi_rpc import prepare_isolated_agent_dir, run_task_via_rpc  # noqa: E402
from src.scorer import TaskScore, evaluate_task  # noqa: E402

_RATE_LIMIT_RE = re.compile(r"\b429\b|1302|速率限制|rate\s*limit", re.IGNORECASE)
_AGENT_429_COOLDOWNS = (60.0, 120.0, 180.0)
_REUSABLE_AGENT_STATUSES = {"completed", "max_turns", "timeout"}


def _load_reusable_agent(meta_path: Path, ws_dir: Path) -> dict[str, Any] | None:
    if not meta_path.is_file() or not ws_dir.is_dir():
        return None
    try:
        loaded = json.loads(meta_path.read_text(encoding="utf-8"))
        if loaded.get("status") in _REUSABLE_AGENT_STATUSES:
            return loaded
    except Exception:
        return None
    return None


def _try_reuse_record(
    task: TaskSpec,
    *,
    run_dir: Path,
    judge_model: str,
    skip_vlm: bool,
) -> dict[str, Any] | None:
    ws_dir = run_dir / "workspaces" / f"task-{task.id}"
    meta_path = run_dir / "traces" / f"task-{task.id}.meta.json"
    score_path = run_dir / "scores" / f"task-{task.id}.json"
    agent_dict = _load_reusable_agent(meta_path, ws_dir)
    if agent_dict is None:
        return None
    score_res = _load_reusable_score(score_path, judge_model=judge_model, skip_vlm=skip_vlm)
    if score_res is None:
        return None
    print(
        f"[Task {task.id:2d}] Reusing {agent_dict['status']} trace ({agent_dict.get('duration_s')}s) "
        f"& cached score ({score_res.score})",
        flush=True,
    )
    return make_record(task, agent_dict, score_res)


def _is_rate_limit_error(error_message: str | None) -> bool:
    return bool(error_message and _RATE_LIMIT_RE.search(error_message))


def _save_task_score(score_path: Path, score_res: TaskScore, judge_model: str) -> None:
    score_path.parent.mkdir(parents=True, exist_ok=True)
    payload = {"judge_model": judge_model, "score": asdict(score_res)}
    score_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def _load_reusable_score(score_path: Path, *, judge_model: str, skip_vlm: bool) -> TaskScore | None:
    if not score_path.is_file():
        return None
    try:
        payload = json.loads(score_path.read_text(encoding="utf-8"))
        raw = payload.get("score") if isinstance(payload, dict) and "score" in payload else payload
        saved_judge = payload.get("judge_model") if isinstance(payload, dict) else None
        if not isinstance(raw, dict):
            return None
        score_obj = TaskScore(**raw)
    except Exception:
        return None

    if score_obj.eval_type == "png_precheck":
        return score_obj if skip_vlm else None
    if score_obj.eval_type == "png_vlm":
        if skip_vlm or "VLM_ERROR" in score_obj.reason or score_obj.data_category == "VLM_ERROR":
            return None
        if saved_judge and saved_judge != judge_model:
            return None
    return score_obj


def _parse_ids(raw: str | None) -> list[int] | None:
    if not raw:
        return None
    return [int(x.strip()) for x in raw.split(",") if x.strip()]


def _run_single_task(
    task: TaskSpec,
    *,
    dataset_root: Path,
    run_dir: Path,
    agent_dir: Path,
    cli_bin: Path,
    venv_bin: Path,
    vlm_script: Path,
    model: str,
    thinking: str | None,
    judge_model: str,
    judge_runs: int,
    skip_vlm: bool,
    max_turns: int,
    timeout_s: float,
    resume: bool,
) -> tuple[dict[str, Any], bool]:
    ws_dir = run_dir / "workspaces" / f"task-{task.id}"
    trace_path = run_dir / "traces" / f"task-{task.id}.jsonl"
    meta_path = run_dir / "traces" / f"task-{task.id}.meta.json"
    score_path = run_dir / "scores" / f"task-{task.id}.json"
    comp_dir = run_dir / "comparisons"
    mpl_dir = run_dir / ".mplconfig"

    agent_dict: dict[str, Any] | None = _load_reusable_agent(meta_path, ws_dir) if resume else None
    reused_agent = agent_dict is not None
    if reused_agent:
        print(
            f"[Task {task.id:2d}] Reusing {agent_dict['status']} trace ({agent_dict.get('duration_s')}s)",
            flush=True,
        )

    if agent_dict is None:
        prompt = build_prompt(task)
        for attempt in range(len(_AGENT_429_COOLDOWNS) + 1):
            prepare_workspace(task, dataset_root, ws_dir)
            suffix = f" (429 retry {attempt}/{len(_AGENT_429_COOLDOWNS)})" if attempt > 0 else ""
            print(f"[Task {task.id:2d}] Running ({task.domain}, expected={task.result}){suffix}...", flush=True)
            res = run_task_via_rpc(
                task_id=task.id,
                prompt=prompt,
                workspace_dir=ws_dir,
                agent_dir=agent_dir,
                trace_path=trace_path,
                meta_path=meta_path,
                cli_bin=cli_bin,
                venv_bin=venv_bin,
                mpl_config_dir=mpl_dir,
                model=model,
                thinking=thinking,
                max_turns=max_turns,
                timeout_s=timeout_s,
            )
            agent_dict = asdict(res)
            print(
                f"[Task {task.id:2d}] Agent {res.status} in {res.duration_s}s "
                f"(turns={res.turns}, tools={res.diagnostics['total_tool_calls']}, tokens={res.usage['totalTokens']})",
                flush=True,
            )
            if (
                res.status == "error"
                and _is_rate_limit_error(res.error_message)
                and attempt < len(_AGENT_429_COOLDOWNS)
            ):
                wait_s = _AGENT_429_COOLDOWNS[attempt]
                print(f"[Task {task.id:2d}] Hit upstream 429 rate limit; cooling down {wait_s:.0f}s before retry...", flush=True)
                time.sleep(wait_s)
                continue
            break

    score_res = (
        _load_reusable_score(score_path, judge_model=judge_model, skip_vlm=skip_vlm)
        if reused_agent
        else None
    )
    reused_score = score_res is not None
    if score_res is None:
        score_res = evaluate_task(
            task=task,
            workspace_dir=ws_dir,
            dataset_root=dataset_root,
            comparisons_dir=comp_dir,
            vlm_script=vlm_script,
            agent_dir=agent_dir,
            judge_model=judge_model,
            judge_runs=judge_runs,
            skip_vlm=skip_vlm,
        )
        _save_task_score(score_path, score_res, judge_model)
    else:
        print(f"[Task {task.id:2d}] Reusing cached score ({score_res.score})", flush=True)

    print(
        f"[Task {task.id:2d}] Score={score_res.score} ({score_res.eval_type}) | {score_res.reason[:100]}",
        flush=True,
    )
    return make_record(task, agent_dict, score_res), (reused_agent and reused_score)


def _rescore_existing(
    run_dir: Path,
    tasks: list[TaskSpec],
    dataset_root: Path,
    vlm_script: Path,
    agent_dir: Path,
    judge_model: str,
    judge_runs: int,
    skip_vlm: bool,
) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    comp_dir = run_dir / "comparisons"
    for task in tasks:
        meta_path = run_dir / "traces" / f"task-{task.id}.meta.json"
        ws_dir = run_dir / "workspaces" / f"task-{task.id}"
        score_path = run_dir / "scores" / f"task-{task.id}.json"
        if not meta_path.is_file() or not ws_dir.is_dir():
            continue
        agent_dict = json.loads(meta_path.read_text(encoding="utf-8"))
        score_res = evaluate_task(
            task=task,
            workspace_dir=ws_dir,
            dataset_root=dataset_root,
            comparisons_dir=comp_dir,
            vlm_script=vlm_script,
            agent_dir=agent_dir,
            judge_model=judge_model,
            judge_runs=judge_runs,
            skip_vlm=skip_vlm,
        )
        _save_task_score(score_path, score_res, judge_model)
        print(
            f"[Rescore Task {task.id:2d}] Score={score_res.score} | {score_res.reason[:100]}",
            flush=True,
        )
        records.append(make_record(task, agent_dict, score_res))
    return records


def main(argv: list[str] | None = None) -> int:
    repo_root = _EVAL_ROOT.parent.parent
    parser = argparse.ArgumentParser(description="Evaluate RSPi on GeoAgentBench (GABench).")
    parser.add_argument(
        "--dataset-root",
        type=Path,
        default=Path(os.environ.get("GABENCH_DATASET_ROOT") or (repo_root.parent / "Datasets" / "GABench")),
        help="Path to downloaded GABench dataset root (or set GABENCH_DATASET_ROOT).",
    )
    parser.add_argument(
        "--runs-dir",
        type=Path,
        default=repo_root / "eval" / "runs",
        help="Base directory for evaluation runs.",
    )
    parser.add_argument("--preset", choices=["smoke5", "stratified18", "all"], default="smoke5")
    parser.add_argument("--ids", type=str, default=None, help="Comma-separated task IDs overriding --preset.")
    parser.add_argument("--model", type=str, default="zai-coding-cn/glm-5.3-flash")
    parser.add_argument("--thinking", type=str, default=None)
    parser.add_argument("--judge-model", type=str, default="zai-coding-cn/glm-5.4")
    parser.add_argument("--judge-runs", type=int, default=1)
    parser.add_argument("--skip-vlm", action="store_true", help="Skip VLM image judging (precheck + deterministic only).")
    parser.add_argument("--max-turns", type=int, default=25)
    parser.add_argument("--timeout", type=float, default=300.0)
    parser.add_argument("--concurrency", type=int, default=1)
    parser.add_argument("--task-delay", type=float, default=3.0, help="Cooldown seconds between live tasks.")
    parser.add_argument("--resume", type=Path, default=None, help="Resume an existing run directory.")
    parser.add_argument("--rescore-only", type=Path, default=None, help="Re-evaluate existing run directory without invoking agent.")
    parser.add_argument(
        "--source-agent-dir",
        type=Path,
        default=Path.home() / ".rspi",
        help="Source Pi agent dir for auth.json / models.json / agents.",
    )

    args = parser.parse_args(argv)
    cli_bin = repo_root / "packages" / "cli" / "dist" / "bin.js"
    venv_bin = _EVAL_ROOT / ".venv" / "bin"
    vlm_script = _EVAL_ROOT / "src" / "vlm_call.mjs"

    if not args.rescore_only and not cli_bin.is_file():
        print(f"ERROR: Built RSPi CLI not found at {cli_bin}. Run `pnpm --filter @rspi/cli... run build` first.", file=sys.stderr)
        return 1

    csv_path = args.dataset_root / "benchmark" / "benchmark.csv"
    if not csv_path.is_file():
        print(f"ERROR: benchmark.csv not found at {csv_path}", file=sys.stderr)
        return 1

    ids = _parse_ids(args.ids)
    tasks = load_tasks(csv_path, preset=args.preset, ids=ids)

    if args.rescore_only:
        run_dir = args.rescore_only.resolve()
        run_id = run_dir.name
        agent_dir = prepare_isolated_agent_dir(args.source_agent_dir, run_dir / ".agent-dir")
        # In rescore-only, evaluate all matching tasks that have traces in run_dir
        all_tasks = load_tasks(csv_path, preset="all", ids=ids)
        records = _rescore_existing(
            run_dir,
            all_tasks,
            args.dataset_root,
            vlm_script,
            agent_dir,
            args.judge_model,
            args.judge_runs,
            args.skip_vlm,
        )
        summary_cfg: dict[str, Any] = {}
        old_sum = run_dir / "summary.json"
        if old_sum.is_file():
            summary_cfg = json.loads(old_sum.read_text(encoding="utf-8")).get("config", {})
        summary_cfg.update(
            {
                "judge_model": args.judge_model,
                "judge_runs": args.judge_runs,
                "skip_vlm": args.skip_vlm,
            }
        )
    else:
        if args.resume:
            run_dir = args.resume.resolve()
            run_id = run_dir.name
        else:
            ts = datetime.now().strftime("%Y%m%d-%H%M%S")
            tag = "custom" if ids else args.preset
            model_slug = args.model.split("/")[-1]
            run_id = f"gabench-{tag}-{model_slug}-{ts}"
            run_dir = (args.runs_dir / run_id).resolve()

        run_dir.mkdir(parents=True, exist_ok=True)
        agent_dir = prepare_isolated_agent_dir(args.source_agent_dir, run_dir / ".agent-dir")

        summary_cfg = {
            "preset": "custom" if ids else args.preset,
            "ids": [t.id for t in tasks],
            "model": args.model,
            "thinking": args.thinking,
            "judge_model": args.judge_model,
            "judge_runs": args.judge_runs,
            "skip_vlm": args.skip_vlm,
            "max_turns": args.max_turns,
            "timeout_s": args.timeout,
            "task_delay": args.task_delay,
        }

        records_by_id: dict[int, dict[str, Any]] = {}

        def _flush_progress() -> None:
            ordered = [records_by_id[k] for k in sorted(records_by_id)]
            partial_sum = build_summary(run_id, summary_cfg, ordered)
            write_reports(run_dir, partial_sum, ordered)

        pending_tasks = list(tasks)
        if args.resume:
            remaining: list[TaskSpec] = []
            for task in tasks:
                reused = _try_reuse_record(
                    task,
                    run_dir=run_dir,
                    judge_model=args.judge_model,
                    skip_vlm=args.skip_vlm,
                )
                if reused is not None:
                    records_by_id[task.id] = reused
                else:
                    remaining.append(task)
            pending_tasks = remaining
            if records_by_id:
                _flush_progress()

        if args.concurrency <= 1:
            for idx, task in enumerate(pending_tasks):
                rec, fully_reused = _run_single_task(
                    task,
                    dataset_root=args.dataset_root,
                    run_dir=run_dir,
                    agent_dir=agent_dir,
                    cli_bin=cli_bin,
                    venv_bin=venv_bin,
                    vlm_script=vlm_script,
                    model=args.model,
                    thinking=args.thinking,
                    judge_model=args.judge_model,
                    judge_runs=args.judge_runs,
                    skip_vlm=args.skip_vlm,
                    max_turns=args.max_turns,
                    timeout_s=args.timeout,
                    resume=bool(args.resume),
                )
                records_by_id[task.id] = rec
                _flush_progress()
                if not fully_reused and args.task_delay > 0 and idx + 1 < len(pending_tasks):
                    time.sleep(args.task_delay)
        else:
            with concurrent.futures.ThreadPoolExecutor(max_workers=args.concurrency) as pool:
                futs = {
                    pool.submit(
                        _run_single_task,
                        task,
                        dataset_root=args.dataset_root,
                        run_dir=run_dir,
                        agent_dir=agent_dir,
                        cli_bin=cli_bin,
                        venv_bin=venv_bin,
                        vlm_script=vlm_script,
                        model=args.model,
                        thinking=args.thinking,
                        judge_model=args.judge_model,
                        judge_runs=args.judge_runs,
                        skip_vlm=args.skip_vlm,
                        max_turns=args.max_turns,
                        timeout_s=args.timeout,
                        resume=bool(args.resume),
                    ): task.id
                    for task in pending_tasks
                }
                for fut in concurrent.futures.as_completed(futs):
                    rec, _ = fut.result()
                    records_by_id[rec["task"]["id"]] = rec
                    _flush_progress()
        records = [records_by_id[t.id] for t in tasks]

    records.sort(key=lambda r: r["task"]["id"])
    summary = build_summary(run_id, summary_cfg, records)
    summary_path, csv_out, report_path = write_reports(run_dir, summary, records)

    ov = summary["overall"]
    print("\n" + "=" * 60)
    print(f"Run ID        : {run_id}")
    print(f"Mean Score    : {ov['mean_score']} / 100 (scored={ov['scored_tasks']}/{ov['total_tasks']})")
    print(f"Pass@75       : {ov['pass_75_count']}/{ov['scored_tasks']} ({ov['pass_75_rate']*100:.1f}%)")
    print(f"Artifact Rate : {ov['artifact_found']}/{ov['total_tasks']} ({ov['artifact_rate']*100:.1f}%)")
    print(f"MCP Calls     : {summary['rspi_diagnostics']['mcp_calls']} (must be 0)")
    print(f"Report        : {report_path}")
    print(f"Summary JSON  : {summary_path}")
    print(f"Scores CSV    : {csv_out}")
    print("=" * 60)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
