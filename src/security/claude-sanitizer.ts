/**
 * Claude API data sanitization
 * Prevents sensitive infrastructure details from reaching the Anthropic Claude API
 * via HumanLayer daemon orchestration.
 *
 * NIST AICM alignment: Govern, Map, Measure controls for third-party AI data handling.
 */

import { logger } from '../logger.js';

export interface SanitizationResult {
  sanitized: string;
  redactions: string[];
  risk_level: 'low' | 'medium' | 'high';
  warnings: string[];
}

export interface ClaudeAPIAuditLog {
  timestamp: string;
  session_id: string;
  ticket_id: string;
  layer: string;
  content_length: number;
  redactions_count: number;
  risk_level: string;
  warnings: string[];
  user: string;
}

/**
 * Sanitize a prompt or query before sending to the Claude API via HumanLayer.
 * Redacts AWS account IDs, IAM role ARNs, private IPs, internal URLs, and secrets.
 */
export function sanitizeForClaudeAPI(content: string, workingDir: string): SanitizationResult {
  let sanitized = content;
  const redactions: string[] = [];
  const warnings: string[] = [];
  let risk_level: 'low' | 'medium' | 'high' = 'low';

  // 1. Redact AWS Account IDs (12-digit numbers)
  const accountIdPattern = /\b(\d{12})\b/g;
  const accountIds = sanitized.match(accountIdPattern) ?? [];
  if (accountIds.length > 0) {
    sanitized = sanitized.replace(accountIdPattern, 'REDACTED_AWS_ACCOUNT');
    redactions.push(`${accountIds.length} AWS account ID(s)`);
    if (risk_level === 'low') risk_level = 'medium';
  }

  // 2. Redact IAM Role ARNs — keep role name for context, strip account ID
  const arnPattern = /arn:aws:iam::(\d{12}):role\/([\w+=,.@\/-]+)/g;
  const arns = sanitized.match(arnPattern) ?? [];
  if (arns.length > 0) {
    sanitized = sanitized.replace(arnPattern, 'arn:aws:iam::REDACTED_ACCOUNT:role/$2');
    redactions.push(`${arns.length} IAM role ARN(s)`);
    if (risk_level === 'low') risk_level = 'medium';
  }

  // 3. Redact internal domain URLs
  const internalDomainPatterns = [
    /https?:\/\/[^\s/]*\.internal\.[^\s/]*/gi,
    /https?:\/\/[^\s/]*\.corp\.[^\s/]*/gi,
    /https?:\/\/[^\s/]*\.local\.[^\s/]*/gi,
  ];
  for (const pattern of internalDomainPatterns) {
    const urls = sanitized.match(pattern) ?? [];
    if (urls.length > 0) {
      sanitized = sanitized.replace(pattern, 'https://INTERNAL_URL');
      redactions.push(`${urls.length} internal URL(s)`);
      if (risk_level === 'low') risk_level = 'medium';
    }
  }

  // 4. Redact private IP addresses (RFC 1918)
  const privateIpPattern =
    /\b(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/g;
  const privateIps = sanitized.match(privateIpPattern) ?? [];
  if (privateIps.length > 0) {
    sanitized = sanitized.replace(privateIpPattern, 'REDACTED_PRIVATE_IP');
    redactions.push(`${privateIps.length} private IP(s)`);
  }

  // 5. Redact database connection strings
  const dbConnPattern = /(postgres|mysql|mongodb|redis):\/\/[^\s]+/gi;
  const dbConns = sanitized.match(dbConnPattern) ?? [];
  if (dbConns.length > 0) {
    sanitized = sanitized.replace(dbConnPattern, '$1://REDACTED_CONNECTION');
    redactions.push(`${dbConns.length} database connection string(s)`);
    risk_level = 'high';
    warnings.push('Database connection strings detected — verify no credentials exposed');
  }

  // 6. Replace absolute working directory paths with relative equivalents
  if (workingDir) {
    const escapedDir = workingDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const absolutePathPattern = new RegExp(escapedDir, 'g');
    if (absolutePathPattern.test(sanitized)) {
      sanitized = sanitized.replace(absolutePathPattern, '.');
      redactions.push('Absolute file paths');
    }
  }

  // 7. Redact home directory paths
  const homeDir = process.env.HOME ?? process.env.USERPROFILE ?? '/home/user';
  const escapedHome = homeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const homePattern = new RegExp(escapedHome, 'g');
  if (homePattern.test(sanitized)) {
    sanitized = sanitized.replace(homePattern, '~');
    redactions.push('Home directory paths');
  }

  // 8. Customer name redaction (configurable via environment variable)
  const customerNames = process.env.CUSTOMER_NAMES_TO_REDACT?.split(',').filter(Boolean) ?? [];
  for (const customer of customerNames) {
    const escapedCustomer = customer.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const customerPattern = new RegExp(`\\b${escapedCustomer}\\b`, 'gi');
    if (customerPattern.test(sanitized)) {
      sanitized = sanitized.replace(customerPattern, 'REDACTED_CUSTOMER');
      redactions.push(`Customer name redacted`);
      risk_level = 'high';
    }
  }

  // 9. Warn on patterns that look like secrets (but don't auto-redact to avoid false positives)
  const secretWarningPatterns: { name: string; pattern: RegExp }[] = [
    { name: 'Private key header', pattern: /-----BEGIN\s+(RSA\s+|EC\s+)?PRIVATE KEY-----/ },
    { name: 'AWS access key', pattern: /AKIA[0-9A-Z]{16}/ },
    { name: 'GitHub token', pattern: /gh[psor]_[A-Za-z0-9_]{36,}/ },
  ];
  for (const { name, pattern } of secretWarningPatterns) {
    if (pattern.test(sanitized)) {
      warnings.push(`Potential ${name} detected — manual review recommended`);
      risk_level = 'high';
    }
  }

  return { sanitized, redactions, risk_level, warnings };
}

/**
 * Returns true if a file path matches patterns that should never be sent to Claude API.
 * Covers credential files, config with secrets, database dumps, and binaries.
 */
export function shouldExcludeFile(filePath: string): boolean {
  const excludePatterns = [
    /\.env$/i,
    /\.env\./i,
    /secrets\.ya?ml$/i,
    /credentials$/i,
    /\.pem$/i,
    /\.key$/i,
    /\.p12$/i,
    /\.pfx$/i,
    /kubeconfig$/i,
    /\.aws\/credentials$/i,
    /\.aws\/config$/i,
    /\.docker\/config\.json$/i,
    /\.sql$/i,
    /\.dump$/i,
  ];
  return excludePatterns.some(p => p.test(filePath));
}

/**
 * Log a Claude API transmission to the audit trail and warn on high-risk content.
 */
export function logClaudeAPITransmission(
  sessionId: string,
  ticketId: string,
  layer: string,
  result: SanitizationResult,
): void {
  const auditLog: ClaudeAPIAuditLog = {
    timestamp: new Date().toISOString(),
    session_id: sessionId,
    ticket_id: ticketId,
    layer,
    content_length: result.sanitized.length,
    redactions_count: result.redactions.length,
    risk_level: result.risk_level,
    warnings: result.warnings,
    user: process.env.USER ?? 'unknown',
  };

  logger.info(`Claude API transmission: ${JSON.stringify(auditLog)}`, 'security');

  if (result.risk_level === 'high') {
    logger.warn(
      `HIGH RISK data sent to Claude API: ${result.warnings.join(', ')}`,
      'security',
    );
  }
}
