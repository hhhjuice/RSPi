import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionUIDialogOptions, ExtensionUIContext } from "@earendil-works/pi-coding-agent";

export const dialogOpening = "rspi-dialog-opening";
export const dialogFinished = "rspi-dialog-finished";

export default function dialogLifecycle(pi: ExtensionAPI) {
  const wrapped = new WeakSet<ExtensionUIContext>();
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "rpc" || wrapped.has(ctx.ui)) return;
    const ui = ctx.ui;
    wrapped.add(ui);

    async function track<T>(method: string, options: ExtensionUIDialogOptions | undefined, dialog: () => Promise<T>): Promise<T> {
      if (options?.signal?.aborted) return dialog();
      const key = `${method}:${randomUUID()}`;
      ui.setStatus(dialogOpening, key);
      try { return await dialog(); } finally { ui.setStatus(dialogFinished, key); }
    }

    function raceEditor(raw: Promise<string | undefined>, options?: ExtensionUIDialogOptions): Promise<string | undefined> {
      const signals: AbortSignal[] = [];
      if (options?.signal) signals.push(options.signal);
      if (options?.timeout !== undefined && Number.isFinite(options.timeout)) {
        signals.push(AbortSignal.timeout(Math.max(0, options.timeout)));
      }
      if (!signals.length) return raw;
      const combined = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
      return new Promise<string | undefined>((resolve, reject) => {
        const onAbort = () => resolve(undefined);
        if (combined.aborted) return onAbort();
        combined.addEventListener("abort", onAbort, { once: true });
        raw.then(
          (v) => { combined.removeEventListener("abort", onAbort); resolve(v); },
          (e) => { combined.removeEventListener("abort", onAbort); reject(e); },
        );
      });
    }

    const { select, confirm, input, editor } = ui;
    ui.select = (t, c, o) => track("select", o, () => select(t, c, o));
    ui.confirm = (t, m, o) => track("confirm", o, () => confirm(t, m, o));
    ui.input = (t, p, o) => track("input", o, () => input(t, p, o));
    ui.editor = ((t: string, p?: string, o?: ExtensionUIDialogOptions) =>
      o?.signal?.aborted ? Promise.resolve(undefined) : track("editor", o, () => raceEditor(editor(t, p), o))) as ExtensionUIContext["editor"];
  });
}
