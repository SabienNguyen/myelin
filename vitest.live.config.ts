import { defineConfig } from 'vitest/config';

// The opt-in live tier of the harness evals (`npm run eval:live`): the same scenarios' shapes
// against the REAL Anthropic API. Kept out of vitest.config.ts on purpose — its include only
// matches *.test.ts, and these files are *.live.ts — so `npx vitest run`, and CI with it, never
// reaches the network or spends a token.
export default defineConfig({
  test: {
    include: ['tests/evals/live/**/*.live.ts'],
    // Still isolates settings.json and credentials.json into a temp dir, as every suite does.
    setupFiles: ['tests/setup/isolateConfig.ts'],
    testTimeout: 180_000,
    hookTimeout: 60_000,
    // One file at a time: the runs share nothing but a rate limit.
    fileParallelism: false,
  },
});
