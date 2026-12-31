import json

from pathlib import Path


def write_json(path, data):
    Path(path).write_text(
        json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )


def crop_box(bbox, image_shape, method):
    x0, y0, x1, y1 = bbox
    height, width = image_shape
    side = (
        max(96, int(max(x1 - x0, y1 - y0) * 1.6))
        if method == "zoom"
        else max(518, x1 - x0 + 64, y1 - y0 + 64)
    )
    cx, cy = (x0 + x1) // 2, (y0 + y1) // 2
    left = max(0, min(cx - side // 2, width - side))
    top = max(0, min(cy - side // 2, height - side))
    return [left, top, min(width, left + side), min(height, top + side)]
