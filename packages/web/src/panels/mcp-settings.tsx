import { useCallback, useMemo, useState } from "react";
import { AlertCircle, Pencil, Plus, RefreshCw, Trash2, X } from "@/components/icons";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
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
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import {
  restApi,
  type McpConfigResponse,
  type McpServerConfigSummary,
} from "@/protocol/rest";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceVersion } from "@/stores/workspace-store";
import { SkillsSection } from "./skills-section";
import { errorMessage, useResource } from "./use-resource";

const EXPOSURE_OPTIONS = [
  { value: "deferred", label: "按需检索" },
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
  online: boolean;
} {
  if (!enabled || state === "disabled") return { label: "已停用", online: false };
  if (state === "connected") return { label: "在线", online: true };
  if (state === "error" || state === "failed") return { label: "连接异常", online: false };
  if (!state) return { label: "检测中", online: false };
  return { label: "离线", online: false };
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
      setFormError("请输入连接器名称");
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
        setNotice(`已更新连接器「${name}」`);
      } else {
        await restApi.createMcpServer({
          name,
          scope: form.scope,
          ...(form.scope === "project" && projectId ? { projectId } : {}),
          ...common,
        });
        setNotice(`已添加连接器「${name}」`);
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
      setNotice(`已删除连接器「${deletingName}」`);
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
    <div className="flex min-w-0 flex-col gap-12">
      <div className="sticky-glass-bar sticky top-0 z-10 -mx-10 -mb-4 flex min-h-10 items-center justify-between gap-4 pb-4 pl-10 pr-24 pt-6">
        <h3 className="text-lg font-semibold text-foreground">连接器&技能</h3>
      </div>

      {/* 连接器列表 */}
      <section className="flex min-w-0 flex-col gap-4">
        <div className="flex min-h-9 items-center justify-between gap-4">
          <h4 className="text-base font-medium text-foreground">
            连接器
            {mergedServers.length > 0 && (
              <span className="ml-2 text-sm font-normal text-muted-foreground">{mergedServers.length}</span>
            )}
          </h4>
          <div className="flex shrink-0 items-center gap-2">
            <Button size="icon" variant="ghost" aria-label="刷新" title="刷新" onClick={reloadAll}>
              <RefreshCw />
            </Button>
            <Button size="sm" variant="secondary" onClick={openCreate}>
              <Plus />
              添加连接器
            </Button>
          </div>
        </div>

        {statusError && (
          <div role="alert" className="flex items-center gap-2 text-sm text-foreground">
            <AlertCircle className="text-destructive" />
            <span className="min-w-0 break-words">{statusError}</span>
          </div>
        )}

        {loadingInitial && <p className="text-sm text-muted-foreground">加载中…</p>}

        {!loadingInitial && mergedServers.length === 0 && (
          <p className="text-sm text-muted-foreground">暂无连接器</p>
        )}

        {mergedServers.length > 0 && (
          <div className="flex flex-col gap-2">
            {mergedServers.map((s) => {
              const meta = serviceStatusMeta(s.state, s.enabled);
              const cfg = s.config;
              const endpointSummary = cfg
                ? cfg.transport === "http"
                  ? cfg.url
                  : [cfg.command, ...(cfg.args ?? [])].filter(Boolean).join(" ")
                : undefined;
              const detailParts = [
                cfg ? (cfg.transport === "http" ? "HTTP" : "本地命令") : null,
                cfg ? (cfg.scope === "project" ? "当前项目" : cfg.scope === "extension" ? "内置" : "全局") : null,
                `${s.tools.length} 项能力`,
                endpointSummary ?? null,
              ].filter(Boolean);

              return (
                <div
                  key={s.name}
                  className="group -mx-3 flex min-h-14 items-center justify-between gap-4 rounded-xl px-3 py-2 transition-colors hover:bg-fill"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-3">
                      <span className="truncate text-base font-medium text-foreground">
                        {s.name}
                      </span>
                      <span
                        className={cn(
                          "shrink-0 text-sm",
                          meta.online ? "font-medium text-primary" : "text-muted-foreground",
                        )}
                      >
                        {meta.label}
                      </span>
                    </div>
                    <p className="truncate text-sm text-muted-foreground" title={endpointSummary}>
                      {detailParts.join(" · ")}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {cfg?.editable && (
                      <div className="flex items-center gap-1">
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          className="reveal hover:bg-fill-strong"
                          aria-label={`编辑连接器 ${s.name}`}
                          onClick={() => openEdit(cfg)}
                        >
                          <Pencil />
                        </Button>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          className="reveal hover:bg-fill-strong"
                          aria-label={`删除连接器 ${s.name}`}
                          onClick={() => setDeletingName(s.name)}
                        >
                          <Trash2 />
                        </Button>
                      </div>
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
          <p role="status" className="text-sm text-muted-foreground">
            {notice}
          </p>
        )}
      </section>

      {/* 技能列表 */}
      <SkillsSection projectId={projectId} />

      {/* 添加 / 编辑连接器对话框 */}
      <Dialog
        open={editorOpen}
        onOpenChange={(open) => {
          if (!open && !submitting) {
            setEditorOpen(false);
            setForm(null);
          }
        }}
      >
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{form?.editing ? `编辑连接器 · ${form.name}` : "添加连接器"}</DialogTitle>
            <DialogDescription>
              {form?.editing ? "编辑连接器配置" : "添加连接器配置"}
            </DialogDescription>
          </DialogHeader>

          {form && (
            <form onSubmit={(e) => void saveServer(e)} className="flex flex-col gap-6">
              {formError && (
                <div role="alert" className="flex items-center gap-2 text-sm text-foreground">
                  <AlertCircle className="text-destructive" />
                  <span className="min-w-0 break-words">{formError}</span>
                </div>
              )}

              <div className="flex flex-col gap-4">
                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">连接器名称</label>
                  <Input
                    aria-label="连接器名称"
                    disabled={form.editing}
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="ers-algo"
                    className="font-mono"
                  />
                </div>

                <div className="flex items-center justify-between gap-4">
                  <span className="text-sm font-medium text-foreground">连接方式</span>
                  <div className="flex items-center gap-6" role="group" aria-label="连接方式">
                    {(
                      [
                        ["http", "HTTP"],
                        ["stdio", "本地命令"],
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={form.transport === value}
                        onClick={() => setForm({ ...form, transport: value })}
                        className={cn(
                          "h-10 text-sm transition-colors cursor-pointer",
                          form.transport === value
                            ? "font-medium text-foreground"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {!form.editing && canWriteProject && (
                  <div className="flex items-center justify-between gap-4">
                    <span className="text-sm font-medium text-foreground">范围</span>
                    <div className="flex items-center gap-6" role="group" aria-label="保存范围">
                      {(
                        [
                          ["global", "全局"],
                          ["project", "仅当前项目"],
                        ] as const
                      ).map(([scope, label]) => (
                        <button
                          key={scope}
                          type="button"
                          aria-pressed={form.scope === scope}
                          onClick={() => setForm({ ...form, scope })}
                          className={cn(
                            "h-10 text-sm transition-colors cursor-pointer",
                            form.scope === scope
                              ? "font-medium text-foreground"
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
                  <>
                    <div className="flex flex-col gap-2">
                      <label className="text-sm font-medium text-foreground">服务地址</label>
                      <Input
                        aria-label="连接器地址"
                        value={form.url}
                        onChange={(e) => setForm({ ...form, url: e.target.value })}
                        placeholder="http://127.0.0.1:8080/mcp"
                        className="font-mono"
                      />
                    </div>

                    <div className="flex flex-col gap-3">
                      <div className="flex items-center justify-between gap-4">
                        <span className="text-sm font-medium text-foreground">请求头</span>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() =>
                            setForm({ ...form, headers: [...form.headers, { key: "", value: "" }] })
                          }
                        >
                          <Plus />
                          添加
                        </Button>
                      </div>
                      {form.headers.map((row, idx) => (
                        <div key={idx} className="group flex items-center gap-2">
                          <Input
                            aria-label={`请求头名称 ${idx + 1}`}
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
                            className="w-40 font-mono"
                          />
                          <Input
                            aria-label={`请求头值 ${idx + 1}`}
                            value={row.value}
                            onChange={(e) =>
                              setForm({
                                ...form,
                                headers: form.headers.map((item, i) =>
                                  i === idx ? { ...item, value: e.target.value } : item,
                                ),
                              })
                            }
                            placeholder={row.preserved ? "••••" : "Bearer ${TOKEN}"}
                            className="min-w-0 flex-1 font-mono"
                          />
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="ghost"
                            className="reveal shrink-0"
                            aria-label={`移除请求头 ${idx + 1}`}
                            onClick={() =>
                              setForm({
                                ...form,
                                headers: form.headers.filter((_, i) => i !== idx),
                              })
                            }
                          >
                            <X />
                          </Button>
                        </div>
                      ))}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex flex-col gap-2">
                      <label className="text-sm font-medium text-foreground">启动命令</label>
                      <Input
                        aria-label="启动命令"
                        value={form.command}
                        onChange={(e) => setForm({ ...form, command: e.target.value })}
                        placeholder="npx"
                        className="font-mono"
                      />
                    </div>

                    <div className="flex flex-col gap-2">
                      <label className="text-sm font-medium text-foreground">命令参数</label>
                      <Textarea
                        aria-label="命令参数"
                        rows={3}
                        value={form.argsText}
                        onChange={(e) => setForm({ ...form, argsText: e.target.value })}
                        className="font-mono"
                      />
                    </div>

                    <div className="flex flex-col gap-2">
                      <label className="text-sm font-medium text-foreground">工作目录</label>
                      <Input
                        aria-label="工作目录"
                        value={form.cwd}
                        onChange={(e) => setForm({ ...form, cwd: e.target.value })}
                        className="font-mono"
                      />
                    </div>

                    <div className="flex flex-col gap-3">
                      <div className="flex items-center justify-between gap-4">
                        <span className="text-sm font-medium text-foreground">环境变量</span>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => setForm({ ...form, env: [...form.env, { key: "", value: "" }] })}
                        >
                          <Plus />
                          添加
                        </Button>
                      </div>
                      {form.env.map((row, idx) => (
                        <div key={idx} className="group flex items-center gap-2">
                          <Input
                            aria-label={`环境变量名 ${idx + 1}`}
                            value={row.key}
                            onChange={(e) =>
                              setForm({
                                ...form,
                                env: form.env.map((item, i) =>
                                  i === idx ? { ...item, key: e.target.value } : item,
                                ),
                              })
                            }
                            placeholder="KEY"
                            className="w-40 font-mono"
                          />
                          <Input
                            aria-label={`环境变量值 ${idx + 1}`}
                            value={row.value}
                            onChange={(e) =>
                              setForm({
                                ...form,
                                env: form.env.map((item, i) =>
                                  i === idx ? { ...item, value: e.target.value } : item,
                                ),
                              })
                            }
                            placeholder={row.preserved ? "••••" : "VALUE"}
                            className="min-w-0 flex-1 font-mono"
                          />
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="ghost"
                            className="reveal shrink-0"
                            aria-label={`移除环境变量 ${idx + 1}`}
                            onClick={() =>
                              setForm({ ...form, env: form.env.filter((_, i) => i !== idx) })
                            }
                          >
                            <X />
                          </Button>
                        </div>
                      ))}
                    </div>
                  </>
                )}

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="flex flex-col gap-2">
                    <label className="text-sm font-medium text-foreground">加载方式</label>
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

                  <div className="flex flex-col gap-2">
                    <label className="text-sm font-medium text-foreground">超时（秒）</label>
                    <Input
                      type="number"
                      min={5}
                      aria-label="超时时间"
                      value={form.timeout}
                      onChange={(e) => setForm({ ...form, timeout: e.target.value })}
                      placeholder="60"
                      className="tabular-nums"
                    />
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">简介</label>
                  <Input
                    aria-label="服务简介"
                    value={form.description}
                    onChange={(e) => setForm({ ...form, description: e.target.value })}
                  />
                </div>
              </div>

              <DialogFooter>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={submitting}
                  onClick={() => {
                    setEditorOpen(false);
                    setForm(null);
                  }}
                >
                  取消
                </Button>
                <Button type="submit" disabled={submitting}>
                  {submitting ? "保存中…" : form.editing ? "保存" : "确认添加"}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* 删除确认 */}
      <Dialog
        open={Boolean(deletingName)}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeletingName(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>删除连接器</DialogTitle>
            <DialogDescription>确认删除所选连接器</DialogDescription>
          </DialogHeader>
          <DialogBody>删除连接器「{deletingName}」？</DialogBody>
          <DialogFooter>
            <Button variant="secondary" disabled={deleting} onClick={() => setDeletingName(null)}>
              取消
            </Button>
            <Button variant="destructive" disabled={deleting} onClick={() => void confirmDelete()}>
              {deleting ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
