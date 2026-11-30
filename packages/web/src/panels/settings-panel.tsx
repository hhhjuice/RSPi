import { useCallback, useState } from "react";
import { AlertCircle, Plus, Trash2, X } from "@/components/icons";
import { ToolPicker } from "@/components/tool-picker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useToolCatalog } from "@/hooks/use-tool-catalog";
import { cn } from "@/lib/utils";
import { restApi, type MemoryFile } from "@/protocol/rest";
import type { SettingsSectionId } from "@/stores/layout-store";
import { useWorkspaceStore, useWorkspaceVersion } from "@/stores/workspace-store";
import { AppearanceSettings } from "./appearance-settings";
import { MapSettings } from "./map-settings";
import { McpSettings } from "./mcp-settings";
import { ModelSettings } from "./model-settings";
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

/** 设置页标题行：吸顶对齐弹窗关闭按钮，右侧预留关闭按钮空间。 */
function SettingsHeading({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="sticky-glass-bar sticky top-0 z-10 -mx-10 -mb-4 flex min-h-10 items-center justify-between gap-4 pb-4 pl-10 pr-24 pt-6">
      <h3 className="text-lg font-semibold text-foreground">{title}</h3>
      {children && <div className="flex shrink-0 items-center gap-2">{children}</div>}
    </div>
  );
}

/** 错误提示：一行文字，只有图标用危险色。 */
function SettingsAlert({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex items-center gap-2 text-sm text-foreground">
      <AlertCircle className="text-destructive" />
      <span className="min-w-0 break-words">{message}</span>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="shrink-0 font-medium text-primary hover:text-primary-hover cursor-pointer"
        >
          重试
        </button>
      )}
    </div>
  );
}

const ACTION_OPTIONS = [
  ["allow", "允许"],
  ["ask", "询问"],
  ["deny", "拒绝"],
] as const;

function PermissionsSettings({ projectId }: { projectId?: string }) {
  const version = useWorkspaceVersion("settings/permissions");
  const { data, error, reload } = useResource(restApi.getPermissions, version);
  const { items: toolCatalog, mcpLoading } = useToolCatalog(projectId);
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
    <div className="flex flex-col gap-12">
      <SettingsHeading title="安全与审批">
        <Button size="sm" variant="ghost" disabled={busy} onClick={switchView}>
          {advancedMode ? "可视化视图" : "高级 JSON"}
        </Button>
      </SettingsHeading>

      {error && <SettingsAlert message={error} onRetry={reload} />}

      {advancedMode ? (
        <Textarea
          aria-label="审批规则（JSON）"
          rows={16}
          value={rawJson}
          disabled={busy || !data}
          onChange={(e) => {
            setDraft({ json: e.target.value });
            setNotice("");
          }}
          className="font-mono"
        />
      ) : (
        <>
          <section className="flex flex-col gap-4">
            <h4 className="text-base font-medium text-foreground">上传确认阈值</h4>
            <div className="flex items-center gap-3">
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
                className="w-28 tabular-nums"
              />
              <span className="text-sm text-muted-foreground">MB</span>
            </div>
          </section>

          <section className="flex flex-col gap-4">
            <h4 className="text-base font-medium text-foreground">命令白名单</h4>
            {activeForm.bashAllowlist.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {activeForm.bashAllowlist.map((cmd) => (
                  <Badge key={cmd} variant="outline" className="h-8 gap-1 pr-1 font-mono">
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
                      className="flex items-center justify-center rounded-lg text-muted-foreground hover:text-foreground cursor-pointer"
                    >
                      <X />
                    </button>
                  </Badge>
                ))}
              </div>
            )}
            <form
              className="flex gap-3"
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
                aria-label="新增命令"
                value={newCmd}
                onChange={(e) => setNewCmd(e.target.value)}
                placeholder="gdalinfo"
                className="font-mono"
              />
              <Button type="submit" variant="secondary" disabled={!newCmd.trim()}>
                添加
              </Button>
            </form>
          </section>

          <section className="flex flex-col gap-4">
            <div className="flex items-center justify-between gap-4">
              <h4 className="text-base font-medium text-foreground">工具规则</h4>
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  updateForm((prev) => ({
                    ...prev,
                    rules: [...prev.rules, { tool: "", action: "ask" }],
                  }))
                }
              >
                <Plus />
                新增规则
              </Button>
            </div>
            {activeForm.rules.length > 0 && (
              <div className="flex flex-col gap-2">
                {activeForm.rules.map((rule, index) => (
                  <div key={index} className="group flex items-center gap-4">
                    <ToolPicker
                      ariaLabel={`规则工具 ${index + 1}`}
                      value={rule.tool}
                      items={toolCatalog}
                      mcpLoading={mcpLoading}
                      disabled={!data || busy}
                      onChange={(tool) =>
                        updateForm((prev) => ({
                          ...prev,
                          rules: prev.rules.map((item, i) =>
                            i === index ? { ...item, tool } : item,
                          ),
                        }))
                      }
                    />
                    <div className="flex shrink-0 items-center gap-4" role="group" aria-label={`规则动作 ${index + 1}`}>
                      {ACTION_OPTIONS.map(([action, label]) => (
                        <button
                          key={action}
                          type="button"
                          aria-pressed={rule.action === action}
                          onClick={() =>
                            updateForm((prev) => ({
                              ...prev,
                              rules: prev.rules.map((item, i) =>
                                i === index ? { ...item, action } : item,
                              ),
                            }))
                          }
                          className={cn(
                            "h-10 text-sm transition-colors cursor-pointer",
                            rule.action === action
                              ? "font-medium text-foreground"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      className="reveal shrink-0"
                      aria-label={`删除规则 ${index + 1}`}
                      onClick={() =>
                        updateForm((prev) => ({
                          ...prev,
                          rules: prev.rules.filter((_, i) => i !== index),
                        }))
                      }
                    >
                      <Trash2 />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      <div className="flex items-center justify-end gap-4">
        <span role="status" className="min-w-0 flex-1 text-sm text-muted-foreground">
          {notice}
        </span>
        <Button disabled={!draft || busy} onClick={() => void save()}>
          保存
        </Button>
      </div>
    </div>
  );
}

const memoryTopics: ReadonlyArray<{ file: MemoryFile; label: string }> = [
  { file: "project.md", label: "项目背景" },
  { file: "datasets.md", label: "数据集说明" },
  { file: "lessons.md", label: "分析经验" },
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
    <div className="flex flex-col gap-6">
      {error && <SettingsAlert message={error} onRetry={reload} />}
      <Textarea
        aria-label="项目记忆"
        rows={14}
        value={draft ?? data ?? ""}
        disabled={busy || (data === undefined && draft === null)}
        onChange={(e) => {
          setDraft(e.target.value);
          setNotice("");
        }}
        className="text-base"
      />
      <div className="flex items-center justify-end gap-4">
        <span role="status" className="min-w-0 flex-1 text-sm text-muted-foreground">
          {notice}
        </span>
        <Button disabled={draft === null || busy} onClick={() => void save()}>
          保存
        </Button>
      </div>
    </div>
  );
}

function MemorySettings({ projectId }: { projectId?: string }) {
  const [file, setFile] = useState<MemoryFile>("project.md");

  return (
    <div className="flex flex-col gap-12">
      <SettingsHeading title="项目记忆" />
      {!projectId ? (
        <p className="text-sm text-muted-foreground">选择一个项目</p>
      ) : (
        <Tabs
          value={file}
          onValueChange={(value) => setFile(value as MemoryFile)}
          className="flex flex-col gap-6"
        >
          <TabsList aria-label="记忆主题">
            {memoryTopics.map((topic) => (
              <TabsTrigger key={topic.file} value={topic.file}>
                {topic.label}
              </TabsTrigger>
            ))}
          </TabsList>
          {memoryTopics.map((topic) => (
            <TabsContent key={topic.file} value={topic.file} className="overflow-visible">
              <MemoryEditor key={`${projectId}:${topic.file}`} projectId={projectId} file={topic.file} />
            </TabsContent>
          ))}
        </Tabs>
      )}
    </div>
  );
}

const navItems: ReadonlyArray<{ id: SettingsSectionId; label: string }> = [
  { id: "appearance", label: "外观" },
  { id: "model", label: "模型&智能体" },
  { id: "mcp", label: "连接器&技能" },
  { id: "map", label: "地图" },
  { id: "permissions", label: "安全与审批" },
  { id: "memory", label: "项目记忆" },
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
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col sm:flex-row">
      <nav
        aria-label="设置类别"
        className="flex shrink-0 gap-1 p-6 sm:w-56 sm:flex-col"
      >
        {navItems.map(({ id, label }) => {
          const active = activeSection === id;
          return (
            <button
              key={id}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => setSection(id)}
              className={cn(
                "flex h-10 items-center gap-2 rounded-xl px-3 text-left text-sm transition-colors cursor-pointer",
                active
                  ? "bg-fill font-medium text-foreground"
                  : "text-muted-foreground hover:bg-fill hover:text-foreground",
              )}
            >
              <span className="truncate">{label}</span>
            </button>
          );
        })}
      </nav>

      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-10 pb-10">
        {activeSection === "appearance" && <AppearanceSettings />}
        {activeSection === "model" && (
          <ModelSettings key={`${projectId ?? "global"}:${trustVersion}`} projectId={projectId ?? undefined} />
        )}
        {activeSection === "mcp" && (
          <McpSettings key={`${projectId ?? "global"}:${trustVersion}`} projectId={projectId ?? undefined} />
        )}
        {activeSection === "map" && <MapSettings />}
        {activeSection === "permissions" && (
          <PermissionsSettings key={`${projectId ?? "global"}:${trustVersion}`} projectId={projectId ?? undefined} />
        )}
        {activeSection === "memory" && <MemorySettings projectId={projectId ?? undefined} />}
      </div>
    </div>
  );
}
