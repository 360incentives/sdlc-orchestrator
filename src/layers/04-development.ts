import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { Layer, extractLastAssistantContent, tryParseJson } from './base.js';
import { SYSTEM_PROMPTS } from '../prompts/system-prompts.js';
import { OrchestratorClient } from '../client.js';
import { GitHubClient } from '../github-client.js';
import { JiraClient } from '../jira-client.js';
import { adfDoc, adfH2, adfH3, adfP, adfUl, adfText, adfBold, adfLink, adfBadge, adfRule, statusBadgeColor } from '../jira-adf.js';
import type { AdfBlockNode } from '../jira-adf.js';
import { logger } from '../logger.js';
import type { Step, RunContext, LayerName, LayerResult } from '../types.js';
import type { TfcWorkspaceSpec } from './03-design.js';
import type { PlanningOutput } from './02-planning.js';
import { safeExec } from '../security/command-execution.js';

const PullRequestSchema = z.object({
  url: z.string(),
  number: z.number(),
});

const CommitSchema = z.object({
  sha: z.string(),
  message: z.string(),
});

const FileChangedSchema = z.object({
  path: z.string(),
  action: z.enum(['created', 'modified', 'deleted']),
  description: z.string(),
});

const TestAddedSchema = z.object({
  path: z.string(),
  description: z.string(),
  stories_covered: z.array(z.string()).default([]),
});

const StoryImplementedSchema = z.object({
  key: z.string(),
  summary: z.string(),
  status: z.enum(['implemented', 'partial', 'blocked']),
  notes: z.string().optional(),
});

const DeviationSchema = z.object({
  add_section: z.string(),
  deviation: z.string(),
  reason: z.string(),
});

const StandardFollowedSchema = z.object({
  standard: z.string(),
  how_applied: z.string(),
});

const TfcResourcesPrSchema = z.object({
  url: z.string().nullable().optional(),
  number: z.number().nullable().optional(),
  repo: z.string(),
  branch: z.string().optional(),
  workspaces_defined: z.array(z.string()).default([]),
});

export const DevelopmentOutputSchema = z.object({
  implementation_summary: z.string().min(10),
  branch: z.string().nullish(),
  pull_request: PullRequestSchema.nullish(),
  tfc_resources_pr: TfcResourcesPrSchema.nullish(),
  commits: z.array(CommitSchema).default([]),
  files_changed: z.array(FileChangedSchema).default([]),
  tests_added: z.array(TestAddedSchema).default([]),
  stories_implemented: z.array(StoryImplementedSchema).default([]),
  deviations_from_design: z.array(DeviationSchema).default([]),
  standards_followed: z.array(StandardFollowedSchema).default([]),
  known_limitations: z.array(z.string()).default([]),
});

export type DevelopmentOutput = z.infer<typeof DevelopmentOutputSchema>;

export interface PreFlightResult {
  repoExists: boolean;
  repoName?: string;
  repoUrl?: string;
  hasRemote: boolean;
  defaultBranch?: string;
  hasInfraDir: boolean;
  existingEnvDirs: string[];
  issues: string[];
}

// --- Post-flight validation ---

interface ProofItem {
  check: string;
  passed: boolean;
  evidence: string;
}

interface PostFlightResult {
  passed: boolean;
  critical: string[];    // Must-fix issues → trigger fix session
  warnings: string[];    // Informational → logged but don't block
  proof: ProofItem[];    // Concrete evidence for each check
}

// --- TFC Workspace Provisioning ---

interface TfcProvisioningResult {
  provisioned: boolean;
  branch?: string;
  prNumber?: number;
  prUrl?: string;
  workspacesDefined: string[];
  filesCreated: string[];
  issues: string[];
  skippedDuplicates: string[];
}

const STANDARD_ENVS = ['dev', 'qa', 'stage', 'prod'];
const ENV_TITLES: Record<string, string> = { dev: 'Dev', qa: 'QA', stage: 'Stage', prod: 'Prod' };

export class DevelopmentLayer extends Layer {
  readonly name: LayerName = 'development';
  readonly displayName = 'Development';

  // Typed properties for inter-method state (replaces (this as any) pattern)
  protected _preFlightResult?: PreFlightResult;
  protected _tfcProvisioningResult?: TfcProvisioningResult;

  get requiresStructuredOutput(): boolean {
    return true;
  }

  readonly steps: Step[] = [
    { name: 'pre-flight', description: 'Check GitHub repo and TFC workspace prerequisites' },
    { name: 'context-gathering', description: 'Read ADD, ADR, and Jira stories from Confluence/Jira' },
    { name: 'create-branch', description: 'Create feature branch per ADR branching strategy' },
    { name: 'implement', description: 'Write production code following the ADD' },
    { name: 'write-tests', description: 'Write tests covering stories and ADD verification criteria' },
    { name: 'commit-push', description: 'Commit changes and push feature branch' },
    { name: 'create-pr', description: 'Create pull request via gh CLI' },
    { name: 'update-jira', description: 'Comment on Jira stories with implementation details' },
  ];

  needsConfluence(): boolean {
    return true;
  }

  getSystemPrompt(_context: RunContext): string {
    return SYSTEM_PROMPTS.development;
  }

  getDisallowedTools(): string[] {
    return ['NotebookEdit'];
  }

  validateOutput(output: unknown): DevelopmentOutput {
    return DevelopmentOutputSchema.parse(output);
  }

  /**
   * Pre-flight: check if GitHub repo exists and is configured.
   * Returns findings that get injected into the agent's query.
   */
  private runPreFlightChecks(context: RunContext): PreFlightResult {
    const result: PreFlightResult = {
      repoExists: false,
      hasRemote: false,
      hasInfraDir: false,
      existingEnvDirs: [],
      issues: [],
    };

    const workingDir = context.workingDir;

    // Check if working directory is a git repo
    try {
      safeExec(`git -C "${workingDir}" rev-parse --git-dir`, { workingDir, timeout: 5000 });
    } catch {
      result.issues.push(`Working directory "${workingDir}" is not a git repository`);
      return result;
    }

    // Check for remote origin
    try {
      const remoteUrl = safeExec(`git -C "${workingDir}" remote get-url origin`, { workingDir, timeout: 5000 });
      result.hasRemote = true;

      // Extract repo name from remote URL
      const match = remoteUrl.match(/[:/]([^/]+\/[^/]+?)(?:\.git)?$/);
      if (match) {
        result.repoName = match[1]; // e.g., '360incentives/infrastructure'
        result.repoUrl = `https://github.com/${result.repoName}`;
      }
    } catch {
      result.issues.push('No git remote "origin" configured');
      return result;
    }

    // Check if repo exists on GitHub
    const githubOrg = context.config.github?.org;
    if (result.repoName && githubOrg) {
      try {
        safeExec(`gh repo view "${result.repoName}" --json name 2>/dev/null`, { workingDir, timeout: 10000 });
        result.repoExists = true;
      } catch {
        result.issues.push(`GitHub repo "${result.repoName}" not found — it may need to be created`);
      }
    } else if (result.repoName) {
      // No github config — assume repo exists if remote is set
      result.repoExists = true;
    }

    // Check default branch
    try {
      const defaultBranch = safeExec(
        `git -C "${workingDir}" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's@^refs/remotes/origin/@@'`,
        { workingDir, timeout: 5000 }
      );
      if (defaultBranch) {
        result.defaultBranch = defaultBranch;
      }
    } catch {
      // Not critical — agent can figure it out
    }

    // Check for infra directory structure
    try {
      const infraDir = path.join(workingDir, 'infra');
      const envsDir = path.join(infraDir, 'envs');

      if (fs.existsSync(infraDir)) {
        result.hasInfraDir = true;
        if (fs.existsSync(envsDir)) {
          result.existingEnvDirs = fs.readdirSync(envsDir).filter(d =>
            fs.statSync(path.join(envsDir, d)).isDirectory()
          );
        }
      }

      // Also check for non-standard directory names that should be flagged
      const nonStandardDirs = ['terraform', 'infrastructure', 'environments'];
      for (const dir of nonStandardDirs) {
        if (fs.existsSync(path.join(workingDir, dir))) {
          result.issues.push(
            `Found non-standard directory "${dir}/" — Terraform code MUST use "infra/envs/" and "infra/modules/" convention`
          );
        }
      }
    } catch {
      // Not critical — agent can figure it out
    }

    return result;
  }

  /**
   * Build the query with pre-flight findings injected.
   */
  buildQuery(context: RunContext): string {
    const baseQuery = super.buildQuery(context);
    const preFlight = this.runPreFlightChecks(context);

    // Store for later use in execute()
    this._preFlightResult = preFlight;

    const lines: string[] = [baseQuery, '', '## Pre-flight Check Results'];

    if (preFlight.repoExists) {
      lines.push(`- GitHub repo: ${preFlight.repoName} (exists)`);
      if (preFlight.defaultBranch) {
        lines.push(`- Default branch: ${preFlight.defaultBranch}`);
      }
    } else if (preFlight.hasRemote) {
      lines.push(`- GitHub repo: ${preFlight.repoName} — NOT FOUND on GitHub`);
      lines.push(`- You will need to create this repo before pushing. See the "Infrastructure Provisioning" section in your instructions.`);
    }

    if (preFlight.issues.length > 0) {
      lines.push('');
      lines.push('### Issues detected:');
      for (const issue of preFlight.issues) {
        lines.push(`- ${issue}`);
      }
    }

    // Infra directory structure info
    if (preFlight.hasInfraDir) {
      lines.push('');
      lines.push('### Infrastructure Directory');
      lines.push(`- \`infra/\` directory exists`);
      if (preFlight.existingEnvDirs.length > 0) {
        lines.push(`- Existing environments: ${preFlight.existingEnvDirs.join(', ')}`);
      }
      lines.push('- **Convention**: Terraform code MUST go in `infra/envs/<env>/` (root modules) and `infra/modules/` (shared modules)');
    } else {
      lines.push('');
      lines.push('### Infrastructure Directory');
      lines.push('- No `infra/` directory found — if this repo needs Terraform code, create it at `infra/envs/<env>/` and `infra/modules/`');
      lines.push('- **Convention**: Never use `terraform/`, `infrastructure/`, or `environments/` — always use `infra/envs/` and `infra/modules/`');
    }

    // TFC workspace info
    const tfc = context.config.tfc;
    if (tfc) {
      lines.push('');
      lines.push('### Terraform Cloud');
      lines.push(`- TFC resources repo: ${tfc.resourcesRepoDir}`);
      lines.push(`- TFC organizations: ${Object.keys(tfc.organizations).join(', ')}`);
    }

    // Planning phase artifacts — inject recommended branch name, ADR URL, and workspace plan
    const planningOutput = context.previousResults?.planning?.artifacts?.validatedOutput as PlanningOutput | undefined;
    if (planningOutput) {
      lines.push('', '## Planning Phase Artifacts');
      if (planningOutput.branch_name) {
        lines.push(`- **Recommended branch name**: \`${planningOutput.branch_name}\` — use this exact name when creating your feature branch`);
      }
      if (planningOutput.adr_url) {
        lines.push(`- **ADR (Architecture Decision Record)**: ${planningOutput.adr_url} — read this before implementing; reference it in your PR description`);
      }
      if (planningOutput.tfc_workspaces_needed?.length > 0) {
        const newWs = planningOutput.tfc_workspaces_needed.filter(ws => !ws.already_exists);
        if (newWs.length > 0) {
          lines.push(`- **TFC workspaces to provision** (${newWs.length}): ${newWs.map(ws => `${ws.organization}/${ws.name} (dir: ${ws.working_directory})`).join(', ')}`);
        }
      }
      if (planningOutput.estimated_prs > 1) {
        lines.push(`- **Estimated PRs**: ${planningOutput.estimated_prs} — this work may span multiple pull requests`);
      }
      if (planningOutput.provisioning_gaps?.length > 0) {
        lines.push(`- **Provisioning gaps to resolve**: ${planningOutput.provisioning_gaps.join('; ')}`);
      }
    }

    // Pipeline standards (CI/CD quality gates)
    const standards = context.pipelineStandards;
    if (standards) {
      lines.push('', standards.formatForPrompt('development', context.config.pipelineStandards?.framework));
    }

    // TFC workspace provisioning results (set by execute() before buildQuery runs)
    const tfcProvisioning = this._tfcProvisioningResult as TfcProvisioningResult | undefined;
    if (tfcProvisioning?.provisioned) {
      lines.push('');
      lines.push('### TFC Workspace Provisioning (completed by orchestrator)');
      lines.push(`- Workspaces defined: ${tfcProvisioning.workspacesDefined.join(', ')}`);
      lines.push(`- Files created: ${tfcProvisioning.filesCreated.join(', ')}`);
      if (tfcProvisioning.prNumber) {
        lines.push(`- tfc-resources PR: #${tfcProvisioning.prNumber} (${tfcProvisioning.prUrl})`);
      }
      if (tfcProvisioning.skippedDuplicates.length > 0) {
        lines.push(`- Skipped (already exist): ${tfcProvisioning.skippedDuplicates.join(', ')}`);
      }
      lines.push('- **You do NOT need to create TFC workspace definitions or PRs — the orchestrator has handled this.**');
    } else if (tfcProvisioning && tfcProvisioning.issues.length > 0) {
      lines.push('');
      lines.push('### TFC Workspace Provisioning (ISSUES)');
      for (const issue of tfcProvisioning.issues) {
        lines.push(`- ${issue}`);
      }
      lines.push('- If additional workspaces are needed, document them in `known_limitations`.');
    }

    return lines.join('\n');
  }

  // ── TFC Workspace Provisioning ────────────────────────────────

  /**
   * Resolve TFC workspace specs from prior phase outputs.
   * Tier 1: structured specs from design phase.
   * Tier 2: infer from initiation's tfc_workspaces_identified[].
   */
  private resolveTfcWorkspaceSpecs(context: RunContext): TfcWorkspaceSpec[] {
    // Tier 1: structured specs from design output
    const designOutput = context.previousResults?.design?.artifacts?.validatedOutput as
      { tfc_workspace_specs?: TfcWorkspaceSpec[] } | undefined;

    if (designOutput?.tfc_workspace_specs && designOutput.tfc_workspace_specs.length > 0) {
      logger.info(
        `Using ${designOutput.tfc_workspace_specs.length} workspace spec(s) from design phase`,
        this.name,
      );
      return designOutput.tfc_workspace_specs;
    }

    // Tier 2: infer from initiation output
    logger.info('No workspace specs in design output — attempting fallback from initiation', this.name);
    return this.inferWorkspaceSpecsFromInitiation(context);
  }

  /**
   * Fallback: infer workspace specs from initiation's tfc_workspaces_identified[].
   * Groups by service name (stripping env suffixes) and detects working dir pattern.
   * WARNING: cannot infer IAM role ARN patterns — generated defs will be incomplete.
   */
  private inferWorkspaceSpecsFromInitiation(context: RunContext): TfcWorkspaceSpec[] {
    const initiationOutput = context.previousResults?.initiation?.artifacts?.validatedOutput as {
      tfc_workspaces_identified?: Array<{ name: string; organization: string; purpose: string; exists?: boolean }>;
    } | undefined;

    const identified = initiationOutput?.tfc_workspaces_identified ?? [];
    if (identified.length === 0) return [];

    // Filter to workspaces that don't already exist
    const newWorkspaces = identified.filter(ws => ws.exists !== true);
    if (newWorkspaces.length === 0) return [];

    // Group by service: strip env suffix to find base name
    const envSuffixes = ['-dev', '-qa', '-stage', '-staging', '-prod'];
    const serviceGroups = new Map<string, { org: string; envs: string[] }>();

    for (const ws of newWorkspaces) {
      let baseName = ws.name;
      let env: string | undefined;

      for (const suffix of envSuffixes) {
        if (ws.name.endsWith(suffix)) {
          baseName = ws.name.slice(0, -suffix.length);
          env = suffix.slice(1);
          if (env === 'staging') env = 'stage';
          break;
        }
      }

      if (!serviceGroups.has(baseName)) {
        serviceGroups.set(baseName, { org: ws.organization, envs: [] });
      }
      if (env) {
        serviceGroups.get(baseName)!.envs.push(env);
      }
    }

    // Determine repo name from working directory
    let repoName: string | undefined;
    try {
      const remoteUrl = safeExec(`git -C "${context.workingDir}" remote get-url origin`, { workingDir: context.workingDir, timeout: 5000 });
      const match = remoteUrl.match(/[:/]([^/]+\/[^/]+?)(?:\.git)?$/);
      repoName = match?.[1];
    } catch { /* not critical */ }

    if (!repoName) return [];

    // Detect subdirectories within env dirs (e.g., infra/envs/dev/consumer/)
    const envsDir = path.join(context.workingDir, 'infra', 'envs');
    let subdirectories: string[] = [];
    if (fs.existsSync(envsDir)) {
      const devDir = path.join(envsDir, 'dev');
      if (fs.existsSync(devDir)) {
        subdirectories = fs.readdirSync(devDir)
          .filter(d => fs.statSync(path.join(devDir, d)).isDirectory());
      }
    }

    const specs: TfcWorkspaceSpec[] = [];

    for (const [serviceName, group] of serviceGroups) {
      // Try to match service name to a subdirectory
      const serviceShort = serviceName.split('-').pop() ?? serviceName;
      const matchingSubdir = subdirectories.find(d =>
        d === serviceShort || serviceName.includes(d),
      );

      const workDirPattern = matchingSubdir
        ? `infra/envs/{env}/${matchingSubdir}`
        : `infra/envs/{env}`;

      specs.push({
        service_name: serviceName,
        organization: group.org,
        project: 'Default Project',
        vcs_repo_id: repoName,
        working_directory_pattern: workDirPattern,
        aws_region: 'us-east-1',
        extra_env_vars: {},
        auto_apply: false,
        environments: group.envs.length > 0
          ? [...new Set(group.envs)]
          : STANDARD_ENVS,
      });
    }

    if (specs.length > 0) {
      logger.warn(
        `Inferred ${specs.length} workspace spec(s) from initiation — WARNING: missing IAM role patterns. ` +
        `Generated workspace definitions will NOT include TFC_AWS_RUN_ROLE_ARN. ` +
        `Manual review of the tfc-resources PR is recommended.`,
        this.name,
      );
    }

    return specs;
  }

  /**
   * Scan tfc-resources on disk for existing workspace module definitions.
   * Returns a map: workspace-name → { file, moduleName } for duplicates.
   */
  private detectExistingWorkspaces(
    tfcRepoDir: string,
    specs: TfcWorkspaceSpec[],
  ): Map<string, { file: string; moduleName: string }> {
    const existing = new Map<string, { file: string; moduleName: string }>();

    for (const spec of specs) {
      const wsDir = path.join(tfcRepoDir, spec.organization, 'workspaces');
      if (!fs.existsSync(wsDir)) continue;

      const tfFiles = fs.readdirSync(wsDir).filter(f => f.endsWith('.tf'));

      for (const tfFile of tfFiles) {
        const content = fs.readFileSync(path.join(wsDir, tfFile), 'utf-8');

        for (const env of (spec.environments ?? STANDARD_ENVS)) {
          const wsName = `${spec.service_name}-${env}`;
          const moduleName = `${spec.service_name.replace(/-/g, '_')}_${env}`;

          // Check by module name
          const moduleRegex = new RegExp(`^module\\s+"${moduleName}"\\s*\\{`, 'm');
          if (moduleRegex.test(content)) {
            existing.set(wsName, { file: tfFile, moduleName });
            continue;
          }

          // Check by workspace name attribute
          const nameRegex = new RegExp(`name\\s*=\\s*"${wsName}"`, 'm');
          if (nameRegex.test(content)) {
            existing.set(wsName, { file: tfFile, moduleName });
          }
        }
      }
    }

    return existing;
  }

  /**
   * Generate HCL content for a workspace .tf file from a spec.
   * Produces one module block per environment.
   */
  private generateWorkspaceTf(spec: TfcWorkspaceSpec): string {
    const envs = spec.environments ?? STANDARD_ENVS;
    const blocks: string[] = [];

    const header = `# ${spec.service_name} workspaces for ${spec.organization} organization\n` +
      `# Generated by SDLC Orchestrator`;

    for (const env of envs) {
      const moduleName = spec.service_name.replace(/-/g, '_') + '_' + env;
      const wsName = `${spec.service_name}-${env}`;
      const envTitle = ENV_TITLES[env] ?? env.charAt(0).toUpperCase() + env.slice(1);
      const workDir = spec.working_directory_pattern.replace(/\{env\}/g, env);

      const description = spec.description_pattern
        ? spec.description_pattern.replace(/\{env\}/g, env).replace(/\{Env\}/g, envTitle)
        : `${spec.service_name} - ${envTitle} environment`;

      // Resolve IAM role
      let iamRole = '';
      if (spec.iam_role_overrides?.[env]) {
        iamRole = spec.iam_role_overrides[env];
      } else if (spec.iam_role_pattern) {
        iamRole = spec.iam_role_pattern.replace(/\{env\}/g, env);
      }

      // Build env_vars
      const envVars: Record<string, string> = {};
      if (iamRole) {
        envVars['TFC_AWS_RUN_ROLE_ARN'] = iamRole;
      }
      envVars['AWS_REGION'] = spec.aws_region ?? 'us-east-1';
      if (spec.extra_env_vars) {
        for (const [k, v] of Object.entries(spec.extra_env_vars)) {
          envVars[k] = v;
        }
      }

      const maxKeyLen = Math.max(...Object.keys(envVars).map(k => k.length));
      const envVarLines = Object.entries(envVars)
        .map(([k, v]) => `    ${k.padEnd(maxKeyLen)} = "${v}"`)
        .join('\n');

      const lines = [
        `# ${envTitle} environment`,
        `module "${moduleName}" {`,
        `  source = "../../modules/workspace"`,
        ``,
        `  organization      = "${spec.organization}"`,
        `  project           = "${spec.project ?? 'Default Project'}"`,
        `  name              = "${wsName}"`,
        `  description       = "${description}"`,
        `  vcs_repo_id       = "${spec.vcs_repo_id}"`,
        `  working_directory = "${workDir}"`,
      ];

      if (spec.auto_apply) {
        lines.push(`  auto_apply        = true`);
      }

      lines.push(
        ``,
        `  env_vars = {`,
        envVarLines,
        `  }`,
        `}`,
      );

      blocks.push(lines.join('\n'));
    }

    return header + '\n\n' + blocks.join('\n\n') + '\n';
  }

  /**
   * Provision TFC workspace definitions in tfc-resources.
   * Creates .tf files, commits, pushes, and opens a PR.
   * Idempotent — safe to re-run.
   */
  private async provisionTfcWorkspaces(
    context: RunContext,
    specs: TfcWorkspaceSpec[],
  ): Promise<TfcProvisioningResult> {
    const result: TfcProvisioningResult = {
      provisioned: false,
      workspacesDefined: [],
      filesCreated: [],
      issues: [],
      skippedDuplicates: [],
    };

    const tfcConfig = context.config.tfc;
    if (!tfcConfig?.resourcesRepoDir || specs.length === 0) {
      return result;
    }

    const tfcRepoDir = tfcConfig.resourcesRepoDir;
    if (!fs.existsSync(tfcRepoDir)) {
      result.issues.push(`tfc-resources repo not found at ${tfcRepoDir}`);
      return result;
    }

    // Ensure tfc-resources is on a clean main branch before anything else
    try {
      safeExec(
        `git -C "${tfcRepoDir}" fetch origin main && git -C "${tfcRepoDir}" checkout main && git -C "${tfcRepoDir}" pull origin main`,
        { workingDir: tfcRepoDir, timeout: 30000 }
      );
    } catch (err) {
      result.issues.push(`Failed to update tfc-resources main branch: ${err instanceof Error ? err.message : err}`);
      return result;
    }

    // Create feature branch from main (or reset existing branch to main)
    const branchName = `feature/${context.ticketId}-tfc-workspaces`;
    try {
      safeExec(`git -C "${tfcRepoDir}" checkout -b "${branchName}"`, { workingDir: tfcRepoDir, timeout: 10000 });
    } catch {
      // Branch already exists — check it out and reset to main to avoid stale content
      try {
        safeExec(`git -C "${tfcRepoDir}" checkout "${branchName}"`, { workingDir: tfcRepoDir, timeout: 10000 });
        safeExec(`git -C "${tfcRepoDir}" reset --hard main`, { workingDir: tfcRepoDir, timeout: 10000 });
        logger.info(`Branch ${branchName} already existed — reset to main`, this.name);
      } catch (err) {
        result.issues.push(`Failed to create/checkout branch ${branchName}: ${err instanceof Error ? err.message : err}`);
        return result;
      }
    }
    result.branch = branchName;

    // Duplicate detection: scan .tf files on the current branch (after checkout)
    const existingWorkspaces = this.detectExistingWorkspaces(tfcRepoDir, specs);

    // Filter specs to only environments that need creation
    const specsToCreate: Array<{ spec: TfcWorkspaceSpec; newEnvs: string[] }> = [];

    for (const spec of specs) {
      const newEnvs: string[] = [];
      for (const env of (spec.environments ?? STANDARD_ENVS)) {
        const wsName = `${spec.service_name}-${env}`;
        if (existingWorkspaces.has(wsName)) {
          result.skippedDuplicates.push(wsName);
          logger.info(`Workspace "${wsName}" already defined in ${existingWorkspaces.get(wsName)!.file} — skipping`, this.name);
        } else {
          newEnvs.push(env);
        }
      }

      if (newEnvs.length > 0) {
        specsToCreate.push({
          spec: { ...spec, environments: newEnvs },
          newEnvs,
        });
      }
    }

    if (specsToCreate.length === 0) {
      logger.info('All workspace definitions already exist — nothing to provision', this.name);
      result.provisioned = true;
      // Still check for existing PR
      const existingPr = new GitHubClient().findPr('360incentives/tfc-resources', context.ticketId);
      if (existingPr) {
        result.prNumber = existingPr.number;
        result.prUrl = existingPr.url;
      }
      return result;
    }

    // Generate and write .tf files
    for (const { spec } of specsToCreate) {
      const wsDir = path.join(tfcRepoDir, spec.organization, 'workspaces');

      if (!fs.existsSync(wsDir)) {
        fs.mkdirSync(wsDir, { recursive: true });
      }

      const fileName = `${spec.service_name}.tf`;
      const filePath = path.join(wsDir, fileName);
      const tfContent = this.generateWorkspaceTf(spec);

      // Write the file (overwrite if it exists — duplicates were already filtered)
      fs.writeFileSync(filePath, tfContent);

      result.filesCreated.push(path.relative(tfcRepoDir, filePath));

      for (const env of (spec.environments ?? STANDARD_ENVS)) {
        result.workspacesDefined.push(`${spec.service_name}-${env}`);
      }
    }

    // Validate generated files: scan for duplicate module names across all .tf files per org
    for (const { spec } of specsToCreate) {
      const wsDir = path.join(tfcRepoDir, spec.organization, 'workspaces');
      if (!fs.existsSync(wsDir)) continue;

      const moduleNames = new Map<string, string>(); // moduleName → file
      const tfFiles = fs.readdirSync(wsDir).filter(f => f.endsWith('.tf'));

      for (const tfFile of tfFiles) {
        const content = fs.readFileSync(path.join(wsDir, tfFile), 'utf-8');
        const moduleRegex = /^module\s+"([^"]+)"\s*\{/gm;
        let match;
        while ((match = moduleRegex.exec(content)) !== null) {
          const modName = match[1];
          if (moduleNames.has(modName)) {
            const prevFile = moduleNames.get(modName)!;
            const errMsg = `Duplicate module "${modName}" found in ${spec.organization}/workspaces/${tfFile} (also in ${prevFile})`;
            logger.error(errMsg, this.name);
            result.issues.push(errMsg);
          } else {
            moduleNames.set(modName, tfFile);
          }
        }
      }
    }

    if (result.issues.length > 0) {
      logger.error('TFC workspace validation failed — aborting commit', this.name);
      return result;
    }

    // Stage and check if there's anything to commit
    try {
      safeExec(`git -C "${tfcRepoDir}" add -A`, { workingDir: tfcRepoDir, timeout: 10000 });

      const status = safeExec(`git -C "${tfcRepoDir}" status --porcelain`, { workingDir: tfcRepoDir, timeout: 5000 }).trim();

      if (!status) {
        logger.info('No changes to commit in tfc-resources — files may already be up to date', this.name);
        const existingPr = new GitHubClient().findPr('360incentives/tfc-resources', context.ticketId);
        if (existingPr) {
          result.prNumber = existingPr.number;
          result.prUrl = existingPr.url;
        }
        result.provisioned = true;
        return result;
      }

      safeExec(
        `git -C "${tfcRepoDir}" commit -m "feat(${context.ticketId}): add TFC workspace definitions"`,
        { workingDir: tfcRepoDir, timeout: 15000 }
      );
    } catch (err) {
      result.issues.push(`Failed to commit tfc-resources changes: ${err instanceof Error ? err.message : err}`);
      return result;
    }

    // Push (force-with-lease since branch may have been reset to main)
    try {
      safeExec(
        `git -C "${tfcRepoDir}" push --force-with-lease -u origin "${branchName}"`,
        { workingDir: tfcRepoDir, timeout: 30000 }
      );
    } catch (err) {
      result.issues.push(`Failed to push tfc-resources branch: ${err instanceof Error ? err.message : err}`);
      return result;
    }

    // Create PR
    try {
      const wsListMd = result.workspacesDefined.map(ws => `- ${ws}`).join('\n');
      const prJson = safeExec(
        `gh pr create --repo "360incentives/tfc-resources" ` +
        `--title "${context.ticketId}: TFC workspace definitions" ` +
        `--body "$(cat <<'PRBODY'\nCreates TFC workspaces for ${context.ticketId} across environments.\n\nWorkspaces created:\n${wsListMd}\n\nRelated epic: ${context.ticketId}\nGenerated by SDLC Orchestrator development phase.\nPRBODY\n)" ` +
        `--json number,url`,
        { workingDir: tfcRepoDir, timeout: 30000 }
      ).trim();

      const pr = JSON.parse(prJson);
      result.prNumber = pr.number;
      result.prUrl = pr.url;
      logger.info(`tfc-resources PR created: #${pr.number} (${pr.url})`, this.name);
    } catch {
      // PR may already exist
      const existingPr = new GitHubClient().findPr('360incentives/tfc-resources', context.ticketId);
      if (existingPr) {
        result.prNumber = existingPr.number;
        result.prUrl = existingPr.url;
        logger.info(`tfc-resources PR already exists: #${existingPr.number}`, this.name);
      } else {
        result.issues.push('Failed to create tfc-resources PR and no existing PR found');
      }
    }

    result.provisioned = true;
    return result;
  }

  /**
   * Top-level provisioning entry point: resolve specs and provision.
   */
  private async runTfcProvisioning(context: RunContext): Promise<TfcProvisioningResult> {
    const specs = this.resolveTfcWorkspaceSpecs(context);

    if (specs.length === 0) {
      logger.info('No TFC workspace specs found — skipping provisioning', this.name);
      return {
        provisioned: false,
        workspacesDefined: [],
        filesCreated: [],
        issues: [],
        skippedDuplicates: [],
      };
    }

    logger.info(`Found ${specs.length} TFC workspace spec(s) — provisioning...`, this.name);
    return this.provisionTfcWorkspaces(context, specs);
  }

  /**
   * Ensure the working directory has a usable git state before the agent starts.
   * Fetches origin, detects orphan branches, and resets to origin/main if needed.
   * This prevents the agent from accidentally creating orphan branches.
   */
  private prepareGitState(workingDir: string, _ticketId: string): void {
    const git = (cmd: string) =>
      safeExec(`git -C "${workingDir}" ${cmd}`, { workingDir, timeout: 30000 });

    // 1. Fetch latest remote state
    try {
      git('fetch origin');
      logger.info('Fetched origin', this.name);
    } catch (err) {
      logger.warn(`git fetch origin failed: ${err instanceof Error ? err.message : err}`, this.name);
      return; // Can't proceed without remote state
    }

    // 2. Check current branch
    let currentBranch = '';
    try {
      currentBranch = git('branch --show-current');
    } catch { /* detached HEAD */ }

    // 3. Check if current HEAD shares history with origin/main
    let isOrphan = false;
    try {
      git('merge-base --is-ancestor origin/main HEAD');
      // HEAD descends from origin/main — good state
    } catch {
      try {
        git('merge-base origin/main HEAD');
        // They share a common ancestor — acceptable
      } catch {
        // No shared history — orphan branch
        isOrphan = true;
      }
    }

    if (isOrphan && currentBranch) {
      logger.warn(
        `Branch "${currentBranch}" is an orphan (no shared history with origin/main) — cleaning up`,
        this.name,
      );

      // Delete the orphan branch from remote if it exists
      try {
        git(`push origin --delete "${currentBranch}"`);
        logger.info(`Deleted orphan remote branch: ${currentBranch}`, this.name);
      } catch { /* may not exist on remote */ }

      // Detach HEAD to origin/main, then delete the local orphan branch
      try {
        git('checkout --detach origin/main');
        git(`branch -D "${currentBranch}"`);
        logger.info(`Deleted orphan local branch: ${currentBranch}`, this.name);
      } catch (err) {
        logger.warn(`Could not delete orphan branch: ${err instanceof Error ? err.message : err}`, this.name);
      }
    } else if (!currentBranch) {
      // Detached HEAD — move to origin/main
      try {
        git('checkout --detach origin/main');
        logger.info('Reset detached HEAD to origin/main', this.name);
      } catch { /* not critical */ }
    }

    // 4. Ensure origin/main ref is available for the agent to branch from
    try {
      git('rev-parse origin/main');
      logger.info('origin/main is available for branching', this.name);
    } catch {
      logger.warn('origin/main ref not found — agent may have trouble branching', this.name);
    }
  }

  async execute(client: OrchestratorClient, context: RunContext): Promise<LayerResult> {
    // --- Pre-agent: Ensure git state is clean ---
    this.prepareGitState(context.workingDir, context.ticketId);

    // --- Pre-agent: Provision TFC workspaces ---
    const tfcProvisioningResult = await this.runTfcProvisioning(context);
    this._tfcProvisioningResult = tfcProvisioningResult;

    if (tfcProvisioningResult.provisioned) {
      logger.info(
        `TFC workspaces provisioned: ${tfcProvisioningResult.workspacesDefined.length} workspace(s), PR #${tfcProvisioningResult.prNumber ?? 'N/A'}`,
        this.name,
      );
      if (tfcProvisioningResult.skippedDuplicates.length > 0) {
        logger.info(
          `Skipped ${tfcProvisioningResult.skippedDuplicates.length} existing workspace(s): ${tfcProvisioningResult.skippedDuplicates.join(', ')}`,
          this.name,
        );
      }
    }

    for (const issue of tfcProvisioningResult.issues) {
      logger.warn(`TFC provisioning issue: ${issue}`, this.name);
    }

    // Pre-flight runs during buildQuery() which is called by super.execute()
    const result = await super.execute(client, context);

    if (!result.success) {
      return result;
    }

    const preFlight = this._preFlightResult as PreFlightResult | undefined;
    if (preFlight) {
      logger.info(
        `Pre-flight: repo=${preFlight.repoExists ? 'exists' : 'missing'}, remote=${preFlight.hasRemote}, issues=${preFlight.issues.length}`,
        this.name
      );
    }

    const sessionId = result.sessionIds[0];
    const output = result.artifacts?.validatedOutput as DevelopmentOutput | undefined;

    // --- Run comprehensive post-flight checks ---
    logger.info('Running post-flight validation...', this.name);
    const postFlight = this.runPostFlightChecks(context, output);

    this.logPostFlightResult(postFlight);

    // --- Retry if critical issues found ---
    if (postFlight.critical.length > 0) {
      logger.info('Continuing session to fix critical issues...', this.name);

      try {
        const fixPrompt = this.buildPostFlightFixPrompt(postFlight, context);
        const { sessionId: continuedId } = await client.continueSession(sessionId, fixPrompt);
        const retrySession = await client.waitForSessionComplete(continuedId);

        if (retrySession.status === 'completed') {
          // Re-parse agent output from the fix session (don't use stale original)
          let retryOutput = result.artifacts?.validatedOutput as DevelopmentOutput | undefined;
          try {
            const messages = await client.getSessionMessages(continuedId);
            const lastMsg = extractLastAssistantContent(messages);
            const parsed = tryParseJson(lastMsg);
            if (parsed !== undefined) {
              retryOutput = DevelopmentOutputSchema.parse(parsed);
              // Update the validated output in artifacts
              result.artifacts = { ...result.artifacts, validatedOutput: retryOutput };
            }
          } catch {
            // Keep original output if re-parsing fails
            logger.info('Could not re-parse fix session output — using original', this.name);
          }

          const retryPostFlight = this.runPostFlightChecks(context, retryOutput);
          this.logPostFlightResult(retryPostFlight, true);

          // Merge proof from retry into original
          for (const p of retryPostFlight.proof) {
            const idx = postFlight.proof.findIndex(orig => orig.check === p.check);
            if (idx >= 0) postFlight.proof[idx] = p;
            else postFlight.proof.push(p);
          }

          // Update critical/warnings
          postFlight.critical = retryPostFlight.critical;
          postFlight.warnings = retryPostFlight.warnings;
          postFlight.passed = retryPostFlight.passed;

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

    // --- Check for blocked stories ---
    const blockedStories = output?.stories_implemented?.filter(s => s.status === 'blocked') ?? [];
    if (blockedStories.length > 0) {
      logger.warn(`${blockedStories.length} stories blocked — human review recommended`, this.name);
      for (const s of blockedStories) {
        logger.warn(`  ⊘ ${s.key}: ${s.notes ?? 'no details'}`, this.name);
      }
    }

    // --- Post structured Jira comments to each story ---
    const jiraCommentsPosted = await this.postStoryComments(context, output);

    const branchName = output?.branch;
    const pr = output?.pull_request;

    // Resolve tfc_resources_pr: prefer orchestrator-provisioned, fall back to agent output
    let tfcResourcesPr = output?.tfc_resources_pr;
    if (!tfcResourcesPr && tfcProvisioningResult.provisioned && tfcProvisioningResult.prNumber) {
      tfcResourcesPr = {
        url: tfcProvisioningResult.prUrl ?? '',
        number: tfcProvisioningResult.prNumber,
        repo: '360incentives/tfc-resources',
        branch: tfcProvisioningResult.branch,
        workspaces_defined: tfcProvisioningResult.workspacesDefined,
      };
    }

    result.artifacts = {
      ...result.artifacts,
      requiresHumanReview: blockedStories.length > 0 || !postFlight.passed || postFlight.critical.length > 0,
      preFlightResult: preFlight,
      postFlightResult: postFlight,
      tfcProvisioning: tfcProvisioningResult,
      developmentValidation: {
        branch: branchName,
        prUrl: pr?.url,
        prNumber: pr?.number,
        tfcResourcesPr: tfcResourcesPr ?? undefined,
        filesChanged: output?.files_changed?.length ?? 0,
        testsAdded: output?.tests_added?.length ?? 0,
        storiesImplemented: output?.stories_implemented?.length ?? 0,
        storiesBlocked: blockedStories.length,
        deviations: output?.deviations_from_design?.length ?? 0,
        jiraCommentsPosted,
        issues: postFlight.critical,
        warnings: postFlight.warnings,
        proof: postFlight.proof,
      },
    };

    return result;
  }

  // ── Post-flight validation ─────────────────────────────────────

  /**
   * Run comprehensive post-flight checks with concrete proof.
   * Verifies the agent's claims against the actual state of the repo, git, GitHub, and Jira.
   */
  private runPostFlightChecks(context: RunContext, output: DevelopmentOutput | undefined): PostFlightResult {
    const critical: string[] = [];
    const warnings: string[] = [];
    const proof: ProofItem[] = [];

    const workingDir = context.workingDir;

    // ── 1. Directory convention ──────────────────────────────────
    const nonStandardDirs = ['terraform', 'infrastructure', 'environments'];
    for (const dir of nonStandardDirs) {
      if (fs.existsSync(path.join(workingDir, dir))) {
        critical.push(
          `Non-standard directory "${dir}/" created — Terraform code must use "infra/envs/" and "infra/modules/". Move the contents to the correct location.`
        );
        proof.push({ check: `no-non-standard-dir:${dir}`, passed: false, evidence: `${dir}/ exists on disk` });
      }
    }

    // ── 2. Environment completeness ──────────────────────────────
    // Accept common aliases: stage/staging are equivalent
    const requiredEnvs = context.pipelineStandards?.getDeploymentEnvironments() ?? [
      { canonical: 'dev', aliases: ['dev'] },
      { canonical: 'qa', aliases: ['qa'] },
      { canonical: 'stage', aliases: ['stage', 'staging'] },
      { canonical: 'prod', aliases: ['prod', 'production'] },
    ];
    const envsDir = path.join(workingDir, 'infra', 'envs');
    if (fs.existsSync(envsDir)) {
      const actualEnvDirs = fs.readdirSync(envsDir).filter((d: string) =>
        fs.statSync(path.join(envsDir, d)).isDirectory()
      );
      for (const env of requiredEnvs) {
        const matchedDir = env.aliases.find(a => actualEnvDirs.includes(a));
        const exists = !!matchedDir;
        proof.push({
          check: `env-dir:${env.canonical}`,
          passed: exists,
          evidence: exists ? `infra/envs/${matchedDir}/ exists` : `infra/envs/${env.canonical}/ NOT found (also checked: ${env.aliases.join(', ')})`,
        });
        if (!exists) {
          critical.push(`Missing required environment directory: infra/envs/${env.canonical}/. All four environments (dev, qa, stage/staging, prod) are required.`);
        }
      }
    } else {
      // Check if infra code was expected (has modules)
      const modulesDir = path.join(workingDir, 'infra', 'modules');
      if (fs.existsSync(modulesDir)) {
        critical.push('infra/modules/ exists but infra/envs/ is missing — environment directories are required');
        proof.push({ check: 'env-dir-exists', passed: false, evidence: 'infra/envs/ directory not found but infra/modules/ exists' });
      }
    }

    // ── 3. Module structure (variables.tf, outputs.tf, and at least one resource .tf) ──
    // Note: main.tf is conventional but not required — many modules split resources
    // into descriptive files (ecs.tf, iam.tf, sg.tf, etc.) which is equally valid.
    const modulesDir = path.join(workingDir, 'infra', 'modules');
    if (fs.existsSync(modulesDir)) {
      const modules = fs.readdirSync(modulesDir).filter((d: string) =>
        fs.statSync(path.join(modulesDir, d)).isDirectory()
      );

      for (const mod of modules) {
        const modPath = path.join(modulesDir, mod);
        const modFiles = fs.readdirSync(modPath);
        const tfFiles = modFiles.filter((f: string) => f.endsWith('.tf'));
        const issues: string[] = [];

        // Must have at least one .tf file with resources/data
        if (tfFiles.length === 0) {
          issues.push('no .tf files found');
        }

        // variables.tf and outputs.tf are expected (warn, not critical)
        if (!modFiles.includes('variables.tf')) {
          issues.push('missing variables.tf');
        }
        if (!modFiles.includes('outputs.tf')) {
          issues.push('missing outputs.tf');
        }

        const passed = tfFiles.length > 0;
        proof.push({
          check: `module-structure:${mod}`,
          passed,
          evidence: passed
            ? `infra/modules/${mod}/ has ${tfFiles.length} .tf files: ${tfFiles.join(', ')}`
            : `infra/modules/${mod}/ ${issues.join(', ')} (has: ${modFiles.join(', ')})`,
        });
        if (!passed) {
          critical.push(`Module "infra/modules/${mod}/" has no .tf files — expected at least one resource definition`);
        } else if (issues.length > 0) {
          warnings.push(`Module "infra/modules/${mod}/": ${issues.join(', ')} (non-blocking)`);
        }
      }
    }

    // ── 4. Git branch verification ───────────────────────────────
    const branchName = output?.branch;
    if (branchName) {
      try {
        const remoteBranches = safeExec(
          `git -C "${workingDir}" ls-remote --heads origin "${branchName}"`,
          { workingDir, timeout: 10000 }
        );

        const pushed = remoteBranches.length > 0;
        proof.push({
          check: 'branch-pushed',
          passed: pushed,
          evidence: pushed
            ? `Branch "${branchName}" found on remote: ${remoteBranches.split('\t')[0]?.slice(0, 12)}`
            : `Branch "${branchName}" NOT found on remote origin`,
        });
        if (!pushed) {
          critical.push(`Branch "${branchName}" not found on remote — push with: git push -u origin ${branchName}`);
        }
      } catch {
        critical.push(`Could not verify branch "${branchName}" on remote`);
        proof.push({ check: 'branch-pushed', passed: false, evidence: 'git ls-remote failed' });
      }

      // Check branch has commits ahead of default branch
      try {
        const defaultBranch = this._preFlightResult?.defaultBranch ?? 'main';
        const aheadBehind = safeExec(
          `git -C "${workingDir}" rev-list --left-right --count origin/${defaultBranch}...${branchName} 2>/dev/null`,
          { workingDir, timeout: 10000 }
        );
        const [behind, ahead] = aheadBehind.split('\t').map(Number);
        proof.push({
          check: 'branch-has-commits',
          passed: ahead > 0,
          evidence: `Branch is ${ahead} commit(s) ahead of ${defaultBranch}, ${behind} behind`,
        });
        if (ahead === 0) {
          warnings.push(`Branch "${branchName}" has no commits ahead of ${defaultBranch}`);
        }
      } catch { /* not critical */ }

      // Count actual files changed on branch vs main
      try {
        const defaultBranch = this._preFlightResult?.defaultBranch ?? 'main';
        const diffStat = safeExec(
          `git -C "${workingDir}" diff --stat origin/${defaultBranch}...${branchName} 2>/dev/null`,
          { workingDir, timeout: 10000 }
        );
        const lastLine = diffStat.split('\n').pop() ?? '';
        const filesMatch = lastLine.match(/(\d+) files? changed/);
        const actualFilesChanged = filesMatch ? parseInt(filesMatch[1], 10) : 0;
        const claimedFiles = output?.files_changed?.length ?? 0;

        proof.push({
          check: 'files-changed-count',
          passed: actualFilesChanged > 0,
          evidence: `Git diff: ${actualFilesChanged} files changed (agent claimed ${claimedFiles})`,
        });

        if (actualFilesChanged === 0) {
          warnings.push('Git diff shows 0 files changed on branch — agent may not have committed');
        }
      } catch { /* not critical */ }
    } else {
      critical.push('No branch name in output — agent did not create a feature branch');
      proof.push({ check: 'branch-pushed', passed: false, evidence: 'No branch name in agent output' });
    }

    // ── 5. PR verification via gh CLI ────────────────────────────
    const pr = output?.pull_request;
    const preFlight = this._preFlightResult as PreFlightResult | undefined;
    const hasPr = pr?.url && pr?.number && pr.number > 0;
    if (hasPr && preFlight?.repoName) {
      try {
        const prJson = safeExec(
          `gh pr view ${pr.number} --repo "${preFlight.repoName}" --json state,title,body,headRefName,baseRefName 2>/dev/null`,
          { workingDir, timeout: 15000 }
        );
        const prData = JSON.parse(prJson);

        proof.push({
          check: 'pr-exists',
          passed: true,
          evidence: `PR #${pr.number} exists: "${prData.title}" (${prData.state}) — ${prData.headRefName} → ${prData.baseRefName}`,
        });

        // Check PR state
        if (prData.state !== 'OPEN') {
          warnings.push(`PR #${pr.number} state is ${prData.state} (expected OPEN)`);
        }

        // Check PR body references ticket and ADD
        const body = (prData.body ?? '') as string;
        const hasTicketRef = body.includes(context.ticketId);
        const hasAddRef = body.toLowerCase().includes('confluence') || body.toLowerCase().includes('add-');
        proof.push({
          check: 'pr-body-references',
          passed: hasTicketRef,
          evidence: `PR body: ticket ref=${hasTicketRef}, ADD ref=${hasAddRef}`,
        });
        if (!hasTicketRef) {
          warnings.push(`PR body does not reference ticket ${context.ticketId}`);
        }
      } catch {
        critical.push(`PR #${pr.number} could not be verified via gh CLI — create it with: gh pr create`);
        proof.push({ check: 'pr-exists', passed: false, evidence: 'gh pr view failed' });
      }
    } else {
      const reason = pr?.url
        ? `Agent reported PR URL "${pr.url}" but number is ${pr?.number ?? 'missing'} — no valid PR was created`
        : 'No pull request created — agent must create a PR with gh pr create';
      critical.push(reason);
      proof.push({ check: 'pr-exists', passed: false, evidence: reason });
    }

    // ── 6. Test files exist on disk ──────────────────────────────
    const claimedTests = output?.tests_added ?? [];
    if (claimedTests.length > 0) {
      let testsFound = 0;
      let testsMissing = 0;
      for (const test of claimedTests) {
        const testPath = path.join(workingDir, test.path);
        const exists = fs.existsSync(testPath);
        if (exists) testsFound++;
        else testsMissing++;

        proof.push({
          check: `test-file:${test.path}`,
          passed: exists,
          evidence: exists
            ? `${test.path} exists (${fs.statSync(testPath).size} bytes)`
            : `${test.path} NOT found on disk`,
        });
      }
      if (testsMissing > 0) {
        critical.push(`${testsMissing} test file(s) claimed by agent do not exist on disk`);
      }
    } else {
      warnings.push('No test files reported by agent');
      proof.push({ check: 'tests-exist', passed: false, evidence: 'Agent reported 0 tests_added' });
    }

    // ── 7. Story coverage vs initiation ──────────────────────────
    const initiationResult = context.previousResults['initiation'];
    const initiationOutput = initiationResult?.artifacts?.validatedOutput as Record<string, unknown> | undefined;
    const storiesCreated = initiationOutput?.stories_created as Array<{ key: string; summary: string }> | undefined;

    if (storiesCreated && storiesCreated.length > 0) {
      const implementedKeys = new Set((output?.stories_implemented ?? []).map(s => s.key));
      const missingStories: string[] = [];

      for (const story of storiesCreated) {
        const covered = implementedKeys.has(story.key);
        proof.push({
          check: `story-covered:${story.key}`,
          passed: covered,
          evidence: covered
            ? `${story.key} implemented (${output?.stories_implemented?.find(s => s.key === story.key)?.status})`
            : `${story.key} "${story.summary}" NOT in stories_implemented`,
        });
        if (!covered) {
          missingStories.push(`${story.key}: ${story.summary}`);
        }
      }

      if (missingStories.length > 0) {
        critical.push(
          `${missingStories.length} story(s) from initiation not addressed:\n${missingStories.map(s => `  - ${s}`).join('\n')}`
        );
      }

      proof.push({
        check: 'story-coverage-summary',
        passed: missingStories.length === 0,
        evidence: `${implementedKeys.size}/${storiesCreated.length} stories covered`,
      });
    }

    // ── 8. TFC workspace definitions ─────────────────────────────
    const tfcProvisioning = this._tfcProvisioningResult as TfcProvisioningResult | undefined;

    if (tfcProvisioning?.provisioned) {
      // Orchestrator handled provisioning — trust its results
      proof.push({
        check: 'tfc-workspace-definitions',
        passed: true,
        evidence: `Orchestrator provisioned ${tfcProvisioning.workspacesDefined.length} workspace(s): ${tfcProvisioning.workspacesDefined.join(', ')}`,
      });
      if (tfcProvisioning.prNumber) {
        proof.push({
          check: 'tfc-resources-pr-exists',
          passed: true,
          evidence: `Orchestrator created tfc-resources PR #${tfcProvisioning.prNumber}`,
        });
      }
      if (tfcProvisioning.branch) {
        proof.push({
          check: 'tfc-workspace-branch',
          passed: true,
          evidence: `Orchestrator created branch: ${tfcProvisioning.branch}`,
        });
        proof.push({
          check: 'tfc-workspace-branch-pushed',
          passed: true,
          evidence: `Orchestrator pushed branch: ${tfcProvisioning.branch}`,
        });
      }
      if (tfcProvisioning.issues.length > 0) {
        for (const issue of tfcProvisioning.issues) {
          warnings.push(`TFC provisioning: ${issue}`);
        }
      }
    } else {
      // Fallback: agent-based checks (orchestrator didn't provision)
      const tfcConfig = context.config.tfc;
      if (tfcConfig?.resourcesRepoDir) {
        const tfcRepoDir = tfcConfig.resourcesRepoDir;
        if (fs.existsSync(tfcRepoDir)) {
          const repoName = preFlight?.repoName;
          if (repoName) {
            try {
              const grepResult = safeExec(
                `grep -rl "${repoName}" "${tfcRepoDir}" --include="*.tf" 2>/dev/null || true`,
                { workingDir: tfcRepoDir, timeout: 10000 }
              );

              const wsFiles = grepResult ? grepResult.split('\n').filter(Boolean) : [];
              proof.push({
                check: 'tfc-workspace-definitions',
                passed: wsFiles.length > 0,
                evidence: wsFiles.length > 0
                  ? `Found ${wsFiles.length} TFC workspace file(s) referencing "${repoName}": ${wsFiles.map(f => path.basename(f)).join(', ')}`
                  : `No .tf files in tfc-resources reference "${repoName}"`,
              });

              if (wsFiles.length === 0) {
                warnings.push(`No TFC workspace definitions found in ${tfcRepoDir} for repo "${repoName}". If the ADD requires TFC workspaces, they need to be created in tfc-resources.`);
              }

              // Check for workspace branch and PR in tfc-resources
              try {
                const tfcBranches = safeExec(
                  `git -C "${tfcRepoDir}" branch --list --all "*${context.ticketId}*" 2>/dev/null || true`,
                  { workingDir: tfcRepoDir, timeout: 5000 }
                );

                if (tfcBranches) {
                  proof.push({
                    check: 'tfc-workspace-branch',
                    passed: true,
                    evidence: `TFC resources branch found: ${tfcBranches.trim().split('\n')[0]?.trim()}`,
                  });

                  const remoteBranch = tfcBranches.split('\n').find((b: string) => b.trim().startsWith('remotes/'));
                  if (!remoteBranch) {
                    critical.push('tfc-resources branch exists locally but not pushed to remote — push with: git push -u origin <branch>');
                    proof.push({ check: 'tfc-workspace-branch-pushed', passed: false, evidence: 'No remote branch found for tfc-resources' });
                  } else {
                    proof.push({ check: 'tfc-workspace-branch-pushed', passed: true, evidence: `Remote branch: ${remoteBranch.trim()}` });
                  }
                } else if (wsFiles.length === 0) {
                  proof.push({
                    check: 'tfc-workspace-branch',
                    passed: false,
                    evidence: `No branch in tfc-resources matching ${context.ticketId}`,
                  });
                }
              } catch { /* not critical */ }

              // Check for tfc-resources PR
              const tfcPr = output?.tfc_resources_pr;
              if (wsFiles.length > 0 || tfcPr) {
                if (tfcPr?.url && tfcPr?.number) {
                  try {
                    const tfcPrJson = safeExec(
                      `gh pr view ${tfcPr.number} --repo "${tfcPr.repo || '360incentives/tfc-resources'}" --json state,title 2>/dev/null`,
                      { workingDir: tfcRepoDir, timeout: 15000 }
                    );
                    const tfcPrData = JSON.parse(tfcPrJson);
                    proof.push({
                      check: 'tfc-resources-pr-exists',
                      passed: true,
                      evidence: `tfc-resources PR #${tfcPr.number} exists: "${tfcPrData.title}" (${tfcPrData.state})`,
                    });
                  } catch {
                    critical.push(`tfc-resources PR #${tfcPr.number} could not be verified — create it with: gh pr create --repo 360incentives/tfc-resources`);
                    proof.push({ check: 'tfc-resources-pr-exists', passed: false, evidence: `gh pr view failed for tfc-resources PR #${tfcPr.number}` });
                  }
                } else if (wsFiles.length > 0) {
                  // Workspace definitions exist but agent didn't claim to create a PR.
                  // These are likely pre-existing workspace files, not created by this ticket.
                  // Only warn — don't block the pipeline for pre-existing infrastructure.
                  try {
                    const openPrs = safeExec(
                      `gh pr list --repo "360incentives/tfc-resources" --state open --search "${context.ticketId}" --json number,title --limit 1 2>/dev/null || true`,
                      { workingDir: tfcRepoDir, timeout: 15000 }
                    );
                    const prs = openPrs ? JSON.parse(openPrs) : [];
                    if (prs.length > 0) {
                      proof.push({
                        check: 'tfc-resources-pr-exists',
                        passed: true,
                        evidence: `Found tfc-resources PR #${prs[0].number}: "${prs[0].title}" (not in agent output but exists)`,
                      });
                    } else {
                      // Pre-existing workspace files without a PR for this ticket — warn only
                      warnings.push(`TFC workspace definitions reference "${repoName}" but no PR exists for ${context.ticketId}. If this ticket requires TFC workspace changes, create a PR in tfc-resources.`);
                      proof.push({ check: 'tfc-resources-pr-exists', passed: true, evidence: 'Pre-existing workspace definitions found — no PR required unless this ticket modifies TFC config' });
                    }
                  } catch {
                    warnings.push('Could not verify tfc-resources PR status via gh CLI');
                  }
                }
              }
            } catch { /* not critical */ }
          }
        } else {
          warnings.push(`TFC resources repo dir not found: ${tfcRepoDir}`);
        }
      }
    }

    // ── 9. Claimed files exist on disk ───────────────────────────
    const claimedFiles = output?.files_changed ?? [];
    if (claimedFiles.length > 0) {
      let verified = 0;
      let missing = 0;
      for (const file of claimedFiles) {
        // Skip glob-style paths like "infra/envs/{dev,qa,stage,prod}/"
        if (file.path.includes('{') || file.path.includes('*')) continue;
        if (file.action === 'deleted') continue;

        const filePath = path.join(workingDir, file.path);
        const isDir = file.path.endsWith('/');
        const exists = isDir ? fs.existsSync(filePath) : fs.existsSync(filePath);
        if (exists) verified++;
        else missing++;

        proof.push({
          check: `file-exists:${file.path}`,
          passed: exists,
          evidence: exists
            ? `${file.path} exists${!isDir ? ` (${fs.statSync(filePath).size} bytes)` : ''}`
            : `${file.path} NOT found on disk`,
        });
      }

      if (missing > 0) {
        warnings.push(`${missing} file(s) claimed by agent not found on disk`);
      }
    }

    return {
      passed: critical.length === 0,
      critical,
      warnings,
      proof,
    };
  }

  private logPostFlightResult(result: PostFlightResult, isRetry = false): void {
    const suffix = isRetry ? ' (retry)' : '';
    const passCount = result.proof.filter(p => p.passed).length;
    const totalCount = result.proof.length;
    logger.info(`Post-flight${suffix}: ${passCount}/${totalCount} checks passed, ${result.critical.length} critical, ${result.warnings.length} warnings`, this.name);

    for (const p of result.proof) {
      const icon = p.passed ? '+' : '!';
      logger.info(`  ${icon} ${p.check}: ${p.evidence}`, this.name);
    }

    for (const issue of result.critical) {
      logger.warn(`  CRITICAL: ${issue}`, this.name);
    }
    for (const warning of result.warnings) {
      logger.warn(`  WARNING: ${warning}`, this.name);
    }
  }

  private buildPostFlightFixPrompt(result: PostFlightResult, context: RunContext): string {
    const lines = [
      'Post-flight validation detected critical issues that must be fixed:\n',
    ];

    for (const issue of result.critical) {
      lines.push(`- ${issue}`);
    }

    lines.push('');

    // Add specific fix instructions based on issue types
    if (result.critical.some(i => i.includes('Non-standard directory'))) {
      lines.push('Fix: Move all Terraform code to infra/envs/ and infra/modules/, then delete the non-standard directory.');
    }

    if (result.critical.some(i => i.includes('Missing required environment'))) {
      lines.push('Fix: Create the missing environment directories under infra/envs/ with appropriate main.tf, variables.tf, terraform.tfvars files. All four environments (dev, qa, stage, prod) are required.');
    }

    if (result.critical.some(i => i.includes('missing required files'))) {
      lines.push('Fix: Add the missing files (main.tf, variables.tf, outputs.tf) to each module directory.');
    }

    if (result.critical.some(i => i.includes('branch') || i.includes('Branch'))) {
      lines.push('Fix: Ensure you have committed all changes and pushed the feature branch: git push -u origin <branch-name>');
    }

    if (result.critical.some(i => i.includes('pull request') || i.includes('PR'))) {
      lines.push(`Fix: Create a pull request with: gh pr create --title "${context.ticketId}: <description>" --body "..." targeting main`);
    }

    if (result.critical.some(i => i.includes('test file'))) {
      lines.push('Fix: Ensure all test files listed in your output actually exist on disk. Create any missing tests.');
    }

    if (result.critical.some(i => i.includes('story') || i.includes('Story'))) {
      lines.push('Fix: Implement the missing stories or update your output to list them with status "partial" or "blocked" with explanation.');
    }

    if (result.critical.some(i => i.includes('tfc-resources'))) {
      lines.push(`Fix: Push the tfc-resources branch and create a PR: cd <tfc-resources-dir> && git push -u origin <branch> && gh pr create --repo 360incentives/tfc-resources --title "${context.ticketId}: TFC workspace definitions" --body "...". Include the PR info in your output as tfc_resources_pr.`);
    }

    lines.push('\nPlease fix these issues, commit, push, and update your output accordingly.');
    return lines.join('\n');
  }

  /**
   * Post a structured comment to each Jira story with implementation details.
   * Returns the number of comments successfully posted.
   */
  private async postStoryComments(context: RunContext, output: DevelopmentOutput | undefined): Promise<number> {
    const jiraConfig = context.config.jira;
    if (!jiraConfig || !output?.stories_implemented?.length) {
      return 0;
    }

    const jira = new JiraClient(jiraConfig);
    const prUrl = output.pull_request?.url ?? 'N/A';
    const branch = output.branch ?? 'N/A';
    let posted = 0;

    for (const story of output.stories_implemented) {
      try {
        const storyColor = statusBadgeColor(story.status);
        const blocks: AdfBlockNode[] = [
          adfH2(adfText('[SDLC Orchestrator] Development Phase  '), adfBadge(story.status.toUpperCase(), storyColor)),
          adfP(adfBold('Branch: '), adfText(branch)),
          adfP(
            adfBold('Pull Request: '),
            prUrl.startsWith('http') ? adfLink(prUrl, prUrl) : adfText(prUrl),
          ),
        ];

        if (story.notes) {
          blocks.push(adfP(adfBold('Notes: '), adfText(story.notes)));
        }

        // Tests covering this story
        const relatedTests = output.tests_added?.filter(t => t.stories_covered.includes(story.key)) ?? [];
        if (relatedTests.length > 0) {
          blocks.push(
            adfRule(),
            adfH3(adfText('Tests')),
            adfUl(relatedTests.map(t => [adfBold(`${t.path}  `), adfText(t.description)])),
          );
        }

        if (output.deviations_from_design?.length > 0) {
          blocks.push(
            adfRule(),
            adfH3(adfText('Design Deviations')),
            adfUl(output.deviations_from_design.map(d => [
              adfBold(`${d.add_section}: `), adfText(`${d.deviation}  — reason: ${d.reason}`),
            ])),
          );
        }

        await jira.addCommentAdf(story.key, adfDoc(...blocks));
        logger.info(`Jira comment posted: ${story.key}`, this.name);

        // Note: Story status transitions (Open → Ready to Start → In Progress → Ready for Code Review)
        // are handled by the orchestrator after layer completion via walkToStatus().

        posted++;
      } catch (err) {
        logger.warn(`Failed to comment on ${story.key}: ${err instanceof Error ? err.message : err}`, this.name);
      }
    }

    if (posted > 0) {
      logger.info(`Posted comments to ${posted}/${output.stories_implemented.length} stories`, this.name);
    }

    return posted;
  }
}
