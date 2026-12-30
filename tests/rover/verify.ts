// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { release } from 'node:os';

const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'));
assert.equal(process.platform, 'win32');
assert.equal(process.arch, 'x64');
assert.equal(process.version, manifest.node);
for (const file of manifest.files) {
  const bytes = readFileSync(file.name);
  assert.equal(bytes.length, file.size, file.name);
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    file.sha256,
    file.name
  );
}
console.log(
  'Windows',
  release(),
  process.arch,
  process.version,
  manifest.fasrite,
  manifest.azurite,
  manifest.files.length
);
