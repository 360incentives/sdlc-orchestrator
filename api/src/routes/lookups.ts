import { Router } from 'express';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Logger } from 'winston';
import type { SDLCConfig } from '../../../src/types.js';
import { JiraClient } from '../../../src/jira-client.js';
import { TfcClient } from '../../../src/tfc-client.js';

function loadConfig(configPath?: string): SDLCConfig {
  const resolvedPath = configPath
    ? resolve(configPath)
    : resolve(process.cwd(), 'sdlc.config.json');

  if (!existsSync(resolvedPath)) {
    throw new Error('Config file not found');
  }
  return JSON.parse(readFileSync(resolvedPath, 'utf-8'));
}

export function createLookupRoutes(logger: Logger, configPath?: string): Router {
  const router = Router();

  // GET /jira/projects — List Jira projects accessible to the configured user
  router.get('/jira/projects', async (_req, res) => {
    try {
      const config = loadConfig(configPath);
      if (!config.jira) {
        res.status(500).json({ error: 'Jira not configured' });
        return;
      }

      const jiraBaseUrl = config.jira.url.replace(/\/$/, '');
      const authHeader = 'Basic ' + Buffer.from(
        `${config.jira.username}:${config.jira.apiToken}`,
      ).toString('base64');

      const response = await fetch(`${jiraBaseUrl}/rest/api/3/project/search?maxResults=100&orderBy=key`, {
        headers: { Authorization: authHeader, Accept: 'application/json' },
      });

      if (!response.ok) {
        throw new Error(`Jira API ${response.status}: ${await response.text()}`);
      }

      const data = await response.json() as { values: Array<{ key: string; name: string }> };
      const projects = (data.values ?? []).map(p => ({
        key: p.key,
        name: p.name,
      }));

      res.json(projects);
    } catch (err) {
      logger.error(`Failed to fetch Jira projects: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({ error: 'Failed to fetch Jira projects' });
    }
  });

  // GET /jira/initiatives?project=KEY — List initiatives in a Jira project
  router.get('/jira/initiatives', async (req, res) => {
    try {
      const projectKey = req.query.project as string;
      if (!projectKey) {
        res.status(400).json({ error: 'project query parameter is required' });
        return;
      }

      const config = loadConfig(configPath);
      if (!config.jira) {
        res.status(500).json({ error: 'Jira not configured' });
        return;
      }

      const jiraBaseUrl = config.jira.url.replace(/\/$/, '');
      const authHeader = 'Basic ' + Buffer.from(
        `${config.jira.username}:${config.jira.apiToken}`,
      ).toString('base64');

      // Search for initiatives (issue type = Initiative) in the project
      const jql = `project = "${projectKey}" AND issuetype = Initiative ORDER BY key DESC`;
      const response = await fetch(
        `${jiraBaseUrl}/rest/api/3/search?jql=${encodeURIComponent(jql)}&fields=summary&maxResults=100`,
        {
          headers: {
            Authorization: authHeader,
            Accept: 'application/json',
          },
        },
      );

      if (!response.ok) {
        const errorText = await response.text();
        logger.error(`Jira initiatives search failed (${response.status}): ${errorText}`);

        // If "Initiative" issue type doesn't exist, try without type filter
        // to return epics as potential parent items
        if (response.status === 400 && errorText.includes('does not exist')) {
          const fallbackJql = `project = "${projectKey}" AND issuetype = Epic ORDER BY key DESC`;
          const fallbackResp = await fetch(
            `${jiraBaseUrl}/rest/api/3/search?jql=${encodeURIComponent(fallbackJql)}&fields=summary&maxResults=100`,
            { headers: { Authorization: authHeader, Accept: 'application/json' } },
          );
          if (fallbackResp.ok) {
            const fbData = await fallbackResp.json() as {
              issues: Array<{ key: string; fields: { summary: string } }>;
            };
            res.json((fbData.issues ?? []).map(i => ({ key: i.key, summary: i.fields.summary })));
            return;
          }
        }

        throw new Error(`Jira API ${response.status}: ${errorText}`);
      }

      const data = await response.json() as {
        issues: Array<{ key: string; fields: { summary: string } }>;
      };
      const initiatives = (data.issues ?? []).map(i => ({
        key: i.key,
        summary: i.fields.summary,
      }));

      res.json(initiatives);
    } catch (err) {
      logger.error(`Failed to fetch initiatives: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({ error: 'Failed to fetch initiatives' });
    }
  });

  // GET /tfc/workspaces?org=ORG — List TFC workspaces for an organization
  router.get('/tfc/workspaces', async (req, res) => {
    try {
      const org = req.query.org as string;
      if (!org) {
        res.status(400).json({ error: 'org query parameter is required' });
        return;
      }

      const config = loadConfig(configPath);
      if (!config.tfc?.organizations[org]) {
        res.status(400).json({ error: `TFC organization "${org}" not configured` });
        return;
      }

      const token = config.tfc.organizations[org].apiToken;
      if (!token) {
        res.status(500).json({ error: `No API token for TFC org "${org}"` });
        return;
      }

      const response = await fetch(
        `https://app.terraform.io/api/v2/organizations/${org}/workspaces?page[size]=100`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/vnd.api+json',
          },
        },
      );

      if (!response.ok) {
        throw new Error(`TFC API ${response.status}: ${await response.text()}`);
      }

      const data = await response.json() as {
        data: Array<{ id: string; attributes: { name: string } }>;
      };
      const workspaces = (data.data ?? []).map(ws => ({
        id: ws.id,
        name: ws.attributes.name,
        org,
      }));

      res.json(workspaces);
    } catch (err) {
      logger.error(`Failed to fetch TFC workspaces: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({ error: 'Failed to fetch TFC workspaces' });
    }
  });

  // GET /github/repos — List repos in the configured GitHub org
  router.get('/github/repos', async (_req, res) => {
    try {
      const config = loadConfig(configPath);
      if (!config.github) {
        res.status(500).json({ error: 'GitHub not configured' });
        return;
      }

      const org = config.github.org;

      // Use GitHub App authentication if configured, otherwise fall back to gh CLI token
      let authHeader: string;

      if (config.github.appId && config.github.installationId && config.github.privateKeyPath) {
        // For GitHub App auth, we'd need to generate an installation token.
        // For simplicity, use the gh CLI approach which works with GITHUB_TOKEN env var.
        const ghToken = process.env.GITHUB_TOKEN;
        if (!ghToken) {
          res.status(500).json({ error: 'GITHUB_TOKEN env var not set and GitHub App auth not yet implemented in API' });
          return;
        }
        authHeader = `Bearer ${ghToken}`;
      } else {
        const ghToken = process.env.GITHUB_TOKEN;
        if (!ghToken) {
          res.status(500).json({ error: 'GITHUB_TOKEN not configured' });
          return;
        }
        authHeader = `Bearer ${ghToken}`;
      }

      const response = await fetch(
        `https://api.github.com/orgs/${org}/repos?per_page=100&sort=updated&direction=desc`,
        {
          headers: {
            Authorization: authHeader,
            Accept: 'application/vnd.github+json',
          },
        },
      );

      if (!response.ok) {
        throw new Error(`GitHub API ${response.status}: ${await response.text()}`);
      }

      const data = await response.json() as Array<{
        name: string;
        full_name: string;
        default_branch: string;
        private: boolean;
      }>;

      const repos = data.map(r => ({
        name: r.name,
        fullName: r.full_name,
        defaultBranch: r.default_branch,
        isPrivate: r.private,
      }));

      res.json(repos);
    } catch (err) {
      logger.error(`Failed to fetch GitHub repos: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({ error: 'Failed to fetch GitHub repos' });
    }
  });

  return router;
}
