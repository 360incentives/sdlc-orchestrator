import { logger } from './logger.js';
import { gitCommand, ghCommand } from './security/command-execution.js';
import { globalRateLimiter } from './security/validators.js';

export interface GhCheckResult {
  name: string;
  state: string; // 'SUCCESS' | 'FAILURE' | 'PENDING' | 'SKIPPED' | etc.
  description: string;
  link: string;
  startedAt: string;
  completedAt: string;
}

export interface CheckSummary {
  total: number;
  passed: number;
  failed: number;
  pending: number;
  skipped: number;
  checks: GhCheckResult[];
  allResolved: boolean;
}

/**
 * Lightweight GitHub helpers using the `gh` CLI.
 * Requires `gh` to be authenticated.
 */
export class GitHubClient {
  // Rate limit: 60 calls per minute (GitHub API limit is typically 5000/hour)
  private readonly RATE_LIMIT_PER_MINUTE = 60;

  /**
   * Get the current check run results for a PR.
   */
  getPrChecks(repo: string, prNumber: number): CheckSummary {
    // Enforce rate limiting
    globalRateLimiter.enforceRateLimit('github', this.RATE_LIMIT_PER_MINUTE);
    
    try {
      const raw = ghCommand([
        'pr', 'checks', String(prNumber),
        '--repo', repo,
        '--json', 'name,state,description,link,startedAt,completedAt'
      ], undefined, { timeout: 15000 });

      const checks: GhCheckResult[] = JSON.parse(raw);
      return this.summarizeChecks(checks);
    } catch (err) {
      // gh pr checks returns exit code 1 when checks are failing
      const errMsg = err instanceof Error ? (err as any).stdout ?? err.message : String(err);
      try {
        const checks: GhCheckResult[] = JSON.parse(errMsg.trim());
        return this.summarizeChecks(checks);
      } catch {
        logger.warn(`Failed to get PR checks: ${err instanceof Error ? err.message : err}`);
        return { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0, checks: [], allResolved: false };
      }
    }
  }

  private summarizeChecks(checks: GhCheckResult[]): CheckSummary {
    let passed = 0;
    let failed = 0;
    let pending = 0;
    let skipped = 0;

    for (const c of checks) {
      switch (c.state) {
        case 'SUCCESS':
          passed++;
          break;
        case 'FAILURE':
        case 'ERROR':
          failed++;
          break;
        case 'PENDING':
        case 'QUEUED':
        case 'IN_PROGRESS':
        case 'REQUESTED':
        case 'WAITING':
          pending++;
          break;
        case 'SKIPPED':
        case 'NEUTRAL':
          skipped++;
          break;
        default:
          pending++;
      }
    }

    return {
      total: checks.length,
      passed,
      failed,
      pending,
      skipped,
      checks,
      allResolved: pending === 0,
    };
  }

  /**
   * Poll PR checks until all resolve or timeout.
   * Returns the final check summary.
   */
  async waitForChecks(
    repo: string,
    prNumber: number,
    timeoutMs: number = 20 * 60 * 1000,
    pollIntervalMs: number = 30_000,
    maxNoChecksRetries: number = 6,
  ): Promise<CheckSummary> {
    const startTime = Date.now();
    let noChecksRetries = 0;
    let stableCount = 0; // How many consecutive polls showed all-resolved with same count
    let lastResolvedTotal = 0;

    while (Date.now() - startTime < timeoutMs) {
      const summary = this.getPrChecks(repo, prNumber);

      if (summary.total === 0) {
        noChecksRetries++;
        if (noChecksRetries >= maxNoChecksRetries) {
          logger.info(`No CI checks found after ${noChecksRetries} attempts — repo likely has no GitHub Actions workflows`, 'build');
          return { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0, checks: [], allResolved: true };
        }
        logger.info(`No checks found yet (attempt ${noChecksRetries}/${maxNoChecksRetries}), waiting...`, 'build');
        await sleep(pollIntervalMs);
        continue;
      }

      if (summary.allResolved) {
        // Stabilization: wait for 2 consecutive polls with the same resolved count
        // to ensure no new workflow jobs are still being created
        if (summary.total === lastResolvedTotal) {
          stableCount++;
        } else {
          stableCount = 1;
          lastResolvedTotal = summary.total;
          logger.info(`Checks: ${summary.total} resolved — confirming stability...`, 'build');
        }

        if (stableCount >= 2) {
          return summary;
        }

        await sleep(pollIntervalMs);
        continue;
      }

      // Reset stability counter when checks are pending
      stableCount = 0;
      lastResolvedTotal = 0;

      const elapsed = Math.round((Date.now() - startTime) / 1000);
      logger.info(
        `Checks: ${summary.passed} passed, ${summary.failed} failed, ${summary.pending} pending (${elapsed}s elapsed)`,
        'build',
      );

      await sleep(pollIntervalMs);
    }

    // Timeout — return whatever we have
    logger.warn('Check polling timed out', 'build');
    return this.getPrChecks(repo, prNumber);
  }

  /**
   * Get the log output from a failed workflow run.
   */
  getFailedRunLogs(repo: string, branch: string): string {
    globalRateLimiter.enforceRateLimit('github', this.RATE_LIMIT_PER_MINUTE);
    
    try {
      const runsRaw = ghCommand([
        'run', 'list',
        '--repo', repo,
        '--branch', branch,
        '--status', 'failure',
        '--json', 'databaseId,name',
        '--limit', '3'
      ], undefined, { timeout: 15000 });

      const runs = JSON.parse(runsRaw) as { databaseId: number; name: string }[];
      if (runs.length === 0) return '';

      const logs: string[] = [];
      for (const run of runs) {
        try {
          const log = ghCommand([
            'run', 'view', String(run.databaseId),
            '--repo', repo,
            '--log-failed'
          ], undefined, { timeout: 30000 });
          
          if (log) {
            const lines = log.split('\n').slice(0, 200);
            logs.push(`### ${run.name} (run ${run.databaseId})\n${lines.join('\n')}`);
          }
        } catch {
          // Some runs may not have downloadable logs
        }
      }

      return logs.join('\n\n');
    } catch {
      return '';
    }
  }

  /**
   * Merge a PR using the specified method.
   */
  mergePr(
    repo: string,
    prNumber: number,
    method: 'squash' | 'merge' | 'rebase' = 'squash',
  ): { success: boolean; sha?: string; error?: string } {
    globalRateLimiter.enforceRateLimit('github', this.RATE_LIMIT_PER_MINUTE);
    
    try {
      ghCommand([
        'pr', 'merge', String(prNumber),
        '--repo', repo,
        `--${method}`,
        '--auto=false',
        '--delete-branch=false'
      ], undefined, { timeout: 30000 });

      // Get the merge commit SHA
      try {
        const prJson = ghCommand([
          'pr', 'view', String(prNumber),
          '--repo', repo,
          '--json', 'mergeCommit'
        ], undefined, { timeout: 15000 });
        
        const parsed = JSON.parse(prJson);
        return { success: true, sha: parsed.mergeCommit?.oid };
      } catch {
        return { success: true };
      }
    } catch (err) {
      const msg = err instanceof Error ? (err as any).stderr ?? err.message : String(err);
      return { success: false, error: msg.trim() };
    }
  }

  /**
   * Find an open PR in a repo matching a search query (e.g., ticket ID).
   * Returns the PR number and URL if found, undefined otherwise.
   */
  findPr(
    repo: string,
    search: string,
  ): { number: number; url: string; title: string; state: string } | undefined {
    globalRateLimiter.enforceRateLimit('github', this.RATE_LIMIT_PER_MINUTE);
    
    try {
      const raw = ghCommand([
        'pr', 'list',
        '--repo', repo,
        '--state', 'open',
        '--search', search,
        '--json', 'number,url,title,state',
        '--limit', '1'
      ], undefined, { timeout: 15000 });
      
      const prs = JSON.parse(raw) as { number: number; url: string; title: string; state: string }[];
      return prs.length > 0 ? prs[0] : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Approve a PR using the gh CLI.
   */
  approvePr(repo: string, prNumber: number): boolean {
    globalRateLimiter.enforceRateLimit('github', this.RATE_LIMIT_PER_MINUTE);
    
    try {
      ghCommand([
        'pr', 'review', String(prNumber),
        '--repo', repo,
        '--approve',
        '--body', 'Auto-approved by SDLC Orchestrator'
      ], undefined, { timeout: 15000 });
      return true;
    } catch (err) {
      logger.warn(`Failed to approve PR #${prNumber}: ${err instanceof Error ? err.message : err}`);
      return false;
    }
  }

  /**
   * Get the current PR state and mergeability.
   */
  getPrStatus(
    repo: string,
    prNumber: number,
  ): { state: string; mergeable: string } {
    globalRateLimiter.enforceRateLimit('github', this.RATE_LIMIT_PER_MINUTE);
    
    try {
      const raw = ghCommand([
        'pr', 'view', String(prNumber),
        '--repo', repo,
        '--json', 'state,mergeable'
      ], undefined, { timeout: 15000 });
      
      const parsed = JSON.parse(raw);
      return {
        state: parsed.state ?? 'UNKNOWN',
        mergeable: parsed.mergeable ?? 'UNKNOWN',
      };
    } catch {
      return { state: 'UNKNOWN', mergeable: 'UNKNOWN' };
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
