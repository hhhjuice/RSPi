import type { InteractiveUiRequest, WireUiRequest } from "@rspi/protocol";
import { create } from "zustand";

export interface UiNotification {
  id: string;
  message: string;
  level: "info" | "warning" | "error";
  createdAt: number;
}

export interface UiWidgetState {
  lines: string[];
  placement?: "aboveEditor" | "belowEditor";
}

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

export function isInteractiveUiRequest(request: WireUiRequest): request is InteractiveUiRequest {
  return (
    request.method === "confirm" ||
    request.method === "select" ||
    request.method === "input" ||
    request.method === "editor"
  );
}

const PLAN_EXECUTE_OPTION = /^(?:执行|approve|execute|proceed|run|confirm)/i;
const PLAN_MODIFY_OR_CANCEL_OPTION = /^(?:修改|调整|取消|revise|modify|edit|cancel|reject)/i;

export function isPlanConfirmation(
  request: InteractiveUiRequest,
  knownTaskIds?: Iterable<string>,
): boolean {
  if (request.method !== "select") return false;
  if (knownTaskIds) {
    for (const taskId of knownTaskIds) {
      if (taskId && request.title.includes(taskId)) return true;
    }
  }
  const hasExecute = request.options.some((opt) => PLAN_EXECUTE_OPTION.test(opt.trim()));
  const hasAlter = request.options.some((opt) => PLAN_MODIFY_OR_CANCEL_OPTION.test(opt.trim()));
  if (hasExecute && hasAlter) return true;
  return /(?:计划|方案|plan)/i.test(request.title) && hasExecute;
}

let notificationSeq = 1;
let prefillSeq = 1;

export const useUiRequestStore = create<UiRequestStoreState>((set) => ({
  pendingDialogs: [],
  activeModalId: null,
  submittingIds: {},
  draftValues: {},
  notifications: [],
  statuses: {},
  widgets: {},
  windowTitle: null,
  editorPrefill: null,

  receiveRequest(request) {
    if (isInteractiveUiRequest(request)) {
      set((state) => {
        const exists = state.pendingDialogs.some((item) => item.id === request.id);
        const pendingDialogs = exists
          ? state.pendingDialogs.map((item) => (item.id === request.id ? request : item))
          : [...state.pendingDialogs, request];
        const submittingIds = { ...state.submittingIds };
        delete submittingIds[request.id];
        return {
          pendingDialogs,
          submittingIds,
        };
      });
      return;
    }

    switch (request.method) {
      case "notify":
        set((state) => ({
          notifications: [
            ...state.notifications.slice(-19),
            {
              id: request.id || `notify-${notificationSeq++}`,
              message: request.message,
              level: request.notifyType ?? "info",
              createdAt: Date.now(),
            },
          ],
        }));
        break;
      case "setStatus":
        set((state) => {
          const next = { ...state.statuses };
          if (request.statusText === undefined || request.statusText === "") {
            delete next[request.statusKey];
          } else {
            next[request.statusKey] = request.statusText;
          }
          return { statuses: next };
        });
        break;
      case "setWidget":
        set((state) => {
          const next = { ...state.widgets };
          if (!request.widgetLines || request.widgetLines.length === 0) {
            delete next[request.widgetKey];
          } else {
            next[request.widgetKey] = {
              lines: [...request.widgetLines],
              placement: request.widgetPlacement,
            };
          }
          return { widgets: next };
        });
        break;
      case "setTitle":
        set({ windowTitle: request.title });
        break;
      case "set_editor_text":
        set({ editorPrefill: { seq: prefillSeq++, text: request.text } });
        break;
    }
  },

  resolveRequest(id) {
    set((state) => {
      const pendingDialogs = state.pendingDialogs.filter((item) => item.id !== id);
      const submittingIds = { ...state.submittingIds };
      delete submittingIds[id];
      const draftValues = { ...state.draftValues };
      delete draftValues[id];
      let activeModalId = state.activeModalId;
      if (activeModalId === id) {
        activeModalId = pendingDialogs.at(-1)?.id ?? null;
      }
      return { pendingDialogs, submittingIds, draftValues, activeModalId };
    });
  },

  dismissModal() {
    set({ activeModalId: null });
  },

  openModal(id) {
    set((state) => ({
      activeModalId: state.pendingDialogs.some((item) => item.id === id) ? id : state.activeModalId,
    }));
  },

  setSubmitting(id, value) {
    set((state) => {
      const next = { ...state.submittingIds };
      if (value) next[id] = true;
      else delete next[id];
      return { submittingIds: next };
    });
  },

  setDraftValue(id, value) {
    set((state) => {
      if (!state.pendingDialogs.some((item) => item.id === id)) return state;
      return { draftValues: { ...state.draftValues, [id]: value } };
    });
  },

  clearSubmitting(id) {
    set((state) => {
      if (id === undefined) {
        return Object.keys(state.submittingIds).length > 0 ? { submittingIds: {} } : state;
      }
      if (!state.submittingIds[id]) return state;
      const next = { ...state.submittingIds };
      delete next[id];
      return { submittingIds: next };
    });
  },

  clearPendingDialogs() {
    set({
      pendingDialogs: [],
      activeModalId: null,
      submittingIds: {},
      draftValues: {},
    });
  },

  reconcilePendingDialogs(keepIds) {
    set((state) => {
      const pendingDialogs = state.pendingDialogs.filter((item) => keepIds.has(item.id));
      if (pendingDialogs.length === state.pendingDialogs.length) return state;
      const submittingIds: Record<string, boolean> = {};
      for (const [id, flag] of Object.entries(state.submittingIds)) {
        if (keepIds.has(id)) submittingIds[id] = flag;
      }
      const draftValues: Record<string, string> = {};
      for (const [id, val] of Object.entries(state.draftValues)) {
        if (keepIds.has(id)) draftValues[id] = val;
      }
      let activeModalId = state.activeModalId;
      if (activeModalId && !keepIds.has(activeModalId)) {
        activeModalId = pendingDialogs.at(-1)?.id ?? null;
      }
      return { pendingDialogs, submittingIds, draftValues, activeModalId };
    });
  },

  pushNotification(message, level = "info") {
    set((state) => ({
      notifications: [
        ...state.notifications.slice(-19),
        {
          id: `local-${notificationSeq++}`,
          message,
          level,
          createdAt: Date.now(),
        },
      ],
    }));
  },

  dismissNotification(id) {
    set((state) => ({
      notifications: state.notifications.filter((item) => item.id !== id),
    }));
  },

  consumeEditorPrefill() {
    set({ editorPrefill: null });
  },

  resetSessionState() {
    set({
      pendingDialogs: [],
      activeModalId: null,
      submittingIds: {},
      draftValues: {},
      notifications: [],
      statuses: {},
      widgets: {},
      windowTitle: null,
      editorPrefill: null,
    });
  },
}));
