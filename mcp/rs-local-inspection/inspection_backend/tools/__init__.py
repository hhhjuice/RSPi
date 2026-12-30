"""工具注册：只登记配置显式启用的工具；真实工具缺资源时报错，不退回模拟工具。"""

from __future__ import annotations

import importlib
import os
from typing import Any, Dict

from .base import Tool, ToolContext, ToolRegistry, UnsupportedParams  # noqa: F401
from .crop import (  # noqa: F401
    ImageSlicingTool,
    RoiCropTool,
    generate_multiscale_windows,
    generate_sahi_windows,
)
from .detect import (  # noqa: F401
    DEFAULT_WEIGHTS,
    AirplaneDetectorTool,
    GroundingDinoDetectorTool,
)
from .fusion import (  # noqa: F401
    DetectionFusionTool,
    dbscan_box_fusion,
    non_maximum_merging,
    soft_nms,
    weighted_boxes_fusion,
)
from .merge import MergeCountTool, nms_merge  # noqa: F401
from .observe import QwenObserveTool  # noqa: F401
from .overview import OverviewTool  # noqa: F401
from .rank import RemoteClipRoiRankerTool  # noqa: F401
from .segment import Sam2SegmenterTool  # noqa: F401

_EXTENSION_FACTORIES = {}


def register_tool_factory(name, factory):
    """Register a local developer-owned adapter without modifying the executor.

    factory receives the configuration dict without enabled and returns a Tool.
    Plugins are application configuration, never executable LLM tool arguments.
    """
    if not isinstance(name, str) or not name or not callable(factory):
        raise ValueError("需要非空工具名与可调用工厂")
    if name in _EXTENSION_FACTORIES and _EXTENSION_FACTORIES[name] is not factory:
        raise ValueError(f"工具工厂已存在：{name}")
    _EXTENSION_FACTORIES[name] = factory


__all__ = [
    "Tool",
    "ToolContext",
    "ToolRegistry",
    "UnsupportedParams",
    "RoiCropTool",
    "ImageSlicingTool",
    "OverviewTool",
    "AirplaneDetectorTool",
    "GroundingDinoDetectorTool",
    "Sam2SegmenterTool",
    "RemoteClipRoiRankerTool",
    "MergeCountTool",
    "DetectionFusionTool",
    "QwenObserveTool",
    "nms_merge",
    "generate_sahi_windows",
    "generate_multiscale_windows",
    "soft_nms",
    "weighted_boxes_fusion",
    "non_maximum_merging",
    "dbscan_box_fusion",
    "build_registry",
    "DEFAULT_WEIGHTS",
]


def build_registry(cfg: Dict[str, Any]) -> ToolRegistry:
    tools_cfg = (cfg or {}).get("tools") or {}
    for module in (cfg or {}).get("tool_plugins", []):
        importlib.import_module(module)
    registry = ToolRegistry()

    registry.register(RoiCropTool())
    if (tools_cfg.get("image_slicing") or {}).get("enabled"):
        registry.register(ImageSlicingTool())
        from .crop import SelectTileTool

        registry.register(SelectTileTool())
    registry.register(OverviewTool())
    registry.register(MergeCountTool())
    if (tools_cfg.get("detection_fusion") or {}).get("enabled"):
        registry.register(DetectionFusionTool())

    detector_cfg = tools_cfg.get("airplane_detector") or {}
    if detector_cfg.get("enabled"):
        weights = detector_cfg.get("weights")
        if not weights and not os.path.exists(DEFAULT_WEIGHTS):
            raise UnsupportedParams(
                f"airplane_detector 已启用但权重不存在：{DEFAULT_WEIGHTS}（请配置 tools.airplane_detector.weights；"
                "不会退回模拟检测器）"
            )
        if not weights:
            weights = DEFAULT_WEIGHTS
        registry.register(
            AirplaneDetectorTool(
                weights=weights,
                imgsz=detector_cfg.get("imgsz", 960),
                device=detector_cfg.get("device", "cpu"),
            )
        )

    grounding_cfg = tools_cfg.get("grounding_dino_detector") or {}
    if grounding_cfg.get("enabled"):
        model_path = grounding_cfg.get("model_path")
        if not model_path:
            raise UnsupportedParams(
                "grounding_dino_detector 已启用但未配置 tools.grounding_dino_detector.model_path"
            )
        registry.register(
            GroundingDinoDetectorTool(
                model_path=model_path,
                device=grounding_cfg.get("device", "cpu"),
                local_files_only=grounding_cfg.get("local_files_only", True),
            )
        )

    sam2_cfg = tools_cfg.get("sam2_segmenter") or {}
    if sam2_cfg.get("enabled"):
        model_path = sam2_cfg.get("model_path")
        model_cfg = sam2_cfg.get("model_cfg")
        if not model_path or not model_cfg:
            raise UnsupportedParams(
                "sam2_segmenter 已启用但必须同时配置 tools.sam2_segmenter.model_path 和 model_cfg"
            )
        registry.register(
            Sam2SegmenterTool(
                model_path=model_path,
                model_cfg=model_cfg,
                device=sam2_cfg.get("device", "cpu"),
                max_prompts=sam2_cfg.get("max_prompts", 64),
            )
        )

    ranker_cfg = tools_cfg.get("remoteclip_roi_ranker") or {}
    if ranker_cfg.get("enabled"):
        registry.register(
            RemoteClipRoiRankerTool(
                model_path=ranker_cfg.get("model_path"),
                model_name=ranker_cfg.get("model_name", "ViT-B-32"),
                device=ranker_cfg.get("device", "cpu"),
            )
        )

    if (tools_cfg.get("uncertainty_roi_ranker") or {}).get("enabled"):
        from .uncertainty import DetectionUncertaintyRanker

        registry.register(DetectionUncertaintyRanker())

    vlm_cfg = tools_cfg.get("vlm_observe") or {}
    if vlm_cfg.get("enabled"):
        kind = vlm_cfg.get("kind")
        if kind == "qwen":
            registry.register(
                QwenObserveTool(
                    base_url=vlm_cfg.get("base_url", ""),
                    model=vlm_cfg.get("model", ""),
                    max_tokens=vlm_cfg.get("max_tokens", 512),
                    timeout_s=vlm_cfg.get("timeout_s", 180),
                    max_side=vlm_cfg.get("max_side", 1536),
                )
            )
        else:
            raise UnsupportedParams("视觉复核仅支持本机 qwen 端点")

    for name, factory in _EXTENSION_FACTORIES.items():
        options = tools_cfg.get(name) or {}
        if options.get("enabled"):
            if registry.get(name) is not None:
                raise UnsupportedParams(f"扩展不能覆盖已有工具：{name}")
            tool = factory({k: v for k, v in options.items() if k != "enabled"})
            if not isinstance(tool, Tool) or tool.name != name:
                raise UnsupportedParams(f"工厂 {name} 必须返回同名 Tool")
            registry.register(tool)
    return registry
