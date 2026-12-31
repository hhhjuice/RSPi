"""影像读取：普通图像走 PIL；GeoTIFF 在 rasterio 可用时按窗口读取，避免整图解码。"""

from __future__ import annotations

import os
from typing import Any, List

from PIL import Image

# 超大遥感影像（如 10000x9472）超过 PIL 默认的解压炸弹阈值，这里显式关闭该保护：
# 只读取用户自己指定的本地影像。
Image.MAX_IMAGE_PIXELS = None

try:  # rasterio 为可选依赖
    import rasterio  # type: ignore

    HAS_RASTERIO = True
except Exception:  # pragma: no cover - 取决于环境
    rasterio = None
    HAS_RASTERIO = False


class RasterAsset:
    """一幅影像。图像惰性加载并缓存；crop 返回 RGB 副本。"""

    def __init__(self, uri: str, width: int, height: int, source: str = "image"):
        self.uri = uri
        self.width = width
        self.height = height
        self.source = source
        self._img: Any = None

    def image(self) -> Image.Image:
        if self._img is None:
            self._img = Image.open(self.uri).convert("RGB")
        return self._img

    def crop(self, bbox: List[int]) -> Image.Image:
        return self.image().crop(tuple(bbox))

    def public_dict(self) -> dict:
        return {"uri": self.uri, "width": self.width, "height": self.height, "source": self.source}


class GeoRasterAsset(RasterAsset):
    """GeoTIFF：用 rasterio 的窗口读取，只解码请求的区域。"""

    def __init__(self, uri: str, width: int, height: int):
        super().__init__(uri, width, height, source="geotiff_window_read")

    def image(self) -> Image.Image:  # 整图读取仍可用，但大图应优先 crop
        if self._img is None:
            with rasterio.open(self.uri) as ds:
                arr = ds.read()
                bands = arr.shape[0]
                if bands == 1:
                    arr = arr.repeat(3, axis=0)
                elif bands > 3:
                    arr = arr[:3]
            import numpy as np

            self._img = Image.fromarray(np.transpose(arr, (1, 2, 0)), "RGB")
        return self._img

    def crop(self, bbox: List[int]) -> Image.Image:
        import numpy as np
        from rasterio.windows import Window

        x0, y0, x1, y1 = bbox
        with rasterio.open(self.uri) as ds:
            arr = ds.read(window=Window(x0, y0, x1 - x0, y1 - y0))
        bands = arr.shape[0]
        if bands == 1:
            arr = arr.repeat(3, axis=0)
        elif bands > 3:
            arr = arr[:3]
        return Image.fromarray(np.transpose(arr, (1, 2, 0)), "RGB")


def load_raster(uri: str) -> RasterAsset:
    """读取影像尺寸（不解码全图）。相对路径按当前目录解析。"""
    if not os.path.exists(uri):
        raise FileNotFoundError(f"影像不存在: {uri}")
    if uri.lower().endswith((".tif", ".tiff")) and HAS_RASTERIO:
        with rasterio.open(uri) as ds:
            return GeoRasterAsset(os.path.abspath(uri), ds.width, ds.height)
    with Image.open(uri) as im:
        w, h = im.size
    return RasterAsset(os.path.abspath(uri), w, h)


def make_overview(asset: RasterAsset, out_path: str, max_side: int = 1024) -> float:
    """保存等比缩放的概览图（长边 <= max_side，不拉伸），返回缩放比 out/src。"""
    img = asset.image()
    scale = min(1.0, max_side / float(max(img.size)))
    if scale < 1.0:
        size = (max(1, round(img.size[0] * scale)), max(1, round(img.size[1] * scale)))
        img = img.resize(size, Image.LANCZOS)
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    img.save(out_path)
    return scale
