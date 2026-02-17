import { z } from 'zod';
import { Layer } from './base.js';
import { SYSTEM_PROMPTS } from '../prompts/system-prompts.js';
import { OrchestratorClient } from '../client.js';
import { GitHubClient } from '../github-client.js';
import type { CheckSummary } from '../github-client.js';
import { TfcClient } from '../tfc-client.js';
import type { TfcPlanSummary } from '../tfc-client.js';
import { JiraClient } from '../jira-client.js';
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

const MAX_FIX_ATTEMPTS = 2;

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

    // --- Step 3: Fix failures if any ---
    const hasGhFailures = checkSummary.failed > 0;
    const hasTfcErrors = tfcPlans.some(p => p.status === 'errored');

    while ((hasGhFailures || hasTfcErrors) && fixAttempts < MAX_FIX_ATTEMPTS) {
      fixAttempts++;
      logger.info(`Fix attempt ${fixAttempts}/${MAX_FIX_ATTEMPTS}...`, this.name);

      const fixResult = await this.launchFixSession(client, context, repoName, branch ?? '', checkSummary, tfcPlans);
      if (fixResult.sessionId) {
        fixSessionIds.push(fixResult.sessionId);
      }

      if (!fixResult.success) {
        logger.warn('Fix session failed', this.name);
        break;
      }

      // Re-poll checks after fix
      logger.info('Re-checking CI after fix...', this.name);
      checkSummary = await gh.waitForChecks(repoName, prNumber);
      this.logCheckSummary(checkSummary);

      if (checkSummary.failed === 0) {
        logger.info('All GitHub checks now passing', this.name);
        break;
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
      success: overallStatus !== 'fail',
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

    const lines = [
      `[SDLC Orchestrator] Build phase ${status === 'pass' ? 'PASSED' : 'FAILED'}`,
      '',
      `PR: ${prUrl}`,
      `Summary: ${summary}`,
    ];

    if (ghChecks.length > 0) {
      lines.push('', 'GitHub Actions:');
      for (const c of ghChecks) {
        lines.push(`- ${c.name}: ${c.status}`);
      }
    }

    if (tfcPlans.length > 0) {
      lines.push('', 'Terraform Cloud Plans:');
      for (const p of tfcPlans) {
        lines.push(`- ${p.organization}/${p.workspace}: ${p.status}`);
      }
    }

    try {
      await jira.addComment(context.ticketId, lines.join('\n'));
      logger.info(`Jira comment posted to ${context.ticketId}`, this.name);
    } catch (err) {
      logger.warn(`Failed to comment on ${context.ticketId}: ${err instanceof Error ? err.message : err}`, this.name);
    }
  }
}
