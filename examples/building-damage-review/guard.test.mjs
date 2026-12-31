import test from "node:test";
import assert from "node:assert/strict";
import { registerGuard, repeated } from "./guard.mjs";
import { shortlist } from "./advisor.mjs";

const toolName = "mcp__dora_perception__seg_building_damage";
function setup() {
  const h = {};
  let clock = 0;
  const guard = registerGuard({on: (k, v) => { h[k] = v; }}, () => clock);
  h.agent_start();
  const step = (args, name = toolName, tokens = 10, content = "ok") => {
    const message = { role: "assistant", content: [{type:"toolCall", name, arguments:args, id:"id"}], usage:{totalTokens:tokens} };
    h.turn_end({message, toolResults:[{toolCallId:"id", isError:false, content:[{type:"text",text:content}]}]});
  };
  return { h, guard, step, tick: t => { clock += t; }, hint: () => h.context({messages:[]})?.messages.at(-1).content[0].text };
}

test("detect cycles of length one, two, and three only after three full repetitions", () => {
  for (const s of ["x","ab","abc"]) {
    assert.equal(repeated([...s.repeat(3)]), true);
    assert.equal(repeated([...s.repeat(3).slice(1)]), false);
  }
  assert.equal(repeated([..."abcabdabc"]),false);
});

test("canonical parameters but distinct point order", () => {
  const {step,hint}=setup();
  step({x:[2,1],y:4});
  step({y:4,x:[1,2]});
  step({x:[2,1],y:4});
  assert.equal(hint(), undefined);
  step({y:4,x:[2,1]});
  assert.match(hint(), /三次/);
});

test("one stuck remote call with changing side calls", () => {
  const {step,hint}=setup();
  for (let i=0;i<3;i++) { step({i},"asset_list"); step({id:1}); }
  assert.match(hint(), /三次/);
});

test("native non-DORA workflow stays unchanged", () => {
  const {step,hint,tick}=setup();
  tick(300000);
  for (let i=0;i<30;i++) step({}, "geo_view", 50000);
  assert.equal(hint(),undefined);
});

test("road-only work never inherits a building stop, including across requests", () => {
  const { h, step, hint, tick } = setup();
  step({}, "review_prepare", 300000);
  assert.ok(hint());
  h.agent_end();
  h.agent_start();
  tick(200000);
  for (const name of ["mcp__dora_perception__seg_road_damage", "mcp__dora_analysis__vec_length"]) {
    for (let i = 0; i < 30; i++) {
      assert.equal(h.tool_call({ toolName: name }), undefined);
      step({}, name, 50000);
    }
  }
  assert.equal(hint(), undefined);
  assert.equal(h.before_provider_request({ payload: { tools: [1] } }), undefined);
});

test("selection activates repetition limits for subsequent generic DORA calls", () => {
  const { step, hint } = setup();
  step({}, "review_select");
  for (let i = 0; i < 3; i++) step({}, "mcp__dora_analysis__ras_sample_points");
  assert.match(hint(), /三次/);
});

test("parallel call budget ignores nested execution and discovery", () => {
  const {h,hint}=setup();
  for(let i=0;i<24;i++) {
    assert.equal(h.tool_call({toolName, parentToolCallId:"nested"}),undefined);
    assert.equal(h.tool_call({toolName:"review_select"}),undefined);
    assert.equal(h.tool_call({toolName:"tool_search"}),undefined);
    assert.equal(h.tool_call({toolName}),undefined);
  }
  assert.equal(h.tool_call({toolName}).block,true);
  assert.match(hint(), /24/);
});

test("reaching 24 DORA calls triggers closing on turn_end without a 25th call", () => {
  const { h, step, hint } = setup();
  for (let i = 0; i < 24; i++) assert.equal(h.tool_call({ toolName }), undefined);
  step({ i: 0 }, toolName, 10, "ok");
  assert.match(hint(), /24/);
});

test("model usage, turn and elapsed time limits", () => {
  for(const kind of ["turn","tokens","elapsed"]) {
    const {step,hint,tick}=setup();
    for(let i=0;i<(kind==="turn"?24:1);i++)step({i},toolName,kind==="tokens"?300000:20);
    if(kind==="elapsed") tick(180000);
    assert.ok(hint());
  }
});

test("missing service requests a single tool-free response without modifying the next request", () => {
  const {h,hint,guard}=setup();
  const payload={tools:[{type:"function",function:{name:"x"}}],tool_choice:"auto",parallel_tool_calls:true,messages:[],model:"test"};
  h.tool_call({toolName:"review_prepare"});
  guard.missingEvidence();
  assert.match(hint(),/review.evidence/);
  assert.deepEqual(h.before_provider_request({payload}),{tools:payload.tools,tool_choice:"none",messages:[],model:"test"});
  assert.equal(payload.tool_choice,"auto");
  assert.equal(payload.parallel_tool_calls,true);
  assert.equal(h.tool_call({toolName}).terminate,true);
  h.agent_end();
  h.agent_start();
  assert.equal(hint(),undefined);
  assert.equal(h.before_provider_request({payload}),undefined);
  assert.equal(h.tool_call({toolName}),undefined);
});

test("closing disables tools across OpenAI, Anthropic, Google Gemini, and Bedrock without stripping tool history", () => {
  const { h, hint, guard } = setup();
  h.tool_call({ toolName: "review_prepare" });
  guard.missingEvidence();
  assert.ok(hint());

  // Anthropic Messages API: keep tools for tool_use/tool_result history, set tool_choice to { type: "none" }
  const anthropic = { model: "claude", messages: [], tools: [{ name: "a", input_schema: { type: "object" } }], tool_choice: { type: "auto" } };
  const anthropicOut = h.before_provider_request({ payload: anthropic }, { model: { api: "anthropic-messages" } });
  assert.deepEqual(anthropicOut, { model: "claude", messages: [], tools: anthropic.tools, tool_choice: { type: "none" } });
  assert.deepEqual(anthropic.tool_choice, { type: "auto" });

  // Google Gemini / Vertex: disable via nested config.toolConfig without mutating original config
  const gemini = { model: "gemini", contents: [], config: { tools: [{ functionDeclarations: [] }], toolConfig: { functionCallingConfig: { mode: "AUTO" } } } };
  const geminiOut = h.before_provider_request({ payload: gemini }, { model: { api: "google-generative-ai" } });
  assert.deepEqual(geminiOut.config.tools, gemini.config.tools);
  assert.deepEqual(geminiOut.config.toolConfig, { functionCallingConfig: { mode: "NONE" } });
  assert.deepEqual(gemini.config.toolConfig, { functionCallingConfig: { mode: "AUTO" } });

  // AWS Bedrock Converse: retain toolConfig.tools for toolUse/toolResult history, drop forced toolChoice
  const bedrock = { modelId: "claude-bedrock", messages: [], toolConfig: { tools: [{ toolSpec: {} }], toolChoice: { any: {} } } };
  const bedrockOut = h.before_provider_request({ payload: bedrock }, { model: { api: "bedrock-converse-stream" } });
  assert.deepEqual(bedrockOut.toolConfig, { tools: bedrock.toolConfig.tools });
  assert.deepEqual(bedrock.toolConfig.toolChoice, { any: {} });

  // Empty tools list must not attach tool_choice: "none"
  const emptyTools = { model: "gpt", messages: [], tools: [], tool_choice: "auto" };
  assert.deepEqual(h.before_provider_request({ payload: emptyTools }, { model: { api: "openai-completions" } }), { model: "gpt", messages: [], tools: [] });
});

test("a prepared review directs top-level evidence calls to the plugin but allows nested calls", () => {
  const { h, guard, hint } = setup();
  const raw = { toolName: "mcp__dora_review__review_evidence" };
  assert.equal(h.tool_call(raw), undefined);
  guard.prepared("one");
  assert.equal(h.tool_call({ toolName: "tool_search" }), undefined);
  const denied = h.tool_call(raw);
  assert.equal(denied.block, true);
  assert.match(denied.reason, /review_execute/);
  assert.equal(hint(), undefined);
  assert.equal(h.tool_call({ toolName: "review_execute" }), undefined);
  for (const op of ["prepare", "execute", "fetch"]) {
    assert.equal(h.tool_call({ ...raw, parentToolCallId: "parent", input: { op } }), undefined);
  }
  guard.release("one");
  assert.equal(h.tool_call(raw), undefined);
});

test("multiple pending reviews stay separate and never block the next user request", () => {
  const { h, guard } = setup();
  const raw = { toolName: "mcp__dora_review__review_evidence" };
  guard.prepared("one");
  guard.prepared("two");
  guard.release("one");
  assert.equal(h.tool_call(raw).block, true);
  h.agent_end();
  h.agent_start();
  assert.equal(h.tool_call(raw), undefined);
});

test("rescue candidates cover POI, roads, distance, flooding and logistics", () => {
  const list=(question,poi=false,modality="optical")=>shortlist({question,poi,modality}).map(s=>s.split("__").at(-1));
  const names=list("nearest clinic route",true);
  for(const n of ["poi_world_to_pixel","ras_sample_points","vec_graph_shortest_path"]) assert.ok(names.includes(n));
  const others=list("nearest road within flood zone, lava debris volume and truck trips");
  for(const n of ["seg_flood","seg_lava","vec_nearest","vec_intersect","calc_volume","logi_truck_trips"]) assert.ok(others.includes(n));
  assert.ok(!list("road",false,"sar").includes("seg_road_damage"));
  const sar = list("intact hospitals", true, "sar");
  assert.ok(sar.includes("seg_building_damage_opt_sar"));
  assert.ok(!sar.includes("seg_building_damage"));
});
