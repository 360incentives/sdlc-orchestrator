import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const promptsDir = dirname(fileURLToPath(import.meta.url));

function loadPrompt(name: string): string {
  return readFileSync(join(promptsDir, `${name}.md`), 'utf-8');
}

export const SYSTEM_PROMPTS = {
  initiation: loadPrompt('initiation'),
  planning: loadPrompt('planning'),
  design: loadPrompt('design'),
  development: loadPrompt('development'),
  build: loadPrompt('build'),
  ciPipeline: loadPrompt('ci-pipeline'),
  test: loadPrompt('test'),
  deploy: loadPrompt('deploy'),
  tfcFix: loadPrompt('tfc-fix'),
  release: loadPrompt('release'),
  close: loadPrompt('close'),
  maintenance: loadPrompt('maintenance'),
} as const;
