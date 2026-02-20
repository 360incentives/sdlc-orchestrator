import type { CreateSessionRequest, MCPConfig, MCPServer } from '@humanlayer/hld-sdk';
import type { Step, RunContext, LayerResult, LayerName, ValidationResult, ConfluenceConfig, JiraConfig } from '../types.js';
import { OrchestratorClient } from '../client.js';
import { logger } from '../logger.js';

export abstract class Layer {
  abstract readonly name: LayerName;
  abstract readonly displayName: string;
  abstract readonly steps: Step[];

  abstract getSystemPrompt(context: RunContext): string;

  getAllowedTools(): string[] | undefined {
    return undefined; // no restriction by default
  }

  getDisallowedTools(): string[] | undefined {
    return undefined;
  }

  /**
   * Override to return true if this layer needs Confluence access.
   */
  needsConfluence(): boolean {
    return false;
  }

  /**
   * Override to provide additional MCP servers beyond Confluence.
   */
  getExtraMcpServers(_context: RunContext): Record<string, MCPServer> {
    return {};
  }

  /**
   * Build the full MCP config for the session.
   * Merges Confluence (if needed + configured) with any extra MCP servers.
   */
  buildMcpConfig(context: RunContext): MCPConfig | undefined {
    const servers: Record<string, MCPServer> = {};

    const { confluence, jira } = context.config;
    if (this.needsConfluence() && (confluence || jira)) {
      Object.assign(servers, buildAtlassianMcpServer(confluence, jira));
    }

    const extra = this.getExtraMcpServers(context);
    Object.assign(servers, extra);

    if (Object.keys(servers).length === 0) return undefined;
    return { mcpServers: servers };
  }

  /**
   * Override to validate that the run context has enough info for this layer.
   * Called before launching the agent session.
   */
  validateContext(_context: RunContext): ValidationResult {
    return { ok: true, missing: [] };
  }

  /**
   * Override to return true if this layer requires structured (Zod-validated) output.
   * When true, the layer will fail if the agent does not produce parseable output.
   */
  get requiresStructuredOutput(): boolean {
    return false;
  }

  /**
   * Override to validate and parse structured output from the agent.
   * Called after session completes. If validation fails, the orchestrator
   * will continue the session asking the agent to reformat its output.
   */
  validateOutput(_output: unknown): unknown {
    return _output;
  }

  buildQuery(context: RunContext): string {
    const previousSummaries = Object.entries(context.previousResults)
      .map(([layer, result]) => `- ${layer}: ${result.summary}`)
      .join('\n');

    const preamble = previousSummaries
      ? `Previous SDLC phases completed:\n${previousSummaries}\n\n`
      : '';

    const ticketInfo = context.ticket?.title
      ? `Ticket: ${context.ticketId} — ${context.ticket.title}\n${context.ticket.body ?? ''}\n\n`
      : `Ticket: ${context.ticketId}\n`;

    return `${preamble}${ticketInfo}Working directory: ${context.workingDir}\n\nExecute the ${this.displayName} phase of the SDLC. Complete all steps for this phase.`;
  }

  async execute(client: OrchestratorClient, context: RunContext): Promise<LayerResult> {
    // Pre-flight context validation
    const contextCheck = this.validateContext(context);
    if (!contextCheck.ok) {
      logger.warn(`Context validation: missing ${contextCheck.missing.join(', ')}`, this.name);
    }

    const layerConfig = context.config.layers[this.name];
    const defaults = context.config.defaults;

    const request: CreateSessionRequest = {
      query: this.buildQuery(context),
      title: `[${context.ticketId}] ${this.displayName}`,
      model: layerConfig.model ?? defaults.model,
      workingDir: context.workingDir,
      maxTurns: layerConfig.maxTurns ?? defaults.maxTurns,
      appendSystemPrompt: this.getSystemPrompt(context),
      allowedTools: layerConfig.allowedTools ?? this.getAllowedTools(),
      disallowedTools: layerConfig.disallowedTools ?? this.getDisallowedTools(),
      additionalDirectories: layerConfig.additionalDirectories,
      customInstructions: layerConfig.customInstructions,
      dangerouslySkipPermissions: defaults.dangerouslySkipPermissions,
      dangerouslySkipPermissionsTimeout: defaults.dangerouslySkipPermissionsTimeoutMinutes
        ? defaults.dangerouslySkipPermissionsTimeoutMinutes * 60 * 1000
        : undefined,
    };

    // Only set permissionPromptTool if an MCP approval server is configured
    if (defaults.permissionPromptTool && defaults.permissionPromptTool.trim() !== '') {
      request.permissionPromptTool = defaults.permissionPromptTool;
    }

    // Attach MCP servers (Confluence, etc.)
    const mcpConfig = this.buildMcpConfig(context);
    if (mcpConfig) {
      request.mcpConfig = mcpConfig;
      const serverNames = Object.keys(mcpConfig.mcpServers ?? {});
      logger.info(`MCP servers: ${serverNames.join(', ')}`, this.name);
    }

    logger.info(`Launching agent session...`, this.name);
    const { sessionId } = await client.launchAgent(request);
    logger.info(`Session ${sessionId} started`, this.name);

    const session = await client.waitForSessionComplete(sessionId);

    const success = session.status === 'completed';
    const summary = session.summary ?? (success ? 'Completed successfully' : `Failed: ${session.errorMessage ?? 'unknown error'}`);

    if (!success) {
      logger.error(`Session ${session.status}: ${session.errorMessage ?? 'no details'}`, this.name);
      return {
        success: false,
        summary,
        sessionIds: [sessionId],
        error: session.errorMessage,
        artifacts: {
          costUsd: session.costUsd,
          durationMs: session.durationMs,
          inputTokens: session.inputTokens,
          outputTokens: session.outputTokens,
        },
      };
    }

    logger.info(`Session completed — ${session.costUsd?.toFixed(4) ?? '?'} USD, ${session.durationMs ? Math.round(session.durationMs / 1000) : '?'}s`, this.name);

    // Attempt structured output validation if the subclass implements it
    let validatedOutput: unknown = undefined;
    try {
      const messages = await client.getSessionMessages(sessionId);
      const lastAssistantMsg = extractLastAssistantContent(messages);
      const parsed = tryParseJson(lastAssistantMsg);

      if (parsed !== undefined) {
        validatedOutput = this.validateOutput(parsed);
        logger.info('Output validation passed', this.name);
      } else if (this.requiresStructuredOutput) {
        // Agent didn't output JSON — trigger retry
        throw new Error('No JSON found in agent output');
      }
    } catch (validationError) {
      logger.warn(`Output validation failed: ${validationError instanceof Error ? validationError.message : validationError}`, this.name);

      // Continue the session asking for reformatted output, passing the error details
      validatedOutput = await this.retryValidation(
        client,
        sessionId,
        validationError instanceof Error ? validationError : undefined,
      );
    }

    // Guard: fail if structured output was required but not produced
    if (this.requiresStructuredOutput && validatedOutput === undefined) {
      logger.error('Structured output required but validation failed — marking as failed', this.name);
      return {
        success: false,
        summary: `${summary} (output validation failed)`,
        sessionIds: [sessionId],
        error: 'Agent did not produce valid structured output after retry',
        artifacts: {
          costUsd: session.costUsd,
          durationMs: session.durationMs,
          inputTokens: session.inputTokens,
          outputTokens: session.outputTokens,
        },
      };
    }

    return {
      success: true,
      summary,
      sessionIds: [sessionId],
      artifacts: {
        costUsd: session.costUsd,
        durationMs: session.durationMs,
        inputTokens: session.inputTokens,
        outputTokens: session.outputTokens,
        validatedOutput,
      },
    };
  }

  private async retryValidation(client: OrchestratorClient, sessionId: string, validationError?: Error): Promise<unknown> {
    const errorDetails = validationError
      ? `\n\nValidation error details:\n${validationError.message}`
      : '';
    const retryQuery = `Your previous output could not be parsed as valid structured JSON or failed schema validation.${errorDetails}\n\nPlease output ONLY a JSON object (no markdown fences, no extra text) matching the required schema. Include all required fields from your analysis.`;

    logger.info('Continuing session for output reformatting...', this.name);

    try {
      const { sessionId: continuedId } = await client.continueSession(sessionId, retryQuery);
      const retrySession = await client.waitForSessionComplete(continuedId);

      if (retrySession.status !== 'completed') {
        logger.warn('Retry session did not complete', this.name);
        return undefined;
      }

      const messages = await client.getSessionMessages(continuedId);
      const lastMsg = extractLastAssistantContent(messages);
      const parsed = tryParseJson(lastMsg);

      if (parsed !== undefined) {
        const validated = this.validateOutput(parsed);
        logger.info('Output validation passed on retry', this.name);
        return validated;
      }
    } catch (retryErr) {
      logger.warn(`Retry validation also failed: ${retryErr instanceof Error ? retryErr.message : retryErr}`, this.name);
    }

    return undefined;
  }
}

/**
 * Build a single mcp-atlassian MCP server with Confluence and/or Jira env vars.
 */
function buildAtlassianMcpServer(
  confluence?: ConfluenceConfig,
  jira?: JiraConfig,
): Record<string, MCPServer> {
  const env: Record<string, string> = {};

  if (confluence) {
    env.CONFLUENCE_URL = confluence.url;
    env.CONFLUENCE_USERNAME = confluence.username;
    env.CONFLUENCE_API_TOKEN = confluence.apiToken;
  }

  if (jira) {
    env.JIRA_URL = jira.url;
    env.JIRA_USERNAME = jira.username;
    env.JIRA_API_TOKEN = jira.apiToken;
  }

  return {
    atlassian: {
      command: 'uvx',
      args: ['mcp-atlassian'],
      env,
    },
  };
}

export function tryParseJson(text: string): unknown | undefined {
  // Try to find JSON in the text — handle markdown fences
  const fenceMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const jsonStr = fenceMatch ? fenceMatch[1] : text;

  // Try to parse the whole thing first
  try {
    return JSON.parse(jsonStr.trim());
  } catch {
    // Try to find a JSON object in the text
    const objectMatch = jsonStr.match(/\{[\s\S]*\}/);
    if (objectMatch) {
      try {
        return JSON.parse(objectMatch[0]);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

export function extractLastAssistantContent(messages: unknown[]): string {
  const candidates: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Record<string, unknown>;
    if (msg.role !== 'assistant') continue;
    const content: string =
      typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? (msg.content as unknown[])
              .map((c: unknown) => {
                if (typeof c === 'string') return c;
                const block = c as Record<string, unknown>;
                return typeof block?.text === 'string' ? block.text : '';
              })
              .join('')
          : '';
    if (!content) continue;
    candidates.push(content);
    if (candidates.length >= 10) break;
  }
  // Prefer the most recent message that contains parseable JSON
  for (const c of candidates) {
    if (tryParseJson(c) !== undefined) return c;
  }
  // Fallback: return the most recent assistant message
  return candidates[0] ?? '';
}
