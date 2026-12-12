import { createContext, type FormEvent, type ReactNode, useContext, useEffect, useState } from "react";
import { AlertCircle, Plus, Trash2, X } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { SlidingIndicator } from "@/components/ui/sliding-indicator";
import { cn } from "@/lib/utils";
import type { ModelListEntry } from "@/protocol/rest";
import { useStableRowKeys } from "./use-resource";

export const SettingsDraftsContext = createContext<Map<string, unknown> | null>(null);

export function usePersistedDraft<T>(key: string) {
  const drafts = useContext(SettingsDraftsContext);
  const [draft, setDraft] = useState<T | null>(() => (drafts?.get(key) as T | undefined) ?? null);
  useEffect(() => {
    if (!drafts) return;
    if (draft !== null) drafts.set(key, draft);
    else drafts.delete(key);
  }, [drafts, key, draft]);
  return [draft, setDraft] as const;
}

export interface SettingsPageProps { title: string; actions?: ReactNode; children: ReactNode }

export function SettingsPage({ title, actions, children }: SettingsPageProps) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-4 p-4 sm:pl-10 sm:pr-24 sm:pt-6">
        <h3 className="text-lg font-semibold text-foreground">{title}</h3>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-4 pb-10 pt-4 sm:px-10">
        <div className="flex min-w-0 flex-col gap-12">{children}</div>
      </div>
    </div>
  );
}

export const SettingsAlert = ({ message, onRetry, className }: { message: string; onRetry?: () => void; className?: string }) => (
  <div role="alert" className={cn("flex items-center gap-2 text-sm text-foreground", className)}>
    <AlertCircle className="text-destructive" />
    <span className="min-w-0 break-words">{message}</span>
    {onRetry && <button type="button" onClick={onRetry} className="shrink-0 font-medium text-primary hover:text-primary-hover cursor-pointer">重试</button>}
  </div>
);

export const Field = ({ label, right, children }: { label: string; right?: ReactNode; children: ReactNode }) => (
  <div className="flex flex-col gap-2">
    {right ? (
      <div className="flex items-center justify-between gap-4"><label className="text-sm font-medium text-foreground">{label}</label>{right}</div>
    ) : (
      <label className="text-sm font-medium text-foreground">{label}</label>
    )}
    {children}
  </div>
);

export const SelectField = ({
  label, ariaLabel, value, options, onChange, disabled, placeholder,
}: {
  label?: string; ariaLabel: string; value?: string; options: ReadonlyArray<{ value: string; label: string }>;
  onChange: (v: string) => void; disabled?: boolean; placeholder?: string;
}) => {
  const el = (
    <Select value={value} disabled={disabled} onValueChange={onChange}>
      <SelectTrigger aria-label={ariaLabel}><SelectValue placeholder={placeholder} /></SelectTrigger>
      <SelectContent>{options.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
    </Select>
  );
  return label ? <Field label={label}>{el}</Field> : el;
};

export function InlineChoice<T extends string>({
  ariaLabel, value, options, onChange, role = "group", disabled, className,
}: {
  ariaLabel: string; value: T; options: ReadonlyArray<{ value: T; label: string; disabled?: boolean }>;
  onChange: (v: T) => void; role?: "group" | "radiogroup"; disabled?: boolean; className?: string;
}) {
  const isRadio = role === "radiogroup";
  return (
    <div role={role} aria-label={ariaLabel} className={cn("segments flex flex-wrap items-center", className)}>
      <SlidingIndicator selector='[aria-pressed="true"],[aria-checked="true"]' />
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          role={isRadio ? "radio" : undefined}
          aria-checked={isRadio ? opt.value === value : undefined}
          aria-pressed={isRadio ? undefined : opt.value === value}
          disabled={disabled || opt.disabled}
          onClick={() => onChange(opt.value)}
          className={cn(
            "h-8 rounded-full px-3 text-sm transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-40",
            opt.value === value ? "font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export const ChoiceRow = <T extends string>({ label, ...rest }: { label: string } & Parameters<typeof InlineChoice<T>>[0]) => (
  <div className="flex flex-wrap items-center justify-between gap-4">
    <span className="text-sm font-medium text-foreground">{label}</span>
    <InlineChoice {...rest} />
  </div>
);

export const ToggleRow = ({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled?: boolean; onChange: (v: boolean) => void }) => (
  <div className="flex items-center justify-between gap-4">
    <span className="text-sm font-medium text-foreground">{label}</span>
    <Switch aria-label={label} checked={checked} disabled={disabled} onCheckedChange={onChange} />
  </div>
);

export interface KvRow { key: string; value: string; preserved?: boolean }

export function kvRowsToRecord(rows: readonly KvRow[]): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const r of rows) if (r.key.trim()) out[r.key.trim()] = r.value;
  return out;
}

export function KvListEditor({
  title, rows, onChange, keyAria, valueAria, removeAria, keyPlaceholder, valuePlaceholder, useTrashIcon = false,
}: {
  title: string; rows: readonly KvRow[]; onChange: (next: KvRow[]) => void;
  keyAria: string; valueAria: string; removeAria: string; keyPlaceholder: string; valuePlaceholder: string; useTrashIcon?: boolean;
}) {
  const { getKey, replaceRow } = useStableRowKeys<KvRow>("kv");
  const patch = (idx: number, p: Partial<KvRow>) => onChange(rows.map((r, i) => (i === idx ? replaceRow(r, { ...r, ...p }) : r)));
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-4">
        <span className="text-sm font-medium text-foreground">{title}</span>
        <Button size="xs" variant="ghost" onClick={() => onChange([...rows, { key: "", value: "" }])}><Plus />添加</Button>
      </div>
      {rows.map((row, idx) => (
        <div key={getKey(row)} className="group flex items-center gap-2">
          <Input aria-label={`${keyAria} ${idx + 1}`} value={row.key} onChange={(e) => patch(idx, { key: e.target.value, preserved: false })} placeholder={keyPlaceholder} className="w-40 font-mono" />
          <Input aria-label={`${valueAria} ${idx + 1}`} value={row.value} onChange={(e) => patch(idx, { value: e.target.value })} placeholder={row.preserved ? "••••" : valuePlaceholder} className="min-w-0 flex-1 font-mono" />
          <Button size="icon-sm" variant="ghost" className="reveal shrink-0" aria-label={`${removeAria} ${idx + 1}`} onClick={() => onChange(rows.filter((_, i) => i !== idx))}>
            {useTrashIcon ? <Trash2 /> : <X />}
          </Button>
        </div>
      ))}
    </div>
  );
}

export const RevealBtn = ({ label, title, disabled, onClick, children }: { label: string; title?: string; disabled?: boolean; onClick: () => void; children: ReactNode }) => (
  <Button size="icon-sm" variant="ghost" className="reveal hover:bg-fill-strong" disabled={disabled} aria-label={label} title={title} onClick={onClick}>{children}</Button>
);

export const CrudSection = ({
  title, count, actions, error, onRetry, loading, emptyText, notice, children,
}: {
  title: string; count: number; actions?: ReactNode; error?: string; onRetry?: () => void;
  loading: boolean; emptyText: string; notice?: string; children: ReactNode;
}) => (
  <section className="flex min-w-0 flex-col gap-4">
    <div className="flex min-h-9 items-center justify-between gap-4">
      <h4 className="text-base font-medium text-foreground">
        {title}
        {count > 0 && <span className="ml-2 text-sm font-normal text-muted-foreground">{count}</span>}
      </h4>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
    {error && <SettingsAlert message={error} onRetry={onRetry} />}
    {loading ? <p className="text-sm text-muted-foreground">加载中…</p> : count === 0 ? <p className="text-sm text-muted-foreground">{emptyText}</p> : <div className="flex flex-col gap-2">{children}</div>}
    {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
  </section>
);

export const ResourceRow = ({ title, meta, subtitle, subtitleTitle, actions }: { title: ReactNode; meta?: ReactNode; subtitle?: string; subtitleTitle?: string; actions?: ReactNode }) => (
  <div className="group -mx-3 flex min-h-14 items-center justify-between gap-4 rounded-xl px-3 py-2 transition-colors hover:bg-fill">
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-3"><span className="truncate text-base font-medium text-foreground">{title}</span>{meta}</div>
      {subtitle && <p className="truncate text-sm text-muted-foreground" title={subtitleTitle}>{subtitle}</p>}
    </div>
    {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
  </div>
);

export const SaveBar = ({ notice, disabled, busy, onSave, label = "保存", busyLabel = "保存" }: { notice: string; disabled: boolean; busy?: boolean; onSave: () => void; label?: string; busyLabel?: string }) => (
  <div className="flex items-center justify-end gap-4">
    <span role="status" className="min-w-0 flex-1 text-sm text-muted-foreground">{notice}</span>
    <Button disabled={disabled || busy} onClick={onSave}>{busy ? busyLabel : label}</Button>
  </div>
);

export const ConfirmDialog = ({ open, title, description, body, busy, busyLabel = "删除中…", onClose, onConfirm }: {
  open: boolean; title: string; description: string; body: ReactNode; busy: boolean; busyLabel?: string; onClose: () => void; onConfirm: () => void;
}) => (
  <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
    <DialogContent className="max-w-sm">
      <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></DialogHeader>
      <DialogBody>{body}</DialogBody>
      <DialogFooter>
        <Button variant="secondary" disabled={busy} onClick={onClose}>取消</Button>
        <Button variant="destructive" disabled={busy} onClick={onConfirm}>{busy ? busyLabel : "确认删除"}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
);

export const FormDialog = ({
  open, title, description, error, maxWidth = "max-w-xl", submitting, submitLabel, busyLabel = "保存中…", submitDisabled, onClose, onSubmit, children,
}: {
  open: boolean; title: string; description: string; error?: string; maxWidth?: string;
  submitting: boolean; submitLabel: string; busyLabel?: string; submitDisabled?: boolean;
  onClose: () => void; onSubmit: (e: FormEvent) => void; children: ReactNode;
}) => (
  <Dialog open={open} onOpenChange={(next) => { if (!next && !submitting) onClose(); }}>
    <DialogContent className={maxWidth}>
      <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></DialogHeader>
      {open && (
        <form onSubmit={onSubmit} className="flex flex-col gap-6">
          {error && <SettingsAlert message={error} />}
          {children}
          <DialogFooter>
            <Button variant="secondary" disabled={submitting} onClick={onClose}>取消</Button>
            <Button type="submit" disabled={submitting || submitDisabled}>{submitting ? busyLabel : submitLabel}</Button>
          </DialogFooter>
        </form>
      )}
    </DialogContent>
  </Dialog>
);

export const formatModelLabel = (m: ModelListEntry, providerName: string) =>
  m.name && m.name !== m.id ? `${m.name} (${providerName})` : `${providerName} / ${m.id}`;
