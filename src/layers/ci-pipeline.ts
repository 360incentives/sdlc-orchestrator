import { z } from 'zod';
import { Layer } from './base.js';
import { SYSTEM_PROMPTS } from '../prompts/system-prompts.js';
import { JiraClient } from '../jira-client.js';
import {
  adfDoc, adfH2, adfH3, adfP, adfUl, adfText, adfBold, adfBadge,
  adfRule, adfTable, adfTr, adfTh, adfTd, statusBadgeColor,
} from '../jira-adf.js';
import type { AdfBlockNode } from '../jira-adf.js';
import { logger } from '../logger.js';
import type { Step, RunContext, LayerName, LayerResult, ValidationResult } from '../types.js';

// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------

const CiLayerResultSchema = z.object({
  layer_number: z.number().default(0),
  layer_name: z.string().default(''),
  status: z.enum(['covered', 'failed', 'not_applicable', 'already_covered', 'pending']).catch('pending'),
  tools: z.array(z.string()).default([]),
  job_name: z.string().nullable().default(null),
  applicable: z.boolean().default(true),
  already_covered_by_existing_ci: z.boolean().default(false),
  existing_tests_found: z.boolean().default(false),
  notes: z.string().default(''),
});

const CiJobResultSchema = z.object({
  name: z.string().default(''),
  conclusion: z.enum(['success', 'failure', 'cancelled', 'skipped', 'neutral', 'timed_out']).catch('skipped'),
});

const CiRunSchema = z.object({
  url: z.string().default(''),
  run_id: z.string().default(''),
  status: z.enum(['success', 'failure', 'cancelled', 'pending', 'timed_out', 'unknown']).catch('unknown'),
  jobs: z.array(CiJobResultSchema.catch({ name: '', conclusion: 'skipped' })).default([]),
});

export const CiPipelineOutputSchema = z.object({
  pipeline_file: z.string().default('.github/workflows/qa-pipeline.yml'),
  coverage_doc: z.string().default('QA_COVERAGE.md'),
  pipeline_commit: z.string().default(''),
  layers: z.array(
    CiLayerResultSchema.catch({ layer_number: 0, layer_name: '', status: 'pending', tools: [], job_name: null, applicable: true, already_covered_by_existing_ci: false, existing_tests_found: false, notes: '' }),
  ).default([]),
  ci_run: CiRunSchema.default({ url: '', run_id: '', status: 'unknown', jobs: [] }),
  layers_applicable: z.number().default(0),
  layers_covered: z.number().default(0),
  layers_failed: z.number().default(0),
  summary: z.string().default(''),
  gate_recommendation: z.enum(['proceed', 'human_review_required', 'block']).catch('human_review_required'),
  blocking_issues: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
});

export type CiPipelineOutput = z.infer<typeof CiPipelineOutputSchema>;

// ---------------------------------------------------------------------------
// Layer
// ---------------------------------------------------------------------------

const LAYER_DESCRIPTIONS = [
  { number: 1, name: 'Unit Testing' },
  { number: 2, name: 'Integration Testing' },
  { number: 3, name: 'System Testing' },
  { number: 4, name: 'Functional Testing' },
  { number: 5, name: 'End-to-End (E2E) Testing' },
  { number: 6, name: 'Performance Testing' },
  { number: 7, name: 'Security Testing' },
];

export class CiPipelineLayer extends Layer {
  readonly name: LayerName = 'ci-pipeline';
  readonly displayName = 'CI Pipeline Builder';

  get requiresStructuredOutput(): boolean {
    return true;
  }

  readonly steps: Step[] = [
    { name: 'project-analysis', description: 'Analyze project language, framework, existing tests, and CI' },
    { name: 'layer-assessment', description: 'Determine which of the 7 QA layers apply and what tools to use' },
    { name: 'pipeline-generation', description: 'Generate .github/workflows/qa-pipeline.yml' },
    { name: 'coverage-doc', description: 'Generate QA_COVERAGE.md documenting layer coverage' },
    { name: 'commit-and-push', description: 'Commit pipeline files and push to feature branch' },
    { name: 'wait-for-ci', description: 'Wait for CI pipeline to complete and capture results' },
    { name: 'gate-decision', description: 'Determine pass/fail based on CI results' },
  ];

  getSystemPrompt(_context: RunContext): string {
    return SYSTEM_PROMPTS.ciPipeline;
  }

  needsConfluence(): boolean {
    return true;
  }

  getAllowedTools(): string[] {
    return ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit', 'TodoWrite'];
  }

  getDisallowedTools(): string[] {
    return [];
  }

  validateOutput(output: unknown): CiPipelineOutput {
    const result = CiPipelineOutputSchema.safeParse(output);
    if (result.success) return result.data;
    const issues = result.error.issues.slice(0, 5).map(i => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`CiPipelineOutputSchema validation failed (${result.error.issues.length} issue(s)): ${issues}`);
  }

  validateContext(context: RunContext): ValidationResult {
    const missing: string[] = [];
    if (!context.previousResults['build']) {
      missing.push('build phase result (need PR URL and branch)');
    }
    return { ok: missing.length === 0, missing };
  }

  buildQuery(context: RunContext): string {
    const baseQuery = super.buildQuery(context);

    const buildResult = context.previousResults['build'];
    const buildValidation = buildResult?.artifacts?.buildValidation as Record<string, unknown> | undefined;

    const devResult = context.previousResults['development'];
    const devOutput = devResult?.artifacts?.validatedOutput as Record<string, unknown> | undefined;

    const lines = [baseQuery, '', '---', '', '## Context from Previous Phases'];

    if (buildValidation) {
      lines.push('', '### Build Phase');
      lines.push(`- Branch: ${buildValidation.branch ?? 'unknown'}`);
      lines.push(`- PR URL: ${buildValidation.prUrl ?? 'unknown'}`);
      lines.push(`- Repo: ${buildValidation.repoName ?? 'unknown'}`);
    }

    if (devOutput) {
      const storiesImpl = devOutput.stories_implemented as Array<{ key: string; summary: string }> | undefined;
      if (storiesImpl?.length) {
        lines.push('', '### Stories Implemented');
        for (const s of storiesImpl) {
          lines.push(`- ${s.key}: ${s.summary}`);
        }
      }
    }

    return lines.join('\n');
  }

  async execute(client: import('../client.js').OrchestratorClient, context: RunContext): Promise<LayerResult> {
    const result = await super.execute(client, context);

    if (!result.success) {
      return result;
    }

    const output = result.artifacts?.validatedOutput as CiPipelineOutput | undefined;

    // Post CI pipeline summary to Jira
    const jiraConfig = context.config.jira;
    if (jiraConfig && output) {
      const jira = new JiraClient(jiraConfig);
      await this.postCiPipelineSummary(jira, context.ticketId, output);
    }

    // Enhance artifacts
    result.artifacts = {
      ...result.artifacts,
      ciPipelineValidation: {
        pipelineFile: output?.pipeline_file,
        coverageDoc: output?.coverage_doc,
        ciRunUrl: output?.ci_run.url,
        ciRunStatus: output?.ci_run.status,
        layersApplicable: output?.layers_applicable ?? 0,
        layersCovered: output?.layers_covered ?? 0,
        layersFailed: output?.layers_failed ?? 0,
        gateRecommendation: output?.gate_recommendation ?? 'unknown',
      },
    };

    // --- Gate enforcement (orchestrator owns the decision) ---
    const ciStatus = output?.ci_run.status ?? 'unknown';
    const layersFailed = output?.layers_failed ?? 0;
    const layersApplicable = output?.layers_applicable ?? 0;
    const securityLayer = output?.layers?.find(l => l.layer_number === 7);
    const securityFailed = securityLayer?.status === 'failed';

    if (ciStatus === 'failure' || ciStatus === 'cancelled' || ciStatus === 'timed_out') {
      // Any CI run that didn't succeed blocks the gate — a single failing layer
      // (e.g. TypeScript compile error) means the code is broken and must be fixed.
      result.success = false;
      if (securityFailed) {
        result.summary = `CI Pipeline blocked: Layer 7 (Security) failed — security issues must be resolved before proceeding`;
        logger.error('CI Pipeline blocked: security layer failed', this.name);
      } else {
        result.summary = `CI Pipeline blocked: ${layersFailed}/${layersApplicable} applicable layer(s) failed — fix failures and re-run`;
        logger.error(`CI Pipeline blocked: CI run status "${ciStatus}", ${layersFailed} layer(s) failed`, this.name);
      }
    } else if (ciStatus === 'pending' || ciStatus === 'unknown') {
      // Pipeline hasn't completed — human review
      result.artifacts = { ...result.artifacts, requiresHumanReview: true };
      logger.warn(`CI Pipeline status is "${ciStatus}" — human review required`, this.name);
    } else if (ciStatus === 'success') {
      logger.info(`CI Pipeline passed: ${output?.layers_covered ?? 0}/${layersApplicable} applicable layers covered`, this.name);
    }

    return result;
  }

  private async postCiPipelineSummary(
    jira: JiraClient,
    epicKey: string,
    output: CiPipelineOutput,
  ): Promise<void> {
    const ciStatus = output.ci_run.status;
    const statusLabel = ciStatus === 'success' ? 'PASSED' : ciStatus === 'failure' ? 'FAILED' : ciStatus.toUpperCase();
    const statusColor = statusBadgeColor(statusLabel);

    const blocks: AdfBlockNode[] = [
      adfH2(adfText('[SDLC Orchestrator] CI Pipeline — 7-Layer QA Coverage  '), adfBadge(statusLabel, statusColor)),
    ];

    if (output.ci_run.url) {
      blocks.push(adfP(adfBold('Pipeline Run: '), adfText(output.ci_run.url)));
    }

    blocks.push(
      adfP(
        adfBold('Layers Applicable: '), adfText(`${output.layers_applicable}  `),
        adfBold('Covered: '), adfText(`${output.layers_covered}  `),
        adfBold('Failed: '), adfText(`${output.layers_failed}`),
      ),
    );

    // Layer coverage table
    if (output.layers.length > 0) {
      blocks.push(
        adfRule(),
        adfH3(adfText('Layer Coverage')),
        adfTable('default',
          adfTr(
            adfTh(adfBold('#')),
            adfTh(adfBold('Layer')),
            adfTh(adfBold('Status')),
            adfTh(adfBold('Tools')),
            adfTh(adfBold('Notes')),
          ),
          ...LAYER_DESCRIPTIONS.map(desc => {
            const layer = output.layers.find(l => l.layer_number === desc.number);
            const status = layer?.status ?? 'pending';
            const applicable = layer?.applicable ?? true;

            const statusEmoji = status === 'covered' || status === 'already_covered' ? '✅'
              : !applicable || status === 'not_applicable' ? '⚪'
              : status === 'failed' ? '❌'
              : '⏳';

            const badgeColor = status === 'covered' || status === 'already_covered' ? 'green'
              : !applicable || status === 'not_applicable' ? 'neutral'
              : status === 'failed' ? 'red'
              : 'neutral';

            const badgeText = status === 'covered' ? 'COVERED'
              : status === 'already_covered' ? 'COVERED (existing CI)'
              : status === 'not_applicable' ? 'N/A'
              : status === 'failed' ? 'FAILED'
              : 'PENDING';

            return adfTr(
              adfTd(adfText(String(desc.number))),
              adfTd(adfText(`${statusEmoji} ${desc.name}`)),
              adfTd(adfBadge(badgeText, badgeColor)),
              adfTd(adfText(layer?.tools.join(', ') ?? '—')),
              adfTd(adfText((layer?.notes ?? '').slice(0, 80))),
            );
          }),
        ),
      );
    }

    // Failed layers detail
    const failedLayers = output.layers.filter(l => l.status === 'failed');
    if (failedLayers.length > 0) {
      blocks.push(
        adfRule(),
        adfH3(adfText('Failed Layers')),
        adfUl(failedLayers.map(l => [
          adfBadge('FAILED', 'red'),
          adfText(`  Layer ${l.layer_number} — ${l.layer_name}: ${l.notes}`),
        ])),
      );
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

    blocks.push(
      adfRule(),
      adfP(adfBold('Summary: '), adfText(output.summary)),
    );

    try {
      await jira.addCommentAdf(epicKey, adfDoc(...blocks));
      logger.info(`CI pipeline summary posted to ${epicKey}`, this.name);
    } catch (err) {
      logger.warn(`Failed to post CI pipeline summary: ${err instanceof Error ? err.message : err}`, this.name);
    }
  }
}
