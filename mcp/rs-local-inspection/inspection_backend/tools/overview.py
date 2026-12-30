"""等比缩放的概览图：长边缩到 max_side 以内，不拉伸、不改变长宽比。

概览是"降采样观察"，不能等同于原生分辨率检查。transform.scale = 输出像素/原图像素，
局部坐标仍可按 local_to_source 回填到原图。计费像素按输出图像的像素计（整幅重采样）。
"""

from __future__ import annotations

import os
import time
from typing import Any, Dict, Optional, Tuple

from ..schemas import COORD_PROTOCOL, ToolResult, is_int, validate_bbox
from .base import Tool, ToolContext, UnsupportedParams


class OverviewTool(Tool):
    name = "overview"
    version = "overview-v1"
    provenance = "real"
    module = "局部图像处理"
    output_kind = "image"
    scheduler_visible = False  # 对纯文本调度器：单独生成概览图不构成新的视觉证据，不直接暴露
    description = "生成等比缩小的概览图（长边<=max_side，不拉伸）。供内部流程或随后的视觉观察使用。"
    preconditions = "roi（可选）必须在影像范围内"
    limits = "降采样观察不等于原生分辨率检查；缩小后的小目标信息已丢失"

    def params_schema(self):
        return {
            "type": "object",
            "properties": {
                "max_side": {"type": "integer", "description": "长边像素上限，默认 1024"},
                "roi": {
                    "type": "array",
                    "items": {"type": "integer"},
                    "description": "可选：只对某个区域生成概览",
                },
            },
            "required": [],
        }

    def validate_params(self, params: Dict[str, Any], ctx: ToolContext) -> None:
        ms = params.get("max_side", 1024)
        if not is_int(ms) or ms < 64:
            raise UnsupportedParams(f"max_side 必须是 >=64 的整数，收到 {ms!r}")
        if params.get("roi") is not None:
            try:
                validate_bbox(params["roi"], ctx.asset.width, ctx.asset.height, what="overview.roi")
            except ValueError as e:
                raise UnsupportedParams(str(e))

    def _region(self, params: Dict[str, Any], ctx: ToolContext):
        roi = params.get("roi") or [0, 0, ctx.asset.width, ctx.asset.height]
        return validate_bbox(roi, ctx.asset.width, ctx.asset.height, what="overview.roi")

    def estimate_work(self, params: Dict[str, Any], ctx: ToolContext) -> Optional[Tuple[int, float]]:
        roi = self._region(params, ctx)
        ms = int(params.get("max_side", 1024))
        w, h = roi[2] - roi[0], roi[3] - roi[1]
        s = min(1.0, ms / float(max(w, h)))
        return 1, float(round(w * s) * round(h * s))

    def apply(self, params: Dict[str, Any], ctx: ToolContext, action_id: str) -> ToolResult:
        roi = self._region(params, ctx)
        ms = int(params.get("max_side", 1024))
        t0 = time.time()
        img = ctx.asset.crop(roi)
        scale = min(1.0, ms / float(max(img.size)))
        if scale < 1.0:
            img = img.resize((max(1, round(img.size[0] * scale)), max(1, round(img.size[1] * scale))))
        rel = os.path.join("crops", f"{action_id}.png")
        os.makedirs(os.path.join(ctx.run_dir, "crops"), exist_ok=True)
        img.save(os.path.join(ctx.run_dir, rel))
        wall = time.time() - t0
        transform = {
            "roi_requested": list(roi),
            "roi_effective": list(roi),
            "origin": [roi[0], roi[1]],
            "scale": scale,
            "local_size": [img.size[0], img.size[1]],
            "coord_protocol": COORD_PROTOCOL,
        }
        return self.result(
            action_id,
            "success",
            outputs={"image_png": rel},
            structured={
                "transform": transform,
                "note": "降采样概览（等比缩放，长边<=%d）；不等于原生分辨率检查" % ms,
            },
            cost={"calls": 1, "pixels": float(img.size[0] * img.size[1]), "wall_time_s": round(wall, 4)},
        )
