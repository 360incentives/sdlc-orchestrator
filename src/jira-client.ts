import type { JiraConfig } from './types.js';
import { globalRateLimiter } from './security/validators.js';
import { sanitizeForExternalApi } from './security/validators.js';
import { logger } from './logger.js';
import type { AdfDoc } from './jira-adf.js';

export interface JiraIssue {
  key: string;
  fields: {
    summary?: string;
    description?: unknown;
    issuetype?: { name: string };
    parent?: { key: string };
    components?: { name: string }[];
    labels?: string[];
    customfield_10203?: unknown; // Acceptance Criteria
    customfield_12300?: { value: string }; // T0 T-Shirt Size
    status?: { name: string };
  };
}

export interface ParsedAcceptanceCriterion {
  story_key: string;
  ac_id: string;
  given: string;
  when: string;
  then: string;
}

export interface EpicValidation {
  epicKey: string;
  hasDescription: boolean;
  hasAcceptanceCriteria: boolean;
  hasComponents: boolean;
  hasLabels: boolean;
  hasTShirtSize: boolean;
  hasRisks: boolean;
  storyCount: number;
  stories: { key: string; summary: string }[];
  issues: string[];
}

/**
 * Lightweight Jira REST client for post-session validation.
 * Uses the same credentials from sdlc.config.json.
 */
export class JiraClient {
  // Rate limit: 60 calls per minute
  private readonly RATE_LIMIT_PER_MINUTE = 60;
  
  private baseUrl: string;
  private authHeader: string;

  constructor(config: JiraConfig) {
    this.baseUrl = config.url.replace(/\/$/, '');
    this.authHeader = 'Basic ' + Buffer.from(`${config.username}:${config.apiToken}`).toString('base64');
  }

  private async get(path: string): Promise<unknown> {
    // Enforce rate limiting
    globalRateLimiter.enforceRateLimit('jira', this.RATE_LIMIT_PER_MINUTE);
    
    const res = await fetch(`${this.baseUrl}${path}`, {
      headers: {
        Authorization: this.authHeader,
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      throw new Error(`Jira API ${res.status}: ${await res.text()}`);
    }
    return res.json();
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    // Enforce rate limiting
    globalRateLimiter.enforceRateLimit('jira', this.RATE_LIMIT_PER_MINUTE);
    
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        Authorization: this.authHeader,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Jira API ${res.status}: ${await res.text()}`);
    }
    // Handle 204 No Content (e.g., successful transitions)
    const text = await res.text();
    if (!text) return {};
    return JSON.parse(text);
  }

  private async put(path: string, body: unknown): Promise<void> {
    // Enforce rate limiting
    globalRateLimiter.enforceRateLimit('jira', this.RATE_LIMIT_PER_MINUTE);
    
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'PUT',
      headers: {
        Authorization: this.authHeader,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Jira API PUT ${res.status}: ${await res.text()}`);
    }
  }

  /**
   * Add a comment to a Jira issue using Atlassian Document Format (ADF).
   * Sanitizes content before posting to remove internal paths and sensitive data.
   */
  async addComment(issueKey: string, bodyText: string): Promise<void> {
    // Sanitize content before posting to Jira
    const sanitized = sanitizeForExternalApi(bodyText, process.cwd());
    
    if (sanitized !== bodyText) {
      logger.debug('Sanitized Jira comment content', 'security');
    }
    
    // Convert plain text to ADF paragraph
    const adfBody = {
      body: {
        version: 1,
        type: 'doc',
        content: sanitized.split('\n\n').map(paragraph => ({
          type: 'paragraph',
          content: paragraph.split('\n').flatMap((line, i, arr) => {
            const nodes: unknown[] = [{ type: 'text', text: line }];
            if (i < arr.length - 1) {
              nodes.push({ type: 'hardBreak' });
            }
            return nodes;
          }),
        })),
      },
    };
    await this.post(`/rest/api/3/issue/${issueKey}/comment`, adfBody);
  }

  /**
   * Add a comment using a pre-built ADF document.
   * Recursively sanitizes all text node values before posting.
   */
  async addCommentAdf(issueKey: string, doc: AdfDoc): Promise<void> {
    const sanitized = this.sanitizeAdfNode(doc) as AdfDoc;
    await this.post(`/rest/api/3/issue/${issueKey}/comment`, { body: sanitized });
  }

  /**
   * Recursively walk an ADF node tree and sanitize all text string values.
   */
  private sanitizeAdfNode(node: unknown): unknown {
    if (node === null || node === undefined) return node;
    if (typeof node === 'string') return sanitizeForExternalApi(node, process.cwd());
    if (Array.isArray(node)) return node.map(item => this.sanitizeAdfNode(item));
    if (typeof node === 'object') {
      const result: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        result[key] = this.sanitizeAdfNode(value);
      }
      return result;
    }
    return node;
  }

  /**
   * Get available transitions for an issue.
   * Returns both the transition name (action) and the target status name.
   */
  async getTransitions(issueKey: string): Promise<{ id: string; name: string; toName: string }[]> {
    const data = await this.get(`/rest/api/3/issue/${issueKey}/transitions`) as {
      transitions: { id: string; name: string; to?: { name: string } }[];
    };
    return (data.transitions ?? []).map(t => ({
      id: t.id,
      name: t.name,
      toName: t.to?.name ?? t.name,
    }));
  }

  /**
   * Transition an issue to a target status (e.g., "Done").
   * Returns true if the transition was executed, false if the target transition
   * was not available (non-blocking — the issue may already be in that state
   * or the workflow doesn't support it).
   */
  async transitionIssue(issueKey: string, transitionName: string): Promise<boolean> {
    const transitions = await this.getTransitions(issueKey);
    const lower = transitionName.toLowerCase();
    const target = transitions.find(
      t => t.name.toLowerCase() === lower || t.toName.toLowerCase() === lower,
    );

    if (!target) {
      return false;
    }

    await this.post(`/rest/api/3/issue/${issueKey}/transitions`, {
      transition: { id: target.id },
    });
    return true;
  }

  /**
   * Transition an issue to a target status by trying multiple preferred names.
   * Uses getTransitions() to discover available transitions at runtime and
   * matches case-insensitively against each preferred name in order.
   * Returns the matched transition name, or false if none were available.
   *
   * When transitioning epics to "Done", automatically sets the resolution field
   * (required by epic workflow — story "Done" transitions don't support it).
   */
  async transitionToStatus(issueKey: string, ...preferredNames: string[]): Promise<string | false> {
    const transitions = await this.getTransitions(issueKey);
    for (const preferred of preferredNames) {
      const lower = preferred.toLowerCase();
      const match = transitions.find(
        t => t.name.toLowerCase() === lower || t.toName.toLowerCase() === lower,
      );
      if (match) {
        const body: Record<string, unknown> = {
          transition: { id: match.id },
        };
        // Epic "Done" transitions require a resolution field on their screen.
        // Story "Done" transitions (391: "Moving to Done") do NOT have a resolution screen.
        // We try with resolution first, and if it fails with 400, retry without.
        if (match.toName.toLowerCase() === 'done') {
          try {
            body.fields = { resolution: { name: 'Done' } };
            await this.post(`/rest/api/3/issue/${issueKey}/transitions`, body);
            return match.toName;
          } catch {
            // Resolution field not on screen — retry without it
            delete body.fields;
            await this.post(`/rest/api/3/issue/${issueKey}/transitions`, body);
            return match.toName;
          }
        }
        await this.post(`/rest/api/3/issue/${issueKey}/transitions`, body);
        return match.toName;
      }
    }
    return false;
  }

  /**
   * Validate that all child issues belong to the correct project and are Stories.
   * Catches stray tickets created in wrong projects or with wrong issue types.
   */
  async validateChildIssues(parentKey: string): Promise<{ issues: string[] }> {
    const children = await this.getChildIssues(parentKey);
    const epicProject = parentKey.split('-')[0];
    const issues: string[] = [];

    for (const child of children) {
      const childProject = child.key.split('-')[0];
      if (childProject !== epicProject) {
        issues.push(`${child.key} is in project ${childProject} (expected ${epicProject})`);
      }
      if (child.fields.issuetype?.name !== 'Story') {
        issues.push(`${child.key} is type "${child.fields.issuetype?.name}" (expected Story)`);
      }
    }
    if (children.length > 8) {
      issues.push(`${children.length} child issues created — verify ACs aren't being created as separate tickets`);
    }
    return { issues };
  }

  async getIssue(key: string, fields: string = 'summary,description,issuetype,parent,components,labels,customfield_10203,customfield_12300,status'): Promise<JiraIssue> {
    return this.get(`/rest/api/3/issue/${key}?fields=${fields}`) as Promise<JiraIssue>;
  }

  /**
   * Create a new Jira issue (e.g., Epic).
   * Returns the created issue key (e.g., "ID-9520").
   */
  async createIssue(fields: {
    project: string;
    issuetype: string;
    summary: string;
    description?: string;
    parent?: string;
  }): Promise<string> {
    const descriptionAdf = fields.description
      ? {
          version: 1,
          type: 'doc',
          content: fields.description.split('\n\n').map(paragraph => ({
            type: 'paragraph',
            content: paragraph.split('\n').flatMap((line, i, arr) => {
              const nodes: unknown[] = [{ type: 'text', text: line }];
              if (i < arr.length - 1) {
                nodes.push({ type: 'hardBreak' });
              }
              return nodes;
            }),
          })),
        }
      : undefined;

    const body = {
      fields: {
        project: { key: fields.project },
        issuetype: { name: fields.issuetype },
        summary: fields.summary,
        ...(descriptionAdf && { description: descriptionAdf }),
        ...(fields.parent && { parent: { key: fields.parent } }),
      },
    };

    const result = await this.post('/rest/api/3/issue', body) as { key: string };
    return result.key;
  }

  async getChildIssues(parentKey: string): Promise<JiraIssue[]> {
    const data = await this.post('/rest/api/3/search/jql', {
      jql: `parent=${parentKey}`,
      fields: ['summary', 'issuetype', 'status', 'components', 'customfield_10203'],
    }) as { issues: JiraIssue[] };
    return data.issues ?? [];
  }

  /**
   * Validate that the initiation agent properly updated the epic and created stories.
   */
  async validateEpicSetup(epicKey: string): Promise<EpicValidation> {
    const epic = await this.getIssue(epicKey);
    const children = await this.getChildIssues(epicKey);
    const stories = children.filter(c => c.fields.issuetype?.name === 'Story');

    const issues: string[] = [];

    const hasDescription = !!epic.fields.description && typeof epic.fields.description === 'object';
    if (!hasDescription) {
      issues.push('Epic is missing a description');
    }

    const hasAcceptanceCriteria = !!epic.fields.customfield_10203;
    if (!hasAcceptanceCriteria) {
      issues.push('Epic is missing acceptance criteria (customfield_10203)');
    }

    const hasComponents = (epic.fields.components?.length ?? 0) > 0;
    if (!hasComponents) {
      issues.push('Epic has no components assigned');
    }

    const hasLabels = (epic.fields.labels?.length ?? 0) > 0;
    if (!hasLabels) {
      issues.push('Epic has no labels');
    }

    const hasTShirtSize = !!epic.fields.customfield_12300?.value;
    if (!hasTShirtSize) {
      issues.push('Epic is missing T-Shirt size (customfield_12300)');
    }

    // Check that the epic description contains at least one identified risk (R-1 pattern or risk keyword)
    const descText = epic.fields.description ? extractTextFromAdf(epic.fields.description) : '';
    const hasRisks = /\bR-\d+\b/.test(descText) || /\brisk[s]?\b/i.test(descText);
    if (!hasRisks) {
      issues.push('Epic description is missing risk identification (no R-1/R-2... entries or risk section found)');
    }

    if (stories.length === 0) {
      issues.push('No Stories created under the epic');
    }

    // Validate each story has AC
    for (const story of stories) {
      if (!story.fields.customfield_10203) {
        issues.push(`Story ${story.key} is missing acceptance criteria`);
      }
    }

    return {
      epicKey,
      hasDescription,
      hasAcceptanceCriteria,
      hasComponents,
      hasLabels,
      hasTShirtSize,
      hasRisks,
      storyCount: stories.length,
      stories: stories.map(s => ({ key: s.key, summary: s.fields.summary ?? '' })),
      issues,
    };
  }

  /**
   * Update arbitrary fields on a Jira issue via PUT.
   */
  async updateIssueFields(issueKey: string, fields: Record<string, unknown>): Promise<void> {
    await this.put(`/rest/api/3/issue/${issueKey}`, { fields });
  }

  /**
   * Set the required fields on a story so it can move to "Ready to Start".
   * Jira automation enforces: Description, AC, Cycle, Story Points, Epic.
   * Description, AC, and Epic are set by the initiation agent.
   * This method sets Story Points and Cycle.
   */
  async prepareStoryForReady(issueKey: string, storyPoints: number = 3): Promise<void> {
    // Determine current cycle based on date
    const cycleId = this.getCurrentCycleId();
    const fields: Record<string, unknown> = {
      customfield_10021: storyPoints,       // Story Points
    };
    if (cycleId) {
      fields.customfield_16183 = [{ id: cycleId }]; // Cycle (multiselect)
    }
    await this.updateIssueFields(issueKey, fields);
  }

  /**
   * Get the Jira Cycle option ID for the current date.
   * Cycles are 8-week windows defined in the ID project.
   */
  private getCurrentCycleId(): string | null {
    const now = new Date();
    // Cycle definitions: [optionId, startDate, endDate]
    const cycles: [string, string, string][] = [
      ['22787', '2025-11-18', '2026-01-12'],
      ['22788', '2026-01-13', '2026-03-09'],
      ['22789', '2026-03-10', '2026-05-04'],
      ['22790', '2026-05-05', '2026-06-29'],
      ['28611', '2026-06-30', '2026-08-24'],
      ['28694', '2026-08-25', '2026-10-19'],
      ['28695', '2026-10-20', '2026-12-14'],
    ];
    for (const [id, start, end] of cycles) {
      if (now >= new Date(start) && now <= new Date(end)) {
        return id;
      }
    }
    // Default to the latest cycle if current date doesn't match
    return cycles[cycles.length - 1][0];
  }

  /**
   * Walk a story through intermediate workflow transitions to reach a target status.
   * Jira workflows enforce transition rules — you can't jump from Open → Done directly.
   * This method iteratively takes the next forward transition until the target is reached.
   *
   * Story happy path: Open → Ready to Start → In Progress → Ready for Code Review
   *   → Ready for Testing → Testing → PO Review → Done
   */
  async walkToStatus(issueKey: string, targetStatus: string, maxSteps: number = 10): Promise<string> {
    // Ordered forward-path transitions for stories
    const FORWARD_PATH: { from: string; transitionName: string; to: string }[] = [
      { from: 'Open',                  transitionName: 'Move to Ready',        to: 'Ready to Start' },
      { from: 'Ready to Start',        transitionName: 'Start Development',    to: 'In Progress' },
      { from: 'In Progress',           transitionName: 'Send Code for Review', to: 'Ready for Code Review' },
      { from: 'Ready for Code Review', transitionName: 'Ready for Testing',    to: 'Ready for Testing' },
      { from: 'Ready for Testing',     transitionName: 'Start Testing',        to: 'Testing' },
      { from: 'Testing',               transitionName: 'Move to PO Review',    to: 'PO Review' },
      { from: 'PO Review',             transitionName: 'Moving to Done',       to: 'Done' },
    ];

    const targetLower = targetStatus.toLowerCase();

    for (let step = 0; step < maxSteps; step++) {
      // Check current status
      const issue = await this.getIssue(issueKey, 'status');
      const currentStatus = issue.fields.status?.name ?? '';

      if (currentStatus.toLowerCase() === targetLower) {
        return currentStatus;
      }

      // Find the forward transition from current status
      const forward = FORWARD_PATH.find(p => p.from.toLowerCase() === currentStatus.toLowerCase());
      if (!forward) {
        throw new Error(`No forward transition defined from "${currentStatus}" for ${issueKey}`);
      }

      // Before "Ready to Start", ensure required fields are set
      if (forward.to === 'Ready to Start') {
        await this.prepareStoryForReady(issueKey);
      }

      // Execute the transition
      const result = await this.transitionToStatus(issueKey, forward.transitionName, forward.to);
      if (!result) {
        const available = await this.getTransitions(issueKey);
        const names = available.map(t => `"${t.name}" → ${t.toName}`).join(', ');
        throw new Error(`Transition "${forward.transitionName}" not available for ${issueKey} in "${currentStatus}" (available: ${names})`);
      }

      // Check if we've reached the target after this transition
      if (forward.to.toLowerCase() === targetLower) {
        return forward.to;
      }
    }

    throw new Error(`Failed to reach "${targetStatus}" for ${issueKey} within ${maxSteps} steps`);
  }

  /**
   * Parse acceptance criteria from a Story's customfield_10203 field.
   * The field can be ADF (Atlassian Document Format) or plain text.
   * Extracts Given/When/Then patterns and returns structured AC list.
   *
   * Supports two formats:
   *   1. Legacy prefix format:  "*AC-1:*\n*Given* ...\n*When* ...\n*Then* ..."
   *   2. Prefix-free format:    "*Given* ...\n*When* ...\n*Then* ..."  (blank line between criteria)
   * Sequential AC IDs (AC-1, AC-2, ...) are always assigned internally regardless of format.
   */
  parseAcceptanceCriteria(storyKey: string, acField: unknown): ParsedAcceptanceCriterion[] {
    const text = this.extractTextFromAcField(acField);
    if (!text) return [];

    const results: ParsedAcceptanceCriterion[] = [];

    // --- Format 1: legacy AC-N prefix ("AC-1:" or "*AC-1:*" or "## AC-1") ---
    if (/\*?AC-\d+\*?[:\s]/i.test(text) || /#{1,3}\s*AC-\d+/i.test(text)) {
      const acBlocks = text.split(/(?=\*?AC-\d+\*?[:\s])|(?=#{1,3}\s*AC-\d+)/i);
      let seq = 1;
      for (const block of acBlocks) {
        const trimmed = block.trim();
        if (!trimmed) continue;
        if (!/\*?AC-\d+\*?/i.test(trimmed)) continue;

        const givenMatch = trimmed.match(/\*?Given\*?\s+(.+?)(?=\*?When\*?\s|\*?Then\*?\s|$)/is);
        const whenMatch = trimmed.match(/\*?When\*?\s+(.+?)(?=\*?Then\*?\s|$)/is);
        const thenMatch = trimmed.match(/\*?Then\*?\s+(.+?)$/is);

        results.push({
          story_key: storyKey,
          ac_id: `AC-${seq++}`,
          given: givenMatch?.[1]?.trim() ?? '',
          when: whenMatch?.[1]?.trim() ?? '',
          then: thenMatch?.[1]?.trim() ?? '',
        });
      }
      if (results.length > 0) return results;
    }

    // --- Format 2: prefix-free Given/When/Then blocks (blank line between criteria) ---
    if (/\bGiven\b/i.test(text)) {
      // Split on blank lines that precede a "Given" keyword
      const blocks = text.split(/\n\s*\n/).filter(b => b.trim());
      let seq = 1;
      for (const block of blocks) {
        const trimmed = block.trim();
        if (!trimmed) continue;
        const givenMatch = trimmed.match(/\*?Given\*?\s+(.+?)(?=\*?When\*?\s|\*?Then\*?\s|$)/is);
        const whenMatch = trimmed.match(/\*?When\*?\s+(.+?)(?=\*?Then\*?\s|$)/is);
        const thenMatch = trimmed.match(/\*?Then\*?\s+(.+?)$/is);
        if (!givenMatch && !whenMatch && !thenMatch) continue;

        results.push({
          story_key: storyKey,
          ac_id: `AC-${seq++}`,
          given: givenMatch?.[1]?.trim() ?? '',
          when: whenMatch?.[1]?.trim() ?? '',
          then: thenMatch?.[1]?.trim() ?? '',
        });
      }
      if (results.length > 0) return results;
    }

    // --- Format 3: plain checklist (checkbox items, e.g. epic-level ACs) ---
    const checklistItems = text.split(/\n/).filter(l => l.match(/^\s*\*?\s*\[[\sx]\]/i));
    let idx = 1;
    for (const item of checklistItems) {
      const desc = item.replace(/^\s*\*?\s*\[[\sx]\]\s*/i, '').trim();
      if (desc) {
        results.push({
          story_key: storyKey,
          ac_id: `AC-${idx++}`,
          given: '',
          when: '',
          then: desc,
        });
      }
    }

    return results;
  }

  /**
   * Extract plain text from the AC field, handling both ADF and plain text formats.
   */
  private extractTextFromAcField(acField: unknown): string {
    if (!acField) return '';
    if (typeof acField === 'string') return acField;

    // ADF format: { type: 'doc', content: [...] }
    if (typeof acField === 'object' && acField !== null) {
      return this.extractTextFromAdf(acField);
    }

    return String(acField);
  }

  /**
   * Recursively extract plain text from an ADF node.
   */
  private extractTextFromAdf(node: unknown): string {
    return extractTextFromAdf(node);
  }
}

/**
 * Recursively extract plain text from a Jira Atlassian Document Format (ADF) node.
 * Use this when reading `issue.fields.description` which is ADF JSON, not a plain string.
 */
export function extractTextFromAdf(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const n = node as Record<string, unknown>;

  if (n.type === 'text' && typeof n.text === 'string') {
    return n.text;
  }

  if (n.type === 'hardBreak') {
    return '\n';
  }

  if (Array.isArray(n.content)) {
    return n.content.map(child => extractTextFromAdf(child)).join('');
  }

  return '';
}
