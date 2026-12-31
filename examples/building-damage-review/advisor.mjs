// Selection changes visibility only. Search remains available for missing tools.
const service = {
  seg: "perception", ras: "analysis", vec: "analysis",
  calc: "calculate", logi: "calculate", poi: "poi",
};

export function shortlist({ question, modality, poi }) {
  const q = question.toLowerCase();
  const tools = new Set();
  const add = (...names) => names.forEach(name => tools.add(name));
  add(modality === "sar" ? "seg.building_damage_opt_sar" : "seg.building_damage");
  if (poi) {
    add("poi.search_by_name", "poi.to_vector", "vec.filter_by_attribute", "vec.filter_by_distance",
      "poi.world_to_pixel", "ras.sample_points");
    if (/route|accessible|path|路线|路径|通行|可达/.test(q)) {
      add("vec.road_centerline_extraction", "vec.build_graph", "vec.graph_shortest_path");
    }
  }
  if (!poi || /road|道路|清障|洪水|flood/.test(q)) {
    add("ras.vectorize");
    if (modality !== "sar" && /road|debris|道路|清障|堵塞|路段/.test(q)) add("seg.road_damage");
    if (/nearest|最近/.test(q)) add("vec.nearest", "vec.road_centerline_extraction");
    if (/truck|volume|debris height|清障|车次|卡车|体积/.test(q)) add("calc.volume", "logi.truck_trips");
    if (/within|buffer|near |surrounding|zone|附近|周围|缓冲|范围|以内|米内|相交/.test(q)) {
      add("vec.buffer", "vec.intersect");
    }
    if (/flood|洪水|淹没/.test(q)) add("seg.flood", "vec.filter_by_area", "vec.intersect");
    if (/lava|熔岩/.test(q)) add("seg.lava", "vec.buffer", "vec.intersect");
  }
  return [...tools].map(name => "mcp__dora_" + service[name.split(".")[0]] + "__" + name.replaceAll(".", "_"));
}

export function registerAdvisor(pi) {
  pi.registerTool({
    name: "review_select", label: "救援分析工具预选", executionMode: "sequential",
    description: "Use first for multi-step building rescue analysis only. Pass the original question. Adds DORA tools without executing them. Use tool_search only for missing tools. For unrelated tasks use normal discovery.",
    reachesTools: () => "all",
    parameters: {
      type: "object", required: ["question", "modality", "poi"], additionalProperties: false,
      properties: {
        question: { type: "string", minLength: 1 },
        modality: { type: "string", enum: ["optical", "sar"],
          description: "Copy post_image.modality from the input. Optical pre + SAR post requires sar. Never use the pre-image modality here." },
        poi: { type: "boolean", description: "A POI input is available" },
      },
    },
    async execute(_id, args) {
      const names = shortlist(args);
      const active = new Set(pi.getActiveTools());
      const allowed = new Set(pi.getAllTools()
        .filter(t => t.exposure === "deferred" || active.has(t.name)).map(t => t.name));
      const added = names.filter(n => allowed.has(n) && !active.has(n));
      if (added.length) pi.setActiveTools([...active, ...added]);
      const details = { added, unavailable: names.filter(n => !allowed.has(n)), fallback: "tool_search",
        check: "核对灾后模态。光学灾前 + SAR 灾后只用 seg.building_damage_opt_sar，双光学才用 seg.building_damage。" };
      if (args.poi) details.facilities =
        "先对建筑毁伤掩膜一次批量采样。仅建筑类别 1 可列为完好。道路掩膜和吸附状态只表示通行条件，不能判定设施完好。";
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  });
}
