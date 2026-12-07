import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const piEntry = join(
  repoRoot,
  "packages/cli/node_modules/@earendil-works/pi-coding-agent/dist/index.js",
);
const piDispatcher = join(
  repoRoot,
  "packages/cli/node_modules/@earendil-works/pi-coding-agent/dist/core/http-dispatcher.js",
);

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function mimeTypeFor(imagePath) {
  const ext = extname(imagePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  return "image/jpeg";
}

function isRateLimitMessage(message) {
  return /\b429\b|1302|速率限制|rate\s*limit/i.test(String(message ?? ""));
}

async function main() {
  try {
    const raw = await readStdin();
    const req = JSON.parse(raw);
    const {
      agentDir,
      modelRef = "zai-coding-cn/glm-5.4",
      prompt,
      imagePath,
      timeoutMs = 120_000,
    } = req;

    const split = modelRef.indexOf("/");
    if (split <= 0) {
      throw new Error(`Invalid modelRef (expected provider/modelId): ${modelRef}`);
    }
    const provider = modelRef.slice(0, split);
    const modelId = modelRef.slice(split + 1);

    const { configureHttpDispatcher } = await import(pathToFileURL(piDispatcher).href);
    configureHttpDispatcher();

    const { ModelRuntime } = await import(pathToFileURL(piEntry).href);
    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      allowModelNetwork: false,
    });

    const model = runtime.getModel(provider, modelId);
    if (!model) {
      throw new Error(`Model not found in registry: ${modelRef}`);
    }

    const authSignal = AbortSignal.timeout(timeoutMs);
    const auth = await runtime.checkAuth(provider, { signal: authSignal });
    if (!auth) {
      throw new Error(`Missing or invalid auth for provider: ${provider}`);
    }

    const imageBytes = await readFile(imagePath);
    const retryDelaysMs = [10_000, 20_000, 40_000, 60_000];
    let response = null;
    let text = "";

    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        response = await runtime.completeSimple(
          model,
          {
            messages: [
              {
                role: "user",
                timestamp: Date.now(),
                content: [
                  { type: "text", text: prompt },
                  {
                    type: "image",
                    mimeType: mimeTypeFor(imagePath),
                    data: imageBytes.toString("base64"),
                  },
                ],
              },
            ],
          },
          {
            cacheRetention: "none",
            signal,
          },
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt < retryDelaysMs.length && isRateLimitMessage(msg)) {
          await delay(retryDelaysMs[attempt]);
          continue;
        }
        throw err;
      }

      text = (response.content ?? [])
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join("\n")
        .trim();

      if (text) break;

      const errMsg = response.errorMessage ?? "";
      if (
        attempt < retryDelaysMs.length &&
        response.stopReason === "error" &&
        isRateLimitMessage(errMsg)
      ) {
        await delay(retryDelaysMs[attempt]);
        continue;
      }

      throw new Error(
        `Empty model response (stopReason=${response.stopReason ?? "unknown"}, error=${errMsg})`,
      );
    }

    process.stdout.write(
      JSON.stringify({
        ok: true,
        text,
        usage: response.usage ?? null,
        error: null,
      }) + "\n",
    );
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        text: "",
        usage: null,
        error: err instanceof Error ? err.message : String(err),
      }) + "\n",
    );
    process.exitCode = 1;
  }
}

await main();
