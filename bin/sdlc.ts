#!/usr/bin/env node
import { Command } from 'commander';
import readline from 'node:readline';
import { LAYER_NAMES } from '../src/types.js';
import type { LayerName } from '../src/types.js';
import { runPipeline } from '../src/orchestrator.js';
import { loadRunState, resetLayer } from '../src/state.js';
import { loadConfig } from '../src/config.js';
import { JiraClient } from '../src/jira-client.js';
import { getAllLayers } from '../src/layers/index.js';
import { validateTicketId } from '../src/security/validators.js';

const program = new Command();

program
  .name('sdlc')
  .description('SDLC lifecycle orchestrator using HumanLayer daemon agents')
  .version('0.1.0');

program
  .command('run')
  .description('Run the SDLC pipeline for a ticket')
  .requiredOption('--ticket <id>', 'Ticket ID (e.g., ENG-123)')
  .requiredOption('--working-dir <path>', 'Project working directory')
  .option('--from <layer>', 'Start from this layer', validateLayer)
  .option('--to <layer>', 'Stop after this layer', validateLayer)
  .option('--layer <layer>', 'Run a single layer only', validateLayer)
  .option('--config <path>', 'Path to sdlc.config.json')
  .option('--ticket-title <title>', 'Ticket title/summary')
  .option('--ticket-body <body>', 'Ticket description/body')
  .action(async (opts) => {
    // Validate ticket ID before processing
    if (!validateTicketId(opts.ticket)) {
      console.error(`Invalid ticket ID format: ${opts.ticket}`);
      console.error('Expected format: PROJECT-NUMBER (e.g., ENG-123, ID-9520)');
      process.exit(1);
    }

    await runPipeline({
      ticketId: opts.ticket,
      workingDir: opts.workingDir,
      fromLayer: opts.from,
      toLayer: opts.to,
      singleLayer: opts.layer,
      configPath: opts.config,
      ticketTitle: opts.ticketTitle,
      ticketBody: opts.ticketBody,
    });
  });

program
  .command('status')
  .description('Check the status of a pipeline run')
  .requiredOption('--ticket <id>', 'Ticket ID')
  .requiredOption('--working-dir <path>', 'Project working directory')
  .action((opts) => {
    // Validate ticket ID
    if (!validateTicketId(opts.ticket)) {
      console.error(`Invalid ticket ID format: ${opts.ticket}`);
      process.exit(1);
    }

    const state = loadRunState(opts.workingDir, opts.ticket);
    if (!state) {
      console.log(`No run found for ticket ${opts.ticket} in ${opts.workingDir}`);
      process.exit(1);
    }

    console.log(`\nPipeline: ${state.ticketId}`);
    console.log(`Working dir: ${state.workingDir}`);
    console.log(`Current layer: ${state.currentLayer}`);
    console.log(`Started: ${state.createdAt}`);
    console.log(`Updated: ${state.updatedAt}\n`);

    for (const name of LAYER_NAMES) {
      const ls = state.layers[name];
      const icon = {
        completed: '✓',
        failed: '✗',
        skipped: '○',
        denied: '⊘',
        pending: '·',
        running: '▶',
      }[ls.status];

      console.log(`  ${icon} ${name.padEnd(14)} ${ls.status}`);
      if (ls.result?.summary) {
        console.log(`    ${ls.result.summary}`);
      }
    }
    console.log('');
  });

program
  .command('resume')
  .description('Resume a pipeline from the last completed layer')
  .requiredOption('--ticket <id>', 'Ticket ID')
  .requiredOption('--working-dir <path>', 'Project working directory')
  .option('--config <path>', 'Path to sdlc.config.json')
  .option('--ticket-title <title>', 'Ticket title/summary')
  .option('--ticket-body <body>', 'Ticket description/body')
  .action(async (opts) => {
    // Validate ticket ID
    if (!validateTicketId(opts.ticket)) {
      console.error(`Invalid ticket ID format: ${opts.ticket}`);
      process.exit(1);
    }

    const state = loadRunState(opts.workingDir, opts.ticket);
    if (!state) {
      console.log(`No run found for ticket ${opts.ticket}`);
      process.exit(1);
    }

    // Find the first non-completed layer
    let resumeLayer: LayerName | undefined;
    for (const name of LAYER_NAMES) {
      if (state.layers[name].status !== 'completed' && state.layers[name].status !== 'skipped') {
        resumeLayer = name;
        break;
      }
    }

    if (!resumeLayer) {
      console.log('All layers are already completed.');
      process.exit(0);
    }

    console.log(`Resuming from: ${resumeLayer}`);
    await runPipeline({
      ticketId: opts.ticket,
      workingDir: opts.workingDir,
      fromLayer: resumeLayer,
      configPath: opts.config,
      ticketTitle: opts.ticketTitle,
      ticketBody: opts.ticketBody,
    });
  });

program
  .command('new')
  .description('Create a new Jira epic and run the full SDLC pipeline autonomously')
  .requiredOption('--working-dir <path>', 'Project working directory')
  .option('--project <key>', 'Jira project key', 'ID')
  .option('--parent <key>', 'Parent issue key (e.g., PED-1007)')
  .option('--config <path>', 'Path to sdlc.config.json')
  .action(async (opts) => {
    const config = loadConfig(opts.config);
    if (!config.jira) {
      console.error('Jira is not configured in sdlc.config.json');
      process.exit(1);
    }

    // Validate parent ticket ID if provided
    if (opts.parent && !validateTicketId(opts.parent)) {
      console.error(`Invalid parent ticket ID format: ${opts.parent}`);
      process.exit(1);
    }

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = (question: string): Promise<string> =>
      new Promise((resolve) => rl.question(question, resolve));
    const askMultiline = (prompt: string): Promise<string> =>
      new Promise((resolve) => {
        console.log(prompt);
        console.log('  (Enter a blank line to finish)\n');
        const lines: string[] = [];
        const onLine = (line: string) => {
          if (line === '') {
            rl.removeListener('line', onLine);
            resolve(lines.join('\n'));
          } else {
            lines.push(line);
          }
        };
        rl.on('line', onLine);
      });

    console.log('\n  New SDLC Pipeline\n');
    console.log('  Provide the details below. Agents will handle the rest.\n');

    const summary = await ask('  Problem summary (one line): ');
    if (!summary.trim()) {
      console.error('Summary is required.');
      rl.close();
      process.exit(1);
    }

    const problem = await askMultiline('\n  What problem are you trying to solve?');

    const details = await askMultiline('\n  Key technical details (accounts, services, technologies, environments):');

    const constraints = await askMultiline('\n  Constraints or requirements (optional):');

    rl.close();

    // Assemble structured description
    const sections: string[] = [];
    if (problem.trim()) sections.push(`## Problem\n${problem.trim()}`);
    if (details.trim()) sections.push(`## Technical Details\n${details.trim()}`);
    if (constraints.trim()) sections.push(`## Constraints & Requirements\n${constraints.trim()}`);
    const description = sections.join('\n\n');

    console.log(`\n  Creating epic in Jira project ${opts.project}...`);
    const jira = new JiraClient(config.jira);
    const epicKey = await jira.createIssue({
      project: opts.project,
      issuetype: 'Epic',
      summary: summary.trim(),
      description: description || undefined,
      parent: opts.parent,
    });

    console.log(`  Created: ${epicKey} — ${summary.trim()}`);
    console.log(`  URL: ${config.jira.url}/browse/${epicKey}\n`);
    console.log(`  Starting autonomous pipeline — agents validate against standards at each gate.\n`);
    console.log(`  You will be notified via Jira if human intervention is needed.\n`);

    await runPipeline({
      ticketId: epicKey,
      workingDir: opts.workingDir,
      ticketTitle: summary.trim(),
      ticketBody: description || undefined,
    });
  });

program
  .command('reset-layer')
  .description('Reset a layer back to pending so it can be re-run')
  .requiredOption('--ticket <id>', 'Ticket ID')
  .requiredOption('--working-dir <path>', 'Project working directory')
  .requiredOption('--layer <layer>', 'Layer to reset', validateLayer)
  .action((opts) => {
    if (!validateTicketId(opts.ticket)) {
      console.error(`Invalid ticket ID format: ${opts.ticket}`);
      process.exit(1);
    }

    const state = loadRunState(opts.workingDir, opts.ticket);
    if (!state) {
      console.error(`No run found for ticket ${opts.ticket} in ${opts.workingDir}`);
      process.exit(1);
    }

    const layer = opts.layer as LayerName;
    const prev = state.layers[layer].status;
    resetLayer(state, layer);
    console.log(`\n  Reset ${layer}: ${prev} → pending`);
    console.log(`\n  Run 'sdlc resume --ticket ${opts.ticket} --working-dir ${opts.workingDir}' to continue from this layer.\n`);
  });

program
  .command('layers')
  .description('List all SDLC layers and their steps')
  .action(() => {
    const layers = getAllLayers();
    console.log('\nSDLC Pipeline Layers:\n');
    layers.forEach((layer, i) => {
      console.log(`  ${i + 1}. ${layer.displayName} (${layer.name})`);
      layer.steps.forEach((step) => {
        console.log(`     - ${step.name}: ${step.description}`);
      });
      console.log('');
    });
  });

function validateLayer(value: string): LayerName {
  if (!LAYER_NAMES.includes(value as LayerName)) {
    console.error(`Invalid layer: ${value}`);
    console.error(`Valid layers: ${LAYER_NAMES.join(', ')}`);
    process.exit(1);
  }
  return value as LayerName;
}

program.parse();
