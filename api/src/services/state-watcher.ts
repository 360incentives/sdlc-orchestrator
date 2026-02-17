import { watch, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Response } from 'express';
import type { Logger } from 'winston';
import type { RunState } from '../../../src/types.js';

interface SSEClient {
  ticketId: string;
  res: Response;
}

export class StateWatcher {
  private clients: SSEClient[] = [];
  private watchers = new Map<string, ReturnType<typeof watch>>();
  private lastStates = new Map<string, string>();
  private logger: Logger;

  constructor(logger: Logger) {
    this.logger = logger;
  }

  addClient(ticketId: string, workingDir: string, res: Response): void {
    // Set up SSE headers
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    const client: SSEClient = { ticketId, res };
    this.clients.push(client);

    // Send initial state
    const statePath = resolve(workingDir, '.sdlc-orchestrator', `${ticketId}.json`);
    if (existsSync(statePath)) {
      const stateJson = readFileSync(statePath, 'utf-8');
      this.sendEvent(res, 'state', stateJson);
      this.lastStates.set(ticketId, stateJson);
    }

    // Start watching if not already watching this directory
    const stateDir = resolve(workingDir, '.sdlc-orchestrator');
    if (!this.watchers.has(stateDir) && existsSync(stateDir)) {
      this.startWatching(stateDir);
    }

    // Clean up on disconnect
    res.on('close', () => {
      this.clients = this.clients.filter(c => c !== client);
      this.logger.info(`SSE client disconnected for ${ticketId}`);
    });

    this.logger.info(`SSE client connected for ${ticketId}`);
  }

  private startWatching(stateDir: string): void {
    const watcher = watch(stateDir, (eventType, filename) => {
      if (!filename?.endsWith('.json')) return;

      const ticketId = filename.replace('.json', '');
      const filePath = resolve(stateDir, filename);

      if (!existsSync(filePath)) return;

      try {
        const stateJson = readFileSync(filePath, 'utf-8');
        const lastJson = this.lastStates.get(ticketId);

        // Only push if the state actually changed
        if (stateJson !== lastJson) {
          this.lastStates.set(ticketId, stateJson);
          this.broadcastToTicket(ticketId, stateJson);
        }
      } catch {
        // File might be mid-write; ignore
      }
    });

    this.watchers.set(stateDir, watcher);
    this.logger.info(`Watching state directory: ${stateDir}`);
  }

  private broadcastToTicket(ticketId: string, stateJson: string): void {
    const targetClients = this.clients.filter(c => c.ticketId === ticketId);
    for (const client of targetClients) {
      this.sendEvent(client.res, 'state', stateJson);
    }
  }

  private sendEvent(res: Response, event: string, data: string): void {
    res.write(`event: ${event}\ndata: ${data}\n\n`);
  }

  shutdown(): void {
    for (const watcher of this.watchers.values()) {
      watcher.close();
    }
    this.watchers.clear();
  }
}
