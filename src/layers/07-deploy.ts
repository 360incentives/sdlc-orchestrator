import fs from 'fs';
import path from 'path';
import { gitCommand, ghCommand } from '../security/command-execution.js';
import { z } from 'zod';
import { Layer } from './base.js';
import { SYSTEM_PROMPTS } from '../prompts/system-prompts.js';
import { OrchestratorClient } from '../client.js';
import { GitHubClient } from '../github-client.js';
import { TfcClient, type TfcCostEstimate } from '../tfc-client.js';
import { JiraClient } from '../jira-client.js';
import { adfDoc, adfH2, adfH3, adfP, adfUl, adfText, adfBold, adfLink, adfBadge, adfRule, statusBadgeColor } from '../jira-adf.js';
import type { AdfBlockNode, AdfInlineNode } from '../jira-adf.js';
import { ConfluenceClient } from '../confluence-client.js';
import { logger } from '../logger.js';
import type { Step, RunContext, LayerName, LayerResult, ValidationResult } from '../types.js';

// --- Zod Schemas ---

const ENVIRONMENTS = ['dev', 'qa', 'staging', 'prod'] as const;
type Environment = (typeof ENVIRONMENTS)[number];

const CostEstimateSchema = z.object({
  prior_monthly_cost: z.string(),
  proposed_monthly_cost: z.string(),
  delta_monthly_cost: z.string(),
  matched_resources: z.number(),
  unmatched_resources: z.number(),
}).optional();

const EnvironmentDeploymentSchema = z.object({
  environment: z.enum(ENVIRONMENTS),
  workspace: z.string(),
  organization: z.string(),
  run_id: z.string(),
  plan_status: z.enum(['planned', 'errored', 'unreachable']),
  apply_status: z.enum(['applied', 'errored', 'skipped', 'pending']),
  additions: z.number().default(0),
  changes: z.number().default(0),
  destructions: z.number().default(0),
  run_url: z.string().optional(),
  approval_required: z.boolean(),
  auto_apply: z.boolean(),
  cost_estimate: CostEstimateSchema,
  fix_attempts: z.number().default(0),
  fix_session_ids: z.array(z.string()).default([]),
});

const AggregatedCostEstimateSchema = z.object({
  total_prior_monthly_cost: z.string(),
  total_proposed_monthly_cost: z.string(),
  total_delta_monthly_cost: z.string(),
  by_environment: z.record(z.enum(ENVIRONMENTS), CostEstimateSchema),
}).optional();

export const DeployOutputSchema = z.object({
  overall_status: z.enum(['success', 'partial', 'failed', 'blocked']),
  pr_merged: z.boolean(),
  merge_sha: z.string().optional(),
  tfc_resources_pr_merged: z.boolean().default(false),
  environments: z.array(EnvironmentDeploymentSchema).default([]),
  highest_env_deployed: z.enum(['none', ...ENVIRONMENTS]),
  summary: z.string(),
  blocking_issues: z.array(z.string()).default([]),
  cost_estimates: AggregatedCostEstimateSchema,
  fix_attempts: z.number().default(0),
  fix_session_ids: z.array(z.string()).default([]),
});

export type DeployOutput = z.infer<typeof DeployOutputSchema>;

// Environments that require manual approval before apply
const APPROVAL_REQUIRED: Set<Environment> = new Set(['qa', 'staging', 'prod']);

// Order of deployment promotion
const PROMOTION_ORDER: Environment[] = ['dev', 'qa', 'staging', 'prod'];

// --- TFC Fix Agent ---

const MAX_TFC_FIX_ATTEMPTS = 3;

type TfcErrorCategory =
  | 'tag_policy_violation'
  | 'type_mismatch'
  | 'invalid_resource_argument'
  | 'set_indexing'
  | 'iam_policy_error'
  | 'duplicate_declaration'
  | 'provider_init_error'
  | 'unknown';

interface TfcErrorContext {
  phase: 'plan' | 'apply';
  runId: string;
  runUrl: string;
  workspace: string;
  organization: string;
  environment: Environment;
  errorLog: string;
  errorCategory: TfcErrorCategory;
  mentionedFiles: string[];
  workingDirectory: string | null;
}

interface WorkspaceInfo {
  id: string;
  name: string;
  autoApply: boolean;
  environment: Environment;
  organization: string;
  workingDirectory: string | null;
  fileTriggersEnabled: boolean;
  triggerPrefixes: string[];
}

export class DeployLayer extends Layer {
  readonly name: LayerName = 'deploy';
  readonly displayName = 'Deploy';
  readonly steps: Step[] = [
    { name: 'gate-check', description: 'Verify test phase gates pass' },
    { name: 'merge-pr', description: 'Merge PR to main branch' },
    { name: 'deploy-dev', description: 'Deploy to dev (auto-approve)' },
    { name: 'deploy-qa', description: 'Deploy to QA (requires approval)' },
    { name: 'deploy-staging', description: 'Deploy to staging (requires approval)' },
    { name: 'deploy-prod', description: 'Deploy to production (requires approval)' },
    { name: 'post-deploy', description: 'Post deployment summary to Jira' },
  ];

  getSystemPrompt(_context: RunContext): string {
    return SYSTEM_PROMPTS.deploy;
  }

  validateContext(context: RunContext): ValidationResult {
    const missing: string[] = [];
    if (!context.previousResults['test']) {
      missing.push('test phase result');
    }
    if (!context.previousResults['build']) {
      missing.push('build phase result');
    }
    if (!context.previousResults['development']) {
      missing.push('development phase result');
    }
    return { ok: missing.length === 0, missing };
  }

  /**
   * Deploy is orchestrator-driven. It merges the PR, monitors TFC runs
   * triggered by VCS webhooks, and progressively confirms applies across
   * environments: dev → qa → staging → prod.
   */
  async execute(client: OrchestratorClient, context: RunContext): Promise<LayerResult> {
    const startTime = Date.now();
    const blockingIssues: string[] = [];
    let totalFixAttempts = 0;
    const allFixSessionIds: string[] = [];

    // --- Step 1: Gate check — verify test phase passed ---
    const testResult = context.previousResults['test'];
    const testValidation = testResult?.artifacts?.testValidation as Record<string, unknown> | undefined;
    const gateRecommendation = testValidation?.gateRecommendation as string | undefined;

    if (gateRecommendation === 'block') {
      logger.error('Test phase gate recommendation is BLOCK — aborting deploy', this.name);
      return {
        success: false,
        summary: 'Deploy blocked by test phase gate',
        sessionIds: [],
        error: `Test phase blocking issues: ${(testValidation?.blockingIssues as string[])?.join('; ') ?? 'unknown'}`,
        artifacts: { validatedOutput: { overall_status: 'blocked', pr_merged: false, environments: [], highest_env_deployed: 'none', summary: 'Blocked by test phase', blocking_issues: ['Test phase gate = block'] } },
      };
    }

    if (gateRecommendation === 'human_review_required') {
      logger.warn('Test phase requires human review — proceeding with caution', this.name);
    }

    // --- Extract PR / repo info from prior phases ---
    const devResult = context.previousResults['development'];
    const devValidation = devResult?.artifacts?.developmentValidation as Record<string, unknown> | undefined;
    const buildValidation = context.previousResults['build']?.artifacts?.buildValidation as Record<string, unknown> | undefined;

    const prNumber = devValidation?.prNumber as number | undefined;
    const prUrl = devValidation?.prUrl as string | undefined;
    const repoName = buildValidation?.repoName as string | undefined ?? extractRepoFromUrl(prUrl);

    if (!prNumber || !repoName) {
      return {
        success: false,
        summary: 'No PR or repo found from development/build phases',
        sessionIds: [],
        error: 'Missing prNumber or repoName in prior phase artifacts',
      };
    }

    logger.info(`Deploying PR #${prNumber} on ${repoName}`, this.name);

    const gh = new GitHubClient();
    const tfcConfig = context.config.tfc;

    if (!tfcConfig) {
      return {
        success: false,
        summary: 'No TFC configuration found — cannot deploy',
        sessionIds: [],
        error: 'Missing tfc config in sdlc.config.json',
      };
    }

    const tfc = new TfcClient(tfcConfig);

    // --- Step 2a: Merge tfc-resources PR (workspace definitions) ---
    const tfcResourcesPr = devValidation?.tfcResourcesPr as {
      url?: string; number?: number; repo?: string; branch?: string; workspaces_defined?: string[];
    } | undefined;

    let tfcResourcesPrMerged = false;
    if (tfcResourcesPr?.number) {
      const tfcRepo = tfcResourcesPr.repo || '360incentives/tfc-resources';
      const tfcPrNum = tfcResourcesPr.number;
      logger.info(`Found tfc-resources PR #${tfcPrNum} — checking status...`, this.name);

      const tfcPrStatus = gh.getPrStatus(tfcRepo, tfcPrNum);

      if (tfcPrStatus.state === 'MERGED') {
        logger.info(`tfc-resources PR #${tfcPrNum} already merged`, this.name);
        tfcResourcesPrMerged = true;
      } else if (tfcPrStatus.state === 'OPEN') {
        // Check if PR contains production workspace definitions
        const workspacesDefined = tfcResourcesPr.workspaces_defined ?? [];
        const hasProdWorkspaces = workspacesDefined.some(
          ws => /-prod(?:-|$)/.test(ws) || ws.includes('production')
        );

        if (hasProdWorkspaces) {
          logger.info(`tfc-resources PR #${tfcPrNum} includes production workspace definitions — flagging for awareness`, this.name);
          logger.info(`Production workspaces: ${workspacesDefined.filter(ws => /-prod(?:-|$)/.test(ws)).join(', ')}`, this.name);
        }

        // Pre-merge validation: check for duplicate module names
        const tfcRepoDir = tfcConfig.resourcesRepoDir;
        const prBranch = tfcResourcesPr.branch || `feature/${context.ticketId}-tfc-workspaces`;
        if (tfcRepoDir && fs.existsSync(tfcRepoDir)) {
          logger.info('Running tfc-resources pre-merge validation...', this.name);
          const validationIssues = this.validateTfcResourcesBranch(tfcRepoDir, prBranch);
          if (validationIssues.length > 0) {
            for (const issue of validationIssues) {
              logger.error(`  tfc-resources: ${issue}`, this.name);
            }
            blockingIssues.push(`tfc-resources PR #${tfcPrNum} has validation issues: ${validationIssues.join('; ')}`);
            logger.warn(`Skipping tfc-resources merge due to ${validationIssues.length} validation issue(s)`, this.name);
          }
        }

        if (!blockingIssues.some(i => i.includes('tfc-resources') && i.includes('validation'))) {
          // Auto-approve and merge — workspace definitions are safe to merge
          // (actual infrastructure deploys still require approval per APPROVAL_REQUIRED)
          logger.info(`Auto-approving tfc-resources PR #${tfcPrNum}...`, this.name);
          gh.approvePr(tfcRepo, tfcPrNum);

          logger.info(`Auto-merging tfc-resources PR #${tfcPrNum}...`, this.name);
          const tfcMergeResult = gh.mergePr(tfcRepo, tfcPrNum, 'squash');

          if (tfcMergeResult.success) {
            logger.info(`tfc-resources PR #${tfcPrNum} merged — workspaces will be provisioned by TFC`, this.name);
            tfcResourcesPrMerged = true;
            // Wait for TFC to provision the workspaces
            logger.info('Waiting for TFC workspace provisioning (30s)...', this.name);
            await sleep(30_000);
          } else {
            logger.warn(`Failed to merge tfc-resources PR #${tfcPrNum}: ${tfcMergeResult.error}`, this.name);
            blockingIssues.push(`tfc-resources PR #${tfcPrNum} merge failed: ${tfcMergeResult.error}`);
          }
        }
      } else {
        logger.warn(`tfc-resources PR #${tfcPrNum} is ${tfcPrStatus.state} — cannot merge`, this.name);
      }
    } else {
      // No tfc-resources PR in development artifacts — try to find one via search
      const foundPr = gh.findPr('360incentives/tfc-resources', context.ticketId);
      if (foundPr) {
        logger.info(`Discovered tfc-resources PR #${foundPr.number} via search: "${foundPr.title}"`, this.name);

        if (foundPr.state === 'OPEN') {
          // Pre-merge validation
          const tfcRepoDir = tfcConfig.resourcesRepoDir;
          let searchPrValid = true;
          if (tfcRepoDir && fs.existsSync(tfcRepoDir)) {
            logger.info('Running tfc-resources pre-merge validation...', this.name);
            // Detect branch name from the PR
            let searchBranch = `feature/${context.ticketId}-tfc-workspaces`;
            try {
              const prDetails = ghCommand(
                ['pr', 'view', String(foundPr.number), '--repo', '360incentives/tfc-resources', '--json', 'headRefName', '--jq', '.headRefName'],
                undefined,
                { timeout: 10000 },
              );
              if (prDetails) searchBranch = prDetails;
            } catch { /* use default */ }

            const validationIssues = this.validateTfcResourcesBranch(tfcRepoDir, searchBranch);
            if (validationIssues.length > 0) {
              for (const issue of validationIssues) {
                logger.error(`  tfc-resources: ${issue}`, this.name);
              }
              logger.warn(`Skipping tfc-resources merge due to ${validationIssues.length} validation issue(s)`, this.name);
              searchPrValid = false;
            }
          }

          if (searchPrValid) {
            logger.info(`Auto-approving and merging tfc-resources PR #${foundPr.number}...`, this.name);
            gh.approvePr('360incentives/tfc-resources', foundPr.number);
            const mergeResult = gh.mergePr('360incentives/tfc-resources', foundPr.number, 'squash');

            if (mergeResult.success) {
              logger.info(`tfc-resources PR #${foundPr.number} merged`, this.name);
              tfcResourcesPrMerged = true;
              await sleep(30_000);
            } else {
              logger.warn(`Failed to merge tfc-resources PR #${foundPr.number}: ${mergeResult.error}`, this.name);
            }
          }
        }
      }
    }

    // --- Step 2b: Merge main feature PR ---
    logger.info(`Checking PR #${prNumber} status...`, this.name);
    const prStatus = gh.getPrStatus(repoName, prNumber);

    if (prStatus.state === 'MERGED') {
      logger.info('PR is already merged — proceeding to deployment monitoring', this.name);
    } else if (prStatus.state !== 'OPEN') {
      return {
        success: false,
        summary: `PR #${prNumber} is ${prStatus.state} — cannot merge`,
        sessionIds: [],
        error: `PR state: ${prStatus.state}`,
      };
    } else {
      logger.info(`Merging PR #${prNumber} via squash...`, this.name);
      const mergeResult = gh.mergePr(repoName, prNumber, 'squash');

      if (!mergeResult.success) {
        return {
          success: false,
          summary: `Failed to merge PR #${prNumber}: ${mergeResult.error}`,
          sessionIds: [],
          error: mergeResult.error,
        };
      }

      logger.info(`PR #${prNumber} merged${mergeResult.sha ? ` (${mergeResult.sha.slice(0, 8)})` : ''}`, this.name);
    }

    // --- Step 3: Wait for VCS-triggered TFC runs ---
    logger.info('Waiting for TFC runs to be triggered by VCS webhook...', this.name);
    await sleep(15_000); // Give webhooks time to fire

    // --- Step 4: Discover workspaces connected to this repo ---
    // Determine expected workspaces from dev phase artifacts
    const expectedWorkspaces = tfcResourcesPr?.workspaces_defined ?? [];
    const expectsWorkspaces = expectedWorkspaces.length > 0;

    let workspaces = await this.discoverWorkspaces(tfc, repoName, tfcConfig);

    // If tfc-resources PR was just merged and no workspaces found, retry with backoff
    // TFC workspace provisioning can take time after the tfc-resources merge applies
    if (workspaces.length === 0 && tfcResourcesPrMerged && expectsWorkspaces) {
      const retryDelays = [30_000, 60_000, 60_000]; // 30s, 60s, 60s
      for (let i = 0; i < retryDelays.length; i++) {
        logger.info(
          `No workspaces found yet — tfc-resources PR was just merged. Retrying workspace discovery (${i + 1}/${retryDelays.length}) after ${retryDelays[i] / 1000}s...`,
          this.name,
        );
        await sleep(retryDelays[i]);
        workspaces = await this.discoverWorkspaces(tfc, repoName, tfcConfig);
        if (workspaces.length > 0) {
          logger.info(`Found ${workspaces.length} workspace(s) after retry ${i + 1}`, this.name);
          break;
        }
      }
    }

    if (workspaces.length === 0) {
      if (expectsWorkspaces) {
        // Dev phase defined workspaces but none were discovered — this is a failure
        const missingMsg = `Expected ${expectedWorkspaces.length} workspace(s) from tfc-resources PR (${expectedWorkspaces.join(', ')}) but none were found in TFC.` +
          (tfcResourcesPrMerged
            ? ' The tfc-resources PR was merged but workspaces may not have been provisioned yet — check TFC for errors.'
            : ' The tfc-resources PR was NOT merged — workspaces cannot exist until it is merged.');
        logger.error(missingMsg, this.name);
        blockingIssues.push(missingMsg);

        const output: DeployOutput = {
          overall_status: 'failed',
          pr_merged: true,
          merge_sha: undefined,
          tfc_resources_pr_merged: tfcResourcesPrMerged,
          environments: [],
          highest_env_deployed: 'none',
          summary: `PR merged but expected TFC workspaces not found — deployment cannot proceed`,
          blocking_issues: blockingIssues,
          fix_attempts: 0,
          fix_session_ids: [],
        };

        await this.postDeploymentSummary(context, output);

        return {
          success: false,
          summary: output.summary,
          sessionIds: [],
          error: missingMsg,
          artifacts: { durationMs: Date.now() - startTime, validatedOutput: output },
        };
      }

      // No workspaces expected and none found — legitimate non-TFC repo
      logger.info('No TFC workspaces found and none expected — this repo may not use TFC', this.name);
      const output: DeployOutput = {
        overall_status: 'success',
        pr_merged: true,
        merge_sha: undefined,
        tfc_resources_pr_merged: tfcResourcesPrMerged,
        environments: [],
        highest_env_deployed: 'none',
        summary: 'PR merged — no TFC workspaces associated with this repo',
        blocking_issues: [],
        fix_attempts: 0,
        fix_session_ids: [],
      };

      await this.postDeploymentSummary(context, output);

      return {
        success: true,
        summary: output.summary,
        sessionIds: [],
        artifacts: { durationMs: Date.now() - startTime, validatedOutput: output },
      };
    }

    // Group workspaces by environment
    const envWorkspaces = new Map<Environment, WorkspaceInfo[]>();
    for (const ws of workspaces) {
      const existing = envWorkspaces.get(ws.environment) ?? [];
      existing.push(ws);
      envWorkspaces.set(ws.environment, existing);
    }

    logger.info(`Found ${workspaces.length} workspace(s) across ${envWorkspaces.size} environment(s):`, this.name);
    for (const [env, wsList] of envWorkspaces) {
      for (const ws of wsList) {
        logger.info(`  ${env}: ${ws.organization}/${ws.name} (auto-apply: ${ws.autoApply})`, this.name);
      }
    }

    // --- Step 5: Progressive promotion ---
    const deployments: z.infer<typeof EnvironmentDeploymentSchema>[] = [];
    let highestDeployed: 'none' | Environment = 'none';
    let promotionFailed = false;

    for (const env of PROMOTION_ORDER) {
      const envWs = envWorkspaces.get(env);
      if (!envWs || envWs.length === 0) {
        logger.info(`No workspaces for ${env} — skipping`, this.name);
        continue;
      }

      if (promotionFailed) {
        // Mark remaining environments as skipped
        for (const ws of envWs) {
          deployments.push({
            environment: env,
            workspace: ws.name,
            organization: ws.organization,
            run_id: '',
            plan_status: 'unreachable',
            apply_status: 'skipped',
            additions: 0,
            changes: 0,
            destructions: 0,
            approval_required: APPROVAL_REQUIRED.has(env),
            auto_apply: ws.autoApply,
            fix_attempts: 0,
            fix_session_ids: [],
          });
        }
        continue;
      }

      logger.info(`--- Deploying to ${env.toUpperCase()} ---`, this.name);

      // Check if approval is needed and not auto-approved
      if (APPROVAL_REQUIRED.has(env)) {
        const layerConfig = context.config.layers['deploy'];
        const autoApproveEnvs = layerConfig.autoApproveEnvironments ?? PROMOTION_ORDER;
        const isAutoApproved = autoApproveEnvs.includes(env);

        if (!isAutoApproved) {
          // Pause pipeline — return partial result for human review
          logger.info(`[APPROVAL REQUIRED] ${env.toUpperCase()} requires human approval — pausing pipeline`, this.name);

          const output: DeployOutput = {
            overall_status: 'partial',
            pr_merged: true,
            tfc_resources_pr_merged: tfcResourcesPrMerged,
            environments: deployments,
            highest_env_deployed: highestDeployed,
            summary: `Deployed through ${highestDeployed || 'none'} — awaiting approval for ${env}`,
            blocking_issues: [`Manual approval required for ${env.toUpperCase()}`],
            fix_attempts: totalFixAttempts,
            fix_session_ids: allFixSessionIds,
          };

          return {
            success: true,
            summary: output.summary,
            sessionIds: allFixSessionIds,
            artifacts: {
              durationMs: Date.now() - startTime,
              validatedOutput: output,
              deployValidation: {
                prNumber, prUrl, repoName,
                prMerged: true,
                overallStatus: 'partial',
                highestEnvDeployed: highestDeployed,
                workspacesTotal: workspaces.length,
                workspacesApplied: deployments.filter(d => d.apply_status === 'applied').length,
                workspacesErrored: deployments.filter(d => d.apply_status === 'errored').length,
                blockingIssues: output.blocking_issues,
                awaitingApprovalFor: env,
              },
              requiresHumanReview: true,
            },
          };
        }

        logger.info(`${env.toUpperCase()} auto-approved (configured in autoApproveEnvironments)`, this.name);
      }

      for (const ws of envWs) {
        const orgToken = tfcConfig.organizations[ws.organization]?.apiToken;
        const deployment = await this.deployToWorkspace(tfc, ws, env, orgToken, client, context);
        deployments.push(deployment);
        totalFixAttempts += deployment.fix_attempts ?? 0;
        allFixSessionIds.push(...(deployment.fix_session_ids ?? []));

        if (deployment.apply_status === 'errored') {
          promotionFailed = true;
          blockingIssues.push(`${env}/${ws.name}: apply failed (run ${deployment.run_id})`);
          logger.error(`Apply failed for ${ws.organization}/${ws.name} — halting promotion`, this.name);
          break;
        } else if (deployment.plan_status === 'errored') {
          promotionFailed = true;
          blockingIssues.push(`${env}/${ws.name}: plan errored (run ${deployment.run_id})`);
          logger.error(`Plan errored for ${ws.organization}/${ws.name} — halting promotion`, this.name);
          break;
        }
      }

      if (!promotionFailed) {
        highestDeployed = env;
        logger.info(`${env.toUpperCase()} deployment complete`, this.name);
      }
    }

    // --- Build output ---
    const anyErrored = deployments.some(d => d.apply_status === 'errored' || d.plan_status === 'errored');
    const overallStatus = anyErrored ? (highestDeployed !== 'none' ? 'partial' : 'failed') : 'success';

    const summaryParts = [`PR #${prNumber} merged`];
    if (highestDeployed !== 'none') {
      summaryParts.push(`deployed through ${highestDeployed}`);
    }
    const applied = deployments.filter(d => d.apply_status === 'applied').length;
    const total = deployments.length;
    summaryParts.push(`${applied}/${total} workspace(s) applied`);

    if (blockingIssues.length > 0) {
      summaryParts.push(`${blockingIssues.length} issue(s)`);
    }

    // Aggregate cost estimates
    const costEstimates = this.aggregateCostEstimates(deployments);

    const output: DeployOutput = {
      overall_status: overallStatus,
      pr_merged: true,
      tfc_resources_pr_merged: tfcResourcesPrMerged,
      environments: deployments,
      highest_env_deployed: highestDeployed,
      summary: summaryParts.join(', '),
      blocking_issues: blockingIssues,
      cost_estimates: costEstimates,
      fix_attempts: totalFixAttempts,
      fix_session_ids: allFixSessionIds,
    };

    // --- Post Jira comment with cost estimates ---
    await this.postDeploymentSummary(context, output);

    // --- Update ADD on Confluence with cost estimates ---
    await this.postCostEstimatesToAdd(context, output);

    const durationMs = Date.now() - startTime;

    return {
      success: overallStatus !== 'failed',
      summary: output.summary,
      sessionIds: [],
      artifacts: {
        durationMs,
        validatedOutput: output,
        deployValidation: {
          prNumber,
          prUrl,
          repoName,
          prMerged: true,
          overallStatus,
          highestEnvDeployed: highestDeployed,
          workspacesTotal: total,
          workspacesApplied: applied,
          workspacesErrored: deployments.filter(d => d.apply_status === 'errored').length,
          blockingIssues,
        },
      },
    };
  }

  /**
   * Discover all TFC workspaces connected to the given repo, parsed by environment.
   */
  private async discoverWorkspaces(
    tfc: TfcClient,
    repoName: string,
    tfcConfig: import('../types.js').TfcConfig,
  ): Promise<WorkspaceInfo[]> {
    const workspaces: WorkspaceInfo[] = [];

    for (const org of Object.keys(tfcConfig.organizations)) {
      try {
        const orgWorkspaces = await tfc.listWorkspacesForRepo(org, repoName);

        for (const ws of orgWorkspaces) {
          const env = parseEnvironment(ws.name);
          if (env) {
            workspaces.push({
              id: ws.id,
              name: ws.name,
              autoApply: ws.autoApply,
              environment: env,
              organization: org,
              workingDirectory: ws.workingDirectory,
              fileTriggersEnabled: ws.fileTriggersEnabled,
              triggerPrefixes: ws.triggerPrefixes,
            });
          } else {
            logger.warn(`Could not determine environment for workspace ${ws.name} — skipping`, this.name);
          }
        }
      } catch (err) {
        logger.warn(`Failed to list workspaces for org ${org}: ${err instanceof Error ? err.message : err}`, this.name);
      }
    }

    return workspaces;
  }

  /**
   * Deploy a single workspace: wait for plan, confirm apply, wait for apply.
   * Includes a fix-and-retry loop that launches a TFC fix agent on errors.
   */
  private async deployToWorkspace(
    tfc: TfcClient,
    ws: WorkspaceInfo,
    env: Environment,
    token: string | undefined,
    client: OrchestratorClient,
    context: RunContext,
  ): Promise<z.infer<typeof EnvironmentDeploymentSchema>> {
    if (!token) {
      logger.warn(`No API token for org ${ws.organization}`, this.name);
      return {
        environment: env,
        workspace: ws.name,
        organization: ws.organization,
        run_id: '',
        plan_status: 'unreachable',
        apply_status: 'skipped',
        additions: 0,
        changes: 0,
        destructions: 0,
        approval_required: APPROVAL_REQUIRED.has(env),
        auto_apply: ws.autoApply,
        fix_attempts: 0,
        fix_session_ids: [],
      };
    }

    const fixSessionIds: string[] = [];
    let fixAttempts = 0;

    for (let attempt = 0; attempt <= MAX_TFC_FIX_ATTEMPTS; attempt++) {
      // Find the most recent run (triggered by VCS after merge or fix push)
      logger.info(`Waiting for TFC run on ${ws.organization}/${ws.name}...${attempt > 0 ? ` (attempt ${attempt + 1})` : ''}`, this.name);
      let runs = await tfc.listRuns(ws.organization, ws.id);

      // If no runs found, create one via API (backstop for file-trigger filtering)
      if (runs.length === 0) {
        logger.info(`No VCS-triggered runs found for ${ws.name} — creating run via API...`, this.name);
        const newRunId = await tfc.createRun(ws.id, token, `SDLC orchestrator: initial deploy to ${env}`);
        if (!newRunId) {
          logger.warn(`Failed to create run for ${ws.name}`, this.name);
          return {
            environment: env,
            workspace: ws.name,
            organization: ws.organization,
            run_id: '',
            plan_status: 'unreachable',
            apply_status: 'skipped',
            additions: 0,
            changes: 0,
            destructions: 0,
            approval_required: APPROVAL_REQUIRED.has(env),
            auto_apply: ws.autoApply,
            fix_attempts: fixAttempts,
            fix_session_ids: fixSessionIds,
          };
        }
        await sleep(10_000);
        runs = await tfc.listRuns(ws.organization, ws.id);
        if (runs.length === 0) {
          logger.warn(`Run created but not found in list for ${ws.name}`, this.name);
          return {
            environment: env,
            workspace: ws.name,
            organization: ws.organization,
            run_id: newRunId,
            plan_status: 'unreachable',
            apply_status: 'skipped',
            additions: 0,
            changes: 0,
            destructions: 0,
            approval_required: APPROVAL_REQUIRED.has(env),
            auto_apply: ws.autoApply,
            fix_attempts: fixAttempts,
            fix_session_ids: fixSessionIds,
          };
        }
      }

      let latestRun = runs[0];

      // Discard ALL non-terminal runs except the latest to unblock the workspace queue.
      // This handles both stale runs from previous pipeline attempts and intermediate runs
      // from fix agent pushes that reached cost_estimated/planned and block newer runs.
      const terminalDoneStatuses = ['applied', 'planned_and_finished', 'errored', 'discarded', 'canceled', 'force_canceled'];
      const blockingRuns = runs.slice(1).filter(r => !terminalDoneStatuses.includes(r.status));

      if (blockingRuns.length > 0) {
        logger.info(`Found ${blockingRuns.length} non-terminal run(s) blocking ${ws.name} queue — discarding`, this.name);

        for (const blockingRun of blockingRuns) {
          const ageMin = Math.round((Date.now() - new Date(blockingRun.createdAt).getTime()) / 60000);
          try {
            await tfc.discardRun(blockingRun.id, token, `SDLC orchestrator: discarding blocking run (${blockingRun.status}, ${ageMin}m old)`);
            logger.info(`Discarded run ${blockingRun.id} (${blockingRun.status}, ${ageMin}m old)`, this.name);
          } catch (err) {
            logger.warn(`Could not discard run ${blockingRun.id}: ${err instanceof Error ? err.message : err}`, this.name);
          }
        }
        await sleep(5_000);

        // If the latest run itself is stuck pending (blocked by now-discarded runs),
        // give it time to start or create a fresh run
        if (latestRun.status === 'pending') {
          // Re-check status after discarding blockers
          const refreshed = await tfc.listRuns(ws.organization, ws.id);
          if (refreshed.length > 0) {
            latestRun = refreshed[0];
          }
        }
      }

      // If the latest run is stale (> 30 min old, non-terminal), discard it and create fresh
      const STALE_THRESHOLD_MS = 30 * 60 * 1000;
      const latestAge = Date.now() - new Date(latestRun.createdAt).getTime();
      if (latestAge > STALE_THRESHOLD_MS && !terminalDoneStatuses.includes(latestRun.status)) {
        logger.info(`Latest run ${latestRun.id} is stale (${Math.round(latestAge / 60000)}m old, status: ${latestRun.status}) — discarding and creating fresh run`, this.name);
        try {
          await tfc.discardRun(latestRun.id, token, `SDLC orchestrator: discarding stale latest run (${latestRun.status})`);
          logger.info(`Discarded stale run ${latestRun.id}`, this.name);
        } catch (err) {
          logger.warn(`Could not discard stale run ${latestRun.id}: ${err instanceof Error ? err.message : err}`, this.name);
        }
        await sleep(5_000);
        const freshRunId = await tfc.createRun(ws.id, token, `SDLC orchestrator: fresh deploy to ${env}`);
        if (freshRunId) {
          await sleep(10_000);
          const freshRuns = await tfc.listRuns(ws.organization, ws.id);
          if (freshRuns.length > 0) {
            latestRun = freshRuns[0];
          }
        }
      }

      const runUrl = `https://app.terraform.io/app/${ws.organization}/workspaces/${ws.name}/runs/${latestRun.id}`;
      logger.info(`Run ${latestRun.id}: ${latestRun.status} — ${runUrl}`, this.name);

      // Wait for plan to reach a terminal status
      const planTerminal = [
        'planned', 'planned_and_finished', 'applied', 'errored', 'discarded', 'canceled',
        'cost_estimated', 'policy_checked', 'policy_override',
      ];
      if (!planTerminal.includes(latestRun.status)) {
        logger.info(`Waiting for plan to complete...`, this.name);
        const finalStatus = await tfc.waitForRun(latestRun.id, token, 10 * 60 * 1000, 15_000);
        latestRun.status = finalStatus;
      }

      // Check for plan error — attempt fix if retries remain
      const planErrorStatuses = ['errored', 'canceled', 'force_canceled', 'discarded', 'policy_soft_failed'];
      if (planErrorStatuses.includes(latestRun.status)) {
        logger.error(`Plan failed for ${ws.name}: ${latestRun.status}`, this.name);

        if (attempt >= MAX_TFC_FIX_ATTEMPTS) {
          return {
            environment: env,
            workspace: ws.name,
            organization: ws.organization,
            run_id: latestRun.id,
            plan_status: 'errored',
            apply_status: 'skipped',
            additions: 0,
            changes: 0,
            destructions: 0,
            run_url: runUrl,
            approval_required: APPROVAL_REQUIRED.has(env),
            auto_apply: ws.autoApply,
            fix_attempts: fixAttempts,
            fix_session_ids: fixSessionIds,
          };
        }

        // Read plan log and attempt fix
        const errorLog = latestRun.planId ? await tfc.getPlanLog(latestRun.planId, token) : '';
        const errorCategory = categorizeTfcError(errorLog);

        // Don't attempt to fix provider init errors — not code-fixable
        if (errorCategory === 'provider_init_error') {
          logger.warn(`Provider init error is not code-fixable — skipping fix attempts`, this.name);
          return {
            environment: env,
            workspace: ws.name,
            organization: ws.organization,
            run_id: latestRun.id,
            plan_status: 'errored',
            apply_status: 'skipped',
            additions: 0,
            changes: 0,
            destructions: 0,
            run_url: runUrl,
            approval_required: APPROVAL_REQUIRED.has(env),
            auto_apply: ws.autoApply,
            fix_attempts: fixAttempts,
            fix_session_ids: fixSessionIds,
          };
        }

        const errorContext: TfcErrorContext = {
          phase: 'plan',
          runId: latestRun.id,
          runUrl,
          workspace: ws.name,
          organization: ws.organization,
          environment: env,
          errorLog,
          errorCategory,
          mentionedFiles: extractMentionedFiles(errorLog),
          workingDirectory: ws.workingDirectory,
        };

        fixAttempts++;
        logger.info(`Launching TFC fix agent (attempt ${fixAttempts}/${MAX_TFC_FIX_ATTEMPTS}, category: ${errorCategory})`, this.name);
        const fixResult = await this.launchTfcFixSession(client, context, errorContext);
        if (fixResult.sessionId) fixSessionIds.push(fixResult.sessionId);

        if (!fixResult.success) {
          logger.error(`Fix agent failed — aborting retries`, this.name);
          return {
            environment: env,
            workspace: ws.name,
            organization: ws.organization,
            run_id: latestRun.id,
            plan_status: 'errored',
            apply_status: 'skipped',
            additions: 0,
            changes: 0,
            destructions: 0,
            run_url: runUrl,
            approval_required: APPROVAL_REQUIRED.has(env),
            auto_apply: ws.autoApply,
            fix_attempts: fixAttempts,
            fix_session_ids: fixSessionIds,
          };
        }

        // Wait for VCS webhook to fire a new run
        logger.info(`Fix pushed — waiting for new TFC run...`, this.name);
        await sleep(20_000);

        // Check if a new run appeared; if not and file triggers are enabled, create one via API
        const newRuns = await tfc.listRuns(ws.organization, ws.id);
        if (newRuns.length === 0 || newRuns[0].id === latestRun.id) {
          if (ws.fileTriggersEnabled) {
            logger.info(`No new run detected — file-triggers may have filtered the push. Creating run via API...`, this.name);
            await tfc.createRun(ws.id, token, `SDLC fix agent: retry after ${errorCategory} (attempt ${fixAttempts})`);
            await sleep(10_000);
          } else {
            logger.warn(`No new run detected after fix push — waiting additional 30s...`, this.name);
            await sleep(30_000);
          }
        }

        continue; // Retry the loop with the new run
      }

      // Get plan details
      let planSummary = { additions: 0, changes: 0, destructions: 0, hasChanges: false };
      if (latestRun.planId) {
        planSummary = await tfc.getPlanSummary(latestRun.planId, token);
      }

      logger.info(
        `Plan: +${planSummary.additions} ~${planSummary.changes} -${planSummary.destructions} (hasChanges: ${planSummary.hasChanges})`,
        this.name,
      );

      // Fetch cost estimate from the run
      const costEstimate = await this.fetchCostEstimate(tfc, latestRun.id, token, ws.name);

      // If already applied (auto-apply workspace), we're done
      if (latestRun.status === 'applied' || latestRun.status === 'planned_and_finished') {
        const isApplied = latestRun.status === 'applied';
        logger.info(`${ws.name}: ${isApplied ? 'auto-applied' : 'no changes to apply'}`, this.name);
        return {
          environment: env,
          workspace: ws.name,
          organization: ws.organization,
          run_id: latestRun.id,
          plan_status: 'planned',
          apply_status: isApplied ? 'applied' : 'applied',
          additions: planSummary.additions,
          changes: planSummary.changes,
          destructions: planSummary.destructions,
          run_url: runUrl,
          approval_required: APPROVAL_REQUIRED.has(env),
          auto_apply: ws.autoApply,
          cost_estimate: costEstimate,
          fix_attempts: fixAttempts,
          fix_session_ids: fixSessionIds,
        };
      }

      // Confirm the apply
      const runDetails = await tfc.getRunDetails(latestRun.id, token);
      if (runDetails.isConfirmable) {
        logger.info(`Confirming apply for ${ws.name}...`, this.name);
        try {
          await tfc.confirmRun(latestRun.id, token, `SDLC orchestrator: deploying to ${env}`);
        } catch (err) {
          logger.error(`Failed to confirm run: ${err instanceof Error ? err.message : err}`, this.name);
          return {
            environment: env,
            workspace: ws.name,
            organization: ws.organization,
            run_id: latestRun.id,
            plan_status: 'planned',
            apply_status: 'errored',
            additions: planSummary.additions,
            changes: planSummary.changes,
            destructions: planSummary.destructions,
            run_url: runUrl,
            approval_required: APPROVAL_REQUIRED.has(env),
            auto_apply: ws.autoApply,
            cost_estimate: costEstimate,
            fix_attempts: fixAttempts,
            fix_session_ids: fixSessionIds,
          };
        }

        // Wait for apply to complete
        logger.info(`Waiting for apply to complete on ${ws.name}...`, this.name);
        const applyStatus = await tfc.waitForRun(latestRun.id, token, 15 * 60 * 1000, 15_000);

        if (applyStatus !== 'applied') {
          logger.error(`Apply failed for ${ws.name}: ${applyStatus}`, this.name);

          // Attempt fix on apply errors if retries remain
          if (attempt < MAX_TFC_FIX_ATTEMPTS) {
            const errorLog = await tfc.getApplyLog(latestRun.id, token);
            const errorCategory = categorizeTfcError(errorLog);

            if (errorCategory !== 'provider_init_error') {
              const errorContext: TfcErrorContext = {
                phase: 'apply',
                runId: latestRun.id,
                runUrl,
                workspace: ws.name,
                organization: ws.organization,
                environment: env,
                errorLog,
                errorCategory,
                mentionedFiles: extractMentionedFiles(errorLog),
                workingDirectory: ws.workingDirectory,
              };

              fixAttempts++;
              logger.info(`Launching TFC fix agent for apply error (attempt ${fixAttempts}/${MAX_TFC_FIX_ATTEMPTS}, category: ${errorCategory})`, this.name);
              const fixResult = await this.launchTfcFixSession(client, context, errorContext);
              if (fixResult.sessionId) fixSessionIds.push(fixResult.sessionId);

              if (fixResult.success) {
                logger.info(`Fix pushed — waiting for new TFC run...`, this.name);
                await sleep(20_000);

                const newRuns = await tfc.listRuns(ws.organization, ws.id);
                if (newRuns.length === 0 || newRuns[0].id === latestRun.id) {
                  if (ws.fileTriggersEnabled) {
                    logger.info(`No new run — creating via API...`, this.name);
                    await tfc.createRun(ws.id, token, `SDLC fix agent: retry after apply ${errorCategory} (attempt ${fixAttempts})`);
                    await sleep(10_000);
                  } else {
                    await sleep(30_000);
                  }
                }

                continue; // Retry the loop
              }
            }
          }

          return {
            environment: env,
            workspace: ws.name,
            organization: ws.organization,
            run_id: latestRun.id,
            plan_status: 'planned',
            apply_status: 'errored',
            additions: planSummary.additions,
            changes: planSummary.changes,
            destructions: planSummary.destructions,
            run_url: runUrl,
            approval_required: APPROVAL_REQUIRED.has(env),
            auto_apply: ws.autoApply,
            cost_estimate: costEstimate,
            fix_attempts: fixAttempts,
            fix_session_ids: fixSessionIds,
          };
        }

        logger.info(`Apply complete for ${ws.name}`, this.name);
        return {
          environment: env,
          workspace: ws.name,
          organization: ws.organization,
          run_id: latestRun.id,
          plan_status: 'planned',
          apply_status: 'applied',
          additions: planSummary.additions,
          changes: planSummary.changes,
          destructions: planSummary.destructions,
          run_url: runUrl,
          approval_required: APPROVAL_REQUIRED.has(env),
          auto_apply: ws.autoApply,
          cost_estimate: costEstimate,
          fix_attempts: fixAttempts,
          fix_session_ids: fixSessionIds,
        };
      } else {
        // Run is not confirmable — report actual status, not 'applied'
        const actualApplyStatus = runDetails.status === 'applied' ? 'applied' as const : 'pending' as const;
        logger.warn(`Run ${latestRun.id} is not confirmable (status: ${runDetails.status})`, this.name);
        return {
          environment: env,
          workspace: ws.name,
          organization: ws.organization,
          run_id: latestRun.id,
          plan_status: 'planned',
          apply_status: actualApplyStatus,
          additions: planSummary.additions,
          changes: planSummary.changes,
          destructions: planSummary.destructions,
          run_url: runUrl,
          approval_required: APPROVAL_REQUIRED.has(env),
          auto_apply: ws.autoApply,
          cost_estimate: costEstimate,
          fix_attempts: fixAttempts,
          fix_session_ids: fixSessionIds,
        };
      }
    }

    // Exhausted all fix attempts
    return {
      environment: env,
      workspace: ws.name,
      organization: ws.organization,
      run_id: '',
      plan_status: 'errored',
      apply_status: 'skipped',
      additions: 0,
      changes: 0,
      destructions: 0,
      approval_required: APPROVAL_REQUIRED.has(env),
      auto_apply: ws.autoApply,
      fix_attempts: fixAttempts,
      fix_session_ids: fixSessionIds,
    };
  }

  /**
   * Fetch cost estimate from a TFC run and format for output schema.
   */
  private async fetchCostEstimate(
    tfc: TfcClient,
    runId: string,
    token: string,
    workspaceName: string,
  ): Promise<z.infer<typeof CostEstimateSchema>> {
    try {
      const ce = await tfc.getRunCostEstimate(runId, token);
      if (!ce) return undefined;

      logger.info(
        `Cost estimate for ${workspaceName}: $${ce.proposedMonthlyCost}/mo (delta: $${ce.deltaMonthlyCost}/mo, ${ce.matchedResourcesCount} matched, ${ce.unmatchedResourcesCount} unmatched)`,
        this.name,
      );

      return {
        prior_monthly_cost: ce.priorMonthlyCost,
        proposed_monthly_cost: ce.proposedMonthlyCost,
        delta_monthly_cost: ce.deltaMonthlyCost,
        matched_resources: ce.matchedResourcesCount,
        unmatched_resources: ce.unmatchedResourcesCount,
      };
    } catch (err) {
      logger.warn(`Failed to fetch cost estimate for ${workspaceName}: ${err instanceof Error ? err.message : err}`, this.name);
      return undefined;
    }
  }

  /**
   * Aggregate cost estimates from all environment deployments.
   */
  private aggregateCostEstimates(
    deployments: z.infer<typeof EnvironmentDeploymentSchema>[],
  ): z.infer<typeof AggregatedCostEstimateSchema> {
    const byEnv: Record<string, z.infer<typeof CostEstimateSchema>> = {};
    let totalPrior = 0;
    let totalProposed = 0;
    let totalDelta = 0;
    let hasAny = false;

    for (const d of deployments) {
      if (d.cost_estimate) {
        hasAny = true;
        byEnv[d.environment] = d.cost_estimate;
        totalPrior += parseFloat(d.cost_estimate.prior_monthly_cost) || 0;
        totalProposed += parseFloat(d.cost_estimate.proposed_monthly_cost) || 0;
        totalDelta += parseFloat(d.cost_estimate.delta_monthly_cost) || 0;
      }
    }

    if (!hasAny) return undefined;

    return {
      total_prior_monthly_cost: totalPrior.toFixed(2),
      total_proposed_monthly_cost: totalProposed.toFixed(2),
      total_delta_monthly_cost: totalDelta.toFixed(2),
      by_environment: byEnv,
    };
  }

  /**
   * Launch an agent session to fix TFC plan/apply errors.
   * Mirrors the build layer's launchFixSession pattern.
   */
  private async launchTfcFixSession(
    client: OrchestratorClient,
    context: RunContext,
    errorContext: TfcErrorContext,
  ): Promise<{ success: boolean; sessionId?: string }> {
    const lines = [
      `Terraform Cloud ${errorContext.phase} error in workspace "${errorContext.workspace}" (${errorContext.organization}), environment: ${errorContext.environment}.`,
      '',
      `Error category: ${errorContext.errorCategory}`,
      `Run URL: ${errorContext.runUrl}`,
      `Run ID: ${errorContext.runId}`,
      '',
    ];

    if (errorContext.workingDirectory) {
      lines.push(`Workspace working directory: ${errorContext.workingDirectory}`);
    }

    if (errorContext.mentionedFiles.length > 0) {
      lines.push('', 'Files mentioned in errors:');
      for (const f of errorContext.mentionedFiles) {
        lines.push(`  - ${f}`);
      }
    }

    lines.push('', '## TFC Error Log (truncated)', errorContext.errorLog);
    lines.push('', 'Fix the Terraform code errors, commit, and push to the current branch.');

    try {
      // Override buildQuery and getSystemPrompt for the fix session
      const originalBuildQuery = this.buildQuery.bind(this);
      const originalGetSystemPrompt = this.getSystemPrompt.bind(this);
      const originalNeedsConfluence = this.needsConfluence.bind(this);
      const originalGetAllowedTools = this.getAllowedTools.bind(this);

      this.buildQuery = () => lines.join('\n');
      this.getSystemPrompt = () => SYSTEM_PROMPTS.tfcFix;
      this.needsConfluence = () => true;
      this.getAllowedTools = () => ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep', 'TodoWrite'];

      const result = await Layer.prototype.execute.call(this, client, context);

      // Restore original methods
      this.buildQuery = originalBuildQuery;
      this.getSystemPrompt = originalGetSystemPrompt;
      this.needsConfluence = originalNeedsConfluence;
      this.getAllowedTools = originalGetAllowedTools;

      return {
        success: result.success,
        sessionId: result.sessionIds[0],
      };
    } catch (err) {
      logger.warn(`TFC fix session error: ${err instanceof Error ? err.message : err}`, this.name);
      return { success: false };
    }
  }

  /**
   * Post a deployment summary comment to the Jira epic.
   */
  private async postDeploymentSummary(context: RunContext, output: DeployOutput): Promise<void> {
    const jiraConfig = context.config.jira;
    if (!jiraConfig) return;

    const jira = new JiraClient(jiraConfig);

    const statusLabel = output.overall_status === 'success' ? 'SUCCEEDED' :
      output.overall_status === 'partial' ? 'PARTIAL' :
      output.overall_status === 'blocked' ? 'BLOCKED' : 'FAILED';
    const statusColor = statusBadgeColor(statusLabel);

    const blocks: AdfBlockNode[] = [
      adfH2(adfText('[SDLC Orchestrator] Deploy Phase  '), adfBadge(statusLabel, statusColor)),
      adfP(
        adfBold('PR Merged: '), adfText(output.pr_merged ? 'Yes' : 'No'),
        adfText('    '),
        adfBold('Highest Environment: '), adfText(output.highest_env_deployed || 'none'),
      ),
    ];

    // Per-environment sections
    for (const env of PROMOTION_ORDER) {
      const envDeploys = output.environments.filter(d => d.environment === env);
      if (envDeploys.length === 0) continue;

      blocks.push(adfRule(), adfH3(adfText(env.toUpperCase())));

      for (const d of envDeploys) {
        const planColor = statusBadgeColor(d.plan_status);
        const applyColor = d.apply_status === 'skipped' ? 'neutral' : statusBadgeColor(d.apply_status);

        const workspaceItems: AdfInlineNode[] = [
          adfBold(`${d.organization}/${d.workspace}  `),
          adfText('plan: '), adfBadge(d.plan_status.toUpperCase(), planColor),
          adfText('  apply: '), adfBadge(d.apply_status.toUpperCase(), applyColor),
        ];
        blocks.push(adfP(...workspaceItems));
        blocks.push(adfP(
          adfText('Changes: '),
          adfBold(`+${d.additions}`), adfText(`  ~${d.changes}  `), adfBold(`-${d.destructions}`),
          ...(d.run_url ? [adfText('    '), adfLink('View Run', d.run_url)] : []),
        ));
      }
    }

    // Cost estimates
    if (output.cost_estimates) {
      blocks.push(adfRule(), adfH3(adfText('Cost Estimates (Monthly)')));
      const rows: AdfInlineNode[][] = [];
      for (const [envName, ce] of Object.entries(output.cost_estimates.by_environment)) {
        if (ce) {
          rows.push([
            adfBold(envName.toUpperCase()),
            adfText(`  $${ce.proposed_monthly_cost}/mo  (delta: $${ce.delta_monthly_cost}/mo, ${ce.matched_resources} matched, ${ce.unmatched_resources} unmatched)`),
          ]);
        }
      }
      const ce = output.cost_estimates;
      rows.push([
        adfBold('TOTAL'),
        adfText(`  $${ce.total_prior_monthly_cost}/mo → $${ce.total_proposed_monthly_cost}/mo  (delta: $${ce.total_delta_monthly_cost}/mo)`),
      ]);
      blocks.push(adfUl(rows));
    }

    if (output.blocking_issues.length > 0) {
      blocks.push(
        adfRule(),
        adfH3(adfText('Blocking Issues')),
        adfUl(output.blocking_issues.map(issue => [adfText(issue)])),
      );
    }

    try {
      await jira.addCommentAdf(context.ticketId, adfDoc(...blocks));
      logger.info(`Deployment summary posted to ${context.ticketId}`, this.name);
    } catch (err) {
      logger.warn(`Failed to post deployment summary to ${context.ticketId}: ${err instanceof Error ? err.message : err}`, this.name);
    }
  }

  /**
   * Post cost estimates to the ADD (Architecture Design Document) on Confluence.
   * Finds the ADD page for this ticket and appends a cost estimation section.
   */
  private async postCostEstimatesToAdd(context: RunContext, output: DeployOutput): Promise<void> {
    if (!output.cost_estimates) return;

    const confluenceConfig = context.config.confluence;
    if (!confluenceConfig) return;

    const confluence = new ConfluenceClient(confluenceConfig);

    try {
      const validation = await confluence.validateDesignDoc(context.ticketId);
      if (!validation.found || !validation.pageId) {
        logger.warn(`ADD not found for ${context.ticketId} — cannot post cost estimates`, this.name);
        return;
      }

      const date = new Date().toISOString().split('T')[0];
      const ce = output.cost_estimates;

      // Build Confluence storage-format HTML for the cost estimation section
      const rows: string[] = [];
      for (const [envName, envCe] of Object.entries(ce.by_environment)) {
        if (envCe) {
          rows.push(
            `<tr><td>${envName.toUpperCase()}</td>` +
            `<td>$${envCe.prior_monthly_cost}</td>` +
            `<td>$${envCe.proposed_monthly_cost}</td>` +
            `<td>$${envCe.delta_monthly_cost}</td>` +
            `<td>${envCe.matched_resources}</td>` +
            `<td>${envCe.unmatched_resources}</td></tr>`,
          );
        }
      }

      const html = [
        `<h2>Cost Estimation (TFC Sentinel) — ${date}</h2>`,
        `<p><em>Auto-generated by SDLC Orchestrator deploy phase.</em></p>`,
        `<table>`,
        `<tr><th>Environment</th><th>Prior Monthly</th><th>Proposed Monthly</th><th>Delta Monthly</th><th>Matched Resources</th><th>Unmatched Resources</th></tr>`,
        ...rows,
        `<tr><td><strong>TOTAL</strong></td>`,
        `<td><strong>$${ce.total_prior_monthly_cost}</strong></td>`,
        `<td><strong>$${ce.total_proposed_monthly_cost}</strong></td>`,
        `<td><strong>$${ce.total_delta_monthly_cost}</strong></td>`,
        `<td colspan="2"></td></tr>`,
        `</table>`,
      ].join('\n');

      const success = await confluence.appendToPage(validation.pageId, html);
      if (success) {
        logger.info(`Cost estimates posted to ADD: ${validation.pageUrl}`, this.name);
      } else {
        logger.warn(`Failed to append cost estimates to ADD page ${validation.pageId}`, this.name);
      }
    } catch (err) {
      logger.warn(`Failed to post cost estimates to ADD: ${err instanceof Error ? err.message : err}`, this.name);
    }
  }

  /**
   * Pre-merge validation for tfc-resources: scan for duplicate module names
   * across .tf files in the same directory on the PR branch.
   * Returns issues found; empty array means safe to merge.
   */
  private validateTfcResourcesBranch(
    tfcRepoDir: string,
    prBranch: string,
  ): string[] {
    const issues: string[] = [];

    try {
      // Fetch and checkout the PR branch
      gitCommand(['fetch', 'origin', prBranch], tfcRepoDir, { timeout: 15000 });

      // Get the list of .tf files changed in this PR vs main
      const changedFiles = gitCommand(
        ['diff', '--name-only', `origin/main...origin/${prBranch}`, '--', '*.tf'],
        tfcRepoDir,
        { timeout: 10000 },
      ).split('\n').filter(Boolean);

      if (changedFiles.length === 0) return issues;

      // Get the unique directories containing changed files
      const changedDirs = new Set(changedFiles.map(f => path.dirname(f)));

      for (const dir of changedDirs) {
        // List all .tf files in that directory on the PR branch
        const tfFiles = gitCommand(
          ['ls-tree', '--name-only', `origin/${prBranch}`, `${dir}/`],
          tfcRepoDir,
          { timeout: 10000 },
        ).split('\n').filter(f => f.endsWith('.tf'));

        // Extract all module names from each file
        const modulesByFile = new Map<string, string[]>();

        for (const tfFile of tfFiles) {
          try {
            const content = gitCommand(
              ['show', `origin/${prBranch}:${tfFile}`],
              tfcRepoDir,
              { timeout: 10000 },
            );

            const moduleNames: string[] = [];
            const moduleRegex = /^module\s+"([^"]+)"\s*\{/gm;
            let match;
            while ((match = moduleRegex.exec(content)) !== null) {
              moduleNames.push(match[1]);
            }

            if (moduleNames.length > 0) {
              modulesByFile.set(tfFile, moduleNames);
            }
          } catch { /* file might not exist on branch */ }
        }

        // Check for duplicates across files
        const allModules = new Map<string, string>(); // module name → first file
        for (const [file, modules] of modulesByFile) {
          for (const mod of modules) {
            const existing = allModules.get(mod);
            if (existing && existing !== file) {
              issues.push(
                `Duplicate module "${mod}" declared in both "${path.basename(existing)}" and "${path.basename(file)}" in ${dir}/`
              );
            } else {
              allModules.set(mod, file);
            }
          }
        }
      }
    } catch (err) {
      logger.warn(`tfc-resources pre-merge validation failed: ${err instanceof Error ? err.message : err}`, this.name);
      // Don't block on validation errors — just log
    }

    return issues;
  }

}

/**
 * Parse environment from a TFC workspace name.
 * Expected patterns: {service}-{env}-{region} or {service}-{env}
 * e.g., "mdm-dev-useast1" → "dev", "api-staging-uswest2" → "staging"
 */
function parseEnvironment(workspaceName: string): Environment | undefined {
  const lower = workspaceName.toLowerCase();

  for (const env of ENVIRONMENTS) {
    // Match patterns like: service-dev, service-dev-region, service-dev-us-east-1
    const pattern = new RegExp(`(?:^|-)${env}(?:-|$)`);
    if (pattern.test(lower)) {
      return env;
    }
  }

  // Fallback: check for common aliases
  if (lower.includes('production')) return 'prod';
  if (lower.includes('development')) return 'dev';
  if (/(?:^|-)stage(?:-|$)/.test(lower)) return 'staging';

  return undefined;
}

/**
 * Extract repo name (org/repo) from a GitHub PR URL.
 */
function extractRepoFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const match = url.match(/github\.com\/([^/]+\/[^/]+)/);
  return match?.[1];
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Classify a TFC error log into a known category.
 */
function categorizeTfcError(log: string): TfcErrorCategory {
  if (!log) return 'unknown';

  const lower = log.toLowerCase();

  // Tag policy violations (AWS Organizations tag policies)
  if (lower.includes('tag policy violation') || lower.includes('tagpolicy') || /tag.*not compliant/.test(lower)) {
    return 'tag_policy_violation';
  }

  // Type mismatches (tuple vs list, etc.)
  if (/inconsistent conditional result types/.test(lower) || /tuple.*does not match/.test(lower) || /type mismatch/.test(lower)) {
    return 'type_mismatch';
  }

  // Invalid resource arguments
  if (/an argument named .* is not expected here/.test(lower) || /unsupported argument/.test(lower) || /invalid value for/.test(lower)) {
    return 'invalid_resource_argument';
  }

  // Set/list indexing errors
  if (/invalid index|cannot index a set value|elements of a set are identified/.test(lower)) {
    return 'set_indexing';
  }

  // IAM policy errors
  if (/malformedpolicydocument|invalid.*policy|iam.*policy.*error/.test(lower)) {
    return 'iam_policy_error';
  }

  // Duplicate declarations
  if (/duplicate.*resource|duplicate.*provider|duplicate.*variable|already declared/.test(lower)) {
    return 'duplicate_declaration';
  }

  // Provider init errors (not code-fixable)
  if (/failed to install provider|provider.*not available|failed to query available provider|could not retrieve the list of available versions/.test(lower)) {
    return 'provider_init_error';
  }

  return 'unknown';
}

/**
 * Extract mentioned .tf file paths from TFC error log output.
 */
function extractMentionedFiles(log: string): string[] {
  if (!log) return [];

  const files = new Set<string>();

  // Match patterns like: "on main.tf line 42" or "in file modules/foo/main.tf"
  const patterns = [
    /on\s+(\S+\.tf)\s+line/gi,
    /in\s+(?:file\s+)?(\S+\.tf)/gi,
    /(\S+\.tf):\d+/gi,
    /Error:\s+.*(?:in|at)\s+(\S+\.tf)/gi,
  ];

  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(log)) !== null) {
      files.add(match[1]);
    }
  }

  return [...files];
}
