// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { createRequire } from 'node:module';

const requireAzurite = createRequire(
  new URL('../../../deps/azurite/package.json', import.meta.url)
);
const constants = requireAzurite('./dist/src/blob/utils/constants.js');

export const account: string = constants.EMULATOR_ACCOUNT_NAME;
export const key: string = constants.EMULATOR_ACCOUNT_KEY_STR;

/** Build a local test connection string from Azurite's public development account.
 * @param port Ephemeral server port.
 * @returns Connection string for the official Blob tests.
 */
export const connectionString = (port: number) =>
  'DefaultEndpointsProtocol=http;AccountName=' +
  account +
  ';AccountKey=' +
  key +
  ';BlobEndpoint=http://127.0.0.1:' +
  port +
  '/' +
  account +
  ';';

/** Client shipped with the reference test suite. */
export const blobSdk: typeof import('../../../deps/azurite/node_modules/@azure/storage-blob/dist/commonjs/index.js') =
  requireAzurite('@azure/storage-blob');

/** Queue client used by the pinned official suite. */
export const queueSdk: typeof import('../../../deps/azurite/node_modules/@azure/storage-queue/dist/commonjs/index.js') =
  requireAzurite('@azure/storage-queue');
/** Build a queue service client with retries disabled.
 * @param port Local port.
 * @returns SDK queue service.
 */
export const queues = (port: number) =>
  new queueSdk.QueueServiceClient(
    'http://127.0.0.1:' + port + '/' + account,
    new queueSdk.StorageSharedKeyCredential(account, key),
    { retryOptions: { maxTries: 1 } }
  );

/** Table SDK used by the reference suite. */
export const tableSdk: typeof import('../../../deps/azurite/node_modules/@azure/data-tables/dist/commonjs/index.js') =
  requireAzurite('@azure/data-tables');
/** Create a Table client for a local test instance.
 * @param port Listening port.
 * @param name Test table.
 * @returns Client with retries disabled.
 */
export const tableClient = (port: number, name: string) =>
  new tableSdk.TableClient(
    'http://127.0.0.1:' + port + '/' + account,
    name,
    new tableSdk.AzureNamedKeyCredential(account, key),
    { allowInsecureConnection: true, retryOptions: { maxRetries: 0 } }
  );
