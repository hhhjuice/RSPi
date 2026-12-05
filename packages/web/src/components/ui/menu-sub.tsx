import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Check, ChevronRight } from "@/components/icons";
import { cn } from "@/lib/utils";

/* ------------------------------------------------------------------------------------------------
 * 多级菜单意图控制（DESIGN.md §4）：开启延时 + 关闭延时 + 安全三角区。
 * 鼠标从父项 A 移向子菜单 B 时，以「上一次鼠标坐标」与 B 靠近父菜单的边的两个端点构成三角形；
 * 当前坐标落在三角形内即视为正在前往 B：保持 B 打开，暂缓切换到途经的其他菜单项。
 * ---------------------------------------------------------------------------------------------- */

export interface Point {
  x: number;
  y: number;
}

export interface RectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export function isPointInTriangle(p: Point, a: Point, b: Point, c: Point): boolean {
  const sign = (p1: Point, p2: Point, p3: Point) =>
    (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
  const d1 = sign(p, a, b);
  const d2 = sign(p, b, c);
  const d3 = sign(p, c, a);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

type SubmenuSide = "right" | "left" | "top";

export interface SubmenuIntentOptions {
  openDelay?: number;
  closeDelay?: number;
  /** 子菜单相对父菜单的展开方向。 */
  side?: SubmenuSide | ((rect: RectLike) => SubmenuSide);
  getSubmenuRect: () => RectLike | null;
  onChange: (openId: string | null) => void;
}

export interface SubmenuIntent {
  readonly openId: string | null;
  /** 指针在父菜单内移动；itemId 为当前悬停的带子菜单项，悬停普通项时传 null。 */
  pointerMove: (itemId: string | null, point: Point) => void;
  /** 指针进入子菜单。 */
  enterSubmenu: () => void;
  /** 指针离开整个级联菜单区域。 */
  leaveMenu: () => void;
  /** 点击或键盘立即打开。 */
  openNow: (itemId: string) => void;
  close: () => void;
  dispose: () => void;
}

export const SUBMENU_OPEN_DELAY = 120;
export const SUBMENU_CLOSE_DELAY = 240;

export function createSubmenuIntent({
  openDelay = SUBMENU_OPEN_DELAY,
  closeDelay = SUBMENU_CLOSE_DELAY,
  side = "right",
  getSubmenuRect,
  onChange,
}: SubmenuIntentOptions): SubmenuIntent {
  let openId: string | null = null;
  let pendingId: string | null = null;
  let last: Point | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const set = (id: string | null) => {
    if (openId === id) return;
    openId = id;
    onChange(id);
  };
  const schedule = (ms: number, fn: () => void) => {
    clear();
    timer = setTimeout(() => {
      timer = undefined;
      fn();
    }, ms);
  };
  const movingTowardSubmenu = (p: Point): boolean => {
    if (!openId || !last) return false;
    const rect = getSubmenuRect();
    if (!rect) return false;
    const submenuSide = typeof side === "function" ? side(rect) : side;
    if (submenuSide === "top") {
      return isPointInTriangle(
        p,
        last,
        { x: rect.left, y: rect.bottom },
        { x: rect.right, y: rect.bottom },
      );
    }
    const edgeX = submenuSide === "right" ? rect.left : rect.right;
    return isPointInTriangle(p, last, { x: edgeX, y: rect.top }, { x: edgeX, y: rect.bottom });
  };

  return {
    get openId() {
      return openId;
    },
    pointerMove(itemId, point) {
      const toward = movingTowardSubmenu(point);
      last = point;
      if (itemId !== null && itemId === openId) {
        pendingId = openId;
        clear();
        return;
      }
      if (pendingId === itemId && timer !== undefined && !toward) return;
      pendingId = itemId;
      // 在安全三角内：保持当前子菜单，等指针停下（关闭延时）后再结算。
      schedule(toward ? closeDelay : openId ? openDelay : itemId ? openDelay : closeDelay, () =>
        set(pendingId),
      );
    },
    enterSubmenu() {
      clear();
      pendingId = openId;
    },
    leaveMenu() {
      last = null;
      pendingId = null;
      schedule(closeDelay, () => set(null));
    },
    openNow(itemId) {
      clear();
      pendingId = itemId;
      set(itemId);
    },
    close() {
      clear();
      pendingId = null;
      set(null);
    },
    dispose() {
      clear();
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * CascadeMenu：两级菜单组件
 * ---------------------------------------------------------------------------------------------- */

export interface CascadeLeaf {
  id: string;
  label: ReactNode;
  checked?: boolean;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
  onSelect: () => void;
}

export interface CascadeItem {
  id: string;
  label: ReactNode;
  icon?: ReactNode;
  /** 行尾灰色提示（如当前选中值）。 */
  hint?: ReactNode;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
  /** 无子菜单时的点击行为。 */
  onSelect?: () => void;
  children?: CascadeLeaf[];
  childRole?: "menuitem" | "menuitemradio";
  submenuLabel?: string;
}

export interface CascadeMenuProps {
  items: CascadeItem[];
  "aria-label": string;
  onClose?: () => void;
  /** 子菜单与父菜单的纵向对齐方式：start 与触发项顶部对齐，end 与父菜单底部对齐（适合向上弹出）。 */
  submenuAlign?: "start" | "end";
  className?: string;
  /** 初始打开的子菜单。 */
  defaultOpenId?: string | null;
}

export function CascadeMenu({
  items,
  "aria-label": ariaLabel,
  onClose,
  submenuAlign = "start",
  className,
  defaultOpenId = null,
}: CascadeMenuProps) {
  const [openId, setOpenId] = useState<string | null>(defaultOpenId);
  const [submenuTop, setSubmenuTop] = useState(0);
  const [focusLeaf, setFocusLeaf] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const subRef = useRef<HTMLDivElement>(null);
  const triggerRefs = useRef(new Map<string, HTMLButtonElement>());

  const intent = useMemo(
    () =>
      createSubmenuIntent({
        getSubmenuRect: () => subRef.current?.getBoundingClientRect() ?? null,
        side: (rect) => {
          const root = rootRef.current;
          return root && rect.bottom <= root.getBoundingClientRect().top ? "top" : "right";
        },
        onChange: setOpenId,
      }),
    [],
  );

  useEffect(() => {
    if (defaultOpenId) intent.openNow(defaultOpenId);
    return () => intent.dispose();
  }, [intent, defaultOpenId]);

  const syncSubmenuTop = (id: string | null) => {
    if (!id) return;
    const trigger = triggerRefs.current.get(id);
    const scrollTop = rootRef.current?.scrollTop ?? 0;
    setSubmenuTop(trigger ? trigger.offsetTop - scrollTop - 8 : 0);
  };

  useEffect(() => {
    syncSubmenuTop(openId);
  }, [openId]);

  useEffect(() => {
    if (!focusLeaf || !openId) return;
    const first = subRef.current?.querySelector<HTMLElement>('[role^="menuitem"]:not([disabled])');
    first?.focus();
    setFocusLeaf(false);
  }, [focusLeaf, openId]);

  const openItem = items.find((item) => item.id === openId && item.children);

  const focusSibling = (container: HTMLElement | null, current: HTMLElement, delta: number) => {
    if (!container) return;
    const nodes = Array.from(
      container.querySelectorAll<HTMLElement>(':scope > [role^="menuitem"]:not([disabled])'),
    );
    const index = nodes.indexOf(current);
    const next = nodes[(index + delta + nodes.length) % nodes.length];
    next?.focus();
  };

  const handleRootKey = (event: ReactKeyboardEvent<HTMLButtonElement>, item: CascadeItem) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      focusSibling(rootRef.current, event.currentTarget, event.key === "ArrowDown" ? 1 : -1);
    } else if (item.children && (event.key === "ArrowRight" || event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      intent.openNow(item.id);
      setFocusLeaf(true);
    } else if (event.key === "ArrowLeft" || event.key === "Escape") {
      if (openId) {
        event.preventDefault();
        event.stopPropagation();
        event.nativeEvent.stopPropagation();
        intent.close();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.nativeEvent.stopPropagation();
        onClose?.();
      }
    }
  };

  const handleLeafKey = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      focusSibling(subRef.current, event.currentTarget, event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "ArrowLeft" || event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
      const parent = openId ? triggerRefs.current.get(openId) : null;
      intent.close();
      parent?.focus();
    }
  };

  return (
    <div
      className={cn("relative flex max-h-[60dvh] flex-col-reverse gap-2", className)}
      onPointerLeave={() => intent.leaveMenu()}
    >
      <div
        ref={rootRef}
        role="menu"
        aria-label={ariaLabel}
        data-glass=""
        onScroll={() => {
          if (openId && submenuAlign === "start") syncSubmenuTop(openId);
        }}
        className="glass-strong relative flex min-h-0 w-full flex-col overflow-y-auto overscroll-contain rounded-2xl p-2"
      >
        {items.map((item) => {
          const expanded = item.id === openId && Boolean(item.children);
          return (
            <button
              key={item.id}
              ref={(node) => {
                if (node) triggerRefs.current.set(item.id, node);
                else triggerRefs.current.delete(item.id);
              }}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              title={item.title}
              aria-label={item.ariaLabel}
              aria-haspopup={item.children ? "menu" : undefined}
              aria-expanded={item.children ? expanded : undefined}
              data-active={expanded || undefined}
              onPointerMove={(event) =>
                intent.pointerMove(item.children ? item.id : null, {
                  x: event.clientX,
                  y: event.clientY,
                })
              }
              onClick={() => {
                if (item.children) {
                  if (expanded) intent.close();
                  else intent.openNow(item.id);
                } else {
                  item.onSelect?.();
                }
              }}
              onKeyDown={(event) => handleRootKey(event, item)}
              className={cn(
                "flex h-10 w-full shrink-0 items-center gap-2 rounded-xl px-2 text-left text-sm text-foreground transition-colors hover:bg-fill focus-visible:bg-fill focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer",
                expanded && "bg-fill",
              )}
            >
              {item.icon && <span className="flex shrink-0 text-muted-foreground">{item.icon}</span>}
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {item.hint && (
                <span className="max-w-[45%] shrink-0 truncate text-muted-foreground">{item.hint}</span>
              )}
              {item.children && (
                <ChevronRight className="-rotate-90 text-muted-foreground @min-[552px]/model-menu:rotate-0" />
              )}
            </button>
          );
        })}
      </div>

      {openItem?.children && (
        <div
          ref={subRef}
          role="menu"
          aria-label={openItem.submenuLabel ?? (typeof openItem.label === "string" ? openItem.label : undefined)}
          data-glass=""
          onPointerEnter={() => intent.enterSubmenu()}
          onPointerMove={() => intent.enterSubmenu()}
          style={submenuAlign === "start" ? { top: submenuTop } : undefined}
          className={cn(
            "glass-strong animate-popover-in z-10 flex min-h-0 max-h-[60dvh] w-full flex-col overflow-y-auto overscroll-contain rounded-2xl p-2 @min-[552px]/model-menu:absolute @min-[552px]/model-menu:left-full @min-[552px]/model-menu:ml-2 @min-[552px]/model-menu:w-64",
            submenuAlign === "end" && "bottom-0",
          )}
        >
          {openItem.children.map((leaf) => (
            <button
              key={leaf.id}
              type="button"
              role={openItem.childRole ?? "menuitem"}
              aria-checked={openItem.childRole === "menuitemradio" ? Boolean(leaf.checked) : undefined}
              aria-label={leaf.ariaLabel}
              title={leaf.title}
              disabled={leaf.disabled}
              onClick={() => {
                leaf.onSelect();
              }}
              onKeyDown={handleLeafKey}
              className="flex h-10 w-full shrink-0 items-center gap-2 rounded-xl px-2 text-left text-sm text-foreground transition-colors hover:bg-fill focus-visible:bg-fill focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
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
