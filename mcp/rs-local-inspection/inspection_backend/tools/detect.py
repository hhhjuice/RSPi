"""真实目标检测器适配层（惰性加载）。

- AirplaneDetectorTool 复用本地 YOLO 飞机权重，只输出飞机候选。
- GroundingDinoDetectorTool 提供文本提示驱动的开放词汇候选检测。
- 两类检测器都复用 tile_plan，预算估算与实际切片计划一致。
- 权重、模型或依赖缺失时返回 unsupported，不回退模拟工具。
"""

from __future__ import annotations

import os
import time
from typing import Any, Dict, List, Optional, Tuple

from ..data.grid import plan_pixels, tile_plan, validate_tile_params
from ..schemas import bbox_iou, is_number
from .base import Tool, ToolContext, UnsupportedParams, sha256_file

DEFAULT_WEIGHTS = os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(__file__))),
    "weights",
    "yolo_airplane",
    "exp32_yolov8l_960_hrplanes.pt",
)
AIRPLANE_ALIASES = ("airplane", "plane", "aircraft")


class AirplaneDetectorTool(Tool):
    name = "airplane_detector"
    version = "yolov8l-960-hrplanes-exp32-count-review-v1"
    provenance = "real"
    module = "局部视觉识别"
    output_kind = "detections"
    description = "飞机候选检测器（本地 YOLO）。输入一次裁剪，输出已回填原图坐标的候选框与分数。"
    preconditions = "input_action_id 必须引用一次成功的裁剪；权重与类别表必须存在"
    limits = (
        "只找飞机候选，不判断机型（A220 等由视觉观察判断）；整窗大图会被缩放到 imgsz，小目标易漏；"
        "tile 切片保持分辨率但按子调用与含重叠像素计费"
    )

    def params_schema(self):
        return {
            "type": "object",
            "properties": {
                "input_action_id": {"type": "string", "description": "裁剪动作 id"},
                "conf": {"type": "number", "description": "置信度阈值 (0,1)，默认 0.25"},
                "count_review": {
                    "type": "boolean",
                    "description": "仅计数时对小窗口做多视角复核，可关闭以减少开销",
                },
                "tile": {"type": "integer", "description": "0=整窗；或 >=64 的切片边长"},
                "tile_overlap": {"type": "integer", "description": "切片重叠像素，0<=overlap<tile"},
            },
            "required": ["input_action_id"],
        }

    def __init__(
        self,
        weights: Optional[str] = None,
        imgsz: int = 960,
        device: str = "cpu",
        label: str = "airplane",
    ):
        self.weights = weights or DEFAULT_WEIGHTS
        if not isinstance(imgsz, int) or isinstance(imgsz, bool) or imgsz < 64:
            raise UnsupportedParams(f"imgsz 必须是 >=64 的整数，收到 {imgsz!r}")
        self.imgsz = int(imgsz)
        self.device = str(device)
        self.label = label
        self._model = None
        self._weights_sha256: Optional[str] = None
        self._class_names: Optional[List[str]] = None
        self._airplane_cls: List[int] = []

    def _load(self):
        if self._model is None:
            if not os.path.exists(self.weights):
                raise UnsupportedParams(
                    f"检测器权重不存在: {self.weights}（配置 tools.airplane_detector.weights）"
                )
            try:
                from ultralytics import YOLO
            except ImportError as error:
                raise UnsupportedParams(f"缺少 ultralytics 依赖: {error}")
            self._weights_sha256 = sha256_file(self.weights)
            self._model = YOLO(self.weights)
            self._verify_class_names(getattr(self._model, "names", {}) or {})
        return self._model

    def _verify_class_names(self, names) -> None:
        values = [str(value).lower() for value in (names.values() if isinstance(names, dict) else names)]
        self._class_names = values
        self._airplane_cls = [index for index, value in enumerate(values) if value in AIRPLANE_ALIASES]
        if not self._airplane_cls:
            raise UnsupportedParams(
                f"权重类别表不含飞机类别 {AIRPLANE_ALIASES}（实际类别：{values}），拒绝把其它类别当作飞机候选"
            )

    def describe(self) -> Dict[str, Any]:
        return {
            "weights": self.weights,
            "weights_sha256": self._weights_sha256,
            "imgsz": self.imgsz,
            "device": self.device,
            "class_names": self._class_names,
            "label": self.label,
        }

    def _plan(self, params: Dict[str, Any], ctx: ToolContext) -> Optional[List[List[int]]]:
        source = ctx.get_result(params.get("input_action_id"))
        if source is None or source.status != "success" or "transform" not in source.structured:
            return None
        local_width, local_height = source.structured["transform"]["local_size"]
        tile = params.get("tile", 0)
        overlap = params.get("tile_overlap", 0)
        validate_tile_params(tile, overlap)
        return tile_plan(tile, overlap, local_width, local_height)

    def validate_params(self, params: Dict[str, Any], ctx: ToolContext) -> None:
        ctx.require_image(params.get("input_action_id"))
        if not isinstance(params.get("count_review", False), bool):
            raise UnsupportedParams("count_review 必须为布尔值")
        conf = params.get("conf", 0.25)
        if not is_number(conf) or not (0 < float(conf) < 1):
            raise UnsupportedParams(f"conf 必须是 (0,1) 内的数值，收到 {conf!r}")
        try:
            validate_tile_params(params.get("tile", 0), params.get("tile_overlap", 0))
        except ValueError as error:
            raise UnsupportedParams(str(error)) from None

    def estimate_work(self, params: Dict[str, Any], ctx: ToolContext) -> Optional[Tuple[int, float]]:
        plan = self._plan(params, ctx)
        if plan is None:
            return None
        multiplier = 1 + len(self.review_modes(params, plan))
        return multiplier * len(plan), float(multiplier * plan_pixels(plan))

    @staticmethod
    def review_modes(params, plan):
        # Cap additional inference independently of the number of tiles on large scenes.
        if (
            params.get("adaptive_count_scale")
            and params.get("count_review", True)
            and len(plan) <= 4
            and plan_pixels(plan) <= 2_000_000
        ):
            return ("native", "vertical_flip", "zoom", "inverse")
        return ()

    @staticmethod
    def recover_planes(views, original, width, height, conf):
        """Keep only interior boxes supported by different image views. Never estimate a count from gaps."""
        candidates = sorted(
            ((row, mode) for mode, rows in views.items() for row in rows if row[1] >= max(0.55, conf)),
            key=lambda pair: -pair[0][1],
        )
        occupied = [b for b, _, _ in original]
        accepted = []
        for (box, score, label), mode in candidates:
            x, y, r, b = box
            if min(x, y, width - r, height - b) < 2 or min(r - x, b - y) < 4:
                continue
            # Containment also catches loose boxes around cropped or tightly packed aircraft.
            if any(
                bbox_iou(box, old) > 0.2
                or (x <= (old[0] + old[2]) / 2 <= r and y <= (old[1] + old[3]) / 2 <= b)
                or (old[0] <= (x + r) / 2 <= old[2] and old[1] <= (y + b) / 2 <= old[3])
                for old in occupied
            ):
                continue
            support = {mode: round(score, 4)}
            for other, rows in views.items():
                if other == mode:
                    continue
                best = max(
                    (s for rect, s, kind in rows if kind == label and bbox_iou(box, rect) >= 0.5), default=0.0
                )
                if best >= max(0.18, 0.6 * conf):
                    support[other] = round(best, 4)
            # A mirrored copy can repeat the same texture error on very small objects.
            if min(r - x, b - y) < 16 and not ({"zoom", "inverse"} & support.keys()):
                continue
            if len(support) >= 2:
                occupied.append(box)
                accepted.append((box, score, label, {"view": mode, "scores": support}))
        return accepted

    def _review(self, im, modes):
        from PIL import ImageOps

        w, h = im.size
        edge = max(w, h)
        native = min(self.imgsz, max(448, 32 * round(edge / 32)))
        zoom = min(1280, max(640, 32 * round(edge * 1.85 / 32)))
        views = {}
        for mode in modes:
            image = im
            if mode == "vertical_flip":
                image = ImageOps.flip(im)
            elif mode == "inverse":
                image = ImageOps.invert(ImageOps.autocontrast(im, cutoff=2))
            size = zoom if mode == "zoom" else native
            boxes = self._predict(image, size=size, confidence=max(0.18, 0.6 * self.conf))
            if mode == "vertical_flip":
                boxes = [([x, h - b, r, h - y], s, label) for (x, y, r, b), s, label in boxes]
            views[mode] = boxes
        return views

    def count_size(self, width, height):
        # Limit the magnification of small tiles, preserving the model's stride.
        return min(self.imgsz, max(640, 32 * ((3 * max(width, height) + 63) // 64)))

    def _predict(self, image, *, size=None, confidence=None) -> List[Tuple[List[float], float, str]]:
        result = self._model.predict(
            image,
            imgsz=size or self.imgsz,
            conf=self.conf if confidence is None else confidence,
            device=self.device,
            verbose=False,
        )[0]
        output = []
        for box_result in result.boxes:
            box = box_result.xyxy[0].tolist()
            class_id = (
                int(box_result.cls[0].item()) if hasattr(box_result, "cls") and len(box_result.cls) else -1
            )
            if class_id not in self._airplane_cls:
                continue
            output.append(([float(value) for value in box], float(box_result.conf[0].item()), self.label))
        return output

    def apply(self, params: Dict[str, Any], ctx: ToolContext, action_id: str):
        from PIL import Image

        _source, path, transform = ctx.require_image(params["input_action_id"])
        self.conf = float(params.get("conf", 0.25))
        tile = params.get("tile", 0)
        overlap = params.get("tile_overlap", 0)
        try:
            self._load()
        except UnsupportedParams as error:
            return self.result(
                action_id,
                "unsupported",
                error=str(error),
                cost={"calls": 0, "pixels": 0.0},
            )

        plan = tile_plan(tile, overlap, transform["local_size"][0], transform["local_size"][1])
        modes = self.review_modes(params, plan)
        with Image.open(path) as image:
            image = image.convert("RGB")
            started = time.time()
            detections: List[Dict[str, Any]] = []
            subcalls: List[Dict[str, Any]] = []
            scales: List[float] = []
            for index, (x0, y0, x1, y1) in enumerate(plan):
                sub_image = image.crop((x0, y0, x1, y1)) if len(plan) > 1 else image
                sub_started = time.time()
                size = self.count_size(*sub_image.size) if params.get("adaptive_count_scale") else self.imgsz
                found = (
                    self._predict(sub_image, size=size) if size != self.imgsz else self._predict(sub_image)
                )
                recovered = []
                if modes:
                    recovered = self.recover_planes(
                        self._review(sub_image, modes), found, *sub_image.size, self.conf
                    )
                for box, score, label, review in [(b, s, c, None) for b, s, c in found] + recovered:
                    detection = {
                        "bbox": [
                            round(x0 + box[0], 1),
                            round(y0 + box[1], 1),
                            round(x0 + box[2], 1),
                            round(y0 + box[3], 1),
                        ],
                        "label": label,
                        "score": round(score, 4),
                    }
                    if review:
                        detection["count_review"] = review
                    if len(plan) > 1:
                        detection["tile"] = [x0, y0, x1, y1]
                    detections.append(detection)
                scales.append(size / float(max(sub_image.size)))
                subcalls.append(
                    {
                        "index": index,
                        "imgsz": size,
                        "tile": [x0, y0, x1, y1],
                        "pixels": (x1 - x0) * (y1 - y0),
                        "n_detections": len(found) + len(recovered),
                        "review_added": len(recovered),
                        "calls": 1 + len(modes),
                        "wall_time_s": round(time.time() - sub_started, 4),
                    }
                )

        wall_time = time.time() - started
        pixels = plan_pixels(plan) * (1 + len(modes))
        return self.result(
            action_id,
            "success",
            structured={
                "detection_sets": [
                    {
                        "source_action_id": params["input_action_id"],
                        "transform": transform,
                        "detections": detections,
                    }
                ],
                "n_detections": len(detections),
                "inference": {
                    "imgsz": max(s["imgsz"] for s in subcalls),
                    "adaptive_count_scale": bool(params.get("adaptive_count_scale")),
                    "count_review_views": list(modes),
                    "review_added": sum(s["review_added"] for s in subcalls),
                    "conf": self.conf,
                    "mode": "full_window" if not tile else f"tiled_{tile}",
                    "tile_overlap": overlap if tile else None,
                    "plan": plan,
                    "plan_n_tiles": len(plan),
                    "pixels_including_overlap": pixels,
                    "pixels_without_overlap": transform["local_size"][0] * transform["local_size"][1],
                    "effective_scale_min": min(scales),
                    "effective_scale_max": max(scales),
                    "subcalls": subcalls,
                    "device": self.device,
                    "weights_sha256": self._weights_sha256,
                    "wall_time_s": round(wall_time, 4),
                },
                "note": (
                    "airplane candidates only; no aircraft-type identification; "
                    "tiled mode is tiling/resampling, it creates no new detail"
                ),
            },
            cost={
                "calls": len(plan) * (1 + len(modes)),
                "pixels": float(pixels),
                "wall_time_s": round(wall_time, 4),
            },
        )


class GroundingDinoDetectorTool(Tool):
    name = "grounding_dino_detector"
    version = "grounding-dino-transformers-v2"
    provenance = "real"
    module = "初始 ROI 生成 / 局部视觉识别"
    output_kind = "detections"
    description = "Grounding DINO 开放词汇检测器。输入裁剪和文本提示，输出候选框、文本标签与分数。"
    preconditions = "input_action_id 必须引用成功裁剪；model_path 指向本地或已缓存模型"
    limits = "结果依赖文本提示和阈值；只生成候选，不替代后续证据核验与检测框融合"

    def params_schema(self):
        return {
            "type": "object",
            "properties": {
                "input_action_id": {"type": "string", "description": "裁剪动作 id"},
                "prompt": {"type": "string", "description": "开放词汇提示，例如 airplane. hangar."},
                "box_threshold": {"type": "number", "description": "候选框阈值 (0,1)，默认 0.25"},
                "text_threshold": {"type": "number", "description": "文本匹配阈值 (0,1)，默认 0.25"},
                "tile": {"type": "integer", "description": "0=整窗；或 >=64 的切片边长"},
                "tile_overlap": {"type": "integer", "description": "切片重叠像素"},
                "max_detections": {"type": "integer", "description": "按分数保留的最大候选数，默认 100"},
            },
            "required": ["input_action_id", "prompt"],
        }

    def __init__(
        self,
        model_path: Optional[str] = None,
        device: str = "cpu",
        local_files_only: bool = True,
    ):
        if not isinstance(local_files_only, bool):
            raise UnsupportedParams("local_files_only 必须是布尔值")
        self.model_path = str(model_path or "")
        self.device = str(device)
        self.local_files_only = local_files_only
        self._processor = None
        self._model = None
        self._torch = None
        self._model_sha256: Optional[str] = None

    @staticmethod
    def _normalise_prompt(prompt: str) -> str:
        prompt = prompt.strip()
        if prompt and prompt[-1] not in ".!?。！？":
            prompt += "."
        return prompt

    def describe(self) -> Dict[str, Any]:
        return {
            "model_path": self.model_path,
            "model_sha256": self._model_sha256,
            "device": self.device,
            "local_files_only": self.local_files_only,
        }

    def _load(self):
        if self._model is not None and self._processor is not None and self._torch is not None:
            return self._processor, self._model, self._torch
        if not self.model_path:
            raise UnsupportedParams(
                "Grounding DINO 未配置 model_path（配置 tools.grounding_dino_detector.model_path）"
            )
        try:
            import torch
            from transformers import AutoModelForZeroShotObjectDetection, AutoProcessor
        except ImportError as error:
            raise UnsupportedParams(f"缺少 Grounding DINO 依赖: {error}")
        try:
            self._processor = AutoProcessor.from_pretrained(
                self.model_path,
                local_files_only=self.local_files_only,
            )
            self._model = AutoModelForZeroShotObjectDetection.from_pretrained(
                self.model_path,
                local_files_only=self.local_files_only,
            )
            self._model.to(self.device)
            self._model.eval()
        except Exception as error:
            raise UnsupportedParams(
                f"Grounding DINO 模型加载失败: {self.model_path} ({type(error).__name__}: {error})"
            ) from None
        self._torch = torch
        if os.path.isfile(self.model_path):
            self._model_sha256 = sha256_file(self.model_path)
        return self._processor, self._model, self._torch

    def _plan(self, params: Dict[str, Any], ctx: ToolContext) -> Optional[List[List[int]]]:
        source = ctx.get_result(params.get("input_action_id"))
        if source is None or source.status != "success" or "transform" not in source.structured:
            return None
        local_width, local_height = source.structured["transform"]["local_size"]
        tile = params.get("tile", 0)
        overlap = params.get("tile_overlap", 0)
        validate_tile_params(tile, overlap)
        return tile_plan(tile, overlap, local_width, local_height)

    def validate_params(self, params: Dict[str, Any], ctx: ToolContext) -> None:
        ctx.require_image(params.get("input_action_id"))
        prompt = params.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip():
            raise UnsupportedParams("prompt 必须是非空字符串")
        if len(prompt.strip()) > 512:
            raise UnsupportedParams("prompt 长度不能超过 512 个字符")
        for key, default in (("box_threshold", 0.25), ("text_threshold", 0.25)):
            value = params.get(key, default)
            if not is_number(value) or not (0 < float(value) < 1):
                raise UnsupportedParams(f"{key} 必须是 (0,1) 内的数值，收到 {value!r}")
        max_detections = params.get("max_detections", 100)
        if not isinstance(max_detections, int) or isinstance(max_detections, bool) or max_detections < 1:
            raise UnsupportedParams("max_detections 必须是 >=1 的整数")
        try:
            validate_tile_params(params.get("tile", 0), params.get("tile_overlap", 0))
        except ValueError as error:
            raise UnsupportedParams(str(error)) from None

    def estimate_work(self, params: Dict[str, Any], ctx: ToolContext) -> Optional[Tuple[int, float]]:
        plan = self._plan(params, ctx)
        if plan is None:
            return None
        return len(plan), float(plan_pixels(plan))

    def _predict(
        self,
        image,
        prompt: str,
        box_threshold: float,
        text_threshold: float,
    ) -> List[Tuple[List[float], float, str]]:
        processor, model, torch = self._load()
        inputs = processor(images=image, text=prompt, return_tensors="pt")
        if hasattr(inputs, "to"):
            inputs = inputs.to(self.device)
        else:
            inputs = {
                key: value.to(self.device) if hasattr(value, "to") else value for key, value in inputs.items()
            }
        with torch.no_grad():
            outputs = model(**inputs)
        postprocess = getattr(processor, "post_process_grounded_object_detection", None)
        if postprocess is None:
            raise UnsupportedParams("当前 transformers 版本不支持 Grounding DINO 后处理")
        kwargs = {
            "input_ids": inputs.get("input_ids"),
            "text_threshold": text_threshold,
            "target_sizes": [(image.height, image.width)],
        }
        import inspect

        threshold_name = (
            "box_threshold" if "box_threshold" in inspect.signature(postprocess).parameters else "threshold"
        )
        kwargs[threshold_name] = box_threshold
        result = postprocess(outputs=outputs, **kwargs)[0]

        boxes = result.get("boxes", [])
        scores = result.get("scores", [])
        labels = result.get("text_labels")
        if labels is None:
            labels = result.get("labels", [])
        found: List[Tuple[List[float], float, str]] = []
        for index, box in enumerate(boxes):
            box_values = box.tolist() if hasattr(box, "tolist") else list(box)
            score_value = scores[index]
            score = float(score_value.item() if hasattr(score_value, "item") else score_value)
            label_value = labels[index] if index < len(labels) else prompt
            if hasattr(label_value, "item") and not isinstance(label_value, str):
                label_value = label_value.item()
            label = str(label_value).strip().strip(".") or prompt.rstrip(".")
            found.append(([float(value) for value in box_values], score, label))
        return found

    def apply(self, params: Dict[str, Any], ctx: ToolContext, action_id: str):
        from PIL import Image

        _source, path, transform = ctx.require_image(params["input_action_id"])
        prompt = self._normalise_prompt(params["prompt"])
        box_threshold = float(params.get("box_threshold", 0.25))
        text_threshold = float(params.get("text_threshold", 0.25))
        max_detections = int(params.get("max_detections", 100))
        tile = params.get("tile", 0)
        overlap = params.get("tile_overlap", 0)
        try:
            self._load()
        except UnsupportedParams as error:
            return self.result(
                action_id,
                "unsupported",
                error=str(error),
                cost={"calls": 0, "pixels": 0.0},
            )

        plan = tile_plan(tile, overlap, transform["local_size"][0], transform["local_size"][1])
        with Image.open(path) as image:
            image = image.convert("RGB")
            started = time.time()
            detections: List[Dict[str, Any]] = []
            subcalls: List[Dict[str, Any]] = []
            processed_pixels = 0
            for index, (x0, y0, x1, y1) in enumerate(plan):
                sub_image = image.crop((x0, y0, x1, y1)) if len(plan) > 1 else image
                sub_started = time.time()
                try:
                    found = self._predict(
                        sub_image,
                        prompt,
                        box_threshold,
                        text_threshold,
                    )
                except UnsupportedParams as error:
                    return self.result(
                        action_id,
                        "unsupported",
                        error=str(error),
                        cost={"calls": index, "pixels": float(processed_pixels)},
                    )
                for box, score, label in found:
                    if len(box) != 4 or not all(is_number(v) for v in box) or not is_number(score):
                        continue
                    tile_w, tile_h = x1 - x0, y1 - y0
                    clipped = [max(0.0, box[0]), max(0.0, box[1]), min(tile_w, box[2]), min(tile_h, box[3])]
                    coords = [
                        round(x0 + clipped[0], 1),
                        round(y0 + clipped[1], 1),
                        round(x0 + clipped[2], 1),
                        round(y0 + clipped[3], 1),
                    ]
                    if coords[2] <= coords[0] or coords[3] <= coords[1]:
                        continue
                    detection = {
                        "bbox": coords,
                        "clipped_to_tile": clipped != list(box),
                        "label": label,
                        "score": round(score, 4),
                        "prompt": prompt,
                    }
                    if len(plan) > 1:
                        detection["tile"] = [x0, y0, x1, y1]
                    detections.append(detection)
                tile_pixels = (x1 - x0) * (y1 - y0)
                processed_pixels += tile_pixels
                subcalls.append(
                    {
                        "index": index,
                        "tile": [x0, y0, x1, y1],
                        "pixels": tile_pixels,
                        "n_detections": len(found),
                        "wall_time_s": round(time.time() - sub_started, 4),
                    }
                )

        wall_time = time.time() - started
        raw_count = len(detections)
        detections.sort(key=lambda detection: detection["score"], reverse=True)
        detections = detections[:max_detections]
        pixels = plan_pixels(plan)
        return self.result(
            action_id,
            "success",
            structured={
                "detection_sets": [
                    {
                        "source_action_id": params["input_action_id"],
                        "transform": transform,
                        "detections": detections,
                    }
                ],
                "n_detections": len(detections),
                "n_raw_detections": raw_count,
                "inference": {
                    "prompt": prompt,
                    "box_threshold": box_threshold,
                    "text_threshold": text_threshold,
                    "max_detections": max_detections,
                    "mode": "full_window" if not tile else f"tiled_{tile}",
                    "tile_overlap": overlap if tile else None,
                    "plan": plan,
                    "plan_n_tiles": len(plan),
                    "pixels_including_overlap": pixels,
                    "pixels_without_overlap": transform["local_size"][0] * transform["local_size"][1],
                    "subcalls": subcalls,
                    "device": self.device,
                    "model_path": self.model_path,
                    "model_sha256": self._model_sha256,
                    "local_files_only": self.local_files_only,
                    "wall_time_s": round(wall_time, 4),
                },
                "note": (
                    "open-vocabulary candidate boxes; prompt and thresholds affect recall; "
                    "use fusion and visual evidence before the final conclusion"
                ),
            },
            cost={
                "calls": len(plan),
                "pixels": float(pixels),
                "wall_time_s": round(wall_time, 4),
            },
        )
