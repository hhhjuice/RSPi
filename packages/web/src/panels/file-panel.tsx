import { ChevronDown, ChevronRight, FileText, Folder, Upload } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { restApi } from "@/protocol/rest";
import { useWorkspaceStore, useWorkspaceVersion } from "@/stores/workspace-store";
import { errorMessage, useResource } from "./use-resource";

function Directory({ projectId, path }: { projectId: string; path: string }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const version = useWorkspaceVersion(path);
  const read = useCallback(() => restApi.listDirectory(projectId, path), [projectId, path]);
  const { data, error, reload } = useResource(read, version);
  if (error)
    return (
      <p role="alert">
        {error} <button onClick={reload}>重试</button>
      </p>
    );
  if (!data) return <p className="panel-hint">正在读取目录…</p>;
  if (!data.entries.length) return <p className="panel-hint">空目录</p>;
  return (
    <ul className="space-y-1">
      {data.entries.map((entry) => (
        <li key={entry.path}>
          {entry.type === "directory" ? (
            <>
              <button
                className="file-row"
                aria-expanded={!!open[entry.path]}
                onClick={() => setOpen((prev) => ({ ...prev, [entry.path]: !prev[entry.path] }))}
              >
                {open[entry.path] ? <ChevronDown /> : <ChevronRight />}
                <Folder />
                <span>{entry.name}</span>
              </button>
              {open[entry.path] && (
                <div className="ml-2.5 border-l pl-2">
                  <Directory projectId={projectId} path={entry.path} />
                </div>
              )}
            </>
          ) : (
            <div className="file-row">
              <FileText />
              <span title={entry.path}>{entry.name}</span>
              <Button
                className="ml-auto"
                variant="ghost"
                size="xs"
                onClick={() => useWorkspaceStore.getState().insertFile(entry.path)}
              >
                引用
              </Button>
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

export function FilePanel({ projectId }: { projectId: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [pending, setPending] = useState(0);
  const [messages, setMessages] = useState<string[]>([]);
  async function upload(files: File[]) {
    setPending((n) => n + files.length);
    setMessages([]);
    for (const file of files) {
      try {
        const { path } = await restApi.uploadFile(projectId, file);
        useWorkspaceStore.getState().invalidate([path]);
        setMessages((prev) => [...prev, "已上传 " + path]);
      } catch (error) {
        setMessages((prev) => [...prev, file.name + " · " + errorMessage(error)]);
      } finally {
        setPending((n) => n - 1);
      }
    }
  }
  return (
    <div className="panel-body">
      <button
        className={"upload-zone " + (dragging ? "bg-accent" : "")}
        onClick={() => input.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void upload(Array.from(e.dataTransfer.files));
        }}
      >
        <Upload size={18} />
        <span>{pending ? `待完成 ${pending} 个文件` : "拖入或选择文件"}</span>
        <small>保存到 inputs/</small>
      </button>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        aria-label="选择上传文件"
        onChange={(e) => {
          void upload(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
      {messages.length > 0 && (
        <div role="status" className="panel-hint">
          {messages.map((msg, i) => (
            <p key={i}>{msg}</p>
          ))}
        </div>
      )}
      <Directory projectId={projectId} path="." />
    </div>
  );
}
