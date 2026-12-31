import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";

export const scenePattern = "^[A-Za-z0-9_-]{1,80}$";
const identifier = new RegExp(scenePattern);
const hash = /^[0-9a-f]{64}$/;
const integer = (v, low, high) => Number.isInteger(v) && v >= low && v <= high;

function requireValid(condition, message) {
  if (!condition) throw new Error(message);
}

export function checkSummary(meta, input) {
  requireValid(meta.scene_id === input.scene_id && identifier.test(meta.scene_id)
    && /^[a-f0-9]{32}$/.test(meta.token) && meta.percent === input.percent
    && integer(meta.count, 1, 5000) && Array.isArray(meta.images) && meta.images.length === 2
    && meta.images.every(x => hash.test(x)) && hash.test(meta.footprints) && hash.test(meta.model),
    "场景、输入或复核票据不匹配");
  // Match the service's integer ceiling before applying the requested percentage.
  const full = Math.floor((15 * Math.max(100, meta.count) + 99) / 100);
  requireValid(meta.budget === Math.max(1, Math.floor(full * input.percent / 100)), "场景预算不符");
}

export function fitPlan(p, budget) {
  const weights = p.queue_weights;
  requireValid(["balanced", "destroyed", "priority"].includes(p.target_focus)
    && integer(p.max_context_jobs, 0, 100)
    && p.reason.trim() && Object.keys(weights).sort().join(",") === "destroyed,priority,uncertainty"
    && Object.values(weights).every(x => Number.isFinite(x) && x >= 0 && x <= 5), "无效的复核计划");
  const road = p.target_focus === "priority" && budget > 4 ? 4 : 0;
  return {
    target_focus: p.target_focus,
    max_context_jobs: Math.min(p.max_context_jobs, budget - road),
    queue_weights: weights,
    reason: p.reason,
  };
}

export async function fetchBundle(manifest, getPage) {
  requireValid(integer(manifest.pages, 1, 1024) && integer(manifest.bytes, 1, 12288000)
    && hash.test(manifest.sha256), "无效的证据清单");
  const chunks = [];
  for (let i = 0; i < manifest.pages; i++) {
    const part = await getPage(i);
    requireValid(part.index === i && part.token === manifest.token && typeof part.data === "string"
      && part.data.length <= 16000, "证据分片不匹配");
    chunks.push(Buffer.from(part.data, "base64"));
  }
  const bytes = Buffer.concat(chunks);
  requireValid(bytes.length === manifest.bytes && createHash("sha256").update(bytes).digest("hex") === manifest.sha256,
    "证据长度或摘要错误");
  return JSON.parse(inflateSync(bytes, { maxOutputLength: 64_000_000 }).toString("utf8"));
}

function checkActions(data, plan, ids) {
  const road = plan.target_focus === "priority" && data.budget > 4 ? 4 : 0;
  requireValid(data.plan.road_cost === road && data.plan.target_focus === plan.target_focus
    && data.plan.max_context_jobs === plan.max_context_jobs
    && Object.keys(plan.queue_weights).every(k => data.plan.queue_weights[k] === plan.queue_weights[k]),
    "服务端计划与提交参数不符");
  const jobs = new Set(), windows = new Set();
  let spent = road, count = 0;
  for (const a of data.actions) {
    requireValid(typeof a?.id === "string" && identifier.test(a.id) && !jobs.has(a.id), "动作编号重复或无效");
    if (a.method === "context") {
      const [x, y, r, b] = a.box;
      const key = a.box.join(",");
      requireValid(ids.has(a.requested_id) && !windows.has(key) && a.box.length === 4
        && a.box.every(n => integer(n, 0, 1024)) && x < r && y < b
        && a.cost === Math.ceil((r - x) / 518) * Math.ceil((b - y) / 518), "局部检查窗口或成本错误");
      windows.add(key);
      count++;
    } else {
      throw new Error("非计划动作");
    }
    jobs.add(a.id);
    spent += a.cost;
  }
  requireValid(count <= plan.max_context_jobs && spent === data.spent && spent <= data.budget, "预算不符");
  return jobs;
}

export function verify(meta, plan, data) {
  const s = data?.summary;
  requireValid(data?.mode === "combined" && s && typeof s === "object" && s.token === meta.token
    && s.scene_id === meta.scene_id && s.model === meta.model && s.footprints === meta.footprints
    && Array.isArray(s.images) && s.images.length === meta.images.length
    && s.images.every((x, i) => x === meta.images[i])
    && Array.isArray(data.rows) && data.rows.length === meta.count && data.budget === meta.budget,
    "复核证据来自不同输入");
  requireValid(s.quality && typeof s.quality === "object" && !Array.isArray(s.quality), "复核证据缺少质量摘要");
  const ids = new Set(data.rows.map(r => r.id));
  requireValid(ids.size === meta.count && [...ids].every(id => typeof id === "string" && identifier.test(id)),
    "建筑编号重复或无效");
  const jobs = checkActions(data, plan, ids);
  const locked = new Set([...data.blocked, ...data.frozen]);
  requireValid([...locked].every(id => ids.has(id)), "未知建筑被标记为冻结");
  const visionMap = data.vision ?? {};
  requireValid(visionMap && typeof visionMap === "object" && !Array.isArray(visionMap), "遮挡说明不能用于直接改判");
  const vision = Object.entries(visionMap);
  requireValid(vision.length <= 3 && vision.every(([id, result]) => data.frozen.includes(id)
    && result && typeof result === "object" && !Array.isArray(result)
    && !("grade" in result) && !("confidence" in result)), "遮挡说明不能用于直接改判");
  const pending = new Set([...locked, ...data.queue]);
  for (const r of data.rows) {
    requireValid(integer(r.initial, 1, 3) && integer(r.final, 1, 3)
      && (r.initial !== 3 || r.final === 3) && (!locked.has(r.id) || r.initial === r.final)
      && Number.isFinite(r.risk) && Number.isFinite(r.destroyed)
      && data.geometry && typeof data.geometry === "object" && Object.hasOwn(data.geometry, r.id)
      && ["Polygon", "MultiPolygon"].includes(data.geometry[r.id]?.type), "建筑判级或轮廓无效");
    requireValid(Array.isArray(r.evidence) && r.evidence.every(e => e && typeof e === "object"
      && (jobs.has(e.id) || (e.id === "vlm" && Object.hasOwn(visionMap, r.id)))
      && !(e.targeted === false && !(Number.isFinite(e.edge_margin_px) && e.edge_margin_px >= 32))),
      "存在无法追溯的证据");
    if (r.hold || r.vision_hold) pending.add(r.id);
  }
  const w = plan.queue_weights;
  const score = r => r.risk * w.uncertainty + r.destroyed * w.destroyed + Number(r.priority) * w.priority;
  const ranked = [...data.rows].sort((a, b) =>
    Number(b.hold) - Number(a.hold) || score(b) - score(a) || (a.id < b.id ? -1 : 1));
  const expected = [...new Set([...locked, ...ranked.map(r => r.id)])].slice(0, Math.floor(ids.size / 10));
  requireValid(data.queue.length === expected.length && expected.every((id, i) => data.queue[i] === id),
    "送审名单与预算或排序不符");
  return { pending, destroyed: data.rows.filter(r => r.final === 3 && !pending.has(r.id)).length };
}

// Legacy review endpoints can submit a complete evidence bundle without a spatial export.
export function spatialInputs(sp, sceneId, totals, uploadRoot) {
  if (sp == null) return { spatial: null, warning: "服务未返回空间结果，只能归档逐栋复核。" };
  const scale = sp.pixel_size_m;
  requireValid(sp.scene_id === sceneId && sp.pending_count === totals.pending.size
    && sp.destroyed_count === totals.destroyed && (scale === null || (Number.isFinite(scale) && scale > 0)),
    "空间结果与本次复核不一致");
  const spatial = { scene_id: sceneId, pixel_size_m: scale, pending_count: sp.pending_count,
    destroyed_count: sp.destroyed_count, shift_corrected: sp.shift_corrected === true };
  const alias = "/work/jobs/uploads/";
  for (const name of ["pre_image_path", "post_image_path", "reviewed_vector_path", "destroyed_vector_path"]) {
    const path = sp[name];
    if (name === "destroyed_vector_path" && (!scale || !totals.destroyed)) {
      requireValid(path == null, "缺少比例尺或有效目标却提供了米制分析输入");
      spatial[name] = null;
      continue;
    }
    const suffix = name.endsWith("image_path") ? ".png" : ".geojson";
    requireValid(typeof path === "string" && /^(?:[A-Za-z]:)?\/(?!\/)/.test(path) && path.toLowerCase().endsWith(suffix)
      && !path.includes("..") && !/[\\\x00-\x1f?#]/.test(path), "空间结果路径无效");
    if (path.startsWith(alias)) {
      if (!uploadRoot) return { spatial: null, warning: "服务返回临时路径别名，未配置服务端映射，不能继续空间分析。" };
      spatial[name] = uploadRoot.replace(/\/+$/, "") + "/" + path.slice(alias.length);
    } else spatial[name] = path;
  }
  return { spatial, warning: null };
}
