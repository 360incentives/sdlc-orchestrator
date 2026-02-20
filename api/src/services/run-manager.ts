import { resolve } from 'node:path';
import { readdirSync, existsSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import type { Logger } from 'winston';
import { loadConfig } from '../../../src/config.js';
import { Orchestrator } from '../../../src/orchestrator.js';
import { loadRunState, saveRunState } from '../../../src/state.js';
import { LAYER_NAMES } from '../../../src/types.js';
import type { RunOptions, RunState, LayerName } from '../../../src/types.js';

export interface TriggerRunParams {
  ticketId: string;
  workingDir: string;
  fromLayer?: LayerName;
  toLayer?: LayerName;
  singleLayer?: LayerName;
  ticketTitle?: string;
  ticketBody?: string;
  // Infrastructure + code context (passed to orchestrator via environment)
  tfcOrg?: string;
  tfcWorkspaceMode?: string;
  tfcWorkspace?: string;
  githubRepoMode?: string;
  githubRepo?: string;
  newRepoName?: string;
}

interface ActiveRun {
  ticketId: string;
  workingDir: string;
  startedAt: string;
  promise: Promise<void>;
}

export class RunManager {
  private activeRuns = new Map<string, ActiveRun>();
  private configPath?: string;
  private logger: Logger;

  constructor(logger: Logger, configPath?: string) {
    this.logger = logger;
    this.configPath = configPath;
  }

  async triggerRun(params: TriggerRunParams): Promise<{ ticketId: string; status: string }> {
    const { ticketId } = params;

    if (this.activeRuns.has(ticketId)) {
      throw new Error(`Run for ${ticketId} is already active`);
    }

    const config = loadConfig(this.configPath);
    const orchestrator = new Orchestrator(config);

    const resolvedWorkDir = resolve(params.workingDir);

    // Ensure working directory exists (it may be new for fresh repos)
    if (!existsSync(resolvedWorkDir)) {
      mkdirSync(resolvedWorkDir, { recursive: true });
      this.logger.info(`Created working directory: ${resolvedWorkDir}`);
    }

    // Ensure it's a git repo (init if needed)
    if (!existsSync(resolve(resolvedWorkDir, '.git'))) {
      execSync('git init', { cwd: resolvedWorkDir, stdio: 'pipe' });
      this.logger.info(`Initialized git repository in: ${resolvedWorkDir}`);
    }

    const options: RunOptions = {
      ticketId: params.ticketId,
      workingDir: resolvedWorkDir,
      fromLayer: params.fromLayer,
      toLayer: params.toLayer,
      singleLayer: params.singleLayer,
      configPath: this.configPath,
      ticketTitle: params.ticketTitle,
      ticketBody: params.ticketBody,
    };

    const run: ActiveRun = {
      ticketId,
      workingDir: options.workingDir,
      startedAt: new Date().toISOString(),
      promise: orchestrator.run(options).catch(err => {
        this.logger.error(`Run ${ticketId} failed: ${err instanceof Error ? err.message : String(err)}`);
      }).finally(() => {
        this.activeRuns.delete(ticketId);
        this.logger.info(`Run ${ticketId} finished and removed from active runs`);
      }),
    };

    this.activeRuns.set(ticketId, run);
    this.logger.info(`Triggered run for ${ticketId} in ${options.workingDir}`);

    return { ticketId, status: 'pending' };
  }

  async resumeRun(ticketId: string, workingDir: string, fromLayer?: LayerName): Promise<{ ticketId: string; status: string }> {
    if (this.activeRuns.has(ticketId)) {
      throw new Error(`Run for ${ticketId} is already active`);
    }

    const { state, physicalDir } = this.findRunState(ticketId, workingDir);
    if (!state) {
      throw new Error(`No run state found for ${ticketId} in ${workingDir}`);
    }
    // Use the actual physical directory for the run
    workingDir = physicalDir;

    // Determine the layer to resume from
    const resumeLayer = fromLayer ?? this.findResumeLayer(state);
    if (!resumeLayer) {
      throw new Error(`Cannot determine resume layer for ${ticketId}`);
    }

    // Reset the resume layer and everything after it back to 'pending'
    // so the orchestrator re-executes them (instead of skipping 'completed' ones).
    let resetActive = false;
    for (const name of LAYER_NAMES) {
      if (name === resumeLayer) resetActive = true;
      if (resetActive && state.layers[name].status !== 'skipped') {
        const oldStatus = state.layers[name].status;
        if (oldStatus !== 'pending') {
          this.logger.info(`Resetting layer "${name}" from ${oldStatus} to pending`);
        }
        state.layers[name].status = 'pending';
        state.layers[name].startedAt = undefined;
        state.layers[name].completedAt = undefined;
        state.layers[name].result = undefined;
      }
    }
    saveRunState(state);

    return this.triggerRun({
      ticketId,
      workingDir,
      fromLayer: resumeLayer,
    });
  }

  cancelRun(ticketId: string): boolean {
    const run = this.activeRuns.get(ticketId);
    if (!run) return false;

    // Note: The orchestrator doesn't expose a cancel API yet.
    // For now, just remove from active tracking. The orchestrator process
    // will complete its current layer and then stop at the next gate check.
    this.activeRuns.delete(ticketId);
    this.logger.info(`Cancelled tracking for ${ticketId}`);
    return true;
  }

  getRunState(workingDir: string, ticketId: string): RunState | null {
    const { state } = this.findRunState(ticketId, workingDir);
    return state;
  }

  listRuns(workingDir: string): RunState[] {
    const stateDir = resolve(workingDir, '.sdlc-orchestrator');
    if (!existsSync(stateDir)) return [];

    const files = readdirSync(stateDir).filter(f => f.endsWith('.json'));
    const runs: RunState[] = [];

    for (const file of files) {
      const ticketId = file.replace('.json', '');
      const state = loadRunState(workingDir, ticketId);
      if (state) runs.push(state);
    }

    return runs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  listAllRuns(): RunState[] {
    const baseDir = process.env.FORGE_WORK_DIR || '/tmp/forge-workspaces';
    if (!existsSync(baseDir)) return [];

    const allRuns: RunState[] = [];

    // Scan all subdirectories for .sdlc-orchestrator state files
    try {
      const dirs = readdirSync(baseDir, { withFileTypes: true })
        .filter(d => d.isDirectory());

      for (const dir of dirs) {
        const workingDir = resolve(baseDir, dir.name);
        const stateDir = resolve(workingDir, '.sdlc-orchestrator');
        if (!existsSync(stateDir)) continue;

        const files = readdirSync(stateDir).filter(f => f.endsWith('.json'));
        for (const file of files) {
          const ticketId = file.replace('.json', '');
          const state = loadRunState(workingDir, ticketId);
          if (state) {
            // Override workingDir with the actual physical directory where the
            // state file was found — the stored workingDir may differ (e.g. the
            // run was created pointing at a different path).
            state.workingDir = workingDir;
            allRuns.push(state);
          }
        }
      }
    } catch {
      // Base directory may not exist yet
    }

    // Also include any active runs that might not have state files yet
    for (const [ticketId, run] of this.activeRuns) {
      if (!allRuns.some(r => r.ticketId === ticketId)) {
        // Create a minimal state for active runs without state files
        const state = loadRunState(run.workingDir, ticketId);
        if (state) allRuns.push(state);
      }
    }

    return allRuns.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  isActive(ticketId: string): boolean {
    return this.activeRuns.has(ticketId);
  }

  getActiveTicketIds(): string[] {
    return Array.from(this.activeRuns.keys());
  }

  /**
   * Find a run's state file. Tries the given workingDir first, then scans
   * the forge workspaces base directory as a fallback (handles cases where
   * the stored workingDir differs from the physical location).
   */
  private findRunState(ticketId: string, workingDir: string): { state: RunState | null; physicalDir: string } {
    // Try the given path first
    const state = loadRunState(workingDir, ticketId);
    if (state) return { state, physicalDir: workingDir };

    // Fallback: scan forge workspaces
    const baseDir = process.env.FORGE_WORK_DIR || '/tmp/forge-workspaces';
    if (!existsSync(baseDir)) return { state: null, physicalDir: workingDir };

    try {
      const dirs = readdirSync(baseDir, { withFileTypes: true })
        .filter(d => d.isDirectory());

      for (const dir of dirs) {
        const candidateDir = resolve(baseDir, dir.name);
        const found = loadRunState(candidateDir, ticketId);
        if (found) {
          this.logger.info(`State for ${ticketId} found at ${candidateDir} (requested ${workingDir})`);
          found.workingDir = candidateDir;
          return { state: found, physicalDir: candidateDir };
        }
      }
    } catch { /* scan failed */ }

    return { state: null, physicalDir: workingDir };
  }

  private findResumeLayer(state: RunState): LayerName | undefined {
    // Find the first layer that needs to be (re-)executed
    for (const name of LAYER_NAMES) {
      const status = state.layers[name].status;
      if (status === 'denied' || status === 'failed' || status === 'running' || status === 'pending') {
        return name;
      }
    }

    return undefined;
  }
}
