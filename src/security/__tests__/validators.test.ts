/**
 * Security validator unit tests
 * Uses Node.js built-in test runner (node:test) — no external dependencies required.
 *
 * Run with: npm test
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateTicketId,
  validateIamRoleArn,
  validateAwsAccountId,
  validateGitHubRepo,
  validateBranchName,
  validateEnvironmentName,
  validateTfcOrgName,
  validateWorkspaceName,
  isPathSafe,
  validateFilePath,
  sanitizeForLogging,
  sanitizeForExternalApi,
  parseGitHubRemote,
  validateUrl,
  RateLimiter,
} from '../validators.js';

// ---------------------------------------------------------------------------
// validateTicketId
// ---------------------------------------------------------------------------

describe('validateTicketId', () => {
  it('accepts valid ticket IDs', () => {
    assert.ok(validateTicketId('ENG-123'));
    assert.ok(validateTicketId('PROJ-1'));
    assert.ok(validateTicketId('A-999999'));
    assert.ok(validateTicketId('AB12-42'));
  });

  it('rejects injection payloads', () => {
    assert.ok(!validateTicketId('ENG-123; rm -rf /'));
    assert.ok(!validateTicketId('$(whoami)'));
    assert.ok(!validateTicketId('ENG-123 && cat /etc/passwd'));
    assert.ok(!validateTicketId(''));
    assert.ok(!validateTicketId('eng-123')); // lowercase project key
    assert.ok(!validateTicketId('ENG_123')); // underscore separator
  });
});

// ---------------------------------------------------------------------------
// validateIamRoleArn
// ---------------------------------------------------------------------------

describe('validateIamRoleArn', () => {
  it('accepts valid ARNs', () => {
    assert.ok(validateIamRoleArn('arn:aws:iam::123456789012:role/MyRole'));
    assert.ok(validateIamRoleArn('arn:aws:iam::000000000001:role/path/MyRole'));
  });

  it('rejects invalid or malicious ARNs', () => {
    assert.ok(!validateIamRoleArn('arn:aws:iam::999:role/MyRole')); // short account ID
    assert.ok(!validateIamRoleArn('arn:aws:iam::123456789012:role/../../../etc/passwd'));
    assert.ok(!validateIamRoleArn('not-an-arn'));
    assert.ok(!validateIamRoleArn(''));
  });
});

// ---------------------------------------------------------------------------
// validateAwsAccountId
// ---------------------------------------------------------------------------

describe('validateAwsAccountId', () => {
  it('accepts 12-digit IDs', () => {
    assert.ok(validateAwsAccountId('123456789012'));
    assert.ok(validateAwsAccountId('000000000000'));
  });

  it('rejects short, long, or non-numeric IDs', () => {
    assert.ok(!validateAwsAccountId('12345'));
    assert.ok(!validateAwsAccountId('1234567890123'));
    assert.ok(!validateAwsAccountId('ABCDEF123456'));
  });
});

// ---------------------------------------------------------------------------
// validateGitHubRepo
// ---------------------------------------------------------------------------

describe('validateGitHubRepo', () => {
  it('accepts valid org/repo identifiers', () => {
    const r = validateGitHubRepo('myorg/myrepo');
    assert.ok(r.valid);
    assert.equal(r.org, 'myorg');
    assert.equal(r.repo, 'myrepo');
  });

  it('validates expected org', () => {
    assert.ok(validateGitHubRepo('myorg/repo', 'myorg').valid);
    assert.ok(!validateGitHubRepo('otherorg/repo', 'myorg').valid);
  });

  it('rejects injection payloads', () => {
    assert.ok(!validateGitHubRepo("repo'; curl malicious.com").valid);
    assert.ok(!validateGitHubRepo('').valid);
    assert.ok(!validateGitHubRepo('no-slash').valid);
  });
});

// ---------------------------------------------------------------------------
// validateBranchName
// ---------------------------------------------------------------------------

describe('validateBranchName', () => {
  it('accepts valid branch names', () => {
    assert.ok(validateBranchName('feature/my-branch'));
    assert.ok(validateBranchName('fix/ENG-123-bug'));
    assert.ok(validateBranchName('main'));
  });

  it('rejects shell metacharacter injection', () => {
    assert.ok(!validateBranchName('feature/$(whoami)'));
    assert.ok(!validateBranchName('branch with spaces'));
    assert.ok(!validateBranchName('branch..double-dot'));
    assert.ok(!validateBranchName(''));
  });
});

// ---------------------------------------------------------------------------
// validateEnvironmentName
// ---------------------------------------------------------------------------

describe('validateEnvironmentName', () => {
  it('accepts known environments', () => {
    assert.ok(validateEnvironmentName('dev'));
    assert.ok(validateEnvironmentName('prod'));
    assert.ok(validateEnvironmentName('staging'));
    assert.ok(validateEnvironmentName('qa'));
  });

  it('rejects unknown environments', () => {
    assert.ok(!validateEnvironmentName('production-eu'));
    assert.ok(!validateEnvironmentName('$(env)'));
  });
});

// ---------------------------------------------------------------------------
// validateTfcOrgName / validateWorkspaceName
// ---------------------------------------------------------------------------

describe('validateTfcOrgName', () => {
  it('accepts valid org names', () => {
    assert.ok(validateTfcOrgName('my-org'));
    assert.ok(validateTfcOrgName('org_123'));
  });

  it('rejects names with special characters', () => {
    assert.ok(!validateTfcOrgName('org!'));
    assert.ok(!validateTfcOrgName(''));
    assert.ok(!validateTfcOrgName('ab')); // too short
  });
});

describe('validateWorkspaceName', () => {
  it('accepts valid workspace names', () => {
    assert.ok(validateWorkspaceName('my-workspace'));
    assert.ok(validateWorkspaceName('ws_prod_123'));
  });

  it('rejects names with special characters or wrong length', () => {
    assert.ok(!validateWorkspaceName('ws!'));
    assert.ok(!validateWorkspaceName('ab')); // too short
  });
});

// ---------------------------------------------------------------------------
// isPathSafe / validateFilePath
// ---------------------------------------------------------------------------

describe('isPathSafe', () => {
  it('allows paths within the base directory', () => {
    assert.ok(isPathSafe('src/file.ts', '/workspace'));
    assert.ok(isPathSafe('nested/deep/file.txt', '/workspace'));
  });

  it('rejects path traversal attempts', () => {
    assert.ok(!isPathSafe('../etc/passwd', '/workspace'));
    assert.ok(!isPathSafe('/etc/passwd', '/workspace'));
  });
});

describe('validateFilePath', () => {
  it('returns the sanitized path for valid inputs', () => {
    const result = validateFilePath('src/index.ts', '/workspace');
    assert.equal(result, 'src/index.ts');
  });

  it('throws on path traversal patterns', () => {
    assert.throws(() => validateFilePath('../../etc/passwd', '/workspace'), /traversal/i);
    assert.throws(() => validateFilePath('~/sensitive', '/workspace'), /traversal/i);
  });
});

// ---------------------------------------------------------------------------
// sanitizeForLogging
// ---------------------------------------------------------------------------

describe('sanitizeForLogging', () => {
  it('redacts AWS access keys', () => {
    const result = sanitizeForLogging('key: AKIAIOSFODNN7EXAMPLE1234') as string;
    assert.ok(!result.includes('AKIAIOSFODNN7EXAMPLE1234'));
  });

  it('redacts GitHub tokens', () => {
    const result = sanitizeForLogging('token ghp_abcdefghijklmnopqrstuvwxyz1234567890') as string;
    assert.ok(!result.includes('ghp_abcdefghijklmnopqrstuvwxyz'));
  });

  it('redacts sensitive object fields', () => {
    const result = sanitizeForLogging({ apiToken: 'secret123', name: 'hello' }) as Record<string, unknown>;
    assert.equal(result.apiToken, '[REDACTED]');
    assert.equal(result.name, 'hello');
  });
});

// ---------------------------------------------------------------------------
// sanitizeForExternalApi
// ---------------------------------------------------------------------------

describe('sanitizeForExternalApi', () => {
  it('replaces absolute paths with relative', () => {
    const result = sanitizeForExternalApi('file at /workspace/src/app.ts', '/workspace');
    assert.ok(!result.includes('/workspace'));
    assert.ok(result.includes('./src/app.ts'));
  });
});

// ---------------------------------------------------------------------------
// parseGitHubRemote
// ---------------------------------------------------------------------------

describe('parseGitHubRemote', () => {
  it('parses SSH remote URLs', () => {
    const r = parseGitHubRemote('git@github.com:myorg/myrepo.git');
    assert.ok(r !== null);
    assert.equal(r?.org, 'myorg');
    assert.equal(r?.repo, 'myrepo');
  });

  it('parses HTTPS remote URLs', () => {
    const r = parseGitHubRemote('https://github.com/myorg/myrepo.git');
    assert.ok(r !== null);
    assert.equal(r?.org, 'myorg');
  });

  it('returns null for invalid URLs', () => {
    assert.equal(parseGitHubRemote('not-a-url'), null);
    assert.equal(parseGitHubRemote('https://gitlab.com/org/repo'), null);
  });

  it('validates expected org', () => {
    assert.ok(parseGitHubRemote('git@github.com:myorg/repo.git', 'myorg') !== null);
    assert.equal(parseGitHubRemote('git@github.com:otherorg/repo.git', 'myorg'), null);
  });
});

// ---------------------------------------------------------------------------
// validateUrl
// ---------------------------------------------------------------------------

describe('validateUrl', () => {
  it('accepts HTTPS URLs by default', () => {
    assert.ok(validateUrl('https://example.com'));
  });

  it('rejects HTTP and non-URL strings', () => {
    assert.ok(!validateUrl('http://example.com')); // http not in default allowlist
    assert.ok(!validateUrl('not-a-url'));
    assert.ok(!validateUrl('javascript:alert(1)'));
  });

  it('accepts configured protocols', () => {
    assert.ok(validateUrl('http://example.com', ['http', 'https']));
  });
});

// ---------------------------------------------------------------------------
// RateLimiter
// ---------------------------------------------------------------------------

describe('RateLimiter', () => {
  it('allows calls within the rate limit', () => {
    const limiter = new RateLimiter();
    assert.ok(limiter.checkRateLimit('test', 5));
    assert.ok(limiter.checkRateLimit('test', 5));
  });

  it('blocks calls that exceed the rate limit', () => {
    const limiter = new RateLimiter();
    for (let i = 0; i < 3; i++) limiter.checkRateLimit('svc', 3);
    assert.ok(!limiter.checkRateLimit('svc', 3));
  });

  it('enforceRateLimit throws when limit exceeded', () => {
    const limiter = new RateLimiter();
    for (let i = 0; i < 3; i++) limiter.enforceRateLimit('svc', 3);
    assert.throws(() => limiter.enforceRateLimit('svc', 3), /rate limit/i);
  });

  it('resets limits per service independently', () => {
    const limiter = new RateLimiter();
    for (let i = 0; i < 3; i++) limiter.checkRateLimit('a', 3);
    assert.ok(!limiter.checkRateLimit('a', 3));
    limiter.reset('a');
    assert.ok(limiter.checkRateLimit('a', 3));
    // Service 'b' unaffected
    assert.ok(limiter.checkRateLimit('b', 3));
  });
});
