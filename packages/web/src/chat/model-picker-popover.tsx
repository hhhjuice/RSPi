import type { ThinkingLevel } from "@rspi/protocol";
import { Brain, Check, ChevronDown, Eye, Settings2, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { THINKING_LEVEL_META } from "@/lib/thinking-levels";
import { cn } from "@/lib/utils";
import { restApi, type ModelListEntry } from "@/protocol/rest";
import { useWorkspaceVersion } from "@/stores/workspace-store";
import { useResource } from "@/panels/use-resource";

export interface ModelPickerPopoverProps {
  disabled?: boolean;
  currentModel?: { provider: string; modelId: string } | null;
  thinkingLevel?: ThinkingLevel;
  availableThinkingLevels?: readonly ThinkingLevel[];
  onSelectModel: (provider: string, modelId: string) => Promise<boolean> | boolean;
  onSelectThinkingLevel: (level: ThinkingLevel) => Promise<boolean> | boolean;
  onManageModels: () => void;
  onResolvedModelCapabilities?: (supportsVision: boolean) => void;
}

export function ModelPickerPopover({
  disabled,
  currentModel,
  thinkingLevel,
  availableThinkingLevels,
  onSelectModel,
  onSelectThinkingLevel,
  onManageModels,
  onResolvedModelCapabilities,
}: ModelPickerPopoverProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const version = useWorkspaceVersion("settings/models");
  const { data, reload } = useResource(restApi.getModelSettings, version);

  const models = data?.models ?? [];
  const providers = data?.providers ?? [];

  const effectiveModel = currentModel ?? data?.defaultModel ?? null;
  const activeEntry = useMemo(
    () =>
      effectiveModel
        ? models.find((m) => m.provider === effectiveModel.provider && m.id === effectiveModel.modelId)
        : undefined,
    [effectiveModel, models],
  );

  useEffect(() => {
    onResolvedModelCapabilities?.(Boolean(activeEntry?.input?.includes("image")));
  }, [activeEntry, onResolvedModelCapabilities]);

  useEffect(() => {
    if (!open) return;
    const handlePointer = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", handlePointer);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handlePointer);
      document.removeEventListener("keydown", handleKey);
    };
  }, [open]);

  const groups = useMemo(() => {
    const providerNames = new Map(providers.map((p) => [p.id, p.name]));
    const map = new Map<string, { providerId: string; providerName: string; items: ModelListEntry[] }>();
    for (const model of models) {
      let group = map.get(model.provider);
      if (!group) {
        group = {
          providerId: model.provider,
          providerName: providerNames.get(model.provider) ?? model.provider,
          items: [],
        };
        map.set(model.provider, group);
      }
      group.items.push(model);
    }
    return [...map.values()];
  }, [models, providers]);

  const effectiveThinking: ThinkingLevel = thinkingLevel ?? data?.defaultThinkingLevel ?? "medium";
  const supportedLevels = useMemo<ThinkingLevel[]>(() => {
    if (availableThinkingLevels && availableThinkingLevels.length > 0) {
      return [...availableThinkingLevels];
    }
    if (activeEntry?.thinkingLevels && activeEntry.thinkingLevels.length > 0) {
      return activeEntry.thinkingLevels;
    }
    if (activeEntry) {
      return activeEntry.reasoning ? ["off", "minimal", "low", "medium", "high", "xhigh"] : ["off"];
    }
    return ["off"];
  }, [availableThinkingLevels, activeEntry]);

  const supportsThinking = supportedLevels.some((level) => level !== "off");
  const displayName = activeEntry?.name || effectiveModel?.modelId || "选择模型";
  const showThinkingBadge = supportsThinking && effectiveThinking !== "off";

  async function pickModel(model: ModelListEntry) {
    if (busy) return;
    setBusy(true);
    try {
      await onSelectModel(model.provider, model.id);
    } finally {
      setBusy(false);
    }
  }

  async function pickThinking(level: ThinkingLevel) {
    if (busy || !supportsThinking) return;
    setBusy(true);
    try {
      await onSelectThinkingLevel(level);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="选择模型与思考强度"
        title={
          effectiveModel
            ? `当前模型：${displayName}${showThinkingBadge ? ` · 思考强度：${THINKING_LEVEL_META[effectiveThinking].label}` : ""}`
            : "选择模型与思考强度"
        }
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) reload();
        }}
        className={cn(
          "inline-flex max-w-[230px] items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-medium transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed",
          open
            ? "bg-accent text-primary"
            : "bg-black/[0.04] text-muted-foreground hover:bg-black/[0.07] hover:text-foreground",
        )}
      >
        <Sparkles className="h-3 w-3 shrink-0 text-primary/85" />
        <span className="truncate">{displayName}</span>
        {showThinkingBadge && (
          <span className="shrink-0 rounded-full bg-primary/12 px-1.5 py-0 text-[10px] font-medium text-primary">
            {THINKING_LEVEL_META[effectiveThinking].shortLabel}
          </span>
        )}
        <ChevronDown className={cn("h-3 w-3 shrink-0 opacity-60 transition-transform", open && "rotate-180")} />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="模型与思考强度"
          className="animate-popover-in absolute bottom-full left-0 z-40 mb-2 w-[320px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-2xl border border-black/[0.09] bg-white/[0.97] backdrop-blur-xl shadow-popover"
        >
          {/* Model List Section */}
          <div className="border-b border-border px-3 py-2 text-[11px] font-medium text-muted-foreground">
            选择模型
          </div>
          <div className="max-h-[240px] overflow-y-auto p-1.5">
            {groups.length === 0 ? (
              <div className="space-y-2.5 px-3 py-5 text-center">
                <p className="text-xs text-muted-foreground">尚未添加任何模型提供商</p>
                <Button
                  size="xs"
                  onClick={() => {
                    setOpen(false);
                    onManageModels();
                  }}
                >
                  添加模型提供商
                </Button>
              </div>
            ) : (
              <div className="space-y-2">
                {groups.map((group) => (
                  <div key={group.providerId} className="space-y-0.5">
                    <div className="px-2 py-0.5 text-[10.5px] font-semibold tracking-wide text-subtle-foreground">
                      {group.providerName}
                    </div>
                    {group.items.map((model) => {
                      const isSelected =
                        effectiveModel?.provider === model.provider && effectiveModel?.modelId === model.id;
                      const label = model.name && model.name !== model.id ? model.name : model.id;
                      return (
                        <button
                          key={`${model.provider}/${model.id}`}
                          type="button"
                          disabled={busy}
                          onClick={() => void pickModel(model)}
                          className={cn(
                            "flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left transition-colors cursor-pointer disabled:opacity-50",
                            isSelected
                              ? "bg-accent text-foreground"
                              : "text-foreground hover:bg-black/[0.045]",
                          )}
                        >
                          <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-primary">
                            {isSelected && <Check className="h-3.5 w-3.5" />}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-[12.5px] font-medium">{label}</div>
                            {model.name && model.name !== model.id && (
                              <div className="truncate font-mono text-[10.5px] text-subtle-foreground">
                                {model.id}
                              </div>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            {model.input?.includes("image") && (
                              <span title="支持影像视觉" className="text-primary/80">
                                <Eye className="h-3 w-3" />
                              </span>
                            )}
                            {model.reasoning && (
                              <span title="支持深度思考" className="text-muted-foreground">
                                <Brain className="h-3 w-3" />
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Thinking Level Section */}
          <div className="border-t border-border bg-background/60 px-3 py-2.5 space-y-2">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                <Brain className="h-3 w-3 text-primary/75" />
                思考强度
              </span>
              {!supportsThinking ? (
                <span className="text-[10.5px] text-subtle-foreground">当前模型不支持</span>
              ) : (
                <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                  {THINKING_LEVEL_META[effectiveThinking].label}
                </Badge>
              )}
            </div>
            <div
              role="radiogroup"
              aria-label="思考强度"
              className="flex flex-wrap gap-1 rounded-xl bg-black/[0.045] p-1"
            >
              {supportedLevels.map((level) => {
                const selected = (supportsThinking ? effectiveThinking : "off") === level;
                return (
                  <button
                    key={level}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={!supportsThinking || busy}
                    title={THINKING_LEVEL_META[level].hint}
                    onClick={() => void pickThinking(level)}
                    className={cn(
                      "flex-1 min-w-[40px] rounded-lg px-2 py-1 text-[11.5px] font-medium transition-all cursor-pointer disabled:cursor-not-allowed disabled:opacity-45",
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

          {/* Manage shortcut */}
          <div className="border-t border-border px-2 py-1.5">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onManageModels();
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-black/[0.045] hover:text-foreground cursor-pointer"
            >
              <Settings2 className="h-3.5 w-3.5" />
              <span>管理模型与提供商…</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
