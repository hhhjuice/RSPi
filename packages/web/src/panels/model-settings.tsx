import type { ThinkingLevel } from "@rspi/protocol";
import { useMemo, useState } from "react";
import { Pencil, Plus, Trash2 } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { THINKING_LEVEL_META } from "@/lib/thinking-levels";
import { restApi, type AddedProviderSummary, type ModelListEntry } from "@/protocol/rest";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceVersion } from "@/stores/workspace-store";
import { AgentSettingsSection } from "./agent-settings-section";
import { ProviderEditorDialog } from "./provider-editor-dialog";
import { ConfirmDialog, CrudSection, formatModelLabel, InlineChoice, ResourceRow, RevealBtn, SelectField, SettingsAlert, SettingsPage } from "./settings-page";
import { runAsync, useResource } from "./use-resource";

const ALL_THINKING: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
const supportedThinking = (m?: ModelListEntry): ThinkingLevel[] =>
  !m ? ["off"] : m.thinkingLevels?.length ? m.thinkingLevels : m.reasoning ? ALL_THINKING : ["off"];

export function ModelSettings({ projectId }: { projectId?: string }) {
  const { data, error, reload } = useResource(restApi.getModelSettings, useWorkspaceVersion("settings/models"));
  const selectModel = useSessionStore((s) => s.selectModel);
  const setThinkingLevel = useSessionStore((s) => s.setThinkingLevel);

  const [chosenKey, setChosenKey] = useState("");
  const [chosenThinking, setChosenThinking] = useState<ThinkingLevel | null>(null);
  const [savingDefault, setSavingDefault] = useState(false);
  const [notice, setNotice] = useState("");
  const [editorState, setEditorState] = useState<{ open: boolean; provider: AddedProviderSummary | null; ver: number }>({ open: false, provider: null, ver: 0 });
  const [deletingProvider, setDeletingProvider] = useState<AddedProviderSummary | null>(null);
  const [deleting, setDeleting] = useState(false);

  const models = data?.models ?? [];
  const providers = data?.providers ?? [];
  const presets = data?.presets ?? [];
  const providerNames = useMemo(() => new Map(providers.map((p) => [p.id, p.name])), [providers]);

  const currentKey =
    data?.defaultModel && models.some((m) => m.provider === data.defaultModel!.provider && m.id === data.defaultModel!.modelId)
      ? `${data.defaultModel.provider}\0${data.defaultModel.modelId}`
      : "";
  const activeKey = chosenKey || currentKey;
  const activeModel = models.find((m) => `${m.provider}\0${m.id}` === activeKey);
  const levels = useMemo(() => supportedThinking(activeModel), [activeModel]);
  const validThinking = chosenThinking && activeModel?.reasoning && levels.includes(chosenThinking) ? chosenThinking : null;
  const activeThinking: ThinkingLevel = activeModel?.reasoning ? (validThinking ?? data?.defaultThinkingLevel ?? "medium") : "off";

  const modelChanged = Boolean(chosenKey) && chosenKey !== currentKey;
  const thinkingChanged = validThinking !== null && validThinking !== (data?.defaultThinkingLevel ?? "medium");

  async function applyDefault() {
    if (!activeModel || !(modelChanged || thinkingChanged)) return;
    await runAsync(setSavingDefault, setNotice, async () => {
      if (modelChanged) await selectModel(activeModel.provider, activeModel.id, thinkingChanged ? validThinking ?? undefined : undefined);
      else if (thinkingChanged && validThinking) await setThinkingLevel(validThinking);
      setNotice("已更新默认模型");
      setChosenKey("");
      setChosenThinking(null);
      reload();
    });
  }

  async function confirmDelete() {
    if (!deletingProvider || deleting) return;
    const p = deletingProvider;
    await runAsync(setDeleting, setNotice, async () => {
      await restApi.deleteModelProvider(p.id);
      setNotice(`已删除提供商「${p.name}」`);
      setChosenKey("");
      setChosenThinking(null);
      reload();
    });
    setDeletingProvider(null);
  }

  const caps = activeModel
    ? [activeModel.provider, activeModel.contextWindow ? `${Math.round(activeModel.contextWindow / 1000)}K 上下文` : null, activeModel.input?.includes("image") ? "视觉" : null, activeModel.reasoning ? "推理" : null].filter(Boolean).join(" · ")
    : "";

  return (
    <SettingsPage title="模型&智能体">
      {error && <SettingsAlert message={error} onRetry={reload} />}

      <section className="flex flex-col gap-4">
        <div className="flex min-h-9 items-center justify-between gap-4">
          <h4 className="text-base font-medium text-foreground">默认模型</h4>
          {!(data && models.length === 0) && (
            <div className="flex items-center gap-3">
              {notice && <span role="status" className="text-sm text-muted-foreground">{notice}</span>}
              <Button size="sm" disabled={!(modelChanged || thinkingChanged) || savingDefault || !activeModel} onClick={() => void applyDefault()}>应用</Button>
            </div>
          )}
        </div>
        {data && !models.length ? (
          <p className="text-sm text-muted-foreground">暂无可用模型</p>
        ) : (
          <>
            <SelectField
              ariaLabel="默认模型" placeholder={data ? "选择模型" : "加载中…"}
              value={activeKey} disabled={!data || savingDefault || !models.length}
              options={models.map((m) => ({ value: `${m.provider}\0${m.id}`, label: formatModelLabel(m, providerNames.get(m.provider) ?? m.provider) }))}
              onChange={(val) => {
                setChosenKey(val);
                const next = models.find((m) => `${m.provider}\0${m.id}` === val);
                if (!next?.reasoning || (chosenThinking && !supportedThinking(next).includes(chosenThinking))) setChosenThinking(null);
                setNotice("");
              }}
            />
            {caps && <p className="text-sm text-muted-foreground">{caps}</p>}
            {activeModel && (
              <div className="flex flex-wrap items-center justify-between gap-4">
                <span className="text-sm text-muted-foreground">思考强度</span>
                <InlineChoice role="radiogroup" ariaLabel="默认思考强度" className="gap-4" value={activeThinking} disabled={!activeModel.reasoning || savingDefault} options={levels.map((l) => ({ value: l, label: THINKING_LEVEL_META[l].label }))} onChange={(l) => { setChosenThinking(l); setNotice(""); }} />
              </div>
            )}
          </>
        )}
      </section>

      <CrudSection
        title="提供商" count={providers.length} loading={!data && !error} emptyText="暂无提供商"
        notice={data && !models.length ? notice : undefined}
        actions={<Button size="sm" variant="secondary" disabled={!data} onClick={() => setEditorState((s) => ({ open: true, provider: null, ver: s.ver + 1 }))}><Plus />添加提供商</Button>}
      >
        {providers.map((p) => (
          <ResourceRow
            key={p.id} title={p.name} subtitleTitle={p.baseUrl}
            meta={p.name !== p.id ? <span className="truncate font-mono text-sm text-muted-foreground">{p.id}</span> : null}
            subtitle={[p.kind === "preset" ? "预设" : "自定义", `${p.totalModelCount} 个模型`, p.hasApiKey ? (p.apiKeyHint ?? "已配置密钥") : null, p.baseUrl ?? null].filter(Boolean).join(" · ")}
            actions={
              <div className="flex items-center gap-1">
                <RevealBtn label={`编辑提供商 ${p.name}`} onClick={() => setEditorState((s) => ({ open: true, provider: p, ver: s.ver + 1 }))}><Pencil /></RevealBtn>
                <RevealBtn label={`删除提供商 ${p.name}`} onClick={() => setDeletingProvider(p)}><Trash2 /></RevealBtn>
              </div>
            }
          />
        ))}
      </CrudSection>

      <AgentSettingsSection projectId={projectId} models={models} providers={providers} />

      {editorState.open && (
        <ProviderEditorDialog
          key={editorState.ver} open={editorState.open} provider={editorState.provider} presets={presets}
          onClose={() => setEditorState((s) => ({ ...s, open: false }))}
          onSaved={(msg) => { setNotice(msg); setEditorState((s) => ({ ...s, open: false })); setChosenKey(""); setChosenThinking(null); reload(); }}
        />
      )}
      <ConfirmDialog open={Boolean(deletingProvider)} title="删除提供商" description="确认删除所选模型提供商" body={`删除提供商「${deletingProvider?.name ?? ""}」？`} busy={deleting} onClose={() => setDeletingProvider(null)} onConfirm={() => void confirmDelete()} />
    </SettingsPage>
  );
}
