import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'node',
    include: ['test/**/*.test.{ts,tsx}'],
    // The storefront UI suite renders real components in jsdom. On a loaded
    // machine a render can take more than the 5s default, so the timeout
    // reflects the work instead of failing on scheduler contention.
    testTimeout: 20_000,
    hookTimeout: 20_000,
    // Keep the workers bounded: the suite is CPU bound and a free-for-all
    // only trades timeouts for noise.
    maxWorkers: 2,
  },
});
