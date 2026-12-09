import { type FormEvent, useCallback, useMemo, useState } from "react";
import { Pencil, Plus, RefreshCw, Trash2 } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { restApi, type McpConfigResponse, type McpServerConfigSummary } from "@/protocol/rest";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceVersion } from "@/stores/workspace-store";
import {
  ChoiceRow, ConfirmDialog, CrudSection, Field, FormDialog, KvListEditor,
  kvRowsToRecord, type KvRow, ResourceRow, RevealBtn, SelectField, SettingsPage,
} from "./settings-page";
import { SkillsSection } from "./skills-section";
import { runAsync, useResource } from "./use-resource";

const EXPOSURE_OPTS = [
  { value: "deferred", label: "按需检索" }, { value: "direct", label: "直接加载" },
  { value: "codemode", label: "脚本模式" }, { value: "hidden", label: "隐藏" },
] as const;
const TRANSPORT_OPTS = [{ value: "http", label: "HTTP" }, { value: "stdio", label: "本地命令" }] as const;
const SCOPE_OPTS = [{ value: "global", label: "全局" }, { value: "project", label: "仅当前项目" }] as const;

interface McpForm {
  editing: boolean; name: string; scope: "global" | "project"; transport: "http" | "stdio";
  url: string; headers: KvRow[]; command: string; argsText: string; cwd: string;
  env: KvRow[]; timeout: string; exposure: string; description: string; enabled: boolean;
}

const emptyMcp = (): McpForm => ({
  editing: false, name: "", scope: "global", transport: "http", url: "", headers: [],
  command: "", argsText: "", cwd: "", env: [], timeout: "60", exposure: "deferred", description: "", enabled: true,
});
const fromMcp = (s: McpServerConfigSummary): McpForm => ({
  editing: true, name: s.name, scope: s.scope === "project" ? "project" : "global", transport: s.transport,
  url: s.url ?? "", headers: s.headerKeys.map((key) => ({ key, value: "", preserved: true })),
  command: s.command ?? "", argsText: (s.args ?? []).join("\n"), cwd: s.cwd ?? "",
  env: s.envKeys.map((key) => ({ key, value: "", preserved: true })),
  timeout: s.timeout ? String(s.timeout) : "", exposure: s.exposure ?? "deferred", description: s.description ?? "", enabled: s.enabled,
});

function statusMeta(state: string | undefined, enabled: boolean) {
  if (!enabled || state === "disabled") return { label: "已停用", online: false };
  if (state === "connected") return { label: "在线", online: true };
  if (state === "error" || state === "failed") return { label: "连接异常", online: false };
  return { label: state ? "离线" : "检测中", online: false };
}

export function McpSettings({ projectId }: { projectId?: string }) {
  const version = useWorkspaceVersion("settings/mcp");
  const loadMcpStatus = useSessionStore((s) => s.loadMcpStatus);
  const loadConfig = useCallback(async (): Promise<McpConfigResponse | null> => {
    try { return await restApi.getMcpConfig(projectId); } catch { return null; }
  }, [projectId]);
  const loadStatus = useCallback(() => loadMcpStatus(projectId), [loadMcpStatus, projectId]);
  const { data: configData, reload: reloadConfig } = useResource(loadConfig, version);
  const { data: statusData, error: statusError, reload: reloadStatus } = useResource(loadStatus, version);
  const reloadAll = useCallback(() => { reloadConfig(); reloadStatus(); }, [reloadConfig, reloadStatus]);

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [form, setForm] = useState<McpForm | null>(null);
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [deletingTarget, setDeletingTarget] = useState<{ name: string; scope?: string } | null>(null);
  const [deleting, setDeleting] = useState(false);

  const projectNames = useMemo(() => new Set((configData?.servers ?? []).filter((s) => s.scope === "project").map((s) => s.name)), [configData]);
  const scopedPid = (name: string, scope?: string) => (scope === "global" && projectNames.has(name) ? undefined : projectId);

  const servers = useMemo(() => {
    const byName = new Map((statusData?.servers ?? []).map((s) => [s.name, s]));
    const seen = new Set<string>();
    const list = (configData?.servers ?? []).map((cfg) => {
      seen.add(cfg.name);
      const st = byName.get(cfg.name);
      return { key: `${cfg.scope}:${cfg.name}`, name: cfg.name, enabled: st ? st.enabled : cfg.enabled, state: st?.state, tools: st?.tools ?? [], config: cfg as McpServerConfigSummary | undefined };
    });
    for (const st of statusData?.servers ?? []) {
      if (!seen.has(st.name)) list.push({ key: `runtime:${st.name}`, name: st.name, enabled: st.enabled, state: st.state, tools: st.tools, config: undefined });
    }
    return list;
  }, [configData, statusData]);

  async function saveServer(e: FormEvent) {
    e.preventDefault();
    if (!form || submitting) return;
    const name = form.name.trim();
    if (!name) return setFormError("请输入连接器名称");
    const timeoutNum = form.timeout.trim() ? Number(form.timeout.trim()) : undefined;
    if (timeoutNum !== undefined && (!Number.isFinite(timeoutNum) || timeoutNum <= 0)) return setFormError("超时时间必须为正整数");
    const common = {
      transport: form.transport, enabled: form.enabled,
      ...(form.description.trim() ? { description: form.description.trim() } : {}),
      ...(form.exposure ? { exposure: form.exposure } : {}),
      ...(timeoutNum ? { timeout: Math.round(timeoutNum) } : {}),
      ...(form.transport === "http"
        ? { url: form.url.trim(), headers: kvRowsToRecord(form.headers) }
        : { command: form.command.trim(), args: form.argsText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {}), env: kvRowsToRecord(form.env) }),
    };

    await runAsync(setSubmitting, setFormError, async () => {
      if (form.editing) {
        const pid = scopedPid(name, form.scope);
        await restApi.updateMcpServer(name, { ...common, ...(pid ? { projectId: pid } : {}) });
      } else {
        await restApi.createMcpServer({ name, scope: form.scope, ...(form.scope === "project" && projectId ? { projectId } : {}), ...common });
      }
      setNotice(`${form.editing ? "已更新" : "已添加"}连接器「${name}」`);
      setForm(null);
      reloadAll();
    });
  }

  async function confirmDelete() {
    if (!deletingTarget || deleting) return;
    const t = deletingTarget;
    await runAsync(setDeleting, setNotice, async () => {
      await restApi.deleteMcpServer(t.name, scopedPid(t.name, t.scope));
      setNotice(`已删除连接器「${t.name}」`);
      reloadAll();
    });
    setDeletingTarget(null);
  }

  return (
    <SettingsPage title="连接器&技能">
      <CrudSection
        title="连接器" count={servers.length} error={statusError} notice={notice} emptyText="暂无连接器"
        loading={configData === undefined && statusData === undefined && !statusError}
        actions={
          <>
            <Button size="icon" variant="ghost" aria-label="刷新" title="刷新" onClick={reloadAll}><RefreshCw /></Button>
            <Button size="sm" variant="secondary" onClick={() => { setFormError(""); setForm(emptyMcp()); }}><Plus />添加连接器</Button>
          </>
        }
      >
        {servers.map((s) => {
          const meta = statusMeta(s.state, s.enabled);
          const cfg = s.config;
          const endpoint = cfg ? (cfg.transport === "http" ? cfg.url : [cfg.command, ...(cfg.args ?? [])].filter(Boolean).join(" ")) : undefined;
          return (
            <ResourceRow
              key={s.key} title={s.name} subtitleTitle={endpoint}
              meta={<span className={cn("shrink-0 text-sm", meta.online ? "font-medium text-primary" : "text-muted-foreground")}>{meta.label}</span>}
              subtitle={[cfg ? (cfg.transport === "http" ? "HTTP" : "本地命令") : null, cfg ? (cfg.scope === "project" ? "当前项目" : cfg.scope === "extension" ? "内置" : "全局") : null, `${s.tools.length} 项能力`, endpoint ?? null].filter(Boolean).join(" · ")}
              actions={
                <>
                  {cfg?.editable && (
                    <div className="flex items-center gap-1">
                      <RevealBtn label={`编辑连接器 ${s.name}`} onClick={() => { setFormError(""); setForm(fromMcp(cfg)); }}><Pencil /></RevealBtn>
                      <RevealBtn label={`删除连接器 ${s.name}`} onClick={() => setDeletingTarget({ name: s.name, scope: cfg.scope })}><Trash2 /></RevealBtn>
                    </div>
                  )}
                  <Switch
                    aria-label={`${s.enabled ? "停用" : "启用"} ${s.name}`} checked={s.enabled} disabled={busyKey !== null}
                    onCheckedChange={(checked) => void runAsync((b) => setBusyKey(b ? s.key : null), setNotice, async () => {
                      await restApi.setMcpEnabled(s.name, checked, scopedPid(s.name, cfg?.scope));
                      setNotice(`${checked ? "已启用" : "已停用"}「${s.name}」`);
                      reloadAll();
                    })}
                  />
                </>
              }
            />
          );
        })}
      </CrudSection>

      <SkillsSection projectId={projectId} />

      <FormDialog
        open={Boolean(form)} title={form?.editing ? `编辑连接器 · ${form.name}` : "添加连接器"}
        description={form?.editing ? "编辑连接器配置" : "添加连接器配置"} error={formError}
        submitting={submitting} submitLabel={form?.editing ? "保存" : "确认添加"} onClose={() => setForm(null)} onSubmit={(e) => void saveServer(e)}
      >
        {form && (
          <div className="flex flex-col gap-4">
            <Field label="连接器名称"><Input aria-label="连接器名称" disabled={form.editing} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="my-mcp" className="font-mono" /></Field>
            <ChoiceRow label="连接方式" ariaLabel="连接方式" value={form.transport} options={TRANSPORT_OPTS} onChange={(transport) => setForm({ ...form, transport })} />
            {!form.editing && configData?.canWriteProject && <ChoiceRow label="范围" ariaLabel="保存范围" value={form.scope} options={SCOPE_OPTS} onChange={(scope) => setForm({ ...form, scope })} />}
            {form.transport === "http" ? (
              <>
                <Field label="服务地址"><Input aria-label="连接器地址" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="http://127.0.0.1:8080/mcp" className="font-mono" /></Field>
                <KvListEditor title="请求头" rows={form.headers} onChange={(headers) => setForm({ ...form, headers })} keyAria="请求头名称" valueAria="请求头值" removeAria="移除请求头" keyPlaceholder="Authorization" valuePlaceholder="Bearer ${TOKEN}" />
              </>
            ) : (
              <>
                <Field label="启动命令"><Input aria-label="启动命令" value={form.command} onChange={(e) => setForm({ ...form, command: e.target.value })} placeholder="npx" className="font-mono" /></Field>
                <Field label="命令参数"><Textarea aria-label="命令参数" rows={3} value={form.argsText} onChange={(e) => setForm({ ...form, argsText: e.target.value })} className="font-mono" /></Field>
                <Field label="工作目录"><Input aria-label="工作目录" value={form.cwd} onChange={(e) => setForm({ ...form, cwd: e.target.value })} className="font-mono" /></Field>
                <KvListEditor title="环境变量" rows={form.env} onChange={(env) => setForm({ ...form, env })} keyAria="环境变量名" valueAria="环境变量值" removeAria="移除环境变量" keyPlaceholder="KEY" valuePlaceholder="VALUE" />
              </>
            )}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <SelectField label="加载方式" ariaLabel="工具加载方式" value={form.exposure} options={EXPOSURE_OPTS} onChange={(exposure) => setForm({ ...form, exposure })} />
              <Field label="超时（秒）"><Input type="number" min={5} aria-label="超时时间" value={form.timeout} onChange={(e) => setForm({ ...form, timeout: e.target.value })} placeholder="60" className="tabular-nums" /></Field>
            </div>
            <Field label="简介"><Input aria-label="服务简介" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
          </div>
        )}
      </FormDialog>

      <ConfirmDialog open={Boolean(deletingTarget)} title="删除连接器" description="确认删除所选连接器" body={`删除连接器「${deletingTarget?.name ?? ""}」？`} busy={deleting} onClose={() => setDeletingTarget(null)} onConfirm={() => void confirmDelete()} />
    </SettingsPage>
  );
}
