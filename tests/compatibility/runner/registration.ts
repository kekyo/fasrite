/** Source of one case registered before Mocha starts executing hooks. */
export type Registration = {
  line: number;
  fullTitle: string;
  unsupported?: string;
};

/** Keep generated cases separate even if their titles are identical. */
export const registered = new Map<object, Registration>();

/** Require a trace from the operation under test, including synchronous adapters.
 * @param suite Selected source file.
 * @param calls Completed C++ operations during this case.
 * @param line Source declaration line in the pinned revision.
 * @returns Whether execution reached the intended implementation.
 */
export const verifiedTarget = (
  suite: string,
  calls: string[],
  line: number
) => {
  if (!line || !calls.length) return false;
  if (suite === 'blob/utils')
    return calls.includes(
      line < 73
        ? 'metadata'
        : line < 92
          ? 'blank'
          : line < 122
            ? 'timestamp'
            : line < 177
              ? 'date'
              : line < 188
                ? 'crc'
                : line < 241
                  ? 'streamCrc'
                  : 'validate'
    );
  if (suite === 'blob/conditions')
    return calls.includes(
      line < 102
        ? 'headers'
        : line < 169
          ? 'resource'
          : line < 696
            ? 'read'
            : 'write'
    );
  if (suite === 'table/unit/serialization.unit')
    return calls.includes(
      line < 135 ? 'encode' : line < 182 ? 'int64' : 'present'
    );
  if (suite === 'table/unit/deserialization.unit')
    return calls.includes(
      line === 313
        ? 'header'
        : line === 329
          ? 'path'
          : line >= 234 && line <= 304
            ? 'boundary'
            : 'decode'
    );
  return false;
};

/** Identify declarations which cannot be adapted without changing the assertion.
 * @param name Upstream suite.
 * @param line Original line.
 * @returns Explanation when no equivalent call is available.
 */
export const unsupportedReason = (
  name: string,
  line: number
): string | undefined => {
  if (name === 'table/unit/serialization.unit' && line === 135)
    return 'Asserts Node Readable.pipe on the test fixture itself';
};
