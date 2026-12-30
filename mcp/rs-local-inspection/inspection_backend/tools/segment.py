"""SAM2 box-prompt segmentation tool with explicit local model loading."""

from __future__ import annotations

import os
import time
from typing import Any, Dict, List, Optional, Tuple

from ..schemas import (
    detection_candidates,
    iround_outward,
    is_number,
    local_to_source,
    source_to_local,
)
from .base import Tool, ToolContext, UnsupportedParams, sha256_file


class Sam2SegmenterTool(Tool):
    name = "sam2_segmenter"
    version = "sam2-image-predictor-v4"
    provenance = "real"
    module = "局部视觉识别"
    output_kind = "segmentation"
    description = (
        "SAM2 框提示分割器。可接收显式候选框，或显式引用一次检测结果中的候选框，"
        "输出掩膜 RLE、面积、边界框与分数。"
    )
    preconditions = (
        "input_action_id 必须引用成功的图像；boxes、candidate_id 或 detection_action_id 至少提供一个；"
        "model_path 与 model_cfg 必须显式配置"
    )
    limits = (
        "只按调用时提供或引用的候选框细化轮廓，不自动调用检测器，不负责发现目标或判断类别；"
        "掩膜质量依赖提示框质量"
    )

    def params_schema(self):
        return {
            "type": "object",
            "properties": {
                "input_action_id": {"type": "string", "description": "裁剪动作 id"},
                "candidate_id": {
                    "type": "string",
                    "description": "精确检测候选 ID，如 a002:d0；可在完整覆盖该目标的新裁剪上复检",
                },
                "boxes": {
                    "type": "array",
                    "description": "可选：裁剪图局部坐标框列表 [x1,y1,x2,y2]",
                    "items": {
                        "type": "array",
                        "items": {"type": "number"},
                        "minItems": 4,
                        "maxItems": 4,
                    },
                    "minItems": 1,
                },
                "detection_action_id": {
                    "type": "string",
                    "description": "可选：显式引用已完成检测动作中的候选框，不会自动触发检测或分割",
                },
                "min_score": {
                    "type": "number",
                    "minimum": 0,
                    "maximum": 1,
                    "description": "仅筛选引用检测框的最低置信度，默认 0",
                },
                "labels": {
                    "type": "array",
                    "items": {"type": "string"},
                    "minItems": 1,
                    "uniqueItems": True,
                    "description": "仅保留这些检测类别，不影响显式 boxes",
                },
                "max_prompts": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "本次最多使用的提示框总数，不得超过工具配置上限",
                },
                "multimask_output": {
                    "type": "boolean",
                    "description": "每个提示框是否保留多个候选掩膜，默认 false",
                },
                "max_masks": {
                    "type": "integer",
                    "description": "按分数保留的最大掩膜数，默认 64",
                },
            },
            "required": ["input_action_id"],
            "anyOf": [
                {"required": ["boxes"]},
                {"required": ["candidate_id"]},
                {"required": ["detection_action_id"]},
            ],
        }

    def __init__(
        self,
        model_path: Optional[str] = None,
        model_cfg: Optional[str] = None,
        device: str = "cpu",
        max_prompts: int = 64,
    ):
        if not isinstance(max_prompts, int) or isinstance(max_prompts, bool) or max_prompts < 1:
            raise UnsupportedParams("max_prompts 必须是 >=1 的整数")
        self.model_path = str(model_path or "")
        self.model_cfg = str(model_cfg or "")
        self.device = str(device)
        self.max_prompts = max_prompts
        self._predictor = None
        self._numpy = None
        self._model_sha256: Optional[str] = None

    def describe(self) -> Dict[str, Any]:
        return {
            "model_path": self.model_path,
            "model_cfg": self.model_cfg,
            "model_sha256": self._model_sha256,
            "device": self.device,
            "max_prompts": self.max_prompts,
        }

    def _load(self):
        if self._predictor is not None and self._numpy is not None:
            return self._predictor, self._numpy
        if not self.model_path:
            raise UnsupportedParams("SAM2 未配置 model_path（配置 tools.sam2_segmenter.model_path）")
        if not self.model_cfg:
            raise UnsupportedParams("SAM2 未配置 model_cfg（配置 tools.sam2_segmenter.model_cfg）")
        if not os.path.exists(self.model_path):
            raise UnsupportedParams(f"SAM2 权重不存在: {self.model_path}")
        try:
            import numpy as np
            from sam2.build_sam import build_sam2
            from sam2.sam2_image_predictor import SAM2ImagePredictor
        except ImportError as error:
            raise UnsupportedParams(f"缺少 SAM2 依赖: {error}")
        try:
            model = build_sam2(self.model_cfg, self.model_path, device=self.device)
            self._predictor = SAM2ImagePredictor(model)
        except Exception as error:
            raise UnsupportedParams(
                f"SAM2 模型加载失败: {self.model_path} ({type(error).__name__}: {error})"
            ) from None
        self._numpy = np
        self._model_sha256 = sha256_file(self.model_path)
        return self._predictor, self._numpy

    @staticmethod
    def _validate_box(
        box: Any,
        width: int,
        height: int,
        name: str,
    ) -> List[float]:
        if not isinstance(box, (list, tuple)) or len(box) != 4:
            raise UnsupportedParams(f"{name} 必须是四元素坐标框")
        if any(not is_number(value) for value in box):
            raise UnsupportedParams(f"{name} 坐标必须是数值")
        x1, y1, x2, y2 = [float(value) for value in box]
        if not (0 <= x1 < x2 <= width and 0 <= y1 < y2 <= height):
            raise UnsupportedParams(f"{name} 越界或退化: {box!r}，图像尺寸为 {width}x{height}")
        return [x1, y1, x2, y2]

    def _validated_prompts(
        self, params: Dict[str, Any], ctx: ToolContext
    ) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
        input_action_id = params.get("input_action_id")
        _source, _path, transform = ctx.require_image(input_action_id)
        width, height = transform["local_size"]

        prompt_limit = params.get("max_prompts", self.max_prompts)
        if (
            not isinstance(prompt_limit, int)
            or isinstance(prompt_limit, bool)
            or prompt_limit < 1
            or prompt_limit > self.max_prompts
        ):
            raise UnsupportedParams(f"max_prompts 必须是 1 到 {self.max_prompts} 的整数")

        raw_boxes = params.get("boxes")
        detection_action_id = params.get("detection_action_id")
        candidate_id = params.get("candidate_id")
        if candidate_id is not None:
            if not isinstance(candidate_id, str) or ":d" not in candidate_id:
                raise UnsupportedParams("candidate_id 必须是检测候选 ID")
            ref = candidate_id.rsplit(":d", 1)[0]
            if detection_action_id not in (None, ref):
                raise UnsupportedParams("candidate_id 与 detection_action_id 不一致")
            detection_action_id = ref
        if raw_boxes is None and detection_action_id is None:
            raise UnsupportedParams("boxes 与 detection_action_id 至少提供一个")

        prompts: List[Dict[str, Any]] = []
        if raw_boxes is not None and candidate_id is None:
            if not isinstance(raw_boxes, list) or not raw_boxes:
                raise UnsupportedParams("boxes 必须是非空列表")
            if len(raw_boxes) > prompt_limit:
                raise UnsupportedParams(f"显式 boxes 数量超过本次 max_prompts={prompt_limit}")
            for index, box in enumerate(raw_boxes):
                prompts.append(
                    {
                        "box": self._validate_box(box, width, height, f"boxes[{index}]"),
                        "prompt_source": "explicit",
                    }
                )

        min_score = params.get("min_score", 0.0)
        if not is_number(min_score) or not 0 <= float(min_score) <= 1:
            raise UnsupportedParams("min_score 必须是 0 到 1 的数值")
        min_score = float(min_score)

        raw_labels = params.get("labels")
        label_filter = None
        if raw_labels is not None:
            if (
                not isinstance(raw_labels, list)
                or not raw_labels
                or any(not isinstance(label, str) or not label.strip() for label in raw_labels)
            ):
                raise UnsupportedParams("labels 必须是非空字符串列表")
            label_filter = {label.strip().casefold() for label in raw_labels}

        if detection_action_id is not None:
            if not isinstance(detection_action_id, str) or not detection_action_id:
                raise UnsupportedParams("detection_action_id 必须是非空字符串")
            detection_result = ctx.require_result(detection_action_id)
            detection_sets = detection_result.structured.get("detection_sets")
            if not isinstance(detection_sets, list) or not detection_sets:
                raise UnsupportedParams(f"动作 {detection_action_id} 没有可引用的 detection_sets")

            matching_sets = [
                detection_set
                for detection_set in detection_sets
                if isinstance(detection_set, dict)
                and detection_set.get("source_action_id") == input_action_id
            ]
            if not matching_sets and candidate_id is None:
                raise UnsupportedParams(
                    f"检测动作 {detection_action_id} 的坐标不属于输入图像 {input_action_id}"
                )

            detection_prompts: List[Dict[str, Any]] = []
            if any(
                not isinstance(g, dict) or not isinstance(g.get("detections"), list) for g in detection_sets
            ):
                raise UnsupportedParams("检测回执缺少有效的候选列表")
            for cid, group, detection in detection_candidates(detection_action_id, detection_sets):
                if candidate_id is not None and cid != candidate_id:
                    continue
                if candidate_id is None and group.get("source_action_id") != input_action_id:
                    continue
                if not isinstance(detection, dict):
                    continue
                score, label = detection.get("score", 0.0), str(detection.get("label", ""))
                if (
                    not is_number(score)
                    or score < min_score
                    or (label_filter and label.casefold() not in label_filter)
                ):
                    continue
                try:
                    src = group["transform"]
                    box = self._validate_box(detection.get("bbox"), *src["local_size"], cid)
                    if group["source_action_id"] != input_action_id:
                        box = self._validate_box(
                            source_to_local(transform, local_to_source(src, box)), width, height, cid
                        )
                except UnsupportedParams:
                    if candidate_id is not None:
                        raise
                    continue
                if candidate_id is not None and raw_boxes is not None:
                    if not isinstance(raw_boxes, list) or len(raw_boxes) != 1:
                        raise UnsupportedParams("指定候选只接受一个对应提示框")
                    supplied = self._validate_box(raw_boxes[0], width, height, "boxes[0]")
                    if any(abs(a - b) > 1e-5 for a, b in zip(box, supplied)):
                        raise UnsupportedParams("显式提示框与指定检测候选不一致")
                detection_prompts.append(
                    {
                        "box": box,
                        "prompt_source": "detection_reference",
                        "candidate_id": cid,
                        "detection_action_id": detection_action_id,
                        "detection_label": label,
                        "detection_score": score,
                    }
                )

            detection_prompts.sort(key=lambda prompt: prompt["detection_score"], reverse=True)
            remaining = prompt_limit - len(prompts)
            prompts.extend(detection_prompts[:remaining])

        if not prompts:
            raise UnsupportedParams("没有符合筛选条件的提示框")
        return prompts, transform

    def validate_params(self, params: Dict[str, Any], ctx: ToolContext) -> None:
        self._validated_prompts(params, ctx)
        multimask_output = params.get("multimask_output", False)
        if not isinstance(multimask_output, bool):
            raise UnsupportedParams("multimask_output 必须是布尔值")
        max_masks = params.get("max_masks", 64)
        if not isinstance(max_masks, int) or isinstance(max_masks, bool) or max_masks < 1:
            raise UnsupportedParams("max_masks 必须是 >=1 的整数")

    def estimate_work(self, params: Dict[str, Any], ctx: ToolContext) -> Optional[Tuple[int, float]]:
        try:
            prompts, transform = self._validated_prompts(params, ctx)
        except UnsupportedParams:
            return None
        width, height = transform["local_size"]
        return 1 + len(prompts), float(width * height)

    @staticmethod
    def _encode_rle(mask, np) -> Dict[str, Any]:
        array = np.asarray(mask, dtype=np.uint8)
        flat = array.flatten(order="F")
        counts: List[int] = []
        previous = 0
        run_length = 0
        for value in flat:
            current = int(value != 0)
            if current == previous:
                run_length += 1
            else:
                counts.append(run_length)
                run_length = 1
                previous = current
        counts.append(run_length)
        return {
            "size": [int(array.shape[0]), int(array.shape[1])],
            "counts": counts,
        }

    @staticmethod
    def _mask_geometry(mask, np) -> Tuple[List[int], int]:
        ys, xs = np.nonzero(mask)
        if len(xs) == 0:
            return [0, 0, 0, 0], 0
        return (
            [
                int(xs.min()),
                int(ys.min()),
                int(xs.max()) + 1,
                int(ys.max()) + 1,
            ],
            int(len(xs)),
        )

    def apply(self, params: Dict[str, Any], ctx: ToolContext, action_id: str):
        from PIL import Image

        _source, path, transform = ctx.require_image(params["input_action_id"])
        prompts, _transform = self._validated_prompts(params, ctx)
        multimask_output = params.get("multimask_output", False)
        max_masks = params.get("max_masks", 64)
        try:
            predictor, np = self._load()
        except UnsupportedParams as error:
            return self.result(
                action_id,
                "unsupported",
                error=str(error),
                cost={"calls": 0, "pixels": 0.0},
            )

        with Image.open(path) as image:
            image_array = np.array(image.convert("RGB"), copy=True)

        started = time.time()
        predictor.set_image(image_array)
        segments: List[Dict[str, Any]] = []
        subcalls: List[Dict[str, Any]] = []
        for prompt_index, prompt in enumerate(prompts):
            box = prompt["box"]
            prompt_started = time.time()
            masks, scores, _logits = predictor.predict(
                box=np.asarray(box, dtype=np.float32),
                multimask_output=multimask_output,
            )
            mask_array = np.asarray(masks)
            if mask_array.ndim == 2:
                mask_array = mask_array[None, ...]
            score_array = np.asarray(scores).reshape(-1)
            prompt_scores: List[float] = []
            prompt_metadata = {key: value for key, value in prompt.items() if key != "box"}
            for candidate_index, mask in enumerate(mask_array):
                score = float(score_array[candidate_index]) if candidate_index < len(score_array) else 0.0
                bbox, area = self._mask_geometry(mask, np)
                mapped = local_to_source(transform, bbox)
                if area:
                    bbox_global = iround_outward(mapped)
                    # Resizing to an integer raster can round the last column/row.
                    bounds = transform["roi_effective"]
                    bbox_global = [
                        max(bounds[0], bbox_global[0]),
                        max(bounds[1], bbox_global[1]),
                        min(bounds[2], bbox_global[2]),
                        min(bounds[3], bbox_global[3]),
                    ]
                else:
                    bbox_global = [int(v) for v in mapped]
                segment = {
                    "prompt_index": prompt_index,
                    "candidate_index": candidate_index,
                    "prompt_box": box,
                    "bbox": bbox,
                    "bbox_global": bbox_global,
                    "area": area,
                    "touches_source_boundary": bool(
                        area
                        and (
                            bbox[0] <= 1
                            or bbox[1] <= 1
                            or bbox[2] >= transform["local_size"][0] - 1
                            or bbox[3] >= transform["local_size"][1] - 1
                        )
                    ),
                    "score": round(score, 4),
                    "rle": self._encode_rle(mask, np),
                }
                segment.update(prompt_metadata)
                segments.append(segment)
                prompt_scores.append(score)
            subcall = {
                "prompt_index": prompt_index,
                "box": box,
                "n_candidates": len(mask_array),
                "best_score": (round(max(prompt_scores), 4) if prompt_scores else None),
                "wall_time_s": round(time.time() - prompt_started, 4),
            }
            subcall.update(prompt_metadata)
            subcalls.append(subcall)

        segments.sort(key=lambda item: item["score"], reverse=True)
        n_raw_segments = len(segments)
        segments = segments[:max_masks]
        width, height = transform["local_size"]
        wall_time = time.time() - started
        explicit_count = sum(prompt["prompt_source"] == "explicit" for prompt in prompts)
        detection_count = len(prompts) - explicit_count
        if explicit_count and detection_count:
            input_mode = "mixed"
        elif detection_count:
            input_mode = "detection_reference"
        else:
            input_mode = "explicit_boxes"
        return self.result(
            action_id,
            "success",
            structured={
                "segmentation_sets": [
                    {
                        "source_action_id": params["input_action_id"],
                        "detection_action_id": (
                            params.get("detection_action_id")
                            or (prompts[0].get("detection_action_id") if params.get("candidate_id") else None)
                        ),
                        "transform": transform,
                        "segments": segments,
                    }
                ],
                "n_segments": len(segments),
                "n_raw_segments": n_raw_segments,
                "inference": {
                    "model": "sam2",
                    "model_cfg": self.model_cfg,
                    "model_sha256": self._model_sha256,
                    "device": self.device,
                    "input_mode": input_mode,
                    "prompt_source_counts": {
                        "explicit": explicit_count,
                        "detection_reference": detection_count,
                    },
                    "multimask_output": multimask_output,
                    "prompt_calls": len(prompts),
                    "subcalls": subcalls,
                    "wall_time_s": round(wall_time, 4),
                },
                "note": (
                    "SAM2 runs only when explicitly called; a detection_action_id is an optional "
                    "reference and never triggers automatic chaining"
                ),
            },
            cost={
                "calls": 1 + len(prompts),
                "pixels": float(width * height),
                "wall_time_s": round(wall_time, 4),
            },
        )
