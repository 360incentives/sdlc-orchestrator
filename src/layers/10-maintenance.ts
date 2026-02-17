import { z } from 'zod';
import { Layer } from './base.js';
import { SYSTEM_PROMPTS } from '../prompts/system-prompts.js';
import { OrchestratorClient } from '../client.js';
import { JiraClient } from '../jira-client.js';
import { UnleashClient } from '../unleash-client.js';
import type { RolloutStatus } from '../unleash-client.js';
import { logger } from '../logger.js';
import type { Step, RunContext, LayerName, LayerResult, ValidationResult } from '../types.js';

// --- Zod Schemas ---

const HEALTH_STATUSES = ['healthy', 'degraded', 'critical'] as const;
const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;

const DependencyVulnSchema = z.object({
  package_name: z.string(),
  current_version: z.string(),
  severity: z.enum(SEVERITIES),
  vulnerability_id: z.string().optional(),
  description: z.string(),
  fixed_version: z.string().optional(),
});

const CodeHygieneItemSchema = z.object({
  type: z.enum(['todo', 'fixme', 'hack', 'deprecated']),
  file_path: z.string(),
  line_number: z.number().optional(),
  text: z.string(),
  priority: z.enum(['high', 'medium', 'low']),
});

const KnownIssueSchema = z.object({
  title: z.string(),
  description: z.string(),
  severity: z.enum(SEVERITIES),
  user_impact: z.string(),
  workaround: z.string().optional(),
});

const SecurityFindingSchema = z.object({
  category: z.string(),
  severity: z.enum(SEVERITIES),
  description: z.string(),
  file_path: z.string().nullish(),
  remediation: z.string(),
});

const RunbookStatusSchema = z.object({
  doc_type: z.string(),
  exists: z.boolean(),
  current: z.boolean(),
  notes: z.string(),
});

const MaintenanceActionSchema = z.object({
  title: z.string(),
  description: z.string(),
  priority: z.enum(SEVERITIES),
  category: z.enum(['security', 'dependency', 'code_health', 'documentation', 'operational']),
  effort_estimate: z.string().optional(),
});

export const MaintenanceOutputSchema = z.object({
  overall_health: z.enum(HEALTH_STATUSES),

  dependency_audit: z.object({
    vulnerabilities: z.array(DependencyVulnSchema).default([]),
    total_dependencies: z.number(),
    critical_count: z.number().default(0),
    high_count: z.number().default(0),
    medium_count: z.number().default(0),
    low_count: z.number().default(0),
  }),

  code_hygiene: z.object({
    items: z.array(CodeHygieneItemSchema).default([]),
    total_markers: z.number(),
    by_type: z.object({
      todo: z.number().default(0),
      fixme: z.number().default(0),
      hack: z.number().default(0),
      deprecated: z.number().default(0),
    }),
  }),

  known_issues: z.array(KnownIssueSchema).default([]),

  security_findings: z.array(SecurityFindingSchema).default([]),

  documentation_status: z.array(RunbookStatusSchema).default([]),

  recommended_actions: z.array(MaintenanceActionSchema).default([]),

  summary: z.string(),
});

export type MaintenanceOutput = z.infer<typeof MaintenanceOutputSchema>;

// --- Flag Status ---

interface FlagStatus {
  flagKey: string;
  environments: Record<string, RolloutStatus>;
  issues: string[];
}

// --- Layer ---

export class MaintenanceLayer extends Layer {
  readonly name: LayerName = 'maintenance';
  readonly displayName = 'Maintenance';

  get requiresStructuredOutput(): boolean {
    return true;
  }

  readonly steps: Step[] = [
    { name: 'dependency-audit', description: 'Run npm/pip audit, check for vulnerabilities' },
    { name: 'code-hygiene', description: 'Search for TODO/FIXME/HACK markers' },
    { name: 'known-issues', description: 'Document known limitations and edge cases' },
    { name: 'security-review', description: 'Check security posture against INFOSEC standards' },
    { name: 'documentation-review', description: 'Verify runbooks and operational docs' },
    { name: 'recommendations', description: 'Prioritized maintenance actions' },
  ];

  getSystemPrompt(_context: RunContext): string {
    return SYSTEM_PROMPTS.maintenance;
  }

  needsConfluence(): boolean {
    return true;
  }

  getAllowedTools(): string[] {
    return ['Read', 'Glob', 'Grep', 'Bash', 'TodoWrite'];
  }

  getDisallowedTools(): string[] {
    return ['Write', 'Edit', 'NotebookEdit'];
  }

  validateOutput(output: unknown): MaintenanceOutput {
    return MaintenanceOutputSchema.parse(output);
  }

  validateContext(context: RunContext): ValidationResult {
    const missing: string[] = [];
    // Maintenance can be run independently, but warn if close result missing
    if (!context.previousResults['close']) {
      missing.push('close phase result (non-blocking)');
    }
    // Always allow execution even if missing — maintenance is on-demand
    return { ok: true, missing };
  }

  /**
   * Build query with context from close and release phases.
   */
  buildQuery(context: RunContext): string {
    const baseQuery = super.buildQuery(context);

    const lines = [baseQuery, '', '---', '', '## Context from Previous Phases'];

    // Release phase — version and flag info
    const releaseValidation = context.previousResults['release']?.artifacts?.releaseValidation as Record<string, unknown> | undefined;
    if (releaseValidation) {
      lines.push('', '### Release Phase');
      lines.push(`- Version: ${releaseValidation.version} (${releaseValidation.versionBump} bump)`);
      if (releaseValidation.flagKey) {
        lines.push(`- Feature flag: ${releaseValidation.flagKey} (${releaseValidation.currentRolloutStage})`);
      }
      if (releaseValidation.releaseUrl) {
        lines.push(`- Release URL: ${releaseValidation.releaseUrl}`);
      }
    }

    // Close phase — follow-up items and tech debt
    const closeValidation = context.previousResults['close']?.artifacts?.closeValidation as Record<string, unknown> | undefined;
    const closeOutput = context.previousResults['close']?.artifacts?.validatedOutput as Record<string, unknown> | undefined;
    if (closeValidation) {
      lines.push('', '### Close Phase');
      lines.push(`- Follow-up tickets identified: ${closeValidation.followUpTickets}`);
      lines.push(`- Tech debt items: ${closeValidation.techDebtItems}`);
      lines.push(`- Workarounds noted: ${closeValidation.workaroundsNoted}`);
      lines.push(`- AC delivery: ${closeValidation.acDeliveryPercent}%`);
    }

    // Include close phase tech debt items directly
    if (closeOutput) {
      const followUpItems = closeOutput.follow_up_items as { tech_debt_items?: string[]; tickets_to_create?: Array<{ summary: string; type: string }> } | undefined;
      if (followUpItems?.tech_debt_items && followUpItems.tech_debt_items.length > 0) {
        lines.push('', 'Tech debt from close phase:');
        for (const item of followUpItems.tech_debt_items) {
          lines.push(`  - ${item}`);
        }
      }
      if (followUpItems?.tickets_to_create && followUpItems.tickets_to_create.length > 0) {
        lines.push('', 'Follow-up tickets from close phase:');
        for (const t of followUpItems.tickets_to_create) {
          lines.push(`  - [${t.type}] ${t.summary}`);
        }
      }
    }

    // Test phase — security findings context
    const testValidation = context.previousResults['test']?.artifacts?.testValidation as Record<string, unknown> | undefined;
    if (testValidation) {
      lines.push('', '### Test Phase (for reference)');
      lines.push(`- Security: ${testValidation.securityCritical} critical, ${testValidation.securityHigh} high`);
      lines.push(`- Overall status: ${testValidation.overallStatus}`);
    }

    return lines.join('\n');
  }

  /**
   * Execute maintenance phase:
   * 1. Launch agent session for diagnostics and analysis
   * 2. Post-session: check Unleash feature flag rollout status
   * 3. Post maintenance report to Jira
   */
  async execute(client: OrchestratorClient, context: RunContext): Promise<LayerResult> {
    const result = await super.execute(client, context);

    if (!result.success) {
      return result;
    }

    const output = result.artifacts?.validatedOutput as MaintenanceOutput | undefined;

    // --- Post-session: Check Unleash flag status ---
    let flagStatus: FlagStatus | undefined;
    const unleashConfig = context.config.unleash;
    const releaseValidation = context.previousResults['release']?.artifacts?.releaseValidation as Record<string, unknown> | undefined;
    const flagKey = releaseValidation?.flagKey as string | undefined;

    if (unleashConfig && flagKey) {
      const unleash = new UnleashClient(unleashConfig);
      flagStatus = await this.checkFeatureFlagStatus(unleash, flagKey);
      this.logFlagStatus(flagStatus);
    } else if (!unleashConfig) {
      logger.info('No Unleash config — skipping feature flag status check', this.name);
    } else {
      logger.info('No feature flag key from release phase — skipping flag status check', this.name);
    }

    // --- Post maintenance report to Jira ---
    let reportPosted = false;
    const jiraConfig = context.config.jira;
    if (jiraConfig) {
      const jira = new JiraClient(jiraConfig);
      reportPosted = await this.postMaintenanceReport(jira, context.ticketId, output, flagStatus);
    }

    // --- Enhance artifacts ---
    result.artifacts = {
      ...result.artifacts,
      maintenanceValidation: {
        overallHealth: output?.overall_health ?? 'unknown',
        vulnCritical: output?.dependency_audit.critical_count ?? 0,
        vulnHigh: output?.dependency_audit.high_count ?? 0,
        vulnTotal: output?.dependency_audit.vulnerabilities.length ?? 0,
        codeHygieneMarkers: output?.code_hygiene.total_markers ?? 0,
        knownIssues: output?.known_issues.length ?? 0,
        securityFindings: output?.security_findings.length ?? 0,
        recommendedActions: output?.recommended_actions.length ?? 0,
        flagKey: flagStatus?.flagKey,
        flagStatus: flagStatus ? summarizeFlagStatus(flagStatus) : undefined,
        reportPosted,
      },
    };

    return result;
  }

  // --- Feature Flag Status ---

  private async checkFeatureFlagStatus(
    unleash: UnleashClient,
    flagKey: string,
  ): Promise<FlagStatus> {
    const issues: string[] = [];

    try {
      const environments = await unleash.getRolloutStatus(flagKey);

      // Check for potential issues
      for (const [env, status] of Object.entries(environments)) {
        if (!status.enabled) {
          issues.push(`Flag "${flagKey}" is disabled in ${env}`);
        }
        if (status.rolloutPercentage < 100 && status.enabled) {
          issues.push(`Flag "${flagKey}" is at ${status.rolloutPercentage}% in ${env} (not at GA)`);
        }
      }

      return { flagKey, environments, issues };
    } catch (err) {
      logger.warn(`Failed to check flag status: ${err instanceof Error ? err.message : err}`, this.name);
      return { flagKey, environments: {}, issues: [`API error: ${err instanceof Error ? err.message : err}`] };
    }
  }

  private logFlagStatus(status: FlagStatus): void {
    logger.info(`Feature flag "${status.flagKey}" status:`, this.name);
    for (const [env, rollout] of Object.entries(status.environments)) {
      logger.info(
        `  ${env}: ${rollout.enabled ? 'enabled' : 'disabled'} (${rollout.rolloutPercentage}%)`,
        this.name,
      );
    }
    for (const issue of status.issues) {
      logger.warn(`  ${issue}`, this.name);
    }
  }

  // --- Jira Report ---

  private async postMaintenanceReport(
    jira: JiraClient,
    epicKey: string,
    output: MaintenanceOutput | undefined,
    flagStatus: FlagStatus | undefined,
  ): Promise<boolean> {
    if (!output) return false;

    const healthIcon = output.overall_health === 'healthy' ? 'HEALTHY' :
      output.overall_health === 'degraded' ? 'DEGRADED' : 'CRITICAL';

    const lines = [
      `[SDLC Orchestrator] Maintenance report — ${healthIcon}`,
      '',
    ];

    // Dependency audit
    const audit = output.dependency_audit;
    lines.push(`Dependencies: ${audit.total_dependencies} checked`);
    if (audit.vulnerabilities.length > 0) {
      lines.push(`Vulnerabilities: ${audit.critical_count} critical, ${audit.high_count} high, ${audit.medium_count} medium, ${audit.low_count} low`);
      const critAndHigh = audit.vulnerabilities.filter(v => v.severity === 'critical' || v.severity === 'high');
      if (critAndHigh.length > 0) {
        lines.push('Top vulnerabilities:');
        for (const v of critAndHigh.slice(0, 5)) {
          lines.push(`  - [${v.severity.toUpperCase()}] ${v.package_name}@${v.current_version}: ${v.description}${v.fixed_version ? ` (fix: ${v.fixed_version})` : ''}`);
        }
      }
    } else {
      lines.push('No dependency vulnerabilities found');
    }

    // Code hygiene
    const hygiene = output.code_hygiene;
    if (hygiene.total_markers > 0) {
      lines.push('', `Code markers: ${hygiene.total_markers} total (${hygiene.by_type.todo} TODO, ${hygiene.by_type.fixme} FIXME, ${hygiene.by_type.hack} HACK, ${hygiene.by_type.deprecated} deprecated)`);
      const highPriority = hygiene.items.filter(i => i.priority === 'high');
      if (highPriority.length > 0) {
        lines.push('High priority:');
        for (const item of highPriority.slice(0, 5)) {
          lines.push(`  - [${item.type.toUpperCase()}] ${item.file_path}${item.line_number ? `:${item.line_number}` : ''}: ${item.text}`);
        }
      }
    }

    // Known issues
    if (output.known_issues.length > 0) {
      lines.push('', `Known Issues: ${output.known_issues.length}`);
      for (const issue of output.known_issues) {
        lines.push(`  - [${issue.severity.toUpperCase()}] ${issue.title}: ${issue.description}`);
        if (issue.workaround) {
          lines.push(`    Workaround: ${issue.workaround}`);
        }
      }
    }

    // Security findings
    if (output.security_findings.length > 0) {
      lines.push('', `Security Findings: ${output.security_findings.length}`);
      for (const f of output.security_findings.slice(0, 5)) {
        lines.push(`  - [${f.severity.toUpperCase()}] ${f.category}: ${f.description}`);
        lines.push(`    Remediation: ${f.remediation}`);
      }
    }

    // Feature flag status
    if (flagStatus) {
      lines.push('', `Feature Flag: ${flagStatus.flagKey}`);
      for (const [env, rollout] of Object.entries(flagStatus.environments)) {
        const icon = rollout.enabled ? (rollout.rolloutPercentage === 100 ? '+' : '~') : '!';
        lines.push(`  ${icon} ${env}: ${rollout.enabled ? 'enabled' : 'disabled'} (${rollout.rolloutPercentage}%)`);
      }
      if (flagStatus.issues.length > 0) {
        lines.push('Flag issues:');
        for (const issue of flagStatus.issues) {
          lines.push(`  - ${issue}`);
        }
      }
    }

    // Documentation status
    const missingDocs = output.documentation_status.filter(d => !d.exists);
    const staleDocs = output.documentation_status.filter(d => d.exists && !d.current);
    if (missingDocs.length > 0 || staleDocs.length > 0) {
      lines.push('', 'Documentation:');
      for (const d of missingDocs) {
        lines.push(`  - MISSING: ${d.doc_type} — ${d.notes}`);
      }
      for (const d of staleDocs) {
        lines.push(`  - STALE: ${d.doc_type} — ${d.notes}`);
      }
    }

    // Recommended actions
    if (output.recommended_actions.length > 0) {
      lines.push('', `Recommended Actions: ${output.recommended_actions.length}`);
      for (const action of output.recommended_actions) {
        lines.push(`  - [${action.priority.toUpperCase()}/${action.category}] ${action.title}: ${action.description}${action.effort_estimate ? ` (effort: ${action.effort_estimate})` : ''}`);
      }
    }

    try {
      await jira.addComment(epicKey, lines.join('\n'));
      logger.info(`Maintenance report posted to ${epicKey}`, this.name);
      return true;
    } catch (err) {
      logger.warn(`Failed to post maintenance report to ${epicKey}: ${err instanceof Error ? err.message : err}`, this.name);
      return false;
    }
  }
}

// --- Helpers ---

function summarizeFlagStatus(status: FlagStatus): string {
  const envs = Object.entries(status.environments);
  if (envs.length === 0) return 'unknown';

  const allEnabled = envs.every(([, r]) => r.enabled);
  const allGa = envs.every(([, r]) => r.rolloutPercentage === 100);

  if (allEnabled && allGa) return 'GA (100% all environments)';
  if (allEnabled) return 'enabled (partial rollout)';
  return 'mixed';
}
