import type { ThinkingLevel } from "@rspi/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown } from "@/components/icons";
import { CascadeMenu, type CascadeItem } from "@/components/ui/menu-sub";
import { THINKING_LEVEL_META } from "@/lib/thinking-levels";
import { usePopoverPresence } from "@/hooks/use-popover-presence";
import { cn } from "@/lib/utils";
import { restApi, type ModelListEntry, type ModelSettingsResponse } from "@/protocol/rest";
import { useWorkspaceVersion } from "@/stores/workspace-store";

export interface ModelPickerPopoverProps {
  disabled?: boolean; currentModel?: { provider: string; modelId: string } | null;
  thinkingLevel?: ThinkingLevel; availableThinkingLevels?: readonly ThinkingLevel[];
  onSelectModel: (provider: string, modelId: string) => Promise<boolean> | boolean;
  onSelectThinkingLevel: (level: ThinkingLevel) => Promise<boolean> | boolean;
  onManageModels: () => void; onResolvedModelCapabilities?: (supportsVision: boolean) => void;
}

const modelLabel = (m: ModelListEntry) => (m.name && m.name !== m.id ? m.name : m.id);
const modelTitle = (m: ModelListEntry) => [m.id, m.input?.includes("image") ? "支持影像视觉" : null, m.reasoning ? "支持深度思考" : null].filter(Boolean).join(" · ") || undefined;

export function ModelPickerPopover({
  disabled, currentModel, thinkingLevel, availableThinkingLevels, onSelectModel, onSelectThinkingLevel, onManageModels, onResolvedModelCapabilities,
}: ModelPickerPopoverProps) {
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [nonce, setNonce] = useState(0);
  const [data, setData] = useState<ModelSettingsResponse | null>(null);
  const containerRef = useRef<HTMLDivElement>(null), triggerRef = useRef<HTMLButtonElement>(null);
  const version = useWorkspaceVersion("settings/models");

  useEffect(() => {
    const ac = new AbortController();
    void restApi.getModelSettings({ signal: ac.signal }).then((res) => { if (!ac.signal.aborted) setData(res); }).catch(() => {});
    return () => ac.abort();
  }, [version, nonce]);

  const models = data?.models ?? [], providers = data?.providers ?? [];
  const effectiveModel = currentModel ?? data?.defaultModel ?? null;
  const activeEntry = useMemo(() => effectiveModel ? models.find((m) => m.provider === effectiveModel.provider && m.id === effectiveModel.modelId) : undefined, [effectiveModel, models]);

  useEffect(() => { onResolvedModelCapabilities?.(Boolean(activeEntry?.input?.includes("image"))); }, [activeEntry, onResolvedModelCapabilities]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (containerRef.current && !containerRef.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (!e.defaultPrevented && e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown); document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  const groups = useMemo(() => {
    const names = new Map(providers.map((p) => [p.id, p.name]));
    const map = new Map<string, { providerId: string; providerName: string; items: ModelListEntry[] }>();
    for (const m of models) {
      let g = map.get(m.provider);
      if (!g) map.set(m.provider, (g = { providerId: m.provider, providerName: names.get(m.provider) ?? m.provider, items: [] }));
      g.items.push(m);
    }
    return [...map.values()];
  }, [models, providers]);

  const effectiveThinking: ThinkingLevel = thinkingLevel ?? data?.defaultThinkingLevel ?? "medium";
  const supportedLevels = useMemo<ThinkingLevel[]>(() => {
    if (availableThinkingLevels?.length) return [...availableThinkingLevels];
    if (activeEntry?.thinkingLevels?.length) return activeEntry.thinkingLevels;
    return activeEntry?.reasoning ? ["off", "minimal", "low", "medium", "high", "xhigh"] : ["off"];
  }, [availableThinkingLevels, activeEntry]);

  const supportsThinking = supportedLevels.some((l) => l !== "off");
  const displayName = activeEntry ? modelLabel(activeEntry) : effectiveModel?.modelId || "选择模型";
  const close = (refocus = false) => { setOpen(false); if (refocus) triggerRef.current?.focus(); };
  const runPick = async (fn: () => Promise<boolean> | boolean) => { if (busy) return; close(true); setBusy(true); try { await fn(); } finally { setBusy(false); } };

  const items: CascadeItem[] = [
    ...groups.map<CascadeItem>((g) => ({
      id: `provider:${g.providerId}`, label: g.providerName, hint: effectiveModel?.provider === g.providerId ? displayName : undefined,
      childRole: "menuitemradio", submenuLabel: g.providerName,
      children: g.items.map((m) => ({
        id: `${m.provider}/${m.id}`, label: modelLabel(m), title: modelTitle(m),
        checked: effectiveModel?.provider === m.provider && effectiveModel?.modelId === m.id, disabled: busy,
        onSelect: () => void runPick(() => onSelectModel(m.provider, m.id)),
      })),
    })),
    {
      id: "thinking", label: "思考强度", hint: supportsThinking ? THINKING_LEVEL_META[effectiveThinking].label : undefined,
      disabled: !supportsThinking, title: supportsThinking ? undefined : "当前模型不支持", childRole: "menuitemradio", submenuLabel: "思考强度",
      children: supportedLevels.map((l) => ({
        id: l, label: THINKING_LEVEL_META[l].label, title: THINKING_LEVEL_META[l].hint, checked: effectiveThinking === l, disabled: busy,
        onSelect: () => { if (supportsThinking) void runPick(() => onSelectThinkingLevel(l)); },
      })),
    },
    { id: "manage", label: "管理模型", onSelect: () => { close(); onManageModels(); } },
  ];

  const menu = usePopoverPresence(open);
  return (
    <div ref={containerRef} className="model-choice min-w-0">
      <button ref={triggerRef} type="button" disabled={disabled} aria-haspopup="dialog" aria-expanded={open} aria-label="选择模型与思考强度"
        onClick={() => { const next = !open; setOpen(next); if (next) setNonce((n) => n + 1); }}
        className={cn("inline-flex h-8 w-full max-w-[240px] items-center gap-1 rounded-lg pl-2 pr-1 text-sm text-foreground transition-colors hover:bg-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-strong cursor-pointer disabled:cursor-not-allowed disabled:opacity-40", open && "bg-fill")}>
        <span className="truncate">{displayName}</span>
        {supportsThinking && effectiveThinking !== "off" && <span className="shrink-0 text-muted-foreground">{THINKING_LEVEL_META[effectiveThinking].shortLabel}</span>}
        <ChevronDown className="text-muted-foreground" />
      </button>
      {menu.present && (
        <div {...menu.props} role="dialog" aria-label="模型与思考强度" className="animate-popover-in absolute bottom-full left-0 z-40 mb-2 w-72 max-w-full">
          <CascadeMenu aria-label="模型与思考强度菜单" items={items} submenuAlign="end" onClose={() => close(true)} />
        </div>
      )}
    </div>
  );
}
