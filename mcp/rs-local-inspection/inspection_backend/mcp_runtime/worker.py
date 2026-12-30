"""Private persistent inference worker. stdout is reserved for JSON lines."""

import json
import os
import sys
import traceback

# Preserve protocol pipe while redirecting even native/model prints to stderr.
protocol = os.fdopen(os.dup(sys.stdout.fileno()), "wb")
os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
from inspection_backend.data.raster import load_raster
from inspection_backend.schemas import ToolResult
from inspection_backend.tools import build_registry
from inspection_backend.tools.base import ToolContext

cache = {}
assets = {}
for line in sys.stdin.buffer:
    try:
        request = json.loads(line)
        cfg = request["config"]
        key = json.dumps(cfg, sort_keys=True)
        if key not in cache:
            cache[key] = build_registry(cfg)
        uri = request["asset"]["uri"]
        if uri not in assets:
            assets[uri] = load_raster(uri)
        ctx = ToolContext(assets[uri], request["run_dir"])
        for rec in request.get("results", []):
            ctx.record_result(ToolResult(**rec))
        if request["provider"] != "qwen":
            import torch

            torch.set_num_threads(int(os.environ.get("ALI_WORKER_THREADS", "4")))
        tool = cache[key].get(request["tool"])
        tool.validate_params(request["params"], ctx)
        result = tool.apply(request["params"], ctx, request["action_id"])
        result.structured["mcp_runtime"] = {
            "python": sys.executable,
            "pid": os.getpid(),
            "provider": request["provider"],
        }
        response = {"result": result.to_dict()}
    except Exception as e:
        response = {"error": type(e).__name__ + ": " + str(e)[:1000]}
        traceback.print_exc(file=sys.stderr)
    protocol.write((json.dumps(response, ensure_ascii=False, default=str) + "\n").encode("utf-8"))
    protocol.flush()
