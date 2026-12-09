import { type FormEvent, useCallback, useMemo, useState } from "react";
import { Pencil, Plus, RefreshCw, Trash2 } from "@/components/icons";
import { ToolMultiPicker } from "@/components/tool-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useToolCatalog } from "@/hooks/use-tool-catalog";
import { restApi, type AddedProviderSummary, type AgentSettingsResponse, type ModelListEntry, type SubagentRoleItem } from "@/protocol/rest";
import { useWorkspaceVersion } from "@/stores/workspace-store";
import {
  ChoiceRow, ConfirmDialog, CrudSection, Field, FormDialog, formatModelLabel, ResourceRow,
  RevealBtn, SaveBar, SelectField, SettingsAlert, ToggleRow, usePersistedDraft,
} from "./settings-page";
import { runAsync, useResource } from "./use-resource";

const FOLLOW = "__default__";
const CUSTOM_LANG = "__custom__";
const LANG_OPTS = [{ value: "zh-CN", label: "简体中文" }, { value: "en", label: "English" }, { value: CUSTOM_LANG, label: "自定义" }] as const;
const SCOPE_OPTS = [{ value: "project", label: "仅当前项目" }, { value: "global", label: "全局" }] as const;

interface SubForm { editing: boolean; name: string; scope: "global" | "project"; description: string; model: string; maxTurns: string; tools: string[]; prompt: string }
interface AgentDraft { vision: string; maxConcurrency: number; language: string; reflectOnSessionEnd: boolean; systemPrompt: string }

const toDraft = (d: AgentSettingsResponse): AgentDraft => ({
  vision: d.roles.vision ?? "", maxConcurrency: d.subagent.maxConcurrency, language: d.language,
  reflectOnSessionEnd: d.memory.reflectOnSessionEnd, systemPrompt: d.systemPrompt,
});
const sameDraft = (a: AgentDraft, b: AgentDraft) =>
  a.vision === b.vision && a.maxConcurrency === b.maxConcurrency && a.language === b.language &&
  a.reflectOnSessionEnd === b.reflectOnSessionEnd && a.systemPrompt === b.systemPrompt;

export interface AgentSettingsSectionProps { projectId?: string; models: readonly ModelListEntry[]; providers: readonly AddedProviderSummary[] }

export function AgentSettingsSection({ projectId, models, providers }: AgentSettingsSectionProps) {
  const version = useWorkspaceVersion("settings/agents");
  const loadSubs = useCallback(() => restApi.listSubagents(projectId), [projectId]);
  const { data: subsData, error: subsError, reload: reloadSubs } = useResource(loadSubs, version);
  const { data: agentData, error: agentError, reload: reloadAgent, mutate: mutateAgent } = useResource(restApi.getAgentSettings, version);

  const [subNotice, setSubNotice] = useState("");
  const [subForm, setSubForm] = useState<SubForm | null>(null);
  const [subError, setSubError] = useState("");
  const [submittingSub, setSubmittingSub] = useState(false);
  const [deletingSub, setDeletingSub] = useState<SubagentRoleItem | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [resettingName, setResettingName] = useState<string | null>(null);
  const { items: toolCatalog, mcpLoading } = useToolCatalog(projectId, Boolean(subForm));

  const [draft, setDraft] = usePersistedDraft<AgentDraft>("agent");
  const [savingAgent, setSavingAgent] = useState(false);
  const [resettingPrompt, setResettingPrompt] = useState(false);
  const [agentNotice, setAgentNotice] = useState("");

  const roles = subsData?.roles ?? [];
  const canWriteProject = Boolean(subsData?.canWriteProject);
  const modelOptions = useMemo(() => {
    const names = new Map(providers.map((p) => [p.id, p.name]));
    return models.map((m) => ({ value: `${m.provider}/${m.id}`, label: formatModelLabel(m, names.get(m.provider) ?? m.provider), hasVision: Boolean(m.input?.includes("image")) }));
  }, [models, providers]);

  const serverDraft = useMemo(() => (agentData ? toDraft(agentData) : null), [agentData]);
  const activeDraft = draft ?? serverDraft;
  const isDirty = Boolean(draft && serverDraft && !sameDraft(draft, serverDraft));
  const patchDraft = (fn: (p: AgentDraft) => AgentDraft) => { if (activeDraft) { setDraft(fn(activeDraft)); setAgentNotice(""); } };

  async function saveSubagent(e: FormEvent) {
    e.preventDefault();
    if (!subForm || submittingSub) return;
    const name = subForm.name.trim();
    if (!name) return setSubError("请输入子智能体名称");
    const maxTurns = Number(subForm.maxTurns.trim());
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 1 || maxTurns > 200) return setSubError("最大轮数需为 1 到 200 之间的整数");
    if (!subForm.tools.length) return setSubError("请至少选择一个可用工具");
    if (!subForm.prompt.trim()) return setSubError("请输入系统提示词");

    await runAsync(setSubmittingSub, setSubError, async () => {
      const body = { scope: subForm.scope, ...(subForm.scope === "project" && projectId ? { projectId } : {}), description: subForm.description.trim(), tools: subForm.tools, model: subForm.model.trim() || null, maxTurns, prompt: subForm.prompt.trim() };
      if (subForm.editing) await restApi.updateSubagent(name, body);
      else await restApi.createSubagent({ name, ...body });
      setSubNotice(`${subForm.editing ? "已更新" : "已新建"}子智能体「${name}」`);
      setSubForm(null);
      reloadSubs();
    });
  }

  async function confirmDeleteSub() {
    if (!deletingSub || deletingBusy) return;
    const target = deletingSub;
    await runAsync(setDeletingBusy, setSubNotice, async () => {
      await restApi.deleteSubagent(target.name, target.scope, target.scope === "project" ? projectId : undefined);
      setSubNotice(`已删除子智能体「${target.name}」`);
      reloadSubs();
    });
    setDeletingSub(null);
  }

  async function saveAgent() {
    if (!draft || !isDirty || savingAgent || resettingPrompt) return;
    await runAsync(setSavingAgent, setAgentNotice, async () => {
      const updated = await restApi.updateAgentSettings({
        roles: { vision: draft.vision.trim() || null },
        subagent: { maxConcurrency: Math.min(4, Math.max(1, Math.round(draft.maxConcurrency))) },
        language: draft.language.trim() || "zh-CN",
        memory: { reflectOnSessionEnd: draft.reflectOnSessionEnd },
        systemPrompt: draft.systemPrompt,
      });
      mutateAgent(updated);
      setDraft(null);
      setAgentNotice("智能体设置已保存");
    });
  }

  async function resetPrompt() {
    if (resettingPrompt || savingAgent) return;
    await runAsync(setResettingPrompt, setAgentNotice, async () => {
      const updated = await restApi.resetSystemPrompt();
      mutateAgent(updated);
      const next = toDraft(updated);
      setDraft((prev) => (!prev ? null : sameDraft({ ...prev, systemPrompt: updated.systemPrompt }, next) ? null : { ...prev, systemPrompt: updated.systemPrompt }));
      setAgentNotice("已恢复默认系统提示词");
    });
  }

  const langPreset = activeDraft ? (activeDraft.language === "zh-CN" || activeDraft.language === "en" ? activeDraft.language : CUSTOM_LANG) : "zh-CN";
  const modelSelectOpts = (val: string, emptyLabel: string, preferVision = false) => {
    const ordered = preferVision ? [...modelOptions].sort((a, b) => Number(b.hasVision) - Number(a.hasVision)) : modelOptions;
    return [
      { value: FOLLOW, label: emptyLabel },
      ...(val && !modelOptions.some((o) => o.value === val) ? [{ value: val, label: val }] : []),
      ...ordered,
    ];
  };

  return (
    <>
      <CrudSection
        title="子智能体" count={roles.length} error={subsError} onRetry={reloadSubs}
        loading={!subsData && !subsError} emptyText="暂无子智能体" notice={subNotice}
        actions={
          <Button size="sm" variant="secondary" disabled={!subsData} onClick={() => { setSubError(""); setSubForm({ editing: false, name: "", scope: canWriteProject ? "project" : "global", description: "", model: "", maxTurns: "20", tools: ["read", "ls", "geo_inspect"], prompt: "" }); }}>
            <Plus />新建子智能体
          </Button>
        }
      >
        {roles.map((r) => {
          const tag = r.overriddenByProject ? "已被项目覆盖" : r.scope === "global" && r.builtin ? (r.customized ? "已自定义" : "默认") : null;
          return (
            <ResourceRow
              key={`${r.scope}:${r.name}`} title={r.name} subtitleTitle={r.description}
              meta={<><span className="shrink-0 text-sm text-muted-foreground">{r.scope === "project" ? "当前项目" : "全局"}</span>{tag && <span className="shrink-0 text-sm text-muted-foreground">{tag}</span>}</>}
              subtitle={[r.description || null, r.model ?? "跟随对话模型", `${r.tools.length} 项工具`, `最多 ${r.maxTurns} 轮`].filter(Boolean).join(" · ")}
              actions={
                <div className="flex items-center gap-1">
                  {r.scope === "global" && r.builtin && r.customized && (
                    <RevealBtn label={`恢复默认 ${r.name}`} title="恢复默认" disabled={resettingName !== null} onClick={() => void runAsync((b) => setResettingName(b ? r.name : null), setSubNotice, async () => { await restApi.resetSubagent(r.name); setSubNotice(`已恢复默认「${r.name}」`); reloadSubs(); })}>
                      <RefreshCw />
                    </RevealBtn>
                  )}
                  <RevealBtn label={`编辑子智能体 ${r.name}`} onClick={() => { setSubError(""); setSubForm({ editing: true, name: r.name, scope: r.scope, description: r.description, model: r.model ?? "", maxTurns: String(r.maxTurns), tools: [...r.tools], prompt: r.prompt }); }}><Pencil /></RevealBtn>
                  {r.deletable && <RevealBtn label={`删除子智能体 ${r.name}`} onClick={() => setDeletingSub(r)}><Trash2 /></RevealBtn>}
                </div>
              }
            />
          );
        })}
      </CrudSection>

      <section className="flex min-w-0 flex-col gap-6">
        <h4 className="text-base font-medium text-foreground">智能体设置</h4>
        {agentError && <SettingsAlert message={agentError} onRetry={reloadAgent} />}
        {!activeDraft && !agentError ? <p className="text-sm text-muted-foreground">加载中…</p> : activeDraft && (
          <div className="flex flex-col gap-6">
            <SelectField label="视觉核验模型" ariaLabel="视觉核验模型" value={activeDraft.vision || FOLLOW} disabled={savingAgent} options={modelSelectOpts(activeDraft.vision, "跟随默认模型", true)} onChange={(v) => patchDraft((p) => ({ ...p, vision: v === FOLLOW ? "" : v }))} />
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="子智能体最大并发数">
                <Input type="number" min={1} max={4} aria-label="子智能体最大并发数" disabled={savingAgent} value={activeDraft.maxConcurrency} onChange={(e) => patchDraft((p) => ({ ...p, maxConcurrency: Math.min(4, Math.max(1, Number(e.target.value) || 1)) }))} className="tabular-nums" />
              </Field>
              <Field label="回复语言">
                <SelectField ariaLabel="回复语言" value={langPreset} disabled={savingAgent} options={LANG_OPTS} onChange={(v) => patchDraft((p) => ({ ...p, language: v === CUSTOM_LANG ? (p.language === "zh-CN" || p.language === "en" ? "" : p.language) : v }))} />
                {langPreset === CUSTOM_LANG && <Input aria-label="自定义回复语言" disabled={savingAgent} value={activeDraft.language} onChange={(e) => patchDraft((p) => ({ ...p, language: e.target.value }))} placeholder="ja-JP" />}
              </Field>
            </div>
            <ToggleRow label="会话结束自动提炼经验" checked={activeDraft.reflectOnSessionEnd} disabled={savingAgent} onChange={(reflectOnSessionEnd) => patchDraft((p) => ({ ...p, reflectOnSessionEnd }))} />
            <Field label="系统提示词" right={agentData?.systemPromptCustomized && <Button size="xs" variant="ghost" disabled={resettingPrompt || savingAgent} onClick={() => void resetPrompt()}><RefreshCw />恢复默认</Button>}>
              <Textarea aria-label="系统提示词" rows={6} disabled={savingAgent || resettingPrompt} value={activeDraft.systemPrompt} onChange={(e) => patchDraft((p) => ({ ...p, systemPrompt: e.target.value }))} />
            </Field>
            <SaveBar notice={agentNotice} disabled={!isDirty || resettingPrompt} busy={savingAgent} busyLabel="保存中…" onSave={() => void saveAgent()} />
          </div>
        )}
      </section>

      <FormDialog
        open={Boolean(subForm)} title={subForm?.editing ? `编辑子智能体 · ${subForm.name}` : "新建子智能体"}
        description={subForm?.editing ? "编辑子智能体配置" : "新建子智能体配置"} error={subError}
        submitting={submittingSub} submitLabel={subForm?.editing ? "保存" : "确认新建"} onClose={() => setSubForm(null)} onSubmit={(e) => void saveSubagent(e)}
      >
        {subForm && (
          <div className="flex flex-col gap-4">
            <Field label="名称"><Input aria-label="子智能体名称" disabled={subForm.editing} value={subForm.name} onChange={(e) => setSubForm({ ...subForm, name: e.target.value })} placeholder="sar-analyst" className="font-mono" /></Field>
            {!subForm.editing && canWriteProject && <ChoiceRow label="范围" ariaLabel="子智能体保存范围" value={subForm.scope} options={SCOPE_OPTS} onChange={(scope) => setSubForm({ ...subForm, scope })} />}
            <Field label="简介"><Input aria-label="子智能体简介" value={subForm.description} onChange={(e) => setSubForm({ ...subForm, description: e.target.value })} /></Field>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <SelectField label="专用模型" ariaLabel="子智能体模型" value={subForm.model || FOLLOW} options={modelSelectOpts(subForm.model, "继承当前对话模型")} onChange={(v) => setSubForm({ ...subForm, model: v === FOLLOW ? "" : v })} />
              <Field label="最大轮数"><Input type="number" min={1} max={200} aria-label="子智能体最大轮数" value={subForm.maxTurns} onChange={(e) => setSubForm({ ...subForm, maxTurns: e.target.value })} className="tabular-nums" /></Field>
            </div>
            <Field label="可用工具"><ToolMultiPicker value={subForm.tools} onChange={(tools) => setSubForm({ ...subForm, tools })} items={toolCatalog} mcpLoading={mcpLoading} disabled={submittingSub} /></Field>
            <Field label="系统提示词"><Textarea aria-label="子智能体系统提示词" rows={6} value={subForm.prompt} onChange={(e) => setSubForm({ ...subForm, prompt: e.target.value })} /></Field>
          </div>
        )}
      </FormDialog>

      <ConfirmDialog open={Boolean(deletingSub)} title="删除子智能体" description="确认删除所选子智能体" body={`删除子智能体「${deletingSub?.name ?? ""}」？`} busy={deletingBusy} onClose={() => setDeletingSub(null)} onConfirm={() => void confirmDeleteSub()} />
    </>
  );
}
