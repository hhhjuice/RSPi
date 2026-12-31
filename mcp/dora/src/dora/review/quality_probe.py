"""CPU-only, annotation-free probes for optical image pairs."""

from collections.abc import Mapping

import cv2
import numpy as np
from scipy import fft


def _pairs(pre_rgb, post_rgb):
    pre, post = np.asarray(pre_rgb), np.asarray(post_rgb)
    if pre.shape != post.shape or pre.ndim != 3 or pre.shape[-1] != 3 or not pre.size:
        raise ValueError("Expected matched nonempty RGB images")
    return pre, post


def probe_cloud_occlusion(pre_rgb, post_rgb, boxes):
    """Estimate newly bright, neutral and low-texture coverage in uint8 RGB images."""
    pre, post = _pairs(pre_rgb, post_rgb)
    h, w = pre.shape[:2]
    reduced_w, reduced_h = max(1, w // 2), max(1, h // 2)
    pre = cv2.resize(pre, (reduced_w, reduced_h), interpolation=cv2.INTER_AREA)
    post = cv2.resize(post, (reduced_w, reduced_h), interpolation=cv2.INTER_AREA)
    before = cv2.cvtColor(pre, cv2.COLOR_RGB2GRAY).astype(np.float32)
    after = cv2.cvtColor(post, cv2.COLOR_RGB2GRAY).astype(np.float32)
    mean = cv2.blur(after, (7, 7))
    variance = cv2.blur(after * after, (7, 7)) - mean * mean
    spread = np.maximum.reduce([post[..., i] for i in range(3)]) - np.minimum.reduce(
        [post[..., i] for i in range(3)]
    )
    cloud = (
        (after >= 180) & (after - before >= 25) & (spread <= 30) & (variance <= 12**2)
    )
    integral = cv2.integral(cloud.astype(np.uint8))
    by_building = {}
    for bid, (x0, y0, x1, y1) in (
        boxes.items() if isinstance(boxes, Mapping) else enumerate(boxes)
    ):
        x0, x1 = np.clip(
            (int(np.floor(x0 * reduced_w / w)), int(np.ceil(x1 * reduced_w / w))),
            0,
            reduced_w,
        ).tolist()
        y0, y1 = np.clip(
            (int(np.floor(y0 * reduced_h / h)), int(np.ceil(y1 * reduced_h / h))),
            0,
            reduced_h,
        ).tolist()
        area = (x1 - x0) * (y1 - y0)
        coverage = (
            integral[y1, x1] - integral[y0, x1] - integral[y1, x0] + integral[y0, x0]
        )
        by_building[bid] = float(coverage / area) if x1 > x0 and y1 > y0 else 0.0
    return {"scene_score": float(cloud.mean()), "building_scores": by_building}


def probe_global_shift(pre_rgb, post_rgb, max_shift=16):
    """Estimate post-minus-pre integer pixel shift and peak-to-sidelobe ratio."""
    pre, post = _pairs(pre_rgb, post_rgb)
    if type(max_shift) is not int or max_shift < 0:
        raise ValueError("max_shift must be a nonnegative integer")
    h, w = pre.shape[:2]
    # Use a central full-resolution patch to retain one-pixel shift resolution.
    dh, dw = min(h, 512), min(w, 512)
    y0, x0 = (h - dh) // 2, (w - dw) // 2
    empty = {"dx": 0, "dy": 0, "peak_snr": 0.0, "confidence": 0.0}
    if min(dh, dw) < 8:
        return empty
    limit = min(max_shift, (dh - 1) // 2, (dw - 1) // 2)
    window = np.outer(np.hanning(dh), np.hanning(dw)).astype(np.float32)
    transforms = []
    for image in (pre, post):
        rgb = image[y0 : y0 + dh, x0 : x0 + dw]
        gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)
        detail = gray - cv2.GaussianBlur(gray, (0, 0), 2.0)
        if detail.std() < 0.1:
            return empty
        transforms.append(fft.rfft2(detail * window))
    cross = transforms[1] * np.conj(transforms[0])
    cross /= np.maximum(np.abs(cross), 1e-8)
    correlation = fft.fftshift(fft.irfft2(cross, s=(dh, dw)))
    cy, cx = dh // 2, dw // 2
    search = correlation[cy - limit : cy + limit + 1, cx - limit : cx + limit + 1]
    py, px = np.unravel_index(search.argmax(), search.shape)
    peak_y, peak_x = cy + py - limit, cx + px - limit
    peak = correlation[peak_y, peak_x]
    sidelobes = correlation.copy()
    sidelobes[max(0, peak_y - 2) : peak_y + 3, max(0, peak_x - 2) : peak_x + 3] = 0
    snr = max(0.0, float((peak - sidelobes.mean()) / max(sidelobes.std(), 1e-8)))
    # Scale by the number of samples to keep the PSR noise floor comparable across sizes.
    normalized_snr = snr / max(1.0, np.sqrt(dh * dw) / 128)
    return {
        "dx": int(peak_x - cx),
        "dy": int(peak_y - cy),
        "peak_snr": round(snr, 3),
        "confidence": round(float(np.clip((normalized_snr - 5) / 15, 0, 1)), 3),
    }


def shift_image(arr, dx, dy):
    """Translate an HW or HWC array by integer pixels with zero-filled borders."""
    if not isinstance(dx, (int, np.integer)) or not isinstance(dy, (int, np.integer)):
        raise ValueError("Expected integer pixel offsets")
    arr = np.asarray(arr)
    h, w = arr.shape[:2]
    result = np.zeros_like(arr)
    if abs(dx) >= w or abs(dy) >= h:
        return result
    x0, x1 = max(0, dx), min(w, w + dx)
    y0, y1 = max(0, dy), min(h, h + dy)
    result[y0:y1, x0:x1] = arr[y0 - dy : y1 - dy, x0 - dx : x1 - dx]
    return result
