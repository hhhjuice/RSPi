import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { restApi, type MemoryFile } from "@/protocol/rest";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceStore, useWorkspaceVersion } from "@/stores/workspace-store";
import { errorMessage, useResource } from "./use-resource";

function ModelSettings() {
  const { data, error, reload } = useResource(
    restApi.getModelSettings,
    useWorkspaceVersion("settings/models"),
  );
  const [chosen, setChosen] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const current = data?.models.findIndex(
    (m) => m.provider === data.defaultModel?.provider && m.id === data.defaultModel?.modelId,
  );
  async function save() {
    const model = data?.models[Number(chosen)];
    if (!model || !chosen) return;
    const selectedSession = useSessionStore.getState().activeSessionId;
    setBusy(true);
    try {
      await restApi.setDefaultModel(model.provider, model.id);
      const session = useSessionStore.getState();
      const changed =
        selectedSession &&
        selectedSession === session.activeSessionId &&
        session.connectionStatus === "connected" &&
        session.setModel(model.provider, model.id);
      setNotice(changed ? "已保存默认模型，并已向当前会话发送切换请求" : "已保存默认模型");
      setChosen("");
      reload();
    } catch (e) {
      setNotice(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel-section">
      <h3>默认模型</h3>
      {error ? (
        <p role="alert">
          {error} <button onClick={reload}>重试</button>
        </p>
      ) : (
        <>
          <select
            className="w-full"
            aria-label="默认模型"
            value={chosen || (current != null && current >= 0 ? String(current) : "")}
            disabled={!data || busy}
            onChange={(e) => setChosen(e.target.value)}
          >
            <option value="">选择模型</option>
            {data?.models.map((m, i) => (
              <option key={i} value={i}>
                {m.provider} / {m.id}
              </option>
            ))}
          </select>
          <Button size="xs" disabled={!chosen || busy} onClick={() => void save()}>
            应用模型
          </Button>
        </>
      )}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}

function McpSettings({ projectId }: { projectId: string }) {
  const loadMcpStatus = useSessionStore((s) => s.loadMcpStatus);
  const load = useCallback(() => loadMcpStatus(projectId), [loadMcpStatus, projectId]);
  const { data, error, reload } = useResource(load, useWorkspaceVersion("settings/mcp"));
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  async function toggle(name: string, enabled: boolean) {
    setBusy(true);
    setNotice("");
    try {
      await restApi.setMcpEnabled(name, enabled, projectId);
      setNotice("已保存服务设置");
      reload();
    } catch (e) {
      setNotice(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel-section">
      <div className="panel-heading">
        <h3>MCP 服务</h3>
        <Button size="xs" variant="ghost" onClick={reload}>
          刷新
        </Button>
      </div>
      {error && <p role="alert">{error}</p>}
      {!data && !error && <p className="panel-hint">正在查询服务状态…</p>}
      {data?.servers.length === 0 && <p className="panel-hint">尚未配置 MCP 服务</p>}
      {data?.servers.map((s) => (
        <div key={s.name} className="panel-heading">
          <span>
            <b>{s.name}</b>
            <small className="block text-muted-foreground">
              {s.state} · {s.tools.length} 个工具
            </small>
          </span>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void toggle(s.name, !s.enabled)}>
            {s.enabled ? "停用" : "启用"}
          </Button>
        </div>
      ))}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}

function TextEditor({
  title,
  read,
  write,
  version = 0,
}: {
  title: string;
  read: () => Promise<string>;
  write: (text: string) => Promise<unknown>;
  version?: number;
}) {
  const { data, error, reload } = useResource(read, version);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  async function save() {
    if (draft === null) return;
    setBusy(true);
    setNotice("");
    try {
      await write(draft);
      setDraft(null);
      setNotice("已保存");
      reload();
    } catch (e) {
      setNotice(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel-section">
      <h3>{title}</h3>
      {error && (
        <p role="alert">
          {error} <button onClick={reload}>重试</button>
        </p>
      )}
      <Textarea
        aria-label={title}
        rows={12}
        value={draft ?? data ?? ""}
        disabled={busy || (data === undefined && draft === null)}
        onChange={(e) => {
          setDraft(e.target.value);
          setNotice("");
        }}
        className="font-mono text-xs"
      />
      <div className="panel-heading">
        <Button size="xs" disabled={draft === null || busy} onClick={() => void save()}>
          保存
        </Button>
        {notice && <span role="status">{notice}</span>}
      </div>
    </section>
  );
}

async function readPermissions() {
  return JSON.stringify(await restApi.getPermissions(), null, 2);
}
function writePermissions(text: string) {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("规则必须是 JSON 对象");
  return restApi.setPermissions(value as Record<string, unknown>);
}

function MemorySettings({ projectId }: { projectId: string }) {
  const [file, setFile] = useState<MemoryFile>("project.md");
  const version = useWorkspaceVersion(".pi/rspi/memory/" + file);
  const read = useCallback(async () => (await restApi.getMemory(projectId, file)).content, [projectId, file]);
  const save = (content: string) => restApi.setMemory(projectId, file, content);
  return (
    <>
      <select aria-label="记忆文件" value={file} onChange={(e) => setFile(e.target.value as MemoryFile)}>
        <option value="project.md">项目 · project.md</option>
        <option value="datasets.md">数据集 · datasets.md</option>
        <option value="lessons.md">经验 · lessons.md</option>
      </select>
      <TextEditor key={file} title="项目记忆" read={read} write={save} version={version} />
    </>
  );
}

export function SettingsPanel({ projectId }: { projectId: string }) {
  const permissionsVersion = useWorkspaceVersion("settings/permissions");
  const trustVersion = useWorkspaceStore((s) => s.versions["settings/project-trust"] ?? 0);
  const [section, setSection] = useState("model");
  return (
    <div className="panel-body">
      <select aria-label="设置类别" value={section} onChange={(e) => setSection(e.target.value)}>
        <option value="model">模型</option>
        <option value="mcp">MCP 服务</option>
        <option value="permissions">审批规则</option>
        <option value="memory">项目记忆</option>
      </select>
      {section === "model" && <ModelSettings />}
      {section === "mcp" && <McpSettings key={`${projectId}:${trustVersion}`} projectId={projectId} />}
      {section === "permissions" && (
        <TextEditor
          title="审批规则（JSON）"
          read={readPermissions}
          write={writePermissions}
          version={permissionsVersion}
        />
      )}
      {section === "memory" && <MemorySettings projectId={projectId} />}
    </div>
  );
}
