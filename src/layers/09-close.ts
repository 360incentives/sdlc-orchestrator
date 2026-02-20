import { z } from 'zod';
import { Layer } from './base.js';
import { SYSTEM_PROMPTS } from '../prompts/system-prompts.js';
import { OrchestratorClient } from '../client.js';
import { JiraClient } from '../jira-client.js';
import { adfDoc, adfH2, adfH3, adfP, adfUl, adfText, adfBold, adfLink, adfBadge, adfRule, statusBadgeColor } from '../jira-adf.js';
import type { AdfBlockNode } from '../jira-adf.js';
import { ConfluenceClient } from '../confluence-client.js';
import type { ParsedAcceptanceCriterion } from '../jira-client.js';
import type { DesignDocValidation } from '../confluence-client.js';
import { logger } from '../logger.js';
import type { Step, RunContext, LayerName, LayerResult, ValidationResult } from '../types.js';

// --- Zod Schemas ---

const AcDeliveryStatusSchema = z.object({
  story_key: z.string(),
  ac_id: z.string(),
  status: z.enum(['met', 'not_met', 'deferred']),
  notes: z.string(),
});

const AcDeliverySummarySchema = z.object({
  total: z.number(),
  met: z.number(),
  not_met: z.number(),
  deferred: z.number(),
});

const DecisionSchema = z.object({
  title: z.string(),
  rationale: z.string(),
  alternatives_considered: z.array(z.string()).default([]),
  confluence_url: z.string().nullable().optional(),
});

const WorkaroundSchema = z.object({
  description: z.string(),
  reason: z.string(),
  technical_debt: z.boolean(),
});

const DocStatusSchema = z.object({
  doc_type: z.string(),
  exists: z.boolean(),
  current: z.boolean(),
  notes: z.string(),
});

const FollowUpTicketSchema = z.object({
  summary: z.string(),
  type: z.enum(['issue', 'tech_debt', 'improvement']),
  priority: z.enum(['high', 'medium', 'low']),
  reason: z.string(),
});

export const CloseOutputSchema = z.object({
  overall_status: z.enum(['success', 'partial', 'incomplete']),

  delivery_review: z.object({
    acceptance_criteria: z.array(AcDeliveryStatusSchema).default([]),
    ac_summary: AcDeliverySummarySchema.default({ total: 0, met: 0, not_met: 0, deferred: 0 }),
    scope_changes: z.array(z.string()).default([]),
  }),

  knowledge_transfer: z.object({
    decisions: z.array(DecisionSchema).default([]),
    workarounds: z.array(WorkaroundSchema).default([]),
    operational_notes: z.array(z.string()).default([]),
  }),

  documentation_review: z.object({
    documentation_status: z.array(DocStatusSchema).default([]),
    missing_documentation: z.array(z.string()).default([]),
    stale_documentation: z.array(z.string()).default([]),
  }),

  follow_up_items: z.object({
    tickets_to_create: z.array(FollowUpTicketSchema).default([]),
    tech_debt_items: z.array(z.string()).default([]),
    improvement_suggestions: z.array(z.string()).default([]),
  }),

  lessons_learned: z.object({
    what_went_well: z.array(z.string()).default([]),
    what_could_improve: z.array(z.string()).default([]),
    process_recommendations: z.array(z.string()).default([]),
  }),

  summary: z.string(),
});

export type CloseOutput = z.infer<typeof CloseOutputSchema>;

// --- AC Delivery Validation ---

interface AcDeliveryValidation {
  total_acs: number;
  met_acs: string[];
  not_met_acs: string[];
  deferred_acs: string[];
  untracked_acs: string[];
  delivery_percentage: number;
  jira_acs: ParsedAcceptanceCriterion[];
}

// --- Confluence Doc Validation ---

interface DocValidation {
  addFound: boolean;
  addUrl?: string;
  adrFound: boolean;
  adrUrl?: string;
  issues: string[];
}

// --- Layer ---

export class CloseLayer extends Layer {
  readonly name: LayerName = 'close';
  readonly displayName = 'Close';

  get requiresStructuredOutput(): boolean {
    return true;
  }

  readonly steps: Step[] = [
    { name: 'context-gathering', description: 'Read ACs from Jira, ADDs/ADRs from Confluence' },
    { name: 'delivery-review', description: 'Compare delivery against acceptance criteria' },
    { name: 'knowledge-transfer', description: 'Document decisions, workarounds, operational notes' },
    { name: 'documentation-review', description: 'Verify all docs are current and complete' },
    { name: 'follow-up-items', description: 'Identify tickets and tech debt' },
    { name: 'lessons-learned', description: 'Capture what went well / could improve' },
  ];

  getSystemPrompt(_context: RunContext): string {
    return SYSTEM_PROMPTS.close;
  }

  needsConfluence(): boolean {
    return true;
  }

  getAllowedTools(): string[] {
    return ['Read', 'Glob', 'Grep', 'TodoWrite'];
  }

  getDisallowedTools(): string[] {
    return ['Bash', 'Write', 'Edit', 'NotebookEdit'];
  }

  validateOutput(output: unknown): CloseOutput {
    return CloseOutputSchema.parse(output);
  }

  validateContext(context: RunContext): ValidationResult {
    const missing: string[] = [];
    if (!context.previousResults['release']) {
      missing.push('release phase result');
    }
    return { ok: missing.length === 0, missing };
  }

  /**
   * Build query with rich context from all prior phases.
   */
  buildQuery(context: RunContext): string {
    const baseQuery = super.buildQuery(context);

    const lines = [baseQuery, '', '---', '', '## Context from Previous Phases'];

    // Development phase
    const devResult = context.previousResults['development'];
    const devOutput = devResult?.artifacts?.validatedOutput as Record<string, unknown> | undefined;
    if (devOutput) {
      lines.push('', '### Development Phase');

      const stories = devOutput.stories_implemented as Array<{ key: string; summary: string; status: string }> | undefined;
      if (stories && stories.length > 0) {
        lines.push(`- Stories implemented: ${stories.length}`);
        for (const s of stories) {
          lines.push(`  - ${s.key}: ${s.summary} (${s.status})`);
        }
      }

      const filesChanged = devOutput.files_changed as Array<{ path: string; action: string; description: string }> | undefined;
      if (filesChanged && filesChanged.length > 0) {
        lines.push(`- Files changed: ${filesChanged.length}`);
        for (const f of filesChanged.slice(0, 20)) {
          lines.push(`  - ${f.path} (${f.action}): ${f.description}`);
        }
        if (filesChanged.length > 20) {
          lines.push(`  - ... and ${filesChanged.length - 20} more`);
        }
      }

      const deviations = devOutput.deviations_from_design as Array<{ add_section: string; deviation: string; reason: string }> | undefined;
      if (deviations && deviations.length > 0) {
        lines.push(`- Deviations from ADD: ${deviations.length}`);
        for (const d of deviations) {
          lines.push(`  - ${d.add_section}: ${d.deviation} (reason: ${d.reason})`);
        }
      }
    }

    // Test phase
    const testResult = context.previousResults['test'];
    const testValidation = testResult?.artifacts?.testValidation as Record<string, unknown> | undefined;
    if (testValidation) {
      lines.push('', '### Test Phase');
      lines.push(`- Gate recommendation: ${testValidation.gateRecommendation}`);
      lines.push(`- AC coverage: ${testValidation.acCoveragePercent}% (${testValidation.acCovered}/${testValidation.acTotal})`);
      lines.push(`- Security: ${testValidation.securityCritical} critical, ${testValidation.securityHigh} high`);
      lines.push(`- Compliance: ${testValidation.compliancePassed} passed, ${testValidation.complianceFailed} failed`);

      const blockingIssues = testValidation.blockingIssues as string[] | undefined;
      if (blockingIssues && blockingIssues.length > 0) {
        lines.push('- Blocking issues:');
        for (const issue of blockingIssues) {
          lines.push(`  - ${issue}`);
        }
      }
    }

    // Build phase
    const buildValidation = context.previousResults['build']?.artifacts?.buildValidation as Record<string, unknown> | undefined;
    if (buildValidation) {
      lines.push('', '### Build Phase');
      lines.push(`- CI checks: ${buildValidation.ghChecksPassed}/${buildValidation.ghChecksTotal} passed`);
      if ((buildValidation.fixAttempts as number) > 0) {
        lines.push(`- Fix attempts: ${buildValidation.fixAttempts}`);
      }
    }

    // Deploy phase
    const deployValidation = context.previousResults['deploy']?.artifacts?.deployValidation as Record<string, unknown> | undefined;
    if (deployValidation) {
      lines.push('', '### Deploy Phase');
      lines.push(`- Highest environment: ${deployValidation.highestEnvDeployed}`);
      lines.push(`- Workspaces: ${deployValidation.workspacesApplied}/${deployValidation.workspacesTotal} applied`);
      lines.push(`- Status: ${deployValidation.overallStatus}`);
    }

    // Release phase
    const releaseValidation = context.previousResults['release']?.artifacts?.releaseValidation as Record<string, unknown> | undefined;
    if (releaseValidation) {
      lines.push('', '### Release Phase');
      lines.push(`- Version: ${releaseValidation.version} (${releaseValidation.versionBump} bump)`);
      lines.push(`- Git tag: ${releaseValidation.tagCreated ? 'Created' : 'Failed'}`);
      lines.push(`- GitHub release: ${releaseValidation.releaseCreated ? 'Created' : 'N/A'}`);
      if (releaseValidation.releaseUrl) {
        lines.push(`- Release URL: ${releaseValidation.releaseUrl}`);
      }
      if (releaseValidation.flagKey) {
        lines.push(`- Feature flag: ${releaseValidation.flagKey} (${releaseValidation.currentRolloutStage})`);
      }
    }

    return lines.join('\n');
  }

  /**
   * Execute close phase:
   * 1. Launch agent session for deep analysis
   * 2. Post-session: validate AC delivery via Jira API
   * 3. Post-session: verify Confluence docs exist
   * 4. Transition Jira issue to Done
   * 5. Post comprehensive closure summary to Jira
   */
  async execute(client: OrchestratorClient, context: RunContext): Promise<LayerResult> {
    const result = await super.execute(client, context);

    if (!result.success) {
      return result;
    }

    const output = result.artifacts?.validatedOutput as CloseOutput | undefined;
    const jiraConfig = context.config.jira;
    const confluenceConfig = context.config.confluence;

    // --- Post-session: AC delivery validation ---
    let acValidation: AcDeliveryValidation | undefined;
    if (jiraConfig) {
      const jira = new JiraClient(jiraConfig);
      acValidation = await this.validateAcDelivery(jira, context.ticketId, output);
      this.logAcDelivery(acValidation);
    } else {
      logger.warn('No Jira config — skipping AC delivery validation', this.name);
    }

    // --- Post-session: Confluence doc verification ---
    let docValidation: DocValidation | undefined;
    if (confluenceConfig) {
      const confluence = new ConfluenceClient(confluenceConfig);
      docValidation = await this.verifyConfluenceDocs(confluence, context.ticketId);
      this.logDocValidation(docValidation);
    } else {
      logger.warn('No Confluence config — skipping documentation verification', this.name);
    }

    // Note: Jira transition to "Done" is handled by the orchestrator after execute() returns.

    // --- Post closure summary to Jira ---
    let summaryPosted = false;
    if (jiraConfig) {
      const jira = new JiraClient(jiraConfig);
      summaryPosted = await this.postClosureSummary(
        jira,
        context.ticketId,
        output,
        acValidation,
        docValidation,
      );
    }

    // --- Enhance artifacts ---
    result.artifacts = {
      ...result.artifacts,
      closeValidation: {
        acDeliveryPercent: acValidation?.delivery_percentage ?? 0,
        acTotal: acValidation?.total_acs ?? 0,
        acMet: acValidation?.met_acs.length ?? 0,
        acNotMet: acValidation?.not_met_acs.length ?? 0,
        acDeferred: acValidation?.deferred_acs.length ?? 0,
        acUntracked: acValidation?.untracked_acs.length ?? 0,
        addFound: docValidation?.addFound ?? false,
        adrFound: docValidation?.adrFound ?? false,
        issueTransitioned: true, // Orchestrator handles the Done transition
        closureSummaryPosted: summaryPosted,
        followUpTickets: output?.follow_up_items.tickets_to_create.length ?? 0,
        techDebtItems: output?.follow_up_items.tech_debt_items.length ?? 0,
        decisionsDocumented: output?.knowledge_transfer.decisions.length ?? 0,
        workaroundsNoted: output?.knowledge_transfer.workarounds.length ?? 0,
      },
    };

    return result;
  }

  // --- AC Delivery Validation ---

  private async validateAcDelivery(
    jira: JiraClient,
    epicKey: string,
    output: CloseOutput | undefined,
  ): Promise<AcDeliveryValidation> {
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
        met_acs: [],
        not_met_acs: [],
        deferred_acs: [],
        untracked_acs: [],
        delivery_percentage: 100,
        jira_acs: [],
      };
    }

    const agentAcs = output?.delivery_review.acceptance_criteria ?? [];

    const met: string[] = [];
    const notMet: string[] = [];
    const deferred: string[] = [];
    const untracked: string[] = [];

    for (const ac of jiraAcs) {
      const acKey = `${ac.story_key}/${ac.ac_id}`;
      const agentAc = agentAcs.find(
        a => a.story_key === ac.story_key && a.ac_id === ac.ac_id,
      );

      if (!agentAc) {
        untracked.push(acKey);
      } else if (agentAc.status === 'met') {
        met.push(acKey);
      } else if (agentAc.status === 'deferred') {
        deferred.push(acKey);
      } else {
        notMet.push(acKey);
      }
    }

    const total = jiraAcs.length;
    const deliveryPercent = total > 0 ? Math.round((met.length / total) * 100) : 100;

    return {
      total_acs: total,
      met_acs: met,
      not_met_acs: notMet,
      deferred_acs: deferred,
      untracked_acs: untracked,
      delivery_percentage: deliveryPercent,
      jira_acs: jiraAcs,
    };
  }

  private logAcDelivery(v: AcDeliveryValidation): void {
    logger.info(
      `AC delivery: ${v.met_acs.length}/${v.total_acs} met, ` +
      `${v.not_met_acs.length} not met, ${v.deferred_acs.length} deferred, ` +
      `${v.untracked_acs.length} untracked (${v.delivery_percentage}%)`,
      this.name,
    );

    if (v.not_met_acs.length > 0) {
      for (const ac of v.not_met_acs) {
        logger.warn(`  Not met: ${ac}`, this.name);
      }
    }
    if (v.untracked_acs.length > 0) {
      for (const ac of v.untracked_acs) {
        logger.warn(`  Untracked: ${ac}`, this.name);
      }
    }
  }

  // --- Confluence Doc Verification ---

  private async verifyConfluenceDocs(
    confluence: ConfluenceClient,
    ticketId: string,
  ): Promise<DocValidation> {
    const issues: string[] = [];
    let addResult: DesignDocValidation;
    let adrResult: DesignDocValidation;

    try {
      addResult = await confluence.validateDesignDoc(ticketId);
    } catch (err) {
      logger.warn(`Failed to check ADD: ${err instanceof Error ? err.message : err}`, this.name);
      addResult = { ticketId, found: false, issues: ['API error'] };
    }

    try {
      adrResult = await confluence.validateAdr(ticketId);
    } catch (err) {
      logger.warn(`Failed to check ADR: ${err instanceof Error ? err.message : err}`, this.name);
      adrResult = { ticketId, found: false, issues: ['API error'] };
    }

    if (!addResult.found) {
      issues.push(`ADD not found in Confluence for ${ticketId}`);
    }
    if (!adrResult.found) {
      issues.push(`ADR not found in Confluence for ${ticketId}`);
    }

    return {
      addFound: addResult.found,
      addUrl: addResult.pageUrl,
      adrFound: adrResult.found,
      adrUrl: adrResult.pageUrl,
      issues,
    };
  }

  private logDocValidation(v: DocValidation): void {
    logger.info(
      `Confluence docs: ADD ${v.addFound ? 'found' : 'MISSING'}, ADR ${v.adrFound ? 'found' : 'MISSING'}`,
      this.name,
    );
    for (const issue of v.issues) {
      logger.warn(`  ${issue}`, this.name);
    }
  }

  // --- Closure Summary ---

  private async postClosureSummary(
    jira: JiraClient,
    epicKey: string,
    output: CloseOutput | undefined,
    acValidation: AcDeliveryValidation | undefined,
    docValidation: DocValidation | undefined,
  ): Promise<boolean> {
    if (!output) return false;

    const statusLabel = output.overall_status === 'success' ? 'COMPLETED' :
      output.overall_status === 'partial' ? 'PARTIAL' : 'INCOMPLETE';
    const statusColor = statusBadgeColor(statusLabel);

    const blocks: AdfBlockNode[] = [
      adfH2(adfText('[SDLC Orchestrator] Close Phase  '), adfBadge(statusLabel, statusColor)),
    ];

    // AC Delivery
    if (acValidation) {
      const pct = acValidation.delivery_percentage;
      const pctColor: 'green' | 'yellow' | 'red' = pct === 100 ? 'green' : pct >= 80 ? 'yellow' : 'red';
      blocks.push(
        adfP(
          adfBold('AC Delivery: '),
          adfBadge(`${pct}%`, pctColor),
          adfText(`  (${acValidation.met_acs.length}/${acValidation.total_acs} met)`),
        ),
      );
      if (acValidation.not_met_acs.length > 0) {
        blocks.push(
          adfH3(adfText('Not Met')),
          adfUl(acValidation.not_met_acs.map(ac => [adfText(ac)])),
        );
      }
      if (acValidation.deferred_acs.length > 0) {
        blocks.push(
          adfH3(adfText('Deferred')),
          adfUl(acValidation.deferred_acs.map(ac => [adfText(ac)])),
        );
      }
      if (acValidation.untracked_acs.length > 0) {
        blocks.push(
          adfH3(adfText('Untracked')),
          adfUl(acValidation.untracked_acs.map(ac => [adfText(ac)])),
        );
      }
    } else {
      const summary = output.delivery_review.ac_summary;
      blocks.push(
        adfP(
          adfBold('Acceptance Criteria: '),
          adfText(`${summary.met}/${summary.total} met  ${summary.not_met} not met  ${summary.deferred} deferred`),
        ),
      );
    }

    if (output.delivery_review.scope_changes.length > 0) {
      blocks.push(
        adfRule(),
        adfH3(adfText('Scope Changes')),
        adfUl(output.delivery_review.scope_changes.map(c => [adfText(c)])),
      );
    }

    // Knowledge transfer
    if (output.knowledge_transfer.decisions.length > 0) {
      blocks.push(
        adfRule(),
        adfH3(adfText('Decisions Documented')),
        adfUl(output.knowledge_transfer.decisions.map(d => [
          adfBold(`${d.title}: `), adfText(d.rationale),
        ])),
      );
    }

    if (output.knowledge_transfer.workarounds.length > 0) {
      blocks.push(
        adfH3(adfText('Workarounds')),
        adfUl(output.knowledge_transfer.workarounds.map(w => [
          adfText(w.description),
          ...(w.technical_debt ? [adfText('  '), adfBadge('TECH DEBT', 'yellow')] : []),
        ])),
      );
    }

    // Documentation
    if (docValidation) {
      blocks.push(
        adfRule(),
        adfH3(adfText('Confluence Documentation')),
        adfUl([
          [
            adfBold('ADD: '),
            docValidation.addFound
              ? (docValidation.addUrl ? adfLink('Found', docValidation.addUrl) : adfBadge('FOUND', 'green'))
              : adfBadge('MISSING', 'red'),
          ],
          [
            adfBold('ADR: '),
            docValidation.adrFound
              ? (docValidation.adrUrl ? adfLink('Found', docValidation.adrUrl) : adfBadge('FOUND', 'green'))
              : adfBadge('MISSING', 'red'),
          ],
        ]),
      );
    }

    if (output.documentation_review.missing_documentation.length > 0) {
      blocks.push(
        adfH3(adfText('Missing Documentation')),
        adfUl(output.documentation_review.missing_documentation.map(doc => [adfText(doc)])),
      );
    }

    // Follow-up items
    if (output.follow_up_items.tickets_to_create.length > 0) {
      blocks.push(
        adfRule(),
        adfH3(adfText(`Follow-up Tickets (${output.follow_up_items.tickets_to_create.length})`)),
        adfUl(output.follow_up_items.tickets_to_create.map(t => [
          adfBadge(t.priority.toUpperCase(), t.priority === 'high' ? 'red' : t.priority === 'medium' ? 'yellow' : 'neutral'),
          adfText(`  ${t.summary} (${t.type})  — ${t.reason}`),
        ])),
      );
    }

    if (output.follow_up_items.tech_debt_items.length > 0) {
      blocks.push(
        adfH3(adfText('Tech Debt')),
        adfUl(output.follow_up_items.tech_debt_items.map(item => [adfText(item)])),
      );
    }

    // Lessons learned
    if (output.lessons_learned.what_went_well.length > 0) {
      blocks.push(
        adfRule(),
        adfH3(adfText('What Went Well')),
        adfUl(output.lessons_learned.what_went_well.map(item => [adfText(item)])),
      );
    }

    if (output.lessons_learned.what_could_improve.length > 0) {
      blocks.push(
        adfH3(adfText('What Could Improve')),
        adfUl(output.lessons_learned.what_could_improve.map(item => [adfText(item)])),
      );
    }

    try {
      await jira.addCommentAdf(epicKey, adfDoc(...blocks));
      logger.info(`Closure summary posted to ${epicKey}`, this.name);
      return true;
    } catch (err) {
      logger.warn(`Failed to post closure summary to ${epicKey}: ${err instanceof Error ? err.message : err}`, this.name);
      return false;
    }
  }
}
