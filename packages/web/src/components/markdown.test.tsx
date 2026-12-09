import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MarkdownView } from "./markdown.js";

describe("MarkdownView", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  test("拦截危险协议、反斜杠与控制字符链接，保留 http/https 安全链接并转义 HTML", () => {
    const md = [
      "[safe](https://example.com/docs)", "[plain](http://localhost:8765)",
      "[xss](javascript:alert(1))", "[vbs](vbscript:msgbox)",
      "[data](data:text/html,<script>alert(1)</script>)", "[file](file:///etc/passwd)",
      "[backslash](https://example.com/a\\\\b)", "[ctrl](https://example.com/a\u0007b)",
      '<script>window.__xss=1</script>\n<img src="x" onerror="alert(1)" />',
    ].join("\n\n");
    const { container } = render(<MarkdownView text={md} />);
    const links = screen.getAllByRole("link");
    expect(links.map((l) => l.getAttribute("href"))).toEqual(["https://example.com/docs", "http://localhost:8765"]);
    expect(links[0]).toHaveAttribute("rel", "noreferrer");
    for (const label of ["xss", "vbs", "data", "file", "backslash"]) expect(screen.getByText(label).closest("a")).toBeNull();
    expect(screen.getByText(/\[ctrl\]/)).toBeInTheDocument();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("<script>window.__xss=1</script>");
  });

  test("CodeBlock 支持复制、1500ms 复位、剪贴板失败降级与 plainCode 模式", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    const { rerender, container } = render(<MarkdownView text={"```python\nprint('ndvi')\n```"} />);
    const btn = screen.getByRole("button", { name: "复制代码" });
    await act(async () => { fireEvent.click(btn); await Promise.resolve(); });
    expect(writeText).toHaveBeenCalledWith("print('ndvi')");
    expect(btn).toHaveTextContent("已复制");

    act(() => vi.advanceTimersByTime(1500));
    expect(btn).toHaveTextContent("复制");

    writeText.mockRejectedValueOnce(new Error("denied"));
    await act(async () => { fireEvent.click(btn); await Promise.resolve(); });
    expect(btn).toHaveTextContent("复制");

    rerender(<MarkdownView as="article" plainCode text={"```python\nprint('ndvi')\n```"} />);
    expect(container.querySelector("article pre code")).toHaveTextContent("print('ndvi')");
    expect(screen.queryByRole("button", { name: "复制代码" })).toBeNull();
  });

  test("支持自定义 resolveImage、表格、带 start 的有序列表、任务复选框与引用块", () => {
    const md = [
      "![NDVI 图](outputs/ndvi.png)", "![被拦截](bad/img.png)", "",
      "| 波段 | 分辨率 |", "| --- | --- |", "| B04 | 10m |", "",
      "3. 第三步", "4. 第四步", "", "- [x] 已完成", "- [ ] 待处理", "", "> 行内代码 `geo_inspect` 与引用",
    ].join("\n");
    const { container } = render(<MarkdownView text={md} resolveImage={(s) => (s.startsWith("outputs/") ? `/api/files/p1/${s}` : undefined)} />);
    expect(screen.getByRole("img", { name: "NDVI 图" })).toHaveAttribute("src", "/api/files/p1/outputs/ndvi.png");
    expect(screen.getByText("被拦截").closest("img")).toBeNull();
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(container.querySelector("ol")).toHaveAttribute("start", "3");
    const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.map((b) => [b.disabled, b.checked])).toEqual([[true, true], [true, false]]);
    expect(container.querySelector("blockquote")).not.toBeNull();
    expect(container.querySelector("code")).toHaveTextContent("geo_inspect");
  });
});
