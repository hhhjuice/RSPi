import type { FileHandle } from "node:fs/promises";
import { parentPort } from "node:worker_threads";
import { renderRasterView, type ViewOptions } from "@rspi/geo/view";

interface Job { id: number; file: FileHandle; options: ViewOptions }

parentPort!.on("message", async ({ id, file, options }: Job) => {
  try {
    const { png, metadata } = await renderRasterView(file, options);
    const s = await file.stat({ bigint: true });
    const bytes = Uint8Array.from(png);
    parentPort!.postMessage({ id, bytes, metadata, stamp: `${s.size}/${s.mtimeNs}/${s.ctimeNs}` }, [bytes.buffer]);
  } catch (error) {
    parentPort!.postMessage({ id, error: error instanceof Error ? error.message : "GeoTIFF 无法渲染" });
  } finally {
    await file.close();
  }
});
