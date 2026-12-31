"""RemoteCLIP ROI 搜索与筛选工具。"""

from __future__ import annotations

import math
import os
import time
from typing import Any, Dict, List, Optional

from ..schemas import ToolResult
from .base import Tool, ToolContext, UnsupportedParams, sha256_file


class _OpenClipRemoteBackend:
    def __init__(self, model, preprocess, tokenizer, torch, device: str):
        self.model = model
        self.preprocess = preprocess
        self.tokenizer = tokenizer
        self.torch = torch
        self.device = device

    def score(self, images, query: str) -> List[float]:
        image_batch = self.torch.stack([self.preprocess(image) for image in images])
        image_batch = image_batch.to(self.device)
        text_tokens = self.tokenizer([query])
        if hasattr(text_tokens, "to"):
            text_tokens = text_tokens.to(self.device)

        with self.torch.no_grad():
            image_features = self.model.encode_image(image_batch)
            text_features = self.model.encode_text(text_tokens)
            image_features = image_features / image_features.norm(dim=-1, keepdim=True).clamp_min(1e-12)
            text_features = text_features / text_features.norm(dim=-1, keepdim=True).clamp_min(1e-12)

        similarities = image_features @ text_features[0]
        return [float(value) for value in similarities.detach().cpu().tolist()]


class RemoteClipRoiRankerTool(Tool):
    name = "remoteclip_roi_ranker"
    version = "remoteclip-v1"
    provenance = "real"
    module = "ROI搜索筛选"
    output_kind = "roi_ranking"
    description = "使用 RemoteCLIP 对已产出的候选区域图像与文本查询进行相似度排序。"
    preconditions = "input_action_ids 必须引用成功的图像动作；模型路径必须已配置。"
    limits = "只排序传入的候选图像，不自动裁剪、检测、分割或生成新的 ROI。"

    def __init__(
        self,
        model_path: Optional[str] = None,
        model_name: str = "ViT-B-32",
        device: str = "cpu",
    ):
        self.model_path = str(model_path or "")
        self.model_name = str(model_name)
        self.device = str(device)
        self._backend = None
        self._model_sha256: Optional[str] = None

    def params_schema(self) -> Dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "input_action_ids": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "候选区域图像对应的动作 id 数组",
                },
                "query": {
                    "type": "string",
                    "description": "用于筛选候选区域的文本查询",
                },
                "top_k": {
                    "type": "integer",
                    "description": "返回前 k 个候选，默认返回全部",
                },
            },
            "required": ["input_action_ids", "query"],
        }

    def describe(self) -> Dict[str, Any]:
        return {
            "model_path": self.model_path,
            "model_name": self.model_name,
            "device": self.device,
            "model_sha256": self._model_sha256,
        }

    def _candidate_records(self, params: Dict[str, Any], ctx: ToolContext):
        action_ids = params.get("input_action_ids")
        if not isinstance(action_ids, list) or not action_ids:
            raise UnsupportedParams("input_action_ids 必须是非空动作 id 数组")

        records = []
        seen = set()
        for action_id in action_ids:
            if not isinstance(action_id, str) or not action_id.strip():
                raise UnsupportedParams("input_action_ids 中的动作 id 必须是非空字符串")
            if action_id in seen:
                raise UnsupportedParams(f"input_action_ids 不能重复引用动作 {action_id}")
            seen.add(action_id)
            result, path, transform = ctx.require_image(action_id)
            records.append((action_id, result, path, transform))
        return records

    def validate_params(self, params: Dict[str, Any], ctx: ToolContext) -> None:
        self._candidate_records(params, ctx)

        query = params.get("query")
        if not isinstance(query, str) or not query.strip():
            raise UnsupportedParams("query 必须是非空字符串")
        if len(query.strip()) > 512:
            raise UnsupportedParams("query 长度不能超过 512 个字符")

        top_k = params.get("top_k")
        if top_k is not None and (not isinstance(top_k, int) or isinstance(top_k, bool) or top_k < 1):
            raise UnsupportedParams("top_k 必须是 >=1 的整数")
        if top_k is not None and top_k > len(params["input_action_ids"]):
            raise UnsupportedParams("top_k 不能大于候选区域数量")

    def estimate_work(self, params: Dict[str, Any], ctx: ToolContext):
        try:
            records = self._candidate_records(params, ctx)
        except UnsupportedParams:
            return None

        pixels = 0
        for _, _, _, transform in records:
            width, height = transform.get("local_size", [0, 0])
            pixels += int(width) * int(height)
        return 1, float(pixels)

    def _load(self):
        if self._backend is not None:
            return self._backend
        if not self.model_path:
            raise UnsupportedParams(
                "RemoteCLIP 未配置 model_path（配置 tools.remoteclip_roi_ranker.model_path）"
            )
        if not os.path.exists(self.model_path):
            raise UnsupportedParams(f"RemoteCLIP 权重或模型路径不存在: {self.model_path}")

        try:
            import open_clip
            import torch
        except ImportError as error:
            raise UnsupportedParams(f"缺少 RemoteCLIP 依赖: {error}") from None

        try:
            model, _, preprocess = open_clip.create_model_and_transforms(
                self.model_name,
                pretrained=self.model_path,
                device=self.device,
            )
            tokenizer = open_clip.get_tokenizer(self.model_name)
            model.eval()
        except Exception as error:
            raise UnsupportedParams(
                f"RemoteCLIP 模型加载失败: {self.model_path} ({type(error).__name__}: {error})"
            ) from None

        if os.path.isfile(self.model_path):
            self._model_sha256 = sha256_file(self.model_path)
        self._backend = _OpenClipRemoteBackend(
            model=model,
            preprocess=preprocess,
            tokenizer=tokenizer,
            torch=torch,
            device=self.device,
        )
        return self._backend

    def apply(
        self,
        params: Dict[str, Any],
        ctx: ToolContext,
        action_id: str,
    ) -> ToolResult:
        started = time.time()
        self.validate_params(params, ctx)
        records = self._candidate_records(params, ctx)
        query = params["query"].strip()
        top_k = params.get("top_k")

        try:
            backend = self._load()
            from PIL import Image

            images = []
            for _, _, path, _ in records:
                with Image.open(path) as image:
                    images.append(image.convert("RGB"))
            scores = backend.score(images, query)
        except UnsupportedParams as error:
            return self.result(
                action_id,
                "unsupported",
                error=str(error),
                cost={
                    "calls": 0,
                    "pixels": 0.0,
                    "wall_time_s": round(time.time() - started, 4),
                },
            )
        except Exception as error:
            return self.result(
                action_id,
                "unsupported",
                error=f"RemoteCLIP 推理失败: {type(error).__name__}: {error}",
                cost={
                    "calls": 0,
                    "pixels": 0.0,
                    "wall_time_s": round(time.time() - started, 4),
                },
            )

        if len(scores) != len(records):
            return self.result(
                action_id,
                "unsupported",
                error=(f"RemoteCLIP 返回的相似度数量不匹配: 期望 {len(records)}，收到 {len(scores)}"),
                cost={
                    "calls": 1,
                    "pixels": 0.0,
                    "wall_time_s": round(time.time() - started, 4),
                },
            )

        numeric_scores = []
        for score in scores:
            value = float(score)
            if not math.isfinite(value):
                return self.result(
                    action_id,
                    "unsupported",
                    error="RemoteCLIP 返回了非有限相似度",
                    cost={
                        "calls": 1,
                        "pixels": 0.0,
                        "wall_time_s": round(time.time() - started, 4),
                    },
                )
            numeric_scores.append(value)

        ranked = sorted(
            zip(records, numeric_scores),
            key=lambda item: item[1],
            reverse=True,
        )
        if top_k is not None:
            ranked = ranked[:top_k]

        ranked_rois = []
        for rank, ((source_id, result, _, transform), score) in enumerate(ranked, start=1):
            ranked_rois.append(
                {
                    "rank": rank,
                    "input_action_id": source_id,
                    "source_tool": result.tool_name,
                    "similarity": round(score, 6),
                    "roi": transform.get("roi_effective") or transform.get("roi_requested"),
                    "transform": transform,
                }
            )

        total_pixels = sum(
            int(transform.get("local_size", [0, 0])[0]) * int(transform.get("local_size", [0, 0])[1])
            for _, _, _, transform in records
        )
        return self.result(
            action_id,
            "success",
            structured={
                "query": query,
                "candidate_action_ids": [record[0] for record in records],
                "n_candidates": len(records),
                "n_returned": len(ranked_rois),
                "ranked_rois": ranked_rois,
                "inference": {
                    "model_path": self.model_path,
                    "model_name": self.model_name,
                    "model_sha256": self._model_sha256,
                    "device": self.device,
                    "top_k": top_k,
                    "candidate_pixels": total_pixels,
                },
                "note": "仅对已产出的候选图像排序；不会自动裁剪、检测或分割。",
            },
            cost={
                "calls": 1,
                "pixels": float(total_pixels),
                "wall_time_s": round(time.time() - started, 4),
            },
        )
