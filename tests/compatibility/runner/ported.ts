// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { testPath } from '../../paths.ts';
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

const report: {
  testResults: {
    name: string;
    assertionResults: { title: string; status: string }[];
  }[];
} = JSON.parse(await readFile(testPath('native-tests.json'), 'utf8'));
const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim();
const results = [];
type Mapping = [string, number, string, string, string, ('memory' | 'file')?];
const mappings: Mapping[] = [
  [
    'common/LokiAccountModelStore',
    173,
    'reject persisted account names',
    'combined',
    'duplicate persisted account names are rejected case-insensitively',
  ],
  [
    'common/cliVersion',
    29,
    'prints the package version',
    'compatibility',
    'CLI version flags report the native program and exit',
  ],
  ...(['memory', 'file'] as const).flatMap((mode): Mapping[] => [
    [
      'blob/apis/container',
      731,
      'only show uncommitted blobs',
      'compatibility',
      mode +
        ' lists staged and committed blocks through the SDK and signed REST requests',
      mode,
    ],
    [
      'blob/apis/container',
      1845,
      "'+' in query",
      'compatibility',
      mode +
        ' distinguishes encoded plus and space in Shared Key list prefixes',
      mode,
    ],
    [
      'blob/apis/pageblob',
      1977,
      'setAccessTier for Page blob',
      'compatibility',
      mode + ' refuses premium page tiers on the standard account',
      mode,
    ],
    [
      'table/auth/oauth',
      393,
      'Should not work with HTTP',
      'compatibility',
      mode +
        ' separates SDK transport refusal from Table HTTP bearer rejection',
      mode,
    ],
  ]),
  ...([472, 514] as const).map(
    (line): [string, number, string, string, string] => {
      const phase = line === 472 ? 'during' : 'before';
      return [
        'blob/apis/blob',
        line,
        'disconnects ' + phase + ' ',
        'transfer',
        'drains file reads on disconnect ' + phase + ' download',
      ];
    }
  ),
  [
    'blob/startupErrorRecovery',
    128,
    'GC startup errors',
    'durability',
    'blob refuses corrupt metadata and reopens the restored journal',
  ],
  [
    'queue/startupErrorRecovery',
    89,
    'GC startup errors',
    'durability',
    'queue refuses corrupt metadata and reopens the restored journal',
  ],
  [
    'common/LokiAccountModelStore',
    402,
    'multiple accounts with different configurations',
    'combined',
    'account versioning settings survive restart independently',
  ],
];
for (const [suite, line, fragment, native, title, mode = 'file'] of mappings) {
  const upstream = 'tests/' + suite + '.test.ts';
  const declaration = (
    await readFile('deps/azurite/' + upstream, 'utf8')
  ).split('\n')[line - 1];
  if (!declaration?.includes(fragment))
    throw Error('Mismatched ported case at ' + upstream + ' line ' + line);
  const file = 'tests/native/' + native + '.test.ts';
  const actual = report.testResults
    .find((test) => test.name.endsWith('/' + file))
    ?.assertionResults.find((test) => test.title === title);
  if (!actual) throw Error('No ported test result: ' + title);
  results.push({
    file: upstream,
    line,
    mode,
    source: file,
    title,
    status: actual.status,
  });
}
await writeFile(
  testPath('ported-tests.json'),
  JSON.stringify({ revision, platform: process.platform, results }, null, 2)
);
