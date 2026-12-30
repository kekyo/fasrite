import { writeFileSync } from 'node:fs';
import type { EventEmitter } from 'node:events';

type Case = { title: string; fullTitle(): string; duration?: number };
type Result = {
  title: string;
  fullTitle: string;
  duration?: number;
  port?: number;
  driver?: string;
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
        const status = error?.statusCode ?? error?.response?.status;
        const code =
          error?.response?.headers?.['x-ms-error-code'] ?? error?.code;
        const summary = [status, code, error?.message]
          .filter(Boolean)
          .join(' ');
        dest.push({
          title: test.title,
          fullTitle: test.fullTitle(),
          duration: test.duration,
          port: Number(process.env.FASRITE_ACTIVE_PORT) || undefined,
          driver: process.env.FASRITE_ACTIVE_DRIVER,
          err: { message: summary || undefined, stack: error?.stack },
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
