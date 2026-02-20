import type { ConfluenceConfig } from './types.js';
import { globalRateLimiter } from './security/validators.js';
import { sanitizeForExternalApi } from './security/validators.js';
import { logger } from './logger.js';

export interface ConfluenceSearchResult {
  id: string;
  title: string;
  type: string;
  url: string;
  space?: { key: string; name: string };
}

export interface DesignDocValidation {
  ticketId: string;
  /** true only if the document was found in the CORRECT space (ID) */
  found: boolean;
  pageId?: string;
  pageUrl?: string;
  pageTitle?: string;
  hasRisksSection?: boolean;
  /** Which Confluence space the page was actually found in (e.g. 'ID', 'EA') */
  spaceKey?: string;
  /** true if the page exists but was published to the wrong space */
  wrongSpace?: boolean;
  issues: string[];
}

/**
 * Lightweight Confluence REST client for post-session validation.
 */
export class ConfluenceClient {
  // Rate limit: 30 calls per minute (Confluence has similar limits to TFC)
  private readonly RATE_LIMIT_PER_MINUTE = 30;

  private baseUrl: string;
  private authHeader: string;

  constructor(config: ConfluenceConfig) {
    this.baseUrl = config.url.replace(/\/$/, '');
    this.authHeader = 'Basic ' + Buffer.from(`${config.username}:${config.apiToken}`).toString('base64');
  }

  private async get(path: string): Promise<unknown> {
    // Enforce rate limiting
    globalRateLimiter.enforceRateLimit('confluence', this.RATE_LIMIT_PER_MINUTE);

    const res = await fetch(`${this.baseUrl}${path}`, {
      headers: {
        Authorization: this.authHeader,
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      throw new Error(`Confluence API ${res.status}: ${await res.text()}`);
    }
    return res.json();
  }

  private async put(path: string, body: unknown): Promise<unknown> {
    // Enforce rate limiting
    globalRateLimiter.enforceRateLimit('confluence', this.RATE_LIMIT_PER_MINUTE);

    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'PUT',
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Confluence API PUT ${res.status}: ${await res.text()}`);
    }
    return res.json();
  }

  async search(cql: string, limit = 10): Promise<ConfluenceSearchResult[]> {
    const data = await this.get(`/rest/api/content/search?cql=${encodeURIComponent(cql)}&limit=${limit}`) as { results: any[] };
    return (data.results ?? []).map((r: any) => ({
      id: r.id,
      title: r.title,
      type: r.type,
      url: `${this.baseUrl}${r._links?.webui ?? ''}`,
      space: r.space ? { key: r.space.key, name: r.space.name } : undefined,
    }));
  }

  /**
   * Validate that a design document (ADD) was published for the given ticket
   * in the correct space (ID).
   *
   * Returns found=true ONLY when the page is in the ID space.
   * If the page exists in EA, returns found=false with wrongSpace=true so the
   * caller can prompt the agent to re-publish in the correct location.
   */
  async validateDesignDoc(ticketId: string): Promise<DesignDocValidation> {
    const issues: string[] = [];

    // Check the correct space first (ID)
    for (const cql of [
      `space = "ID" AND title ~ "ADD-${ticketId}" AND type = page`,
      `space = "ID" AND title ~ "${ticketId}" AND title ~ "ADD" AND type = page`,
    ]) {
      const results = await this.search(cql);
      if (results.length > 0) {
        const page = results[0];
        return { ticketId, found: true, pageId: page.id, pageUrl: page.url, pageTitle: page.title, spaceKey: 'ID', issues };
      }
    }

    // Check if the page was accidentally published to EA (wrong space)
    for (const cql of [
      `space = "EA" AND title ~ "ADD-${ticketId}" AND type = page`,
      `space = "EA" AND title ~ "${ticketId}" AND title ~ "ADD" AND type = page`,
    ]) {
      const results = await this.search(cql);
      if (results.length > 0) {
        const page = results[0];
        issues.push(`ADD published to wrong space (EA): ${page.url} — must be in the ID space`);
        return { ticketId, found: false, pageId: page.id, pageUrl: page.url, pageTitle: page.title, spaceKey: 'EA', wrongSpace: true, issues };
      }
    }

    issues.push(`No ADD document found in ID space for ${ticketId}`);
    return { ticketId, found: false, issues };
  }

  /**
   * Get a page's storage-format body and version number.
   */
  async getPageContent(pageId: string): Promise<{ body: string; version: number; title: string } | undefined> {
    try {
      const data = await this.get(`/rest/api/content/${pageId}?expand=body.storage,version`) as any;
      return {
        body: data?.body?.storage?.value ?? '',
        version: data?.version?.number ?? 1,
        title: data?.title ?? '',
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Append HTML content to an existing page (increments version).
   * Sanitizes content before appending to remove internal paths and sensitive data.
   */
  async appendToPage(pageId: string, appendHtml: string): Promise<boolean> {
    const current = await this.getPageContent(pageId);
    if (!current) return false;

    // Sanitize HTML content before appending
    const sanitized = sanitizeForExternalApi(appendHtml, process.cwd());

    if (sanitized !== appendHtml) {
      logger.debug('Sanitized Confluence content before appending', 'security');
    }

    const newBody = current.body + sanitized;
    try {
      await this.put(`/rest/api/content/${pageId}`, {
        version: { number: current.version + 1 },
        title: current.title,
        type: 'page',
        body: {
          storage: {
            value: newBody,
            representation: 'storage',
          },
        },
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Check whether a published Confluence page contains a Risks section.
   * Inspects the page's storage-format body for headings containing "risk".
   */
  async checkPageHasRisksSection(pageId: string): Promise<boolean> {
    try {
      const content = await this.getPageContent(pageId);
      if (!content) return false;
      const body = content.body;
      // Confluence storage format uses <h1>-<h6> tags for headings
      if (/<h[1-6][^>]*>[^<]*[Rr]isk/i.test(body)) return true;
      // Also handle markdown-style headings that may appear in some page formats
      if (/^#{1,4}\s+[Rr]isk/m.test(body)) return true;
      // Handle strong/bold risk headings as a fallback
      if (/<(strong|b)>[^<]*[Rr]isk[^<]*<\/(strong|b)>/i.test(body)) return true;
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Validate that an ADR was published for the given ticket in the correct space (ID).
   *
   * Returns found=true ONLY when the page is in the ID space.
   * If the page exists in EA, returns found=false with wrongSpace=true so the
   * caller can prompt the agent to re-publish in the correct location.
   */
  async validateAdr(ticketId: string): Promise<DesignDocValidation> {
    const issues: string[] = [];

    // Check the correct space (ID)
    const idResults = await this.search(`space = "ID" AND title ~ "ADR-${ticketId}" AND type = page`);
    if (idResults.length > 0) {
      const page = idResults[0];
      return { ticketId, found: true, pageId: page.id, pageUrl: page.url, pageTitle: page.title, spaceKey: 'ID', issues };
    }

    // Check if the ADR was accidentally published to EA (wrong space)
    const eaResults = await this.search(`space = "EA" AND title ~ "ADR-${ticketId}" AND type = page`);
    if (eaResults.length > 0) {
      const page = eaResults[0];
      issues.push(`ADR published to wrong space (EA): ${page.url} — must be in the ID space`);
      return { ticketId, found: false, pageId: page.id, pageUrl: page.url, pageTitle: page.title, spaceKey: 'EA', wrongSpace: true, issues };
    }

    issues.push(`No ADR found in ID space for ${ticketId}`);
    return { ticketId, found: false, issues };
  }
}
