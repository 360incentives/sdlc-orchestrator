import fs from 'node:fs';
import path from 'node:path';
import { LAYER_NAMES } from './types.js';
import type { LayerName, RunContext, RunOptions, SDLCConfig, LayerResult } from './types.js';
import { OrchestratorClient } from './client.js';
import { loadConfig } from './config.js';
import { createRunState, loadRunState, saveRunState, markLayerCompleted, markLayerSkipped, markLayerDenied } from './state.js';
import { getLayer, getAllLayers } from './layers/index.js';
import { ProofAuditor } from './proof-auditor.js';
import { loadPipelineStandards, type PipelineStandards } from './pipeline-standards.js';
import { logger } from './logger.js';
import { validateTicketId } from './security/validators.js';
import { adfDoc, adfH2, adfH3, adfP, adfUl, adfText, adfBold, adfLink, adfBadge, adfCode, adfRule, adfPanel, adfRisksTable } from './jira-adf.js';
import type { AdfBlockNode } from './jira-adf.js';

/** Maps each SDLC layer to the Jira status the epic should transition to.
 *  Multiple names are tried in order (handles workflow variations across projects). */
const LAYER_JIRA_STATUS: Partial<Record<LayerName, string[]>> = {
  initiation:  ['Ready to Start', 'Ready To Start', 'Discovery'],
  planning:    ['Pending Solution Design', 'In Progress', 'Start Progress'],
  design:      ['Solution Design', 'In Progress'],
  development: ['Agile Build & Delivery', 'In Development', 'Ready for Code Review', 'Ready For Code Review', 'In Review'],
  build:       ['Ready for Code Review'],
  'ci-pipeline': ['Ready for Testing', 'Ready For Testing'],
  test:        ['Ready for Testing', 'Ready For Testing'],
  deploy:      ['Testing'],
  release:     ['PO Review', 'PO review'],
  close:       ['Done'],
};

/** Maps each SDLC layer to the target Jira status for child stories.
 *  Uses walkToStatus() which chains through intermediate workflow transitions.
 *  Story happy path: Open → Ready to Start → In Progress → Ready for Code Review
 *    → Ready for Testing → Testing → PO Review → Done */
const LAYER_STORY_STATUS: Partial<Record<LayerName, string>> = {
  development: 'Ready for Code Review',
  test:        'Testing',
  deploy:      'PO Review',
  close:       'Done',
};

export class Orchestrator {
  private client: OrchestratorClient;
  private config: SDLCConfig;
  private proofAuditor: ProofAuditor;
  private pipelineStandards?: PipelineStandards;

  constructor(config: SDLCConfig) {
    this.config = config;
    this.client = new OrchestratorClient(config.daemon);
    this.proofAuditor = new ProofAuditor();

    if (config.pipelineStandards?.qualityGatesPath) {
      this.pipelineStandards = loadPipelineStandards(config.pipelineStandards.qualityGatesPath);
      if (this.pipelineStandards) {
        const envs = this.pipelineStandards.getRequiredEnvironments();
        const fw = config.pipelineStandards.framework;
        logger.info(`Pipeline standards loaded: environments=[${envs.join(', ')}]${fw ? `, framework=${fw}` : ''}`);
      }
    }
  }

  async run(options: RunOptions): Promise<void> {
    // ── Pre-flight checks ──────────────────────────────────────

    // 0. Validate ticket ID format
    if (!validateTicketId(options.ticketId)) {
      throw new Error(`Invalid ticket ID format: ${options.ticketId}. Expected format: PROJECT-NUMBER (e.g., ENG-123)`);
    }
    logger.info(`Validated ticket ID: ${options.ticketId}`);

    // 1. Verify working directory exists and is a git repo
    const absWorkingDir = path.resolve(options.workingDir);
    if (!fs.existsSync(absWorkingDir)) {
      throw new Error(`Working directory does not exist: ${absWorkingDir}`);
    }
    if (!fs.statSync(absWorkingDir).isDirectory()) {
      throw new Error(`Working directory is not a directory: ${absWorkingDir}`);
    }
    if (!fs.existsSync(path.join(absWorkingDir, '.git'))) {
      throw new Error(`Working directory is not a git repository: ${absWorkingDir}`);
    }
    logger.info(`Working directory: ${absWorkingDir}`);

    // 2. Verify daemon is reachable
    const healthy = await this.client.healthCheck();
    if (!healthy) {
      throw new Error(`Cannot connect to HumanLayer daemon at ${this.config.daemon.baseUrl}`);
    }
    logger.info('Connected to HumanLayer daemon');

    // 3. Verify Jira connectivity (if configured)
    if (this.config.jira) {
      try {
        const { JiraClient } = await import('./jira-client.js');
        const jira = new JiraClient(this.config.jira);
        const issue = await jira.getIssue(options.ticketId);
        if (!issue) {
          logger.error(`Jira ticket not found: ${options.ticketId}`);
          process.exit(1);
        }
        logger.info(`Jira ticket verified: ${issue.key} — ${issue.fields.summary ?? '(no summary)'}`);
      } catch (err) {
        logger.error(`Cannot connect to Jira: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
    }

    // ── Pipeline setup ─────────────────────────────────────────

    // Determine layer range
    const layersToRun = this.resolveLayerRange(options);
    logger.info(`Pipeline: ${layersToRun.join(' → ')}`);

    // Load or create run state
    let state = loadRunState(options.workingDir, options.ticketId);
    if (state) {
      logger.info(`Resuming existing run for ${options.ticketId}`);
    } else {
      state = createRunState(options.ticketId, options.workingDir, layersToRun[0]);
      saveRunState(state);
      logger.info(`Created new run for ${options.ticketId}`);
    }

    // Build context from previously completed layers
    const previousResults: Record<string, LayerResult> = {};
    for (const name of LAYER_NAMES) {
      const layerState = state.layers[name];
      if (layerState.status === 'completed' && layerState.result) {
        previousResults[name] = layerState.result;
      }
    }

    // Execute each layer
    for (const layerName of layersToRun) {
      const layerConfig = this.config.layers[layerName];

      // Skip disabled layers
      if (!layerConfig.enabled) {
        logger.info(`Skipping (disabled in config)`, layerName);
        markLayerSkipped(state, layerName);
        continue;
      }

      // Skip already completed layers
      if (state.layers[layerName].status === 'completed') {
        logger.info(`Already completed, skipping`, layerName);
        previousResults[layerName] = state.layers[layerName].result!;
        continue;
      }

      const layer = getLayer(layerName);
      logger.layerStart(layer.displayName);

      const context: RunContext = {
        ticketId: options.ticketId,
        workingDir: options.workingDir,
        previousResults,
        config: this.config,
        ticket: options.ticketTitle
          ? { title: options.ticketTitle, body: options.ticketBody }
          : undefined,
        pipelineStandards: this.pipelineStandards,
      };

      try {
        // Mark layer as running so the UI can show active status
        state.currentLayer = layerName;
        state.layers[layerName].status = 'running';
        state.layers[layerName].startedAt = new Date().toISOString();
        saveRunState(state);

        const result = await layer.execute(this.client, context);
        markLayerCompleted(state, layerName, result);
        logger.layerComplete(layer.displayName, result.success);

        // Transition Jira epic and story statuses after successful layer completion
        if (result.success) {
          await this.transitionJiraStatus(options.ticketId, layerName);
          await this.transitionStoryStatuses(options.ticketId, layerName);
        }

        if (!result.success) {
          await this.notifyLayerFailure(options.ticketId, layerName, result);
          logger.error(`Pipeline halted — ${layer.displayName} failed`, layerName);
          break;
        }

        // Proof audit: independent verification of layer output
        const audit = this.proofAuditor.audit(layerName, result, context);
        if (!audit.passed) {
          logger.warn(`Proof audit FAILED for ${layer.displayName}`, layerName);
          for (const issue of audit.issues) {
            logger.warn(`  - ${issue}`, layerName);
          }
          result.artifacts = { ...result.artifacts, proofAudit: audit, requiresHumanReview: true };
        }
        for (const warning of audit.warnings) {
          logger.info(`Proof audit warning: ${warning}`, layerName);
        }
        logger.info(
          `Proof audit: ${audit.passed ? 'PASSED' : 'FAILED'} (${audit.proof.length} checks, ${audit.issues.length} issues, ${audit.warnings.length} warnings)`,
          layerName,
        );

        previousResults[layerName] = result;

        // Gate: check if the layer's agent flagged human review
        const nextLayerIndex = layersToRun.indexOf(layerName) + 1;
        if (nextLayerIndex < layersToRun.length) {
          const requiresHumanReview = result.artifacts?.requiresHumanReview === true;

          if (requiresHumanReview) {
            // Agent validation found issues needing human attention
            await this.notifyHumanReviewNeeded(
              options.ticketId,
              layerName,
              result,
              layersToRun[nextLayerIndex],
            );
            markLayerDenied(state, layersToRun[nextLayerIndex], 'Paused — human review required');
            logger.gateDenied(layer.displayName, 'Human review required — Jira notification sent');
            logger.info('Pipeline paused — resolve issues and run `sdlc resume` to continue');
            break;
          }

          // Agent validation passed — proceed automatically
          logger.gatePassed(layer.displayName);
        }
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        logger.error(`Unexpected error: ${errorMsg}`, layerName);
        markLayerCompleted(state, layerName, {
          success: false,
          summary: `Error: ${errorMsg}`,
          sessionIds: state.layers[layerName].sessionIds,
          error: errorMsg,
        });
        break;
      }
    }

    this.client.disconnect();
    this.printSummary(state);
  }

  private resolveLayerRange(options: RunOptions): LayerName[] {
    if (options.singleLayer) {
      return [options.singleLayer];
    }

    const fromIndex = options.fromLayer
      ? LAYER_NAMES.indexOf(options.fromLayer)
      : 0;
    const toIndex = options.toLayer
      ? LAYER_NAMES.indexOf(options.toLayer)
      : LAYER_NAMES.length - 1;

    return LAYER_NAMES.slice(fromIndex, toIndex + 1) as LayerName[];
  }

  /**
   * Notify via Jira that the pipeline is paused for human review.
   * Called when a layer's agent flags requiresHumanReview in its output.
   */
  private async notifyHumanReviewNeeded(
    ticketId: string,
    completedLayer: LayerName,
    result: LayerResult,
    nextLayer: LayerName,
  ): Promise<void> {
    const validatedOutput = result.artifacts?.validatedOutput as Record<string, unknown> | undefined;

    const blocks: AdfBlockNode[] = [
      adfH2(adfText('SDLC Pipeline — '), adfBadge('HUMAN REVIEW REQUIRED', 'yellow')),
      adfP(
        adfBold('Layer: '), adfText(completedLayer),
        adfText('  →  '),
        adfBold('Next: '), adfText(nextLayer),
      ),
    ];

    // ── Layer summary ────────────────────────────────────────────
    const implSummary = validatedOutput?.implementation_summary as string | undefined;
    const designSummary = validatedOutput?.design_summary as string | undefined;
    const summaryText = implSummary || designSummary || result.summary;
    if (summaryText) {
      blocks.push(adfP(adfBold('Summary: '), adfText(summaryText)));
    }

    // ── Proof audit results (applies to ALL layers) ───────────────
    const proofAudit = result.artifacts?.proofAudit as Record<string, unknown> | undefined;
    if (proofAudit) {
      const auditIssues = proofAudit.issues as string[] | undefined;
      const auditWarnings = proofAudit.warnings as string[] | undefined;
      if (auditIssues?.length) {
        blocks.push(
          adfRule(),
          adfH3(adfText('Proof Audit Issues')),
          adfUl(auditIssues.map(issue => [adfText(issue)])),
        );
      }
      if (auditWarnings?.length) {
        blocks.push(
          adfH3(adfText('Proof Audit Warnings')),
          adfUl(auditWarnings.map(w => [adfText(w)])),
        );
      }
    }

    // ── Post-flight critical issues (development layer) ──────────
    const postFlight = result.artifacts?.postFlightResult as Record<string, unknown> | undefined;
    if (postFlight) {
      const critical = postFlight.critical as string[] | undefined;
      const pfWarnings = postFlight.warnings as string[] | undefined;
      if (critical?.length) {
        blocks.push(
          adfRule(),
          adfH3(adfText('Critical Issues')),
          adfUl(critical.map(c => [adfBadge('CRITICAL', 'red'), adfText(`  ${c}`)])),
        );
      }
      if (pfWarnings?.length) {
        blocks.push(
          adfH3(adfText('Warnings')),
          adfUl(pfWarnings.map(w => [adfBadge('WARN', 'yellow'), adfText(`  ${w}`)])),
        );
      }
    }

    // ── Known limitations (development layer) ────────────────────
    const knownLimitations = validatedOutput?.known_limitations as string[] | undefined;
    if (knownLimitations?.length) {
      blocks.push(
        adfRule(),
        adfH3(adfText('Known Limitations')),
        adfUl(knownLimitations.map(lim => [adfText(lim)])),
      );
    }

    // ── Development validation issues ────────────────────────────
    const devValidation = result.artifacts?.developmentValidation as Record<string, unknown> | undefined;
    if (devValidation) {
      const devIssues = devValidation.issues as string[] | undefined;
      if (devIssues?.length) {
        blocks.push(
          adfRule(),
          adfH3(adfText('Development Validation Issues')),
          adfUl(devIssues.map(issue => [adfText(issue)])),
        );
      }
    }

    // ── Branch and PR info (development layer) ───────────────────
    const branch = validatedOutput?.branch as string | undefined;
    const pr = validatedOutput?.pull_request as Record<string, unknown> | undefined;
    if (branch || pr) {
      const prNodes = pr?.number && typeof pr.number === 'number' && pr.number > 0 && pr.url
        ? [adfBold('PR: '), adfLink(String(pr.url), String(pr.url))]
        : branch
          ? [adfBold('PR: '), adfText('Not created — agent failed to open a pull request')]
          : [];
      blocks.push(
        adfRule(),
        ...(branch ? [adfP(adfBold('Branch: '), adfText(branch))] : []),
        ...(prNodes.length > 0 ? [adfP(...prNodes)] : []),
      );
    }

    // ── Story coverage (development layer) ───────────────────────
    const storiesImpl = validatedOutput?.stories_implemented as Array<Record<string, unknown>> | undefined;
    if (storiesImpl?.length) {
      const total = storiesImpl.length;
      const implemented = storiesImpl.filter(s => s.status === 'implemented').length;
      const blocked = storiesImpl.filter(s => s.status === 'blocked').length;
      blocks.push(
        adfRule(),
        adfH3(adfText(`Story Coverage: ${implemented}/${total}${blocked ? `  (${blocked} blocked)` : ''}`)),
        adfUl(storiesImpl.map(s => {
          const color = s.status === 'implemented' ? 'green' : s.status === 'blocked' ? 'red' : 'neutral';
          return [
            adfBadge(String(s.status).toUpperCase(), color),
            adfText(`  ${s.key}: ${s.summary}`),
            ...(s.notes ? [adfText(`  — ${s.notes}`)] : []),
          ];
        })),
      );
    }

    // ── Initiation: recommendation ───────────────────────────────
    const recommendation = validatedOutput?.recommendation as Record<string, unknown> | undefined;
    if (recommendation) {
      blocks.push(
        adfRule(),
        adfP(adfBold('Decision: '), adfText(String(recommendation.decision ?? ''))),
      );
      if (recommendation.rationale) {
        blocks.push(adfP(adfBold('Rationale: '), adfText(String(recommendation.rationale))));
      }
      const constraints = recommendation.constraints as string[] | undefined;
      if (constraints?.length) {
        blocks.push(
          adfH3(adfText('Constraints to Resolve')),
          adfUl(constraints.map(c => [adfText(c)])),
        );
      }
    }

    // ── Initiation: open questions ────────────────────────────────
    const openQuestions = validatedOutput?.open_questions as string[] | undefined;
    if (openQuestions?.length) {
      blocks.push(
        adfRule(),
        adfH3(adfText('Open Questions')),
        adfUl(openQuestions.map(q => [adfText(q)])),
      );
    }

    // ── Initiation: standards validation ─────────────────────────
    const standardsValidation = validatedOutput?.standards_validation as Record<string, unknown> | undefined;
    if (standardsValidation) {
      const svIssues: string[] = [];
      const hierarchy = standardsValidation.work_item_hierarchy as Record<string, unknown> | undefined;
      if (hierarchy && !hierarchy.valid) {
        svIssues.push(`Work item hierarchy: ${hierarchy.cycle_fit || 'Epic missing parent Initiative'}`);
      }
      if (standardsValidation.epic_statement_complete === false) {
        svIssues.push('Epic statement is incomplete (missing Business Outcomes or Leading Indicators)');
      }
      if (standardsValidation.user_story_format_valid === false) {
        svIssues.push('User stories do not follow required "As a.../I want to.../so that..." format');
      }
      const archAssessment = standardsValidation.architecture_assessment_needed as string | undefined;
      if (archAssessment === 'L2' || archAssessment === 'L3') {
        svIssues.push(`${archAssessment} Architecture Assessment required — architect review needed before proceeding`);
      }
      if (svIssues.length > 0) {
        blocks.push(
          adfRule(),
          adfH3(adfText('Standards Validation Issues')),
          adfUl(svIssues.map(issue => [adfBadge('FAIL', 'red'), adfText(`  ${issue}`)])),
        );
      }
      if (archAssessment === 'L1') {
        blocks.push(
          adfPanel('info',
            adfP(adfBold('L1 Architecture Assessment: '), adfText('Required for this work. Satisfied by the ADR and ADD produced in the planning and design phases — no separate review board needed.')),
          ),
        );
      }
    }

    // ── Initiation: high-impact risks ────────────────────────────
    const risks = validatedOutput?.risks as Array<Record<string, string>> | undefined;
    if (risks?.length) {
      const highRisks = risks.filter(r => r.impact === 'high' || r.likelihood === 'high');
      if (highRisks.length > 0) {
        blocks.push(
          adfRule(),
          adfH3(adfText('High-Priority Risks')),
          adfRisksTable(highRisks.map(r => ({
            id: r.id ?? '',
            description: r.description ?? '',
            likelihood: r.likelihood ?? '',
            impact: r.impact ?? '',
            mitigation: r.mitigation ?? '',
          }))),
        );
      }
    }

    // ── Design: compliance deviations/gaps ───────────────────────
    const compliance = validatedOutput?.compliance as Record<string, unknown> | undefined;
    if (compliance) {
      const deviations = compliance.deviations as Array<Record<string, string>> | undefined;
      if (deviations?.length) {
        blocks.push(
          adfRule(),
          adfH3(adfText(`Standards Deviations (${deviations.length})`)),
          adfUl(deviations.map(d => [
            adfBadge(d.severity?.toUpperCase() ?? 'DEVIATION', d.severity === 'critical' ? 'red' : d.severity === 'high' ? 'yellow' : 'neutral'),
            adfText(`  ${d.design_aspect}: deviates from `),
            adfBold(`"${d.standard}"`),
            adfText(`  — ${d.justification}  (Risk: ${d.risk})`),
          ])),
        );
      }
      const gaps = compliance.gaps as Array<Record<string, string>> | undefined;
      if (gaps?.length) {
        blocks.push(
          adfH3(adfText(`Standards Gaps (${gaps.length})`)),
          adfUl(gaps.map(g => [
            adfBold(`${g.design_aspect}: `), adfText(g.description),
            adfText(`  — Recommendation: ${g.recommendation}`),
          ])),
        );
      }
    }

    // ── Confluence/design doc link ────────────────────────────────
    const confluenceValidation = result.artifacts?.confluenceValidation as Record<string, unknown> | undefined;
    if (confluenceValidation?.pageUrl) {
      blocks.push(
        adfRule(),
        adfP(adfBold('Design Doc: '), adfLink('View ADD', String(confluenceValidation.pageUrl))),
      );
    }

    blocks.push(
      adfRule(),
      adfPanel('note',
        adfP(
          adfText('Resolve the items above, then run '),
          adfCode(`sdlc resume --ticket ${ticketId}`),
          adfText(' to continue the pipeline.'),
        ),
      ),
    );

    await this.postJiraNotificationAdf(ticketId, adfDoc(...blocks));
  }

  /**
   * Notify via Jira when a layer fails.
   */
  private async notifyLayerFailure(
    ticketId: string,
    layerName: LayerName,
    result: LayerResult,
  ): Promise<void> {
    const blocks: AdfBlockNode[] = [
      adfH2(adfText('SDLC Pipeline — '), adfBadge('LAYER FAILED', 'red')),
      adfP(adfBold('Layer: '), adfText(layerName)),
      adfP(adfBold('Summary: '), adfText(result.summary ?? 'No summary available')),
    ];

    if (result.error) {
      blocks.push(
        adfPanel('error',
          adfP(adfBold('Error: '), adfText(result.error)),
        ),
      );
    }

    blocks.push(
      adfRule(),
      adfPanel('note',
        adfP(
          adfText('Investigate the failure, then run '),
          adfCode('sdlc resume'),
          adfText(' to retry from this layer.'),
        ),
      ),
    );

    await this.postJiraNotificationAdf(ticketId, adfDoc(...blocks));
  }

  /**
   * Post a comment to the Jira ticket. Fails silently if Jira is not configured.
   */
  private async postJiraNotification(ticketId: string, message: string): Promise<void> {
    if (!this.config.jira) {
      logger.warn('Jira not configured — cannot send notification');
      return;
    }

    try {
      const { JiraClient } = await import('./jira-client.js');
      const jira = new JiraClient(this.config.jira);
      await jira.addComment(ticketId, message);
      logger.info(`Jira notification sent to ${ticketId}`);
    } catch (err) {
      logger.warn(`Failed to send Jira notification: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Post a structured ADF comment to the Jira ticket. Fails silently if Jira is not configured.
   */
  private async postJiraNotificationAdf(ticketId: string, doc: import('./jira-adf.js').AdfDoc): Promise<void> {
    if (!this.config.jira) {
      logger.warn('Jira not configured — cannot send notification');
      return;
    }

    try {
      const { JiraClient } = await import('./jira-client.js');
      const jira = new JiraClient(this.config.jira);
      await jira.addCommentAdf(ticketId, doc);
      logger.info(`Jira notification sent to ${ticketId}`);
    } catch (err) {
      logger.warn(`Failed to send Jira notification: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Transition the Jira epic to the appropriate status for the completed layer.
   * Non-blocking — logs a warning if the transition isn't available.
   */
  private async transitionJiraStatus(ticketId: string, layerName: LayerName): Promise<void> {
    if (!this.config.jira) return;
    const targets = LAYER_JIRA_STATUS[layerName];
    if (!targets?.length) return;

    try {
      const { JiraClient } = await import('./jira-client.js');
      const jira = new JiraClient(this.config.jira);
      const result = await jira.transitionToStatus(ticketId, ...targets);
      if (result) {
        logger.info(`Transitioned ${ticketId} to "${result}"`, layerName);
      } else {
        const available = await jira.getTransitions(ticketId);
        const names = available.map(t => `"${t.name}" → ${t.toName}`).join(', ');
        logger.warn(`No matching transition for ${ticketId} (tried: ${targets.join(', ')}; available: ${names || 'none'})`, layerName);
      }
    } catch (err) {
      logger.warn(`Failed to transition ${ticketId}: ${err instanceof Error ? err.message : String(err)}`, layerName);
    }
  }

  /**
   * Transition all child stories to the appropriate status for the completed layer.
   * Uses walkToStatus() to chain through intermediate Jira workflow transitions.
   * Sets Story Points and Cycle before moving past "Ready to Start" (Jira automation requirement).
   */
  private async transitionStoryStatuses(ticketId: string, layerName: LayerName): Promise<void> {
    if (!this.config.jira) return;
    const targetStatus = LAYER_STORY_STATUS[layerName];
    if (!targetStatus) return;

    try {
      const { JiraClient } = await import('./jira-client.js');
      const jira = new JiraClient(this.config.jira);
      const children = await jira.getChildIssues(ticketId);
      const stories = children.filter(c => c.fields.issuetype?.name === 'Story');

      let transitioned = 0;
      for (const story of stories) {
        const currentStatus = story.fields.status?.name ?? 'Open';

        // Skip if already at or past target
        if (currentStatus.toLowerCase() === targetStatus.toLowerCase()) {
          transitioned++;
          continue;
        }

        try {
          const reached = await jira.walkToStatus(story.key, targetStatus);
          logger.info(`${story.key} → "${reached}"`, layerName);
          transitioned++;
        } catch (err) {
          logger.warn(`Failed to transition ${story.key}: ${err instanceof Error ? err.message : String(err)}`, layerName);
        }
      }

      if (stories.length > 0) {
        logger.info(`Stories transitioned: ${transitioned}/${stories.length} → "${targetStatus}"`, layerName);
      }
    } catch (err) {
      logger.warn(`Failed to transition stories: ${err instanceof Error ? err.message : String(err)}`, layerName);
    }
  }

  private printSummary(state: import('./types.js').RunState): void {
    console.log(`\n${'═'.repeat(60)}`);
    console.log(`  PIPELINE SUMMARY — ${state.ticketId}`);
    console.log(`${'═'.repeat(60)}`);

    for (const name of LAYER_NAMES) {
      const ls = state.layers[name];
      const icon = {
        completed: '✓',
        failed: '✗',
        skipped: '○',
        denied: '⊘',
        pending: '·',
        running: '▶',
      }[ls.status];
      const color = {
        completed: '\x1b[32m',
        failed: '\x1b[31m',
        skipped: '\x1b[90m',
        denied: '\x1b[31m',
        pending: '\x1b[90m',
        running: '\x1b[33m',
      }[ls.status];

      const cost = ls.result?.artifacts?.costUsd;
      const costStr = typeof cost === 'number' ? ` ($${cost.toFixed(4)})` : '';

      console.log(`  ${color}${icon}\x1b[0m ${name.padEnd(14)} ${ls.status}${costStr}`);
    }

    console.log(`\n  State: ${state.workingDir}/.sdlc-orchestrator/${state.ticketId}.json`);
    console.log(`${'═'.repeat(60)}\n`);
  }
}

export async function runPipeline(options: RunOptions): Promise<void> {
  const config = loadConfig(options.configPath);
  const orchestrator = new Orchestrator(config);
  await orchestrator.run(options);
}
