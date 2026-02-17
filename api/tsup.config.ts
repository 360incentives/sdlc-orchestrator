import { defineConfig } from 'tsup';
import { cpSync } from 'node:fs';
import { resolve } from 'node:path';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  target: 'node20',
  outDir: 'dist',
  clean: true,
  // Bundle all local source code (../../../src/*) and pure-JS dependencies
  // like @humanlayer/hld-sdk, zod, commander, eventsource into the output.
  // Only keep express/cors/winston external (they use dynamic requires that
  // break when bundled).
  noExternal: [/^(?!express|cors|winston)/],
  // Ensure Node.js builtins are not bundled
  platform: 'node',
  // Generate sourcemap for debugging in production
  sourcemap: true,
  // Copy prompt .md files to dist/ so system-prompts.ts can find them
  // (it uses import.meta.url to resolve paths relative to the bundle)
  onSuccess: async () => {
    cpSync(
      resolve(import.meta.dirname, '..', 'src', 'prompts'),
      resolve(import.meta.dirname, 'dist'),
      { recursive: true, filter: (src) => src.endsWith('.md') || !src.includes('.') },
    );
    console.log('Copied prompt .md files to dist/');
  },
});
