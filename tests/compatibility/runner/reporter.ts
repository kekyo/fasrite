import { writeFileSync } from 'node:fs';
import type { EventEmitter } from 'node:events';

type Case = { title: string; fullTitle(): string; duration?: number };
type Result = {
  title: string;
  fullTitle: string;
  duration?: number;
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
    const passes: Result[] = [],
      failures: Result[] = [],
      pending: Result[] = [];
    const add = (dest: Result[]) => (test: Case, error?: Error) => {
      dest.push({
        title: test.title,
        fullTitle: test.fullTitle(),
        duration: test.duration,
        err: { message: error?.message, stack: error?.stack },
      });
    };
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
        JSON.stringify({ stats, passes, failures, pending }, null, 2)
      );
    });
  }
}
export { Reporter as 'module.exports' };
