import math

import cv2

import numpy as np

from rasterio.features import geometry_mask

from rasterio.transform import Affine


from shapely.geometry import mapping

from .quality_probe import probe_cloud_occlusion, probe_global_shift

CAUSES = ("clean", "global_shift", "cloud_haze", "noisy_footprint")


def edge_translate(image, dx, dy):
    """Translate an RGB array by integer pixels, repeating the nearest border."""
    h, w = image.shape[:2]
    return image[
        np.clip(np.arange(h) - dy, 0, h - 1)[:, None],
        np.clip(np.arange(w) - dx, 0, w - 1),
    ]


def raster_footprint(geometry, size):
    h, w = size
    x0, y0, x1, y1 = (
        math.floor(geometry.bounds[0]),
        math.floor(geometry.bounds[1]),
        math.ceil(geometry.bounds[2]),
        math.ceil(geometry.bounds[3]),
    )
    x0, y0, x1, y1 = max(0, x0), max(0, y0), min(w, x1), min(h, y1)
    if x1 <= x0 or y1 <= y0:
        raise ValueError("Footprint lies outside the image")
    mask = geometry_mask(
        [mapping(geometry)], (y1 - y0, x1 - x0), Affine.translation(x0, y0), invert=True
    )
    if not mask.any():
        mask = geometry_mask(
            [mapping(geometry)],
            mask.shape,
            Affine.translation(x0, y0),
            invert=True,
            all_touched=True,
        )
    return (x0, y0, x1, y1), mask


def probe_footprint_offset(foreground, footprints, radius=12):
    """Find mean foreground support at the supplied footprint and its translated neighbors.

    The per-building optimum includes the original location. Scene summaries retain both
    the fraction with individual gains and the gain under one common translation.
    """
    h, w = foreground.shape
    rows, response_maps = {}, []
    shifts = np.arange(-radius, radius + 1)
    distances = np.hypot(shifts[:, None], shifts[None, :])
    for bid, ((x0, y0, x1, y1), mask) in footprints.items():
        before = float(foreground[y0:y1, x0:x1][mask].mean())
        ax, ay, bx, by = (
            max(0, x0 - radius),
            max(0, y0 - radius),
            min(w, x1 + radius),
            min(h, y1 + radius),
        )
        patch = foreground[ay:by, ax:bx].astype(np.float32, copy=False)
        response = (
            cv2.matchTemplate(patch, mask.astype(np.float32), cv2.TM_CCORR) / mask.sum()
        )
        values = np.full(distances.shape, np.nan, dtype=np.float32)
        xx, yy = radius + ax - x0, radius + ay - y0
        values[yy : yy + response.shape[0], xx : xx + response.shape[1]] = response
        values[(distances > radius) | (distances == 0)] = np.nan
        values[radius, radius] = before
        iy, ix = np.unravel_index(np.nanargmax(values - distances * 1e-5), values.shape)
        peak = float(np.clip(values[iy, ix], before, 1))
        rows[bid] = {
            "dx": int(shifts[ix]),
            "dy": int(shifts[iy]),
            "support": before,
            "peak_support": peak,
            "support_gain": peak - before,
        }
        response_maps.append(np.nan_to_num(values - before, nan=0.0))
    if not rows:
        return {
            "systematic_gain": 0.0,
            "offset_fraction": 0.0,
            "dx": 0,
            "dy": 0,
            "buildings": rows,
        }
    mean_map = np.mean(response_maps, axis=0)
    iy, ix = np.unravel_index(np.argmax(mean_map - distances * 1e-5), mean_map.shape)
    return {
        "systematic_gain": float(mean_map[iy, ix]),
        "dx": int(shifts[ix]),
        "dy": int(shifts[iy]),
        "offset_fraction": float(
            np.mean(
                [
                    v["support_gain"] >= 0.14 and math.hypot(v["dx"], v["dy"]) >= 3
                    for v in rows.values()
                ]
            )
        ),
        "buildings": rows,
    }


def scene_probes(pre, post, foreground, footprints):
    shift = probe_global_shift(pre, post)
    shift["norm"] = math.hypot(shift["dx"], shift["dy"])
    cloud = probe_cloud_occlusion(
        pre, post, {bid: box for bid, (box, _) in footprints.items()}
    )
    offset = probe_footprint_offset(foreground, footprints)
    return {"shift": shift, "cloud": cloud, "offset": offset}


def probe_flags(probes, thresholds):
    shift, cloud, offset = (probes[name] for name in ("shift", "cloud", "offset"))
    return {
        "global_shift": shift["norm"] >= thresholds["shift_norm"]
        and shift["confidence"] >= thresholds["shift_confidence"],
        "cloud_haze": cloud["scene_score"] >= thresholds["cloud_scene"],
        "noisy_footprint": offset["systematic_gain"]
        >= thresholds["footprint_systematic"]
        or offset["offset_fraction"] >= thresholds["footprint_fraction"],
    }


def rule_cause(probes, thresholds):
    flags = probe_flags(probes, thresholds)
    # A genuine image shift can displace the damage model foreground too.
    return next(
        (
            cause
            for cause in ("cloud_haze", "global_shift", "noisy_footprint")
            if flags[cause]
        ),
        "clean",
    )


def freeze_cloud(initial, decision, score, cutoff, vision=None):
    """Use vision observations for reasons only. Apply no visual grade to a decision."""
    if score < cutoff:
        return decision
    reason = "光学探针发现灾后云雾遮挡，冻结自动判级并优先送审。"
    if vision and vision.get("success"):
        parsed = vision["parsed"]
        reason += f"影像核验（{parsed['artifact']}）：" + parsed["reason"]
    return {
        **decision,
        "final_grade": initial,
        "status": "cloud_frozen",
        "manual_reason": reason,
    }
