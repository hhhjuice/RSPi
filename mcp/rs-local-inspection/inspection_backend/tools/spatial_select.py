"""Deterministic spatial selection over real detection receipts, exposed by MCP.

No model weights, task answers or scheduler state are used. Coordinates are
converted with each receipt's transform. Selection is over observed candidates,
not a claim that all real objects have been discovered.
"""

import time

from ..schemas import (
    bbox_area,
    canonical_label,
    detection_candidates,
    is_number,
    local_to_source,
    validate_bbox,
)
from .base import Tool, UnsupportedParams


class SpatialSelectTool(Tool):
    name = "spatial_object_select"
    version = "spatial-selection-v1"
    module = "证据整合 / ROI搜索筛选"
    output_kind = "generic"
    description = "在真实检测候选中按中心横坐标最左/最右、检测框面积最大或距给定原图点最近选择一个对象，返回精确候选ID和原图框。"
    preconditions = "input_action_ids 引用本会话成功的检测；nearest 需要原图 reference_point。"
    limits = "仅在传入的已观察候选内比较；最大指检测框面积；不证明完整召回、机型或真实物理面积。"

    def params_schema(self):
        return {
            "type": "object",
            "properties": {
                "input_action_ids": {
                    "type": "array",
                    "items": {"type": "string"},
                    "minItems": 1,
                    "maxItems": 64,
                    "uniqueItems": True,
                },
                "criterion": {"type": "string", "enum": ["leftmost", "rightmost", "largest", "nearest"]},
                "label": {"type": "string"},
                "reference_point": {
                    "type": "array",
                    "items": {"type": "number"},
                    "minItems": 2,
                    "maxItems": 2,
                },
                "region": {"type": "array", "items": {"type": "integer"}, "minItems": 4, "maxItems": 4},
            },
            "required": ["input_action_ids", "criterion"],
            "additionalProperties": False,
        }

    def _records(self, p, ctx):
        ids = p.get("input_action_ids")
        if (
            not isinstance(ids, list)
            or not 1 <= len(ids) <= 64
            or not all(isinstance(x, str) for x in ids)
            or len(set(ids)) != len(ids)
        ):
            raise UnsupportedParams("需要1至64个不同的检测动作引用")
        criterion = p.get("criterion")
        if criterion not in ("leftmost", "rightmost", "largest", "nearest"):
            raise UnsupportedParams("未知空间选择条件")
        point = p.get("reference_point")
        if criterion == "nearest" and (
            not isinstance(point, list) or len(point) != 2 or not all(is_number(v) for v in point)
        ):
            raise UnsupportedParams("nearest 必须提供两个有限数值的原图 reference_point")
        if p.get("label") is not None and (not isinstance(p["label"], str) or not p["label"]):
            raise UnsupportedParams("label 必须是非空字符串")
        region = p.get("region")
        if region is not None:
            try:
                validate_bbox(region, ctx.asset.width, ctx.asset.height)
            except ValueError as error:
                raise UnsupportedParams(str(error)) from None
        rows = []
        for aid in ids:
            receipt = ctx.require_result(aid)
            groups = receipt.structured.get("detection_sets")
            if not isinstance(groups, list) or not groups:
                raise UnsupportedParams("输入须包含 detection_sets，不能引用图像、分割或合并结果")
            for cid, group, det in detection_candidates(aid, groups):
                image_ref = group.get("source_action_id")
                _, _, transform = ctx.require_image(image_ref)
                if transform != group.get("transform"):
                    raise UnsupportedParams("检测坐标变换与来源图像不一致")
                box = det.get("bbox")
                if (
                    not isinstance(box, list)
                    or len(box) != 4
                    or not all(is_number(v) for v in box)
                    or bbox_area(box) <= 0
                ):
                    raise UnsupportedParams("检测框非法")
                global_box = local_to_source(transform, box)
                if p.get("label") and canonical_label(det.get("label")) != canonical_label(p["label"]):
                    continue
                cx, cy = (global_box[0] + global_box[2]) / 2, (global_box[1] + global_box[3]) / 2
                if region and not (region[0] <= cx < region[2] and region[1] <= cy < region[3]):
                    continue
                metric = {"leftmost": cx, "rightmost": -cx, "largest": -bbox_area(global_box)}.get(criterion)
                if criterion == "nearest":
                    metric = (cx - point[0]) ** 2 + (cy - point[1]) ** 2
                rows.append(
                    {
                        "candidate_id": cid,
                        "detection_action_id": aid,
                        "image_ref": image_ref,
                        "bbox": global_box,
                        "local_box": box,
                        "label": det.get("label"),
                        "score": det.get("score"),
                        "center": [cx, cy],
                        "box_area": bbox_area(global_box),
                        "order_metric": metric,
                    }
                )
        rows.sort(key=lambda row: (row["order_metric"], row["candidate_id"]))
        return rows

    def validate_params(self, p, ctx):
        self._records(p, ctx)

    def estimate_work(self, p, ctx):
        return 1, 0.0

    def apply(self, p, ctx, action_id):
        started = time.monotonic()
        rows = self._records(p, ctx)
        return self.result(
            action_id,
            "success",
            structured={
                "spatial_selection": {
                    "criterion": p["criterion"],
                    "reference_point": p.get("reference_point"),
                    "n_candidates": len(rows),
                    "selected": rows[0] if rows else None,
                    "ranking": rows,
                    "note": self.limits,
                }
            },
            cost={"calls": 1, "pixels": 0.0, "wall_time_s": time.monotonic() - started},
        )


def _factory(options):
    if options:
        raise ValueError("spatial_object_select 没有部署选项")
    return SpatialSelectTool()


from . import register_tool_factory

register_tool_factory(SpatialSelectTool.name, _factory)
