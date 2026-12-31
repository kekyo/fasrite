// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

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
  if (suite === 'blob/accessLog') return calls.includes('accessLog');
  if (suite === 'linuxbinary' || suite === 'exe')
    return calls.includes(suite === 'exe' ? 'windowsCli' : 'linuxCli');
  if (suite === 'common/LokiAccountModelStore')
    return calls.includes('accountStore');
  if (suite === 'blob/BlobServer') return calls.includes('blobServer');
  if (suite === 'common/EnvironmentFunctions')
    return calls.includes('parseAccounts');
  if (suite === 'common/generatedSerializer') return calls.includes('readText');
  if (suite === 'common/environment' || suite.endsWith('Environment'))
    return calls.includes('environment');
  if (suite === 'blob/lokidb')
    return (
      calls.includes(line === 206 ? 'deleteBlob' : 'readBlob') &&
      (line !== 128 || calls.includes('createBlob'))
    );
  if (suite === 'blob/handlers/AppendBlobHandler')
    return calls.includes(line < 161 ? 'createAppend' : 'appendBlock');
  if (suite === 'blob/handlers/PageBlobRangesManager')
    return calls.includes('pageRanges');
  if (suite === 'blob/unit/blobSASSignatureValues.unit')
    return calls.includes(line === 24 ? 'serviceSas' : 'delegationSas');
  if (suite.endsWith('TokenAuthenticator.unit'))
    return calls.includes('oauthLevel');
  if (suite === 'blob/unit/query.parser.unit')
    return calls.includes('tagQuery');
  if (suite === 'table/unit/query.lexer.unit')
    return calls.includes('filterTokens');
  if (suite === 'table/unit/query.parser.unit')
    return calls.includes('filterTree');
  if (suite === 'table/unit/query.interpreter.unit')
    return calls.includes('filterMatch');
  if (suite === 'queue/unit/error.middleware')
    return calls.includes('queueError');
  if (suite === 'blob/memoryStore.unit')
    return line < 204
      ? calls.includes('chunks')
      : calls.includes('append') && calls.includes('range');
  if (suite === 'blob/fsStore')
    return (
      calls.includes('range') &&
      calls.includes('append') &&
      (line !== 29 || calls.includes('abort'))
    );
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
  line: number,
  mode = process.env.FASRITE_MODE
): string | undefined => {
  if (name === 'common/LokiAccountModelStore' && line === 173)
    return 'Injects a Loki database with duplicate account keys, covered separately in the native format';
  if (
    name === 'common/EnvironmentFunctions' &&
    line === 583 &&
    process.platform !== 'win32'
  )
    return 'The declaration only invokes the parser on Windows';
  if (name === 'queue/startupErrorRecovery' && line !== 51)
    return 'Constructs a corrupted Loki collection to test JavaScript GC initialization';
  if (name === 'blob/startupErrorRecovery' && line !== 104)
    return line === 128
      ? 'Reads corrupted Loki metadata during JavaScript GC startup; native startup failure is verified separately'
      : 'Requires concurrent Azurite GC initialization; fasrite rebuilds extent ownership during recovery';
  if (name === 'blob/memoryStore.unit' && line === 167)
    return 'Azurite global shared default is half of Node totalmem; fasrite has service-local stores';
  if (name === 'blob/fsStore') {
    if (line === 56)
      return 'Asserts Node Readable.readable and the exact FSExtentStore streamPipe error';
    if ([82, 151, 198].includes(line))
      return 'Intercepts Node readExtent, individual stream lifetime and late error events';
  }
  if (name === 'blob/lokidb' && line === 128 && mode === 'memory')
    return 'Reopens a persisted workspace with versioning disabled';
  if (name === 'blob/versioning.lokidb') {
    if ([77, 119, 182].includes(line))
      return 'Reads or writes a Loki collection, legacy JSON or its binary index';
    if (line === 1496)
      return 'Requires injecting Context.startTime into the server clock';
    if (line === 2472)
      return 'Loki GC iterator over physical extent identifiers';
    if ([3512, 3594].includes(line))
      return mode === 'memory'
        ? 'Reopens a persisted workspace after closing the store'
        : undefined;
    if ([3816, 3847, 3885, 3953, 3971].includes(line))
      return 'Checks internal exception text before HTTP error translation';
    if ([4475, 4783, 4841].includes(line))
      return 'Loki filter or private continuation marker representation';
    if ([4921, 5130, 5182, 5346].includes(line))
      return 'Internal block descriptors or injected lease state';
    if ([5068, 5316].includes(line))
      return 'Private copy method operating on Loki records';
    if ([1319, 5046].includes(line) || (line >= 2897 && line <= 3658))
      return 'Pre-version model exposes creation time at millisecond precision';
    if (((line >= 240 && line <= 1113) || line === 4664) && mode === 'memory')
      return 'Reopens a persisted workspace after closing the store';
  }
  if (name === 'table/unit/serialization.unit' && line === 135)
    return 'Asserts Node Readable.pipe on the test fixture itself';
};
