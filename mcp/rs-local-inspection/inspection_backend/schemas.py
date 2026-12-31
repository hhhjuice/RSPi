"""核心数据对象与坐标工具。

坐标约定：原图像素，``[x0, y0, x1, y1]``，左闭右开，整数。模型给出的 base1000 框必须
先按宽、高分别换算成原图像素再比较（``base1000_to_pixels``）。
"""

from __future__ import annotations

import json
import math
from dataclasses import asdict, dataclass, field
from typing import Any, Dict, List, Optional

BBox = List[int]
TASK_TYPES = ("counting", "single_object_box", "region_detection")
COORD_PROTOCOL = "source_pixels_[x0,y0,x1,y1)_left_closed_right_open"


def canonical_label(label):
    """DOTA uses plane internally. Preserve unrelated open-vocabulary labels."""
    if isinstance(label, str) and label.strip().casefold() in ("plane", "airplane"):
        return "airplane"
    return label


class SchemaError(ValueError):
    """数据或参数不合法。"""


def is_int(v: Any) -> bool:
    """严格整数：bool 不算整数。"""
    return isinstance(v, int) and not isinstance(v, bool)


def is_number(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def iround_outward(bbox: Any) -> BBox:
    """浮点框 -> 整数框：下界 floor、上界 ceil，取整后覆盖范围不缩小。

    策略由检测框（浮点）派生新 ROI 时必须经过这里，否则 roi_crop 会拒绝浮点坐标。
    """
    if not (isinstance(bbox, (list, tuple)) and len(bbox) == 4):
        raise SchemaError(f"框必须是 [x0,y0,x1,y1]，收到 {bbox!r}")
    if not all(is_number(v) for v in bbox):
        raise SchemaError(f"框坐标必须是有限数值，收到 {bbox!r}")
    out = [math.floor(bbox[0]), math.floor(bbox[1]), math.ceil(bbox[2]), math.ceil(bbox[3])]
    if out[2] <= out[0] or out[3] <= out[1]:
        raise SchemaError(f"外向取整后框为空：{bbox!r}")
    return out


def validate_bbox(
    bbox: Any, width: Optional[int] = None, height: Optional[int] = None, what: str = "bbox"
) -> BBox:
    if not (isinstance(bbox, (list, tuple)) and len(bbox) == 4):
        raise SchemaError(f"{what} 必须是 [x0,y0,x1,y1]，收到 {bbox!r}")
    if not all(is_int(v) for v in bbox):
        raise SchemaError(f"{what} 必须是整数坐标（原图像素、左闭右开），收到 {bbox!r}")
    x0, y0, x1, y1 = bbox
    if x1 <= x0 or y1 <= y0:
        raise SchemaError(f"{what} 需满足 x1>x0 且 y1>y0，收到 {bbox!r}")
    if x0 < 0 or y0 < 0:
        raise SchemaError(f"{what} 不能为负：{bbox!r}")
    if (width is not None and x1 > width) or (height is not None and y1 > height):
        raise SchemaError(f"{what} 超出影像范围 {width}x{height}：{bbox!r}")
    return [x0, y0, x1, y1]


def bbox_area(b: Any) -> float:
    return max(0.0, float(b[2] - b[0])) * max(0.0, float(b[3] - b[1]))


def bbox_intersection_area(a: Any, b: Any) -> float:
    iw = min(a[2], b[2]) - max(a[0], b[0])
    ih = min(a[3], b[3]) - max(a[1], b[1])
    return max(0.0, iw) * max(0.0, ih)


def bbox_iou(a: Any, b: Any) -> float:
    inter = bbox_intersection_area(a, b)
    union = bbox_area(a) + bbox_area(b) - inter
    return inter / union if union > 0 else 0.0


def bbox_union(a: Any, b: Any) -> List[float]:
    return [min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])]


def local_to_source(transform: Dict[str, Any], local_bbox: Any) -> List[float]:
    """裁剪/概览图的局部坐标 -> 原图坐标。原生裁剪是纯平移；概览含等比缩放。"""
    ox, oy = transform["origin"]
    s = float(transform.get("scale", 1.0))
    return [ox + local_bbox[0] / s, oy + local_bbox[1] / s, ox + local_bbox[2] / s, oy + local_bbox[3] / s]


def source_to_local(transform: Dict[str, Any], bbox: Any) -> List[float]:
    ox, oy = transform["origin"]
    scale = float(transform.get("scale", 1.0))
    return [(bbox[0] - ox) * scale, (bbox[1] - oy) * scale, (bbox[2] - ox) * scale, (bbox[3] - oy) * scale]


def detection_candidates(action_id, detection_sets):
    """Stable candidate IDs across all image groups in a detection receipt."""
    index = 0
    for group in detection_sets:
        for detection in group["detections"]:
            yield f"{action_id}:d{index}", group, detection
            index += 1


def base1000_to_pixels(bbox: Any, width: int, height: int) -> List[float]:
    """base1000 归一化坐标 -> 原图像素（x 乘 W/1000，y 乘 H/1000，非正方形影像必须分别换算）。"""
    if not (isinstance(bbox, (list, tuple)) and len(bbox) == 4 and all(is_number(v) for v in bbox)):
        raise SchemaError(f"base1000 框非法：{bbox!r}")
    return [
        bbox[0] * width / 1000.0,
        bbox[1] * height / 1000.0,
        bbox[2] * width / 1000.0,
        bbox[3] * height / 1000.0,
    ]


@dataclass
class Action:
    """策略（或执行器收尾）提出的一次工具调用。"""

    tool_name: str
    params: Dict[str, Any]
    roi: Optional[BBox] = None
    reason: str = ""
    origin: str = "policy"  # policy | executor_closing | initial_observation

    def signature(self) -> str:
        return json.dumps(
            {"tool": self.tool_name, "params": self.params}, sort_keys=True, ensure_ascii=False, default=str
        )


@dataclass
class ToolResult:
    """工具执行结果。provenance 区分 real / simulated / cached。"""

    action_id: str
    tool_name: str
    status: str  # success | error | unsupported
    provenance: str
    tool_version: str = ""
    outputs: Dict[str, Any] = field(default_factory=dict)
    structured: Dict[str, Any] = field(default_factory=dict)
    error: str = ""
    cost: Dict[str, float] = field(default_factory=dict)  # calls, pixels, wall_time_s
    cache_hit: bool = False
    cached_from: str = ""
    attempt: int = 1
    attempts: List[Dict[str, Any]] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class Answer:
    """最终答案。status 由执行器按协议判定（completed 仅表示满足运行协议）。"""

    payload: Dict[str, Any]
    evidence_refs: List[str]
    status: str = "partial"
    explanation: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class Task:
    """公开任务输入：不含答案。"""

    task_id: str
    image_id: str
    image_uri: str
    question: str
    task_type: str
    constraints: Dict[str, Any] = field(default_factory=dict)
    allowed_tools: Optional[List[str]] = None
    meta: Dict[str, Any] = field(default_factory=dict)

    def validate(self) -> None:
        if not self.task_id:
            raise SchemaError("task_id 不能为空")
        if self.task_type not in TASK_TYPES:
            raise SchemaError(f"未知任务类型 {self.task_type!r}（支持 {TASK_TYPES}）")
        if not self.image_uri:
            raise SchemaError(f"任务 {self.task_id} 缺少 image_uri")
        if self.allowed_tools is not None and not isinstance(self.allowed_tools, list):
            raise SchemaError("allowed_tools 必须是列表或 null")

    def public_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class GroundTruth:
    """隐藏答案：只交给评测模块，永不进入策略观察或工具参数。"""

    task_id: str
    answer: Dict[str, Any]
    notes: Dict[str, Any] = field(default_factory=dict)


@dataclass
class EpisodeResult:
    task_id: str
    task_type: str
    task: Dict[str, Any]  # 公开任务输入（不含答案）
    policy: str
    status: str
    termination_reason: str
    answer: Optional[Dict[str, Any]]
    cost: Dict[str, Any]
    evidence_summary: Dict[str, Any]
    candidates_all: List[Dict[str, Any]]
    tool_breakdown: Dict[str, Any]
    policy_meta: Dict[str, Any]
    provenance_used: List[str]
    n_iterations: int
    n_rejected: int
    warnings: List[str]
    run_dir: str
    wall_time_s: float

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)
