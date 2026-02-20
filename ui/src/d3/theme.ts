import type { LayerStatus } from '../types';

export const D3_STATUS_COLORS: Record<LayerStatus, string> = {
  pending: '#4a5568',
  running: '#539bf5',
  completed: '#22c55e',
  failed: '#ef4444',
  skipped: '#64748b',
  denied: '#f97316',
};

export const D3_STATUS_STROKE: Record<LayerStatus, string> = {
  pending: '#64748b',
  running: '#6cb6ff',
  completed: '#4ade80',
  failed: '#f87171',
  skipped: '#94a3b8',
  denied: '#fb923c',
};

// Per-layer swimlane background colors (semi-transparent)
export const SWIMLANE_COLORS: Record<string, { bg: string; border: string }> = {
  initiation:    { bg: 'rgba(30, 58, 95, 0.35)', border: '#1e3a5f' },
  planning:      { bg: 'rgba(88, 28, 135, 0.20)', border: '#7c3aed' },
  design:        { bg: 'rgba(21, 94, 117, 0.25)', border: '#06b6d4' },
  development:   { bg: 'rgba(22, 78, 99, 0.25)',  border: '#0891b2' },
  build:         { bg: 'rgba(30, 58, 95, 0.30)',  border: '#265d97' },
  'ci-pipeline': { bg: 'rgba(55, 48, 163, 0.20)', border: '#6366f1' },
  test:          { bg: 'rgba(21, 128, 61, 0.20)', border: '#22c55e' },
  deploy:        { bg: 'rgba(120, 53, 15, 0.20)', border: '#f59e0b' },
  release:       { bg: 'rgba(127, 29, 29, 0.18)', border: '#ef4444' },
  close:         { bg: 'rgba(30, 58, 95, 0.25)',  border: '#94a3b8' },
  maintenance:   { bg: 'rgba(64, 64, 64, 0.25)',  border: '#71717a' },
};

export const EDGE_COLORS = {
  inactive: '#334155',
  active: '#22c55e',
  fail: '#ef4444',
  crossLayer: '#64748b',
};

export const ACCENT_COLOR = '#539bf5';
export const SURFACE_BASE = '#0a1929';
export const TEXT_PRIMARY = '#e3e8ef';
export const TEXT_SECONDARY = '#94a3b8';
export const TEXT_MUTED = '#64748b';
