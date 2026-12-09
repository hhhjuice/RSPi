import type { ThinkingLevel } from "@rspi/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown } from "@/components/icons";
import { CascadeMenu, type CascadeItem } from "@/components/ui/menu-sub";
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

function modelLabel(model: ModelListEntry): string {
  return model.name && model.name !== model.id ? model.name : model.id;
}

function modelTitle(model: ModelListEntry): string | undefined {
  const caps = [
    model.input?.includes("image") ? "支持影像视觉" : null,
    model.reasoning ? "支持深度思考" : null,
  ].filter(Boolean);
  const parts = [model.id, ...caps];
  return parts.join(" · ") || undefined;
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
  const triggerRef = useRef<HTMLButtonElement>(null);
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
      if (event.defaultPrevented) return;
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
  const displayName = activeEntry ? modelLabel(activeEntry) : effectiveModel?.modelId || "选择模型";
  const showThinkingLabel = supportsThinking && effectiveThinking !== "off";

  const close = (refocus = false) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };

  async function pickModel(model: ModelListEntry) {
    if (busy) return;
    close(true);
    setBusy(true);
    try {
      await onSelectModel(model.provider, model.id);
    } finally {
      setBusy(false);
    }
  }

  async function pickThinking(level: ThinkingLevel) {
    if (busy || !supportsThinking) return;
    close(true);
    setBusy(true);
    try {
      await onSelectThinkingLevel(level);
    } finally {
      setBusy(false);
    }
  }

  const items: CascadeItem[] = [
    ...groups.map<CascadeItem>((group) => {
      const isCurrentGroup = effectiveModel?.provider === group.providerId;
      return {
        id: `provider:${group.providerId}`,
        label: group.providerName,
        hint: isCurrentGroup ? displayName : undefined,
        childRole: "menuitemradio",
        submenuLabel: group.providerName,
        children: group.items.map((model) => ({
          id: `${model.provider}/${model.id}`,
          label: modelLabel(model),
          title: modelTitle(model),
          checked: effectiveModel?.provider === model.provider && effectiveModel?.modelId === model.id,
          disabled: busy,
          onSelect: () => void pickModel(model),
        })),
      };
    }),
    {
      id: "thinking",
      label: "思考强度",
      hint: supportsThinking ? THINKING_LEVEL_META[effectiveThinking].label : undefined,
      disabled: !supportsThinking,
      title: supportsThinking ? undefined : "当前模型不支持",
      childRole: "menuitemradio",
      submenuLabel: "思考强度",
      children: supportedLevels.map((level) => ({
        id: level,
        label: THINKING_LEVEL_META[level].label,
        title: THINKING_LEVEL_META[level].hint,
        checked: effectiveThinking === level,
        disabled: busy,
        onSelect: () => void pickThinking(level),
      })),
    },
    {
      id: "manage",
      label: "管理模型",
      onSelect: () => {
        close();
        onManageModels();
      },
    },
  ];

  return (
    <div ref={containerRef}>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="选择模型与思考强度"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) reload();
        }}
        className={cn(
          "inline-flex h-8 max-w-[240px] items-center gap-1 rounded-lg pl-2 pr-1 text-sm text-foreground transition-colors hover:bg-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-strong cursor-pointer disabled:cursor-not-allowed disabled:opacity-40",
          open && "bg-fill",
        )}
      >
        <span className="truncate">{displayName}</span>
        {showThinkingLabel && (
          <span className="shrink-0 text-muted-foreground">{THINKING_LEVEL_META[effectiveThinking].shortLabel}</span>
        )}
        <ChevronDown className="text-muted-foreground" />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="模型与思考强度"
          className="animate-popover-in absolute bottom-full left-0 z-40 mb-2 w-72 max-w-full"
        >
          <CascadeMenu
            aria-label="模型与思考强度菜单"
            items={items}
            submenuAlign="end"
            onClose={() => close(true)}
          />
        </div>
      )}
    </div>
  );
}
