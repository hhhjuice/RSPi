import { HTTPException } from "hono/http-exception";
import { delimiter, dirname } from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  RpcClient, type JsonAgentSessionEvent, type RpcClientOptions, type RpcCommand,
  type RpcExtensionUIRequest, type RpcExtensionUIResponse, type RpcResponse,
} from "@earendil-works/pi-coding-agent";

export function rpcError(error: unknown) {
  return error instanceof HTTPException ? error : new HTTPException(502, {
    message: error instanceof Error ? error.message : "RPC 调用失败", cause: error,
  });
}

type WireEvent = JsonAgentSessionEvent | RpcExtensionUIRequest;
type Success<T> = Extract<RpcResponse, { command: T; success: true }>;

/** Pi 1.6.1 的公开 API 未提供 UI 回包、子进程退出通知，且命令有固定的 30 秒时限。 */
export class SessionRpc {
  readonly client: RpcClient;
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private readonly pending = new Map<string, {
    resolve: (response: RpcResponse) => void;
    reject: (error: Error) => void;
  }>();

  constructor(options: RpcClientOptions, listener: (event: WireEvent) => void, onExit: () => void) {
    this.client = new RpcClient({
      ...options,
      env: { ...options.env, PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter) },
    });
    this.client.onEvent((raw) => {
      const event = raw as WireEvent | RpcResponse;
      if (event.type !== "response") return listener(event);
      if (event.id) {
        this.pending.get(event.id)?.resolve(event);
        this.pending.delete(event.id);
      }
    });
    this.onExit = (reason) => {
      for (const request of this.pending.values()) request.reject(reason);
      this.pending.clear();
      onExit();
    };
  }

  private readonly onExit: (error: Error) => void;

  async start() {
    const starting = this.client.start();
    // 精确锁定 Pi 1.6.1：RpcClient.start 在首次 await 之前同步创建子进程。
    this.child = (this.client as unknown as { process?: ChildProcessWithoutNullStreams }).process;
    this.child?.once("error", (error) => this.onExit(error));
    this.child?.once("exit", (code, signal) => this.onExit(new Error(`RPC 进程已退出 (${code ?? signal})`)));
    await starting;
    if (!this.child || this.child.exitCode !== null || this.child.signalCode !== null) {
      throw new Error("RPC 进程启动失败");
    }
  }

  private write(message: RpcCommand | RpcExtensionUIResponse) {
    return new Promise<void>((resolve, reject) => {
      const stdin = this.child?.stdin;
      if (!stdin?.writable || stdin.destroyed) return reject(new Error("RPC 输入已关闭"));
      stdin.write(JSON.stringify(message) + "\n", (error) => error ? reject(error) : resolve());
    });
  }

  respond(response: RpcExtensionUIResponse) {
    return this.write(response);
  }

  /** 审批可发生在 prompt 预处理和 compact 中，须等待真实响应，包括多个标签页离线期间。 */
  async command<T extends RpcCommand["type"]>(command: Extract<RpcCommand, { type: T }>): Promise<Success<T>> {
    const id = `rspi_${++this.nextId}`;
    const response = await new Promise<RpcResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ ...command, id }).catch((error) => {
        this.pending.delete(id);
        reject(error);
      });
    });
    if (!response.success) throw new Error(response.error);
    return response as Success<T>;
  }

  terminate() {
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }

  async stop() {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    // Pi 1.6.1 的 stop 会在 SIGKILL 实际送达前清空 pendingRequests。保持其退出
    // 监听器有效，确保所有读取立即被拒绝，然后再释放会话槽位。
    const force = setTimeout(() => this.terminate(), 1000).unref();
    try {
      child.kill("SIGTERM");
      await closed;
    } finally { clearTimeout(force); }
  }
}
