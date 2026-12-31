"""Pixel-grid road accessibility and reproducible emergency rescue rankings."""

from collections.abc import Mapping
import math
from pathlib import Path

from affine import Affine
import numpy as np
from rasterio.features import geometry_mask
from scipy.ndimage import distance_transform_edt
from shapely.geometry import box, shape
from shapely.validation import make_valid

from .state import write_json

# Native seg.road_damage uses 0 background, 1 intact, 2 flooded, 3 debris blocked.
GRADE_WEIGHTS = {1: 0.0, 2: 0.30, 3: 1.0}
GRADE_NAMES = {1: "完好", 2: "受损", 3: "毁坏"}
ISOLATION_M = 50.0
BLOCKED_THRESHOLD = 0.5


def _geometries(footprints):
    if (
        isinstance(footprints, Mapping)
        and footprints.get("type") == "FeatureCollection"
    ):
        footprints = footprints["features"]
    if isinstance(footprints, Mapping):
        return footprints.items()
    return ((f["properties"]["building_id"], f["geometry"]) for f in footprints)


def _grid_scale(footprints, shape, pixel_size_m):
    """Check the original image grid, not the bounds of a filtered subset."""
    if isinstance(footprints, Mapping) and footprints.get("type") == "FeatureCollection":
        if footprints.get("crs") is not None or footprints.get("coordinate_space", "pixel") not in (
            "pixel", "image_pixels_x_right_y_down"
        ):
            raise ValueError("Expected footprints in road grid pixel coordinates")
        size = (footprints.get("height"), footprints.get("width"))
        if size != shape:
            raise ValueError(
                f"Footprint grid must declare height and width matching road grid {shape}, got {size}"
            )
        scales = [footprints.get("pixel_size_m")]
        scales.extend(f["properties"].get("pixel_size_m") for f in footprints["features"])
        for value in scales:
            if value is None:
                continue
            if type(value) not in (float, int) or not math.isfinite(value) or value <= 0:
                raise ValueError("Invalid footprint pixel_size_m")
            if pixel_size_m is not None and not math.isclose(pixel_size_m, value, rel_tol=1e-6):
                raise ValueError("Conflicting pixel_size_m values for the same grid")
            if pixel_size_m is None:
                pixel_size_m = value
    if pixel_size_m is None or not math.isfinite(pixel_size_m) or pixel_size_m <= 0:
        raise ValueError("Provide a positive pixel_size_m or include it in the footprints")
    return float(pixel_size_m)


def compute_road_accessibility(footprints, road_mask, pixel_size_m, buffer_m=60.0):
    """Measure minimum distance from footprint pixels and damage share in a buffer.

    Unobserved distances and undefined road fractions are None. An intact road
    missing from the scene is treated as potentially isolated. Distances describe
    proximity on the sampled grid and do not establish network connectivity.
    """
    road = np.asarray(road_mask)
    radius = float(buffer_m)
    if (
        road.ndim != 2
        or not road.size
        or not np.isin(road, [0, 1, 2, 3]).all()
        or not math.isfinite(radius)
        or radius < 0
    ):
        raise ValueError(
            "Expected a nonempty 0–3 road grid and nonnegative buffer"
        )
    gsd = _grid_scale(footprints, road.shape, pixel_size_m)
    intact, any_road, blocked = road == 1, road != 0, road >= 2
    has_intact, has_road = bool(intact.any()), bool(any_road.any())
    intact_edt = distance_transform_edt(~intact, sampling=gsd) if has_intact else None
    any_edt = distance_transform_edt(~any_road, sampling=gsd) if has_road else None
    height, width = road.shape
    grid = box(0, 0, width, height)
    results = {}
    for bid, geometry in _geometries(footprints):
        if bid in results:
            raise ValueError(f"Duplicate building ID: {bid}")
        if isinstance(geometry, Mapping):
            geom = shape(geometry.get("geometry", geometry))
        else:
            geom = geometry
        geom = make_valid(geom)
        if geom.is_empty or geom.area <= 0 or not grid.covers(geom):
            raise ValueError(f"Building {bid} must be a polygon within the road grid")
        vicinity = geom.buffer(radius / gsd) if radius else geom
        xmin, ymin, xmax, ymax = vicinity.bounds
        x0, y0 = max(0, math.floor(xmin)), max(0, math.floor(ymin))
        x1, y1 = min(width, math.ceil(xmax)), min(height, math.ceil(ymax))
        sl = np.s_[y0:y1, x0:x1]
        transform = Affine.translation(x0, y0)
        dims = (y1 - y0, x1 - x0)
        inside = geometry_mask([geom], dims, transform, invert=True)
        if not inside.any():
            inside = geometry_mask(
                [geom], dims, transform, invert=True, all_touched=True
            )
        nearby = geometry_mask([vicinity], dims, transform, invert=True)
        road_pixels = int(np.count_nonzero(any_road[sl] & nearby))
        ratio = (
            float(np.count_nonzero(blocked[sl] & nearby) / road_pixels)
            if road_pixels
            else None
        )
        dist_intact = float(intact_edt[sl][inside].min()) if has_intact else None
        dist_any = float(any_edt[sl][inside].min()) if has_road else None
        distance_norm = min(dist_intact / ISOLATION_M, 1.0) if has_intact else 1.0
        results[bid] = {
            "dist_to_intact_road_m": dist_intact,
            "dist_to_any_road_m": dist_any,
            "blocked_road_ratio": ratio,
            "road_pixels_in_buffer": road_pixels,
            "is_isolated": distance_norm >= 1 or (ratio or 0) >= BLOCKED_THRESHOLD,
            "isolation_norm": max(distance_norm, ratio or 0),
            "area_m2": float(geom.area * gsd**2),
            "road_status": "intact_detected"
            if has_intact
            else ("blocked_only" if has_road else "no_roads_detected"),
        }
    return results


def score_rescue_priority(buildings, accessibility, grades):
    """Return grade weight × (1 + 0.5 × isolation + 0.25 × relative area)."""
    if isinstance(buildings, Mapping) and buildings.get("type") == "FeatureCollection":
        buildings = buildings["features"]
    ids = list(buildings)
    if ids and isinstance(ids[0], Mapping):
        ids = [item.get("properties", item)["building_id"] for item in ids]
    largest = max((accessibility[bid]["area_m2"] for bid in ids), default=0) or 1.0
    return {
        bid: GRADE_WEIGHTS[grades[bid]]
        * (
            1
            + 0.5 * accessibility[bid]["isolation_norm"]
            + 0.25 * accessibility[bid]["area_m2"] / largest
        )
        for bid in ids
    }


def ranked_ids(scores):
    return sorted(scores, key=lambda bid: (-scores[bid], bid))


def evaluate_rescue_ranking(
    pred_scores, gt_scores, gt_grades, accessibility, ks=(5, 10)
):
    """Evaluate on the labeled intersection, with linear-utility DCG and stable ties."""
    eligible = pred_scores.keys() & gt_scores.keys() & gt_grades.keys()
    pred = ranked_ids({bid: pred_scores[bid] for bid in eligible})
    ideal = ranked_ids({bid: gt_scores[bid] for bid in eligible})
    destroyed = {bid for bid in eligible if gt_grades[bid] == 3}
    isolated = {bid for bid in destroyed if accessibility[bid]["is_isolated"]}

    def dcg(order, k):
        return sum(
            gt_scores[bid] / math.log2(rank + 2) for rank, bid in enumerate(order[:k])
        )

    metrics = {f"NDCG@{k}": dcg(pred, k) / (dcg(ideal, k) or 1.0) for k in ks}
    top = set(pred[:10])
    metrics.update(
        {
            "destroyed_recall@10": len(top & destroyed) / len(destroyed)
            if destroyed
            else None,
            "isolated_destroyed_recall@10": len(top & isolated) / len(isolated)
            if isolated
            else None,
            "false_intact_in_top10": sum(gt_grades[bid] == 1 for bid in top),
            "top10_utility_ratio": sum(gt_scores[bid] for bid in pred[:10])
            / (sum(gt_scores[bid] for bid in ideal[:10]) or 1.0),
        }
    )
    return metrics


def format_rescue_briefing(
    buildings, accessibility, grades, *, top_k=10, output_dir=None
):
    """Return structured dispatch candidates and optionally write the JSON and Chinese brief."""
    if top_k < 1:
        raise ValueError("top_k must be positive")
    scores = score_rescue_priority(buildings, accessibility, grades)
    entries = []
    lines = [
        "# 应急救援优先级简报",
        "",
        "距离为影像网格上的直线距离。派遣前需核验路网连通和现场通行。",
        "",
    ]
    for rank, bid in enumerate(ranked_ids(scores)[:top_k], 1):
        road = accessibility[bid]
        grade = grades[bid]
        if grade == 1:
            action = "当前预测完好，暂不派遣"
        elif road["is_isolated"]:
            action = "核验替代通道，准备清障或徒步接近"
        else:
            action = (
                "沿附近完好道路核验入口，安排现场搜救"
                if grade == 3
                else "安排现场复核及必要转移"
            )
        dist, blocked = road["dist_to_intact_road_m"], road["blocked_road_ratio"]
        dist_text = f"{dist:.1f} 米" if dist is not None else "未检出"
        blocked_text = f"{blocked:.1%}" if blocked is not None else "无道路样本"
        lines.append(
            f"{rank}. 建筑 {bid}（{GRADE_NAMES[grade]}），距完好道路 {dist_text}，"
            f"周边道路受阻 {blocked_text}。{action}。"
        )
        entries.append(
            {
                "rank": rank,
                "building_id": bid,
                "grade": grade,
                "grade_name": GRADE_NAMES[grade],
                **road,
                "rescue_priority_score": scores[bid],
                "recommended_action": action,
            }
        )
    result = {
        "top_k": entries,
        "building_count": len(scores),
        "isolated_high_risk_count": sum(
            grades[bid] == 3 and accessibility[bid]["is_isolated"] for bid in scores
        ),
        "isolated_damaged_count": sum(
            grades[bid] in (2, 3) and accessibility[bid]["is_isolated"]
            for bid in scores
        ),
    }
    if output_dir is not None:
        output_dir = Path(output_dir)
        output_dir.mkdir(parents=True, exist_ok=True)
        briefing = output_dir / "rescue_briefing.md"
        result.update(
            briefing_path=str(briefing),
            briefing_json_path=str(output_dir / "rescue_briefing.json"),
        )
        briefing.write_text("\n".join(lines) + "\n", encoding="utf-8")
        write_json(output_dir / "rescue_briefing.json", result)
    return result
