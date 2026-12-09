import { describe, expect, test, vi } from "vitest";
import { ApiError, createRestApi, fileUrl } from "./rest.js";

describe("createRestApi", () => {
  test("发送 same-origin 请求并正确编码路径、查询参数与 204 响应", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return init?.method === "DELETE"
        ? new Response(null, { status: 204 })
        : new Response(JSON.stringify({ entries: [], leafId: null }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const api = createRestApi(fetchMock);
    const ac = new AbortController();

    await api.listProjects({ signal: ac.signal });
    await api.registerProject("/data/ws 1", "遥感项目");
    await api.createSession("p1", "洪水分析");
    await api.openSession("s1");
    await api.getSessionEntries("s1", "entry-9");
    await api.listTasks("p1", "running");
    await api.getTask("p1", "t1");
    await api.resetSystemPrompt();
    await expect(api.removeProject("p1")).resolves.toBeUndefined();
    await expect(api.closeSession("s1")).resolves.toBeUndefined();

    expect(calls[0]).toMatchObject({ url: "/api/projects", init: expect.objectContaining({ method: "GET", credentials: "same-origin", signal: ac.signal }) });
    expect(calls[1]).toMatchObject({ url: "/api/projects", init: expect.objectContaining({ method: "POST", body: JSON.stringify({ rootPath: "/data/ws 1", name: "遥感项目" }) }) });
    expect(calls[2]).toMatchObject({ url: "/api/projects/p1/sessions", init: expect.objectContaining({ method: "POST", body: JSON.stringify({ name: "洪水分析" }) }) });
    expect(calls[3]).toMatchObject({ url: "/api/sessions/s1", init: expect.objectContaining({ method: "POST" }) });
    expect(calls[4].url).toBe("/api/sessions/s1/entries?since=entry-9");
    expect(calls[5].url).toBe("/api/projects/p1/tasks?status=running");
    expect(calls[6].url).toBe("/api/projects/p1/tasks/t1");
    expect(calls[7]).toMatchObject({ url: "/api/settings/agent/prompt/reset", init: expect.objectContaining({ method: "POST" }) });
    expect(calls[8]).toMatchObject({ url: "/api/projects/p1", init: expect.objectContaining({ method: "DELETE", credentials: "same-origin" }) });
    expect(calls[9]).toMatchObject({ url: "/api/sessions/s1", init: expect.objectContaining({ method: "DELETE", credentials: "same-origin" }) });
  });

  test("遇到 503 JSON 或非 JSON 错误时抛出携带 status 与文案的 ApiError", async () => {
    const api503 = createRestApi(async () => new Response(JSON.stringify({ error: "活动会话已达上限" }), { status: 503, headers: { "Content-Type": "application/json" } }));
    await expect(api503.openSession("s5")).rejects.toMatchObject({ name: "ApiError", status: 503, message: "活动会话已达上限" });
    await expect(api503.openSession("s5")).rejects.toBeInstanceOf(ApiError);

    const api502 = createRestApi(async () => new Response("<html>502</html>", { status: 502 }));
    await expect(api502.listSessions("p1")).rejects.toMatchObject({ name: "ApiError", status: 502, message: "请求失败 (502)" });
  });

  test("fileUrl 与 readFile/deleteProjectFile 拦截非法相对路径不发网络请求", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    const api = createRestApi(fetchMock);
    expect(fileUrl("p1", "outputs/sub dir/ndvi#1.png")).toBe("/api/files/p1/outputs/sub%20dir/ndvi%231.png");
    expect(fileUrl("p1", "outputs/result.tif", true)).toBe("/api/files/p1/outputs/result.tif?download");
    for (const bad of ["", "/etc/passwd", "a\\b", "../secret", "a/./b", "a//b", "a\u0007b"]) {
      expect(fileUrl("p1", bad)).toBe("#");
      await expect(api.readFile("p1", bad)).rejects.toMatchObject({ status: 400 });
      await expect(api.deleteProjectFile("p1", bad)).rejects.toMatchObject({ status: 400 });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(api.readFile("p1", "outputs/ok.txt")).resolves.toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
