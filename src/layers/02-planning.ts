import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { gitCommand, ghCommand, safeExec } from '../security/command-execution.js';
import { Layer } from './base.js';
import { SYSTEM_PROMPTS } from '../prompts/system-prompts.js';
import { ConfluenceClient } from '../confluence-client.js';
import { OrchestratorClient } from '../client.js';
import { TfcClient } from '../tfc-client.js';
import { logger } from '../logger.js';
import type { Step, RunContext, LayerName, LayerResult } from '../types.js';

// --- Structured output schema ---

const SolutionOptionSchema = z.object({
  name: z.string(),
  description: z.string().min(5),
  pros: z.array(z.string()).default([]),
  cons: z.array(z.string()).default([]),
  complexity: z.enum(['low', 'medium', 'high']),
  risk: z.enum(['low', 'medium', 'high']),
});

const FileImpactSchema = z.object({
  path: z.string(),
  change_type: z.enum(['create', 'modify', 'delete', 'review']),
  reason: z.string(),
});

const TfcWorkspaceNeededSchema = z.object({
  name: z.string(),
  organization: z.string(),
  working_directory: z.string(),
  already_exists: z.boolean().default(false),
  purpose: z.string().optional(),
});

const RepositoryPlanSchema = z.object({
  name: z.string(),
  role: z.string(),
  changes_needed: z.string().optional(),
});

const AdrRiskSchema = z.object({
  id: z.string(),
  description: z.string().min(5),
  likelihood: z.enum(['low', 'medium', 'high']),
  impact: z.enum(['low', 'medium', 'high']),
  mitigation: z.string().min(5),
});

export const PlanningOutputSchema = z.object({
  recommended_approach: z.string().min(10),
  solution_options: z.array(SolutionOptionSchema).min(1),
  selected_option_rationale: z.string().min(10),
  file_impact: z.array(FileImpactSchema).default([]),
  adr_url: z.string().nullable().optional(),
  adr_page_id: z.string().nullable().optional(),
  adr_published: z.boolean().default(false),
  branch_name: z.string().min(3),
  estimated_prs: z.number().int().min(1).default(1),
  tfc_workspaces_needed: z.array(TfcWorkspaceNeededSchema).default([]),
  repositories: z.array(RepositoryPlanSchema).default([]),
  provisioning_gaps: z.array(z.string()).default([]),
  risks: z.array(AdrRiskSchema).min(1),
  adr_has_risks: z.boolean().default(false),
});

export type PlanningOutput = z.infer<typeof PlanningOutputSchema>;

// --- Infrastructure Discovery types ---

interface TfcWorkspaceInfo {
  organization: string;
  name: string;
  id: string;
  autoApply: boolean;
  workingDirectory: string | null;
  fileTriggersEnabled: boolean;
}

interface GitHubRepoInfo {
  exists: boolean;
  name?: string;
  url?: string;
  defaultBranch?: string;
  hasActions: boolean;
  hasBranchProtection: boolean;
  visibility?: string;
}

interface TfcResourcesInfo {
  repoDir: string;
  exists: boolean;
  workspaceFiles: string[];  // .tf files referencing this repo
  existingBranch?: string;   // branch in tfc-resources for this ticket
}

interface AdditionalRepoDiscovery {
  repoName: string;
  source: 'initiation';
  github: GitHubRepoInfo;
  tfcWorkspaces: TfcWorkspaceInfo[];
  tfcResourceFiles: string[];  // .tf files in tfc-resources referencing this repo
}

interface InitiationWorkspace {
  name: string;
  organization: string;
  purpose: string;
  exists?: boolean;
}

interface InfraDiscovery {
  github: GitHubRepoInfo;
  tfcWorkspaces: TfcWorkspaceInfo[];  // existing workspaces connected to working-dir repo
  tfcResources: TfcResourcesInfo;
  additionalRepos: AdditionalRepoDiscovery[];
  initiationWorkspaces: InitiationWorkspace[];  // workspaces identified by initiation agent
  issues: string[];
}

export class PlanningLayer extends Layer {
  readonly name: LayerName = 'planning';
  readonly displayName = 'Planning';

  // Typed properties for inter-method state (replaces (this as any) pattern)
  protected _infraDiscoveryLines?: string[];
  protected _infraDiscovery?: InfraDiscovery;

  readonly steps: Step[] = [
    { name: 'infra-discovery', description: 'Discover existing TFC workspaces and GitHub repo configuration' },
    { name: 'solution-options', description: 'Propose approaches with trade-offs' },
    { name: 'feasibility-review', description: 'Analyze codebase complexity and effort' },
    { name: 'architecture-decision', description: 'Document recommended approach' },
    { name: 'publish-adr', description: 'Publish ADR to Confluence EA/ADR' },
    { name: 'branching-strategy', description: 'Recommend git branching approach' },
  ];

  get requiresStructuredOutput(): boolean {
    return true;
  }

  validateOutput(output: unknown): PlanningOutput {
    return PlanningOutputSchema.parse(output);
  }

  getSystemPrompt(_context: RunContext): string {
    return SYSTEM_PROMPTS.planning;
  }

  needsConfluence(): boolean {
    return true;
  }

  getDisallowedTools(): string[] {
    return ['Write', 'Edit', 'NotebookEdit'];
  }

  // ── Infrastructure Discovery ─────────────────────────────────────

  /**
   * Discover existing TFC workspaces, GitHub repo config, and tfc-resources state.
   * Runs before the agent session so findings are injected into the query.
   * Also discovers additional repos identified by the initiation phase.
   */
  private async runInfraDiscovery(
    context: RunContext,
    initiationRepos: { name: string; purpose: string }[],
    initiationWorkspaces: InitiationWorkspace[],
  ): Promise<InfraDiscovery> {
    const issues: string[] = [];
    const workingDir = context.workingDir;
    const tfcConfig = context.config.tfc;

    // --- GitHub repo discovery (working-dir) ---
    const github: GitHubRepoInfo = { exists: false, hasActions: false, hasBranchProtection: false };

    try {
      const remoteUrl = gitCommand(['remote', 'get-url', 'origin'], workingDir, { timeout: 5000 });

      const match = remoteUrl.match(/[:/]([^/]+\/[^/]+?)(?:\.git)?$/);
      if (match) {
        github.name = match[1];
        github.url = `https://github.com/${github.name}`;
      }
    } catch {
      issues.push('No git remote "origin" configured in working directory');
    }

    if (github.name) {
      await this.discoverGitHubDetails(github, workingDir, issues);
    }

    // --- TFC workspace discovery (working-dir repo) ---
    const tfcWorkspaces: TfcWorkspaceInfo[] = [];

    if (tfcConfig && github.name) {
      await this.discoverTfcWorkspaces(tfcConfig, github.name, tfcWorkspaces);
    }

    // --- tfc-resources repo check ---
    const tfcResources: TfcResourcesInfo = {
      repoDir: tfcConfig?.resourcesRepoDir ?? '',
      exists: false,
      workspaceFiles: [],
    };

    if (tfcConfig?.resourcesRepoDir) {
      tfcResources.exists = fs.existsSync(tfcConfig.resourcesRepoDir);

      if (tfcResources.exists && github.name) {
        this.discoverTfcResourceFiles(tfcConfig.resourcesRepoDir, github.name, tfcResources);
      }

      // Check for existing branch for this ticket
      if (tfcResources.exists) {
        try {
          const branches = gitCommand(
            ['branch', '--list', '--all', `*${context.ticketId}*`],
            tfcConfig.resourcesRepoDir,
            { timeout: 5000 },
          );
          if (branches) {
            tfcResources.existingBranch = branches.split('\n')[0]?.trim();
          }
        } catch { /* not critical */ }
      }
    }

    // --- Additional repos from initiation phase ---
    const additionalRepos: AdditionalRepoDiscovery[] = [];

    for (const repo of initiationRepos) {
      // Skip if this is the same repo as the working-dir repo
      if (github.name && repo.name.toLowerCase() === github.name.toLowerCase()) {
        continue;
      }

      logger.info(`Discovering additional repo: ${repo.name} (${repo.purpose})`, this.name);

      const repoGithub: GitHubRepoInfo = { exists: false, hasActions: false, hasBranchProtection: false };
      repoGithub.name = repo.name;
      repoGithub.url = `https://github.com/${repo.name}`;

      // Check if repo exists on GitHub
      try {
        const repoJson = ghCommand(
          ['repo', 'view', repo.name, '--json', 'name,visibility,defaultBranchRef'],
          undefined,
          { timeout: 10000 },
        );
        const repoData = JSON.parse(repoJson);
        repoGithub.exists = true;
        repoGithub.visibility = repoData.visibility ?? 'unknown';
        repoGithub.defaultBranch = repoData.defaultBranchRef?.name ?? 'main';
      } catch {
        issues.push(`Additional repo "${repo.name}" not found or not accessible on GitHub`);
      }

      // TFC workspaces for this additional repo
      const repoTfcWorkspaces: TfcWorkspaceInfo[] = [];
      if (tfcConfig) {
        await this.discoverTfcWorkspaces(tfcConfig, repo.name, repoTfcWorkspaces);
      }

      // tfc-resources files referencing this repo
      const repoTfcResourceFiles: string[] = [];
      if (tfcConfig?.resourcesRepoDir && tfcResources.exists) {
        try {
          const grepResult = safeExec(
            `grep -rl "${repo.name}" "${tfcConfig.resourcesRepoDir}" --include="*.tf"`,
            { timeout: 10000, stdio: 'pipe' },
          );
          if (grepResult) {
            repoTfcResourceFiles.push(
              ...grepResult.split('\n').filter(Boolean).map(f => path.relative(tfcConfig.resourcesRepoDir, f)),
            );
          }
        } catch { /* not critical */ }
      }

      additionalRepos.push({
        repoName: repo.name,
        source: 'initiation',
        github: repoGithub,
        tfcWorkspaces: repoTfcWorkspaces,
        tfcResourceFiles: repoTfcResourceFiles,
      });
    }

    return { github, tfcWorkspaces, tfcResources, additionalRepos, initiationWorkspaces, issues };
  }

  /**
   * Check GitHub repo details: existence, visibility, actions, branch protection.
   */
  private async discoverGitHubDetails(github: GitHubRepoInfo, workingDir: string, issues: string[]): Promise<void> {
    try {
      const repoJson = ghCommand(
        ['repo', 'view', github.name ?? '', '--json', 'name,visibility,defaultBranchRef'],
        undefined,
        { timeout: 10000 },
      );
      const repo = JSON.parse(repoJson);
      github.exists = true;
      github.visibility = repo.visibility ?? 'unknown';
      github.defaultBranch = repo.defaultBranchRef?.name ?? 'main';
    } catch {
      issues.push(`GitHub repo "${github.name}" not found or not accessible`);
    }

    if (github.exists) {
      try {
        const workflowsDir = path.join(workingDir, '.github', 'workflows');
        if (fs.existsSync(workflowsDir)) {
          const workflows = fs.readdirSync(workflowsDir).filter((f: string) => f.endsWith('.yml') || f.endsWith('.yaml'));
          github.hasActions = workflows.length > 0;
        }
      } catch { /* not critical */ }

      try {
        const protectionJson = ghCommand(
          ['api', `repos/${github.name}/branches/${github.defaultBranch ?? 'main'}/protection`, '--jq', '.required_status_checks.contexts // []'],
          undefined,
          { timeout: 10000 },
        );
        const checks = JSON.parse(protectionJson);
        github.hasBranchProtection = Array.isArray(checks) && checks.length > 0;
      } catch { /* not critical */ }
    }
  }

  /**
   * Query TFC for workspaces connected to a given repo across all configured orgs.
   */
  private async discoverTfcWorkspaces(tfcConfig: import('../types.js').TfcConfig, repoName: string, target: TfcWorkspaceInfo[]): Promise<void> {
    const tfc = new TfcClient(tfcConfig);
    for (const org of Object.keys(tfcConfig.organizations)) {
      try {
        const workspaces = await tfc.listWorkspacesForRepo(org, repoName);
        for (const ws of workspaces) {
          target.push({
            organization: org,
            name: ws.name,
            id: ws.id,
            autoApply: ws.autoApply,
            workingDirectory: ws.workingDirectory,
            fileTriggersEnabled: ws.fileTriggersEnabled,
          });
        }
      } catch (err) {
        logger.warn(`Failed to query TFC org ${org} for ${repoName}: ${err instanceof Error ? err.message : err}`, this.name);
      }
    }
  }

  /**
   * Search tfc-resources for .tf files referencing a repo.
   */
  private discoverTfcResourceFiles(resourcesRepoDir: string, repoName: string, tfcResources: TfcResourcesInfo): void {
    try {
      const grepResult = safeExec(
        `grep -rl "${repoName}" "${resourcesRepoDir}" --include="*.tf"`,
        { timeout: 10000, stdio: 'pipe' },
      );
      tfcResources.workspaceFiles = grepResult ? grepResult.split('\n').filter(Boolean).map(f => path.relative(resourcesRepoDir, f)) : [];
    } catch { /* not critical */ }
  }

  /**
   * Build the query with infrastructure discovery injected.
   */
  buildQuery(context: RunContext): string {
    const baseQuery = super.buildQuery(context);
    // Discovery runs async in execute() — the sync buildQuery just returns the base.
    // The actual injection happens via the _infraDiscoveryLines set in execute().
    const extraLines = this._infraDiscoveryLines as string[] | undefined;
    if (extraLines && extraLines.length > 0) {
      return baseQuery + '\n\n' + extraLines.join('\n');
    }
    return baseQuery;
  }

  /**
   * Override execute to:
   * 1. Run infrastructure discovery before the agent session
   * 2. Validate the ADR was published to Confluence
   */
  async execute(client: OrchestratorClient, context: RunContext): Promise<LayerResult> {
    // --- Extract repos and workspaces from initiation output ---
    const initiationOutput = context.previousResults?.initiation?.artifacts?.validatedOutput as
      { repositories_identified?: { name: string; purpose: string }[]; tfc_workspaces_identified?: { name: string; organization: string; purpose: string; exists?: boolean }[] } | undefined;

    const initiationRepos = initiationOutput?.repositories_identified ?? [];
    const initiationWorkspaces: InitiationWorkspace[] = (initiationOutput?.tfc_workspaces_identified ?? []).map(ws => ({
      name: ws.name,
      organization: ws.organization,
      purpose: ws.purpose,
      exists: ws.exists,
    }));

    if (initiationRepos.length > 0) {
      logger.info(`Initiation identified ${initiationRepos.length} repo(s): ${initiationRepos.map(r => r.name).join(', ')}`, this.name);
    }
    if (initiationWorkspaces.length > 0) {
      logger.info(`Initiation identified ${initiationWorkspaces.length} workspace(s): ${initiationWorkspaces.map(w => w.name).join(', ')}`, this.name);
    }

    // --- Run infrastructure discovery before session ---
    logger.info('Running infrastructure discovery...', this.name);
    const discovery = await this.runInfraDiscovery(context, initiationRepos, initiationWorkspaces);
    this.logInfraDiscovery(discovery);

    // Build lines to inject into the agent query
    const lines: string[] = ['## Infrastructure Discovery Results'];

    // GitHub
    lines.push('', '### GitHub Repository');
    if (discovery.github.exists) {
      lines.push(`- Repo: ${discovery.github.name} (${discovery.github.visibility})`);
      lines.push(`- Default branch: ${discovery.github.defaultBranch ?? 'unknown'}`);
      lines.push(`- GitHub Actions: ${discovery.github.hasActions ? 'YES — CI workflows exist' : 'NONE — no .github/workflows/ found'}`);
      lines.push(`- Branch protection: ${discovery.github.hasBranchProtection ? 'YES — status checks required' : 'NONE'}`);
    } else if (discovery.github.name) {
      lines.push(`- Repo: ${discovery.github.name} — NOT FOUND on GitHub`);
      lines.push(`- The GitHub repo may need to be created before development begins`);
    } else {
      lines.push(`- No git remote configured in working directory`);
    }

    // TFC Workspaces
    lines.push('', '### Terraform Cloud Workspaces (existing)');
    if (discovery.tfcWorkspaces.length > 0) {
      for (const ws of discovery.tfcWorkspaces) {
        lines.push(`- **${ws.organization}/${ws.name}** (id: ${ws.id})`);
        lines.push(`  - Auto-apply: ${ws.autoApply}`);
        lines.push(`  - Working directory: ${ws.workingDirectory ?? '(root)'}`);
        lines.push(`  - File triggers: ${ws.fileTriggersEnabled}`);
      }
    } else {
      lines.push('- **No TFC workspaces** currently connected to this repository');
      lines.push('- If this project needs TFC workspaces, they must be provisioned in the `tfc-resources` repo');
    }

    // TFC Resources repo
    const tfcConfig = context.config.tfc;
    if (tfcConfig) {
      lines.push('', '### TFC Resources Repository');
      lines.push(`- Location: ${discovery.tfcResources.repoDir}`);
      if (discovery.tfcResources.workspaceFiles.length > 0) {
        lines.push(`- Workspace definitions referencing this repo:`);
        for (const f of discovery.tfcResources.workspaceFiles) {
          lines.push(`  - ${f}`);
        }
      } else {
        lines.push(`- No workspace definitions found for this repo`);
      }
      if (discovery.tfcResources.existingBranch) {
        lines.push(`- Existing branch for this ticket: ${discovery.tfcResources.existingBranch}`);
      }
      lines.push(`- TFC organizations available: ${Object.keys(tfcConfig.organizations).join(', ')}`);
    }

    // Additional repos (from initiation)
    if (discovery.additionalRepos.length > 0) {
      lines.push('', '### Additional Repositories (identified by initiation)');
      for (const repo of discovery.additionalRepos) {
        lines.push(``, `#### ${repo.repoName}`);
        if (repo.github.exists) {
          lines.push(`- Status: EXISTS (${repo.github.visibility})`);
          lines.push(`- Default branch: ${repo.github.defaultBranch ?? 'unknown'}`);
        } else {
          lines.push(`- Status: NOT FOUND on GitHub`);
        }
        if (repo.tfcWorkspaces.length > 0) {
          lines.push(`- TFC workspaces connected:`);
          for (const ws of repo.tfcWorkspaces) {
            lines.push(`  - **${ws.organization}/${ws.name}** (dir: ${ws.workingDirectory ?? 'root'}, auto-apply: ${ws.autoApply})`);
          }
        } else {
          lines.push(`- No TFC workspaces connected`);
        }
        if (repo.tfcResourceFiles.length > 0) {
          lines.push(`- tfc-resources files referencing this repo:`);
          for (const f of repo.tfcResourceFiles) {
            lines.push(`  - ${f}`);
          }
        }
      }
    }

    // Workspaces identified by initiation agent
    if (discovery.initiationWorkspaces.length > 0) {
      lines.push('', '### TFC Workspaces (identified by initiation agent)');
      lines.push('These workspaces were identified during initiation analysis. Verify against the discovery above:');
      for (const ws of discovery.initiationWorkspaces) {
        lines.push(`- **${ws.organization}/${ws.name}** — ${ws.purpose} (exists: ${ws.exists ?? 'unknown'})`);
      }
    }

    // Issues
    if (discovery.issues.length > 0) {
      lines.push('', '### Infrastructure Issues');
      for (const issue of discovery.issues) {
        lines.push(`- ${issue}`);
      }
    }

    // Store for buildQuery injection
    this._infraDiscoveryLines = lines;

    // Store discovery for artifacts
    this._infraDiscovery = discovery;
    const result = await super.execute(client, context);

    if (!result.success) {
      return result;
    }

    const confluenceConfig = context.config.confluence;
    if (!confluenceConfig) {
      logger.warn('No Confluence config — skipping post-session validation', this.name);
      return result;
    }

    const confluence = new ConfluenceClient(confluenceConfig);
    const sessionId = result.sessionIds[0];
    let validation = await confluence.validateAdr(context.ticketId);

    if (validation.found) {
      logger.info(`ADR published: ${validation.pageTitle} (${validation.pageUrl})`, this.name);
    } else {
      for (const issue of validation.issues) {
        logger.warn(`  - ${issue}`, this.name);
      }

      const isWrongSpace = validation.wrongSpace === true;
      logger.info(
        isWrongSpace
          ? `ADR was published to the wrong space (${validation.spaceKey}) — continuing session to re-publish to ID space...`
          : 'Continuing session to publish ADR to Confluence...',
        this.name,
      );

      try {
        const fixPrompt = isWrongSpace
          ? [
              `The ADR was published to the WRONG Confluence space (${validation.spaceKey ?? 'EA'}).`,
              `The page "${validation.pageTitle}" exists at: ${validation.pageUrl}`,
              ``,
              `You MUST create a new ADR page in the ID space instead. Steps:`,
              `1. Search for the ADR parent page in the ID space: CQL = space = "ID" AND title ~ "Architecture Decision Records" AND type = page`,
              `2. If no parent page found in ID, search: space = "ID" AND title ~ "ADR" AND type = page`,
              `3. Use confluence_create_page with the ID space's spaceId and a parentId from within the ID space`,
              `4. Copy the full content from the existing ADR (page ID: ${validation.pageId}) into the new page`,
              `5. Title: ADR-${context.ticketId}: <your decision title>`,
              `6. Verify the new page URL contains /spaces/ID/`,
              ``,
              `The old EA page can be left as-is — do NOT delete it.`,
            ].join('\n')
          : [
              `The ADR was NOT published to Confluence. You MUST publish it now.`,
              ``,
              `Steps:`,
              `1. Search for the ADR parent page in the ID space: CQL = space = "ID" AND title ~ "Architecture Decision Records" AND type = page`,
              `2. If not found, try: space = "ID" AND title ~ "ADR" AND type = page`,
              `3. Use confluence_create_page with the ID space's spaceId and a parentId from within the ID space ONLY`,
              `4. Title: ADR-${context.ticketId}: <your decision title>`,
              `5. Include the full ADR content, including a Risks & Mitigations section`,
              `6. NEVER use a page from the EA space as the parentId`,
            ].join('\n');

        const { sessionId: continuedId } = await client.continueSession(sessionId, fixPrompt);
        const retrySession = await client.waitForSessionComplete(continuedId);

        if (retrySession.status === 'completed') {
          validation = await confluence.validateAdr(context.ticketId);
          if (validation.found) {
            logger.info(`ADR published (retry): ${validation.pageTitle} (${validation.pageUrl})`, this.name);
          } else {
            logger.warn('ADR still not found after retry', this.name);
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

    // --- Validate ADR contains a Risks section ---
    let adrHasRisks = false;
    if (validation.found && validation.pageId) {
      adrHasRisks = await confluence.checkPageHasRisksSection(validation.pageId);
      logger.info(`ADR risks section: ${adrHasRisks ? 'FOUND' : 'MISSING'}`, this.name);

      if (!adrHasRisks) {
        logger.warn('ADR is missing a Risks section — continuing session to add it', this.name);
        try {
          const riskFixPrompt = [
            `The ADR you published to Confluence is MISSING a Risks & Mitigations section.`,
            ``,
            `You MUST update the ADR at ${validation.pageUrl} to include a "Risks & Mitigations" section (h2 heading).`,
            `For each risk, document:`,
            `  - Risk ID (R-1, R-2, ...)`,
            `  - Description of what could go wrong`,
            `  - Likelihood (Low / Medium / High)`,
            `  - Impact (Low / Medium / High)`,
            `  - ROAM classification (Resolved / Owned / Accepted / Mitigated)`,
            `  - Mitigation strategy`,
            ``,
            `Use confluence_update_page or confluence_append_content to add this section to page ID: ${validation.pageId}`,
          ].join('\n');

          const { sessionId: continuedId } = await client.continueSession(sessionId, riskFixPrompt);
          const retrySession = await client.waitForSessionComplete(continuedId);

          if (retrySession.status === 'completed') {
            adrHasRisks = await confluence.checkPageHasRisksSection(validation.pageId);
            logger.info(`ADR risks section after fix: ${adrHasRisks ? 'FOUND' : 'STILL MISSING'}`, this.name);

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
      infraDiscovery: discovery,
      confluenceValidation: {
        adrPublished: validation.found,
        adrHasRisks,
        pageId: validation.pageId,
        pageUrl: validation.pageUrl,
        pageTitle: validation.pageTitle,
        issues: validation.issues,
      },
    };

    return result;
  }

  private logInfraDiscovery(discovery: InfraDiscovery): void {
    // GitHub (working-dir)
    if (discovery.github.exists) {
      logger.info(`GitHub: ${discovery.github.name} (${discovery.github.visibility}), branch=${discovery.github.defaultBranch}, actions=${discovery.github.hasActions}, protection=${discovery.github.hasBranchProtection}`, this.name);
    } else if (discovery.github.name) {
      logger.warn(`GitHub: ${discovery.github.name} — NOT FOUND`, this.name);
    } else {
      logger.warn('GitHub: no remote configured', this.name);
    }

    // TFC Workspaces (working-dir)
    if (discovery.tfcWorkspaces.length > 0) {
      logger.info(`TFC: ${discovery.tfcWorkspaces.length} workspace(s) connected to repo:`, this.name);
      for (const ws of discovery.tfcWorkspaces) {
        logger.info(`  + ${ws.organization}/${ws.name} (dir: ${ws.workingDirectory ?? 'root'}, auto-apply: ${ws.autoApply})`, this.name);
      }
    } else {
      logger.info('TFC: no workspaces connected to this repo', this.name);
    }

    // TFC Resources
    if (discovery.tfcResources.workspaceFiles.length > 0) {
      logger.info(`TFC resources: ${discovery.tfcResources.workspaceFiles.length} workspace definition(s) found`, this.name);
    } else {
      logger.info('TFC resources: no workspace definitions for this repo', this.name);
    }

    // Additional repos
    if (discovery.additionalRepos.length > 0) {
      logger.info(`Additional repos from initiation: ${discovery.additionalRepos.length}`, this.name);
      for (const repo of discovery.additionalRepos) {
        const status = repo.github.exists ? `EXISTS (${repo.github.visibility})` : 'NOT FOUND';
        const wsCount = repo.tfcWorkspaces.length;
        logger.info(`  + ${repo.repoName}: ${status}, ${wsCount} TFC workspace(s), ${repo.tfcResourceFiles.length} tfc-resources file(s)`, this.name);
      }
    }

    // Initiation workspaces
    if (discovery.initiationWorkspaces.length > 0) {
      logger.info(`Initiation-identified workspaces: ${discovery.initiationWorkspaces.length}`, this.name);
      for (const ws of discovery.initiationWorkspaces) {
        logger.info(`  + ${ws.organization}/${ws.name} — ${ws.purpose} (exists: ${ws.exists ?? 'unknown'})`, this.name);
      }
    }

    // Issues
    for (const issue of discovery.issues) {
      logger.warn(`Discovery issue: ${issue}`, this.name);
    }
  }
}
