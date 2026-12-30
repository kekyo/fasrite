// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { appendFileSync } from 'node:fs';
import type { Reporter } from 'vitest/node';

/** Append file results, including skipped files, to Vitest's GitHub Actions summary.
 * @param path Step summary file provided by GitHub Actions.
 * @returns A reporter that lists the slowest test files first.
 */
export const fileSummary = (path: string): Reporter => ({
  onTestRunEnd(modules) {
    const files = modules.map((file) => ({
      name: file.relativeModuleId
        .replace(/[\r\n`]/g, ' ')
        .replaceAll('|', '\\|'),
      state: file.state(),
      passed: [...file.children.allTests('passed')].length,
      failed: [...file.children.allTests('failed')].length,
      skipped: [...file.children.allTests('skipped')].length,
      duration: file.diagnostic().duration,
    }));
    files.sort(
      (a, b) => b.duration - a.duration || a.name.localeCompare(b.name)
    );

    const suite = process.env.SUITE;
    const lines = [
      '',
      suite ? `### Results by file (\`${suite}\`)` : '### Results by file',
      '',
      '| Test file | Status | Passed | Failed | Skipped | Total | Duration (ms) |',
      '|---|---|---:|---:|---:|---:|---:|',
    ];
    let passed = 0,
      failed = 0,
      skipped = 0;
    for (const file of files) {
      passed += file.passed;
      failed += file.failed;
      skipped += file.skipped;
      const total = file.passed + file.failed + file.skipped;
      lines.push(
        `| \`${file.name}\` | ${file.state} | ${file.passed} | ${file.failed} | ${file.skipped} | ${total} | ${Math.round(file.duration)} |`
      );
    }
    lines.push(
      `| **All files (${files.length})** | | **${passed}** | **${failed}** | **${skipped}** | **${passed + failed + skipped}** | |`,
      ''
    );
    appendFileSync(path, lines.join('\n'));
  },
});
