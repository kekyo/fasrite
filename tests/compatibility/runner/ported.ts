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
for (const [line, phase] of [
  [472, 'before'],
  [514, 'during'],
] as const) {
  const file = 'tests/native/transfer.test.ts';
  const title = 'drains file reads on disconnect ' + phase + ' download';
  const actual = report.testResults
    .find((test) => test.name.endsWith('/' + file))
    ?.assertionResults.find((test) => test.title === title);
  if (!actual) throw Error('No ported test result: ' + title);
  results.push({
    file: 'tests/blob/apis/blob.test.ts',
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
