"""局部图像裁切：单 ROI、SAHI 式重叠切片与多尺度切片。"""

from __future__ import annotations

import os
import time
from typing import Any, Dict, List, Optional, Sequence, Tuple

from ..schemas import COORD_PROTOCOL, BBox, ToolResult, is_int, validate_bbox
from .base import Tool, ToolContext, UnsupportedParams


def expand_with_context(roi: BBox, context_px: int, width: int, height: int) -> BBox:
    return [
        max(0, roi[0] - context_px),
        max(0, roi[1] - context_px),
        min(width, roi[2] + context_px),
        min(height, roi[3] + context_px),
    ]


def effective_crop(params, width=None, height=None):
    roi = validate_bbox(params.get("roi"), width, height, what="roi_crop.roi")
    padding = params.get("context_px", 0)
    if not is_int(padding) or padding < 0:
        raise ValueError("context_px 必须是非负整数")
    if not padding:
        return roi
    if width is None or height is None:
        raise ValueError("带上下文的裁剪需要原图尺寸")
    return expand_with_context(roi, padding, width, height)


def crop_within_regions(roi, regions):
    return any(x0 <= roi[0] and y0 <= roi[1] and roi[2] <= x1 and roi[3] <= y1 for x0, y0, x1, y1 in regions)


def _axis_starts(length: int, tile_size: int, overlap_ratio: float) -> List[int]:
    if not is_int(length) or length <= 0:
        raise ValueError(f"length 必须是正整数，收到 {length!r}")
    if not is_int(tile_size) or tile_size <= 0:
        raise ValueError(f"tile_size 必须是正整数，收到 {tile_size!r}")
    if isinstance(overlap_ratio, bool) or not isinstance(overlap_ratio, (int, float)):
        raise ValueError(f"overlap_ratio 必须是 [0,1) 内的数值，收到 {overlap_ratio!r}")
    overlap = float(overlap_ratio)
    if not 0.0 <= overlap < 1.0:
        raise ValueError(f"overlap_ratio 必须是 [0,1) 内的数值，收到 {overlap_ratio!r}")
    if tile_size >= length:
        return [0]
    stride = max(1, int(round(tile_size * (1.0 - overlap))))
    last = length - tile_size
    starts = list(range(0, last + 1, stride))
    if starts[-1] != last:
        starts.append(last)
    return starts


def generate_sahi_windows(
    width: int,
    height: int,
    tile_size: int,
    overlap_ratio: float = 0.2,
    roi: Optional[Sequence[int]] = None,
) -> List[BBox]:
    """生成覆盖 ROI 的 SAHI 式重叠窗口，并将末端窗口贴齐边界。"""
    if not is_int(width) or width <= 0 or not is_int(height) or height <= 0:
        raise ValueError("width 和 height 必须是正整数")
    area = (
        validate_bbox(roi, width, height, what="image_slicing.roi")
        if roi is not None
        else [0, 0, width, height]
    )
    area_width = area[2] - area[0]
    area_height = area[3] - area[1]
    x_starts = _axis_starts(area_width, tile_size, overlap_ratio)
    y_starts = _axis_starts(area_height, tile_size, overlap_ratio)
    windows: List[BBox] = []
    for y_start in y_starts:
        for x_start in x_starts:
            x0 = area[0] + x_start
            y0 = area[1] + y_start
            windows.append(
                [
                    x0,
                    y0,
                    min(area[2], x0 + tile_size),
                    min(area[3], y0 + tile_size),
                ]
            )
    return windows


def generate_multiscale_windows(
    width: int,
    height: int,
    tile_sizes: Sequence[int],
    overlap_ratio: float = 0.2,
    roi: Optional[Sequence[int]] = None,
) -> List[Dict[str, Any]]:
    """按多个尺度生成切片；不同尺度产生完全相同的窗口时只保留一次。"""
    if not isinstance(tile_sizes, (list, tuple)) or not tile_sizes:
        raise ValueError("tile_sizes 必须是非空整数数组")
    specs: List[Dict[str, Any]] = []
    seen = set()
    for scale_index, tile_size in enumerate(tile_sizes):
        if not is_int(tile_size) or tile_size <= 0:
            raise ValueError(f"tile_sizes 必须全部为正整数，收到 {tile_size!r}")
        for bbox in generate_sahi_windows(width, height, tile_size, overlap_ratio, roi):
            key = tuple(bbox)
            if key in seen:
                continue
            seen.add(key)
            specs.append(
                {
                    "scale_index": scale_index,
                    "tile_size": tile_size,
                    "bbox": bbox,
                }
            )
    return specs


class RoiCropTool(Tool):
    name = "roi_crop"
    version = "crop-v1"
    provenance = "real"
    module = "局部图像处理"
    output_kind = "image"
    description = "从原图裁剪一个区域（原生分辨率，不缩放），返回裁剪图与坐标变换。"
    preconditions = "roi 必须是影像范围内的整数坐标（左闭右开）"
    limits = "获取裁剪图不等于已检查；没有目标检出能力"

    def params_schema(self):
        return {
            "type": "object",
            "properties": {
                "roi": {
                    "type": "array",
                    "items": {"type": "integer"},
                    "description": "[x0,y0,x1,y1] 原图像素，左闭右开",
                },
                "context_px": {
                    "type": "integer",
                    "description": "四周附加的上下文像素，默认 0",
                },
            },
            "required": ["roi"],
        }

    def validate_params(self, params: Dict[str, Any], ctx: ToolContext) -> None:
        roi = params.get("roi")
        if roi is None:
            raise UnsupportedParams("roi_crop 需要 roi=[x0,y0,x1,y1]（原图像素、左闭右开）")
        try:
            effective_crop(params, ctx.asset.width, ctx.asset.height)
        except ValueError as exc:
            raise UnsupportedParams(str(exc))

    def estimate_work(self, params: Dict[str, Any], ctx: ToolContext) -> Optional[Tuple[int, float]]:
        try:
            effective = effective_crop(params, ctx.asset.width, ctx.asset.height)
        except ValueError:
            return None
        return 1, float((effective[2] - effective[0]) * (effective[3] - effective[1]))

    def apply(self, params: Dict[str, Any], ctx: ToolContext, action_id: str) -> ToolResult:
        roi = params["roi"]
        effective = effective_crop(params, ctx.asset.width, ctx.asset.height)
        started = time.time()
        image = ctx.asset.crop(effective)
        relative_path = os.path.join("crops", f"{action_id}.png")
        os.makedirs(os.path.join(ctx.run_dir, "crops"), exist_ok=True)
        image.save(os.path.join(ctx.run_dir, relative_path))
        transform = {
            "roi_requested": list(roi),
            "roi_effective": list(effective),
            "origin": [effective[0], effective[1]],
            "scale": 1.0,
            "local_size": [image.size[0], image.size[1]],
            "coord_protocol": COORD_PROTOCOL,
        }
        return self.result(
            action_id,
            "success",
            outputs={"image_png": relative_path},
            structured={
                "transform": transform,
                "note": "原生分辨率裁剪（未缩放）；获取≠已检查",
            },
            cost={
                "calls": 1,
                "pixels": float(image.size[0] * image.size[1]),
                "wall_time_s": round(time.time() - started, 4),
            },
        )


class ImageSlicingTool(Tool):
    name = "image_slicing"
    version = "slicing-v1"
    provenance = "real"
    module = "局部图像处理"
    output_kind = "image_set"
    description = "使用 SAHI 式重叠窗口或多尺度窗口切分原图/ROI，保存切片并返回坐标清单。"
    preconditions = "切片尺寸为正整数，重叠率位于 [0,1)，ROI 使用原图整数坐标"
    limits = "只负责切片，不执行目标检测；max_tiles 默认限制为 256"

    def params_schema(self):
        return {
            "type": "object",
            "properties": {
                "method": {
                    "type": "string",
                    "enum": ["sahi", "multiscale"],
                    "description": "切片方式，默认 sahi",
                },
                "roi": {
                    "type": "array",
                    "items": {"type": "integer"},
                    "description": "可选的原图 ROI；省略时切分整幅影像",
                },
                "tile_size": {
                    "type": "integer",
                    "description": "sahi 模式的方形切片边长，默认 512",
                },
                "tile_sizes": {
                    "type": "array",
                    "items": {"type": "integer"},
                    "description": "multiscale 模式的切片边长数组，默认 [256,512,1024]",
                },
                "overlap_ratio": {
                    "type": "number",
                    "minimum": 0.0,
                    "exclusiveMaximum": 1.0,
                    "description": "相邻切片重叠比例，默认 0.2",
                },
                "max_tiles": {
                    "type": "integer",
                    "description": "最大切片数，默认 256",
                },
            },
        }

    def _tile_specs(self, params: Dict[str, Any], ctx: ToolContext) -> List[Dict[str, Any]]:
        method = params.get("method", "sahi")
        overlap_ratio = params.get("overlap_ratio", 0.2)
        roi = params.get("roi")
        if method == "sahi":
            tile_size = params.get("tile_size", 512)
            return [
                {"scale_index": 0, "tile_size": tile_size, "bbox": bbox}
                for bbox in generate_sahi_windows(
                    ctx.asset.width,
                    ctx.asset.height,
                    tile_size,
                    overlap_ratio,
                    roi,
                )
            ]
        if method == "multiscale":
            return generate_multiscale_windows(
                ctx.asset.width,
                ctx.asset.height,
                params.get("tile_sizes", [256, 512, 1024]),
                overlap_ratio,
                roi,
            )
        raise ValueError(f"method 必须是 'sahi' 或 'multiscale'，收到 {method!r}")

    def validate_params(self, params: Dict[str, Any], ctx: ToolContext) -> None:
        max_tiles = params.get("max_tiles", 256)
        if not is_int(max_tiles) or max_tiles <= 0:
            raise UnsupportedParams(f"max_tiles 必须是正整数，收到 {max_tiles!r}")
        try:
            specs = self._tile_specs(params, ctx)
        except ValueError as exc:
            raise UnsupportedParams(str(exc))
        if len(specs) > max_tiles:
            raise UnsupportedParams(
                f"切片数量 {len(specs)} 超过 max_tiles={max_tiles}；请增大切片尺寸或降低重叠率"
            )

    def estimate_work(self, params: Dict[str, Any], ctx: ToolContext) -> Optional[Tuple[int, float]]:
        try:
            self.validate_params(params, ctx)
            specs = self._tile_specs(params, ctx)
        except UnsupportedParams:
            return None
        pixels = sum(
            (spec["bbox"][2] - spec["bbox"][0]) * (spec["bbox"][3] - spec["bbox"][1]) for spec in specs
        )
        return len(specs), float(pixels)

    def apply(self, params: Dict[str, Any], ctx: ToolContext, action_id: str) -> ToolResult:
        self.validate_params(params, ctx)
        specs = self._tile_specs(params, ctx)
        started = time.time()
        relative_dir = os.path.join("slices", action_id)
        output_dir = os.path.join(ctx.run_dir, relative_dir)
        os.makedirs(output_dir, exist_ok=True)
        tiles = []
        total_pixels = 0
        for index, spec in enumerate(specs):
            bbox = spec["bbox"]
            image = ctx.asset.crop(bbox)
            filename = f"tile_{index:04d}.png"
            relative_path = os.path.join(relative_dir, filename)
            image.save(os.path.join(ctx.run_dir, relative_path))
            total_pixels += image.size[0] * image.size[1]
            tiles.append(
                {
                    "index": index,
                    "scale_index": spec["scale_index"],
                    "tile_size": spec["tile_size"],
                    "bbox": list(bbox),
                    "origin": [bbox[0], bbox[1]],
                    "local_size": [image.size[0], image.size[1]],
                    "scale": 1.0,
                    "coord_protocol": COORD_PROTOCOL,
                    "image_png": relative_path,
                }
            )
        effective_roi = (
            validate_bbox(params["roi"], ctx.asset.width, ctx.asset.height, what="image_slicing.roi")
            if params.get("roi") is not None
            else [0, 0, ctx.asset.width, ctx.asset.height]
        )
        return self.result(
            action_id,
            "success",
            outputs={"tiles_dir": relative_dir},
            structured={
                "method": params.get("method", "sahi"),
                "roi": list(effective_roi),
                "overlap_ratio": float(params.get("overlap_ratio", 0.2)),
                "n_tiles": len(tiles),
                "tiles": tiles,
                "coord_protocol": COORD_PROTOCOL,
            },
            cost={
                "calls": len(tiles),
                "pixels": float(total_pixels),
                "wall_time_s": round(time.time() - started, 4),
            },
        )


class SelectTileTool(Tool):
    """Expose one already-written tile through the common image contract."""

    name = "select_tile"
    version = "tile-reference-v1"
    module = "局部图像处理"
    output_kind = "image"
    description = "选择 image_slicing 的一张现有切片，返回可交给检测或观察的图像动作引用。"
    preconditions = "input_action_id 引用成功的 image_slicing；index 必须存在"
    limits = "只创建文件引用，不重裁剪；切片生成费用已在 image_slicing 计入"

    def params_schema(self):
        return {
            "type": "object",
            "properties": {"input_action_id": {"type": "string"}, "index": {"type": "integer", "minimum": 0}},
            "required": ["input_action_id", "index"],
        }

    def _tile(self, params, ctx):
        source = ctx.require_result(params.get("input_action_id"), "image_slicing")
        index = params.get("index")
        tiles = source.structured.get("tiles", [])
        if not is_int(index) or not 0 <= index < len(tiles):
            raise UnsupportedParams("index 必须引用存在的切片")
        return source, tiles[index]

    def validate_params(self, params, ctx):
        self._tile(params, ctx)

    def estimate_work(self, params, ctx):
        return 1, 0.0

    def apply(self, params, ctx, action_id):
        source, tile = self._tile(params, ctx)
        transform = {
            "roi_requested": tile["bbox"],
            "roi_effective": tile["bbox"],
            "origin": tile["origin"],
            "scale": tile["scale"],
            "local_size": tile["local_size"],
            "coord_protocol": COORD_PROTOCOL,
        }
        return self.result(
            action_id,
            "success",
            outputs={"image_png": tile["image_png"]},
            structured={
                "transform": transform,
                "slicing_action_id": source.action_id,
                "tile_index": tile["index"],
                "note": "只引用现有切片，获取不等于检查",
            },
            cost={"calls": 1, "pixels": 0.0},
        )
