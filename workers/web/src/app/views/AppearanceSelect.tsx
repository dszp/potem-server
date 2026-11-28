import { useState } from "react";
import type { Theme } from "../theme.ts";

const OPTIONS: ReadonlyArray<{ value: Theme; label: string }> = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

export interface Appearance {
  get(): Theme;
  set(theme: Theme): void;
}

/** Light, Dark or System. The host's Appearance owns where the choice is kept. */
export function AppearanceSelect({ appearance }: { appearance: Appearance }) {
  const [theme, setTheme] = useState<Theme>(() => appearance.get());
  return (
    <label className="appearance">
      <span>Appearance</span>
      <select
        value={theme}
        onChange={(e) => {
          const next = e.target.value as Theme;
          setTheme(next);
          appearance.set(next);
        }}
      >
        {OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}
