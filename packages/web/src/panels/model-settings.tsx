import type { ThinkingLevel } from "@rspi/protocol";
import {
  Brain,
  Check,
  DownloadCloud,
  Eye,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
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
import { THINKING_LEVEL_META } from "@/lib/thinking-levels";
import { cn } from "@/lib/utils";
import {
  restApi,
  type AddedProviderSummary,
  type CustomModelEntry,
  type ModelListEntry,
  type PresetProviderSummary,
} from "@/protocol/rest";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceVersion } from "@/stores/workspace-store";
import { errorMessage, useResource } from "./use-resource";

const API_OPTIONS = [
  { value: "openai-completions", label: "OpenAI 兼容 (Chat Completions)" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "anthropic-messages", label: "Anthropic 兼容" },
  { value: "google-generative-ai", label: "Google Gemini" },
] as const;

interface HeaderRow {
  key: string;
  value: string;
  preserved?: boolean;
}

interface ProviderFormState {
  editing: boolean;
  kind: "preset" | "custom";
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  apiKey: string;
  hasExistingKey: boolean;
  apiKeyHint?: string;
  headers: HeaderRow[];
  models: CustomModelEntry[];
}

function createInitialForm(presets: readonly PresetProviderSummary[]): ProviderFormState {
  const firstAvailable = presets.find((p) => !p.added);
  if (firstAvailable) {
    return {
      editing: false,
      kind: "preset",
      id: firstAvailable.id,
      name: "",
      api: firstAvailable.api ?? "openai-completions",
      baseUrl: "",
      apiKey: "",
      hasExistingKey: false,
      headers: [],
      models: [],
    };
  }
  return {
    editing: false,
    kind: "custom",
    id: "",
    name: "",
    api: "openai-completions",
    baseUrl: "",
    apiKey: "",
    hasExistingKey: false,
    headers: [],
    models: [{ id: "", name: "", input: ["text"], reasoning: false }],
  };
}

function formFromProvider(provider: AddedProviderSummary): ProviderFormState {
  return {
    editing: true,
    kind: provider.kind,
    id: provider.id,
    name: provider.name === provider.id ? "" : provider.name,
    api: provider.api ?? "openai-completions",
    baseUrl: provider.baseUrl ?? "",
    apiKey: "",
    hasExistingKey: provider.hasApiKey,
    apiKeyHint: provider.apiKeyHint,
    headers: provider.headerKeys.map((key) => ({ key, value: "", preserved: true })),
    models:
      provider.customModels.length > 0
        ? provider.customModels.map((m) => ({
            ...m,
            input: m.input?.length ? [...m.input] : ["text"],
            reasoning: Boolean(m.reasoning),
          }))
        : provider.kind === "custom"
          ? [{ id: "", name: "", input: ["text"], reasoning: false }]
          : [],
  };
}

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

export function ModelSettings() {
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
  const [form, setForm] = useState<ProviderFormState | null>(null);
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const [discovering, setDiscovering] = useState(false);
  const [discovered, setDiscovered] = useState<CustomModelEntry[] | null>(null);
  const [selectedDiscovered, setSelectedDiscovered] = useState<Set<string>>(new Set());
  const [discoverQuery, setDiscoverQuery] = useState("");

  const [deletingProvider, setDeletingProvider] = useState<AddedProviderSummary | null>(null);
  const [deleting, setDeleting] = useState(false);

  const models = data?.models ?? [];
  const providers = data?.providers ?? [];
  const presets = data?.presets ?? [];
  const availablePresets = useMemo(() => presets.filter((p) => !p.added), [presets]);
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
      setNotice("已更新默认模型配置");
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
    setForm(createInitialForm(presets));
    setFormError("");
    setDiscovered(null);
    setSelectedDiscovered(new Set());
    setDiscoverQuery("");
    setEditorOpen(true);
  }

  function openEditProvider(provider: AddedProviderSummary) {
    setForm(formFromProvider(provider));
    setFormError("");
    setDiscovered(null);
    setSelectedDiscovered(new Set());
    setDiscoverQuery("");
    setEditorOpen(true);
  }

  function switchKind(kind: "preset" | "custom") {
    if (!form || form.editing || form.kind === kind) return;
    setFormError("");
    setDiscovered(null);
    if (kind === "preset") {
      const first = availablePresets[0];
      setForm({
        editing: false,
        kind: "preset",
        id: first?.id ?? "",
        name: "",
        api: first?.api ?? "openai-completions",
        baseUrl: "",
        apiKey: "",
        hasExistingKey: false,
        headers: [],
        models: [],
      });
    } else {
      setForm({
        editing: false,
        kind: "custom",
        id: "",
        name: "",
        api: "openai-completions",
        baseUrl: "",
        apiKey: "",
        hasExistingKey: false,
        headers: [],
        models: [{ id: "", name: "", input: ["text"], reasoning: false }],
      });
    }
  }

  async function handleDiscover() {
    if (!form) return;
    const presetDefault = presets.find((p) => p.id === form.id)?.baseUrl;
    const baseUrl = form.baseUrl.trim() || presetDefault || "";
    if (!baseUrl) {
      setFormError("请先填写接口地址，再获取模型列表");
      return;
    }
    setDiscovering(true);
    setFormError("");
    try {
      const headersPayload: Record<string, string | null> = {};
      for (const row of form.headers) {
        const k = row.key.trim();
        if (k) headersPayload[k] = row.value;
      }
      const { models: found } = await restApi.discoverProviderModels({
        baseUrl,
        api: form.api,
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        ...(form.editing ? { providerId: form.id } : {}),
        ...(Object.keys(headersPayload).length > 0 ? { headers: headersPayload } : {}),
      });
      setDiscovered(found);
      const existingIds = new Set(form.models.map((m) => m.id.trim()).filter(Boolean));
      const initialSelected = new Set(
        found.slice(0, 5).map((m) => m.id).filter((id) => !existingIds.has(id)),
      );
      setSelectedDiscovered(initialSelected);
      if (found.length === 0) {
        setFormError("服务端未返回任何可用模型，请手动添加模型 ID");
      }
    } catch (e) {
      setFormError(errorMessage(e));
    } finally {
      setDiscovering(false);
    }
  }

  function importDiscovered() {
    if (!form || !discovered) return;
    const existingIds = new Set(form.models.map((m) => m.id.trim()).filter(Boolean));
    const additions = discovered.filter(
      (m) => selectedDiscovered.has(m.id) && !existingIds.has(m.id),
    );
    const cleanedExisting = form.models.filter((m) => m.id.trim().length > 0);
    setForm({
      ...form,
      models: [...cleanedExisting, ...additions],
    });
    setDiscovered(null);
    setSelectedDiscovered(new Set());
  }

  async function saveProvider(event: React.FormEvent) {
    event.preventDefault();
    if (!form || submitting) return;
    const id = form.id.trim();
    if (!id) {
      setFormError(form.kind === "preset" ? "请选择一个预设厂商" : "请填写提供商标识");
      return;
    }
    const cleanedModels = form.models
      .map((m) => ({
        id: m.id.trim(),
        ...(m.name?.trim() ? { name: m.name.trim() } : {}),
        reasoning: Boolean(m.reasoning),
        input: (m.input?.length ? m.input : ["text"]) as ("text" | "image")[],
        ...(m.contextWindow && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
      }))
      .filter((m) => m.id.length > 0);

    if (form.kind === "custom" && cleanedModels.length === 0) {
      setFormError("请至少添加一个模型");
      return;
    }

    const headers: Record<string, string | null> = {};
    for (const row of form.headers) {
      const k = row.key.trim();
      if (!k) continue;
      headers[k] = row.value;
    }

    const payload = {
      id,
      kind: form.kind,
      ...(form.name.trim() ? { name: form.name.trim() } : { name: "" }),
      ...(form.kind === "custom" ? { api: form.api } : {}),
      ...(form.baseUrl.trim() ? { baseUrl: form.baseUrl.trim() } : form.kind === "preset" ? { baseUrl: "" } : {}),
      ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      headers,
      ...(form.kind === "custom" || cleanedModels.length > 0 || form.editing ? { models: cleanedModels } : {}),
    };

    setSubmitting(true);
    setFormError("");
    try {
      if (form.editing) {
        await restApi.updateModelProvider(id, payload);
        setNotice(`已更新提供商「${form.name.trim() || id}」`);
      } else {
        await restApi.createModelProvider(payload);
        setNotice(`已添加提供商「${form.name.trim() || id}」`);
      }
      setEditorOpen(false);
      setForm(null);
      setChosenKey("");
      reload();
    } catch (e) {
      setFormError(errorMessage(e));
    } finally {
      setSubmitting(false);
    }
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

  const selectedPresetMeta = form?.kind === "preset" ? presets.find((p) => p.id === form.id) : undefined;
  const filteredDiscovered = useMemo(() => {
    if (!discovered) return [];
    const q = discoverQuery.trim().toLowerCase();
    return q ? discovered.filter((m) => m.id.toLowerCase().includes(q) || m.name?.toLowerCase().includes(q)) : discovered;
  }, [discovered, discoverQuery]);

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-3 pr-9">
        <div>
          <h3 className="text-[14px] font-semibold text-foreground">模型</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            管理已接入的模型提供商，并选择用于对话与遥感分析的默认模型。
          </p>
        </div>
        <Button size="xs" onClick={openCreateProvider} disabled={!data}>
          <Plus className="h-3.5 w-3.5" />
          添加提供商
        </Button>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50/70 p-3 text-xs text-red-700">
          {error}{" "}
          <button type="button" onClick={reload} className="ml-1 underline cursor-pointer">
            重试
          </button>
        </div>
      )}

      {/* Default Model Card */}
      <div className="space-y-3.5 rounded-2xl border border-border bg-surface p-4 shadow-card">
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-foreground">当前默认模型</label>
          {data && models.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border-strong bg-background/60 px-3.5 py-4 text-center text-xs text-muted-foreground">
              暂无可选模型，请先在下方添加模型提供商。
            </div>
          ) : (
            <Select
              value={activeKey || undefined}
              disabled={!data || savingDefault || models.length === 0}
              onValueChange={(val) => {
                setChosenKey(val);
                setNotice("");
              }}
            >
              <SelectTrigger aria-label="默认模型">
                <SelectValue placeholder={data ? "请选择模型" : "正在读取模型列表…"} />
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
          )}
        </div>

        {activeModel && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
            <Badge variant="secondary" className="gap-1">
              <Sparkles className="h-2.5 w-2.5 text-primary" />
              {activeModel.provider}
            </Badge>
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

        {activeModel && (
          <div className="space-y-1.5 pt-0.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-foreground">默认思考强度</span>
              {!activeModel.reasoning && (
                <span className="text-[11px] text-subtle-foreground">该模型不支持深度思考</span>
              )}
            </div>
            <div
              role="radiogroup"
              aria-label="默认思考强度"
              className="flex flex-wrap gap-1 rounded-xl bg-black/[0.045] p-1"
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
                      "rounded-lg px-2.5 py-1 text-xs font-medium transition-all cursor-pointer disabled:cursor-not-allowed disabled:opacity-50",
                      selected
                        ? "bg-surface text-foreground shadow-xs"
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

        <div className="flex items-center justify-between pt-1">
          <span role="status" className="text-xs text-muted-foreground">
            {notice}
          </span>
          <Button size="sm" disabled={!defaultDirty || savingDefault || !activeModel} onClick={() => void applyDefault()}>
            应用设置
          </Button>
        </div>
      </div>

      {/* Added Providers List */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h4 className="text-[12.5px] font-semibold text-foreground">
            已添加的提供商 {providers.length > 0 && <span className="font-normal text-muted-foreground">({providers.length})</span>}
          </h4>
        </div>

        {!data && !error ? (
          <p className="py-4 text-center text-xs text-muted-foreground">正在读取提供商…</p>
        ) : providers.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border-strong bg-surface/60 px-4 py-7 text-center space-y-2.5">
            <p className="text-xs text-muted-foreground">还没有添加任何模型提供商</p>
            <Button size="xs" variant="outline" onClick={openCreateProvider}>
              <Plus className="h-3.5 w-3.5" />
              添加首个提供商
            </Button>
          </div>
        ) : (
          <div className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-surface shadow-card">
            {providers.map((provider) => (
              <div key={provider.id} className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[13px] font-semibold text-foreground">
                      {provider.name}
                    </span>
                    {provider.name !== provider.id && (
                      <span className="font-mono text-[11px] text-subtle-foreground">{provider.id}</span>
                    )}
                    <Badge variant="secondary" className="text-[10.5px]">
                      {provider.kind === "preset" ? "预设厂商" : "自定义"}
                    </Badge>
                    {provider.hasApiKey && (
                      <Badge variant="outline" className="gap-1 text-[10.5px] text-emerald-700 border-emerald-200 bg-emerald-50/50">
                        <KeyRound className="h-2.5 w-2.5" />
                        {provider.apiKeyHint ?? "已配置密钥"}
                      </Badge>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-muted-foreground">
                    <span>可用模型 {provider.totalModelCount} 个</span>
                    {provider.baseUrl && (
                      <span className="truncate max-w-[280px] font-mono text-[11px] text-subtle-foreground" title={provider.baseUrl}>
                        {provider.baseUrl}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-7.5 w-7.5 text-muted-foreground hover:text-foreground"
                    aria-label={`编辑提供商 ${provider.name}`}
                    onClick={() => openEditProvider(provider)}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-7.5 w-7.5 text-muted-foreground hover:text-destructive"
                    aria-label={`删除提供商 ${provider.name}`}
                    onClick={() => setDeletingProvider(provider)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Add / Edit Provider Modal */}
      <Dialog
        open={editorOpen}
        onOpenChange={(open) => {
          if (!open && !submitting) {
            setEditorOpen(false);
            setForm(null);
          }
        }}
      >
        <DialogContent className="max-h-[86vh] max-w-[560px] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{form?.editing ? `编辑提供商 · ${form.id}` : "添加模型提供商"}</DialogTitle>
            <DialogDescription>
              {form?.editing
                ? "修改接口地址、密钥或模型列表；密钥留空将保留原有配置。"
                : "选择常用预设厂商或接入兼容接口的自定义模型服务。"}
            </DialogDescription>
          </DialogHeader>

          {form && (
            <form onSubmit={(e) => void saveProvider(e)} className="space-y-4">
              {!form.editing && (
                <div className="inline-flex rounded-xl bg-black/[0.045] p-1 text-xs">
                  <button
                    type="button"
                    disabled={availablePresets.length === 0}
                    onClick={() => switchKind("preset")}
                    className={cn(
                      "rounded-lg px-3 py-1.5 font-medium transition-all cursor-pointer disabled:opacity-45",
                      form.kind === "preset" ? "bg-surface text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    常用预设厂商
                  </button>
                  <button
                    type="button"
                    onClick={() => switchKind("custom")}
                    className={cn(
                      "rounded-lg px-3 py-1.5 font-medium transition-all cursor-pointer",
                      form.kind === "custom" ? "bg-surface text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    自定义服务
                  </button>
                </div>
              )}

              {formError && (
                <div role="alert" className="rounded-xl border border-red-200 bg-red-50/70 px-3 py-2 text-xs text-red-700">
                  {formError}
                </div>
              )}

              {form.kind === "preset" ? (
                <div className="space-y-3">
                  {!form.editing && (
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-foreground">选择厂商</label>
                      <Select
                        value={form.id || undefined}
                        onValueChange={(val) => {
                          const meta = presets.find((p) => p.id === val);
                          setForm({ ...form, id: val, api: meta?.api ?? form.api });
                          setFormError("");
                        }}
                      >
                        <SelectTrigger aria-label="选择预设厂商">
                          <SelectValue placeholder="请选择预设厂商" />
                        </SelectTrigger>
                        <SelectContent>
                          {availablePresets.map((preset) => (
                            <SelectItem key={preset.id} value={preset.id}>
                              {preset.name}（内置 {preset.modelCount} 个模型）
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-foreground">
                      API Key {!form.editing && <span className="text-destructive">*</span>}
                    </label>
                    <Input
                      type="password"
                      aria-label="API Key"
                      value={form.apiKey}
                      onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                      placeholder={
                        form.hasExistingKey
                          ? `已配置（${form.apiKeyHint ?? "••••"}），留空保持不变`
                          : "输入 API Key，或填 $环境变量名"
                      }
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-foreground">自定义接口地址（可选）</label>
                    <Input
                      aria-label="自定义接口地址"
                      value={form.baseUrl}
                      onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                      placeholder={selectedPresetMeta?.baseUrl ?? "留空使用官方默认地址"}
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-foreground">
                        提供商标识 <span className="text-destructive">*</span>
                      </label>
                      <Input
                        aria-label="提供商标识"
                        disabled={form.editing}
                        value={form.id}
                        onChange={(e) => setForm({ ...form, id: e.target.value })}
                        placeholder="如 h100-vllm"
                        className="font-mono text-xs"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-foreground">显示名称（可选）</label>
                      <Input
                        aria-label="显示名称"
                        value={form.name}
                        onChange={(e) => setForm({ ...form, name: e.target.value })}
                        placeholder="如 本地 H100 vLLM"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-foreground">接口协议</label>
                      <Select value={form.api} onValueChange={(api) => setForm({ ...form, api })}>
                        <SelectTrigger aria-label="接口协议">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {API_OPTIONS.map((opt) => (
                            <SelectItem key={opt.value} value={opt.value}>
                              {opt.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-foreground">API Key（本地服务可留空）</label>
                      <Input
                        type="password"
                        aria-label="API Key"
                        value={form.apiKey}
                        onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                        placeholder={
                          form.hasExistingKey
                            ? `已配置（${form.apiKeyHint ?? "••••"}），留空保持不变`
                            : "输入密钥或留空"
                        }
                      />
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-foreground">
                      接口地址 (Base URL) <span className="text-destructive">*</span>
                    </label>
                    <Input
                      aria-label="接口地址"
                      value={form.baseUrl}
                      onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                      placeholder="例如 http://127.0.0.1:8000/v1"
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
              )}

              {/* Models List Editor (required for custom, optional additions for preset) */}
              <div className="space-y-2.5 rounded-xl border border-border bg-background/50 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-medium text-foreground">
                      {form.kind === "custom" ? "模型列表" : "补充自定义模型（可选）"}
                    </div>
                    <div className="text-[11px] text-subtle-foreground">
                      {form.kind === "custom"
                        ? "可从服务端自动拉取或手动添加模型与视觉/推理能力"
                        : "预设厂商已自带内置模型，如需额外模型可在此补充"}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={discovering}
                      onClick={() => void handleDiscover()}
                    >
                      {discovering ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <DownloadCloud className="h-3 w-3" />
                      )}
                      获取模型列表
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      onClick={() =>
                        setForm({
                          ...form,
                          models: [...form.models, { id: "", name: "", input: ["text"], reasoning: false }],
                        })
                      }
                    >
                      <Plus className="h-3 w-3" />
                      手动添加
                    </Button>
                  </div>
                </div>

                {/* Discovered models picker */}
                {discovered && discovered.length > 0 && (
                  <div className="space-y-2 rounded-xl border border-primary/25 bg-surface p-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11.5px] font-medium text-foreground">
                        已发现 {discovered.length} 个模型，勾选后导入
                      </span>
                      <button
                        type="button"
                        onClick={() => setDiscovered(null)}
                        className="rounded p-0.5 text-muted-foreground hover:text-foreground cursor-pointer"
                        aria-label="关闭模型发现列表"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    {discovered.length > 6 && (
                      <Input
                        value={discoverQuery}
                        onChange={(e) => setDiscoverQuery(e.target.value)}
                        placeholder="筛选模型 ID…"
                        className="h-7 text-xs"
                      />
                    )}
                    <div className="max-h-36 space-y-1 overflow-y-auto pr-1">
                      {filteredDiscovered.map((item) => {
                        const checked = selectedDiscovered.has(item.id);
                        return (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => {
                              const next = new Set(selectedDiscovered);
                              if (checked) next.delete(item.id);
                              else next.add(item.id);
                              setSelectedDiscovered(next);
                            }}
                            className={cn(
                              "flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-xs transition-colors cursor-pointer",
                              checked ? "bg-accent text-foreground" : "hover:bg-black/[0.04] text-muted-foreground",
                            )}
                          >
                            <span
                              className={cn(
                                "flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border",
                                checked ? "border-primary bg-primary text-primary-foreground" : "border-border-strong",
                              )}
                            >
                              {checked && <Check className="h-2.5 w-2.5" />}
                            </span>
                            <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{item.id}</span>
                            {item.input?.includes("image") && (
                              <Badge variant="outline" className="text-[10px]">视觉</Badge>
                            )}
                            {item.reasoning && (
                              <Badge variant="outline" className="text-[10px]">推理</Badge>
                            )}
                          </button>
                        );
                      })}
                    </div>
                    <div className="flex justify-end">
                      <Button
                        type="button"
                        size="xs"
                        disabled={selectedDiscovered.size === 0}
                        onClick={importDiscovered}
                      >
                        导入所选 ({selectedDiscovered.size})
                      </Button>
                    </div>
                  </div>
                )}

                {form.models.length > 0 && (
                  <div className="space-y-2">
                    {form.models.map((model, idx) => {
                      const hasVision = Boolean(model.input?.includes("image"));
                      const hasReasoning = Boolean(model.reasoning);
                      return (
                        <div key={idx} className="space-y-1.5 rounded-xl border border-border bg-surface p-2.5">
                          <div className="flex items-center gap-2">
                            <Input
                              aria-label={`模型 ID ${idx + 1}`}
                              value={model.id}
                              onChange={(e) =>
                                setForm({
                                  ...form,
                                  models: form.models.map((m, i) => (i === idx ? { ...m, id: e.target.value } : m)),
                                })
                              }
                              placeholder="模型 ID，如 qwen3-32b"
                              className="h-7.5 flex-1 font-mono text-xs"
                            />
                            <Input
                              aria-label={`模型名称 ${idx + 1}`}
                              value={model.name ?? ""}
                              onChange={(e) =>
                                setForm({
                                  ...form,
                                  models: form.models.map((m, i) => (i === idx ? { ...m, name: e.target.value } : m)),
                                })
                              }
                              placeholder="显示名（可选）"
                              className="h-7.5 w-32 text-xs"
                            />
                            <Button
                              type="button"
                              size="icon"
                              variant="ghost"
                              className="h-7.5 w-7.5 shrink-0 text-muted-foreground hover:text-destructive"
                              aria-label={`移除模型 ${idx + 1}`}
                              onClick={() =>
                                setForm({
                                  ...form,
                                  models: form.models.filter((_, i) => i !== idx),
                                })
                              }
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                          <div className="flex flex-wrap items-center gap-2 text-[11px]">
                            <button
                              type="button"
                              onClick={() =>
                                setForm({
                                  ...form,
                                  models: form.models.map((m, i) =>
                                    i === idx
                                      ? { ...m, input: hasVision ? ["text"] : ["text", "image"] }
                                      : m,
                                  ),
                                })
                              }
                              className={cn(
                                "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium transition-colors cursor-pointer",
                                hasVision
                                  ? "border-primary/40 bg-accent text-primary"
                                  : "border-border text-muted-foreground hover:text-foreground",
                              )}
                            >
                              <Eye className="h-3 w-3" />
                              视觉输入
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setForm({
                                  ...form,
                                  models: form.models.map((m, i) =>
                                    i === idx ? { ...m, reasoning: !hasReasoning } : m,
                                  ),
                                })
                              }
                              className={cn(
                                "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium transition-colors cursor-pointer",
                                hasReasoning
                                  ? "border-primary/40 bg-accent text-primary"
                                  : "border-border text-muted-foreground hover:text-foreground",
                              )}
                            >
                              <Brain className="h-3 w-3" />
                              深度推理
                            </button>
                            <div className="ml-auto flex items-center gap-1 text-subtle-foreground">
                              <span>上下文</span>
                              <Input
                                type="number"
                                min={1024}
                                step={1024}
                                aria-label={`模型上下文 ${idx + 1}`}
                                value={model.contextWindow ?? ""}
                                placeholder="128000"
                                onChange={(e) => {
                                  const num = Number(e.target.value);
                                  setForm({
                                    ...form,
                                    models: form.models.map((m, i) =>
                                      i === idx
                                        ? { ...m, contextWindow: num > 0 ? num : undefined }
                                        : m,
                                    ),
                                  });
                                }}
                                className="h-6 w-20 px-1.5 text-right font-mono text-[11px]"
                              />
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Optional custom headers */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-foreground">自定义请求头（可选）</span>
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
                      placeholder="Header 名称"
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
                      placeholder={row.preserved ? "已配置，留空保持不变" : "Header 值"}
                      className="h-7.5 flex-1 font-mono text-xs"
                    />
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-7.5 w-7.5 text-muted-foreground hover:text-destructive"
                      aria-label={`删除请求头 ${idx + 1}`}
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

      {/* Delete Provider Confirmation */}
      <Dialog
        open={Boolean(deletingProvider)}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeletingProvider(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>删除模型提供商</DialogTitle>
            <DialogDescription>
              确定删除「{deletingProvider?.name}」？删除后其提供的模型将从所有模型选择列表中移除。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" disabled={deleting} onClick={() => setDeletingProvider(null)}>
              取消
            </Button>
            <Button variant="destructive" size="sm" disabled={deleting} onClick={() => void confirmDeleteProvider()}>
              {deleting ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
