import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { FileText, Folder, Pencil, Plus, Trash2, Upload } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { restApi, type SkillItem, type SkillScope } from "@/protocol/rest";
import { useWorkspaceVersion } from "@/stores/workspace-store";
import { ChoiceRow, ConfirmDialog, CrudSection, Field, FormDialog, ResourceRow, RevealBtn, ToggleRow } from "./settings-page";
import { errorMessage, runAsync, useResource } from "./use-resource";

const SCOPE_OPTS = [{ value: "project", label: "仅当前项目" }, { value: "global", label: "全局" }] as const;
const IMPORT_MODES = [{ value: "folder", label: "技能文件夹" }, { value: "file", label: "单个文件" }] as const;

interface SkillForm { editingId: string | null; name: string; scope: SkillScope; description: string; autoTrigger: boolean; content: string }
interface ImportForm { scope: SkillScope; mode: "file" | "folder"; overwrite: boolean; files: File[] }

export function SkillsSection({ projectId }: { projectId?: string }) {
  const version = useWorkspaceVersion("settings/skills");
  const loadSkills = useCallback(() => restApi.listSkills(projectId), [projectId]);
  const { data, error, reload } = useResource(loadSkills, version);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [detailStatus, setDetailStatus] = useState<"ready" | "loading" | "failed">("ready");
  const detailReq = useRef(0);
  const [form, setForm] = useState<SkillForm | null>(null);
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const [importForm, setImportForm] = useState<ImportForm | null>(null);
  const [importError, setImportError] = useState("");
  const [importing, setImporting] = useState(false);
  const importInputRef = useRef<HTMLInputElement>(null);

  const [deletingSkill, setDeletingSkill] = useState<SkillItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const skills = data?.skills ?? [];
  const canWriteProject = Boolean(data?.canWriteProject);
  const closeEditor = () => { detailReq.current += 1; setForm(null); };

  useEffect(() => {
    const el = importInputRef.current;
    if (!el) return;
    if (importForm?.mode === "folder") { el.setAttribute("webkitdirectory", ""); el.setAttribute("directory", ""); }
    else { el.removeAttribute("webkitdirectory"); el.removeAttribute("directory"); }
  }, [importForm?.mode, Boolean(importForm)]);

  async function openEdit(s: SkillItem) {
    const req = ++detailReq.current;
    setDetailStatus("loading"); setFormError("");
    setForm({ editingId: s.id, name: s.name, scope: s.scope, description: s.description, autoTrigger: !s.disableModelInvocation, content: "" });
    try {
      const d = await restApi.getSkill(s.id, projectId);
      if (req !== detailReq.current) return;
      setForm({ editingId: d.id, name: d.name, scope: d.scope, description: d.description, autoTrigger: !d.disableModelInvocation, content: d.content });
      setDetailStatus("ready");
    } catch (e) {
      if (req !== detailReq.current) return;
      setFormError(errorMessage(e)); setDetailStatus("failed");
    }
  }

  async function saveSkill(e: FormEvent) {
    e.preventDefault();
    if (!form || submitting || detailStatus !== "ready") return;
    const name = form.name.trim(), description = form.description.trim();
    if (!form.editingId && !name) return setFormError("请输入技能名称");
    if (!description) return setFormError("请输入技能描述");

    await runAsync(setSubmitting, setFormError, async () => {
      if (form.editingId) {
        await restApi.updateSkill(form.editingId, { description, content: form.content, disableModelInvocation: !form.autoTrigger, ...(projectId ? { projectId } : {}) });
        setNotice(`已更新技能「${form.name}」`);
      } else {
        await restApi.createSkill({ name, description, content: form.content, disableModelInvocation: !form.autoTrigger, scope: form.scope, ...(form.scope === "project" && projectId ? { projectId } : {}) });
        setNotice(`已新建技能「${name}」`);
      }
      closeEditor();
      reload();
    });
  }

  async function submitImport(e: FormEvent) {
    e.preventDefault();
    if (!importForm || importing) return;
    if (!importForm.files.length) return setImportError(importForm.mode === "file" ? "请选择技能文件" : "请选择技能文件夹");
    const body = new FormData();
    body.append("scope", importForm.scope);
    if (importForm.scope === "project" && projectId) body.append("projectId", projectId);
    if (importForm.overwrite) body.append("overwrite", "true");
    for (const f of importForm.files) {
      body.append("paths", importForm.mode === "folder" && f.webkitRelativePath ? f.webkitRelativePath : f.name);
      body.append("files", f, f.name);
    }
    await runAsync(setImporting, setImportError, async () => {
      const created = await restApi.importSkill(body);
      setNotice(`已导入技能「${created.name}」`);
      setImportForm(null);
      reload();
    });
  }

  async function confirmDelete() {
    if (!deletingSkill || deleting) return;
    const s = deletingSkill;
    await runAsync(setDeleting, setNotice, async () => {
      await restApi.deleteSkill(s.id, projectId);
      setNotice(`已删除技能「${s.name}」`);
      reload();
    });
    setDeletingSkill(null);
  }

  return (
    <>
      <CrudSection
        title="技能" count={skills.length} error={error} onRetry={reload}
        loading={!data && !error} emptyText="暂无技能" notice={notice}
        actions={
          <>
            <Button size="sm" variant="ghost" disabled={!data} onClick={() => { setImportError(""); setImportForm({ scope: canWriteProject ? "project" : "global", mode: "folder", overwrite: false, files: [] }); }}><Upload />导入</Button>
            <Button size="sm" variant="secondary" disabled={!data} onClick={() => { setDetailStatus("ready"); setFormError(""); setForm({ editingId: null, name: "", scope: canWriteProject ? "project" : "global", description: "", autoTrigger: true, content: "" }); }}><Plus />新建技能</Button>
          </>
        }
      >
        {skills.map((s) => (
          <ResourceRow
            key={s.id} title={s.name} subtitleTitle={s.description}
            meta={[s.scope === "project" ? "当前项目" : "全局", s.disableModelInvocation ? "仅手动调用" : null, s.shadowedByProject ? "已被项目覆盖" : null].filter(Boolean).map((tag) => <span key={tag} className="shrink-0 text-sm text-muted-foreground">{tag}</span>)}
            subtitle={[s.description || null, s.fileCount > 1 ? `${s.fileCount} 个文件` : null].filter(Boolean).join(" · ")}
            actions={
              <>
                {(s.editable || s.deletable) && (
                  <div className="flex items-center gap-1">
                    {s.editable && <RevealBtn label={`编辑技能 ${s.name}`} onClick={() => void openEdit(s)}><Pencil /></RevealBtn>}
                    {s.deletable && <RevealBtn label={`删除技能 ${s.name}`} onClick={() => setDeletingSkill(s)}><Trash2 /></RevealBtn>}
                  </div>
                )}
                <Switch
                  aria-label={`${s.enabled ? "停用" : "启用"}技能 ${s.name}`} checked={s.enabled} disabled={!s.toggleable || busyId !== null}
                  onCheckedChange={(c) => void runAsync((b) => setBusyId(b ? s.id : null), setNotice, async () => {
                    await restApi.setSkillEnabled(s.id, c, projectId);
                    setNotice(`${c ? "已启用" : "已停用"}技能「${s.name}」`);
                    reload();
                  })}
                />
              </>
            }
          />
        ))}
      </CrudSection>

      <FormDialog
        open={Boolean(form)} title={form?.editingId ? `编辑技能 · ${form.name}` : "新建技能"}
        description={form?.editingId ? "编辑技能配置与指令" : "新建技能配置与指令"} error={formError}
        submitting={submitting} submitLabel={form?.editingId ? "保存" : "确认新建"} submitDisabled={detailStatus !== "ready"}
        onClose={closeEditor} onSubmit={(e) => void saveSkill(e)}
      >
        {form && (
          <div className="flex flex-col gap-4">
            <Field label="名称"><Input aria-label="技能名称" disabled={Boolean(form.editingId)} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="flood-mapping" className="font-mono" /></Field>
            {!form.editingId && canWriteProject && <ChoiceRow label="范围" ariaLabel="技能保存范围" value={form.scope} options={SCOPE_OPTS} onChange={(scope) => setForm({ ...form, scope })} />}
            <Field label="描述"><Input aria-label="技能描述" disabled={detailStatus !== "ready"} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
            <ToggleRow label="允许自动触发" checked={form.autoTrigger} disabled={detailStatus !== "ready"} onChange={(autoTrigger) => setForm({ ...form, autoTrigger })} />
            <Field label="技能指令"><Textarea aria-label="技能指令" rows={8} disabled={detailStatus !== "ready"} value={form.content} onChange={(e) => setForm({ ...form, content: e.target.value })} placeholder={detailStatus === "loading" ? "加载中…" : undefined} /></Field>
          </div>
        )}
      </FormDialog>

      <FormDialog
        open={Boolean(importForm)} title="导入技能" description="从本地文件或文件夹导入技能" maxWidth="max-w-lg"
        error={importError} submitting={importing} submitLabel="确认导入" busyLabel="导入中…"
        submitDisabled={!importForm?.files.length} onClose={() => setImportForm(null)} onSubmit={(e) => void submitImport(e)}
      >
        {importForm && (
          <div className="flex flex-col gap-4">
            {canWriteProject && <ChoiceRow label="导入范围" ariaLabel="技能导入范围" value={importForm.scope} options={SCOPE_OPTS} onChange={(scope) => setImportForm({ ...importForm, scope })} />}
            <ChoiceRow label="导入方式" ariaLabel="技能导入方式" value={importForm.mode} options={IMPORT_MODES} onChange={(mode) => { setImportForm({ ...importForm, mode, files: [] }); setImportError(""); }} />
            <div className="flex flex-col gap-2">
              <input
                key={importForm.mode} ref={importInputRef} type="file"
                accept={importForm.mode === "file" ? ".md,text/markdown" : undefined} multiple={importForm.mode === "folder"}
                aria-label={importForm.mode === "file" ? "选择技能文件" : "选择技能文件夹"} className="sr-only"
                onChange={(e) => { setImportForm({ ...importForm, files: Array.from(e.target.files ?? []) }); setImportError(""); e.target.value = ""; }}
              />
              <Button variant="secondary" onClick={() => importInputRef.current?.click()}>
                {importForm.mode === "file" ? <FileText /> : <Folder />}
                {importForm.files.length ? (importForm.mode === "file" ? importForm.files[0].name : `已选择 ${importForm.files.length} 个文件`) : importForm.mode === "file" ? "选择 Markdown 文件" : "选择技能文件夹"}
              </Button>
            </div>
            <ToggleRow label="覆盖同名技能" checked={importForm.overwrite} disabled={importing} onChange={(overwrite) => setImportForm({ ...importForm, overwrite })} />
          </div>
        )}
      </FormDialog>

      <ConfirmDialog open={Boolean(deletingSkill)} title="删除技能" description="确认删除所选技能" body={`删除技能「${deletingSkill?.name ?? ""}」？`} busy={deleting} onClose={() => setDeletingSkill(null)} onConfirm={() => void confirmDelete()} />
    </>
  );
}
