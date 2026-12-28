// SPDX-License-Identifier: GPL-3.0-only
// Theme switcher and light/dark canvas palette helper.

const KEY = 'boardlab.theme';

// Physical finishes keep their colour under both application themes.
export const solderMasks = {
  green: { light: '#147653', dark: '#064632', copper: '#359a66', ring: '#68ae7d' },
  black: { light: '#353a40', dark: '#16191e', copper: '#50565c', ring: '#7d8587' },
  blue:  { light: '#185da4', dark: '#102d62', copper: '#357fc0', ring: '#68a0c9' },
  red:   { light: '#b52832', dark: '#6b111e', copper: '#db5450', ring: '#ea8872' },
  white: { light: '#fffef5', dark: '#dbded8', copper: '#c6c6b8', ring: '#adafa2' },
};

export function currentTheme() {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    /* ignore */
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function isDark() {
  return currentTheme() === 'dark';
}

export function setTheme(mode) {
  try {
    if (mode === 'light' || mode === 'dark') {
      localStorage.setItem(KEY, mode);
      document.documentElement.style.colorScheme = mode;
      document.documentElement.dataset.theme = mode;
    } else {
      localStorage.removeItem(KEY);
      document.documentElement.style.colorScheme = '';
      delete document.documentElement.dataset.theme;
    }
  } catch {
    /* ignore */
  }
}

export function toggleTheme() {
  const next = isDark() ? 'light' : 'dark';
  setTheme(next);
  return next;
}

// Longest, shortest and other nets of a compared group. They must differ from the copper of both
// layers, and dark tones are needed on a white solder mask. The swatches in style.css follow these.
export const lengthColours = {
  light: { longest: '#ff8ae0', shortest: '#53faff', other: '#fff08a' },
  dark: { longest: '#c2187a', shortest: '#1d4fd8', other: '#7a5c00' },
};

export function canvasPalette() {
  const dark = isDark();
  return dark
    ? {
        bg: '#162223',
        grid: '#2a3d3f',
        boardFill: '#0e4741',
        boardEdge: '#7ec0aa',
        topCopper: '#ebb457',
        botCopper: '#6baee9',
        innerCopper: '#8cd490',
        padTop: '#f0c46f',
        padBot: '#7db8ef',
        padTht: '#e8bd6c',
        viaRing: '#d2e2df',
        drill: '#101d1f',
        zoneTop: 'rgba(235, 180, 87, 0.14)',
        zoneBot: 'rgba(107, 174, 233, 0.14)',
        keepout: 'rgba(238, 102, 86, 0.08)',
        keepoutStroke: 'rgba(238, 102, 86, 0.32)',
        ratsnest: 'rgba(126, 240, 230, 0.72)',
        highlight: '#fff08a',
        mark: '#ff5fd0',
        placedFill: 'rgba(61, 214, 140, 0.22)',
        placedStroke: '#4fd896',
        placedPad: '#58b889',
        placedLabel: '#8be8bc',
        label: 'rgba(220, 240, 234, 0.85)',
        issueError: '#f26058',
        issueWarn: '#f5b844',
        dim: '#9bb5b7',
      }
    : {
        bg: '#e7efee',
        grid: '#c7d8d6',
        boardFill: '#12534c',
        boardEdge: '#97cab8',
        topCopper: '#efb85b',
        botCopper: '#6cb0ee',
        innerCopper: '#8dd691',
        padTop: '#f2c873',
        padBot: '#84bef3',
        padTht: '#edc16e',
        viaRing: '#dce9e6',
        drill: '#112224',
        zoneTop: 'rgba(239, 184, 91, 0.16)',
        zoneBot: 'rgba(108, 176, 238, 0.16)',
        keepout: 'rgba(230, 90, 76, 0.09)',
        keepoutStroke: 'rgba(230, 90, 76, 0.34)',
        ratsnest: 'rgba(136, 248, 238, 0.82)',
        highlight: '#fff394',
        mark: '#ff5fd0',
        placedFill: 'rgba(42, 184, 118, 0.22)',
        placedStroke: '#38cc84',
        placedPad: '#54b485',
        placedLabel: '#a3f5cc',
        label: 'rgba(234, 247, 243, 0.9)',
        issueError: '#f25c54',
        issueWarn: '#f5b844',
        dim: '#3b5659',
      };
}
