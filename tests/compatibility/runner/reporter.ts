// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { registered, verifiedTarget } from './registration.ts';
import { takeCalls } from '../adapter/native.ts';
import { writeFileSync } from 'node:fs';
import type { EventEmitter } from 'node:events';

type Case = { title: string; fullTitle(): string; duration?: number };
type Result = {
  title: string;
  fullTitle: string;
  duration?: number;
  line?: number;
  port?: number;
  driver?: string;
  calls?: string[];
  err: { message?: string; stack?: string };
};

/** Write only serializable test details. Some SDK errors retain sockets and request objects. */
class Reporter {
  /** Register the Mocha case and hook events.
   * @param runner Current suite runner.
   * @param options Reporter destination.
   */
  constructor(
    runner: EventEmitter,
    options: { reporterOption: { output: string } }
  ) {
    const cases = [...registered.values()];
    writeFileSync(
      options.reporterOption.output,
      JSON.stringify({ registered: cases }, null, 2)
    );
    const passes: Result[] = [],
      failures: Result[] = [],
      pending: Result[] = [];
    const add =
      (dest: Result[]) =>
      (
        test: Case,
        error?: Error & {
          statusCode?: number;
          code?: string;
          response?: { status?: number; headers?: Record<string, string> };
        }
      ) => {
        const source = registered.get(test);
        if (source?.unsupported && dest === pending) return;
        const calls = takeCalls();
        let target = dest;
        if (
          dest === passes &&
          process.env.FASRITE_NATIVE_SUITE &&
          !verifiedTarget(
            process.env.FASRITE_NATIVE_SUITE,
            calls,
            source?.line ?? 0
          )
        ) {
          target = failures;
          error = Error('Missing native operation');
        }
        const status = error?.statusCode ?? error?.response?.status;
        const code =
          error?.response?.headers?.['x-ms-error-code'] ?? error?.code;
        const summary = [status, code, error?.message]
          .filter(Boolean)
          .join(' ');
        target.push({
          line: source?.line,
          title: test.title,
          fullTitle: test.fullTitle(),
          duration: test.duration,
          calls: calls.length ? calls : undefined,
          port: Number(process.env.FASRITE_ACTIVE_PORT) || undefined,
          driver: process.env.FASRITE_ACTIVE_DRIVER,
          err: { message: summary || undefined, stack: error?.stack },
        });
      };
    runner.on('test', takeCalls);
    runner.on('pass', add(passes));
    runner.on('fail', add(failures));
    runner.on('pending', add(pending));
    runner.once('end', () => {
      const stats = {
        passes: passes.length,
        failures: failures.length,
        pending: pending.length,
      };
      writeFileSync(
        options.reporterOption.output,
        JSON.stringify(
          { registered: cases, stats, passes, failures, pending },
          null,
          2
        )
      );
    });
  }
}
export { Reporter as 'module.exports' };
