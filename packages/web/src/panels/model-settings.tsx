import type { ThinkingLevel } from "@rspi/protocol";
import { useMemo, useState } from "react";
import { AlertCircle, Pencil, Plus, Trash2 } from "@/components/icons";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { THINKING_LEVEL_META } from "@/lib/thinking-levels";
import { cn } from "@/lib/utils";
import {
  restApi,
  type AddedProviderSummary,
  type ModelListEntry,
} from "@/protocol/rest";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceVersion } from "@/stores/workspace-store";
import { AgentSettingsSection } from "./agent-settings-section";
import { ProviderEditorDialog } from "./provider-editor-dialog";
import { SettingsPage } from "./settings-page";
import { errorMessage, useResource } from "./use-resource";

function groupModelsByProvider(
  models: readonly ModelListEntry[],
  providers: readonly AddedProviderSummary[],
) {
  const nameMap = new Map(providers.map((p) => [p.id, p.name]));
  const map = new Map<string, { providerId: string; providerName: string; items: ModelListEntry[] }>();
  for (const model of models) {
    let group = map.get(model.provider);
    if (!group) {
      group = {
        providerId: model.provider,
        providerName: nameMap.get(model.provider) ?? model.provider,
        items: [],
      };
      map.set(model.provider, group);
    }
    group.items.push(model);
  }
  return [...map.values()];
}

export function ModelSettings({ projectId }: { projectId?: string }) {
  const { data, error, reload } = useResource(
    restApi.getModelSettings,
    useWorkspaceVersion("settings/models"),
  );
  const selectModel = useSessionStore((s) => s.selectModel);
  const setThinkingLevel = useSessionStore((s) => s.setThinkingLevel);

  const [chosenKey, setChosenKey] = useState("");
  const [chosenThinking, setChosenThinking] = useState<ThinkingLevel | null>(null);
  const [savingDefault, setSavingDefault] = useState(false);
  const [notice, setNotice] = useState("");

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingProvider, setEditingProvider] = useState<AddedProviderSummary | null>(null);
  const [editorVersion, setEditorVersion] = useState(0);

  const [deletingProvider, setDeletingProvider] = useState<AddedProviderSummary | null>(null);
  const [deleting, setDeleting] = useState(false);

  const models = data?.models ?? [];
  const providers = data?.providers ?? [];
  const presets = data?.presets ?? [];
  const groupedModels = useMemo(() => groupModelsByProvider(models, providers), [models, providers]);

  const currentDefaultKey =
    data?.defaultModel &&
    models.some((m) => m.provider === data.defaultModel!.provider && m.id === data.defaultModel!.modelId)
      ? `${data.defaultModel.provider}\0${data.defaultModel.modelId}`
      : "";
  const activeKey = chosenKey || currentDefaultKey;
  const activeModel = models.find((m) => `${m.provider}\0${m.id}` === activeKey);
  const activeThinking: ThinkingLevel =
    chosenThinking ?? data?.defaultThinkingLevel ?? "medium";
  const supportedThinkingLevels = useMemo<ThinkingLevel[]>(() => {
    if (!activeModel) return ["off"];
    if (activeModel.thinkingLevels && activeModel.thinkingLevels.length > 0) {
      return activeModel.thinkingLevels;
    }
    return activeModel.reasoning ? ["off", "minimal", "low", "medium", "high", "xhigh"] : ["off"];
  }, [activeModel]);

  const defaultDirty =
    (Boolean(chosenKey) && chosenKey !== currentDefaultKey) ||
    (chosenThinking !== null && chosenThinking !== (data?.defaultThinkingLevel ?? "medium"));

  async function applyDefault() {
    if (!activeModel || !defaultDirty) return;
    setSavingDefault(true);
    setNotice("");
    try {
      const modelChanged = Boolean(chosenKey) && chosenKey !== currentDefaultKey;
      const thinkingChanged =
        chosenThinking !== null && chosenThinking !== (data?.defaultThinkingLevel ?? "medium");

      if (modelChanged) {
        await selectModel(activeModel.provider, activeModel.id, thinkingChanged ? chosenThinking ?? undefined : undefined);
      } else if (thinkingChanged && chosenThinking) {
        await setThinkingLevel(chosenThinking);
      }
      setNotice("已更新默认模型");
      setChosenKey("");
      setChosenThinking(null);
      reload();
    } catch (e) {
      setNotice(errorMessage(e));
    } finally {
      setSavingDefault(false);
    }
  }

  function openCreateProvider() {
    setEditingProvider(null);
    setEditorVersion((v) => v + 1);
    setEditorOpen(true);
  }

  function openEditProvider(provider: AddedProviderSummary) {
    setEditingProvider(provider);
    setEditorVersion((v) => v + 1);
    setEditorOpen(true);
  }

  async function confirmDeleteProvider() {
    if (!deletingProvider || deleting) return;
    setDeleting(true);
    setNotice("");
    try {
      await restApi.deleteModelProvider(deletingProvider.id);
      setNotice(`已删除提供商「${deletingProvider.name}」`);
      setDeletingProvider(null);
      setChosenKey("");
      reload();
    } catch (e) {
      setNotice(errorMessage(e));
      setDeletingProvider(null);
    } finally {
      setDeleting(false);
    }
  }

  const activeCapabilities = activeModel
    ? [
        activeModel.provider,
        activeModel.contextWindow ? `${Math.round(activeModel.contextWindow / 1000)}K 上下文` : null,
        activeModel.input?.includes("image") ? "视觉" : null,
        activeModel.reasoning ? "推理" : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  return (
    <SettingsPage title="模型&智能体">

      {error && (
        <div role="alert" className="flex items-center gap-2 text-sm text-foreground">
          <AlertCircle className="text-destructive" />
          <span className="min-w-0 break-words">{error}</span>
          <button
            type="button"
            onClick={reload}
            className="shrink-0 font-medium text-primary hover:text-primary-hover cursor-pointer"
          >
            重试
          </button>
        </div>
      )}

      {/* 默认模型 */}
      <section className="flex flex-col gap-4">
        <div className="flex min-h-9 items-center justify-between gap-4">
          <h4 className="text-base font-medium text-foreground">默认模型</h4>
          {!(data && models.length === 0) && (
            <div className="flex items-center gap-3">
              {notice && (
                <span role="status" className="text-sm text-muted-foreground">
                  {notice}
                </span>
              )}
              <Button
                size="sm"
                disabled={!defaultDirty || savingDefault || !activeModel}
                onClick={() => void applyDefault()}
              >
                应用
              </Button>
            </div>
          )}
        </div>
        {data && models.length === 0 ? (
          <p className="text-sm text-muted-foreground">暂无可用模型</p>
        ) : (
          <>
            <Select
              value={activeKey || undefined}
              disabled={!data || savingDefault || models.length === 0}
              onValueChange={(val) => {
                setChosenKey(val);
                setNotice("");
              }}
            >
              <SelectTrigger aria-label="默认模型">
                <SelectValue placeholder={data ? "选择模型" : "加载中…"} />
              </SelectTrigger>
              <SelectContent>
                {groupedModels.flatMap((group) =>
                  group.items.map((m) => {
                    const key = `${m.provider}\0${m.id}`;
                    const label = m.name && m.name !== m.id ? `${m.name} (${group.providerName})` : `${group.providerName} / ${m.id}`;
                    return (
                      <SelectItem key={key} value={key}>
                        {label}
                      </SelectItem>
                    );
                  }),
                )}
              </SelectContent>
            </Select>

            {activeCapabilities && (
              <p className="text-sm text-muted-foreground">{activeCapabilities}</p>
            )}

            {activeModel && (
              <div className="flex flex-wrap items-center justify-between gap-4">
                <span className="text-sm text-muted-foreground">思考强度</span>
                <div
                  role="radiogroup"
                  aria-label="默认思考强度"
                  className="flex flex-wrap items-center gap-4"
                >
                  {supportedThinkingLevels.map((level) => {
                    const selected = (activeModel.reasoning ? activeThinking : "off") === level;
                    return (
                      <button
                        key={level}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={!activeModel.reasoning || savingDefault}
                        onClick={() => {
                          setChosenThinking(level);
                          setNotice("");
                        }}
                        className={cn(
                          "h-10 text-sm transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-40",
                          selected
                            ? "font-medium text-foreground"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {THINKING_LEVEL_META[level].label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </>
        )}
      </section>

      {/* 提供商列表 */}
      <section className="flex flex-col gap-4">
        <div className="flex min-h-9 items-center justify-between gap-4">
          <h4 className="text-base font-medium text-foreground">
            提供商
            {providers.length > 0 && (
              <span className="ml-2 text-sm font-normal text-muted-foreground">{providers.length}</span>
            )}
          </h4>
          <Button size="sm" variant="secondary" onClick={openCreateProvider} disabled={!data}>
            <Plus />
            添加提供商
          </Button>
        </div>

        {!data && !error ? (
          <p className="text-sm text-muted-foreground">加载中…</p>
        ) : providers.length === 0 ? (
          <p className="text-sm text-muted-foreground">暂无提供商</p>
        ) : (
          <div className="flex flex-col gap-2">
            {providers.map((provider) => {
              const metaParts = [
                provider.kind === "preset" ? "预设" : "自定义",
                `${provider.totalModelCount} 个模型`,
                provider.hasApiKey ? (provider.apiKeyHint ?? "已配置密钥") : null,
                provider.baseUrl ?? null,
              ].filter(Boolean);

              return (
                <div
                  key={provider.id}
                  className="group -mx-3 flex min-h-14 items-center justify-between gap-4 rounded-xl px-3 py-2 transition-colors hover:bg-fill"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-base font-medium text-foreground">
                        {provider.name}
                      </span>
                      {provider.name !== provider.id && (
                        <span className="truncate font-mono text-sm text-muted-foreground">
                          {provider.id}
                        </span>
                      )}
                    </div>
                    <p className="truncate text-sm text-muted-foreground" title={provider.baseUrl}>
                      {metaParts.join(" · ")}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      className="reveal hover:bg-fill-strong"
                      aria-label={`编辑提供商 ${provider.name}`}
                      onClick={() => openEditProvider(provider)}
                    >
                      <Pencil />
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      className="reveal hover:bg-fill-strong"
                      aria-label={`删除提供商 ${provider.name}`}
                      onClick={() => setDeletingProvider(provider)}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {data && models.length === 0 && notice && (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      )}

      <AgentSettingsSection projectId={projectId} models={models} providers={providers} />

      <ProviderEditorDialog
        key={editorVersion}
        open={editorOpen}
        provider={editingProvider}
        presets={presets}
        onClose={() => setEditorOpen(false)}
        onSaved={(message) => {
          setNotice(message);
          setEditorOpen(false);
          setChosenKey("");
          reload();
        }}
      />

      {/* 删除确认 */}
      <Dialog
        open={Boolean(deletingProvider)}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeletingProvider(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>删除提供商</DialogTitle>
            <DialogDescription>确认删除所选模型提供商</DialogDescription>
          </DialogHeader>
          <DialogBody>删除提供商「{deletingProvider?.name}」？</DialogBody>
          <DialogFooter>
            <Button variant="secondary" disabled={deleting} onClick={() => setDeletingProvider(null)}>
              取消
            </Button>
            <Button variant="destructive" disabled={deleting} onClick={() => void confirmDeleteProvider()}>
              {deleting ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsPage>
  );
}
