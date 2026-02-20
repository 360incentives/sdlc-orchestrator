import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import type { RunState, LayerName, LayerState, LayerResult, LAYER_NAMES } from './types.js';
import { LAYER_NAMES as ALL_LAYERS } from './types.js';

const STATE_DIR = '.sdlc-orchestrator';

function statePath(workingDir: string, ticketId: string): string {
  return resolve(workingDir, STATE_DIR, `${ticketId}.json`);
}

function emptyLayerState(): LayerState {
  return {
    status: 'pending',
    sessionIds: [],
  };
}

export function createRunState(ticketId: string, workingDir: string, startLayer: LayerName): RunState {
  const layers = {} as Record<LayerName, LayerState>;
  for (const name of ALL_LAYERS) {
    layers[name] = emptyLayerState();
  }

  return {
    ticketId,
    workingDir,
    currentLayer: startLayer,
    layers,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

export function loadRunState(workingDir: string, ticketId: string): RunState | null {
  const path = statePath(workingDir, ticketId);
  if (!existsSync(path)) return null;
  const state: RunState = JSON.parse(readFileSync(path, 'utf-8'));
  // Backfill any layers added after this state file was created (forward compatibility)
  for (const name of ALL_LAYERS) {
    if (!state.layers[name]) {
      state.layers[name] = emptyLayerState();
    }
  }
  return state;
}

export function saveRunState(state: RunState): void {
  const path = statePath(state.workingDir, state.ticketId);
  const dir = dirname(path);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  state.updatedAt = new Date().toISOString();
  writeFileSync(path, JSON.stringify(state, null, 2));
}

export function updateLayerState(
  state: RunState,
  layer: LayerName,
  update: Partial<LayerState>
): void {
  state.layers[layer] = { ...state.layers[layer], ...update };
  saveRunState(state);
}

export function markLayerRunning(state: RunState, layer: LayerName, sessionId: string): void {
  updateLayerState(state, layer, {
    status: 'running',
    sessionIds: [...state.layers[layer].sessionIds, sessionId],
    startedAt: new Date().toISOString(),
  });
}

export function markLayerCompleted(state: RunState, layer: LayerName, result: LayerResult): void {
  updateLayerState(state, layer, {
    status: result.success ? 'completed' : 'failed',
    result,
    completedAt: new Date().toISOString(),
  });
}

export function markLayerSkipped(state: RunState, layer: LayerName): void {
  updateLayerState(state, layer, { status: 'skipped' });
}

export function markLayerDenied(state: RunState, layer: LayerName, reason?: string): void {
  updateLayerState(state, layer, {
    status: 'denied',
    result: { success: false, summary: reason || 'Gate denied', sessionIds: [] },
    completedAt: new Date().toISOString(),
  });
}

export function resetLayer(state: RunState, layer: LayerName): void {
  state.layers[layer] = emptyLayerState();
  saveRunState(state);
}
