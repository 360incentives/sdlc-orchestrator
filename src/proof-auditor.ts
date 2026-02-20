import type { LayerName, LayerResult, RunContext, ProofAuditResult, ProofAuditCheck } from './types.js';
import { logger } from './logger.js';

/**
 * Independent proof auditor that validates layer results after execution.
 * Runs deterministic checks per layer to verify the agent's claims against
 * the actual state of artifacts, without relying on the layer's self-report.
 */
export class ProofAuditor {
  /**
   * Audit a completed layer's result. Returns a structured audit result
   * indicating whether the proof checks passed, with detailed evidence.
   */
  audit(layerName: LayerName, result: LayerResult, _context: RunContext): ProofAuditResult {
    const proof: ProofAuditCheck[] = [];
    const issues: string[] = [];
    const warnings: string[] = [];

    // --- Generic checks (all layers) ---
    this.checkGeneric(result, proof, issues, warnings);

    // --- Layer-specific checks ---
    switch (layerName) {
      case 'initiation':
        this.auditInitiation(result, proof, issues, warnings, _context);
        break;
      case 'planning':
        this.auditPlanning(result, proof, issues, warnings);
        break;
      case 'design':
        this.auditDesign(result, proof, issues, warnings);
        break;
      case 'development':
        this.auditDevelopment(result, proof, issues, warnings);
        break;
      case 'build':
        this.auditBuild(result, proof, issues, warnings);
        break;
      case 'ci-pipeline':
        this.auditCiPipeline(result, proof, issues, warnings);
        break;
      case 'test':
        this.auditTest(result, proof, issues, warnings, _context);
        break;
      case 'deploy':
        this.auditDeploy(result, proof, issues, warnings);
        break;
      case 'release':
        this.auditRelease(result, proof, issues, warnings);
        break;
      case 'close':
        this.auditClose(result, proof, issues, warnings);
        break;
      case 'maintenance':
        this.auditMaintenance(result, proof, issues, warnings);
        break;
    }

    const passed = issues.length === 0;
    return { passed, issues, warnings, proof };
  }

  // ── Generic checks ──────────────────────────────────────────────

  private checkGeneric(
    result: LayerResult,
    proof: ProofAuditCheck[],
    issues: string[],
    _warnings: string[],
  ): void {
    // Check that result has a non-empty summary
    const hasSummary = !!result.summary && result.summary.length > 0;
    proof.push({
      check: 'has-summary',
      passed: hasSummary,
      evidence: hasSummary ? `Summary: "${result.summary.slice(0, 100)}"` : 'Summary is empty',
    });
    if (!hasSummary) {
      issues.push('Layer result has no summary');
    }

    // Check that result reports success
    proof.push({
      check: 'reports-success',
      passed: result.success,
      evidence: result.success ? 'Layer reports success' : `Layer reports failure: ${result.error ?? 'no error details'}`,
    });
    if (!result.success) {
      issues.push(`Layer reports failure: ${result.error ?? result.summary}`);
    }
  }

  // ── Initiation ──────────────────────────────────────────────────

  private auditInitiation(
    result: LayerResult,
    proof: ProofAuditCheck[],
    issues: string[],
    warnings: string[],
    context: RunContext,
  ): void {
    const output = result.artifacts?.validatedOutput as Record<string, unknown> | undefined;

    // Must have validated output
    const hasOutput = output !== undefined && output !== null;
    proof.push({
      check: 'initiation:has-validated-output',
      passed: hasOutput,
      evidence: hasOutput ? 'Validated output present' : 'No validated output',
    });
    if (!hasOutput) {
      issues.push('Initiation produced no validated output');
      return;
    }

    // Must have a recommendation
    const recommendation = output.recommendation as Record<string, unknown> | undefined;
    const hasRecommendation = !!recommendation?.decision;
    proof.push({
      check: 'initiation:has-recommendation',
      passed: hasRecommendation,
      evidence: hasRecommendation
        ? `Decision: ${recommendation!.decision}`
        : 'No recommendation/decision in output',
    });
    if (!hasRecommendation) {
      issues.push('Initiation output missing recommendation decision');
    }

    // Check for epic_key (optional — ticketId is the epic key)
    const epicKey = output.epic_key as string | undefined;
    const hasEpicKey = !!epicKey && epicKey.length > 0;
    proof.push({
      check: 'initiation:has-epic-key',
      passed: hasEpicKey,
      evidence: hasEpicKey ? `Epic: ${epicKey}` : 'epic_key not in output (ticketId used as epic)',
    });
    if (!hasEpicKey) {
      warnings.push('Initiation output missing epic_key (ticketId used as epic)');
    }

    // Jira validation should have been run
    const jiraValidation = result.artifacts?.jiraValidation as Record<string, unknown> | undefined;
    if (jiraValidation) {
      const storyCount = jiraValidation.storyCount as number | undefined;
      const hasStories = typeof storyCount === 'number' && storyCount > 0;
      proof.push({
        check: 'initiation:jira-stories-created',
        passed: hasStories,
        evidence: hasStories ? `${storyCount} stories created` : 'No stories found in Jira validation',
      });
      if (!hasStories) {
        warnings.push('Initiation did not create any Jira stories');
      }

      // Verify all child stories are in the correct project (same as the epic)
      const expectedProject = context.ticketId.split('-')[0];
      const childIssueProblems = jiraValidation.childIssueProblems as string[] | undefined;
      const wrongProjectProblems = (childIssueProblems ?? []).filter(p => p.includes('expected'));
      const allStoriesCorrectProject = wrongProjectProblems.length === 0;
      proof.push({
        check: 'initiation:stories-correct-project',
        passed: allStoriesCorrectProject,
        evidence: allStoriesCorrectProject
          ? `All stories in correct project (${expectedProject})`
          : `Stories in wrong project: ${wrongProjectProblems.join('; ')}`,
      });
      if (!allStoriesCorrectProject) {
        issues.push(`Stories were created in the wrong Jira project (expected ${expectedProject}): ${wrongProjectProblems.join('; ')}`);
      }
    }
  }

  // ── Planning ────────────────────────────────────────────────────

  private auditPlanning(
    result: LayerResult,
    proof: ProofAuditCheck[],
    issues: string[],
    warnings: string[],
  ): void {
    const output = result.artifacts?.validatedOutput as Record<string, unknown> | undefined;
    const hasOutput = output !== undefined && output !== null;
    proof.push({
      check: 'planning:has-validated-output',
      passed: hasOutput,
      evidence: hasOutput ? 'Validated output present' : 'No validated output (structured output not required for planning)',
    });
    if (!hasOutput) {
      warnings.push('Planning produced no validated output (structured output not required)');
      return;
    }

    // ADR should be published to Confluence in the ID space
    const confluenceValidation = result.artifacts?.confluenceValidation as Record<string, unknown> | undefined;
    if (confluenceValidation) {
      const adrPublished = confluenceValidation.adrPublished === true;
      proof.push({
        check: 'planning:adr-published',
        passed: adrPublished,
        evidence: adrPublished
          ? `ADR published: ${confluenceValidation.pageTitle} (${confluenceValidation.pageUrl})`
          : `ADR not published. Issues: ${(confluenceValidation.issues as string[])?.join(', ') ?? 'unknown'}`,
      });
      if (!adrPublished) {
        issues.push('Planning ADR was not published to Confluence');
      }

      // Verify the ADR is in the ID space (not EA or anywhere else)
      const pageUrl = confluenceValidation.pageUrl as string | undefined;
      if (adrPublished && pageUrl) {
        const inIdSpace = pageUrl.includes('/spaces/ID/');
        proof.push({
          check: 'planning:adr-in-id-space',
          passed: inIdSpace,
          evidence: inIdSpace
            ? `ADR is in the ID space: ${pageUrl}`
            : `ADR is NOT in the ID space: ${pageUrl}`,
        });
        if (!inIdSpace) {
          issues.push(`ADR was published to the wrong Confluence space — URL must contain /spaces/ID/ but got: ${pageUrl}`);
        }
      }
    } else {
      warnings.push('No Confluence validation data — cannot verify ADR publication');
    }
  }

  // ── Design ──────────────────────────────────────────────────────

  private auditDesign(
    result: LayerResult,
    proof: ProofAuditCheck[],
    issues: string[],
    warnings: string[],
  ): void {
    const output = result.artifacts?.validatedOutput as Record<string, unknown> | undefined;
    const hasOutput = output !== undefined && output !== null;
    proof.push({
      check: 'design:has-validated-output',
      passed: hasOutput,
      evidence: hasOutput ? 'Validated output present' : 'No validated output',
    });
    if (!hasOutput) {
      issues.push('Design produced no validated output');
      return;
    }

    // ADD should be published to Confluence in the ID space
    const confluenceValidation = result.artifacts?.confluenceValidation as Record<string, unknown> | undefined;
    if (confluenceValidation) {
      const addPublished = confluenceValidation.addPublished === true;
      proof.push({
        check: 'design:add-published',
        passed: addPublished,
        evidence: addPublished
          ? `ADD published: ${confluenceValidation.pageTitle} (${confluenceValidation.pageUrl})`
          : `ADD not published. Issues: ${(confluenceValidation.issues as string[])?.join(', ') ?? 'unknown'}`,
      });
      if (!addPublished) {
        issues.push('Design ADD was not published to Confluence');
      }

      // Verify the ADD is in the ID space (not EA or anywhere else)
      const pageUrl = confluenceValidation.pageUrl as string | undefined;
      if (addPublished && pageUrl) {
        const inIdSpace = pageUrl.includes('/spaces/ID/');
        proof.push({
          check: 'design:add-in-id-space',
          passed: inIdSpace,
          evidence: inIdSpace
            ? `ADD is in the ID space: ${pageUrl}`
            : `ADD is NOT in the ID space: ${pageUrl}`,
        });
        if (!inIdSpace) {
          issues.push(`ADD was published to the wrong Confluence space — URL must contain /spaces/ID/ but got: ${pageUrl}`);
        }
      }
    } else {
      warnings.push('No Confluence validation data — cannot verify ADD publication');
    }

    // Compliance matrix should exist
    const compliance = output.compliance as Record<string, unknown> | undefined;
    const hasCompliance = !!compliance?.status;
    proof.push({
      check: 'design:has-compliance-matrix',
      passed: hasCompliance,
      evidence: hasCompliance
        ? `Compliance status: ${compliance!.status}`
        : 'No compliance matrix in output',
    });
    if (!hasCompliance) {
      issues.push('Design output missing compliance matrix');
    }

    // Standards should have been reviewed
    const standardsReviewed = output.standards_reviewed as unknown[] | undefined;
    const hasStandards = Array.isArray(standardsReviewed) && standardsReviewed.length > 0;
    proof.push({
      check: 'design:standards-reviewed',
      passed: hasStandards,
      evidence: hasStandards
        ? `${standardsReviewed!.length} standards reviewed`
        : 'No standards reviewed',
    });
    if (!hasStandards) {
      warnings.push('Design did not review any standards');
    }
  }

  // ── Development ─────────────────────────────────────────────────

  private auditDevelopment(
    result: LayerResult,
    proof: ProofAuditCheck[],
    issues: string[],
    warnings: string[],
  ): void {
    const devValidation = result.artifacts?.developmentValidation as Record<string, unknown> | undefined;

    // Must have a branch
    const branch = devValidation?.branch as string | undefined;
    const hasBranch = !!branch && branch.length > 0;
    proof.push({
      check: 'development:has-branch',
      passed: hasBranch,
      evidence: hasBranch ? `Branch: ${branch}` : 'No branch created',
    });
    if (!hasBranch) {
      issues.push('Development did not create a feature branch');
    }

    // Must have a PR
    const prNumber = devValidation?.prNumber as number | undefined;
    const hasPr = typeof prNumber === 'number' && prNumber > 0;
    proof.push({
      check: 'development:has-pr',
      passed: hasPr,
      evidence: hasPr ? `PR #${prNumber} (${devValidation?.prUrl})` : 'No PR created',
    });
    if (!hasPr) {
      issues.push('Development did not create a pull request');
    }

    // Files should have been changed
    const filesChanged = devValidation?.filesChanged as number | undefined;
    const hasFiles = typeof filesChanged === 'number' && filesChanged > 0;
    proof.push({
      check: 'development:files-changed',
      passed: hasFiles,
      evidence: hasFiles ? `${filesChanged} files changed` : 'No files changed',
    });
    if (!hasFiles) {
      issues.push('Development reports no files changed');
    }

    // Post-flight proof items
    const postFlightResult = result.artifacts?.postFlightResult as Record<string, unknown> | undefined;
    if (postFlightResult) {
      const postFlightPassed = postFlightResult.passed === true;
      const criticalCount = (postFlightResult.critical as string[])?.length ?? 0;
      proof.push({
        check: 'development:post-flight-passed',
        passed: postFlightPassed,
        evidence: postFlightPassed
          ? `Post-flight passed (${(postFlightResult.proof as unknown[])?.length ?? 0} checks)`
          : `Post-flight failed: ${criticalCount} critical issue(s)`,
      });
      if (!postFlightPassed) {
        issues.push(`Development post-flight has ${criticalCount} critical issue(s)`);
      }

      // Audit individual proof items
      const proofItems = postFlightResult.proof as Array<{ check: string; passed: boolean; evidence: string }> | undefined;
      if (proofItems) {
        const failedProofs = proofItems.filter(p => !p.passed);
        for (const fp of failedProofs) {
          proof.push({
            check: `development:proof:${fp.check}`,
            passed: false,
            evidence: fp.evidence,
          });
        }
        if (failedProofs.length > 0) {
          warnings.push(`${failedProofs.length} post-flight proof check(s) failed`);
        }
      }
    }

    // Stories should have been implemented
    const storiesImplemented = devValidation?.storiesImplemented as number | undefined;
    if (typeof storiesImplemented === 'number') {
      const storiesBlocked = devValidation?.storiesBlocked as number | undefined ?? 0;
      proof.push({
        check: 'development:stories-implemented',
        passed: storiesImplemented > 0,
        evidence: `${storiesImplemented} implemented, ${storiesBlocked} blocked`,
      });
      if (storiesImplemented === 0) {
        warnings.push('Development reports no stories implemented');
      }
      if (storiesBlocked > 0) {
        warnings.push(`${storiesBlocked} stories are blocked`);
      }
    }
  }

  // ── Build ───────────────────────────────────────────────────────

  private auditBuild(
    result: LayerResult,
    proof: ProofAuditCheck[],
    issues: string[],
    warnings: string[],
  ): void {
    const buildValidation = result.artifacts?.buildValidation as Record<string, unknown> | undefined;
    if (!buildValidation) {
      issues.push('Build produced no validation data');
      proof.push({
        check: 'build:has-validation',
        passed: false,
        evidence: 'No buildValidation in artifacts',
      });
      return;
    }

    // CI checks should pass
    const overallStatus = buildValidation.overallStatus as string | undefined;
    const ciPassed = overallStatus === 'success' || overallStatus === 'pass';
    proof.push({
      check: 'build:ci-passed',
      passed: ciPassed,
      evidence: `Build status: ${overallStatus ?? 'unknown'}`,
    });
    if (!ciPassed && overallStatus !== 'partial') {
      issues.push(`Build CI status: ${overallStatus}`);
    } else if (overallStatus === 'partial') {
      warnings.push('Build completed with partial status — some checks may have failed');
    }

    // GH checks
    const ghChecksPassed = buildValidation.ghChecksPassed as number | undefined ?? 0;
    const ghChecksTotal = buildValidation.ghChecksTotal as number | undefined ?? 0;
    proof.push({
      check: 'build:gh-checks',
      passed: ghChecksPassed === ghChecksTotal,
      evidence: `${ghChecksPassed}/${ghChecksTotal} GitHub checks passed`,
    });
  }

  // ── CI Pipeline ─────────────────────────────────────────────────

  private auditCiPipeline(
    result: LayerResult,
    proof: ProofAuditCheck[],
    issues: string[],
    warnings: string[],
  ): void {
    const ciValidation = result.artifacts?.ciPipelineValidation as Record<string, unknown> | undefined;
    if (!ciValidation) {
      issues.push('CI Pipeline produced no validation data');
      proof.push({
        check: 'ci-pipeline:has-validation',
        passed: false,
        evidence: 'No ciPipelineValidation in artifacts',
      });
      return;
    }

    // Pipeline file should have been created
    const pipelineFile = ciValidation.pipelineFile as string | undefined;
    const hasPipelineFile = !!pipelineFile && pipelineFile.length > 0;
    proof.push({
      check: 'ci-pipeline:pipeline-file-created',
      passed: hasPipelineFile,
      evidence: hasPipelineFile ? `Pipeline file: ${pipelineFile}` : 'No pipeline file reported',
    });
    if (!hasPipelineFile) {
      issues.push('CI Pipeline did not create a pipeline YAML file');
    }

    // CI run should have completed
    const ciRunStatus = ciValidation.ciRunStatus as string | undefined;
    const ciCompleted = ciRunStatus === 'success' || ciRunStatus === 'failure';
    proof.push({
      check: 'ci-pipeline:ci-run-completed',
      passed: ciCompleted,
      evidence: `CI run status: ${ciRunStatus ?? 'unknown'}`,
    });
    if (!ciCompleted) {
      warnings.push(`CI run status is "${ciRunStatus ?? 'unknown'}" — pipeline may not have completed`);
    }

    // CI run should have passed
    const ciPassed = ciRunStatus === 'success';
    proof.push({
      check: 'ci-pipeline:ci-run-passed',
      passed: ciPassed,
      evidence: ciPassed ? 'CI pipeline passed all applicable layers' : `CI run status: ${ciRunStatus}`,
    });
    if (!ciPassed && ciCompleted) {
      const layersFailed = ciValidation.layersFailed as number | undefined ?? 0;
      issues.push(`CI pipeline failed: ${layersFailed} layer(s) failed`);
    }

    // Security layer (Layer 7) should always be covered
    const layersFailed = ciValidation.layersFailed as number | undefined ?? 0;
    const layersApplicable = ciValidation.layersApplicable as number | undefined ?? 0;
    proof.push({
      check: 'ci-pipeline:layer-coverage',
      passed: layersFailed === 0,
      evidence: `${layersApplicable} applicable layers, ${layersFailed} failed`,
    });
    if (layersFailed > 0) {
      warnings.push(`${layersFailed} CI pipeline layer(s) failed`);
    }
  }

  // ── Test ────────────────────────────────────────────────────────

  private auditTest(
    result: LayerResult,
    proof: ProofAuditCheck[],
    issues: string[],
    warnings: string[],
    context: RunContext,
  ): void {
    const output = result.artifacts?.validatedOutput as Record<string, unknown> | undefined;
    const hasOutput = output !== undefined && output !== null;
    proof.push({
      check: 'test:has-validated-output',
      passed: hasOutput,
      evidence: hasOutput ? 'Validated output present' : 'No validated output',
    });
    if (!hasOutput) {
      issues.push('Test produced no validated output');
      return;
    }

    // Gate recommendation should not be "block"
    const testValidation = result.artifacts?.testValidation as Record<string, unknown> | undefined;
    if (testValidation) {
      const gateRecommendation = testValidation.gateRecommendation as string | undefined;
      const notBlocked = gateRecommendation !== 'block';
      proof.push({
        check: 'test:gate-not-blocked',
        passed: notBlocked,
        evidence: `Gate recommendation: ${gateRecommendation ?? 'unknown'}`,
      });
      if (!notBlocked) {
        issues.push('Test gate recommendation is BLOCK');
      }

      // AC coverage — advisory only when CI Pipeline layer confirmed quality
      const acCoveragePercent = testValidation.acCoveragePercent as number | undefined;
      const ciPipelinePassed = context.previousResults['ci-pipeline']?.success === true &&
        (context.previousResults['ci-pipeline']?.artifacts?.ciPipelineValidation as Record<string, unknown>)?.ciRunStatus === 'success';

      if (typeof acCoveragePercent === 'number') {
        // With CI Pipeline confirmation, AC coverage < 50% is still a warning (not a failure)
        // Without CI Pipeline, flag anything < 80% as an issue
        const threshold = ciPipelinePassed ? 50 : 80;
        const coverageOk = acCoveragePercent >= threshold;
        proof.push({
          check: 'test:ac-coverage',
          passed: coverageOk,
          evidence: `AC coverage: ${acCoveragePercent}%${ciPipelinePassed ? ' (CI Pipeline confirmed quality)' : ''}`,
        });
        if (!coverageOk) {
          const msg = `Test AC coverage is ${acCoveragePercent}% (< ${threshold}% threshold${ciPipelinePassed ? '' : ' — CI Pipeline not confirmed'})`;
          ciPipelinePassed ? warnings.push(msg) : issues.push(msg);
        }
      }

      // Security findings
      const securityCritical = testValidation.securityCritical as number | undefined ?? 0;
      const securityHigh = testValidation.securityHigh as number | undefined ?? 0;
      const noBlockingSecurity = securityCritical === 0 && securityHigh === 0;
      proof.push({
        check: 'test:no-critical-security',
        passed: noBlockingSecurity,
        evidence: noBlockingSecurity
          ? 'No critical/high security findings'
          : `${securityCritical} critical, ${securityHigh} high security findings`,
      });
      if (!noBlockingSecurity) {
        issues.push(`Test found ${securityCritical} critical and ${securityHigh} high security findings`);
      }
    }
  }

  // ── Deploy ──────────────────────────────────────────────────────

  private auditDeploy(
    result: LayerResult,
    proof: ProofAuditCheck[],
    issues: string[],
    warnings: string[],
  ): void {
    const deployValidation = result.artifacts?.deployValidation as Record<string, unknown> | undefined;
    if (!deployValidation) {
      issues.push('Deploy produced no validation data');
      proof.push({
        check: 'deploy:has-validation',
        passed: false,
        evidence: 'No deployValidation in artifacts',
      });
      return;
    }

    // Overall status should not be failed
    const overallStatus = deployValidation.overallStatus as string | undefined;
    const notFailed = overallStatus !== 'failed';
    proof.push({
      check: 'deploy:not-failed',
      passed: notFailed,
      evidence: `Deploy status: ${overallStatus ?? 'unknown'}`,
    });
    if (!notFailed) {
      issues.push(`Deploy overall status: failed`);
    }

    // PR should be merged
    const prMerged = deployValidation.prMerged as boolean | undefined;
    proof.push({
      check: 'deploy:pr-merged',
      passed: prMerged === true,
      evidence: prMerged ? 'PR merged' : 'PR not merged',
    });
    if (!prMerged) {
      issues.push('Deploy did not merge the PR');
    }

    // At least one environment should be deployed
    const highestEnvDeployed = deployValidation.highestEnvDeployed as string | undefined;
    const hasDeployment = !!highestEnvDeployed && highestEnvDeployed !== 'none';
    proof.push({
      check: 'deploy:has-deployment',
      passed: hasDeployment,
      evidence: hasDeployment
        ? `Highest environment: ${highestEnvDeployed}`
        : 'No environments deployed',
    });
    if (!hasDeployment) {
      warnings.push('Deploy did not deploy to any environment');
    }

    // Check for blocking issues
    const blockingIssues = deployValidation.blockingIssues as string[] | undefined;
    if (blockingIssues && blockingIssues.length > 0) {
      proof.push({
        check: 'deploy:no-blocking-issues',
        passed: false,
        evidence: `${blockingIssues.length} blocking issue(s): ${blockingIssues[0]}`,
      });
      warnings.push(`Deploy has ${blockingIssues.length} blocking issue(s)`);
    }
  }

  // ── Release ─────────────────────────────────────────────────────

  private auditRelease(
    result: LayerResult,
    proof: ProofAuditCheck[],
    issues: string[],
    warnings: string[],
  ): void {
    const releaseValidation = result.artifacts?.releaseValidation as Record<string, unknown> | undefined;
    if (!releaseValidation) {
      issues.push('Release produced no validation data');
      proof.push({
        check: 'release:has-validation',
        passed: false,
        evidence: 'No releaseValidation in artifacts',
      });
      return;
    }

    // Version should exist
    const version = releaseValidation.version as string | undefined;
    const hasVersion = !!version && version.length > 0;
    proof.push({
      check: 'release:has-version',
      passed: hasVersion,
      evidence: hasVersion ? `Version: ${version}` : 'No version in release validation',
    });
    if (!hasVersion) {
      issues.push('Release has no version');
    }

    // Tag should be created
    const tagCreated = releaseValidation.tagCreated as boolean | undefined;
    proof.push({
      check: 'release:tag-created',
      passed: tagCreated === true,
      evidence: tagCreated ? `Git tag created: ${version}` : 'Git tag not created',
    });
    if (!tagCreated) {
      issues.push('Release did not create a git tag');
    }

    // GitHub release should be created
    const releaseCreated = releaseValidation.releaseCreated as boolean | undefined;
    proof.push({
      check: 'release:github-release',
      passed: releaseCreated === true,
      evidence: releaseCreated
        ? `GitHub release: ${releaseValidation.releaseUrl}`
        : 'GitHub release not created',
    });
    if (!releaseCreated) {
      warnings.push('GitHub release was not created');
    }

    // Check blocking issues
    const blockingIssues = releaseValidation.blockingIssues as string[] | undefined;
    if (blockingIssues && blockingIssues.length > 0) {
      proof.push({
        check: 'release:no-blocking-issues',
        passed: false,
        evidence: `${blockingIssues.length} blocking issue(s): ${blockingIssues[0]}`,
      });
      warnings.push(`Release has ${blockingIssues.length} blocking issue(s)`);
    }
  }

  // ── Close ───────────────────────────────────────────────────────

  private auditClose(
    result: LayerResult,
    proof: ProofAuditCheck[],
    issues: string[],
    warnings: string[],
  ): void {
    const output = result.artifacts?.validatedOutput as Record<string, unknown> | undefined;
    const hasOutput = output !== undefined && output !== null;
    proof.push({
      check: 'close:has-validated-output',
      passed: hasOutput,
      evidence: hasOutput ? 'Validated output present' : 'No validated output',
    });
    if (!hasOutput) {
      issues.push('Close produced no validated output');
      return;
    }

    const closeValidation = result.artifacts?.closeValidation as Record<string, unknown> | undefined;
    if (closeValidation) {
      // AC delivery should be verified
      const acDeliveryPercent = closeValidation.acDeliveryPercent as number | undefined;
      if (typeof acDeliveryPercent === 'number') {
        const deliveryOk = acDeliveryPercent >= 80;
        proof.push({
          check: 'close:ac-delivery',
          passed: deliveryOk,
          evidence: `AC delivery: ${acDeliveryPercent}%`,
        });
        if (!deliveryOk) {
          warnings.push(`Close AC delivery is ${acDeliveryPercent}% (< 80%)`);
        }
      }

      // Jira transition should have happened
      const issueTransitioned = closeValidation.issueTransitioned as boolean | undefined;
      proof.push({
        check: 'close:jira-transitioned',
        passed: issueTransitioned === true,
        evidence: issueTransitioned ? 'Jira issue transitioned' : 'Jira issue not transitioned',
      });
      if (!issueTransitioned) {
        warnings.push('Close did not transition the Jira issue');
      }

      // Confluence docs should be verified
      const addFound = closeValidation.addFound as boolean | undefined;
      const adrFound = closeValidation.adrFound as boolean | undefined;
      proof.push({
        check: 'close:confluence-docs',
        passed: (addFound === true) || (adrFound === true),
        evidence: `ADD: ${addFound ? 'found' : 'not found'}, ADR: ${adrFound ? 'found' : 'not found'}`,
      });
    }
  }

  // ── Maintenance ─────────────────────────────────────────────────

  private auditMaintenance(
    result: LayerResult,
    proof: ProofAuditCheck[],
    issues: string[],
    warnings: string[],
  ): void {
    const output = result.artifacts?.validatedOutput as Record<string, unknown> | undefined;
    const hasOutput = output !== undefined && output !== null;
    proof.push({
      check: 'maintenance:has-validated-output',
      passed: hasOutput,
      evidence: hasOutput ? 'Validated output present' : 'No validated output',
    });
    if (!hasOutput) {
      issues.push('Maintenance produced no validated output');
      return;
    }

    const maintenanceValidation = result.artifacts?.maintenanceValidation as Record<string, unknown> | undefined;
    if (maintenanceValidation) {
      // Overall health should be reported
      const overallHealth = maintenanceValidation.overallHealth as string | undefined;
      const hasHealth = !!overallHealth;
      proof.push({
        check: 'maintenance:has-health-report',
        passed: hasHealth,
        evidence: hasHealth ? `Health: ${overallHealth}` : 'No health report',
      });
      if (!hasHealth) {
        warnings.push('Maintenance did not produce a health report');
      }

      // Check for critical vulnerabilities
      const vulnCritical = maintenanceValidation.vulnCritical as number | undefined ?? 0;
      const noCriticalVulns = vulnCritical === 0;
      proof.push({
        check: 'maintenance:no-critical-vulns',
        passed: noCriticalVulns,
        evidence: noCriticalVulns
          ? 'No critical vulnerabilities'
          : `${vulnCritical} critical vulnerabilities found`,
      });
      if (!noCriticalVulns) {
        warnings.push(`Maintenance found ${vulnCritical} critical vulnerabilities`);
      }

      // Report should have been posted
      const reportPosted = maintenanceValidation.reportPosted as boolean | undefined;
      proof.push({
        check: 'maintenance:report-posted',
        passed: reportPosted === true,
        evidence: reportPosted ? 'Maintenance report posted' : 'Maintenance report not posted',
      });
    }
  }
}
