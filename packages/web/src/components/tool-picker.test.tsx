import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test, vi } from "vitest";
import type { ToolCatalogEntry } from "@/protocol/rest";
import { ToolMultiPicker, ToolPicker } from "./tool-picker.js";

const SAMPLE_CATALOG: ToolCatalogEntry[] = [
  { id: "read", label: "读取文件", group: "builtin" },
  { id: "read_dir", label: "列目录", group: "builtin" },
  { id: "geo_view", label: "生成视图", group: "geo" },
  { id: "mcp__*", label: "所有连接器工具", group: "pattern" },
  { id: "mcp__ers__flood", label: "洪水提取", group: "mcp", server: "ers" },
];

describe("ToolPicker", () => {
  test("输入与候选项前缀匹配的自定义模式时，按 Enter 选中自定义模式而非被候选首项覆盖", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    const { rerender } = render(
      <ToolPicker
        ariaLabel="前缀工具"
        value=""
        onChange={onChange}
        items={[
          { id: "read_file", label: "读取文件", group: "builtin" },
          { id: "read_dir", label: "列目录", group: "builtin" },
        ]}
      />,
    );

    const input = screen.getByRole("textbox", { name: "前缀工具" });
    await user.click(input);
    rerender(
      <ToolPicker
        ariaLabel="前缀工具"
        value="read"
        onChange={onChange}
        items={[
          { id: "read_file", label: "读取文件", group: "builtin" },
          { id: "read_dir", label: "列目录", group: "builtin" },
        ]}
      />,
    );

    const listbox = screen.getByRole("listbox", { name: "前缀工具候选列表" });
    expect(within(listbox).getByText("read")).toBeInTheDocument();
    expect(within(listbox).getByText("自定义模式")).toBeInTheDocument();
    expect(within(listbox).getByText("read_file")).toBeInTheDocument();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith("read");
    expect(screen.queryByRole("listbox", { name: "前缀工具候选列表" })).not.toBeInTheDocument();
  });

  test("支持 ArrowDown/ArrowUp 在自定义项与分组候选项之间循环并 Escape 关闭", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    render(
      <ToolPicker
        ariaLabel="导航工具"
        value="custom*"
        onChange={onChange}
        items={[
          { id: "read_file", label: "读取文件", group: "builtin" },
          { id: "geo_view", label: "生成视图", group: "geo" },
        ]}
      />,
    );

    const input = screen.getByRole("textbox", { name: "导航工具" });
    await user.click(input);

    // 初始索引 0 为 custom*，ArrowDown 一次移动到 read_file，再一次到 geo_view，再一次回绕到 custom*
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith("read_file");

    await user.click(screen.getByRole("button", { name: "选择导航工具" }));
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith("geo_view");

    await user.click(screen.getByRole("button", { name: "选择导航工具" }));
    expect(screen.getByRole("listbox", { name: "导航工具候选列表" })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "导航工具候选列表" })).not.toBeInTheDocument();
  });

  test("禁用态同时禁用输入框与下拉触发按钮", () => {
    render(<ToolPicker ariaLabel="禁用工具" value="read" onChange={vi.fn()} items={SAMPLE_CATALOG} disabled />);
    expect(screen.getByRole("textbox", { name: "禁用工具" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "选择禁用工具" })).toBeDisabled();
  });
});

describe("ToolMultiPicker", () => {
  test("支持搜索过滤、回车新增去重自定义通配与移除徽章", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    render(
      <ToolMultiPicker
        ariaLabel="可用工具"
        value={["read"]}
        onChange={onChange}
        items={SAMPLE_CATALOG}
      />,
    );

    expect(screen.getByLabelText("移除工具 read")).toBeInTheDocument();

    const input = screen.getByRole("textbox", { name: "可用工具" });
    await user.type(input, "mcp__ers__*{Enter}");
    expect(onChange).toHaveBeenLastCalledWith(["read", "mcp__ers__*"]);

    // 重复输入已存在的工具时不重复追加
    await user.type(input, "read{Enter}");
    expect(onChange).toHaveBeenCalledTimes(1);

    await user.click(screen.getByLabelText("移除工具 read"));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });
});
