import { logger } from './logger.js';
import type { TfcConfig, TfcOrgConfig } from './types.js';
import { globalRateLimiter, validateWorkspaceName, validateTfcOrgName } from './security/validators.js';

const TFC_BASE_URL = 'https://app.terraform.io/api/v2';

export interface TfcRunSummary {
  id: string;
  status: string;
  planOnly: boolean;
  message: string;
  createdAt: string;
  planId?: string;
}

export interface TfcCostEstimate {
  id: string;
  status: string;
  matchedResourcesCount: number;
  unmatchedResourcesCount: number;
  priorMonthlyCost: string;
  proposedMonthlyCost: string;
  deltaMonthlyCost: string;
}

export interface TfcPlanSummary {
  runId: string;
  workspace: string;
  organization: string;
  status: 'planned' | 'errored' | 'unreachable';
  additions: number;
  changes: number;
  destructions: number;
  hasChanges: boolean;
  runUrl: string;
}

/**
 * Lightweight Terraform Cloud REST API client.
 */
export class TfcClient {
  // Rate limit: 30 calls per minute (TFC has stricter limits than GitHub/Jira)
  private readonly RATE_LIMIT_PER_MINUTE = 30;
  
  private config: TfcConfig;

  constructor(config: TfcConfig) {
    this.config = config;
    
    // Validate organization names on construction
    for (const org of Object.keys(config.organizations)) {
      if (!validateTfcOrgName(org)) {
        logger.warn(`Invalid TFC organization name: ${org}`, 'security');
      }
    }
  }

  private getOrgToken(org: string): string | undefined {
    return this.config.organizations[org]?.apiToken;
  }

  private async apiGet(path: string, token: string): Promise<unknown> {
    // Enforce rate limiting
    globalRateLimiter.enforceRateLimit('tfc', this.RATE_LIMIT_PER_MINUTE);
    
    const res = await fetch(`${TFC_BASE_URL}${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/vnd.api+json',
      },
    });
    if (!res.ok) {
      throw new Error(`TFC API ${res.status}: ${await res.text()}`);
    }
    return res.json();
  }

  private async apiPost(path: string, token: string, body?: unknown): Promise<unknown> {
    // Enforce rate limiting
    globalRateLimiter.enforceRateLimit('tfc', this.RATE_LIMIT_PER_MINUTE);
    
    const res = await fetch(`${TFC_BASE_URL}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/vnd.api+json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      throw new Error(`TFC API POST ${res.status}: ${await res.text()}`);
    }
    // Some action endpoints return 202 with no body
    const text = await res.text();
    return text ? JSON.parse(text) : undefined;
  }

  /**
   * Find the workspace ID by name within an organization.
   * Validates workspace name before API call.
   */
  async getWorkspaceId(org: string, workspaceName: string): Promise<string | undefined> {
    // Validate workspace name
    if (!validateWorkspaceName(workspaceName)) {
      logger.warn(`Invalid workspace name: ${workspaceName}`, 'security');
      return undefined;
    }
    
    const token = this.getOrgToken(org);
    if (!token) return undefined;

    try {
      const data = await this.apiGet(`/organizations/${org}/workspaces/${workspaceName}`, token) as any;
      return data?.data?.id;
    } catch {
      return undefined;
    }
  }

  /**
   * List recent runs for a workspace, optionally filtering for speculative (plan-only) runs.
   */
  async listRuns(org: string, workspaceId: string, planOnly?: boolean): Promise<TfcRunSummary[]> {
    const token = this.getOrgToken(org);
    if (!token) return [];

    try {
      const data = await this.apiGet(`/workspaces/${workspaceId}/runs?page[size]=10`, token) as any;
      const runs: TfcRunSummary[] = (data?.data ?? []).map((r: any) => ({
        id: r.id,
        status: r.attributes?.status ?? 'unknown',
        planOnly: r.attributes?.['plan-only'] ?? false,
        message: r.attributes?.message ?? '',
        createdAt: r.attributes?.['created-at'] ?? '',
        planId: r.relationships?.plan?.data?.id,
      }));

      if (planOnly !== undefined) {
        return runs.filter(r => r.planOnly === planOnly);
      }
      return runs;
    } catch (err) {
      logger.warn(`Failed to list TFC runs: ${err instanceof Error ? err.message : err}`, 'build');
      return [];
    }
  }

  /**
   * Get the status of a specific run.
   */
  async getRunStatus(runId: string, token: string): Promise<string> {
    try {
      const data = await this.apiGet(`/runs/${runId}`, token) as any;
      return data?.data?.attributes?.status ?? 'unknown';
    } catch {
      return 'unreachable';
    }
  }

  /**
   * Get the plan summary (resource add/change/destroy counts) for a run.
   */
  async getPlanSummary(planId: string, token: string): Promise<{ additions: number; changes: number; destructions: number; hasChanges: boolean }> {
    try {
      const data = await this.apiGet(`/plans/${planId}`, token) as any;
      const attrs = data?.data?.attributes ?? {};
      return {
        additions: attrs['resource-additions'] ?? 0,
        changes: attrs['resource-changes'] ?? 0,
        destructions: attrs['resource-destructions'] ?? 0,
        hasChanges: attrs['has-changes'] ?? false,
      };
    } catch {
      return { additions: 0, changes: 0, destructions: 0, hasChanges: false };
    }
  }

  /**
   * Confirm (apply) a planned run.
   */
  async confirmRun(runId: string, token: string, comment?: string): Promise<void> {
    const body = comment ? { comment } : undefined;
    await this.apiPost(`/runs/${runId}/actions/apply`, token, body);
    logger.info(`Confirmed run ${runId}`, 'deploy');
  }

  /**
   * Discard a run without applying.
   */
  async discardRun(runId: string, token: string, comment?: string): Promise<void> {
    const body = comment ? { comment } : undefined;
    await this.apiPost(`/runs/${runId}/actions/discard`, token, body);
    logger.info(`Discarded run ${runId}`, 'deploy');
  }

  /**
   * Get detailed run information including apply status.
   */
  async getRunDetails(runId: string, token: string): Promise<{
    status: string;
    hasChanges: boolean;
    isConfirmable: boolean;
    appliedAt?: string;
    planId?: string;
  }> {
    try {
      const data = await this.apiGet(`/runs/${runId}`, token) as any;
      const attrs = data?.data?.attributes ?? {};
      return {
        status: attrs.status ?? 'unknown',
        hasChanges: attrs['has-changes'] ?? false,
        isConfirmable: attrs['is-confirmable'] ?? false,
        appliedAt: attrs['status-timestamps']?.['applied-at'],
        planId: data?.data?.relationships?.plan?.data?.id,
      };
    } catch {
      return { status: 'unreachable', hasChanges: false, isConfirmable: false };
    }
  }

  /**
   * Get the cost estimate for a specific cost estimate ID.
   */
  async getCostEstimate(costEstimateId: string, token: string): Promise<TfcCostEstimate | undefined> {
    try {
      const data = await this.apiGet(`/cost-estimates/${costEstimateId}`, token) as any;
      const attrs = data?.data?.attributes ?? {};
      return {
        id: costEstimateId,
        status: attrs.status ?? 'unknown',
        matchedResourcesCount: attrs['matched-resources-count'] ?? 0,
        unmatchedResourcesCount: attrs['unmatched-resources-count'] ?? 0,
        priorMonthlyCost: attrs['prior-monthly-cost'] ?? '0.00',
        proposedMonthlyCost: attrs['proposed-monthly-cost'] ?? '0.00',
        deltaMonthlyCost: attrs['delta-monthly-cost'] ?? '0.00',
      };
    } catch (err) {
      logger.warn(`Failed to get cost estimate ${costEstimateId}: ${err instanceof Error ? err.message : err}`, 'deploy');
      return undefined;
    }
  }

  /**
   * Get the cost estimate from a TFC run via its cost-estimate relationship.
   */
  async getRunCostEstimate(runId: string, token: string): Promise<TfcCostEstimate | undefined> {
    try {
      const data = await this.apiGet(`/runs/${runId}`, token) as any;
      const ceId = data?.data?.relationships?.['cost-estimate']?.data?.id;
      if (!ceId) return undefined;
      return this.getCostEstimate(ceId, token);
    } catch {
      return undefined;
    }
  }

  /**
   * List all workspaces in an organization that are connected to a specific repo.
   */
  async listWorkspacesForRepo(org: string, repoName: string): Promise<Array<{
    id: string;
    name: string;
    autoApply: boolean;
    workingDirectory: string | null;
    fileTriggersEnabled: boolean;
    triggerPrefixes: string[];
  }>> {
    const token = this.getOrgToken(org);
    if (!token) return [];

    try {
      const data = await this.apiGet(
        `/organizations/${org}/workspaces?search[name]=&page[size]=100`,
        token,
      ) as any;

      return (data?.data ?? [])
        .filter((ws: any) => {
          const vcsId = ws.attributes?.['vcs-repo']?.identifier ?? '';
          return vcsId === repoName;
        })
        .map((ws: any) => ({
          id: ws.id,
          name: ws.attributes?.name ?? ws.id,
          autoApply: ws.attributes?.['auto-apply'] ?? false,
          workingDirectory: ws.attributes?.['working-directory'] || null,
          fileTriggersEnabled: ws.attributes?.['file-triggers-enabled'] ?? false,
          triggerPrefixes: ws.attributes?.['trigger-prefixes'] ?? [],
        }));
    } catch (err) {
      logger.warn(`Failed to list workspaces for ${repoName} in ${org}: ${err instanceof Error ? err.message : err}`, 'deploy');
      return [];
    }
  }

  /**
   * Check speculative plan results for all workspaces connected to a given repo.
   * This is a best-effort scan — if we can't find a workspace or run, we skip it.
   */
  async checkSpeculativePlans(repoName: string): Promise<TfcPlanSummary[]> {
    const results: TfcPlanSummary[] = [];

    for (const [org, orgConfig] of Object.entries(this.config.organizations)) {
      const token = orgConfig.apiToken;
      if (!token) continue;

      // We don't know which workspaces are connected to this repo,
      // so we search by listing workspaces that match the repo
      try {
        const data = await this.apiGet(
          `/organizations/${org}/workspaces?search[name]=&page[size]=100`,
          token,
        ) as any;

        const workspaces = (data?.data ?? []).filter((ws: any) => {
          const vcsId = ws.attributes?.['vcs-repo']?.identifier ?? '';
          return vcsId === repoName;
        });

        for (const ws of workspaces) {
          const wsId = ws.id;
          const wsName = ws.attributes?.name ?? wsId;

          // Get the most recent speculative run
          const runs = await this.listRuns(org, wsId, true);
          if (runs.length === 0) continue;

          const latestRun = runs[0];
          const runUrl = `https://app.terraform.io/app/${org}/workspaces/${wsName}/runs/${latestRun.id}`;

          // Check terminal status
          const terminalStatuses = ['planned', 'planned_and_finished', 'errored', 'discarded', 'canceled'];
          const isTerminal = terminalStatuses.includes(latestRun.status);

          if (!isTerminal) {
            // Still running — poll
            const finalStatus = await this.waitForRun(latestRun.id, token);
            latestRun.status = finalStatus;
          }

          const isError = ['errored', 'canceled'].includes(latestRun.status);
          let planSummary = { additions: 0, changes: 0, destructions: 0, hasChanges: false };
          if (!isError && latestRun.planId) {
            planSummary = await this.getPlanSummary(latestRun.planId, token);
          }

          results.push({
            runId: latestRun.id,
            workspace: wsName,
            organization: org,
            status: isError ? 'errored' : 'planned',
            additions: planSummary.additions,
            changes: planSummary.changes,
            destructions: planSummary.destructions,
            hasChanges: planSummary.hasChanges,
            runUrl,
          });
        }
      } catch (err) {
        logger.warn(`Failed to check TFC plans for org ${org}: ${err instanceof Error ? err.message : err}`, 'build');
      }
    }

    return results;
  }

  /**
   * Poll a run until it reaches a terminal status.
   */
  async waitForRun(
    runId: string,
    token: string,
    timeoutMs: number = 10 * 60 * 1000,
    pollIntervalMs: number = 15_000,
  ): Promise<string> {
    const startTime = Date.now();
    const terminalStatuses = [
      'planned', 'planned_and_finished', 'applied', 'errored', 'discarded', 'canceled', 'force_canceled',
      'cost_estimated', 'policy_checked', 'policy_soft_failed', 'policy_override',
    ];

    while (Date.now() - startTime < timeoutMs) {
      const status = await this.getRunStatus(runId, token);
      if (terminalStatuses.includes(status)) {
        return status;
      }

      const elapsed = Math.round((Date.now() - startTime) / 1000);
      logger.info(`TFC run ${runId}: ${status} (${elapsed}s elapsed)`, 'build');
      await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
    }

    return 'unreachable';
  }

  /**
   * Get the raw plan log output from a TFC plan.
   * Uses the log-read-url (a pre-signed S3 URL that requires no auth).
   */
  async getPlanLog(planId: string, token: string): Promise<string> {
    try {
      const data = await this.apiGet(`/plans/${planId}`, token) as any;
      const logReadUrl = data?.data?.attributes?.['log-read-url'];
      if (!logReadUrl) {
        logger.warn(`No log-read-url for plan ${planId}`, 'deploy');
        return '';
      }

      const logRes = await fetch(logReadUrl);
      if (!logRes.ok) {
        logger.warn(`Failed to fetch plan log: ${logRes.status}`, 'deploy');
        return '';
      }

      const fullLog = await logRes.text();
      const lines = fullLog.split('\n');
      if (lines.length > 500) {
        return `[...truncated ${lines.length - 500} lines...]\n` + lines.slice(-500).join('\n');
      }
      return fullLog;
    } catch (err) {
      logger.warn(`Failed to get plan log: ${err instanceof Error ? err.message : err}`, 'deploy');
      return '';
    }
  }

  /**
   * Get the raw apply log output from a TFC run.
   * Fetches the apply resource first, then reads its log URL.
   */
  async getApplyLog(runId: string, token: string): Promise<string> {
    try {
      const runData = await this.apiGet(`/runs/${runId}`, token) as any;
      const applyId = runData?.data?.relationships?.apply?.data?.id;
      if (!applyId) {
        logger.warn(`No apply ID for run ${runId}`, 'deploy');
        return '';
      }

      const applyData = await this.apiGet(`/applies/${applyId}`, token) as any;
      const logReadUrl = applyData?.data?.attributes?.['log-read-url'];
      if (!logReadUrl) {
        logger.warn(`No log-read-url for apply ${applyId}`, 'deploy');
        return '';
      }

      const logRes = await fetch(logReadUrl);
      if (!logRes.ok) {
        logger.warn(`Failed to fetch apply log: ${logRes.status}`, 'deploy');
        return '';
      }

      const fullLog = await logRes.text();
      const lines = fullLog.split('\n');
      if (lines.length > 500) {
        return `[...truncated ${lines.length - 500} lines...]\n` + lines.slice(-500).join('\n');
      }
      return fullLog;
    } catch (err) {
      logger.warn(`Failed to get apply log: ${err instanceof Error ? err.message : err}`, 'deploy');
      return '';
    }
  }

  /**
   * Create a new run via API (bypasses VCS trigger).
   * Used when file-trigger filtering prevents VCS webhook from starting a run.
   */
  async createRun(workspaceId: string, token: string, message: string): Promise<string | undefined> {
    try {
      const data = await this.apiPost('/runs', token, {
        data: {
          type: 'runs',
          attributes: { message },
          relationships: {
            workspace: { data: { type: 'workspaces', id: workspaceId } },
          },
        },
      }) as any;
      const runId = data?.data?.id;
      if (runId) {
        logger.info(`Created TFC run ${runId} for workspace ${workspaceId}`, 'deploy');
      }
      return runId;
    } catch (err) {
      logger.warn(`Failed to create run: ${err instanceof Error ? err.message : err}`, 'deploy');
      return undefined;
    }
  }
}
