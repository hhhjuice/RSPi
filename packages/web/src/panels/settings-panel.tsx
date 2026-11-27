import {
  BookOpen,
  Code2,
  Cpu,
  Plug,
  Plus,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { restApi, type MemoryFile } from "@/protocol/rest";
import type { SettingsSectionId } from "@/stores/layout-store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceStore, useWorkspaceVersion } from "@/stores/workspace-store";
import { errorMessage, useResource } from "./use-resource";

interface PermissionRule {
  tool: string;
  action: "allow" | "ask" | "deny";
  paths?: string[];
}

interface PermissionsModel {
  rules: PermissionRule[];
  bashAllowlist: string[];
  uploadConfirmBytes: number;
}

type PermissionsDraft =
  | { form: PermissionsModel; json?: never }
  | { json: string; form?: PermissionsModel };

function parsePermissionsJson(json: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(json);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("配置必须为有效的 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

function normalizePermissions(raw: Record<string, unknown> | undefined): PermissionsModel {
  const rules: PermissionRule[] = Array.isArray(raw?.rules)
    ? raw.rules
        .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"))
        .map((r) => ({
          tool: typeof r.tool === "string" ? r.tool : "",
          action: r.action === "allow" || r.action === "deny" ? r.action : "ask",
          ...(Array.isArray(r.paths)
            ? { paths: r.paths.filter((p): p is string => typeof p === "string" && p.length > 0) }
            : {}),
        }))
    : [];
  const bashAllowlist = Array.isArray(raw?.bashAllowlist)
    ? raw.bashAllowlist.filter((item): item is string => typeof item === "string")
    : [];
  const uploadConfirmBytes =
    typeof raw?.uploadConfirmBytes === "number" && Number.isFinite(raw.uploadConfirmBytes)
      ? raw.uploadConfirmBytes
      : 524_288_000;
  return { rules, bashAllowlist, uploadConfirmBytes };
}

function serviceStatusMeta(state: string, enabled: boolean): {
  label: string;
  variant: "success" | "secondary" | "warning" | "destructive";
} {
  if (!enabled || state === "disabled") return { label: "已停用", variant: "secondary" };
  if (state === "connected") return { label: "已连接", variant: "success" };
  if (state === "error" || state === "failed") return { label: "连接异常", variant: "destructive" };
  return { label: "未连接", variant: "warning" };
}

function ModelSettings() {
  const { data, error, reload } = useResource(
    restApi.getModelSettings,
    useWorkspaceVersion("settings/models"),
  );
  const [chosen, setChosen] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const current = data?.models.findIndex(
    (m) => m.provider === data.defaultModel?.provider && m.id === data.defaultModel?.modelId,
  );
  const activeIndex = chosen || (current != null && current >= 0 ? String(current) : "");
  const activeModel = activeIndex ? data?.models[Number(activeIndex)] : undefined;

  async function save() {
    const model = data?.models[Number(chosen)];
    if (!model || !chosen) return;
    const selectedSession = useSessionStore.getState().activeSessionId;
    setBusy(true);
    setNotice("");
    try {
      await restApi.setDefaultModel(model.provider, model.id);
      const session = useSessionStore.getState();
      if (
        selectedSession &&
        selectedSession === session.activeSessionId &&
        session.connectionStatus === "connected"
      ) {
        session.setModel(model.provider, model.id);
      }
      setNotice("已更新默认模型");
      setChosen("");
      reload();
    } catch (e) {
      setNotice(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-[14px] font-semibold text-foreground">默认分析模型</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          选择用于对话与遥感推理的默认语言模型。
        </p>
      </div>

      {error ? (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50/70 p-3 text-xs text-red-700">
          {error}{" "}
          <button type="button" onClick={reload} className="underline ml-1 cursor-pointer">
            重试
          </button>
        </div>
      ) : (
        <div className="space-y-3 rounded-2xl border border-border bg-surface p-4 shadow-card">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-foreground">模型选择</label>
            <Select
              value={activeIndex || undefined}
              disabled={!data || busy || data.models.length === 0}
              onValueChange={(val) => {
                setChosen(val);
                setNotice("");
              }}
            >
              <SelectTrigger aria-label="默认模型">
                <SelectValue placeholder={data ? "请选择模型" : "正在读取模型列表…"} />
              </SelectTrigger>
              <SelectContent>
                {data?.models.map((m, i) => (
                  <SelectItem key={`${m.provider}/${m.id}`} value={String(i)}>
                    {m.name && m.name !== m.id ? `${m.name} (${m.provider})` : `${m.provider} / ${m.id}`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {activeModel && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <Badge variant="secondary">{activeModel.provider}</Badge>
              {activeModel.contextWindow && (
                <Badge variant="secondary">
                  上下文 {Math.round(activeModel.contextWindow / 1000)}K
                </Badge>
              )}
              {activeModel.input?.includes("image") && (
                <Badge variant="default">支持影像视觉</Badge>
              )}
              {activeModel.reasoning && <Badge variant="secondary">深度推理</Badge>}
            </div>
          )}

          <div className="flex items-center justify-between pt-1">
            <span role="status" className="text-xs text-muted-foreground">
              {notice}
            </span>
            <Button size="sm" disabled={!chosen || busy} onClick={() => void save()}>
              应用模型
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function McpSettings({ projectId }: { projectId?: string }) {
  const loadMcpStatus = useSessionStore((s) => s.loadMcpStatus);
  const load = useCallback(() => loadMcpStatus(projectId), [loadMcpStatus, projectId]);
  const { data, error, reload } = useResource(load, useWorkspaceVersion("settings/mcp"));
  const [busyName, setBusyName] = useState<string | null>(null);
  const [notice, setNotice] = useState("");

  async function toggle(name: string, enabled: boolean) {
    setBusyName(name);
    setNotice("");
    try {
      await restApi.setMcpEnabled(name, enabled, projectId);
      setNotice(enabled ? `已启用「${name}」` : `已停用「${name}」`);
      reload();
    } catch (e) {
      setNotice(errorMessage(e));
    } finally {
      setBusyName(null);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3 pr-9">
        <div>
          <h3 className="text-[14px] font-semibold text-foreground">扩展算法服务</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            管理已接入的遥感算法与外部工具服务。
          </p>
        </div>
        <Button size="xs" variant="outline" onClick={reload}>
          <RefreshCw className="h-3 w-3" />
          刷新
        </Button>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50/70 p-3 text-xs text-red-700">
          {error}
        </div>
      )}

      {!data && !error && (
        <p className="py-6 text-center text-xs text-muted-foreground">正在获取服务状态…</p>
      )}

      {data?.servers.length === 0 && (
        <div className="rounded-2xl border border-dashed border-border-strong bg-surface/60 px-4 py-8 text-center text-xs text-muted-foreground">
          尚未配置任何扩展服务
        </div>
      )}

      {data && data.servers.length > 0 && (
        <div className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-surface shadow-card">
          {data.servers.map((s) => {
            const meta = serviceStatusMeta(s.state, s.enabled);
            return (
              <div key={s.name} className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[13px] font-semibold text-foreground">
                      {s.name}
                    </span>
                    <Badge variant={meta.variant}>{meta.label}</Badge>
                  </div>
                  <div className="text-[11.5px] text-muted-foreground">
                    可用能力 {s.tools.length} 项
                  </div>
                </div>
                <Switch
                  aria-label={`${s.enabled ? "停用" : "启用"} ${s.name}`}
                  checked={s.enabled}
                  disabled={busyName !== null}
                  onCheckedChange={(checked) => void toggle(s.name, checked)}
                />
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
    </div>
  );
}

function PermissionsSettings() {
  const version = useWorkspaceVersion("settings/permissions");
  const { data, error, reload } = useResource(restApi.getPermissions, version);
  const [advancedMode, setAdvancedMode] = useState(false);
  const [draft, setDraft] = useState<PermissionsDraft | null>(null);
  const [newCmd, setNewCmd] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  const activeForm = draft?.form ?? normalizePermissions(data);
  const rawJson = draft?.json ?? JSON.stringify(draft?.form ?? data, null, 2) ?? "";
  const uploadMb = Math.round(activeForm.uploadConfirmBytes / (1024 * 1024));

  const updateForm = (updater: (prev: PermissionsModel) => PermissionsModel) => {
    setDraft({ form: updater(activeForm) });
    setNotice("");
  };

  function switchView() {
    if (advancedMode && draft?.json !== undefined) {
      try {
        const form = normalizePermissions(parsePermissionsJson(draft.json));
        setDraft({ json: draft.json, form });
      } catch {
        setNotice("请修正 JSON 后再切换视图");
        return;
      }
    }
    setAdvancedMode(!advancedMode);
    setNotice("");
  }

  async function save() {
    if (!draft) return;
    setBusy(true);
    setNotice("");
    try {
      const payload = draft.json !== undefined
        ? parsePermissionsJson(draft.json)
        : {
            rules: draft.form.rules.filter((r) => r.tool.trim().length > 0),
            bashAllowlist: draft.form.bashAllowlist.filter((cmd) => cmd.trim().length > 0),
            uploadConfirmBytes: Math.max(0, Math.round(draft.form.uploadConfirmBytes)),
          };
      await restApi.setPermissions(payload);
      setDraft((current) => (current === draft ? null : current));
      setNotice("审批规则已保存");
      reload();
    } catch (e) {
      setNotice(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3 pr-9">
        <div>
          <h3 className="text-[14px] font-semibold text-foreground">安全与审批规则</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            控制工具自动执行、弹窗确认与大文件上传的提醒门槛。
          </p>
        </div>
        <Button
          size="xs"
          variant="ghost"
          disabled={busy}
          onClick={switchView}
        >
          {advancedMode ? (
            <>
              <SlidersHorizontal className="h-3 w-3" />
              可视化视图
            </>
          ) : (
            <>
              <Code2 className="h-3 w-3" />
              高级 JSON
            </>
          )}
        </Button>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50/70 p-3 text-xs text-red-700">
          {error}{" "}
          <button type="button" onClick={reload} className="underline ml-1 cursor-pointer">
            重试
          </button>
        </div>
      )}

      {advancedMode ? (
        <div className="space-y-3 rounded-2xl border border-border bg-surface p-4 shadow-card">
          <Textarea
            aria-label="审批规则（JSON）"
            rows={11}
            value={rawJson}
            disabled={busy || !data}
            onChange={(e) => {
              setDraft({ json: e.target.value });
              setNotice("");
            }}
            className="font-mono text-xs"
          />
        </div>
      ) : (
        <div className="space-y-3">
          {/* Upload threshold */}
          <div className="flex items-center justify-between gap-4 rounded-2xl border border-border bg-surface p-4 shadow-card">
            <div className="space-y-0.5">
              <div className="text-[13px] font-medium text-foreground">大文件上传确认阈值</div>
              <div className="text-[11.5px] text-muted-foreground">
                单次同步数据超过该大小时，先征询你的确认
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <Input
                type="number"
                min={0}
                step={50}
                aria-label="上传确认阈值（MB）"
                value={uploadMb}
                disabled={!data || busy}
                onChange={(e) => {
                  const mb = Math.max(0, Number(e.target.value) || 0);
                  updateForm((prev) => ({ ...prev, uploadConfirmBytes: mb * 1024 * 1024 }));
                }}
                className="h-8 w-24 text-right tabular-nums"
              />
              <span className="text-xs text-muted-foreground">MB</span>
            </div>
          </div>

          {/* Bash allowlist */}
          <div className="space-y-2.5 rounded-2xl border border-border bg-surface p-4 shadow-card">
            <div className="space-y-0.5">
              <div className="text-[13px] font-medium text-foreground">免确认基础命令</div>
              <div className="text-[11.5px] text-muted-foreground">
                只读查询类命令可直接运行，无需重复打扰
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {activeForm.bashAllowlist.map((cmd) => (
                <Badge key={cmd} variant="outline" className="gap-1 pl-2.5 pr-1 py-0.5 font-mono text-[11.5px]">
                  {cmd}
                  <button
                    type="button"
                    aria-label={`移除命令 ${cmd}`}
                    onClick={() =>
                      updateForm((prev) => ({
                        ...prev,
                        bashAllowlist: prev.bashAllowlist.filter((item) => item !== cmd),
                      }))
                    }
                    className="rounded-full p-0.5 text-muted-foreground hover:bg-black/[0.06] hover:text-foreground cursor-pointer"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </Badge>
              ))}
            </div>
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                const cmd = newCmd.trim();
                if (!cmd) return;
                if (!activeForm.bashAllowlist.includes(cmd)) {
                  updateForm((prev) => ({ ...prev, bashAllowlist: [...prev.bashAllowlist, cmd] }));
                }
                setNewCmd("");
              }}
            >
              <Input
                value={newCmd}
                onChange={(e) => setNewCmd(e.target.value)}
                placeholder="添加命令名称，如 gdalinfo"
                className="h-8 text-xs"
              />
              <Button type="submit" size="sm" variant="secondary" disabled={!newCmd.trim()}>
                <Plus className="h-3.5 w-3.5" />
                添加
              </Button>
            </form>
          </div>

          {/* Tool rules */}
          <div className="space-y-2.5 rounded-2xl border border-border bg-surface p-4 shadow-card">
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <div className="text-[13px] font-medium text-foreground">工具权限策略</div>
                <div className="text-[11.5px] text-muted-foreground">
                  按工具名称设置自动允许、每次询问或禁止执行
                </div>
              </div>
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  updateForm((prev) => ({
                    ...prev,
                    rules: [...prev.rules, { tool: "", action: "ask" }],
                  }))
                }
              >
                <Plus className="h-3 w-3" />
                新增规则
              </Button>
            </div>

            {activeForm.rules.length === 0 ? (
              <p className="py-2 text-xs text-subtle-foreground">
                暂无自定义规则，将按默认安全策略运行。
              </p>
            ) : (
              <div className="space-y-2">
                {activeForm.rules.map((rule, index) => (
                  <div key={index} className="flex items-center gap-2">
                    <Input
                      aria-label={`规则工具 ${index + 1}`}
                      value={rule.tool}
                      placeholder="工具名或通配符，如 write"
                      onChange={(e) =>
                        updateForm((prev) => ({
                          ...prev,
                          rules: prev.rules.map((item, i) =>
                            i === index ? { ...item, tool: e.target.value } : item,
                          ),
                        }))
                      }
                      className="h-8 flex-1 font-mono text-xs"
                    />
                    <div className="inline-flex rounded-lg bg-black/[0.045] p-0.5 text-[11.5px]">
                      {(
                        [
                          ["allow", "允许"],
                          ["ask", "询问"],
                          ["deny", "拒绝"],
                        ] as const
                      ).map(([action, label]) => (
                        <button
                          key={action}
                          type="button"
                          onClick={() =>
                            updateForm((prev) => ({
                              ...prev,
                              rules: prev.rules.map((item, i) =>
                                i === index ? { ...item, action } : item,
                              ),
                            }))
                          }
                          className={cn(
                            "rounded-md px-2 py-1 font-medium transition-all cursor-pointer",
                            rule.action === action
                              ? "bg-surface text-foreground shadow-xs"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8 text-muted-foreground hover:text-destructive"
                      aria-label={`删除规则 ${index + 1}`}
                      onClick={() =>
                        updateForm((prev) => ({
                          ...prev,
                          rules: prev.rules.filter((_, i) => i !== index),
                        }))
                      }
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      <div className="flex items-center justify-between pt-1">
        <span role="status" className="text-xs text-muted-foreground">
          {notice}
        </span>
        <Button size="sm" disabled={!draft || busy} onClick={() => void save()}>
          保存
        </Button>
      </div>
    </div>
  );
}

const memoryTopics: ReadonlyArray<{ file: MemoryFile; label: string; hint: string }> = [
  { file: "project.md", label: "项目背景", hint: "研究区域、分析目标与约定规范" },
  { file: "datasets.md", label: "数据集说明", hint: "常用数据源、波段含义与坐标说明" },
  { file: "lessons.md", label: "分析经验", hint: "历史分析总结的方法偏好与避坑要点" },
];

function MemoryEditor({ projectId, file }: { projectId: string; file: MemoryFile }) {
  const version = useWorkspaceVersion(".pi/rspi/memory/" + file);
  const read = useCallback(
    async () => (await restApi.getMemory(projectId, file)).content,
    [projectId, file],
  );
  const { data, error, reload } = useResource(read, version);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const topic = memoryTopics.find((t) => t.file === file)!;

  async function save() {
    if (draft === null) return;
    setBusy(true);
    setNotice("");
    try {
      await restApi.setMemory(projectId, file, draft);
      setDraft(null);
      setNotice("已保存");
      reload();
    } catch (e) {
      setNotice(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 rounded-2xl border border-border bg-surface p-4 shadow-card">
      <p className="text-xs text-muted-foreground">{topic.hint}</p>
      {error && (
        <div role="alert" className="text-xs text-red-700">
          {error}{" "}
          <button type="button" onClick={reload} className="underline ml-1 cursor-pointer">
            重试
          </button>
        </div>
      )}
      <Textarea
        aria-label="项目记忆"
        rows={11}
        value={draft ?? data ?? ""}
        placeholder="输入可供后续分析自动参考的项目笔记…"
        disabled={busy || (data === undefined && draft === null)}
        onChange={(e) => {
          setDraft(e.target.value);
          setNotice("");
        }}
        className="text-[13px] leading-relaxed"
      />
      <div className="flex items-center justify-between">
        <span role="status" className="text-xs text-muted-foreground">
          {notice}
        </span>
        <Button size="sm" disabled={draft === null || busy} onClick={() => void save()}>
          保存
        </Button>
      </div>
    </div>
  );
}

function MemorySettings({ projectId }: { projectId?: string }) {
  const [file, setFile] = useState<MemoryFile>("project.md");

  if (!projectId) {
    return (
      <div className="rounded-2xl border border-dashed border-border-strong bg-surface/60 px-4 py-10 text-center text-xs text-muted-foreground">
        请先在左侧选择工作区项目，再编辑项目记忆。
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-[14px] font-semibold text-foreground">项目记忆</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          记录项目背景、数据说明与分析经验，将在对话中自动作为上下文参考。
        </p>
      </div>

      <div className="inline-flex rounded-xl bg-black/[0.045] p-1" role="tablist" aria-label="记忆主题">
        {memoryTopics.map((topic) => (
          <button
            key={topic.file}
            type="button"
            role="tab"
            aria-selected={file === topic.file}
            onClick={() => setFile(topic.file)}
            className={cn(
              "rounded-lg px-3 py-1.5 text-xs font-medium transition-all cursor-pointer",
              file === topic.file
                ? "bg-surface text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {topic.label}
          </button>
        ))}
      </div>

      <MemoryEditor key={`${projectId}:${file}`} projectId={projectId} file={file} />
    </div>
  );
}

const navItems: ReadonlyArray<{ id: SettingsSectionId; label: string; icon: typeof Cpu }> = [
  { id: "model", label: "默认模型", icon: Cpu },
  { id: "mcp", label: "扩展服务", icon: Plug },
  { id: "permissions", label: "安全与审批", icon: ShieldCheck },
  { id: "memory", label: "项目记忆", icon: BookOpen },
];

export interface SettingsPanelProps {
  projectId?: string | null;
  section?: SettingsSectionId;
  onSectionChange?: (section: SettingsSectionId) => void;
}

export function SettingsPanel({ projectId, section, onSectionChange }: SettingsPanelProps) {
  const trustVersion = useWorkspaceStore((s) => s.versions["settings/project-trust"] ?? 0);
  const [internalSection, setInternalSection] = useState<SettingsSectionId>("model");
  const activeSection = section ?? internalSection;
  const setSection = (next: SettingsSectionId) => {
    setInternalSection(next);
    onSectionChange?.(next);
  };

  return (
    <div className="flex h-full min-h-0 flex-col sm:flex-row">
      <nav
        aria-label="设置类别"
        className="flex shrink-0 gap-1 border-b border-border bg-background/85 p-3 sm:w-44 sm:flex-col sm:border-b-0 sm:border-r"
      >
        <div className="hidden px-2.5 pb-2 pt-1 text-[11px] font-semibold tracking-wide text-subtle-foreground sm:block">
          偏好设置
        </div>
        {navItems.map(({ id, label, icon: Icon }) => {
          const active = activeSection === id;
          return (
            <button
              key={id}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => setSection(id)}
              className={cn(
                "flex items-center gap-2 rounded-xl px-2.5 py-2 text-[13px] font-medium transition-all cursor-pointer",
                active
                  ? "bg-surface text-foreground shadow-card"
                  : "text-muted-foreground hover:bg-black/[0.045] hover:text-foreground",
              )}
            >
              <Icon className={cn("h-4 w-4 shrink-0", active ? "text-primary" : "opacity-75")} />
              <span className="truncate">{label}</span>
            </button>
          );
        })}
      </nav>

      <div className="min-h-0 flex-1 overflow-y-auto bg-background/40 p-5">
        {activeSection === "model" && <ModelSettings />}
        {activeSection === "mcp" && (
          <McpSettings key={`${projectId ?? "global"}:${trustVersion}`} projectId={projectId ?? undefined} />
        )}
        {activeSection === "permissions" && <PermissionsSettings />}
        {activeSection === "memory" && <MemorySettings projectId={projectId ?? undefined} />}
      </div>
    </div>
  );
}
