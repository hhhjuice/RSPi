import { type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronRight } from "@/components/icons";
import { cn } from "@/lib/utils";

export interface Point { x: number; y: number }
export interface RectLike { left: number; right: number; top: number; bottom: number }
type SubmenuSide = "right" | "left" | "top";

export function isPointInTriangle(p: Point, a: Point, b: Point, c: Point): boolean {
  const s = (u: Point, v: Point, w: Point) => (u.x - w.x) * (v.y - w.y) - (v.x - w.x) * (u.y - w.y);
  const d1 = s(p, a, b), d2 = s(p, b, c), d3 = s(p, c, a);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

export interface SubmenuIntentOptions {
  openDelay?: number; closeDelay?: number;
  side?: SubmenuSide | ((rect: RectLike) => SubmenuSide);
  getSubmenuRect: () => RectLike | null;
  onChange: (openId: string | null) => void;
}
export interface SubmenuIntent {
  readonly openId: string | null;
  pointerMove: (itemId: string | null, point: Point) => void;
  enterSubmenu: () => void; leaveMenu: () => void; openNow: (itemId: string) => void; close: () => void; dispose: () => void;
}

export const SUBMENU_OPEN_DELAY = 120;
export const SUBMENU_CLOSE_DELAY = 240;

export function createSubmenuIntent({
  openDelay = SUBMENU_OPEN_DELAY, closeDelay = SUBMENU_CLOSE_DELAY, side = "right", getSubmenuRect, onChange,
}: SubmenuIntentOptions): SubmenuIntent {
  let openId: string | null = null, pendingId: string | null = null, last: Point | null = null, timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
  const set = (id: string | null) => { if (openId !== id) { openId = id; onChange(id); } };
  const schedule = (ms: number, fn: () => void) => { clear(); timer = setTimeout(() => { timer = undefined; fn(); }, ms); };

  const toward = (p: Point) => {
    if (!openId || !last || (p.x === last.x && p.y === last.y)) return false;
    const r = getSubmenuRect();
    if (!r) return false;
    const dir = typeof side === "function" ? side(r) : side;
    if (dir === "top") return p.y < last.y && isPointInTriangle(p, last, { x: r.left, y: r.bottom }, { x: r.right, y: r.bottom });
    if (dir === "right" ? p.x <= last.x : p.x >= last.x) return false;
    const ex = dir === "right" ? r.left : r.right;
    return isPointInTriangle(p, last, { x: ex, y: r.top }, { x: ex, y: r.bottom });
  };

  return {
    get openId() { return openId; },
    pointerMove(id, pt) {
      const moving = toward(pt); last = pt;
      if (id !== null && id === openId) { pendingId = openId; clear(); return; }
      if (pendingId === id && timer !== undefined && !moving) return;
      pendingId = id;
      schedule(moving ? closeDelay : openId || id ? openDelay : closeDelay, () => set(pendingId));
    },
    enterSubmenu() { clear(); pendingId = openId; },
    leaveMenu() { last = null; pendingId = null; schedule(closeDelay, () => set(null)); },
    openNow(id) { clear(); pendingId = id; set(id); },
    close() { clear(); pendingId = null; set(null); },
    dispose: clear,
  };
}

export interface CascadeLeaf { id: string; label: ReactNode; checked?: boolean; disabled?: boolean; title?: string; ariaLabel?: string; onSelect: () => void }
export interface CascadeItem {
  id: string; label: ReactNode; icon?: ReactNode; hint?: ReactNode; disabled?: boolean; title?: string; ariaLabel?: string;
  onSelect?: () => void; children?: CascadeLeaf[]; childRole?: "menuitem" | "menuitemradio"; submenuLabel?: string;
}
export interface CascadeMenuProps {
  items: CascadeItem[]; "aria-label": string; onClose?: () => void; submenuAlign?: "start" | "end"; className?: string; defaultOpenId?: string | null;
}

const ROW = "flex h-10 w-full shrink-0 items-center gap-2 rounded-xl px-2 text-left text-sm text-foreground transition-colors hover:bg-fill focus-visible:bg-fill focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer";
const MENU = "glass-strong flex min-h-0 w-full flex-col overflow-y-auto overscroll-contain rounded-2xl p-2";
const stop = (e: KeyboardEvent) => { e.preventDefault(); e.stopPropagation(); e.nativeEvent.stopPropagation(); };

export function CascadeMenu({ items, "aria-label": ariaLabel, onClose, submenuAlign = "start", className, defaultOpenId = null }: CascadeMenuProps) {
  const [openId, setOpenId] = useState<string | null>(defaultOpenId);
  const [submenuTop, setSubmenuTop] = useState(0);
  const [focusLeaf, setFocusLeaf] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const subRef = useRef<HTMLDivElement>(null);
  const triggers = useRef(new Map<string, HTMLButtonElement>());

  const intent = useMemo(() => createSubmenuIntent({
    getSubmenuRect: () => subRef.current?.getBoundingClientRect() ?? null,
    side: (r) => (rootRef.current && r.bottom <= rootRef.current.getBoundingClientRect().top ? "top" : "right"),
    onChange: setOpenId,
  }), []);

  useEffect(() => { if (defaultOpenId) intent.openNow(defaultOpenId); return () => intent.dispose(); }, [intent, defaultOpenId]);
  const openItem = items.find((i) => i.id === openId && i.children);
  useEffect(() => { if (openId && !openItem) intent.close(); }, [openId, openItem, intent]);

  const syncTop = (id: string | null) => {
    if (!id) return;
    const t = triggers.current.get(id);
    let top = t ? t.offsetTop - (rootRef.current?.scrollTop ?? 0) - 8 : 0;
    const rr = rootRef.current?.getBoundingClientRect(), subH = subRef.current?.offsetHeight ?? 0;
    if (rr && rr.height > 0 && subH > 0) top = Math.min(top, window.innerHeight - rr.top - subH - 8);
    setSubmenuTop(top);
  };

  useEffect(() => { syncTop(openId); }, [openId]);
  useEffect(() => {
    if (!focusLeaf || !openId) return;
    subRef.current?.querySelector<HTMLElement>('[role^="menuitem"]:not([disabled])')?.focus();
    setFocusLeaf(false);
  }, [focusLeaf, openId]);

  const onKey = (e: KeyboardEvent<HTMLButtonElement>, isLeaf: boolean, item?: CascadeItem) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const box = isLeaf ? subRef.current : rootRef.current;
      const nodes = box ? Array.from(box.querySelectorAll<HTMLElement>(':scope > [role^="menuitem"]:not([disabled])')) : [];
      if (nodes.length) nodes[(nodes.indexOf(e.currentTarget) + (e.key === "ArrowDown" ? 1 : -1) + nodes.length) % nodes.length]?.focus();
    } else if (!isLeaf && item?.children && (e.key === "ArrowRight" || e.key === "Enter" || e.key === " ")) {
      e.preventDefault(); intent.openNow(item.id); setFocusLeaf(true);
    } else if (e.key === "ArrowLeft" || e.key === "Escape") {
      if (isLeaf) { stop(e); const p = openId ? triggers.current.get(openId) : null; intent.close(); p?.focus(); }
      else if (openId) { stop(e); intent.close(); }
      else if (e.key === "Escape") { stop(e); onClose?.(); }
    }
  };

  return (
    <div className={cn("relative flex max-h-[60dvh] flex-col-reverse gap-2", className)} onPointerLeave={() => intent.leaveMenu()}>
      <div ref={rootRef} role="menu" aria-label={ariaLabel} onScroll={() => { if (openId && submenuAlign === "start") syncTop(openId); }} className={cn(MENU, "relative")}>
        {items.map((item) => {
          const exp = item.id === openId && Boolean(item.children);
          return (
            <button
              key={item.id} ref={(n) => { if (n) triggers.current.set(item.id, n); else triggers.current.delete(item.id); }}
              type="button" role="menuitem" disabled={item.disabled} title={item.title} aria-label={item.ariaLabel}
              aria-haspopup={item.children ? "menu" : undefined} aria-expanded={item.children ? exp : undefined} data-active={exp || undefined}
              onPointerMove={(e) => intent.pointerMove(item.children ? item.id : null, { x: e.clientX, y: e.clientY })}
              onClick={() => (item.children ? (exp ? intent.close() : intent.openNow(item.id)) : item.onSelect?.())}
              onKeyDown={(e) => onKey(e, false, item)} className={cn(ROW, exp && "bg-fill")}
            >
              {item.icon && <span className="flex shrink-0 text-muted-foreground">{item.icon}</span>}
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {item.hint && <span className="max-w-[45%] shrink-0 truncate text-muted-foreground">{item.hint}</span>}
              {item.children && <ChevronRight className="-rotate-90 text-muted-foreground @min-[552px]/model-menu:rotate-0" />}
            </button>
          );
        })}
      </div>

      {openItem?.children && (
        <div
          ref={subRef} role="menu" aria-label={openItem.submenuLabel ?? (typeof openItem.label === "string" ? openItem.label : undefined)}
          onPointerEnter={() => intent.enterSubmenu()} onPointerMove={() => intent.enterSubmenu()}
          style={submenuAlign === "start" ? { top: submenuTop } : undefined}
          className={cn(MENU, "animate-popover-in z-10 max-h-[60dvh] @min-[552px]/model-menu:absolute @min-[552px]/model-menu:left-full @min-[552px]/model-menu:ml-2 @min-[552px]/model-menu:w-64", submenuAlign === "end" && "bottom-0")}
        >
          {openItem.children.map((leaf) => (
            <button
              key={leaf.id} type="button" role={openItem.childRole ?? "menuitem"}
              aria-checked={openItem.childRole === "menuitemradio" ? Boolean(leaf.checked) : undefined}
              aria-label={leaf.ariaLabel} title={leaf.title} disabled={leaf.disabled}
              onClick={leaf.onSelect} onKeyDown={(e) => onKey(e, true)} className={ROW}
            >
              <span className="min-w-0 flex-1 truncate">{leaf.label}</span>
              {leaf.checked && <Check className="text-primary" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
