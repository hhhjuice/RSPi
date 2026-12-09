// @vitest-environment node
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";

const scriptPath = resolve(dirname(fileURLToPath(import.meta.url)), "../scripts/verify-css.mjs");

async function loadVerifyCss(): Promise<(css: string) => string[]> {
  const mod = (await import(pathToFileURL(scriptPath).href)) as {
    verifyCss?: (css: string) => string[];
  };
  if (typeof mod.verifyCss !== "function") {
    throw new Error("scripts/verify-css.mjs 必须导出 verifyCss(css)");
  }
  return mod.verifyCss;
}

const VALID_CSS = [
  "html{font-size:100%}body{font-size:14px}",
  "@layer components{.glass{-webkit-backdrop-filter:blur(28px);backdrop-filter:blur(28px)}.glass-strong{-webkit-backdrop-filter:blur(36px);backdrop-filter:blur(36px)}}",
  ".rspi-map-canvas .ol-zoom{-webkit-backdrop-filter:blur(20px);backdrop-filter:blur(20px)}",
].join("");

describe("scripts/verify-css.mjs", () => {
  test("包含标准 backdrop-filter blur 与 100%/16px 根字号时校验通过", async () => {
    const verifyCss = await loadVerifyCss();
    expect(verifyCss(VALID_CSS)).toEqual([]);
    expect(verifyCss(VALID_CSS.replace("font-size:100%", "font-size:16px"))).toEqual([]);
  });

  test("仅剩 -webkit-backdrop-filter 或值为 none 时校验失败", async () => {
    const verifyCss = await loadVerifyCss();
    const webkitOnly = VALID_CSS.replace(";backdrop-filter:blur(28px)", "");
    expect(verifyCss(webkitOnly)).toEqual([expect.stringContaining(".glass")]);

    const noneValue = VALID_CSS.replace(";backdrop-filter:blur(36px)", ";backdrop-filter:none");
    expect(verifyCss(noneValue)).toEqual([expect.stringContaining(".glass-strong")]);
  });

  test("后代选择器（如 .ol-zoom button）、伪元素（::before）或条件块（@media/@supports）不能替代目标无条件规则", async () => {
    const verifyCss = await loadVerifyCss();
    const descendantOnly = [
      "html{font-size:100%}",
      ".glass{background:var(--surface)}",
      ".glass::before{backdrop-filter:blur(28px)}",
      ".glass-strong{backdrop-filter:blur(36px)}",
      ".rspi-map-canvas .ol-zoom{background:var(--surface-strong)}",
      ".rspi-map-canvas .ol-zoom button{backdrop-filter:blur(20px)}",
    ].join("");
    expect(verifyCss(descendantOnly)).toEqual([
      expect.stringContaining(".glass"),
      expect.stringContaining(".ol-zoom"),
    ]);

    const conditionalOnly = [
      "html{font-size:100%}",
      "@media (min-width: 1024px){.glass{backdrop-filter:blur(28px)}}",
      ".glass-strong{backdrop-filter:blur(36px)}",
      ".rspi-map-canvas .ol-zoom{backdrop-filter:blur(20px)}",
    ].join("");
    expect(verifyCss(conditionalOnly)).toEqual([expect.stringContaining(".glass")]);
  });

  test("根字号检查拦截 html / :root / html[data-theme]，但不误伤 html 后代选择器", async () => {
    const verifyCss = await loadVerifyCss();

    // html 后代选择器设置字号不应误报
    expect(verifyCss(`${VALID_CSS}html body{font-size:14px}html .caption{font-size:13px}`)).toEqual([]);

    // html / :root / 属性限定 html 改写根字号必须拦截
    expect(verifyCss(VALID_CSS.replace("html{font-size:100%}", "html{font-size:14px}"))).toEqual([
      expect.stringContaining("14px"),
    ]);
    expect(verifyCss(`${VALID_CSS}:root{font-size:14px}`)).toEqual([expect.stringContaining("14px")]);
    expect(verifyCss(`${VALID_CSS}html[data-theme="dark"]{font-size:14px}`)).toEqual([
      expect.stringContaining("14px"),
    ]);
  });
});
