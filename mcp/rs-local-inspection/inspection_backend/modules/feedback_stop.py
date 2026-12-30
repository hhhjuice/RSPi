"""反馈与停止模块：答案协议核验与终止语义。

这是"是否继续、部分完成还是失败"的判断逻辑，从执行器中提取为独立模块（执行器委托调用），
因此可以替换停止策略而不改动执行循环。

终止语义（四类，互斥原因写在终止理由里）：
- 预算限制：步数 / CU / 像素耗尽，或收尾预留不足；
- 覆盖不足：原生分辨率有效覆盖低于完成门槛（计数只能算已观察区域候选检出数）；
- 工具失败：工具执行失败且重试耗尽；
- 策略主动停止：策略提交答案或调用停止。

completed 只表示满足运行协议（计数与合并结果一致、原生覆盖达标），不等于答案正确。
"""

from __future__ import annotations

from typing import Any, Callable, Dict, List, Optional, Tuple

from ..schemas import (
    Answer,
    bbox_iou,
    canonical_label,
    detection_candidates,
    iround_outward,
    is_int,
    local_to_source,
    validate_bbox,
)

MODULE = "反馈与停止"


class EpisodeView:
    """答案核验所需的证据视图（由执行器从 EvidenceState 构造，不含隐藏答案）。"""

    def __init__(
        self,
        task_type: str,
        label: Optional[str],
        required_coverage: float,
        native_coverage: float,
        merged: bool,
        merge_ids: List[str],
        n_candidates_for_label: int,
        width: int,
        height: int,
        get_result: Callable[[str], Optional[Tuple[str, Dict[str, Any]]]],
    ):
        self.task_type = task_type
        self.label = label
        self.required_coverage = required_coverage
        self.native_coverage = native_coverage
        self.merged = merged
        self.merge_ids = merge_ids
        self.n_candidates_for_label = n_candidates_for_label
        self.width = width
        self.height = height
        self._get_result = get_result

    def result_of(self, ref: str) -> Optional[Tuple[str, Dict[str, Any]]]:
        r = self._get_result(ref)
        if r is None:
            return None
        return r.status, r.structured


class FeedbackAndStop:
    """答案协议核验（纯函数式：修改 answer 并返回 (是否达标, 消息列表)）。
    结果来源：证据视图由执行器从 EvidenceState 构造；本模块不接触任务答案。"""

    @staticmethod
    def check_mask_boundary(segmentations):
        """Optional task requirement; not an IoU or semantic quality claim."""
        if not segmentations or not segmentations[-1].get("segments"):
            return False, ["任务要求可核验的非贴边掩膜，但尚无分割证据"]
        segments = segmentations[-1]["segments"]
        if any(s.get("touches_source_boundary") is not False or s.get("area", 0) <= 0 for s in segments):
            return False, ["最新掩膜贴边、为空或边界状态未知，需要追加观察或输出 partial"]
        return True, []

    @staticmethod
    def check_target_mask(answer, view):
        """Resolve the cited SAM prompt and detection, including older explicit-box receipts."""
        payload = answer.payload or {}
        box, requested = payload.get("bbox"), payload.get("candidate_id")
        candidates, masks = {}, []
        for ref in answer.evidence_refs:
            _, data = view.result_of(ref)
            for cid, group, det in detection_candidates(ref, data.get("detection_sets", [])):
                candidates[cid] = (
                    group["source_action_id"],
                    det["bbox"],
                    local_to_source(group["transform"], det["bbox"]),
                )
            for group in data.get("segmentation_sets", []):
                masks.extend((group, seg) for seg in group.get("segments", []))
        exact = {cid for cid, (_, _, anchor) in candidates.items() if box == iround_outward(anchor)}
        if requested is None and len(exact) > 1:
            return False, ["同一坐标对应多个检测候选，请指定 candidate_id"]
        for group, seg in masks:
            extent = seg.get("bbox_global")
            if not extent or (seg.get("area") or 0) <= 0 or seg.get("touches_source_boundary") is not False:
                continue
            cid = seg.get("candidate_id")
            if cid is None:
                # An old explicit-box prompt can only claim a unique, exact detection
                # on its own image. Overlap alone cannot identify a target.
                matching = [
                    key
                    for key, (image, local, _) in candidates.items()
                    if image == group.get("source_action_id")
                    and local == seg.get("prompt_box")
                    and (
                        not seg.get("detection_action_id")
                        or key.rsplit(":d", 1)[0] == seg["detection_action_id"]
                    )
                ]
                if len(matching) != 1:
                    continue
                cid = matching[0]
            if cid not in candidates or (requested is not None and requested != cid):
                continue
            if requested is None and exact and cid not in exact:
                continue
            anchor = candidates[cid][2]
            if bbox_iou(anchor, extent) < 0.3:
                continue
            if box == iround_outward(anchor) or box == iround_outward(extent):
                answer.payload["candidate_id"] = cid
                return True, []
        return False, ["提交框需要引用同一检测候选及其非空、非贴边的分割回执"]

    def check_answer(self, answer: Answer, view: EpisodeView) -> Tuple[bool, List[str]]:
        msgs: List[str] = []
        ok_refs = []
        for ref in answer.evidence_refs:
            res = view.result_of(ref)
            if res is not None and res[0] == "success":
                ok_refs.append(ref)
        if len(ok_refs) != len(answer.evidence_refs):
            msgs.append("部分证据引用缺失或未成功，已剔除")
        answer.evidence_refs = ok_refs
        ok = bool(ok_refs)
        if not ok:
            msgs.append("答案缺少有效证据引用")
        if view.task_type == "region_detection":
            from .region_answer import validate_region

            if msgs or not ok:
                return False, msgs
            try:
                answer.payload = validate_region(answer.payload, ok_refs, view._get_result, view.label)
            except (KeyError, ValueError, TypeError, IndexError) as exc:
                return False, [str(exc)]
        elif view.task_type == "counting":
            payload = dict(answer.payload) if isinstance(answer.payload, dict) else {}
            # A model may echo the only count field on the merge receipt.
            # Bind this shorthand to one explicit merge, then check it like any other answer.
            if set(payload) == {"total_count"} and len(ok_refs) == 1 and ok_refs[0] in view.merge_ids:
                payload = {
                    "type": "count",
                    "count": payload["total_count"],
                    "count_source_action_id": ok_refs[0],
                }
            if "total_count" in payload:
                msgs.append("请只提供 count 和 type=count，并引用一个成功合并动作")
                ok = False
            if payload.get("type") != "count":
                msgs.append("计数任务的答案类型必须是 count，已置为未知")
                payload = {"type": "count", "count": None}
            c = payload.get("count")
            if c is None:
                msgs.append("计数未知（count=None）")
                ok = False
            elif not (is_int(c) and c >= 0):
                msgs.append(f"非法计数 {c!r}（必须是非负整数），已置为未知")
                payload["count"] = None
                ok = False
            else:
                expected_count = view.n_candidates_for_label
                source_id = payload.get("count_source_action_id")
                source_valid = True
                if source_id is not None:
                    receipt = (
                        view._get_result(source_id)
                        if isinstance(source_id, str) and source_id in ok_refs and source_id in view.merge_ids
                        else None
                    )
                    objects = (
                        receipt.structured.get("objects_global")
                        if receipt is not None and receipt.status == "success"
                        else None
                    )
                    if not isinstance(objects, list):
                        msgs.append("count_source_action_id 必须引用本会话已列入证据的成功合并回执")
                        source_valid = False
                        ok = False
                    else:
                        target = canonical_label(view.label)
                        expected_count = sum(
                            1 for obj in objects if not target or canonical_label(obj.get("label")) == target
                        )
                if not view.merged:
                    msgs.append("没有合并证据，计数无法核验，已置为未知")
                    payload["count"] = None
                    ok = False
                elif source_valid and c != expected_count:
                    msgs.append(f"提交计数 {c} 与合并去重后的对象数 {expected_count} 不一致")
                    ok = False
            if view.native_coverage < view.required_coverage:
                msgs.append(
                    f"原生分辨率有效覆盖 {view.native_coverage:.0%} 低于完成门槛 "
                    f"{view.required_coverage:.0%}；计数只是已观察区域的候选检出数，"
                    "可能含漏检与误检，不是严格下限"
                )
                ok = False
            answer.payload = payload
        elif view.task_type == "single_object_box":
            bbox = None
            try:
                bbox = validate_bbox(
                    (answer.payload or {}).get("bbox"), view.width, view.height, what="answer.bbox"
                )
            except (ValueError, TypeError) as e:
                msgs.append(f"框答案非法：{e}")
                answer.payload = {"type": "box", "bbox": None}
                ok = False
            has_box_ev = any(
                (view.result_of(r) or (None, {}))[1]
                and (
                    set((view.result_of(r) or (None, {}))[1])
                    & {"detection_sets", "objects_global", "observation_text"}
                )
                for r in ok_refs
            )
            if not has_box_ev:
                msgs.append("框答案需要检测/合并/观察类证据")
                ok = False
            elif bbox is not None:
                identity = {k: answer.payload[k] for k in ("candidate_id",) if k in answer.payload}
                answer.payload = {"type": "box", "bbox": bbox, **identity}
        return ok, msgs

    @staticmethod
    def termination_kind(reason: str) -> str:
        """把终止理由归入四类之一（供报告与调度器使用）。"""
        r = reason or ""
        if "预算" in r or "cu_budget" in r or "pixel_budget" in r or "step_budget" in r or "上限" in r:
            return "budget_limit"
        if "rejection_flood" in r or "工具失败" in r:
            return "tool_failure"
        if "policy_stop" in r or "模型" in r:
            return "policy_stop"
        return "protocol_completion"
