import type { GeoAsset, Plan, SessionEntry } from "@rspi/protocol";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { WorkspacePanel } from "@/app/workspace-panel";
import { ToolCardHost } from "@/chat/tool-registry";
import { MapPanel } from "@/map/map-panel";
import { dispatchServerMessage, replayCustomEntries } from "@/protocol/event-router";
import { createRestApi, restApi } from "@/protocol/rest";
import { useAssetStore } from "@/stores/asset-store";
import { openMapAsset, useMapStore } from "@/stores/map-store";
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
  useAssetStore.getState().reset();
  usePlanStore.getState().reset();
  useMapStore.getState().reset();
  useWorkspaceStore.setState({ versions: {}, fileReference: null, mapRequest: 0 });
  useSessionStore.setState({ activeProjectId: "p1" });
});
afterEach(() => vi.restoreAllMocks());

test("首次打开资产面板读取项目账本，实时条目优先于在途快照", async () => {
  let deliver!: (assets: GeoAsset[]) => void;
  const read = vi.spyOn(restApi, "listAssets").mockReturnValue(new Promise((resolve) => { deliver = resolve; }));
  const stale = { assetId: "a1", kind: "raster", localPath: "inputs/old.tif" } as const;
  useAssetStore.getState().hydrateAssets([stale]);
  const onTabChange = vi.fn();
  const panel = render(<WorkspacePanel activeTab="plan" onTabChange={onTabChange} />);
  expect(read).not.toHaveBeenCalled();
  panel.rerender(<WorkspacePanel activeTab="assets" onTabChange={onTabChange} />);
  expect(read).toHaveBeenCalledWith("p1");
  act(() => replayCustomEntries([entry("rspi-asset", { ...stale, localPath: "inputs/live.tif" })], "live"));
  await act(async () => deliver([stale, { assetId: "a2", kind: "raster", localPath: "inputs/other-session.tif" }]));
  expect(screen.getByText("live.tif")).toBeVisible();
  expect(screen.getByText("other-session.tif")).toBeVisible();
  expect(screen.queryByText("old.tif")).toBeNull();
});

test("切换项目后丢弃上一项目的资产响应，当前请求失败可重试", async () => {
  let deliver!: (assets: GeoAsset[]) => void;
  const read = vi.spyOn(restApi, "listAssets")
    .mockReturnValueOnce(new Promise((resolve) => { deliver = resolve; }))
    .mockRejectedValueOnce(new Error("账本暂不可用"))
    .mockResolvedValueOnce([{ assetId: "a1", kind: "raster", localPath: "inputs/current.tif" }]);
  render(<WorkspacePanel activeTab="assets" onTabChange={vi.fn()} />);
  act(() => useSessionStore.setState({ activeProjectId: "p2" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("账本暂不可用");
  await userEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByText("current.tif")).toBeVisible();
  expect(read.mock.calls.map(([id]) => id)).toEqual(["p1", "p2", "p2"]);
  await act(async () => deliver([{ assetId: "a2", kind: "raster", localPath: "inputs/other-project.tif" }]));
  expect(screen.queryByText("other-project.tif")).toBeNull();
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

  openMapAsset({ assetId: "a1", kind: "raster", localPath: "inputs/a.tif" });
  expect(useMapStore.getState().layers).toHaveLength(1);

  render(<FilePanel projectId="p1" />);
  await user.click(await screen.findByRole("button", { name: "inputs" }));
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
  openMapAsset({ assetId: "a1", kind: "raster", localPath: "inputs/scene1.tif" });
  openMapAsset({ assetId: "a2", kind: "vector", localPath: "inputs/roi.geojson" });

  render(<MapPanel projectId="p1" />);
  expect(screen.getByText("scene1.tif")).toBeVisible();
  expect(screen.getByText("roi.geojson")).toBeVisible();

  await user.click(screen.getByRole("button", { name: "移除 roi.geojson" }));
  expect(useMapStore.getState().layers.map((l) => l.id)).toEqual(["a1"]);
  expect(useMapStore.getState().focusedLayerId).toBe("a1");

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

test("记忆编辑遇到外部更新保留草稿，并保存到当前文件，且标签不显示路径小字标注", async () => {
  const user = userEvent.setup();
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

test("专用工具卡展示调度进度、上传百分比、地图视图并打开图层", async () => {
  const user = userEvent.setup();
  const call = { id: "tc", args: {}, argsText: "", status: "running" as const };
  const { rerender } = render(
    <ToolCardHost
      toolCall={{
        ...call,
        name: "dispatch",
        partialResult: {
          details: {
            tasks: [{ agent: "rs-analyst", stepId: "s1", status: "running", summary: "已完成 3 个窗口" }],
          },
        },
      }}
    />,
  );
  expect(screen.getByText("已完成 3 个窗口")).toBeVisible();
  rerender(
    <ToolCardHost
      toolCall={{
        ...call,
        name: "asset_stage",
        partialResult: { details: { bytes: 25, total: 100, server: "lab" } },
      }}
    />,
  );
  expect(screen.getByRole("progressbar")).toHaveAttribute("value", "25");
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
  expect(useMapStore.getState().layers[0].assetId).toBe("a2");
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

test("设置按需读取，支持导航改名「模型」「MCP」、服务开关、可视化审批表单与高级 JSON 切换保存", async () => {
  const user = userEvent.setup();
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
    uploadConfirmBytes: 524288000,
  });
  const rules = vi.spyOn(restApi, "setPermissions").mockResolvedValue({ rules: [] });

  render(<SettingsPanel projectId="p1" />);
  expect(screen.getByRole("button", { name: "模型" })).toBeVisible();
  expect(screen.getByRole("button", { name: "MCP" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "默认模型" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "扩展服务" })).not.toBeInTheDocument();
  expect(mcp).not.toHaveBeenCalled();

  // 切到 MCP 并用 Switch 启用
  await user.click(screen.getByRole("button", { name: "MCP" }));
  expect(await screen.findByText("已停用")).toBeVisible();
  await user.click(await screen.findByRole("switch", { name: "启用 worker" }));
  expect(mcp).toHaveBeenCalledWith("p1");
  expect(toggle).toHaveBeenCalledWith("worker", true, "p1");

  // 切到安全与审批，可视化表单展示且可切高级 JSON 保存
  await user.click(screen.getByRole("button", { name: "安全与审批" }));
  expect(await screen.findByDisplayValue("500")).toBeVisible();
  await user.click(screen.getByRole("button", { name: /高级 JSON/ }));
  const editor = await screen.findByLabelText("审批规则（JSON）");
  fireEvent.change(editor, { target: { value: '{"rules":[],"bashAllowlist":["ls"],"uploadConfirmBytes":100}' } });
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(rules).toHaveBeenCalledWith({ rules: [], bashAllowlist: ["ls"], uploadConfirmBytes: 100 });
});

test("手动添加模型时可填写有效的上下文窗口", async () => {
  const user = userEvent.setup();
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

test("模型设置支持添加自定义提供商（含自动获取模型列表）与删除提供商，MCP 设置支持新建和删除连接", async () => {
  const user = userEvent.setup();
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

  await user.click(screen.getByRole("button", { name: "MCP" }));
  await screen.findByText("ers");
  await user.click(screen.getByRole("button", { name: "添加 MCP" }));
  const mcpDialog = screen.getByRole("dialog");
  await user.type(within(mcpDialog).getByLabelText("MCP 服务名称"), "docs");
  await user.click(within(mcpDialog).getByRole("button", { name: "仅当前项目" }));
  await user.type(within(mcpDialog).getByLabelText("MCP 服务地址"), "http://127.0.0.1:7000/mcp");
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

  await user.click(screen.getByRole("button", { name: "删除 MCP ers" }));
  const delDialog = screen.getByRole("dialog");
  await user.click(within(delDialog).getByRole("button", { name: "确认删除" }));
  expect(deleteMcp).toHaveBeenCalledWith("ers", "p1");
});

test("审批视图往返保留原始 JSON 草稿，可视化视图使用草稿值保存", async () => {
  const user = userEvent.setup();
  const saved = { rules: [], bashAllowlist: [], uploadConfirmBytes: 524288000 };
  const updated = {
    rules: [{ tool: "write", action: "deny", paths: ["inputs/**"] }],
    bashAllowlist: ["ls"],
    uploadConfirmBytes: 104857601,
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
  expect(screen.getByRole("spinbutton", { name: "上传确认阈值（MB）" })).toHaveValue(100);
  expect(screen.getByRole("textbox", { name: "规则工具 1" })).toHaveValue("write");
  await user.click(screen.getByRole("button", { name: "高级 JSON" }));
  expect(screen.getByRole("textbox", { name: "审批规则（JSON）" })).toHaveValue(draft);

  await user.click(screen.getByRole("button", { name: "可视化视图" }));
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(save).toHaveBeenCalledWith(updated);
});

test("JSON 草稿未写完时保留编辑内容并提示修正", async () => {
  const user = userEvent.setup();
  vi.spyOn(restApi, "getPermissions").mockResolvedValue({
    rules: [], bashAllowlist: [], uploadConfirmBytes: 524288000,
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

test("无活动会话时授予信任会刷新已打开的 MCP 面板", async () => {
  const user = userEvent.setup();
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
  await user.click(screen.getByRole("button", { name: "MCP" }));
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
