import type { AccentTheme, UiSettings } from '../bridge/tauri';

export interface AccentPalette {
  name: string;
  primary: string;
  secondary: string;
  soft: string;
  border: string;
  text: string;
}

export const ACCENT_THEMES: Record<AccentTheme, AccentPalette> = {
  cyan: {
    name: 'Neon Cyan',
    primary: '#22D3EE',
    secondary: '#8B5CF6',
    soft: 'rgba(34, 211, 238, 0.16)',
    border: 'rgba(34, 211, 238, 0.45)',
    text: '#67E8F9',
  },
  emerald: {
    name: 'Emerald Green',
    primary: '#34D399',
    secondary: '#06B6D4',
    soft: 'rgba(52, 211, 153, 0.16)',
    border: 'rgba(52, 211, 153, 0.45)',
    text: '#6EE7B7',
  },
  violet: {
    name: 'Electric Violet',
    primary: '#A78BFA',
    secondary: '#EC4899',
    soft: 'rgba(167, 139, 250, 0.16)',
    border: 'rgba(167, 139, 250, 0.45)',
    text: '#C4B5FD',
  },
  amber: {
    name: 'Amber Gold',
    primary: '#FBBF24',
    secondary: '#F97316',
    soft: 'rgba(251, 191, 36, 0.16)',
    border: 'rgba(251, 191, 36, 0.45)',
    text: '#FDE68A',
  },
  rose: {
    name: 'Ruby Rose',
    primary: '#FB7185',
    secondary: '#A855F7',
    soft: 'rgba(251, 113, 133, 0.16)',
    border: 'rgba(251, 113, 133, 0.45)',
    text: '#FDA4AF',
  },
};

export function applyUiPreferencesToDom(ui: UiSettings) {
  if (typeof document === 'undefined') return;
  const theme = ACCENT_THEMES[ui.accent_theme] ?? ACCENT_THEMES.cyan;
  const root = document.documentElement;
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
