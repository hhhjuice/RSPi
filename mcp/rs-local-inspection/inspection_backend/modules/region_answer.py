"""Construct the submitted coordinates exclusively from successful native receipts."""

import math
import re

from ..schemas import canonical_label, detection_candidates, local_to_source


def candidates(action, result, label):
    if not result or result.status != "success" or result.provenance != "real" or result.action_id != action:
        raise ValueError("需要同一会话真实成功的检测回执")
    groups = result.structured.get("detection_sets")
    if not isinstance(groups, list) or not groups:
        raise ValueError("回执缺少检测区域，不能视为零检出")
    for group in groups:
        if not isinstance(group.get("detections"), list) or not group.get("transform"):
            raise ValueError("无效的检测回执")
    for cid, group, item in detection_candidates(action, groups):
        if label and canonical_label(item.get("label")) != canonical_label(label):
            continue
        tr = group["transform"]
        row = dict(
            candidate_id=cid,
            label=item["label"],
            score=item["score"],
            bbox=[round(x, 4) for x in local_to_source(tr, item["bbox"])],
        )
        if item.get("obb_corners"):
            row["obb"] = [
                round(tr["origin"][i] + x / tr["scale"], 4)
                for point in item["obb_corners"]
                for i, x in enumerate(point)
            ]
        yield row


def validate_region(payload, refs, get, label):
    if (
        not isinstance(payload, dict)
        or payload.get("type") != "boxes"
        or payload.get("shape") not in ("HBB", "OBB")
    ):
        raise ValueError("区域检测需要 type=boxes 和 shape=HBB/OBB")
    if not refs or len(set(refs)) != len(refs) or any(not re.fullmatch("a[0-9]+", r) for r in refs):
        raise ValueError("必须引用不重复的检测动作")
    observed = {row["candidate_id"]: row for ref in refs for row in candidates(ref, get(ref), None)}
    rows = {
        cid: row
        for cid, row in observed.items()
        if not label or canonical_label(row["label"]) == canonical_label(label)
    }
    if observed and not rows:
        raise ValueError(f"检测类别与任务 {label} 不匹配，不能将其他类别候选作为零检出提交")
    ids = payload.get("candidate_ids", list(rows))
    if "candidate_ids" in payload and (not isinstance(ids, list) or not ids):
        raise ValueError("不得提交空候选列表。零检出只引用检测动作，省略 candidate_ids")
    if any(not isinstance(k, str) or k not in observed for k in ids):
        raise ValueError("候选不属于引用的检测回执，请核对来源动作和候选编号")
    if len(set(ids)) != len(ids):
        raise ValueError("候选编号重复")
    if any(k not in rows for k in ids):
        raise ValueError(f"所选候选与任务类别 {label} 不匹配")
    key, length = ("obb", 8) if payload["shape"] == "OBB" else ("bbox", 4)
    coords = []
    for k in ids:
        box = rows[k].get(key)
        if not box or len(box) != length or not all(math.isfinite(v) for v in box):
            raise ValueError("候选缺少所需坐标")
        if box not in coords:
            coords.append(box)
    if "boxes" in payload and payload["boxes"] != coords:
        raise ValueError("提交坐标与回执不一致")
    answer = {"type": "boxes", "shape": payload["shape"], "boxes": coords}
    if ids:
        answer["candidate_ids"] = list(ids)
    return answer
