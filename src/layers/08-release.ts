import { z } from 'zod';
import { gitCommand, ghCommand, safeExec } from '../security/command-execution.js';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Layer } from './base.js';
import { SYSTEM_PROMPTS } from '../prompts/system-prompts.js';
import { OrchestratorClient } from '../client.js';
import { JiraClient } from '../jira-client.js';
import { adfDoc, adfH2, adfH3, adfP, adfUl, adfText, adfBold, adfLink, adfBadge, adfRule, statusBadgeColor } from '../jira-adf.js';
import type { AdfBlockNode } from '../jira-adf.js';
import { UnleashClient } from '../unleash-client.js';
import { logger } from '../logger.js';
import type { Step, RunContext, LayerName, LayerResult, ValidationResult } from '../types.js';

// --- Zod Schemas ---

const ROLLOUT_STAGES = ['internal', 'beta', 'ga', 'skipped'] as const;

const RolloutStepSchema = z.object({
  stage: z.enum(ROLLOUT_STAGES),
  percentage: z.number().min(0).max(100),
  segment: z.string().optional(),
  unleashEnvironment: z.string(),
  status: z.enum(['completed', 'skipped', 'failed']),
  error: z.string().optional(),
});

const ReleaseNotesSchema = z.object({
  version: z.string(),
  title: z.string(),
  body: z.string(),
  previousTag: z.string().optional(),
  commitCount: z.number().default(0),
  releaseUrl: z.string().optional(),
});

const ChangelogEntrySchema = z.object({
  version: z.string(),
  date: z.string(),
  sections: z.object({
    features: z.array(z.string()).default([]),
    fixes: z.array(z.string()).default([]),
    breaking: z.array(z.string()).default([]),
    internal: z.array(z.string()).default([]),
  }),
});

export const ReleaseOutputSchema = z.object({
  overall_status: z.enum(['success', 'partial', 'failed', 'blocked']),
  release_version: z.string(),
  version_bump: z.enum(['major', 'minor', 'patch']),
  git_tag_created: z.boolean(),
  github_release_created: z.boolean(),
  release_notes: ReleaseNotesSchema,
  changelog_entry: ChangelogEntrySchema,
  feature_flag: z.object({
    flagKey: z.string(),
    created: z.boolean(),
    rollout_steps: z.array(RolloutStepSchema).default([]),
    current_stage: z.enum([...ROLLOUT_STAGES, 'none']),
  }).optional(),
  jira_comment_posted: z.boolean(),
  summary: z.string(),
  blocking_issues: z.array(z.string()).default([]),
});

export type ReleaseOutput = z.infer<typeof ReleaseOutputSchema>;

export class ReleaseLayer extends Layer {
  readonly name: LayerName = 'release';
  readonly displayName = 'Release';
  readonly steps: Step[] = [
    { name: 'gate-check', description: 'Verify deploy phase completed' },
    { name: 'version-bump', description: 'Determine semantic version' },
    { name: 'release-notes', description: 'Generate notes from commits' },
    { name: 'changelog', description: 'Update CHANGELOG.md' },
    { name: 'git-tag', description: 'Create tag + GitHub release' },
    { name: 'feature-flag', description: 'Create/update Unleash toggle' },
    { name: 'rollout-internal', description: 'Enable for internal employees' },
    { name: 'rollout-beta', description: 'Expand to beta users (25%)' },
    { name: 'rollout-ga', description: 'Expand to GA (100%)' },
    { name: 'notify-jira', description: 'Post release summary' },
  ];

  getSystemPrompt(_context: RunContext): string {
    return SYSTEM_PROMPTS.release;
  }

  validateContext(context: RunContext): ValidationResult {
    const missing: string[] = [];
    if (!context.previousResults['deploy']) {
      missing.push('deploy phase result');
    }
    if (!context.previousResults['development']) {
      missing.push('development phase result');
    }
    return { ok: missing.length === 0, missing };
  }

  /**
   * Release is orchestrator-driven. It creates git tags, GitHub releases,
   * manages Unleash feature flags for progressive rollout, and posts to Jira.
   */
  async execute(_client: OrchestratorClient, context: RunContext): Promise<LayerResult> {
    const startTime = Date.now();
    const blockingIssues: string[] = [];

    // --- Step 1: Gate check — verify deploy phase succeeded ---
    const deployResult = context.previousResults['deploy'];
    const deployValidation = deployResult?.artifacts?.deployValidation as Record<string, unknown> | undefined;

    if (deployValidation?.overallStatus === 'failed') {
      logger.error('Deploy phase failed — aborting release', this.name);
      return {
        success: false,
        summary: 'Release blocked by failed deploy phase',
        sessionIds: [],
        error: 'Deploy phase overall status is failed',
        artifacts: {
          validatedOutput: {
            overall_status: 'blocked',
            release_version: '',
            version_bump: 'patch',
            git_tag_created: false,
            github_release_created: false,
            release_notes: { version: '', title: '', body: '', commitCount: 0 },
            changelog_entry: { version: '', date: new Date().toISOString().slice(0, 10), sections: { features: [], fixes: [], breaking: [], internal: [] } },
            jira_comment_posted: false,
            summary: 'Blocked by failed deploy phase',
            blocking_issues: ['Deploy phase failed'],
          },
        },
      };
    }

    const buildValidation = context.previousResults['build']?.artifacts?.buildValidation as Record<string, unknown> | undefined;
    const repoName = (deployValidation?.repoName ?? buildValidation?.repoName) as string | undefined;
    const prNumber = deployValidation?.prNumber as number | undefined;

    if (!repoName) {
      return {
        success: false,
        summary: 'No repo name found from deploy/build phases',
        sessionIds: [],
        error: 'Missing repoName in prior phase artifacts',
      };
    }

    logger.info(`Release for ${repoName} (PR #${prNumber ?? 'N/A'})`, this.name);

    // --- Step 2: Determine semantic version ---
    const previousTag = this.getLatestTag(context.workingDir);
    const versionBump = this.determineVersionBump(context);
    const newVersion = previousTag
      ? this.bumpVersion(previousTag, versionBump)
      : 'v0.1.0';

    logger.info(`Version: ${previousTag ?? '(none)'} → ${newVersion} (${versionBump} bump)`, this.name);

    // --- Step 3: Generate release notes ---
    const releaseNotesResult = this.generateReleaseNotes(repoName, newVersion, previousTag, context);
    logger.info(`Release notes: ${releaseNotesResult.commitCount} commit(s) since ${previousTag ?? 'initial'}`, this.name);

    // --- Step 4: Build CHANGELOG entry ---
    const changelogEntry = this.buildChangelogEntry(context.workingDir, newVersion, previousTag);
    this.prependChangelog(context.workingDir, changelogEntry);

    // --- Step 5: Create git tag + GitHub release ---
    const tagResult = this.createGitTagAndRelease(
      context.workingDir,
      repoName,
      newVersion,
      releaseNotesResult.body,
    );

    if (!tagResult.tagCreated) {
      blockingIssues.push('Failed to create git tag');
    }

    // --- Step 6-9: Unleash feature flag + progressive rollout ---
    let featureFlagResult: z.infer<typeof ReleaseOutputSchema>['feature_flag'] | undefined;

    const unleashConfig = context.config.unleash;
    if (unleashConfig) {
      const unleash = new UnleashClient(unleashConfig);
      const flagKey = this.deriveFlagKey(context.ticketId);
      const prodEnvKey = unleashConfig.environments.prod;
      const segments = {
        internal: unleashConfig.segments?.internal ?? 'internal-employees',
        beta: unleashConfig.segments?.beta ?? 'beta-users',
      };
      const betaPct = unleashConfig.defaultBetaPercentage ?? 25;

      // Create flag if needed
      let flagCreated = false;
      let unleashReachable = true;

      try {
        const exists = await unleash.featureExists(flagKey);
        if (!exists) {
          try {
            const ticketTitle = context.ticket?.title ?? context.ticketId;
            await unleash.createFeature(
              flagKey,
              ticketTitle,
              `Feature flag for ${context.ticketId}. Managed by SDLC orchestrator.`,
            );
            flagCreated = true;
          } catch (err) {
            logger.error(`Failed to create Unleash flag: ${err instanceof Error ? err.message : err}`, this.name);
            blockingIssues.push(`Failed to create feature flag "${flagKey}"`);
          }
        } else {
          logger.info(`Feature toggle "${flagKey}" already exists`, this.name);
        }
      } catch (err) {
        // featureExists threw — Unleash is unreachable (network error, auth failure, etc.)
        // This is a transient infrastructure issue, not a code problem. Warn but don't block release.
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(`Unleash unreachable — skipping feature flag management: ${msg}`, this.name);
        unleashReachable = false;
        featureFlagResult = {
          flagKey,
          created: false,
          rollout_steps: [],
          current_stage: 'none',
        };
      }

      if (unleashReachable) {
        // Enable in prod
        try {
          await unleash.enableFeature(flagKey, prodEnvKey);
        } catch (err) {
          logger.warn(`Failed to enable flag in ${prodEnvKey}: ${err instanceof Error ? err.message : err}`, this.name);
        }

        // Progressive rollout
        const dwellTimes = unleashConfig.rolloutDwellTimeMs ?? {};
        const rolloutSteps = await this.performRollout(unleash, flagKey, prodEnvKey, segments, betaPct, dwellTimes);

        const lastCompleted = [...rolloutSteps].reverse().find(s => s.status === 'completed');
        const currentStage = lastCompleted?.stage ?? 'none';

        featureFlagResult = {
          flagKey,
          created: flagCreated,
          rollout_steps: rolloutSteps,
          current_stage: currentStage,
        };
      }
    } else {
      logger.info('No Unleash config — skipping feature flag management', this.name);
    }

    // --- Step 10: Post Jira comment ---
    const releaseNotes: z.infer<typeof ReleaseNotesSchema> = {
      version: newVersion,
      title: `${newVersion} — ${context.ticket?.title ?? context.ticketId}`,
      body: releaseNotesResult.body,
      previousTag,
      commitCount: releaseNotesResult.commitCount,
      releaseUrl: tagResult.releaseUrl,
    };

    const anyFailed = blockingIssues.length > 0 ||
      (featureFlagResult?.rollout_steps.some(s => s.status === 'failed') ?? false);
    const overallStatus: 'success' | 'partial' | 'failed' = !tagResult.tagCreated ? 'failed' : anyFailed ? 'partial' : 'success';

    const summaryParts = [`${newVersion} released`];
    if (tagResult.releaseCreated) summaryParts.push('GitHub release created');
    if (featureFlagResult) {
      summaryParts.push(`flag "${featureFlagResult.flagKey}" at ${featureFlagResult.current_stage} stage`);
    }

    const output: ReleaseOutput = {
      overall_status: overallStatus,
      release_version: newVersion,
      version_bump: versionBump,
      git_tag_created: tagResult.tagCreated,
      github_release_created: tagResult.releaseCreated,
      release_notes: releaseNotes,
      changelog_entry: changelogEntry,
      feature_flag: featureFlagResult,
      jira_comment_posted: false,
      summary: summaryParts.join(', '),
      blocking_issues: blockingIssues,
    };

    const jiraPosted = await this.postReleaseSummary(context, output);
    output.jira_comment_posted = jiraPosted;

    const durationMs = Date.now() - startTime;

    return {
      success: overallStatus !== 'failed',
      summary: output.summary,
      sessionIds: [],
      artifacts: {
        durationMs,
        validatedOutput: output,
        releaseValidation: {
          version: newVersion,
          versionBump,
          previousTag,
          tagCreated: tagResult.tagCreated,
          releaseCreated: tagResult.releaseCreated,
          releaseUrl: tagResult.releaseUrl,
          flagKey: featureFlagResult?.flagKey,
          currentRolloutStage: featureFlagResult?.current_stage ?? 'none',
          blockingIssues,
        },
      },
    };
  }

  // --- Version helpers ---

  private getLatestTag(workingDir: string): string | undefined {
    try {
      const tag = gitCommand(['describe', '--tags', '--abbrev=0'], workingDir, { timeout: 10000 });
      return tag || undefined;
    } catch {
      return undefined;
    }
  }

  private determineVersionBump(context: RunContext): 'major' | 'minor' | 'patch' {
    const devOutput = context.previousResults['development']?.artifacts?.validatedOutput as Record<string, unknown> | undefined;

    // Check for breaking changes
    const deviations = devOutput?.deviations_from_design as Array<{ deviation: string }> | undefined;
    const stories = devOutput?.stories_implemented as Array<{ summary: string; status: string }> | undefined;

    const hasBreaking = deviations?.some(d =>
      /breaking/i.test(d.deviation),
    ) ?? false;

    if (hasBreaking) return 'major';

    // If stories were implemented, it's a minor bump (new features)
    const hasFeatures = (stories?.length ?? 0) > 0;
    if (hasFeatures) return 'minor';

    return 'patch';
  }

  private bumpVersion(current: string, bump: 'major' | 'minor' | 'patch'): string {
    const stripped = current.replace(/^v/, '');
    const parts = stripped.split('.').map(Number);
    const major = parts[0] ?? 0;
    const minor = parts[1] ?? 0;
    const patch = parts[2] ?? 0;

    switch (bump) {
      case 'major': return `v${major + 1}.0.0`;
      case 'minor': return `v${major}.${minor + 1}.0`;
      case 'patch': return `v${major}.${minor}.${patch + 1}`;
    }
  }

  // --- Release notes ---

  private generateReleaseNotes(
    repoName: string,
    version: string,
    previousTag: string | undefined,
    context: RunContext,
  ): { body: string; commitCount: number } {
    let body = '';
    let commitCount = 0;

    // Try GitHub's auto-generated release notes
    try {
      const ghArgs = ['api', `repos/${repoName}/releases/generate-notes`, '--method', 'POST', '-f', `tag_name=${version}`];
      if (previousTag) ghArgs.push('-f', `previous_tag_name=${previousTag}`);
      const raw = ghCommand(ghArgs, undefined, { timeout: 15000 });
      const parsed = JSON.parse(raw);
      body = parsed.body ?? '';
    } catch {
      logger.warn('GitHub release notes generation failed — falling back to git log', this.name);
    }

    // Fallback: git log
    if (!body) {
      try {
        const range = previousTag ? `${previousTag}..HEAD` : 'HEAD';
        const log = gitCommand(['log', range, '--oneline'], context.workingDir, { timeout: 10000 });
        const lines = log.split('\n').filter(Boolean);
        commitCount = lines.length;
        body = lines.map(l => `- ${l}`).join('\n');
      } catch {
        body = 'No commit log available';
      }
    } else {
      // Count commits from the body
      commitCount = (body.match(/\n/g)?.length ?? 0) + 1;
    }

    // Augment with context from prior phases
    const devOutput = context.previousResults['development']?.artifacts?.validatedOutput as Record<string, unknown> | undefined;
    const stories = devOutput?.stories_implemented as Array<{ key: string; summary: string }> | undefined;

    if (stories && stories.length > 0) {
      body += '\n\n## Stories Implemented\n';
      for (const s of stories) {
        body += `- ${s.key}: ${s.summary}\n`;
      }
    }

    const deployValidation = context.previousResults['deploy']?.artifacts?.deployValidation as Record<string, unknown> | undefined;
    if (deployValidation) {
      body += `\n## Deployment\n`;
      body += `- Highest environment: ${deployValidation.highestEnvDeployed}\n`;
      body += `- Workspaces applied: ${deployValidation.workspacesApplied}/${deployValidation.workspacesTotal}\n`;
    }

    return { body, commitCount };
  }

  // --- CHANGELOG ---

  private buildChangelogEntry(
    workingDir: string,
    version: string,
    previousTag: string | undefined,
  ): z.infer<typeof ChangelogEntrySchema> {
    const features: string[] = [];
    const fixes: string[] = [];
    const breaking: string[] = [];
    const internal: string[] = [];

    try {
      const range = previousTag ? `${previousTag}..HEAD` : 'HEAD~20..HEAD';
      const log = gitCommand(['log', range, '--format=%s'], workingDir, { timeout: 10000 });

      for (const line of log.split('\n').filter(Boolean)) {
        if (/^feat[:(]/i.test(line)) {
          features.push(line.replace(/^feat[:(]\s*/i, '').replace(/\)\s*:?\s*/, ': '));
        } else if (/^fix[:(]/i.test(line)) {
          fixes.push(line.replace(/^fix[:(]\s*/i, '').replace(/\)\s*:?\s*/, ': '));
        } else if (/BREAKING CHANGE/i.test(line) || /^break[:(]/i.test(line)) {
          breaking.push(line);
        } else if (/^(chore|ci|docs|refactor|test|build)[:(]/i.test(line)) {
          internal.push(line);
        } else {
          // Default to internal for non-conventional commits
          internal.push(line);
        }
      }
    } catch {
      logger.warn('Failed to parse git log for CHANGELOG', this.name);
    }

    return {
      version,
      date: new Date().toISOString().slice(0, 10),
      sections: { features, fixes, breaking, internal },
    };
  }

  private prependChangelog(
    workingDir: string,
    entry: z.infer<typeof ChangelogEntrySchema>,
  ): void {
    const changelogPath = resolve(workingDir, 'CHANGELOG.md');

    const lines = [`## ${entry.version} (${entry.date})`, ''];

    if (entry.sections.breaking.length > 0) {
      lines.push('### Breaking Changes', ...entry.sections.breaking.map(l => `- ${l}`), '');
    }
    if (entry.sections.features.length > 0) {
      lines.push('### Features', ...entry.sections.features.map(l => `- ${l}`), '');
    }
    if (entry.sections.fixes.length > 0) {
      lines.push('### Bug Fixes', ...entry.sections.fixes.map(l => `- ${l}`), '');
    }
    if (entry.sections.internal.length > 0) {
      lines.push('### Internal', ...entry.sections.internal.map(l => `- ${l}`), '');
    }

    const newEntry = lines.join('\n');

    try {
      if (existsSync(changelogPath)) {
        const existing = readFileSync(changelogPath, 'utf-8');
        writeFileSync(changelogPath, `${newEntry}\n${existing}`);
      } else {
        writeFileSync(changelogPath, `# Changelog\n\n${newEntry}\n`);
      }
      logger.info(`CHANGELOG.md updated with ${entry.version}`, this.name);
    } catch (err) {
      logger.warn(`Failed to update CHANGELOG.md: ${err instanceof Error ? err.message : err}`, this.name);
    }
  }

  // --- Git tag + GitHub release ---

  private createGitTagAndRelease(
    workingDir: string,
    repoName: string,
    version: string,
    releaseNotes: string,
  ): { tagCreated: boolean; releaseCreated: boolean; releaseUrl?: string } {
    let tagCreated = false;
    let releaseCreated = false;
    let releaseUrl: string | undefined;

    // Check if tag already exists locally (idempotency for retried pipeline runs)
    try {
      const existing = gitCommand(['tag', '-l', version], workingDir, { timeout: 10000 });
      if (existing.trim() === version) {
        logger.info(`Tag ${version} already exists locally — reusing it`, this.name);
        tagCreated = true;
      }
    } catch {
      // ignore — will attempt creation below
    }

    // Create annotated tag if not already present
    if (!tagCreated) {
      try {
        gitCommand(['tag', '-a', version, '-m', `Release ${version}`], workingDir, { timeout: 10000 });
        tagCreated = true;
        logger.info(`Created git tag ${version}`, this.name);
      } catch (err) {
        logger.error(`Failed to create tag: ${err instanceof Error ? err.message : err}`, this.name);
        return { tagCreated: false, releaseCreated: false };
      }
    }

    // Push tag (idempotent — tag already on remote is not a failure)
    try {
      gitCommand(['push', 'origin', version], workingDir, { timeout: 30000 });
      logger.info(`Pushed tag ${version} to origin`, this.name);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/already exists/i.test(msg) || /\[rejected\]/i.test(msg)) {
        logger.info(`Tag ${version} already exists on remote — treating as success`, this.name);
      } else {
        logger.error(`Failed to push tag: ${msg}`, this.name);
        return { tagCreated, releaseCreated: false };
      }
    }

    // Create GitHub release (idempotent — if already exists, fetch the existing URL)
    try {
      // Write release notes via stdin using --notes-file -
      const raw = safeExec(
        `gh release create "${version}" --repo "${repoName}" --title "${version}" --notes-file - --latest`,
        {
          timeout: 30000,
          stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
          input: releaseNotes,
        },
      );
      releaseCreated = true;
      releaseUrl = raw || undefined;
      logger.info(`GitHub release created: ${releaseUrl ?? version}`, this.name);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/already_exists/i.test(msg) || /already exists/i.test(msg) || /Release.*already/i.test(msg)) {
        // Release already exists from a prior attempt — fetch its URL
        try {
          const existingUrl = ghCommand(
            ['release', 'view', version, '--repo', repoName, '--json', 'url', '--jq', '.url'],
            undefined,
            { timeout: 15000 },
          );
          releaseCreated = true;
          releaseUrl = existingUrl.trim() || undefined;
          logger.info(`GitHub release ${version} already exists: ${releaseUrl ?? ''}`, this.name);
        } catch {
          releaseCreated = true;
          logger.info(`GitHub release ${version} already exists (URL unavailable)`, this.name);
        }
      } else {
        logger.warn(`Failed to create GitHub release: ${msg}`, this.name);
      }
    }

    return { tagCreated, releaseCreated, releaseUrl };
  }

  // --- Unleash progressive rollout ---

  private async performRollout(
    unleash: UnleashClient,
    flagKey: string,
    prodEnvKey: string,
    segments: { internal: string; beta: string },
    betaPercentage: number,
    dwellTimes: { internal?: number; beta?: number },
  ): Promise<z.infer<typeof RolloutStepSchema>[]> {
    const steps: z.infer<typeof RolloutStepSchema>[] = [];
    let failed = false;

    // Step 1: Internal employees
    if (!failed) {
      try {
        // Note: In Unleash, segments are referenced by ID. The segment name is used
        // for logging. The actual segment must be pre-created in Unleash.
        // For now, we use a default strategy that can be manually linked to a segment.
        await unleash.addStrategy(flagKey, prodEnvKey, {
          name: 'default',
          parameters: {},
        });
        logger.info(`Internal rollout active for "${flagKey}"`, this.name);

        steps.push({
          stage: 'internal',
          percentage: 0,
          segment: segments.internal,
          unleashEnvironment: prodEnvKey,
          status: 'completed',
        });

        // Dwell time after internal rollout
        const internalDwell = dwellTimes.internal ?? 0;
        if (internalDwell > 0) {
          logger.info(`Dwelling ${Math.round(internalDwell / 1000)}s after internal rollout...`, this.name);
          await sleep(internalDwell);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`Internal rollout failed: ${msg}`, this.name);
        steps.push({
          stage: 'internal',
          percentage: 0,
          segment: segments.internal,
          unleashEnvironment: prodEnvKey,
          status: 'failed',
          error: msg,
        });
        failed = true;
      }
    }

    // Step 2: Beta users (gradual rollout)
    if (!failed) {
      try {
        await unleash.setGradualRollout(flagKey, prodEnvKey, betaPercentage);
        logger.info(`Beta rollout at ${betaPercentage}% for "${flagKey}"`, this.name);

        steps.push({
          stage: 'beta',
          percentage: betaPercentage,
          segment: segments.beta,
          unleashEnvironment: prodEnvKey,
          status: 'completed',
        });

        // Dwell time after beta rollout
        const betaDwell = dwellTimes.beta ?? 0;
        if (betaDwell > 0) {
          logger.info(`Dwelling ${Math.round(betaDwell / 1000)}s after beta rollout...`, this.name);
          await sleep(betaDwell);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`Beta rollout failed: ${msg}`, this.name);
        steps.push({
          stage: 'beta',
          percentage: betaPercentage,
          segment: segments.beta,
          unleashEnvironment: prodEnvKey,
          status: 'failed',
          error: msg,
        });
        failed = true;
      }
    }

    // Step 3: GA (100%)
    if (!failed) {
      try {
        await unleash.setGradualRollout(flagKey, prodEnvKey, 100);
        logger.info(`GA rollout complete — "${flagKey}" at 100%`, this.name);

        steps.push({
          stage: 'ga',
          percentage: 100,
          unleashEnvironment: prodEnvKey,
          status: 'completed',
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`GA rollout failed: ${msg}`, this.name);
        steps.push({
          stage: 'ga',
          percentage: 100,
          unleashEnvironment: prodEnvKey,
          status: 'failed',
          error: msg,
        });
      }
    }

    // Mark remaining as skipped if we bailed early
    if (failed) {
      const completedStages = new Set(steps.map(s => s.stage));
      for (const stage of ['internal', 'beta', 'ga'] as const) {
        if (!completedStages.has(stage)) {
          steps.push({
            stage,
            percentage: 0,
            unleashEnvironment: prodEnvKey,
            status: 'skipped',
          });
        }
      }
    }

    return steps;
  }

  // --- Jira ---

  private async postReleaseSummary(context: RunContext, output: ReleaseOutput): Promise<boolean> {
    const jiraConfig = context.config.jira;
    if (!jiraConfig) return false;

    const jira = new JiraClient(jiraConfig);

    const statusLabel = output.overall_status === 'success' ? 'SUCCEEDED' :
      output.overall_status === 'partial' ? 'PARTIAL' :
      output.overall_status === 'blocked' ? 'BLOCKED' : 'FAILED';
    const statusColor = statusBadgeColor(statusLabel);

    const tagColor = output.git_tag_created ? 'green' : 'red';
    const tagLabel = output.git_tag_created ? 'CREATED' : 'FAILED';

    const blocks: AdfBlockNode[] = [
      adfH2(adfText('[SDLC Orchestrator] Release Phase  '), adfBadge(statusLabel, statusColor)),
      adfP(
        adfBold('Version: '), adfText(`${output.release_version}  `),
        adfText(`(${output.version_bump} bump)`),
      ),
      adfP(
        adfBold('Git Tag: '), adfBadge(tagLabel, tagColor),
        adfText('    '),
        adfBold('GitHub Release: '),
        output.release_notes.releaseUrl
          ? adfLink('View Release', output.release_notes.releaseUrl)
          : adfText(output.github_release_created ? 'Created' : 'N/A'),
      ),
    ];

    // Feature flag
    if (output.feature_flag) {
      const ff = output.feature_flag;
      blocks.push(
        adfRule(),
        adfH3(adfText(`Feature Flag: ${ff.flagKey}`)),
        adfP(
          adfBold('Stage: '), adfText(ff.current_stage),
          adfText('    '),
          adfBold(ff.created ? 'Newly created' : 'Already existed'),
        ),
      );

      if (ff.rollout_steps.length > 0) {
        blocks.push(
          adfUl(ff.rollout_steps.map(step => {
            const color = step.status === 'completed' ? 'green' : step.status === 'skipped' ? 'neutral' : 'red';
            const nodes = [
              adfBadge(step.status.toUpperCase(), color),
              adfText(`  ${step.stage}`),
              ...(step.percentage > 0 ? [adfText(` (${step.percentage}%)`)] : []),
              ...(step.error ? [adfText(`  — ${step.error}`)] : []),
            ];
            return nodes;
          })),
        );
      }
    }

    // Changelog summary
    const entry = output.changelog_entry;
    const totalChanges = entry.sections.features.length + entry.sections.fixes.length +
      entry.sections.breaking.length + entry.sections.internal.length;
    blocks.push(
      adfRule(),
      adfH3(adfText('Changelog')),
      adfP(
        adfBold(`${totalChanges} entries  `),
        adfText(`${entry.sections.features.length} features  ${entry.sections.fixes.length} fixes  ${entry.sections.breaking.length} breaking`),
      ),
    );

    if (output.blocking_issues.length > 0) {
      blocks.push(
        adfRule(),
        adfH3(adfText('Blocking Issues')),
        adfUl(output.blocking_issues.map(issue => [adfText(issue)])),
      );
    }

    try {
      await jira.addCommentAdf(context.ticketId, adfDoc(...blocks));
      logger.info(`Release summary posted to ${context.ticketId}`, this.name);
      return true;
    } catch (err) {
      logger.warn(`Failed to post release summary to ${context.ticketId}: ${err instanceof Error ? err.message : err}`, this.name);
      return false;
    }
  }

  // --- Helpers ---

  private deriveFlagKey(ticketId: string): string {
    return ticketId.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
