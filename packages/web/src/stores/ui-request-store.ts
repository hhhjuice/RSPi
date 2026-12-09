import type { InteractiveUiRequest, WireUiRequest } from "@rspi/protocol";
import { create } from "zustand";

export interface UiNotification { id: string; message: string; level: "info" | "warning" | "error"; createdAt: number; }
export interface UiWidgetState { lines: string[]; placement?: "aboveEditor" | "belowEditor"; }

export interface UiRequestStoreState {
  pendingDialogs: InteractiveUiRequest[];
  activeModalId: string | null;
  submittingIds: Record<string, boolean>;
  draftValues: Record<string, string>;
  notifications: UiNotification[];
  statuses: Record<string, string>;
  widgets: Record<string, UiWidgetState>;
  windowTitle: string | null;
  editorPrefill: { seq: number; text: string } | null;
  receiveRequest(request: WireUiRequest): void;
  resolveRequest(id: string): void;
  dismissModal(): void;
  openModal(id: string): void;
  setSubmitting(id: string, value: boolean): void;
  setDraftValue(id: string, value: string): void;
  clearSubmitting(id?: string): void;
  clearPendingDialogs(): void;
  reconcilePendingDialogs(keepIds: ReadonlySet<string>): void;
  pushNotification(message: string, level?: UiNotification["level"]): void;
  dismissNotification(id: string): void;
  consumeEditorPrefill(): void;
  resetSessionState(): void;
}

export const isInteractiveUiRequest = (r: WireUiRequest): r is InteractiveUiRequest =>
  r.method === "confirm" || r.method === "select" || r.method === "input" || r.method === "editor";

const PLAN_EXEC = /^(?:执行|approve|execute|proceed|run|confirm)/i;
const PLAN_ALT = /^(?:修改|调整|取消|revise|modify|edit|cancel|reject)/i;

export function isPlanConfirmation(r: InteractiveUiRequest, knownTaskIds?: Iterable<string>): boolean {
  if (r.method !== "select") return false;
  if (knownTaskIds) for (const id of knownTaskIds) if (id && r.title.includes(id)) return true;
  const hasExec = r.options.some((o) => PLAN_EXEC.test(o.trim()));
  return (hasExec && r.options.some((o) => PLAN_ALT.test(o.trim()))) || (/(?:计划|方案|plan)/i.test(r.title) && hasExec);
}

const omitKey = <T,>(obj: Record<string, T>, key: string) => { const next = { ...obj }; delete next[key]; return next; };
const pickKeys = <T,>(obj: Record<string, T>, keep: ReadonlySet<string>) =>
  Object.fromEntries(Object.entries(obj).filter(([k]) => keep.has(k)));

let notifySeq = 1, prefillSeq = 1;

export const useUiRequestStore = create<UiRequestStoreState>((set) => ({
  pendingDialogs: [], activeModalId: null, submittingIds: {}, draftValues: {},
  notifications: [], statuses: {}, widgets: {}, windowTitle: null, editorPrefill: null,

  receiveRequest(req) {
    if (isInteractiveUiRequest(req)) {
      set((s) => ({
        pendingDialogs: s.pendingDialogs.some((x) => x.id === req.id)
          ? s.pendingDialogs.map((x) => (x.id === req.id ? req : x))
          : [...s.pendingDialogs, req],
        submittingIds: omitKey(s.submittingIds, req.id),
      }));
      return;
    }
    if (req.method === "notify") {
      set((s) => ({ notifications: [...s.notifications.slice(-19), { id: req.id || `notify-${notifySeq++}`, message: req.message, level: req.notifyType ?? "info", createdAt: Date.now() }] }));
    } else if (req.method === "setStatus") {
      set((s) => ({ statuses: !req.statusText ? omitKey(s.statuses, req.statusKey) : { ...s.statuses, [req.statusKey]: req.statusText } }));
    } else if (req.method === "setWidget") {
      set((s) => ({ widgets: !req.widgetLines?.length ? omitKey(s.widgets, req.widgetKey) : { ...s.widgets, [req.widgetKey]: { lines: [...req.widgetLines], placement: req.widgetPlacement } } }));
    } else if (req.method === "setTitle") set({ windowTitle: req.title });
    else if (req.method === "set_editor_text") set({ editorPrefill: { seq: prefillSeq++, text: req.text } });
  },

  resolveRequest: (id) => set((s) => {
    const pendingDialogs = s.pendingDialogs.filter((x) => x.id !== id);
    return {
      pendingDialogs, submittingIds: omitKey(s.submittingIds, id), draftValues: omitKey(s.draftValues, id),
      activeModalId: s.activeModalId === id ? (pendingDialogs.at(-1)?.id ?? null) : s.activeModalId,
    };
  }),
  dismissModal: () => set({ activeModalId: null }),
  openModal: (id) => set((s) => ({ activeModalId: s.pendingDialogs.some((x) => x.id === id) ? id : s.activeModalId })),
  setSubmitting: (id, v) => set((s) => ({ submittingIds: v ? { ...s.submittingIds, [id]: true } : omitKey(s.submittingIds, id) })),
  setDraftValue: (id, v) => set((s) => (s.pendingDialogs.some((x) => x.id === id) ? { draftValues: { ...s.draftValues, [id]: v } } : s)),
  clearSubmitting: (id) => set((s) => id === undefined
    ? (Object.keys(s.submittingIds).length ? { submittingIds: {} } : s)
    : (s.submittingIds[id] ? { submittingIds: omitKey(s.submittingIds, id) } : s)),
  clearPendingDialogs: () => set({ pendingDialogs: [], activeModalId: null, submittingIds: {}, draftValues: {} }),
  reconcilePendingDialogs: (keep) => set((s) => {
    const pendingDialogs = s.pendingDialogs.filter((x) => keep.has(x.id));
    if (pendingDialogs.length === s.pendingDialogs.length) return s;
    return {
      pendingDialogs, submittingIds: pickKeys(s.submittingIds, keep), draftValues: pickKeys(s.draftValues, keep),
      activeModalId: s.activeModalId && !keep.has(s.activeModalId) ? (pendingDialogs.at(-1)?.id ?? null) : s.activeModalId,
    };
  }),
  pushNotification: (message, level = "info") => set((s) => ({
    notifications: [...s.notifications.slice(-19), { id: `local-${notifySeq++}`, message, level, createdAt: Date.now() }],
  })),
  dismissNotification: (id) => set((s) => ({ notifications: s.notifications.filter((x) => x.id !== id) })),
  consumeEditorPrefill: () => set({ editorPrefill: null }),
  resetSessionState: () => set({
    pendingDialogs: [], activeModalId: null, submittingIds: {}, draftValues: {},
    notifications: [], statuses: {}, widgets: {}, windowTitle: null, editorPrefill: null,
  }),
}));
