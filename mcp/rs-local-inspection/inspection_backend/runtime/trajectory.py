"""轨迹落盘：JSONL，逐步记录决策、校验、结果、费用与证据变化。"""

from __future__ import annotations

import json
import os
from typing import Any


class TrajectoryWriter:
    def __init__(self, path: str, mode: str = "w"):
        # mode="w"（默认）：每个 Executor 运行独占一份轨迹；"a" 仅用于同一 episode 的恢复续写
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        self.path = path
        self._f = open(path, mode, encoding="utf-8")

    def write(self, obj: Any) -> None:
        self._f.write(json.dumps(obj, ensure_ascii=False, default=str) + "\n")
        self._f.flush()

    def close(self) -> None:
        try:
            self._f.close()
        except Exception:
            pass


def read_trajectory(path: str):
    out = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                out.append(json.loads(line))
    return out
