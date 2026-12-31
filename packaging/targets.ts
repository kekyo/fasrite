// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

/** Base images identify the distribution and release of the deb packages. */
export const linuxBases: Readonly<Record<string, string>> = {
  trixie: 'debian:trixie',
  noble: 'ubuntu:24.04',
  resolute: 'ubuntu:26.04',
};

/** Portable archive format for each operating system. */
export const portableFormats = { linux: 'tar-gz', windows: 'zip' } as const;

const platforms = [
  {
    os: 'linux',
    cpu: 'amd64',
    deb: 'amd64',
    arch: 'x86_64',
    npm: 'linux-x64',
    oci: 'linux/amd64',
  },
  {
    os: 'linux',
    cpu: 'arm64',
    deb: 'arm64',
    arch: 'aarch64',
    npm: 'linux-arm64',
    oci: 'linux/arm64',
  },
  {
    os: 'linux',
    cpu: 'armv7l',
    deb: 'armhf',
    arch: 'armhf',
    npm: null,
    oci: 'linux/arm/v7',
  },
  {
    os: 'linux',
    cpu: 'riscv64',
    deb: 'riscv64',
    arch: null,
    npm: null,
    oci: 'linux/riscv64',
  },
  { os: 'linux', cpu: 'i686', deb: 'i386', arch: 'i686', npm: null, oci: null },
  {
    os: 'windows',
    cpu: 'x86_64',
    deb: null,
    arch: null,
    npm: 'win32-x64',
    oci: null,
  },
  {
    os: 'windows',
    cpu: 'x86',
    deb: null,
    arch: null,
    npm: 'win32-ia32',
    oci: null,
  },
] as const;

/** Build inputs shared by all formats for one OS, CPU and distribution. */
export type Target = (typeof platforms)[number] & {
  /** Distribution codename or windows. */
  dist: string;
  /** Unique build directory key. */
  id: string;
  /** Formats available from this build. */
  formats: string[];
};

/** Supported builds, in release order. */
export const targets: Target[] = platforms.flatMap((p) => {
  const dists =
    p.os === 'windows'
      ? ['windows']
      : p.deb === 'i386'
        ? ['trixie']
        : ['trixie', 'noble', 'resolute'];
  return dists.map((dist) => {
    const formats = p.deb ? ['deb'] : ['nsis'];
    if (dist === dists[0]) {
      formats.push(portableFormats[p.os]);
      if (p.arch) formats.push('appimage');
      if (p.npm) formats.push('npm');
      if (p.oci) formats.push('image');
    }
    return { ...p, dist, id: dist + '-' + p.cpu, formats };
  });
});

/** Native builds bundled together in the fasrite npm archive. */
export const npmTargets = targets.filter((t) => t.formats.includes('npm'));

/** Filter the release matrix, rejecting requests with no deliverable.
 * @param format Package kind, stage or all.
 * @param os OS filter or empty.
 * @param cpu Processor filter or empty.
 * @param dist Codename filter or empty.
 * @returns Matching builds.
 */
export const select = (
  format: string,
  os: string,
  cpu: string,
  dist: string
) => {
  const selected = targets.filter(
    (t) =>
      (!os || t.os === os) &&
      (!cpu || t.cpu === cpu) &&
      (!dist || t.dist === dist) &&
      (format === 'stage' || format === 'all' || t.formats.includes(format))
  );
  if (!selected.length)
    throw Error(
      `Unsupported target: ${format} OS=${os} CPU=${cpu} DIST=${dist}`
    );
  return selected;
};

/** Enumerate the files in a release. The npm archive contains every supported runtime.
 * @param builds Selected OS, CPU and distribution combinations.
 * @param version Generated fasrite version.
 * @returns Files and the build that supplies each executable.
 */
export const artifacts = (builds: Target[], version: string) => {
  const files: { name: string; format: string; target: Target | null }[] = [];
  for (const target of builds) {
    const { dist, os, cpu, deb, formats } = target;
    const base = ['fasrite', version, os, cpu].join('-');
    const names = {
      deb:
        ['fasrite', version, linuxBases[dist]?.replace(':', '-'), deb].join(
          '-'
        ) + '.deb',
      'tar-gz': base + '.tar.gz',
      zip: base + '.zip',
      appimage: base + '.AppImage',
      nsis: base + '-setup.exe',
    };
    for (const [format, name] of Object.entries(names))
      if (formats.includes(format)) files.push({ name, format, target });
  }
  if (builds.some((t) => t.formats.includes('npm')))
    files.push({
      name: 'fasrite-' + version + '.tgz',
      format: 'npm',
      target: null,
    });
  return files;
};
