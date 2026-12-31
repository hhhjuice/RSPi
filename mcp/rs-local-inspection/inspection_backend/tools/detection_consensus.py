"""Fuse only mutually supported boxes and keep their original evidence IDs."""

import time

from ..schemas import (
    bbox_area,
    bbox_iou,
    bbox_union,
    detection_candidates,
    is_number,
    local_to_source,
    source_to_local,
)
from . import register_tool_factory
from .base import Tool, UnsupportedParams


class DetectionConsensusTool(Tool):
    name = "detection_consensus"
    version = "detection-consensus-v1"
    output_kind = "detections"
    module = "证据整合"
    description = "对同类别、不同检测器高度重合的原始候选做保守框融合，输出可供分割引用的候选和原始来源。"
    preconditions = "anchor_id 引用一个真实候选，detection_action_ids 引用同会话的原始检测结果。"
    limits = "只融合与锚框高重叠的同类候选，保留输入图像坐标。源分数仅供追溯。"
    min_iou = 0.75
    max_area_growth = 1.25

    def params_schema(self):
        return {
            "type": "object",
            "properties": {
                "anchor_id": {"type": "string"},
                "detection_action_ids": {
                    "type": "array",
                    "items": {"type": "string"},
                    "minItems": 2,
                    "maxItems": 8,
                    "uniqueItems": True,
                },
            },
            "required": ["anchor_id", "detection_action_ids"],
            "additionalProperties": False,
        }

    def _inputs(self, params, context):
        ids, anchor = params.get("detection_action_ids"), params.get("anchor_id")
        if (
            not isinstance(ids, list)
            or not 2 <= len(ids) <= 8
            or not all(isinstance(aid, str) and aid for aid in ids)
            or len(set(ids)) != len(ids)
        ):
            raise UnsupportedParams("需要 2 至 8 个不同的检测动作引用")
        if not isinstance(anchor, str) or anchor.rpartition(":d")[0] not in ids:
            raise UnsupportedParams("锚点候选必须来自输入动作")
        receipts = {}
        for aid in ids:
            result = context.require_result(aid)
            groups = result.structured.get("detection_sets")
            if result.tool_name == self.name or result.provenance != "real" or not groups:
                raise UnsupportedParams("仅支持真实的原始检测回执")
            receipts[aid] = (result.tool_name, list(detection_candidates(aid, groups)))
        name, rows = receipts[anchor.rpartition(":d")[0]]
        anchor_row = next((row for row in rows if row[0] == anchor), None)
        if anchor_row is None:
            raise UnsupportedParams("缺少锚点候选")
        return name, anchor_row, receipts

    @staticmethod
    def _box(group, detection, context):
        _, _, transform = context.require_image(group["source_action_id"])
        if transform != group.get("transform"):
            raise UnsupportedParams("检测回执与来源图像的坐标变换不一致")
        box = detection["bbox"]
        if len(box) != 4 or not all(is_number(x) for x in box) or bbox_area(box) <= 0:
            raise UnsupportedParams("检测框无效")
        return local_to_source(transform, box)

    def validate_params(self, params, context):
        _, (_, group, anchor), _ = self._inputs(params, context)
        self._box(group, anchor, context)

    def estimate_work(self, params, context):
        return 1, 0.0

    def apply(self, params, context, action_id):
        start = time.monotonic()
        anchor_tool, (anchor_id, group, anchor), receipts = self._inputs(params, context)
        anchor_box = self._box(group, anchor, context)
        transform = group["transform"]
        label = anchor["label"].strip().casefold()
        supports = {}
        for model, rows in receipts.values():
            if model == anchor_tool:
                continue
            for candidate_id, source, detection in rows:
                if detection["label"].strip().casefold() != label or detection.get("clipped_to_tile"):
                    continue
                candidate_box = self._box(source, detection, context)
                overlap = bbox_iou(anchor_box, candidate_box)
                if overlap < self.min_iou:
                    continue
                best = supports.get(model)
                if best is None or overlap > best[0]:
                    supports[model] = (overlap, candidate_id, candidate_box)

        envelope = anchor_box
        sources = [anchor_id]
        image_width, image_height = transform["local_size"]
        for _, candidate_id, box in sorted(supports.values(), key=lambda row: (-row[0], row[1])):
            proposal = bbox_union(envelope, box)
            local = source_to_local(transform, proposal)
            if (
                bbox_area(proposal) <= self.max_area_growth * bbox_area(anchor_box)
                and 0 <= local[0] < local[2] <= image_width
                and 0 <= local[1] < local[3] <= image_height
            ):
                envelope = proposal
                sources.append(candidate_id)

        detections = []
        if envelope != anchor_box:
            detections.append(
                {
                    "bbox": source_to_local(transform, envelope),
                    "label": anchor["label"],
                    "score": anchor["score"],
                    "source_candidate_ids": sources,
                    "method": "overlap_gated_envelope",
                }
            )
        return self.result(
            action_id,
            "success",
            structured={
                "detection_sets": [
                    {
                        "source_action_id": group["source_action_id"],
                        "transform": transform,
                        "detections": detections,
                    }
                ],
                "n_detections": len(detections),
                "consensus": {
                    "anchor_id": anchor_id,
                    "source_candidate_ids": sources,
                    "applied": bool(detections),
                    "min_iou": self.min_iou,
                    "max_area_growth": self.max_area_growth,
                },
            },
            cost={"calls": 1, "pixels": 0.0, "wall_time_s": time.monotonic() - start},
        )


def _factory(options):
    if options:
        raise ValueError("detection_consensus 没有部署选项")
    return DetectionConsensusTool()


register_tool_factory(DetectionConsensusTool.name, _factory)
