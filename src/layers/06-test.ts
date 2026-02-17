import { z } from 'zod';
import { Layer } from './base.js';
import { SYSTEM_PROMPTS } from '../prompts/system-prompts.js';
import { OrchestratorClient } from '../client.js';
import { JiraClient } from '../jira-client.js';
import type { ParsedAcceptanceCriterion } from '../jira-client.js';
import { logger } from '../logger.js';
import type { Step, RunContext, LayerName, LayerResult, ValidationResult } from '../types.js';

// --- Zod Schemas ---

const AcTextSchema = z.object({
  given: z.string(),
  when: z.string(),
  then: z.string(),
});

const AcceptanceCriteriaTraceabilitySchema = z.object({
  story_key: z.string(),
  ac_id: z.string(),
  ac_text: AcTextSchema,
  coverage_status: z.enum(['covered', 'partial', 'missing']),
  test_files: z.array(z.string()).default([]),
  verification_notes: z.string(),
});

const AcCoverageSummarySchema = z.object({
  total_acs: z.number(),
  covered: z.number(),
  partial: z.number(),
  missing: z.number(),
  coverage_percentage: z.number(),
});

const SecurityFindingSchema = z.object({
  id: z.string(),
  category: z.string(), // flexible — agent may use custom category names
  severity: z.enum(['critical', 'high', 'medium', 'low', 'info']),
  file_path: z.string(),
  line_number: z.number().optional(),
  description: z.string(),
  evidence: z.string(),
  remediation: z.string(),
  cwe_id: z.string().optional(),
});

const SecurityAnalysisSchema = z.object({
  findings: z.array(SecurityFindingSchema).default([]),
  critical_count: z.number().default(0),
  high_count: z.number().default(0),
  medium_count: z.number().default(0),
  low_count: z.number().default(0),
});

const DependencyVulnerabilitySchema = z.object({
  package_name: z.string(),
  current_version: z.string(),
  vulnerability_id: z.string().optional(),
  severity: z.enum(['critical', 'high', 'medium', 'low']),
  description: z.string(),
  fixed_version: z.string().optional(),
  is_transitive: z.boolean().default(false),
  approved_in_tech_catalogue: z.boolean(),
});

const UnapprovedTechSchema = z.object({
  package_name: z.string(),
  reason: z.string(),
  tech_catalogue_status: z.string(), // flexible — agent may use varied status values
});

const DependencyAuditSchema = z.object({
  vulnerabilities: z.array(DependencyVulnerabilitySchema).default([]),
  unapproved_technologies: z.array(UnapprovedTechSchema).default([]),
  total_dependencies_checked: z.number(),
});

const ComplianceViolationSchema = z.object({
  resource_or_file: z.string(),
  issue: z.string(),
  remediation: z.string(),
});

const ComplianceCheckSchema = z.object({
  standard_name: z.string(),
  requirement: z.string(),
  status: z.enum(['pass', 'fail', 'not_applicable']),
  evidence: z.string(),
  violations: z.array(ComplianceViolationSchema).default([]),
});

const ComplianceSummarySchema = z.object({
  total_checks: z.number(),
  passed: z.number(),
  failed: z.number(),
  not_applicable: z.number(),
});

const TestQualitySchema = z.object({
  test_file: z.string(),
  test_type: z.enum(['unit', 'integration', 'e2e', 'security', 'performance']),
  coverage_assessment: z.enum(['excellent', 'good', 'adequate', 'inadequate']),
  stories_covered: z.array(z.string()).default([]),
  strengths: z.array(z.string()).default([]),
  weaknesses: z.array(z.string()).default([]),
  missing_scenarios: z.array(z.string()).default([]),
});

const TestCoverageAnalysisSchema = z.object({
  new_code_covered: z.boolean(),
  test_to_code_ratio: z.string().optional(),
  gaps_identified: z.array(z.string()).default([]),
});

const InfraFindingSchema = z.object({
  resource: z.string(),
  issue: z.string(),
  severity: z.enum(['critical', 'high', 'medium', 'low']),
  remediation: z.string(),
});

const InfraFindingFlexible = z.union([
  InfraFindingSchema,
  z.string().transform((s) => ({ resource: 'unknown', issue: s, severity: 'low' as const, remediation: '' })),
]);

const InfrastructureValidationSchema = z.object({
  category: z.string(), // flexible — agent may use custom category names
  status: z.enum(['pass', 'fail', 'warning']),
  findings: z.array(InfraFindingFlexible).default([]),
});

export const TestOutputSchema = z.object({
  overall_status: z.enum(['pass', 'pass_with_warnings', 'fail', 'blocked']),
  gate_recommendation: z.enum(['proceed', 'human_review_required', 'block']),

  // AC traceability
  acceptance_criteria_traceability: z.array(AcceptanceCriteriaTraceabilitySchema).default([]),
  ac_coverage_summary: AcCoverageSummarySchema,

  // Security
  security_analysis: SecurityAnalysisSchema,

  // Dependencies
  dependency_audit: DependencyAuditSchema,

  // Compliance
  compliance_verification: z.array(ComplianceCheckSchema).default([]),
  compliance_summary: ComplianceSummarySchema,

  // Test quality
  test_quality: z.array(TestQualitySchema).default([]),
  test_coverage_analysis: TestCoverageAnalysisSchema,

  // Infrastructure
  infrastructure_validation: z.array(InfrastructureValidationSchema).default([]),

  // Summary
  summary: z.string(),
  blocking_issues: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
  recommendations: z.array(z.string()).default([]),
});

export type TestOutput = z.infer<typeof TestOutputSchema>;

// --- AC Traceability Validation ---

interface AcTraceabilityValidation {
  total_acs: number;
  covered_acs: string[];
  partial_acs: string[];
  missing_acs: string[];
  coverage_percentage: number;
  jira_acs: ParsedAcceptanceCriterion[];
}

// --- Layer ---

export class TestLayer extends Layer {
  readonly name: LayerName = 'test';
  readonly displayName = 'Test (QA)';

  get requiresStructuredOutput(): boolean {
    return true;
  }

  readonly steps: Step[] = [
    { name: 'context-gathering', description: 'Read ADD, Stories, ACs, and Standards from Confluence/Jira' },
    { name: 'ac-traceability', description: 'Map acceptance criteria to test coverage' },
    { name: 'security-analysis', description: 'Scan for security vulnerabilities and OWASP patterns' },
    { name: 'dependency-audit', description: 'Check dependencies for vulnerabilities and approval status' },
    { name: 'compliance-check', description: 'Verify adherence to organizational standards' },
    { name: 'test-quality', description: 'Assess test quality and identify coverage gaps' },
    { name: 'infra-validation', description: 'Validate Terraform/IaC patterns and configuration' },
    { name: 'gate-decision', description: 'Determine if quality gates pass' },
  ];

  getSystemPrompt(_context: RunContext): string {
    return SYSTEM_PROMPTS.test;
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

  validateOutput(output: unknown): TestOutput {
    return TestOutputSchema.parse(output);
  }

  validateContext(context: RunContext): ValidationResult {
    const missing: string[] = [];
    if (!context.previousResults['development']) {
      missing.push('development phase result');
    }
    if (!context.previousResults['build']) {
      missing.push('build phase result');
    }
    return { ok: missing.length === 0, missing };
  }

  /**
   * Build query with rich context from development and build phases.
   */
  buildQuery(context: RunContext): string {
    const baseQuery = super.buildQuery(context);

    const devResult = context.previousResults['development'];
    const buildResult = context.previousResults['build'];

    const devOutput = devResult?.artifacts?.validatedOutput as Record<string, unknown> | undefined;
    const devValidation = devResult?.artifacts?.developmentValidation as Record<string, unknown> | undefined;
    const buildValidation = buildResult?.artifacts?.buildValidation as Record<string, unknown> | undefined;

    const lines = [baseQuery, '', '---', '', '## Context from Previous Phases'];

    // Development artifacts
    if (devOutput) {
      const branch = (devValidation?.branch ?? devOutput.branch ?? 'N/A') as string;
      const prUrl = (devValidation?.prUrl ?? (devOutput.pull_request as Record<string, unknown>)?.url ?? 'N/A') as string;

      lines.push('', '### Development Phase');
      lines.push(`- Branch: ${branch}`);
      lines.push(`- PR: ${prUrl}`);

      const filesChanged = devOutput.files_changed as Array<{ path: string; action: string; description: string }> | undefined;
      if (filesChanged && filesChanged.length > 0) {
        lines.push(`- Files changed: ${filesChanged.length}`);
        for (const f of filesChanged) {
          lines.push(`  - ${f.path} (${f.action}): ${f.description}`);
        }
      }

      const testsAdded = devOutput.tests_added as Array<{ path: string; description: string; stories_covered?: string[] }> | undefined;
      if (testsAdded && testsAdded.length > 0) {
        lines.push(`- Tests added: ${testsAdded.length} test files`);
        for (const test of testsAdded) {
          lines.push(`  - ${test.path}: ${test.description}`);
          if (test.stories_covered && test.stories_covered.length > 0) {
            lines.push(`    Stories covered: ${test.stories_covered.join(', ')}`);
          }
        }
      }

      const storiesImpl = devOutput.stories_implemented as Array<{ key: string; summary: string; status?: string }> | undefined;
      if (storiesImpl && storiesImpl.length > 0) {
        lines.push(`- Stories implemented: ${storiesImpl.length}`);
        for (const s of storiesImpl) {
          lines.push(`  - ${s.key}: ${s.summary}${s.status ? ` (${s.status})` : ''}`);
        }
      }

      const deviations = devOutput.deviations_from_design as Array<{ add_section: string; deviation: string; reason: string }> | undefined;
      if (deviations && deviations.length > 0) {
        lines.push(`- Deviations from ADD: ${deviations.length}`);
        for (const d of deviations) {
          lines.push(`  - ${d.add_section}: ${d.deviation} (reason: ${d.reason})`);
        }
      }

      const standardsFollowed = devOutput.standards_followed as Array<{ standard: string; how_applied: string }> | undefined;
      if (standardsFollowed && standardsFollowed.length > 0) {
        lines.push('- Standards claimed by dev:');
        for (const s of standardsFollowed) {
          lines.push(`  - ${s.standard}: ${s.how_applied}`);
        }
      }
    }

    // Pipeline standards (CI/CD quality gates)
    const standards = context.pipelineStandards;
    if (standards) {
      lines.push('', standards.formatForPrompt('test', context.config.pipelineStandards?.framework));
    }

    // Build phase CI results
    if (buildValidation) {
      lines.push('', '### Build Phase (CI Results)');
      lines.push(`- GitHub checks: ${buildValidation.ghChecksPassed}/${buildValidation.ghChecksTotal} passed`);
      if ((buildValidation.ghChecksFailed as number) > 0) {
        lines.push(`  WARNING: ${buildValidation.ghChecksFailed} checks failed (may have been fixed during build phase)`);
      }
      if ((buildValidation.fixAttempts as number) > 0) {
        lines.push(`- Fix attempts during build: ${buildValidation.fixAttempts}`);
      }
      lines.push(`- PR: ${buildValidation.prUrl}`);
      lines.push(`- Repo: ${buildValidation.repoName}`);
    }

    return lines.join('\n');
  }

  /**
   * Execute test phase:
   * 1. Launch agent session for deep analysis
   * 2. Post-session: validate AC traceability via Jira API
   * 3. If gaps found, continue session
   * 4. Post comprehensive summary to Jira epic
   */
  async execute(client: OrchestratorClient, context: RunContext): Promise<LayerResult> {
    const result = await super.execute(client, context);

    if (!result.success) {
      return result;
    }

    const jiraConfig = context.config.jira;
    if (!jiraConfig) {
      logger.warn('No Jira config — skipping AC traceability validation', this.name);
      return result;
    }

    const output = result.artifacts?.validatedOutput as TestOutput | undefined;
    const sessionId = result.sessionIds[0];
    const jira = new JiraClient(jiraConfig);

    // --- Post-session AC traceability validation ---
    let acValidation = await this.validateAcTraceability(jira, context.ticketId, output);
    this.logAcValidation(acValidation);

    // --- Check for blocking issues ---
    const blockingIssues: string[] = [];

    const criticalSecurity = output?.security_analysis.critical_count ?? 0;
    const highSecurity = output?.security_analysis.high_count ?? 0;
    const complianceFailed = output?.compliance_summary.failed ?? 0;

    if (criticalSecurity > 0) {
      blockingIssues.push(`${criticalSecurity} critical security issue(s) found`);
    }
    if (acValidation.missing_acs.length > 0) {
      blockingIssues.push(`${acValidation.missing_acs.length} acceptance criteria have no test coverage`);
    }
    if (complianceFailed > 0) {
      blockingIssues.push(`${complianceFailed} compliance check(s) failed`);
    }

    // --- Continue session if issues found ---
    if (blockingIssues.length > 0 && sessionId) {
      logger.warn(`Found ${blockingIssues.length} blocking issue(s):`, this.name);
      for (const issue of blockingIssues) {
        logger.warn(`  - ${issue}`, this.name);
      }

      const fixPrompt = this.buildAcFixPrompt(blockingIssues, acValidation);
      logger.info('Continuing session to address gaps...', this.name);

      try {
        const { sessionId: continuedId } = await client.continueSession(sessionId, fixPrompt);
        const retrySession = await client.waitForSessionComplete(continuedId);

        if (retrySession.status === 'completed') {
          // Re-validate AC coverage
          acValidation = await this.validateAcTraceability(jira, context.ticketId, output);
          this.logAcValidation(acValidation, true);

          // Accumulate cost
          const prevCost = (result.artifacts?.costUsd as number) ?? 0;
          const prevDuration = (result.artifacts?.durationMs as number) ?? 0;
          result.artifacts = {
            ...result.artifacts,
            costUsd: prevCost + (retrySession.costUsd ?? 0),
            durationMs: prevDuration + (retrySession.durationMs ?? 0),
          };
        }
      } catch (err) {
        logger.warn(`Fix session failed: ${err instanceof Error ? err.message : err}`, this.name);
      }
    }

    // --- Post test summary to Jira ---
    await this.postTestSummary(jira, context.ticketId, output, acValidation);

    // --- Enhance artifacts ---
    result.artifacts = {
      ...result.artifacts,
      testValidation: {
        acCoveragePercent: acValidation.coverage_percentage,
        acTotal: acValidation.total_acs,
        acCovered: acValidation.covered_acs.length,
        acPartial: acValidation.partial_acs.length,
        acMissing: acValidation.missing_acs.length,
        securityCritical: criticalSecurity,
        securityHigh: highSecurity,
        compliancePassed: output?.compliance_summary.passed ?? 0,
        complianceFailed,
        gateRecommendation: output?.gate_recommendation ?? 'unknown',
        blockingIssues,
        overallStatus: output?.overall_status ?? 'unknown',
      },
      acTraceabilityValidation: {
        total: acValidation.total_acs,
        covered: acValidation.covered_acs,
        partial: acValidation.partial_acs,
        missing: acValidation.missing_acs,
        coveragePercent: acValidation.coverage_percentage,
      },
    };

    // --- Gate enforcement ---
    if (output?.gate_recommendation === 'block') {
      result.success = false;
      result.summary = `Test phase blocked: ${blockingIssues.join('; ')}`;
    } else if (output?.gate_recommendation === 'human_review_required') {
      result.artifacts.requiresHumanReview = true;
      logger.warn('Test phase requires human review before proceeding', this.name);
    }

    return result;
  }

  /**
   * Validate AC traceability by cross-referencing agent output with Jira Stories.
   */
  private async validateAcTraceability(
    jira: JiraClient,
    epicKey: string,
    output: TestOutput | undefined,
  ): Promise<AcTraceabilityValidation> {
    const jiraAcs: ParsedAcceptanceCriterion[] = [];

    try {
      const children = await jira.getChildIssues(epicKey);
      const stories = children.filter(s => s.fields.issuetype?.name === 'Story');

      for (const story of stories) {
        if (story.fields.customfield_10203) {
          const parsed = jira.parseAcceptanceCriteria(story.key, story.fields.customfield_10203);
          jiraAcs.push(...parsed);
        }
      }
    } catch (err) {
      logger.warn(`Failed to fetch Jira ACs: ${err instanceof Error ? err.message : err}`, this.name);
    }

    if (jiraAcs.length === 0) {
      logger.info('No acceptance criteria found in Jira stories', this.name);
      return {
        total_acs: 0,
        covered_acs: [],
        partial_acs: [],
        missing_acs: [],
        coverage_percentage: 100,
        jira_acs: [],
      };
    }

    const agentTraceability = output?.acceptance_criteria_traceability ?? [];

    const covered: string[] = [];
    const partial: string[] = [];
    const missing: string[] = [];

    for (const ac of jiraAcs) {
      const acKey = `${ac.story_key}/${ac.ac_id}`;
      const trace = agentTraceability.find(
        t => t.story_key === ac.story_key && t.ac_id === ac.ac_id,
      );

      if (!trace || trace.coverage_status === 'missing') {
        missing.push(acKey);
      } else if (trace.coverage_status === 'covered') {
        covered.push(acKey);
      } else {
        partial.push(acKey);
      }
    }

    const total = jiraAcs.length;
    const coveragePercent = total > 0 ? Math.round((covered.length / total) * 100) : 100;

    return {
      total_acs: total,
      covered_acs: covered,
      partial_acs: partial,
      missing_acs: missing,
      coverage_percentage: coveragePercent,
      jira_acs: jiraAcs,
    };
  }

  private logAcValidation(v: AcTraceabilityValidation, isRetry = false): void {
    const suffix = isRetry ? ' (retry)' : '';
    logger.info(
      `AC traceability${suffix}: ${v.covered_acs.length}/${v.total_acs} covered, ` +
      `${v.partial_acs.length} partial, ${v.missing_acs.length} missing ` +
      `(${v.coverage_percentage}%)`,
      this.name,
    );

    if (v.missing_acs.length > 0) {
      for (const ac of v.missing_acs) {
        logger.warn(`  Missing: ${ac}`, this.name);
      }
    }
  }

  /**
   * Build a prompt to continue the session when AC gaps are found.
   */
  private buildAcFixPrompt(
    blockingIssues: string[],
    acValidation: AcTraceabilityValidation,
  ): string {
    const lines = [
      'The orchestrator has validated your analysis against Jira and found issues:\n',
    ];

    for (const issue of blockingIssues) {
      lines.push(`- ${issue}`);
    }

    if (acValidation.missing_acs.length > 0) {
      lines.push('\nThe following acceptance criteria were not found in your traceability analysis:');
      for (const acKey of acValidation.missing_acs) {
        const jiraAc = acValidation.jira_acs.find(
          a => `${a.story_key}/${a.ac_id}` === acKey,
        );
        if (jiraAc) {
          lines.push(`- ${acKey}: Given ${jiraAc.given} / When ${jiraAc.when} / Then ${jiraAc.then}`);
        } else {
          lines.push(`- ${acKey}`);
        }
      }
      lines.push('\nPlease search the codebase for tests that cover these ACs and update your traceability analysis. If no tests exist, flag them as "missing" with clear verification notes.');
    }

    lines.push('\nPlease output an updated JSON matching the TestOutputSchema with the corrected analysis.');

    return lines.join('\n');
  }

  /**
   * Post a comprehensive test summary to the Jira epic.
   */
  private async postTestSummary(
    jira: JiraClient,
    epicKey: string,
    output: TestOutput | undefined,
    acValidation: AcTraceabilityValidation,
  ): Promise<void> {
    if (!output) return;

    const statusIcon = output.overall_status === 'pass' ? 'PASSED' :
      output.overall_status === 'pass_with_warnings' ? 'PASSED WITH WARNINGS' :
      output.overall_status === 'blocked' ? 'BLOCKED' : 'FAILED';

    const lines = [
      `[SDLC Orchestrator] Test phase ${statusIcon}`,
      `Gate recommendation: ${output.gate_recommendation.toUpperCase()}`,
      '',
      `Acceptance Criteria Coverage: ${acValidation.coverage_percentage}% (${acValidation.covered_acs.length}/${acValidation.total_acs} covered)`,
    ];

    if (acValidation.missing_acs.length > 0) {
      lines.push('Missing coverage:');
      for (const ac of acValidation.missing_acs) {
        lines.push(`  - ${ac}`);
      }
    }

    lines.push('');
    lines.push('Security Analysis:');
    lines.push(`  Critical: ${output.security_analysis.critical_count}`);
    lines.push(`  High: ${output.security_analysis.high_count}`);
    lines.push(`  Medium: ${output.security_analysis.medium_count}`);
    lines.push(`  Low: ${output.security_analysis.low_count}`);

    if (output.security_analysis.findings.length > 0) {
      const critAndHigh = output.security_analysis.findings.filter(
        f => f.severity === 'critical' || f.severity === 'high',
      );
      if (critAndHigh.length > 0) {
        lines.push('  Top findings:');
        for (const f of critAndHigh.slice(0, 5)) {
          lines.push(`    - [${f.severity.toUpperCase()}] ${f.category}: ${f.description} (${f.file_path})`);
        }
      }
    }

    lines.push('');
    lines.push(`Dependency Audit: ${output.dependency_audit.total_dependencies_checked} checked`);
    if (output.dependency_audit.vulnerabilities.length > 0) {
      lines.push(`  ${output.dependency_audit.vulnerabilities.length} vulnerability(ies) found`);
    }
    if (output.dependency_audit.unapproved_technologies.length > 0) {
      lines.push(`  ${output.dependency_audit.unapproved_technologies.length} unapproved technology(ies)`);
    }

    lines.push('');
    lines.push(`Compliance: ${output.compliance_summary.passed}/${output.compliance_summary.total_checks} passed`);
    if (output.compliance_summary.failed > 0) {
      const failures = output.compliance_verification.filter(c => c.status === 'fail');
      for (const f of failures.slice(0, 5)) {
        lines.push(`  - FAIL: ${f.standard_name} — ${f.requirement}`);
      }
    }

    if (output.blocking_issues.length > 0) {
      lines.push('');
      lines.push('Blocking Issues:');
      for (const b of output.blocking_issues) {
        lines.push(`  - ${b}`);
      }
    }

    if (output.recommendations.length > 0) {
      lines.push('');
      lines.push('Recommendations:');
      for (const r of output.recommendations) {
        lines.push(`  - ${r}`);
      }
    }

    try {
      await jira.addComment(epicKey, lines.join('\n'));
      logger.info(`Test summary posted to ${epicKey}`, this.name);
    } catch (err) {
      logger.warn(`Failed to post test summary to ${epicKey}: ${err instanceof Error ? err.message : err}`, this.name);
    }
  }
}
