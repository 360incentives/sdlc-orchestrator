import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { SDLCConfig, LayerConfig, LayerName, LAYER_NAMES } from './types.js';

const DEFAULT_LAYER_CONFIG: LayerConfig = {
  enabled: true,
};

const DEFAULT_CONFIG: SDLCConfig = {
  daemon: {
    baseUrl: 'http://127.0.0.1:7777/api/v1',
    port: 7777,
  },
  defaults: {
    model: 'sonnet',
    maxTurns: 50,
    permissionPromptTool: '',
    dangerouslySkipPermissions: true,
    dangerouslySkipPermissionsTimeoutMinutes: 30,
  },
  layers: {
    initiation: { enabled: true, model: 'sonnet' },
    planning: { enabled: true, model: 'opus' },
    design: { enabled: true, model: 'sonnet' },
    development: { enabled: true, model: 'opus', maxTurns: 200 },
    build: { enabled: true, model: 'sonnet' },
    'ci-pipeline': { enabled: true, model: 'sonnet', maxTurns: 80 },
    test: { enabled: true, model: 'sonnet' },
    deploy: { enabled: false },
    release: { enabled: true, model: 'sonnet' },
    close: { enabled: true, model: 'sonnet' },
    maintenance: { enabled: false },
  },
};

export function loadConfig(configPath?: string): SDLCConfig {
  if (!configPath) {
    // Look for sdlc.config.json in current directory
    const localPath = resolve(process.cwd(), 'sdlc.config.json');
    if (existsSync(localPath)) {
      configPath = localPath;
    }
  }

  if (!configPath || !existsSync(configPath)) {
    return DEFAULT_CONFIG;
  }

  const raw = JSON.parse(readFileSync(configPath, 'utf-8'));
  const resolved = resolveEnvVars(raw);
  return mergeConfig(DEFAULT_CONFIG, resolved as Partial<SDLCConfig>);
}

/**
 * Recursively resolve environment variable references in config values.
 * Supports ${ENV_VAR} and $ENV_VAR syntax in string values.
 */
function resolveEnvVars(obj: unknown): unknown {
  if (typeof obj === 'string') {
    return obj.replace(/\$\{([^}]+)\}|\$([A-Z_][A-Z0-9_]*)/g, (match, braced, bare) => {
      const key = braced || bare;
      const val = process.env[key];
      if (val === undefined) {
        console.warn(`[config] Environment variable ${key} is not set (referenced in config)`);
        return match; // preserve original so it's obvious what's missing
      }
      return val;
    });
  }
  if (Array.isArray(obj)) {
    return obj.map(resolveEnvVars);
  }
  if (obj !== null && typeof obj === 'object') {
    return Object.fromEntries(
      Object.entries(obj).map(([k, v]) => [k, resolveEnvVars(v)]),
    );
  }
  return obj;
}

function mergeConfig(base: SDLCConfig, override: Partial<SDLCConfig>): SDLCConfig {
  return {
    daemon: { ...base.daemon, ...override.daemon },
    defaults: { ...base.defaults, ...override.defaults },
    confluence: override.confluence ?? base.confluence,
    jira: override.jira ?? base.jira,
    github: override.github ?? base.github,
    tfc: override.tfc ?? base.tfc,
    unleash: override.unleash ?? base.unleash,
    pipelineStandards: override.pipelineStandards ?? base.pipelineStandards,
    layers: mergeLayerConfigs(base.layers, override.layers),
  };
}

function mergeLayerConfigs(
  base: Record<LayerName, LayerConfig>,
  override?: Partial<Record<LayerName, Partial<LayerConfig>>>
): Record<LayerName, LayerConfig> {
  if (!override) return base;

  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (key in result && value) {
      result[key as LayerName] = { ...result[key as LayerName], ...value };
    }
  }
  return result;
}
