"""Estimate small pre/post translations from the neighborhood of a building."""

import math

import cv2
import numpy as np
from PIL import Image


SEARCH_RADIUS = 12
PATCH_SIZE = 48
MIN_TEXTURE = 2.5
MIN_CORRELATION = 0.45
MIN_PEAK_MARGIN = 0.035
AGREEMENT_PX = 2
SHIFT_THRESHOLD_PX = 3


class RegistrationPair:
    def __init__(self, pre, post):
        if pre.shape != post.shape or pre.ndim != 2:
            raise ValueError(
                "Registration requires two grayscale images on the same grid"
            )
        self.pre = self._high_pass(pre)
        self.post = self._high_pass(post)

    @staticmethod
    def _high_pass(image):
        image = image.astype(np.float32)
        return image - cv2.GaussianBlur(image, (9, 9), sigmaX=2)

    @classmethod
    def from_paths(cls, pre_path, post_path, size):
        with Image.open(pre_path) as pre, Image.open(post_path) as post:
            if pre.size != size[::-1] or post.size != pre.size:
                raise ValueError("Image and building grid dimensions differ")
            return cls(np.array(pre.convert("L")), np.array(post.convert("L")))

    def estimate(self, box):
        """Report post minus pre in pixels, using context that excludes the target."""
        x0, y0, x1, y1 = box
        h, w = self.pre.shape
        if not (0 <= x0 < x1 <= w and 0 <= y0 < y1 <= h):
            raise ValueError("Invalid building box for registration")

        r, s = SEARCH_RADIUS, PATCH_SIZE
        gap = r + 4  # Search and high-pass filter stay outside the target box.
        center_x = max(r, min((x0 + x1 - s) // 2, w - s - r))
        center_y = max(r, min((y0 + y1 - s) // 2, h - s - r))
        columns = (x0 - gap - s, center_x, x1 + gap)
        rows = (y0 - gap - s, center_y, y1 + gap)
        windows = []
        for iy, y in enumerate(rows):
            for ix, x in enumerate(columns):
                if (
                    (iy, ix) == (1, 1)
                    or x < r
                    or y < r
                    or x + s + r > w
                    or y + s + r > h
                ):
                    continue
                template = self.pre[y : y + s, x : x + s]
                if template.std() < MIN_TEXTURE:
                    continue
                search = self.post[y - r : y + s + r, x - r : x + s + r]
                response = cv2.matchTemplate(search, template, cv2.TM_CCOEFF_NORMED)
                _, peak, _, (px, py) = cv2.minMaxLoc(response)
                # Ignore neighboring samples of the peak before assessing repeated texture.
                response[max(0, py - 2) : py + 3, max(0, px - 2) : px + 3] = -1
                margin = peak - float(response.max())
                windows.append(
                    {
                        "box_xyxy": [x, y, x + s, y + s],
                        "dx": px - r,
                        "dy": py - r,
                        "correlation": peak,
                        "peak_margin": margin,
                        "accepted": peak >= MIN_CORRELATION
                        and margin >= MIN_PEAK_MARGIN
                        and 0 < px < 2 * r
                        and 0 < py < 2 * r,
                    }
                )

        matches = [m for m in windows if m["accepted"]]
        offsets = np.array([(m["dx"], m["dy"]) for m in matches], dtype=float).reshape(
            -1, 2
        )
        consensus = np.empty(0, dtype=int)
        if len(matches):
            nearby = (
                np.max(np.abs(offsets[:, None] - offsets[None, :]), axis=2)
                <= AGREEMENT_PX
            )
            # Resolve equal support in favor of a more distinctive correlation peak.
            anchor = max(
                range(len(matches)),
                key=lambda i: (nearby[i].sum(), matches[i]["peak_margin"]),
            )
            consensus = np.flatnonzero(nearby[anchor])

        reliable = len(consensus) >= max(2, math.ceil(2 * len(matches) / 3))
        result = {
            "status": "inconclusive",
            "dx": None,
            "dy": None,
            "shift_px": None,
            "tested_windows": len(windows),
            "accepted_windows": len(matches),
            "agreeing_windows": len(consensus),
            "median_correlation": None,
            "search_radius_px": r,
            "shift_threshold_px": SHIFT_THRESHOLD_PX,
        }
        if reliable:
            dx, dy = np.median(offsets[consensus], axis=0).tolist()
            distance = math.hypot(dx, dy)
            status = (
                "shift_detected"
                if distance >= SHIFT_THRESHOLD_PX
                else "within_tolerance"
            )
            result.update(
                status=status,
                dx=dx,
                dy=dy,
                shift_px=distance,
                median_correlation=float(
                    np.median([matches[i]["correlation"] for i in consensus])
                ),
            )
        return {**result, "windows": windows}
