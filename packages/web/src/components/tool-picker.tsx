import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, X } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { ToolCatalogEntry, ToolCatalogGroup } from "@/protocol/rest";

const GROUP_ORDER: readonly ToolCatalogGroup[] = ["pattern", "builtin", "geo", "workflow", "mcp"];
const GROUP_LABELS: Record<ToolCatalogGroup, string> = {
  pattern: "常用通配", builtin: "内置工具", geo: "遥感与资产", workflow: "规划与协作", mcp: "连接器工具",
};

type Grouped = Array<{ group: ToolCatalogGroup; label: string; items: ToolCatalogEntry[] }>;
const EMPTY = { groups: [] as Grouped, flatIds: [] as string[] };

function indexCatalog(items: readonly ToolCatalogEntry[]) {
  const idSet = new Set<string>();
  const byGroup = new Map<ToolCatalogGroup, Array<{ item: ToolCatalogEntry; hay: string }>>(GROUP_ORDER.map((g) => [g, []]));
  for (const item of items) {
    idSet.add(item.id);
    byGroup.get(item.group)?.push({ item, hay: `${item.id}\0${item.label}\0${item.server ?? ""}`.toLowerCase() });
  }
  const baseGroups = GROUP_ORDER.map((g) => ({ group: g, label: GROUP_LABELS[g], items: byGroup.get(g)!.map((e) => e.item) })).filter((g) => g.items.length > 0);
  return { idSet, byGroup, baseGroups, baseIds: baseGroups.flatMap((g) => g.items.map((i) => i.id)) };
}

function filterCatalog(idx: ReturnType<typeof indexCatalog>, raw: string) {
  const q = raw.trim().toLowerCase();
  if (!q) return { groups: idx.baseGroups, flatIds: idx.baseIds };
  const groups: Grouped = [];
  const flatIds: string[] = [];
  for (const g of GROUP_ORDER) {
    const matches: ToolCatalogEntry[] = [];
    for (const e of idx.byGroup.get(g)!) if (e.hay.includes(q)) { matches.push(e.item); flatIds.push(e.item.id); }
    if (matches.length) groups.push({ group: g, label: GROUP_LABELS[g], items: matches });
  }
  return { groups, flatIds };
}

interface CoreProps {
  multi?: boolean; inputValue: string; filterQuery: string; items: readonly ToolCatalogEntry[];
  mcpLoading?: boolean; disabled?: boolean; ariaLabel: string; toggleLabel: string; listLabel: string;
  placeholder: string; isSelected: (id: string) => boolean; onInputChange: (v: string) => void;
  onPick: (id: string, addOnly: boolean) => void; onClose?: () => void; className?: string;
}

function ToolComboboxCore(p: CoreProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const optRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [open, setOpen] = useState(false);
  const [dropUp, setDropUp] = useState(false);
  const [active, setActive] = useState(0);
  const [nav, setNav] = useState(false);

  const indexed = useMemo(() => indexCatalog(p.items), [p.items]);
  const { groups, flatIds } = useMemo(() => (open ? filterCatalog(indexed, p.filterQuery) : EMPTY), [open, indexed, p.filterQuery]);
  const trimmed = p.inputValue.trim();
  const showCustom = Boolean(trimmed && !indexed.idSet.has(trimmed));
  const options = useMemo(() => (showCustom ? [trimmed, ...flatIds] : flatIds), [showCustom, trimmed, flatIds]);

  const close = () => { setOpen(false); setNav(false); p.onClose?.(); };
  const openList = () => {
    if (p.disabled) return;
    const r = boxRef.current?.getBoundingClientRect();
    setDropUp(Boolean(r && r.height > 0 && window.innerHeight - r.bottom < 260 && r.top > 260));
    setOpen(true); setActive(0); setNav(false);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (boxRef.current && !boxRef.current.contains(e.target as Node)) close(); };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  useEffect(() => { if (open && active >= options.length && options.length) setActive(options.length - 1); }, [open, active, options.length]);
  useEffect(() => { if (open && nav) optRefs.current[active]?.scrollIntoView?.({ block: "nearest" }); }, [open, active, nav]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) return openList();
      if (options.length) { setNav(true); setActive((i) => (i + 1) % options.length); }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (open && options.length) { setNav(true); setActive((i) => (i - 1 + options.length) % options.length); }
    } else if (e.key === "Enter" && (open || p.multi)) {
      e.preventDefault();
      if (p.multi && !nav) { if (trimmed) p.onPick(trimmed, true); return; }
      const hit = options[active] ?? options[0] ?? trimmed;
      if (hit) { p.onPick(hit, Boolean(p.multi && !nav)); if (!p.multi) close(); }
    } else if (e.key === "Escape" && open) {
      e.preventDefault(); e.stopPropagation(); e.nativeEvent.stopPropagation(); close();
    }
  };

  let cursor = showCustom ? 1 : 0;
  return (
    <div ref={boxRef} className={cn("relative", p.className)} onBlur={(e) => { if (open && e.relatedTarget && !boxRef.current?.contains(e.relatedTarget as Node)) close(); }}>
      <div className="relative flex items-center">
        <Input
          aria-label={p.ariaLabel} aria-expanded={open} aria-haspopup="listbox" disabled={p.disabled}
          value={p.inputValue} placeholder={p.placeholder} onFocus={openList} onClick={() => { if (!open) openList(); }} onKeyDown={onKeyDown} className="pr-10 font-mono"
          onChange={(e) => { p.onInputChange(e.target.value); if (!open) openList(); else { setActive(0); setNav(false); } }}
        />
        <button
          type="button" tabIndex={-1} disabled={p.disabled} aria-label={p.toggleLabel}
          onMouseDown={(e) => e.preventDefault()} onClick={() => (open ? close() : openList())}
          className="absolute right-2 flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:text-foreground cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
        >
          <ChevronDown />
        </button>
      </div>
      {open && (
        <div
          role="listbox" aria-multiselectable={p.multi || undefined} aria-label={p.listLabel}
          onMouseDown={(e) => e.preventDefault()}
          className={cn("glass-strong absolute left-0 right-0 z-50 overflow-y-auto rounded-2xl p-2", p.multi ? "max-h-60" : "max-h-72", dropUp ? "bottom-full mb-2" : "top-full mt-2")}
        >
          {showCustom && (
            <button
              ref={(el) => { optRefs.current[0] = el; }} type="button" role="option" aria-selected={p.multi ? p.isSelected(trimmed) : false}
              onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => { setActive(0); setNav(false); }}
              onClick={() => { p.onPick(trimmed, true); if (!p.multi) close(); }}
              className={cn("flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-sm transition-colors cursor-pointer", active === 0 ? "bg-fill text-foreground" : "text-foreground hover:bg-fill")}
            >
              <span className="truncate font-mono">{trimmed}</span>
              <span className="shrink-0 text-sm text-muted-foreground">{p.multi ? "添加自定义模式" : "自定义模式"}</span>
            </button>
          )}
          {groups.map((sec) => (
            <div key={sec.group} className="mt-2 first:mt-0">
              <div className="px-3 py-1 text-sm font-medium text-muted-foreground">{sec.label}</div>
              {sec.items.map((item) => {
                const idx = cursor++;
                const sel = p.isSelected(item.id);
                return (
                  <button
                    key={item.id} ref={(el) => { optRefs.current[idx] = el; }} type="button" role="option" aria-selected={sel}
                    onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => { setActive(idx); setNav(false); }}
                    onClick={() => { p.onPick(item.id, false); if (!p.multi) close(); }}
                    className={cn("flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-sm transition-colors cursor-pointer", (p.multi ? sel || (nav && idx === active) : idx === active) ? "bg-fill text-foreground" : "text-foreground hover:bg-fill")}
                  >
                    <span className="min-w-0 truncate font-mono">{item.id}</span>
                    <span className="flex shrink-0 items-center gap-2 text-sm text-muted-foreground"><span className="truncate">{item.label}</span>{sel && <Check className="text-primary" />}</span>
                  </button>
                );
              })}
            </div>
          ))}
          {p.mcpLoading && <div className="px-3 py-2 text-sm text-muted-foreground">连接器工具加载中…</div>}
          {!groups.length && !showCustom && !p.mcpLoading && <div className="px-3 py-2 text-sm text-muted-foreground">{p.multi ? "暂无可选工具" : "未找到匹配工具"}</div>}
        </div>
      )}
    </div>
  );
}

export interface ToolPickerProps {
  value: string; onChange: (value: string) => void; items: readonly ToolCatalogEntry[];
  mcpLoading?: boolean; ariaLabel: string; placeholder?: string; disabled?: boolean; className?: string;
}

export function ToolPicker({ value, onChange, items, mcpLoading = false, ariaLabel, placeholder = "选择工具或输入通配模式", disabled = false, className }: ToolPickerProps) {
  const [filtering, setFiltering] = useState(false);
  return (
    <ToolComboboxCore
      inputValue={value} filterQuery={filtering ? value : ""} items={items} mcpLoading={mcpLoading} disabled={disabled}
      ariaLabel={ariaLabel} toggleLabel={`选择${ariaLabel}`} listLabel={`${ariaLabel}候选列表`} placeholder={placeholder}
      isSelected={(id) => id === value.trim()} onInputChange={(v) => { onChange(v); setFiltering(true); }}
      onPick={(v) => { onChange(v); setFiltering(false); }} onClose={() => setFiltering(false)} className={cn("min-w-0 flex-1", className)}
    />
  );
}

export interface ToolMultiPickerProps {
  value: string[]; onChange: (next: string[]) => void; items: readonly ToolCatalogEntry[];
  mcpLoading?: boolean; disabled?: boolean; ariaLabel?: string;
}

export function ToolMultiPicker({ value, onChange, items, mcpLoading = false, disabled = false, ariaLabel = "添加工具权限" }: ToolMultiPickerProps) {
  const [query, setQuery] = useState("");
  const selected = useMemo(() => new Set(value), [value]);
  const pick = (id: string, addOnly: boolean) => {
    const clean = id.trim();
    if (!clean) return;
    if (addOnly) { if (!selected.has(clean)) onChange([...value, clean]); setQuery(""); }
    else onChange(selected.has(clean) ? value.filter((v) => v !== clean) : [...value, clean]);
  };
  return (
    <div className="flex flex-col gap-3">
      {value.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {value.map((id) => (
            <Badge key={id} variant="outline" className="h-8 gap-1 pr-1 font-mono">
              {id}
              <button type="button" disabled={disabled} aria-label={`移除工具 ${id}`} onClick={() => onChange(value.filter((v) => v !== id))} className="flex items-center justify-center rounded-lg text-muted-foreground hover:text-foreground cursor-pointer disabled:cursor-not-allowed"><X /></button>
            </Badge>
          ))}
        </div>
      )}
      <ToolComboboxCore
        multi inputValue={query} filterQuery={query} items={items} mcpLoading={mcpLoading} disabled={disabled}
        ariaLabel={ariaLabel} toggleLabel="展开工具列表" listLabel="可选工具列表" placeholder="搜索工具或输入通配模式后回车"
        isSelected={(id) => selected.has(id)} onInputChange={setQuery} onPick={pick}
      />
    </div>
  );
}
