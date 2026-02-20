/**
 * Lightweight builder for Atlassian Document Format (ADF), used in Jira comments.
 * Reference: https://developer.atlassian.com/cloud/jira/platform/apis/document/structure/
 */

// --- Mark types ---

export interface AdfLinkMark {
  type: 'link';
  attrs: { href: string; title?: string };
}

export type AdfMark =
  | { type: 'strong' }
  | { type: 'em' }
  | { type: 'code' }
  | AdfLinkMark;

// --- Inline nodes ---

export interface AdfTextNode {
  type: 'text';
  text: string;
  marks?: AdfMark[];
}

export interface AdfHardBreak {
  type: 'hardBreak';
}

export interface AdfStatusNode {
  type: 'status';
  attrs: {
    text: string;
    color: 'neutral' | 'purple' | 'blue' | 'red' | 'yellow' | 'green';
    style?: 'bold';
  };
}

export type AdfInlineNode = AdfTextNode | AdfHardBreak | AdfStatusNode;

// --- Block nodes ---

export interface AdfParagraph {
  type: 'paragraph';
  content: AdfInlineNode[];
}

export interface AdfHeading {
  type: 'heading';
  attrs: { level: 1 | 2 | 3 | 4 | 5 | 6 };
  content: (AdfTextNode | AdfStatusNode)[];
}

export interface AdfListItem {
  type: 'listItem';
  content: [AdfParagraph];
}

export interface AdfBulletList {
  type: 'bulletList';
  content: AdfListItem[];
}

export interface AdfRule {
  type: 'rule';
}

export interface AdfPanel {
  type: 'panel';
  attrs: { panelType: 'info' | 'note' | 'warning' | 'error' | 'success' };
  content: AdfBlockNode[];
}

export interface AdfTableHeader {
  type: 'tableHeader';
  attrs: Record<string, never>;
  content: [AdfParagraph];
}

export interface AdfTableCell {
  type: 'tableCell';
  attrs: Record<string, never>;
  content: [AdfParagraph];
}

export interface AdfTableRow {
  type: 'tableRow';
  content: (AdfTableHeader | AdfTableCell)[];
}

export interface AdfTable {
  type: 'table';
  attrs: { isNumberColumnEnabled: boolean; layout: 'default' | 'wide' | 'full-width' };
  content: AdfTableRow[];
}

export type AdfBlockNode = AdfParagraph | AdfHeading | AdfBulletList | AdfRule | AdfPanel | AdfTable;

// --- Root document ---

export interface AdfDoc {
  version: 1;
  type: 'doc';
  content: AdfBlockNode[];
}

// --- Builder functions ---

/** Plain text inline node */
export function adfText(str: string): AdfTextNode {
  return { type: 'text', text: str };
}

/** Bold inline node */
export function adfBold(str: string): AdfTextNode {
  return { type: 'text', text: str, marks: [{ type: 'strong' }] };
}

/** Hyperlinked inline node */
export function adfLink(str: string, href: string): AdfTextNode {
  return { type: 'text', text: str, marks: [{ type: 'link', attrs: { href } }] };
}

/** Inline monospace code node */
export function adfCode(str: string): AdfTextNode {
  return { type: 'text', text: str, marks: [{ type: 'code' }] };
}

/** Colored status lozenge badge */
export function adfBadge(
  label: string,
  color: 'green' | 'red' | 'yellow' | 'blue' | 'neutral' = 'neutral',
): AdfStatusNode {
  return { type: 'status', attrs: { text: label, color, style: 'bold' } };
}

/** Paragraph containing inline nodes */
export function adfP(...nodes: AdfInlineNode[]): AdfParagraph {
  const filtered = nodes.filter(n => n.type !== 'text' || (n as AdfTextNode).text !== '');
  return { type: 'paragraph', content: filtered.length > 0 ? filtered : [{ type: 'text', text: ' ' }] };
}

/** Level-2 heading */
export function adfH2(...nodes: (AdfTextNode | AdfStatusNode)[]): AdfHeading {
  return { type: 'heading', attrs: { level: 2 }, content: nodes };
}

/** Level-3 heading */
export function adfH3(...nodes: (AdfTextNode | AdfStatusNode)[]): AdfHeading {
  return { type: 'heading', attrs: { level: 3 }, content: nodes };
}

/** Bullet list — each item is an array of inline nodes for one bullet */
export function adfUl(items: AdfInlineNode[][]): AdfBulletList {
  return {
    type: 'bulletList',
    content: items.map(inline => ({
      type: 'listItem',
      content: [{ type: 'paragraph', content: inline }],
    })),
  };
}

/** Horizontal rule divider */
export function adfRule(): AdfRule {
  return { type: 'rule' };
}

/** Contextual panel (info, note, warning, error, success) */
export function adfPanel(
  panelType: 'info' | 'note' | 'warning' | 'error' | 'success',
  ...content: AdfBlockNode[]
): AdfPanel {
  return { type: 'panel', attrs: { panelType }, content };
}

/** Table header cell containing inline nodes */
export function adfTh(...nodes: AdfInlineNode[]): AdfTableHeader {
  return { type: 'tableHeader', attrs: {}, content: [{ type: 'paragraph', content: nodes.length > 0 ? nodes : [{ type: 'text', text: ' ' }] }] };
}

/** Table data cell containing inline nodes */
export function adfTd(...nodes: AdfInlineNode[]): AdfTableCell {
  return { type: 'tableCell', attrs: {}, content: [{ type: 'paragraph', content: nodes.length > 0 ? nodes : [{ type: 'text', text: ' ' }] }] };
}

/** Table row */
export function adfTr(...cells: (AdfTableHeader | AdfTableCell)[]): AdfTableRow {
  return { type: 'tableRow', content: cells };
}

/** Table with header row and data rows */
export function adfTable(layout: 'default' | 'wide' | 'full-width', ...rows: AdfTableRow[]): AdfTable {
  return { type: 'table', attrs: { isNumberColumnEnabled: false, layout }, content: rows };
}

/**
 * Convenience builder: renders a risks array as an ADF table.
 * Columns: ID | Description | Likelihood | Impact | Mitigation
 */
export function adfRisksTable(
  risks: Array<{ id: string; description: string; likelihood: string; impact: string; mitigation: string }>,
): AdfTable {
  return adfTable(
    'default',
    adfTr(
      adfTh(adfBold('ID')),
      adfTh(adfBold('Description')),
      adfTh(adfBold('Likelihood')),
      adfTh(adfBold('Impact')),
      adfTh(adfBold('Mitigation')),
    ),
    ...risks.map(r =>
      adfTr(
        adfTd(adfBold(r.id)),
        adfTd(adfText(r.description)),
        adfTd(adfBadge(r.likelihood.toUpperCase(), riskLevelColor(r.likelihood))),
        adfTd(adfBadge(r.impact.toUpperCase(), riskLevelColor(r.impact))),
        adfTd(adfText(r.mitigation)),
      ),
    ),
  );
}

/** Returns a badge color for a risk likelihood/impact level */
function riskLevelColor(level: string): 'red' | 'yellow' | 'neutral' {
  const l = level.toLowerCase();
  if (l === 'high') return 'red';
  if (l === 'medium') return 'yellow';
  return 'neutral';
}

/** Root ADF document */
export function adfDoc(...blocks: AdfBlockNode[]): AdfDoc {
  return { version: 1, type: 'doc', content: blocks };
}

/**
 * Returns the badge color appropriate for a status string.
 * - green  → pass / success / complet / healthy / implement / succeed / applied / enabled
 * - yellow → warn / partial / degrad
 * - red    → fail / critical / block / incomplet
 * - blue   → plan / pend / progress
 * - neutral → everything else
 */
export function statusBadgeColor(status: string): 'green' | 'red' | 'yellow' | 'blue' | 'neutral' {
  const s = status.toLowerCase();
  if (/\b(pass|success|complet|healthy|implement|succeed|applied|enabled)\b/.test(s)) return 'green';
  if (/\b(warn|partial|degrad)\b/.test(s)) return 'yellow';
  if (/\b(fail|critical|block|incomplet)\b/.test(s)) return 'red';
  if (/\b(plan|pend|progress)\b/.test(s)) return 'blue';
  return 'neutral';
}

/**
 * Helper: returns a link node if the value looks like a URL, otherwise plain text.
 */
export function adfLinkOrText(label: string, maybeUrl: string): AdfTextNode {
  return maybeUrl.startsWith('http') ? adfLink(label, maybeUrl) : adfText(maybeUrl);
}
