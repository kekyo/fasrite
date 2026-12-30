// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { createRequire } from 'node:module';
import { registered, unsupportedReason } from './registration.ts';

type Test = { fullTitle(): string };
type It = ((title: string, fn?: unknown) => Test) & { skip: It; only: It };
const globals = globalThis as typeof globalThis & { it: It };
const declare = globals.it;
const name = process.env.FASRITE_SUITE!;
const source = '/tests/' + name + '.test.ts:';
// Mocha's BDD interface has already installed it, it.skip and it.only. Capture
// the mapped call site at registration, including parameterized declarations.
// The original pending and exclusive helpers both delegate to the global it.
globals.it = Object.assign(
  (title: string, fn?: unknown) => {
    const frame = new Error().stack
      ?.split('\n')
      .find((s) => s.includes(source));
    const line = Number(frame?.split(source).pop()?.split(':')[0]);
    if (!line) throw Error('Unmapped official declaration: ' + title);
    const unsupported = unsupportedReason(name, line);
    const test = declare(title, unsupported ? undefined : fn);
    registered.set(test, { line, fullTitle: test.fullTitle(), unsupported });
    return test;
  },
  { skip: declare.skip, only: declare.only }
);
createRequire(new URL('../../../deps/azurite/package.json', import.meta.url))(
  './dist/tests/' + name + '.test.js'
);
