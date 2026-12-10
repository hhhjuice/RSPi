import { useEffect, useState } from "react";
import { ExternalLink, Eye, EyeOff } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { restApi, type MapSettingsUpdatePayload, type TiandituStyle } from "@/protocol/rest";
import { useMapStore } from "@/stores/map-store";
import { useWorkspaceStore, useWorkspaceVersion } from "@/stores/workspace-store";
import { SaveBar, SettingsAlert, SettingsPage, usePersistedDraft } from "./settings-page";
import { runAsync, useResource } from "./use-resource";

const TIANDITU_URL = "http://lbs.tianditu.gov.cn";
const STYLES: ReadonlyArray<{ value: TiandituStyle; label: string; desc: string }> = [
  { value: "img", label: "影像", desc: "卫星影像与中文注记" },
  { value: "vec", label: "矢量", desc: "矢量道路与中文注记" },
];
type MapDraft = { token: string | null; style: TiandituStyle | null };

export function MapSettings() {
  const { data, error, reload, mutate } = useResource(restApi.getMapSettings, useWorkspaceVersion("settings/map"));
  const [draft, setDraft] = usePersistedDraft<MapDraft>("map");
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  useEffect(() => { if (data) useMapStore.getState().applyMapSettings(data); }, [data]);

  const savedToken = data?.tiandituTokenSource === "config" ? (data.tiandituToken ?? "") : "";
  const savedStyle: TiandituStyle = data?.tiandituStyle ?? "img";
  const tokenDraft = draft?.token ?? null;
  const styleDraft = draft?.style ?? null;
  const tokenDirty = tokenDraft !== null && tokenDraft.trim() !== savedToken;
  const styleDirty = styleDraft !== null && styleDraft !== savedStyle;
  const hasEffectiveKey = Boolean(data?.tiandituToken || useMapStore.getState().tiandituToken);

  const patch = (p: MapSettingsUpdatePayload, msg: string, syncStyle: boolean, clearKey = false) =>
    void runAsync(setBusy, setNotice, async () => {
      const updated = await restApi.setMapSettings(p);
      mutate(updated);
      useMapStore.getState().applyMapSettings(updated, syncStyle ? { syncDefaultStyle: true } : undefined);
      useWorkspaceStore.getState().invalidate(["settings/map"], false);
      setDraft((cur) => (clearKey && cur?.style ? { token: null, style: cur.style } : null));
      if (clearKey) setShowKey(false);
      setNotice(msg);
    });

  return (
    <SettingsPage title="地图">
      {error && <SettingsAlert message={error} onRetry={reload} />}
      <section className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h4 className="text-base font-medium text-foreground">天地图 API Key</h4>
            {data && <Badge variant={hasEffectiveKey ? "secondary" : "outline"}>{hasEffectiveKey ? "已配置" : "未配置"}</Badge>}
          </div>
          <a href={TIANDITU_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sm font-medium text-primary transition-colors hover:text-primary-hover">
            申请 API Key<ExternalLink />
          </a>
        </div>
        <div className="flex items-center gap-3">
          <div className="relative min-w-0 flex-1">
            <Input
              type={showKey ? "text" : "password"} aria-label="天地图 API Key" value={tokenDraft ?? savedToken}
              disabled={!data || busy} autoComplete="off" spellCheck={false} className="pr-11 font-mono"
              placeholder={data?.tiandituTokenSource === "env" ? "已使用默认凭证，输入新 Key 可覆盖" : "请输入天地图浏览器端 API Key"}
              onChange={(e) => { setDraft({ token: e.target.value, style: styleDraft }); setNotice(""); }}
            />
            <Button size="icon-sm" variant="ghost" disabled={!data || busy} aria-label={showKey ? "隐藏 API Key" : "显示 API Key"} aria-pressed={showKey} onClick={() => setShowKey((v) => !v)} className="absolute right-1 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
              {showKey ? <EyeOff /> : <Eye />}
            </Button>
          </div>
          {data?.tiandituTokenSource === "config" && (
            <Button variant="secondary" disabled={busy} onClick={() => patch({ tiandituToken: null }, "已清除天地图 API Key", false, true)}>清除</Button>
          )}
        </div>
        <p className="text-sm text-muted-foreground">请使用天地图「浏览器端」类型的 API Key。</p>
      </section>

      <section className="flex flex-col gap-4">
        <h4 className="text-base font-medium text-foreground">天地图默认样式</h4>
        <div role="radiogroup" aria-label="天地图默认样式" className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {STYLES.map((opt) => (
            <button
              key={opt.value} type="button" role="radio" aria-checked={(styleDraft ?? savedStyle) === opt.value} disabled={!data || busy}
              onClick={() => { setDraft({ token: tokenDraft, style: opt.value }); setNotice(""); }}
              className={cn(
                "flex flex-col items-start gap-1 rounded-2xl border px-4 py-3 text-left transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-40",
                (styleDraft ?? savedStyle) === opt.value ? "border-primary bg-fill text-foreground" : "border-border bg-surface text-muted-foreground hover:bg-fill hover:text-foreground",
              )}
            >
              <span className="text-sm font-medium text-foreground">{opt.label}</span>
              <span className="text-sm text-muted-foreground">{opt.desc}</span>
            </button>
          ))}
        </div>
      </section>

      <SaveBar
        notice={notice} disabled={!data || !(tokenDirty || styleDirty)} busy={busy}
        onSave={() => patch({ ...(tokenDirty ? { tiandituToken: tokenDraft.trim() || null } : {}), ...(styleDirty ? { tiandituStyle: styleDraft } : {}) }, "地图设置已保存", styleDirty)}
      />
    </SettingsPage>
  );
}
