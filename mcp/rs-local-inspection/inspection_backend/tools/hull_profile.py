"""Native-pixel checks for zoom review. All lengths are in input pixels."""

import math

import cv2
import numpy as np


def axes(points):
    p = np.float32(points)
    e = p - np.roll(p, 1, axis=0)
    j = np.linalg.norm(e, axis=1).argmax()
    return p.mean(0), e[j], e[(j + 1) % 4]


def sample(gray, center, u, v, along, across):
    xy = center + along[:, None, None] * u + across[None, :, None] * v
    return cv2.remap(gray, np.float32(xy), None, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT_101)


def split_run(gray, row, detect):
    """Require transverse water gaps, with distinct bright decks on both sides."""
    if row.get("refinement") or row["clipped_to_tile"] or row["score"] < 0.55:
        return []
    c, u, v = axes(row["obb_corners"])
    length, beam = np.linalg.norm(u), np.linalg.norm(v)
    if not (6 <= beam <= 22 and max(45, 4 * beam) <= length <= 180):
        return []
    n = round(length)
    band = sample(gray, c, u, v, np.linspace(-0.5, 0.5, n + 1), np.linspace(-1, 1, 21))
    water = band[:, [1, 2, 18, 19]]
    line = np.median(band[:, 7:14], axis=1)
    level = np.median(water)
    if level > 90 or np.std(water) > 30 or np.median(line) < level + 30:
        return []
    radius = max(4, round(0.5 * beam))
    gaps = []
    for i in range(2 * radius, n - 2 * radius + 1):
        if line[i] > level + 22 or line[i] != min(line[i - radius : i + radius + 1]):
            continue
        sides = min(np.median(line[i - radius : i - 1]), np.median(line[i + 2 : i + radius + 1]))
        if sides - line[i] >= 20 and (not gaps or i - gaps[-1] > radius):
            gaps.append(i)
    if len(gaps) < 2:
        return []
    cuts = [0, *gaps, n]
    spans = np.diff(cuts)
    if min(spans) < beam or max(spans) > 2.5 * min(spans):
        return []
    result = []
    for a, b in zip(cuts, cuts[1:]):
        if np.median(line[a + 1 : b]) < level + 30:
            return []
        start, end = c + ((a + 1) / n - 0.5) * u, c + ((b - 1) / n - 0.5) * u
        r = 0.46 * v
        d = detect(
            np.array([start - r, start + r, end + r, end - r]).tolist(), row["score"], *gray.shape[::-1]
        )
        if not d:
            return []
        result.append(
            dict(
                d,
                refinement="profile_split",
                score_kind="parent_score",
                water_gaps=gaps,
                parent_corners=row["obb_corners"],
            )
        )
    return result


def parallel_pair(gray, seeds, detect):
    """A very weak proposal alone is insufficient. Look for a second textured
    hull, a saddle between decks and dark outer boundaries on both sides."""
    pairs = []
    for row in seeds:
        c, u, v = axes(row["obb_corners"])
        length, beam = np.linalg.norm(u), np.linalg.norm(v)
        if not (9 <= beam <= 16 and 1.9 * beam <= length <= 3.4 * beam):
            continue
        if np.any(c - abs(u) - 2 * abs(v) < 0) or np.any(c + abs(u) + 2 * abs(v) >= gray.shape[::-1]):
            continue
        l, h = round(0.5 * length), round(0.31 * beam)
        margin, pad = round(0.18 * length), round(1.7 * beam)
        band = sample(
            gray, c, u, v, np.arange(-l - margin, l + margin + 1) / length, np.arange(-pad, pad + 1) / beam
        ).T.copy()
        deck = band[pad - h : pad + h, margin : margin + 2 * l]
        if deck.std() < 35:
            continue
        sim = cv2.matchTemplate(band, deck, cv2.TM_CCOEFF_NORMED)
        offsets = np.arange(len(sim)) - pad + h
        sim[(abs(offsets) < 0.68 * beam) | (abs(offsets) > 1.12 * beam)] = -1
        _, peak, _, (x, y) = cv2.minMaxLoc(sim)
        dy = int(offsets[y])
        twin = band[y : y + 2 * h, x : x + 2 * l]
        if peak < 0.5 or twin.std() < 35 or abs(twin.mean() - deck.mean()) > 30:
            continue
        profile = band[:, margin : margin + 2 * l].mean(1)
        low, high = sorted((pad, pad + dy))
        base = min(profile[low - 1 : low + 2].mean(), profile[high - 1 : high + 2].mean())
        if (
            base - min(profile[low + 2 : high - 1]) < 15
            or low < h
            or high + h >= len(profile)
            or base - max(min(profile[: low - h + 1]), min(profile[high + h :])) < 30
        ):
            continue
        delta = (x - margin) * u / length + dy * v / beam
        p = np.float32(row["obb_corners"])
        other = detect((p + delta).tolist(), peak, *gray.shape[::-1])
        if other and not other["clipped_to_tile"]:
            pairs.append(
                [
                    dict(d, refinement="parallel_pair", correlation=round(peak, 4), score_kind=kind)
                    for d, kind in ((row, "model_score"), (other, "template_correlation"))
                ]
            )
    return pairs[0] if len(pairs) == 1 else []


def dark_pairs(gray, detect):
    """Search only in low-light scenes. Require a pair with two smooth dark flanks."""
    low, high, cut = np.percentile(gray, [40, 90, 98])
    if low > 25 or high > 100 or cut < 50:
        return []
    rows = []
    contours = cv2.findContours(np.uint8(gray > cut), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[0]
    for cnt in contours:
        area = cv2.contourArea(cnt)
        if area < 360:
            continue
        rect = cv2.minAreaRect(cnt)
        b, l = sorted(rect[1])
        if not (9 <= b <= 35 and 2.2 * b <= l <= min(5 * b, 120) and area >= 0.78 * b * l):
            continue
        p = cv2.boxPoints(rect)
        c, u, v = axes(p)
        if np.any(c - 0.5 * abs(u) - abs(v) < 0) or np.any(c + 0.5 * abs(u) + abs(v) >= gray.shape[::-1]):
            continue
        strip = sample(gray, c, u, v, np.linspace(-0.4, 0.4, 31), np.linspace(-1, 1, 21))
        water = strip[:, [0, 1, 2, 3, 17, 18, 19, 20]]
        contrast = float(np.median(strip[:, 7:14]) - np.median(water))
        if np.median(water) > 35 or max(np.std(water[:, :4]), np.std(water[:, 4:])) > 12 or contrast < 65:
            continue
        d = detect(p.tolist(), min(1.0, area / (b * l)), *gray.shape[::-1])
        if d:
            rows.append(
                (
                    dict(
                        d, refinement="dark_pair", score_kind="contour_fill", deck_contrast=round(contrast, 1)
                    ),
                    u / l,
                    b,
                    l,
                )
            )
    return [
        d
        for d, u, b, l in rows
        if any(
            d is not e and abs(u @ v) > 0.9 and 0.75 < b / w < 1.33 and 0.7 < l / h < 1.43
            for e, v, w, h in rows
        )
    ]


def pier_artifacts(gray, rows):
    """Flag conflicting parallel fragments alongside a reconstructed long hull."""
    rejected = set()
    for parent in rows:
        if parent.get("refinement") != "joined_hull":
            continue
        c, u, v = axes(parent["obb_corners"])
        length, beam = np.linalg.norm(u), np.linalg.norm(v)
        flank = []
        for i, d in enumerate(rows):
            if d.get("refinement") or d["score"] >= 0.55:
                continue
            p = np.float32(d["obb_corners"])
            center, a, b = axes(p)
            l, w = np.linalg.norm(a), np.linalg.norm(b)
            side = (center - c) @ v / beam
            if abs((center - c) @ u) > 0.75 * length**2 or abs(side) > 1.6 * max(beam, w):
                continue
            if d["clipped_to_tile"] and d["score"] < 0.35:
                patch = sample(gray, center, a, b, np.linspace(-0.35, 0.35, 21), np.linspace(-0.2, 0.2, 5))
                if patch.std() < 7:
                    rejected.add(i)
            if l < max(80, 3.5 * w) or abs(u @ a) < 0.99 * length * l or abs(side) < 0.6 * beam:
                continue
            for j, q in flank:
                inter = cv2.intersectConvexConvex(p, q)[0]
                qc, qa, qb = axes(q)
                delta = qc - center
                # Two fragments can leave a short break on the pier. Require the
                # same axis and a very small transverse displacement in that case.
                gap = abs(delta @ a) / l - 0.5 * (l + np.linalg.norm(qa))
                aligned = (
                    abs(delta @ v) / beam < 0.22 * w
                    and gap < w
                    and abs(a @ qa) > 0.995 * l * np.linalg.norm(qa)
                    and abs(np.linalg.norm(qb) - w) < 0.25 * w
                )
                if aligned or inter > 0.15 * min(cv2.contourArea(p), cv2.contourArea(q)):
                    rejected.update((i, j))
            flank.append((i, p))
    return rejected


def overlap(p, q):
    a = cv2.intersectConvexConvex(p, q)[0]
    return a / max(1e-6, cv2.contourArea(p) + cv2.contourArea(q) - a)


def same_partial_hull(row, parent):
    """An alternate scale may fit only the visible aft part of a carrier."""
    if not row["clipped_to_tile"] or row["score"] >= 0.30:
        return False
    a, b = (np.float32(r["obb_corners"]) for r in (row, parent))
    _, u, _ = axes(a)
    _, v, _ = axes(b)
    area = cv2.contourArea(a)
    return (
        area >= 0.35 * cv2.contourArea(b)
        and abs(u @ v) >= 0.98 * np.linalg.norm(u) * np.linalg.norm(v)
        and cv2.intersectConvexConvex(a, b)[0] >= 0.85 * area
    )


def partial_carrier(parent, anchors, peers, shape):
    """Keep a weak, edge-truncated host as reviewable context.

    The two groups have different evidence requirements. Do not infer a host
    from unattended boxes, a lone tender, or merely touching the crop edge.
    """
    if not parent["clipped_to_tile"] or parent["score"] >= 0.30:
        return None
    h, w = shape
    p = np.float32(parent["obb_corners"])
    area = cv2.contourArea(p)
    if area < 0.2 * w * h:
        return None
    length = max(cv2.minAreaRect(p)[1])
    overflow = max(-p[:, 0].min(), -p[:, 1].min(), p[:, 0].max() - w, p[:, 1].max() - h)
    if overflow < 0.1 * length:
        return None

    def nested(d):
        if d["clipped_to_tile"]:
            return False
        q = np.float32(d["obb_corners"])
        size = cv2.contourArea(q)
        return 0 < size <= 0.04 * area and cv2.intersectConvexConvex(p, q)[0] >= 0.8 * size

    major = [
        d
        for d in anchors
        if d.get("supporting_tiles", 0) >= 2 and d.get("full_support", 0) >= 2 and nested(d)
    ]
    minor = [d for d in peers if len(set(d.get("directions", ()))) >= 3 and nested(d)]
    if not any(
        overlap(np.float32(a["obb_corners"]), np.float32(b["obb_corners"])) < 0.1
        for a in major
        for b in minor
    ):
        return None
    return dict(
        kind="truncated_carrier",
        local_bbox=parent["bbox"],
        score=parent["score"],
        obb_corners=parent["obb_corners"],
        outside_px=round(float(overflow), 1),
        role="context",
        counted=False,
    )


def deck_context(rows, size):
    """A clipped carrier is context only. It must recur in two directions."""
    big = [(d, np.float32(d["obb_corners"])) for d in rows if d["clipped_to_tile"] and d["score"] >= 0.035]
    for d, p in sorted(big, key=lambda x: -x[0]["score"]):
        if cv2.contourArea(p) < 0.2 * size:
            continue
        directions = {r.get("rotation_deg", 0) for r, q in big if overlap(p, q) >= 0.6}
        if len(directions) >= 2:
            return d
    return None


def companion_tenders(gray, parent, anchors, views):
    """Only expand a verified tender group. Grid phase is not a direction."""
    if not anchors:
        return []
    outer = np.float32(parent["obb_corners"])
    proposals = [(d, np.float32(d["obb_corners"])) for d in views if not d["clipped_to_tile"]]
    result = []
    for d, p in sorted(proposals, key=lambda x: -x[0]["score"]):
        if d["score"] < 0.0005:
            break
        c, u, v = axes(p)
        length, beam = np.linalg.norm(u), np.linalg.norm(v)
        if length < 2 * beam or beam < 9 or cv2.intersectConvexConvex(outer, p)[0] < 0.9 * length * beam:
            continue
        if any(overlap(p, np.float32(a["obb_corners"])) > 0.1 for a in anchors + result):
            continue
        nearby = False
        for a in anchors:
            origin, major, minor = axes(a["obb_corners"])
            scale = np.linalg.norm(major)
            if (
                0.6 * scale <= length <= 1.4 * scale
                and 0.6 <= beam / np.linalg.norm(minor) <= 1.4
                and 0.8 * scale < np.linalg.norm(c - origin) < 2.5 * scale
            ):
                nearby = True
                break
        if not nearby:
            continue
        support = [r for r, q in proposals if overlap(p, q) >= 0.55]
        directions = sorted({r["rotation_deg"] for r in support})
        if len(directions) < 3 or len({r["inference_size"] for r in support}) < 2:
            continue
        strip = sample(gray, c, u, v, np.linspace(-0.4, 0.4, 31), np.linspace(-1.2, 1.2, 13))
        contrast = np.median(strip[:, 5:8]) - np.median(strip[:, [0, 1, 11, 12]])
        if abs(contrast) >= 18 and strip[:, 5:8].std() >= 20:
            result.append(
                dict(
                    d,
                    refinement="tender_consensus",
                    directions=directions,
                    deck_contrast=round(float(contrast), 1),
                )
            )
    return result


def compact_deck(gray, row, detect):
    """Trim dark gaps and attached clutter in the local long/short axis frame."""
    c, u, v = axes(row["obb_corners"])
    length, beam = np.linalg.norm(u), np.linalg.norm(v)
    if not (9 <= beam <= 20 and 1.8 * beam <= length <= 3.5 * beam):
        return None
    l, b = round(length / 2), round(beam / 2)
    band = sample(gray, c, u, v, np.arange(-l, l + 1) / length, np.arange(-b, b + 1) / beam)
    line = band[:, b - 3 : b + 4].mean(1)
    if np.std(band[:, b - 3 : b + 4]) < 35:
        return None

    def span(trace, center, threshold):
        if trace[center] < threshold:
            return None
        left = np.flatnonzero(trace[:center] < threshold)
        right = np.flatnonzero(trace[center + 1 :] < threshold)
        if not len(left) or not len(right):
            return None
        return left[-1] + 0.5, center + right[0] + 0.5

    ends = span(line, l, 0.53 * np.median(line))
    if not ends:
        return None
    x, y = ends
    across = band[math.ceil(x) + 1 : math.floor(y), :].mean(0) if y - x > 6 else None
    if across is None:
        return None
    deck = np.median(across[b - 1 : b + 2])
    flank = max(min(across[:b]), min(across[b + 1 :]))
    if deck - flank < 30:
        return None
    sides = span(across, b, (deck + flank) * 0.5)
    if not sides:
        return None
    a, z = sides
    if not (0.55 * length <= y - x and 0.35 * beam <= z - a and 1.9 <= (y - x) / (z - a) <= 4.5):
        return None
    pts = [c + (i - l) * u / length + (j - b) * v / beam for i, j in [(x, a), (x, z), (y, z), (y, a)]]
    return detect(np.array(pts).tolist(), row["score"], *gray.shape[::-1])


def matched_decks(gray, views, detect):
    """Do not realign a busy waterfront solely on a count of weak responses."""
    rows = []
    trimmed = 0
    for d in views.get(0, []):
        if d["score"] < 0.0004 or d["clipped_to_tile"]:
            continue
        p = np.float32(d["obb_corners"])
        if any(
            not q["clipped_to_tile"]
            and q["score"] >= 0.00035
            and overlap(p, np.float32(q["obb_corners"])) >= 0.65
            for q in views.get(90, [])
        ):
            rows.append(d)
            if d["score"] >= 0.0008 and compact_deck(gray, d, detect):
                trimmed += 1
    return rows if trimmed >= 2 else []


def moored_group(gray, views, verified, detect):
    """Keep a pair only with a separate scale-confirmed anchor and two orientations."""
    anchors = [
        d
        for d in verified
        if d.get("refinement") == "zoom_tile" and d.get("full_support", 0) and not d["clipped_to_tile"]
    ]
    if not anchors:
        return []
    pending = []
    for d in views.get(0, []):
        if d["score"] < 0.0008 or d["clipped_to_tile"]:
            continue
        p = np.float32(d["obb_corners"])
        if any(overlap(p, np.float32(q["obb_corners"])) > 0.1 for q in verified):
            continue
        c, u, v = axes(p)
        if not any(
            0.65 < np.linalg.norm(u) / np.linalg.norm(axes(q["obb_corners"])[1]) < 1.4 for q in anchors
        ):
            continue
        matches = [
            q
            for q in views.get(90, [])
            if q["score"] >= 0.00035
            and not q["clipped_to_tile"]
            and overlap(p, np.float32(q["obb_corners"])) >= 0.65
        ]
        if not matches:
            continue
        box = compact_deck(gray, d, detect)
        if box:
            pending.append(
                (
                    dict(
                        box,
                        refinement="moored_consensus",
                        directions=[0, 90],
                        original_corners=d["obb_corners"],
                        peer_score=max(q["score"] for q in matches),
                    ),
                    c,
                    u,
                )
            )
    return [
        d
        for d, c, u in pending
        if any(
            d is not q
            and abs(u @ v) > 0.96 * np.linalg.norm(u) * np.linalg.norm(v)
            and np.linalg.norm(u) < np.linalg.norm(c - center) < 10 * np.linalg.norm(u)
            for q, center, v in pending
        )
    ]


def tenders(gray, parent, zoom, weak):
    """A cropped ship may contain small craft. Require two crops plus a full view."""
    outer = np.float32(parent["obb_corners"])
    area = cv2.contourArea(outer)
    if not parent["clipped_to_tile"] or area < 0.2 * gray.size:
        return []

    def agrees(p, d):
        q = np.float32(d["obb_corners"])
        inter = cv2.intersectConvexConvex(p, q)[0]
        return inter >= 0.55 * (cv2.contourArea(p) + cv2.contourArea(q) - inter)

    result = []
    for row in sorted(zoom, key=lambda x: -x["score"]):
        if row["clipped_to_tile"] or row["score"] < 0.025:
            continue
        p = np.float32(row["obb_corners"])
        c, u, v = axes(p)
        if (
            np.linalg.norm(u) < 2 * np.linalg.norm(v)
            or cv2.contourArea(p) > 0.04 * area
            or cv2.intersectConvexConvex(p, outer)[0] < 0.8 * cv2.contourArea(p)
            or any(agrees(p, d) for d in result)
        ):
            continue
        tiles = {tuple(d["zoom_tile"]) for d in zoom if d["score"] >= 0.01 and agrees(p, d)}
        support = sum(agrees(p, d) for d in weak)
        if len(tiles) < 2 or not support:
            continue
        patch = sample(gray, c, u, v, np.linspace(-0.4, 0.4, 25), np.linspace(-0.2, 0.2, 7))
        if np.std(patch) >= 35:
            result.append(
                dict(row, refinement="deck_tender", supporting_tiles=len(tiles), full_support=int(support))
            )
    return result
