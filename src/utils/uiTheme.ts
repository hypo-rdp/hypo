import type { AccentTheme, UiSettings } from '../bridge/tauri';

export interface AccentPalette {
  name: string;
  nameTr: string;
  primary: string;
  secondary: string;
  soft: string;
  border: string;
  text: string;
  btnBg: string;
  btnHover: string;
  btnBorder: string;
  btnGlow: string;
}

export const ACCENT_THEMES: Record<AccentTheme, AccentPalette> = {
  violet: {
    name: 'HYPO Violet',
    nameTr: 'HYPO Mor',
    primary: '#b09aff',
    secondary: '#956cfa',
    soft: 'rgba(150, 115, 255, 0.15)',
    border: 'rgba(165, 133, 255, 0.36)',
    text: '#c7b4ff',
    btnBg: '#6943dd',
    btnHover: '#7951ee',
    btnBorder: '#9673ff',
    btnGlow: 'rgba(105, 67, 221, 0.28)',
  },
  cyan: {
    name: 'Neon Cyan',
    nameTr: 'Neon Cyan',
    primary: '#38bdf8',
    secondary: '#6366f1',
    soft: 'rgba(56, 189, 248, 0.14)',
    border: 'rgba(56, 189, 248, 0.38)',
    text: '#7dd3fc',
    btnBg: '#0284c7',
    btnHover: '#0ea5e9',
    btnBorder: '#38bdf8',
    btnGlow: 'rgba(14, 165, 233, 0.28)',
  },
  emerald: {
    name: 'Emerald Green',
    nameTr: 'Zümrüt Yeşil',
    primary: '#4ad9a0',
    secondary: '#10b981',
    soft: 'rgba(74, 217, 160, 0.14)',
    border: 'rgba(74, 217, 160, 0.38)',
    text: '#6ee7b7',
    btnBg: '#059669',
    btnHover: '#10b981',
    btnBorder: '#34d399',
    btnGlow: 'rgba(16, 185, 129, 0.28)',
  },
  amber: {
    name: 'Amber Gold',
    nameTr: 'Kehribar Altın',
    primary: '#f9be5f',
    secondary: '#f59e0b',
    soft: 'rgba(249, 190, 95, 0.14)',
    border: 'rgba(249, 190, 95, 0.38)',
    text: '#fde68a',
    btnBg: '#d97706',
    btnHover: '#f59e0b',
    btnBorder: '#fbbf24',
    btnGlow: 'rgba(245, 158, 11, 0.28)',
  },
  rose: {
    name: 'Ruby Rose',
    nameTr: 'Yakut Gül',
    primary: '#ff6d85',
    secondary: '#a855f7',
    soft: 'rgba(255, 109, 133, 0.15)',
    border: 'rgba(255, 109, 133, 0.38)',
    text: '#fda4af',
    btnBg: '#e11d48',
    btnHover: '#f43f5e',
    btnBorder: '#fb7185',
    btnGlow: 'rgba(244, 63, 94, 0.28)',
  },
};

export function applyUiPreferencesToDom(ui: UiSettings) {
  if (typeof document === 'undefined') return;
  const theme = ACCENT_THEMES[ui.accent_theme] ?? ACCENT_THEMES.violet;
  const root = document.documentElement;
  root.style.setProperty('--accent', theme.primary);
  root.style.setProperty('--purple', theme.secondary);
  root.style.setProperty('--purple-dim', theme.soft);
  root.style.setProperty('--accent-border', theme.border);
  root.style.setProperty('--accent-btn', theme.btnBg);
  root.style.setProperty('--accent-btn-hover', theme.btnHover);
  root.style.setProperty('--accent-btn-border', theme.btnBorder);
  root.style.setProperty('--accent-btn-glow', theme.btnGlow);

  // Backwards-compatible aliases
  root.style.setProperty('--hypo-cyan', theme.primary);
  root.style.setProperty('--hypo-purple', theme.secondary);
  root.style.setProperty('--hypo-accent-soft', theme.soft);
  root.style.setProperty('--hypo-accent-border', theme.border);
  root.style.setProperty('--hypo-accent-text', theme.text);

  const scale = Math.max(85, Math.min(125, ui.font_scale || 100));
  root.style.fontSize = `${(16 * scale) / 100}px`;
  root.dataset.density = ui.density || 'comfortable';
  root.lang = ui.language === 'tr' ? 'tr' : 'en';
}
