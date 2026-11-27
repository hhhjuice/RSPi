import { Globe, Pencil, Plus, RefreshCw, Terminal, Trash2, X } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import {
  restApi,
  type McpConfigResponse,
  type McpServerConfigSummary,
} from "@/protocol/rest";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceVersion } from "@/stores/workspace-store";
import { errorMessage, useResource } from "./use-resource";

const EXPOSURE_OPTIONS = [
  { value: "deferred", label: "按需检索（推荐）" },
  { value: "direct", label: "直接加载" },
  { value: "codemode", label: "脚本模式" },
  { value: "hidden", label: "隐藏" },
] as const;

interface KvRow {
  key: string;
  value: string;
  preserved?: boolean;
}

interface McpFormState {
  editing: boolean;
  name: string;
  scope: "global" | "project";
  transport: "http" | "stdio";
  url: string;
  headers: KvRow[];
  command: string;
  argsText: string;
  cwd: string;
  env: KvRow[];
  timeout: string;
  exposure: string;
  description: string;
  enabled: boolean;
}

function createEmptyMcpForm(): McpFormState {
  return {
    editing: false,
    name: "",
    scope: "global",
    transport: "http",
    url: "",
    headers: [],
    command: "",
    argsText: "",
    cwd: "",
    env: [],
    timeout: "60",
    exposure: "deferred",
    description: "",
    enabled: true,
  };
}

function formFromMcpConfig(server: McpServerConfigSummary): McpFormState {
  return {
    editing: true,
    name: server.name,
    scope: server.scope === "project" ? "project" : "global",
    transport: server.transport,
    url: server.url ?? "",
    headers: server.headerKeys.map((key) => ({ key, value: "", preserved: true })),
    command: server.command ?? "",
    argsText: (server.args ?? []).join("\n"),
    cwd: server.cwd ?? "",
    env: server.envKeys.map((key) => ({ key, value: "", preserved: true })),
    timeout: server.timeout ? String(server.timeout) : "",
    exposure: server.exposure ?? "deferred",
    description: server.description ?? "",
    enabled: server.enabled,
  };
}

function serviceStatusMeta(state: string | undefined, enabled: boolean): {
  label: string;
  variant: "success" | "secondary" | "warning" | "destructive";
} {
  if (!enabled || state === "disabled") return { label: "已停用", variant: "secondary" };
  if (state === "connected") return { label: "已连接", variant: "success" };
  if (state === "error" || state === "failed") return { label: "连接异常", variant: "destructive" };
  if (!state) return { label: "检测中", variant: "secondary" };
  return { label: "未连接", variant: "warning" };
}

export function McpSettings({ projectId }: { projectId?: string }) {
  const version = useWorkspaceVersion("settings/mcp");
  const loadMcpStatus = useSessionStore((s) => s.loadMcpStatus);

  const loadConfig = useCallback(async (): Promise<McpConfigResponse | null> => {
    try {
      return await restApi.getMcpConfig(projectId);
    } catch {
      return null;
    }
  }, [projectId]);
  const loadStatus = useCallback(() => loadMcpStatus(projectId), [loadMcpStatus, projectId]);

  const { data: configData, reload: reloadConfig } = useResource(loadConfig, version);
  const { data: statusData, error: statusError, reload: reloadStatus } = useResource(loadStatus, version);

  const [busyName, setBusyName] = useState<string | null>(null);
  const [notice, setNotice] = useState("");

  const [editorOpen, setEditorOpen] = useState(false);
  const [form, setForm] = useState<McpFormState | null>(null);
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const [deletingName, setDeletingName] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const reloadAll = useCallback(() => {
    reloadConfig();
    reloadStatus();
  }, [reloadConfig, reloadStatus]);

  const mergedServers = useMemo(() => {
    const statusMap = new Map((statusData?.servers ?? []).map((s) => [s.name, s]));
    const configServers = configData?.servers ?? [];
    const seen = new Set<string>();
    const list: Array<{
      name: string;
      enabled: boolean;
      state?: string;
      tools: string[];
      config?: McpServerConfigSummary;
    }> = [];

    for (const cfg of configServers) {
      seen.add(cfg.name);
      const st = statusMap.get(cfg.name);
      list.push({
        name: cfg.name,
        enabled: st ? st.enabled : cfg.enabled,
        state: st?.state,
        tools: st?.tools ?? [],
        config: cfg,
      });
    }

    for (const st of statusData?.servers ?? []) {
      if (seen.has(st.name)) continue;
      list.push({
        name: st.name,
        enabled: st.enabled,
        state: st.state,
        tools: st.tools,
      });
    }
    return list;
  }, [configData, statusData]);

  async function toggle(name: string, enabled: boolean) {
    setBusyName(name);
    setNotice("");
    try {
      await restApi.setMcpEnabled(name, enabled, projectId);
      setNotice(enabled ? `已启用「${name}」` : `已停用「${name}」`);
      reloadAll();
    } catch (e) {
      setNotice(errorMessage(e));
    } finally {
      setBusyName(null);
    }
  }

  function openCreate() {
    setForm(createEmptyMcpForm());
    setFormError("");
    setEditorOpen(true);
  }

  function openEdit(cfg: McpServerConfigSummary) {
    setForm(formFromMcpConfig(cfg));
    setFormError("");
    setEditorOpen(true);
  }

  async function saveServer(event: React.FormEvent) {
    event.preventDefault();
    if (!form || submitting) return;
    const name = form.name.trim();
    if (!name) {
      setFormError("请输入 MCP 服务名称");
      return;
    }
    const timeoutNum = form.timeout.trim() ? Number(form.timeout.trim()) : undefined;
    if (timeoutNum !== undefined && (!Number.isFinite(timeoutNum) || timeoutNum <= 0)) {
      setFormError("超时时间必须为正整数");
      return;
    }

    const headers: Record<string, string | null> = {};
    for (const row of form.headers) {
      const k = row.key.trim();
      if (k) headers[k] = row.value;
    }
    const env: Record<string, string | null> = {};
    for (const row of form.env) {
      const k = row.key.trim();
      if (k) env[k] = row.value;
    }
    const args = form.argsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    const common = {
      transport: form.transport,
      enabled: form.enabled,
      ...(form.description.trim() ? { description: form.description.trim() } : {}),
      ...(form.exposure ? { exposure: form.exposure } : {}),
      ...(timeoutNum ? { timeout: Math.round(timeoutNum) } : {}),
      ...(form.transport === "http"
        ? { url: form.url.trim(), headers }
        : {
            command: form.command.trim(),
            args,
            ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {}),
            env,
          }),
    };

    setSubmitting(true);
    setFormError("");
    try {
      if (form.editing) {
        await restApi.updateMcpServer(name, {
          ...common,
          ...(projectId ? { projectId } : {}),
        });
        setNotice(`已更新 MCP「${name}」`);
      } else {
        await restApi.createMcpServer({
          name,
          scope: form.scope,
          ...(form.scope === "project" && projectId ? { projectId } : {}),
          ...common,
        });
        setNotice(`已添加 MCP「${name}」`);
      }
      setEditorOpen(false);
      setForm(null);
      reloadAll();
    } catch (e) {
      setFormError(errorMessage(e));
    } finally {
      setSubmitting(false);
    }
  }

  async function confirmDelete() {
    if (!deletingName || deleting) return;
    setDeleting(true);
    setNotice("");
    try {
      await restApi.deleteMcpServer(deletingName, projectId);
      setNotice(`已删除 MCP「${deletingName}」`);
      setDeletingName(null);
      reloadAll();
    } catch (e) {
      setNotice(errorMessage(e));
      setDeletingName(null);
    } finally {
      setDeleting(false);
    }
  }

  const canWriteProject = Boolean(configData?.canWriteProject);
  const loadingInitial = configData === undefined && statusData === undefined && !statusError;

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3 pr-9">
        <div>
          <h3 className="text-[14px] font-semibold text-foreground">MCP</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            添加与管理遥感算法及外部工具的 MCP 服务连接。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button size="xs" variant="outline" onClick={reloadAll}>
            <RefreshCw className="h-3 w-3" />
            刷新
          </Button>
          <Button size="xs" onClick={openCreate}>
            <Plus className="h-3.5 w-3.5" />
            添加 MCP
          </Button>
        </div>
      </div>

      {statusError && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50/70 p-3 text-xs text-red-700">
          {statusError}
        </div>
      )}

      {loadingInitial && (
        <p className="py-6 text-center text-xs text-muted-foreground">正在获取服务状态…</p>
      )}

      {!loadingInitial && mergedServers.length === 0 && (
        <div className="rounded-2xl border border-dashed border-border-strong bg-surface/60 px-4 py-8 text-center space-y-2.5">
          <p className="text-xs text-muted-foreground">尚未添加任何 MCP 服务连接</p>
          <Button size="xs" variant="outline" onClick={openCreate}>
            <Plus className="h-3.5 w-3.5" />
            添加首个 MCP
          </Button>
        </div>
      )}

      {mergedServers.length > 0 && (
        <div className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-surface shadow-card">
          {mergedServers.map((s) => {
            const meta = serviceStatusMeta(s.state, s.enabled);
            const cfg = s.config;
            const endpointSummary = cfg
              ? cfg.transport === "http"
                ? cfg.url
                : [cfg.command, ...(cfg.args ?? [])].filter(Boolean).join(" ")
              : undefined;

            return (
              <div key={s.name} className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[13px] font-semibold text-foreground">
                      {s.name}
                    </span>
                    <Badge variant={meta.variant}>{meta.label}</Badge>
                    {cfg && (
                      <Badge variant="outline" className="gap-1 text-[10.5px]">
                        {cfg.transport === "http" ? (
                          <Globe className="h-2.5 w-2.5" />
                        ) : (
                          <Terminal className="h-2.5 w-2.5" />
                        )}
                        {cfg.transport === "http" ? "HTTP" : "本地命令"}
                      </Badge>
                    )}
                    {cfg && (
                      <Badge variant="secondary" className="text-[10.5px]">
                        {cfg.scope === "project" ? "当前项目" : cfg.scope === "extension" ? "内置" : "全局"}
                      </Badge>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-muted-foreground">
                    <span>可用能力 {s.tools.length} 项</span>
                    {endpointSummary && (
                      <span
                        className="truncate max-w-[300px] font-mono text-[11px] text-subtle-foreground"
                        title={endpointSummary}
                      >
                        {endpointSummary}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {cfg?.editable && (
                    <>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-7.5 w-7.5 text-muted-foreground hover:text-foreground"
                        aria-label={`编辑 MCP ${s.name}`}
                        onClick={() => openEdit(cfg)}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-7.5 w-7.5 text-muted-foreground hover:text-destructive"
                        aria-label={`删除 MCP ${s.name}`}
                        onClick={() => setDeletingName(s.name)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </>
                  )}
                  <Switch
                    aria-label={`${s.enabled ? "停用" : "启用"} ${s.name}`}
                    checked={s.enabled}
                    disabled={busyName !== null}
                    onCheckedChange={(checked) => void toggle(s.name, checked)}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {notice && (
        <p role="status" className="text-xs text-muted-foreground">
          {notice}
        </p>
      )}

      {/* Add / Edit MCP Modal */}
      <Dialog
        open={editorOpen}
        onOpenChange={(open) => {
          if (!open && !submitting) {
            setEditorOpen(false);
            setForm(null);
          }
        }}
      >
        <DialogContent className="max-h-[86vh] max-w-[540px] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{form?.editing ? `编辑 MCP · ${form.name}` : "添加 MCP 服务"}</DialogTitle>
            <DialogDescription>
              配置远程 HTTP 服务地址或本地命令行 MCP 工具。
            </DialogDescription>
          </DialogHeader>

          {form && (
            <form onSubmit={(e) => void saveServer(e)} className="space-y-3.5">
              {formError && (
                <div role="alert" className="rounded-xl border border-red-200 bg-red-50/70 px-3 py-2 text-xs text-red-700">
                  {formError}
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-foreground">
                    服务名称 <span className="text-destructive">*</span>
                  </label>
                  <Input
                    aria-label="MCP 服务名称"
                    disabled={form.editing}
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="如 ers-algo"
                    className="font-mono text-xs"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-foreground">连接方式</label>
                  <div className="inline-flex w-full rounded-xl bg-black/[0.045] p-1 text-xs">
                    {(
                      [
                        ["http", "远程 HTTP"],
                        ["stdio", "本地命令"],
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        onClick={() => setForm({ ...form, transport: value })}
                        className={cn(
                          "flex-1 rounded-lg px-2.5 py-1 font-medium transition-all cursor-pointer",
                          form.transport === value
                            ? "bg-surface text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {!form.editing && canWriteProject && (
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-foreground">保存范围</label>
                  <div className="inline-flex rounded-xl bg-black/[0.045] p-1 text-xs">
                    {(
                      [
                        ["global", "全局（所有项目可用）"],
                        ["project", "仅当前项目"],
                      ] as const
                    ).map(([scope, label]) => (
                      <button
                        key={scope}
                        type="button"
                        onClick={() => setForm({ ...form, scope })}
                        className={cn(
                          "rounded-lg px-3 py-1 font-medium transition-all cursor-pointer",
                          form.scope === scope
                            ? "bg-surface text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {form.transport === "http" ? (
                <div className="space-y-3">
                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-foreground">
                      服务地址 (URL) <span className="text-destructive">*</span>
                    </label>
                    <Input
                      aria-label="MCP 服务地址"
                      value={form.url}
                      onChange={(e) => setForm({ ...form, url: e.target.value })}
                      placeholder="例如 http://127.0.0.1:8080/mcp"
                      className="font-mono text-xs"
                    />
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-foreground">请求头（可选）</span>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() =>
                          setForm({ ...form, headers: [...form.headers, { key: "", value: "" }] })
                        }
                      >
                        <Plus className="h-3 w-3" />
                        添加请求头
                      </Button>
                    </div>
                    {form.headers.map((row, idx) => (
                      <div key={idx} className="flex items-center gap-2">
                        <Input
                          value={row.key}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              headers: form.headers.map((item, i) =>
                                i === idx ? { ...item, key: e.target.value } : item,
                              ),
                            })
                          }
                          placeholder="Authorization"
                          className="h-7.5 w-36 font-mono text-xs"
                        />
                        <Input
                          value={row.value}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              headers: form.headers.map((item, i) =>
                                i === idx ? { ...item, value: e.target.value } : item,
                              ),
                            })
                          }
                          placeholder={row.preserved ? "已配置，留空保持不变" : "Bearer ${TOKEN}"}
                          className="h-7.5 flex-1 font-mono text-xs"
                        />
                        <Button
                          type="button"
                          size="icon"
                          variant="ghost"
                          className="h-7.5 w-7.5 text-muted-foreground hover:text-destructive"
                          aria-label={`移除请求头 ${idx + 1}`}
                          onClick={() =>
                            setForm({
                              ...form,
                              headers: form.headers.filter((_, i) => i !== idx),
                            })
                          }
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-foreground">
                        启动命令 <span className="text-destructive">*</span>
                      </label>
                      <Input
                        aria-label="启动命令"
                        value={form.command}
                        onChange={(e) => setForm({ ...form, command: e.target.value })}
                        placeholder="例如 npx 或 python"
                        className="font-mono text-xs"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-foreground">工作目录（可选）</label>
                      <Input
                        aria-label="工作目录"
                        value={form.cwd}
                        onChange={(e) => setForm({ ...form, cwd: e.target.value })}
                        placeholder="留空默认使用项目目录"
                        className="font-mono text-xs"
                      />
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-foreground">命令参数（每行一个，可选）</label>
                    <textarea
                      aria-label="命令参数"
                      rows={3}
                      value={form.argsText}
                      onChange={(e) => setForm({ ...form, argsText: e.target.value })}
                      placeholder={"-y\n@modelcontextprotocol/server-filesystem\n."}
                      className="w-full rounded-xl border border-border-strong bg-surface px-3 py-2 font-mono text-xs text-foreground placeholder:text-subtle-foreground focus:outline-none focus:ring-2 focus:ring-primary/25"
                    />
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-foreground">环境变量（可选）</span>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => setForm({ ...form, env: [...form.env, { key: "", value: "" }] })}
                      >
                        <Plus className="h-3 w-3" />
                        添加变量
                      </Button>
                    </div>
                    {form.env.map((row, idx) => (
                      <div key={idx} className="flex items-center gap-2">
                        <Input
                          value={row.key}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              env: form.env.map((item, i) =>
                                i === idx ? { ...item, key: e.target.value } : item,
                              ),
                            })
                          }
                          placeholder="变量名"
                          className="h-7.5 w-36 font-mono text-xs"
                        />
                        <Input
                          value={row.value}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              env: form.env.map((item, i) =>
                                i === idx ? { ...item, value: e.target.value } : item,
                              ),
                            })
                          }
                          placeholder={row.preserved ? "已配置，留空保持不变" : "变量值"}
                          className="h-7.5 flex-1 font-mono text-xs"
                        />
                        <Button
                          type="button"
                          size="icon"
                          variant="ghost"
                          className="h-7.5 w-7.5 text-muted-foreground hover:text-destructive"
                          aria-label={`移除环境变量 ${idx + 1}`}
                          onClick={() =>
                            setForm({ ...form, env: form.env.filter((_, i) => i !== idx) })
                          }
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-foreground">工具加载方式</label>
                  <Select value={form.exposure} onValueChange={(exposure) => setForm({ ...form, exposure })}>
                    <SelectTrigger aria-label="工具加载方式">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {EXPOSURE_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-foreground">超时时间（秒）</label>
                  <Input
                    type="number"
                    min={5}
                    aria-label="超时时间"
                    value={form.timeout}
                    onChange={(e) => setForm({ ...form, timeout: e.target.value })}
                    placeholder="60"
                    className="h-8 tabular-nums"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">服务简介（可选）</label>
                <Input
                  aria-label="服务简介"
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  placeholder="简要说明该服务提供的能力，便于按需检索"
                />
              </div>

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={submitting}
                  onClick={() => {
                    setEditorOpen(false);
                    setForm(null);
                  }}
                >
                  取消
                </Button>
                <Button type="submit" size="sm" disabled={submitting}>
                  {submitting ? "保存中…" : form.editing ? "保存修改" : "确认添加"}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Delete MCP Confirmation */}
      <Dialog
        open={Boolean(deletingName)}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeletingName(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>删除 MCP 服务</DialogTitle>
            <DialogDescription>
              确定删除 MCP 连接「{deletingName}」？删除后将不再在对话中加载其工具。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" disabled={deleting} onClick={() => setDeletingName(null)}>
              取消
            </Button>
            <Button variant="destructive" size="sm" disabled={deleting} onClick={() => void confirmDelete()}>
              {deleting ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
