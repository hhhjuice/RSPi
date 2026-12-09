import { type FormEvent, useMemo, useRef, useState } from "react";
import { Brain, DownloadCloud, Eye, Loader2, Plus, Trash2, X } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { restApi, type AddedProviderSummary, type CustomModelEntry, type PresetProviderSummary } from "@/protocol/rest";
import { Field, FormDialog, InlineChoice, KvListEditor, kvRowsToRecord, type KvRow, SelectField } from "./settings-page";
import { errorMessage, runAsync, useStableRowKeys } from "./use-resource";

const API_OPTIONS = [
  { value: "openai-completions", label: "OpenAI Chat Completions" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "anthropic-messages", label: "Anthropic" },
  { value: "google-generative-ai", label: "Google Gemini" },
] as const;

interface ModelFormEntry extends CustomModelEntry { contextWindowInput?: string }
interface ProviderFormState {
  editing: boolean; kind: "preset" | "custom"; id: string; name: string; api: string;
  baseUrl: string; apiKey: string; hasExistingKey: boolean; apiKeyHint?: string;
  builtinModelCount?: number; hadCustomModels?: boolean; headers: KvRow[]; models: ModelFormEntry[];
}

function emptyProviderForm(kind: "preset" | "custom", presets: readonly PresetProviderSummary[]): ProviderFormState {
  const first = kind === "preset" ? presets.find((p) => !p.added) : undefined;
  return {
    editing: false, kind, id: first?.id ?? "", name: "", api: first?.api ?? "openai-completions",
    baseUrl: "", apiKey: "", hasExistingKey: false, builtinModelCount: first?.modelCount ?? 0,
    hadCustomModels: false, headers: [], models: kind === "custom" ? [{ id: "", name: "", input: ["text"], reasoning: false }] : [],
  };
}

function formFromProvider(p: AddedProviderSummary): ProviderFormState {
  return {
    editing: true, kind: p.kind, id: p.id, name: p.name === p.id ? "" : p.name, api: p.api ?? "openai-completions",
    baseUrl: p.baseUrl ?? "", apiKey: "", hasExistingKey: p.hasApiKey, apiKeyHint: p.apiKeyHint,
    builtinModelCount: p.builtinModelCount, hadCustomModels: p.customModels.length > 0,
    headers: p.headerKeys.map((key) => ({ key, value: "", preserved: true })),
    models: p.customModels.length
      ? p.customModels.map((m) => ({ ...m, input: m.input?.length ? [...m.input] : ["text"], reasoning: Boolean(m.reasoning) }))
      : p.kind === "custom" ? [{ id: "", name: "", input: ["text"], reasoning: false }] : [],
  };
}

export interface ProviderEditorDialogProps {
  open: boolean; provider: AddedProviderSummary | null; presets: readonly PresetProviderSummary[];
  onClose: () => void; onSaved: (notice: string) => void;
}

export function ProviderEditorDialog({ open, provider, presets, onClose, onSaved }: ProviderEditorDialogProps) {
  const [form, setForm] = useState<ProviderFormState | null>(() =>
    open ? (provider ? formFromProvider(provider) : emptyProviderForm(presets.some((p) => !p.added) ? "preset" : "custom", presets)) : null,
  );
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discovered, setDiscovered] = useState<CustomModelEntry[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [discoverQuery, setDiscoverQuery] = useState("");
  const discoverSeq = useRef(0);
  const { getKey: getModelKey, replaceRow } = useStableRowKeys<ModelFormEntry>("model");

  const availablePresets = useMemo(() => presets.filter((p) => !p.added), [presets]);
  const presetMeta = form?.kind === "preset" ? presets.find((p) => p.id === form.id) : undefined;
  const builtinCount = form?.kind === "preset" ? (form.builtinModelCount || presetMeta?.modelCount || 0) : 0;
  const filteredDiscovered = useMemo(() => {
    if (!discovered) return [];
    const q = discoverQuery.trim().toLowerCase();
    return q ? discovered.filter((m) => m.id.toLowerCase().includes(q) || m.name?.toLowerCase().includes(q)) : discovered;
  }, [discovered, discoverQuery]);

  const resetDiscovery = () => {
    discoverSeq.current += 1; setDiscovering(false); setDiscovered(null);
    setSelected(new Set()); setDiscoverQuery(""); setFormError("");
  };

  async function handleDiscover() {
    if (!form) return;
    const baseUrl = form.baseUrl.trim() || (form.kind === "preset" ? presetMeta?.baseUrl : "") || "";
    if (!baseUrl) return setFormError("请先填写接口地址");
    const seq = ++discoverSeq.current;
    setDiscovering(true);
    setFormError("");
    try {
      const headers = kvRowsToRecord(form.headers);
      const { models: found } = await restApi.discoverProviderModels({
        baseUrl, api: form.api,
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        ...((form.editing || form.kind === "preset") && form.id.trim() ? { providerId: form.id.trim() } : {}),
        ...(Object.keys(headers).length ? { headers } : {}),
      });
      if (seq !== discoverSeq.current) return;
      setDiscovered(found);
      const existing = new Set(form.models.map((m) => m.id.trim()).filter(Boolean));
      setSelected(new Set(found.slice(0, 5).map((m) => m.id).filter((id) => !existing.has(id))));
      if (!found.length) setFormError(form.kind === "preset" ? "未发现新的附加模型" : "未发现可用模型");
    } catch (e) {
      if (seq === discoverSeq.current) setFormError(errorMessage(e));
    } finally {
      if (seq === discoverSeq.current) setDiscovering(false);
    }
  }

  function importDiscovered() {
    if (!form || !discovered) return;
    const existing = new Set(form.models.map((m) => m.id.trim()).filter(Boolean));
    setForm({ ...form, models: [...form.models.filter((m) => m.id.trim()), ...discovered.filter((m) => selected.has(m.id) && !existing.has(m.id))] });
    setDiscovered(null);
    setSelected(new Set());
  }

  async function saveProvider(e: FormEvent) {
    e.preventDefault();
    if (!form || submitting) return;
    const id = form.id.trim();
    if (!id) return setFormError(form.kind === "preset" ? "请选择预设厂商" : "请填写提供商标识");

    const cleanedModels: CustomModelEntry[] = [];
    for (const m of form.models) {
      const modelId = m.id.trim();
      if (!modelId) continue;
      let contextWindow = m.contextWindow;
      if (m.contextWindowInput !== undefined) {
        const raw = m.contextWindowInput.trim();
        contextWindow = raw ? Number(raw) : undefined;
        if (contextWindow !== undefined && (!/^\d+$/.test(raw) || !Number.isSafeInteger(contextWindow) || contextWindow <= 0)) {
          return setFormError(`模型 ${modelId} 的上下文窗口必须为正整数`);
        }
      }
      cleanedModels.push({
        id: modelId, ...(m.name?.trim() ? { name: m.name.trim() } : {}),
        reasoning: Boolean(m.reasoning), input: m.input?.length ? m.input : ["text"],
        ...(contextWindow && contextWindow > 0 ? { contextWindow } : {}),
      });
    }
    if (form.kind === "custom" && !cleanedModels.length) return setFormError("请至少添加一个模型");

    const payload = {
      id, kind: form.kind, name: form.name.trim(),
      ...(form.kind === "custom" ? { api: form.api } : {}),
      ...(form.baseUrl.trim() ? { baseUrl: form.baseUrl.trim() } : form.kind === "preset" ? { baseUrl: "" } : {}),
      ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      headers: kvRowsToRecord(form.headers),
      ...(form.kind === "custom" || cleanedModels.length > 0 || form.hadCustomModels ? { models: cleanedModels } : {}),
    };

    await runAsync(setSubmitting, setFormError, async () => {
      if (form.editing) await restApi.updateModelProvider(id, payload);
      else await restApi.createModelProvider(payload);
      discoverSeq.current += 1;
      onSaved(`${form.editing ? "已更新" : "已添加"}提供商「${form.name.trim() || id}」`);
    });
  }

  const updateModel = (idx: number, patch: Partial<ModelFormEntry>) =>
    form && setForm({ ...form, models: form.models.map((m, i) => (i === idx ? replaceRow(m, { ...m, ...patch }) : m)) });

  return (
    <FormDialog
      open={open && Boolean(form)} title={form?.editing ? `编辑提供商 · ${form.id}` : "添加提供商"}
      description={form?.editing ? "编辑模型提供商配置" : "添加模型提供商配置"} error={formError}
      submitting={submitting} submitLabel={form?.editing ? "保存" : "确认添加"}
      onClose={() => { discoverSeq.current += 1; onClose(); }} onSubmit={(e) => void saveProvider(e)}
    >
      {form && (
        <>
          {!form.editing && (
            <InlineChoice
              ariaLabel="提供商类型" value={form.kind}
              options={[{ value: "preset", label: "预设厂商", disabled: !availablePresets.length }, { value: "custom", label: "自定义服务" }]}
              onChange={(kind) => { if (form.kind !== kind) { resetDiscovery(); setForm(emptyProviderForm(kind, presets)); } }}
            />
          )}

          <div className="flex flex-col gap-4">
            {form.kind === "preset" ? (
              !form.editing && (
                <SelectField
                  label="厂商" ariaLabel="选择预设厂商" placeholder="选择厂商" value={form.id || undefined}
                  options={availablePresets.map((p) => ({ value: p.id, label: p.name }))}
                  onChange={(val) => {
                    const meta = presets.find((p) => p.id === val);
                    resetDiscovery();
                    setForm({ ...form, id: val, api: meta?.api ?? form.api, builtinModelCount: meta?.modelCount ?? 0 });
                  }}
                />
              )
            ) : (
              <>
                <Field label="提供商标识"><Input aria-label="提供商标识" disabled={form.editing} value={form.id} onChange={(e) => setForm({ ...form, id: e.target.value })} placeholder="local-vllm" className="font-mono" /></Field>
                <Field label="显示名称"><Input aria-label="显示名称" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
                <SelectField label="接口协议" ariaLabel="接口协议" value={form.api} options={API_OPTIONS} onChange={(api) => setForm({ ...form, api })} />
              </>
            )}
            <Field label="接口地址">
              <Input aria-label="接口地址" value={form.baseUrl} onChange={(e) => setForm({ ...form, baseUrl: e.target.value })} placeholder={form.kind === "preset" ? (presetMeta?.baseUrl ?? "https://api.example.com/v1") : "http://127.0.0.1:8000/v1"} className="font-mono" />
            </Field>
            <Field label="API Key">
              <Input type="password" aria-label="API Key" value={form.apiKey} onChange={(e) => setForm({ ...form, apiKey: e.target.value })} placeholder={form.hasExistingKey ? (form.apiKeyHint ?? "••••") : undefined} />
            </Field>
            {form.kind === "preset" && (
              <p className="text-sm text-muted-foreground">{builtinCount > 0 ? `已内置 ${builtinCount} 个模型，能力由提供商自动提供` : "内置模型能力由提供商自动提供"}</p>
            )}
          </div>

          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-4">
              <span className="text-sm font-medium text-foreground">{form.kind === "preset" ? "附加模型" : "模型"}</span>
              <div className="flex items-center gap-2">
                <Button size="xs" variant="ghost" disabled={discovering} onClick={() => void handleDiscover()}>
                  {discovering ? <Loader2 className="animate-spin" /> : <DownloadCloud />}获取模型列表
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setForm({ ...form, models: [...form.models, { id: "", name: "", input: ["text"], reasoning: false }] })}><Plus />添加</Button>
              </div>
            </div>

            {discovered && discovered.length > 0 && (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm text-muted-foreground">已发现 {discovered.length} 个模型</span>
                  <div className="flex items-center gap-2">
                    <Button size="xs" disabled={!selected.size} onClick={importDiscovered}>导入所选 ({selected.size})</Button>
                    <Button size="icon-sm" variant="ghost" onClick={() => setDiscovered(null)} aria-label="关闭模型发现列表"><X /></Button>
                  </div>
                </div>
                {discovered.length > 6 && <Input value={discoverQuery} onChange={(e) => setDiscoverQuery(e.target.value)} placeholder="筛选模型" aria-label="筛选发现的模型" />}
                <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
                  {filteredDiscovered.map((item) => {
                    const checked = selected.has(item.id);
                    const caps = [item.input?.includes("image") ? "视觉" : null, item.reasoning ? "推理" : null].filter(Boolean).join(" · ");
                    return (
                      <label key={item.id} className={cn("flex h-10 shrink-0 cursor-pointer items-center gap-3 rounded-xl px-3 text-sm transition-colors", checked ? "bg-fill text-foreground" : "text-muted-foreground hover:bg-fill hover:text-foreground")}>
                        <input type="checkbox" checked={checked} onChange={() => { const n = new Set(selected); checked ? n.delete(item.id) : n.add(item.id); setSelected(n); }} className="size-4 shrink-0 accent-primary cursor-pointer" />
                        <span className="min-w-0 flex-1 truncate font-mono">{item.id}</span>
                        {caps && <span className="shrink-0 text-sm text-muted-foreground">{caps}</span>}
                      </label>
                    );
                  })}
                </div>
              </div>
            )}

            {form.models.length > 0 && (
              <div className="flex flex-col gap-2">
                {form.models.map((m, idx) => {
                  const vision = Boolean(m.input?.includes("image"));
                  const reasoning = Boolean(m.reasoning);
                  return (
                    <div key={getModelKey(m)} className="group flex flex-wrap items-center gap-2 sm:flex-nowrap">
                      <Input aria-label={`模型 ID ${idx + 1}`} value={m.id} onChange={(e) => updateModel(idx, { id: e.target.value })} placeholder="qwen3-32b" className="min-w-0 flex-1 font-mono" />
                      <Button size="icon-sm" variant="ghost" aria-pressed={vision} aria-label={`视觉输入 ${idx + 1}`} title="视觉输入" onClick={() => updateModel(idx, { input: vision ? ["text"] : ["text", "image"] })} className={cn("shrink-0", vision ? "text-primary hover:text-primary" : "text-muted-foreground hover:text-foreground")}><Eye /></Button>
                      <Button size="icon-sm" variant="ghost" aria-pressed={reasoning} aria-label={`深度推理 ${idx + 1}`} title="深度推理" onClick={() => updateModel(idx, { reasoning: !reasoning })} className={cn("shrink-0", reasoning ? "text-primary hover:text-primary" : "text-muted-foreground hover:text-foreground")}><Brain /></Button>
                      <Button size="icon-sm" variant="ghost" className="reveal shrink-0" aria-label={`移除模型 ${idx + 1}`} onClick={() => setForm({ ...form, models: form.models.filter((_, i) => i !== idx) })}><Trash2 /></Button>
                      <label className="flex w-full items-center gap-2 sm:w-auto">
                        <span className="shrink-0 text-sm text-muted-foreground">上下文窗口</span>
                        <Input aria-label={`上下文窗口 ${idx + 1}`} title="上下文窗口（token）" inputMode="numeric" value={m.contextWindowInput ?? m.contextWindow ?? ""} onChange={(e) => updateModel(idx, { contextWindowInput: e.target.value })} placeholder="可选" className="min-w-0 flex-1 font-mono sm:w-28 sm:flex-none" />
                      </label>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <KvListEditor title="请求头" rows={form.headers} onChange={(headers) => setForm({ ...form, headers })} keyAria="请求头名称" valueAria="请求头值" removeAria="删除请求头" keyPlaceholder="X-Header" valuePlaceholder="Value" />
        </>
      )}
    </FormDialog>
  );
}
