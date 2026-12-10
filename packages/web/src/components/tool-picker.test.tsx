import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test, vi } from "vitest";
import type { ToolCatalogEntry } from "@/protocol/rest";
import { ToolMultiPicker, ToolPicker } from "./tool-picker.js";

const CATALOG: ToolCatalogEntry[] = [
  { id: "read", label: "读取文件", group: "builtin" },
  { id: "read_dir", label: "列目录", group: "builtin" },
  { id: "geo_view", label: "生成视图", group: "geo" },
  { id: "mcp__*", label: "所有连接器工具", group: "pattern" },
  { id: "mcp__ers__flood", label: "洪水提取", group: "mcp", server: "ers" },
];

describe("ToolPicker & ToolMultiPicker", () => {
  test("前缀匹配自定义模式回车选中自定义项，支持方向键循环、Escape 阻止冒泡、失焦关闭与禁用态", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const onOuterKeyDown = vi.fn();
    const items: ToolCatalogEntry[] = [
      { id: "read_file", label: "读取文件", group: "builtin" },
      { id: "geo_view", label: "生成视图", group: "geo" },
    ];
    const onEsc = (e: React.KeyboardEvent) => { if (e.key === "Escape") onOuterKeyDown(); };
    const { rerender } = render(
      <div onKeyDown={onEsc}>
        <ToolPicker ariaLabel="工具" value="" onChange={onChange} items={items} />
        <button type="button">外部按钮</button>
      </div>,
    );
    const input = screen.getByRole("textbox", { name: "工具" });
    await user.click(input);
    rerender(
      <div onKeyDown={onEsc}>
        <ToolPicker ariaLabel="工具" value="read" onChange={onChange} items={items} />
        <button type="button">外部按钮</button>
      </div>,
    );
    const list = screen.getByRole("listbox", { name: "工具候选列表" });
    expect(within(list).getByText("自定义模式")).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith("read");
    expect(screen.queryByRole("listbox")).toBeNull();

    // ArrowDown/ArrowUp 循环 + Escape 不向上冒泡关闭外层弹窗
    await user.click(screen.getByRole("button", { name: "选择工具" }));
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith("read_file");

    await user.click(screen.getByRole("button", { name: "选择工具" }));
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith("geo_view");

    await user.click(screen.getByRole("button", { name: "选择工具" }));
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onOuterKeyDown).not.toHaveBeenCalled();

    // Tab/失焦到外部元素自动关闭
    await user.click(input);
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    fireEvent.blur(input, { relatedTarget: screen.getByRole("button", { name: "外部按钮" }) });
    expect(screen.queryByRole("listbox")).toBeNull();

    rerender(<ToolPicker ariaLabel="工具" value="read" onChange={onChange} items={CATALOG} disabled />);
    expect(screen.getByRole("textbox", { name: "工具" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "选择工具" })).toBeDisabled();
  });

  test("ToolMultiPicker 支持搜索、回车去重添加、方向键选取、Escape 阻断冒泡与移除徽章", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const onOuterKeyDown = vi.fn();
    render(
      <div onKeyDown={(e) => { if (e.key === "Escape") onOuterKeyDown(); }}>
        <ToolMultiPicker ariaLabel="可用工具" value={["read"]} onChange={onChange} items={CATALOG} />
      </div>,
    );
    const input = screen.getByRole("textbox", { name: "可用工具" });
    await user.type(input, "mcp__ers__*{Enter}");
    expect(onChange).toHaveBeenLastCalledWith(["read", "mcp__ers__*"]);
    await user.type(input, "read{Enter}");
    expect(onChange).toHaveBeenCalledTimes(1);

    // 方向键导航选中列表项 + Escape 阻断冒泡
    await user.click(input);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onOuterKeyDown).not.toHaveBeenCalled();

    await user.click(screen.getByLabelText("移除工具 read"));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  test("ToolMultiPicker 空输入未导航按 Enter 不静默加首项，blur(null) 与点击 listbox 分组标题不闪退", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const items: ToolCatalogEntry[] = [
      { id: "geo_*", label: "全部遥感工具", group: "pattern" },
      { id: "read", label: "读取文件", group: "builtin" },
    ];
    render(
      <div>
        <ToolMultiPicker ariaLabel="受限工具" value={[]} onChange={onChange} items={items} />
        <button type="button">外部元素</button>
      </div>,
    );
    const input = screen.getByRole("textbox", { name: "受限工具" });
    await user.click(input);
    const listbox = screen.getByRole("listbox", { name: "可选工具列表" });

    // 空输入且未键盘导航按 Enter：绝不静默选中 geo_*
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("listbox")).toBeInTheDocument();

    // 点击 listbox / 分组标题 mousedown 阻止默认失焦，blur(relatedTarget: null) 不关闭列表
    const heading = within(listbox).getByText("内置工具");
    expect(fireEvent.mouseDown(heading)).toBe(false);
    expect(fireEvent.mouseDown(listbox)).toBe(false);
    fireEvent.blur(input, { relatedTarget: null });
    expect(screen.getByRole("listbox")).toBeInTheDocument();

    // 切到外部可聚焦元素仍正常关闭
    fireEvent.blur(input, { relatedTarget: screen.getByRole("button", { name: "外部元素" }) });
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});
