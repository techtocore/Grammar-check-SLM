import { defineConfig } from 'vitest/config';

const domTests = ['src/{content,options,popup}/**/*.test.ts'];

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['src/**/*.test.ts'], exclude: domTests } },
      { test: { name: 'dom', include: domTests, environment: 'jsdom' } },
    ],
  },
});
