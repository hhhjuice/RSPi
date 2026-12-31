// Opt-in RSPi extension. No network client, secrets or model runtimes here.
const prefix = "mcp__dora_review__review_probe_";
const unit = x => Number.isFinite(x) && x >= 0 && x <= 1;
const path = { type: "string", minLength: 1 };
const box = { type: "array", items: { type: "integer", minimum: 0 }, minItems: 4, maxItems: 4 };
const parameters = {
  type: "object", required: ["pre_image_path", "post_image_path"], additionalProperties: false,
  properties: {
    pre_image_path: path, post_image_path: path,
    boxes: { type: "object", additionalProperties: box },
    max_shift: { type: "integer", minimum: 1, maximum: 256 }
  }
};

// The gateway resolves relative inputs against its own input directory.
function matchesInput(actual, requested) {
  if (typeof actual !== "string") return false;
  const path = actual.replaceAll("\\", "/");
  const input = requested.replaceAll("\\", "/").replace(/^\.\//, "");
  if (path === input) return true;
  return /^(?:[A-Za-z]:)?\//.test(path) && !/^(?:[A-Za-z]:|\/)/.test(input)
    && !input.split("/").includes("..") && path.endsWith("/" + input);
}

async function probe(ctx, signal, name, args) {
  if (!ctx.tools.some(x => x.name === prefix + name))
    throw Error("Missing " + prefix + name + " in " + ctx.tools.filter(x => x.name.includes("probe")).map(x => x.name).join(","));
  const out = await ctx.executeTool(prefix + name, args, { signal });
  if (out.isError) throw Error("Probe failed or blocked: " + name);
  const data = out.result ?? out;
  let payload = data.structuredContent?.structuredContent ?? data.structuredContent ?? data.content?.find(x => x.type === "text")?.text;
  if (typeof payload === "string") payload = JSON.parse(payload);
  if (!payload || payload.stub || payload.is_stub || payload.error ||
      payload.tool !== "review.probe_" + name ||
      !matchesInput(payload.pre_image_path, args.pre_image_path) || !matchesInput(payload.post_image_path, args.post_image_path))
    throw Error("Mismatched probe result: " + name);
  return payload;
}

export async function preflight(ctx, signal, input) {
  const { boxes = {}, max_shift = 16, ...pair } = input;
  for (const [id, b] of Object.entries(boxes)) {
    if (!id.trim() || b.length !== 4 || !b.every(n => Number.isInteger(n) && n >= 0) ||
        b[2] <= b[0] || b[3] <= b[1]) throw Error("Invalid building box");
  }
  const s = await probe(ctx, signal, "global_shift", { ...pair, max_shift });
  const c = await probe(ctx, signal, "cloud_occlusion", { ...pair, boxes });
  if (s.pre_image_path !== c.pre_image_path || s.post_image_path !== c.post_image_path) {
    throw Error("Probes refer to different source images");
  }
  const scores = c.building_scores;
  if (![s.dx, s.dy].every(x => Number.isInteger(x) && Math.abs(x) <= max_shift) ||
      !unit(s.confidence) || !Number.isFinite(s.peak_snr) || !unit(c.scene_score) ||
      !scores || Object.keys(scores).length !== Object.keys(boxes).length ||
      Object.keys(boxes).some(k => !Object.hasOwn(scores,k) || !unit(scores[k])))
    throw Error("Incomplete or invalid quality evidence");
  // These thresholds flag possible quality issues, not verified damage grades.
  const suspected = Object.keys(scores).filter(k => scores[k] >= 0.3).sort();
  return {
    shift: { dx: s.dx, dy: s.dy, confidence: s.confidence, peak_snr: s.peak_snr },
    alignment: s.confidence < 0.55 ? "unconfirmed" :
      Math.hypot(s.dx, s.dy) >= 3 ? "shift_suspected" : "no_large_shift_detected",
    cloud_fraction: c.scene_score, cloud_flag: c.scene_score >= 0.08,
    boxes_checked: Object.keys(scores).length, suspect_ids: suspected,
    footprint_alignment: "not_tested", automatic_correction_applied: false
  };
}

export default function register(pi) {
  pi.registerTool({
    name: "review_preflight", label: "建筑复核影像检查", executionMode: "sequential",
    description: "Check two remote RGB images for cloud and global shift. Pass paired MCP paths and optional pixel boxes keyed by stable building ID. Unconfirmed alignment cannot authorize automatic correction. Does not grade buildings.",
    parameters, reachesTools: () => [prefix + "global_shift", prefix + "cloud_occlusion"],
    async execute(_id, args, signal, _update, ctx) {
      const result = await preflight(ctx, signal, args);
      return { content: [{type: "text", text: JSON.stringify(result)}], details: result };
    }
  });
}
