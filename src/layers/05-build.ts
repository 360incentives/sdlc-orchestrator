import { z } from 'zod';
import { Layer } from './base.js';
import { SYSTEM_PROMPTS } from '../prompts/system-prompts.js';
import { OrchestratorClient } from '../client.js';
import { GitHubClient } from '../github-client.js';
import type { CheckSummary } from '../github-client.js';
import { TfcClient } from '../tfc-client.js';
import type { TfcPlanSummary } from '../tfc-client.js';
import { JiraClient } from '../jira-client.js';
import { adfDoc, adfH2, adfH3, adfP, adfUl, adfText, adfBold, adfLink, adfBadge, adfRule, statusBadgeColor } from '../jira-adf.js';
import type { AdfBlockNode } from '../jira-adf.js';
import { logger } from '../logger.js';
import type { Step, RunContext, LayerName, LayerResult } from '../types.js';

const CheckResultSchema = z.object({
  name: z.string(),
  status: z.enum(['pass', 'fail', 'pending', 'skipped']),
  detail: z.string().optional(),
  url: z.string().optional(),
});

const TfcPlanResultSchema = z.object({
  workspace: z.string(),
  organization: z.string(),
  status: z.enum(['planned', 'errored', 'unreachable']),
  additions: z.number().default(0),
  changes: z.number().default(0),
  destructions: z.number().default(0),
  runUrl: z.string().optional(),
});

export const BuildOutputSchema = z.object({
  overall_status: z.enum(['pass', 'fail', 'partial']),
  github_checks: z.array(CheckResultSchema).default([]),
  tfc_plans: z.array(TfcPlanResultSchema).default([]),
  fix_attempts: z.number().default(0),
  fix_session_ids: z.array(z.string()).default([]),
  summary: z.string(),
});

export type BuildOutput = z.infer<typeof BuildOutputSchema>;

/** Halt the pipeline if the exact same set of failing checks appears this many times in a row. */
const MAX_IDENTICAL_FAILURE_RUNS = 3;

export class BuildLayer extends Layer {
  readonly name: LayerName = 'build';
  readonly displayName = 'Build (CI)';
  readonly steps: Step[] = [
    { name: 'wait-ci', description: 'Wait for GitHub Actions checks to complete' },
    { name: 'check-tfc', description: 'Check Terraform Cloud speculative plan results' },
    { name: 'fix-failures', description: 'Fix CI failures if any (launches agent)' },
    { name: 'verify', description: 'Re-verify all checks pass after fixes' },
  ];

  getSystemPrompt(_context: RunContext): string {
    return SYSTEM_PROMPTS.build;
  }

  /**
   * Build phase is orchestrator-driven. It polls CI checks directly
   * rather than launching an agent session upfront.
   */
  async execute(client: OrchestratorClient, context: RunContext): Promise<LayerResult> {
    const startTime = Date.now();

    // --- Extract PR info from development phase ---
    const devResult = context.previousResults['development'];
    const devValidation = devResult?.artifacts?.developmentValidation as Record<string, unknown> | undefined;
    const devOutput = devResult?.artifacts?.validatedOutput as Record<string, unknown> | undefined;

    const prNumber = devValidation?.prNumber as number | undefined;
    const prUrl = devValidation?.prUrl as string | undefined;
    const branch = devOutput?.branch as string | undefined;

    if (!prNumber || !prUrl) {
      return {
        success: false,
        summary: 'No PR found from development phase',
        sessionIds: [],
        error: 'Missing prNumber or prUrl in development artifacts',
      };
    }

    // Extract repo name from PR URL: https://github.com/360incentives/repo-name/pull/1
    const repoMatch = prUrl.match(/github\.com\/([^/]+\/[^/]+)\/pull/);
    const repoName = repoMatch?.[1];
    if (!repoName) {
      return {
        success: false,
        summary: `Could not extract repo name from PR URL: ${prUrl}`,
        sessionIds: [],
        error: 'Invalid PR URL format',
      };
    }

    logger.info(`Monitoring CI for PR #${prNumber} on ${repoName}`, this.name);
    logger.info(`Branch: ${branch ?? 'unknown'}`, this.name);

    const gh = new GitHubClient();
    let fixAttempts = 0;
    let consecutiveIdenticalFailures = 0;
    const fixSessionIds: string[] = [];
    let checkSummary: CheckSummary;
    let tfcPlans: TfcPlanSummary[] = [];

    // --- Step 1: Wait for GitHub Actions checks ---
    logger.info('Waiting for GitHub Actions checks to complete...', this.name);
    checkSummary = await gh.waitForChecks(repoName, prNumber);

    if (checkSummary.total === 0) {
      logger.info('No GitHub Actions CI checks configured for this repo — skipping CI validation', this.name);
    } else {
      this.logCheckSummary(checkSummary);
    }

    // --- Step 2: Check TFC speculative plans ---
    const tfcConfig = context.config.tfc;
    if (tfcConfig) {
      logger.info('Checking Terraform Cloud speculative plans...', this.name);
      const tfc = new TfcClient(tfcConfig);
      tfcPlans = await tfc.checkSpeculativePlans(repoName);

      for (const plan of tfcPlans) {
        const icon = plan.status === 'planned' ? '+' : '!';
        logger.info(
          `  ${icon} ${plan.organization}/${plan.workspace}: ${plan.status} (+${plan.additions} ~${plan.changes} -${plan.destructions})`,
          this.name,
        );
        if (plan.runUrl) {
          logger.info(`    ${plan.runUrl}`, this.name);
        }
      }

      if (tfcPlans.length === 0) {
        logger.info('No TFC speculative plans found for this repo', this.name);
      }
    }

    // --- Step 3: Fix loop — keep fixing until CI passes or same failures repeat too many times ---
    while (checkSummary.failed > 0 || tfcPlans.some(p => p.status === 'errored')) {
      fixAttempts++;

      // Snapshot the current failure set before launching the fix
      const failedBefore = checkSummary.checks
        .filter(c => c.state === 'FAILURE' || c.state === 'ERROR')
        .map(c => c.name)
        .sort()
        .join('\x00');

      logger.info(
        `Fix attempt ${fixAttempts} — ${checkSummary.failed} failing check(s), ${consecutiveIdenticalFailures}/${MAX_IDENTICAL_FAILURE_RUNS} identical runs`,
        this.name,
      );

      const fixResult = await this.launchFixSession(client, context, repoName, branch ?? '', checkSummary, tfcPlans);
      if (fixResult.sessionId) {
        fixSessionIds.push(fixResult.sessionId);
      }

      // Re-poll checks after fix (always, regardless of whether the agent session succeeded)
      logger.info('Re-checking CI after fix...', this.name);
      checkSummary = await gh.waitForChecks(repoName, prNumber);
      this.logCheckSummary(checkSummary);

      if (checkSummary.failed === 0 && !tfcPlans.some(p => p.status === 'errored')) {
        logger.info('All checks now passing!', this.name);
        break;
      }

      // Compare failure set after fix to before
      const failedAfter = checkSummary.checks
        .filter(c => c.state === 'FAILURE' || c.state === 'ERROR')
        .map(c => c.name)
        .sort()
        .join('\x00');

      if (failedAfter === failedBefore) {
        consecutiveIdenticalFailures++;
        logger.warn(
          `Fix attempt ${fixAttempts}: same failures persisted (${consecutiveIdenticalFailures}/${MAX_IDENTICAL_FAILURE_RUNS})`,
          this.name,
        );
        if (consecutiveIdenticalFailures >= MAX_IDENTICAL_FAILURE_RUNS) {
          logger.warn(
            `Same failures repeated ${MAX_IDENTICAL_FAILURE_RUNS} times in a row — halting pipeline`,
            this.name,
          );
          break;
        }
      } else {
        // Progress was made — reset the stuck counter and keep going
        const prevCount = failedBefore.split('\x00').filter(Boolean).length;
        const currCount = failedAfter.split('\x00').filter(Boolean).length;
        logger.info(
          `Fix made progress: ${prevCount} → ${currCount} failing check(s) — resetting stuck counter`,
          this.name,
        );
        consecutiveIdenticalFailures = 0;
      }
    }

    // --- Build final output ---
    const ghChecks = checkSummary.checks.map(c => ({
      name: c.name,
      status: this.mapGhState(c.state),
      detail: c.description || undefined,
      url: c.link || undefined,
    }));

    const tfcResults = tfcPlans.map(p => ({
      workspace: p.workspace,
      organization: p.organization,
      status: p.status,
      additions: p.additions,
      changes: p.changes,
      destructions: p.destructions,
      runUrl: p.runUrl || undefined,
    }));

    const allGhPassed = checkSummary.failed === 0;
    const allTfcPassed = tfcPlans.every(p => p.status === 'planned');
    const overallStatus = (allGhPassed && allTfcPassed) ? 'pass' : (checkSummary.passed > 0 ? 'partial' : 'fail');

    const summaryParts = [
      `GH checks: ${checkSummary.passed}/${checkSummary.total} passed`,
    ];
    if (checkSummary.failed > 0) {
      summaryParts.push(`${checkSummary.failed} failed`);
    }
    if (tfcPlans.length > 0) {
      const tfcPassed = tfcPlans.filter(p => p.status === 'planned').length;
      summaryParts.push(`TFC plans: ${tfcPassed}/${tfcPlans.length} passed`);
    }
    if (fixAttempts > 0) {
      summaryParts.push(`${fixAttempts} fix attempt(s)`);
    }
    if (consecutiveIdenticalFailures >= MAX_IDENTICAL_FAILURE_RUNS) {
      summaryParts.push(`halted: same failures repeated ${MAX_IDENTICAL_FAILURE_RUNS}x`);
    }

    const durationMs = Date.now() - startTime;

    // --- Post Jira comment ---
    await this.postBuildComment(context, overallStatus, summaryParts.join(', '), prUrl, ghChecks, tfcResults);

    const output: BuildOutput = {
      overall_status: overallStatus as 'pass' | 'fail' | 'partial',
      github_checks: ghChecks,
      tfc_plans: tfcResults,
      fix_attempts: fixAttempts,
      fix_session_ids: fixSessionIds,
      summary: summaryParts.join(', '),
    };

    return {
      success: overallStatus === 'pass',
      summary: summaryParts.join(', '),
      sessionIds: fixSessionIds,
      artifacts: {
        durationMs,
        validatedOutput: output,
        buildValidation: {
          prNumber,
          prUrl,
          repoName,
          ghChecksPassed: checkSummary.passed,
          ghChecksFailed: checkSummary.failed,
          ghChecksTotal: checkSummary.total,
          tfcPlansTotal: tfcPlans.length,
          tfcPlansErrored: tfcPlans.filter(p => p.status === 'errored').length,
          fixAttempts,
          overallStatus,
        },
      },
    };
  }

  private mapGhState(state: string): 'pass' | 'fail' | 'pending' | 'skipped' {
    switch (state) {
      case 'SUCCESS': return 'pass';
      case 'FAILURE':
      case 'ERROR': return 'fail';
      case 'SKIPPED':
      case 'NEUTRAL': return 'skipped';
      default: return 'pending';
    }
  }

  private logCheckSummary(summary: CheckSummary): void {
    for (const c of summary.checks) {
      const icon = c.state === 'SUCCESS' ? '+' : c.state === 'FAILURE' || c.state === 'ERROR' ? '!' : '~';
      logger.info(`  ${icon} ${c.name}: ${c.state}`, this.name);
    }
    logger.info(
      `Checks: ${summary.passed} passed, ${summary.failed} failed, ${summary.pending} pending, ${summary.skipped} skipped`,
      this.name,
    );
  }

  /**
   * Launch an agent session to fix CI failures.
   */
  private async launchFixSession(
    client: OrchestratorClient,
    context: RunContext,
    repoName: string,
    branch: string,
    checks: CheckSummary,
    tfcPlans: TfcPlanSummary[],
  ): Promise<{ success: boolean; sessionId?: string }> {
    // Build a query describing the failures
    const failedChecks = checks.checks.filter(c => c.state === 'FAILURE' || c.state === 'ERROR');
    const erroredPlans = tfcPlans.filter(p => p.status === 'errored');

    const lines = [
      `CI checks are failing on PR branch "${branch}" in repo ${repoName}.`,
      '',
      'Failed GitHub Actions checks:',
      ...failedChecks.map(c => `- ${c.name}: ${c.state}${c.description ? ` — ${c.description}` : ''}`),
    ];

    if (erroredPlans.length > 0) {
      lines.push('', 'Failed Terraform Cloud plans:');
      for (const p of erroredPlans) {
        lines.push(`- ${p.organization}/${p.workspace}: ${p.status} — ${p.runUrl}`);
      }
    }

    // Try to get failure logs
    const gh = new GitHubClient();
    const failureLogs = gh.getFailedRunLogs(repoName, branch);
    if (failureLogs) {
      lines.push('', '## Failure Logs (truncated)', failureLogs);
    }

    // Pipeline standards (CI/CD quality gates)
    const standards = context.pipelineStandards;
    if (standards) {
      lines.push('', standards.formatForPrompt('build', context.config.pipelineStandards?.framework));
    }

    lines.push('', 'Fix the issues, commit, and push to the same branch.');

    // Override the context to use this as the query
    const fixContext: RunContext = {
      ...context,
      previousResults: {
        ...context.previousResults,
      },
    };

    try {
      // Use the base class execute which launches a standard agent session
      const originalBuildQuery = this.buildQuery.bind(this);
      this.buildQuery = () => lines.join('\n');
      const result = await Layer.prototype.execute.call(this, client, fixContext);
      this.buildQuery = originalBuildQuery;

      return {
        success: result.success,
        sessionId: result.sessionIds[0],
      };
    } catch (err) {
      logger.warn(`Fix session error: ${err instanceof Error ? err.message : err}`, this.name);
      return { success: false };
    }
  }

  /**
   * Post a summary comment to the Jira epic.
   */
  private async postBuildComment(
    context: RunContext,
    status: string,
    summary: string,
    prUrl: string,
    ghChecks: Array<{ name: string; status: string }>,
    tfcPlans: Array<{ workspace: string; organization: string; status: string }>,
  ): Promise<void> {
    const jiraConfig = context.config.jira;
    if (!jiraConfig) return;

    const jira = new JiraClient(jiraConfig);

    const isPass = status === 'pass';
    const badgeLabel = isPass ? 'PASSED' : 'FAILED';
    const badgeColor = isPass ? 'green' : 'red';

    const blocks: AdfBlockNode[] = [
      adfH2(adfText('[SDLC Orchestrator] Build Phase  '), adfBadge(badgeLabel, badgeColor)),
      adfP(
        adfBold('PR: '),
        prUrl.startsWith('http') ? adfLink(prUrl, prUrl) : adfText(prUrl),
      ),
      adfP(adfBold('Summary: '), adfText(summary)),
    ];

    if (ghChecks.length > 0) {
      blocks.push(
        adfRule(),
        adfH3(adfText('GitHub Actions')),
        adfUl(ghChecks.map(c => [
          adfText(`${c.name}  `),
          adfBadge(c.status.toUpperCase(), statusBadgeColor(c.status)),
        ])),
      );
    }

    if (tfcPlans.length > 0) {
      blocks.push(
        adfRule(),
        adfH3(adfText('Terraform Cloud Plans')),
        adfUl(tfcPlans.map(p => [
          adfText(`${p.organization}/${p.workspace}  `),
          adfBadge(p.status.toUpperCase(), statusBadgeColor(p.status)),
        ])),
      );
    }

    try {
      await jira.addCommentAdf(context.ticketId, adfDoc(...blocks));
      logger.info(`Jira comment posted to ${context.ticketId}`, this.name);
    } catch (err) {
      logger.warn(`Failed to comment on ${context.ticketId}: ${err instanceof Error ? err.message : err}`, this.name);
    }
  }
}
