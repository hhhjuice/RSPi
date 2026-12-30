"""工具基类：统一接口、上下文与显式的不支持状态。

每个工具返回 :class:`ToolResult`，其中包含状态、来源（real / simulated / cached）、版本、
结构化结果、坐标变换、费用与错误。工具不做预算判断——那是执行器的职责。
"""

from __future__ import annotations

import hashlib
import os
from typing import Any, Dict, List, Optional, Tuple

from ..data.raster import RasterAsset
from ..schemas import ToolResult


class UnsupportedParams(Exception):
    """参数不合法或前置条件不满足：执行前拒绝，不计费。"""


class ToolContext:
    """工具可见的运行上下文：影像、输出目录、已完成的结果。不含任务答案与预算。"""

    def __init__(self, asset: RasterAsset, run_dir: str):
        self.asset = asset
        self.run_dir = run_dir
        self.results: Dict[str, ToolResult] = {}

    def record_result(self, result: ToolResult) -> None:
        self.results[result.action_id] = result

    def get_result(self, action_id: Any) -> Optional[ToolResult]:
        if not isinstance(action_id, str):
            return None
        return self.results.get(action_id)

    def require_result(self, action_id: Any, need_tool: Optional[str] = None) -> ToolResult:
        res = self.get_result(action_id)
        if res is None:
            raise UnsupportedParams(f"引用的动作 {action_id!r} 不存在（必须是本任务内已执行的动作 id）")
        if need_tool is not None and res.tool_name != need_tool:
            raise UnsupportedParams(f"动作 {action_id} 是 {res.tool_name} 的结果，这里需要 {need_tool}")
        if res.status != "success":
            raise UnsupportedParams(f"引用的动作 {action_id} 未成功（status={res.status}），不能作为输入")
        return res

    def require_image(self, action_id: Any) -> Tuple[ToolResult, str, Dict[str, Any]]:
        """引用一次成功的、产出图像的结果（裁剪或概览）。返回 (结果, 图像路径, transform)。"""
        res = self.require_result(action_id)
        rel = res.outputs.get("image_png")
        if not rel or "transform" not in res.structured:
            raise UnsupportedParams(f"动作 {action_id}（{res.tool_name}）没有产出带坐标变换的图像")
        return res, os.path.join(self.run_dir, rel), res.structured["transform"]


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


class Tool:
    """工具基类。spec() 是工具定义的单一来源：名称、说明、版本、参数结构、输出类型、
    所属功能模块、前置条件与能力限制都从这里读取；LLM 可调用工具面由注册表根据它生成。
    params_schema 只描述输入结构；ROI 边界、结果引用、预算等运行条件仍由 validate_params
    与执行器在执行前检查，两者不能互相替代。"""

    name = "tool"
    version = "0"
    provenance = "real"  # real | simulated
    is_closing = False  # 收尾类动作（如合并）不受"预留收尾预算"约束
    module = ""  # 所属功能模块（六模块之一：初始ROI提议/ROI搜索筛选/局部图像处理/局部视觉识别/证据整合/反馈与停止）
    output_kind = "none"  # none | image | detections | observation | merged_objects | generic
    scheduler_visible = True  # 纯文本调度器（如 DeepSeek）能否调用该工具
    description = ""
    preconditions = ""
    limits = ""

    def params_schema(self) -> Dict[str, Any]:
        """输入参数的 JSON Schema（描述输入结构，不替代运行前校验）。"""
        return {"type": "object", "properties": {}, "required": []}

    def spec(self) -> Dict[str, Any]:
        return {
            "name": self.name,
            "version": self.version,
            "provenance": self.provenance,
            "module": self.module,
            "description": self.description,
            "params_schema": self.params_schema(),
            "output_kind": self.output_kind,
            "preconditions": self.preconditions,
            "limits": self.limits,
            "scheduler_visible": self.scheduler_visible,
        }

    def validate_params(self, params: Dict[str, Any], ctx: ToolContext) -> None:
        raise NotImplementedError

    def estimate_work(self, params: Dict[str, Any], ctx: ToolContext) -> Optional[Tuple[int, float]]:
        """执行前工作量估算 (调用数, 处理像素)。None 表示按 1 次调用、0 像素估。"""
        return None

    def apply(self, params: Dict[str, Any], ctx: ToolContext, action_id: str) -> ToolResult:
        raise NotImplementedError

    def result(self, action_id: str, status: str, **kw: Any) -> ToolResult:
        return ToolResult(
            action_id=action_id,
            tool_name=self.name,
            status=status,
            provenance=self.provenance,
            tool_version=self.version,
            **kw,
        )


class ToolRegistry:
    def __init__(self) -> None:
        self._tools: Dict[str, Tool] = {}

    def register(self, tool: Tool) -> None:
        self._tools[tool.name] = tool

    def get(self, name: str) -> Optional[Tool]:
        return self._tools.get(name)

    def names(self) -> List[str]:
        return sorted(self._tools)

    def describe(self) -> List[Dict[str, Any]]:
        return [
            {"name": t.name, "version": t.version, "provenance": t.provenance} for t in self._tools.values()
        ]

    def scheduler_tool_specs(self, allowed: List[str]) -> List[Dict[str, Any]]:
        """纯文本调度器的工具面：由每个工具的 spec() 生成（单一来源），
        过滤掉调度器不可见（scheduler_visible=False）与不在允许列表内的工具。
        schema 做深拷贝，调用方可按需注入额外参数而不影响工具定义。"""
        import copy

        out: List[Dict[str, Any]] = []
        for name in allowed:
            t = self.get(name)
            if t is None or not getattr(t, "scheduler_visible", True):
                continue
            s = t.spec()
            s["params_schema"] = copy.deepcopy(s["params_schema"])
            out.append(s)
        return out

    def output_kinds(self, allowed: List[str]) -> Dict[str, str]:
        return {name: self.get(name).output_kind if self.get(name) else "none" for name in allowed}
