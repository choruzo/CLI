const classic = {
  accent: '#F59E0B',
  accentBright: '#FBBF24',
  success: '#22C55E',
  error: '#EF4444',
  errorMuted: '#FCA5A5',
  warning: '#F97316',
  code: '#6EE7B7',

  textPrimary: '#F3F4F6',
  textResponse: '#D1D5DB',
  textMuted: '#9CA3AF',
  textFaint: '#6B7280',
  textDisabled: '#4B5563',
  textInvisible: '#374151',

  bgStatusbar: '#1A1A1A',
  bgDropdown: '#1C1C1C',

  borderSubtle: '#2A2A2A',
  borderMedium: '#374151',
  borderAccent: '#92400E',
};
export type Theme = typeof classic;
const themes = {
  classic,
  ocean: {
    ...classic,
    accent: '#38BDF8',
    accentBright: '#67E8F9',
    code: '#5EEAD4',
    success: '#34D399',
    borderAccent: '#0369A1',
    borderMedium: '#36536C',
    borderSubtle: '#253C51',
    textResponse: '#D8E9FA',
    textFaint: '#829CB3',
  },
  orchid: {
    ...classic,
    accent: '#C4A4FF',
    accentBright: '#F0ABFC',
    code: '#99F6E4',
    success: '#86EFAC',
    borderAccent: '#9333EA',
    borderMedium: '#554669',
    borderSubtle: '#382F48',
    textResponse: '#ECE5F8',
    textFaint: '#A598B9',
  },
  light: {
    ...classic,
    accent: '#075985',
    accentBright: '#6D28D9',
    code: '#115E59',
    success: '#166534',
    error: '#B91C1C',
    errorMuted: '#9F1239',
    warning: '#92400E',
    textPrimary: '#111827',
    textResponse: '#1E293B',
    textMuted: '#334155',
    textFaint: '#475569',
    textDisabled: '#526075',
    textInvisible: '#94A3B8',
    borderMedium: '#94A3B8',
    borderSubtle: '#CBD5E1',
    borderAccent: '#0369A1',
    bgStatusbar: '#E2E8F0',
    bgDropdown: '#F1F5F9',
  },
};
export const lightPalette: Readonly<Theme> = themes.light;
export type ThemeName = keyof typeof themes;
export const themeNames = Object.keys(themes) as ThemeName[];
/** Una TUI por proceso. Los componentes leen la paleta durante el render. */
export const theme: Theme = { ...classic };
export function applyTheme(name: ThemeName): void {
  Object.assign(theme, themes[name]);
}
