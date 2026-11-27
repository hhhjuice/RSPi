import type { GeoAsset, Plan, SessionEntry } from "@rspi/protocol";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ToolCardHost } from "@/chat/tool-registry";
import { dispatchServerMessage, replayCustomEntries } from "@/protocol/event-router";
import { createRestApi, restApi } from "@/protocol/rest";
import { useMapStore } from "@/stores/map-store";
import { useAssetStore } from "@/stores/asset-store";
import { usePlanStore } from "@/stores/plan-store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { WorkspacePanel } from "@/app/workspace-panel";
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
  expect(screen.getByText("inputs/live.tif")).toBeVisible();
  expect(screen.getByText("inputs/other-session.tif")).toBeVisible();
  expect(screen.queryByText("inputs/old.tif")).toBeNull();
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
  expect(await screen.findByText("inputs/current.tif")).toBeVisible();
  expect(read.mock.calls.map(([id]) => id)).toEqual(["p1", "p2", "p2"]);
  await act(async () => deliver([{ assetId: "a2", kind: "raster", localPath: "inputs/other-project.tif" }]));
  expect(screen.queryByText("inputs/other-project.tif")).toBeNull();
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

test("展开文件树后可引用路径，拖入文件与重放事件刷新目录", async () => {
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
  render(<FilePanel projectId="p1" />);
  await user.click(await screen.findByRole("button", { name: "inputs" }));
  await user.click(await screen.findByRole("button", { name: "引用" }));
  expect(useWorkspaceStore.getState().fileReference?.path).toBe("inputs/a.tif");
  fireEvent.drop(screen.getByRole("button", { name: /拖入/ }), { dataTransfer: { files: [file] } });
  expect(await screen.findByText("新图.tif")).toBeVisible();
  expect(restApi.uploadFile).toHaveBeenCalledWith("p1", file);
  read.mockClear();
  act(() => replayCustomEntries([entry("rspi-files", { paths: ["inputs/other.tif"] })]));
  await waitFor(() => expect(read).toHaveBeenCalledWith("p1", "inputs"));
});

test("恢复计划展示 DAG、度量和修订，新的步骤状态即时替换", async () => {
  vi.spyOn(restApi, "getTask").mockResolvedValue({ ...plan, plan, manifest: null });
  replayCustomEntries([entry("rspi-plan", plan)]);
  render(<PlanPanel projectId="p1" />);
  expect(
    screen.getByRole("img", { name: "步骤依赖关系图" }).querySelectorAll("path[marker-end]"),
  ).toHaveLength(1);
  expect(screen.getByText(/3 秒 · 500 token/)).toBeVisible();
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

test("记忆编辑遇到外部更新保留草稿，并保存到当前文件", async () => {
  const user = userEvent.setup();
  vi.spyOn(restApi, "getModelSettings").mockResolvedValue({ models: [], defaultModel: null });
  const get = vi.spyOn(restApi, "getMemory").mockResolvedValue({ file: "project.md", content: "旧内容" });
  const put = vi.spyOn(restApi, "setMemory").mockResolvedValue({ file: "project.md", content: "草稿" });
  render(<SettingsPanel projectId="p1" />);
  await user.selectOptions(screen.getByLabelText("设置类别"), "memory");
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

test("历史勘查与计划卡显示结构化详情，MCP 同时呈现 JSON 与 Pi 资源链接", () => {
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
  expect(screen.getByText(/"pixels": 64/)).toBeVisible();
  expect(screen.getByRole("link", { name: "分割结果" })).toHaveAttribute(
    "href",
    "https://example.org/results/a.tif",
  );
});

test("设置按需读取，使用服务器契约保存模型、MCP 和规则", async () => {
  const user = userEvent.setup();
  vi.spyOn(restApi, "getModelSettings").mockResolvedValue({
    models: [{ id: "demo", name: "demo", provider: "local" }],
    defaultModel: null,
  });
  const model = vi
    .spyOn(restApi, "setDefaultModel")
    .mockResolvedValue({ provider: "local", modelId: "demo" });
  const mcp = vi.spyOn(restApi, "getMcpSettings").mockResolvedValue({
    errorCount: 0,
    servers: [{ name: "worker", enabled: false, state: "disabled", tools: [] }],
  });
  const toggle = vi.spyOn(restApi, "setMcpEnabled").mockResolvedValue({ name: "worker", enabled: true });
  vi.spyOn(restApi, "getPermissions").mockResolvedValue({ rules: [] });
  const rules = vi.spyOn(restApi, "setPermissions").mockResolvedValue({ rules: [] });
  render(<SettingsPanel projectId="p1" />);
  await user.selectOptions(await screen.findByLabelText("默认模型"), "0");
  await user.click(screen.getByRole("button", { name: "应用模型" }));
  expect(model).toHaveBeenCalledWith("local", "demo");
  expect(mcp).not.toHaveBeenCalled();
  await user.selectOptions(screen.getByLabelText("设置类别"), "mcp");
  await user.click(await screen.findByRole("button", { name: "启用" }));
  expect(mcp).toHaveBeenCalledWith("p1");
  expect(toggle).toHaveBeenCalledWith("worker", true, "p1");
  await user.selectOptions(screen.getByLabelText("设置类别"), "permissions");
  const editor = await screen.findByDisplayValue(/"rules"/);
  fireEvent.change(editor, { target: { value: '{"rules":[],"yolo":false}' } });
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(rules).toHaveBeenCalledWith({ rules: [], yolo: false });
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
  render(<SettingsPanel projectId="p1" />);
  await user.selectOptions(screen.getByLabelText("设置类别"), "mcp");
  expect(await screen.findByText("global-worker")).toBeVisible();
  await act(async () => {
    expect(await useSessionStore.getState().trustProject("p1", true)).toBe(true);
  });
  expect(screen.queryByText("global-worker")).not.toBeInTheDocument();
  await act(async () => { finishProbe(); });
  expect(await screen.findByText("project-worker")).toBeVisible();
  expect(useSessionStore.getState().mcpSummary).toEqual({ online: 1, total: 1, errorCount: 0 });
});
