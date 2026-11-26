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
    // when its signal is aborted. Pair it with transient status frames on either side.
    async function track<T>(options: ExtensionUIDialogOptions | undefined, dialog: () => Promise<T>): Promise<T> {
      if (!options?.signal || options.signal.aborted) return dialog();
      const key = randomUUID();
      ui.setStatus(dialogOpening, key);
      try {
        return await dialog();
      } finally {
        ui.setStatus(dialogFinished, key);
      }
    }

    const { select, confirm, input } = ui;
    ui.select = (title, choices, options) => track(options, () => select(title, choices, options));
    ui.confirm = (title, message, options) => track(options, () => confirm(title, message, options));
    ui.input = (title, placeholder, options) => track(options, () => input(title, placeholder, options));
  });
}
