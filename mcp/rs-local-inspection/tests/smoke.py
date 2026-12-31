"""Test the local inspection service with an RGB image containing visible ships."""
import argparse
import asyncio
import json
import os
from pathlib import Path
import sys

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

ROOT = Path(__file__).resolve().parents[1]


async def run(image, roi, full):
    env = {k:v for k,v in os.environ.items() if k.startswith("RSPI_INSPECTION_") or
           k in ("RSPI_MCP_WEIGHTS_DIR","LD_LIBRARY_PATH")}
    proc = StdioServerParameters(command=sys.executable,args=["-B",str(ROOT/"server.py")],env=env)
    async with stdio_client(proc) as (reader,writer):
        async with ClientSession(reader,writer) as client:
            await client.initialize()
            tools = {t.name for t in (await client.list_tools()).tools}
            calls = {}
            sid = None

            async def call(tool, **params):
                name = "rs_"+tool
                if sid:
                    params["session_id"] = sid
                reply = await client.call_tool(name,params)
                result = reply.structuredContent or {}
                event = result.get("event",{})
                ok = (not reply.isError and event.get("kind") != "rejected" and
                      event.get("status","success") == "success")
                calls[name] = {"ok":ok,"action":event.get("action_id"),
                               "size":len(reply.content[0].text.encode())}
                if not ok:
                    calls[name]["error"] = str(result.get("message") or event.get("message") or
                                               reply.content[0].text)[:450]
                return result

            async def action(tool,**params):
                result = await call(tool,**params)
                return result.get("event",{}).get("action_id")

            await call("algorithm_catalog")
            data = await call("inspection_start",image_path=image,region=roi,task_type="region_detection",
                              label="ship",question="船舶旋转框工具链连通性检查")
            sid = data.get("session_id")
            if not sid:
                return {"calls":calls,"passed":False}
            await call("inspection_status")
            crop = await action("roi_crop",roi=roi)
            det = await action("ship_obb_detector",input_action_id=crop,conf=.15,refine_hulls=True,
                               stable_grid=True,recover_weak=True,zoom_review=True,max_detections=100)
            if not det:
                return {"calls":calls,"passed":False}
            page = await call("inspection_result",action_id=det,section="detections",limit=20)
            ids = [f"{det}:d{i}" for i in range(page.get("total",0))]
            if not ids:
                return {"calls":calls,"passed":False,"reason":"测试窗口未检出船体，无法继续验证引用"}
            if full:
                await action("overview",roi=roi,max_side=512)
                split = await action("image_slicing",roi=roi,tile_size=320,overlap_ratio=.2)
                tile = await action("select_tile",input_action_id=split,index=0)
                await action("remoteclip_roi_ranker",input_action_ids=[crop,tile],query="ship")
                await action("airplane_detector",input_action_id=crop)
                await action("rd_dota_obb_detector",input_action_id=crop)
                second = await action("grounding_dino_detector",input_action_id=crop,prompt="ship.",
                                      tile=0,box_threshold=.15,text_threshold=.15)
                await action("sam2_segmenter",input_action_id=crop,candidate_id=ids[0])
                await action("candidate_overlay",input_action_id=det)
                if env.get("RSPI_INSPECTION_VISION_URL"):
                    await action("vlm_observe",input_action_id=crop,question="Describe any vessels and docks.")
                await action("spatial_filter",input_action_id=det,roi=roi)
                await action("spatial_sort",input_action_id=det,direction="left_to_right")
                await action("spatial_group",input_action_id=det,axis="rows",gap_px=12)
                await action("spatial_subset",input_action_id=det,candidate_ids=[ids[0]])
                await action("spatial_object_select",input_action_ids=[det],criterion="leftmost")
                await action("uncertainty_roi_ranker",input_action_ids=[det])
                await action("merge_count",input_action_ids=[det])
                await action("detection_consensus",anchor_id=ids[0],detection_action_ids=[det,second])
                await action("detection_fusion",input_action_ids=[det],method="wbf")
            check = await call("inspection_validate_answer",answer={"type":"boxes","shape":"OBB",
                               "candidate_ids":ids},evidence_refs=[det])
            end = await call("inspection_finish",validation_id=check.get("validation_id"))
            if not env.get("RSPI_INSPECTION_VISION_URL"):
                tools.discard("rs_vlm_observe")
            ok = (all(v["ok"] and v["size"] < 20000 for v in calls.values()) and check.get("valid")
                  and end.get("status")=="completed" and (not full or tools == set(calls)))
            return dict(calls=calls,passed=bool(ok),session=sid,receipt=end.get("receipt"),
                        frame=end.get("coordinates"),payload=end.get("answer",{}).get("payload"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("image")
    parser.add_argument("roi",nargs=4,type=int)
    parser.add_argument("--full",action="store_true")
    args = parser.parse_args()
    result = asyncio.run(run(args.image,args.roi,args.full))
    print(json.dumps(result,ensure_ascii=False))
    sys.exit(0 if result["passed"] else 1)
