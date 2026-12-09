import { useCallback, useMemo, useState } from "react";
import { AlertCircle, Pencil, Plus, RefreshCw, Trash2 } from "@/components/icons";
import { ToolMultiPicker } from "@/components/tool-picker";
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
import { useToolCatalog } from "@/hooks/use-tool-catalog";
import { cn } from "@/lib/utils";
import {
  restApi,
  type AddedProviderSummary,
  type AgentSettingsResponse,
  type ModelListEntry,
  type SubagentRoleItem,
} from "@/protocol/rest";
import { useWorkspaceVersion } from "@/stores/workspace-store";
import { errorMessage, useResource } from "./use-resource";

const FOLLOW_DEFAULT_VALUE = "__default__";
const CUSTOM_LANGUAGE_VALUE = "__custom__";

const LANGUAGE_PRESETS = [
  { value: "zh-CN", label: "简体中文" },
  { value: "en", label: "English" },
] as const;

interface SubagentFormState {
  editing: boolean;
  name: string;
  scope: "global" | "project";
  description: string;
  model: string;
  maxTurns: string;
  tools: string[];
  prompt: string;
}

interface AgentSettingsDraft {
  vision: string;
  maxConcurrency: number;
  language: string;
  reflectOnSessionEnd: boolean;
  systemPrompt: string;
}

function draftFromAgentSettings(data: AgentSettingsResponse): AgentSettingsDraft {
  return {
    vision: data.roles.vision ?? "",
    maxConcurrency: data.subagent.maxConcurrency,
    language: data.language,
    reflectOnSessionEnd: data.memory.reflectOnSessionEnd,
    systemPrompt: data.systemPrompt,
  };
}

function isSameAgentDraft(a: AgentSettingsDraft, b: AgentSettingsDraft): boolean {
  return (
    a.vision === b.vision &&
    a.maxConcurrency === b.maxConcurrency &&
    a.language === b.language &&
    a.reflectOnSessionEnd === b.reflectOnSessionEnd &&
    a.systemPrompt === b.systemPrompt
  );
}

function emptySubagentForm(canWriteProject: boolean): SubagentFormState {
  return {
    editing: false,
    name: "",
    scope: canWriteProject ? "project" : "global",
    description: "",
    model: "",
    maxTurns: "20",
    tools: ["read", "ls", "geo_inspect"],
    prompt: "",
  };
}

function formFromSubagent(role: SubagentRoleItem): SubagentFormState {
  return {
    editing: true,
    name: role.name,
    scope: role.scope,
    description: role.description,
    model: role.model ?? "",
    maxTurns: String(role.maxTurns),
    tools: [...role.tools],
    prompt: role.prompt,
  };
}

export interface AgentSettingsSectionProps {
  projectId?: string;
  models: readonly ModelListEntry[];
  providers: readonly AddedProviderSummary[];
}

export function AgentSettingsSection({ projectId, models, providers }: AgentSettingsSectionProps) {
  const version = useWorkspaceVersion("settings/agents");
  const loadSubagents = useCallback(() => restApi.listSubagents(projectId), [projectId]);
  const { data: subagentsData, error: subagentsError, reload: reloadSubagents } = useResource(loadSubagents, version);
  const { data: agentData, error: agentError, reload: reloadAgent } = useResource(restApi.getAgentSettings, version);
  const [subagentNotice, setSubagentNotice] = useState("");
  const [editorOpen, setEditorOpen] = useState(false);
  const { items: toolCatalog, mcpLoading } = useToolCatalog(projectId, editorOpen);
  const [subForm, setSubForm] = useState<SubagentFormState | null>(null);
  const [subFormError, setSubFormError] = useState("");
  const [submittingSub, setSubmittingSub] = useState(false);
  const [deletingSub, setDeletingSub] = useState<SubagentRoleItem | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [resettingName, setResettingName] = useState<string | null>(null);

  const [draft, setDraft] = useState<AgentSettingsDraft | null>(null);
  const [savingAgent, setSavingAgent] = useState(false);
  const [resettingPrompt, setResettingPrompt] = useState(false);
  const [agentNotice, setAgentNotice] = useState("");

  const roles = subagentsData?.roles ?? [];
  const canWriteProject = Boolean(subagentsData?.canWriteProject);

  const modelOptions = useMemo(() => {
    const providerNames = new Map(providers.map((p) => [p.id, p.name]));
    return models.map((m) => {
      const value = `${m.provider}/${m.id}`;
      const pName = providerNames.get(m.provider) ?? m.provider;
      const label = m.name && m.name !== m.id ? `${m.name} (${pName})` : `${pName} / ${m.id}`;
      return { value, label, hasVision: Boolean(m.input?.includes("image")) };
    });
  }, [models, providers]);

  const serverDraft = useMemo(
    () => (agentData ? draftFromAgentSettings(agentData) : null),
    [agentData],
  );
  const activeDraft = draft ?? serverDraft;
  const isDirty = Boolean(draft && serverDraft && !isSameAgentDraft(draft, serverDraft));

  function updateDraft(updater: (prev: AgentSettingsDraft) => AgentSettingsDraft) {
    if (!activeDraft) return;
    setDraft(updater(activeDraft));
    setAgentNotice("");
  }

  function openCreateSubagent() {
    setSubForm(emptySubagentForm(canWriteProject));
    setSubFormError("");
    setEditorOpen(true);
  }

  function openEditSubagent(role: SubagentRoleItem) {
    setSubForm(formFromSubagent(role));
    setSubFormError("");
    setEditorOpen(true);
  }

  async function saveSubagent(event: React.FormEvent) {
    event.preventDefault();
    if (!subForm || submittingSub) return;
    const name = subForm.name.trim();
    if (!name) {
      setSubFormError("请输入子智能体名称");
      return;
    }
    const maxTurns = Number(subForm.maxTurns.trim());
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 1 || maxTurns > 200) {
      setSubFormError("最大轮数需为 1 到 200 之间的整数");
      return;
    }
    if (subForm.tools.length === 0) {
      setSubFormError("请至少选择一个可用工具");
      return;
    }
    if (!subForm.prompt.trim()) {
      setSubFormError("请输入系统提示词");
      return;
    }

    setSubmittingSub(true);
    setSubFormError("");
    setSubagentNotice("");
    try {
      const payload = {
        scope: subForm.scope,
        ...(subForm.scope === "project" && projectId ? { projectId } : {}),
        description: subForm.description.trim(),
        tools: subForm.tools,
        model: subForm.model.trim() || null,
        maxTurns,
        prompt: subForm.prompt.trim(),
      };
      if (subForm.editing) {
        await restApi.updateSubagent(name, payload);
        setSubagentNotice(`已更新子智能体「${name}」`);
      } else {
        await restApi.createSubagent({ name, ...payload });
        setSubagentNotice(`已新建子智能体「${name}」`);
      }
      setEditorOpen(false);
      setSubForm(null);
      reloadSubagents();
    } catch (e) {
      setSubFormError(errorMessage(e));
    } finally {
      setSubmittingSub(false);
    }
  }

  async function confirmDeleteSubagent() {
    if (!deletingSub || deletingBusy) return;
    setDeletingBusy(true);
    setSubagentNotice("");
    try {
      await restApi.deleteSubagent(
        deletingSub.name,
        deletingSub.scope,
        deletingSub.scope === "project" ? projectId : undefined,
      );
      setSubagentNotice(`已删除子智能体「${deletingSub.name}」`);
      setDeletingSub(null);
      reloadSubagents();
    } catch (e) {
      setSubagentNotice(errorMessage(e));
      setDeletingSub(null);
    } finally {
      setDeletingBusy(false);
    }
  }

  async function handleResetSubagent(name: string) {
    setResettingName(name);
    setSubagentNotice("");
    try {
      await restApi.resetSubagent(name);
      setSubagentNotice(`已恢复默认「${name}」`);
      reloadSubagents();
    } catch (e) {
      setSubagentNotice(errorMessage(e));
    } finally {
      setResettingName(null);
    }
  }

  async function saveAgentSettings() {
    if (!draft || !isDirty || savingAgent || resettingPrompt) return;
    setSavingAgent(true);
    setAgentNotice("");
    try {
      await restApi.updateAgentSettings({
        roles: {
          vision: draft.vision.trim() || null,
        },
        subagent: {
          maxConcurrency: Math.min(4, Math.max(1, Math.round(draft.maxConcurrency))),
        },
        language: draft.language.trim() || "zh-CN",
        memory: {
          reflectOnSessionEnd: draft.reflectOnSessionEnd,
        },
        systemPrompt: draft.systemPrompt,
      });
      setDraft(null);
      setAgentNotice("智能体设置已保存");
      reloadAgent();
    } catch (e) {
      setAgentNotice(errorMessage(e));
    } finally {
      setSavingAgent(false);
    }
  }

  async function handleResetSystemPrompt() {
    if (resettingPrompt || savingAgent) return;
    setResettingPrompt(true);
    setAgentNotice("");
    try {
      const updated = await restApi.resetSystemPrompt();
      const updatedDraft = draftFromAgentSettings(updated);
      setDraft((prev) => {
        if (!prev) return null;
        const next = { ...prev, systemPrompt: updated.systemPrompt };
        return isSameAgentDraft(next, updatedDraft) ? null : next;
      });
      setAgentNotice("已恢复默认系统提示词");
      reloadAgent();
    } catch (e) {
      setAgentNotice(errorMessage(e));
    } finally {
      setResettingPrompt(false);
    }
  }

  const languagePresetValue = activeDraft
    ? LANGUAGE_PRESETS.some((item) => item.value === activeDraft.language)
      ? activeDraft.language
      : CUSTOM_LANGUAGE_VALUE
    : "zh-CN";

  function renderModelSelect(
    ariaLabel: string,
    currentValue: string,
    onChange: (next: string) => void,
    emptyLabel: string,
    preferVision = false,
  ) {
    const known = modelOptions.some((opt) => opt.value === currentValue);
    const ordered = preferVision
      ? [...modelOptions].sort((a, b) => Number(b.hasVision) - Number(a.hasVision))
      : modelOptions;
    return (
      <Select
        value={currentValue || FOLLOW_DEFAULT_VALUE}
        disabled={savingAgent}
        onValueChange={(val) => onChange(val === FOLLOW_DEFAULT_VALUE ? "" : val)}
      >
        <SelectTrigger aria-label={ariaLabel}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={FOLLOW_DEFAULT_VALUE}>{emptyLabel}</SelectItem>
          {currentValue && !known && (
            <SelectItem value={currentValue}>{currentValue}</SelectItem>
          )}
          {ordered.map((opt) => (
            <SelectItem key={opt.value} value={opt.value}>
              {opt.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  }

  return (
    <>
      {/* 子智能体列表 */}
      <section className="flex min-w-0 flex-col gap-4">
        <div className="flex min-h-9 items-center justify-between gap-4">
          <h4 className="text-base font-medium text-foreground">
            子智能体
            {roles.length > 0 && (
              <span className="ml-2 text-sm font-normal text-muted-foreground">{roles.length}</span>
            )}
          </h4>
          <Button size="sm" variant="secondary" onClick={openCreateSubagent} disabled={!subagentsData}>
            <Plus />
            新建子智能体
          </Button>
        </div>

        {subagentsError && (
          <div role="alert" className="flex items-center gap-2 text-sm text-foreground">
            <AlertCircle className="text-destructive" />
            <span className="min-w-0 break-words">{subagentsError}</span>
            <button
              type="button"
              onClick={reloadSubagents}
              className="shrink-0 font-medium text-primary hover:text-primary-hover cursor-pointer"
            >
              重试
            </button>
          </div>
        )}

        {!subagentsData && !subagentsError ? (
          <p className="text-sm text-muted-foreground">加载中…</p>
        ) : roles.length === 0 ? (
          <p className="text-sm text-muted-foreground">暂无子智能体</p>
        ) : (
          <div className="flex flex-col gap-2">
            {roles.map((role) => {
              const statusTag = role.overriddenByProject
                ? "已被项目覆盖"
                : role.scope === "global" && role.builtin && role.customized
                  ? "已自定义"
                  : role.builtin && role.scope === "global"
                    ? "默认"
                    : null;
              const summaryParts = [
                role.description || null,
                role.model ?? "跟随对话模型",
                `${role.tools.length} 项工具`,
                `最多 ${role.maxTurns} 轮`,
              ].filter(Boolean);

              return (
                <div
                  key={`${role.scope}:${role.name}`}
                  className="group -mx-3 flex min-h-14 items-center justify-between gap-4 rounded-xl px-3 py-2 transition-colors hover:bg-fill"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-3">
                      <span className="truncate text-base font-medium text-foreground">{role.name}</span>
                      <span className="shrink-0 text-sm text-muted-foreground">
                        {role.scope === "project" ? "当前项目" : "全局"}
                      </span>
                      {statusTag && (
                        <span className="shrink-0 text-sm text-muted-foreground">{statusTag}</span>
                      )}
                    </div>
                    <p className="truncate text-sm text-muted-foreground" title={role.description}>
                      {summaryParts.join(" · ")}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {role.scope === "global" && role.builtin && role.customized && (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="reveal hover:bg-fill-strong"
                        disabled={resettingName !== null}
                        aria-label={`恢复默认 ${role.name}`}
                        title="恢复默认"
                        onClick={() => void handleResetSubagent(role.name)}
                      >
                        <RefreshCw />
                      </Button>
                    )}
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      className="reveal hover:bg-fill-strong"
                      aria-label={`编辑子智能体 ${role.name}`}
                      onClick={() => openEditSubagent(role)}
                    >
                      <Pencil />
                    </Button>
                    {role.deletable && (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="reveal hover:bg-fill-strong"
                        aria-label={`删除子智能体 ${role.name}`}
                        onClick={() => setDeletingSub(role)}
                      >
                        <Trash2 />
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {subagentNotice && (
          <p role="status" className="text-sm text-muted-foreground">
            {subagentNotice}
          </p>
        )}
      </section>

      {/* 智能体通用设置 */}
      <section className="flex min-w-0 flex-col gap-6">
        <h4 className="text-base font-medium text-foreground">智能体设置</h4>

        {agentError && (
          <div role="alert" className="flex items-center gap-2 text-sm text-foreground">
            <AlertCircle className="text-destructive" />
            <span className="min-w-0 break-words">{agentError}</span>
            <button
              type="button"
              onClick={reloadAgent}
              className="shrink-0 font-medium text-primary hover:text-primary-hover cursor-pointer"
            >
              重试
            </button>
          </div>
        )}

        {!activeDraft && !agentError ? (
          <p className="text-sm text-muted-foreground">加载中…</p>
        ) : (
          activeDraft && (
            <div className="flex flex-col gap-6">
              <div className="flex flex-col gap-2">
                <label className="text-sm font-medium text-foreground">视觉核验模型</label>
                {renderModelSelect(
                  "视觉核验模型",
                  activeDraft.vision,
                  (vision) => updateDraft((prev) => ({ ...prev, vision })),
                  "跟随默认模型",
                  true,
                )}
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">子智能体最大并发数</label>
                  <Input
                    type="number"
                    min={1}
                    max={4}
                    aria-label="子智能体最大并发数"
                    disabled={savingAgent}
                    value={activeDraft.maxConcurrency}
                    onChange={(e) => {
                      const val = Math.min(4, Math.max(1, Number(e.target.value) || 1));
                      updateDraft((prev) => ({ ...prev, maxConcurrency: val }));
                    }}
                    className="tabular-nums"
                  />
                </div>

                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">回复语言</label>
                  <Select
                    value={languagePresetValue}
                    disabled={savingAgent}
                    onValueChange={(val) => {
                      if (val === CUSTOM_LANGUAGE_VALUE) {
                        updateDraft((prev) => ({
                          ...prev,
                          language: LANGUAGE_PRESETS.some((p) => p.value === prev.language) ? "" : prev.language,
                        }));
                      } else {
                        updateDraft((prev) => ({ ...prev, language: val }));
                      }
                    }}
                  >
                    <SelectTrigger aria-label="回复语言">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {LANGUAGE_PRESETS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                      <SelectItem value={CUSTOM_LANGUAGE_VALUE}>自定义</SelectItem>
                    </SelectContent>
                  </Select>
                  {languagePresetValue === CUSTOM_LANGUAGE_VALUE && (
                    <Input
                      aria-label="自定义回复语言"
                      disabled={savingAgent}
                      value={activeDraft.language}
                      onChange={(e) => updateDraft((prev) => ({ ...prev, language: e.target.value }))}
                      placeholder="ja-JP"
                    />
                  )}
                </div>
              </div>

              <div className="flex items-center justify-between gap-4">
                <span className="text-sm font-medium text-foreground">会话结束自动提炼经验</span>
                <Switch
                  aria-label="会话结束自动提炼经验"
                  checked={activeDraft.reflectOnSessionEnd}
                  disabled={savingAgent}
                  onCheckedChange={(checked) =>
                    updateDraft((prev) => ({ ...prev, reflectOnSessionEnd: checked }))
                  }
                />
              </div>

              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-4">
                  <label className="text-sm font-medium text-foreground">系统提示词</label>
                  {agentData?.systemPromptCustomized && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={resettingPrompt || savingAgent}
                      onClick={() => void handleResetSystemPrompt()}
                    >
                      <RefreshCw />
                      恢复默认
                    </Button>
                  )}
                </div>
                <Textarea
                  aria-label="系统提示词"
                  rows={6}
                  disabled={savingAgent || resettingPrompt}
                  value={activeDraft.systemPrompt}
                  onChange={(e) =>
                    updateDraft((prev) => ({ ...prev, systemPrompt: e.target.value }))
                  }
                />
              </div>

              <div className="flex items-center justify-end gap-4">
                <span role="status" className="min-w-0 flex-1 text-sm text-muted-foreground">
                  {agentNotice}
                </span>
                <Button disabled={!isDirty || savingAgent || resettingPrompt} onClick={() => void saveAgentSettings()}>
                  {savingAgent ? "保存中…" : "保存"}
                </Button>
              </div>
            </div>
          )
        )}
      </section>

      {/* 新建 / 编辑子智能体对话框 */}
      <Dialog
        open={editorOpen}
        onOpenChange={(open) => {
          if (!open && !submittingSub) {
            setEditorOpen(false);
            setSubForm(null);
          }
        }}
      >
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {subForm?.editing ? `编辑子智能体 · ${subForm.name}` : "新建子智能体"}
            </DialogTitle>
            <DialogDescription>
              {subForm?.editing ? "编辑子智能体配置" : "新建子智能体配置"}
            </DialogDescription>
          </DialogHeader>

          {subForm && (
            <form onSubmit={(e) => void saveSubagent(e)} className="flex flex-col gap-6">
              {subFormError && (
                <div role="alert" className="flex items-center gap-2 text-sm text-foreground">
                  <AlertCircle className="text-destructive" />
                  <span className="min-w-0 break-words">{subFormError}</span>
                </div>
              )}

              <div className="flex flex-col gap-4">
                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">名称</label>
                  <Input
                    aria-label="子智能体名称"
                    disabled={subForm.editing}
                    value={subForm.name}
                    onChange={(e) => setSubForm({ ...subForm, name: e.target.value })}
                    placeholder="sar-analyst"
                    className="font-mono"
                  />
                </div>

                {!subForm.editing && canWriteProject && (
                  <div className="flex items-center justify-between gap-4">
                    <span className="text-sm font-medium text-foreground">范围</span>
                    <div className="flex items-center gap-6" role="group" aria-label="子智能体保存范围">
                      {(
                        [
                          ["project", "仅当前项目"],
                          ["global", "全局"],
                        ] as const
                      ).map(([scope, label]) => (
                        <button
                          key={scope}
                          type="button"
                          aria-pressed={subForm.scope === scope}
                          onClick={() => setSubForm({ ...subForm, scope })}
                          className={cn(
                            "h-10 text-sm transition-colors cursor-pointer",
                            subForm.scope === scope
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

                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">简介</label>
                  <Input
                    aria-label="子智能体简介"
                    value={subForm.description}
                    onChange={(e) => setSubForm({ ...subForm, description: e.target.value })}
                  />
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="flex flex-col gap-2">
                    <label className="text-sm font-medium text-foreground">专用模型</label>
                    {renderModelSelect(
                      "子智能体模型",
                      subForm.model,
                      (model) => setSubForm({ ...subForm, model }),
                      "继承当前对话模型",
                    )}
                  </div>

                  <div className="flex flex-col gap-2">
                    <label className="text-sm font-medium text-foreground">最大轮数</label>
                    <Input
                      type="number"
                      min={1}
                      max={200}
                      aria-label="子智能体最大轮数"
                      value={subForm.maxTurns}
                      onChange={(e) => setSubForm({ ...subForm, maxTurns: e.target.value })}
                      className="tabular-nums"
                    />
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">可用工具</label>
                  <ToolMultiPicker
                    value={subForm.tools}
                    onChange={(tools) => setSubForm({ ...subForm, tools })}
                    items={toolCatalog}
                    mcpLoading={mcpLoading}
                    disabled={submittingSub}
                  />
                </div>

                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">系统提示词</label>
                  <Textarea
                    aria-label="子智能体系统提示词"
                    rows={6}
                    value={subForm.prompt}
                    onChange={(e) => setSubForm({ ...subForm, prompt: e.target.value })}
                  />
                </div>
              </div>

              <DialogFooter>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={submittingSub}
                  onClick={() => {
                    setEditorOpen(false);
                    setSubForm(null);
                  }}
                >
                  取消
                </Button>
                <Button type="submit" disabled={submittingSub}>
                  {submittingSub ? "保存中…" : subForm.editing ? "保存" : "确认新建"}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* 删除子智能体确认 */}
      <Dialog
        open={Boolean(deletingSub)}
        onOpenChange={(open) => {
          if (!open && !deletingBusy) setDeletingSub(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>删除子智能体</DialogTitle>
            <DialogDescription>确认删除所选子智能体</DialogDescription>
          </DialogHeader>
          <DialogBody>删除子智能体「{deletingSub?.name}」？</DialogBody>
          <DialogFooter>
            <Button variant="secondary" disabled={deletingBusy} onClick={() => setDeletingSub(null)}>
              取消
            </Button>
            <Button variant="destructive" disabled={deletingBusy} onClick={() => void confirmDeleteSubagent()}>
              {deletingBusy ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
