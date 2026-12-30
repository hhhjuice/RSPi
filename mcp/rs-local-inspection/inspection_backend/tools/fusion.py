"""通用检测框融合算法与工具封装。

本模块不依赖额外第三方库，提供 Soft-NMS、Weighted Boxes Fusion、
Non-Maximum Merging 与基于框中心距离的 DBSCAN 融合。输入沿用现有
`detection_sets` 契约，输出统一为原图坐标 `objects_global`。
"""

from __future__ import annotations

import math
from typing import Any, Dict, List, Tuple

from ..schemas import bbox_iou, is_number
from .base import Tool, ToolContext, UnsupportedParams
from .merge import gather_detections


def _copy_detection(det: Dict[str, Any], order: int) -> Dict[str, Any]:
    copied = dict(det)
    copied["bbox"] = [float(value) for value in det["bbox"]]
    copied["score"] = float(det.get("score", 0.0))
    copied["source_score"] = copied["score"]
    copied["_order"] = order
    return copied


def _ordered_sources(members: List[Dict[str, Any]]) -> List[str]:
    sources: List[str] = []
    for member in members:
        source = member.get("source_action_id")
        if isinstance(source, str) and source not in sources:
            sources.append(source)
    return sources


def _weighted_bbox(members: List[Dict[str, Any]]) -> List[float]:
    weights = [max(float(member["score"]), 1e-12) for member in members]
    weight_sum = sum(weights)
    return [
        sum(weight * member["bbox"][axis] for weight, member in zip(weights, members)) / weight_sum
        for axis in range(4)
    ]


def _aggregate_score(members: List[Dict[str, Any]], confidence_type: str) -> float:
    scores = [float(member["score"]) for member in members]
    return max(scores) if confidence_type == "max" else sum(scores) / len(scores)


def _fuse_members(
    members: List[Dict[str, Any]],
    fusion_method: str,
    confidence_type: str,
) -> Dict[str, Any]:
    leader = max(members, key=lambda item: (item["score"], -item["_order"]))
    fused = {key: value for key, value in leader.items() if key != "_order"}
    fused["bbox"] = [round(float(value), 4) for value in _weighted_bbox(members)]
    fused["score"] = round(_aggregate_score(members, confidence_type), 6)
    fused["fusion_method"] = fusion_method
    fused["n_merged"] = len(members)
    fused["merge_sources"] = _ordered_sources(members)
    fused["member_scores"] = [round(float(member["score"]), 6) for member in members]
    fused["merged_by"] = [fusion_method] if len(members) > 1 else []
    fused["touches_edge"] = any(bool(member.get("touches_edge", False)) for member in members)
    fused["eff_scale"] = max(float(member.get("eff_scale", 1.0)) for member in members)
    edges = set()
    for member in members:
        edges.update(member.get("edges") or [])
    fused["edges"] = sorted(edges)
    return fused


def _fusion_log_entry(
    label: str,
    members: List[Dict[str, Any]],
    fused: Dict[str, Any],
    **extra: Any,
) -> Dict[str, Any]:
    entry = {
        "label": label,
        "member_bboxes": [[round(float(value), 4) for value in member["bbox"]] for member in members],
        "member_scores": fused["member_scores"],
        "merge_sources": fused["merge_sources"],
        "fused_bbox": fused["bbox"],
        "fused_score": fused["score"],
    }
    entry.update(extra)
    return entry


def soft_nms(
    detections: List[Dict[str, Any]],
    iou_threshold: float = 0.5,
    score_threshold: float = 0.001,
    method: str = "linear",
    sigma: float = 0.5,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """按标签执行 Soft-NMS，返回保留框与分数衰减日志。"""
    if method not in {"linear", "gaussian", "hard"}:
        raise ValueError(f"未知 Soft-NMS 方法: {method}")
    if sigma <= 0:
        raise ValueError("sigma 必须大于 0")

    pending = [
        _copy_detection(det, index)
        for index, det in enumerate(detections)
        if float(det.get("score", 0.0)) >= score_threshold
    ]
    kept: List[Dict[str, Any]] = []
    log: List[Dict[str, Any]] = []

    while pending:
        pending.sort(key=lambda item: (-item["score"], item["_order"]))
        best = pending.pop(0)
        kept.append(best)
        next_pending: List[Dict[str, Any]] = []

        for candidate in pending:
            if candidate.get("label", "") != best.get("label", ""):
                next_pending.append(candidate)
                continue

            overlap = bbox_iou(candidate["bbox"], best["bbox"])
            score_before = candidate["score"]
            if method == "linear":
                score_after = score_before * (1.0 - overlap) if overlap >= iou_threshold else score_before
            elif method == "gaussian":
                score_after = score_before * math.exp(-(overlap * overlap) / sigma)
            else:
                score_after = 0.0 if overlap >= iou_threshold else score_before

            candidate["score"] = score_after
            if score_after != score_before:
                log.append(
                    {
                        "bbox": [round(value, 4) for value in candidate["bbox"]],
                        "label": candidate.get("label", ""),
                        "suppressed_by": [round(value, 4) for value in best["bbox"]],
                        "iou": round(overlap, 6),
                        "score_before": round(score_before, 6),
                        "score_after": round(score_after, 6),
                        "removed": score_after < score_threshold,
                    }
                )
            if score_after >= score_threshold:
                next_pending.append(candidate)
        pending = next_pending

    output: List[Dict[str, Any]] = []
    for item in kept:
        item.pop("_order", None)
        item["score"] = round(float(item["score"]), 6)
        item["fusion_method"] = f"soft_nms_{method}"
        item["n_merged"] = 1
        item["merge_sources"] = _ordered_sources([item])
        item.setdefault("member_scores", [item["score"]])
        item.setdefault("merged_by", [])
        item["edges"] = sorted(item.get("edges") or [])
        output.append(item)

    output.sort(key=lambda item: (item["bbox"][1], item["bbox"][0], -item["score"]))
    return output, log


def _refresh_cluster(cluster: Dict[str, Any], confidence_type: str) -> None:
    members = cluster["members"]
    cluster["bbox"] = _weighted_bbox(members)
    cluster["score"] = _aggregate_score(members, confidence_type)


def weighted_boxes_fusion(
    detections: List[Dict[str, Any]],
    iou_threshold: float = 0.55,
    score_threshold: float = 0.001,
    confidence_type: str = "avg",
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """按标签聚类并用置信度加权平均坐标。"""
    if confidence_type not in {"avg", "max"}:
        raise ValueError(f"未知置信度聚合方式: {confidence_type}")

    candidates = [
        _copy_detection(det, index)
        for index, det in enumerate(detections)
        if float(det.get("score", 0.0)) >= score_threshold
    ]
    candidates.sort(key=lambda item: (-item["score"], item["_order"]))
    clusters: List[Dict[str, Any]] = []

    for candidate in candidates:
        best_cluster = None
        best_overlap = -1.0
        for cluster in clusters:
            if cluster["label"] != candidate.get("label", ""):
                continue
            overlap = bbox_iou(candidate["bbox"], cluster["bbox"])
            if overlap >= iou_threshold and overlap > best_overlap:
                best_cluster = cluster
                best_overlap = overlap

        if best_cluster is None:
            clusters.append(
                {
                    "label": candidate.get("label", ""),
                    "members": [candidate],
                    "bbox": list(candidate["bbox"]),
                    "score": candidate["score"],
                }
            )
        else:
            best_cluster["members"].append(candidate)
            _refresh_cluster(best_cluster, confidence_type)

    output: List[Dict[str, Any]] = []
    log: List[Dict[str, Any]] = []
    for cluster in clusters:
        _refresh_cluster(cluster, confidence_type)
        members = cluster["members"]
        fused = _fuse_members(members, "weighted_boxes_fusion", confidence_type)
        output.append(fused)
        if len(members) > 1:
            log.append(_fusion_log_entry(cluster["label"], members, fused))

    output.sort(key=lambda item: (item["bbox"][1], item["bbox"][0], -item["score"]))
    return output, log


def non_maximum_merging(
    detections: List[Dict[str, Any]],
    iou_threshold: float = 0.5,
    score_threshold: float = 0.001,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """将与高分框重叠的同标签框合并，而不是直接抑制。"""
    candidates = [
        _copy_detection(det, index)
        for index, det in enumerate(detections)
        if float(det.get("score", 0.0)) >= score_threshold
    ]
    candidates.sort(key=lambda item: (-item["score"], item["_order"]))
    output: List[Dict[str, Any]] = []
    log: List[Dict[str, Any]] = []

    while candidates:
        leader = candidates.pop(0)
        members = [leader]
        remaining: List[Dict[str, Any]] = []
        member_ious = [1.0]

        for candidate in candidates:
            if candidate.get("label", "") != leader.get("label", ""):
                remaining.append(candidate)
                continue
            overlap = bbox_iou(candidate["bbox"], leader["bbox"])
            if overlap >= iou_threshold:
                members.append(candidate)
                member_ious.append(overlap)
            else:
                remaining.append(candidate)
        candidates = remaining

        fused = _fuse_members(members, "non_maximum_merging", "max")
        output.append(fused)
        if len(members) > 1:
            log.append(
                _fusion_log_entry(
                    leader.get("label", ""),
                    members,
                    fused,
                    leader_bbox=[round(value, 4) for value in leader["bbox"]],
                    member_ious=[round(value, 6) for value in member_ious],
                )
            )

    output.sort(key=lambda item: (item["bbox"][1], item["bbox"][0], -item["score"]))
    return output, log


def _normalized_center_distance(first: Dict[str, Any], second: Dict[str, Any]) -> float:
    first_box = first["bbox"]
    second_box = second["bbox"]
    first_center = (
        (first_box[0] + first_box[2]) / 2.0,
        (first_box[1] + first_box[3]) / 2.0,
    )
    second_center = (
        (second_box[0] + second_box[2]) / 2.0,
        (second_box[1] + second_box[3]) / 2.0,
    )
    center_distance = math.hypot(
        first_center[0] - second_center[0],
        first_center[1] - second_center[1],
    )
    first_diagonal = math.hypot(first_box[2] - first_box[0], first_box[3] - first_box[1])
    second_diagonal = math.hypot(second_box[2] - second_box[0], second_box[3] - second_box[1])
    scale = max((first_diagonal + second_diagonal) / 2.0, 1e-12)
    return center_distance / scale


def _dbscan_labels(detections: List[Dict[str, Any]], eps: float, min_samples: int) -> List[int]:
    unassigned = -2
    noise = -1
    cluster_ids = [unassigned] * len(detections)
    visited = [False] * len(detections)
    neighbors_cache: Dict[int, List[int]] = {}

    def neighbors(index: int) -> List[int]:
        if index not in neighbors_cache:
            neighbors_cache[index] = [
                other_index
                for other_index, other in enumerate(detections)
                if _normalized_center_distance(detections[index], other) <= eps
            ]
        return neighbors_cache[index]

    cluster_id = 0
    for index in range(len(detections)):
        if visited[index]:
            continue
        visited[index] = True
        nearby = neighbors(index)
        if len(nearby) < min_samples:
            cluster_ids[index] = noise
            continue

        cluster_ids[index] = cluster_id
        queue = list(nearby)
        queued = set(queue)
        cursor = 0
        while cursor < len(queue):
            neighbor_index = queue[cursor]
            cursor += 1
            if not visited[neighbor_index]:
                visited[neighbor_index] = True
                expanded = neighbors(neighbor_index)
                if len(expanded) >= min_samples:
                    for expanded_index in expanded:
                        if expanded_index not in queued:
                            queue.append(expanded_index)
                            queued.add(expanded_index)
            if cluster_ids[neighbor_index] in {unassigned, noise}:
                cluster_ids[neighbor_index] = cluster_id
        cluster_id += 1

    return cluster_ids


def dbscan_box_fusion(
    detections: List[Dict[str, Any]],
    eps: float = 0.35,
    min_samples: int = 2,
    score_threshold: float = 0.001,
    confidence_type: str = "avg",
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """按标签运行纯 Python DBSCAN，并将噪声框作为单框结果保留。"""
    if eps <= 0:
        raise ValueError("eps 必须大于 0")
    if not isinstance(min_samples, int) or isinstance(min_samples, bool) or min_samples < 1:
        raise ValueError("min_samples 必须是大于等于 1 的整数")
    if confidence_type not in {"avg", "max"}:
        raise ValueError(f"未知置信度聚合方式: {confidence_type}")

    candidates = [
        _copy_detection(det, index)
        for index, det in enumerate(detections)
        if float(det.get("score", 0.0)) >= score_threshold
    ]
    candidates.sort(key=lambda item: (-item["score"], item["_order"]))
    by_label: Dict[str, List[Dict[str, Any]]] = {}
    for candidate in candidates:
        by_label.setdefault(candidate.get("label", ""), []).append(candidate)

    output: List[Dict[str, Any]] = []
    log: List[Dict[str, Any]] = []
    for label, label_detections in by_label.items():
        cluster_ids = _dbscan_labels(label_detections, eps, min_samples)
        clustered: Dict[int, List[Dict[str, Any]]] = {}
        noise_members: List[Dict[str, Any]] = []
        for candidate, cluster_id in zip(label_detections, cluster_ids):
            if cluster_id == -1:
                noise_members.append(candidate)
            else:
                clustered.setdefault(cluster_id, []).append(candidate)

        for cluster_id, members in clustered.items():
            fused = _fuse_members(members, "dbscan_box_fusion", confidence_type)
            output.append(fused)
            if len(members) > 1:
                log.append(
                    _fusion_log_entry(
                        label,
                        members,
                        fused,
                        cluster_id=cluster_id,
                        eps=eps,
                        min_samples=min_samples,
                    )
                )

        for member in noise_members:
            fused = _fuse_members([member], "dbscan_box_fusion", confidence_type)
            fused["dbscan_noise"] = True
            output.append(fused)

    output.sort(key=lambda item: (item["bbox"][1], item["bbox"][0], -item["score"]))
    return output, log


class DetectionFusionTool(Tool):
    name = "detection_fusion"
    version = "fusion-v2"
    provenance = "real"
    is_closing = True
    module = "证据整合"
    output_kind = "merged_objects"
    description = "对一个或多个检测结果执行 Soft-NMS、WBF、NMM 或 DBSCAN，输出原图坐标下的融合对象。"
    preconditions = "input_action_ids 必须引用成功并包含 detection_sets 的检测动作"
    limits = "仅处理同标签矩形框；DBSCAN 使用归一化中心距离，NMM/WBF 聚合坐标，所有方法均不替代语义核验。"

    def params_schema(self) -> Dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "input_action_ids": {"type": "array", "items": {"type": "string"}},
                "method": {
                    "type": "string",
                    "enum": ["soft_nms", "wbf", "nmm", "dbscan"],
                },
                "iou_threshold": {"type": "number"},
                "score_threshold": {"type": "number"},
                "soft_nms_method": {
                    "type": "string",
                    "enum": ["linear", "gaussian", "hard"],
                },
                "sigma": {"type": "number"},
                "confidence_type": {"type": "string", "enum": ["avg", "max"]},
                "dbscan_eps": {"type": "number"},
                "dbscan_min_samples": {"type": "integer", "minimum": 1},
                "label": {"type": "string"},
            },
            "required": ["input_action_ids", "method"],
        }

    def validate_params(self, params: Dict[str, Any], ctx: ToolContext) -> None:
        action_ids = params.get("input_action_ids")
        if (
            not isinstance(action_ids, list)
            or not action_ids
            or not all(isinstance(item, str) for item in action_ids)
        ):
            raise UnsupportedParams("input_action_ids 必须是非空的检测动作 id 列表")
        gather_detections(ctx, action_ids, 0.0)

        method = params.get("method")
        if method not in {"soft_nms", "wbf", "nmm", "dbscan"}:
            raise UnsupportedParams("method 必须是 soft_nms、wbf、nmm 或 dbscan")

        for key, default in (("iou_threshold", 0.5), ("score_threshold", 0.001)):
            value = params.get(key, default)
            if not is_number(value) or not (0.0 <= float(value) <= 1.0):
                raise UnsupportedParams(f"{key} 必须在 [0,1] 内，收到 {value!r}")

        sigma = params.get("sigma", 0.5)
        if not is_number(sigma) or float(sigma) <= 0.0:
            raise UnsupportedParams(f"sigma 必须大于 0，收到 {sigma!r}")
        if params.get("soft_nms_method", "linear") not in {"linear", "gaussian", "hard"}:
            raise UnsupportedParams("soft_nms_method 必须是 linear、gaussian 或 hard")
        if params.get("confidence_type", "avg") not in {"avg", "max"}:
            raise UnsupportedParams("confidence_type 必须是 avg 或 max")

        dbscan_eps = params.get("dbscan_eps", 0.35)
        if not is_number(dbscan_eps) or float(dbscan_eps) <= 0.0:
            raise UnsupportedParams(f"dbscan_eps 必须大于 0，收到 {dbscan_eps!r}")
        dbscan_min_samples = params.get("dbscan_min_samples", 2)
        if (
            not isinstance(dbscan_min_samples, int)
            or isinstance(dbscan_min_samples, bool)
            or dbscan_min_samples < 1
        ):
            raise UnsupportedParams(
                f"dbscan_min_samples 必须是大于等于 1 的整数，收到 {dbscan_min_samples!r}"
            )
        if params.get("label") is not None and not isinstance(params["label"], str):
            raise UnsupportedParams("label 必须是字符串")

    def apply(self, params: Dict[str, Any], ctx: ToolContext, action_id: str):
        action_ids = list(params["input_action_ids"])
        raw = gather_detections(ctx, action_ids, 0.0)
        label = params.get("label")
        selected = [item for item in raw if label is None or item.get("label") == label]
        iou_threshold = float(params.get("iou_threshold", 0.5))
        score_threshold = float(params.get("score_threshold", 0.001))
        confidence_type = params.get("confidence_type", "avg")
        dbscan_eps = float(params.get("dbscan_eps", 0.35))
        dbscan_min_samples = int(params.get("dbscan_min_samples", 2))
        method = params["method"]

        if method == "soft_nms":
            objects, fusion_log = soft_nms(
                selected,
                iou_threshold=iou_threshold,
                score_threshold=score_threshold,
                method=params.get("soft_nms_method", "linear"),
                sigma=float(params.get("sigma", 0.5)),
            )
        elif method == "wbf":
            objects, fusion_log = weighted_boxes_fusion(
                selected,
                iou_threshold=iou_threshold,
                score_threshold=score_threshold,
                confidence_type=confidence_type,
            )
        elif method == "nmm":
            objects, fusion_log = non_maximum_merging(
                selected,
                iou_threshold=iou_threshold,
                score_threshold=score_threshold,
            )
        else:
            objects, fusion_log = dbscan_box_fusion(
                selected,
                eps=dbscan_eps,
                min_samples=dbscan_min_samples,
                score_threshold=score_threshold,
                confidence_type=confidence_type,
            )

        for item in objects:
            item["edges"] = sorted(item.get("edges") or [])
            item["touches_edge"] = bool(item.get("touches_edge", False))

        notes = {
            "soft_nms": "Soft-NMS 对同标签重叠框进行分数衰减。",
            "wbf": "WBF 按 IoU 聚类并用置信度加权融合坐标。",
            "nmm": "NMM 将高分框覆盖的同标签框合并并保留最高置信度。",
            "dbscan": "DBSCAN 按归一化中心距离聚类；噪声框作为单框结果保留。",
        }
        return self.result(
            action_id,
            "success",
            structured={
                "objects_global": objects,
                "total_count": len(objects),
                "raw_detection_count": len(raw),
                "selected_detection_count": len(selected),
                "n_removed_or_merged": len(selected) - len(objects),
                "input_action_ids": action_ids,
                "method": method,
                "params": {
                    "iou_threshold": iou_threshold,
                    "score_threshold": score_threshold,
                    "soft_nms_method": params.get("soft_nms_method", "linear"),
                    "sigma": float(params.get("sigma", 0.5)),
                    "confidence_type": confidence_type,
                    "dbscan_eps": dbscan_eps,
                    "dbscan_min_samples": dbscan_min_samples,
                    "label": label,
                },
                "fusion_log": fusion_log,
                "note": notes[method],
            },
            cost={"calls": 1, "pixels": 0.0, "wall_time_s": 0.0},
        )
