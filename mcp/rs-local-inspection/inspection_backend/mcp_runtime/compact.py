"""Opt-in decision summaries; full receipts remain on disk and paginated via MCP."""

import copy

from inspection_backend.schemas import detection_candidates, local_to_source


def compact_result(result, limit=12):
    st = result.get("structured", {})
    # Only project known bulk fields. New adapters may need additional fields
    # (for example slicing.tiles); never silently discard them.
    summary = {
        k: copy.deepcopy(v)
        for k, v in st.items()
        if k not in ("detection_sets", "segmentation_sets", "objects_global", "ranked_rois")
    }
    pages = {}
    if "detection_sets" in st:
        rows = []
        for cid, group, det in detection_candidates(result["action_id"], st["detection_sets"]):
            rows.append(
                {
                    "candidate_id": cid,
                    "source_action_id": group["source_action_id"],
                    "bbox_global": local_to_source(group["transform"], det["bbox"]),
                    **{
                        k: det[k]
                        for k in (
                            "label",
                            "score",
                            "clipped_to_tile",
                            "touches_edge",
                            "inference_size",
                            "rotation_deg",
                            "refinement",
                            "parent_index",
                            "score_kind",
                        )
                        if k in det
                    },
                }
            )
        summary["detections"] = rows[:limit]
        pages["detections"] = len(rows)
    if "segmentation_sets" in st:
        rows = [
            {
                k: seg[k]
                for k in (
                    "candidate_id",
                    "detection_action_id",
                    "bbox_global",
                    "area",
                    "touches_source_boundary",
                    "score",
                )
                if k in seg
            }
            for group in st["segmentation_sets"]
            for seg in group.get("segments", [])
        ]
        summary["segments"] = rows[:limit]
        pages["segments"] = len(rows)
    for field, section in [("objects_global", "objects"), ("ranked_rois", "ranked_rois")]:
        if field in st:
            summary[field] = copy.deepcopy(st[field][:limit])
            pages[section] = len(st[field])
    if not summary and not pages:
        # Unknown adapters retain their actual structure rather than dropping needed fields.
        summary = copy.deepcopy(st)
    summary["pages"] = {
        k: {"total": total, "returned": min(limit, total), "has_more": total > limit}
        for k, total in pages.items()
    }
    return {k: result.get(k) for k in ("action_id", "tool_name", "status", "provenance", "error", "cost")} | {
        "structured": summary
    }


def compact_response(name, result):
    if name in ("rs_inspection_validate_answer", "rs_inspection_result"):
        return result
    if name == "rs_algorithm_catalog":
        return {
            "modules": result["modules"],
            "tools": [
                {k: row.get(k) for k in ("name", "version", "module", "description")}
                for row in result["tools"]
            ],
            "note": "参数schema由tool_search提供；注册不等于已执行。",
        }
    if "observation" not in result:
        return {
            k: result[k]
            for k in ("session_id", "status", "session_open", "issues", "answer", "cost", "run_dir", "note")
            if k in result
        }
    obs = result["observation"]
    out = {
        k: result[k]
        for k in ("session_id", "closed", "unconfirmed_call", "result_ref", "task_bound", "binding_reused")
        if k in result
    }
    out["remaining_budget"] = obs.get("remaining_budget")
    if name in ("rs_inspection_start", "rs_inspection_status"):
        out["task"] = obs.get("task")
        out["available_tools"] = obs.get("allowed_tools")
        out["pricing"] = obs.get("pricing_public")
    evidence = obs.get("evidence") or {}
    out["evidence_state"] = {
        k: evidence.get(k)
        for k in ("coverage", "detection_action_ids", "merge_action_ids", "last_consolidation")
        if k in evidence
    }
    event = result.get("event")
    if event:
        out["event"] = {
            k: event[k]
            for k in ("kind", "action_id", "status", "message", "code", "validation")
            if k in event
        }
        if event.get("result"):
            # Dense counts need totals and view differences, not a full page of
            # geometry on every turn. Full detections and objects stay pageable.
            counting = (obs.get("task") or {}).get("task_type") == "counting"
            preview = 3 if counting and name in (
                "rs_airplane_detector", "rs_rd_dota_obb_detector", "rs_merge_count"
            ) else 12
            out["event"]["result"] = compact_result(event["result"], limit=preview)
    out["note"] = (
        "列表未显示完整时，用 rs_inspection_result 按 session_id、action_id 和 section 分页读取，无需执行命令。"
    )
    return out
