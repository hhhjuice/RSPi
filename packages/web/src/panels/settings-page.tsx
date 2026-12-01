import type { ReactNode } from "react";

export interface SettingsPageProps {
  title: string;
  actions?: ReactNode;
  children: ReactNode;
}

/**
 * 设置页统一骨架：顶部标题栏固定不滚动、底色透明与浮层面板共享背景，
 * 下方正文在独立滚动容器内裁剪，避免叠色色差与滚动穿透。
 */
export function SettingsPage({ title, actions, children }: SettingsPageProps) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-h-10 shrink-0 items-center justify-between gap-4 pb-4 pl-10 pr-24 pt-6">
        <h3 className="text-lg font-semibold text-foreground">{title}</h3>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-10 pb-10 pt-8">
        <div className="flex min-w-0 flex-col gap-12">{children}</div>
      </div>
    </div>
  );
}
