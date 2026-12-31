// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { artifacts, npmTargets, type Target } from './targets.ts';

const output = (tool: string, ...args: string[]) =>
  execFileSync(tool, args, { encoding: 'utf8' }).trim();

const checkPackage = (
  path: string,
  format: string,
  t: Target | null,
  version: string,
  revision: string
) => {
  if (format === 'deb') {
    const control = output(
      'dpkg-deb',
      '-f',
      path,
      'Package',
      'Version',
      'Architecture'
    );
    assert.equal(
      control,
      [
        'Package: fasrite',
        'Version: ' + version,
        'Architecture: ' + t!.deb,
      ].join('\n'),
      path
    );
  }
  if (format !== 'npm') return;
  const pkg = JSON.parse(output('tar', '-xOf', path, 'package/package.json'));
  assert.equal(pkg.version, version, path);
  assert.equal(pkg.git.commit.hash, revision, path);
  assert.equal(pkg.name, 'fasrite');
  assert.equal(pkg.bin.fasrite, 'fasrite.mjs');
  assert.equal(pkg.optionalDependencies, undefined);
  const bundled = output('tar', '-tf', path)
    .split('\n')
    .filter((file) => file.startsWith('package/bin/'));
  const expected = npmTargets.flatMap((target) => {
    const stage = 'build/package/' + target.id + '/stage';
    const root = 'package/bin/' + target.npm;
    return [
      root,
      ...readdirSync(stage, { recursive: true }).map(
        (file) => root + '/' + file
      ),
    ];
  });
  assert.deepEqual(bundled.sort(), expected.sort(), path);
};

/** Verify local image metadata and its mapping to the distribution manifest.
 * @param images Selected Linux image builds.
 * @param version Generated version used in the image tag.
 * @param revision Source revision recorded by the Containerfile.
 * @returns The platform, local tag and manifest digest for each image.
 */
export const inspectImages = (
  images: Target[],
  version: string,
  revision: string
) => {
  const tag = 'localhost/fasrite:' + version;
  const list =
    images.length > 1
      ? JSON.parse(output('podman', 'manifest', 'inspect', tag)).manifests
      : undefined;
  if (list) assert.equal(list.length, images.length);
  const entries = images.map((t) => {
    const ref = tag + '-' + t.cpu;
    const [info] = JSON.parse(output('podman', 'image', 'inspect', ref));
    const [os, arch] = t.oci!.split('/');
    assert.equal(info.Os, os, ref);
    assert.equal(info.Architecture, arch, ref);
    assert.equal(info.Labels['org.opencontainers.image.version'], version, ref);
    assert.equal(
      info.Labels['org.opencontainers.image.revision'],
      revision,
      ref
    );
    let digest: string = info.Digest;
    if (list) {
      // The local store may retain both OCI and Docker encodings of an
      // image. Record the exact digest referenced by this manifest list.
      const match = list.find(
        ({
          platform: p,
        }: {
          platform: { os: string; architecture: string; variant?: string };
        }) =>
          [
            p.os,
            p.architecture,
            p.architecture === 'arm' ? p.variant : undefined,
          ]
            .filter(Boolean)
            .join('/') === t.oci
      );
      assert(match, t.oci + ' missing from ' + tag);
      digest = match.digest;
      assert(
        info.Digest === digest ||
          info.RepoDigests.some((r: string) => r.endsWith('@' + digest)),
        ref
      );
    }
    assert.match(digest, /^sha256:[\da-f]{64}$/);
    return { platform: t.oci, ref, digest };
  });
  assert.equal(
    new Set(entries.map((entry) => entry.digest)).size,
    images.length
  );
  return entries;
};

/** Validate a freshly built release before replacing the previous output.
 * @param dir Temporary output directory.
 * @param builds Requested build matrix.
 * @param version Generated fasrite version.
 * @param revision Git commit at the start of packaging.
 * @param images Verified container images.
 */
export const recordRelease = (
  dir: string,
  builds: Target[],
  version: string,
  revision: string,
  images: ReturnType<typeof inspectImages>
) => {
  assert.equal(
    output('git', 'rev-parse', 'HEAD'),
    revision,
    'Source revision changed during packaging'
  );
  const expected = artifacts(builds, version);
  assert.deepEqual(readdirSync(dir).sort(), expected.map((f) => f.name).sort());
  const sha256 = (name: string) =>
    createHash('sha256')
      .update(readFileSync(dir + '/' + name))
      .digest('hex');
  const glibc = (t: Target) =>
    t.os === 'linux'
      ? readFileSync('build/package/' + t.id + '/glibc', 'utf8').trim()
      : undefined;
  const files = expected.map(({ name, format, target }) => {
    checkPackage(dir + '/' + name, format, target, version, revision);
    return {
      name,
      format,
      target: target?.id ?? 'cli',
      os: target?.os,
      cpu: target?.cpu,
      glibc: target && format !== 'deb' ? glibc(target) : undefined,
      binaries:
        format === 'npm'
          ? npmTargets.map((t) => ({
              platform: t.npm,
              target: t.id,
              glibc: glibc(t),
            }))
          : undefined,
      sha256: sha256(name),
    };
  });
  const manifest =
    images.length > 1 ? 'localhost/fasrite:' + version : undefined;
  writeFileSync(
    dir + '/manifest.json',
    JSON.stringify({ version, revision, files, manifest, images }, null, 2) +
      '\n'
  );
  writeFileSync(
    dir + '/SHA256SUMS',
    [...files, { name: 'manifest.json', sha256: sha256('manifest.json') }]
      .map((f) => f.sha256 + '  ' + f.name + '\n')
      .join('')
  );
  console.log(
    'fasrite',
    version,
    revision,
    files.length,
    'packages,',
    images.length,
    'images'
  );
};
