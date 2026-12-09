import { cn } from "@/lib/utils";
import { type MotionPref, type ThemePref, useAppearanceStore } from "@/stores/appearance-store";

const THEME_OPTS: ReadonlyArray<[ThemePref, string]> = [["system", "跟随系统"], ["light", "浅色"], ["dark", "深色"]];
const MOTION_OPTS: ReadonlyArray<[MotionPref, string]> = [["full", "完整"], ["static", "静态"], ["off", "关闭"]];

const Segmented = <T extends string>({ label, value, options, onChange }: { label: string; value: T; options: ReadonlyArray<[T, string]>; onChange: (v: T) => void }) => (
  <section className="flex flex-col gap-4">
    <h3 className="text-lg font-semibold text-foreground">{label}</h3>
    <div role="radiogroup" aria-label={label} className="inline-flex w-fit items-center gap-1 rounded-2xl bg-fill p-1">
      {options.map(([v, text]) => (
        <button
          key={v} type="button" role="radio" aria-checked={v === value} onClick={() => onChange(v)}
          className={cn(
            "flex h-9 min-w-20 items-center justify-center rounded-xl px-4 text-sm font-medium transition-[background-color,color,box-shadow] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 cursor-pointer select-none",
            v === value ? "bg-surface-solid text-foreground shadow-overlay dark:bg-fill-strong dark:ring-1 dark:ring-border-strong" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {text}
        </button>
      ))}
    </div>
  </section>
);

export function AppearanceSettings() {
  const { theme, motion, setTheme, setMotion } = useAppearanceStore();
  return (
    <div className="flex flex-col gap-10 py-6">
      <Segmented label="主题" value={theme} options={THEME_OPTS} onChange={setTheme} />
      <Segmented label="动态背景" value={motion} options={MOTION_OPTS} onChange={setMotion} />
    </div>
  );
}
