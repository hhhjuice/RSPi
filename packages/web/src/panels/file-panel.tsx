import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { AtSign, ChevronDown, ChevronRight, File as FileIcon, FileImage, FileText, Folder, Layers, MapPin, Trash2, Upload } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { restApi } from "@/protocol/rest";
import { openMapFile, useMapStore } from "@/stores/map-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore, useWorkspaceVersion } from "@/stores/workspace-store";
import { ConfirmDialog, SettingsAlert } from "./settings-page";
import { errorMessage, useResource } from "./use-resource";

type DirectoryListing = Awaited<ReturnType<typeof restApi.listDirectory>>;
const MAPPABLE = /\.(tiff?|geojson|json|png|jpe?g|webp|bmp|gif)$/i;
const ROW_H = 44, V_MIN = 60, OVERSCAN = 4, UPLOAD_PAR = 4;
const DirCache = createContext<Map<string, DirectoryListing> | null>(null);

function FileGlyph({ name }: { name: string }) {
  if (/\.(tiff?|png|jpe?g|webp|bmp|gif)$/i.test(name)) return <FileImage className="text-muted-foreground" />;
  if (/\.(geojson|json|shp|gpkg)$/i.test(name)) return <Layers className="text-muted-foreground" />;
  return /\.(md|txt|csv|log)$/i.test(name) ? <FileText className="text-muted-foreground" /> : <FileIcon className="text-muted-foreground" />;
}

export function ProjectDirectory({
  projectId, path, onOpenMap, onRequestDelete, onReference,
}: {
  projectId: string; path: string; onOpenMap?: () => void;
  onRequestDelete?: (target: { name: string; path: string }) => void; onReference?: (path: string) => void;
}) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(480);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const cache = useContext(DirCache);
  const version = useWorkspaceVersion(path);

  const read = useCallback(async () => {
    const key = `${projectId}\0${path}\0${version}`;
    const hit = cache?.get(key);
    if (hit) return hit;
    const res = await restApi.listDirectory(projectId, path);
    if (cache) { if (cache.size > 64) cache.clear(); cache.set(key, res); }
    return res;
  }, [projectId, path, version, cache]);

  const { data, error, reload } = useResource(read, version);
  if (error) return <SettingsAlert message={error} onRetry={reload} className="px-3 py-2 text-muted-foreground" />;
  if (!data) return <p className="px-3 py-2 text-sm text-muted-foreground">正在读取目录…</p>;
  if (!data.entries.length) return <p className="px-3 py-2 text-sm text-muted-foreground">暂无文件</p>;

  const entries = data.entries;
  const scrollable = entries.length > V_MIN;
  const virt = scrollable && !entries.some((e) => e.type === "directory" && Boolean(open[e.path]));
  const start = virt ? Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN) : 0;
  const end = virt ? Math.min(entries.length, start + Math.ceil(viewH / ROW_H) + OVERSCAN * 2) : entries.length;

  const list = (
    <ul className="flex flex-col gap-1" style={virt ? { paddingTop: start * ROW_H, paddingBottom: (entries.length - end) * ROW_H } : undefined}>
      {(virt ? entries.slice(start, end) : entries).map((e) => (
        <li key={e.path}>
          {e.type === "directory" ? (
            <>
              <button type="button" aria-expanded={!!open[e.path]} onClick={() => { if (scrollerRef.current) setScrollTop(scrollerRef.current.scrollTop); setOpen((p) => ({ ...p, [e.path]: !p[e.path] })); }} className="flex h-10 w-full items-center gap-2 rounded-xl px-3 text-left text-sm font-medium text-foreground transition-colors hover:bg-fill focus-visible:outline-none focus-visible:bg-fill cursor-pointer">
                {open[e.path] ? <ChevronDown className="text-muted-foreground" /> : <ChevronRight className="text-muted-foreground" />}
                <Folder className="text-muted-foreground" />
                <span className="truncate">{e.name}</span>
              </button>
              {open[e.path] && <div className="pl-6"><ProjectDirectory projectId={projectId} path={e.path} onOpenMap={onOpenMap} onRequestDelete={onRequestDelete} onReference={onReference} /></div>}
            </>
          ) : (
            <div className="group flex h-10 items-center gap-2 rounded-xl px-3 text-sm text-foreground transition-colors hover:bg-fill">
              <FileGlyph name={e.name} />
              <span className="min-w-0 flex-1 truncate" title={e.path}>{e.name}</span>
              <div className={cn("flex shrink-0 items-center gap-1", !onReference && "reveal")}>
                {!onReference && MAPPABLE.test(e.name) && (
                  <Button variant="ghost" size="icon-sm" aria-label={`在地图中打开 ${e.name}`} title="在地图中打开" onClick={() => openMapFile(e.path) === "opened" ? onOpenMap?.() : useUiRequestStore.getState().pushNotification("暂不支持直接在地图中预览该格式，可引用给助手处理", "info")}>
                    <MapPin />
                  </Button>
                )}
                <Button variant="ghost" size="xs" onClick={() => (onReference ?? useWorkspaceStore.getState().insertFile)(e.path)}><AtSign />引用</Button>
                {e.path.startsWith("inputs/") && onRequestDelete && (
                  <Button variant="ghost" size="icon-sm" aria-label={`删除 ${e.name}`} title="删除已上传文件" onClick={() => onRequestDelete({ name: e.name, path: e.path })} className="hover:text-destructive"><Trash2 /></Button>
                )}
              </div>
            </div>
          )}
        </li>
      ))}
    </ul>
  );

  return scrollable ? (
    <div ref={scrollerRef} className="max-h-[480px] overflow-y-auto" onScroll={(e) => { if (!virt) return; setScrollTop(e.currentTarget.scrollTop); if (e.currentTarget.clientHeight > 0 && e.currentTarget.clientHeight !== viewH) setViewH(e.currentTarget.clientHeight); }}>
      {list}
    </div>
  ) : list;
}

export function FilePanel({ projectId, onOpenMap }: { projectId: string; onOpenMap?: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const cache = useRef(new Map<string, DirectoryListing>());
  const activePid = useRef(projectId);
  const mounted = useRef(true);
  const deleteSeq = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [pending, setPending] = useState(0);
  const [deleteTarget, setDeleteTarget] = useState<{ name: string; path: string } | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { activePid.current = projectId; deleteSeq.current += 1; setDeleting(false); setDeleteTarget(null); cache.current.clear(); }, [projectId]);

  async function upload(files: File[]) {
    if (!files.length) return;
    const pid = projectId;
    setPending((n) => n + files.length);
    const uploaded: string[] = [];
    let i = 0;
    const worker = async () => {
      while (i < files.length) {
        const f = files[i++];
        try {
          uploaded.push((await restApi.uploadFile(pid, f)).path);
          useUiRequestStore.getState().pushNotification(`已上传 ${f.name}`, "info");
        } catch (err) {
          useUiRequestStore.getState().pushNotification(`${f.name}：${errorMessage(err)}`, "error");
        } finally { if (mounted.current) setPending((n) => Math.max(0, n - 1)); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(UPLOAD_PAR, files.length) }, worker));
    if (uploaded.length && activePid.current === pid) { cache.current.clear(); useWorkspaceStore.getState().invalidate(uploaded); }
  }

  async function confirmDelete() {
    if (!deleteTarget || deleting) return;
    const pid = projectId, target = deleteTarget, seq = ++deleteSeq.current;
    setDeleting(true);
    try {
      await restApi.deleteProjectFile(pid, target.path);
      if (activePid.current === pid) {
        cache.current.clear();
        useMapStore.getState().removeLayersByPath(target.path);
        useWorkspaceStore.getState().invalidate([target.path]);
      }
      useUiRequestStore.getState().pushNotification(`已删除 ${target.name}`, "info");
      if (mounted.current && deleteSeq.current === seq) setDeleteTarget(null);
    } catch (err) {
      useUiRequestStore.getState().pushNotification(`删除失败：${errorMessage(err)}`, "error");
    } finally { if (mounted.current && deleteSeq.current === seq) setDeleting(false); }
  }

  return (
    <DirCache.Provider value={cache.current}>
      <div
        onDragOver={(e) => { e.preventDefault(); if (!dragging) setDragging(true); }}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
        onDrop={(e) => { e.preventDefault(); setDragging(false); void upload(Array.from(e.dataTransfer?.files ?? [])); }}
        className={cn("panel-body min-h-full transition-shadow", dragging && "ring-2 ring-primary ring-inset rounded-3xl")}
      >
        <div className="panel-heading">
          <h2 className="text-lg font-semibold tracking-tight text-foreground">文件</h2>
          <Button variant="secondary" size="sm" aria-label="拖入或选择遥感数据上传" onClick={() => input.current?.click()}><Upload />{pending ? `上传中 ${pending}` : "上传"}</Button>
        </div>
        <input ref={input} type="file" multiple hidden aria-label="选择上传文件" onChange={(e) => { void upload(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
        <div className="-mx-3"><ProjectDirectory projectId={projectId} path="." onOpenMap={onOpenMap} onRequestDelete={setDeleteTarget} /></div>
        <ConfirmDialog open={Boolean(deleteTarget)} title="删除文件" description={`确认删除已上传文件 ${deleteTarget?.name ?? ""}`} body={`删除「${deleteTarget?.name ?? ""}」？`} busy={deleting} busyLabel="正在删除…" onClose={() => setDeleteTarget(null)} onConfirm={() => void confirmDelete()} />
      </div>
    </DirCache.Provider>
  );
}
