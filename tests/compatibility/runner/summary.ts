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
  results: Entry[];
};

// Preserve the distinction between an executed Mocha case and a static
// declaration. One declaration may generate many cases at run time.
const dependency = (entry: Entry) => {
  const { file, status } = entry;
  if (status === 'skipped')
    return file.endsWith('/apis/blob.test.ts')
      ? 'In-process Blob response stream unavailable in external connection mode'
      : 'Skipped by upstream test';
  if (status !== 'unsupported' || !entry.line) return entry.reason ?? '';
  if (file.includes('versioning.production.parity'))
    return 'Live Azure account with manual versioning changes';
  if (file.includes('upgradeRegression'))
    return 'Same-version restart requires file storage';
  if (/vsixLifecycle|vscStatusBarItem/.test(file))
    return 'Visual Studio Code extension';
  if (/^tests\/(exe|linuxbinary)\./.test(file))
    return 'Azurite binary, CLI, startup messages and process lifecycle';
  if (/eslintConfig|packageScripts|mochaTypes|cliVersion/.test(file))
    return 'Azurite package, CLI or JavaScript toolchain';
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
      (entry.driver === 'native-driver' ? !entry.calls?.length : !entry.port)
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
