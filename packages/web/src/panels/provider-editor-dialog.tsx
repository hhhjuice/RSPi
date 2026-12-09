import { useMemo, useState } from "react";
import {
  AlertCircle,
  Brain,
  DownloadCloud,
  Eye,
  Loader2,
  Plus,
  Trash2,
  X,
} from "@/components/icons";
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
import { cn } from "@/lib/utils";
import {
  restApi,
  type AddedProviderSummary,
  type CustomModelEntry,
  type PresetProviderSummary,
} from "@/protocol/rest";
import { errorMessage, useStableRowKeys } from "./use-resource";

const API_OPTIONS = [
  { value: "openai-completions", label: "OpenAI Chat Completions" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "anthropic-messages", label: "Anthropic" },
  { value: "google-generative-ai", label: "Google Gemini" },
] as const;

interface HeaderRow {
  key: string;
  value: string;
  preserved?: boolean;
}

interface ModelFormEntry extends CustomModelEntry {
  contextWindowInput?: string;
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
  builtinModelCount?: number;
  hadCustomModels?: boolean;
  headers: HeaderRow[];
  models: ModelFormEntry[];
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
      builtinModelCount: firstAvailable.modelCount,
      hadCustomModels: false,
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
    hadCustomModels: false,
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
    builtinModelCount: provider.builtinModelCount,
    hadCustomModels: provider.customModels.length > 0,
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

export interface ProviderEditorDialogProps {
  open: boolean;
  provider: AddedProviderSummary | null;
  presets: readonly PresetProviderSummary[];
  onClose: () => void;
  onSaved: (notice: string) => void;
}

export function ProviderEditorDialog({
  open,
  provider,
  presets,
  onClose,
  onSaved,
}: ProviderEditorDialogProps) {
  const [form, setForm] = useState<ProviderFormState | null>(() =>
    open ? (provider ? formFromProvider(provider) : createInitialForm(presets)) : null,
  );
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const [discovering, setDiscovering] = useState(false);
  const [discovered, setDiscovered] = useState<CustomModelEntry[] | null>(null);
  const [selectedDiscovered, setSelectedDiscovered] = useState<Set<string>>(new Set());
  const [discoverQuery, setDiscoverQuery] = useState("");
  const { getKey: getRowKey, replaceRow } = useStableRowKeys("row");

  const availablePresets = useMemo(() => presets.filter((p) => !p.added), [presets]);
  const selectedPresetMeta = form?.kind === "preset" ? presets.find((p) => p.id === form.id) : undefined;
  const presetBuiltinCount =
    form?.kind === "preset" ? (form.builtinModelCount || selectedPresetMeta?.modelCount || 0) : 0;
  const filteredDiscovered = useMemo(() => {
    if (!discovered) return [];
    const q = discoverQuery.trim().toLowerCase();
    return q
      ? discovered.filter((m) => m.id.toLowerCase().includes(q) || m.name?.toLowerCase().includes(q))
      : discovered;
  }, [discovered, discoverQuery]);

  function switchKind(kind: "preset" | "custom") {
    if (!form || form.editing || form.kind === kind) return;
    setFormError("");
    setDiscovered(null);
    setSelectedDiscovered(new Set());
    setDiscoverQuery("");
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
        builtinModelCount: first?.modelCount ?? 0,
        hadCustomModels: false,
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
        hadCustomModels: false,
        headers: [],
        models: [{ id: "", name: "", input: ["text"], reasoning: false }],
      });
    }
  }

  async function handleDiscover() {
    if (!form) return;
    const presetDefault = form.kind === "preset" ? presets.find((p) => p.id === form.id)?.baseUrl : undefined;
    const baseUrl = form.baseUrl.trim() || presetDefault || "";
    if (!baseUrl) {
      setFormError("请先填写接口地址");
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
        ...((form.editing || form.kind === "preset") && form.id.trim()
          ? { providerId: form.id.trim() }
          : {}),
        ...(Object.keys(headersPayload).length > 0 ? { headers: headersPayload } : {}),
      });
      setDiscovered(found);
      const existingIds = new Set(form.models.map((m) => m.id.trim()).filter(Boolean));
      const initialSelected = new Set(
        found.slice(0, 5).map((m) => m.id).filter((id) => !existingIds.has(id)),
      );
      setSelectedDiscovered(initialSelected);
      if (found.length === 0) {
        setFormError(form.kind === "preset" ? "未发现新的附加模型" : "未发现可用模型");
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
      setFormError(form.kind === "preset" ? "请选择预设厂商" : "请填写提供商标识");
      return;
    }
    const cleanedModels: CustomModelEntry[] = [];
    for (const m of form.models) {
      const modelId = m.id.trim();
      if (!modelId) continue;

      let contextWindow = m.contextWindow;
      if (m.contextWindowInput !== undefined) {
        const value = m.contextWindowInput.trim();
        contextWindow = value ? Number(value) : undefined;
        if (
          contextWindow !== undefined &&
          (!/^\d+$/.test(value) || !Number.isSafeInteger(contextWindow) || contextWindow <= 0)
        ) {
          setFormError(`模型 ${modelId} 的上下文窗口必须为正整数`);
          return;
        }
      }

      cleanedModels.push({
        id: modelId,
        ...(m.name?.trim() ? { name: m.name.trim() } : {}),
        reasoning: Boolean(m.reasoning),
        input: m.input?.length ? m.input : ["text"],
        ...(contextWindow && contextWindow > 0 ? { contextWindow } : {}),
      });
    }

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
      ...(form.kind === "custom" || cleanedModels.length > 0 || form.hadCustomModels ? { models: cleanedModels } : {}),
    };

    setSubmitting(true);
    setFormError("");
    try {
      if (form.editing) {
        await restApi.updateModelProvider(id, payload);
        onSaved(`已更新提供商「${form.name.trim() || id}」`);
      } else {
        await restApi.createModelProvider(payload);
        onSaved(`已添加提供商「${form.name.trim() || id}」`);
      }
    } catch (e) {
      setFormError(errorMessage(e));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) {
          onClose();
        }
      }}
    >
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{form?.editing ? `编辑提供商 · ${form.id}` : "添加提供商"}</DialogTitle>
          <DialogDescription>
            {form?.editing ? "编辑模型提供商配置" : "添加模型提供商配置"}
          </DialogDescription>
        </DialogHeader>

        {form && (
          <form onSubmit={(e) => void saveProvider(e)} className="flex flex-col gap-6">
            {!form.editing && (
              <div className="flex items-center gap-6" role="group" aria-label="提供商类型">
                <button
                  type="button"
                  aria-pressed={form.kind === "preset"}
                  disabled={availablePresets.length === 0}
                  onClick={() => switchKind("preset")}
                  className={cn(
                    "h-10 text-sm transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-40",
                    form.kind === "preset"
                      ? "font-medium text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  预设厂商
                </button>
                <button
                  type="button"
                  aria-pressed={form.kind === "custom"}
                  onClick={() => switchKind("custom")}
                  className={cn(
                    "h-10 text-sm transition-colors cursor-pointer",
                    form.kind === "custom"
                      ? "font-medium text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  自定义服务
                </button>
              </div>
            )}

            {formError && (
              <div role="alert" className="flex items-center gap-2 text-sm text-foreground">
                <AlertCircle className="text-destructive" />
                <span className="min-w-0 break-words">{formError}</span>
              </div>
            )}

            {form.kind === "preset" ? (
              <div className="flex flex-col gap-4">
                {!form.editing && (
                  <div className="flex flex-col gap-2">
                    <label className="text-sm font-medium text-foreground">厂商</label>
                    <Select
                      value={form.id || undefined}
                      onValueChange={(val) => {
                        const meta = presets.find((p) => p.id === val);
                        setForm({
                          ...form,
                          id: val,
                          api: meta?.api ?? form.api,
                          builtinModelCount: meta?.modelCount ?? 0,
                        });
                        setDiscovered(null);
                        setSelectedDiscovered(new Set());
                        setDiscoverQuery("");
                        setFormError("");
                      }}
                    >
                      <SelectTrigger aria-label="选择预设厂商">
                        <SelectValue placeholder="选择厂商" />
                      </SelectTrigger>
                      <SelectContent>
                        {availablePresets.map((preset) => (
                          <SelectItem key={preset.id} value={preset.id}>
                            {preset.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}

                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">API Key</label>
                  <Input
                    type="password"
                    aria-label="API Key"
                    value={form.apiKey}
                    onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                    placeholder={form.hasExistingKey ? (form.apiKeyHint ?? "••••") : undefined}
                  />
                </div>

                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">接口地址</label>
                  <Input
                    aria-label="接口地址"
                    value={form.baseUrl}
                    onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                    placeholder={selectedPresetMeta?.baseUrl ?? "https://api.example.com/v1"}
                    className="font-mono"
                  />
                </div>

                <p className="text-sm text-muted-foreground">
                  {presetBuiltinCount > 0
                    ? `已内置 ${presetBuiltinCount} 个模型，能力由提供商自动提供`
                    : "内置模型能力由提供商自动提供"}
                </p>
              </div>
            ) : (
              <div className="flex flex-col gap-4">
                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">提供商标识</label>
                  <Input
                    aria-label="提供商标识"
                    disabled={form.editing}
                    value={form.id}
                    onChange={(e) => setForm({ ...form, id: e.target.value })}
                    placeholder="local-vllm"
                    className="font-mono"
                  />
                </div>

                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">显示名称</label>
                  <Input
                    aria-label="显示名称"
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                  />
                </div>

                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">接口协议</label>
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

                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">接口地址</label>
                  <Input
                    aria-label="接口地址"
                    value={form.baseUrl}
                    onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                    placeholder="http://127.0.0.1:8000/v1"
                    className="font-mono"
                  />
                </div>

                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">API Key</label>
                  <Input
                    type="password"
                    aria-label="API Key"
                    value={form.apiKey}
                    onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                    placeholder={form.hasExistingKey ? (form.apiKeyHint ?? "••••") : undefined}
                  />
                </div>
              </div>
            )}

            {/* 模型列表 */}
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-4">
                <span className="text-sm font-medium text-foreground">
                  {form.kind === "preset" ? "附加模型" : "模型"}
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={discovering}
                    onClick={() => void handleDiscover()}
                  >
                    {discovering ? <Loader2 className="animate-spin" /> : <DownloadCloud />}
                    获取模型列表
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      setForm({
                        ...form,
                        models: [...form.models, { id: "", name: "", input: ["text"], reasoning: false }],
                      })
                    }
                  >
                    <Plus />
                    添加
                  </Button>
                </div>
              </div>

              {/* 发现的模型 */}
              {discovered && discovered.length > 0 && (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm text-muted-foreground">
                      已发现 {discovered.length} 个模型
                    </span>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="xs"
                        disabled={selectedDiscovered.size === 0}
                        onClick={importDiscovered}
                      >
                        导入所选 ({selectedDiscovered.size})
                      </Button>
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        onClick={() => setDiscovered(null)}
                        aria-label="关闭模型发现列表"
                      >
                        <X />
                      </Button>
                    </div>
                  </div>
                  {discovered.length > 6 && (
                    <Input
                      value={discoverQuery}
                      onChange={(e) => setDiscoverQuery(e.target.value)}
                      placeholder="筛选模型"
                      aria-label="筛选发现的模型"
                    />
                  )}
                  <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
                    {filteredDiscovered.map((item) => {
                      const checked = selectedDiscovered.has(item.id);
                      const caps = [
                        item.input?.includes("image") ? "视觉" : null,
                        item.reasoning ? "推理" : null,
                      ]
                        .filter(Boolean)
                        .join(" · ");
                      return (
                        <label
                          key={item.id}
                          className={cn(
                            "flex h-10 shrink-0 cursor-pointer items-center gap-3 rounded-xl px-3 text-sm transition-colors",
                            checked
                              ? "bg-fill text-foreground"
                              : "text-muted-foreground hover:bg-fill hover:text-foreground",
                          )}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              const next = new Set(selectedDiscovered);
                              if (checked) next.delete(item.id);
                              else next.add(item.id);
                              setSelectedDiscovered(next);
                            }}
                            className="size-4 shrink-0 accent-primary cursor-pointer"
                          />
                          <span className="min-w-0 flex-1 truncate font-mono">{item.id}</span>
                          {caps && (
                            <span className="shrink-0 text-sm text-muted-foreground">{caps}</span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {form.models.length > 0 && (
                <div className="flex flex-col gap-2">
                  {form.models.map((model, idx) => {
                    const hasVision = Boolean(model.input?.includes("image"));
                    const hasReasoning = Boolean(model.reasoning);
                    return (
                      <div key={getRowKey(model)} className="group flex flex-wrap items-center gap-2 sm:flex-nowrap">
                        <Input
                          aria-label={`模型 ID ${idx + 1}`}
                          value={model.id}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              models: form.models.map((m, i) =>
                                i === idx ? replaceRow(m, { ...m, id: e.target.value }) : m,
                              ),
                            })
                          }
                          placeholder="qwen3-32b"
                          className="min-w-0 flex-1 font-mono"
                        />
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          aria-pressed={hasVision}
                          aria-label={`视觉输入 ${idx + 1}`}
                          title="视觉输入"
                          onClick={() =>
                            setForm({
                              ...form,
                              models: form.models.map((m, i) =>
                                i === idx
                                  ? replaceRow(m, { ...m, input: hasVision ? ["text"] : ["text", "image"] })
                                  : m,
                              ),
                            })
                          }
                          className={cn(
                            "shrink-0",
                            hasVision ? "text-primary hover:text-primary" : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          <Eye />
                        </Button>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          aria-pressed={hasReasoning}
                          aria-label={`深度推理 ${idx + 1}`}
                          title="深度推理"
                          onClick={() =>
                            setForm({
                              ...form,
                              models: form.models.map((m, i) =>
                                i === idx ? replaceRow(m, { ...m, reasoning: !hasReasoning }) : m,
                              ),
                            })
                          }
                          className={cn(
                            "shrink-0",
                            hasReasoning ? "text-primary hover:text-primary" : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          <Brain />
                        </Button>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          className="reveal shrink-0"
                          aria-label={`移除模型 ${idx + 1}`}
                          onClick={() =>
                            setForm({
                              ...form,
                              models: form.models.filter((_, i) => i !== idx),
                            })
                          }
                        >
                          <Trash2 />
                        </Button>
                        <label className="flex w-full items-center gap-2 sm:w-auto">
                          <span className="shrink-0 text-sm text-muted-foreground">上下文窗口</span>
                          <Input
                            aria-label={`上下文窗口 ${idx + 1}`}
                            title="上下文窗口（token）"
                            inputMode="numeric"
                            value={model.contextWindowInput ?? model.contextWindow ?? ""}
                            onChange={(e) =>
                              setForm({
                                ...form,
                                models: form.models.map((m, i) =>
                                  i === idx ? replaceRow(m, { ...m, contextWindowInput: e.target.value }) : m,
                                ),
                              })
                            }
                            placeholder="可选"
                            className="min-w-0 flex-1 font-mono sm:w-28 sm:flex-none"
                          />
                        </label>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* 请求头 */}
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
                <div key={getRowKey(row)} className="group flex items-center gap-2">
                  <Input
                    aria-label={`请求头名称 ${idx + 1}`}
                    value={row.key}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        headers: form.headers.map((item, i) =>
                          i === idx ? replaceRow(item, { ...item, key: e.target.value }) : item,
                        ),
                      })
                    }
                    placeholder="X-Header"
                    className="w-40 font-mono"
                  />
                  <Input
                    aria-label={`请求头值 ${idx + 1}`}
                    value={row.value}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        headers: form.headers.map((item, i) =>
                          i === idx ? replaceRow(item, { ...item, value: e.target.value }) : item,
                        ),
                      })
                    }
                    placeholder={row.preserved ? "••••" : "Value"}
                    className="min-w-0 flex-1 font-mono"
                  />
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    className="reveal shrink-0"
                    aria-label={`删除请求头 ${idx + 1}`}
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

            <DialogFooter>
              <Button
                type="button"
                variant="secondary"
                disabled={submitting}
                onClick={onClose}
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
  );
}
