import { useCallback, useRef, useState } from "react";
import {
  AlertCircle,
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
} from "@/components/icons";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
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
    return <FileImage className="text-muted-foreground" />;
  }
  if (/\.(geojson|json|shp|gpkg)$/i.test(name)) {
    return <Layers className="text-muted-foreground" />;
  }
  if (/\.(md|txt|csv|log)$/i.test(name)) {
    return <FileText className="text-muted-foreground" />;
  }
  return <FileIcon className="text-muted-foreground" />;
}

export function ProjectDirectory({
  projectId,
  path,
  onOpenMap,
  onRequestDelete,
  onReference,
}: {
  projectId: string;
  path: string;
  onOpenMap?: () => void;
  onRequestDelete?: (target: { name: string; path: string }) => void;
  onReference?: (path: string) => void;
}) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const version = useWorkspaceVersion(path);
  const read = useCallback(() => restApi.listDirectory(projectId, path), [projectId, path]);
  const { data, error, reload } = useResource(read, version);

  if (error) {
    return (
      <div role="alert" className="flex items-center gap-2 px-3 py-2 text-sm text-muted-foreground">
        <AlertCircle className="text-destructive" />
        <span className="min-w-0 flex-1">{error}</span>
        <Button variant="ghost" size="xs" onClick={reload}>
          重试
        </Button>
      </div>
    );
  }
  if (!data) return <p className="px-3 py-2 text-sm text-muted-foreground">正在读取目录…</p>;
  if (!data.entries.length) return <p className="px-3 py-2 text-sm text-muted-foreground">暂无文件</p>;

  return (
    <ul className="flex flex-col gap-1">
      {data.entries.map((entry) => {
        const canDelete = entry.type === "file" && entry.path.startsWith("inputs/");
        const canMap = !onReference && entry.type === "file" && MAPPABLE_EXT.test(entry.name);

        return (
          <li key={entry.path}>
            {entry.type === "directory" ? (
              <>
                <button
                  type="button"
                  aria-expanded={!!open[entry.path]}
                  onClick={() => setOpen((prev) => ({ ...prev, [entry.path]: !prev[entry.path] }))}
                  className="flex h-10 w-full items-center gap-2 rounded-xl px-3 text-left text-sm font-medium text-foreground transition-colors hover:bg-fill focus-visible:outline-none focus-visible:bg-fill cursor-pointer"
                >
                  {open[entry.path] ? (
                    <ChevronDown className="text-muted-foreground" />
                  ) : (
                    <ChevronRight className="text-muted-foreground" />
                  )}
                  <Folder className="text-muted-foreground" />
                  <span className="truncate">{entry.name}</span>
                </button>
                {open[entry.path] && (
                  <div className="pl-6">
                    <ProjectDirectory
                      projectId={projectId}
                      path={entry.path}
                      onOpenMap={onOpenMap}
                      onRequestDelete={onRequestDelete}
                      onReference={onReference}
                    />
                  </div>
                )}
              </>
            ) : (
              <div className="group flex h-10 items-center gap-2 rounded-xl px-3 text-sm text-foreground transition-colors hover:bg-fill">
                <FileGlyph name={entry.name} />
                <span className="min-w-0 flex-1 truncate" title={entry.path}>
                  {entry.name}
                </span>

                <div className={cn("flex shrink-0 items-center gap-1", !onReference && "reveal")}>
                  {canMap && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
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
                    >
                      <MapPin />
                    </Button>
                  )}

                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => (onReference ?? useWorkspaceStore.getState().insertFile)(entry.path)}
                  >
                    <AtSign />
                    引用
                  </Button>

                  {canDelete && onRequestDelete && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`删除 ${entry.name}`}
                      title="删除已上传文件"
                      onClick={() => onRequestDelete({ name: entry.name, path: entry.path })}
                      className="hover:text-destructive"
                    >
                      <Trash2 />
                    </Button>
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
    <div
      onDragOver={(e) => {
        e.preventDefault();
        if (!dragging) setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragging(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        void upload(Array.from(e.dataTransfer?.files ?? []));
      }}
      className={cn(
        "panel-body min-h-full transition-shadow",
        dragging && "ring-2 ring-primary ring-inset rounded-3xl",
      )}
    >
      <div className="panel-heading">
        <h2 className="text-lg font-semibold tracking-tight text-foreground">文件</h2>
        <Button
          variant="secondary"
          size="sm"
          aria-label="拖入或选择遥感数据上传"
          onClick={() => input.current?.click()}
        >
          <Upload />
          {pending ? `上传中 ${pending}` : "上传"}
        </Button>
      </div>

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

      <div className="-mx-3">
        <ProjectDirectory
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
            <DialogDescription>删除「{deleteTarget?.name}」？</DialogDescription>
          </DialogHeader>
          <DialogBody>删除「{deleteTarget?.name}」？</DialogBody>
          <DialogFooter>
            <Button variant="secondary" size="sm" disabled={deleting} onClick={() => setDeleteTarget(null)}>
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
