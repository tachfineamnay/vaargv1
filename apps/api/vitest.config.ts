import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 15000,
    // The API suite spawns the compiled module graph; bounding the workers
    // keeps those spawns from competing with each other.
    maxWorkers: 2,
  },
});
