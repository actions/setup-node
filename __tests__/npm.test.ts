import {afterEach, beforeEach, describe, expect, it, jest} from '@jest/globals';
import {createHash} from 'crypto';
import fs from 'fs';
import path from 'path';

jest.unstable_mockModule('@actions/core', () => ({info: jest.fn()}));
jest.unstable_mockModule('@actions/exec', () => ({
  exec: jest.fn(),
  getExecOutput: jest.fn()
}));
jest.unstable_mockModule('@actions/tool-cache', () => ({
  downloadTool: jest.fn()
}));

const exec = await import('@actions/exec');
const tc = await import('@actions/tool-cache');
const {installNpm} = await import('../src/npm.js');

describe('installNpm', () => {
  const version = '12.0.2';
  const contents = 'npm tarball';
  const sha512 = createHash('sha512').update(contents).digest('hex');
  let archive: string;

  beforeEach(() => {
    archive = '';
    jest
      .mocked(tc.downloadTool)
      .mockImplementation(async (_url, destination) => {
        if (!destination) {
          throw new Error('Missing download destination');
        }
        archive = destination;
        await fs.promises.writeFile(destination, contents);
        return destination;
      });
    jest.mocked(exec.exec).mockResolvedValue(0);
    jest.mocked(exec.getExecOutput).mockResolvedValue({
      stdout: `${version}\n`,
      stderr: '',
      exitCode: 0
    });
  });

  afterEach(() => {
    jest.resetAllMocks();
  });

  it('verifies and installs the requested npm version, then removes the archive', async () => {
    await installNpm(version, sha512.toUpperCase());

    expect(tc.downloadTool).toHaveBeenCalledWith(
      `https://registry.npmjs.org/npm/-/npm-${version}.tgz`,
      archive
    );
    expect(exec.exec).toHaveBeenCalledWith('npm', [
      'install',
      '--global',
      '--ignore-scripts',
      archive
    ]);
    expect(exec.getExecOutput).toHaveBeenCalledWith('npm', ['--version'], {
      silent: true
    });
    expect(fs.existsSync(path.dirname(archive))).toBe(false);
  });

  it.each(['12', '^12.0.2', '../12.0.2'])(
    'rejects a non-exact version: %s',
    async invalidVersion => {
      await expect(installNpm(invalidVersion, sha512)).rejects.toThrow(
        'npm-version must be an exact semantic version'
      );
      expect(tc.downloadTool).not.toHaveBeenCalled();
    }
  );

  it('rejects an invalid checksum before downloading', async () => {
    await expect(installNpm(version, 'invalid')).rejects.toThrow(
      'npm-sha512 must be a SHA-512 checksum in hexadecimal'
    );
    expect(tc.downloadTool).not.toHaveBeenCalled();
  });

  it('does not install an archive with a mismatched checksum', async () => {
    await expect(installNpm(version, 'a'.repeat(128))).rejects.toThrow(
      `SHA-512 checksum mismatch for npm ${version}`
    );
    expect(exec.exec).not.toHaveBeenCalled();
    expect(fs.existsSync(path.dirname(archive))).toBe(false);
  });

  it('cleans up and reports a download failure', async () => {
    jest
      .mocked(tc.downloadTool)
      .mockImplementation(async (_url, destination) => {
        if (!destination) {
          throw new Error('Missing download destination');
        }
        archive = destination;
        throw new Error('download failed');
      });

    await expect(installNpm(version, sha512)).rejects.toThrow(
      'download failed'
    );
    expect(exec.exec).not.toHaveBeenCalled();
    expect(fs.existsSync(path.dirname(archive))).toBe(false);
  });

  it('cleans up and reports an installation failure', async () => {
    jest.mocked(exec.exec).mockRejectedValue(new Error('install failed'));

    await expect(installNpm(version, sha512)).rejects.toThrow('install failed');
    expect(exec.getExecOutput).not.toHaveBeenCalled();
    expect(fs.existsSync(path.dirname(archive))).toBe(false);
  });

  it('fails and cleans up if the installed version does not match', async () => {
    jest.mocked(exec.getExecOutput).mockResolvedValue({
      stdout: '11.0.0\n',
      stderr: '',
      exitCode: 0
    });

    await expect(installNpm(version, sha512)).rejects.toThrow(
      `Installed npm version does not match ${version}`
    );
    expect(fs.existsSync(path.dirname(archive))).toBe(false);
  });
});
