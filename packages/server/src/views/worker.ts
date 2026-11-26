import type { FileHandle } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";
import { renderRasterView, type ViewOptions } from "@rspi/geo/view";

const { file, options } = workerData as { file: FileHandle; options: ViewOptions };
try {
  const { png, metadata } = await renderRasterView(file, options);
  const stamp = await file.stat({ bigint: true });
  const bytes = Uint8Array.from(png);
  parentPort!.postMessage({ bytes, metadata, stamp: [stamp.size, stamp.mtimeNs, stamp.ctimeNs].join("/") }, [bytes.buffer]);
} catch (error) {
  parentPort!.postMessage({ error: error instanceof Error ? error.message : "GeoTIFF 无法渲染" });
} finally {
  await file.close();
}
