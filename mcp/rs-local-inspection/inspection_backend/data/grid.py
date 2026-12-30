"""窗口生成：网格划分与重叠滑窗。估算与执行共用同一套生成器。

历史缺陷"重复网格"：旧实现按固定步长起步、再把最后一个窗平移贴边，当剩余不足一个步长
时会出现两个几乎重合的窗（例如 933 像素高、窗高 466 时得到起点 0/466/467 三行）。
本模块改为：
- 不重叠划分（步长 >= 窗）：把每条轴切成若干段近等长区间——不重叠、无缝隙、无重复窗；
  每段最多比请求尺寸长 10%，以免为很小的余数多切出一整行/列；
- 重叠滑窗（步长 < 窗）：均匀重采样起点，实际步长 <= 请求步长，末窗贴边，起点互不相同。
"""

from __future__ import annotations

from typing import List, Sequence, Tuple

from ..schemas import BBox, is_int

MIN_TILE = 64


STRETCH_TOL = 0.1  # 划分时每段最多比请求尺寸大 10%，用来吸收很小的余数


def partition_axis(length: int, size: int) -> List[Tuple[int, int]]:
    """[0,length) 切成若干段近等长的左闭右开区间（不重叠、无缝隙）。

    段数取 ceil(length / (size*(1+STRETCH_TOL)))：余数很小时（如 933 高、请求 466）不会为了
    1 个像素多切出一整行，而是让每段略微拉伸（两段 466/467）。
    """
    if length <= 0:
        return []
    if size <= 0:
        raise ValueError("size 必须为正")
    n = max(1, -(-int(length * 1000) // int(size * 1000 * (1 + STRETCH_TOL))))
    bounds = [(i * length) // n for i in range(n)] + [length]
    return [(bounds[i], bounds[i + 1]) for i in range(n) if bounds[i + 1] > bounds[i]]


def partition(region: Sequence[int], cell: Sequence[int]) -> List[BBox]:
    """区域的不重叠网格划分（行优先）。"""
    x0, y0, x1, y1 = region
    cols = partition_axis(x1 - x0, cell[0])
    rows = partition_axis(y1 - y0, cell[1])
    return [[x0 + a, y0 + b, x0 + c, y0 + d] for (b, d) in rows for (a, c) in cols]


def overlapping_starts(length: int, size: int, step: int) -> List[int]:
    """重叠窗口起点：窗数取满足步长的最小值，起点在 [0, length-size] 上均匀分布。"""
    if size <= 0 or step <= 0:
        raise ValueError("size 与 step 必须为正")
    if length <= 0:
        return []
    if length <= size:
        return [0]
    span = length - size
    n = min(-(-span // step) + 1, span + 1)  # ceil(span/step)+1 个窗
    return [(i * span) // (n - 1) for i in range(n - 1)] + [span]


def sliding_windows(region: Sequence[int], window: Sequence[int], stride: Sequence[int]) -> List[BBox]:
    """任务区域上的窗口序列。某轴步长 >= 窗长时该轴做不重叠划分，否则做均匀重叠滑窗。"""
    x0, y0, x1, y1 = region
    w, h = window
    sx, sy = stride
    if sx >= w:
        cols = partition_axis(x1 - x0, w)
    else:
        xs = overlapping_starts(x1 - x0, w, sx)
        cols = [(a, min(a + w, x1 - x0)) for a in xs]
    if sy >= h:
        rows = partition_axis(y1 - y0, h)
    else:
        ys = overlapping_starts(y1 - y0, h, sy)
        rows = [(a, min(a + h, y1 - y0)) for a in ys]
    return [[x0 + a, y0 + b, x0 + c, y0 + d] for (b, d) in rows for (a, c) in cols]


def validate_tile_params(tile: int, overlap: int) -> None:
    """切片参数严格校验：必须是整数（bool 不算），tile 为 0 或 >=64，且 0 <= overlap < tile。"""
    if not is_int(tile):
        raise ValueError(f"tile 必须是整数（0=整窗，或 >={MIN_TILE} 的切片尺寸），收到 {tile!r}")
    if tile != 0 and tile < MIN_TILE:
        raise ValueError(f"tile 为 0（整窗）或 >={MIN_TILE}，收到 {tile}")
    if not is_int(overlap):
        raise ValueError(f"tile_overlap 必须是整数，收到 {overlap!r}")
    if tile and not (0 <= overlap < tile):
        raise ValueError(
            f"需满足 0 <= tile_overlap < tile（步长 tile-overlap 必须为正），"
            f"收到 tile={tile}, overlap={overlap}"
        )


def tile_plan(tile: int, overlap: int, width: int, height: int) -> List[BBox]:
    """切片计划（裁剪图局部坐标）。预算预估与实际执行复用同一计划。"""
    validate_tile_params(tile, overlap)
    if not tile:
        return [[0, 0, width, height]]
    xs = overlapping_starts(width, tile, tile - overlap)
    ys = overlapping_starts(height, tile, tile - overlap)
    return [[x, y, min(x + tile, width), min(y + tile, height)] for y in ys for x in xs]


def plan_pixels(plan: List[BBox]) -> int:
    """计划的处理像素（含重叠：每个子窗按自身面积累计）。"""
    return sum((b[2] - b[0]) * (b[3] - b[1]) for b in plan)
