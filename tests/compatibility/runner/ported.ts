import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

const report: {
  testResults: {
    name: string;
    assertionResults: { title: string; status: string }[];
  }[];
} = JSON.parse(await readFile('build/native-tests.json', 'utf8'));
const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim();
const results = [];
const upstream = 'tests/blob/apis/blob.test.ts';
const declarations = (await readFile('deps/azurite/' + upstream, 'utf8')).split(
  '\n'
);
for (const [line, phase] of [
  [472, 'during'],
  [514, 'before'],
] as const) {
  if (!declarations[line - 1]?.includes('disconnects ' + phase + ' '))
    throw Error('Mismatched disconnect case: ' + phase + ' at line ' + line);
  const file = 'tests/native/transfer.test.ts';
  const title = 'drains file reads on disconnect ' + phase + ' download';
  const actual = report.testResults
    .find((test) => test.name.endsWith('/' + file))
    ?.assertionResults.find((test) => test.title === title);
  if (!actual) throw Error('No ported test result: ' + title);
  results.push({
    file: upstream,
    line,
    mode: 'file',
    source: file,
    title,
    status: actual.status,
  });
}
await writeFile(
  'build/ported-tests.json',
  JSON.stringify({ revision, platform: process.platform, results }, null, 2)
);
