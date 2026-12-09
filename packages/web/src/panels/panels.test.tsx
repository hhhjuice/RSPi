import type { Plan, SessionEntry } from "@rspi/protocol";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { WorkspacePanel } from "@/app/workspace-panel";
import { ToolCardHost } from "@/chat/tool-registry";
import { MapPanel } from "@/map/map-panel";
import { dispatchServerMessage, replayCustomEntries } from "@/protocol/event-router";
import { createRestApi, restApi, type SkillDetail } from "@/protocol/rest";
import { useAppearanceStore } from "@/stores/appearance-store";
import { openMapFile, useMapStore } from "@/stores/map-store";
import { usePlanStore } from "@/stores/plan-store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { FilePanel } from "./file-panel";
import { PlanPanel } from "./plan-panel";
import { ReportPanel } from "./report-panel";
import { SettingsPanel } from "./settings-panel";

const plan: Plan = {
  taskId: "t1",
  goal: "水体分析",
  status: "running",
  inputs: [],
  steps: [
    { id: "s1", title: "读取影像", status: "done", executor: "main", dependsOn: [] },
    {
      id: "s2",
      title: "分割",
      status: "running",
      executor: "rs-analyst",
      dependsOn: ["s1"],
      metrics: { startedAt: "2026-10-20T01:01:01Z", endedAt: "2026-10-20T01:01:04Z", tokens: 500 },
    },
  ],
  revisions: [{ at: "2026-10-20", reason: "更新范围", diff: "新增步骤" }],
};
function entry(customType: string, data: unknown): SessionEntry {
  return {
    type: "custom",
    customType,
    data,
    id: customType,
    parentId: null,
    timestamp: "2026-10-20T00:00:00Z",
  } as SessionEntry;
}

beforeEach(() => {
  usePlanStore.getState().reset();
  useMapStore.getState().reset();
  useWorkspaceStore.setState({ versions: {}, fileReference: null, mapRequest: 0 });
  useSessionStore.setState({ activeProjectId: "p1" });
});
afterEach(() => vi.restoreAllMocks());

test("工作面板仅渲染地图/计划/文件/报告 4 个标签页，不包含资产页签", () => {
  render(<WorkspacePanel activeTab="plan" onTabChange={vi.fn()} />);
  expect(screen.getAllByRole("tab").map((el) => el.textContent)).toEqual(["地图", "计划", "文件", "报告"]);
  expect(screen.queryByRole("tab", { name: "资产" })).not.toBeInTheDocument();
});

test("上传每个文件使用 multipart file 字段，文件接口编码每个路径片段", async () => {
  const fetcher = vi.fn(
    async (_url: RequestInfo | URL, _init?: RequestInit) => new Response('{"path":"inputs/a.tif"}'),
  );
  const api = createRestApi(fetcher);
  const file = new File(["data"], "a.tif");
  await api.uploadFile("p/1", file);
  const [url, init] = fetcher.mock.calls[0];
  expect(url).toBe("/api/projects/p%2F1/uploads");
  expect((init?.body as FormData).get("file")).toEqual(file);
  expect(new Headers(init?.headers).has("content-type")).toBe(false);
  await api.readFile("p1", "outputs/图 #.md");
  expect(fetcher.mock.calls[1][0]).toBe("/api/files/p1/outputs/%E5%9B%BE%20%23.md");
});

test("展开文件树后可引用路径、拖入上传、并安全删除 inputs/ 上传文件且同步移除地图图层", async () => {
  const user = userEvent.setup();
  const file = new File(["x"], "新图.tif");
  const entries = [{ name: "a.tif", path: "inputs/a.tif", type: "file" as const }];
  const read = vi.spyOn(restApi, "listDirectory").mockImplementation(async (_, path) => ({
    path,
    entries: path === "." ? [{ name: "inputs", path: "inputs", type: "directory" as const }] : [...entries],
  }));
  vi.spyOn(restApi, "uploadFile").mockImplementation(async () => {
    entries.push({ name: file.name, path: "inputs/" + file.name, type: "file" });
    return { path: "inputs/" + file.name };
  });
  const del = vi.spyOn(restApi, "deleteProjectFile").mockImplementation(async (_, p) => {
    const idx = entries.findIndex((e) => e.path === p);
    if (idx >= 0) entries.splice(idx, 1);
  });

  const onOpenMap = vi.fn();
  render(<FilePanel projectId="p1" onOpenMap={onOpenMap} />);
  await user.click(await screen.findByRole("button", { name: "inputs" }));
  // 点击 GeoTIFF 的地图按钮直接作为 raster 图层打开并切换至地图，不填入勘查指令
  await user.click(await screen.findByRole("button", { name: "在地图中打开 a.tif" }));
  expect(onOpenMap).toHaveBeenCalledTimes(1);
  expect(useMapStore.getState().layers).toEqual([
    expect.objectContaining({ id: "file:inputs/a.tif", kind: "raster", filePath: "inputs/a.tif" }),
  ]);

  await user.click(await screen.findByRole("button", { name: "引用" }));
  expect(useWorkspaceStore.getState().fileReference?.path).toBe("inputs/a.tif");

  fireEvent.drop(screen.getByRole("button", { name: /拖入/ }), { dataTransfer: { files: [file] } });
  expect(await screen.findByText("新图.tif")).toBeVisible();
  expect(restApi.uploadFile).toHaveBeenCalledWith("p1", file);

  // 删除已上传文件 a.tif（带二次确认）并同步移出地图图层
  await user.click(screen.getByRole("button", { name: "删除 a.tif" }));
  const confirm = screen.getByRole("dialog");
  await user.click(within(confirm).getByRole("button", { name: "确认删除" }));
  expect(del).toHaveBeenCalledWith("p1", "inputs/a.tif");
  expect(useMapStore.getState().layers).toHaveLength(0);

  read.mockClear();
  act(() => replayCustomEntries([entry("rspi-files", { paths: ["inputs/other.tif"] })]));
  await waitFor(() => expect(read).toHaveBeenCalledWith("p1", "inputs"));
});

test("地图面板支持清晰移除单个图层与一键清空全部图层并复位焦点", async () => {
  const user = userEvent.setup();
  openMapFile("inputs/scene1.tif");
  openMapFile("inputs/roi.geojson");

  render(<MapPanel projectId="p1" />);
  expect(screen.getByText("scene1.tif")).toBeVisible();
  expect(screen.getByText("roi.geojson")).toBeVisible();

  await user.click(screen.getByRole("button", { name: "移除 roi.geojson" }));
  expect(useMapStore.getState().layers.map((l) => l.id)).toEqual(["file:inputs/scene1.tif"]);
  expect(useMapStore.getState().focusedLayerId).toBe("file:inputs/scene1.tif");

  await user.click(screen.getByRole("button", { name: "清空" }));
  expect(useMapStore.getState().layers).toEqual([]);
  expect(useMapStore.getState().focusedLayerId).toBeUndefined();
});

test("恢复计划展示 DAG、度量和修订，新的步骤状态即时替换", async () => {
  vi.spyOn(restApi, "getTask").mockResolvedValue({ ...plan, plan, manifest: null });
  replayCustomEntries([entry("rspi-plan", plan)]);
  render(<PlanPanel projectId="p1" />);
  expect(
    screen.getByRole("img", { name: "步骤依赖关系图" }).querySelectorAll("path[marker-end]"),
  ).toHaveLength(1);
  expect(screen.getByText(/3 秒/)).toBeVisible();
  expect(screen.getByText(/500 token/)).toBeVisible();
  expect(screen.getByText("更新范围")).toBeInTheDocument();
  await act(async () =>
    replayCustomEntries(
      [
        entry("rspi-plan", {
          ...plan,
          steps: [{ ...plan.steps[0], result: { summary: "已核验结果", assets: [] } }],
        }),
      ],
      "live",
    ),
  );
  expect(screen.getByText("已核验结果")).toBeVisible();
});

test("从 manifest 恢复 Markdown、相对图片与产物下载，忽略不安全链接", async () => {
  const report = { path: "outputs/t1/report.md", summary: "执行摘要", artifacts: ["outputs/t1/result.tif"] };
  vi.spyOn(restApi, "getTask").mockResolvedValue({ ...plan, plan, manifest: { report } });
  vi.spyOn(restApi, "readFile").mockResolvedValue(
    "# 监测结果\n\n![预览](figures/map.png) [无效](javascript:evil)\n\n- 面积增加",
  );
  usePlanStore.getState().hydrateTasks([plan]);
  render(<ReportPanel projectId="p1" />);
  expect(await screen.findByRole("heading", { name: "监测结果" })).toBeVisible();
  expect(screen.getByRole("img", { name: "预览" })).toHaveAttribute(
    "src",
    "/api/files/p1/outputs/t1/figures/map.png",
  );
  expect(screen.getByRole("link", { name: "outputs/t1/result.tif" })).toHaveAttribute(
    "href",
    "/api/files/p1/outputs/t1/result.tif?download",
  );
  expect(screen.queryByRole("link", { name: "无效" })).toBeNull();
});

function mockAgentAndSkillDefaults() {
  vi.spyOn(restApi, "getAgentSettings").mockResolvedValue({
    roles: { vision: null },
    subagent: { maxConcurrency: 4 },
    language: "zh-CN",
    memory: { reflectOnSessionEnd: false },
    systemPrompt: "默认提示词",
    systemPromptCustomized: false,
  });
  vi.spyOn(restApi, "listSubagents").mockResolvedValue({ roles: [], canWriteProject: true });
  vi.spyOn(restApi, "listSkills").mockResolvedValue({ skills: [], canWriteProject: true });
  vi.spyOn(restApi, "getToolCatalog").mockResolvedValue({
    tools: [
      { id: "geo_*", label: "全部遥感工具", group: "pattern" },
      { id: "read", label: "读取文件", group: "builtin" },
      { id: "write", label: "写入文件", group: "builtin" },
      { id: "geo_inspect", label: "勘查栅格", group: "geo" },
      { id: "dispatch", label: "派遣子任务", group: "workflow" },
      { id: "mcp__ers__*", label: "ers 全部工具", group: "mcp", server: "ers" },
    ],
  });
}

test("记忆编辑遇到外部更新保留草稿，并保存到当前文件，且标签不显示路径小字标注", async () => {
  const user = userEvent.setup();
  mockAgentAndSkillDefaults();
  vi.spyOn(restApi, "getModelSettings").mockResolvedValue({ models: [], defaultModel: null });
  const get = vi.spyOn(restApi, "getMemory").mockResolvedValue({ file: "project.md", content: "旧内容" });
  const put = vi.spyOn(restApi, "setMemory").mockResolvedValue({ file: "project.md", content: "草稿" });
  render(<SettingsPanel projectId="p1" />);
  await user.click(screen.getByRole("button", { name: "项目记忆" }));

  // 三个记忆子选项仅展示简洁主题名，不展示相对路径小字
  expect(screen.getByRole("tab", { name: "项目背景" })).toBeVisible();
  expect(screen.getByRole("tab", { name: "数据集说明" })).toBeVisible();
  expect(screen.getByRole("tab", { name: "分析经验" })).toBeVisible();
  expect(screen.queryByText(".pi/rspi/memory/project.md")).not.toBeInTheDocument();
  expect(screen.queryByText(".pi/rspi/memory/datasets.md")).not.toBeInTheDocument();
  expect(screen.queryByText(".pi/rspi/memory/lessons.md")).not.toBeInTheDocument();

  const editor = await screen.findByDisplayValue("旧内容");
  fireEvent.change(editor, { target: { value: "草稿" } });
  get.mockResolvedValue({ file: "project.md", content: "外部更新" });
  await act(async () => replayCustomEntries([entry("rspi-memory", { path: ".pi/rspi/memory/project.md" })]));
  expect(get).toHaveBeenCalledTimes(2);
  expect(editor).toHaveValue("草稿");
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(put).toHaveBeenCalledWith("p1", "project.md", "草稿");
});

test("专用工具卡展示调度进度与地图视图并打开图层（已移除 StageCard）", async () => {
  const user = userEvent.setup();
  const call = { id: "tc", args: {}, argsText: "", status: "running" as const };
  const { rerender } = render(
    <ToolCardHost
      toolCall={{
        ...call,
        name: "dispatch",
        partialResult: {
          details: {
            tasks: [
              { agent: "rs-analyst", stepId: "s1", status: "running", summary: "已完成 3 个窗口" },
              { agent: "data-inspector", stepId: "s0", status: "done", summary: "元数据核验通过" },
            ],
          },
        },
      }}
    />,
  );
  expect(screen.getByText("已完成 3 个窗口")).toBeVisible();
  expect(screen.getByText("完成")).toHaveClass("text-success");
  const details = {
    viewId: "v1",
    assetId: "a2",
    parentAssetId: "a1",
    path: "outputs/map.png",
    width: 32,
    height: 32,
    bbox: [0, 0, 1, 1],
    pixelWindow: [0, 0, 32, 32],
    frame: "geographic",
    crs: "EPSG:4326",
  };
  rerender(<ToolCardHost toolCall={{ ...call, status: "done", name: "geo_view", result: { details } }} />);
  await user.click(screen.getByRole("button", { name: "在地图中打开" }));
  expect(useMapStore.getState().layers[0].id).toBe("a2");
  expect(useMapStore.getState().layers[0].viewMetadata?.assetId).toBe("a2");
  expect(useWorkspaceStore.getState().mapRequest).toBe(1);
});

test("项目广播只使相关面板资源失效，不占用会话序号", () => {
  const onCursor = vi.fn();
  dispatchServerMessage(
    "s1",
    {
      type: "project_change",
      change: {
        customType: "rspi-settings",
        data: { section: "permissions" },
      },
    },
    { onCursor },
  );
  expect(useWorkspaceStore.getState().versions["settings/permissions"]).toBe(1);
  expect(useWorkspaceStore.getState().versions["settings/models"]).toBeUndefined();
  expect(onCursor).not.toHaveBeenCalled();
});

test("历史勘查与计划卡显示结构化详情，MCP 资源链接直出且原始 JSON 按需展开", async () => {
  const user = userEvent.setup();
  const call = { id: "tc", args: {}, argsText: "", status: "done" as const };
  const { rerender } = render(
    <ToolCardHost
      toolCall={{
        ...call,
        name: "geo_inspect",
        result: {
          details: {
            assetId: "a1",
            kind: "raster",
            spatial: { crs: "EPSG:32615", width: 16, height: 16 },
          },
        },
      }}
    />,
  );
  expect(screen.getByText("EPSG:32615")).toBeVisible();
  expect(screen.queryByRole("button", { name: "查看资产详情" })).not.toBeInTheDocument();
  rerender(<ToolCardHost toolCall={{ ...call, name: "plan_update", result: { details: plan } }} />);
  expect(screen.getByText("水体分析")).toBeVisible();
  expect(screen.getByText(/s2 · 分割/)).toBeVisible();
  rerender(
    <ToolCardHost
      toolCall={{
        ...call,
        name: "mcp__lab__inspect",
        result: {
          structuredContent: { pixels: 64 },
          content: [{ type: "text", text: '[Resource https://example.org/results/a.tif "分割结果"]' }],
        },
      }}
    />,
  );
  expect(screen.getByRole("link", { name: "分割结果" })).toHaveAttribute(
    "href",
    "https://example.org/results/a.tif",
  );
  expect(screen.queryByText(/"pixels": 64/)).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "查看结构化结果" }));
  expect(screen.getByText(/"pixels": 64/)).toBeVisible();
});

test("设置按需读取，支持导航改名「模型&智能体」「连接器&技能」、服务开关、可视化审批表单与高级 JSON 切换保存", async () => {
  const user = userEvent.setup();
  mockAgentAndSkillDefaults();
  vi.spyOn(restApi, "getModelSettings").mockResolvedValue({
    models: [{ id: "demo", name: "demo", provider: "local" }],
    providers: [
      {
        id: "local",
        name: "本地服务",
        kind: "custom",
        baseUrl: "http://127.0.0.1:8000/v1",
        hasApiKey: false,
        headerKeys: [],
        builtinModelCount: 0,
        customModels: [{ id: "demo", name: "demo" }],
        totalModelCount: 1,
      },
    ],
    presets: [],
    defaultModel: null,
  });
  vi.spyOn(restApi, "getMcpConfig").mockResolvedValue({
    canWriteProject: true,
    servers: [
      {
        name: "worker",
        enabled: false,
        scope: "global",
        editable: true,
        transport: "http",
        url: "http://127.0.0.1:8080/mcp",
        headerKeys: [],
        envKeys: [],
      },
    ],
  });
  const mcp = vi.spyOn(restApi, "getMcpSettings").mockResolvedValue({
    errorCount: 0,
    servers: [{ name: "worker", enabled: false, state: "disabled", tools: [] }],
  });
  const toggle = vi.spyOn(restApi, "setMcpEnabled").mockResolvedValue({ name: "worker", enabled: true });
  vi.spyOn(restApi, "getPermissions").mockResolvedValue({
    rules: [],
    bashAllowlist: ["ls"],
  });
  const rules = vi.spyOn(restApi, "setPermissions").mockResolvedValue({ rules: [] });

  render(<SettingsPanel projectId="p1" />);
  expect(screen.getByRole("button", { name: "模型&智能体" })).toBeVisible();
  expect(screen.getByRole("button", { name: "连接器&技能" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "默认模型" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "扩展服务" })).not.toBeInTheDocument();
  expect(mcp).not.toHaveBeenCalled();

  // 切到 连接器&技能 并用 Switch 启用
  await user.click(screen.getByRole("button", { name: "连接器&技能" }));
  expect(await screen.findByText("已停用")).toBeVisible();
  await user.click(await screen.findByRole("switch", { name: "启用 worker" }));
  expect(mcp).toHaveBeenCalledWith("p1");
  expect(toggle).toHaveBeenCalledWith("worker", true, "p1");

  // 切到安全与审批，不再显示上传确认阈值，可视化表单展示且可切高级 JSON 保存
  await user.click(screen.getByRole("button", { name: "安全与审批" }));
  expect(await screen.findByText("ls")).toBeVisible();
  expect(screen.queryByText("上传确认阈值")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /高级 JSON/ }));
  const editor = await screen.findByLabelText("审批规则（JSON）");
  fireEvent.change(editor, { target: { value: '{"rules":[],"bashAllowlist":["ls"]}' } });
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(rules).toHaveBeenCalledWith({ rules: [], bashAllowlist: ["ls"] });
});

test("手动添加模型时可填写有效的上下文窗口", async () => {
  const user = userEvent.setup();
  mockAgentAndSkillDefaults();
  const empty = { models: [], defaultModel: null, providers: [], presets: [] };
  vi.spyOn(restApi, "getModelSettings").mockResolvedValue(empty);
  const createProvider = vi.spyOn(restApi, "createModelProvider").mockResolvedValue(empty);

  render(<SettingsPanel projectId="p1" />);
  await screen.findByText("暂无提供商");
  await user.click(screen.getByRole("button", { name: "添加提供商" }));
  const dialog = within(screen.getByRole("dialog"));
  await user.type(dialog.getByLabelText("提供商标识"), "local");
  await user.type(dialog.getByLabelText("接口地址"), "http://127.0.0.1:8000/v1");
  await user.type(dialog.getByLabelText("模型 ID 1"), "local-model");
  const contextWindow = dialog.getByLabelText("上下文窗口 1");
  await user.type(contextWindow, "65536.5");
  await user.click(dialog.getByRole("button", { name: "确认添加" }));
  expect(dialog.getByRole("alert")).toHaveTextContent("上下文窗口必须为正整数");
  expect(createProvider).not.toHaveBeenCalled();

  await user.clear(contextWindow);
  await user.type(contextWindow, "65536");
  await user.click(dialog.getByRole("button", { name: "确认添加" }));
  expect(createProvider).toHaveBeenCalledWith(expect.objectContaining({
    models: [expect.objectContaining({ id: "local-model", contextWindow: 65536 })],
  }));
});

test("模型设置支持添加自定义提供商（含自动获取模型列表）与删除提供商，连接器设置支持新建和删除连接", async () => {
  const user = userEvent.setup();
  mockAgentAndSkillDefaults();
  vi.spyOn(restApi, "getModelSettings").mockResolvedValue({
    models: [],
    providers: [
      {
        id: "old",
        name: "旧提供商",
        kind: "custom",
        baseUrl: "http://127.0.0.1:9000/v1",
        hasApiKey: true,
        headerKeys: [],
        builtinModelCount: 0,
        customModels: [{ id: "m1" }],
        totalModelCount: 1,
      },
    ],
    presets: [],
    defaultModel: null,
  });
  const discover = vi.spyOn(restApi, "discoverProviderModels").mockResolvedValue({
    models: [
      { id: "qwen3-32b", reasoning: true, input: ["text", "image"] },
      { id: "qwen3-8b", contextWindow: 32768 },
      { id: "qwen3-4b" },
    ],
  });
  const createProvider = vi.spyOn(restApi, "createModelProvider").mockResolvedValue({
    models: [{ provider: "vllm", id: "qwen3-32b", name: "qwen3-32b", reasoning: true }],
    providers: [],
    presets: [],
    defaultModel: null,
  });
  const deleteProvider = vi.spyOn(restApi, "deleteModelProvider").mockResolvedValue({
    models: [],
    providers: [],
    presets: [],
    defaultModel: null,
  });

  render(<SettingsPanel projectId="p1" />);
  await screen.findByText("旧提供商");

  // 添加自定义提供商并拉取模型列表
  await user.click(screen.getByRole("button", { name: "添加提供商" }));
  const dialog = screen.getByRole("dialog");
  await user.type(within(dialog).getByLabelText("提供商标识"), "vllm");
  await user.type(within(dialog).getByLabelText("接口地址"), "http://127.0.0.1:8000/v1");
  await user.click(within(dialog).getByRole("button", { name: "获取模型列表" }));
  expect(discover).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: "http://127.0.0.1:8000/v1" }));
  expect(discover.mock.calls[0][0]).not.toHaveProperty("providerId");
  await user.click(await within(dialog).findByRole("button", { name: /导入所选/ }));
  await user.type(within(dialog).getByLabelText("上下文窗口 1"), "65536");
  expect(within(dialog).getByLabelText("上下文窗口 2")).toHaveValue("32768");
  await user.click(within(dialog).getByRole("button", { name: "确认添加" }));
  expect(createProvider).toHaveBeenCalledWith(
    expect.objectContaining({
      id: "vllm",
      baseUrl: "http://127.0.0.1:8000/v1",
      models: [
        expect.objectContaining({ id: "qwen3-32b", reasoning: true, contextWindow: 65536 }),
        expect.objectContaining({ id: "qwen3-8b", contextWindow: 32768 }),
        { id: "qwen3-4b", reasoning: false, input: ["text"] },
      ],
    }),
  );

  // 删除旧提供商（带确认）
  await user.click(screen.getByRole("button", { name: "删除提供商 旧提供商" }));
  const confirm = screen.getByRole("dialog");
  await user.click(within(confirm).getByRole("button", { name: "确认删除" }));
  expect(deleteProvider).toHaveBeenCalledWith("old");

  // 切换到 MCP 页测试新建与删除连接
  vi.spyOn(restApi, "getMcpConfig").mockResolvedValue({
    canWriteProject: true,
    servers: [
      {
        name: "ers",
        enabled: true,
        scope: "global",
        editable: true,
        transport: "http",
        url: "http://127.0.0.1:65530/mcp",
        headerKeys: [],
        envKeys: [],
      },
    ],
  });
  vi.spyOn(restApi, "getMcpSettings").mockResolvedValue({
    errorCount: 0,
    servers: [{ name: "ers", enabled: true, state: "connected", tools: ["flood"] }],
  });
  const createMcp = vi.spyOn(restApi, "createMcpServer").mockResolvedValue({ name: "docs", scope: "project" });
  const deleteMcp = vi.spyOn(restApi, "deleteMcpServer").mockResolvedValue(undefined);

  await user.click(screen.getByRole("button", { name: "连接器&技能" }));
  await screen.findByText("ers");
  await user.click(screen.getByRole("button", { name: "添加连接器" }));
  const mcpDialog = screen.getByRole("dialog");
  expect(within(mcpDialog).getByLabelText("连接器名称")).toHaveAttribute("placeholder", "my-mcp");
  await user.type(within(mcpDialog).getByLabelText("连接器名称"), "docs");
  await user.click(within(mcpDialog).getByRole("button", { name: "仅当前项目" }));
  await user.type(within(mcpDialog).getByLabelText("连接器地址"), "http://127.0.0.1:7000/mcp");
  await user.click(within(mcpDialog).getByRole("button", { name: "确认添加" }));
  expect(createMcp).toHaveBeenCalledWith(
    expect.objectContaining({
      name: "docs",
      scope: "project",
      projectId: "p1",
      transport: "http",
      url: "http://127.0.0.1:7000/mcp",
    }),
  );

  await user.click(screen.getByRole("button", { name: "删除连接器 ers" }));
  const delDialog = screen.getByRole("dialog");
  await user.click(within(delDialog).getByRole("button", { name: "确认删除" }));
  expect(deleteMcp).toHaveBeenCalledWith("ers", "p1");
});

test("审批视图往返保留原始 JSON 草稿，可视化视图使用草稿值保存", async () => {
  const user = userEvent.setup();
  mockAgentAndSkillDefaults();
  vi.spyOn(restApi, "getMcpSettings").mockResolvedValue({ errorCount: 0, servers: [] });
  const saved = { rules: [], bashAllowlist: [] };
  const updated = {
    rules: [{ tool: "write", action: "deny", paths: ["inputs/**"] }],
    bashAllowlist: ["ls"],
  };
  const draft = JSON.stringify(updated, null, 4);
  vi.spyOn(restApi, "getPermissions").mockResolvedValue(saved);
  const save = vi.spyOn(restApi, "setPermissions").mockResolvedValue(updated);
  render(<SettingsPanel projectId="p1" section="permissions" />);

  await user.click(screen.getByRole("button", { name: "高级 JSON" }));
  const editor = screen.getByRole("textbox", { name: "审批规则（JSON）" });
  await waitFor(() => expect(editor).toBeEnabled());
  fireEvent.change(editor, { target: { value: draft } });
  await user.click(screen.getByRole("button", { name: "可视化视图" }));
  expect(screen.queryByRole("spinbutton", { name: "上传确认阈值（MB）" })).not.toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "规则工具 1" })).toHaveValue("write");
  await user.click(screen.getByRole("button", { name: "高级 JSON" }));
  expect(screen.getByRole("textbox", { name: "审批规则（JSON）" })).toHaveValue(draft);

  await user.click(screen.getByRole("button", { name: "可视化视图" }));
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(save).toHaveBeenCalledWith(updated);
});

test("JSON 草稿未写完时保留编辑内容并提示修正", async () => {
  const user = userEvent.setup();
  mockAgentAndSkillDefaults();
  vi.spyOn(restApi, "getMcpSettings").mockResolvedValue({ errorCount: 0, servers: [] });
  vi.spyOn(restApi, "getPermissions").mockResolvedValue({
    rules: [], bashAllowlist: [],
  });
  render(<SettingsPanel projectId="p1" section="permissions" />);

  await user.click(screen.getByRole("button", { name: "高级 JSON" }));
  const editor = screen.getByRole("textbox", { name: "审批规则（JSON）" });
  await waitFor(() => expect(editor).toBeEnabled());
  const draft = '{"rules": [';
  fireEvent.change(editor, { target: { value: draft } });
  await user.click(screen.getByRole("button", { name: "可视化视图" }));

  expect(screen.getByRole("textbox", { name: "审批规则（JSON）" })).toHaveValue(draft);
  expect(screen.getByRole("status")).toHaveTextContent("请修正 JSON 后再切换视图");
});

test("无活动会话时授予信任会刷新已打开的连接器&技能面板", async () => {
  const user = userEvent.setup();
  mockAgentAndSkillDefaults();
  const project = { id: "p1", name: "demo", rootPath: "/tmp/demo", trusted: true, needsTrust: false };
  useSessionStore.setState({ activeSessionId: null, projects: [{ ...project, trusted: false, needsTrust: true }] });
  vi.spyOn(restApi, "getModelSettings").mockResolvedValue({ models: [], defaultModel: null });
  let trusted = false;
  let finishProbe!: () => void;
  const probe = new Promise<void>(resolve => { finishProbe = resolve; });
  vi.spyOn(restApi, "getMcpSettings").mockImplementation(async () => {
    if (trusted) await probe;
    return {
      servers: [{ name: trusted ? "project-worker" : "global-worker", enabled: true, state: "connected", tools: [] }],
      errorCount: 0,
    };
  });
  vi.spyOn(restApi, "setProjectTrust").mockImplementation(async () => {
    trusted = true;
    return project;
  });
  vi.spyOn(restApi, "listProjects").mockResolvedValue([project]);
  vi.spyOn(restApi, "getMcpConfig").mockResolvedValue({ canWriteProject: false, servers: [] });
  render(<SettingsPanel projectId="p1" />);
  await user.click(screen.getByRole("button", { name: "连接器&技能" }));
  expect(await screen.findByText("global-worker")).toBeVisible();
  await act(async () => {
    expect(await useSessionStore.getState().trustProject("p1", true)).toBe(true);
  });
  expect(screen.queryByText("global-worker")).not.toBeInTheDocument();
  await act(async () => { finishProbe(); });
  expect(await screen.findByText("project-worker")).toBeVisible();
  expect(useSessionStore.getState().mcpSummary).toEqual({ online: 1, total: 1, errorCount: 0 });
});

test("地图设置支持配置、显隐切换、保存默认样式与清除天地图 API Key，且不泄露技术路径", async () => {
  const user = userEvent.setup();
  mockAgentAndSkillDefaults();
  useMapStore.getState().resetSettings();
  let current = {
    tiandituToken: null as string | null,
    tiandituTokenSource: "none" as "config" | "env" | "none",
    tiandituStyle: "img" as "img" | "vec",
  };
  vi.spyOn(restApi, "getModelSettings").mockResolvedValue({ models: [], defaultModel: null });
  vi.spyOn(restApi, "getMapSettings").mockImplementation(async () => ({ ...current }));
  const setMap = vi.spyOn(restApi, "setMapSettings").mockImplementation(async (payload) => {
    if ("tiandituToken" in payload) {
      current = {
        ...current,
        tiandituToken: payload.tiandituToken ?? null,
        tiandituTokenSource: payload.tiandituToken ? "config" : "none",
      };
    }
    if (payload.tiandituStyle) {
      current = { ...current, tiandituStyle: payload.tiandituStyle };
    }
    return { ...current };
  });

  render(<SettingsPanel projectId="p1" />);
  await user.click(screen.getByRole("button", { name: "地图" }));

  expect(await screen.findByText("未配置")).toBeVisible();
  const applyLink = screen.getByRole("link", { name: /申请 API Key/ });
  expect(applyLink).toHaveAttribute("href", "http://lbs.tianditu.gov.cn");
  expect(screen.queryByText(/rspi\.json|\/api\/settings\/map|RSPI_TIANDITU_TOKEN/)).not.toBeInTheDocument();

  const keyInput = screen.getByLabelText("天地图 API Key");
  expect(keyInput).toHaveAttribute("type", "password");
  await user.type(keyInput, "tdt-secret-001");
  await user.click(screen.getByRole("button", { name: "显示 API Key" }));
  expect(keyInput).toHaveAttribute("type", "text");

  await user.click(screen.getByRole("radio", { name: /矢量/ }));
  await user.click(screen.getByRole("button", { name: "保存" }));

  expect(setMap).toHaveBeenCalledWith({ tiandituToken: "tdt-secret-001", tiandituStyle: "vec" });
  expect(await screen.findByText("已配置")).toBeVisible();
  expect(useMapStore.getState().tiandituToken).toBe("tdt-secret-001");
  expect(useMapStore.getState().tiandituStyle).toBe("vec");

  await user.click(screen.getByRole("button", { name: "清除" }));
  expect(setMap).toHaveBeenLastCalledWith({ tiandituToken: null });
  expect(await screen.findByText("未配置")).toBeVisible();
  expect(useMapStore.getState().tiandituToken).toBeNull();

  dispatchServerMessage("s1", {
    type: "project_change",
    change: { customType: "rspi-settings", data: { section: "map" } },
  });
  expect(useWorkspaceStore.getState().versions["settings/map"]).toBeGreaterThan(0);
});

test("模型&智能体页支持子智能体新建/恢复默认/删除以及主智能体通用设置保存且不泄露技术路径", async () => {
  const user = userEvent.setup();
  mockAgentAndSkillDefaults();
  vi.spyOn(restApi, "getModelSettings").mockResolvedValue({
    models: [{ id: "gpt-4o", name: "GPT-4o", provider: "openai", input: ["text", "image"] }],
    providers: [
      {
        id: "openai",
        name: "OpenAI",
        kind: "preset",
        hasApiKey: true,
        headerKeys: [],
        builtinModelCount: 1,
        customModels: [],
        totalModelCount: 1,
      },
    ],
    presets: [],
    defaultModel: { provider: "openai", modelId: "gpt-4o" },
  });
  vi.spyOn(restApi, "getMcpSettings").mockResolvedValue({ errorCount: 0, servers: [] });
  vi.spyOn(restApi, "listSubagents").mockResolvedValue({
    canWriteProject: true,
    roles: [
      {
        name: "data-inspector",
        description: "影像质检角色",
        tools: ["read", "geo_inspect"],
        maxTurns: 16,
        prompt: "检查坐标系与有效像元",
        scope: "global",
        builtin: true,
        customized: true,
        overriddenByProject: false,
        editable: true,
        deletable: false,
      },
      {
        name: "sar-helper",
        description: "SAR 专员",
        tools: ["read", "geo_*"],
        maxTurns: 20,
        prompt: "分析雷达后向散射",
        scope: "project",
        builtin: false,
        customized: true,
        overriddenByProject: false,
        editable: true,
        deletable: true,
      },
    ],
  });
  const createSub = vi.spyOn(restApi, "createSubagent").mockResolvedValue({
    name: "ndvi-agent",
    description: "植被指数专员",
    tools: ["read", "ls", "geo_inspect", "geo_*"],
    maxTurns: 18,
    prompt: "计算 NDVI 并核验质量",
    scope: "project",
    builtin: false,
    customized: true,
    overriddenByProject: false,
    editable: true,
    deletable: true,
  });
  const resetSub = vi.spyOn(restApi, "resetSubagent").mockResolvedValue({
    name: "data-inspector",
    description: "影像质检角色",
    tools: ["read", "geo_inspect"],
    maxTurns: 16,
    prompt: "默认指令",
    scope: "global",
    builtin: true,
    customized: false,
    overriddenByProject: false,
    editable: true,
    deletable: false,
  });
  const deleteSub = vi.spyOn(restApi, "deleteSubagent").mockResolvedValue(undefined);
  const saveAgent = vi.spyOn(restApi, "updateAgentSettings").mockResolvedValue({
    roles: { vision: null },
    subagent: { maxConcurrency: 2 },
    language: "zh-CN",
    memory: { reflectOnSessionEnd: true },
    systemPrompt: "自定义系统指令",
    systemPromptCustomized: true,
  });

  render(<SettingsPanel projectId="p1" section="model" />);
  expect(await screen.findByText("data-inspector")).toBeVisible();
  expect(screen.getByText("sar-helper")).toBeVisible();
  expect(screen.queryByText(/SYSTEM\.md|\.pi\/agents|rspi\.json/)).not.toBeInTheDocument();
  expect(screen.queryByText("会话命名模型")).not.toBeInTheDocument();
  expect(screen.queryByText("上下文压缩模型")).not.toBeInTheDocument();
  expect(screen.queryByText("单次最大任务数")).not.toBeInTheDocument();
  expect(screen.queryByText("图像保留张数")).not.toBeInTheDocument();
  expect(screen.queryByText("图像淘汰缓冲")).not.toBeInTheDocument();

  // 新建子智能体并通过 ToolMultiPicker 勾选工具
  await user.click(screen.getByRole("button", { name: "新建子智能体" }));
  const subDialog = screen.getByRole("dialog");
  await user.type(within(subDialog).getByLabelText("子智能体名称"), "ndvi-agent");
  await user.type(within(subDialog).getByLabelText("子智能体简介"), "植被指数专员");
  await user.clear(within(subDialog).getByLabelText("子智能体最大轮数"));
  await user.type(within(subDialog).getByLabelText("子智能体最大轮数"), "18");
  const toolInput = within(subDialog).getByLabelText("添加工具权限");
  await user.click(toolInput);
  await user.click(await within(subDialog).findByRole("option", { name: /geo_\*/ }));
  await user.type(within(subDialog).getByLabelText("子智能体系统提示词"), "计算 NDVI 并核验质量");
  await user.click(within(subDialog).getByRole("button", { name: "确认新建" }));
  expect(createSub).toHaveBeenCalledWith(
    expect.objectContaining({
      name: "ndvi-agent",
      scope: "project",
      projectId: "p1",
      maxTurns: 18,
      tools: expect.arrayContaining(["geo_*"]),
    }),
  );

  // 恢复默认内置子智能体 + 删除项目子智能体
  await user.click(screen.getByRole("button", { name: "恢复默认 data-inspector" }));
  expect(resetSub).toHaveBeenCalledWith("data-inspector");
  await user.click(screen.getByRole("button", { name: "删除子智能体 sar-helper" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认删除" }));
  expect(deleteSub).toHaveBeenCalledWith("sar-helper", "project", "p1");

  // 修改主智能体设置并保存（未自定义时恢复默认按钮不可见）
  expect(screen.queryByRole("button", { name: "恢复默认" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("switch", { name: "会话结束自动提炼经验" }));
  const promptArea = screen.getByLabelText("系统提示词");
  fireEvent.change(promptArea, { target: { value: "自定义系统指令" } });
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(saveAgent).toHaveBeenCalledWith(
    expect.objectContaining({
      memory: { reflectOnSessionEnd: true },
      systemPrompt: "自定义系统指令",
    }),
  );
});

test("系统提示词已自定义时显示恢复默认按钮，重置期间禁用保存且无其他改动时恢复禁用", async () => {
  const user = userEvent.setup();
  mockAgentAndSkillDefaults();
  vi.spyOn(restApi, "getModelSettings").mockResolvedValue({ models: [], defaultModel: null });
  let currentSettings = {
    roles: { vision: null },
    subagent: { maxConcurrency: 4 },
    language: "zh-CN",
    memory: { reflectOnSessionEnd: false },
    systemPrompt: "用户自定义系统提示词",
    systemPromptCustomized: true,
  };
  vi.spyOn(restApi, "getAgentSettings").mockImplementation(async () => ({ ...currentSettings }));
  let resolveReset!: (value: typeof currentSettings) => void;
  const resetPrompt = vi.spyOn(restApi, "resetSystemPrompt").mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveReset = resolve;
      }),
  );
  const saveAgent = vi.spyOn(restApi, "updateAgentSettings").mockResolvedValue(currentSettings);

  render(<SettingsPanel projectId="p1" section="model" />);
  const resetBtn = await screen.findByRole("button", { name: "恢复默认" });
  const saveBtn = screen.getByRole("button", { name: "保存" });
  expect(resetBtn).toBeEnabled();
  expect(saveBtn).toBeDisabled();

  // 先修改系统提示词使表单变为脏态，再点击恢复默认
  fireEvent.change(screen.getByLabelText("系统提示词"), { target: { value: "临时编辑提示词" } });
  expect(saveBtn).toBeEnabled();

  await user.click(resetBtn);
  expect(resetPrompt).toHaveBeenCalledTimes(1);
  // 重置请求进行中禁止保存，防止并发写回
  expect(saveBtn).toBeDisabled();
  expect(saveAgent).not.toHaveBeenCalled();

  currentSettings = {
    ...currentSettings,
    systemPrompt: "内置系统提示词",
    systemPromptCustomized: false,
  };
  await act(async () => {
    resolveReset(currentSettings);
  });

  expect(await screen.findByText("已恢复默认系统提示词")).toBeVisible();
  expect(screen.getByLabelText("系统提示词")).toHaveValue("内置系统提示词");
  expect(saveBtn).toBeDisabled();
});

test("预设厂商发现为空提示未发现新的附加模型，且内置数为 0 时展示兜底说明；新建自定义填既有 ID 不传 providerId", async () => {
  const user = userEvent.setup();
  mockAgentAndSkillDefaults();
  vi.spyOn(restApi, "getModelSettings").mockResolvedValue({
    models: [],
    providers: [],
    presets: [
      {
        id: "openai",
        name: "OpenAI",
        api: "openai-completions",
        baseUrl: "https://api.openai.com/v1",
        modelCount: 0,
        added: false,
      },
    ],
    defaultModel: null,
  });
  const discover = vi.spyOn(restApi, "discoverProviderModels").mockResolvedValue({ models: [] });

  render(<SettingsPanel projectId="p1" section="model" />);
  await screen.findByText("暂无提供商");

  await user.click(screen.getByRole("button", { name: "添加提供商" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText("内置模型能力由提供商自动提供")).toBeVisible();

  await user.click(dialog.getByRole("button", { name: "获取模型列表" }));
  expect(discover).toHaveBeenCalledWith(
    expect.objectContaining({
      baseUrl: "https://api.openai.com/v1",
      providerId: "openai",
    }),
  );
  expect(await dialog.findByRole("alert")).toHaveTextContent("未发现新的附加模型");

  // 切换到自定义服务并输入与已有预设同名的草稿 ID：不携带 providerId
  discover.mockClear();
  await user.click(dialog.getByRole("button", { name: "自定义服务" }));
  await user.type(dialog.getByLabelText("提供商标识"), "openai");
  await user.type(dialog.getByLabelText("接口地址"), "http://127.0.0.1:8088/v1");
  await user.click(dialog.getByRole("button", { name: "获取模型列表" }));
  expect(discover).toHaveBeenCalledWith({
    baseUrl: "http://127.0.0.1:8088/v1",
    api: "openai-completions",
  });
  expect(discover.mock.calls[0][0]).not.toHaveProperty("providerId");
  expect(await dialog.findByRole("alert")).toHaveTextContent("未发现可用模型");
});

test("预设厂商展示内置能力只读说明与附加模型且不传空 models；自定义服务保留手动能力开关与 local-vllm 占位符", async () => {
  const user = userEvent.setup();
  mockAgentAndSkillDefaults();
  const emptyModels = {
    models: [],
    providers: [
      {
        id: "anthropic",
        name: "Anthropic",
        kind: "preset" as const,
        baseUrl: "https://api.anthropic.com",
        hasApiKey: true,
        headerKeys: [],
        builtinModelCount: 8,
        customModels: [],
        totalModelCount: 8,
      },
    ],
    presets: [
      {
        id: "openrouter",
        name: "OpenRouter",
        api: "openai-completions",
        baseUrl: "https://openrouter.ai/api/v1",
        modelCount: 15,
        added: false,
      },
      {
        id: "anthropic",
        name: "Anthropic",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        modelCount: 8,
        added: true,
      },
    ],
    defaultModel: null,
  };
  vi.spyOn(restApi, "getModelSettings").mockResolvedValue(emptyModels);
  const discover = vi.spyOn(restApi, "discoverProviderModels").mockResolvedValue({
    models: [{ id: "vendor/new-vl-model", reasoning: true, input: ["text", "image"] }],
  });
  const createProvider = vi.spyOn(restApi, "createModelProvider").mockResolvedValue(emptyModels);
  const updateProvider = vi.spyOn(restApi, "updateModelProvider").mockResolvedValue(emptyModels);

  render(<SettingsPanel projectId="p1" section="model" />);
  await screen.findByText("Anthropic");

  // 1. 新建预设厂商：展示只读内置模型说明与「附加模型」，无目录模型视觉/推理开关；发现时始终传 providerId
  await user.click(screen.getByRole("button", { name: "添加提供商" }));
  let dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText("已内置 15 个模型，能力由提供商自动提供")).toBeVisible();
  expect(dialog.getByText("附加模型")).toBeVisible();
  expect(dialog.queryByRole("button", { name: /视觉输入/ })).not.toBeInTheDocument();
  expect(dialog.queryByRole("button", { name: /深度推理/ })).not.toBeInTheDocument();

  await user.type(dialog.getByLabelText("API Key"), "sk-or-test");
  await user.click(dialog.getByRole("button", { name: "获取模型列表" }));
  expect(discover).toHaveBeenCalledWith(
    expect.objectContaining({
      baseUrl: "https://openrouter.ai/api/v1",
      providerId: "openrouter",
    }),
  );

  // 不导入附加模型直接提交：payload 不含 models 字段
  await user.click(dialog.getByRole("button", { name: "确认添加" }));
  expect(createProvider).toHaveBeenCalledTimes(1);
  expect(createProvider.mock.calls[0][0]).not.toHaveProperty("models");

  // 2. 编辑已有预设厂商（无附加模型）：展示 builtinModelCount=8 且保存不传 models
  await user.click(screen.getByRole("button", { name: "编辑提供商 Anthropic" }));
  dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText("已内置 8 个模型，能力由提供商自动提供")).toBeVisible();
  expect(dialog.queryByRole("button", { name: /视觉输入/ })).not.toBeInTheDocument();
  await user.click(dialog.getByRole("button", { name: "保存" }));
  expect(updateProvider).toHaveBeenCalledTimes(1);
  expect(updateProvider.mock.calls[0][1]).not.toHaveProperty("models");

  // 3. 预设厂商通过发现导入目录外附加模型，保留后端解析能力并支持手工微调后提交 models
  await user.click(screen.getByRole("button", { name: "编辑提供商 Anthropic" }));
  dialog = within(screen.getByRole("dialog"));
  await user.click(dialog.getByRole("button", { name: "获取模型列表" }));
  await user.click(await dialog.findByRole("button", { name: /导入所选/ }));
  const visionToggle = dialog.getByRole("button", { name: "视觉输入 1" });
  expect(visionToggle).toHaveAttribute("aria-pressed", "true");
  expect(dialog.getByRole("button", { name: "深度推理 1" })).toHaveAttribute("aria-pressed", "true");
  await user.click(visionToggle);
  expect(visionToggle).toHaveAttribute("aria-pressed", "false");
  await user.click(dialog.getByRole("button", { name: "保存" }));
  expect(updateProvider).toHaveBeenLastCalledWith(
    "anthropic",
    expect.objectContaining({
      models: [{ id: "vendor/new-vl-model", reasoning: true, input: ["text"] }],
    }),
  );

  // 4. 切换到自定义服务：保留手动视觉/推理开关，提供商标识占位符为 local-vllm
  await user.click(screen.getByRole("button", { name: "添加提供商" }));
  dialog = within(screen.getByRole("dialog"));
  await user.click(dialog.getByRole("button", { name: "自定义服务" }));
  expect(dialog.getByLabelText("提供商标识")).toHaveAttribute("placeholder", "local-vllm");
  expect(dialog.getByRole("button", { name: "视觉输入 1" })).toBeVisible();
  expect(dialog.getByRole("button", { name: "深度推理 1" })).toBeVisible();
  expect(dialog.queryByText(/能力由提供商自动提供/)).not.toBeInTheDocument();
});

test("连接器&技能页支持技能启停、新建编辑删除与本地文件导入", async () => {
  const user = userEvent.setup();
  mockAgentAndSkillDefaults();
  vi.spyOn(restApi, "getMcpConfig").mockResolvedValue({ canWriteProject: true, servers: [] });
  vi.spyOn(restApi, "getMcpSettings").mockResolvedValue({ errorCount: 0, servers: [] });
  vi.spyOn(restApi, "listSkills").mockResolvedValue({
    canWriteProject: true,
    skills: [
      {
        id: "sk-1",
        name: "flood-mapping",
        description: "水体与洪水提取工作流",
        scope: "project",
        origin: "managed",
        enabled: true,
        disableModelInvocation: false,
        editable: true,
        deletable: true,
        toggleable: true,
        fileCount: 2,
        shadowedByProject: false,
      },
    ],
  });
  const toggleSkill = vi.spyOn(restApi, "setSkillEnabled").mockResolvedValue({ id: "sk-1", enabled: false });
  const createSkill = vi.spyOn(restApi, "createSkill").mockResolvedValue({
    id: "sk-2",
    name: "ndvi-check",
    description: "植被核验",
    scope: "project",
    origin: "managed",
    enabled: true,
    disableModelInvocation: false,
    editable: true,
    deletable: true,
    toggleable: true,
    fileCount: 1,
    shadowedByProject: false,
  });
  const importSkill = vi.spyOn(restApi, "importSkill").mockResolvedValue({
    id: "sk-3",
    name: "imported-skill",
    description: "导入技能",
    scope: "project",
    origin: "managed",
    enabled: true,
    disableModelInvocation: false,
    editable: true,
    deletable: true,
    toggleable: true,
    fileCount: 1,
    shadowedByProject: false,
  });
  const deleteSkill = vi.spyOn(restApi, "deleteSkill").mockResolvedValue(undefined);

  render(<SettingsPanel projectId="p1" section="mcp" />);
  expect(await screen.findByText("flood-mapping")).toBeVisible();
  expect(screen.queryByText(/\.pi\/skills|settings\.json|SKILL\.md/)).not.toBeInTheDocument();

  // 停用技能
  await user.click(screen.getByRole("switch", { name: "停用技能 flood-mapping" }));
  expect(toggleSkill).toHaveBeenCalledWith("sk-1", false, "p1");

  // 新建技能
  await user.click(screen.getByRole("button", { name: "新建技能" }));
  const createDialog = screen.getByRole("dialog");
  await user.type(within(createDialog).getByLabelText("技能名称"), "ndvi-check");
  await user.type(within(createDialog).getByLabelText("技能描述"), "植被核验");
  await user.type(within(createDialog).getByLabelText("技能指令"), "# 步骤\n检查红波段和近红外波段");
  await user.click(within(createDialog).getByRole("button", { name: "确认新建" }));
  expect(createSkill).toHaveBeenCalledWith(
    expect.objectContaining({
      name: "ndvi-check",
      description: "植被核验",
      scope: "project",
      projectId: "p1",
    }),
  );

  // 导入单个 Markdown 技能文件
  await user.click(screen.getByRole("button", { name: "导入" }));
  const importDialog = screen.getByRole("dialog");
  await user.click(within(importDialog).getByRole("button", { name: "单个文件" }));
  const fileInput = within(importDialog).getByLabelText("选择技能文件");
  const mdFile = new File(["# 导入技能\n执行步骤"], "imported-skill.md", { type: "text/markdown" });
  fireEvent.change(fileInput, { target: { files: [mdFile] } });
  await user.click(within(importDialog).getByRole("button", { name: "确认导入" }));
  expect(importSkill).toHaveBeenCalledTimes(1);
  const uploadedForm = importSkill.mock.calls[0][0];
  expect(uploadedForm.get("scope")).toBe("project");
  expect(uploadedForm.get("projectId")).toBe("p1");
  expect(uploadedForm.get("paths")).toBe("imported-skill.md");

  // 删除技能
  await user.click(screen.getByRole("button", { name: "删除技能 flood-mapping" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认删除" }));
  expect(deleteSkill).toHaveBeenCalledWith("sk-1", "p1");
});

test("技能详情读取失败时禁止保存，关闭后忽略旧请求并保留当前技能正文", async () => {
  const user = userEvent.setup();
  const first: SkillDetail = {
    id: "sk-1",
    name: "first-skill",
    description: "第一项",
    content: "第一项原指令",
    scope: "project",
    origin: "managed",
    enabled: true,
    disableModelInvocation: false,
    editable: true,
    deletable: true,
    toggleable: true,
    fileCount: 1,
    shadowedByProject: false,
  };
  const second = { ...first, id: "sk-2", name: "second-skill", description: "第二项", content: "第二项原指令" };
  let deliver!: (skill: SkillDetail) => void;
  vi.spyOn(restApi, "getMcpConfig").mockResolvedValue({ canWriteProject: true, servers: [] });
  vi.spyOn(restApi, "getMcpSettings").mockResolvedValue({ errorCount: 0, servers: [] });
  vi.spyOn(restApi, "listSkills").mockResolvedValue({ canWriteProject: true, skills: [first, second] });
  vi.spyOn(restApi, "getSkill")
    .mockRejectedValueOnce(new Error("技能暂不可读取"))
    .mockReturnValueOnce(new Promise((resolve) => { deliver = resolve; }))
    .mockResolvedValueOnce(second);
  const update = vi.spyOn(restApi, "updateSkill").mockResolvedValue(second);

  render(<SettingsPanel projectId="p1" section="mcp" />);
  const editFirst = await screen.findByRole("button", { name: "编辑技能 first-skill" });
  await user.click(editFirst);
  let dialog = within(screen.getByRole("dialog"));
  expect(await dialog.findByRole("alert")).toHaveTextContent("技能暂不可读取");
  const save = dialog.getByRole("button", { name: "保存" });
  expect(save).toBeDisabled();
  fireEvent.submit(save.closest("form")!);
  expect(update).not.toHaveBeenCalled();
  await user.click(dialog.getByRole("button", { name: "取消" }));

  await user.click(editFirst);
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消" }));
  await user.click(screen.getByRole("button", { name: "编辑技能 second-skill" }));
  dialog = within(screen.getByRole("dialog"));
  await dialog.findByDisplayValue(second.content);
  await act(async () => deliver(first));
  expect(dialog.getByLabelText("技能指令")).toHaveValue(second.content);

  fireEvent.change(dialog.getByLabelText("技能描述"), { target: { value: "更新描述" } });
  await user.click(dialog.getByRole("button", { name: "保存" }));
  expect(update).toHaveBeenCalledExactlyOnceWith(second.id, {
    description: "更新描述",
    content: second.content,
    disableModelInvocation: false,
    projectId: "p1",
  });
});

test("安全与审批工具选择器支持搜索过滤、点选、异步并入连接器工具与自由输入通配模式", async () => {
  const user = userEvent.setup();
  mockAgentAndSkillDefaults();
  vi.spyOn(restApi, "getPermissions").mockResolvedValue({
    rules: [],
    bashAllowlist: ["ls"],
  });
  vi.spyOn(restApi, "getMcpSettings").mockResolvedValue({
    errorCount: 0,
    servers: [{ name: "my-mcp", enabled: true, state: "connected", tools: ["flood_extract"] }],
  });
  const savePerms = vi.spyOn(restApi, "setPermissions").mockResolvedValue({ rules: [] });

  render(<SettingsPanel projectId="p1" section="permissions" />);
  await screen.findByText("ls");

  // 新增两条规则：第 1 条从下拉搜索点选在线 MCP 工具，第 2 条自由输入自定义通配符
  await user.click(screen.getByRole("button", { name: "新增规则" }));
  const tool1 = screen.getByRole("textbox", { name: "规则工具 1" });
  await user.click(tool1);
  const mcpOption = await screen.findByRole("option", { name: /mcp__my_mcp__flood_extract/ });
  await user.click(mcpOption);
  expect(tool1).toHaveValue("mcp__my_mcp__flood_extract");

  await user.click(screen.getByRole("button", { name: "新增规则" }));
  const tool2 = screen.getByRole("textbox", { name: "规则工具 2" });
  await user.type(tool2, "mcp__custom__*");
  expect(screen.getByRole("option", { name: /自定义模式/ })).toBeVisible();
  await user.keyboard("{Escape}");

  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(savePerms).toHaveBeenCalledWith({
    rules: [
      { tool: "mcp__my_mcp__flood_extract", action: "ask" },
      { tool: "mcp__custom__*", action: "ask" },
    ],
    bashAllowlist: ["ls"],
  });
});

test("外观设置页支持切换主题与动态背景并写入 appearanceStore", async () => {
  const user = userEvent.setup();
  useAppearanceStore.setState({
    theme: "system",
    motion: "full",
    resolvedTheme: "light",
    autoDegraded: false,
  });

  render(<SettingsPanel projectId="p1" section="appearance" />);

  const themeGroup = screen.getByRole("radiogroup", { name: "主题" });
  const motionGroup = screen.getByRole("radiogroup", { name: "动态背景" });

  await user.click(within(themeGroup).getByRole("radio", { name: "深色" }));
  expect(useAppearanceStore.getState().theme).toBe("dark");
  expect(useAppearanceStore.getState().resolvedTheme).toBe("dark");

  await user.click(within(motionGroup).getByRole("radio", { name: "静态" }));
  expect(useAppearanceStore.getState().motion).toBe("static");

  await user.click(within(motionGroup).getByRole("radio", { name: "关闭" }));
  expect(useAppearanceStore.getState().motion).toBe("off");
});

test("设置面板各分页标题栏与面板共享透明底色，且独立于下方滚动容器", async () => {
  const user = userEvent.setup();
  mockAgentAndSkillDefaults();
  vi.spyOn(restApi, "getModelSettings").mockResolvedValue({
    models: [],
    defaultModel: null,
    providers: [],
    presets: [],
  });
  vi.spyOn(restApi, "getMcpConfig").mockResolvedValue({ canWriteProject: false, servers: [] });
  vi.spyOn(restApi, "getMcpSettings").mockResolvedValue({ errorCount: 0, servers: [] });
  vi.spyOn(restApi, "getMapSettings").mockResolvedValue({
    tiandituToken: null,
    tiandituTokenSource: "none",
    tiandituStyle: "img",
  });
  vi.spyOn(restApi, "getPermissions").mockResolvedValue({
    rules: [],
    bashAllowlist: [],
  });
  vi.spyOn(restApi, "getMemory").mockResolvedValue({ file: "project.md", content: "" });

  render(<SettingsPanel projectId="p1" />);

  for (const label of ["模型&智能体", "连接器&技能", "地图", "安全与审批", "项目记忆"]) {
    await user.click(screen.getByRole("button", { name: label }));
    const heading = screen.getByRole("heading", { level: 3, name: label });
    const headerBar = heading.parentElement!;
    expect(headerBar.className).not.toMatch(/\bbg-|\bsticky-glass-bar\b|\bsticky\b/);
    expect(heading.closest(".overflow-y-auto")).toBeNull();
    expect(headerBar.nextElementSibling).toHaveClass("overflow-y-auto");
  }
});

test("审批规则删除首行或中间行时保持剩余行稳定 key、输入值及焦点，且保存载荷无多余字段", async () => {
  const user = userEvent.setup();
  mockAgentAndSkillDefaults();
  vi.spyOn(restApi, "getMcpSettings").mockResolvedValue({ errorCount: 0, servers: [] });
  vi.spyOn(restApi, "getPermissions").mockResolvedValue({
    rules: [
      { tool: "read", action: "allow", paths: ["inputs/**"] },
      { tool: "write", action: "ask", paths: ["outputs/**"] },
      { tool: "bash", action: "deny", paths: ["tmp/**"] },
    ],
    bashAllowlist: [],
  });
  const save = vi.spyOn(restApi, "setPermissions").mockResolvedValue({
    rules: [
      { tool: "write", action: "ask", paths: ["outputs/**"] },
      { tool: "bash", action: "deny", paths: ["tmp/**"] },
    ],
    bashAllowlist: [],
  });

  render(<SettingsPanel projectId="p1" section="permissions" />);
  const row3Tool = await screen.findByRole("textbox", { name: "规则工具 3" });
  expect(screen.getByRole("textbox", { name: "规则工具 2" })).toHaveValue("write");
  expect(row3Tool).toHaveValue("bash");

  act(() => row3Tool.focus());
  // 直接点击第一行删除按钮，避免移走 DOM 输入焦点后再断言行节点未重建
  fireEvent.click(screen.getByRole("button", { name: "删除规则 1" }));

  const shiftedRow1 = screen.getByRole("textbox", { name: "规则工具 1" });
  const shiftedRow2 = screen.getByRole("textbox", { name: "规则工具 2" });
  expect(shiftedRow1).toHaveValue("write");
  expect(shiftedRow2).toBe(row3Tool);
  expect(shiftedRow2).toHaveValue("bash");

  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(save).toHaveBeenCalledWith({
    rules: [
      { tool: "write", action: "ask", paths: ["outputs/**"] },
      { tool: "bash", action: "deny", paths: ["tmp/**"] },
    ],
    bashAllowlist: [],
  });
});

test("模型与请求头列表删除首行或中间行时保留其余输入节点与值，提交载荷整洁", async () => {
  const user = userEvent.setup();
  mockAgentAndSkillDefaults();
  vi.spyOn(restApi, "getMcpConfig").mockResolvedValue({ canWriteProject: true, servers: [] });
  vi.spyOn(restApi, "getMcpSettings").mockResolvedValue({ errorCount: 0, servers: [] });
  vi.spyOn(restApi, "getModelSettings").mockResolvedValue({
    models: [],
    providers: [],
    presets: [],
    defaultModel: null,
  });
  const createProvider = vi.spyOn(restApi, "createModelProvider").mockResolvedValue({
    models: [],
    providers: [],
    presets: [],
    defaultModel: null,
  });

  render(<SettingsPanel projectId="p1" />);
  await user.click(await screen.findByRole("button", { name: "添加提供商" }));
  const dialog = screen.getByRole("dialog");

  await user.type(within(dialog).getByLabelText("提供商标识"), "stable-p");
  await user.type(within(dialog).getByLabelText("接口地址"), "http://127.0.0.1:8000/v1");

  const addButtons = within(dialog).getAllByRole("button", { name: "添加" });
  const addModelBtn = addButtons[0];
  const addHeaderBtn = addButtons[1];
  await user.click(addModelBtn);
  await user.click(addModelBtn);
  await user.click(addModelBtn);
  await user.type(within(dialog).getByLabelText("模型 ID 1"), "m1");
  await user.type(within(dialog).getByLabelText("模型 ID 2"), "m2");
  const model3Input = within(dialog).getByLabelText("模型 ID 3");
  await user.type(model3Input, "m3");

  await user.click(addHeaderBtn);
  await user.click(addHeaderBtn);
  await user.click(addHeaderBtn);
  await user.type(within(dialog).getByLabelText("请求头名称 1"), "X-One");
  await user.type(within(dialog).getByLabelText("请求头值 1"), "v1");
  await user.type(within(dialog).getByLabelText("请求头名称 2"), "X-Two");
  await user.type(within(dialog).getByLabelText("请求头值 2"), "v2");
  const header3KeyInput = within(dialog).getByLabelText("请求头名称 3");
  await user.type(header3KeyInput, "X-Three");
  await user.type(within(dialog).getByLabelText("请求头值 3"), "v3");

  // 删除模型首行与请求头中间行，验证复用 DOM 节点与剩余输入值不偏移
  fireEvent.click(within(dialog).getByRole("button", { name: "移除模型 1" }));
  expect(within(dialog).getByLabelText("模型 ID 1")).toHaveValue("m2");
  expect(within(dialog).getByLabelText("模型 ID 2")).toBe(model3Input);
  expect(within(dialog).getByLabelText("模型 ID 2")).toHaveValue("m3");

  fireEvent.click(within(dialog).getByRole("button", { name: "删除请求头 2" }));
  expect(within(dialog).getByLabelText("请求头名称 1")).toHaveValue("X-One");
  expect(within(dialog).getByLabelText("请求头名称 2")).toBe(header3KeyInput);
  expect(within(dialog).getByLabelText("请求头名称 2")).toHaveValue("X-Three");
  expect(within(dialog).getByLabelText("请求头值 2")).toHaveValue("v3");

  await user.click(within(dialog).getByRole("button", { name: "确认添加" }));
  expect(createProvider).toHaveBeenCalledWith(
    expect.objectContaining({
      id: "stable-p",
      models: [
        { id: "m2", reasoning: false, input: ["text"] },
        { id: "m3", reasoning: false, input: ["text"] },
      ],
      headers: { "X-One": "v1", "X-Three": "v3" },
    }),
  );
});
