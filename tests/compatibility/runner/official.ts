// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { testPath } from '../../paths.ts';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  mkdtemp,
  rm,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { resolve } from 'node:path';
import { unsupportedReason, type Registration } from './registration.ts';
import { startConfiguredServerAt } from '../../server.ts';
import {
  account,
  key as accountKey,
  connectionString,
} from '../adapter/account.ts';

const mode = process.env.MODE ?? 'memory';
if (!['memory', 'file'].includes(mode)) throw new Error('Invalid mode');
const inventory: {
  path: string;
  declarations: { line: number; title: string; exclusion?: string }[];
}[] = JSON.parse(await readFile('build/official-inventory.json', 'utf8'));
const service = process.env.SERVICE ?? 'blob';
const selection =
  process.env.SUITE ??
  (service === 'blob'
    ? 'blockblob'
    : service === 'queue'
      ? 'messages'
      : 'table');
const all = selection === 'all';
if (all && process.env.CASES)
  throw Error('Select a single suite to filter cases');
const extra = new Set([
  'blob/authentication',
  'blob/blobCorsRequest',
  'blob/blobKeepAliveTimeout',
  'blob/blockblob.highlevel',
  'blob/https',
  'blob/oauth',
  'blob/pagewithdelimiter',
  'blob/sas',
  'blob/specialnaming',
  'queue/https',
  'queue/oauth',
  'queue/queueAuthentication',
  'queue/queueCorsRequest',
  'queue/queueKeepAliveTimeout',
  'queue/queueSas',
  'queue/queueSpecialnaming',
  'table/auth/oauth',
  'table/auth/sas',
  'table/auth/tableCorsRequest',
  'table/KeepAlive/tableKeepAliveTimeout',
]);
const results: object[] = [];
const registered: object[] = [];
let executed = 0,
  passes = 0,
  failed = 0,
  skipped = 0,
  unsupported = 0,
  excluded = 0;
for (const suite of inventory) {
  const name = suite.path.replace(/^tests\//, '').replace(/\.test\.[jt]s$/, '');
  const [kind, , file] = name.split('/');
  if (service !== 'all' && kind !== service) continue;
  if (!all && selection !== file && selection !== name) continue;
  const native =
    [
      'common/EnvironmentFunctions',
      'common/generatedSerializer',
      'common/LokiAccountModelStore',
      'blob/BlobServer',
      'blob/accessLog',
      'linuxbinary',
      ...(existsSync('build/windows/fasrite.exe') && existsSync('/usr/bin/wine')
        ? ['exe']
        : []),
      'common/environment',
      'blob/blobEnvironment',
      'queue/queueEnvironment',
      'table/tableEnvironment',
      'blob/handlers/AppendBlobHandler',
      'blob/handlers/PageBlobRangesManager',
      'blob/unit/blobSASSignatureValues.unit',
      'blob/unit/BlobTokenAuthenticator.unit',
      'queue/unit/QueueTokenAuthenticator.unit',
      'table/unit/TableTokenAuthenticator.unit',
      'blob/unit/query.parser.unit',
      'table/unit/query.interpreter.unit',
      'table/unit/query.lexer.unit',
      'table/unit/query.parser.unit',
      'queue/unit/error.middleware',
      'blob/conditions',
      'blob/utils',
      'blob/memoryStore.unit',
      'blob/fsStore',
      'table/unit/serialization.unit',
      'table/unit/deserialization.unit',
    ].includes(name) && process.env.FASRITE_WINE !== '1';
  const stateful = ['blob/versioning.lokidb', 'blob/lokidb'].includes(name)
    ? 'versions'
    : ['blob/startupErrorRecovery', 'queue/startupErrorRecovery'].includes(name)
      ? 'restart'
      : undefined;
  const restart = name === 'blob/upgradeRegression' && mode === 'file';
  const legacyTable =
    kind === 'table' && suite.declarations.some((x) => x.exclusion);
  if (restart || legacyTable)
    for (const d of suite.declarations.filter((x) => x.exclusion)) {
      excluded++;
      results.push({
        file: suite.path,
        ...d,
        status: 'excluded',
        reason: d.exclusion,
      });
    }
  if (
    !restart &&
    !stateful &&
    !native &&
    !(name.includes('/apis/') && !name.includes('production.parity')) &&
    !extra.has(name)
  ) {
    for (const d of suite.declarations) {
      if (d.exclusion) excluded++;
      else unsupported++;
      results.push({
        file: suite.path,
        ...d,
        status: d.exclusion ? 'excluded' : 'unsupported',
        reason:
          d.exclusion ??
          'Requires a separate fixture, internal API or product integration',
      });
    }
    continue;
  }
  const path = await mkdtemp(resolve('build', 'compat-'));
  const tls =
    /\/(https|oauth)$/.test(name) ||
    /table\/(auth\/tableCorsRequest|apis\/table\.(batch|entity\.(apostrophe\.data|azure|issues|query)))/.test(
      name
    );
  const cert = path + '/tests/server.cert',
    key = path + '/tests/server.key';
  const report = resolve(
    'build',
    name.replaceAll('/', '-') + '-' + mode + '.json'
  );
  const versionConfig =
    name === 'blob/apis/versioning.azurite.parity'
      ? path + '/accounts.json'
      : undefined;
  if (versionConfig)
    await writeFile(
      versionConfig,
      JSON.stringify({ isBlobVersioningEnabled: true })
    );
  const flags = [
    ...(kind === 'blob' ? [] : ['--service', kind]),
    ...(versionConfig
      ? ['--accountConfigFilePath', versionConfig]
      : name.includes('versioning')
        ? ['--versioning']
        : []),
    ...(tls ? ['--cert', cert, '--key', key] : []),
    ...(name.endsWith('/oauth') ? ['--oauth', 'basic'] : []),
    ...(mode === 'file' ? ['--location', path] : []),
  ];
  let server, plain;
  try {
    await rm(report, { force: true });
    if (tls) await mkdir(path + '/tests');
    if (name === 'table/apis/table.entity.query') {
      const fixture = '/tests/table/database/__db_table_guid_bin__.json';
      await mkdir(path + '/tests/table/database', { recursive: true });
      await copyFile('deps/azurite' + fixture, path + fixture);
    }
    if (tls)
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-noenc',
          '-keyout',
          key,
          '-out',
          cert,
          '-days',
          '1',
          '-subj',
          '/CN=localhost',
          '-addext',
          'subjectAltName=IP:127.0.0.1,DNS:localhost',
        ],
        { stdio: 'ignore' }
      );
    // Account definitions from the pinned SAS and versioning fixtures.
    const accounts =
      name === 'blob/sas'
        ? account +
          ':' +
          accountKey +
          ':testing_key;devstoreaccount2:MTAwCjE2NQoyMjUKMTAzCjIxOAoyNDEKNDAKNzgKMTkxCjE3OAoyMTQKMTY5CjIxMwo2MQoyNTIKMTQxCg=='
        : name === 'blob/apis/blockblob.versioning'
          ? account + ':' + accountKey + ';devstoreaccount2:' + accountKey
          : undefined;
    if (!restart && !native && !stateful)
      server = await startConfiguredServerAt(
        kind === 'queue' ? 11001 : kind === 'table' ? 11002 : 0,
        accounts,
        ...flags
      );
    if (!stateful && name.includes('versioning') && !versionConfig)
      plain = await startConfiguredServerAt(
        0,
        accounts,
        ...(mode === 'file' ? ['--location', path + '/plain'] : [])
      );
    const pattern = restart
      ? 'should handle startup with multiple existing accounts and containers'
      : (process.env.CASES ??
        (all || process.env.SUITE || kind !== 'blob'
          ? '.'
          : 'upload with string body|upload .PutBlob.|upload empty blob|upload should fail when metadata'));
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: path,
      NO_PROXY: '*',
      AZURITE_RUN_VERSIONING_CONTRACT_TESTS: '1',
      FASRITE_SUITE: name,
      // The Windows executable is independent of the Linux allocator.
      FASRITE_BUILD_DIR:
        name === 'exe' ? undefined : process.env.FASRITE_BUILD_DIR,
      ASAN_OPTIONS: process.env.ASAN_OPTIONS,
      UBSAN_OPTIONS: process.env.UBSAN_OPTIONS,
      FASRITE_NATIVE_DRIVER: native ? testPath('native-driver') : undefined,
      FASRITE_NATIVE_SUITE: native || name === 'blob/lokidb' ? name : undefined,
      FASRITE_TEST_PORT: String(server?.port ?? 0),
      FASRITE_UNVERSIONED_PORT: plain ? String(plain.port) : undefined,
      FASRITE_TEST_SERVICE: kind,
      FASRITE_BATCH_DRIVER:
        name === 'blob/apis/blockblob.versioning' &&
        process.env.FASRITE_WINE !== '1'
          ? testPath('batch-driver')
          : undefined,
      FASRITE_MODE: mode,
      FASRITE_VERSION_CONFIG: versionConfig,
      FASRITE_CONTRACT:
        name === 'blob/apis/blob.versioning.contract' ? '1' : undefined,
      FASRITE_WINE: process.env.FASRITE_WINE,
      WINEPREFIX: process.env.WINEPREFIX ?? resolve('build/wine'),
      WINEARCH: process.env.WINEARCH,
      WINEDEBUG: process.env.WINEDEBUG,
    };
    if (mode === 'memory') env.AZURITE_TEST_INMEMORYPERSISTENCE = 'true';
    if (tls) env.NODE_EXTRA_CA_CERTS = cert;
    if (server && kind === 'blob' && !tls && !env.FASRITE_CONTRACT)
      env.AZURITE_LIVE_TEST_CONNECTION_STRING = connectionString(server.port);
    const child = spawn(
      process.execPath,
      [
        '--enable-source-maps',
        '--import',
        resolve(
          'tests/compatibility/adapter/' +
            (stateful ??
              (native ? 'native' : restart ? 'restart' : 'factory')) +
            '.ts'
        ),
        resolve('deps/azurite/node_modules/mocha/bin/mocha.js'),
        '--exit',
        '--timeout',
        // Pagination fixtures commit 5,002 separate writes before the first query.
        String(
          process.env.CASE_TIMEOUT_MS ?? (mode === 'file' ? 180000 : 30000)
        ),
        '--grep',
        legacyTable
          ? '^(?!.*(?:both old and new guids|legacy out-of-range Edm\\.Int64))(?=.*(?:' +
            pattern +
            '))'
          : pattern,
        '--reporter',
        resolve('tests/compatibility/runner/reporter.ts'),
        '--reporter-option',
        'output=' + report,
        resolve('tests/compatibility/runner/suite.ts'),
      ],
      {
        cwd: path,
        stdio: 'inherit',
        env,
        timeout: Number(
          process.env.SUITE_TIMEOUT_MS ?? (mode === 'file' ? 360000 : 180000)
        ),
      }
    );
    const [code, signal] = await once(child, 'exit');
    if (signal) throw new Error('Test process stopped by ' + signal);
    const result = JSON.parse(await readFile(report, 'utf8'));
    const cases: Registration[] = result.registered;
    for (const item of cases) registered.push({ file: suite.path, ...item });
    for (const declaration of suite.declarations) {
      if (declaration.exclusion) continue;
      const reason =
        unsupportedReason(name, declaration.line, mode) ??
        (!cases.some((item) => item.line === declaration.line)
          ? 'Not registered in this mode by the upstream fixture'
          : undefined);
      if (reason) {
        ++unsupported;
        results.push({
          file: suite.path,
          ...declaration,
          status: 'unsupported',
          reason,
        });
      }
    }
    const stats = result.stats;
    if (all && !process.env.CASES) {
      const observed = [
        ...result.passes,
        ...result.failures,
        ...result.pending,
      ];
      for (const item of cases) {
        if (
          item.unsupported ||
          suite.declarations.some((d) => d.exclusion && d.line === item.line)
        )
          continue;
        const index = observed.findIndex(
          (x) => x.line === item.line && x.fullTitle === item.fullTitle
        );
        if (index < 0)
          throw Error('Registered case has no result: ' + item.fullTitle);
        observed.splice(index, 1);
      }
    }
    console.log(
      'fasrite',
      name,
      mode,
      stats.passes,
      'pass',
      stats.failures,
      'failed',
      stats.pending,
      'pending'
    );
    for (const failure of result.failures.slice(0, 3))
      console.error(failure.fullTitle, failure.err.message?.slice(0, 150));
    if (code !== 0 || !stats.passes || stats.pending) process.exitCode = 1;
    executed++;
    passes += stats.passes;
    failed += stats.failures;
    skipped += stats.pending;
    for (const [field, status] of [
      ['passes', 'passed'],
      ['failures', 'failed'],
      ['pending', 'skipped'],
    ])
      for (const item of result[field])
        results.push({
          file: suite.path,
          title: item.fullTitle,
          line: item.line,
          status,
          reason: item.err.message,
          calls: item.calls,
          port: item.port ?? server?.port,
          driver: native ? 'native-driver' : (item.driver ?? 'fasrite'),
        });
  } catch (error) {
    console.error(name, error);
    process.exitCode = 1;
    unsupported += suite.declarations.length;
    results.push({
      file: suite.path,
      status: 'unsupported',
      reason: String(error),
    });
  } finally {
    if (plain) await plain.stop();
    if (server) await server.stop();
    await rm(path, { recursive: true, force: true });
  }
}
const summary = {
  target: 'fasrite',
  fasriteRevision: execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim(),
  azuriteRevision: execFileSync(
    'git',
    ['-C', 'deps/azurite', 'rev-parse', 'HEAD'],
    { encoding: 'utf8' }
  ).trim(),
  platform:
    process.env.FASRITE_WINE === '1' ? 'windows-wine' : process.platform,
  mode,
  service,
  executed,
  passes,
  failed,
  skipped,
  unsupportedDeclarations: unsupported,
  excludedDeclarations: excluded,
};
console.log(summary);
if (!executed || unsupported) process.exitCode = 1;
if (all)
  await writeFile(
    'build/official-' + service + '-' + mode + '.json',
    JSON.stringify({ ...summary, registered, results }, null, 2)
  );
