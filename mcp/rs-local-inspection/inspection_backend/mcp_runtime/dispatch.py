import json
import os
import subprocess
import threading
from pathlib import Path

from inspection_backend.schemas import ToolResult
from inspection_backend.tools.base import Tool

ROOT = Path(__file__).resolve().parents[2]


def _exchange(proc, data, provider, timeout, limit=64 * 1024 * 1024):
    """One request per locked worker. Windows select() cannot wait on anonymous pipes."""
    expired = threading.Event()

    def expire():
        expired.set()
        if proc.poll() is None:
            proc.kill()  # Unblock a pending write or read, including on Windows.

    timer = threading.Timer(timeout, expire)
    timer.daemon = True
    timer.start()
    try:
        view = memoryview(data)
        while view:
            written = proc.stdin.write(view)
            if not written:
                raise BrokenPipeError("worker 输入已关闭")
            view = view[written:]
        proc.stdin.flush()
        response = bytearray()
        while not response.endswith(b"\n"):
            chunk = os.read(proc.stdout.fileno(), min(65536, limit + 1 - len(response)))
            if not chunk:
                raise EOFError(f"{provider} worker 退出；见 worker_logs")
            response.extend(chunk)
            if len(response) > limit:
                raise RuntimeError("推理结果超过大小上限")
    finally:
        timer.cancel()
        timer.join()
        if expired.is_set():
            proc.wait()
            raise TimeoutError(f"{provider} 推理超时，实际外部成本待核对")
    return json.loads(response)


class WorkerManager:
    def __init__(self, config):
        self.config = config
        self.workers = {}
        self.locks = {}

    def execute(self, provider, tool, params, ctx, action_id):
        lock = self.locks.setdefault(provider, threading.Lock())
        with lock:
            if provider not in self.workers or self.workers[provider][0].poll() is not None:
                if provider in self.workers:
                    self._close_worker(*self.workers.pop(provider))
                profile = self.config["providers"][provider]
                python = Path(profile["python"])
                if not python.is_file():
                    raise RuntimeError(f"未找到 {provider} 运行环境：{python}")
                log = Path(self.config["session_root"]) / "worker_logs" / f"{provider}.log"
                log.parent.mkdir(parents=True, exist_ok=True)
                f = log.open("ab")
                env = {
                    k: v
                    for k, v in os.environ.items()
                    if k not in ("DEEPSEEK_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY")
                }
                env.update(
                    PYTHONPATH=str(ROOT),
                    OMP_NUM_THREADS="1",
                    MKL_NUM_THREADS="1",
                    ALI_WORKER_THREADS="1",
                    OPENBLAS_NUM_THREADS="1",
                    CUDA_VISIBLE_DEVICES="",
                )
                try:
                    proc = subprocess.Popen(
                        [str(python), "-B", "-s", "-m", "inspection_backend.mcp_runtime.worker"],
                        stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE,
                        stderr=f,
                        cwd=ROOT,
                        env=env,
                        bufsize=0,
                    )
                except OSError:
                    f.close()
                    raise
                self.workers[provider] = (proc, f)
            proc, _ = self.workers[provider]
            message = {
                "tool": tool,
                "params": params,
                "asset": ctx.asset.public_dict(),
                "run_dir": ctx.run_dir,
                "results": [r.to_dict() for r in ctx.results.values()],
                "action_id": action_id,
                "provider": provider,
                "config": {
                    "tools": {tool: self.config["tools"][tool]},
                    "tool_plugins": self.config.get("tool_plugins", []),
                },
            }
            data = (json.dumps(message, ensure_ascii=False) + "\n").encode()
            try:
                result = _exchange(proc, data, provider, self.config.get("worker_timeout_s", 240))
            except Exception:
                # Never let a late or incomplete reply become the next action's result.
                self._close_worker(*self.workers.pop(provider))
                raise
            if "error" in result:
                raise RuntimeError(result["error"])
            return ToolResult(**result["result"])

    @staticmethod
    def _close_worker(proc, log):
        try:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
        finally:
            proc.stdin.close()
            proc.stdout.close()
            log.close()

    def close(self):
        for proc, log in self.workers.values():
            self._close_worker(proc, log)
        self.workers.clear()


class IsolatedTool(Tool):
    def __init__(self, inner, manager, provider):
        self.inner, self.manager, self.provider = inner, manager, provider
        for k in (
            "name",
            "version",
            "provenance",
            "is_closing",
            "module",
            "output_kind",
            "scheduler_visible",
            "description",
            "preconditions",
            "limits",
        ):
            setattr(self, k, getattr(inner, k))

    def params_schema(self):
        return self.inner.params_schema()

    def validate_params(self, p, c):
        return self.inner.validate_params(p, c)

    def estimate_work(self, p, c):
        return self.inner.estimate_work(p, c)

    def apply(self, p, c, action_id):
        return self.manager.execute(self.provider, self.name, p, c, action_id)
