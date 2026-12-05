import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionUIDialogOptions, ExtensionUIContext } from "@earendil-works/pi-coding-agent";

export const dialogOpening = "rspi-dialog-opening";
export const dialogFinished = "rspi-dialog-finished";

export default function dialogLifecycle(pi: ExtensionAPI) {
  const wrapped = new WeakSet<ExtensionUIContext>();
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "rpc") return;
    const ui = ctx.ui;
    if (wrapped.has(ui)) return;
    wrapped.add(ui);

    // Pi 1.6.1 emits the native request synchronously, then silently resolves it
    // when its signal is aborted (except editor, which ignores options). Pair every
    // dialog call with transient status frames and race editor options locally.
    async function track<T>(options: ExtensionUIDialogOptions | undefined, dialog: () => Promise<T>): Promise<T> {
      if (options?.signal?.aborted) return dialog();
      const key = randomUUID();
      ui.setStatus(dialogOpening, key);
      try {
        return await dialog();
      } finally {
        ui.setStatus(dialogFinished, key);
      }
    }

    function raceEditorOptions(
      raw: Promise<string | undefined>,
      options: ExtensionUIDialogOptions | undefined,
    ): Promise<string | undefined> {
      const signal = options?.signal;
      const timeout =
        options?.timeout !== undefined && Number.isFinite(options.timeout)
          ? Math.max(0, options.timeout)
          : undefined;
      if (!signal && timeout === undefined) return raw;
      return new Promise<string | undefined>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = () => {
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
          cleanup();
          resolve(undefined);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        if (timeout !== undefined) {
          timer = setTimeout(() => {
            cleanup();
            resolve(undefined);
          }, timeout);
        }
        raw.then(
          (value) => {
            cleanup();
            resolve(value);
          },
          (error) => {
            cleanup();
            reject(error);
          },
        );
      });
    }

    const { select, confirm, input, editor } = ui;
    ui.select = (title, choices, options) => track(options, () => select(title, choices, options));
    ui.confirm = (title, message, options) => track(options, () => confirm(title, message, options));
    ui.input = (title, placeholder, options) => track(options, () => input(title, placeholder, options));
    ui.editor = ((title: string, prefill?: string, options?: ExtensionUIDialogOptions) => {
      if (options?.signal?.aborted) return Promise.resolve(undefined);
      return track(options, () => raceEditorOptions(editor(title, prefill), options));
    }) as ExtensionUIContext["editor"];
  });
}
