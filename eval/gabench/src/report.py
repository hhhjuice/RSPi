from __future__ import annotations

import csv
import json
from collections import Counter, defaultdict
from dataclasses import asdict
from pathlib import Path
from typing import Any

from .dataset import TaskSpec
from .scorer import TaskScore


def build_summary(
    run_id: str,
    config: dict[str, Any],
    records: list[dict[str, Any]],
) -> dict[str, Any]:
    """Aggregate L1 accuracy, L2 efficiency/cost, and L3 RSPi architecture diagnostics."""
    total = len(records)
    scored = [r for r in records if r["score"]["eval_type"] != "png_precheck"]
    artifact_found = sum(1 for r in records if r["score"]["artifact_found"])
    pass_75 = sum(1 for r in scored if r["score"]["score"] >= 75.0)
    mean_score = round(sum(r["score"]["score"] for r in scored) / len(scored), 2) if scored else 0.0

    # Efficiency (official GABench formula on tasks that produced an artifact)
    eff_values: list[float] = []
    gt_sum = 0
    denom_sum = 0
    for r in records:
        gt_steps = int(r["task"]["toolchain_length"] or 0)
        actual_steps = int(r["agent"]["diagnostics"].get("total_tool_calls") or 0)
        if r["score"]["artifact_found"] and gt_steps > 0 and actual_steps > 0:
            denom = max(gt_steps, actual_steps)
            eff_values.append(gt_steps / denom)
            gt_sum += gt_steps
            denom_sum += denom
    eff_macro = round(sum(eff_values) / len(eff_values), 4) if eff_values else 0.0
    eff_micro = round(gt_sum / denom_sum, 4) if denom_sum else 0.0

    # Domain breakdown
    by_domain: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in records:
        by_domain[r["task"]["domain"]].append(r)

    domain_summary: dict[str, dict[str, Any]] = {}
    for dom, items in sorted(by_domain.items()):
        dom_scored = [x for x in items if x["score"]["eval_type"] != "png_precheck"]
        domain_summary[dom] = {
            "tasks": len(items),
            "artifact_found": sum(1 for x in items if x["score"]["artifact_found"]),
            "mean_score": round(sum(x["score"]["score"] for x in dom_scored) / len(dom_scored), 2)
            if dom_scored
            else 0.0,
            "pass_75": sum(1 for x in dom_scored if x["score"]["score"] >= 75.0),
        }

    # Agent & Judge token/cost totals
    agent_usage = {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0, "cost": 0.0}
    judge_usage = {"input": 0, "output": 0, "totalTokens": 0, "cost": 0.0}
    total_duration = 0.0
    total_turns = 0
    status_counts: Counter[str] = Counter()

    diag_totals = {
        "geo_asset_calls": 0,
        "bash_calls": 0,
        "mcp_calls": 0,
        "inspected_before_act_tasks": 0,
        "plan_created_tasks": 0,
        "plan_completed_tasks": 0,
        "visual_self_check_tasks": 0,
        "bash_error_tasks": 0,
        "bash_recovered_tasks": 0,
        "dispatch_tasks": 0,
    }
    tool_counts: Counter[str] = Counter()

    for r in records:
        ag = r["agent"]
        total_duration += float(ag.get("duration_s") or 0.0)
        total_turns += int(ag.get("turns") or 0)
        status_counts[str(ag.get("status") or "unknown")] += 1

        u = ag.get("usage") or {}
        for k in ("input", "output", "cacheRead", "cacheWrite", "totalTokens"):
            agent_usage[k] += int(u.get(k) or 0)
        agent_usage["cost"] += float((u.get("cost") or {}).get("total") or 0.0)

        ju = r["score"].get("judge_usage") or {}
        for k in ("input", "output", "totalTokens"):
            judge_usage[k] += int(ju.get(k) or 0)
        judge_usage["cost"] += float(ju.get("cost") or 0.0)

        d = ag.get("diagnostics") or {}
        diag_totals["geo_asset_calls"] += int(d.get("geo_asset_calls") or 0)
        diag_totals["bash_calls"] += int(d.get("bash_calls") or 0)
        diag_totals["mcp_calls"] += int(d.get("mcp_calls") or 0)
        if d.get("inspected_before_act"):
            diag_totals["inspected_before_act_tasks"] += 1
        if int(d.get("plan_create_calls") or 0) > 0:
            diag_totals["plan_created_tasks"] += 1
        if d.get("plan_completed"):
            diag_totals["plan_completed_tasks"] += 1
        if d.get("visual_self_check"):
            diag_totals["visual_self_check_tasks"] += 1
        if int(d.get("bash_errors") or 0) > 0:
            diag_totals["bash_error_tasks"] += 1
        if d.get("bash_recovered"):
            diag_totals["bash_recovered_tasks"] += 1
        if int(d.get("dispatch_calls") or 0) > 0:
            diag_totals["dispatch_tasks"] += 1
        for tname, tcnt in (d.get("tool_counts") or {}).items():
            tool_counts[tname] += int(tcnt)

    agent_usage["cost"] = round(agent_usage["cost"], 6)
    judge_usage["cost"] = round(judge_usage["cost"], 6)

    return {
        "run_id": run_id,
        "config": config,
        "overall": {
            "total_tasks": total,
            "scored_tasks": len(scored),
            "artifact_found": artifact_found,
            "artifact_rate": round(artifact_found / total, 4) if total else 0.0,
            "mean_score": mean_score,
            "pass_75_count": pass_75,
            "pass_75_rate": round(pass_75 / len(scored), 4) if scored else 0.0,
            "eff_macro": eff_macro,
            "eff_micro": eff_micro,
            "total_duration_s": round(total_duration, 2),
            "avg_duration_s": round(total_duration / total, 2) if total else 0.0,
            "total_turns": total_turns,
            "status_counts": dict(status_counts),
        },
        "domains": domain_summary,
        "usage": {"agent": agent_usage, "judge": judge_usage},
        "rspi_diagnostics": {
            **diag_totals,
            "top_tools": tool_counts.most_common(20),
        },
    }


def write_reports(
    run_dir: Path,
    summary: dict[str, Any],
    records: list[dict[str, Any]],
) -> tuple[Path, Path, Path]:
    """Write summary.json, scores.csv, and report.md into run_dir."""
    summary_path = run_dir / "summary.json"
    summary_path.write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    csv_path = run_dir / "scores.csv"
    fieldnames = [
        "task_id",
        "domain",
        "eval_type",
        "agent_status",
        "turns",
        "duration_s",
        "tool_calls",
        "gt_steps",
        "artifact_found",
        "artifact_path",
        "score",
        "score_std",
        "data_category",
        "style_category",
        "agent_tokens",
        "agent_cost",
        "comparison_image",
        "reason",
    ]
    with open(csv_path, "w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        for r in records:
            t = r["task"]
            ag = r["agent"]
            sc = r["score"]
            u = ag.get("usage") or {}
            writer.writerow(
                {
                    "task_id": t["id"],
                    "domain": t["domain"],
                    "eval_type": sc["eval_type"],
                    "agent_status": ag["status"],
                    "turns": ag["turns"],
                    "duration_s": ag["duration_s"],
                    "tool_calls": ag["diagnostics"].get("total_tool_calls", 0),
                    "gt_steps": t["toolchain_length"],
                    "artifact_found": sc["artifact_found"],
                    "artifact_path": sc["artifact_path"] or "",
                    "score": sc["score"],
                    "score_std": sc["score_std"],
                    "data_category": sc["data_category"],
                    "style_category": sc["style_category"],
                    "agent_tokens": u.get("totalTokens", 0),
                    "agent_cost": round(float((u.get("cost") or {}).get("total") or 0.0), 6),
                    "comparison_image": sc["comparison_image"] or "",
                    "reason": sc["reason"],
                }
            )

    ov = summary["overall"]
    cfg = summary["config"]
    ag_u = summary["usage"]["agent"]
    jg_u = summary["usage"]["judge"]
    diag = summary["rspi_diagnostics"]

    lines: list[str] = [
        f"# RSPi × GABench 评测报告（{summary['run_id']}）",
        "",
        "## 1. 运行配置与总体成绩",
        "",
        f"- **被测模型**：`{cfg.get('model')}`（thinking: `{cfg.get('thinking') or 'default'}`）",
        f"- **VLM 裁判模型**：`{'SKIPPED' if cfg.get('skip_vlm') else cfg.get('judge_model')}`（每题评 {cfg.get('judge_runs')} 次）",
        f"- **任务预设 / 数量**：`{cfg.get('preset')}`（共 {ov['total_tasks']} 题）",
        f"- **MCP 隔离**：`mcpServers = {{}}`（实际 `mcp__*` 调用次数：**{diag['mcp_calls']}**）",
        "",
        "| 指标 | 数值 |",
        "| --- | --- |",
        f"| 总平均分（已评分 {ov['scored_tasks']} 题） | **{ov['mean_score']}** / 100 |",
        f"| 合格率（Score ≥ 75） | **{ov['pass_75_count']} / {ov['scored_tasks']} ({ov['pass_75_rate']*100:.1f}%)** |",
        f"| 产物落盘率 | **{ov['artifact_found']} / {ov['total_tasks']} ({ov['artifact_rate']*100:.1f}%)** |",
        f"| 步骤效率（Eff_macro / Eff_micro） | `{ov['eff_macro']}` / `{ov['eff_micro']}` |",
        f"| 总耗时 / 题均耗时 | {ov['total_duration_s']}s / {ov['avg_duration_s']}s |",
        f"| Agent Token（Total / Input / Output / CacheRead） | {ag_u['totalTokens']:,} ({ag_u['input']:,} / {ag_u['output']:,} / {ag_u['cacheRead']:,}) |",
        f"| Agent 估算费用 / Judge 估算费用 | ${ag_u['cost']:.4f} / ${jg_u['cost']:.4f} |",
        "",
        "## 2. 分领域成绩",
        "",
        "| Domain | 题数 | 落盘数 | 均分 | ≥75 分 |",
        "| --- | ---: | ---: | ---: | ---: |",
    ]
    for dom, dstat in summary["domains"].items():
        lines.append(
            f"| {dom} | {dstat['tasks']} | {dstat['artifact_found']} | {dstat['mean_score']} | {dstat['pass_75']} |"
        )

    lines.extend(
        [
            "",
            "## 3. RSPi 架构专项诊断（L3）",
            "",
            "| 诊断维度 | 统计结果 |",
            "| --- | --- |",
            f"| `geo_*` / `asset_*` 工具调用次数 | {diag['geo_asset_calls']} |",
            f"| `bash` 调用次数 | {diag['bash_calls']} |",
            f"| 先勘查后执行（`geo_inspect`/`geo_vector_io` 先于 `bash`/`plan_create`） | {diag['inspected_before_act_tasks']} / {ov['total_tasks']} 题 |",
            f"| 使用 `plan_create` / 计划闭环 `done` | {diag['plan_created_tasks']} / {diag['plan_completed_tasks']} 题 |",
            f"| 视觉自检（调用 `geo_view` 或 `read` 图片） | {diag['visual_self_check_tasks']} / {ov['total_tasks']} 题 |",
            f"| `bash` 出错后自修复题数 | {diag['bash_recovered_tasks']} / {diag['bash_error_tasks']} 题 |",
            f"| 使用 `dispatch` 子智能体题数 | {diag['dispatch_tasks']} 题 |",
            f"| 高频工具 Top 10 | {', '.join(f'`{k}`({v})' for k, v in diag['top_tools'][:10])} |",
            "",
            "## 4. 逐题明细",
            "",
            "| ID | Domain | 状态 | 轮次 | 耗时(s) | 工具数 | 落盘 | 分数 | 分类 / 判定 | 评语 |",
            "| ---: | --- | --- | ---: | ---: | ---: | --- | ---: | --- | --- |",
        ]
    )
    for r in records:
        t = r["task"]
        ag = r["agent"]
        sc = r["score"]
        cat = f"{sc['data_category']}/{sc['style_category']}" if sc["data_category"] else sc["eval_type"]
        reason_clean = sc["reason"].replace("\n", " ").replace("|", "\\|")[:140]
        art = sc["artifact_path"] if sc["artifact_found"] else "MISSING"
        lines.append(
            f"| {t['id']} | {t['domain']} | {ag['status']} | {ag['turns']} | {ag['duration_s']} | "
            f"{ag['diagnostics'].get('total_tool_calls', 0)} | `{art}` | **{sc['score']}** | {cat} | {reason_clean} |"
        )

    comp_lines = [
        f"- Task {r['task']['id']}（{r['score']['score']} 分）：`{r['score']['comparison_image']}`"
        for r in records
        if r["score"].get("comparison_image")
    ]
    if comp_lines:
        lines.extend(["", "## 5. 视觉对比拼图", "", *comp_lines])

    report_path = run_dir / "report.md"
    report_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return summary_path, csv_path, report_path


def make_record(task: TaskSpec, agent_res: dict[str, Any], score_res: TaskScore) -> dict[str, Any]:
    return {
        "task": asdict(task),
        "agent": agent_res,
        "score": asdict(score_res),
    }
