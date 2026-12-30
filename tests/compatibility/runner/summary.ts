// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { testPath } from '../../paths.ts';
import { verifiedTarget } from './registration.ts';
import { readFile, writeFile } from 'node:fs/promises';

type Status = 'passed' | 'failed' | 'skipped' | 'unsupported' | 'excluded';
type Entry = {
  file: string;
  title?: string;
  status: Status;
  line?: number;
  reason?: string;
  port?: number;
  driver?: string;
  calls?: string[];
};
type Report = {
  target: string;
  platform: string;
  mode: string;
  service: string;
  fasriteRevision: string;
  azuriteRevision: string;
  passes: number;
  failed: number;
  skipped: number;
  unsupportedDeclarations: number;
  excludedDeclarations: number;
  registered: { file: string; line: number; fullTitle: string }[];
  results: Entry[];
};

// Preserve the distinction between an executed Mocha case and a static
// declaration. One declaration may generate many cases at run time.
const dependency = (entry: Entry) => {
  const { file, status } = entry;
  if (status === 'skipped') {
    if (file.endsWith('/apis/blob.test.ts'))
      return 'In-process Blob response stream unavailable in external connection mode';
    if (file.endsWith('/apis/container.test.ts') && entry.line === 731)
      return 'Upstream SDK case for uncommitted blocks is disabled. Flat listing is tested separately';
    if (file.endsWith('/apis/container.test.ts') && entry.line === 1845)
      return 'Upstream shared-key SDK signs the plus literally. SAS prefix decoding is tested separately';
    if (file.endsWith('/apis/pageblob.test.ts') && entry.line === 1977)
      return 'Premium Page Blob tiers require a premium account';
    if (file.endsWith('/table/auth/oauth.test.ts') && entry.line === 393)
      return 'Upstream SDK refuses plain HTTP. Direct HTTP rejection is tested separately';
    return 'Skipped by upstream test';
  }
  if (status !== 'unsupported' || !entry.line) return entry.reason ?? '';
  if (entry.reason && !entry.reason.startsWith('Requires a separate'))
    return entry.reason;
  if (file.includes('versioning.production.parity'))
    return 'Live Azure account with manual versioning changes';
  if (file.includes('upgradeRegression'))
    return 'Same-version restart requires file storage';
  if (/vsixLifecycle|vscStatusBarItem/.test(file))
    return 'Visual Studio Code extension';
  if (/^tests\/(exe|linuxbinary)\./.test(file))
    return 'Azurite binary, CLI, startup messages and process lifecycle';
  if (file.endsWith('/common/cliVersion.test.ts'))
    return entry.line === 29
      ? 'Invokes the Azurite package helper without a main module. The native CLI is tested separately'
      : 'Calls the JavaScript version helper with process exit disabled';
  if (file.endsWith('/common/serializer.test.ts'))
    return 'Inspects Node stream destruction, error listeners and a late construction error after disconnect';
  if (file.endsWith('/gcErrorHandler.unit.test.ts'))
    return 'Requires Azurite GC lifecycle events and an asynchronous JavaScript close callback';
  if (/eslintConfig|packageScripts|mochaTypes/.test(file))
    return 'Azurite package or JavaScript toolchain';
  if (/sqlBlob|BlobServerFactory\.unit/.test(file))
    return 'SQL metadata store and server factory';
  if (/lokidb|LokiAccountModelStore|memoryStore|fsStore/i.test(file))
    return 'Direct Azurite persistence API';
  if (/Environment|environment/.test(file))
    return 'Azurite configuration and environment parsing';
  if (/startupErrorRecovery|BlobServer\.test|accessLog/.test(file))
    return 'In-process server, startup or log stream';
  if (file.includes('Telemetry')) return 'Azurite telemetry client';
  return 'Direct JavaScript module calls without a native adapter';
};

const ported:
  | {
      revision: string;
      platform: string;
      results: {
        file: string;
        line: number;
        mode: string;
        source: string;
        title: string;
        status: string;
      }[];
    }
  | undefined = await readFile(testPath('ported-tests.json'), 'utf8')
  .then((text) => JSON.parse(text))
  .catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
const modes = process.env.MODE ? [process.env.MODE] : ['memory', 'file'];
const details = [
  [
    'mode',
    'service',
    'status',
    'unit',
    'source',
    'line',
    'title',
    'driver',
    'port',
    'native_operations',
    'reason',
    'ported_result',
    'ported_test',
    'platform',
    'fasrite_revision',
    'azurite_revision',
  ],
];
const stats = [
  [
    'mode',
    'service',
    'passed_cases',
    'failed_cases',
    'skipped_cases',
    'unsupported_declarations',
    'excluded_declarations',
  ],
];
let revision: string | undefined;
for (const mode of modes) {
  if (!['memory', 'file'].includes(mode)) throw new Error('Invalid mode');
  const report: Report = JSON.parse(
    await readFile('build/official-all-' + mode + '.json', 'utf8')
  );
  if (
    report.mode !== mode ||
    report.target !== 'fasrite' ||
    report.service !== 'all'
  )
    throw new Error('Expected an all-service fasrite report');
  const current = [
    report.platform,
    report.fasriteRevision,
    report.azuriteRevision,
  ].join('/');
  if (revision && revision !== current)
    throw new Error('Different target revisions or platforms');
  revision = current;
  const counts: Record<string, Record<Status, number>> = {};
  for (const entry of report.results) {
    const service =
      /^tests\/(blob|queue|table)\//.exec(entry.file)?.[1] ?? 'common';
    const declaration = ['unsupported', 'excluded'].includes(entry.status);
    if (
      entry.status === 'passed' &&
      (!entry.line ||
        !report.registered.some(
          (item) =>
            item.file === entry.file &&
            item.line === entry.line &&
            item.fullTitle === entry.title
        ))
    )
      throw Error('Unregistered official pass: ' + entry.title);
    const nativeSuite = entry.file
      .replace(/^tests\//, '')
      .replace(/\.test\.ts$/, '');
    if (
      entry.status === 'passed' &&
      (entry.driver === 'native-driver'
        ? !verifiedTarget(nativeSuite, entry.calls ?? [], entry.line ?? 0)
        : !entry.port ||
          !['fasrite', 'batch-driver'].includes(entry.driver ?? '') ||
          (nativeSuite === 'blob/lokidb' &&
            !verifiedTarget(nativeSuite, entry.calls ?? [], entry.line ?? 0)))
    )
      throw new Error('Missing execution target for ' + entry.title);
    if (declaration && !entry.line)
      throw new Error(
        'Suite did not start: ' + entry.file + ' ' + entry.reason
      );
    for (const key of [service, 'all']) {
      const row = (counts[key] ??= {
        passed: 0,
        failed: 0,
        skipped: 0,
        unsupported: 0,
        excluded: 0,
      });
      row[entry.status]++;
    }
    const counterpart =
      ported?.revision === report.fasriteRevision &&
      ported.platform === report.platform
        ? ported.results.find(
            (result) =>
              result.file === entry.file &&
              result.line === entry.line &&
              result.mode === mode
          )
        : undefined;
    details.push(
      [
        mode,
        service,
        entry.status,
        declaration ? 'declaration' : 'case',
        entry.file,
        entry.line,
        entry.title,
        entry.driver,
        entry.port,
        entry.calls?.join(','),
        dependency(entry),
        counterpart?.status,
        counterpart ? counterpart.source + ' ' + counterpart.title : '',
        report.platform,
        report.fasriteRevision,
        report.azuriteRevision,
      ].map((x) => String(x ?? '').replace(/[\r\n\t]+/g, ' '))
    );
  }
  const total = counts.all;
  if (
    total.passed !== report.passes ||
    total.failed !== report.failed ||
    total.skipped !== report.skipped ||
    total.unsupported !== report.unsupportedDeclarations ||
    total.excluded !== report.excludedDeclarations
  )
    throw new Error('Case counts disagree with the runner');
  for (const service of ['blob', 'queue', 'table', 'common', 'all']) {
    const t = counts[service];
    stats.push(
      [
        mode,
        service,
        t.passed,
        t.failed,
        t.skipped,
        t.unsupported,
        t.excluded,
      ].map(String)
    );
  }
}
const tsv = (records: string[][]) =>
  records.map((row) => row.join('\t') + '\n').join('');
console.log(revision);
console.log(tsv(stats));
const prefix = 'build/compatibility' + (process.env.MODE ? '-' + modes[0] : '');
await writeFile(prefix + '-summary.tsv', tsv(stats));
await writeFile(prefix + '-cases.tsv', tsv(details));
