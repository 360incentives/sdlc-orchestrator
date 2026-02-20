/**
 * Security validators for SDLC Orchestrator
 * Implements NIST AI Cybersecurity Framework (AICM) principles:
 * - Input validation and sanitization
 * - Path traversal prevention
 * - Credential format validation
 * - Rate limiting
 */

import path from 'path';
import { logger } from '../logger.js';

/**
 * Validate Jira ticket ID format (PROJECT-NUMBER)
 * Prevents injection attacks via ticket IDs
 */
export function validateTicketId(ticketId: string): boolean {
  const pattern = /^[A-Z][A-Z0-9]{0,9}-\d{1,6}$/;
  return pattern.test(ticketId);
}

/**
 * Validate IAM role ARN format
 * Prevents injection of arbitrary ARNs in TFC workspace provisioning
 */
export function validateIamRoleArn(arn: string): boolean {
  const arnPattern = /^arn:aws:iam::\d{12}:role\/[\w+=,.@\/-]+$/;
  return arnPattern.test(arn);
}

/**
 * Validate AWS account ID (12 digits)
 */
export function validateAwsAccountId(accountId: string): boolean {
  return /^\d{12}$/.test(accountId);
}

/**
 * Validate GitHub repository identifier (org/repo)
 */
export function validateGitHubRepo(repo: string, expectedOrg?: string): { valid: boolean; org?: string; repo?: string; error?: string } {
  const pattern = /^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/;
  const match = repo.match(pattern);
  
  if (!match) {
    return { valid: false, error: 'Invalid repository format. Expected: org/repo' };
  }
  
  const [, org, repoName] = match;
  
  if (expectedOrg && org !== expectedOrg) {
    return { 
      valid: false, 
      org, 
      repo: repoName,
      error: `Repository org "${org}" doesn't match expected "${expectedOrg}"` 
    };
  }
  
  return { valid: true, org, repo: repoName };
}

/**
 * Validate Git branch name
 * Prevents injection via malicious branch names
 */
export function validateBranchName(branch: string): boolean {
  // Git branch name rules: no spaces, .., ~, ^, :, [, *, ?, \, or ASCII control characters
  // Must not start/end with /, must not contain //
  const invalidPattern = /[\s\[\]*?\\^~:@{}<>|]|\.\.|\.\.|^\/|\/$/;
  return !invalidPattern.test(branch) && branch.length > 0 && branch.length < 256;
}

/**
 * Validate environment name (dev, qa, stage, staging, prod, production)
 */
export function validateEnvironmentName(env: string): boolean {
  const validEnvs = ['dev', 'qa', 'stage', 'staging', 'prod', 'production', 'test'];
  return validEnvs.includes(env.toLowerCase());
}

/**
 * Validate TFC organization name
 */
export function validateTfcOrgName(org: string): boolean {
  // TFC org names: lowercase letters, numbers, hyphens, underscores
  return /^[a-z0-9_-]+$/.test(org) && org.length >= 3 && org.length <= 30;
}

/**
 * Check if a path is safe (within base directory, no traversal)
 * CRITICAL: Prevents path traversal attacks
 */
export function isPathSafe(targetPath: string, baseDir: string): boolean {
  const resolved = path.resolve(baseDir, targetPath);
  const normalized = path.normalize(resolved);
  const base = path.resolve(baseDir);
  
  // Ensure the resolved path starts with the base directory
  return normalized.startsWith(base + path.sep) || normalized === base;
}

/**
 * Validate and sanitize file path for safe file operations
 * Returns sanitized path or throws error
 */
export function validateFilePath(filePath: string, workingDir: string): string {
  // Remove null bytes
  const sanitized = filePath.replace(/\0/g, '');
  
  // Check for suspicious patterns
  if (sanitized.includes('..') || sanitized.includes('~')) {
    throw new Error(`Path traversal attempt detected: ${filePath}`);
  }
  
  // Ensure path is within working directory
  if (!isPathSafe(sanitized, workingDir)) {
    throw new Error(`Path outside working directory: ${filePath}`);
  }
  
  return sanitized;
}

/**
 * Sanitize data before logging to prevent credential exposure
 * Redacts common secret patterns
 */
export function sanitizeForLogging(data: unknown): unknown {
  if (typeof data === 'string') {
    return redactSecrets(data);
  }
  
  if (Array.isArray(data)) {
    return data.map(item => sanitizeForLogging(item));
  }
  
  if (data && typeof data === 'object') {
    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      // Redact sensitive field names
      if (isSensitiveField(key)) {
        sanitized[key] = '[REDACTED]';
      } else {
        sanitized[key] = sanitizeForLogging(value);
      }
    }
    return sanitized;
  }
  
  return data;
}

/**
 * Check if a field name indicates sensitive data
 */
function isSensitiveField(fieldName: string): boolean {
  const sensitivePatterns = [
    /token/i,
    /key/i,
    /secret/i,
    /password/i,
    /auth/i,
    /credential/i,
    /api[-_]?key/i,
  ];
  
  return sensitivePatterns.some(pattern => pattern.test(fieldName));
}

/**
 * Redact secrets from strings (API tokens, AWS keys, etc.)
 */
function redactSecrets(text: string): string {
  let result = text;
  
  // AWS access key ID
  result = result.replace(/AKIA[0-9A-Z]{16}/g, 'AKIA[REDACTED]');
  
  // AWS secret access key
  result = result.replace(/[A-Za-z0-9/+=]{40}/g, (match) => {
    // Only redact if it looks like AWS secret (starts with uppercase)
    if (/^[A-Z]/.test(match)) {
      return '[REDACTED_SECRET]';
    }
    return match;
  });
  
  // GitHub personal access tokens (ghp_, gho_, ghs_, ghr_)
  result = result.replace(/gh[psor]_[A-Za-z0-9_]{36,}/g, 'gh*_[REDACTED]');
  
  // Generic bearer tokens
  result = result.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  
  // Basic auth credentials
  result = result.replace(/Basic\s+[A-Za-z0-9+/=]+/gi, 'Basic [REDACTED]');
  
  // Terraform Cloud tokens
  result = result.replace(/[A-Za-z0-9]{14}\.[atlasv1]{7}\.[A-Za-z0-9]{76}/g, '[TFC_TOKEN_REDACTED]');
  
  // Atlassian API tokens
  result = result.replace(/ATATT[A-Za-z0-9_-]{152,}/g, 'ATATT[REDACTED]');
  
  return result;
}

/**
 * Sanitize data before sending to external APIs (Jira, GitHub, etc.)
 * Removes internal paths, credentials, and sensitive system details
 */
export function sanitizeForExternalApi(data: string, workingDir: string): string {
  let sanitized = data;
  
  // Replace absolute paths with relative paths
  const absolutePathPattern = new RegExp(workingDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
  sanitized = sanitized.replace(absolutePathPattern, '.');
  
  // Remove home directory paths
  const homeDir = process.env.HOME || process.env.USERPROFILE || '/home/user';
  const homeDirPattern = new RegExp(homeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
  sanitized = sanitized.replace(homeDirPattern, '~');
  
  // Redact secrets
  sanitized = redactSecrets(sanitized);
  
  return sanitized;
}

/**
 * Rate limiter for API calls
 * Prevents abuse and excessive external API usage
 */
export class RateLimiter {
  private callTimestamps: Map<string, number[]> = new Map();
  
  /**
   * Check if an API call is allowed under rate limits
   * @param service - Service identifier (e.g., 'github', 'jira')
   * @param maxCallsPerMinute - Maximum calls allowed per minute
   * @returns true if call is allowed, false if rate limit exceeded
   */
  checkRateLimit(service: string, maxCallsPerMinute: number): boolean {
    const now = Date.now();
    const oneMinuteAgo = now - 60000;
    
    // Get recent calls for this service
    let calls = this.callTimestamps.get(service) || [];
    
    // Remove calls older than 1 minute
    calls = calls.filter(timestamp => timestamp > oneMinuteAgo);
    
    // Check if we're at the limit
    if (calls.length >= maxCallsPerMinute) {
      logger.warn(`Rate limit exceeded for ${service}: ${calls.length}/${maxCallsPerMinute} calls per minute`, 'security');
      return false;
    }
    
    // Record this call
    calls.push(now);
    this.callTimestamps.set(service, calls);
    
    return true;
  }
  
  /**
   * Enforce rate limit (throws error if exceeded)
   */
  enforceRateLimit(service: string, maxCallsPerMinute: number): void {
    if (!this.checkRateLimit(service, maxCallsPerMinute)) {
      throw new Error(`Rate limit exceeded for ${service}. Maximum ${maxCallsPerMinute} calls per minute.`);
    }
  }
  
  /**
   * Clear rate limit history for a service
   */
  reset(service?: string): void {
    if (service) {
      this.callTimestamps.delete(service);
    } else {
      this.callTimestamps.clear();
    }
  }
}

/**
 * Global rate limiter instance
 */
export const globalRateLimiter = new RateLimiter();

/**
 * Validate workspace name format
 */
export function validateWorkspaceName(name: string): boolean {
  // TFC workspace names: alphanumeric, hyphens, underscores
  return /^[a-zA-Z0-9_-]+$/.test(name) && name.length >= 3 && name.length <= 90;
}

/**
 * Validate URL format and protocol
 */
export function validateUrl(url: string, allowedProtocols: string[] = ['https']): boolean {
  try {
    const parsed = new URL(url);
    return allowedProtocols.includes(parsed.protocol.replace(':', ''));
  } catch {
    return false;
  }
}

/**
 * Parse and validate GitHub remote URL
 * Supports both SSH and HTTPS formats
 */
export function parseGitHubRemote(remoteUrl: string, expectedOrg?: string): { org: string; repo: string } | null {
  // SSH format: git@github.com:org/repo.git
  const sshMatch = remoteUrl.match(/git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/);
  
  // HTTPS format: https://github.com/org/repo.git
  const httpsMatch = remoteUrl.match(/https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/);
  
  const match = sshMatch || httpsMatch;
  if (!match) {
    logger.warn(`Invalid GitHub remote URL format: ${remoteUrl}`, 'security');
    return null;
  }
  
  const [, org, repo] = match;
  
  if (expectedOrg && org !== expectedOrg) {
    logger.warn(`Remote org "${org}" doesn't match expected "${expectedOrg}"`, 'security');
    return null;
  }
  
  return { org, repo };
}
