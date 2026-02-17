import { readFileSync, existsSync } from 'node:fs';
import { load as loadYaml } from 'js-yaml';
import { logger } from './logger.js';

// --- Types ---

export interface EnvironmentGate {
  min_coverage_threshold: number;
  min_pass_rate_threshold: number;
  allow_skipped_tests: boolean;
  block_deployment_on_failure: boolean;
  require_integration_tests: boolean;
  require_e2e_tests?: boolean;
  performance_regression_threshold?: number;
  security_scan_required?: boolean;
}

export interface TerraformGate {
  require_validation: boolean;
  require_unit_tests: boolean;
  require_localstack_tests: boolean;
  block_deployment_on_failure: boolean;
  allow_validation_warnings: boolean;
  security_scan_required: boolean;
  require_plan_approval?: boolean;
}

export interface DeploymentEnvironment {
  canonical: string;
  aliases: string[];
}

// --- Environment alias mapping ---
// Orchestrator uses: dev, qa, stage, prod
// quality-gates.yml uses: dev, development, qa, staging, production, feature, hotfix

/** Map orchestrator env names to quality-gates.yml names */
const ORCH_TO_YAML: Record<string, string> = {
  dev: 'dev',
  qa: 'qa',
  stage: 'staging',
  prod: 'production',
};

/** Map quality-gates.yml names to orchestrator canonical names */
const YAML_TO_ORCH: Record<string, string> = {
  dev: 'dev',
  development: 'dev',
  qa: 'qa',
  staging: 'stage',
  production: 'prod',
  feature: 'feature',
  hotfix: 'hotfix',
};

/** Deployment-target environments (excludes branch-type gates like feature, hotfix) */
const DEPLOYMENT_ENVS = ['dev', 'qa', 'stage', 'prod'];

// --- PipelineStandards class ---

export class PipelineStandards {
  private environments: Map<string, EnvironmentGate> = new Map();
  private frameworkOverrides: Map<string, Map<string, Partial<EnvironmentGate>>> = new Map();
  private terraformGates: Map<string, TerraformGate> = new Map();

  constructor(yamlPath: string) {
    const raw = readFileSync(yamlPath, 'utf-8');
    const parsed = loadYaml(raw) as Record<string, unknown>;

    for (const [key, value] of Object.entries(parsed)) {
      if (key === 'framework_overrides') {
        this.parseFrameworkOverrides(value as Record<string, unknown>);
      } else if (typeof value === 'object' && value !== null) {
        this.environments.set(key, value as EnvironmentGate);
      }
    }
  }

  private parseFrameworkOverrides(overrides: Record<string, unknown>): void {
    for (const [framework, envs] of Object.entries(overrides)) {
      if (framework === 'terraform') {
        // Terraform gates have a different shape
        for (const [env, gate] of Object.entries(envs as Record<string, unknown>)) {
          this.terraformGates.set(env, gate as TerraformGate);
        }
        continue;
      }

      const envMap = new Map<string, Partial<EnvironmentGate>>();
      for (const [env, gate] of Object.entries(envs as Record<string, unknown>)) {
        envMap.set(env, gate as Partial<EnvironmentGate>);
      }
      this.frameworkOverrides.set(framework, envMap);
    }
  }

  /**
   * Get the canonical deployment environment names used by the orchestrator.
   */
  getRequiredEnvironments(): string[] {
    return [...DEPLOYMENT_ENVS];
  }

  /**
   * Get deployment environments with their aliases for post-flight directory validation.
   */
  getDeploymentEnvironments(): DeploymentEnvironment[] {
    return [
      { canonical: 'dev', aliases: ['dev'] },
      { canonical: 'qa', aliases: ['qa'] },
      { canonical: 'stage', aliases: ['stage', 'staging'] },
      { canonical: 'prod', aliases: ['prod', 'production'] },
    ];
  }

  /**
   * Resolve environment thresholds with optional framework override.
   * Accepts both orchestrator names (stage, prod) and YAML names (staging, production).
   */
  getEnvironmentThresholds(env: string, framework?: string): EnvironmentGate | undefined {
    // Normalize to YAML name
    const yamlEnv = ORCH_TO_YAML[env] ?? env;
    const base = this.environments.get(yamlEnv);
    if (!base) return undefined;

    if (!framework) return base;

    // Apply framework override
    const fwOverrides = this.frameworkOverrides.get(framework);
    if (!fwOverrides) return base;

    const override = fwOverrides.get(yamlEnv);
    if (!override) return base;

    return { ...base, ...override };
  }

  /**
   * Get terraform-specific gates for an environment.
   */
  getTerraformGates(env: string): TerraformGate | undefined {
    const yamlEnv = ORCH_TO_YAML[env] ?? env;
    return this.terraformGates.get(yamlEnv);
  }

  /**
   * Format standards as a markdown section tailored for a specific layer.
   */
  formatForPrompt(layer: 'development' | 'build' | 'test', framework?: string): string {
    switch (layer) {
      case 'development':
        return this.formatDevelopmentPrompt(framework);
      case 'build':
        return this.formatBuildPrompt(framework);
      case 'test':
        return this.formatTestPrompt(framework);
    }
  }

  private formatDevelopmentPrompt(framework?: string): string {
    const lines: string[] = [
      '## CI/CD Quality Gate Standards (from quality-gates.yml)',
      '',
      'Your code will be evaluated against these official CI/CD pipeline thresholds after push. Ensure tests meet coverage requirements for each target environment.',
      '',
      '### Coverage & Pass Rate Thresholds',
      '| Environment | Min Coverage | Min Pass Rate | Block on Failure | Integration Tests | E2E Tests |',
      '|-------------|-------------|---------------|------------------|-------------------|-----------|',
    ];

    for (const env of DEPLOYMENT_ENVS) {
      const gate = this.getEnvironmentThresholds(env, framework);
      if (!gate) continue;
      lines.push(
        `| ${env.padEnd(11)} | ${String(gate.min_coverage_threshold).padEnd(11)}% | ${String(gate.min_pass_rate_threshold).padEnd(13)}% | ${gate.block_deployment_on_failure ? 'Yes' : 'No'} | ${gate.require_integration_tests ? 'Required' : 'No'} | ${gate.require_e2e_tests ? 'Required' : 'No'} |`,
      );
    }

    if (framework) {
      lines.push(``, `(${framework} framework overrides applied)`);
    }

    // Terraform gates
    const hasTerraform = DEPLOYMENT_ENVS.some(e => this.getTerraformGates(e));
    if (hasTerraform) {
      lines.push(
        '',
        '### Terraform Requirements (per environment)',
        '| Environment | Validation | Unit Tests | LocalStack | Security Scan | Warnings OK |',
        '|-------------|-----------|------------|------------|---------------|-------------|',
      );
      for (const env of DEPLOYMENT_ENVS) {
        const tg = this.getTerraformGates(env);
        if (!tg) continue;
        lines.push(
          `| ${env.padEnd(11)} | ${tg.require_validation ? 'Required' : 'No'} | ${tg.require_unit_tests ? 'Required' : 'No'} | ${tg.require_localstack_tests ? 'Required' : 'No'} | ${tg.security_scan_required ? 'Required' : 'No'} | ${tg.allow_validation_warnings ? 'Yes' : 'No'} |`,
        );
      }
    }

    lines.push('', 'These thresholds are enforced by CI (GitHub Actions). Write code that will pass these gates.');

    return lines.join('\n');
  }

  private formatBuildPrompt(framework?: string): string {
    const lines: string[] = ['## CI Pipeline Thresholds', ''];

    // Coverage line
    const coverages = DEPLOYMENT_ENVS
      .map(env => {
        const gate = this.getEnvironmentThresholds(env, framework);
        return gate ? `${env}>=${gate.min_coverage_threshold}%` : null;
      })
      .filter(Boolean);
    lines.push(`Coverage: ${coverages.join(', ')}${framework ? ` (${framework})` : ''}`);

    // Pass rate line
    const passRates = DEPLOYMENT_ENVS
      .map(env => {
        const gate = this.getEnvironmentThresholds(env, framework);
        return gate ? `${env}>=${gate.min_pass_rate_threshold}%` : null;
      })
      .filter(Boolean);
    lines.push(`Pass rate: ${passRates.join(', ')}`);

    // Terraform line
    const hasTerraform = DEPLOYMENT_ENVS.some(e => this.getTerraformGates(e));
    if (hasTerraform) {
      const tfParts: string[] = [];
      const firstValidation = DEPLOYMENT_ENVS.find(e => this.getTerraformGates(e)?.require_validation);
      if (firstValidation) tfParts.push(`validation from ${firstValidation}`);
      const firstUnit = DEPLOYMENT_ENVS.find(e => this.getTerraformGates(e)?.require_unit_tests);
      if (firstUnit) tfParts.push(`unit tests from ${firstUnit}`);
      const firstSecurity = DEPLOYMENT_ENVS.find(e => this.getTerraformGates(e)?.security_scan_required);
      if (firstSecurity) tfParts.push(`security scan from ${firstSecurity}`);
      lines.push(`Terraform: ${tfParts.join(', ')}`);
    }

    lines.push('', 'When fixing CI failures, ensure your changes bring metrics above these thresholds.');

    return lines.join('\n');
  }

  private formatTestPrompt(framework?: string): string {
    const lines: string[] = [
      '## CI/CD Quality Gate Standards (Official Thresholds)',
      '',
      'IMPORTANT: Use these official thresholds for your gate_recommendation decision, overriding the default values in your instructions.',
      '',
    ];

    // Gate decision rules using lowest env threshold
    const devGate = this.getEnvironmentThresholds('dev', framework);
    if (devGate) {
      lines.push(
        '### Gate Decision Rules',
        `- **block** if: coverage < ${devGate.min_coverage_threshold}% (dev minimum) OR critical security issues`,
        `- **human_review_required** if: coverage between ${devGate.min_coverage_threshold}% and 95% OR non-critical compliance violations`,
        '- **proceed** if: coverage >= 95% AND no critical/high security issues AND all compliance checks pass',
        '',
      );
    }

    // Full environment table
    lines.push(
      '### Environment Thresholds',
      '| Environment | Min Coverage | Min Pass Rate | Block on Failure | Security Scan | Integration Tests |',
      '|-------------|-------------|---------------|------------------|---------------|-------------------|',
    );

    for (const env of DEPLOYMENT_ENVS) {
      const gate = this.getEnvironmentThresholds(env, framework);
      if (!gate) continue;
      lines.push(
        `| ${env.padEnd(11)} | ${String(gate.min_coverage_threshold).padEnd(11)}% | ${String(gate.min_pass_rate_threshold).padEnd(13)}% | ${gate.block_deployment_on_failure ? 'Yes' : 'No'} | ${gate.security_scan_required ? 'Required' : 'No'} | ${gate.require_integration_tests ? 'Required' : 'No'} |`,
      );
    }

    if (framework) {
      lines.push(``, `(${framework} framework overrides applied)`);
    }

    return lines.join('\n');
  }
}

/**
 * Load pipeline standards from a quality-gates.yml file.
 * Returns undefined if the file doesn't exist or can't be parsed.
 */
export function loadPipelineStandards(yamlPath: string): PipelineStandards | undefined {
  if (!existsSync(yamlPath)) {
    logger.warn(`Pipeline standards file not found: ${yamlPath}`);
    return undefined;
  }

  try {
    return new PipelineStandards(yamlPath);
  } catch (err) {
    logger.error(`Failed to load pipeline standards: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}
