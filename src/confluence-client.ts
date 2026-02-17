import type { ConfluenceConfig } from './types.js';

export interface ConfluenceSearchResult {
  id: string;
  title: string;
  type: string;
  url: string;
  space?: { key: string; name: string };
}

export interface DesignDocValidation {
  ticketId: string;
  found: boolean;
  pageId?: string;
  pageUrl?: string;
  pageTitle?: string;
  issues: string[];
}

/**
 * Lightweight Confluence REST client for post-session validation.
 */
export class ConfluenceClient {
  private baseUrl: string;
  private authHeader: string;

  constructor(config: ConfluenceConfig) {
    this.baseUrl = config.url.replace(/\/$/, '');
    this.authHeader = 'Basic ' + Buffer.from(`${config.username}:${config.apiToken}`).toString('base64');
  }

  private async get(path: string): Promise<unknown> {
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
   * Validate that a design document (ADD) was published for the given ticket.
   */
  async validateDesignDoc(ticketId: string): Promise<DesignDocValidation> {
    const issues: string[] = [];

    // Search for ADD page matching the ticket ID
    const results = await this.search(`space=EA AND title~"ADD-${ticketId}" AND type=page`);

    if (results.length === 0) {
      // Also try searching by ticket ID in content
      const contentResults = await this.search(`space=EA AND title~"${ticketId}" AND title~"ADD" AND type=page`);
      if (contentResults.length === 0) {
        issues.push(`No ADD document found in EA space for ${ticketId}`);
        return { ticketId, found: false, issues };
      }
      const page = contentResults[0];
      return {
        ticketId,
        found: true,
        pageId: page.id,
        pageUrl: page.url,
        pageTitle: page.title,
        issues,
      };
    }

    const page = results[0];
    return {
      ticketId,
      found: true,
      pageId: page.id,
      pageUrl: page.url,
      pageTitle: page.title,
      issues,
    };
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
   */
  async appendToPage(pageId: string, appendHtml: string): Promise<boolean> {
    const current = await this.getPageContent(pageId);
    if (!current) return false;

    const newBody = current.body + appendHtml;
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
   * Validate that an ADR was published for the given ticket.
   */
  async validateAdr(ticketId: string): Promise<DesignDocValidation> {
    const issues: string[] = [];

    const results = await this.search(`space=EA AND title~"ADR-${ticketId}" AND type=page`);

    if (results.length === 0) {
      issues.push(`No ADR found in EA space for ${ticketId}`);
      return { ticketId, found: false, issues };
    }

    const page = results[0];
    return {
      ticketId,
      found: true,
      pageId: page.id,
      pageUrl: page.url,
      pageTitle: page.title,
      issues,
    };
  }
}
