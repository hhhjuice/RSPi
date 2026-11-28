import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, FileText, Folder, Pencil, Plus, Trash2, Upload } from "@/components/icons";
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
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { restApi, type SkillItem, type SkillScope } from "@/protocol/rest";
import { useWorkspaceVersion } from "@/stores/workspace-store";
import { errorMessage, useResource } from "./use-resource";

interface SkillFormState {
  editingId: string | null;
  name: string;
  scope: SkillScope;
  description: string;
  autoTrigger: boolean;
  content: string;
}

interface ImportFormState {
  scope: SkillScope;
  mode: "file" | "folder";
  overwrite: boolean;
  files: File[];
}

function emptySkillForm(canWriteProject: boolean): SkillFormState {
  return {
    editingId: null,
    name: "",
    scope: canWriteProject ? "project" : "global",
    description: "",
    autoTrigger: true,
    content: "",
  };
}

export function SkillsSection({ projectId }: { projectId?: string }) {
  const version = useWorkspaceVersion("settings/skills");
  const loadSkills = useCallback(() => restApi.listSkills(projectId), [projectId]);
  const { data, error, reload } = useResource(loadSkills, version);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");

  const [editorOpen, setEditorOpen] = useState(false);
  const [detailStatus, setDetailStatus] = useState<"ready" | "loading" | "failed">("ready");
  const detailRequest = useRef(0);
  const [form, setForm] = useState<SkillFormState | null>(null);
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const [importOpen, setImportOpen] = useState(false);
  const [importForm, setImportForm] = useState<ImportFormState | null>(null);
  const [importError, setImportError] = useState("");
  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const [deletingSkill, setDeletingSkill] = useState<SkillItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const skills = data?.skills ?? [];
  const canWriteProject = Boolean(data?.canWriteProject);

  useEffect(() => {
    const input = folderInputRef.current;
    if (!input) return;
    input.setAttribute("webkitdirectory", "");
    input.setAttribute("directory", "");
  }, [importOpen, importForm?.mode]);

  async function toggleSkill(skill: SkillItem, enabled: boolean) {
    setBusyId(skill.id);
    setNotice("");
    try {
      await restApi.setSkillEnabled(skill.id, enabled, projectId);
      setNotice(enabled ? `已启用技能「${skill.name}」` : `已停用技能「${skill.name}」`);
      reload();
    } catch (e) {
      setNotice(errorMessage(e));
    } finally {
      setBusyId(null);
    }
  }

  function openCreate() {
    setForm(emptySkillForm(canWriteProject));
    setDetailStatus("ready");
    setFormError("");
    setEditorOpen(true);
  }

  function closeEditor() {
    detailRequest.current += 1;
    setEditorOpen(false);
    setForm(null);
  }

  async function openEdit(skill: SkillItem) {
    const request = ++detailRequest.current;
    setEditorOpen(true);
    setDetailStatus("loading");
    setFormError("");
    setForm({
      editingId: skill.id,
      name: skill.name,
      scope: skill.scope,
      description: skill.description,
      autoTrigger: !skill.disableModelInvocation,
      content: "",
    });
    try {
      const detail = await restApi.getSkill(skill.id, projectId);
      if (request !== detailRequest.current) return;
      setForm({
        editingId: detail.id,
        name: detail.name,
        scope: detail.scope,
        description: detail.description,
        autoTrigger: !detail.disableModelInvocation,
        content: detail.content,
      });
      setDetailStatus("ready");
    } catch (e) {
      if (request !== detailRequest.current) return;
      setFormError(errorMessage(e));
      setDetailStatus("failed");
    }
  }

  async function saveSkill(event: React.FormEvent) {
    event.preventDefault();
    if (!form || submitting || detailStatus !== "ready") return;
    const name = form.name.trim();
    const description = form.description.trim();
    if (!form.editingId && !name) {
      setFormError("请输入技能名称");
      return;
    }
    if (!description) {
      setFormError("请输入技能描述");
      return;
    }

    setSubmitting(true);
    setFormError("");
    setNotice("");
    try {
      if (form.editingId) {
        await restApi.updateSkill(form.editingId, {
          description,
          content: form.content,
          disableModelInvocation: !form.autoTrigger,
          ...(projectId ? { projectId } : {}),
        });
        setNotice(`已更新技能「${form.name}」`);
      } else {
        await restApi.createSkill({
          name,
          description,
          content: form.content,
          disableModelInvocation: !form.autoTrigger,
          scope: form.scope,
          ...(form.scope === "project" && projectId ? { projectId } : {}),
        });
        setNotice(`已新建技能「${name}」`);
      }
      closeEditor();
      reload();
    } catch (e) {
      setFormError(errorMessage(e));
    } finally {
      setSubmitting(false);
    }
  }

  function openImport() {
    setImportForm({
      scope: canWriteProject ? "project" : "global",
      mode: "folder",
      overwrite: false,
      files: [],
    });
    setImportError("");
    setImportOpen(true);
  }

  async function submitImport(event: React.FormEvent) {
    event.preventDefault();
    if (!importForm || importing) return;
    if (importForm.files.length === 0) {
      setImportError(importForm.mode === "file" ? "请选择技能文件" : "请选择技能文件夹");
      return;
    }

    const body = new FormData();
    body.append("scope", importForm.scope);
    if (importForm.scope === "project" && projectId) {
      body.append("projectId", projectId);
    }
    if (importForm.overwrite) {
      body.append("overwrite", "true");
    }
    for (const file of importForm.files) {
      const relPath =
        importForm.mode === "folder" && file.webkitRelativePath
          ? file.webkitRelativePath
          : file.name;
      body.append("paths", relPath);
      body.append("files", file, file.name);
    }

    setImporting(true);
    setImportError("");
    setNotice("");
    try {
      const created = await restApi.importSkill(body);
      setNotice(`已导入技能「${created.name}」`);
      setImportOpen(false);
      setImportForm(null);
      reload();
    } catch (e) {
      setImportError(errorMessage(e));
    } finally {
      setImporting(false);
    }
  }

  async function confirmDelete() {
    if (!deletingSkill || deleting) return;
    setDeleting(true);
    setNotice("");
    try {
      await restApi.deleteSkill(deletingSkill.id, projectId);
      setNotice(`已删除技能「${deletingSkill.name}」`);
      setDeletingSkill(null);
      reload();
    } catch (e) {
      setNotice(errorMessage(e));
      setDeletingSkill(null);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <div className="flex min-h-9 items-center justify-between gap-4">
        <h4 className="text-base font-medium text-foreground">
          技能
          {skills.length > 0 && (
            <span className="ml-2 text-sm font-normal text-muted-foreground">{skills.length}</span>
          )}
        </h4>
        <div className="flex shrink-0 items-center gap-2">
          <Button size="sm" variant="ghost" onClick={openImport} disabled={!data}>
            <Upload />
            导入
          </Button>
          <Button size="sm" variant="secondary" onClick={openCreate} disabled={!data}>
            <Plus />
            新建技能
          </Button>
        </div>
      </div>

      {error && (
        <div role="alert" className="flex items-center gap-2 text-sm text-foreground">
          <AlertCircle className="text-destructive" />
          <span className="min-w-0 break-words">{error}</span>
          <button
            type="button"
            onClick={reload}
            className="shrink-0 font-medium text-primary hover:text-primary-hover cursor-pointer"
          >
            重试
          </button>
        </div>
      )}

      {!data && !error ? (
        <p className="text-sm text-muted-foreground">加载中…</p>
      ) : skills.length === 0 ? (
        <p className="text-sm text-muted-foreground">暂无技能</p>
      ) : (
        <div className="flex flex-col gap-2">
          {skills.map((skill) => {
            const tags = [
              skill.scope === "project" ? "当前项目" : "全局",
              skill.disableModelInvocation ? "仅手动调用" : null,
              skill.shadowedByProject ? "已被项目覆盖" : null,
            ].filter(Boolean);
            const detailParts = [
              skill.description || null,
              skill.fileCount > 1 ? `${skill.fileCount} 个文件` : null,
            ].filter(Boolean);

            return (
              <div
                key={skill.id}
                className="group -mx-3 flex min-h-14 items-center justify-between gap-4 rounded-xl px-3 py-2 transition-colors hover:bg-fill"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-3">
                    <span className="truncate text-base font-medium text-foreground">{skill.name}</span>
                    {tags.map((tag) => (
                      <span key={tag} className="shrink-0 text-sm text-muted-foreground">
                        {tag}
                      </span>
                    ))}
                  </div>
                  {detailParts.length > 0 && (
                    <p className="truncate text-sm text-muted-foreground" title={skill.description}>
                      {detailParts.join(" · ")}
                    </p>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {(skill.editable || skill.deletable) && (
                    <div className="flex items-center gap-1">
                      {skill.editable && (
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          className="reveal hover:bg-fill-strong"
                          aria-label={`编辑技能 ${skill.name}`}
                          onClick={() => void openEdit(skill)}
                        >
                          <Pencil />
                        </Button>
                      )}
                      {skill.deletable && (
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          className="reveal hover:bg-fill-strong"
                          aria-label={`删除技能 ${skill.name}`}
                          onClick={() => setDeletingSkill(skill)}
                        >
                          <Trash2 />
                        </Button>
                      )}
                    </div>
                  )}
                  <Switch
                    aria-label={`${skill.enabled ? "停用" : "启用"}技能 ${skill.name}`}
                    checked={skill.enabled}
                    disabled={!skill.toggleable || busyId !== null}
                    onCheckedChange={(checked) => void toggleSkill(skill, checked)}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {notice && (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      )}

      {/* 新建 / 编辑技能对话框 */}
      <Dialog
        open={editorOpen}
        onOpenChange={(open) => {
          if (!open && !submitting) closeEditor();
        }}
      >
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{form?.editingId ? `编辑技能 · ${form.name}` : "新建技能"}</DialogTitle>
            <DialogDescription>
              {form?.editingId ? "编辑技能配置与指令" : "新建技能配置与指令"}
            </DialogDescription>
          </DialogHeader>

          {form && (
            <form onSubmit={(e) => void saveSkill(e)} className="flex flex-col gap-6">
              {formError && (
                <div role="alert" className="flex items-center gap-2 text-sm text-foreground">
                  <AlertCircle className="text-destructive" />
                  <span className="min-w-0 break-words">{formError}</span>
                </div>
              )}

              <div className="flex flex-col gap-4">
                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">名称</label>
                  <Input
                    aria-label="技能名称"
                    disabled={Boolean(form.editingId)}
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="flood-mapping"
                    className="font-mono"
                  />
                </div>

                {!form.editingId && canWriteProject && (
                  <div className="flex items-center justify-between gap-4">
                    <span className="text-sm font-medium text-foreground">范围</span>
                    <div className="flex items-center gap-6" role="group" aria-label="技能保存范围">
                      {(
                        [
                          ["project", "仅当前项目"],
                          ["global", "全局"],
                        ] as const
                      ).map(([scope, label]) => (
                        <button
                          key={scope}
                          type="button"
                          aria-pressed={form.scope === scope}
                          onClick={() => setForm({ ...form, scope })}
                          className={cn(
                            "h-10 text-sm transition-colors cursor-pointer",
                            form.scope === scope
                              ? "font-medium text-foreground"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">描述</label>
                  <Input
                    aria-label="技能描述"
                    disabled={detailStatus !== "ready"}
                    value={form.description}
                    onChange={(e) => setForm({ ...form, description: e.target.value })}
                  />
                </div>

                <div className="flex items-center justify-between gap-4">
                  <span className="text-sm font-medium text-foreground">允许自动触发</span>
                  <Switch
                    aria-label="允许自动触发"
                    checked={form.autoTrigger}
                    disabled={detailStatus !== "ready"}
                    onCheckedChange={(autoTrigger) => setForm({ ...form, autoTrigger })}
                  />
                </div>

                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-foreground">技能指令</label>
                  <Textarea
                    aria-label="技能指令"
                    rows={8}
                    disabled={detailStatus !== "ready"}
                    value={form.content}
                    onChange={(e) => setForm({ ...form, content: e.target.value })}
                    placeholder={detailStatus === "loading" ? "加载中…" : undefined}
                  />
                </div>
              </div>

              <DialogFooter>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={submitting}
                  onClick={closeEditor}
                >
                  取消
                </Button>
                <Button type="submit" disabled={submitting || detailStatus !== "ready"}>
                  {submitting ? "保存中…" : form.editingId ? "保存" : "确认新建"}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* 导入技能对话框 */}
      <Dialog
        open={importOpen}
        onOpenChange={(open) => {
          if (!open && !importing) {
            setImportOpen(false);
            setImportForm(null);
          }
        }}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>导入技能</DialogTitle>
            <DialogDescription>从本地文件或文件夹导入技能</DialogDescription>
          </DialogHeader>

          {importForm && (
            <form onSubmit={(e) => void submitImport(e)} className="flex flex-col gap-6">
              {importError && (
                <div role="alert" className="flex items-center gap-2 text-sm text-foreground">
                  <AlertCircle className="text-destructive" />
                  <span className="min-w-0 break-words">{importError}</span>
                </div>
              )}

              <div className="flex flex-col gap-4">
                {canWriteProject && (
                  <div className="flex items-center justify-between gap-4">
                    <span className="text-sm font-medium text-foreground">导入范围</span>
                    <div className="flex items-center gap-6" role="group" aria-label="技能导入范围">
                      {(
                        [
                          ["project", "仅当前项目"],
                          ["global", "全局"],
                        ] as const
                      ).map(([scope, label]) => (
                        <button
                          key={scope}
                          type="button"
                          aria-pressed={importForm.scope === scope}
                          onClick={() => setImportForm({ ...importForm, scope })}
                          className={cn(
                            "h-10 text-sm transition-colors cursor-pointer",
                            importForm.scope === scope
                              ? "font-medium text-foreground"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="flex items-center justify-between gap-4">
                  <span className="text-sm font-medium text-foreground">导入方式</span>
                  <div className="flex items-center gap-6" role="group" aria-label="技能导入方式">
                    {(
                      [
                        ["folder", "技能文件夹"],
                        ["file", "单个文件"],
                      ] as const
                    ).map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={importForm.mode === mode}
                        onClick={() => {
                          setImportForm({ ...importForm, mode, files: [] });
                          setImportError("");
                        }}
                        className={cn(
                          "h-10 text-sm transition-colors cursor-pointer",
                          importForm.mode === mode
                            ? "font-medium text-foreground"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  {importForm.mode === "file" ? (
                    <>
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept=".md,text/markdown"
                        aria-label="选择技能文件"
                        className="sr-only"
                        onChange={(e) => {
                          const selected = Array.from(e.target.files ?? []);
                          setImportForm({ ...importForm, files: selected });
                          setImportError("");
                        }}
                      />
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <FileText />
                        {importForm.files.length > 0 ? importForm.files[0].name : "选择 Markdown 文件"}
                      </Button>
                    </>
                  ) : (
                    <>
                      <input
                        ref={folderInputRef}
                        type="file"
                        multiple
                        aria-label="选择技能文件夹"
                        className="sr-only"
                        onChange={(e) => {
                          const selected = Array.from(e.target.files ?? []);
                          setImportForm({ ...importForm, files: selected });
                          setImportError("");
                        }}
                      />
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() => folderInputRef.current?.click()}
                      >
                        <Folder />
                        {importForm.files.length > 0
                          ? `已选择 ${importForm.files.length} 个文件`
                          : "选择技能文件夹"}
                      </Button>
                    </>
                  )}
                </div>

                <div className="flex items-center justify-between gap-4">
                  <span className="text-sm font-medium text-foreground">覆盖同名技能</span>
                  <Switch
                    aria-label="覆盖同名技能"
                    checked={importForm.overwrite}
                    disabled={importing}
                    onCheckedChange={(overwrite) => setImportForm({ ...importForm, overwrite })}
                  />
                </div>
              </div>

              <DialogFooter>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={importing}
                  onClick={() => {
                    setImportOpen(false);
                    setImportForm(null);
                  }}
                >
                  取消
                </Button>
                <Button type="submit" disabled={importing || importForm.files.length === 0}>
                  {importing ? "导入中…" : "确认导入"}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* 删除技能确认 */}
      <Dialog
        open={Boolean(deletingSkill)}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeletingSkill(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>删除技能</DialogTitle>
            <DialogDescription>确认删除所选技能</DialogDescription>
          </DialogHeader>
          <DialogBody>删除技能「{deletingSkill?.name}」？</DialogBody>
          <DialogFooter>
            <Button variant="secondary" disabled={deleting} onClick={() => setDeletingSkill(null)}>
              取消
            </Button>
            <Button variant="destructive" disabled={deleting} onClick={() => void confirmDelete()}>
              {deleting ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
