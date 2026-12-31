"""Policy shared by the seven FastMCP domains and nested tool.loop calls."""

from functools import wraps
from inspect import signature
import os
from pathlib import Path
from typing import get_type_hints

from .paths import WORK_DIR, INPUT_DIR

# Files created by any of these actions stay in the gateway's private work tree.
_READ = frozenset(
    """
tool.reduce tool.chart_data ras.count_pixels ras.sample_point ras.sample_points
ras.stats ras.area ras.grid_windows vec.max_polygon vec.centroid vec.pixel_to_world
vec.point_in_polygon vec.graph_shortest_path poi.group_by
poi.filter_by_damage poi.filter_by_intact poi.filter_by_attribute poi.damage_population_exposure vec.connected_components
report.extract_evidence review.probe_global_shift review.probe_cloud_occlusion
review.check_box_alignment
""".split()
)
_LOOP = {}


def local_path(value, *, output=False):
    if not isinstance(value, str) or not value.strip() or "://" in value:
        raise ValueError("Expected a local server path")
    base = WORK_DIR if output else INPUT_DIR
    candidate = Path(value)
    if not candidate.is_absolute():
        candidate = base / candidate
    path = candidate.resolve()
    if output:
        if (
            not path.is_relative_to(WORK_DIR)
            or path == WORK_DIR
            or path.parts[len(WORK_DIR.parts)]
            in {"uploads", "scenes", "registered", "inputs"}
        ):
            raise ValueError(
                "Outputs must stay under the work directory outside uploads and scenes"
            )
    elif (
        not (path.is_relative_to(INPUT_DIR) or path.is_relative_to(WORK_DIR))
        or not path.is_file()
    ):
        raise ValueError("Input must be a file in the input or work directory")
    return str(path)


def _paths(value):
    if isinstance(value, list):
        return [_paths(x) for x in value]
    if isinstance(value, dict):
        return {k: _paths(x) for k, x in value.items()}
    return local_path(value)


def nested_tool(name):
    # Do not expose Python module globals to the loop dispatcher.
    return _LOOP.get(name.removeprefix("functions."))


def expose(server, *, name, **options):
    """Register annotations and validate bound arguments after MCP coercion."""
    read = name in _READ or name.startswith(("calc.", "logi."))
    annotations = {"readOnlyHint": read, "destructiveHint": not read}

    def decorate(fn):
        sig = signature(fn)

        @wraps(fn)
        def guarded(*args, **kwargs):
            bound = sig.bind(*args, **kwargs)
            for key, value in bound.arguments.items():
                if value is None:
                    continue
                if key in ("output_dir", "out_path", "output_path"):
                    bound.arguments[key] = local_path(value, output=True)
                elif key.endswith(("_path", "_paths", "_path_list")):
                    bound.arguments[key] = _paths(value)
            if name == "model.summarize" and os.getenv("DORA_ALLOW_SUMMARY") != "1":
                raise ValueError(
                    "Set DORA_ALLOW_SUMMARY=1 to enable the summary provider"
                )
            return fn(*bound.args, **bound.kwargs)

        # FastMCP evaluates annotations from the wrapper's module.
        guarded.__annotations__ = get_type_hints(fn, include_extras=True)
        if name != "tool.loop" and fn.__module__ in {
            "dora.tools.analysis",
            "dora.tools.calculate",
            "dora.tools.perception",
        }:
            _LOOP[name] = _LOOP[name.replace(".", "_")] = guarded
        return server.tool(name=name, annotations=annotations, **options)(guarded)

    return decorate
