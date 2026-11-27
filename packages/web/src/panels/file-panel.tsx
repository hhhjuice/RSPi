import {
  AtSign,
  ChevronDown,
  ChevronRight,
  File as FileIcon,
  FileImage,
  FileText,
  Folder,
  Layers,
  MapPin,
  Trash2,
  Upload,
} from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { restApi } from "@/protocol/rest";
import { openMapFile, useMapStore } from "@/stores/map-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore, useWorkspaceVersion } from "@/stores/workspace-store";
import { errorMessage, useResource } from "./use-resource";

const MAPPABLE_EXT = /\.(tiff?|geojson|json|png|jpe?g|webp|bmp|gif)$/i;

function FileGlyph({ name }: { name: string }) {
  if (/\.(tiff?|png|jpe?g|webp|bmp|gif)$/i.test(name)) {
    return <FileImage className="h-3.5 w-3.5 shrink-0 text-primary/80" />;
  }
  if (/\.(geojson|json|shp|gpkg)$/i.test(name)) {
    return <Layers className="h-3.5 w-3.5 shrink-0 text-emerald-600/85" />;
  }
  if (/\.(md|txt|csv|log)$/i.test(name)) {
    return <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />;
  }
  return <FileIcon className="h-3.5 w-3.5 shrink-0 text-subtle-foreground" />;
}

function Directory({
  projectId,
  path,
  onOpenMap,
  onRequestDelete,
}: {
  projectId: string;
  path: string;
  onOpenMap?: () => void;
  onRequestDelete: (target: { name: string; path: string }) => void;
}) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const version = useWorkspaceVersion(path);
  const read = useCallback(() => restApi.listDirectory(projectId, path), [projectId, path]);
  const { data, error, reload } = useResource(read, version);

  if (error) {
    return (
      <p role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700">
        {error}{" "}
        <button type="button" onClick={reload} className="ml-1 underline cursor-pointer">
          重试
        </button>
      </p>
    );
  }
  if (!data) return <p className="px-2 py-1 text-xs text-subtle-foreground">正在读取目录…</p>;
  if (!data.entries.length) return <p className="px-2 py-1 text-xs text-subtle-foreground">暂无文件</p>;

  return (
    <ul className="space-y-0.5">
      {data.entries.map((entry) => {
        const canDelete = entry.type === "file" && entry.path.startsWith("inputs/");
        const canMap = entry.type === "file" && MAPPABLE_EXT.test(entry.name);

        return (
          <li key={entry.path}>
            {entry.type === "directory" ? (
              <>
                <button
                  type="button"
                  aria-expanded={!!open[entry.path]}
                  onClick={() => setOpen((prev) => ({ ...prev, [entry.path]: !prev[entry.path] }))}
                  className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[12.5px] font-medium text-foreground transition-colors hover:bg-black/[0.045] cursor-pointer"
                >
                  {open[entry.path] ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-subtle-foreground" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-subtle-foreground" />
                  )}
                  <Folder className="h-3.5 w-3.5 shrink-0 text-primary/75" />
                  <span className="truncate">{entry.name}</span>
                </button>
                {open[entry.path] && (
                  <div className="ml-3.5 border-l border-border pl-2 pt-0.5">
                    <Directory
                      projectId={projectId}
                      path={entry.path}
                      onOpenMap={onOpenMap}
                      onRequestDelete={onRequestDelete}
                    />
                  </div>
                )}
              </>
            ) : (
              <div className="group flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[12.5px] text-foreground transition-colors hover:bg-surface hover:shadow-2xs">
                <FileGlyph name={entry.name} />
                <span className="min-w-0 flex-1 truncate" title={entry.path}>
                  {entry.name}
                </span>

                <div className="flex shrink-0 items-center gap-0.5 opacity-80 transition-opacity group-hover:opacity-100">
                  {canMap && (
                    <button
                      type="button"
                      aria-label={`在地图中打开 ${entry.name}`}
                      title="在地图中打开"
                      onClick={() => {
                        const result = openMapFile(entry.path);
                        if (result === "opened") {
                          onOpenMap?.();
                        } else if (result === "needs_inspect") {
                          useUiRequestStore.getState().receiveRequest({
                            type: "extension_ui_request",
                            id: `inspect-${Date.now()}`,
                            method: "set_editor_text",
                            text: `请勘查 ${JSON.stringify(entry.path)} 并在地图中展示。`,
                          });
                          useUiRequestStore
                            .getState()
                            .pushNotification("已填入勘查指令，发送后即可在地图中查看该影像", "info");
                        }
                      }}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-primary cursor-pointer"
                    >
                      <MapPin className="h-3.5 w-3.5" />
                    </button>
                  )}

                  <Button
                    variant="ghost"
                    size="xs"
                    className="h-6 px-1.5 text-[11px]"
                    onClick={() => useWorkspaceStore.getState().insertFile(entry.path)}
                  >
                    <AtSign className="h-3 w-3" />
                    引用
                  </Button>

                  {canDelete && (
                    <button
                      type="button"
                      aria-label={`删除 ${entry.name}`}
                      title="删除已上传文件"
                      onClick={() => onRequestDelete({ name: entry.name, path: entry.path })}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-red-500/10 hover:text-destructive cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function FilePanel({
  projectId,
  onOpenMap,
}: {
  projectId: string;
  onOpenMap?: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [pending, setPending] = useState(0);
  const [deleteTarget, setDeleteTarget] = useState<{ name: string; path: string } | null>(null);
  const [deleting, setDeleting] = useState(false);

  async function upload(files: File[]) {
    if (files.length === 0) return;
    setPending((n) => n + files.length);
    for (const file of files) {
      try {
        const { path } = await restApi.uploadFile(projectId, file);
        useWorkspaceStore.getState().invalidate([path]);
        useUiRequestStore.getState().pushNotification(`已上传 ${file.name}`, "info");
      } catch (error) {
        useUiRequestStore
          .getState()
          .pushNotification(`${file.name}：${errorMessage(error)}`, "error");
      } finally {
        setPending((n) => n - 1);
      }
    }
  }

  async function confirmDelete() {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await restApi.deleteProjectFile(projectId, deleteTarget.path);
      useMapStore.getState().removeLayersByPath(deleteTarget.path);
      useWorkspaceStore.getState().invalidate([deleteTarget.path]);
      useUiRequestStore.getState().pushNotification(`已删除 ${deleteTarget.name}`, "info");
      setDeleteTarget(null);
    } catch (error) {
      useUiRequestStore
        .getState()
        .pushNotification(`删除失败：${errorMessage(error)}`, "error");
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="panel-body">
      <button
        type="button"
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
        className={cn(
          "flex flex-col items-center justify-center gap-1.5 rounded-2xl border border-dashed px-4 py-5 text-center transition-all cursor-pointer",
          dragging
            ? "border-primary bg-accent/70 text-primary"
            : "border-border-strong bg-surface/80 text-foreground hover:border-primary/45 hover:bg-surface",
        )}
      >
        <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-accent text-primary">
          <Upload className="h-4 w-4" />
        </div>
        <span className="text-[13px] font-medium">
          {pending ? `正在上传 ${pending} 个文件…` : "拖入或选择遥感数据上传"}
        </span>
        <span className="text-[11px] text-subtle-foreground">
          支持 GeoTIFF、GeoJSON、影像与表格文件
        </span>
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

      <div className="rounded-2xl border border-border bg-surface/75 p-2.5 shadow-card">
        <Directory
          projectId={projectId}
          path="."
          onOpenMap={onOpenMap}
          onRequestDelete={setDeleteTarget}
        />
      </div>

      <Dialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>删除文件</DialogTitle>
            <DialogDescription>
              确定删除已上传的文件「{deleteTarget?.name}」？删除后将同步移出地图图层且无法恢复。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" disabled={deleting} onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button variant="destructive" size="sm" disabled={deleting} onClick={() => void confirmDelete()}>
              {deleting ? "正在删除…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
