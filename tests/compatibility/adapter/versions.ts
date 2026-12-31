// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { rm, writeFile } from 'node:fs/promises';
import { startServer } from '../../server.ts';
import { recordStoreRequest } from './native.ts';
import { blobSdk, connectionString, account } from './account.ts';

const load = createRequire(
  new URL('../../../deps/azurite/package.json', import.meta.url)
);
type Context = { context: { isBlobVersioningEnabled?: boolean } };
type Model = {
  accountName: string;
  containerName: string;
  name: string;
  properties: { blobType: string; contentLength: number };
  metadata?: Record<string, string>;
};
type Selector = {
  snapshot?: string;
  versionId?: string;
  deleteSnapshots?: 'include' | 'only';
};
type Conditions = {
  ifMatch?: string;
  ifNoneMatch?: string;
  ifModifiedSince?: Date;
  ifUnmodifiedSince?: Date;
};
type Blob = ReturnType<
  InstanceType<typeof blobSdk.ContainerClient>['getBlobClient']
>;
type Fields = {
  versionId?: string;
  isCurrentVersion?: boolean;
  snapshot?: string;
  metadata?: Record<string, string>;
  createdOn?: Date;
  accessTier?: string;
  etag?: string;
  contentLength?: number;
  contentType?: string;
  lastModified?: Date;
  blobType?: string;
};
const model = (p: Fields) => ({
  properties: {
    ...p,
    creationTime: p.createdOn,
    etag: p.etag,
    contentLength: p.contentLength,
    contentType: p.contentType,
    lastModified: p.lastModified,
    blobType: p.blobType,
    accessTier: p.accessTier,
  },
  versionId: p.versionId ?? '',
  snapshot: p.snapshot ?? '',
  metadata: p.metadata,
  isCurrentVersion: p.isCurrentVersion ?? (p.versionId ? false : undefined),
});

// Each test database owns an actual listener. Reopening it in file mode
// recovers the same service directory; no version history lives in Node.
const versionStore = (database: string) => {
  const directory = resolve('work-' + encodeURIComponent(database));
  const config = directory + '.config';
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let service: InstanceType<typeof blobSdk.BlobServiceClient>;
  const init = async () => {
    await writeFile(config, JSON.stringify({ isBlobVersioningEnabled: false }));
    server = await startServer(
      '--accountConfigFilePath',
      config,
      ...(process.env.FASRITE_MODE === 'file' ? ['--location', directory] : [])
    );
    service = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(server.port),
      { retryOptions: { maxTries: 1 } }
    );
  };
  const close = async () => {
    await server?.stop();
    server = undefined;
  };
  const clean = async () => {
    await close();
    await rm(directory, { recursive: true, force: true });
  };
  const request = async <T>(
    ctx: Context,
    owner: string,
    container: string,
    run: (client: InstanceType<typeof blobSdk.ContainerClient>) => Promise<T>
  ) => {
    if (!server || owner !== account) throw Error('Invalid store or account');
    await writeFile(
      config,
      JSON.stringify({
        isBlobVersioningEnabled: !!ctx.context.isBlobVersioningEnabled,
      })
    );
    process.env.FASRITE_ACTIVE_PORT = String(server.port);
    try {
      return await run(service.getContainerClient(container));
    } catch (error) {
      const err = error as {
        statusCode?: number;
        code?: string;
        response?: { headers: { get: (key: string) => string } };
      };
      if (err.statusCode)
        Object.assign(err, {
          storageErrorCode:
            err.response?.headers.get('x-ms-error-code') ?? err.code,
        });
      throw error;
    }
  };
  const operate = async <T>(
    ctx: Context,
    owner: string,
    container: string,
    name: string,
    sel: Selector,
    run: (client: Blob) => Promise<T>
  ) =>
    await request(ctx, owner, container, async (c) => {
      let client = c.getBlobClient(name);
      if (sel.snapshot) client = client.withSnapshot(sel.snapshot);
      if (sel.versionId) client = client.withVersion(sel.versionId);
      return await run(client);
    });
  const read =
    (download: boolean) =>
    async (
      ctx: Context,
      owner: string,
      container: string,
      name: string,
      sel: Selector = {},
      _lease?: unknown,
      conditions?: Conditions
    ) =>
      await operate(ctx, owner, container, name, sel, async (b) => {
        if (!download) {
          const properties = await b.getProperties({ conditions });
          recordStoreRequest('readBlob');
          return model(properties);
        }
        // Loki's downloadBlob returns a metadata record. Archived data cannot be
        // downloaded over HTTP; HEAD still exposes the requested version and tier.
        const result = await b
          .download(0, undefined, { conditions })
          .catch(async (error) => {
            if (error.code !== 'BlobArchived') throw error;
            return await b.getProperties({ conditions });
          });
        if ('readableStreamBody' in result && result.readableStreamBody)
          for await (const _chunk of result.readableStreamBody) {
            /* drain */
          }
        recordStoreRequest('readBlob');
        return model(result);
      });
  type Location = { account: string; container: string; blob: string };
  const copy =
    (synchronous: boolean) => (ctx: Context, src: Location, dest: Location) =>
      request(ctx, dest.account, dest.container, async (client) => {
        if (src.account !== dest.account)
          throw Error('Cross-account metadata copy');
        const url = service
          .getContainerClient(src.container)
          .getBlobClient(src.blob).url;
        const blob = client.getBlobClient(dest.blob);
        if (synchronous) return await blob.syncCopyFromURL(url);
        return await (await blob.beginCopyFromURL(url)).pollUntilDone();
      });
  return {
    init,
    close,
    clean,
    createContainer: async (ctx: Context, c: Model) =>
      await request(
        ctx,
        c.accountName,
        c.name,
        async (client) => await client.create()
      ),
    createBlob: async (ctx: Context, b: Model) =>
      await request(ctx, b.accountName, b.containerName, async (client) => {
        // Upstream BlobModel supplies an extent length only, without a payload.
        const { blobType, contentLength } = b.properties;
        const options = { metadata: b.metadata };
        if (blobType === 'AppendBlob') {
          const append = client.getAppendBlobClient(b.name);
          const created = await append.create(options);
          if (contentLength)
            await append.appendBlock(
              Buffer.alloc(contentLength),
              contentLength
            );
          return created;
        }
        if (blobType === 'PageBlob')
          return await client
            .getPageBlobClient(b.name)
            .create(contentLength, options);
        if (blobType !== 'BlockBlob') throw Error('Unmapped blob type');
        const result = await client
          .getBlockBlobClient(b.name)
          .upload(Buffer.alloc(contentLength), contentLength, options);
        recordStoreRequest('createBlob');
        // A disabled base blob has no x-ms-version-id. Never fill in a
        // missing version on a versioned write, or mask a returned ID.
        if (
          ctx.context.isBlobVersioningEnabled === false &&
          result.versionId === undefined
        )
          return { ...result, versionId: '' };
        return result;
      }),
    // These metadata fixtures supply only extent sizes. Allocate the indicated
    // data and let the service choose its own extents and version transitions.
    appendBlock: (
      ctx: Context,
      b: {
        accountName: string;
        containerName: string;
        blobName: string;
        size: number;
      }
    ) =>
      request(ctx, b.accountName, b.containerName, (client) =>
        client
          .getAppendBlobClient(b.blobName)
          .appendBlock(Buffer.alloc(b.size), b.size)
      ),
    uploadPages: (
      ctx: Context,
      b: Model,
      first: number,
      last: number,
      extent: { count: number }
    ) =>
      request(ctx, b.accountName, b.containerName, (client) =>
        client
          .getPageBlobClient(b.name)
          .uploadPages(Buffer.alloc(extent.count), first, last - first + 1)
      ),
    startCopyFromURL: copy(false),
    copyFromURL: copy(true),
    downloadBlob: read(true),
    getBlobProperties: read(false),
    checkBlobExist: read(false),
    deleteBlob: async (
      ctx: Context,
      owner: string,
      container: string,
      name: string,
      sel: Selector = {}
    ) =>
      await operate(ctx, owner, container, name, sel, async (b) => {
        const result = await b.delete({ deleteSnapshots: sel.deleteSnapshots });
        recordStoreRequest('deleteBlob');
        return result;
      }),
    createSnapshot: async (
      ctx: Context,
      owner: string,
      container: string,
      name: string,
      _lease?: unknown,
      metadata?: Record<string, string>
    ) =>
      await operate(ctx, owner, container, name, {}, async (b) =>
        model(await b.createSnapshot({ metadata }))
      ),
    setBlobMetadata: async (
      ctx: Context,
      owner: string,
      container: string,
      name: string,
      _lease: unknown,
      metadata: Record<string, string>
    ) =>
      await operate(
        ctx,
        owner,
        container,
        name,
        {},
        async (b) => await b.setMetadata(metadata)
      ),
    setBlobHTTPHeaders: async (
      ctx: Context,
      owner: string,
      container: string,
      name: string,
      _lease: unknown,
      headers: object
    ) =>
      await operate(
        ctx,
        owner,
        container,
        name,
        {},
        async (b) => await b.setHTTPHeaders(headers)
      ),
    setTier: async (
      ctx: Context,
      owner: string,
      container: string,
      name: string,
      versionId: string | undefined,
      tier: string
    ) =>
      await operate(
        ctx,
        owner,
        container,
        name,
        { versionId },
        async (b) => await b.setAccessTier(tier)
      ),
    setBlobTag: async (
      ctx: Context,
      owner: string,
      container: string,
      name: string,
      sel: Selector,
      _lease: unknown,
      tags: { blobTagSet: { key: string; value: string }[] }
    ) =>
      await operate(
        ctx,
        owner,
        container,
        name,
        sel,
        async (b) =>
          await b.setTags(
            Object.fromEntries(
              tags.blobTagSet.map(({ key, value }) => [key, value])
            )
          )
      ),
    getBlobTag: async (
      ctx: Context,
      owner: string,
      container: string,
      name: string,
      sel: Selector
    ) =>
      await operate(ctx, owner, container, name, sel, async (b) => ({
        blobTagSet: Object.entries((await b.getTags()).tags).map(
          ([key, value]) => ({ key, value })
        ),
      })),
    listBlobs: async (
      ctx: Context,
      owner: string,
      container: string,
      _delimiter?: string,
      _blob?: string,
      prefix?: string,
      maxPageSize?: number,
      continuationToken?: string,
      includeSnapshots?: boolean,
      includeUncommitedBlobs?: boolean,
      includeVersions?: boolean
    ) =>
      await request(ctx, owner, container, async (client) => {
        const page = await client
          .listBlobsFlat({
            prefix,
            includeSnapshots,
            includeUncommitedBlobs,
            includeVersions,
            includeMetadata: true,
          })
          .byPage({
            maxPageSize,
            continuationToken: continuationToken || undefined,
          })
          .next();
        if (page.done) throw Error('Missing ListBlobs page');
        return [
          page.value.segment.blobItems.map((item) => ({
            ...item,
            versionId: item.versionId ?? '',
            isCurrentVersion:
              item.isCurrentVersion ?? (item.versionId ? false : undefined),
            snapshot: item.snapshot ?? '',
          })),
          [],
          page.value.continuationToken || '',
        ];
      }),
  };
};
const fixture = load('./dist/src/blob/persistence/LokiBlobMetadataStore.js');
fixture.default = new Proxy(fixture.default, {
  construct: (_target, [database]) => versionStore(database),
});
