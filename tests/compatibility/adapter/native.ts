// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { testPath } from '../../paths.ts';
import { Readable } from 'node:stream';
import { subscribe } from 'node:diagnostics_channel';
import type { ClientRequest } from 'node:http';
import { mkdirSync, symlinkSync } from 'node:fs';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const load = createRequire(
  new URL('../../../deps/azurite/package.json', import.meta.url)
);
let sequence = 0;
const calls: string[] = [];
const closeDrivers = new Set<() => void>();

/** Record a completed SDK request for the store fixtures.
 * @param operation HTTP operation observed by the adapter.
 */
export const recordStoreRequest = (
  operation: 'createBlob' | 'readBlob' | 'deleteBlob'
) => {
  calls.push(operation);
};

/** Return the operations observed since the previous case and reset the trace. */
export const takeCalls = () => {
  for (const close of closeDrivers) close();
  closeDrivers.clear();
  return calls.splice(0);
};

/** Encode a single request or reply for the native drivers.
 * @param message Object to send.
 * @returns One JSON line.
 */
export const packet = (message: object) => JSON.stringify(message) + '\n';

// Some upstream constructors and validators are synchronous. A separate driver
// keeps the Node ABI out of the server and the official call sites unchanged.
const invoke = (op: string, args: object) => {
  const id = ++sequence;
  const child = spawnSync(
    process.env.FASRITE_NATIVE_DRIVER!,
    op === 'chunks' ? ['--extents'] : [],
    {
      input: packet({ id, op, args }),
      encoding: 'utf8',
      timeout: 10000,
    }
  );
  if (child.error) throw child.error;
  if (child.status !== 0)
    throw Error('Native operation failed: ' + child.stderr);
  const reply = JSON.parse(child.stdout);
  if (reply.id !== id || reply.op !== op)
    throw Error('Mismatched native reply');
  calls.push(op);
  if (reply.error)
    throw Object.assign(
      Error(reply.error.storageErrorMessage),
      { name: 'StorageError' },
      reply.error
    );
  return reply.result;
};

type Chunk = { id: string; count: number; chunks: Buffer[] };
type Extent = { id: string; count: number; offset: number };

const chunkStore = (limit: number) => {
  // Replay the small synchronous histories inside a single native store.
  // The adapter never computes usage, replacement or admission decisions.
  const history: object[] = [];
  const run = (action: string, args: object = {}) => {
    history.push({ action, ...args });
    return invoke('chunks', { limit, history });
  };
  const trySet = (category: string, chunk: Chunk) =>
    run('set', {
      category,
      id: chunk.id,
      count: chunk.count,
      chunks: chunk.chunks.map((b) => b.toString('base64')),
    });
  return {
    trySet,
    set: (category: string, chunk: Chunk) => {
      if (!trySet(category, chunk))
        throw Error(
          'Cannot add an extent chunk to the in-memory store. Size limit of ' +
            run('sizeLimit') +
            ' bytes will be exceeded.'
        );
    },
    totalSize: () => run('totalSize'),
    sizeLimit: () => run('sizeLimit'),
    setSizeLimit: (value: number) => run('setSizeLimit', { value }),
    get: (category: string, id: string) => {
      const result = run('get', { category, id });
      return result
        ? {
            ...result,
            chunks: result.chunks.map((b: string) => Buffer.from(b, 'base64')),
          }
        : undefined;
    },
    delete: (category: string, id: string) => run('delete', { category, id }),
    clear: (category: string) => run('clear', { category }),
  };
};

const extentStore = (disk: boolean) => {
  const child = spawn(
    process.env.FASRITE_NATIVE_DRIVER!,
    ['--extents', ...(disk ? ['store-' + ++sequence] : [])],
    { stdio: ['pipe', 'pipe', 'inherit'] }
  );
  closeDrivers.add(() => child.stdin.end());
  const pending = new Map<
    number,
    {
      op: string;
      resolve: (value: unknown) => void;
      reject: (e: Error) => void;
    }
  >();
  const fail = (error: Error) => {
    for (const call of pending.values()) call.reject(error);
    pending.clear();
  };
  child.once('error', fail);
  child.stdin.on('error', fail);
  child.once('close', () => fail(Error('Extent driver exited')));
  createInterface({ input: child.stdout }).on('line', (line) => {
    const reply = JSON.parse(line);
    const job = pending.get(reply.id);
    if (!job || job.op !== reply.op)
      return fail(Error('Mismatched extent reply'));
    pending.delete(reply.id);
    calls.push(job.op);
    if (reply.error) job.reject(Error(reply.error.storageErrorCode));
    else job.resolve(reply.result);
  });
  const call = async <T>(op: string, args: object): Promise<T> =>
    await new Promise((resolve, reject) => {
      if (child.exitCode !== null || !child.stdin.writable)
        return reject(Error('Extent driver unavailable'));
      const id = ++sequence;
      pending.set(id, { op, resolve: (value) => resolve(value as T), reject });
      child.stdin.write(packet({ id, op, args }));
    });
  const readExtents = async (
    extents: Extent[],
    start: number,
    count: number
  ) => {
    const content = await call<string>('range', {
      ids: extents.map((e) => e.id),
      start,
      count,
    });
    return Readable.from([Buffer.from(content, 'base64')]);
  };
  return {
    init: async () => await call('init', {}),
    appendExtent: async (input: Buffer | Readable) => {
      const chunks: string[] = [];
      try {
        if (Buffer.isBuffer(input)) chunks.push(input.toString('base64'));
        else
          for await (const chunk of input)
            chunks.push(Buffer.from(chunk).toString('base64'));
      } catch {
        return await call<Extent>('abort', { chunks });
      }
      return await call<Extent>('append', { chunks });
    },
    readExtent: async (e: Extent) => await readExtents([e], 0, e.count),
    readExtents,
  };
};
if (process.env.FASRITE_NATIVE_SUITE === 'blob/memoryStore.unit') {
  const m = load('./dist/src/common/persistence/MemoryExtentStore.js');
  m.MemoryExtentChunkStore = new Proxy(m.MemoryExtentChunkStore, {
    construct: (_target, [limit]) => chunkStore(limit),
  });
  m.default = new Proxy(m.default, { construct: () => extentStore(false) });
}
if (process.env.FASRITE_NATIVE_SUITE === 'blob/fsStore') {
  const m = load('./dist/src/common/persistence/FSExtentStore.js');
  m.default = new Proxy(m.default, { construct: () => extentStore(true) });
}

type Headers = { ifModifiedSince?: Date; ifUnmodifiedSince?: Date };
type Resource = { exist: boolean; lastModified?: Date };
const encode = (h: Headers) => ({
  ...h,
  ifModifiedSince: h.ifModifiedSince?.getTime(),
  ifUnmodifiedSince: h.ifUnmodifiedSince?.getTime(),
});
const conditions = () => {
  const moduleFor = (name: string) =>
    load('./dist/src/blob/conditions/' + name + '.js');
  const headers = moduleFor('ConditionalHeadersAdapter');
  headers.default = new Proxy(headers.default, {
    construct: (_target, [_context, h = {}]) => {
      const result = invoke('headers', encode(h));
      for (const key of ['ifModifiedSince', 'ifUnmodifiedSince'])
        if (result[key] !== undefined) result[key] = new Date(result[key]);
      return result;
    },
  });
  const resource = moduleFor('ConditionResourceAdapter');
  resource.default = new Proxy(resource.default, {
    construct: (_target, [r]) => {
      const result = invoke('resource', {
        committed: !!r && r.isCommitted !== false,
        etag: r?.properties.etag,
        lastModified: r?.properties.lastModified.getTime(),
      });
      if (result.exist) result.lastModified = new Date(result.lastModified);
      return result;
    },
  });
  for (const op of ['Read', 'Write']) {
    const validator = moduleFor(op + 'ConditionalHeadersValidator').default;
    validator.prototype.validate = (
      _context: unknown,
      headers: Headers,
      resource: Resource
    ) => {
      invoke(op.toLowerCase(), {
        headers: encode(headers),
        resource: {
          ...resource,
          lastModified: resource.lastModified?.getTime(),
        },
      });
    };
  }
};
if (process.env.FASRITE_NATIVE_SUITE === 'blob/conditions') conditions();

const readChunks = async (stream: AsyncIterable<Buffer | string>) => {
  const chunks: string[] = [];
  for await (const data of stream)
    chunks.push(Buffer.from(data).toString('base64'));
  return chunks;
};

if (process.env.FASRITE_NATIVE_SUITE === 'blob/utils') {
  const common = load('./dist/src/common/utils/utils.js');
  const blob = load('./dist/src/blob/utils/utils.js');
  common.convertRawHeadersToMetadata = (headers: string[] = []) =>
    invoke('metadata', { headers }) ?? undefined;
  common.getCRC64FromString = (text: string) =>
    Buffer.from(
      invoke('crc', { chunks: [Buffer.from(text).toString('base64')] }).crc64,
      'base64'
    );
  common.getMD5FromString = async (text: string) =>
    Buffer.from(
      invoke('md5', { chunks: [Buffer.from(text).toString('base64')] }).md5,
      'base64'
    );
  common.getCRC64FromStream = async (stream: AsyncIterable<Buffer>) =>
    Buffer.from(
      invoke('streamCrc', { chunks: await readChunks(stream) }).crc64,
      'base64'
    );
  blob.computeAndValidateTransactionalChecksums = async (
    stream: AsyncIterable<Buffer>,
    expected: object
  ) => invoke('validate', { chunks: await readChunks(stream), expected });
  blob.isNullOrWhitespace = (value?: string) => invoke('blank', { value });
  blob.isValidBlobTimestamp = (value: string) => invoke('timestamp', { value });
  blob.parseDateFromAssumedString = (value: unknown) => {
    const instant = invoke(
      'date',
      value instanceof Date ? { instant: value.getTime() } : { value }
    );
    if (instant === null) return undefined;
    return value instanceof Date && value.getTime() === instant
      ? value
      : new Date(instant);
  };
}

type BatchRequest = { getUrl(): string; getBody(): string };
type BatchResponse = {
  statusCode: number;
  eTag?: string;
  body?: AsyncIterable<Buffer>;
};
const tableAdapters = () => {
  const table = (name: string) => load('./dist/src/table/' + name + '.js');
  const serializer = table('batch/TableBatchSerialization')
    .TableBatchSerialization.prototype;
  serializer.deserializeBatchRequest = (text: string) =>
    invoke('decode', { text });
  const base = table('batch/BatchSerialization').BatchSerialization.prototype;
  for (const [method, field] of [
    ['extractLineEndings', 'lineEnding'],
    ['extractBatchBoundary', 'batchBoundary'],
    ['extractChangeSetBoundary', 'changesetBoundary'],
  ]) {
    base[method] = function (this: Record<string, string>, text: string) {
      this[field] = invoke('boundary', { text })[field];
    };
  }
  base.extractPath = (uri: string) => [invoke('path', { uri })];
  if (process.env.FASRITE_NATIVE_SUITE === 'table/unit/deserialization.unit') {
    const headers = table('batch/BatchRequestHeaders');
    headers.default = new Proxy(headers.default, {
      construct: (_target, [lines]) => ({
        header: (key: string) => invoke('header', { lines, key }),
      }),
    });
    return;
  }
  const encode = (
    method: string,
    req: BatchRequest,
    res: BatchResponse,
    body = ''
  ) =>
    invoke('encode', {
      method,
      uri: req.getUrl(),
      entity: req.getBody(),
      status: res.statusCode,
      etag: res.eTag,
      body,
    });
  serializer.serializeTableQueryEntityWithPartitionAndRowKeyBatchResponse =
    async (req: BatchRequest, res: BatchResponse) => {
      const chunks = [];
      for await (const chunk of res.body!) chunks.push(chunk);
      return encode('GET', req, res, Buffer.concat(chunks).toString());
    };
  serializer.serializeTableInsertEntityBatchResponse = (
    req: BatchRequest,
    res: BatchResponse
  ) => encode('POST', req, res);
  serializer.serializeTableDeleteEntityBatchResponse = (
    req: BatchRequest,
    res: BatchResponse
  ) => encode('DELETE', req, res);
  table('entity/EdmInt64').EdmInt64.validate = (value: string) => {
    const result = invoke('int64', { value });
    if (result.error === 'range') throw new RangeError('Edm.Int64');
    if (result.error) throw new TypeError('Edm.Int64');
    return result.value;
  };
  const normalized = table('entity/NormalizedEntity');
  normalized.NormalizedEntity = new Proxy(normalized.NormalizedEntity, {
    construct: (_target, [entity]) => ({
      toResponseString: (accept: string) =>
        invoke('present', { entity, accept }),
    }),
  });
};
if (process.env.FASRITE_NATIVE_SUITE?.startsWith('table/unit/'))
  tableAdapters();

if (process.env.FASRITE_NATIVE_SUITE === 'blob/handlers/AppendBlobHandler') {
  const m = load('./dist/src/blob/handlers/AppendBlobHandler.js');
  m.default = new Proxy(m.default, {
    construct: (_target, [, , , loose]) => ({
      create: async (length: number) =>
        invoke('createAppend', { length, loose }),
      appendBlock: async (
        stream: AsyncIterable<Buffer>,
        length: number,
        _options: object,
        ctx: { request: { getHeader: (name: string) => string | undefined } }
      ) =>
        invoke('appendBlock', {
          length,
          chunks: await readChunks(stream),
          md5: ctx.request.getHeader('content-md5') ?? undefined,
        }),
    }),
  });
}
if (
  process.env.FASRITE_NATIVE_SUITE === 'blob/handlers/PageBlobRangesManager'
) {
  const m = load('./dist/src/blob/handlers/PageBlobRangesManager.js');
  m.default.prototype.selectImpactedRanges = (
    ranges: object[],
    start: number,
    end: number
  ) => {
    const [first, last] = invoke('pageRanges', { ranges, start, end });
    return [first ?? Infinity, last];
  };
}

const nativeSuite = process.env.FASRITE_NATIVE_SUITE;
if (nativeSuite === 'linuxbinary' || nativeSuite === 'exe') {
  const windows = nativeSuite === 'exe';
  const binary = windows
    ? testPath('windows/fasrite.exe')
    : testPath('fasrite');
  const alias = windows ? '.\\release\\azurite.exe' : './release/azuritelinux';
  mkdirSync('release', { recursive: true });
  symlinkSync(binary, alias);
  const childProcess = load('child_process');
  const execFile = childProcess.execFile;
  let server: ReturnType<typeof spawn> | undefined;
  // The upstream command passes joined flags to a shell with an empty
  // environment. Start the same executable directly so we own its PID.
  childProcess.execFile = (
    file: string,
    args: string[],
    ...rest: unknown[]
  ) => {
    if (file !== alias) return execFile(file, args, ...rest);
    if (server) throw Error('Duplicate CLI child');
    const flags = args.flatMap((arg) => arg.split(' '));
    if (process.env.FASRITE_MODE === 'file')
      flags.push('--location', 'workspace');
    else flags.push('--inMemoryPersistence');
    flags.push('--silent');
    const child = spawn(
      windows ? 'wine' : binary,
      windows ? [binary, ...flags] : flags,
      {
        env: { ...process.env, WINEDEBUG: '-all' },
      }
    );
    server = child;
    process.once('exit', () => child.kill());
    child.stderr.pipe(process.stderr);
    return child;
  };
  // A name lookup in upstream teardown can match an unrelated process.
  // Only the direct child is eligible for termination, even if a PID is reused.
  const kill = process.kill;
  process.kill = (pid, signal) => {
    if (pid !== server?.pid)
      throw Error('Refusing to terminate an unrelated process');
    if (server.exitCode !== null || server.signalCode !== null || server.killed)
      return true;
    return kill(pid, signal);
  };
  subscribe('http.client.request.created', (message: unknown) => {
    const { request } = message as { request: ClientRequest };
    request.once('response', (response) => {
      const port = response.socket.remotePort;
      if (
        server?.exitCode === null &&
        port &&
        [11000, 11001, 11002].includes(port)
      ) {
        process.env.FASRITE_ACTIVE_PORT = String(port);
        calls.push(windows ? 'windowsCli' : 'linuxCli');
      }
    });
  });
}
if (
  nativeSuite === 'common/LokiAccountModelStore' ||
  nativeSuite === 'blob/BlobServer'
) {
  const accounts = load('./dist/src/common/account/LokiAccountModelStore.js');
  accounts.default = new Proxy(accounts.default, {
    construct: (_target, [path, memory, models]) => {
      const supplied = Object.fromEntries(
        Array.from(
          (models ?? new Map()).values() as Iterable<{
            key: string;
            isBlobVersioningEnabled: boolean;
          }>,
          (model) => [model.key, model.isBlobVersioningEnabled]
        )
      );
      // Carry the C++ snapshot across synchronous driver invocations. Only
      // init reads or publishes a file. Lookups never reopen the database.
      let active: Record<string, boolean> | undefined;
      const call = (action: string, key?: string) =>
        invoke('accountStore', { action, path, memory, supplied, active, key });
      const get = (key: string) => call('get', key) ?? undefined;
      return {
        lokiDBPath: call('path'),
        init: async () => {
          active = call('init');
        },
        close: async () => {
          if (!call('close')) active = undefined;
        },
        clean: async () => {
          call('clean');
        },
        isInitialized: () => call('open'),
        isClosed: () => !call('open'),
        getAccountModel: get,
        isBlobVersioningEnabled: (name: string) =>
          get(name)?.isBlobVersioningEnabled ?? false,
        hasBlobVersioningEnabled: () => call('has'),
        hasBlobVersioningEnabledInConfiguration: () => call('configured'),
        getPersistedBlobVersioningAccounts: async () => call('persisted'),
      };
    },
  });
}
if (nativeSuite === 'blob/BlobServer' || nativeSuite === 'blob/accessLog') {
  const logger = load('./dist/src/common/Logger.js').default;
  const module = load('./dist/src/blob/BlobServer.js');
  module.default = new Proxy(module.default, {
    construct: (_target, [config]) => {
      const accountStore = config.accountModelStore;
      let stop: (() => Promise<void>) | undefined;
      let address: string | undefined;
      return {
        start: async () => {
          await accountStore?.init();
          const debug = join(
            dirname(config.metadataDBPath),
            'fasrite-debug.log'
          );
          const child = spawn(testPath('fasrite'), [
            '--port',
            '0',
            ...(config.accessLogWriteStream
              ? ['--accessLog']
              : ['--silent', '--debug', debug]),
            '--location',
            dirname(config.metadataDBPath),
            ...(accountStore
              ? ['--accountStorePath', accountStore.lokiDBPath]
              : []),
          ]);
          const closed = once(child, 'close');
          const logs = createInterface({ input: child.stderr });
          logs.on('line', (line) => {
            if (config.accessLogWriteStream) {
              config.accessLogWriteStream.write(line + '\n');
              calls.push('accessLog');
            } else process.stderr.write(line + '\n');
          });
          stop = async () => {
            child.kill();
            await closed;
            if (!config.accessLogWriteStream)
              for (const line of (await readFile(debug, 'utf8')).split('\n'))
                if (line) logger.info(line);
          };
          const lines = createInterface({ input: child.stdout });
          const [line] = await Promise.race([once(lines, 'line'), closed]);
          const port = /^Listening on 127\.0\.0\.1:(\d+)$/.exec(
            String(line)
          )?.[1];
          if (!port) throw Error('Blob server failed to start');
          address = 'http://127.0.0.1:' + port;
          process.env.FASRITE_ACTIVE_PORT = port;
          calls.push('blobServer');
        },
        clean: async () => {},
        getHttpServerAddress: () => address,
        close: async () => {
          await stop?.();
          await accountStore?.close();
        },
      };
    },
  });
}
if (nativeSuite === 'common/generatedSerializer') {
  for (const service of ['blob', 'queue', 'table']) {
    const serializer = load(
      './dist/src/' + service + '/generated/utils/serializer.js'
    );
    serializer.deserialize = async (
      _context: unknown,
      request: { getBodyStream(): Readable; setBody(body: string): void },
      spec: {
        requestBody: {
          parameterPath: string;
          mapper: { type: { name: string } };
        };
      }
    ) => {
      if (spec.requestBody.mapper.type.name !== 'String')
        throw Error('Expected JSON string input');
      const chunks: string[] = [];
      for await (const chunk of request.getBodyStream())
        chunks.push(Buffer.from(chunk).toString('base64'));
      if (chunks.length < 2) throw Error('Expected a fragmented request');
      const result = invoke('readText', { chunks });
      request.setBody(result.body);
      return {
        body: result.body,
        [spec.requestBody.parameterPath]: result.value,
      };
    };
  }
}

if (nativeSuite === 'common/EnvironmentFunctions') {
  const flags = load('./dist/src/common/EnvironmentFunctions.js');
  flags.parseAccountModelFlags = (input: object) => {
    const entries = invoke('parseAccounts', input);
    return entries === null ? undefined : new Map(entries);
  };
}
if (
  nativeSuite === 'common/environment' ||
  nativeSuite?.endsWith('Environment')
) {
  const helpers = load('./dist/src/common/utils/environment.js');
  helpers.parseOAuthLevel = (value: string | undefined) =>
    invoke('environment', { oauth: true, value }) ?? undefined;
  helpers.shouldSkipApiVersionCheck = (flags: object = {}) =>
    invoke('environment', {
      ...flags,
      value: process.env.AZURITE_SKIP_API_VERSION_CHECK,
    });
  const [service, name] = nativeSuite.split('/');
  const environment = load(
    './dist/src/' +
      service +
      '/' +
      name[0].toUpperCase() +
      name.slice(1) +
      '.js'
  );
  environment.default = new Proxy(environment.default, {
    construct: () => ({
      skipApiVersionCheck: () =>
        helpers.shouldSkipApiVersionCheck({
          skipApiVersionCheck: process.argv.includes('--skipApiVersionCheck'),
        }),
      oauth: () => {
        const index = process.argv.indexOf('--oauth');
        return (
          invoke('environment', {
            oauth: true,
            explicit: index >= 0,
            value: index < 0 ? undefined : process.argv[index + 1],
          }) ?? undefined
        );
      },
    }),
  });
}
if (nativeSuite?.endsWith('TokenAuthenticator.unit')) {
  const [service, , file] = nativeSuite.split('/');
  const m = load(
    './dist/src/' + service + '/authentication/' + file.split('.')[0] + '.js'
  );
  m.default = new Proxy(m.default, {
    construct: (_target, [, level, logger]) => ({
      validate: async () => {
        const result = invoke('oauthLevel', { level });
        if (!result.warning)
          throw Error(
            'Valid OAuth levels require the HTTP authentication fixture'
          );
        logger.warn(result.warning);
        return undefined;
      },
    }),
  });
}

if (nativeSuite === 'blob/unit/blobSASSignatureValues.unit') {
  const m = load('./dist/src/blob/authentication/IBlobSASSignatureValues.js');
  const sign =
    (op: string) =>
    (
      values: Record<string, string | Date | { start: string; end?: string }>,
      sr: string,
      account: string,
      key: Buffer
    ) => {
      const fields: Record<string, string> = { sr };
      const names: Record<string, string> = {
        version: 'sv',
        permissions: 'sp',
        startTime: 'st',
        expiryTime: 'se',
        identifier: 'si',
        signedObjectId: 'skoid',
        signedTenantId: 'sktid',
        signedStartsOn: 'skt',
        signedExpiresOn: 'ske',
        signedService: 'sks',
        signedVersion: 'skv',
        delegatedUserTenantId: 'skdutid',
        delegatedUserObjectId: 'sduoid',
        ipRange: 'sip',
        protocol: 'spr',
        encryptionScope: 'ses',
        cacheControl: 'rscc',
        contentDisposition: 'rscd',
        contentEncoding: 'rsce',
        contentLanguage: 'rscl',
        contentType: 'rsct',
        snapshotTime: 'snapshot',
      };
      for (const [key, name] of Object.entries(names)) {
        const v = values[key];
        if (v !== undefined)
          fields[name] =
            v instanceof Date
              ? v.toISOString().replace(/\.\d{3}Z$/, 'Z')
              : typeof v === 'string'
                ? v
                : [v.start, v.end].filter(Boolean).join('-');
      }
      const path = [values.containerName, values.blobName]
        .filter(Boolean)
        .join('/');
      return invoke(op, { fields, path, account, key: key.toString('base64') });
    };
  m.generateBlobSASSignature = sign('serviceSas');
  m.generateBlobSASSignatureWithUDK = sign('delegationSas');
}

if (nativeSuite === 'blob/unit/query.parser.unit') {
  const m = load('./dist/src/blob/persistence/QueryInterpreter/QueryParser.js');
  m.default = (_ctx: unknown, query: string, header?: string) => {
    const text = invoke('tagQuery', { query, header });
    return { toString: () => text };
  };
}
if (nativeSuite?.startsWith('table/unit/query.')) {
  const module = (file: string) =>
    load('./dist/src/table/persistence/QueryInterpreter/' + file + '.js');
  if (nativeSuite.endsWith('lexer.unit')) {
    const m = module('QueryLexer');
    m.QueryLexer = new Proxy(m.QueryLexer, {
      construct: (_target, [query]) => {
        const tokens = invoke('filterTokens', { query });
        let i = 0;
        return {
          next: () => (i < tokens.length ? { kind: tokens[i++] } : undefined),
        };
      },
    });
  } else if (nativeSuite.endsWith('parser.unit')) {
    module('QueryParser').default = (query: string) => {
      const text = invoke('filterTree', { query });
      return { toString: () => text };
    };
  } else {
    // The C++ evaluator compiles the original text, including its type hints.
    module('QueryParser').default = (query: string) => query;
    module('QueryInterpreter').default = (
      ctx: {
        table?: string;
        properties?: object;
        PartitionKey?: string;
        RowKey?: string;
      },
      query: string
    ) =>
      invoke('filterMatch', {
        query,
        row: ctx.table
          ? { TableName: ctx.table }
          : {
              ...ctx.properties,
              PartitionKey: ctx.PartitionKey,
              RowKey: ctx.RowKey,
            },
      });
  }
}

if (nativeSuite === 'queue/unit/error.middleware') {
  load('./dist/src/queue/generated/middleware/error.middleware.js').default = (
    ctx: { contextID: string },
    error: Error,
    req: { getMethod(): string },
    res: {
      setStatusCode(code: number): void;
      setHeader(k: string, v: string): void;
      getBodyStream(): NodeJS.WritableStream;
    },
    next: () => void
  ) => {
    const result = invoke('queueError', {
      id: ctx.contextID,
      method: req.getMethod(),
      message: error.message,
    });
    res.setStatusCode(result.status);
    for (const line of result.headers.trimEnd().split('\r\n')) {
      const colon = line.indexOf(':');
      res.setHeader(line.slice(0, colon), line.slice(colon + 1).trim());
    }
    if (result.body) res.getBodyStream().write(result.body);
    next();
  };
}
