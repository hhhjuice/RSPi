import { useEffect, useState } from "react";
import { AlertCircle, ExternalLink, Eye, EyeOff } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { restApi, type MapSettingsUpdatePayload, type TiandituStyle } from "@/protocol/rest";
import { useMapStore } from "@/stores/map-store";
import { useWorkspaceStore, useWorkspaceVersion } from "@/stores/workspace-store";
import { errorMessage, useResource } from "./use-resource";

const TIANDITU_CONSOLE_URL = "http://lbs.tianditu.gov.cn";

const TIANDITU_STYLE_OPTIONS: ReadonlyArray<{
  value: TiandituStyle;
  label: string;
  description: string;
}> = [
  { value: "img", label: "影像", description: "卫星影像与中文注记" },
  { value: "vec", label: "矢量", description: "矢量道路与中文注记" },
];

export function MapSettings() {
  const version = useWorkspaceVersion("settings/map");
  const { data, error, reload } = useResource(restApi.getMapSettings, version);
  const [tokenDraft, setTokenDraft] = useState<string | null>(null);
  const [styleDraft, setStyleDraft] = useState<TiandituStyle | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (data) {
      useMapStore.getState().applyMapSettings(data);
    }
  }, [data]);

  const savedConfigToken = data?.tiandituTokenSource === "config" ? (data.tiandituToken ?? "") : "";
  const tokenValue = tokenDraft ?? savedConfigToken;
  const savedStyle: TiandituStyle = data?.tiandituStyle ?? "img";
  const styleValue: TiandituStyle = styleDraft ?? savedStyle;

  const hasSavedConfigKey = data?.tiandituTokenSource === "config";
  const hasEffectiveKey = Boolean(data?.tiandituToken || useMapStore.getState().tiandituToken);

  const tokenDirty = tokenDraft !== null && tokenDraft.trim() !== savedConfigToken;
  const styleDirty = styleDraft !== null && styleDraft !== savedStyle;
  const hasChanges = Boolean(data) && (tokenDirty || styleDirty);

  async function save() {
    if (!hasChanges) return;
    const payload: MapSettingsUpdatePayload = {};
    if (tokenDirty) {
      const trimmed = tokenDraft.trim();
      payload.tiandituToken = trimmed.length > 0 ? trimmed : null;
    }
    if (styleDirty) {
      payload.tiandituStyle = styleValue;
    }

    setBusy(true);
    setNotice("");
    try {
      const updated = await restApi.setMapSettings(payload);
      useMapStore.getState().applyMapSettings(updated, { syncDefaultStyle: styleDirty });
      useWorkspaceStore.getState().invalidate(["settings/map"], false);
      setTokenDraft(null);
      setStyleDraft(null);
      setNotice("地图设置已保存");
      reload();
    } catch (e) {
      setNotice(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function clearKey() {
    setBusy(true);
    setNotice("");
    try {
      const updated = await restApi.setMapSettings({ tiandituToken: null });
      useMapStore.getState().applyMapSettings(updated);
      useWorkspaceStore.getState().invalidate(["settings/map"], false);
      setTokenDraft(null);
      setShowKey(false);
      setNotice("已清除天地图 API Key");
      reload();
    } catch (e) {
      setNotice(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-12">
      <div className="sticky-glass-bar sticky top-0 z-10 -mx-10 -mb-4 flex min-h-10 items-center justify-between gap-4 pb-4 pl-10 pr-24 pt-6">
        <h3 className="text-lg font-semibold text-foreground">地图</h3>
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

      <section className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h4 className="text-base font-medium text-foreground">天地图 API Key</h4>
            {data && (
              <Badge variant={hasEffectiveKey ? "secondary" : "outline"}>
                {hasEffectiveKey ? "已配置" : "未配置"}
              </Badge>
            )}
          </div>
          <a
            href={TIANDITU_CONSOLE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-sm font-medium text-primary transition-colors hover:text-primary-hover"
          >
            申请 API Key
            <ExternalLink />
          </a>
        </div>

        <div className="flex items-center gap-3">
          <div className="relative min-w-0 flex-1">
            <Input
              type={showKey ? "text" : "password"}
              aria-label="天地图 API Key"
              value={tokenValue}
              disabled={!data || busy}
              autoComplete="off"
              spellCheck={false}
              placeholder={
                data?.tiandituTokenSource === "env"
                  ? "已使用默认凭证，输入新 Key 可覆盖"
                  : "请输入天地图浏览器端 API Key"
              }
              onChange={(e) => {
                setTokenDraft(e.target.value);
                setNotice("");
              }}
              className="pr-11 font-mono"
            />
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              disabled={!data || busy}
              aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
              aria-pressed={showKey}
              onClick={() => setShowKey((visible) => !visible)}
              className="absolute right-1 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              {showKey ? <EyeOff /> : <Eye />}
            </Button>
          </div>
          {hasSavedConfigKey && (
            <Button type="button" variant="secondary" disabled={busy} onClick={() => void clearKey()}>
              清除
            </Button>
          )}
        </div>

        <p className="text-sm text-muted-foreground">
          请使用天地图「浏览器端」类型的 API Key。
        </p>
      </section>

      <section className="flex flex-col gap-4">
        <h4 className="text-base font-medium text-foreground">天地图默认样式</h4>
        <div role="radiogroup" aria-label="天地图默认样式" className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {TIANDITU_STYLE_OPTIONS.map((option) => {
            const selected = styleValue === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={!data || busy}
                onClick={() => {
                  setStyleDraft(option.value);
                  setNotice("");
                }}
                className={cn(
                  "flex flex-col items-start gap-1 rounded-2xl border px-4 py-3 text-left transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-40",
                  selected
                    ? "border-primary bg-fill text-foreground"
                    : "border-border bg-surface text-muted-foreground hover:bg-fill hover:text-foreground",
                )}
              >
                <span className="text-sm font-medium text-foreground">{option.label}</span>
                <span className="text-sm text-muted-foreground">{option.description}</span>
              </button>
            );
          })}
        </div>
      </section>

      <div className="flex items-center justify-end gap-4">
        <span role="status" className="min-w-0 flex-1 text-sm text-muted-foreground">
          {notice}
        </span>
        <Button disabled={!hasChanges || busy} onClick={() => void save()}>
          保存
        </Button>
      </div>
    </div>
  );
}
