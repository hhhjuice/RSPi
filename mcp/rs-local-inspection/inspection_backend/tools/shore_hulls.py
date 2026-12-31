"""Waterfront fallback for small moored boats when all detector passes are empty."""

import math


def marina_hulls(image):
    import cv2
    import numpy as np

    h, w = image.shape[:2]
    if min(h, w) < 64 or w * h > 2048**2:
        return []
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    # Keep highlight thresholds comparable across exposures. Limit gain so
    # noise in dark water and clipped specular reflections cannot dominate.
    gain = np.clip(200 / max(1, np.percentile(gray, 99.9)), 0.9, 1.3)
    gray = cv2.convertScaleAbs(gray, alpha=gain)
    f = gray.astype("float32")
    variance = cv2.blur(f * f, (9, 9)) - cv2.blur(f, (9, 9)) ** 2
    n, labels, stats, _ = cv2.connectedComponentsWithStats(np.uint8((variance < 49) & (gray < 120)))
    if n < 2:
        return []
    water = 1 + int(np.argmax(stats[1:, 4]))
    if stats[water, 4] < gray.size * 0.08:
        return []
    dist = cv2.distanceTransform(np.uint8(labels != water), cv2.DIST_L2, 5)
    # The long edge of a pier gives a much better heading than a short highlight.
    lines = cv2.createLineSegmentDetector(0).detect(gray)[0]
    if lines is None:
        return []
    a, b = lines.reshape(-1, 2, 2).transpose(1, 0, 2)
    lengths = np.linalg.norm(a - b, axis=1)
    valid = lengths > 25
    a, b, lengths = a[valid], b[valid], lengths[valid]
    if not 4 <= len(a) <= 2048:
        return []
    dirs = (a - b) / lengths[:, None]

    def heading(center):
        ends = np.minimum(np.linalg.norm(a - center, axis=1), np.linalg.norm(b - center, axis=1))
        along = np.clip(((center - b) * dirs).sum(1), 0, lengths)
        gaps = np.linalg.norm(along[:, None] * dirs + b - center, axis=1)
        j = int(np.argmin(gaps + 0.2 * ends - 0.06 * np.minimum(lengths, 70)))
        return dirs[j], gaps[j]

    # Measure bright hulls along a local pier. Allow an interior gap for a dark cabin.
    smooth = cv2.GaussianBlur(f, (5, 5), 1.25)
    seeds = np.uint8((smooth > 130) & (dist < 25) & (gray > 145))
    _, _, islands, _ = cv2.connectedComponentsWithStats(seeds)
    if len(islands) > 2048:
        return []
    u, v = np.meshgrid(np.arange(-20, 21), np.arange(-6, 7))
    sample = np.stack([u, v], 2)
    proposals = []
    for x, y, width, height, area in islands[1:]:
        if max(width, height) > 34 or gray[y : y + height, x : x + width].max() < 220:
            continue
        center = np.array([x + width / 2, y + height / 2])
        d, gap = heading(center)
        if gap > 24:
            continue
        axes = np.stack([d, [-d[1], d[0]]])
        patch = cv2.remap(gray, np.float32(sample @ axes + center - 0.5), None, cv2.INTER_LINEAR)
        weights = np.maximum(patch.astype(float) - 190, 0) * (abs(u) <= 7)
        if weights.sum() < 5:
            continue
        dy = np.average(v, weights=weights)
        active = ((patch > 110) & (abs(v - dy) <= 2.5)).sum(0) >= 2
        peaks = np.where(abs(v - dy) <= 3, patch, 0).max(0)
        line = np.flatnonzero(active & (peaks > 125))
        if not len(line):
            continue
        for gap_size in (8, 11):
            runs = np.split(line, np.where(np.diff(line) > gap_size)[0] + 1)
            seg = min(runs, key=lambda q: min(abs(q - 20)))
            lo, hi = int(seg[0]), int(seg[-1])
            if hi - lo >= 9:
                break
        length = hi - lo + 4
        if not 13 <= length <= 32:
            continue
        core = patch[3:-3, lo : hi + 1]
        count = int((core >= 135).sum())
        contrast = float(core.mean() - min(patch[:3, lo : hi + 1].mean(), patch[-3:, lo : hi + 1].mean()))
        if count < 20 or contrast < 32 or core.mean() < 80:
            continue
        c = center + np.array([(lo + hi) / 2 - 20, dy]) @ axes
        beam = max(6, min(9, length / 3))
        proposals.append((c, d, length, beam, min(1.0, count / core.size), "shore_ridge"))
    # Require a repeated pattern along multiple piers. A single roof or glint
    # near a smooth area is not enough to start this fallback.
    kept = []

    def separated(center):
        return all(np.linalg.norm(center - r[0]) > 0.65 * r[2] for r in kept)

    for row in sorted(proposals, key=lambda r: -r[4] * r[2]):
        if separated(row[0]):
            kept.append(row)
    if not 4 <= len(kept) <= 128 or not any(abs(r[1] @ s[1]) < 0.95 for r in kept for s in kept):
        return []
    # Dark decks can leave two bright ends with a low central response. Look
    # only near the observed shoreline and require independent line support.
    local = (gray >= 180) & (gray == cv2.dilate(gray, np.ones((7, 7), np.uint8)))
    peaks = np.argwhere(local)[:, ::-1]
    peaks = peaks[np.argsort(-gray[local].astype(float))[:512]]
    anchors = np.stack([r[0] for r in kept])
    typical = np.median([r[2] for r in kept])
    for i, p in enumerate(peaks):
        delta = peaks[i + 1 :] - p
        lengths_p = np.linalg.norm(delta, axis=1)
        nearby = delta[(lengths_p >= 9) & (lengths_p <= 18)]
        if len(nearby) > 12:
            continue
        for edge in nearby:
            mid = p + edge / 2
            if not separated(mid) or np.min(np.linalg.norm(mid - anchors, axis=1)) > 12 * typical:
                continue
            length = np.linalg.norm(edge)
            axis = edge / length
            d, gap = heading(mid)
            if gap > 2 * typical or abs(d @ axis) < math.cos(math.radians(18)):
                continue
            normal = np.array([-axis[1], axis[0]])
            uv = np.stack(np.meshgrid(np.linspace(-0.5, 0.5, 15), np.arange(-6, 7)), 2)
            patch = cv2.remap(gray, np.float32(uv @ np.stack([edge, normal]) + mid), None, cv2.INTER_LINEAR)
            middle = patch[5:8, 5:10]
            if (
                middle.mean() > 55
                or middle.min() > 30
                or min(patch[4:9, :2].mean(), patch[4:9, -2:].mean()) < 70
            ):
                continue
            border = max(patch[:3].mean(), patch[-3:].mean())
            if border > 120 or (
                gray[tuple((p + edge)[::-1])] < 225 and (middle.mean() >= 35 or border >= 60)
            ):
                continue
            diff = patch[8:11, 3:-3].mean() - patch[2:5, 3:-3].mean()
            if abs(diff) < 15:
                continue
            c = mid + np.sign(diff) * normal
            if separated(c):
                kept.append((c, d, length + 4.0, 7.0, float(1 - middle.mean() / 255), "shore_ends"))
    result = []
    for c, d, length, beam, support, kind in kept:
        angle = math.degrees(math.atan2(d[1], d[0]))
        corners = cv2.boxPoints((tuple(c), (float(length), float(beam)), angle))
        if (corners >= 0).all() and (corners <= [w, h]).all():
            result.append((corners.tolist(), support, kind))
    return result
