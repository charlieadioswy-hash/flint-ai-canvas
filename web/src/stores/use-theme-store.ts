import { create } from "zustand";

export type ThemeName = "light" | "dark";

// Platform chrome always starts dark, independent of legacy browser preferences.
// Project-specific canvas appearance is managed separately.
export const useThemeStore = create<{ theme: ThemeName; setTheme: (theme: ThemeName) => void }>((set) => ({
    theme: "dark",
    setTheme: (theme) => {
        if (theme === "dark" || theme === "light") set({ theme });
    },
}));
