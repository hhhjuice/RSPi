import type { Plan, SessionEntry } from "@rspi/protocol";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { WorkspacePanel } from "@/app/workspace-panel";
import { ToolCardHost } from "@/chat/tool-registry";
import { MapPanel } from "@/map/map-panel";
import { dispatchServerMessage, replayCustomEntries } from "@/protocol/event-router";
import {
  createRestApi, restApi, type AddedProviderSummary, type McpServerConfigSummary, type SkillDetail, type SubagentRoleItem,
} from "@/protocol/rest";
import { useAppearanceStore } from "@/stores/appearance-store";
import { openMapFile, useMapStore } from "@/stores/map-store";
import { usePlanStore } from "@/stores/plan-store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { FilePanel } from "./file-panel";
import { layoutPlanDag, PlanPanel } from "./plan-panel";
import { ReportPanel } from "./report-panel";
import { SettingsPanel } from "./settings-panel";
import { useResource } from "./use-resource";

const PLAN: Plan = {
  taskId: "t1", goal: "水体分析", status: "running", inputs: [],
  steps: [
    { id: "s1", title: "读取影像", status: "done", executor: "main", dependsOn: [] },
    { id: "s2", title: "分割", status: "running", executor: "rs-analyst", dependsOn: ["s1"], metrics: { startedAt: "2026-10-20T01:01:01Z", endedAt: "2026-10-20T01:01:04Z", tokens: 500 } },
  ],
  revisions: [{ at: "2026-10-20", reason: "更新范围", diff: "新增步骤" }],
};

const customEntry = (customType: string, data: unknown): SessionEntry => ({ type: "custom", customType, data, id: customType, parentId: null, timestamp: "2026-10-20T00:00:00Z" }) as SessionEntry;
const mkProvider = (o: Partial<AddedProviderSummary> & { id: string; name: string }): AddedProviderSummary => ({ kind: "custom", baseUrl: "http://127.0.0.1:8000/v1", hasApiKey: false, headerKeys: [], builtinModelCount: 0, customModels: [], totalModelCount: 1, ...o });
const mkRole = (o: Partial<SubagentRoleItem> & { name: string }): SubagentRoleItem => ({ description: "", tools: ["read"], maxTurns: 16, prompt: "p", scope: "project", builtin: false, customized: true, overriddenByProject: false, editable: true, deletable: true, ...o });
const mkSkill = (o: Partial<SkillDetail> & { id: string; name: string }): SkillDetail => ({ description: "", content: "", scope: "project", origin: "managed", enabled: true, disableModelInvocation: false, editable: true, deletable: true, toggleable: true, fileCount: 1, shadowedByProject: false, ...o });
const mkMcp = (o: Partial<McpServerConfigSummary> & { name: string }): McpServerConfigSummary => ({ enabled: true, scope: "global", editable: true, transport: "http", url: "http://127.0.0.1:8080/mcp", headerKeys: [], envKeys: [], ...o });

function mockSettingsDefaults() {
  vi.spyOn(restApi, "getModelSettings").mockResolvedValue({ models: [], defaultModel: null, providers: [], presets: [] });
  vi.spyOn(restApi, "getAgentSettings").mockResolvedValue({ roles: { vision: null }, subagent: { maxConcurrency: 4 }, language: "zh-CN", memory: { reflectOnSessionEnd: false }, systemPrompt: "默认提示词", systemPromptCustomized: false });
  vi.spyOn(restApi, "listSubagents").mockResolvedValue({ roles: [], canWriteProject: true });
  vi.spyOn(restApi, "listSkills").mockResolvedValue({ skills: [], canWriteProject: true });
  vi.spyOn(restApi, "getMcpConfig").mockResolvedValue({ canWriteProject: true, servers: [] });
  vi.spyOn(restApi, "getMcpSettings").mockResolvedValue({ errorCount: 0, servers: [] });
  vi.spyOn(restApi, "getPermissions").mockResolvedValue({ rules: [], bashAllowlist: [] });
  vi.spyOn(restApi, "getMapSettings").mockResolvedValue({ tiandituToken: null, tiandituTokenSource: "none", tiandituStyle: "img" });
  vi.spyOn(restApi, "getMemory").mockResolvedValue({ file: "project.md", content: "" });
  vi.spyOn(restApi, "getToolCatalog").mockResolvedValue({
    tools: [
      { id: "geo_*", label: "全部遥感工具", group: "pattern" }, { id: "read", label: "读取文件", group: "builtin" },
      { id: "write", label: "写入文件", group: "builtin" }, { id: "geo_inspect", label: "勘查栅格", group: "geo" },
      { id: "dispatch", label: "派遣子任务", group: "workflow" }, { id: "mcp__ers__*", label: "ers 全部工具", group: "mcp", server: "ers" },
    ],
  });
}

beforeEach(() => {
  Element.prototype.scrollIntoView ??= () => {};
  usePlanStore.getState().reset();
  useMapStore.getState().reset();
  useWorkspaceStore.setState({ versions: {}, fileReference: null, mapRequest: 0 });
  useSessionStore.setState({ activeProjectId: "p1" });
});
afterEach(() => vi.restoreAllMocks());

test("工作面板仅渲染 4 个无资产标签页；REST 上传使用 multipart 并逐段编码路径", async () => {
  render(<WorkspacePanel activeTab="plan" onTabChange={vi.fn()} />);
  expect(screen.getAllByRole("tab").map((el) => el.textContent)).toEqual(["地图", "计划", "文件", "报告"]);
  expect(screen.queryByRole("tab", { name: "资产" })).toBeNull();

  const fetcher = vi.fn<typeof fetch>(async () => new Response('{"path":"inputs/a.tif"}'));
  const api = createRestApi(fetcher);
  const file = new File(["data"], "a.tif");
  await api.uploadFile("p/1", file);
  expect(fetcher.mock.calls[0][0]).toBe("/api/projects/p%2F1/uploads");
  expect((fetcher.mock.calls[0][1]?.body as FormData).get("file")).toEqual(file);
  expect(new Headers(fetcher.mock.calls[0][1]?.headers).has("content-type")).toBe(false);
  await api.readFile("p1", "outputs/图 #.md");
  expect(fetcher.mock.calls[1][0]).toBe("/api/files/p1/outputs/%E5%9B%BE%20%23.md");
});

test("FilePanel 支持地图直开、引用、拖入上传、删除同步清图层、切换项目重置删除框与 2000 项虚拟化", async () => {
  const user = userEvent.setup();
  const file = new File(["x"], "新图.tif");
  const entries = [{ name: "a.tif", path: "inputs/a.tif", type: "file" as const }];
  const read = vi.spyOn(restApi, "listDirectory").mockImplementation(async (_, p) => ({
    path: p,
    entries: p === "." ? [{ name: "inputs", path: "inputs", type: "directory" as const }] : [...entries],
  }));
  vi.spyOn(restApi, "uploadFile").mockImplementation(async () => { entries.push({ name: file.name, path: `inputs/${file.name}`, type: "file" }); return { path: `inputs/${file.name}` }; });
  const del = vi.spyOn(restApi, "deleteProjectFile").mockImplementation(async (_, p) => { const i = entries.findIndex((e) => e.path === p); if (i >= 0) entries.splice(i, 1); });

  const onOpenMap = vi.fn();
  const { rerender } = render(<FilePanel projectId="p1" onOpenMap={onOpenMap} />);
  await user.click(await screen.findByRole("button", { name: "inputs" }));
  await user.click(await screen.findByRole("button", { name: "在地图中打开 a.tif" }));
  expect(onOpenMap).toHaveBeenCalledTimes(1);
  expect(useMapStore.getState().layers).toEqual([expect.objectContaining({ id: "file:inputs/a.tif", kind: "raster", filePath: "inputs/a.tif" })]);

  await user.click(await screen.findByRole("button", { name: "引用" }));
  expect(useWorkspaceStore.getState().fileReference?.path).toBe("inputs/a.tif");

  fireEvent.drop(screen.getByRole("button", { name: /拖入/ }), { dataTransfer: { files: [file] } });
  expect(await screen.findByText("新图.tif")).toBeVisible();

  // 打开删除确认后切换 projectId，确认对话框自动关闭防止误删跨项目文件
  await user.click(screen.getByRole("button", { name: "删除 a.tif" }));
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  rerender(<FilePanel projectId="p2" onOpenMap={onOpenMap} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  rerender(<FilePanel projectId="p1" onOpenMap={onOpenMap} />);

  await user.click(await screen.findByRole("button", { name: "删除 a.tif" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认删除" }));
  expect(del).toHaveBeenCalledWith("p1", "inputs/a.tif");
  expect(useMapStore.getState().layers).toHaveLength(0);

  read.mockClear();
  act(() => replayCustomEntries([customEntry("rspi-files", { paths: ["inputs/other.tif"] })]));
  await waitFor(() => expect(read).toHaveBeenCalledWith("p1", "inputs"));

  // 2000 项大目录只渲染可视窗口 DOM
  read.mockResolvedValue({ path: ".", entries: Array.from({ length: 2000 }, (_, i) => ({ name: `t${i}.tif`, path: `inputs/t${i}.tif`, type: "file" as const })) });
  rerender(<FilePanel projectId="p-big" />);
  await screen.findByText("t0.tif");
  expect(screen.getAllByRole("button", { name: "引用" }).length).toBeLessThan(40);
});

test("MapPanel 图层移除/清空、PlanPanel DAG/环路布局与实时更新、ReportPanel Markdown 与安全链接", async () => {
  const user = userEvent.setup();
  openMapFile("inputs/scene1.tif");
  openMapFile("inputs/roi.geojson");
  const { unmount } = render(<MapPanel projectId="p1" />);
  await user.click(screen.getByRole("button", { name: "移除 roi.geojson" }));
  expect(useMapStore.getState().layers.map((l) => l.id)).toEqual(["file:inputs/scene1.tif"]);
  await user.click(screen.getByRole("button", { name: "清空" }));
  expect(useMapStore.getState().layers).toEqual([]);
  unmount();

  // 环路 DAG 节点不塌陷到列 0
  const cyclic = layoutPlanDag([
    { id: "a", title: "A", status: "done", executor: "main", dependsOn: [] },
    { id: "b", title: "B", status: "done", executor: "main", dependsOn: ["a"] },
    { id: "c", title: "C", status: "pending", executor: "main", dependsOn: ["b", "d"] },
    { id: "d", title: "D", status: "pending", executor: "main", dependsOn: ["c"] },
  ]);
  expect(cyclic.levels.get("c")).toBeGreaterThanOrEqual(2);
  expect(cyclic.levels.get("d")).toBeGreaterThanOrEqual(2);

  vi.spyOn(restApi, "getTask").mockResolvedValue({ ...PLAN, plan: PLAN, manifest: { report: { path: "outputs/t1/report.md", summary: "执行摘要", artifacts: ["outputs/t1/result.tif"] } } });
  vi.spyOn(restApi, "readFile").mockResolvedValue("# 监测结果\n\n![预览](figures/map.png) [无效](javascript:evil)\n\n- 面积增加");
  replayCustomEntries([customEntry("rspi-plan", PLAN)]);
  const planView = render(<PlanPanel projectId="p1" />);
  expect(screen.getByRole("img", { name: "步骤依赖关系图" }).querySelectorAll("path[marker-end]")).toHaveLength(1);
  expect(screen.getByText(/3 秒/)).toBeVisible();
  expect(screen.getByText(/500 token/)).toBeVisible();
  expect(screen.getByText("更新范围")).toBeInTheDocument();
  await act(async () => replayCustomEntries([customEntry("rspi-plan", { ...PLAN, steps: [{ ...PLAN.steps[0], result: { summary: "已核验结果", assets: [] } }] })], "live"));
  expect(screen.getByText("已核验结果")).toBeVisible();
  planView.unmount();

  usePlanStore.getState().hydrateTasks([PLAN]);
  render(<ReportPanel projectId="p1" />);
  expect(await screen.findByRole("heading", { name: "监测结果" })).toBeVisible();
  expect(screen.getByRole("img", { name: "预览" })).toHaveAttribute("src", "/api/files/p1/outputs/t1/figures/map.png");
  expect(screen.getByRole("link", { name: "outputs/t1/result.tif" })).toHaveAttribute("href", "/api/files/p1/outputs/t1/result.tif?download");
  expect(screen.queryByRole("link", { name: "无效" })).toBeNull();
});

test("专用工具卡与 project_change 局部失效", async () => {
  const user = userEvent.setup();
  const base = { id: "tc", args: {}, argsText: "", status: "running" as const };
  const { rerender } = render(
    <ToolCardHost toolCall={{ ...base, name: "dispatch", partialResult: { details: { tasks: [{ agent: "rs-analyst", stepId: "s1", status: "running", summary: "已完成 3 个窗口" }, { agent: "data-inspector", stepId: "s0", status: "done", summary: "通过" }] } } }} />,
  );
  expect(screen.getByText("已完成 3 个窗口")).toBeVisible();
  expect(screen.getByText("完成")).toHaveClass("text-success");

  const viewDetails = { viewId: "v1", assetId: "a2", parentAssetId: "a1", path: "outputs/map.png", width: 32, height: 32, bbox: [0, 0, 1, 1], pixelWindow: [0, 0, 32, 32], frame: "geographic", crs: "EPSG:4326" };
  rerender(<ToolCardHost toolCall={{ ...base, status: "done", name: "geo_view", result: { details: viewDetails } }} />);
  await user.click(screen.getByRole("button", { name: "在地图中打开" }));
  expect(useMapStore.getState().layers[0].id).toBe("a2");
  expect(useWorkspaceStore.getState().mapRequest).toBe(1);

  rerender(<ToolCardHost toolCall={{ ...base, status: "done", name: "geo_inspect", result: { details: { assetId: "a1", kind: "raster", spatial: { crs: "EPSG:32615", width: 16, height: 16 } } } }} />);
  expect(screen.getByText("EPSG:32615")).toBeVisible();
  expect(screen.queryByRole("button", { name: "查看资产详情" })).toBeNull();
  rerender(<ToolCardHost toolCall={{ ...base, status: "done", name: "plan_update", result: { details: PLAN } }} />);
  expect(screen.getByText(/s2 · 分割/)).toBeVisible();
  rerender(<ToolCardHost toolCall={{ ...base, status: "done", name: "mcp__lab__inspect", result: { structuredContent: { pixels: 64 }, content: [{ type: "text", text: '[Resource https://example.org/results/a.tif "分割结果"]' }] } }} />);
  expect(screen.getByRole("link", { name: "分割结果" })).toHaveAttribute("href", "https://example.org/results/a.tif");
  await user.click(screen.getByRole("button", { name: "查看结构化结果" }));
  expect(screen.getByText(/"pixels": 64/)).toBeVisible();

  const onCursor = vi.fn();
  dispatchServerMessage("s1", { type: "project_change", change: { customType: "rspi-settings", data: { section: "permissions" } } }, { onCursor });
  expect(useWorkspaceStore.getState().versions["settings/permissions"]).toBe(1);
  expect(useWorkspaceStore.getState().versions["settings/models"]).toBeUndefined();
  expect(onCursor).not.toHaveBeenCalled();
});

test("SettingsPanel 导航布局、按需加载、外观切换与项目记忆跨页签/外部更新草稿保留", async () => {
  const user = userEvent.setup();
  mockSettingsDefaults();
  useAppearanceStore.setState({ theme: "system", motion: "full", resolvedTheme: "light", autoDegraded: false });
  const getMem = vi.spyOn(restApi, "getMemory").mockResolvedValue({ file: "project.md", content: "旧内容" });
  const putMem = vi.spyOn(restApi, "setMemory").mockResolvedValue({ file: "project.md", content: "草稿" });

  render(<SettingsPanel projectId="p1" />);
  expect(screen.getByRole("button", { name: "模型&智能体" })).toBeVisible();
  expect(screen.getByRole("button", { name: "连接器&技能" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "默认模型" })).toBeNull();
  expect(restApi.getMcpSettings).not.toHaveBeenCalled();

  // 各分页标题栏与下方独立滚动容器结构校验
  for (const label of ["模型&智能体", "连接器&技能", "地图", "安全与审批", "项目记忆"]) {
    await user.click(screen.getByRole("button", { name: label }));
    const heading = await screen.findByRole("heading", { level: 3, name: label });
    expect(heading.parentElement!.className).not.toMatch(/\bbg-|\bsticky-glass-bar\b|\bsticky\b/);
    expect(heading.closest(".overflow-y-auto")).toBeNull();
    expect(heading.parentElement!.nextElementSibling).toHaveClass("overflow-y-auto");
  }

  // 外观主题与动效写入 appearanceStore
  await user.click(screen.getByRole("button", { name: "外观" }));
  const accents = within(screen.getByRole("radiogroup", { name: "主色调" }));
  expect(accents.getAllByRole("radio")).toHaveLength(6);
  expect(accents.getByRole("radio", { name: "海蓝" })).toBeChecked();
  await user.click(accents.getByRole("radio", { name: "松青" }));
  await user.keyboard("{ArrowRight}");
  expect(accents.getByRole("radio", { name: "苔绿" })).toBeChecked();
  await user.click(within(screen.getByRole("radiogroup", { name: "主题" })).getByRole("radio", { name: "深色" }));
  await user.click(within(screen.getByRole("radiogroup", { name: "动态背景" })).getByRole("radio", { name: "静态" }));
  expect(useAppearanceStore.getState()).toMatchObject({ theme: "dark", resolvedTheme: "dark", motion: "static", accent: "moss" });

  // 记忆编辑：无路径小字、跨子页签保留未保存草稿、外部更新不覆盖草稿
  await user.click(screen.getByRole("button", { name: "项目记忆" }));
  expect(screen.queryByText(".pi/rspi/memory/project.md")).toBeNull();
  const editor = await screen.findByDisplayValue("旧内容");
  fireEvent.change(editor, { target: { value: "草稿" } });
  await user.click(screen.getByRole("tab", { name: "数据集说明" }));
  await user.click(screen.getByRole("tab", { name: "项目背景" }));
  expect(await screen.findByDisplayValue("草稿")).toBeVisible();
  getMem.mockResolvedValue({ file: "project.md", content: "外部更新" });
  await act(async () => replayCustomEntries([customEntry("rspi-memory", { path: ".pi/rspi/memory/project.md" })]));
  expect(screen.getByLabelText("项目记忆")).toHaveValue("草稿");
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(putMem).toHaveBeenCalledWith("p1", "project.md", "草稿");
});

test("模型&提供商：自定义/预设发现竞态保护、只读内置能力、上下文校验、稳定 key 与思考强度复位", async () => {
  const user = userEvent.setup();
  mockSettingsDefaults();
  const empty = { models: [], providers: [], presets: [], defaultModel: null };
  vi.spyOn(restApi, "getModelSettings").mockResolvedValue({
    models: [
      { id: "r1", name: "R1", provider: "old", reasoning: true, thinkingLevels: ["off", "low", "xhigh"] },
      { id: "fast", name: "Fast", provider: "old", reasoning: false },
    ],
    providers: [
      mkProvider({ id: "old", name: "旧提供商", hasApiKey: true, customModels: [{ id: "m1" }] }),
      mkProvider({ id: "anthropic", name: "Anthropic", kind: "preset", baseUrl: "https://api.anthropic.com", hasApiKey: true, builtinModelCount: 8, totalModelCount: 8 }),
    ],
    presets: [
      { id: "openrouter", name: "OpenRouter", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1", modelCount: 15, added: false },
      { id: "openai", name: "OpenAI", api: "openai-completions", baseUrl: "https://api.openai.com/v1", modelCount: 0, added: false },
    ],
    defaultModel: { provider: "old", modelId: "r1" },
  });
  let resolveSlow!: (v: { models: Array<{ id: string }> }) => void;
  const discover = vi.spyOn(restApi, "discoverProviderModels")
    .mockImplementationOnce(() => new Promise((r) => { resolveSlow = r; }))
    .mockResolvedValueOnce({ models: [] })
    .mockResolvedValueOnce({ models: [{ id: "vendor/new-vl", reasoning: true, input: ["text", "image"] }] })
    .mockResolvedValueOnce({ models: [{ id: "qwen3-32b", reasoning: true, input: ["text", "image"] }, { id: "qwen3-8b", contextWindow: 32768 }, { id: "qwen3-4b" }] });
  const origSelect = useSessionStore.getState().selectModel;
  const selectM = vi.fn().mockResolvedValue(undefined);
  useSessionStore.setState({ selectModel: selectM });
  const createP = vi.spyOn(restApi, "createModelProvider").mockResolvedValue(empty);
  const updateP = vi.spyOn(restApi, "updateModelProvider").mockResolvedValue(empty);
  const deleteP = vi.spyOn(restApi, "deleteModelProvider").mockResolvedValue(empty);

  render(<SettingsPanel projectId="p1" section="model" />);
  await screen.findByText("Anthropic");
  // 切换从推理模型(xhigh)到非推理模型时复位思考强度，不提交陈旧 xhigh
  const radios = within(screen.getByRole("radiogroup", { name: "默认思考强度" })).getAllByRole("radio");
  await user.click(radios[radios.length - 1]);
  const modelBtn = screen.getByRole("combobox", { name: "默认模型" });
  modelBtn.focus();
  await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
  await user.click(screen.getByRole("button", { name: "应用" }));
  expect(selectM).toHaveBeenCalledWith("old", "fast", undefined);
  useSessionStore.setState({ selectModel: origSelect });

  // 1. 新建预设厂商：只读说明、发起慢速发现后切换到自定义服务 -> 旧响应必须被忽略，自定义填既有 ID 不传 providerId
  await user.click(screen.getByRole("button", { name: "添加提供商" }));
  let dlg = within(screen.getByRole("dialog"));
  expect(dlg.getByText("已内置 15 个模型，能力由提供商自动提供")).toBeVisible();
  expect(dlg.queryByRole("button", { name: /视觉输入/ })).toBeNull();
  await user.click(dlg.getByRole("button", { name: "获取模型列表" }));
  expect(discover).toHaveBeenLastCalledWith(expect.objectContaining({ baseUrl: "https://openrouter.ai/api/v1", providerId: "openrouter" }));
  await user.click(dlg.getByRole("button", { name: "自定义服务" }));
  await act(async () => resolveSlow({ models: [{ id: "stale-preset-model" }] }));
  expect(dlg.queryByText("stale-preset-model")).toBeNull();
  expect(dlg.getByLabelText("提供商标识")).toHaveAttribute("placeholder", "local-vllm");
  await user.type(dlg.getByLabelText("提供商标识"), "openai");
  await user.type(dlg.getByLabelText("接口地址"), "http://127.0.0.1:8088/v1");
  await user.click(dlg.getByRole("button", { name: "获取模型列表" }));
  expect(discover).toHaveBeenLastCalledWith({ baseUrl: "http://127.0.0.1:8088/v1", api: "openai-completions" });
  expect(await dlg.findByRole("alert")).toHaveTextContent("未发现可用模型");
  const [addModelBtn, addHeaderBtn] = dlg.getAllByRole("button", { name: "添加" });
  await user.click(addModelBtn); await user.click(addModelBtn);
  await user.type(dlg.getByLabelText("模型 ID 1"), "m1");
  await user.type(dlg.getByLabelText("模型 ID 2"), "m2");
  const m3 = dlg.getByLabelText("模型 ID 3");
  await user.type(m3, "m3");
  await user.type(dlg.getByLabelText("上下文窗口 2"), "65536.5");
  await user.click(dlg.getByRole("button", { name: "确认添加" }));
  expect(dlg.getByRole("alert")).toHaveTextContent("上下文窗口必须为正整数");
  expect(createP).not.toHaveBeenCalled();
  await user.clear(dlg.getByLabelText("上下文窗口 2"));
  await user.type(dlg.getByLabelText("上下文窗口 2"), "65536");
  fireEvent.click(dlg.getByRole("button", { name: "移除模型 1" }));
  expect(dlg.getByLabelText("模型 ID 2")).toBe(m3);
  await user.click(addHeaderBtn); await user.click(addHeaderBtn); await user.click(addHeaderBtn);
  await user.type(dlg.getByLabelText("请求头名称 1"), "X-One"); await user.type(dlg.getByLabelText("请求头值 1"), "v1");
  await user.type(dlg.getByLabelText("请求头名称 2"), "X-Two");
  const h3 = dlg.getByLabelText("请求头名称 3");
  await user.type(h3, "X-Three"); await user.type(dlg.getByLabelText("请求头值 3"), "v3");
  fireEvent.click(dlg.getByRole("button", { name: "删除请求头 2" }));
  expect(dlg.getByLabelText("请求头名称 2")).toBe(h3);
  await user.click(dlg.getByRole("button", { name: "确认添加" }));
  expect(createP).toHaveBeenCalledWith(expect.objectContaining({ id: "openai", headers: { "X-One": "v1", "X-Three": "v3" }, models: [expect.objectContaining({ id: "m2", contextWindow: 65536 }), { id: "m3", reasoning: false, input: ["text"] }] }));
  // 2. 编辑预设：不导入时不传 models；导入后微调视觉开关并提交；删除旧提供商
  await user.click(screen.getByRole("button", { name: "编辑提供商 Anthropic" }));
  dlg = within(screen.getByRole("dialog"));
  await user.click(dlg.getByRole("button", { name: "保存" }));
  expect(updateP.mock.calls[0][1]).not.toHaveProperty("models");
  await user.click(screen.getByRole("button", { name: "编辑提供商 Anthropic" }));
  dlg = within(screen.getByRole("dialog"));
  await user.click(dlg.getByRole("button", { name: "获取模型列表" }));
  await user.click(await dlg.findByRole("button", { name: /导入所选/ }));
  await user.click(dlg.getByRole("button", { name: "视觉输入 1" }));
  await user.click(dlg.getByRole("button", { name: "保存" }));
  expect(updateP).toHaveBeenLastCalledWith("anthropic", expect.objectContaining({ models: [{ id: "vendor/new-vl", reasoning: true, input: ["text"] }] }));
  await user.click(screen.getByRole("button", { name: "删除提供商 旧提供商" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认删除" }));
  expect(deleteP).toHaveBeenCalledWith("old");
});

test("子智能体 CRUD/重置、主智能体设置保存、系统提示词重置并发保护与无技术路径泄露", async () => {
  const user = userEvent.setup();
  mockSettingsDefaults();
  let curAgent = { roles: { vision: null }, subagent: { maxConcurrency: 4 }, language: "zh-CN", memory: { reflectOnSessionEnd: false }, systemPrompt: "自定义", systemPromptCustomized: true };
  vi.spyOn(restApi, "getAgentSettings").mockImplementation(async () => ({ ...curAgent }));
  vi.spyOn(restApi, "listSubagents").mockResolvedValue({
    canWriteProject: true,
    roles: [
      mkRole({ name: "data-inspector", scope: "global", builtin: true, deletable: false, description: "质检" }),
      mkRole({ name: "sar-helper", scope: "project", description: "SAR" }),
    ],
  });
  const createSub = vi.spyOn(restApi, "createSubagent").mockResolvedValue(mkRole({ name: "ndvi-agent" }));
  const resetSub = vi.spyOn(restApi, "resetSubagent").mockResolvedValue(mkRole({ name: "data-inspector", customized: false }));
  const deleteSub = vi.spyOn(restApi, "deleteSubagent").mockResolvedValue(undefined);
  const saveAgent = vi.spyOn(restApi, "updateAgentSettings").mockResolvedValue({ ...curAgent, memory: { reflectOnSessionEnd: true }, systemPrompt: "新指令" });
  let resolveReset!: (v: typeof curAgent) => void;
  const resetPrompt = vi.spyOn(restApi, "resetSystemPrompt").mockImplementation(() => new Promise((r) => { resolveReset = r; }));

  render(<SettingsPanel projectId="p1" section="model" />);
  await screen.findByText("data-inspector");
  expect(screen.queryByText(/SYSTEM\.md|\.pi\/agents|rspi\.json/)).toBeNull();
  expect(screen.queryByText("会话命名模型")).toBeNull();

  // 新建、恢复默认、删除子智能体
  await user.click(screen.getByRole("button", { name: "新建子智能体" }));
  const dlg = within(screen.getByRole("dialog"));
  await user.type(dlg.getByLabelText("子智能体名称"), "ndvi-agent");
  await user.click(dlg.getByLabelText("添加工具权限"));
  await user.click(await dlg.findByRole("option", { name: /geo_\*/ }));
  await user.type(dlg.getByLabelText("子智能体系统提示词"), "计算 NDVI");
  await user.click(dlg.getByRole("button", { name: "确认新建" }));
  expect(createSub).toHaveBeenCalledWith(expect.objectContaining({ name: "ndvi-agent", scope: "project", projectId: "p1", tools: expect.arrayContaining(["geo_*"]) }));

  await user.click(screen.getByRole("button", { name: "恢复默认 data-inspector" }));
  expect(resetSub).toHaveBeenCalledWith("data-inspector");
  await user.click(screen.getByRole("button", { name: "删除子智能体 sar-helper" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认删除" }));
  expect(deleteSub).toHaveBeenCalledWith("sar-helper", "project", "p1");

  // 系统提示词重置进行中禁用保存，完成后恢复默认且无脏改动时按钮禁用
  fireEvent.change(screen.getByLabelText("系统提示词"), { target: { value: "临时编辑" } });
  const saveBtn = screen.getByRole("button", { name: "保存" });
  expect(saveBtn).toBeEnabled();
  await user.click(screen.getByRole("button", { name: "恢复默认" }));
  expect(resetPrompt).toHaveBeenCalledTimes(1);
  expect(saveBtn).toBeDisabled();
  curAgent = { ...curAgent, systemPrompt: "内置系统提示词", systemPromptCustomized: false };
  await act(async () => resolveReset(curAgent));
  expect(await screen.findByText("已恢复默认系统提示词")).toBeVisible();
  expect(saveBtn).toBeDisabled();

  await user.click(screen.getByRole("switch", { name: "会话结束自动提炼经验" }));
  fireEvent.change(screen.getByLabelText("系统提示词"), { target: { value: "新指令" } });
  await user.click(saveBtn);
  expect(saveAgent).toHaveBeenCalledWith(expect.objectContaining({ memory: { reflectOnSessionEnd: true }, systemPrompt: "新指令" }));
});

test("连接器&技能：启停/CRUD、项目信任刷新、技能详情竞态保护与本地导入", async () => {
  const user = userEvent.setup();
  mockSettingsDefaults();
  const s1 = mkSkill({ id: "sk-1", name: "flood-mapping", description: "洪水", content: "第一项正文", fileCount: 2 });
  const s2 = mkSkill({ id: "sk-2", name: "second-skill", description: "第二项", content: "第二项正文" });
  vi.spyOn(restApi, "getMcpConfig").mockResolvedValue({ canWriteProject: true, servers: [mkMcp({ name: "ers", headerKeys: ["Authorization"] })] });
  vi.spyOn(restApi, "getMcpSettings").mockResolvedValue({ errorCount: 0, servers: [{ name: "ers", enabled: true, state: "connected", tools: ["flood"] }] });
  const toggleMcp = vi.spyOn(restApi, "setMcpEnabled").mockResolvedValue({ name: "ers", enabled: false });
  const createMcp = vi.spyOn(restApi, "createMcpServer").mockResolvedValue({ name: "docs", scope: "project" });
  const updateMcp = vi.spyOn(restApi, "updateMcpServer").mockResolvedValue({ name: "ers", scope: "global" });
  const deleteMcp = vi.spyOn(restApi, "deleteMcpServer").mockResolvedValue(undefined);
  vi.spyOn(restApi, "listSkills").mockResolvedValue({ canWriteProject: true, skills: [s1, s2] });
  let deliverStale!: (d: SkillDetail) => void;
  vi.spyOn(restApi, "getSkill").mockRejectedValueOnce(new Error("不可读取")).mockReturnValueOnce(new Promise((r) => { deliverStale = r; })).mockResolvedValueOnce(s2);
  const toggleSkill = vi.spyOn(restApi, "setSkillEnabled").mockResolvedValue({ id: "sk-1", enabled: false });
  const createSkill = vi.spyOn(restApi, "createSkill").mockResolvedValue(s2);
  const updateSkill = vi.spyOn(restApi, "updateSkill").mockResolvedValue(s2);
  const importSkill = vi.spyOn(restApi, "importSkill").mockResolvedValue(mkSkill({ id: "sk-3", name: "imported" }));
  const deleteSkill = vi.spyOn(restApi, "deleteSkill").mockResolvedValue(undefined);

  render(<SettingsPanel projectId="p1" section="mcp" />);
  await screen.findByText("flood-mapping");
  expect(screen.queryByText(/\.pi\/skills|settings\.json|SKILL\.md/)).toBeNull();

  // MCP 开关、新建、删除
  await user.click(screen.getByRole("switch", { name: "停用 ers" }));
  expect(toggleMcp).toHaveBeenCalledWith("ers", false, "p1");
  await user.click(screen.getByRole("button", { name: "添加连接器" }));
  let dlg = within(screen.getByRole("dialog"));
  await user.type(dlg.getByLabelText("连接器名称"), "docs");
  await user.click(dlg.getByRole("button", { name: "仅当前项目" }));
  await user.type(dlg.getByLabelText("连接器地址"), "http://127.0.0.1:7000/mcp");
  await user.click(dlg.getByRole("button", { name: "确认添加" }));
  expect(createMcp).toHaveBeenCalledWith(expect.objectContaining({ name: "docs", scope: "project", projectId: "p1" }));
  await user.click(screen.getByRole("button", { name: "编辑连接器 ers" }));
  dlg = within(screen.getByRole("dialog"));
  expect(dlg.getByLabelText("请求头值 1")).toHaveAttribute("placeholder", "••••");
  fireEvent.change(dlg.getByLabelText("请求头名称 1"), { target: { value: "X-Renamed" } });
  expect(dlg.getByLabelText("请求头值 1")).not.toHaveAttribute("placeholder", "••••");
  await user.click(dlg.getByRole("button", { name: "保存" }));
  expect(updateMcp).toHaveBeenCalledWith("ers", expect.objectContaining({ headers: { "X-Renamed": "" } }));
  await user.click(screen.getByRole("button", { name: "删除连接器 ers" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认删除" }));
  expect(deleteMcp).toHaveBeenCalledWith("ers", "p1");

  // 技能开关、新建、导入、删除
  await user.click(screen.getByRole("switch", { name: "停用技能 flood-mapping" }));
  expect(toggleSkill).toHaveBeenCalledWith("sk-1", false, "p1");
  await user.click(screen.getByRole("button", { name: "新建技能" }));
  dlg = within(screen.getByRole("dialog"));
  await user.type(dlg.getByLabelText("技能名称"), "ndvi-check");
  await user.type(dlg.getByLabelText("技能描述"), "植被核验");
  await user.click(dlg.getByRole("button", { name: "确认新建" }));
  expect(createSkill).toHaveBeenCalledWith(expect.objectContaining({ name: "ndvi-check", scope: "project", projectId: "p1" }));

  await user.click(screen.getByRole("button", { name: "导入" }));
  dlg = within(screen.getByRole("dialog"));
  await user.click(dlg.getByRole("button", { name: "单个文件" }));
  fireEvent.change(dlg.getByLabelText("选择技能文件"), { target: { files: [new File(["# s"], "imp.md", { type: "text/markdown" })] } });
  await user.click(dlg.getByRole("button", { name: "确认导入" }));
  expect(importSkill.mock.calls[0][0].get("paths")).toBe("imp.md");

  // 技能读取失败禁止保存 + 过期请求不覆盖当前正文
  await user.click(screen.getByRole("button", { name: "编辑技能 flood-mapping" }));
  dlg = within(screen.getByRole("dialog"));
  expect(await dlg.findByRole("alert")).toHaveTextContent("不可读取");
  expect(dlg.getByRole("button", { name: "保存" })).toBeDisabled();
  await user.click(dlg.getByRole("button", { name: "取消" }));
  await user.click(screen.getByRole("button", { name: "编辑技能 flood-mapping" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消" }));
  await user.click(screen.getByRole("button", { name: "编辑技能 second-skill" }));
  dlg = within(screen.getByRole("dialog"));
  await dlg.findByDisplayValue("第二项正文");
  await act(async () => deliverStale(s1));
  expect(dlg.getByLabelText("技能指令")).toHaveValue("第二项正文");
  fireEvent.change(dlg.getByLabelText("技能描述"), { target: { value: "更新描述" } });
  await user.click(dlg.getByRole("button", { name: "保存" }));
  expect(updateSkill).toHaveBeenCalledWith("sk-2", expect.objectContaining({ description: "更新描述", content: "第二项正文", projectId: "p1" }));
  await user.click(screen.getByRole("button", { name: "删除技能 flood-mapping" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认删除" }));
  expect(deleteSkill).toHaveBeenCalledWith("sk-1", "p1");
  // 授予项目信任后刷新已打开的连接器面板
  const proj = { id: "p1", name: "demo", rootPath: "/tmp/demo", trusted: true, needsTrust: false };
  useSessionStore.setState({ activeSessionId: null, projects: [{ ...proj, trusted: false, needsTrust: true }] });
  vi.spyOn(restApi, "setProjectTrust").mockResolvedValue(proj);
  vi.spyOn(restApi, "listProjects").mockResolvedValue([proj]);
  vi.spyOn(restApi, "getMcpSettings").mockResolvedValue({ errorCount: 0, servers: [{ name: "project-worker", enabled: true, state: "connected", tools: [] }] });
  await act(async () => { expect(await useSessionStore.getState().trustProject("p1", true)).toBe(true); });
  expect(await screen.findByText("project-worker")).toBeVisible();
});

test("地图设置与安全审批：天地图配置/清除、可视化与 JSON 往返、ToolPicker MCP 并入与稳定 key", async () => {
  const user = userEvent.setup();
  mockSettingsDefaults();
  useMapStore.getState().resetSettings();
  let curMap = { tiandituToken: null as string | null, tiandituTokenSource: "none" as "config" | "env" | "none", tiandituStyle: "img" as "img" | "vec" };
  vi.spyOn(restApi, "getMapSettings").mockImplementation(async () => ({ ...curMap }));
  const setMap = vi.spyOn(restApi, "setMapSettings").mockImplementation(async (p) => {
    if ("tiandituToken" in p) curMap = { ...curMap, tiandituToken: p.tiandituToken ?? null, tiandituTokenSource: p.tiandituToken ? "config" : "none" };
    if (p.tiandituStyle) curMap = { ...curMap, tiandituStyle: p.tiandituStyle };
    return { ...curMap };
  });
  vi.spyOn(restApi, "getPermissions").mockResolvedValue({ rules: [{ tool: "read", action: "allow", paths: ["inputs/**"] }, { tool: "write", action: "ask" }, { tool: "bash", action: "deny" }], bashAllowlist: ["ls"] });
  vi.spyOn(restApi, "getMcpSettings").mockResolvedValue({ errorCount: 0, servers: [{ name: "my-mcp", enabled: true, state: "connected", tools: ["flood_extract"] }] });
  const setPerms = vi.spyOn(restApi, "setPermissions").mockResolvedValue({ rules: [], bashAllowlist: ["ls"] });
  const { rerender } = render(<SettingsPanel projectId="p1" section="map" />);
  expect(await screen.findByText("未配置")).toBeVisible();
  expect(screen.getByRole("link", { name: /申请 API Key/ })).toHaveAttribute("href", "http://lbs.tianditu.gov.cn");
  expect(screen.queryByText(/rspi\.json|\/api\/settings\/map|RSPI_TIANDITU_TOKEN/)).toBeNull();
  const keyIn = screen.getByLabelText("天地图 API Key");
  await user.type(keyIn, "tdt-001");
  await user.click(screen.getByRole("button", { name: "显示 API Key" }));
  expect(keyIn).toHaveAttribute("type", "text");
  await user.click(screen.getByRole("radio", { name: /矢量/ }));
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(setMap).toHaveBeenCalledWith({ tiandituToken: "tdt-001", tiandituStyle: "vec" });
  expect(useMapStore.getState()).toMatchObject({ tiandituToken: "tdt-001", tiandituStyle: "vec" });
  await user.click(screen.getByRole("button", { name: "清除" }));
  expect(setMap).toHaveBeenLastCalledWith({ tiandituToken: null });
  // 安全与审批：稳定 key 删除首行 + MCP ToolPicker 点选 + JSON 往返与非法 JSON 拦阻
  rerender(<SettingsPanel projectId="p1" section="permissions" />);
  const row3 = await screen.findByRole("textbox", { name: "规则工具 3" });
  fireEvent.click(screen.getByRole("button", { name: "删除规则 1" }));
  expect(screen.getByRole("textbox", { name: "规则工具 2" })).toBe(row3);
  await user.click(screen.getByRole("button", { name: "新增规则" }));
  const newRule = screen.getByRole("textbox", { name: "规则工具 3" });
  await user.click(newRule);
  await user.click(await screen.findByRole("option", { name: /mcp__my_mcp__flood_extract/ }));
  expect(newRule).toHaveValue("mcp__my_mcp__flood_extract");
  await user.click(screen.getByRole("button", { name: "高级 JSON" }));
  const jsonBox = screen.getByRole("textbox", { name: "审批规则（JSON）" });
  fireEvent.change(jsonBox, { target: { value: '{"rules": [' } });
  await user.click(screen.getByRole("button", { name: "可视化视图" }));
  expect(screen.getByRole("status")).toHaveTextContent("请修正 JSON 后再切换视图");
  const validDraft = JSON.stringify({ rules: [{ tool: "write", action: "deny", paths: ["inputs/**"] }], bashAllowlist: ["ls"] }, null, 4);
  fireEvent.change(jsonBox, { target: { value: validDraft } });
  await user.click(screen.getByRole("button", { name: "可视化视图" }));
  expect(screen.getByRole("textbox", { name: "规则工具 1" })).toHaveValue("write");
  await user.click(screen.getByRole("button", { name: "高级 JSON" }));
  expect(screen.getByRole("textbox", { name: "审批规则（JSON）" })).toHaveValue(validDraft);
  await user.click(screen.getByRole("button", { name: "可视化视图" }));
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(setPerms).toHaveBeenCalledWith({ rules: [{ tool: "write", action: "deny", paths: ["inputs/**"] }], bashAllowlist: ["ls"] });
});

test("FilePanel StrictMode 下上传/删除收尾、跨项目删除隔离与大目录展开子目录向下滚动不卸载", async () => {
  const user = userEvent.setup();
  const entries = [{ name: "a.tif", path: "inputs/a.tif", type: "file" as const }];
  vi.spyOn(restApi, "listDirectory").mockImplementation(async (pid, p) => {
    if (pid === "p-large") {
      if (p === ".") {
        return {
          path: ".",
          entries: [
            { name: "inputs", path: "inputs", type: "directory" as const },
            ...Array.from({ length: 80 }, (_, i) => ({ name: `f${i}.tif`, path: `f${i}.tif`, type: "file" as const })),
          ],
        };
      }
      return { path: p, entries: [{ name: "nested.tif", path: "inputs/nested.tif", type: "file" as const }] };
    }
    return {
      path: p,
      entries: p === "." ? [{ name: "inputs", path: "inputs", type: "directory" as const }] : pid === "p1" ? [...entries] : [{ name: "b.tif", path: "inputs/b.tif", type: "file" as const }],
    };
  });
  vi.spyOn(restApi, "uploadFile").mockImplementation(async (_, f) => {
    entries.push({ name: f.name, path: `inputs/${f.name}`, type: "file" });
    return { path: `inputs/${f.name}` };
  });
  let finishP1Del!: () => void;
  const del = vi.spyOn(restApi, "deleteProjectFile")
    .mockImplementationOnce(async (_, p) => { const i = entries.findIndex((e) => e.path === p); if (i >= 0) entries.splice(i, 1); })
    .mockImplementationOnce(() => new Promise<void>((r) => { finishP1Del = r; }));

  // 1. StrictMode 双挂载下上传计数正确归零、删除确认框正确关闭且恢复非忙态
  const view = render(<StrictMode><FilePanel projectId="p1" /></StrictMode>);
  await user.click(await screen.findByRole("button", { name: "inputs" }));
  fireEvent.drop(screen.getByRole("button", { name: /拖入/ }), { dataTransfer: { files: [new File(["x"], "strict.tif")] } });
  expect(await screen.findByText("strict.tif")).toBeVisible();
  expect(screen.getByRole("button", { name: /拖入/ })).toHaveTextContent("上传");

  await user.click(screen.getByRole("button", { name: "删除 a.tif" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认删除" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(del).toHaveBeenCalledWith("p1", "inputs/a.tif");

  // 2. 跨项目删除隔离：p1 在途删除完成后不关闭 p2 的确认框或干扰其 deleting 状态
  await user.click(await screen.findByRole("button", { name: "删除 strict.tif" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认删除" }));
  expect(within(screen.getByRole("dialog")).getByRole("button", { name: "正在删除…" })).toBeDisabled();
  view.rerender(<StrictMode><FilePanel projectId="p2" /></StrictMode>);
  expect(screen.queryByRole("dialog")).toBeNull();
  await user.click(await screen.findByRole("button", { name: "删除 b.tif" }));
  expect(within(screen.getByRole("dialog")).getByRole("button", { name: "确认删除" })).toBeEnabled();
  await act(async () => finishP1Del());
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  expect(within(screen.getByRole("dialog")).getByRole("button", { name: "确认删除" })).toBeEnabled();
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消" }));

  // 3. 大目录（>60 项）展开子目录后向下滚动不卸载已展开子目录，折叠后恢复虚拟化
  view.unmount();
  const largeView = render(<StrictMode><FilePanel projectId="p-large" /></StrictMode>);
  const folderBtn = await screen.findByRole("button", { name: "inputs" });
  expect(screen.getAllByRole("button", { name: "引用" }).length).toBeLessThan(40);
  await user.click(folderBtn);
  expect(await screen.findByText("nested.tif")).toBeVisible();
  const scroller = largeView.container.querySelector(".overflow-y-auto")!;
  expect(scroller).not.toBeNull();
  fireEvent.scroll(scroller, { target: { scrollTop: 2000 } });
  expect(screen.getByText("nested.tif")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "inputs" }));
  expect(screen.queryByText("nested.tif")).toBeNull();
  expect(screen.getAllByRole("button", { name: "引用" }).length).toBeLessThan(40);
});

test("PermissionsSettings 加载失败禁止编辑与保存；useResource.mutate 作废迟到 GET；MapSettings 清除 Key 保留样式草稿", async () => {
  const user = userEvent.setup();
  mockSettingsDefaults();
  vi.spyOn(restApi, "getPermissions").mockRejectedValue(new Error("网络异常"));
  const setPerms = vi.spyOn(restApi, "setPermissions").mockResolvedValue({ rules: [], bashAllowlist: [] });

  const permView = render(<SettingsPanel projectId="p1" section="permissions" />);
  expect(await screen.findByRole("alert")).toHaveTextContent("网络异常");
  expect(screen.getByLabelText("新增命令")).toBeDisabled();
  expect(screen.getByRole("button", { name: "添加" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "新增规则" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
  expect(setPerms).not.toHaveBeenCalled();
  permView.unmount();

  // useResource.mutate 后迟到的旧 GET（无论成功或失败）不得回滚最新状态
  let resolveSlow!: (v: string) => void;
  let rejectSlow!: (e: Error) => void;
  let call = 0;
  const read = () => (++call === 1 ? new Promise<string>((r) => { resolveSlow = r; }) : new Promise<string>((_, rej) => { rejectSlow = rej; }));
  function Probe() {
    const { data, error, mutate, reload } = useResource(read);
    return (
      <div>
        <span data-testid="val">{data ?? ""}</span>
        <span data-testid="err">{error ?? ""}</span>
        <button type="button" onClick={() => mutate("D2")}>mutate</button>
        <button type="button" onClick={reload}>reload</button>
      </div>
    );
  }
  const probe = render(<Probe />);
  await user.click(screen.getByRole("button", { name: "mutate" }));
  expect(screen.getByTestId("val")).toHaveTextContent("D2");
  await act(async () => resolveSlow("D1-stale"));
  expect(screen.getByTestId("val")).toHaveTextContent("D2");
  await user.click(screen.getByRole("button", { name: "reload" }));
  await user.click(screen.getByRole("button", { name: "mutate" }));
  await act(async () => rejectSlow(new Error("late-fail")));
  expect(screen.getByTestId("val")).toHaveTextContent("D2");
  expect(screen.getByTestId("err")).toHaveTextContent("");
  probe.unmount();

  // MapSettings 清除 Key 仅清 token 草稿，保留尚未保存的默认样式草稿
  useMapStore.getState().resetSettings();
  let curMap = { tiandituToken: "tdt-001" as string | null, tiandituTokenSource: "config" as "config" | "env" | "none", tiandituStyle: "img" as "img" | "vec" };
  vi.spyOn(restApi, "getMapSettings").mockImplementation(async () => ({ ...curMap }));
  const setMap = vi.spyOn(restApi, "setMapSettings").mockImplementation(async (p) => {
    if ("tiandituToken" in p) curMap = { ...curMap, tiandituToken: p.tiandituToken ?? null, tiandituTokenSource: p.tiandituToken ? "config" : "none" };
    if (p.tiandituStyle) curMap = { ...curMap, tiandituStyle: p.tiandituStyle };
    return { ...curMap };
  });
  render(<SettingsPanel projectId="p1" section="map" />);
  await screen.findByDisplayValue("tdt-001");
  await user.click(screen.getByRole("radio", { name: /矢量/ }));
  expect(screen.getByRole("radio", { name: /矢量/ })).toHaveAttribute("aria-checked", "true");
  await user.click(screen.getByRole("button", { name: "清除" }));
  expect(setMap).toHaveBeenLastCalledWith({ tiandituToken: null });
  expect(screen.getByLabelText("天地图 API Key")).toHaveValue("");
  expect(screen.getByRole("radio", { name: /矢量/ })).toHaveAttribute("aria-checked", "true");
  const saveBtn = screen.getByRole("button", { name: "保存" });
  expect(saveBtn).toBeEnabled();
  await user.click(saveBtn);
  expect(setMap).toHaveBeenLastCalledWith({ tiandituStyle: "vec" });
});
