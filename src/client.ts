import { HLDClient } from '@humanlayer/hld-sdk';
import type { Session, Approval, CreateSessionRequest } from '@humanlayer/hld-sdk';
import type { DaemonConfig } from './types.js';
import { logger } from './logger.js';

export class OrchestratorClient {
  private hld: HLDClient;

  constructor(config: DaemonConfig) {
    this.hld = new HLDClient({
      baseUrl: config.baseUrl,
      port: config.port,
      onFetchError: (error, context) => {
        logger.error(`HLD API error: ${error.message} (${context.url})`);
      },
    });
  }

  async healthCheck(): Promise<boolean> {
    try {
      const health = await this.hld.health();
      return health.status === 'ok';
    } catch {
      return false;
    }
  }

  async launchAgent(request: CreateSessionRequest): Promise<{ sessionId: string; runId: string }> {
    const result = await this.hld.createSession(request);
    return { sessionId: result.sessionId, runId: result.runId };
  }

  async getSession(sessionId: string): Promise<Session> {
    return this.hld.getSession(sessionId);
  }

  async waitForSessionComplete(sessionId: string, pollIntervalMs = 3000, maxWaitMs?: number): Promise<Session> {
    const terminalStatuses = new Set(['completed', 'failed', 'interrupted', 'discarded']);
    const startTime = Date.now();

    while (true) {
      const session = await this.hld.getSession(sessionId);
      if (terminalStatuses.has(session.status)) {
        return session;
      }
      if (maxWaitMs !== undefined && Date.now() - startTime > maxWaitMs) {
        throw new Error(`Session ${sessionId} did not complete within ${Math.round(maxWaitMs / 60000)}min (status: ${session.status})`);
      }
      await sleep(pollIntervalMs);
    }
  }

  async waitForApproval(approvalId: string, pollIntervalMs = 2000): Promise<Approval> {
    while (true) {
      const approval = await this.hld.getApproval(approvalId);
      if (approval.status !== 'pending') {
        return approval;
      }
      await sleep(pollIntervalMs);
    }
  }

  async continueSession(sessionId: string, query: string): Promise<{ sessionId: string; runId: string }> {
    return this.hld.continueSession(sessionId, query);
  }

  async getSessionMessages(sessionId: string): Promise<any[]> {
    return this.hld.getSessionMessages(sessionId);
  }

  async listApprovals(sessionId?: string): Promise<Approval[]> {
    return this.hld.listApprovals(sessionId);
  }

  async subscribeToSessionEvents(
    sessionId: string,
    onStatusChange: (status: string) => void,
    onApproval: (approvalId: string) => void
  ): Promise<() => void> {
    return this.hld.subscribeToEvents(
      {
        sessionId,
        eventTypes: ['session_status_changed', 'new_approval', 'approval_resolved'],
      },
      {
        onMessage: (event) => {
          if (event.type === 'session_status_changed') {
            onStatusChange(event.data?.newStatus ?? event.data?.new_status ?? 'unknown');
          } else if (event.type === 'new_approval') {
            onApproval(event.data?.approvalId ?? event.data?.approval_id ?? '');
          }
        },
        onError: (error) => {
          logger.error(`SSE error: ${error.message}`);
        },
      }
    );
  }

  disconnect() {
    this.hld.disconnect();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
