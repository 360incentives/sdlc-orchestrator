import { Router } from 'express';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Logger } from 'winston';
import { LAYER_NAMES } from '../../../src/types.js';
import type { LayerName } from '../../../src/types.js';

const REDACTED = '***REDACTED***';

export function createConfigRoutes(logger: Logger, configPath?: string): Router {
  const router = Router();

  const resolvedPath = configPath
    ? resolve(configPath)
    : resolve(process.cwd(), 'sdlc.config.json');

  // GET /config — Return current config with secrets redacted
  router.get('/config', (_req, res) => {
    if (!existsSync(resolvedPath)) {
      res.status(404).json({ error: 'Config file not found' });
      return;
    }

    try {
      const raw = JSON.parse(readFileSync(resolvedPath, 'utf-8'));
      const redacted = redactSecrets(raw);
      res.json(redacted);
    } catch (err) {
      logger.error(`Failed to read config: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({ error: 'Failed to read config' });
    }
  });

  // PUT /config/layers/:layer — Update layer config
  router.put('/config/layers/:layer', (req, res) => {
    const { layer } = req.params;

    if (!LAYER_NAMES.includes(layer as LayerName)) {
      res.status(400).json({ error: `Invalid layer: ${layer}` });
      return;
    }

    if (!existsSync(resolvedPath)) {
      res.status(404).json({ error: 'Config file not found' });
      return;
    }

    try {
      const raw = JSON.parse(readFileSync(resolvedPath, 'utf-8'));
      const { enabled, model, maxTurns } = req.body;

      if (!raw.layers) raw.layers = {};
      if (!raw.layers[layer]) raw.layers[layer] = {};

      if (typeof enabled === 'boolean') raw.layers[layer].enabled = enabled;
      if (model && ['opus', 'sonnet', 'haiku'].includes(model)) raw.layers[layer].model = model;
      if (typeof maxTurns === 'number' && maxTurns > 0) raw.layers[layer].maxTurns = maxTurns;

      writeFileSync(resolvedPath, JSON.stringify(raw, null, 2));
      logger.info(`Updated layer config for ${layer}`);

      res.json({ layer, config: raw.layers[layer] });
    } catch (err) {
      logger.error(`Failed to update config: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({ error: 'Failed to update config' });
    }
  });

  return router;
}

function redactSecrets(obj: unknown): unknown {
  if (typeof obj === 'string') {
    // Redact strings that look like API tokens or private keys
    if (obj.length > 20 && /^(ATATT|xox|ghp_|gho_|ghs_|github_|sk-|Bearer\s|-----BEGIN)/.test(obj)) {
      return REDACTED;
    }
    // Redact env var references that contain "token", "key", "secret", "password"
    if (/token|key|secret|password/i.test(obj) && obj.startsWith('$')) {
      return obj; // Keep env var references visible
    }
    return obj;
  }
  if (Array.isArray(obj)) return obj.map(redactSecrets);
  if (obj !== null && typeof obj === 'object') {
    return Object.fromEntries(
      Object.entries(obj).map(([k, v]) => {
        // Redact values for keys that suggest secrets
        if (/apiToken|privateKey|secret|password/i.test(k) && typeof v === 'string' && v.length > 10) {
          return [k, REDACTED];
        }
        return [k, redactSecrets(v)];
      }),
    );
  }
  return obj;
}
