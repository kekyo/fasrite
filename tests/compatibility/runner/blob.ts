import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startServer } from '../../server.ts';
import { connectionString } from '../adapter/account.ts';

const file = process.env.SUITE ?? 'blockblob';
if (!/^[a-z0-9.]+$/i.test(file)) throw new Error('Invalid Blob suite');
const mode = process.env.MODE ?? 'memory';
const path = await mkdtemp(resolve('build', 'compat-'));
const server = await startServer(
  ...(file.includes('versioning') ? ['--versioning'] : []),
  ...(mode === 'file' ? ['--location', path] : [])
);
try {
  const pattern =
    process.env.CASES ??
    'upload with string body|upload .PutBlob.|upload empty blob|upload should fail when metadata';
  const report = resolve('build', file + '-' + mode + '.json');
  const child = spawn(
    process.execPath,
    [
      '--import',
      resolve('tests/compatibility/adapter/factory.ts'),
      'node_modules/mocha/bin/mocha.js',
      '--exit',
      '--timeout',
      '30000',
      '--grep',
      pattern,
      '--reporter',
      'json',
      '--reporter-option',
      'output=' + report,
      'dist/tests/blob/apis/' + file + '.test.js',
    ],
    {
      cwd: 'deps/azurite',
      stdio: 'inherit',
      env: {
        ...process.env,
        AZURITE_RUN_VERSIONING_CONTRACT_TESTS: '1',
        FASRITE_TEST_PORT: String(server.port),
        FASRITE_TEST_SERVICE: 'blob',
        AZURITE_LIVE_TEST_CONNECTION_STRING: connectionString(server.port),
      },
    }
  );
  const [code] = await once(child, 'exit');
  const result = JSON.parse(await readFile(report, 'utf8'));
  console.log('fasrite', file, mode, result.stats);
  for (const failure of result.failures.slice(0, 5))
    console.error(failure.fullTitle, failure.err.message);
  if (code !== 0 || !result.stats.passes || result.stats.pending)
    process.exitCode = 1;
} finally {
  await server.stop();
  await rm(path, { recursive: true });
}
