# Security Policy

## Overview

This SDLC Orchestrator implements comprehensive security controls aligned with the NIST AI Cybersecurity Framework (AICM). All data handling, external API interactions, and command executions follow security best practices to prevent injection attacks, credential exposure, and unauthorized access.

## Security Architecture

### 1. Input Validation & Sanitization

All user inputs and external data are validated before processing:

- **Ticket IDs**: Validated against `PROJECT-NUMBER` pattern (e.g., `ENG-123`)
- **File Paths**: Checked for path traversal attempts (`..`, `~`)
- **Branch Names**: Validated against Git naming rules
- **IAM Role ARNs**: Validated against AWS ARN format
- **Repository Names**: Validated against `org/repo` format
- **Environment Names**: Restricted to known values (dev, qa, stage, prod)

**Implementation**: `src/security/validators.ts`

### 2. Command Injection Prevention

**Problem**: String interpolation in shell commands can lead to injection attacks.

**Solution**: All shell commands use:
- The `cwd` option instead of `-C` flags for git commands
- Array-based arguments instead of string concatenation
- Sanitization of all user-controlled values
- Timeout limits on all command executions

**Before** (vulnerable):
```typescript
execSync(`git -C "${workingDir}" ${cmd}`, ...)
```

**After** (secure):
```typescript
gitCommand(['status'], workingDir, { timeout: 5000 })
```

**Implementation**: `src/security/command-execution.ts`

### 3. Path Traversal Protection

All file operations validate paths to prevent access outside working directories:

```typescript
// Validates path is within workingDir
const safePath = validateFilePath(userPath, workingDir);
fs.writeFileSync(safePath, content);
```

**Protection against**:
- `../../../etc/passwd`
- `~/sensitive-file`
- Null byte injection (`file.txt\0.jpg`)

**Implementation**: `src/security/validators.ts` → `isPathSafe()`, `validateFilePath()`

### 4. Credential Protection

#### Logging Sanitization
All log output automatically redacts sensitive patterns:
- AWS access keys (`AKIA...`)
- AWS secret keys
- GitHub tokens (`ghp_`, `gho_`, `ghs_`, `ghr_`)
- Bearer tokens
- Basic auth credentials
- Terraform Cloud tokens
- Atlassian API tokens

#### Configuration Security
- Credentials stored in `sdlc.config.json` (git-ignored)
- Environment variable substitution (`${VAR_NAME}`)
- Never log API tokens or secrets
- Sanitize data before external API calls

**Implementation**: `src/security/validators.ts` → `sanitizeForLogging()`, `redactSecrets()`

### 5. Rate Limiting

Prevents abuse and excessive API usage:

- **GitHub API**: 60 calls/minute
- **Jira API**: 60 calls/minute  
- **Terraform Cloud API**: 30 calls/minute
- **Confluence API**: 30 calls/minute

Rate limits are enforced globally across all operations.

**Implementation**: `src/security/validators.ts` → `RateLimiter` class

### 6. Data Sanitization for External APIs

Before sending data to Jira, GitHub, Confluence, or other external services:
- Remove absolute file paths (replace with relative paths)
- Remove home directory references
- Redact credentials and secrets
- Remove internal system details

**Implementation**: `src/security/validators.ts` → `sanitizeForExternalApi()`

### 7. IAM Role ARN Validation

TFC workspace provisioning validates IAM role ARNs to prevent injection of arbitrary role ARNs:

```typescript
// Valid: arn:aws:iam::123456789012:role/MyRole
// Invalid: arn:aws:iam::999:role/../../../etc/passwd
validateIamRoleArn(roleArn);
```

**Implementation**: `src/security/validators.ts` → `validateIamRoleArn()`

## Security Best Practices

### For Developers

1. **Never use string interpolation for shell commands**
   ```typescript
   // ❌ BAD
   execSync(`gh pr view ${prNumber}`)
   
   // ✅ GOOD
   ghCommand(['pr', 'view', String(prNumber)])
   ```

2. **Always validate user input**
   ```typescript
   if (!validateTicketId(ticketId)) {
     throw new Error('Invalid ticket ID format');
   }
   ```

3. **Use safe path construction**
   ```typescript
   // ❌ BAD
   const file = path.join(workingDir, userInput);
   
   // ✅ GOOD
   const file = validateFilePath(userInput, workingDir);
   ```

4. **Sanitize data before external API calls**
   ```typescript
   const comment = sanitizeForExternalApi(message, workingDir);
   await jira.addComment(issueKey, comment);
   ```

5. **Respect rate limits**
   ```typescript
   globalRateLimiter.enforceRateLimit('github', 60);
   // ... make API call
   ```

### For Users

1. **Protect `sdlc.config.json`**
   - Never commit to version control
   - Use file permissions: `chmod 600 sdlc.config.json`
   - Rotate API tokens regularly

2. **Use environment variables for secrets**
   ```json
   {
     "jira": {
       "apiToken": "${JIRA_API_TOKEN}"
     }
   }
   ```

3. **Limit GitHub App permissions**
   - Only grant necessary repository access
   - Use repository-scoped tokens, not org-wide
   - Regularly audit app installations

4. **Use AWS IAM roles with least privilege**
   - TFC workspaces should use role assumption
   - Roles should have minimal required permissions
   - Enable CloudTrail for audit logging

## Threat Model

### Threats Mitigated

✅ **Command Injection** - Prevented via secure command execution
✅ **Path Traversal** - Prevented via path validation
✅ **Credential Exposure** - Prevented via log sanitization
✅ **API Abuse** - Prevented via rate limiting
✅ **Information Disclosure** - Prevented via data sanitization
✅ **IAM Role Injection** - Prevented via ARN validation
✅ **Malicious Branch Names** - Prevented via input validation
✅ **GitHub Remote URL Manipulation** - Prevented via URL parsing validation

### Residual Risks

⚠️ **Compromised API Tokens** - If tokens are leaked, attackers can impersonate the orchestrator
   - **Mitigation**: Use short-lived tokens, monitor for unusual activity, rotate regularly

⚠️ **Malicious AI Agent Output** - AI agents could generate malicious code
   - **Mitigation**: Human review gates, quality validation, proof auditing

⚠️ **TFC Workspace Misconfiguration** - Incorrect IAM roles could grant excessive permissions
   - **Mitigation**: Manual review of tfc-resources PRs, validate role ARN patterns

⚠️ **Dependency Vulnerabilities** - npm packages may have security issues
   - **Mitigation**: Regular `npm audit`, automated dependency updates

## Security Auditing

### Audit Log Locations

- **Application Logs**: Console output (includes sanitized operations)
- **State Files**: `.sdlc-orchestrator/<ticket-id>.json` (tracks all layer executions)
- **Git History**: All commits, branches, PRs are tracked in repositories
- **Jira Comments**: Implementation details posted to stories
- **GitHub Actions**: CI/CD pipeline executions

### Monitoring Recommendations

1. **Monitor rate limit warnings** - May indicate abuse or misconfiguration
2. **Review tfc-resources PRs** - Ensure IAM roles follow least privilege
3. **Audit GitHub App installations** - Remove unused installations
4. **Check for credential exposure** - Search logs for `[REDACTED]` patterns
5. **Monitor failed authentication** - May indicate compromised tokens

## Incident Response

### If Credentials Are Leaked

1. **Immediately revoke** the compromised token/key
2. **Generate new credentials** and update `sdlc.config.json`
3. **Audit recent activity** using the compromised credentials
4. **Review git history** to ensure credentials weren't committed
5. **Rotate all related secrets** (principle: assume breach is wider than visible)

### If Malicious Code Is Detected

1. **Close all open PRs** created by the orchestrator for the affected ticket
2. **Review the session history** in `.sdlc-orchestrator/<ticket-id>.json`
3. **Examine agent outputs** for anomalies or unexpected behavior
4. **Disable affected layers** in `sdlc.config.json` until reviewed
5. **Report to security team** if human approval was bypassed

## Compliance

This implementation follows:

- **NIST AI Cybersecurity Framework (AICM)**
  - Govern: Documented security policies and controls
  - Map: Identified attack surfaces and data flows
  - Measure: Rate limiting, validation, auditing
  - Manage: Incident response procedures
  
- **OWASP Top 10**
  - A03:2021 – Injection (Mitigated via input validation and secure command execution)
  - A01:2021 – Broken Access Control (Mitigated via path validation)
  - A07:2021 – Identification and Authentication Failures (Mitigated via token validation)

- **CWE Top 25**
  - CWE-78: OS Command Injection (Mitigated)
  - CWE-22: Path Traversal (Mitigated)
  - CWE-798: Use of Hard-coded Credentials (Mitigated via config files)

## Security Contact

For security issues, please:
1. Do not file public GitHub issues
2. Contact the security team via internal channels
3. Include detailed reproduction steps
4. Allow 24 hours for initial response

## Version History

- **v0.1.0** (2026-02-18): Initial security implementation
  - Input validation framework
  - Command injection prevention
  - Credential sanitization
  - Rate limiting
  - Path traversal protection
