import { Check } from "@/components/icons";
import { ACCENTS, type MotionPref, type ThemePref, useAppearanceStore } from "@/stores/appearance-store";
import { InlineChoice } from "./settings-page";

const THEME_OPTS: ReadonlyArray<[ThemePref, string]> = [["system", "跟随系统"], ["light", "浅色"], ["dark", "深色"]];
const MOTION_OPTS: ReadonlyArray<[MotionPref, string]> = [["full", "完整"], ["static", "静态"], ["off", "关闭"]];

const Segmented = <T extends string>({ label, value, options, onChange }: { label: string; value: T; options: ReadonlyArray<[T, string]>; onChange: (v: T) => void }) => (
  <section className="flex flex-col gap-4">
    <h3 className="text-lg font-semibold text-foreground">{label}</h3>
    <InlineChoice ariaLabel={label} role="radiogroup" value={value} onChange={onChange}
      options={options.map(([value, label]) => ({ value, label }))} className="w-fit" />
  </section>
);

export function AppearanceSettings() {
  const { theme, accent, motion, setTheme, setAccent, setMotion } = useAppearanceStore();
  return (
    <div className="flex flex-col gap-10 py-6">
      <Segmented label="主题" value={theme} options={THEME_OPTS} onChange={setTheme} />
      <section className="flex flex-col gap-4">
        <h3 className="text-lg font-semibold text-foreground">主色调</h3>
        <div role="radiogroup" aria-label="主色调" className="accent-options">
          {ACCENTS.map(([id, name]) => (
            <label key={id} data-accent={id} className="accent-option">
              <input type="radio" name="accent" value={id} checked={accent === id} onChange={() => setAccent(id)} className="sr-only" />
              <span className="accent-dot"><Check /></span>
              <span className="accent-name">{name}</span>
            </label>
          ))}
        </div>
      </section>
      <Segmented label="动态背景" value={motion} options={MOTION_OPTS} onChange={setMotion} />
    </div>
  );
}
