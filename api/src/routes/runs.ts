import { Router } from 'express';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Logger } from 'winston';
import type { RunManager } from '../services/run-manager.js';
import { StateWatcher } from '../services/state-watcher.js';
import { LAYER_NAMES } from '../../../src/types.js';
import type { LayerName, SDLCConfig } from '../../../src/types.js';
import { JiraClient, extractTextFromAdf } from '../../../src/jira-client.js';
import { loadRunState, markLayerDenied, resetLayer, saveRunState } from '../../../src/state.js';

export function createRunRoutes(runManager: RunManager, logger: Logger, configPath?: string): Router {
  const router = Router();
  const stateWatcher = new StateWatcher(logger);

  function loadConfig(): SDLCConfig {
    const resolvedPath = configPath
      ? resolve(configPath)
      : resolve(process.cwd(), 'sdlc.config.json');
    return JSON.parse(readFileSync(resolvedPath, 'utf-8'));
  }

  // POST /runs — Trigger a new pipeline run
  router.post('/runs', async (req, res) => {
    try {
      const {
        // Existing ticket mode
        ticketId: providedTicketId,
        supplementalContext,
        // Create epic mode
        createEpic,
        jiraProject,
        initiativeKey,
        epicSummary,
        epicDescription,
        // Infrastructure
        tfcOrg,
        tfcWorkspaceMode,
        tfcWorkspace,
        // Code
        githubRepoMode,
        githubRepo,
        newRepoName,
        // Pipeline control
        fromLayer,
        toLayer,
        singleLayer,
      } = req.body;

      let ticketId = providedTicketId;

      // Create epic if requested
      if (createEpic) {
        if (!jiraProject || !epicSummary || !initiativeKey) {
          res.status(400).json({ error: 'jiraProject, epicSummary, and initiativeKey are required when creating an epic' });
          return;
        }

        const config = loadConfig();
        if (!config.jira) {
          res.status(500).json({ error: 'Jira not configured' });
          return;
        }

        const jiraClient = new JiraClient(config.jira);

        // Create the epic
        ticketId = await jiraClient.createIssue({
          project: jiraProject,
          issuetype: 'Epic',
          summary: epicSummary,
          description: epicDescription,
        });

        logger.info(`Created epic ${ticketId} in project ${jiraProject}`);

        // Set parent initiative using Jira REST API
        const jiraBaseUrl = config.jira.url.replace(/\/$/, '');
        const authHeader = 'Basic ' + Buffer.from(
          `${config.jira.username}:${config.jira.apiToken}`,
        ).toString('base64');

        const updateRes = await fetch(`${jiraBaseUrl}/rest/api/3/issue/${ticketId}`, {
          method: 'PUT',
          headers: {
            Authorization: authHeader,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            fields: { parent: { key: initiativeKey } },
          }),
        });

        if (!updateRes.ok) {
          logger.warn(`Failed to set parent initiative ${initiativeKey} on ${ticketId}: ${updateRes.status}`);
        } else {
          logger.info(`Set parent of ${ticketId} to initiative ${initiativeKey}`);
        }
      }

      if (!ticketId) {
        res.status(400).json({ error: 'Either ticketId or createEpic params are required' });
        return;
      }

      // Fetch ticket information from Jira if not provided
      let ticketTitle = epicSummary;
      let ticketBody = epicDescription;

      if (!ticketTitle || !ticketBody) {
        const config = loadConfig();
        if (config.jira) {
          try {
            const jiraClient = new JiraClient(config.jira);
            const issue = await jiraClient.getIssue(ticketId);
            if (issue) {
              ticketTitle = issue.fields.summary || ticketTitle;
              // description is ADF JSON, not a plain string — extract plain text
              const adfText = extractTextFromAdf(issue.fields.description);
              ticketBody = adfText || ticketBody;
              logger.info(`Fetched ticket info from Jira: ${ticketId}`);
            }
          } catch (err) {
            logger.warn(`Failed to fetch ticket from Jira: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      // Append user-supplied supplemental context (from UI "Use Existing Ticket" mode)
      if (supplementalContext?.trim()) {
        ticketBody = ticketBody
          ? `${ticketBody}\n\n${supplementalContext.trim()}`
          : supplementalContext.trim();
      }

      // Determine working directory from GitHub repo
      let workingDir: string;
      const repoName = githubRepoMode === 'existing'
        ? githubRepo?.split('/').pop()
        : newRepoName;

      if (!repoName) {
        res.status(400).json({ error: 'A GitHub repository is required' });
        return;
      }

      // Working directory is where the orchestrator will clone/operate
      const baseWorkDir = process.env.FORGE_WORK_DIR || '/tmp/forge-workspaces';
      workingDir = resolve(baseWorkDir, repoName);

      if (fromLayer && !LAYER_NAMES.includes(fromLayer)) {
        res.status(400).json({ error: `Invalid fromLayer: ${fromLayer}` });
        return;
      }
      if (toLayer && !LAYER_NAMES.includes(toLayer)) {
        res.status(400).json({ error: `Invalid toLayer: ${toLayer}` });
        return;
      }
      if (singleLayer && !LAYER_NAMES.includes(singleLayer)) {
        res.status(400).json({ error: `Invalid singleLayer: ${singleLayer}` });
        return;
      }

      const result = await runManager.triggerRun({
        ticketId,
        workingDir,
        fromLayer,
        toLayer,
        singleLayer,
        ticketTitle,
        ticketBody,
        // Pass along infrastructure and code context for the orchestrator
        tfcOrg,
        tfcWorkspaceMode,
        tfcWorkspace,
        githubRepoMode,
        githubRepo,
        newRepoName,
      });

      res.status(202).json({ ...result, ticketId });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`Failed to trigger run: ${message}`);
      res.status(409).json({ error: message });
    }
  });

  // GET /runs — List all runs (optionally filtered by workingDir)
  router.get('/runs', (req, res) => {
    try {
      const workingDir = req.query.workingDir as string;

      const runs = workingDir
        ? runManager.listRuns(workingDir)
        : runManager.listAllRuns();

      const summaries = runs.map(state => {
        const isActive = runManager.isActive(state.ticketId);
        return {
          ticketId: state.ticketId,
          workingDir: state.workingDir,
          currentLayer: state.currentLayer,
          status: deriveRunStatus(state, isActive),
          layerStatuses: Object.fromEntries(
            LAYER_NAMES.map(name => [name, state.layers[name].status]),
          ),
          isActive,
          createdAt: state.createdAt,
          updatedAt: state.updatedAt,
        };
      });

      res.json(summaries);
    } catch (err) {
      logger.error(`Failed to list runs: ${err instanceof Error ? err.message : String(err)}`);
      res.json([]);
    }
  });

  // GET /runs/:ticketId — Full run status
  router.get('/runs/:ticketId', (req, res) => {
    const { ticketId } = req.params;
    const workingDir = req.query.workingDir as string;
    if (!workingDir) {
      res.status(400).json({ error: 'workingDir query parameter is required' });
      return;
    }

    const state = runManager.getRunState(workingDir, ticketId);
    if (!state) {
      res.status(404).json({ error: `Run not found: ${ticketId}` });
      return;
    }

    res.json({
      ticketId: state.ticketId,
      workingDir: state.workingDir,
      currentLayer: state.currentLayer,
      status: deriveRunStatus(state, runManager.isActive(ticketId)),
      isActive: runManager.isActive(ticketId),
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      layers: Object.fromEntries(
        LAYER_NAMES.map(name => {
          const ls = state.layers[name];
          return [name, {
            name,
            status: ls.status,
            sessionIds: ls.sessionIds,
            proofAudit: ls.result?.artifacts?.proofAudit,
            costUsd: ls.result?.artifacts?.costUsd,
            durationMs: ls.result?.artifacts?.durationMs,
            inputTokens: ls.result?.artifacts?.inputTokens,
            outputTokens: ls.result?.artifacts?.outputTokens,
            requiresHumanReview: ls.result?.artifacts?.requiresHumanReview,
            summary: ls.result?.summary,
            error: ls.result?.error,
            startedAt: ls.startedAt,
            completedAt: ls.completedAt,
          }];
        }),
      ),
    });
  });

  // POST /runs/:ticketId/resume — Resume a paused pipeline
  router.post('/runs/:ticketId/resume', async (req, res) => {
    try {
      const { ticketId } = req.params;
      const { workingDir, fromLayer } = req.body;

      if (!workingDir) {
        res.status(400).json({ error: 'workingDir is required' });
        return;
      }

      const result = await runManager.resumeRun(ticketId, workingDir, fromLayer);
      res.status(202).json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`Failed to resume run: ${message}`);
      res.status(409).json({ error: message });
    }
  });

  // DELETE /runs/:ticketId — Cancel a running pipeline
  router.delete('/runs/:ticketId', (req, res) => {
    const { ticketId } = req.params;
    const cancelled = runManager.cancelRun(ticketId);

    if (cancelled) {
      res.json({ ticketId, status: 'cancelled' });
    } else {
      res.status(404).json({ error: `No active run found for ${ticketId}` });
    }
  });

  // GET /runs/:ticketId/layers/:layer — Layer detail
  router.get('/runs/:ticketId/layers/:layer', (req, res) => {
    const { ticketId, layer } = req.params;
    const workingDir = req.query.workingDir as string;

    if (!workingDir) {
      res.status(400).json({ error: 'workingDir query parameter is required' });
      return;
    }
    if (!LAYER_NAMES.includes(layer as LayerName)) {
      res.status(400).json({ error: `Invalid layer: ${layer}` });
      return;
    }

    const state = runManager.getRunState(workingDir, ticketId);
    if (!state) {
      res.status(404).json({ error: `Run not found: ${ticketId}` });
      return;
    }

    const ls = state.layers[layer as LayerName];
    res.json({
      name: layer,
      status: ls.status,
      sessionIds: ls.sessionIds,
      approvalId: ls.approvalId,
      result: ls.result,
      startedAt: ls.startedAt,
      completedAt: ls.completedAt,
    });
  });

  // POST /runs/:ticketId/layers/:layer/approve — Approve a gate
  router.post('/runs/:ticketId/layers/:layer/approve', async (req, res) => {
    try {
      const { ticketId, layer } = req.params;
      const { workingDir } = req.body;

      if (!workingDir) {
        res.status(400).json({ error: 'workingDir is required' });
        return;
      }
      if (!LAYER_NAMES.includes(layer as LayerName)) {
        res.status(400).json({ error: `Invalid layer: ${layer}` });
        return;
      }

      const state = loadRunState(workingDir, ticketId);
      if (!state) {
        res.status(404).json({ error: `Run not found: ${ticketId}` });
        return;
      }

      // Find the next layer that's denied/pending after the approved layer
      const layerIndex = LAYER_NAMES.indexOf(layer as LayerName);
      const nextLayerIndex = layerIndex + 1;

      if (nextLayerIndex < LAYER_NAMES.length) {
        const nextLayer = LAYER_NAMES[nextLayerIndex];
        // Reset the denied layer back to pending
        if (state.layers[nextLayer].status === 'denied') {
          state.layers[nextLayer].status = 'pending';
          state.layers[nextLayer].result = undefined;
          saveRunState(state);
        }
      }

      // Resume the pipeline from the next layer
      const nextLayer = nextLayerIndex < LAYER_NAMES.length ? LAYER_NAMES[nextLayerIndex] : undefined;
      if (nextLayer) {
        await runManager.resumeRun(ticketId, workingDir, nextLayer);
      }

      res.json({ ticketId, layer, status: 'approved', resumedFrom: nextLayer });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`Failed to approve gate: ${message}`);
      res.status(500).json({ error: message });
    }
  });

  // POST /runs/:ticketId/layers/:layer/reset — Reset a layer back to pending
  router.post('/runs/:ticketId/layers/:layer/reset', async (req, res) => {
    try {
      const { ticketId, layer } = req.params;
      const { workingDir } = req.body;

      if (!workingDir) {
        res.status(400).json({ error: 'workingDir is required' });
        return;
      }
      if (!LAYER_NAMES.includes(layer as LayerName)) {
        res.status(400).json({ error: `Invalid layer: ${layer}` });
        return;
      }

      // Don't reset a layer that is actively running
      if (runManager.isActive(ticketId)) {
        res.status(409).json({ error: 'Cannot reset a layer while the pipeline is running. Cancel the run first.' });
        return;
      }

      const state = loadRunState(workingDir, ticketId);
      if (!state) {
        res.status(404).json({ error: `Run not found: ${ticketId}` });
        return;
      }

      const prevStatus = state.layers[layer as LayerName].status;
      resetLayer(state, layer as LayerName);
      logger.info(`Reset layer ${layer} (was ${prevStatus}) for ${ticketId}`);

      // Auto-resume from this layer
      const result = await runManager.resumeRun(ticketId, workingDir, layer as LayerName);

      res.json({ ticketId, layer, previousStatus: prevStatus, status: 'reset', resumed: result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`Failed to reset layer: ${message}`);
      res.status(500).json({ error: message });
    }
  });

  // POST /runs/:ticketId/layers/:layer/deny — Deny a gate
  router.post('/runs/:ticketId/layers/:layer/deny', (req, res) => {
    const { ticketId, layer } = req.params;
    const { workingDir, reason } = req.body;

    if (!workingDir) {
      res.status(400).json({ error: 'workingDir is required' });
      return;
    }
    if (!LAYER_NAMES.includes(layer as LayerName)) {
      res.status(400).json({ error: `Invalid layer: ${layer}` });
      return;
    }

    const state = loadRunState(workingDir, ticketId);
    if (!state) {
      res.status(404).json({ error: `Run not found: ${ticketId}` });
      return;
    }

    // Find the next layer and mark it as denied
    const layerIndex = LAYER_NAMES.indexOf(layer as LayerName);
    const nextLayerIndex = layerIndex + 1;

    if (nextLayerIndex < LAYER_NAMES.length) {
      markLayerDenied(state, LAYER_NAMES[nextLayerIndex], reason || 'Gate denied by user');
    }

    res.json({ ticketId, layer, status: 'denied', reason });
  });

  // GET /runs/:ticketId/events — SSE real-time updates
  router.get('/runs/:ticketId/events', (req, res) => {
    const { ticketId } = req.params;
    const workingDir = req.query.workingDir as string;

    if (!workingDir) {
      res.status(400).json({ error: 'workingDir query parameter is required' });
      return;
    }

    stateWatcher.addClient(ticketId, workingDir, res);
  });

  return router;
}

function deriveRunStatus(state: import('../../../src/types.js').RunState, isActive: boolean): string {
  const statuses = LAYER_NAMES.map(n => state.layers[n].status);

  if (statuses.some(s => s === 'running')) return 'running';
  if (statuses.some(s => s === 'denied')) return 'paused';
  if (statuses.some(s => s === 'failed')) return 'failed';
  if (statuses.every(s => s === 'completed' || s === 'skipped')) return 'completed';
  // Layers are partially complete but nothing is actively running
  if (isActive) return 'running';
  return 'stalled';
}
