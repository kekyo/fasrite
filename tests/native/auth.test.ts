// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { testPath } from '../paths.ts';
import { test, expect } from 'vitest';
import { request } from 'node:https';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { startServer } from '../server.ts';
import { blobSdk, connectionString } from '../compatibility/adapter/account.ts';

test('service SAS grants only requested scope, operation and time interval', async () => {
  const server = await startServer();
  try {
    const container = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(server.port),
      { retryOptions: { maxTries: 1 } }
    ).getContainerClient('sample');
    await container.create();
    const client = container.getBlockBlobClient('shared');
    await client.upload('OK', 2);
    const sas = await client.generateSasUrl({
      permissions: blobSdk.BlobSASPermissions.parse('r'),
      expiresOn: new Date(Date.now() + 60000),
    });
    expect(await (await fetch(sas)).text()).toBe('OK');
    expect((await fetch(sas, { method: 'DELETE' })).status).toBe(403);
    expect((await fetch(sas.replace('/shared?', '/private?'))).status).toBe(
      403
    );
    const expired = await client.generateSasUrl({
      permissions: blobSdk.BlobSASPermissions.parse('r'),
      expiresOn: new Date(Date.now() - 60000),
    });
    expect((await fetch(expired)).status).toBe(403);
    await container.delete();
  } finally {
    await server.stop();
  }
});

test('TLS with a local trust anchor and opt-in emulator OAuth validates token claims', async () => {
  const path = await mkdtemp('build/tls-');
  const cert = path + '/cert.pem',
    key = path + '/key.pem';
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-noenc',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' }
  );
  const ca = await readFile(cert);
  const server = await startServer(
    '--cert',
    cert,
    '--key',
    key,
    '--oauth',
    'BASIC'
  );
  try {
    const put = async (aud: string) => {
      const now = Math.floor(Date.now() / 1000);
      const token = [
        '{"alg":"HS256","typ":"JWT"}',
        JSON.stringify({
          nbf: now - 10,
          iat: now - 10,
          exp: now + 3600,
          iss: 'https://sts.windows.net/demo/',
          aud,
        }),
        'emulator',
      ]
        .map((v) => Buffer.from(v).toString('base64url'))
        .join('.');
      const req = request({
        hostname: '127.0.0.1',
        port: server.port,
        ca,
        method: 'PUT',
        path: '/devstoreaccount1/private?restype=container',
        headers: { Authorization: 'Bearer ' + token },
      });
      req.end();
      const [res] = await once(req, 'response');
      res.resume();
      return res.statusCode;
    };
    expect(await put('https://wrong.invalid')).toBe(403);
    expect(await put('https://storage.azure.com')).toBe(201);
  } finally {
    await server.stop();
    await rm(path, { recursive: true });
  }
});

test('unknown OAuth configuration refuses startup without disclosing the value', () => {
  const argv =
    process.env.FASRITE_WINE === '1'
      ? ['wine', 'build/windows/fasrite.exe']
      : [testPath('fasrite')];
  const level = 'unrecognized-private-setting';
  let reason = '';
  try {
    execFileSync(argv[0], [...argv.slice(1), '--oauth', level], {
      stdio: 'pipe',
      timeout: 5000,
    });
  } catch (e) {
    reason = String((e as { stderr: Buffer }).stderr);
  }
  expect(reason).toContain('Unknown OAuth level');
  expect(reason).not.toContain(level);
});

test('PFX credentials authenticate HTTPS and invalid passwords never start HTTP', async () => {
  const root = await mkdtemp('build/pfx-');
  const cert = root + '/cert.pem',
    key = root + '/key.pem',
    pfx = root + '/credentials.pfx';
  const password = 'test-credential-123';
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-noenc',
        '-keyout',
        key,
        '-out',
        cert,
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
      ],
      { stdio: 'ignore' }
    );
    execFileSync(
      'openssl',
      [
        'pkcs12',
        '-export',
        '-in',
        cert,
        '-inkey',
        key,
        '-out',
        pfx,
        '-passout',
        'env:TEST_PFX_PASS',
      ],
      { env: { ...process.env, TEST_PFX_PASS: password }, stdio: 'ignore' }
    );
    const otherKey = root + '/other-key.pem';
    execFileSync('openssl', ['genrsa', '-out', otherKey, '2048'], {
      stdio: 'ignore',
    });
    await expect(
      startServer('--cert', cert, '--key', otherKey)
    ).rejects.toThrow('Server startup failed');
    await expect(
      startServer('--cert', pfx, '--pwd', 'bad-password')
    ).rejects.toThrow('Server startup failed');
    const log = root + '/debug.log';
    const s = await startServer(
      '--cert',
      pfx,
      '--pwd',
      password,
      '--oauth',
      'basic',
      '--debug',
      log
    );
    try {
      const req = request({
        hostname: '127.0.0.1',
        port: s.port,
        ca: await readFile(cert),
        path: '/devstoreaccount1/private?sig=hidden-token',
      });
      req.end();
      const [res] = await once(req, 'response');
      res.resume();
      expect(res.statusCode).toBe(403);
    } finally {
      await s.stop();
    }
    expect(await readFile(log, 'utf8')).not.toMatch(
      /test-credential-123|bad-password|hidden-token|PRIVATE KEY/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
