import { z } from 'zod';
import { Layer } from './base.js';
import { SYSTEM_PROMPTS } from '../prompts/system-prompts.js';
import { ConfluenceClient } from '../confluence-client.js';
import { OrchestratorClient } from '../client.js';
import { logger } from '../logger.js';
import type { Step, RunContext, LayerName, LayerResult } from '../types.js';

const ComplianceItemSchema = z.object({
  design_aspect: z.string(),
  standard: z.string(),
  notes: z.string().optional(),
});

const DeviationSchema = z.object({
  design_aspect: z.string(),
  standard: z.string(),
  deviation: z.string(),
  justification: z.string(),
  risk: z.string(),
  severity: z.enum(['critical', 'high', 'medium', 'low']).default('medium'),
});

const GapSchema = z.object({
  design_aspect: z.string(),
  description: z.string(),
  recommendation: z.string(),
  severity: z.enum(['critical', 'high', 'medium', 'low']).default('low'),
});

const StandardReviewedSchema = z.object({
  standard: z.string(),
  space: z.string(),
  page_id: z.string().optional(),
  relevance: z.string(),
});

const DesignRiskSchema = z.object({
  id: z.string(),
  category: z.enum(['technical', 'security', 'operational', 'compliance']),
  description: z.string().min(5),
  likelihood: z.enum(['low', 'medium', 'high']),
  impact: z.enum(['low', 'medium', 'high']),
  mitigation: z.string().min(5),
});

export const TfcWorkspaceSpecSchema = z.object({
  service_name: z.string(),                           // "privatelink-redshift-consumer"
  organization: z.string(),                            // "360-app" | "360-legacy" | "360-infra"
  project: z.string().default('Default Project'),
  vcs_repo_id: z.string(),                            // "360incentives/<repo-name>"
  working_directory_pattern: z.string(),               // "infra/envs/{env}/consumer"
  description_pattern: z.string().optional(),          // "PrivateLink Consumer - {Env} environment"
  iam_role_pattern: z.string().optional(),             // "arn:aws:iam::<acct>:role/<prefix>-{env}"
  iam_role_overrides: z.record(z.string(), z.string()).optional(), // Per-env override: { "prod": "arn:..." }
  aws_region: z.string().default('us-east-1'),
  auto_apply: z.boolean().default(false),
  environments: z.array(z.string()).default(['dev', 'qa', 'stage', 'prod']),
  extra_env_vars: z.record(z.string(), z.string()).default({}),
});

export type TfcWorkspaceSpec = z.infer<typeof TfcWorkspaceSpecSchema>;

export const DesignOutputSchema = z.object({
  design_summary: z.string().min(10),
  confluence_url: z.string().optional(),
  tfc_workspace_specs: z.array(TfcWorkspaceSpecSchema).default([]),
  standards_reviewed: z.array(StandardReviewedSchema).default([]),
  compliance: z.object({
    status: z.enum(['compliant', 'deviations_found', 'gaps_found']),
    compliant_items: z.array(ComplianceItemSchema).default([]),
    deviations: z.array(DeviationSchema).default([]),
    gaps: z.array(GapSchema).default([]),
    requires_human_review: z.boolean(),
  }),
  risks: z.array(DesignRiskSchema).min(1),
  add_has_risks: z.boolean().default(false),
});

export type DesignOutput = z.infer<typeof DesignOutputSchema>;

export class DesignLayer extends Layer {
  readonly name: LayerName = 'design';
  readonly displayName = 'Design';

  get requiresStructuredOutput(): boolean {
    return true;
  }

  readonly steps: Step[] = [
    { name: 'context-gathering', description: 'Read planning ADR and Jira stories' },
    { name: 'standards-audit', description: 'Read and audit against organizational standards' },
    { name: 'architecture-design', description: 'Define module structure, directory layout, and interfaces' },
    { name: 'security-model', description: 'Define security boundaries, IAM, and access patterns' },
    { name: 'compliance-matrix', description: 'Produce compliance matrix against standards' },
    { name: 'publish-add', description: 'Publish design document to Confluence EA/ADD' },
  ];

  getSystemPrompt(_context: RunContext): string {
    return SYSTEM_PROMPTS.design;
  }

  needsConfluence(): boolean {
    return true;
  }

  validateOutput(output: unknown): DesignOutput {
    return DesignOutputSchema.parse(output);
  }

  /**
   * Override execute to:
   * 1. Validate the ADD was published to Confluence
   * 2. Parse the compliance output
   * 3. If deviations or gaps exist, mark the result as requiring human review
   *    (the orchestrator gate will block progression until approved)
   */
  async execute(client: OrchestratorClient, context: RunContext): Promise<LayerResult> {
    const result = await super.execute(client, context);

    if (!result.success) {
      return result;
    }

    // --- Confluence validation ---
    const confluenceConfig = context.config.confluence;
    if (confluenceConfig) {
      const confluence = new ConfluenceClient(confluenceConfig);
      const sessionId = result.sessionIds[0];
      let validation = await confluence.validateDesignDoc(context.ticketId);

      if (validation.found) {
        logger.info(`ADD published: ${validation.pageTitle} (${validation.pageUrl})`, this.name);
      } else {
        for (const issue of validation.issues) {
          logger.warn(`  - ${issue}`, this.name);
        }

        const isWrongSpace = validation.wrongSpace === true;
        logger.info(
          isWrongSpace
            ? `ADD was published to the wrong space (${validation.spaceKey}) — continuing session to re-publish to ID space...`
            : 'Continuing session to publish ADD to Confluence...',
          this.name,
        );

        try {
          const fixPrompt = isWrongSpace
            ? [
                `The ADD (Architecture Design Document) was published to the WRONG Confluence space (${validation.spaceKey ?? 'EA'}).`,
                `The page "${validation.pageTitle}" exists at: ${validation.pageUrl}`,
                ``,
                `You MUST create a new ADD page in the ID space instead. Steps:`,
                `1. Search for the ADD parent page in the ID space: CQL = space = "ID" AND title ~ "Architecture Design" AND type = page`,
                `2. If no parent page found in ID, search: space = "ID" AND title ~ "ADD" AND type = page`,
                `3. Use confluence_create_page with the ID space's spaceId and a parentId from within the ID space`,
                `4. Copy the full content from the existing ADD (page ID: ${validation.pageId}) into the new page`,
                `5. Title: ADD-${context.ticketId}: <your design title>`,
                `6. Verify the new page URL contains /spaces/ID/`,
                ``,
                `The old EA page can be left as-is — do NOT delete it.`,
              ].join('\n')
            : [
                `The design document was NOT published to Confluence. You MUST publish it now.`,
                ``,
                `Steps:`,
                `1. Search for the ADD parent page in the ID space: CQL = space = "ID" AND title ~ "Architecture Design" AND type = page`,
                `2. If not found, try: space = "ID" AND title ~ "ADD" AND type = page`,
                `3. Use confluence_create_page with the ID space's spaceId and a parentId from within the ID space ONLY`,
                `4. Title: ADD-${context.ticketId}: <your design title>`,
                `5. Include the full design content you produced`,
                `6. NEVER use a page from the EA space as the parentId`,
              ].join('\n');

          const { sessionId: continuedId } = await client.continueSession(sessionId, fixPrompt);
          const retrySession = await client.waitForSessionComplete(continuedId);

          if (retrySession.status === 'completed') {
            validation = await confluence.validateDesignDoc(context.ticketId);
            if (validation.found) {
              logger.info(`ADD published (retry): ${validation.pageTitle} (${validation.pageUrl})`, this.name);
            } else {
              logger.warn('ADD still not found after retry', this.name);
            }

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

      // --- Validate ADD contains a Risks section ---
      let addHasRisks = false;
      if (validation.found && validation.pageId) {
        addHasRisks = await confluence.checkPageHasRisksSection(validation.pageId);
        logger.info(`ADD risks section: ${addHasRisks ? 'FOUND' : 'MISSING'}`, this.name);

        if (!addHasRisks) {
          logger.warn('ADD is missing a Risks section — continuing session to add it', this.name);
          try {
            const riskFixPrompt = [
              `The ADD (Architecture Design Document) you published to Confluence is MISSING a Risks section.`,
              ``,
              `You MUST update the ADD at ${validation.pageUrl} to include a "Risks" section (h2 heading).`,
              `For each risk, document:`,
              `  - Risk ID (R-1, R-2, ...)`,
              `  - Category: technical / security / operational / compliance`,
              `  - Description: what could go wrong during implementation or operation`,
              `  - Likelihood (Low / Medium / High)`,
              `  - Impact (Low / Medium / High)`,
              `  - Mitigation: concrete steps to reduce the risk`,
              ``,
              `Use confluence_update_page or confluence_append_content to add this section to page ID: ${validation.pageId}`,
              `Minimum requirement: at least one risk must be documented.`,
            ].join('\n');

            const { sessionId: continuedId } = await client.continueSession(sessionId, riskFixPrompt);
            const retrySession = await client.waitForSessionComplete(continuedId);

            if (retrySession.status === 'completed') {
              addHasRisks = await confluence.checkPageHasRisksSection(validation.pageId);
              logger.info(`ADD risks section after fix: ${addHasRisks ? 'FOUND' : 'STILL MISSING'}`, this.name);

              const prevCost = (result.artifacts?.costUsd as number) ?? 0;
              const prevDuration = (result.artifacts?.durationMs as number) ?? 0;
              result.artifacts = {
                ...result.artifacts,
                costUsd: prevCost + (retrySession.costUsd ?? 0),
                durationMs: prevDuration + (retrySession.durationMs ?? 0),
              };
            }
          } catch (err) {
            logger.warn(`Risk fix session failed: ${err instanceof Error ? err.message : err}`, this.name);
          }
        }
      }

      result.artifacts = {
        ...result.artifacts,
        confluenceValidation: {
          addPublished: validation.found,
          addHasRisks,
          pageId: validation.pageId,
          pageUrl: validation.pageUrl,
          pageTitle: validation.pageTitle,
          issues: validation.issues,
        },
      };
    }

    // --- Compliance check ---
    // Only block pipeline on high/critical severity issues.
    // Medium and low severity auto-pass (logged as warnings).
    const validatedOutput = result.artifacts?.validatedOutput as DesignOutput | undefined;
    if (validatedOutput?.compliance) {
      const compliance = validatedOutput.compliance;
      const deviationCount = compliance.deviations?.length ?? 0;
      const gapCount = compliance.gaps?.length ?? 0;

      logger.info(`Compliance: ${compliance.status} — ${compliance.compliant_items?.length ?? 0} compliant, ${deviationCount} deviations, ${gapCount} gaps`, this.name);

      // Separate high/critical from medium/low
      const blockingDeviations = compliance.deviations?.filter(d => d.severity === 'critical' || d.severity === 'high') ?? [];
      const infoDeviations = compliance.deviations?.filter(d => d.severity === 'medium' || d.severity === 'low') ?? [];
      const blockingGaps = compliance.gaps?.filter(g => g.severity === 'critical' || g.severity === 'high') ?? [];
      const infoGaps = compliance.gaps?.filter(g => g.severity === 'medium' || g.severity === 'low') ?? [];

      if (blockingDeviations.length > 0) {
        logger.warn(`${blockingDeviations.length} HIGH/CRITICAL deviation(s) — human review required:`, this.name);
        for (const d of blockingDeviations) {
          logger.warn(`  ! ${d.design_aspect} [${d.severity}]: deviates from "${d.standard}" — ${d.deviation}`, this.name);
        }
      }

      if (infoDeviations.length > 0) {
        logger.info(`${infoDeviations.length} medium/low deviation(s) — auto-passing:`, this.name);
        for (const d of infoDeviations) {
          logger.info(`  ~ ${d.design_aspect} [${d.severity}]: deviates from "${d.standard}" — ${d.deviation}`, this.name);
        }
      }

      if (blockingGaps.length > 0) {
        logger.warn(`${blockingGaps.length} HIGH/CRITICAL gap(s) — human review required:`, this.name);
        for (const g of blockingGaps) {
          logger.warn(`  ! ${g.design_aspect} [${g.severity}]: ${g.description}`, this.name);
        }
      }

      if (infoGaps.length > 0) {
        logger.info(`${infoGaps.length} medium/low gap(s) — auto-passing:`, this.name);
        for (const g of infoGaps) {
          logger.info(`  ~ ${g.design_aspect} [${g.severity}]: ${g.description}`, this.name);
        }
      }

      const hasBlockingIssues = blockingDeviations.length > 0 || blockingGaps.length > 0;

      if (hasBlockingIssues) {
        logger.warn('Design has high/critical compliance issues — human review required before development', this.name);
        result.artifacts = {
          ...result.artifacts,
          requiresHumanReview: true,
          complianceStatus: compliance.status,
          deviationCount,
          gapCount,
          blockingDeviationCount: blockingDeviations.length,
          blockingGapCount: blockingGaps.length,
        };
      } else {
        logger.info(`Design auto-approved — ${deviationCount + gapCount} issue(s) are all medium/low severity`, this.name);
        result.artifacts = {
          ...result.artifacts,
          requiresHumanReview: false,
          complianceStatus: compliance.status,
          deviationCount,
          gapCount,
          blockingDeviationCount: 0,
          blockingGapCount: 0,
        };
      }
    } else {
      // No compliance output parsed — require review as a safety measure
      logger.warn('Could not parse compliance output — human review required as fallback', this.name);
      result.artifacts = {
        ...result.artifacts,
        requiresHumanReview: true,
        complianceStatus: 'unknown',
      };
    }

    return result;
  }
}
