import { describe, expect, test, vi } from "vitest";
import { ApiError, createRestApi, fileUrl } from "./rest.js";

describe("createRestApi", () => {
  test("发送 same-origin 请求并正确编码项目、会话与条目路径参数", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ entries: [], leafId: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const api = createRestApi(fetchMock);

    await api.listProjects();
    await api.registerProject("/data/ws 1", "遥感项目");
    await api.createSession("p1", "洪水分析");
    await api.openSession("s1");
    await api.getSessionEntries("s1", "entry-9");
    await api.listTasks("p1", "running");
    await api.getTask("p1", "t1");
    await api.resetSystemPrompt();

    expect(calls[0]).toMatchObject({
      url: "/api/projects",
      init: expect.objectContaining({ method: "GET", credentials: "same-origin" }),
    });
    expect(calls[1]).toMatchObject({
      url: "/api/projects",
      init: expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        body: JSON.stringify({ rootPath: "/data/ws 1", name: "遥感项目" }),
      }),
    });
    expect(calls[2]).toMatchObject({
      url: "/api/projects/p1/sessions",
      init: expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ name: "洪水分析" }),
      }),
    });
    expect(calls[3]).toMatchObject({
      url: "/api/sessions/s1",
      init: expect.objectContaining({ method: "POST" }),
    });
    expect(calls[4].url).toBe("/api/sessions/s1/entries?since=entry-9");
    expect(calls[5].url).toBe("/api/projects/p1/tasks?status=running");
    expect(calls[6].url).toBe("/api/projects/p1/tasks/t1");
    expect(calls[7]).toMatchObject({
      url: "/api/settings/agent/prompt/reset",
      init: expect.objectContaining({ method: "POST" }),
    });
  });

  test("遇到 401/503 JSON 错误时抛出携带 status 与服务端文案的 ApiError", async () => {
    const api = createRestApi(async () => new Response(
      JSON.stringify({ error: "活动会话已达上限" }),
      { status: 503, headers: { "Content-Type": "application/json" } },
    ));

    await expect(api.openSession("s5")).rejects.toMatchObject({
      name: "ApiError",
      status: 503,
      message: "活动会话已达上限",
    });
    await expect(api.openSession("s5")).rejects.toBeInstanceOf(ApiError);
  });

  test("204 无响应体接口正常返回 undefined", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    const api = createRestApi(fetchMock);

    await expect(api.removeProject("p1")).resolves.toBeUndefined();
    await expect(api.closeSession("s1")).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/projects/p1",
      expect.objectContaining({ method: "DELETE", credentials: "same-origin" }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/sessions/s1",
      expect.objectContaining({ method: "DELETE", credentials: "same-origin" }),
    );
  });

  test("透传 AbortSignal 到 fetchImpl，非 JSON 错误响应保留状态码默认文案", async () => {
    const controller = new AbortController();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }))
      .mockResolvedValueOnce(new Response("<html>502 Bad Gateway</html>", { status: 502 }));

    const api = createRestApi(fetchMock);
    await api.listProjects({ signal: controller.signal });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/projects",
      expect.objectContaining({ signal: controller.signal }),
    );

    await expect(api.listSessions("p1")).rejects.toMatchObject({
      name: "ApiError",
      status: 502,
      message: "请求失败 (502)",
    });
  });

  test("fileUrl 与 readFile/deleteProjectFile 拦截非法相对路径并在客户端拒绝而不发起网络请求", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    const api = createRestApi(fetchMock);

    expect(fileUrl("p1", "outputs/sub dir/ndvi#1.png")).toBe(
      "/api/files/p1/outputs/sub%20dir/ndvi%231.png",
    );
    expect(fileUrl("p1", "outputs/result.tif", true)).toBe(
      "/api/files/p1/outputs/result.tif?download",
    );

    for (const badPath of ["", "/etc/passwd", "a\\b", "../secret", "a/./b", "a//b", "a\u0007b"]) {
      expect(fileUrl("p1", badPath)).toBe("#");
      await expect(api.readFile("p1", badPath)).rejects.toBeInstanceOf(ApiError);
      await expect(api.readFile("p1", badPath)).rejects.toMatchObject({ status: 400 });
      await expect(api.deleteProjectFile("p1", badPath)).rejects.toMatchObject({ status: 400 });
    }
    expect(fetchMock).not.toHaveBeenCalled();

    await expect(api.readFile("p1", "outputs/ok.txt")).resolves.toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
