import { BrowserWindow, nativeTheme } from 'electron';
import type { OmarchyPalette, ThemeMode } from '../../shared/types';

export const HUB_TITLE_BAR_HEIGHT = 42;

export interface HubWindowOptions {
  preloadPath: string;
  rendererUrl?: string;
  rendererHtmlPath: string;
  iconPath: string;
  startHidden: boolean;
  initialTheme?: ThemeMode;
  initialPalette?: OmarchyPalette | null;
  isQuitting?: () => boolean;
  onClosed?: () => void;
}

function parseHexLuminance(hex?: string): number | null {
  if (!hex) return null;
  const clean = hex.trim().replace(/^#/, '');
  let r: number;
  let g: number;
  let b: number;
  if (clean.length === 3) {
    r = parseInt(clean[0] + clean[0], 16);
    g = parseInt(clean[1] + clean[1], 16);
    b = parseInt(clean[2] + clean[2], 16);
  } else if (clean.length >= 6) {
    r = parseInt(clean.slice(0, 2), 16);
    g = parseInt(clean.slice(2, 4), 16);
    b = parseInt(clean.slice(4, 6), 16);
  } else {
    return null;
  }
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
  const [lr, lg, lb] = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
}

function resolveHubChromeColors(
  theme: ThemeMode = 'dark',
  palette?: OmarchyPalette | null
): { backgroundColor: string; symbolColor: string } {
  if (theme === 'omarchy' && palette) {
    const bg = palette.background || palette.colors?.background || '#171614';
    const lum = parseHexLuminance(bg);
    const isLight = palette.mode ? palette.mode === 'light' : (lum ?? 0.1) > 0.45;
    return {
      backgroundColor: bg,
      symbolColor: isLight ? '#52525b' : '#a1a1aa',
    };
  }
  const isLight =
    theme === 'light' || (theme === 'system' && !nativeTheme.shouldUseDarkColors);
  return {
    backgroundColor: isLight ? '#ffffff' : '#000000',
    symbolColor: isLight ? '#52525b' : '#a1a1aa',
  };
}

export function updateHubTitleBarOverlay(
  win: BrowserWindow | null,
  theme: ThemeMode = 'dark',
  palette?: OmarchyPalette | null
): void {
  if (!win || win.isDestroyed()) return;
  const { backgroundColor, symbolColor } = resolveHubChromeColors(theme, palette);
  try {
    win.setBackgroundColor(backgroundColor);
  } catch {
    // Non-fatal
  }
  if (process.platform === 'win32' && typeof win.setTitleBarOverlay === 'function') {
    try {
      win.setTitleBarOverlay({
        color: '#00000000',
        symbolColor,
        height: HUB_TITLE_BAR_HEIGHT,
      });
    } catch {
      // Non-fatal
    }
  }
}

export function createHubWindow(opts: HubWindowOptions): BrowserWindow {
  const { backgroundColor, symbolColor } = resolveHubChromeColors(
    opts.initialTheme,
    opts.initialPalette
  );
  const win = new BrowserWindow({
    title: 'Soto',
    width: 920,
    height: 720,
    minWidth: 660,
    minHeight: 540,
    show: false,
    backgroundColor,
    icon: opts.iconPath,
    autoHideMenuBar: true,
    ...(process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: {
            color: '#00000000',
            symbolColor,
            height: HUB_TITLE_BAR_HEIGHT,
          },
        }
      : process.platform === 'darwin'
        ? { titleBarStyle: 'hiddenInset' as const }
        : {}),
    webPreferences: {
      preload: opts.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (opts.rendererUrl) {
    void win.loadURL(`${opts.rendererUrl}/index.html`);
  } else {
    void win.loadFile(opts.rendererHtmlPath);
  }

  win.once('ready-to-show', () => {
    if (!opts.startHidden && !win.isDestroyed()) {
      win.show();
    }
  });

  if (!opts.startHidden) {
    setTimeout(() => {
      if (!win.isDestroyed() && !win.isVisible()) {
        win.show();
      }
    }, 1500);
  }

  // Destroy the Hub renderer when closed so hidden windows do not hold ~85-120 MB RAM.
  // The tray icon / second-instance activation recreates Hub on demand.
  win.once('closed', () => {
    opts.onClosed?.();
  });

  return win;
}

export function showAndFocusHub(win: BrowserWindow | null): void {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.setSkipTaskbar(false);
  win.show();
  win.moveTop();
  win.setAlwaysOnTop(true);
  win.focus();
  setTimeout(() => {
    if (!win.isDestroyed()) {
      win.setAlwaysOnTop(false);
    }
  }, 150);
}
