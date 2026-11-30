import { cn } from "@/lib/utils";
import { type MotionPref, type ThemePref, useAppearanceStore } from "@/stores/appearance-store";

interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

const THEME_OPTIONS: ReadonlyArray<SegmentedOption<ThemePref>> = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];

const MOTION_OPTIONS: ReadonlyArray<SegmentedOption<MotionPref>> = [
  { value: "full", label: "完整" },
  { value: "static", label: "静态" },
  { value: "off", label: "关闭" },
];

function SegmentedControl<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (value: T) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="inline-flex w-fit items-center gap-1 rounded-2xl bg-fill p-1"
    >
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onChange(opt.value)}
            className={cn(
              "flex h-9 min-w-20 items-center justify-center rounded-xl px-4 text-sm font-medium transition-[background-color,color,box-shadow] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 cursor-pointer select-none",
              selected
                ? "bg-surface-solid text-foreground shadow-overlay dark:bg-fill-strong dark:ring-1 dark:ring-border-strong"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function AppearanceSettings() {
  const theme = useAppearanceStore((s) => s.theme);
  const motion = useAppearanceStore((s) => s.motion);
  const setTheme = useAppearanceStore((s) => s.setTheme);
  const setMotion = useAppearanceStore((s) => s.setMotion);

  return (
    <div className="flex flex-col gap-10 py-6">
      <section className="flex flex-col gap-4">
        <h3 className="text-lg font-semibold text-foreground">主题</h3>
        <SegmentedControl
          label="主题"
          value={theme}
          options={THEME_OPTIONS}
          onChange={setTheme}
        />
      </section>

      <section className="flex flex-col gap-4">
        <h3 className="text-lg font-semibold text-foreground">动态背景</h3>
        <SegmentedControl
          label="动态背景"
          value={motion}
          options={MOTION_OPTIONS}
          onChange={setMotion}
        />
      </section>
    </div>
  );
}
