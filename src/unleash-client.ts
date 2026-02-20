import { logger } from './logger.js';
import type { UnleashConfig } from './types.js';
import { globalRateLimiter } from './security/validators.js';

export interface UnleashFeature {
  name: string;
  description: string;
  type: string;
  enabled: boolean;
  stale: boolean;
  environments: Array<{
    name: string;
    enabled: boolean;
    strategies: UnleashStrategy[];
  }>;
}

export interface UnleashStrategy {
  id: string;
  name: string;
  parameters: Record<string, string>;
  segments?: number[];
}

export interface RolloutStatus {
  enabled: boolean;
  rolloutPercentage: number;
  strategies: UnleashStrategy[];
}

/**
 * Lightweight Unleash Admin API client for feature flag management.
 * Uses the Unleash REST API v2 for flag CRUD, environment targeting,
 * and progressive rollout via gradualRollout strategies.
 */
export class UnleashClient {
  // Rate limit: 30 calls per minute (conservative for admin API)
  private readonly RATE_LIMIT_PER_MINUTE = 30;

  private config: UnleashConfig;
  private baseUrl: string;

  constructor(config: UnleashConfig) {
    this.config = config;
    this.baseUrl = config.baseUrl.replace(/\/$/, '');
  }

  // --- Private HTTP helpers ---

  private async apiGet(path: string): Promise<unknown> {
    // Enforce rate limiting
    globalRateLimiter.enforceRateLimit('unleash', this.RATE_LIMIT_PER_MINUTE);

    const res = await fetch(`${this.baseUrl}/api/admin${path}`, {
      headers: {
        Authorization: this.config.apiToken,
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      throw new Error(`Unleash API GET ${res.status}: ${await res.text()}`);
    }
    return res.json();
  }

  private async apiPost(path: string, body?: unknown): Promise<unknown> {
    // Enforce rate limiting
    globalRateLimiter.enforceRateLimit('unleash', this.RATE_LIMIT_PER_MINUTE);

    const res = await fetch(`${this.baseUrl}/api/admin${path}`, {
      method: 'POST',
      headers: {
        Authorization: this.config.apiToken,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      throw new Error(`Unleash API POST ${res.status}: ${await res.text()}`);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : undefined;
  }

  private async apiPut(path: string, body: unknown): Promise<unknown> {
    // Enforce rate limiting
    globalRateLimiter.enforceRateLimit('unleash', this.RATE_LIMIT_PER_MINUTE);

    const res = await fetch(`${this.baseUrl}/api/admin${path}`, {
      method: 'PUT',
      headers: {
        Authorization: this.config.apiToken,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Unleash API PUT ${res.status}: ${await res.text()}`);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : undefined;
  }

  private get projectPath(): string {
    return `/projects/${this.config.projectId}`;
  }

  // --- Feature CRUD ---

  /**
   * Check if a feature toggle exists.
   * Returns false for 404 (flag not found).
   * Throws for network errors / auth failures so callers can distinguish
   * "flag doesn't exist" from "Unleash is unreachable".
   */
  async featureExists(flagKey: string): Promise<boolean> {
    try {
      await this.apiGet(`${this.projectPath}/features/${flagKey}`);
      return true;
    } catch (err) {
      // 404 means the flag simply doesn't exist — that's expected, return false
      if (err instanceof Error && /\b404\b/.test(err.message)) {
        return false;
      }
      // Any other error (network down, auth failure, 5xx) should propagate
      throw err;
    }
  }

  /**
   * Get feature toggle details.
   */
  async getFeature(flagKey: string): Promise<UnleashFeature> {
    return this.apiGet(`${this.projectPath}/features/${flagKey}`) as Promise<UnleashFeature>;
  }

  /**
   * Create a new boolean feature toggle.
   */
  async createFeature(
    flagKey: string,
    name: string,
    description: string,
    type: string = 'release',
  ): Promise<void> {
    await this.apiPost(`${this.projectPath}/features`, {
      name: flagKey,
      description,
      type,
      impressionData: false,
    });
    logger.info(`Created feature toggle "${flagKey}" (${name})`, 'release');
  }

  // --- Environment control ---

  /**
   * Enable a feature toggle in a specific environment.
   */
  async enableFeature(flagKey: string, environment: string): Promise<void> {
    await this.apiPost(
      `${this.projectPath}/features/${flagKey}/environments/${environment}/on`,
    );
    logger.info(`Enabled "${flagKey}" in ${environment}`, 'release');
  }

  /**
   * Disable a feature toggle in a specific environment.
   */
  async disableFeature(flagKey: string, environment: string): Promise<void> {
    await this.apiPost(
      `${this.projectPath}/features/${flagKey}/environments/${environment}/off`,
    );
    logger.info(`Disabled "${flagKey}" in ${environment}`, 'release');
  }

  // --- Strategy management ---

  /**
   * Add a strategy to a feature toggle in a specific environment.
   */
  async addStrategy(
    flagKey: string,
    environment: string,
    strategy: { name: string; parameters: Record<string, string>; segments?: number[] },
  ): Promise<string> {
    const data = await this.apiPost(
      `${this.projectPath}/features/${flagKey}/environments/${environment}/strategies`,
      strategy,
    ) as any;
    const strategyId = data?.id ?? 'unknown';
    logger.info(`Added ${strategy.name} strategy to "${flagKey}" in ${environment}`, 'release');
    return strategyId;
  }

  /**
   * Update an existing strategy.
   */
  async updateStrategy(
    flagKey: string,
    environment: string,
    strategyId: string,
    strategy: { name: string; parameters: Record<string, string>; segments?: number[] },
  ): Promise<void> {
    await this.apiPut(
      `${this.projectPath}/features/${flagKey}/environments/${environment}/strategies/${strategyId}`,
      strategy,
    );
    logger.info(`Updated ${strategy.name} strategy on "${flagKey}" in ${environment}`, 'release');
  }

  /**
   * Get the strategies for a feature in a specific environment.
   */
  async getEnvironmentStrategies(flagKey: string, environment: string): Promise<UnleashStrategy[]> {
    try {
      const feature = await this.getFeature(flagKey);
      const env = feature.environments?.find(e => e.name === environment);
      return env?.strategies ?? [];
    } catch {
      return [];
    }
  }

  // --- Convenience: segment targeting ---

  /**
   * Add a segment-based targeting strategy.
   * This targets users who belong to the specified segment.
   */
  async setSegmentTargeting(
    flagKey: string,
    environment: string,
    segmentId: number,
  ): Promise<string> {
    return this.addStrategy(flagKey, environment, {
      name: 'default',
      parameters: {},
      segments: [segmentId],
    });
  }

  // --- Convenience: gradual rollout ---

  /**
   * Add or update a gradualRollout strategy for percentage-based rollout.
   * If an existing gradualRollout strategy exists, it will be updated.
   * Otherwise a new one is created.
   */
  async setGradualRollout(
    flagKey: string,
    environment: string,
    percentage: number,
    stickiness: string = 'default',
  ): Promise<void> {
    const strategies = await this.getEnvironmentStrategies(flagKey, environment);
    const existing = strategies.find(s => s.name === 'gradualRollout');

    const strategyDef = {
      name: 'gradualRollout' as const,
      parameters: {
        percentage: String(percentage),
        stickiness,
        groupId: flagKey,
      },
    };

    if (existing) {
      await this.updateStrategy(flagKey, environment, existing.id, strategyDef);
    } else {
      await this.addStrategy(flagKey, environment, strategyDef);
    }

    logger.info(`Set gradualRollout to ${percentage}% for "${flagKey}" in ${environment}`, 'release');
  }

  // --- Convenience: rollout status ---

  /**
   * Get the rollout status for a feature across configured environments.
   */
  async getRolloutStatus(flagKey: string): Promise<Record<string, RolloutStatus>> {
    const result: Record<string, RolloutStatus> = {};

    try {
      const feature = await this.getFeature(flagKey);

      for (const env of feature.environments ?? []) {
        const gradual = env.strategies.find(s => s.name === 'gradualRollout');
        result[env.name] = {
          enabled: env.enabled,
          rolloutPercentage: gradual ? parseInt(gradual.parameters.percentage ?? '0', 10) : (env.enabled ? 100 : 0),
          strategies: env.strategies,
        };
      }
    } catch (err) {
      logger.warn(`Failed to get rollout status for "${flagKey}": ${err instanceof Error ? err.message : err}`, 'release');
    }

    return result;
  }
}
