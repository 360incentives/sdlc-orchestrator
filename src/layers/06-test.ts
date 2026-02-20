import { z } from 'zod';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { Layer, extractLastAssistantContent, tryParseJson } from './base.js';
import { SYSTEM_PROMPTS } from '../prompts/system-prompts.js';
import { OrchestratorClient } from '../client.js';
import { JiraClient } from '../jira-client.js';
import type { ParsedAcceptanceCriterion } from '../jira-client.js';
import { adfDoc, adfH2, adfH3, adfP, adfUl, adfText, adfBold, adfBadge, adfRule, adfTable, adfTr, adfTh, adfTd, statusBadgeColor } from '../jira-adf.js';
import type { AdfBlockNode } from '../jira-adf.js';
import { logger } from '../logger.js';
import type { Step, RunContext, LayerName, LayerResult, ValidationResult } from '../types.js';

/** Halt the test fix loop if the exact same set of failing tests appears this many times in a row. */
const MAX_IDENTICAL_TEST_FAILURES = 3;
/** Hard cap on total fix sessions regardless of progress — prevents unbounded loops. */
const MAX_TOTAL_FIX_ATTEMPTS = 3;

// ---------------------------------------------------------------------------
// JUnit XML types
// ---------------------------------------------------------------------------

interface JUnitTestCase {
  name: string;
  classname: string;
  time: number;
  status: 'passed' | 'failed' | 'skipped' | 'error';
  failureMessage?: string;
}

interface JUnitSuite {
  name: string;
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
  time: number;
  testCases: JUnitTestCase[];
}

interface JUnitReport {
  totalTests: number;
  totalPassed: number;
  totalFailures: number;
  totalErrors: number;
  totalSkipped: number;
  suites: JUnitSuite[];
}

interface TestRunConfig {
  command: string;
  junitOutputPath: string | null;
  env?: Record<string, string>;
}

// --- Zod Schemas ---

const AcTextSchema = z.object({
  given: z.string().default(''),
  when: z.string().default(''),
  then: z.string().default(''),
});

const AcceptanceCriteriaTraceabilitySchema = z.object({
  story_key: z.string(),
  ac_id: z.string(),
  ac_text: AcTextSchema.default({ given: '', when: '', then: '' }),
  coverage_status: z.enum(['covered', 'partial', 'missing']).catch('missing'),
  test_files: z.array(z.string()).default([]),
  verification_notes: z.string().default(''),
});

const AcCoverageSummarySchema = z.object({
  total_acs: z.number().default(0),
  covered: z.number().default(0),
  partial: z.number().default(0),
  missing: z.number().default(0),
  coverage_percentage: z.number().default(100),
});

const SecurityFindingSchema = z.object({
  id: z.string().default(''),
  category: z.string().default('unknown'),
  severity: z.enum(['critical', 'high', 'medium', 'low', 'info']).catch('low'),
  file_path: z.string().default(''),
  line_number: z.number().optional(),
  description: z.string().default(''),
  evidence: z.string().default(''),
  remediation: z.string().default(''),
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
  package_name: z.string().default(''),
  current_version: z.string().default(''),
  vulnerability_id: z.string().optional(),
  severity: z.enum(['critical', 'high', 'medium', 'low']).catch('low'),
  description: z.string().default(''),
  fixed_version: z.string().optional(),
  is_transitive: z.boolean().default(false),
  approved_in_tech_catalogue: z.boolean().default(false),
});

const UnapprovedTechSchema = z.object({
  package_name: z.string().default(''),
  reason: z.string().default(''),
  tech_catalogue_status: z.string().default(''), // flexible — agent may use varied status values
}).catch({ package_name: '', reason: '', tech_catalogue_status: '' });

const DependencyAuditSchema = z.object({
  vulnerabilities: z.array(DependencyVulnerabilitySchema).default([]),
  unapproved_technologies: z.array(UnapprovedTechSchema).default([]),
  total_dependencies_checked: z.number().default(0),
});

const ComplianceViolationSchema = z.object({
  resource_or_file: z.string().default(''),
  issue: z.string().default(''),
  remediation: z.string().default(''),
});

const ComplianceCheckSchema = z.object({
  standard_name: z.string().default(''),
  requirement: z.string().default(''),
  status: z.enum(['pass', 'fail', 'not_applicable']).catch('not_applicable'),
  evidence: z.string().default(''),
  violations: z.array(ComplianceViolationSchema).default([]),
});

const ComplianceSummarySchema = z.object({
  total_checks: z.number().default(0),
  passed: z.number().default(0),
  failed: z.number().default(0),
  not_applicable: z.number().default(0),
});

const TestQualitySchema = z.object({
  test_file: z.string().default(''),
  test_type: z.enum(['unit', 'integration', 'e2e', 'security', 'performance']).catch('unit'),
  coverage_assessment: z.enum(['excellent', 'good', 'adequate', 'inadequate']).catch('adequate'),
  stories_covered: z.array(z.string()).default([]),
  strengths: z.array(z.string()).default([]),
  weaknesses: z.array(z.string()).default([]),
  missing_scenarios: z.array(z.string()).default([]),
});

const TestCoverageAnalysisSchema = z.object({
  new_code_covered: z.boolean().default(false),
  test_to_code_ratio: z.string().optional(),
  gaps_identified: z.array(z.string()).default([]),
});

const InfraFindingSchema = z.object({
  resource: z.string().default(''),
  issue: z.string().default(''),
  severity: z.enum(['critical', 'high', 'medium', 'low']).catch('low'),
  remediation: z.string().default(''),
});

const InfraFindingFlexible = z.union([
  InfraFindingSchema,
  z.string().transform((s) => ({ resource: 'unknown', issue: s, severity: 'low' as const, remediation: '' })),
]);

const InfrastructureValidationSchema = z.object({
  category: z.string().default(''),
  status: z.enum(['pass', 'fail', 'warning']).catch('warning'),
  findings: z.array(InfraFindingFlexible).default([]),
});

export const TestOutputSchema = z.object({
  // .catch() provides a safe fallback if the agent uses a slightly different enum value
  overall_status: z.enum(['pass', 'pass_with_warnings', 'fail', 'blocked']).catch('fail'),
  gate_recommendation: z.enum(['proceed', 'human_review_required', 'block']).catch('human_review_required'),

  // AC traceability
  acceptance_criteria_traceability: z.array(
    AcceptanceCriteriaTraceabilitySchema.catch({ story_key: '', ac_id: '', ac_text: { given: '', when: '', then: '' }, coverage_status: 'missing', test_files: [], verification_notes: '' }),
  ).default([]),
  ac_coverage_summary: AcCoverageSummarySchema.default({ total_acs: 0, covered: 0, partial: 0, missing: 0, coverage_percentage: 100 }),

  // Security
  security_analysis: SecurityAnalysisSchema.default({ findings: [], critical_count: 0, high_count: 0, medium_count: 0, low_count: 0 }),

  // Dependencies
  dependency_audit: DependencyAuditSchema.default({ vulnerabilities: [], unapproved_technologies: [], total_dependencies_checked: 0 }),

  // Compliance
  compliance_verification: z.array(
    ComplianceCheckSchema.catch({ standard_name: '', requirement: '', status: 'not_applicable', evidence: '', violations: [] }),
  ).default([]),
  compliance_summary: ComplianceSummarySchema.default({ total_checks: 0, passed: 0, failed: 0, not_applicable: 0 }),

  // Test quality
  test_quality: z.array(
    TestQualitySchema.catch({ test_file: '', test_type: 'unit', coverage_assessment: 'adequate', stories_covered: [], strengths: [], weaknesses: [], missing_scenarios: [] }),
  ).default([]),
  test_coverage_analysis: TestCoverageAnalysisSchema.default({ new_code_covered: false, gaps_identified: [] }),

  // Infrastructure
  infrastructure_validation: z.array(
    InfrastructureValidationSchema.catch({ category: 'unknown', status: 'warning', findings: [] }),
  ).default([]),

  // Summary
  summary: z.string().default(''),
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
    const result = TestOutputSchema.safeParse(output);
    if (result.success) return result.data;
    const issues = result.error.issues.slice(0, 5).map(i => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`TestOutputSchema validation failed (${result.error.issues.length} issue(s)): ${issues}`);
  }

  validateContext(context: RunContext): ValidationResult {
    const missing: string[] = [];
    if (!context.previousResults['development']) {
      missing.push('development phase result');
    }
    if (!context.previousResults['build']) {
      missing.push('build phase result');
    }
    if (!context.previousResults['ci-pipeline']) {
      missing.push('ci-pipeline phase result (7-layer QA coverage required before test analysis)');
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
    const ciResult = context.previousResults['ci-pipeline'];

    const devOutput = devResult?.artifacts?.validatedOutput as Record<string, unknown> | undefined;
    const devValidation = devResult?.artifacts?.developmentValidation as Record<string, unknown> | undefined;
    const buildValidation = buildResult?.artifacts?.buildValidation as Record<string, unknown> | undefined;
    const ciValidation = ciResult?.artifacts?.ciPipelineValidation as Record<string, unknown> | undefined;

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

    // CI Pipeline results
    if (ciValidation) {
      const ciStatus = ciValidation.ciRunStatus ?? 'unknown';
      const layersApplicable = ciValidation.layersApplicable ?? 0;
      const layersCovered = ciValidation.layersCovered ?? 0;
      const layersFailed = ciValidation.layersFailed ?? 0;
      lines.push('', '### CI Pipeline (7-Layer QA)');
      lines.push(`- Status: ${ciStatus}`);
      lines.push(`- Layers: ${layersCovered}/${layersApplicable} applicable covered, ${layersFailed} failed`);
      if (ciValidation.ciRunUrl) {
        lines.push(`- Run: ${ciValidation.ciRunUrl}`);
      }
      if (ciStatus === 'success') {
        lines.push('- **The CI Pipeline fully passed. AC coverage is advisory — focus your analysis on security, compliance, and code quality.**');
      }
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
    const startTime = Date.now();

    // --- Step 0: Run tests and fix failures before QA analysis ---
    const testFixResult = await this.runTestFixLoop(client, context);

    if (!testFixResult.passed) {
      return {
        success: false,
        summary: `Tests failing after ${testFixResult.fixAttempts} fix attempt(s): ${testFixResult.summary}`,
        sessionIds: testFixResult.sessionIds,
        error: 'Tests did not pass — halted after identical failures repeated too many times',
        artifacts: { durationMs: Date.now() - startTime },
      };
    }

    const result = await super.execute(client, context);

    // Save the QA analysis session ID before prepending fix session IDs
    const qaSessionId = result.sessionIds[0];

    // Merge test fix session IDs (ran before QA analysis)
    if (testFixResult.sessionIds.length > 0) {
      result.sessionIds = [...testFixResult.sessionIds, ...result.sessionIds];
    }

    if (!result.success) {
      return result;
    }

    const jiraConfig = context.config.jira;
    if (!jiraConfig) {
      logger.warn('No Jira config — skipping AC traceability validation', this.name);
      return result;
    }

    let output = result.artifacts?.validatedOutput as TestOutput | undefined;
    const sessionId = qaSessionId;
    const jira = new JiraClient(jiraConfig);

    // --- Post-session AC traceability validation ---
    let acValidation = await this.validateAcTraceability(jira, context.ticketId, output);
    this.logAcValidation(acValidation);

    // --- Check for blocking issues ---
    const criticalSecurity = output?.security_analysis.critical_count ?? 0;
    const highSecurity = output?.security_analysis.high_count ?? 0;
    const complianceFailed = output?.compliance_summary.failed ?? 0;

    // --- Continue session if AC gaps found (agent looks harder for tests) ---
    const hasAcGaps = acValidation.missing_acs.length > 0;
    if (hasAcGaps && sessionId) {
      logger.warn(`Found ${acValidation.missing_acs.length} missing AC(s) — asking agent to look harder`, this.name);

      const fixPrompt = this.buildAcFixPrompt(acValidation);
      logger.info('Continuing session to address gaps...', this.name);

      try {
        const { sessionId: continuedId } = await client.continueSession(sessionId, fixPrompt);
        const retrySession = await client.waitForSessionComplete(continuedId);

        if (retrySession.status === 'completed') {
          // Fetch the retry session's updated output
          try {
            const retryMessages = await client.getSessionMessages(continuedId);
            const retryContent = extractLastAssistantContent(retryMessages);
            const retryParsed = tryParseJson(retryContent);
            if (retryParsed !== undefined) {
              const retryResult = TestOutputSchema.safeParse(retryParsed);
              if (retryResult.success) {
                output = retryResult.data;
                logger.info('Updated output from retry session', this.name);
              }
            }
          } catch (fetchErr) {
            logger.warn(`Could not fetch retry session output: ${fetchErr instanceof Error ? fetchErr.message : fetchErr}`, this.name);
          }

          // Re-validate AC coverage with (possibly updated) output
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
    await this.postTestSummary(jira, context.ticketId, output, acValidation, testFixResult.junitReport);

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
    // The CI Pipeline layer (which runs before test) already provides deterministic
    // 7-layer QA proof via CI. The test phase gates only on critical security findings
    // from its deep static analysis. AC coverage is advisory when CI Pipeline passed.

    const ciPipelineResult = context.previousResults['ci-pipeline'];
    const ciPipelinePassed = ciPipelineResult?.success === true &&
      (ciPipelineResult?.artifacts?.ciPipelineValidation as Record<string, unknown>)?.ciRunStatus === 'success';

    if (criticalSecurity > 0) {
      // Critical security always blocks regardless of CI Pipeline
      result.success = false;
      result.summary = `Test phase blocked: ${criticalSecurity} critical security issue(s) found during static analysis`;
      logger.error(`Test phase blocked: ${criticalSecurity} critical security finding(s)`, this.name);
    } else {
      // Build review reasons — advisory when CI Pipeline has already passed
      const reviewReasons: string[] = [];
      if (highSecurity > 0) reviewReasons.push(`${highSecurity} high severity security issue(s)`);
      if (complianceFailed > 0) reviewReasons.push(`${complianceFailed} compliance check(s) failed`);

      // AC coverage gap is only a gate concern if the CI Pipeline layer didn't run or didn't pass
      if (!ciPipelinePassed) {
        const acBlocking = acValidation.total_acs > 0 && acValidation.coverage_percentage < 50;
        if (acBlocking) {
          result.success = false;
          result.summary = `Test phase blocked: AC coverage ${acValidation.coverage_percentage}% is below 50% and CI Pipeline did not confirm quality`;
          logger.error('Test phase blocked: low AC coverage without CI Pipeline confirmation', this.name);
        } else if (acValidation.total_acs > 0 && acValidation.coverage_percentage < 95) {
          reviewReasons.push(`AC coverage ${acValidation.coverage_percentage}% (CI Pipeline not confirmed)`);
        }
      } else if (acValidation.missing_acs.length > 0) {
        // CI passed but still report gaps as advisory
        logger.info(`AC coverage advisory (CI Pipeline passed): ${acValidation.coverage_percentage}% — ${acValidation.missing_acs.length} gap(s) noted`, this.name);
      }

      if (result.success && reviewReasons.length > 0) {
        result.artifacts = { ...result.artifacts, requiresHumanReview: true };
        logger.warn(`Test phase requires human review: ${reviewReasons.join(', ')}`, this.name);
      }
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

      // Match strategy 1: exact story_key + ac_id
      let trace = agentTraceability.find(
        t => t.story_key === ac.story_key && t.ac_id === ac.ac_id,
      );

      // Match strategy 2: story_key + normalised ac_id (strip "AC-" prefix)
      if (!trace) {
        const normalId = ac.ac_id.replace(/^AC-/i, '');
        trace = agentTraceability.find(
          t => t.story_key === ac.story_key &&
               t.ac_id.replace(/^AC-/i, '') === normalId,
        );
      }

      // Match strategy 3: any entry for this story — take the best coverage status
      if (!trace) {
        const storyTraces = agentTraceability.filter(t => t.story_key === ac.story_key);
        trace = storyTraces.find(t => t.coverage_status === 'covered')
          ?? storyTraces.find(t => t.coverage_status === 'partial')
          ?? storyTraces[0];
      }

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
  private buildAcFixPrompt(acValidation: AcTraceabilityValidation): string {
    const lines = [
      `The orchestrator cross-referenced your analysis against Jira and found ${acValidation.missing_acs.length} AC(s) without confirmed test coverage:\n`,
    ];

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

    lines.push(
      '\nPlease search the codebase more thoroughly for tests covering these ACs.',
      'Use grep/glob on describe/it blocks, test file names, and assertion text.',
      'The development agent was instructed to include the Story key in test names (e.g., describe("ID-XXXX: ...")).',
      'If tests genuinely do not exist, set coverage_status to "missing" with a clear note.',
      '\nOutput an updated JSON matching the TestOutputSchema with corrected acceptance_criteria_traceability entries.',
    );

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
    junitReport?: JUnitReport,
  ): Promise<void> {
    if (!output) return;

    const statusLabel = output.overall_status === 'pass' ? 'PASSED' :
      output.overall_status === 'pass_with_warnings' ? 'PASSED WITH WARNINGS' :
      output.overall_status === 'blocked' ? 'BLOCKED' : 'FAILED';
    const statusColor = statusBadgeColor(statusLabel);

    const gateLabel = output.gate_recommendation.toUpperCase().replace(/_/g, ' ');
    const gateColor = output.gate_recommendation === 'proceed' ? 'green' : output.gate_recommendation === 'human_review_required' ? 'yellow' : 'red';

    const blocks: AdfBlockNode[] = [
      adfH2(adfText('[SDLC Orchestrator] Test Phase  '), adfBadge(statusLabel, statusColor)),
      adfP(adfBold('Gate: '), adfBadge(gateLabel, gateColor)),
      adfP(
        adfBold('AC Coverage: '),
        adfText(`${acValidation.coverage_percentage}% (${acValidation.covered_acs.length}/${acValidation.total_acs} covered)`),
      ),
    ];

    // --- JUnit test results table ---
    if (junitReport && junitReport.totalTests > 0) {
      blocks.push(
        adfRule(),
        adfH3(adfText('Test Results')),
        adfP(
          adfBadge(`${junitReport.totalPassed} PASSED`, 'green'),
          adfText('  '),
          ...(junitReport.totalFailures + junitReport.totalErrors > 0
            ? [adfBadge(`${junitReport.totalFailures + junitReport.totalErrors} FAILED`, 'red'), adfText('  ')]
            : []),
          ...(junitReport.totalSkipped > 0
            ? [adfBadge(`${junitReport.totalSkipped} SKIPPED`, 'neutral'), adfText('  ')]
            : []),
          adfText(`of ${junitReport.totalTests} total`),
        ),
      );

      // Suite summary table (up to 20 suites)
      const suitesToShow = junitReport.suites.slice(0, 20);
      if (suitesToShow.length > 0) {
        blocks.push(
          adfTable('default',
            adfTr(
              adfTh(adfBold('Suite')),
              adfTh(adfBold('Passed')),
              adfTh(adfBold('Failed')),
              adfTh(adfBold('Skipped')),
              adfTh(adfBold('Duration')),
            ),
            ...suitesToShow.map(s => adfTr(
              adfTd(adfText(s.name.replace(/^.*[\\/]/, ''))), // basename only
              adfTd(adfText(String(s.tests - s.failures - s.errors - s.skipped))),
              adfTd(s.failures + s.errors > 0
                ? adfBadge(String(s.failures + s.errors), 'red')
                : adfText('0')),
              adfTd(adfText(String(s.skipped))),
              adfTd(adfText(`${s.time.toFixed(2)}s`)),
            )),
          ),
        );
      }

      // Failed test cases table (up to 20)
      const failures = junitReport.suites
        .flatMap(s => s.testCases)
        .filter(tc => tc.status === 'failed' || tc.status === 'error')
        .slice(0, 20);

      if (failures.length > 0) {
        blocks.push(
          adfH3(adfText('Failing Tests')),
          adfTable('wide',
            adfTr(
              adfTh(adfBold('Test')),
              adfTh(adfBold('Failure')),
            ),
            ...failures.map(tc => adfTr(
              adfTd(adfText(tc.name)),
              adfTd(adfText(tc.failureMessage?.split('\n')[0]?.slice(0, 200) ?? '')),
            )),
          ),
        );
      }
    }

    // --- AC traceability ---
    if (acValidation.missing_acs.length > 0) {
      blocks.push(
        adfRule(),
        adfH3(adfText('Missing AC Coverage')),
        adfUl(acValidation.missing_acs.map(ac => [adfText(ac)])),
      );
    }

    // --- Security analysis ---
    const sec = output.security_analysis;
    blocks.push(
      adfRule(),
      adfH3(adfText('Security Analysis')),
      adfP(
        adfBold('Critical: '), adfText(`${sec.critical_count}  `),
        adfBold('High: '), adfText(`${sec.high_count}  `),
        adfBold('Medium: '), adfText(`${sec.medium_count}  `),
        adfBold('Low: '), adfText(`${sec.low_count}`),
      ),
    );
    const critAndHigh = sec.findings.filter(f => f.severity === 'critical' || f.severity === 'high');
    if (critAndHigh.length > 0) {
      blocks.push(
        adfTable('default',
          adfTr(
            adfTh(adfBold('Severity')),
            adfTh(adfBold('Category')),
            adfTh(adfBold('File')),
            adfTh(adfBold('Description')),
          ),
          ...critAndHigh.slice(0, 10).map(f => adfTr(
            adfTd(adfBadge(f.severity.toUpperCase(), f.severity === 'critical' ? 'red' : 'yellow')),
            adfTd(adfText(f.category)),
            adfTd(adfText(f.file_path.replace(/^.*[\\/]/, ''))),
            adfTd(adfText(f.description.slice(0, 100))),
          )),
        ),
      );
    }

    // --- Dependency audit ---
    const dep = output.dependency_audit;
    blocks.push(
      adfRule(),
      adfH3(adfText('Dependency Audit')),
      adfP(
        adfBold(`${dep.total_dependencies_checked} checked`),
        adfText(
          dep.vulnerabilities.length > 0
            ? `  —  ${dep.vulnerabilities.length} vulnerability(ies)${dep.unapproved_technologies.length > 0 ? `, ${dep.unapproved_technologies.length} unapproved` : ''}`
            : '  —  No vulnerabilities found',
        ),
      ),
    );

    // --- Compliance ---
    const comp = output.compliance_summary;
    blocks.push(
      adfRule(),
      adfH3(adfText('Compliance')),
    );
    if (output.compliance_verification.length > 0) {
      blocks.push(
        adfTable('default',
          adfTr(
            adfTh(adfBold('Standard')),
            adfTh(adfBold('Requirement')),
            adfTh(adfBold('Status')),
          ),
          ...output.compliance_verification.slice(0, 15).map(c => adfTr(
            adfTd(adfText(c.standard_name)),
            adfTd(adfText(c.requirement.slice(0, 80))),
            adfTd(adfBadge(
              c.status.toUpperCase().replace(/_/g, ' '),
              c.status === 'pass' ? 'green' : c.status === 'fail' ? 'red' : 'neutral',
            )),
          )),
        ),
        adfP(adfBold(`${comp.passed}/${comp.total_checks} passed`),
          comp.failed > 0 ? adfText(`  —  ${comp.failed} failed`) : adfText(''),
        ),
      );
    } else {
      blocks.push(adfP(adfBold(`${comp.passed}/${comp.total_checks} passed`)));
    }

    if (output.blocking_issues.length > 0) {
      blocks.push(
        adfRule(),
        adfH3(adfText('Blocking Issues')),
        adfUl(output.blocking_issues.map(b => [adfText(b)])),
      );
    }

    if (output.warnings.length > 0) {
      blocks.push(
        adfRule(),
        adfH3(adfText('Warnings')),
        adfUl(output.warnings.map(w => [adfText(w)])),
      );
    }

    if (output.recommendations.length > 0) {
      blocks.push(
        adfRule(),
        adfH3(adfText('Optional Suggestions')),
        adfP(adfText('The following are non-blocking suggestions for future improvement — they are not required for this release.')),
        adfUl(output.recommendations.map(r => [adfText(r)])),
      );
    }

    try {
      await jira.addCommentAdf(epicKey, adfDoc(...blocks));
      logger.info(`Test summary posted to ${epicKey}`, this.name);
    } catch (err) {
      logger.warn(`Failed to post test summary to ${epicKey}: ${err instanceof Error ? err.message : err}`, this.name);
    }
  }

  // ---------------------------------------------------------------------------
  // Test execution and fix loop
  // ---------------------------------------------------------------------------

  /** Determine how to run tests and whether JUnit XML output can be produced. */
  private detectTestConfig(workingDir: string): TestRunConfig | null {
    const junitPath = join(workingDir, 'junit-results.xml');

    const pkgPath = join(workingDir, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as Record<string, unknown>;
        const scripts = pkg.scripts as Record<string, string> | undefined;
        const devDeps = { ...(pkg.devDependencies as Record<string, string> | undefined), ...(pkg.dependencies as Record<string, string> | undefined) };
        const testScript = scripts?.test;

        if (!testScript || testScript === 'echo "Error: no test specified" && exit 1') {
          return null;
        }

        const hasYarn = existsSync(join(workingDir, 'yarn.lock'));

        // Vitest: native JUnit reporter, no extra packages needed
        if ('vitest' in devDeps || testScript.includes('vitest')) {
          return {
            command: hasYarn
              ? `yarn vitest run --reporter=verbose --reporter=junit --outputFile=${junitPath}`
              : `npx vitest run --reporter=verbose --reporter=junit --outputFile=${junitPath}`,
            junitOutputPath: junitPath,
          };
        }

        // Jest with jest-junit installed in target project
        const jestJunitInstalled = existsSync(join(workingDir, 'node_modules', 'jest-junit'));
        if (jestJunitInstalled) {
          return {
            // --watchAll=false --forceExit ensure Jest exits in non-interactive environments
            command: hasYarn ? 'yarn test -- --watchAll=false --forceExit' : 'npm test -- --watchAll=false --forceExit',
            junitOutputPath: junitPath,
            env: { JEST_JUNIT_OUTPUT_FILE: junitPath, JEST_JUNIT_CLASSNAME: '{classname}', JEST_JUNIT_TITLE: '{title}' },
          };
        }

        // Generic Jest or backstage-cli: force non-interactive flags
        return {
          command: hasYarn ? 'yarn test -- --watchAll=false --forceExit' : 'npm test -- --watchAll=false --forceExit',
          junitOutputPath: null,
        };
      } catch { /* ignore */ }
    }

    // Python: pytest has built-in JUnit output
    if (
      existsSync(join(workingDir, 'pytest.ini')) ||
      existsSync(join(workingDir, 'pyproject.toml')) ||
      existsSync(join(workingDir, 'setup.cfg'))
    ) {
      return {
        command: `python -m pytest --junitxml=${junitPath} --tb=short`,
        junitOutputPath: junitPath,
      };
    }

    return null;
  }

  /** Parse a JUnit XML file into a structured report. */
  private parseJUnitXml(xmlPath: string): JUnitReport | undefined {
    try {
      const xmlContent = readFileSync(xmlPath, 'utf-8');
      const parser = new XMLParser({
        ignoreAttributes: false,
        attributeNamePrefix: '@_',
        isArray: (name) => ['testsuite', 'testcase'].includes(name),
      });

      const parsed = parser.parse(xmlContent) as Record<string, unknown>;

      // JUnit XML can have either <testsuites> root or a single <testsuite> root
      const root = (parsed.testsuites ?? parsed) as Record<string, unknown>;
      const rawSuites = root.testsuite as unknown[];
      if (!rawSuites) return undefined;

      const suites: JUnitSuite[] = rawSuites.map((s: unknown) => {
        const suite = s as Record<string, unknown>;
        const rawCases = (suite.testcase ?? []) as unknown[];

        const testCases: JUnitTestCase[] = rawCases.map((tc: unknown) => {
          const c = tc as Record<string, unknown>;
          const attrs = c as Record<string, unknown>;
          const name = String(attrs['@_name'] ?? '');
          const classname = String(attrs['@_classname'] ?? '');
          const time = parseFloat(String(attrs['@_time'] ?? '0')) || 0;

          let status: JUnitTestCase['status'] = 'passed';
          let failureMessage: string | undefined;

          if (c.failure) {
            status = 'failed';
            const f = Array.isArray(c.failure) ? c.failure[0] : c.failure;
            failureMessage = (f as Record<string, unknown>)?.['@_message'] as string
              ?? (f as Record<string, unknown>)?.['#text'] as string
              ?? String(f ?? '');
          } else if (c.error) {
            status = 'error';
            const e = Array.isArray(c.error) ? c.error[0] : c.error;
            failureMessage = (e as Record<string, unknown>)?.['@_message'] as string
              ?? String(e ?? '');
          } else if (c.skipped !== undefined) {
            status = 'skipped';
          }

          return { name, classname, time, status, failureMessage };
        });

        const failures = parseInt(String(suite['@_failures'] ?? '0'), 10) || 0;
        const errors = parseInt(String(suite['@_errors'] ?? '0'), 10) || 0;
        const skipped = parseInt(String(suite['@_skipped'] ?? suite['@_skip'] ?? '0'), 10) || 0;
        const tests = parseInt(String(suite['@_tests'] ?? '0'), 10) || testCases.length;
        const time = parseFloat(String(suite['@_time'] ?? '0')) || 0;

        return {
          name: String(suite['@_name'] ?? 'unnamed'),
          tests,
          failures,
          errors,
          skipped,
          time,
          testCases,
        };
      });

      const totalTests = suites.reduce((n, s) => n + s.tests, 0);
      const totalFailures = suites.reduce((n, s) => n + s.failures, 0);
      const totalErrors = suites.reduce((n, s) => n + s.errors, 0);
      const totalSkipped = suites.reduce((n, s) => n + s.skipped, 0);
      const totalPassed = totalTests - totalFailures - totalErrors - totalSkipped;

      logger.info(`JUnit: ${totalPassed}/${totalTests} passed, ${totalFailures + totalErrors} failed, ${totalSkipped} skipped`, this.name);
      return { totalTests, totalPassed, totalFailures, totalErrors, totalSkipped, suites };
    } catch (err) {
      logger.warn(`Failed to parse JUnit XML: ${err instanceof Error ? err.message : err}`, this.name);
      return undefined;
    }
  }

  private runTests(workingDir: string): { passed: boolean; output: string; junitReport?: JUnitReport } {
    const config = this.detectTestConfig(workingDir);
    if (!config) {
      logger.info('No test command detected — treating as passing', this.name);
      return { passed: true, output: '' };
    }

    // Clean up any previous JUnit output
    if (config.junitOutputPath && existsSync(config.junitOutputPath)) {
      try { unlinkSync(config.junitOutputPath); } catch { /* ignore */ }
    }

    logger.info(`Running: ${config.command}`, this.name);
    const env = { ...process.env, CI: 'true', FORCE_COLOR: '0', NO_COLOR: '1', ...config.env };

    let passed: boolean;
    let output: string;

    try {
      output = execSync(config.command, {
        cwd: workingDir,
        timeout: 3 * 60 * 1000, // 3-minute cap — tests should be fast
        encoding: 'utf-8',
        env,
      }) as string;
      passed = true;
      logger.info('Tests passed', this.name);
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      output = [e.stdout ?? '', e.stderr ?? ''].filter(Boolean).join('\n') || (e.message ?? 'Test execution failed');
      passed = false;
      logger.warn('Tests failed', this.name);
    }

    // Parse JUnit XML if produced
    const junitReport = config.junitOutputPath && existsSync(config.junitOutputPath)
      ? this.parseJUnitXml(config.junitOutputPath)
      : undefined;

    return { passed, output, junitReport };
  }

  /** Extract a stable fingerprint from test results to detect identical failure runs. */
  private getTestFailureFingerprint(output: string, junitReport?: JUnitReport): string {
    // Prefer structured JUnit data — test case names are stable across runs
    if (junitReport) {
      return junitReport.suites
        .flatMap(s => s.testCases)
        .filter(tc => tc.status === 'failed' || tc.status === 'error')
        .map(tc => `${tc.classname}::${tc.name}`)
        .sort()
        .join('\n');
    }

    // Fallback: parse common failure markers from text output
    const failLines: string[] = [];
    for (const line of output.split('\n')) {
      const t = line.trim();
      if (
        t.startsWith('● ') ||
        t.startsWith('FAILED ') ||
        (t.startsWith('FAIL ') && !t.includes('Tests:')) ||
        /^\d+ (test|spec)s? failed/.test(t)
      ) {
        failLines.push(t);
      }
    }
    return failLines.sort().join('\n');
  }

  /**
   * Run tests → fix loop → re-run.
   * Halts when all tests pass or the same failures appear MAX_IDENTICAL_TEST_FAILURES times in a row.
   */
  private async runTestFixLoop(
    client: OrchestratorClient,
    context: RunContext,
  ): Promise<{ passed: boolean; fixAttempts: number; sessionIds: string[]; summary: string; junitReport?: JUnitReport }> {
    // If CI already confirmed all checks passed in the build phase, skip local test execution.
    // CI is the source of truth — running tests again locally adds time without value.
    const buildValidation = context.previousResults['build']?.artifacts?.buildValidation as Record<string, unknown> | undefined;
    const ciRanAndPassed = buildValidation && (buildValidation.ghChecksTotal as number) > 0 && (buildValidation.ghChecksFailed as number) === 0;

    if (ciRanAndPassed) {
      logger.info('CI already confirmed all checks passing — skipping local test execution', this.name);
      return { passed: true, fixAttempts: 0, sessionIds: [], summary: 'Skipped: CI already passing' };
    }

    // Detect if a test command even exists
    const config = this.detectTestConfig(context.workingDir);
    if (!config) {
      logger.info('No test command detected — skipping local test execution', this.name);
      return { passed: true, fixAttempts: 0, sessionIds: [], summary: 'No tests to run' };
    }

    let { passed, output, junitReport } = this.runTests(context.workingDir);

    if (passed) {
      logger.info('Tests passing on first run', this.name);
      return { passed: true, fixAttempts: 0, sessionIds: [], summary: 'All tests passing', junitReport };
    }

    let fixAttempts = 0;
    let consecutiveIdenticalFailures = 0;
    const sessionIds: string[] = [];

    while (!passed) {
      // Hard cap — prevent unbounded loops regardless of progress
      if (fixAttempts >= MAX_TOTAL_FIX_ATTEMPTS) {
        logger.warn(`Reached hard cap of ${MAX_TOTAL_FIX_ATTEMPTS} fix attempts — halting`, this.name);
        break;
      }

      fixAttempts++;
      const fingerprintBefore = this.getTestFailureFingerprint(output, junitReport);

      logger.info(
        `Test fix attempt ${fixAttempts}/${MAX_TOTAL_FIX_ATTEMPTS} — ${consecutiveIdenticalFailures}/${MAX_IDENTICAL_TEST_FAILURES} identical runs`,
        this.name,
      );

      const fixResult = await this.launchTestFixSession(client, context, output, junitReport);
      if (fixResult.sessionId) sessionIds.push(fixResult.sessionId);

      logger.info('Re-running tests after fix...', this.name);
      ({ passed, output, junitReport } = this.runTests(context.workingDir));

      if (passed) {
        logger.info('All tests now passing!', this.name);
        break;
      }

      const fingerprintAfter = this.getTestFailureFingerprint(output, junitReport);

      if (fingerprintAfter === fingerprintBefore) {
        consecutiveIdenticalFailures++;
        logger.warn(
          `Fix attempt ${fixAttempts}: same failures persisted (${consecutiveIdenticalFailures}/${MAX_IDENTICAL_TEST_FAILURES})`,
          this.name,
        );
        if (consecutiveIdenticalFailures >= MAX_IDENTICAL_TEST_FAILURES) {
          logger.warn('Same test failures repeated — halting test fix loop', this.name);
          break;
        }
      } else {
        consecutiveIdenticalFailures = 0;
        logger.info('Fix made progress — resetting stuck counter', this.name);
      }
    }

    const summary = passed
      ? `Tests passing after ${fixAttempts} fix attempt(s)`
      : `Tests still failing after ${fixAttempts} attempt(s) — halted`;

    return { passed, fixAttempts, sessionIds, summary, junitReport };
  }

  /**
   * Launch a code-fix agent session to address failing tests.
   * Uses the build system prompt so the agent can write/edit files.
   */
  private async launchTestFixSession(
    client: OrchestratorClient,
    context: RunContext,
    testOutput: string,
    junitReport?: JUnitReport,
  ): Promise<{ success: boolean; sessionId?: string }> {
    const lines: string[] = [
      'Tests are failing. Fix the failures so all tests pass.',
      '',
    ];

    // If we have structured JUnit data, list failing tests explicitly
    if (junitReport) {
      const failures = junitReport.suites
        .flatMap(s => s.testCases)
        .filter(tc => tc.status === 'failed' || tc.status === 'error');

      lines.push(`## Failing Tests (${failures.length} of ${junitReport.totalTests} total)`, '');
      for (const tc of failures.slice(0, 30)) {
        lines.push(`- **${tc.classname} › ${tc.name}**`);
        if (tc.failureMessage) {
          lines.push(`  ${tc.failureMessage.split('\n')[0].slice(0, 200)}`);
        }
      }
      lines.push('');
    }

    // Always include raw output for context (truncated to last 6000 chars)
    const truncated = testOutput.length > 6000 ? testOutput.slice(-6000) : testOutput;
    lines.push('## Full Test Output', '```', truncated, '```', '');

    lines.push(
      '- Analyze the failures and fix the root cause in the source code or test code',
      '- Do NOT skip, disable, or comment out failing tests',
      '- Do NOT change assertions to accept incorrect behavior — fix the code under test',
      '- After fixing, commit and push your changes to the current branch',
    );

    const fixQuery = lines.join('\n');

    // Temporarily override layer methods so the base execute() uses the build/fix config
    const orig = {
      getSystemPrompt: this.getSystemPrompt.bind(this),
      getAllowedTools: this.getAllowedTools.bind(this),
      getDisallowedTools: this.getDisallowedTools.bind(this),
      buildQuery: this.buildQuery.bind(this),
    };

    // Override requiresStructuredOutput (it's a getter on the prototype)
    Object.defineProperty(this, 'requiresStructuredOutput', { get: () => false, configurable: true });

    this.getSystemPrompt = (_ctx: RunContext) => SYSTEM_PROMPTS.build;
    this.getAllowedTools = () => ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit', 'TodoWrite'];
    this.getDisallowedTools = () => [];
    this.buildQuery = () => fixQuery;

    try {
      const result = await Layer.prototype.execute.call(this, client, context) as LayerResult;
      return { success: result.success, sessionId: result.sessionIds[0] };
    } catch (err) {
      logger.warn(`Test fix session error: ${err instanceof Error ? err.message : err}`, this.name);
      return { success: false };
    } finally {
      // Restore all overrides
      this.getSystemPrompt = orig.getSystemPrompt;
      this.getAllowedTools = orig.getAllowedTools;
      this.getDisallowedTools = orig.getDisallowedTools;
      this.buildQuery = orig.buildQuery;
      delete (this as unknown as Record<string, unknown>).requiresStructuredOutput;
    }
  }
}
