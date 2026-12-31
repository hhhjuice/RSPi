"""Native-resolution ship counting. All coordinates are local until merge_count."""

import math
import time

import cv2
import numpy as np


def load_image(path, size):
    image = cv2.imdecode(np.fromfile(path, dtype=np.uint8), cv2.IMREAD_COLOR)
    if image is None or tuple(size) != image.shape[1::-1]:
        raise ValueError("分块图像尺寸与输入变换不符")
    return image


def starts(n, side):
    span = max(0, n - side)
    return np.rint(np.linspace(0, span, math.ceil(span / (0.75 * side)) + 1)).astype(int).tolist()


def coastal(image, size=128, limit=96):
    # Favor small bright structures surrounded by a smooth dark surface.
    # Flat land and white roofs are not sufficient for a detection.
    h, w = image.shape[:2]
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    detail = cv2.absdiff(gray, cv2.GaussianBlur(gray, (0, 0), 2))
    smooth = ((detail <= 3) & (gray < 110)).astype(np.float32)
    field = cv2.boxFilter(smooth, -1, (55, 55))
    glint = ((detail > 20) & (gray > 105)).astype(np.float32)
    response = field**3 * cv2.boxFilter(glint, -1, (25, 25))
    peaks = []
    for y in starts(h, size):
        for x in starts(w, size):
            a = response[y : y + size, x : x + size]
            score = float(a.max())
            if score >= 0.008:
                peaks.append((score, (x, y, a.shape[1], a.shape[0])))
    return [tile for _, tile in sorted(peaks, reverse=True)[:limit]]


def water_support(image, poly):
    center, sides, angle = cv2.minAreaRect(np.float32(poly))
    beam, length = sorted(sides)
    if not (6 <= length <= 36 and beam <= 14 and 1.6 * beam <= length <= 5 * beam):
        return False
    span = int(2 * length) + 1
    chip = cv2.getRectSubPix(image, (span, span), center)
    g = cv2.cvtColor(chip, cv2.COLOR_BGR2GRAY)
    high = cv2.absdiff(g, cv2.GaussianBlur(g, (0, 0), 2))
    mask = np.zeros(g.shape, np.uint8)
    cv2.fillConvexPoly(mask, np.int32(np.array(poly) - center + span // 2), 1)
    bg = g[mask == 0]
    water = (bg < 110) & (high[mask == 0] <= 5)
    return bool(
        water.mean() >= (0.15 if length < 13 else 0.38)
        and np.percentile(g[mask == 1], 90) > np.median(bg) + 20
    )


def neighbors(p, q):
    def features(poly):
        points = np.float32(poly)
        axis = np.roll(points, -1, axis=0) - points
        lengths = np.linalg.norm(axis, axis=1)
        return points.mean(axis=0), max(lengths), axis[lengths.argmax()] / max(lengths)

    c, a, u = features(p)
    d, b, v = features(q)
    return (
        np.linalg.norm(c - d) < 3 * max(a, b)
        and min(a, b) > 0.6 * max(a, b)
        and abs(u @ v) > 0.90
        and abs((c - d) @ u) < 0.8 * max(a, b)
    )


def supplement(image, primary, extra, conf):
    pool = [(p, s, n) for p, s, n in extra if n >= 2 and water_support(image, p)]
    out = []
    for p, score, views in pool:
        if any(same_hull(np.float32(p), np.float32(q)) for q, _, _ in primary):
            continue
        peers = sum(q is not p and neighbors(p, q) for q, _, _ in pool)
        # Demand agreement from an adjacent pair for the smallest weak hulls.
        tiny = cv2.contourArea(np.float32(p)) < 64
        if score >= 3 * conf or (peers >= 2 and tiny) or (peers and tiny and score >= conf / 4):
            out.append((p, score, views))
    return out


def focus(image):
    g = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    wet = (g < 110) & (cv2.absdiff(g, cv2.GaussianBlur(g, (0, 0), 2)) <= 5)
    fraction = cv2.boxFilter(wet.astype(np.float32), -1, (65, 65))
    # Find local white highlights, including split reflections on a hull.
    low = cv2.min(cv2.min(image[:, :, 0], image[:, :, 1]), image[:, :, 2])
    white = (low > 173) & (cv2.max(cv2.max(image[:, :, 0], image[:, :, 1]), image[:, :, 2]) - low < 36)
    mask = cv2.morphologyEx(white.astype(np.uint8), cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    _, ids, stats, centers = cv2.connectedComponentsWithStats(mask)
    h, w = g.shape
    peaks = []
    for i, (x, y, bx, by, area) in enumerate(stats[1:], 1):
        if not 7 <= area <= 460 or not 4 <= max(bx, by) <= 40:
            continue
        cx, cy = map(round, centers[i])
        water = fraction[cy, cx]
        if water < 0.29:
            continue
        crop = low[y : y + by, x : x + bx]
        brightness = np.percentile(crop[ids[y : y + by, x : x + bx] == i], 90)
        if brightness < 190:
            continue
        rank = (brightness - 165) * water
        peaks.append((float(rank), cx, cy))
    chosen = []
    for _, x, y in sorted(peaks, reverse=True):
        if any(abs(x - u) < 16 and abs(y - v) < 16 for u, v in chosen):
            continue
        chosen.append((x, y))
        if len(chosen) == 64:
            break
    for x, y in chosen:
        for size in (64, 96):
            yield (
                max(0, min(w - size, x - size // 2)),
                max(0, min(h - size, y - size // 2)),
                min(size, w),
                min(size, h),
            )


def hull_profile(image, poly):
    # Compare the hull with both flanks and with the water beyond its ends.
    p = np.float32(poly)
    center = p.mean(0)
    edge = np.roll(p, -1, axis=0) - p
    length = np.linalg.norm(edge, axis=1)
    i = int(length.argmax())
    u, v = edge[i], edge[(i + 1) % 4]
    grid = (
        center + np.linspace(-0.9, 0.9, 37)[:, None, None] * u + np.linspace(-1.4, 1.4, 29)[None, :, None] * v
    )
    patch = cv2.remap(image, grid.astype(np.float32), None, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    light = cv2.cvtColor(patch, cv2.COLOR_BGR2GRAY).astype(float)
    core = light[10:27, 11:18]
    flanks = np.array([light[10:27, :8], light[10:27, -8:]])
    ends = np.array([light[:7, 11:18], light[-7:, 11:18]])
    return (
        min(length),
        max(length),
        np.percentile(core, 90),
        np.median(core),
        np.median(flanks, (1, 2)),
        np.std(flanks, (1, 2)),
        np.median(ends, (1, 2)),
        np.std(ends, (1, 2)),
    )


def shore_artifact(image, poly):
    b, l, high, med, f, noise, t, tnoise = hull_profile(image, poly)
    if l < 30:
        return False
    # Reject broad, dull, textured banks or narrow strips running into land.
    return (
        (high < 145 and med < max(f) + 20 and max(noise) > 20)
        or (min(f) > 60 and min(noise) > 20 and med < max(f) + 12)
        or (max(t) > 115 and min(tnoise) < 10 and med <= max(t))
    )


def confirm_focus(image, prior, focused, conf):
    pool = []
    for p, s, n in focused:
        if n < 2:
            continue
        b, l, peak, med, f, noise, t, tnoise = hull_profile(image, p)
        cx, cy = np.mean(p, axis=0)
        if min(cx, cy, image.shape[1] - cx, image.shape[0] - cy) < l:
            continue
        if not (3 <= b <= 16 and 1.45 * b < l < 5 * b and l < 50 and peak >= 125):
            continue
        # At least one end is in a smooth, dark patch or on an open water flank.
        if not (any((t < 90) & (tnoise < 15)) or any((f < 90) & (noise < 12))):
            continue
        pool.append((p, s, n, b, l, peak, med, f, t))
    found = []
    for p, s, n, b, l, peak, med, f, t in pool:
        if any(same_hull(np.float32(p), np.float32(q)) for q, _, _ in prior + found):
            continue
        bright = l >= 14 and peak > 200 and med > 95 and min(f) < 90 and s >= conf * 0.65
        peer = (
            l <= 12
            and b <= 6
            and med > max(90, min(t) + 36)
            and s >= conf * 0.1
            and any(q is not p and neighbors(p, q) for q, *_ in pool)
        )
        if bright or peer:
            found.append((p, s, n))
    return found


def plan(image, review=True):
    height, width = image.shape[:2]
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    mono = cv2.mean(cv2.absdiff(image[:, :, 0], image[:, :, 2]))[0] < 3
    # Keep complete coarse coverage even where texture is below the noise gate.
    side = max(320, 32 * math.ceil(math.sqrt(width * height / 64) / 32))
    coarse = [
        (x, y, min(width, side), min(height, side)) for y in starts(height, side) for x in starts(width, side)
    ]
    large = len(coarse) > 32
    jobs = [(tile, t) for tile in coarse for t in range(1 if large else 2)]
    fine = []
    if mono:
        for z in [128] if large else [192, 128]:
            for y in starts(height, z):
                for x in starts(width, z):
                    patch = gray[y : y + z, x : x + z]
                    h, w = patch.shape
                    tile = (x, y, w, h)
                    if tile in coarse:
                        continue
                    detail = cv2.absdiff(patch, cv2.GaussianBlur(patch, (0, 0), 2))
                    strength = float(np.percentile(detail, 99))
                    if strength >= 3:
                        fine.append((strength, tile))
    selected = list(dict.fromkeys(tile for _, tile in sorted(fine, reverse=True)))[:128]
    color_review = large and not mono
    if color_review:
        selected = coastal(image)
    centered = list(dict.fromkeys(focus(image))) if color_review and review else []
    selected.extend(centered)
    jobs.extend((tile, t) for tile in selected for t in (0, 1))
    return jobs, dict(
        focused_tiles=len(centered),
        monochrome=mono,
        coarse_tiles=len(coarse),
        fine_tiles=len(selected),
        eligible_fine_tiles=None if color_review else len(fine),
        color_review=color_review,
        coarse_side=side,
    )


def work(jobs):
    return len(jobs), float(sum(w * h for (_, _, w, h), _ in jobs))


def restore(points, tile, turn):
    x, y, _, h = tile
    return [[x + b, y + h - a] if turn else [x + a, y + b] for a, b in points]


def same_hull(p, q):
    # Envelope overlap is not enough for parallel moorings.
    a, b = cv2.contourArea(p), cv2.contourArea(q)
    inter = cv2.intersectConvexConvex(p, q)[0]
    return inter > 0 and (inter >= 0.23 * (a + b) or inter >= 0.76 * min(a, b))


def fuse(raw, image, allow_weak, conf, recover):
    height, width = image.shape[:2]
    groups = []
    for side, x, y, w, h, turn, score, points in sorted(raw, key=lambda r: -r[6]):
        p = np.float32(points)
        l, t = p.min(0)
        r, b = p.max(0)
        if cv2.contourArea(p) < 6:
            continue
        # A truncated hull on an artificial seam has a complete neighboring view.
        if (
            (x and l < x + 1)
            or (y and t < y + 1)
            or (x + w < width and r > x + w - 1)
            or (y + h < height and b > y + h - 1)
        ):
            continue
        edge = l < 1 or t < 1 or r > width - 1 or b > height - 1
        view = (x, y, w, h, turn)
        for g in groups:
            gl, gt, gr, gb = g["bounds"]
            if r > gl and b > gt and l < gr and t < gb and same_hull(p, g["poly"]):
                g["views"].add(view)
                break
        else:
            groups.append(dict(poly=p, bounds=(l, t, r, b), score=score, views={view}, edge=edge))
    kept = []
    for g in groups:
        s, views = g["score"], len(g["views"])
        if g["edge"] and (views < 2 or s < conf):
            continue
        if s < conf:
            if not (allow_weak and recover and views >= 2):
                continue
            # Near-flat patches can repeatedly activate on low-level sensor noise.
            x, y, w, h = cv2.boundingRect(g["poly"])
            local = image[max(0, y) : y + h, max(0, x) : x + w, 0]
            if not local.size or s < conf * (2 / 3 if local.std() < 6 else 0.10):
                continue
        elif not allow_weak and views == 1 and s < 2 * conf:
            continue
        kept.append((g["poly"].tolist(), s, views))
    return kept


def detect(tool, model, image, transform, params, action_id, started):
    conf = params.get("conf", 0.25)
    limit = params.get("max_detections", 25)
    recover = params.get("recover_weak", True) and 0.05 <= conf <= 0.25
    jobs, stats = plan(image, recover)
    floor = min(0.005, conf) if recover and stats["monochrome"] else conf
    raw, near_water, focused = [], [], []
    for tile, turn in jobs:
        x, y, w, h = tile
        patch = image[y : y + h, x : x + w]
        if turn:
            patch = cv2.rotate(patch, cv2.ROTATE_90_CLOCKWISE)
        close = stats["color_review"] and max(w, h) <= 128
        centered = close and max(w, h) < 128
        proposals = focused if centered else near_water if close else raw
        threshold = min(0.001 if centered else 0.005, conf) if close and recover else floor
        for d in tool.infer_local(model, patch, patch.shape[1::-1], threshold, 150):
            proposals.append((max(w, h), x, y, w, h, turn, d["score"], restore(d["obb_corners"], tile, turn)))
    rows = []
    primary = fuse(raw, image, stats["monochrome"], conf, recover)
    extra = []
    if near_water:
        supported = fuse(near_water, image, True, conf, recover)
        extra = supplement(image, primary, supported, conf)
    stats["color_added"] = len(extra)
    if stats["color_review"]:
        kept = [row for row in primary + extra if not shore_artifact(image, row[0])]
        stats["shore_rejected"] = len(primary) + len(extra) - len(kept)
        review = fuse(focused, image, True, conf, recover)
        primary = kept
        extra = confirm_focus(image, kept, review, conf)
        stats["focus_added"] = len(extra)
    for corners, score, views in sorted(primary + extra, key=lambda row: -row[1]):
        row = tool._detection(corners, score, *transform["local_size"])
        if row:
            rows.append(dict(row, support_views=views, weak_review=score < conf))
    calls, pixels = work(jobs)
    stats.update(
        mode="ship_tiles",
        imgsz=tool.imgsz,
        device=tool.device,
        model_sha256=tool.model_sha256,
        conf=conf,
        max_detections=limit,
        image_size=transform["local_size"],
        plan_n_tiles=len(set(t for t, _ in jobs)),
        raw_proposals=len(raw) + len(near_water) + len(focused),
        recovered=sum(r["weak_review"] for r in rows),
        unique_before_limit=len(rows),
        obb_coordinate_space="input_image_pixels",
        count_note="完整计数请用 merge_count。max_detections 只限制可选候选数，超出部分仅供计数去重。",
    )
    ds = dict(source_action_id=params["input_action_id"], transform=transform, detections=rows[:limit])
    if len(rows) > limit:
        ds["count_only"] = rows[limit:]
    return tool.result(
        action_id,
        "success",
        structured=dict(
            detection_sets=[ds], n_detections=len(ds["detections"]), inference=stats, total_count=len(rows)
        ),
        cost=dict(calls=calls, pixels=pixels, wall_time_s=time.monotonic() - started),
    )
