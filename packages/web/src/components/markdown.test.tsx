import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MarkdownView } from "./markdown.js";

describe("MarkdownView", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("拦截危险协议、反斜杠与控制字符链接，保留 http/https 安全链接", () => {
    const md = [
      "[safe](https://example.com/docs)",
      "[plain](http://localhost:8765)",
      "[xss](javascript:alert(1))",
      "[vbs](vbscript:msgbox)",
      "[data](data:text/html,<script>alert(1)</script>)",
      "[file](file:///etc/passwd)",
      "[backslash](https://example.com/a\\\\b)",
      "[ctrl](https://example.com/a\u0007b)",
    ].join("\n\n");

    render(<MarkdownView text={md} />);

    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute("href", "https://example.com/docs");
    expect(links[0]).toHaveAttribute("rel", "noreferrer");
    expect(links[1]).toHaveAttribute("href", "http://localhost:8765");

    for (const label of ["xss", "vbs", "data", "file", "backslash"]) {
      const node = screen.getByText(label);
      expect(node.closest("a")).toBeNull();
    }
    expect(screen.getByText(/\[ctrl\]/)).toBeInTheDocument();
  });

  test("转义原始 HTML 标签防止 XSS 注入", () => {
    const { container } = render(
      <MarkdownView text={'安全文本\n\n<script>window.__xss=1</script>\n<img src="x" onerror="alert(1)" />'} />,
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("<script>window.__xss=1</script>");
  });

  test("CodeBlock 支持复制、1500ms 复位及剪贴板拒绝安全回退", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    render(<MarkdownView text={"```python\nprint('ndvi')\n```"} />);

    const copyBtn = screen.getByRole("button", { name: "复制代码" });
    expect(copyBtn).toHaveTextContent("复制");

    await act(async () => {
      fireEvent.click(copyBtn);
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("print('ndvi')");
    expect(copyBtn).toHaveTextContent("已复制");

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(copyBtn).toHaveTextContent("复制");

    // 剪贴板失败时静默降级而不抛错
    writeText.mockRejectedValueOnce(new Error("Permission denied"));
    await act(async () => {
      fireEvent.click(copyBtn);
      await Promise.resolve();
    });
    expect(copyBtn).toHaveTextContent("复制");
  });

  test("支持自定义 resolveImage、表格、带 start 的有序列表、任务复选框与引用块", () => {
    const md = [
      "![NDVI 图](outputs/ndvi.png)",
      "![被拦截](bad/img.png)",
      "",
      "| 波段 | 分辨率 |",
      "| --- | --- |",
      "| B04 | 10m |",
      "",
      "3. 第三步",
      "4. 第四步",
      "",
      "- [x] 已完成",
      "- [ ] 待处理",
      "",
      "> 行内代码 `geo_inspect` 与引用",
    ].join("\n");

    const { container } = render(
      <MarkdownView
        text={md}
        resolveImage={(src) => (src.startsWith("outputs/") ? `/api/files/p1/${src}` : undefined)}
      />,
    );

    const img = screen.getByRole("img", { name: "NDVI 图" });
    expect(img).toHaveAttribute("src", "/api/files/p1/outputs/ndvi.png");
    expect(screen.getByText("被拦截").closest("img")).toBeNull();

    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByText("B04")).toBeInTheDocument();

    const ol = container.querySelector("ol");
    expect(ol).toHaveAttribute("start", "3");

    const checkboxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]).toBeDisabled();
    expect(checkboxes[0].checked).toBe(true);
    expect(checkboxes[1]).toBeDisabled();
    expect(checkboxes[1].checked).toBe(false);

    expect(container.querySelector("blockquote")).not.toBeNull();
    expect(container.querySelector("code")).toHaveTextContent("geo_inspect");
  });
});
