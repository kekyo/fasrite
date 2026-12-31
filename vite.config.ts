// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { configDefaults, defineConfig } from 'vitest/config';
import prettierMax from 'prettier-max';
import { fileSummary } from './tests/ci-summary.ts';

const report = process.env.FASRITE_TEST_REPORT;
const summary = process.env.GITHUB_STEP_SUMMARY;

export default defineConfig({
  plugins: [prettierMax()],
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 15000,
    reporters: [
      ...configDefaults.reporters,
      ...(report ? ['json'] : []),
      ...(summary ? [fileSummary(summary)] : []),
    ],
    outputFile: report ? { json: report } : undefined,
  },
});
