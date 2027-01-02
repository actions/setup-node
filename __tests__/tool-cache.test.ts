import {afterEach, beforeEach, describe, expect, it, jest} from '@jest/globals';
import {execFileSync} from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {HttpClient} from '@actions/http-client';
import * as tc from '@actions/tool-cache';

// Keep the real toolkit for extraction, cache lookups and the copy fallback.
const downloadTool = jest.fn<typeof tc.downloadTool>();
const getManifestFromRepo = jest.fn<typeof tc.getManifestFromRepo>();
const cacheDir = jest.fn(tc.cacheDir);
const extractTar = jest.fn(tc.extractTar);
jest.unstable_mockModule('@actions/tool-cache', () => ({
  ...tc,
  downloadTool,
  getManifestFromRepo,
  cacheDir,
  extractTar
}));
const {default: OfficialBuilds} =
  await import('../src/distributions/official_builds/official_builds.js');

const describePosix = process.platform === 'win32' ? describe.skip : describe;

describePosix('caching Node.js tar archives', () => {
  const version = '24.1.2';
  const arch = 'armv7l';
  const release = 'https://releases.invalid/node.tar.gz';
  let root: string;
  let versions: string;
  let entry: string;

  function install(forceMirror = false, architecture = 'arm') {
    return new OfficialBuilds({
      versionSpec: '24.x',
      arch: architecture,
      stable: true,
      allowAlpha: false,
      checkLatest: false,
      mirror: 'https://mirror.invalid',
      mirrorToken: '',
      forceMirror
    }).setupNodeJs();
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-node-'));
    const cache = path.join(root, 'tool cache');
    versions = path.join(cache, 'node');
    entry = path.join(versions, version, arch);
    jest.replaceProperty(process, 'env', {
      ...process.env,
      RUNNER_TEMP: path.join(root, 'temp'),
      RUNNER_TOOL_CACHE: cache,
      GITHUB_PATH: path.join(root, 'path')
    });
    fs.writeFileSync(process.env.GITHUB_PATH!, '');
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true);

    const dist = path.join(root, 'dist');
    const bin = path.join(dist, 'bin');
    fs.mkdirSync(bin, {recursive: true});
    fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\necho v${version}\n`, {
      mode: 0o755
    });
    fs.symlinkSync('../bin/node', path.join(bin, 'npm'));
    fs.writeFileSync(path.join(dist, 'LICENSE'), 'Node.js');
    downloadTool.mockImplementation(async url => {
      // The manifest archives start with "./", while nodejs.org uses a named directory.
      const archive = path.join(root, crypto.randomUUID());
      const source = url === release ? [dist, '.'] : [root, 'dist'];
      execFileSync('tar', ['czf', archive, '-C', ...source]);
      return archive;
    });
    getManifestFromRepo.mockResolvedValue([
      {
        version: `v${version}`,
        stable: true,
        release_url: '',
        files: [
          {
            filename: 'node.tar.gz',
            platform: os.platform(),
            arch,
            download_url: release
          }
        ]
      }
    ]);
    jest.spyOn(HttpClient.prototype, 'getJson').mockResolvedValue({
      statusCode: 200,
      headers: {},
      result: [
        {
          version: `v${version}`,
          files: [
            `linux-${arch}`,
            `osx-${arch}-tar`,
            'linux-x64',
            'osx-x64-tar'
          ]
        }
      ]
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, {recursive: true, force: true});
  });

  it.each([false, true])(
    'publishes the whole version in one rename (force-mirror: %s)',
    async forceMirror => {
      const rename = fs.promises.rename;
      let visibleBeforeRename: string[] | undefined;
      let visibleAfterRename: string | undefined;
      let stagedInode: number | undefined;
      jest
        .spyOn(fs.promises, 'rename')
        .mockImplementation(async (source, dest) => {
          visibleBeforeRename = tc.findAllVersions('node', arch);
          stagedInode = fs.statSync(
            path.join(String(source), arch, 'bin', 'node')
          ).ino;
          await rename(source, dest);
          visibleAfterRename = tc.find('node', version, arch);
        });

      await install(forceMirror);

      const staging = path.dirname(extractTar.mock.calls[0][1]!);
      expect(path.dirname(staging)).toBe(versions);
      expect(path.basename(staging)).toMatch(/^\./);
      expect(visibleBeforeRename).toEqual([]);
      expect(visibleAfterRename).toBe(entry);
      expect(fs.readdirSync(versions)).toEqual([version]);
      expect(cacheDir).not.toHaveBeenCalled();
      expect(getManifestFromRepo).toHaveBeenCalledTimes(forceMirror ? 0 : 1);
      expect(downloadTool.mock.calls[0][0]).toBe(
        forceMirror
          ? `https://mirror.invalid/dist/v${version}/node-v${version}-${os.platform()}-${arch}.tar.gz`
          : release
      );
      expect(tc.find('node', '24.x', arch)).toBe(entry);
      expect(fs.readFileSync(`${entry}.complete`, 'utf8')).toBe('');
      expect(fs.statSync(path.join(entry, 'bin', 'node')).ino).toBe(
        stagedInode
      );
      expect(fs.readlinkSync(path.join(entry, 'bin', 'npm'))).toBe(
        '../bin/node'
      );
      expect(fs.readFileSync(path.join(entry, 'LICENSE'), 'utf8')).toBe(
        'Node.js'
      );
      expect(fs.statSync(path.dirname(entry)).mode).toBe(
        fs.statSync(path.join(root, 'dist')).mode
      );
      expect(fs.readFileSync(process.env.GITHUB_PATH!, 'utf8').trim()).toBe(
        path.join(entry, 'bin')
      );

      await install(forceMirror);
      expect(downloadTool).toHaveBeenCalledTimes(1);
      expect(extractTar).toHaveBeenCalledTimes(1);
    }
  );

  it.each([false, true])(
    'reuses a concurrent install (cleanup fails: %s)',
    async cleanupFails => {
      // Let another installer publish after the existence check, just before rename.
      const rename = fs.promises.rename;
      jest
        .spyOn(fs.promises, 'rename')
        .mockImplementationOnce(async (source, dest) => {
          await install();
          if (cleanupFails) {
            jest
              .spyOn(fs.promises, 'rm')
              .mockRejectedValueOnce(new Error('read-only directory'));
          }
          await rename(source, dest);
        });
      await install(true);
      expect(extractTar).toHaveBeenCalledTimes(2);
      expect(cacheDir).not.toHaveBeenCalled();
      expect(tc.find('node', version, arch)).toBe(entry);
      if (cleanupFails) {
        expect(process.stdout.write).toHaveBeenCalledWith(
          expect.stringContaining('::warning::Could not remove')
        );
      } else {
        expect(fs.readdirSync(versions)).toEqual([version]);
      }
    }
  );

  it('keeps both architectures when they are installed concurrently', async () => {
    await Promise.all([install(), install(true, 'x64')]);
    expect(cacheDir).toHaveBeenCalledTimes(1);
    expect(tc.find('node', version, arch)).toBe(entry);
    expect(tc.find('node', version, 'x64')).toBe(
      path.join(path.dirname(entry), 'x64')
    );
    expect(fs.readdirSync(versions)).toEqual([version]);
  });

  it.each(['EXDEV', 'ENOTSUP'])('falls back to copying on %s', async code => {
    jest
      .spyOn(fs.promises, 'rename')
      .mockRejectedValueOnce(Object.assign(new Error(code), {code}));
    await install(true);
    expect(cacheDir).toHaveBeenCalledTimes(1);
    expect(tc.find('node', version, arch)).toBe(entry);
    expect(fs.readlinkSync(path.join(entry, 'bin', 'npm'))).toBe('../bin/node');
    expect(fs.readdirSync(versions)).toEqual([version]);
  });

  it('uses the toolkit without touching a staging directory it did not create', async () => {
    const id = '12345678-1234-4123-8123-123456789abc';
    jest.spyOn(crypto, 'randomUUID').mockReturnValue(id);
    const occupied = path.join(versions, `.setup-node-${id}`);
    fs.mkdirSync(occupied, {recursive: true});
    fs.writeFileSync(path.join(occupied, 'keep'), 'in use');

    await install(true);
    expect(extractTar.mock.calls[0][1]).toBeUndefined();
    expect(cacheDir).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(occupied, 'keep'), 'utf8')).toBe('in use');
    expect(tc.find('node', version, arch)).toBe(entry);
  });

  it('preserves a pre-created empty version directory and its permissions', async () => {
    const versionDir = path.dirname(entry);
    fs.mkdirSync(versionDir, {recursive: true});
    fs.chmodSync(versionDir, 0o750);
    const {ino, mode} = fs.statSync(versionDir);
    await install();
    expect(extractTar.mock.calls[0][1]).toBeUndefined();
    expect(fs.statSync(versionDir)).toMatchObject({ino, mode});
    expect(tc.find('node', version, arch)).toBe(entry);
  });

  it.each(['directory', 'marker'])(
    'repairs a stale %s and keeps other architectures',
    async stale => {
      const other = path.join(path.dirname(entry), 'x64');
      fs.mkdirSync(other, {recursive: true});
      fs.writeFileSync(`${other}.complete`, '');
      if (stale === 'directory') {
        fs.mkdirSync(entry);
        fs.writeFileSync(path.join(entry, 'partial'), '');
      } else {
        fs.writeFileSync(`${entry}.complete`, 'stale');
      }

      await install();
      expect(cacheDir).toHaveBeenCalledTimes(1);
      expect(tc.find('node', version, 'x64')).toBe(other);
      expect(tc.find('node', version, arch)).toBe(entry);
      expect(fs.existsSync(path.join(entry, 'partial'))).toBe(false);
      expect(fs.readFileSync(`${entry}.complete`, 'utf8')).toBe('');
    }
  );

  it('removes partial extractions and allows a retry', async () => {
    extractTar.mockImplementationOnce(async (_archive, dest) => {
      fs.mkdirSync(dest!, {recursive: true});
      fs.writeFileSync(path.join(dest!, 'partial'), '');
      throw new Error('incomplete archive');
    });
    await expect(install(true)).rejects.toThrow('incomplete archive');
    expect(cacheDir).not.toHaveBeenCalled();
    expect(fs.readdirSync(versions)).toEqual([]);

    await install(true);
    expect(tc.find('node', version, arch)).toBe(entry);
    expect(fs.readdirSync(versions)).toEqual([version]);
  });

  it('does not move the version if staging its marker fails', async () => {
    jest
      .spyOn(fs.promises, 'writeFile')
      .mockRejectedValueOnce(new Error('marker failed'));
    const rename = jest.spyOn(fs.promises, 'rename');
    cacheDir.mockRejectedValueOnce(new Error('copy failed'));

    await expect(install(true)).rejects.toThrow('copy failed');
    expect(rename).not.toHaveBeenCalled();
    expect(tc.find('node', version, arch)).toBe('');
    expect(fs.readdirSync(versions)).toEqual([]);
  });
});
