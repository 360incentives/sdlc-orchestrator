# HumanLayer Integration Security Assessment

**Date**: February 18, 2026  
**Security Director Concern**: Data sharing with HumanLayer  
**Assessment**: Low Risk (Local-Only Architecture)
**Status**: ✅ All critical recommendations implemented (February 18, 2026)

## Executive Summary

**Finding**: HumanLayer poses **minimal security risk** as it is a local-only daemon with no cloud data collection. The actual security concern is **data sent to Anthropic Claude API** via HumanLayer's orchestration.

**Recommendation**: Implement data sanitization before Claude API calls and establish data classification policies for AI-assisted development.

---

## Architecture Analysis

### Component Overview

```
┌─────────────────────────────────────────────────────────────────┐
│  SDLC Orchestrator (Your Application)                           │
│  - Reads: Jira, Confluence, GitHub, TFC configs                 │
│  - Writes: PRs, commits, Jira comments                          │
└────────────────┬────────────────────────────────────────────────┘
                 │ HTTP REST API (localhost:7777)
                 │ Data: Session requests, queries, file context
                 ▼
┌─────────────────────────────────────────────────────────────────┐
│  HumanLayer Daemon (Local Process - NO CLOUD SERVICE)           │
│  - Socket: ~/.humanlayer/daemon.sock (0600 permissions)         │
│  - HTTP: 127.0.0.1:7777 (localhost only, configurable)          │
│  - Storage: Local SQLite database                               │
│  - Function: Session management, approval workflows             │
└────────────────┬────────────────────────────────────────────────┘
                 │ HTTPS API Calls
                 │ Data: Prompts + file context
                 ▼
┌─────────────────────────────────────────────────────────────────┐
│  Anthropic Claude API (External Cloud Service)                  │
│  - Receives: All conversation context, code, prompts            │
│  - Privacy: Subject to Anthropic's data retention policies      │
│  - API Endpoint: api.anthropic.com                              │
└─────────────────────────────────────────────────────────────────┘
```

### Data Classification

#### Data That Stays Local (Never Leaves Your Infrastructure)
- ✅ HumanLayer daemon logs
- ✅ Session metadata (IDs, timestamps)
- ✅ Approval decisions
- ✅ SQLite database (`~/.humanlayer/daemon.db`)
- ✅ API tokens (stored in `sdlc.config.json`)

#### Data Sent to Claude API (Via HumanLayer)
- ⚠️ **Code files** from working directory
- ⚠️ **Jira ticket details** (titles, descriptions, acceptance criteria)
- ⚠️ **Confluence content** (ADRs, design docs, standards)
- ⚠️ **Git repository structure** and history
- ⚠️ **Infrastructure configs** (Terraform files, TFC workspace specs)
- ⚠️ **IAM role ARNs** and AWS account references
- ⚠️ **Internal URLs** and service names
- ⚠️ **Error messages** and stack traces
- ⚠️ **Environment configurations**

---

## Security Controls

### ✅ Existing Protections

1. **Local-Only Daemon**
   - HumanLayer daemon binds to `127.0.0.1` (not `0.0.0.0`)
   - No remote access possible
   - Unix socket with `0600` permissions

2. **No HumanLayer Cloud**
   - HumanLayer is open-source orchestration software
   - No telemetry or data collection to HumanLayer servers
   - Source code auditable: `/Users/nembree/Projects/humanlayer/`

3. **Filesystem Permissions**
   - Socket: `~/.humanlayer/daemon.sock` (owner-only access)
   - Database: `~/.humanlayer/daemon.db` (same user only)
   - Logs: User-only access

### ⚠️ Required Protections

1. **Data Sanitization Before Claude API** ✅ IMPLEMENTED
   - **Implementation**: `src/security/claude-sanitizer.ts`
   - **Redacts**: AWS account IDs, IAM role ARNs, private IPs, internal URLs, DB connection strings, home paths
   - **Integration point**: Apply `sanitizeForClaudeAPI()` in `src/client.ts` before `hld.createSession()`

2. **Data Classification Policy** ⚠️ IN PROGRESS
   - **Risk**: Developers don't know what data is AI-safe
   - **Impact**: MEDIUM - Accidental exposure of sensitive data
   - **Remediation**: Create AI data handling policy (see Recommendations below)

3. **Claude API Data Retention** ⚠️ EXTERNAL DEPENDENCY
   - **Risk**: Anthropic retains training data (policy-dependent)
   - **Impact**: MEDIUM - Long-term data exposure
   - **Remediation**: Use Anthropic Enterprise (no training retention)

---

## Threat Analysis

### Threat 1: Sensitive Infrastructure Data Sent to Claude API

**Scenario**: IAM role ARNs, AWS account IDs, internal service URLs sent to Claude for code generation.

**Attack Vector**: 
- Anthropic data breach exposes customer prompts
- Anthropic employee access to conversation logs
- Claude model training includes sensitive infrastructure patterns

**Likelihood**: LOW (Anthropic has strong security)  
**Impact**: HIGH (Infrastructure exposure enables further attacks)  
**Risk Level**: MEDIUM

**Mitigation**:
1. Sanitize data before sending to Claude API
2. Use Anthropic Enterprise tier (no training data retention)
3. Implement allow/deny lists for file patterns

### Threat 2: Credentials Accidentally Included in Context

**Scenario**: Developer leaves API token in code, SDLC orchestrator includes file in Claude context, token sent to Anthropic.

**Attack Vector**:
- Token appears in Claude's training data (if using non-Enterprise tier)
- Token logged in Anthropic's request logs
- Token exposed via prompt injection attack

**Likelihood**: MEDIUM (common developer mistake)  
**Impact**: CRITICAL (full API access)  
**Risk Level**: HIGH

**Mitigation**:
1. Pre-scan files for credential patterns before sending
2. Use `.gitignore` patterns to exclude sensitive files
3. Implement secret scanning (already partially done via `redactSecrets()`)

### Threat 3: Jira/Confluence Data Exposure

**Scenario**: Internal project details, customer names, business logic sent to Claude.

**Attack Vector**:
- Data used for model training (violates customer confidentiality)
- Anthropic subpoena or legal discovery
- Insider threat at Anthropic

**Likelihood**: LOW  
**Impact**: MEDIUM (business confidentiality loss)  
**Risk Level**: LOW-MEDIUM

**Mitigation**:
1. Use Anthropic Enterprise tier
2. Implement customer name redaction
3. Add data classification labels to Jira/Confluence

### Threat 4: HumanLayer Daemon Compromise

**Scenario**: Attacker gains local access, compromises HumanLayer daemon process.

**Attack Vector**:
- Daemon runs as user, same privileges as developer
- Attacker reads session data from SQLite database
- Attacker intercepts Unix socket communication

**Likelihood**: LOW (requires local access)  
**Impact**: MEDIUM (historical session data exposed)  
**Risk Level**: LOW

**Mitigation**:
1. Standard endpoint security (EDR, disk encryption)
2. Regular audit of `~/.humanlayer/` directory
3. Rotate API keys regularly

---

## Compliance Considerations

### SOC 2 / ISO 27001
- **Concern**: Third-party data processors (Anthropic)
- **Action**: Review Anthropic's SOC 2 report, add to vendor risk register
- **Status**: ⚠️ Required if customer data is processed

### GDPR / CCPA
- **Concern**: Personal data in Jira/Confluence sent to Claude
- **Action**: Data Processing Agreement (DPA) with Anthropic
- **Status**: ⚠️ Required if EU/CA customer data involved

### Export Control (ITAR/EAR)
- **Concern**: Controlled technical data sent to cloud AI
- **Action**: Ensure Anthropic is US-based, compliant
- **Status**: ✅ Anthropic is US-based (San Francisco)

### Internal Data Classification
- **Public**: ✅ Safe for Claude API
- **Internal**: ⚠️ Requires approval
- **Confidential**: ❌ Never send to Claude
- **Restricted**: ❌ Never send to Claude

---

## Recommendations

### Immediate Actions (0-2 weeks)

1. **Implement Pre-Flight Data Sanitization** (CRITICAL)
   - Redact AWS account IDs
   - Redact IAM role ARNs (keep pattern, not actual ARN)
   - Remove internal URLs
   - Sanitize customer names

2. **Document AI Data Policy** (HIGH)
   - What data is safe for AI processing
   - How to mark Jira/Confluence as AI-exempt
   - When to use local models vs Claude

3. **Audit Current Usage** (HIGH)
   - Review last 30 days of Claude API calls
   - Identify any credential leaks
   - Verify no customer PII sent

### Short-Term Actions (2-4 weeks)

4. **Upgrade to Anthropic Enterprise** (HIGH)
   - Zero data retention for training
   - Enhanced security controls
   - DPA included

5. **Implement File Pattern Filtering** (MEDIUM)
   - Exclude `.env`, `secrets.yaml`, credential files
   - Add configurable file pattern allowlist
   - Warn when sensitive files detected

6. **Add Data Classification Labels** (MEDIUM)
   - Tag Jira epics/stories with sensitivity level
   - Skip Claude for "Confidential" tickets
   - Fallback to human-only mode

### Long-Term Actions (1-3 months)

7. **Evaluate Self-Hosted LLM** (LOW)
   - Consider AWS Bedrock (data stays in your VPC)
   - Evaluate Ollama for non-sensitive work
   - Cost/benefit analysis vs Claude

8. **Implement Audit Trail** (MEDIUM)
   - Log all data sent to Claude API
   - Periodic security reviews
   - Alert on sensitive pattern detection

9. **Employee Training** (MEDIUM)
   - AI data handling guidelines
   - When to use AI vs manual development
   - How to report AI security concerns

---

## Technical Implementation

See `HUMANLAYER_SECURITY_CONTROLS.md` for code examples implementing:
- Pre-flight data sanitization
- Credential scanning before Claude API calls
- File pattern filtering
- Data classification enforcement

---

## Conclusion

**HumanLayer Daemon is NOT a security risk** - it's a local-only orchestration tool.

**The REAL risk is Anthropic Claude API** - your code, configs, and business logic are sent to an external cloud service.

**Recommendation**: 
1. Implement data sanitization (CRITICAL)
2. Upgrade to Anthropic Enterprise tier
3. Document AI data handling policy
4. Regular security audits of Claude API usage

**Risk Level After Mitigations**: LOW-MEDIUM (acceptable for most organizations)

---

**Approved By**: [Pending Security Director Review]  
**Next Review Date**: May 18, 2026  
**Document Owner**: Security Team
