import { z } from 'zod';
import { Layer } from './base.js';
import { SYSTEM_PROMPTS } from '../prompts/system-prompts.js';
import { JiraClient } from '../jira-client.js';
import type { EpicValidation } from '../jira-client.js';
import { logger } from '../logger.js';
import { OrchestratorClient } from '../client.js';
import type { Step, RunContext, LayerName, LayerResult, ValidationResult } from '../types.js';

/** Coerce string "true"/"false" to boolean for LLM outputs */
function coercedBoolean() {
  return z.preprocess(
    (v) => {
      if (typeof v === 'boolean') return v;
      if (typeof v === 'string') {
        const lower = v.toLowerCase().trim();
        if (lower === 'true' || lower === 'yes') return true;
        if (lower === 'false' || lower === 'no') return false;
      }
      return v;
    },
    z.boolean(),
  );
}

const AcceptanceCriteriaSchema = z.object({
  id: z.string(),
  given: z.string().min(3),
  when: z.string().min(3),
  then: z.string().min(3),
});

const RiskSchema = z.object({
  id: z.string(),
  description: z.string().min(5),
  likelihood: z.enum(['low', 'medium', 'high']),
  impact: z.enum(['low', 'medium', 'high']),
  roam: z.enum(['resolved', 'owned', 'accepted', 'mitigated']).optional(),
  mitigation: z.string().min(5),
  owner: z.string().optional(),
});

const StoryCreatedSchema = z.object({
  key: z.string(),
  summary: z.string(),
});

const RepositoryIdentifiedSchema = z.object({
  name: z.string(),
  purpose: z.string(),
  url: z.string().optional(),
  changes_expected: z.string().optional(),
});

const TfcWorkspaceIdentifiedSchema = z.object({
  name: z.string(),
  organization: z.string(),
  purpose: z.string(),
  exists: z.boolean().optional(),
});

export const InitiationOutputSchema = z.object({
  problem_statement: z.string().min(10),
  context_summary: z.string().min(10),
  acceptance_criteria: z.array(AcceptanceCriteriaSchema).min(1),
  stories_created: z.array(StoryCreatedSchema).default([]),
  assumptions: z.array(z.string()).default([]),
  open_questions: z.array(z.string()).default([]),
  risks: z.array(RiskSchema).min(1),
  repositories_identified: z.array(RepositoryIdentifiedSchema).default([]),
  tfc_workspaces_identified: z.array(TfcWorkspaceIdentifiedSchema).default([]),
  standards_validation: z.object({
    work_item_hierarchy: z.object({
      valid: z.boolean(),
      parent_initiative: z.string().nullable().optional(),
      cycle_fit: z.string().optional(),
    }).optional(),
    epic_statement_complete: z.boolean().optional(),
    user_story_format_valid: z.boolean().optional(),
    tenets_checked: z.object({
      no_duplication: coercedBoolean(),
      not_throwaway: coercedBoolean(),
      leverages_shared_services: coercedBoolean(),
      strangles_legacy: z.preprocess(
        (v) => {
          if (typeof v === 'boolean') return v;
          if (typeof v === 'string') {
            const lower = v.toLowerCase().trim();
            if (lower === 'true' || lower === 'yes') return true;
            if (lower === 'false' || lower === 'no') return false;
            if (lower === 'not_applicable' || lower === 'n/a' || lower === 'na') return 'not_applicable';
          }
          return v;
        },
        z.union([z.boolean(), z.literal('not_applicable')]),
      ),
    }).optional(),
    architecture_assessment_needed: z.preprocess(
      (v) => {
        if (typeof v !== 'string') return v;
        const upper = v.toUpperCase().trim();
        if (upper === 'NONE' || upper === 'N/A' || upper === 'NOT_APPLICABLE') return 'none';
        // Extract L1/L2/L3 from strings like "L2 - Architecture Review"
        const match = upper.match(/^(L[123])/);
        if (match) return match[1];
        return v.toLowerCase().trim();
      },
      z.enum(['none', 'L1', 'L2', 'L3']),
    ).optional(),
    confluence_pages_referenced: z.array(z.string()).default([]),
  }).optional(),
  recommendation: z.object({
    decision: z.enum(['proceed', 'proceed_with_constraints', 'park_or_close']),
    rationale: z.string().min(10),
    constraints: z.array(z.string()).default([]),
    requiresHumanReview: z.boolean().default(false),
  }),
  jira_updated: z.boolean().default(false),
});

export type InitiationOutput = z.infer<typeof InitiationOutputSchema>;

export class InitiationLayer extends Layer {
  readonly name: LayerName = 'initiation';
  readonly displayName = 'Initiation';

  get requiresStructuredOutput(): boolean {
    return true;
  }

  readonly steps: Step[] = [
    {
      name: 'identify-problem',
      description: 'Analyze the ticket to understand the core problem',
      promptKey: 'initiation.identifyProblem',
    },
    {
      name: 'define-scope',
      description: 'Write clear, testable acceptance criteria',
      promptKey: 'initiation.defineScope',
    },
    {
      name: 'risk-assessment',
      description: 'Identify technical risks and potential blockers',
      promptKey: 'initiation.riskAssessment',
    },
    {
      name: 'gate',
      description: 'Decide whether to proceed and what constraints exist',
      promptKey: 'initiation.gate',
    },
  ];

  getSystemPrompt(_context: RunContext): string {
    return SYSTEM_PROMPTS.initiation;
  }

  needsConfluence(): boolean {
    return true;
  }

  getAllowedTools(): string[] {
    return ['Read', 'Glob', 'Grep', 'Bash', 'WebSearch', 'WebFetch', 'TodoWrite'];
  }

  getDisallowedTools(): string[] {
    return ['Write', 'Edit', 'NotebookEdit'];
  }

  validateOutput(output: unknown): InitiationOutput {
    return InitiationOutputSchema.parse(output);
  }

  validateContext(context: RunContext): ValidationResult {
    const missing: string[] = [];
    if (!context.ticket?.title) missing.push('ticket.title');
    if (!context.ticket?.body) missing.push('ticket.body');
    return { ok: missing.length === 0, missing };
  }

  /**
   * Override execute to add post-session Jira validation.
   * After the agent finishes, query Jira directly to verify:
   *  1. Epic has description, AC checklist, components, labels, t-shirt size
   *  2. Stories were created under the epic
   * If validation fails, continue the session with specific fix instructions.
   */
  async execute(client: OrchestratorClient, context: RunContext): Promise<LayerResult> {
    const result = await super.execute(client, context);

    if (!result.success) {
      return result;
    }

    const jiraConfig = context.config.jira;
    if (!jiraConfig) {
      logger.warn('No Jira config — skipping post-session validation', this.name);
      return result;
    }

    const jira = new JiraClient(jiraConfig);
    const sessionId = result.sessionIds[0];
    let validation = await jira.validateEpicSetup(context.ticketId);

    this.logValidation(validation);

    if (validation.issues.length > 0) {
      // Continue the session to fix Jira issues
      const fixPrompt = this.buildFixPrompt(context.ticketId, validation);
      logger.info('Continuing session to fix Jira issues...', this.name);

      try {
        const { sessionId: continuedId } = await client.continueSession(sessionId, fixPrompt);
        const retrySession = await client.waitForSessionComplete(continuedId);

        if (retrySession.status === 'completed') {
          validation = await jira.validateEpicSetup(context.ticketId);
          this.logValidation(validation, true);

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

    // Validate child issues for stray tickets (wrong project, wrong type)
    let childIssueValidation: { issues: string[] } = { issues: [] };
    try {
      childIssueValidation = await jira.validateChildIssues(context.ticketId);
      if (childIssueValidation.issues.length > 0) {
        for (const issue of childIssueValidation.issues) {
          logger.warn(`Child issue validation: ${issue}`, this.name);
        }

        // Continue the session to fix wrong-project stories
        const projectKey = context.ticketId.split('-')[0];
        const wrongProjectStories = childIssueValidation.issues.filter(i => i.includes('expected'));
        if (wrongProjectStories.length > 0) {
          logger.info(`Continuing session to fix ${wrongProjectStories.length} wrong-project story/stories...`, this.name);
          const fixPrompt = [
            `The following Jira stories were created in the WRONG project:`,
            ``,
            ...wrongProjectStories.map(i => `- ${i}`),
            ``,
            `All stories MUST be in project "${projectKey}" (same project as epic ${context.ticketId}).`,
            ``,
            `For each wrong-project story:`,
            `1. Read its content (summary, description, acceptance criteria) using jira_get_issue`,
            `2. Create a new Story in project "${projectKey}" with parent "${context.ticketId}" and the same content`,
            `3. Do NOT create tickets in any other project`,
            ``,
            `Note: you cannot move issues between projects in Jira — you must recreate them in the correct project.`,
          ].join('\n');

          try {
            const { sessionId: continuedId } = await client.continueSession(sessionId, fixPrompt);
            const retrySession = await client.waitForSessionComplete(continuedId);

            if (retrySession.status === 'completed') {
              childIssueValidation = await jira.validateChildIssues(context.ticketId);
              const remaining = childIssueValidation.issues.filter(i => i.includes('expected'));
              logger.info(
                remaining.length === 0
                  ? 'Wrong-project stories fixed'
                  : `${remaining.length} wrong-project issue(s) still remain after fix`,
                this.name,
              );

              const prevCost = (result.artifacts?.costUsd as number) ?? 0;
              const prevDuration = (result.artifacts?.durationMs as number) ?? 0;
              result.artifacts = {
                ...result.artifacts,
                costUsd: prevCost + (retrySession.costUsd ?? 0),
                durationMs: prevDuration + (retrySession.durationMs ?? 0),
              };
            }
          } catch (err) {
            logger.warn(`Wrong-project fix session failed: ${err instanceof Error ? err.message : err}`, this.name);
          }
        }
      }
    } catch (err) {
      logger.warn(`Failed to validate child issues: ${err instanceof Error ? err.message : err}`, this.name);
    }

    // Attach validation result to artifacts
    // Parse the validated output to check for requiresHumanReview
    const validatedOutput = result.artifacts?.validatedOutput as InitiationOutput | undefined;
    const requiresHumanReview = validatedOutput?.recommendation?.requiresHumanReview === true
      || childIssueValidation.issues.length > 0;

    result.artifacts = {
      ...result.artifacts,
      requiresHumanReview,
      jiraValidation: {
        storyCount: validation.storyCount,
        stories: validation.stories,
        issues: [...validation.issues, ...childIssueValidation.issues],
        epicChecks: {
          description: validation.hasDescription,
          acceptanceCriteria: validation.hasAcceptanceCriteria,
          components: validation.hasComponents,
          labels: validation.hasLabels,
          tShirtSize: validation.hasTShirtSize,
          risks: validation.hasRisks,
        },
        childIssueProblems: childIssueValidation.issues,
      },
    };

    return result;
  }

  private logValidation(validation: EpicValidation, isRetry = false): void {
    const suffix = isRetry ? ' (retry)' : '';
    logger.info(`Jira validation${suffix}: ${validation.storyCount} stories, ${validation.issues.length} issues`, this.name);

    if (validation.issues.length === 0) {
      logger.info('All Jira validation checks passed', this.name);
    } else {
      for (const issue of validation.issues) {
        logger.warn(`  - ${issue}${isRetry ? ' (still failing)' : ''}`, this.name);
      }
    }
  }

  private buildFixPrompt(ticketId: string, validation: EpicValidation): string {
    const projectKey = ticketId.split('-')[0];
    const lines = [
      `The Jira epic ${ticketId} has validation issues that need to be fixed.\n`,
      `Problems detected:\n`,
    ];

    for (const issue of validation.issues) {
      lines.push(`- ${issue}`);
    }

    lines.push('\nPlease fix these issues using the Jira MCP tools. Important API notes:\n');

    if (!validation.hasComponents) {
      lines.push('- Components: pass `components` as a top-level parameter to jira_update_issue (a list of component name strings like ["Terraform", "AWS IAM"]). Do NOT put components inside additional_fields — it causes a duplicate keyword error.');
    }

    if (!validation.hasAcceptanceCriteria) {
      lines.push('- Acceptance criteria: use additional_fields with customfield_10203 as a checkbox checklist string: "* [ ] AC-1: description\\n* [ ] AC-2: description"');
    }

    if (!validation.hasTShirtSize) {
      lines.push('- T-Shirt size: use additional_fields with customfield_12300 set to {"value": "M (1-2 Sprint)"} (or appropriate size)');
    }

    if (!validation.hasRisks) {
      lines.push('- Risks: the epic description must include a Risks section documenting identified risks. Each risk must have an ID (R-1, R-2, ...), description, likelihood (low/medium/high), impact (low/medium/high), ROAM classification (Resolved/Owned/Accepted/Mitigated), and mitigation strategy. Add a "## Risks" section to the epic description using jira_update_issue with the description field. Example:\n  R-1: <description> | Likelihood: Medium | Impact: High | ROAM: Mitigated | Mitigation: <strategy>');
    }

    if (validation.storyCount === 0) {
      lines.push(`- Stories: use jira_create_issue with issue_type="Story", project_key="${projectKey}", parent_key="${ticketId}". Include summary, description, and acceptance criteria in additional_fields.customfield_10203.`);
    }

    lines.push(`\nCRITICAL: All stories MUST be created in project "${projectKey}" (same as the epic). Do NOT create tickets in other projects. Acceptance criteria are NOT separate tickets — they belong in customfield_10203 on the story.`);

    return lines.join('\n');
  }
}
