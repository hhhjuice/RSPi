import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, X } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { ToolCatalogEntry, ToolCatalogGroup } from "@/protocol/rest";

const GROUP_ORDER: readonly ToolCatalogGroup[] = ["pattern", "builtin", "geo", "workflow", "mcp"];

const GROUP_LABELS: Record<ToolCatalogGroup, string> = {
  pattern: "常用通配",
  builtin: "内置工具",
  geo: "遥感与资产",
  workflow: "规划与协作",
  mcp: "连接器工具",
};

function filterAndGroupTools(items: readonly ToolCatalogEntry[], rawQuery: string) {
  const query = rawQuery.trim().toLowerCase();
  const filtered = query
    ? items.filter(
        (item) =>
          item.id.toLowerCase().includes(query) ||
          item.label.toLowerCase().includes(query) ||
          (item.server?.toLowerCase().includes(query) ?? false),
      )
    : items;

  const groups: Array<{ group: ToolCatalogGroup; label: string; items: ToolCatalogEntry[] }> = [];
  for (const group of GROUP_ORDER) {
    const matches = filtered.filter((item) => item.group === group);
    if (matches.length > 0) {
      groups.push({ group, label: GROUP_LABELS[group], items: matches });
    }
  }
  const flat = groups.flatMap((g) => g.items);
  return { groups, flat };
}

export interface ToolPickerProps {
  value: string;
  onChange: (value: string) => void;
  items: readonly ToolCatalogEntry[];
  mcpLoading?: boolean;
  ariaLabel: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}

export function ToolPicker({
  value,
  onChange,
  items,
  mcpLoading = false,
  ariaLabel,
  placeholder = "选择工具或输入通配模式",
  disabled = false,
  className,
}: ToolPickerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [filtering, setFiltering] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const query = filtering ? value : "";
  const { groups, flat } = useMemo(() => filterAndGroupTools(items, query), [items, query]);
  const trimmedValue = value.trim();
  const exactExists = items.some((item) => item.id === trimmedValue);
  const showCustomAction = Boolean(trimmedValue && !exactExists);
  const options = useMemo(
    () => (showCustomAction ? [trimmedValue, ...flat.map((item) => item.id)] : flat.map((item) => item.id)),
    [showCustomAction, trimmedValue, flat],
  );

  useEffect(() => {
    if (!open) return;
    function handleOutside(event: PointerEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
        setFiltering(false);
      }
    }
    document.addEventListener("pointerdown", handleOutside);
    return () => document.removeEventListener("pointerdown", handleOutside);
  }, [open]);

  function selectValue(next: string) {
    onChange(next);
    setOpen(false);
    setFiltering(false);
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        setActiveIndex(0);
        return;
      }
      if (options.length > 0) setActiveIndex((i) => (i + 1) % options.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (open && options.length > 0) setActiveIndex((i) => (i - 1 + options.length) % options.length);
    } else if (event.key === "Enter" && open) {
      const candidate = options[activeIndex] ?? options[0];
      if (candidate) {
        event.preventDefault();
        selectValue(candidate);
      } else if (trimmedValue) {
        event.preventDefault();
        selectValue(trimmedValue);
      }
    } else if (event.key === "Escape" && open) {
      event.preventDefault();
      setOpen(false);
      setFiltering(false);
    }
  }

  let optionCursor = showCustomAction ? 1 : 0;

  return (
    <div ref={containerRef} className={cn("relative min-w-0 flex-1", className)}>
      <div className="relative flex items-center">
        <Input
          aria-label={ariaLabel}
          aria-expanded={open}
          aria-haspopup="listbox"
          disabled={disabled}
          value={value}
          placeholder={placeholder}
          onFocus={() => {
            if (!disabled) {
              setOpen(true);
              setActiveIndex(0);
            }
          }}
          onChange={(e) => {
            onChange(e.target.value);
            setFiltering(true);
            setOpen(true);
            setActiveIndex(0);
          }}
          onKeyDown={handleKeyDown}
          className="pr-10 font-mono"
        />
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          aria-label={`选择${ariaLabel}`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            if (disabled) return;
            setOpen((prev) => !prev);
            setFiltering(false);
            setActiveIndex(0);
          }}
          className="absolute right-2 flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:text-foreground cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
        >
          <ChevronDown />
        </button>
      </div>

      {open && (
        <div
          role="listbox"
          aria-label={`${ariaLabel}候选列表`}
          data-glass=""
          className="glass-strong absolute left-0 right-0 top-full z-50 mt-2 max-h-72 overflow-y-auto rounded-2xl p-2"
        >
          {showCustomAction && (
            <button
              type="button"
              role="option"
              aria-selected={false}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActiveIndex(0)}
              onClick={() => selectValue(trimmedValue)}
              className={cn(
                "flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-sm transition-colors cursor-pointer",
                activeIndex === 0 ? "bg-fill text-foreground" : "text-foreground hover:bg-fill",
              )}
            >
              <span className="truncate font-mono">{trimmedValue}</span>
              <span className="shrink-0 text-sm text-muted-foreground">自定义模式</span>
            </button>
          )}

          {groups.map((section) => (
            <div key={section.group} className="mt-2 first:mt-0">
              <div className="px-3 py-1 text-sm font-medium text-muted-foreground">{section.label}</div>
              {section.items.map((item) => {
                const idx = optionCursor++;
                const selected = item.id === trimmedValue;
                const highlighted = idx === activeIndex;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => selectValue(item.id)}
                    className={cn(
                      "flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-sm transition-colors cursor-pointer",
                      highlighted ? "bg-fill text-foreground" : "text-foreground hover:bg-fill",
                    )}
                  >
                    <span className="min-w-0 truncate font-mono">{item.id}</span>
                    <span className="flex shrink-0 items-center gap-2 text-sm text-muted-foreground">
                      <span className="truncate">{item.label}</span>
                      {selected && <Check className="text-primary" />}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}

          {mcpLoading && (
            <div className="px-3 py-2 text-sm text-muted-foreground">连接器工具加载中…</div>
          )}

          {groups.length === 0 && !showCustomAction && !mcpLoading && (
            <div className="px-3 py-2 text-sm text-muted-foreground">未找到匹配工具</div>
          )}
        </div>
      )}
    </div>
  );
}

export interface ToolMultiPickerProps {
  value: string[];
  onChange: (next: string[]) => void;
  items: readonly ToolCatalogEntry[];
  mcpLoading?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
}

export function ToolMultiPicker({
  value,
  onChange,
  items,
  mcpLoading = false,
  disabled = false,
  ariaLabel = "添加工具权限",
}: ToolMultiPickerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);

  const selectedSet = useMemo(() => new Set(value), [value]);
  const { groups } = useMemo(() => filterAndGroupTools(items, query), [items, query]);
  const trimmed = query.trim();

  useEffect(() => {
    if (!open) return;
    function handleOutside(event: PointerEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("pointerdown", handleOutside);
    return () => document.removeEventListener("pointerdown", handleOutside);
  }, [open]);

  function toggleTool(toolId: string) {
    const clean = toolId.trim();
    if (!clean) return;
    if (selectedSet.has(clean)) {
      onChange(value.filter((item) => item !== clean));
    } else {
      onChange([...value, clean]);
    }
  }

  function addCustom(toolId: string) {
    const clean = toolId.trim();
    if (!clean) return;
    if (!selectedSet.has(clean)) {
      onChange([...value, clean]);
    }
    setQuery("");
  }

  return (
    <div ref={containerRef} className="flex flex-col gap-3">
      {value.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {value.map((toolId) => (
            <Badge key={toolId} variant="outline" className="h-8 gap-1 pr-1 font-mono">
              {toolId}
              <button
                type="button"
                disabled={disabled}
                aria-label={`移除工具 ${toolId}`}
                onClick={() => onChange(value.filter((item) => item !== toolId))}
                className="flex items-center justify-center rounded-lg text-muted-foreground hover:text-foreground cursor-pointer disabled:cursor-not-allowed"
              >
                <X />
              </button>
            </Badge>
          ))}
        </div>
      )}

      <div className="relative">
        <div className="relative flex items-center">
          <Input
            aria-label={ariaLabel}
            aria-expanded={open}
            aria-haspopup="listbox"
            disabled={disabled}
            value={query}
            placeholder="搜索工具或输入通配模式后回车"
            onFocus={() => {
              if (!disabled) setOpen(true);
            }}
            onChange={(e) => {
              setQuery(e.target.value);
              setOpen(true);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (trimmed) addCustom(trimmed);
              } else if (e.key === "Escape" && open) {
                e.preventDefault();
                setOpen(false);
              }
            }}
            className="pr-10 font-mono"
          />
          <button
            type="button"
            tabIndex={-1}
            disabled={disabled}
            aria-label="展开工具列表"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              if (!disabled) setOpen((prev) => !prev);
            }}
            className="absolute right-2 flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:text-foreground cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ChevronDown />
          </button>
        </div>

        {open && (
          <div
            role="listbox"
            aria-multiselectable="true"
            aria-label="可选工具列表"
            data-glass=""
            className="glass-strong absolute left-0 right-0 top-full z-50 mt-2 max-h-60 overflow-y-auto rounded-2xl p-2"
          >
            {trimmed && !items.some((item) => item.id === trimmed) && (
              <button
                type="button"
                role="option"
                aria-selected={selectedSet.has(trimmed)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => addCustom(trimmed)}
                className="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-sm text-foreground transition-colors hover:bg-fill cursor-pointer"
              >
                <span className="truncate font-mono">{trimmed}</span>
                <span className="shrink-0 text-sm text-muted-foreground">添加自定义模式</span>
              </button>
            )}

            {groups.map((section) => (
              <div key={section.group} className="mt-2 first:mt-0">
                <div className="px-3 py-1 text-sm font-medium text-muted-foreground">{section.label}</div>
                {section.items.map((item) => {
                  const selected = selectedSet.has(item.id);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => toggleTool(item.id)}
                      className={cn(
                        "flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-sm transition-colors cursor-pointer",
                        selected ? "bg-fill text-foreground" : "text-foreground hover:bg-fill",
                      )}
                    >
                      <span className="min-w-0 truncate font-mono">{item.id}</span>
                      <span className="flex shrink-0 items-center gap-2 text-sm text-muted-foreground">
                        <span className="truncate">{item.label}</span>
                        {selected && <Check className="text-primary" />}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))}

            {mcpLoading && (
              <div className="px-3 py-2 text-sm text-muted-foreground">连接器工具加载中…</div>
            )}

            {groups.length === 0 && !trimmed && !mcpLoading && (
              <div className="px-3 py-2 text-sm text-muted-foreground">暂无可选工具</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
