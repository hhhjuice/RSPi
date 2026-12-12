import { lazy, Suspense, useCallback, useRef, useState } from "react";
import { Loader2, Plus, Trash2, X } from "@/components/icons";
import { ToolPicker } from "@/components/tool-picker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useToolCatalog } from "@/hooks/use-tool-catalog";
import { cn } from "@/lib/utils";
import { restApi, type MemoryFile } from "@/protocol/rest";
import { DEFAULT_SETTINGS_SECTION, type SettingsSectionId } from "@/stores/layout-store";
import { useWorkspaceStore, useWorkspaceVersion } from "@/stores/workspace-store";
import { AppearanceSettings } from "./appearance-settings";
import { InlineChoice, SaveBar, SettingsAlert, SettingsDraftsContext, SettingsPage, usePersistedDraft } from "./settings-page";
import { runAsync, useResource, useStableRowKeys } from "./use-resource";

const ModelSettings = lazy(() => import("./model-settings").then((m) => ({ default: m.ModelSettings })));
const McpSettings = lazy(() => import("./mcp-settings").then((m) => ({ default: m.McpSettings })));
const MapSettings = lazy(() => import("./map-settings").then((m) => ({ default: m.MapSettings })));

interface PermissionRule { tool: string; action: "allow" | "ask" | "deny"; paths?: string[] }
interface PermissionsModel { rules: PermissionRule[]; bashAllowlist: string[] }
type PermissionsDraft = { form: PermissionsModel; json?: never } | { json: string; form?: PermissionsModel };

const ACTION_OPTS = [{ value: "allow", label: "允许" }, { value: "ask", label: "询问" }, { value: "deny", label: "拒绝" }] as const;
const MEMORY_TOPICS: ReadonlyArray<{ file: MemoryFile; label: string }> = [
  { file: "project.md", label: "项目背景" }, { file: "datasets.md", label: "数据集说明" }, { file: "lessons.md", label: "分析经验" },
];
const NAV_ITEMS: ReadonlyArray<{ id: SettingsSectionId; label: string }> = [
  { id: "appearance", label: "外观" }, { id: "model", label: "模型&智能体" }, { id: "mcp", label: "连接器&技能" },
  { id: "map", label: "地图" }, { id: "permissions", label: "安全与审批" }, { id: "memory", label: "项目记忆" },
];

function parsePermissionsJson(json: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(json);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("配置必须为有效的 JSON 对象");
  return parsed as Record<string, unknown>;
}

function normalizePermissions(raw: Record<string, unknown> | undefined): PermissionsModel {
  const rules: PermissionRule[] = Array.isArray(raw?.rules)
    ? raw.rules
        .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"))
        .map((r) => ({
          tool: typeof r.tool === "string" ? r.tool : "",
          action: r.action === "allow" || r.action === "deny" ? r.action : "ask",
          ...(Array.isArray(r.paths) ? { paths: r.paths.filter((p): p is string => typeof p === "string" && p.length > 0) } : {}),
        }))
    : [];
  return { rules, bashAllowlist: Array.isArray(raw?.bashAllowlist) ? raw.bashAllowlist.filter((i): i is string => typeof i === "string") : [] };
}

function PermissionsSettings({ projectId }: { projectId?: string }) {
  const { data, error, reload, mutate } = useResource(restApi.getPermissions, useWorkspaceVersion("settings/permissions"));
  const { items: toolCatalog, mcpLoading } = useToolCatalog(projectId);
  const [advancedMode, setAdvancedMode] = useState(false);
  const [draft, setDraft] = usePersistedDraft<PermissionsDraft>("permissions");
  const [newCmd, setNewCmd] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const { getKey: getRuleKey, replaceRow: replaceRule } = useStableRowKeys<PermissionRule>("rule");

  const activeForm = draft?.form ?? normalizePermissions(data);
  const rawJson = draft?.json ?? JSON.stringify(draft?.form ?? data, null, 2) ?? "";
  const updateForm = (fn: (p: PermissionsModel) => PermissionsModel) => { setDraft({ form: fn(activeForm) }); setNotice(""); };

  function switchView() {
    if (advancedMode && draft?.json !== undefined) {
      try { setDraft({ json: draft.json, form: normalizePermissions(parsePermissionsJson(draft.json)) }); }
      catch { return setNotice("请修正 JSON 后再切换视图"); }
    }
    setAdvancedMode(!advancedMode);
    setNotice("");
  }

  async function save() {
    if (!data || !draft) return;
    await runAsync(setBusy, setNotice, async () => {
      const payload = draft.json !== undefined
        ? parsePermissionsJson(draft.json)
        : { rules: draft.form.rules.filter((r) => r.tool.trim()), bashAllowlist: draft.form.bashAllowlist.filter((c) => c.trim()) };
      mutate(await restApi.setPermissions(payload));
      setDraft((cur) => (cur === draft ? null : cur));
      setNotice("审批规则已保存");
    });
  }

  return (
    <SettingsPage title="安全与审批" actions={<Button size="sm" variant="ghost" disabled={busy} onClick={switchView}>{advancedMode ? "可视化视图" : "高级 JSON"}</Button>}>
      {error && <SettingsAlert message={error} onRetry={reload} />}
      {advancedMode ? (
        <Textarea aria-label="审批规则（JSON）" rows={16} value={rawJson} disabled={busy || !data} onChange={(e) => { setDraft({ json: e.target.value }); setNotice(""); }} className="font-mono" />
      ) : (
        <>
          <section className="flex flex-col gap-4">
            <h4 className="text-base font-medium text-foreground">命令白名单</h4>
            {activeForm.bashAllowlist.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {activeForm.bashAllowlist.map((cmd) => (
                  <Badge key={cmd} variant="outline" className="h-8 gap-1 pr-1 font-mono">
                    {cmd}
                    <button type="button" disabled={!data || busy} aria-label={`移除命令 ${cmd}`} onClick={() => updateForm((p) => ({ ...p, bashAllowlist: p.bashAllowlist.filter((i) => i !== cmd) }))} className="flex items-center justify-center rounded-lg text-muted-foreground hover:text-foreground cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"><X /></button>
                  </Badge>
                ))}
              </div>
            )}
            <form className="flex gap-3" onSubmit={(e) => { e.preventDefault(); if (!data || busy) return; const cmd = newCmd.trim(); if (!cmd) return; if (!activeForm.bashAllowlist.includes(cmd)) updateForm((p) => ({ ...p, bashAllowlist: [...p.bashAllowlist, cmd] })); setNewCmd(""); }}>
              <Input aria-label="新增命令" value={newCmd} disabled={!data || busy} onChange={(e) => setNewCmd(e.target.value)} placeholder="gdalinfo" className="font-mono" />
              <Button type="submit" variant="secondary" disabled={!data || busy || !newCmd.trim()}>添加</Button>
            </form>
          </section>

          <section className="flex flex-col gap-4">
            <div className="flex items-center justify-between gap-4">
              <h4 className="text-base font-medium text-foreground">工具规则</h4>
              <Button size="sm" variant="ghost" disabled={!data || busy} onClick={() => updateForm((p) => ({ ...p, rules: [...p.rules, { tool: "", action: "ask" }] }))}><Plus />新增规则</Button>
            </div>
            {activeForm.rules.length > 0 && (
              <div className="flex flex-col gap-2">
                {activeForm.rules.map((rule, idx) => (
                  <div key={getRuleKey(rule)} className="group flex items-center gap-4">
                    <ToolPicker ariaLabel={`规则工具 ${idx + 1}`} value={rule.tool} items={toolCatalog} mcpLoading={mcpLoading} disabled={!data || busy} onChange={(tool) => updateForm((p) => ({ ...p, rules: p.rules.map((r, i) => (i === idx ? replaceRule(r, { ...r, tool }) : r)) }))} />
                    <InlineChoice ariaLabel={`规则动作 ${idx + 1}`} className="shrink-0" value={rule.action} options={ACTION_OPTS} disabled={!data || busy} onChange={(action) => updateForm((p) => ({ ...p, rules: p.rules.map((r, i) => (i === idx ? replaceRule(r, { ...r, action }) : r)) }))} />
                    <Button size="icon-sm" variant="ghost" className="reveal shrink-0" disabled={!data || busy} aria-label={`删除规则 ${idx + 1}`} onClick={() => updateForm((p) => ({ ...p, rules: p.rules.filter((_, i) => i !== idx) }))}><Trash2 /></Button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
      <SaveBar notice={notice} disabled={!data || !draft} busy={busy} onSave={() => void save()} />
    </SettingsPage>
  );
}

function MemoryEditor({ projectId, file }: { projectId: string; file: MemoryFile }) {
  const version = useWorkspaceVersion(`.pi/rspi/memory/${file}`);
  const read = useCallback(async () => (await restApi.getMemory(projectId, file)).content, [projectId, file]);
  const { data, error, reload, mutate } = useResource(read, version);
  const [draft, setDraft] = usePersistedDraft<string>(`memory:${projectId}:${file}`);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  return (
    <div className="flex flex-col gap-6">
      {error && <SettingsAlert message={error} onRetry={reload} />}
      <Textarea aria-label="项目记忆" rows={14} value={draft ?? data ?? ""} disabled={busy || (data === undefined && draft === null)} onChange={(e) => { setDraft(e.target.value); setNotice(""); }} className="text-base" />
      <SaveBar notice={notice} disabled={draft === null} busy={busy} onSave={() => draft !== null && void runAsync(setBusy, setNotice, async () => { mutate((await restApi.setMemory(projectId, file, draft)).content); setDraft(null); setNotice("已保存"); })} />
    </div>
  );
}

function MemorySettings({ projectId }: { projectId?: string }) {
  const [file, setFile] = useState<MemoryFile>("project.md");
  return (
    <SettingsPage title="项目记忆">
      {!projectId ? <p className="text-sm text-muted-foreground">选择一个项目</p> : (
        <Tabs value={file} onValueChange={(v) => setFile(v as MemoryFile)} className="flex flex-col gap-6">
          <TabsList aria-label="记忆主题">{MEMORY_TOPICS.map((t) => <TabsTrigger key={t.file} value={t.file}>{t.label}</TabsTrigger>)}</TabsList>
          {MEMORY_TOPICS.map((t) => <TabsContent key={t.file} value={t.file} className="overflow-visible"><MemoryEditor key={`${projectId}:${t.file}`} projectId={projectId} file={t.file} /></TabsContent>)}
        </Tabs>
      )}
    </SettingsPage>
  );
}

export interface SettingsPanelProps { projectId?: string | null; section?: SettingsSectionId; onSectionChange?: (section: SettingsSectionId) => void }

export function SettingsPanel({ projectId, section, onSectionChange }: SettingsPanelProps) {
  const trustVersion = useWorkspaceStore((s) => s.versions["settings/project-trust"] ?? 0);
  const scopeKey = `${projectId ?? "global"}:${trustVersion}`;
  const draftsRef = useRef(new Map<string, unknown>());
  const prevScope = useRef(scopeKey);
  if (prevScope.current !== scopeKey) { draftsRef.current.clear(); prevScope.current = scopeKey; }

  const [internal, setInternal] = useState<SettingsSectionId>(DEFAULT_SETTINGS_SECTION);
  const active = section ?? internal;
  const pid = projectId ?? undefined;

  return (
    <SettingsDraftsContext.Provider value={draftsRef.current}>
      <div className="flex h-full min-h-0 w-full min-w-0 flex-col sm:flex-row">
        <nav aria-label="设置类别" className="settings-nav flex shrink-0 gap-1 overflow-auto bg-fill p-4 sm:w-52 sm:flex-col">
          {NAV_ITEMS.map(({ id, label }) => (
            <button key={id} type="button" aria-current={active === id ? "page" : undefined} onClick={() => { setInternal(id); onSectionChange?.(id); }} className={cn("flex h-10 shrink-0 items-center gap-2 rounded-xl px-3 text-left text-sm transition-colors cursor-pointer", active === id ? "bg-surface-solid font-medium text-foreground" : "text-muted-foreground hover:bg-fill hover:text-foreground")}>
              <span className="truncate">{label}</span>
            </button>
          ))}
        </nav>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <Suspense fallback={<div className="flex flex-1 items-center justify-center p-6 text-muted-foreground"><Loader2 className="animate-spin" aria-label="加载中" /></div>}>
            {active === "appearance" && <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-4 pb-10 sm:px-10"><AppearanceSettings /></div>}
            {active === "model" && <ModelSettings key={scopeKey} projectId={pid} />}
            {active === "mcp" && <McpSettings key={scopeKey} projectId={pid} />}
            {active === "map" && <MapSettings />}
            {active === "permissions" && <PermissionsSettings key={scopeKey} projectId={pid} />}
            {active === "memory" && <MemorySettings projectId={pid} />}
          </Suspense>
        </div>
      </div>
    </SettingsDraftsContext.Provider>
  );
}
