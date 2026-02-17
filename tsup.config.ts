import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['bin/sdlc.ts'],
  format: ['esm'],
  target: 'node20',
  outDir: 'dist',
  clean: true,
  platform: 'node',
  sourcemap: true,
});
