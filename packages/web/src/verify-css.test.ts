// @vitest-environment node
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";

const scriptPath = resolve(dirname(fileURLToPath(import.meta.url)), "../scripts/verify-css.mjs");
const loadVerifyCss = async (): Promise<(css: string) => string[]> => {
  const mod = (await import(pathToFileURL(scriptPath).href)) as { verifyCss?: (css: string) => string[] };
  if (typeof mod.verifyCss !== "function") throw new Error("scripts/verify-css.mjs 必须导出 verifyCss(css)");
  return mod.verifyCss;
};

const VALID_CSS = [
  "html{font-size:100%}body{font-size:14px}",
  "@layer components{.glass{-webkit-backdrop-filter:blur(28px);backdrop-filter:blur(28px)}.glass-strong{-webkit-backdrop-filter:blur(36px);backdrop-filter:blur(36px)}}",
  ".rspi-map-canvas .ol-zoom{-webkit-backdrop-filter:blur(20px);backdrop-filter:blur(20px)}",
].join("");

describe("scripts/verify-css.mjs", () => {
  test("backdrop-filter blur、选择器作用域与根字号校验", async () => {
    const verify = await loadVerifyCss();
    expect(verify(VALID_CSS)).toEqual([]);
    expect(verify(VALID_CSS.replace("font-size:100%", "font-size:16px"))).toEqual([]);
    expect(verify(`${VALID_CSS}html body{font-size:14px}html .caption{font-size:13px}`)).toEqual([]);

    expect(verify(VALID_CSS.replace(";backdrop-filter:blur(28px)", ""))).toEqual([expect.stringContaining(".glass")]);
    expect(verify(VALID_CSS.replace(";backdrop-filter:blur(36px)", ";backdrop-filter:none"))).toEqual([expect.stringContaining(".glass-strong")]);

    const descendantOnly = "html{font-size:100%}.glass{background:var(--surface)}.glass::before{backdrop-filter:blur(28px)}.glass-strong{backdrop-filter:blur(36px)}.rspi-map-canvas .ol-zoom{background:var(--surface-strong)}.rspi-map-canvas .ol-zoom button{backdrop-filter:blur(20px)}";
    expect(verify(descendantOnly)).toEqual([expect.stringContaining(".glass"), expect.stringContaining(".ol-zoom")]);

    const conditionalOnly = "html{font-size:100%}@media (min-width: 1024px){.glass{backdrop-filter:blur(28px)}}.glass-strong{backdrop-filter:blur(36px)}.rspi-map-canvas .ol-zoom{backdrop-filter:blur(20px)}";
    expect(verify(conditionalOnly)).toEqual([expect.stringContaining(".glass")]);

    expect(verify(VALID_CSS.replace("html{font-size:100%}", "html{font-size:14px}"))).toEqual([expect.stringContaining("14px")]);
    expect(verify(`${VALID_CSS}:root{font-size:14px}`)).toEqual([expect.stringContaining("14px")]);
    expect(verify(`${VALID_CSS}html[data-theme="dark"]{font-size:14px}`)).toEqual([expect.stringContaining("14px")]);
  });
});
