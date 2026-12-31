"""Optional client for a DORA service with /files/upload and /register."""
import argparse
import hashlib
import json
import math
import os
import re
import secrets
import struct
from pathlib import Path
from urllib.request import HTTPRedirectHandler, Request, build_opener

from prepare import endpoint, token_name


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def register(args):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", args.scene_id):
        raise ValueError("Invalid scene ID")
    if args.pixel_size_m is not None and not (math.isfinite(args.pixel_size_m) and args.pixel_size_m > 0):
        raise ValueError("Invalid pixel size")
    files = {"pre": args.pre.read_bytes(), "post": args.post.read_bytes()}
    for image in files.values():
        if (image[:8] != b"\x89PNG\r\n\x1a\n" or image[12:16] != b"IHDR"
                or image[16:24] != struct.pack(">II", 1024, 1024)
                or image[24:26] not in (b"\x08\x02", b"\x08\x06")):
            raise ValueError("Expected a 1024 x 1024 8-bit RGB/RGBA PNG")
    if args.footprints:
        source = json.loads(args.footprints.read_text(encoding="utf-8-sig"))
        if (source.get("width"), source.get("height"), source.get("type")) != (1024, 1024, "FeatureCollection"):
            raise ValueError("Expect footprint polygons on the same pixel grid")
        features, ids = [], set()
        for feature in source["features"]:
            bid = feature["properties"]["building_id"]
            geometry = feature["geometry"]
            if (not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", bid) or bid in ids
                    or geometry["type"] not in ("Polygon", "MultiPolygon")):
                raise ValueError("Invalid footprint or duplicate building ID")
            ids.add(bid)
            features.append(dict(type="Feature", properties={"building_id": bid},
                                 geometry=dict(type=geometry["type"], coordinates=geometry["coordinates"])))
        if not 1 <= len(features) <= 5000:
            raise ValueError("Invalid footprint count")
        files["fp"] = json.dumps(dict(type="FeatureCollection", width=1024, height=1024,
                                      features=features), allow_nan=False).encode()

    base = endpoint(args.base_url)
    opener = build_opener(NoRedirect())
    headers = {}
    if args.token_env:
        headers["Authorization"] = "Bearer " + os.environ[token_name(args.token_env)]

    def post(route, body, mime):
        request = Request(base + route, data=body, headers={**headers, "Content-Type": mime})
        with opener.open(request, timeout=120) as response:
            return json.loads(response.read(65536))

    def upload(name, content):
        boundary = secrets.token_hex(24)
        head = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n'
                'Content-Type: application/octet-stream\r\n\r\n').encode()
        body = head + content + f"\r\n--{boundary}--\r\n".encode()
        uploaded = post("/files/upload", body, "multipart/form-data; boundary=" + boundary)
        digest = hashlib.sha256(content).hexdigest()
        if (uploaded["bytes"] != len(content) or not uploaded["file_id"].startswith(digest[:12])
                or not re.fullmatch(r"[A-Za-z0-9_-]+\.(png|geojson|json)", uploaded["file_id"])):
            raise ValueError("Unexpected DORA upload receipt")
        return uploaded, digest

    manifest = {"pixel_size_m": args.pixel_size_m}
    inputs = {"scene_id": args.scene_id, "pixel_size_m": args.pixel_size_m, "modality": "optical"}
    for field, content in files.items():
        suffix = ".geojson" if field == "fp" else ".png"
        receipt, digest = upload(field + suffix, content)
        manifest[field] = receipt["file_id"]
        manifest[field + "_sha"] = digest
        if field != "fp":
            inputs[field + "_image_path"] = receipt.get("local_path")
    ref, _ = upload("manifest.json", json.dumps(manifest).encode())
    ack = post("/register", json.dumps(dict(scene=args.scene_id, file_id=ref["file_id"])).encode(), "application/json")
    if ack.get("scene") != args.scene_id:
        raise ValueError("Unexpected scene registration receipt")
    return inputs


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--token-env")
    parser.add_argument("--scene-id", required=True)
    parser.add_argument("--pre", type=Path, required=True)
    parser.add_argument("--post", type=Path, required=True)
    parser.add_argument("--pixel-size-m", type=float)
    parser.add_argument("--footprints", type=Path)
    print(json.dumps(register(parser.parse_args()), ensure_ascii=False, indent=2))
