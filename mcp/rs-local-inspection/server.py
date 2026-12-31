"""Pi-compatible stdio server for the local inspection service."""

import asyncio
import json
import os

from mcp import types
from mcp.server.lowlevel import Server
from mcp.server.stdio import stdio_server
from runtime import (
    HERE,
    WEIGHTS,
    Backend,
    check_session,
    checked_image,
    clean_environment,
    read_json,
    verify,
)

NAME = "rs-local-inspection"
READ_ONLY = {"rs_algorithm_catalog", "rs_inspection_result", "rs_inspection_status"}
TOOL_NAMES = frozenset(item["name"] for item in read_json("tools.json"))
ANSWER_FORMATS = {
    "single_object_box": (
        '单目标用 answer={"type":"box","bbox":[x0,y0,x1,y1]}，字段为 bbox。'
        "原图整数像素，左上向下取整，右下向上取整，左闭右开。evidence_refs 引用检测动作编号。"
    ),
    "region_detection": (
        '区域检测用 answer={"type":"boxes","shape":"OBB","candidate_ids":[选定的候选ID]}，'
        "水平框改用 HBB。evidence_refs 只引用原始检测动作编号。零检出时省略 candidate_ids，不传空列表。"
    ),
    "counting": (
        '计数用 answer={"type":"count","count":N}，N 取 rs_merge_count 的 total_count，'
        "evidence_refs 引用合并动作编号。"
    ),
}
FRAME = {
    "frame": "pixel",
    "unit": "px",
    "origin": "top_left",
    "axes": "x_right_y_down",
    "bbox": "[x0,y0,x1,y1)",
    "reference": "detection_sets use local image pixels and transform; submitted boxes use source pixels",
}


def definitions():
    for item in read_json("tools.json"):
        read = item["name"] in READ_ONLY
        yield types.Tool(
            **item,
            annotations=types.ToolAnnotations(
                readOnlyHint=read, destructiveHint=not read, openWorldHint=False
            ),
        )


def response(data, error=False):
    original = data
    text = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    if len(text.encode()) > 18_000:
        data = {
            "summary": "回执过长，请用 rs_inspection_result 按动作编号分页读取",
            **{
                k: data[k]
                for k in (
                    "session_id",
                    "action_id",
                    "coordinates",
                    "receipt",
                    "status",
                    "validation_id",
                    "valid",
                    "submission_hint",
                )
                if k in data
            },
        }
        if "event" in original:
            event = original["event"]
            data["event"] = {k: event[k] for k in ("action_id", "kind", "status") if k in event}
            # Keep counts available even when the list of geometries is paged out.
            structured = (event.get("result") or {}).get("structured") or {}
            counts = {
                k: structured[k]
                for k in ("total_count", "n_detections", "raw_detection_count", "n_merged_away")
                if type(structured.get(k)) is int
            }
            if counts:
                data["event"]["result"] = {"structured": counts}
        text = json.dumps(data, ensure_ascii=False)
    return types.CallToolResult(
        content=[types.TextContent(type="text", text=text)], structuredContent=data, isError=error
    )


def review_omissions(path, answer):
    """Show supporting evidence to the agent without overriding its decision."""
    if not isinstance(answer, dict) or answer.get("type") != "boxes":
        return {}
    included = set(answer.get("candidate_ids") or [])
    omitted = {}
    for entry in sorted(path.glob("a[0-9]*.result.json")):
        if entry.is_symlink() or not entry.is_file():
            continue
        receipt = json.loads(entry.read_bytes())
        if receipt.get("tool_name") != "ship_obb_detector":
            continue
        info = receipt.get("structured", {}).get("inference", {})
        for cid, v in info.get("hull_evidence", {}).items():
            if cid not in included and (
                v.get("full_support", 0) >= 2
                or v.get("bank_context")
                or v.get("method") in {"view_consensus", "joined_hull"}
            ):
                omitted[cid] = v
    if not omitted:
        return {}
    return {
        "count": len(omitted),
        "examples": dict(list(omitted.items())[:8]),
        "note": "复核未采用的证据，排除重复或非船体。船舶可能停放在陆上。没有水面、邻近屋顶或低分本身不能排除船体。若改变选择需重新预校验。",
    }


def invoke(backend, name, arguments):
    if name not in TOOL_NAMES:
        raise ValueError(f"未知工具: {name}")
    if name == "rs_algorithm_catalog":
        return response(
            {
                "tools": [{"name": t.name, "description": t.description[:125]} for t in definitions()],
                "weights": {k: (backend.weights / v).exists() for k, v in WEIGHTS.items()},
                "backend_present": (HERE / "inspection_backend/mcp_runtime/service.py").is_file(),
                "vision_configured": bool(backend.vision),
                "note": "文件存在性仅供部署检查，推理时按 SHA-256 校验。",
            }
        )
    params = dict(arguments or {})
    # A dispatcher may attach the same optional rationale to every call.
    # Keep the business fields authoritative and never forward extra keys.
    if name in {
        "rs_inspection_start",
        "rs_inspection_status",
        "rs_inspection_result",
        "rs_inspection_finish",
    }:
        reason = params.pop("reason", None)
        if reason and name == "rs_inspection_start":
            params.setdefault("question", reason)
        if reason and name == "rs_inspection_finish":
            params.setdefault("explanation", reason)
    if name == "rs_inspection_start":
        params["image_path"] = checked_image(backend.inputs, params["image_path"])
        service = backend.load()
        result = service.start(**params)
        sid = result["session_id"]
    else:
        sid = params.pop("session_id")
        session = check_session(backend.sessions, sid, params.get("action_id"))
        if name == "rs_vlm_observe" and not backend.vision:
            raise ValueError("请先配置本机视觉服务 RSPI_INSPECTION_VISION_URL")
        verify(backend.weights, name)
        service = backend.load()
        if name == "rs_inspection_status":
            result = service.status(sid)
        elif name == "rs_inspection_result":
            result = service.result_page(sid, **params)
        elif name == "rs_inspection_validate_answer":
            result = service.validate_answer(sid, **params)
            if result.get("valid"):
                review = review_omissions(session, params["answer"])
                if review:
                    result["candidate_review"] = review
        elif name == "rs_inspection_finish":
            result = service.finish(sid, **params)
        else:
            reason = params.pop("reason", "局部精查")
            result = service.call(sid, name[3:], params, reason)
    from inspection_backend.mcp_runtime.compact import compact_response

    event = result.get("event", {})
    error = event.get("kind") == "rejected" or event.get("status") in ("error", "unsupported")
    data = dict(compact_response(name, result))
    task = (result.get("observation") or {}).get("task") or {}
    answer_format = ANSWER_FORMATS.get(task.get("task_type"))
    if answer_format and not data.get("closed") and (
        name in {"rs_inspection_start", "rs_inspection_status"}
        or (event.get("status") == "success" and (
            name.endswith("_detector") or name.startswith("rs_spatial_")
            or name in {"rs_merge_count", "rs_vlm_observe"}
        ))
    ):
        data["submission_hint"] = (
            "证据充分时先调用 rs_inspection_validate_answer，校验通过后调用 rs_inspection_finish。"
            "收到 completed 才算提交。工作台报告不能替代提交，回执路径与动作编号不能作为报告资产 ID。"
            + answer_format
        )
    if name == "rs_inspection_validate_answer":
        if result.get("validation_id"):
            data["next"] = "仅传 session_id 与 validation_id 调用 rs_inspection_finish。"
        elif not result.get("valid"):
            error = True
    if name == "rs_inspection_finish" and result.get("status") == "validation_required":
        error = True
    if name == "rs_ship_obb_detector":
        data["review_note"] = (
            "任务若为全部船舶，陆上停放的小艇也可能属于目标。"
            "请用无标注原图、船首轮廓和多视角定位区分车、船与固定设施。"
            "单凭不在水中、靠近房屋、缩略图看不清不能判定误报。"
        )
    data.update(session_id=sid, coordinates=FRAME, receipt=str(backend.sessions / sid))
    return response(data, error)


async def serve():
    backend = Backend(os.environ)
    env = clean_environment(os.environ)
    os.environ.clear()
    os.environ.update(env)
    if os.name == "nt":
        # Initialize native NumPy on the main thread before the stdio reader
        # blocks on stdin. Delayed initialization inside to_thread can hang.
        import numpy  # noqa: F401

    server = Server(NAME)
    lock = asyncio.Lock()

    @server.list_tools()
    async def list_tools():
        return list(definitions())

    @server.call_tool()
    async def call_tool(name, arguments):
        async with lock:
            try:
                return await asyncio.to_thread(invoke, backend, name, arguments)
            except Exception as exc:
                return response({"error": type(exc).__name__, "message": str(exc)[:600]}, True)

    try:
        async with stdio_server() as (reader, writer):
            await server.run(reader, writer, server.create_initialization_options())
    finally:
        backend.close()


if __name__ == "__main__":
    asyncio.run(serve())
