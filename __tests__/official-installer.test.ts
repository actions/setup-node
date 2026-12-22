import {
  jest,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  afterAll
} from '@jest/globals';
import {fileURLToPath} from 'url';
import fs from 'fs';
import cp from 'child_process';
import osm from 'os';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nodeVersionsManifestUrl =
  'https://raw.githubusercontent.com/actions/node-versions/main/versions-manifest.json';

// Mock @actions modules before importing anything that depends on them
jest.unstable_mockModule('@actions/core', () => ({
  info: jest.fn(),
  warning: jest.fn(),
  debug: jest.fn(),
  error: jest.fn(),
  notice: jest.fn(),
  setFailed: jest.fn(),
  setOutput: jest.fn(),
  getInput: jest.fn(),
  getBooleanInput: jest.fn(),
  getMultilineInput: jest.fn(),
  addPath: jest.fn(),
  exportVariable: jest.fn(),
  saveState: jest.fn(),
  getState: jest.fn(),
  setSecret: jest.fn(),
  isDebug: jest.fn(() => false),
  startGroup: jest.fn(),
  endGroup: jest.fn(),
  group: jest.fn((_name: string, fn: () => Promise<unknown>) => fn()),
  toPlatformPath: jest.fn((p: string) => p),
  toWin32Path: jest.fn((p: string) => p),
  toPosixPath: jest.fn((p: string) => p)
}));

jest.unstable_mockModule('@actions/io', () => ({
  which: jest.fn(),
  mkdirP: jest.fn(),
  rmRF: jest.fn(),
  mv: jest.fn(),
  cp: jest.fn()
}));

jest.unstable_mockModule('@actions/tool-cache', () => ({
  find: jest.fn(),
  findAllVersions: jest.fn(),
  downloadTool: jest.fn(),
  extractTar: jest.fn(),
  extractZip: jest.fn(),
  extractXar: jest.fn(),
  extract7z: jest.fn(),
  cacheDir: jest.fn(),
  cacheFile: jest.fn(),
  getManifestFromRepo: jest.fn(),
  findFromManifest: jest.fn(),
  HTTPError: class HTTPError extends Error {
    readonly httpStatusCode: number;
    constructor(httpStatusCode?: number) {
      super(`Unexpected HTTP response: ${httpStatusCode}`);
      this.httpStatusCode = httpStatusCode ?? 0;
    }
  }
}));

const _mockGetJson = jest.fn();
jest.unstable_mockModule('@actions/http-client', () => ({
  HttpClient: jest.fn().mockImplementation(() => ({
    getJson: _mockGetJson
  }))
}));

jest.unstable_mockModule('@actions/exec', () => ({
  exec: jest.fn(),
  getExecOutput: jest.fn()
}));

jest.unstable_mockModule('@actions/cache', () => ({
  saveCache: jest.fn(),
  restoreCache: jest.fn(),
  isFeatureAvailable: jest.fn()
}));

// Pre-import real authutil before mocking
const realAuth = await import('../src/authutil.js');
jest.unstable_mockModule('../src/authutil.js', () => ({
  ...realAuth,
  configAuthentication: jest.fn()
}));

// Dynamic imports after mocking
const core = await import('@actions/core');
const io = await import('@actions/io');
const tc = await import('@actions/tool-cache');
const httpm = await import('@actions/http-client');
const exec = await import('@actions/exec');
const cache = await import('@actions/cache');
const main = await import('../src/main.js');
const auth = await import('../src/authutil.js');
const {default: OfficialBuilds} =
  await import('../src/distributions/official_builds/official_builds.js');

const {default: nodeTestManifest} = await import(
  './data/versions-manifest.json',
  {with: {type: 'json'}}
);
const {default: nodeTestDist} = await import('./data/node-dist-index.json', {
  with: {type: 'json'}
});
const {default: nodeTestDistNightly} = await import(
  './data/node-nightly-index.json',
  {with: {type: 'json'}}
);
const {default: nodeTestDistRc} = await import('./data/node-rc-index.json', {
  with: {type: 'json'}
});
const {default: nodeV8CanaryTestDist} = await import(
  './data/v8-canary-dist-index.json',
  {with: {type: 'json'}}
);

import type {INodeVersion} from '../src/distributions/base-models.js';
import type {IToolRelease} from '@actions/tool-cache';

function useRetryTimers() {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });
}

async function runWithRetries() {
  const setup = main.run();
  await jest.runAllTimersAsync();
  await setup;
}

describe('setup-node', () => {
  let build: InstanceType<typeof OfficialBuilds>;
  let inputs = {} as any;
  let os = {} as any;

  let inSpy: jest.Mock;
  let findSpy: jest.Mock;
  let findAllVersionsSpy: jest.Mock;
  let cnSpy: jest.SpiedFunction<typeof process.stdout.write>;
  let logSpy: jest.Mock;
  let warningSpy: jest.Mock;
  let addPathSpy: jest.Mock;
  let setFailedSpy: jest.Mock;
  let getManifestSpy: jest.Mock;
  let platSpy: jest.SpiedFunction<typeof osm.platform>;
  let archSpy: jest.SpiedFunction<typeof osm.arch>;
  let dlSpy: jest.Mock;
  let exSpy: jest.Mock;
  let cacheSpy: jest.Mock;
  let dbgSpy: jest.Mock;
  let whichSpy: jest.Mock;
  let existsSpy: jest.SpiedFunction<typeof fs.existsSync>;
  let readFileSyncSpy: jest.Mock;
  let mkdirpSpy: jest.Mock;
  let execSpy: jest.SpiedFunction<typeof cp.execSync>;
  let authSpy: jest.Mock;
  let isCacheActionAvailable: jest.Mock;
  let getExecOutputSpy: jest.Mock;
  let getJsonSpy: jest.Mock;

  beforeEach(() => {
    // @actions/core
    console.log('::stop-commands::stoptoken'); // Disable executing of runner commands when running tests in actions
    process.env['GITHUB_PATH'] = ''; // Stub out ENV file functionality so we can verify it writes to standard out
    process.env['GITHUB_OUTPUT'] = ''; // Stub out ENV file functionality so we can verify it writes to standard out
    inputs = {};
    inSpy = core.getInput as jest.Mock;
    inSpy.mockImplementation((name: any) => inputs[name]);

    // node
    os = {};
    platSpy = jest.spyOn(osm, 'platform');
    platSpy.mockImplementation(() => os['platform']);
    archSpy = jest.spyOn(osm, 'arch');
    archSpy.mockImplementation(() => os['arch']);
    execSpy = jest.spyOn(cp, 'execSync');

    // @actions/tool-cache
    findSpy = tc.find as jest.Mock;
    findAllVersionsSpy = tc.findAllVersions as jest.Mock;
    dlSpy = tc.downloadTool as jest.Mock;
    exSpy = tc.extractTar as jest.Mock;
    cacheSpy = tc.cacheDir as jest.Mock;
    getManifestSpy = tc.getManifestFromRepo as jest.Mock;

    // Restore findFromManifest after clearMocks.
    // In ESM, the real tc.findFromManifest uses os.platform() from its own
    // module namespace, which jest.spyOn on our os import cannot override.
    // So we provide a minimal reimplementation that uses the test's os var.
    (tc.findFromManifest as jest.Mock).mockImplementation(
      async (versionSpec: any, stable: any, manifest: any, archFilter: any) => {
        const arch = archFilter || os['arch'] || 'x64';
        const plat = os['platform'] || process.platform;
        const semverModule = await import('semver');
        for (const rel of manifest || []) {
          if (
            semverModule.default.satisfies(rel.version, versionSpec, {
              includePrerelease: true
            }) &&
            rel.stable === stable
          ) {
            const file = rel.files.find(
              (f: any) => f.arch === arch && f.platform === plat
            );
            if (file) return {...rel, files: [file]};
          }
        }
        return undefined;
      }
    );

    // http-client
    getJsonSpy = _mockGetJson;
    (httpm.HttpClient as jest.Mock).mockImplementation(() => ({
      getJson: _mockGetJson
    }));

    // io
    whichSpy = io.which as jest.Mock;
    existsSpy = jest.spyOn(fs, 'existsSync');
    mkdirpSpy = io.mkdirP as jest.Mock;

    // @actions/tool-cache
    isCacheActionAvailable = cache.isFeatureAvailable as jest.Mock;

    // disable authentication portion for installer tests
    authSpy = auth.configAuthentication as jest.Mock;
    authSpy.mockImplementation(() => {});

    // gets
    getManifestSpy.mockImplementation(() => <IToolRelease[]>nodeTestManifest);

    getJsonSpy.mockImplementation((url: any) => {
      let res: any;
      if (url === nodeVersionsManifestUrl) {
        throw new Error('Unable to download raw manifest');
      } else if (url.includes('/rc')) {
        res = <INodeVersion[]>nodeTestDistRc;
      } else if (url.includes('/nightly')) {
        res = <INodeVersion[]>nodeTestDistNightly;
      } else {
        res = <INodeVersion[]>nodeTestDist;
      }

      return {result: res};
    });

    // writes
    cnSpy = jest.spyOn(process.stdout, 'write');
    logSpy = core.info as jest.Mock;
    dbgSpy = core.debug as jest.Mock;
    warningSpy = core.warning as jest.Mock;
    addPathSpy = core.addPath as jest.Mock;
    setFailedSpy = core.setFailed as jest.Mock;
    cnSpy.mockImplementation(() => true);
    logSpy.mockImplementation(() => {});
    dbgSpy.mockImplementation(() => {});
    warningSpy.mockImplementation(() => {});

    // @actions/exec
    getExecOutputSpy = exec.getExecOutput as jest.Mock;
    getExecOutputSpy.mockImplementation(async () => ({
      stdout: 'v16.15.0',
      stderr: '',
      exitCode: 0
    }));
  });

  afterEach(() => {
    jest.resetAllMocks();
    jest.clearAllMocks();
    //jest.restoreAllMocks();
  });

  afterAll(async () => {
    console.log('::stoptoken::'); // Re-enable executing of runner commands when running tests in actions
    jest.restoreAllMocks();
  }, 100000);

  //--------------------------------------------------
  // Manifest find tests
  //--------------------------------------------------
  it.each([
    ['12.16.2', 'darwin', '12.16.2', 'Erbium'],
    ['12', 'linux', '12.16.2', 'Erbium'],
    ['10', 'win32', '10.20.1', 'Dubnium'],
    ['*', 'linux', '14.0.0', 'Fermium']
  ])(
    'can find %s from manifest on %s',
    async (versionSpec, platform, expectedVersion, expectedLts) => {
      os.platform = platform;
      os.arch = 'x64';
      const versions: IToolRelease[] | null = await tc.getManifestFromRepo(
        'actions',
        'node-versions',
        'mocktoken'
      );
      expect(versions).toBeDefined();
      const match = await tc.findFromManifest(versionSpec, true, versions);
      expect(match).toBeDefined();
      expect(match?.version).toBe(expectedVersion);
      expect((match as any).lts).toBe(expectedLts);
    }
  );

  //--------------------------------------------------
  // Found in cache tests
  //--------------------------------------------------

  it('finds version in cache with stable true', async () => {
    inputs['node-version'] = '12';
    inputs.stable = 'true';

    const toolPath = path.normalize('/cache/node/12.16.1/x64');
    findSpy.mockImplementation(() => toolPath);
    await main.run();

    expect(logSpy).toHaveBeenCalledWith(`Found in cache @ ${toolPath}`);
  });

  it('finds version in cache with stable not supplied', async () => {
    inputs['node-version'] = '12';

    inSpy.mockImplementation((name: any) => inputs[name]);

    const toolPath = path.normalize('/cache/node/12.16.1/x64');
    findSpy.mockImplementation(() => toolPath);
    await main.run();

    expect(logSpy).toHaveBeenCalledWith(`Found in cache @ ${toolPath}`);
  });

  it('finds version in cache and adds it to the path', async () => {
    inputs['node-version'] = '12';

    inSpy.mockImplementation((name: any) => inputs[name]);

    const toolPath = path.normalize('/cache/node/12.16.1/x64');
    findSpy.mockImplementation(() => toolPath);
    await main.run();

    const expPath = path.join(toolPath, 'bin');
    expect(addPathSpy).toHaveBeenCalledWith(expPath);
  });

  it('handles unhandled find error and reports error', async () => {
    const errMsg = 'unhandled error message';
    inputs['node-version'] = '12';

    findSpy.mockImplementation(() => {
      throw new Error(errMsg);
    });

    await main.run();

    expect(setFailedSpy).toHaveBeenCalledWith(errMsg);
  });

  //--------------------------------------------------
  // Manifest tests
  //--------------------------------------------------

  it('downloads a version from a manifest match', async () => {
    os.platform = 'linux';
    os.arch = 'x64';

    // a version which is in the manifest
    const versionSpec = '12.16.2';
    const resolvedVersion = versionSpec;

    inputs['node-version'] = versionSpec;
    inputs['token'] = 'faketoken';

    const expectedUrl =
      'https://github.com/actions/node-versions/releases/download/12.16.2-20200507.95/node-12.16.2-linux-x64.tar.gz';

    // ... but not in the local cache
    findSpy.mockImplementation(() => '');

    dlSpy.mockImplementation(async () => '/some/temp/path');
    const toolPath = path.normalize('/cache/node/12.16.2/x64');
    exSpy.mockImplementation(async () => '/some/other/temp/path');
    cacheSpy.mockImplementation(async () => toolPath);
    whichSpy.mockImplementation((cmd: any) => {
      return `some/${cmd}/path`;
    });
    getExecOutputSpy.mockImplementation(async (cmd: string) => ({
      stdout:
        cmd === 'node'
          ? `v${resolvedVersion}`
          : cmd === 'npm'
            ? '11.12.1'
            : '4.17.1',
      stderr: '',
      exitCode: 0
    }));

    await main.run();

    const expPath = path.join(toolPath, 'bin');

    expect(getExecOutputSpy).toHaveBeenCalledWith(
      'node',
      ['--version'],
      expect.anything()
    );
    expect(getExecOutputSpy).toHaveBeenCalledWith(
      'npm',
      ['--version'],
      expect.anything()
    );
    expect(getExecOutputSpy).toHaveBeenCalledWith(
      'yarn',
      ['--version'],
      expect.anything()
    );
    expect(dlSpy).toHaveBeenCalled();
    expect(exSpy).toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(
      `Acquiring ${resolvedVersion} - ${os.arch} from ${expectedUrl}`
    );
    expect(logSpy).toHaveBeenCalledWith(
      `Attempting to download ${versionSpec}...`
    );
    expect(addPathSpy).toHaveBeenCalledWith(expPath);
  });

  it('falls back to a version from node dist from mirror', async () => {
    os.platform = 'linux';
    os.arch = 'x64';

    // a version which is not in the manifest but is in node dist
    const versionSpec = '11.15.0';
    const mirror = 'https://my_mirror_url';
    inputs['node-version'] = versionSpec;
    inputs['token'] = 'faketoken';
    inputs['mirror'] = mirror;
    inputs['mirror-token'] = 'faketoken';

    // ... but not in the local cache
    findSpy.mockImplementation(() => '');

    dlSpy.mockImplementation(async () => '/some/temp/path');
    const toolPath = path.normalize('/cache/node/11.15.0/x64');
    exSpy.mockImplementation(async () => '/some/other/temp/path');
    cacheSpy.mockImplementation(async () => toolPath);

    await main.run();

    const expPath = path.join(toolPath, 'bin');

    expect(getManifestSpy).toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(
      `Attempting to download ${versionSpec}...`
    );
    expect(logSpy).toHaveBeenCalledWith(
      `Not found in manifest. Falling back to download directly from ${mirror}`
    );
    expect(dlSpy).toHaveBeenCalled();
    expect(exSpy).toHaveBeenCalled();
    expect(addPathSpy).toHaveBeenCalledWith(expPath);
  });

  it('sends GitHub token to GitHub manifest and release downloads when mirror and mirror-token are set', async () => {
    os.platform = 'linux';
    os.arch = 'x64';

    const versionSpec = '12.16.2';
    inputs['node-version'] = versionSpec;
    inputs['token'] = 'github-secret-token';
    inputs['mirror'] = 'https://my_mirror_url';
    inputs['mirror-token'] = 'mirror-secret-token';

    findSpy.mockImplementation(() => '');
    dlSpy.mockImplementation(async () => '/some/temp/path');
    const toolPath = path.normalize('/cache/node/12.16.2/x64');
    exSpy.mockImplementation(async () => '/some/other/temp/path');
    cacheSpy.mockImplementation(async () => toolPath);

    await main.run();

    expect(getManifestSpy).toHaveBeenCalledWith(
      'actions',
      'node-versions',
      'token github-secret-token',
      'main'
    );
    expect(dlSpy).toHaveBeenCalledWith(
      'https://github.com/actions/node-versions/releases/download/12.16.2-20200507.95/node-12.16.2-linux-x64.tar.gz',
      undefined,
      'token github-secret-token'
    );
  });

  it('sends GitHub token to manifest and mirror-token to mirror when falling back to mirror', async () => {
    os.platform = 'linux';
    os.arch = 'x64';

    const versionSpec = '11.15.0';
    const mirror = 'https://my_mirror_url';
    inputs['node-version'] = versionSpec;
    inputs['token'] = 'github-secret-token';
    inputs['mirror'] = mirror;
    inputs['mirror-token'] = 'mirror-secret-token';

    findSpy.mockImplementation(() => '');
    dlSpy.mockImplementation(async () => '/some/temp/path');
    const toolPath = path.normalize('/cache/node/11.15.0/x64');
    exSpy.mockImplementation(async () => '/some/other/temp/path');
    cacheSpy.mockImplementation(async () => toolPath);

    await main.run();

    expect(getManifestSpy).toHaveBeenCalledWith(
      'actions',
      'node-versions',
      'token github-secret-token',
      'main'
    );
    expect(dlSpy).toHaveBeenCalledWith(
      `${mirror}/dist/v11.15.0/node-v11.15.0-linux-x64.tar.gz`,
      undefined,
      'mirror-secret-token'
    );
  });

  it('falls back to a version from node dist', async () => {
    os.platform = 'linux';
    os.arch = 'x64';

    // a version which is not in the manifest but is in node dist
    const versionSpec = '11.15.0';

    inputs['node-version'] = versionSpec;
    inputs['token'] = 'faketoken';

    // ... but not in the local cache
    findSpy.mockImplementation(() => '');

    dlSpy.mockImplementation(async () => '/some/temp/path');
    const toolPath = path.normalize('/cache/node/11.15.0/x64');
    exSpy.mockImplementation(async () => '/some/other/temp/path');
    cacheSpy.mockImplementation(async () => toolPath);

    await main.run();

    const expPath = path.join(toolPath, 'bin');

    expect(getManifestSpy).toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(
      `Attempting to download ${versionSpec}...`
    );
    expect(logSpy).toHaveBeenCalledWith(
      'Not found in manifest. Falling back to download directly from Node'
    );
    expect(dlSpy).toHaveBeenCalled();
    expect(exSpy).toHaveBeenCalled();
    expect(addPathSpy).toHaveBeenCalledWith(expPath);
  });

  it('does not find a version that does not exist', async () => {
    os.platform = 'linux';
    os.arch = 'x64';

    const versionSpec = '9.99.9';
    inputs['node-version'] = versionSpec;

    findSpy.mockImplementation(() => '');
    await main.run();

    expect(logSpy).toHaveBeenCalledWith(
      'Not found in manifest. Falling back to download directly from Node'
    );
    expect(logSpy).toHaveBeenCalledWith(
      `Attempting to download ${versionSpec}...`
    );
    expect(setFailedSpy).toHaveBeenCalledWith(
      `Unable to find Node version '${versionSpec}' for platform ${os.platform} and architecture ${os.arch}.`
    );
  });

  it('reports a failed download', async () => {
    const errMsg = 'unhandled download message';
    os.platform = 'linux';
    os.arch = 'x64';

    // a version which is in the manifest
    const versionSpec = '12.16.2';
    const resolvedVersion = versionSpec;

    inputs['node-version'] = versionSpec;
    inputs['token'] = 'faketoken';

    findSpy.mockImplementation(() => '');
    dlSpy.mockImplementation(() => {
      throw new Error(errMsg);
    });
    await main.run();

    expect(setFailedSpy).toHaveBeenCalledWith(errMsg);
  });

  it('reports when download failed but version exists', async () => {
    os.platform = 'linux';
    os.arch = 'x64';

    // a version which is not in the manifest but is in node dist
    const versionSpec = '11.15.0';

    inputs['node-version'] = versionSpec;
    inputs['token'] = 'faketoken';

    // ... but not in the local cache
    findSpy.mockImplementation(() => '');

    dlSpy.mockImplementationOnce(async () => {
      throw new tc.HTTPError(404);
    });

    await main.run();

    expect(getManifestSpy).toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(
      `Attempting to download ${versionSpec}...`
    );
    expect(logSpy).toHaveBeenCalledWith(
      'Not found in manifest. Falling back to download directly from Node'
    );
    expect(dlSpy).toHaveBeenCalled();
    expect(warningSpy).toHaveBeenCalledWith(
      `Node version ${versionSpec} for platform ${os.platform} and architecture ${os.arch} was found but failed to download. ` +
        'This usually happens when downloadable binaries are not fully updated at https://nodejs.org/. ' +
        'To resolve this issue you may either fall back to the older version or try again later.'
    );
  });

  it('acquires specified architecture of node', async () => {
    for (const {arch, version, osSpec} of [
      {arch: 'x86', version: '12.16.2', osSpec: 'win32'},
      {arch: 'x86', version: '14.0.0', osSpec: 'win32'}
    ]) {
      os.platform = osSpec;
      os.arch = arch;
      const fileExtension = os.platform === 'win32' ? '7z' : 'tar.gz';
      const platform = {
        linux: 'linux',
        darwin: 'darwin',
        win32: 'win'
      }[os.platform];

      inputs['node-version'] = version;
      inputs['architecture'] = arch;
      inputs['token'] = 'faketoken';

      const expectedUrl =
        arch === 'x64'
          ? `https://github.com/actions/node-versions/releases/download/${version}/node-${version}-${platform}-${arch}.zip`
          : `https://nodejs.org/dist/v${version}/node-v${version}-${platform}-${arch}.${fileExtension}`;

      // ... but not in the local cache
      findSpy.mockImplementation(() => '');

      dlSpy.mockImplementation(async () => '/some/temp/path');
      const toolPath = path.normalize(`/cache/node/${version}/${arch}`);
      exSpy.mockImplementation(async () => '/some/other/temp/path');
      cacheSpy.mockImplementation(async () => toolPath);

      await main.run();
      expect(dlSpy).toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        `Acquiring ${version} - ${arch} from ${expectedUrl}`
      );
    }
  }, 100000);

  describe('check-latest flag', () => {
    it('use local version and dont check manifest if check-latest is not specified', async () => {
      os.platform = 'linux';
      os.arch = 'x64';

      inputs['node-version'] = '12';
      inputs['check-latest'] = 'false';

      const toolPath = path.normalize('/cache/node/12.16.1/x64');
      findSpy.mockReturnValue(toolPath);
      await main.run();

      expect(logSpy).toHaveBeenCalledWith(`Found in cache @ ${toolPath}`);
      expect(logSpy).not.toHaveBeenCalledWith(
        'Attempt to resolve the latest version from manifest...'
      );
      expect(dbgSpy).not.toHaveBeenCalledWith('No manifest cached');
      expect(dbgSpy).not.toHaveBeenCalledWith(
        'Getting manifest from actions/node-versions@main'
      );
    });

    it('check latest version and resolve it from local cache', async () => {
      os.platform = 'linux';
      os.arch = 'x64';

      inputs['node-version'] = '12';
      inputs['check-latest'] = 'true';

      const toolPath = path.normalize('/cache/node/12.16.2/x64');
      findSpy.mockReturnValue(toolPath);
      dlSpy.mockImplementation(async () => '/some/temp/path');
      exSpy.mockImplementation(async () => '/some/other/temp/path');
      cacheSpy.mockImplementation(async () => toolPath);

      await main.run();

      expect(logSpy).toHaveBeenCalledWith(
        'Attempt to resolve the latest version from manifest...'
      );
      expect(dbgSpy).not.toHaveBeenCalledWith('No manifest cached');
      expect(dbgSpy).toHaveBeenCalledWith(
        'Getting manifest from actions/node-versions@main'
      );
      expect(logSpy).toHaveBeenCalledWith("Resolved as '12.16.2'");
      expect(logSpy).toHaveBeenCalledWith(`Found in cache @ ${toolPath}`);
    });

    it('check latest version and install it from manifest', async () => {
      os.platform = 'linux';
      os.arch = 'x64';

      inputs['node-version'] = '12';
      inputs['check-latest'] = 'true';

      findSpy.mockImplementation(() => '');
      dlSpy.mockImplementation(async () => '/some/temp/path');
      const toolPath = path.normalize('/cache/node/12.16.2/x64');
      exSpy.mockImplementation(async () => '/some/other/temp/path');
      cacheSpy.mockImplementation(async () => toolPath);
      const expectedUrl =
        'https://github.com/actions/node-versions/releases/download/12.16.2-20200507.95/node-12.16.2-linux-x64.tar.gz';

      await main.run();

      expect(logSpy).toHaveBeenCalledWith(
        'Attempt to resolve the latest version from manifest...'
      );
      expect(dbgSpy).not.toHaveBeenCalledWith('No manifest cached');
      expect(dbgSpy).toHaveBeenCalledWith(
        'Getting manifest from actions/node-versions@main'
      );
      expect(logSpy).toHaveBeenCalledWith("Resolved as '12.16.2'");
      expect(logSpy).toHaveBeenCalledWith(
        `Acquiring 12.16.2 - ${os.arch} from ${expectedUrl}`
      );
      expect(logSpy).toHaveBeenCalledWith('Extracting ...');
    });

    it('fallback to dist if version if not found in manifest', async () => {
      os.platform = 'linux';
      os.arch = 'x64';

      // a version which is not in the manifest but is in node dist
      const versionSpec = '11';

      inputs['node-version'] = versionSpec;
      inputs['check-latest'] = 'true';
      inputs['token'] = 'faketoken';

      // ... but not in the local cache
      findSpy.mockImplementation(() => '');

      dlSpy.mockImplementation(async () => '/some/temp/path');
      const toolPath = path.normalize('/cache/node/11.11.0/x64');
      exSpy.mockImplementation(async () => '/some/other/temp/path');
      cacheSpy.mockImplementation(async () => toolPath);

      await main.run();

      const expPath = path.join(toolPath, 'bin');

      expect(dlSpy).toHaveBeenCalled();
      expect(exSpy).toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        'Attempt to resolve the latest version from manifest...'
      );
      expect(dbgSpy).not.toHaveBeenCalledWith('No manifest cached');
      expect(dbgSpy).toHaveBeenCalledWith(
        'Getting manifest from actions/node-versions@main'
      );
      expect(logSpy).toHaveBeenCalledWith(
        `Failed to resolve version ${versionSpec} from manifest`
      );
      expect(logSpy).toHaveBeenCalledWith(
        `Attempting to download ${versionSpec}...`
      );
      expect(addPathSpy).toHaveBeenCalledWith(expPath);
    });

    it('fallback to dist if manifest is not available', async () => {
      os.platform = 'linux';
      os.arch = 'x64';

      // a version which is not in the manifest but is in node dist
      const versionSpec = '12';

      inputs['node-version'] = versionSpec;
      inputs['check-latest'] = 'true';
      inputs['token'] = 'faketoken';

      // ... but not in the local cache
      findSpy.mockImplementation(() => '');
      getManifestSpy.mockImplementation(() => {
        throw new Error('Unable to download manifest');
      });

      dlSpy.mockImplementation(async () => '/some/temp/path');
      const toolPath = path.normalize('/cache/node/12.11.0/x64');
      exSpy.mockImplementation(async () => '/some/other/temp/path');
      cacheSpy.mockImplementation(async () => toolPath);

      await main.run();

      const expPath = path.join(toolPath, 'bin');

      expect(dlSpy).toHaveBeenCalled();
      expect(exSpy).toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        'Attempt to resolve the latest version from manifest...'
      );
      expect(logSpy).toHaveBeenCalledWith(
        'Unable to resolve version from manifest...'
      );
      expect(logSpy).toHaveBeenCalledWith(
        `Failed to resolve version ${versionSpec} from manifest`
      );
      expect(logSpy).toHaveBeenCalledWith(
        `Attempting to download ${versionSpec}...`
      );
      expect(addPathSpy).toHaveBeenCalledWith(expPath);
    }, 10000);
  });

  describe('allow-alpha', () => {
    const olderAlpha = '27.0.0-alpha.0.0.9';
    const newestAlpha = '27.0.0-alpha.0.0.10';
    const files = ['linux-x64'];
    let releases: INodeVersion[];

    function expectInstalled(version: string) {
      const toolPath = path.normalize(`/cache/node/${version}/${os.arch}`);
      cacheSpy.mockImplementation(async () => toolPath);
      getExecOutputSpy.mockImplementation(async () => ({
        stdout: `v${version}`,
        stderr: '',
        exitCode: 0
      }));
      return toolPath;
    }

    beforeEach(() => {
      os.platform = 'linux';
      os.arch = 'x64';
      inputs['allow-alpha'] = 'true';
      inputs['node-version'] = '27';
      releases = [
        {version: `v${olderAlpha}`, files},
        {version: `v${newestAlpha}`, files},
        {version: 'v28.0.0-alpha.0.0.0', files},
        {version: 'v26.1.0', files}
      ];
      getJsonSpy.mockImplementation(async () => ({result: releases}));
      findSpy.mockReturnValue('');
      dlSpy.mockImplementation(async () => '/some/temp/path');
      exSpy.mockImplementation(async () => '/some/extracted/path');
    });

    it.each([
      '27',
      '27.x',
      '27.0',
      '27.0.0',
      '^27.0.0',
      '~27.0.0',
      '>=27.0.0 <28.0.0'
    ])('selects the newest matching alpha for %s', async versionSpec => {
      inputs['node-version'] = versionSpec;
      expectInstalled(newestAlpha);

      await main.run();

      expect(setFailedSpy).not.toHaveBeenCalled();
      expect(dlSpy).toHaveBeenCalledWith(
        `https://nodejs.org/dist/v${newestAlpha}/node-v${newestAlpha}-linux-x64.tar.gz`,
        undefined,
        undefined
      );
    });

    it.each(['27', '27.0.0'])(
      'prefers a stable release for %s over a newer alpha',
      async versionSpec => {
        inputs['node-version'] = versionSpec;
        releases.push({version: 'v27.0.0', files});
        expectInstalled('27.0.0');

        await main.run();

        expect(setFailedSpy).not.toHaveBeenCalled();
        expect(cacheSpy).toHaveBeenCalledWith(
          '/some/extracted/path',
          'node',
          '27.0.0',
          'x64'
        );
      }
    );

    it.each([undefined, 'false'])(
      'does not select an alpha and suggests the input when allow-alpha is %s',
      async allowAlpha => {
        inputs['allow-alpha'] = allowAlpha;
        await main.run();
        expect(setFailedSpy).toHaveBeenCalledWith(
          "Unable to find Node version '27' for platform linux and architecture x64. A matching alpha release is available; set 'allow-alpha: true' to use it."
        );
        expect(dlSpy).not.toHaveBeenCalled();
      }
    );

    it.each(['latest', 'current', 'node'])(
      'installs the newest stable release for %s',
      async versionSpec => {
        inputs['node-version'] = versionSpec;
        expectInstalled('26.1.0');

        await main.run();

        expect(setFailedSpy).not.toHaveBeenCalled();
        expect(cacheSpy).toHaveBeenCalledWith(
          '/some/extracted/path',
          'node',
          '26.1.0',
          'x64'
        );
      }
    );

    it('does not suggest allow-alpha when no alpha matches', async () => {
      inputs['allow-alpha'] = 'false';
      inputs['node-version'] = '29';
      await main.run();
      expect(setFailedSpy).toHaveBeenCalledWith(
        "Unable to find Node version '29' for platform linux and architecture x64."
      );
    });

    it('respects an explicit prerelease lower bound', async () => {
      inputs['node-version'] = '>=27.0.0-alpha.0.0.99';
      await main.run();
      expect(setFailedSpy).toHaveBeenCalledWith(
        "Unable to find Node version '>=27.0.0-alpha.0.0.99' for platform linux and architecture x64."
      );
      expect(dlSpy).not.toHaveBeenCalled();
    });

    it('reuses a cached alpha instead of downloading it again', async () => {
      const toolPath = expectInstalled(newestAlpha);
      findSpy.mockImplementation((_tool, version) =>
        version === `v${newestAlpha}` ? toolPath : ''
      );

      await main.run();

      expect(setFailedSpy).not.toHaveBeenCalled();
      expect(dlSpy).not.toHaveBeenCalled();
      expect(addPathSpy).toHaveBeenCalledWith(path.join(toolPath, 'bin'));
    });

    it('downloads a newer alpha when only an older alpha is cached', async () => {
      findSpy.mockImplementation((_tool, version) =>
        version === `v${olderAlpha}` ? `/cache/node/${olderAlpha}/x64` : ''
      );
      expectInstalled(newestAlpha);

      await main.run();

      expect(setFailedSpy).not.toHaveBeenCalled();
      expect(cacheSpy).toHaveBeenCalledWith(
        '/some/extracted/path',
        'node',
        newestAlpha,
        'x64'
      );
    });
  });

  describe('LTS version', () => {
    useRetryTimers();

    beforeEach(() => {
      os.platform = 'linux';
      os.arch = 'x64';
      inputs.stable = 'true';
    });

    it.each([
      ['erbium', '12.16.2'],
      ['*', '14.0.0'],
      ['-1', '12.16.2']
    ])(
      'find latest LTS version and resolve it from local cache (lts/%s)',
      async (lts, expectedVersion) => {
        // arrange
        inputs['node-version'] = `lts/${lts}`;

        const toolPath = path.normalize(`/cache/node/${expectedVersion}/x64`);
        findSpy.mockReturnValue(toolPath);

        // act
        await main.run();

        // assert
        expect(logSpy).toHaveBeenCalledWith(
          'Attempt to resolve LTS alias from manifest...'
        );
        expect(dbgSpy).toHaveBeenCalledWith(
          'Getting manifest from actions/node-versions@main'
        );
        expect(dbgSpy).not.toHaveBeenCalledWith('No manifest cached');
        expect(dbgSpy).toHaveBeenCalledWith(
          `LTS alias '${lts}' for Node version 'lts/${lts}'`
        );
        expect(dbgSpy).toHaveBeenCalledWith(
          `Found LTS release '${expectedVersion}' for Node version 'lts/${lts}'`
        );
        expect(logSpy).toHaveBeenCalledWith(`Found in cache @ ${toolPath}`);
        expect(addPathSpy).toHaveBeenCalledWith(path.join(toolPath, 'bin'));
      }
    );

    it.each([
      [
        'erbium',
        '12.16.2',
        'https://github.com/actions/node-versions/releases/download/12.16.2-20200507.95/node-12.16.2-linux-x64.tar.gz'
      ],
      [
        '*',
        '14.0.0',
        'https://github.com/actions/node-versions/releases/download/14.0.0-20200507.99/node-14.0.0-linux-x64.tar.gz'
      ],
      [
        '-1',
        '12.16.2',
        'https://github.com/actions/node-versions/releases/download/12.16.2-20200507.95/node-12.16.2-linux-x64.tar.gz'
      ]
    ])(
      'find latest LTS version and install it from manifest (lts/%s)',
      async (lts, expectedVersion, expectedUrl) => {
        // arrange
        inputs['node-version'] = `lts/${lts}`;

        const toolPath = path.normalize(`/cache/node/${expectedVersion}/x64`);
        findSpy.mockImplementation(() => '');
        dlSpy.mockImplementation(async () => '/some/temp/path');
        exSpy.mockImplementation(async () => '/some/other/temp/path');
        cacheSpy.mockImplementation(async () => toolPath);
        const expectedMajor = expectedVersion.split('.')[0];

        // act
        await main.run();

        // assert
        expect(logSpy).toHaveBeenCalledWith(
          'Attempt to resolve LTS alias from manifest...'
        );
        expect(dbgSpy).toHaveBeenCalledWith(
          'Getting manifest from actions/node-versions@main'
        );
        expect(dbgSpy).not.toHaveBeenCalledWith('No manifest cached');
        expect(dbgSpy).toHaveBeenCalledWith(
          `LTS alias '${lts}' for Node version 'lts/${lts}'`
        );
        expect(dbgSpy).toHaveBeenCalledWith(
          `Found LTS release '${expectedVersion}' for Node version 'lts/${lts}'`
        );
        expect(logSpy).toHaveBeenCalledWith(
          `Attempting to download ${expectedMajor}...`
        );
        expect(logSpy).toHaveBeenCalledWith(
          `Acquiring ${expectedVersion} - ${os.arch} from ${expectedUrl}`
        );
        expect(logSpy).toHaveBeenCalledWith('Extracting ...');
        expect(logSpy).toHaveBeenCalledWith('Adding to the cache ...');
        expect(addPathSpy).toHaveBeenCalledWith(path.join(toolPath, 'bin'));
      }
    );

    it('fail with unable to parse LTS alias (lts/)', async () => {
      // arrange
      inputs['node-version'] = 'lts/';

      findSpy.mockImplementation(() => '');

      // act
      await main.run();

      // assert
      expect(logSpy).toHaveBeenCalledWith(
        'Attempt to resolve LTS alias from manifest...'
      );
      expect(dbgSpy).toHaveBeenCalledWith(
        'Getting manifest from actions/node-versions@main'
      );
      expect(setFailedSpy).toHaveBeenCalledWith(
        `Unable to parse LTS alias for Node version 'lts/'`
      );
    });

    it('fail to find LTS version (lts/unknown)', async () => {
      // arrange
      inputs['node-version'] = 'lts/unknown';

      findSpy.mockImplementation(() => '');

      // act
      await main.run();

      // assert
      expect(logSpy).toHaveBeenCalledWith(
        'Attempt to resolve LTS alias from manifest...'
      );
      expect(dbgSpy).toHaveBeenCalledWith(
        'Getting manifest from actions/node-versions@main'
      );
      expect(dbgSpy).toHaveBeenCalledWith(
        `LTS alias 'unknown' for Node version 'lts/unknown'`
      );
      expect(setFailedSpy).toHaveBeenCalledWith(
        `Unable to find LTS release 'unknown' for Node version 'lts/unknown'.`
      );
    });

    it('fail if manifest is not available', async () => {
      // arrange
      inputs['node-version'] = 'lts/erbium';

      // ... but not in the local cache
      findSpy.mockImplementation(() => '');
      getManifestSpy.mockImplementation(() => {
        throw new Error('Unable to download manifest');
      });

      // act
      await runWithRetries();

      // assert
      expect(logSpy).toHaveBeenCalledWith(
        'Attempt to resolve LTS alias from manifest...'
      );
      expect(dbgSpy).toHaveBeenCalledWith(
        'Getting manifest from actions/node-versions@main'
      );
      expect(setFailedSpy).toHaveBeenCalledWith(
        'Failed to fetch a valid manifest from the GitHub API and raw URL. API: Unable to download manifest. Raw: Unable to download raw manifest'
      );
    });
  });

  describe('latest alias syntax', () => {
    useRetryTimers();

    it.each(['latest', 'current', 'node'])(
      'download the %s version if alias is provided',
      async inputVersion => {
        // Arrange
        inputs['node-version'] = inputVersion;

        os.platform = 'darwin';
        os.arch = 'x64';

        findSpy.mockImplementation(() => '');
        getManifestSpy.mockImplementation(() => {
          throw new Error('Unable to download manifest');
        });

        // Act
        await runWithRetries();

        // assert
        expect(logSpy).toHaveBeenCalledWith(
          'Failed to fetch a valid manifest from the GitHub API and raw URL. API: Unable to download manifest. Raw: Unable to download raw manifest'
        );

        expect(logSpy).toHaveBeenCalledWith('getting latest node version...');
      }
    );

    it.each(['latest', 'current', 'node'])(
      'skips a newer prerelease and selects the latest stable version for %s',
      async inputVersion => {
        // Arrange
        inputs['node-version'] = inputVersion;
        const stableVersion = nodeTestDist[0];
        const prereleaseVersion = {
          ...nodeTestDist[0],
          version: 'v99.0.0-alpha.1'
        };

        os.platform = 'darwin';
        os.arch = 'x64';

        const cleanStableVersion = stableVersion.version.replace(/^v/, '');
        const toolPath = path.normalize(
          `/cache/node/${cleanStableVersion}/x64`
        );

        findSpy.mockImplementation(() => '');
        getManifestSpy.mockImplementation(() => {
          throw new Error('Unable to download manifest');
        });
        getJsonSpy.mockImplementation((url: any) => {
          if (url === nodeVersionsManifestUrl) {
            throw new Error('Unable to download raw manifest');
          }

          return {result: [prereleaseVersion, ...nodeTestDist]};
        });
        dlSpy.mockImplementation(async () => '/some/temp/path');
        exSpy.mockImplementation(async () => '/some/other/temp/path');
        cacheSpy.mockImplementation(async () => toolPath);
        getExecOutputSpy.mockImplementation(async () => ({
          stdout: `v${cleanStableVersion}\n`,
          stderr: '',
          exitCode: 0
        }));

        // Act
        await runWithRetries();

        // assert
        expect(findSpy).toHaveBeenCalledWith(
          'node',
          stableVersion.version,
          'x64'
        );
        expect(findSpy).not.toHaveBeenCalledWith(
          'node',
          prereleaseVersion.version,
          'x64'
        );
        expect(dlSpy).toHaveBeenCalledWith(
          `https://nodejs.org/dist/v${cleanStableVersion}/node-v${cleanStableVersion}-darwin-x64.tar.gz`,
          undefined,
          undefined
        );
        expect(setFailedSpy).not.toHaveBeenCalled();
        expect(addPathSpy).toHaveBeenCalledWith(path.join(toolPath, 'bin'));
      }
    );

    const prereleaseOnlyIndex = [
      {...nodeTestDist[0], version: 'v99.0.0-alpha.1'}
    ];

    it.each([
      ['latest', 'an empty index', []],
      ['current', 'an empty index', []],
      ['node', 'an empty index', []],
      ['latest', 'a prerelease-only index', prereleaseOnlyIndex],
      ['current', 'a prerelease-only index', prereleaseOnlyIndex],
      ['node', 'a prerelease-only index', prereleaseOnlyIndex]
    ])(
      'fails with the stable-version error for %s with %s',
      async (inputVersion, _description, index) => {
        // Arrange
        inputs['node-version'] = inputVersion;

        os.platform = 'darwin';
        os.arch = 'x64';

        findSpy.mockImplementation(() => '');
        getManifestSpy.mockImplementation(() => {
          throw new Error('Unable to download manifest');
        });
        getJsonSpy.mockImplementation((url: any) => {
          if (url === nodeVersionsManifestUrl) {
            throw new Error('Unable to download raw manifest');
          }

          return {result: index};
        });

        // Act
        await runWithRetries();

        // assert
        expect(setFailedSpy).toHaveBeenCalledWith(
          `Unable to find a stable Node version for '${inputVersion}' on platform ${os.platform} and architecture ${os.arch}.`
        );
      }
    );
  });

  describe('latest alias syntax from cache', () => {
    it.each(['latest', 'current', 'node'])(
      'download the %s version if alias is provided',
      async inputVersion => {
        // Arrange
        inputs['node-version'] = inputVersion;
        const expectedVersion = nodeTestDist[0];

        os.platform = 'darwin';
        os.arch = 'x64';

        const toolPath = path.normalize(
          `/cache/node/${expectedVersion.version}/x64`
        );
        findSpy.mockImplementation(() => toolPath);

        // Act
        await main.run();

        // assert

        expect(logSpy).toHaveBeenCalledWith('getting latest node version...');
        expect(findSpy).toHaveBeenCalledWith(
          'node',
          expectedVersion.version,
          'x64'
        );
        expect(logSpy).toHaveBeenCalledWith(`Found in cache @ ${toolPath}`);
      }
    );
  });

  it('acquires specified architecture of node from mirror', async () => {
    for (const {arch, version, osSpec} of [
      {arch: 'x86', version: '12.16.2', osSpec: 'win32'},
      {arch: 'x86', version: '14.0.0', osSpec: 'win32'}
    ]) {
      os.platform = osSpec;
      os.arch = arch;
      const fileExtension = os.platform === 'win32' ? '7z' : 'tar.gz';
      const platform = {
        linux: 'linux',
        darwin: 'darwin',
        win32: 'win'
      }[os.platform];
      inputs['node-version'] = version;
      inputs['architecture'] = arch;
      inputs['token'] = 'faketoken';
      inputs['mirror'] = 'https://my_mirror_url';
      inputs['mirror-token'] = 'faketoken';

      const expectedUrl =
        arch === 'x64'
          ? `https://github.com/actions/node-versions/releases/download/${version}/node-${version}-${platform}-${arch}.zip`
          : `https://my_mirror_url/dist/v${version}/node-v${version}-${platform}-${arch}.${fileExtension}`;

      // ... but not in the local cache
      findSpy.mockImplementation(() => '');

      dlSpy.mockImplementation(async () => '/some/temp/path');
      const toolPath = path.normalize(`/cache/node/${version}/${arch}`);
      exSpy.mockImplementation(async () => '/some/other/temp/path');
      cacheSpy.mockImplementation(async () => toolPath);

      await main.run();
      expect(dlSpy).toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        `Acquiring ${version} - ${arch} from ${expectedUrl}`
      );
    }
  }, 100000);

  describe('manifest retrieval', () => {
    useRetryTimers();
    let installedVersion: string;

    beforeEach(() => {
      installedVersion = '12.16.2';
      os.platform = 'linux';
      os.arch = 'x64';
      inputs['node-version'] = 'lts/erbium';
      inputs['token'] = 'manifest-token';
      whichSpy.mockImplementation(async (tool: string) => tool);
      findSpy.mockImplementation(() => '');
      getJsonSpy.mockImplementation((url: string) => ({
        result:
          url === nodeVersionsManifestUrl ? nodeTestManifest : nodeTestDist
      }));
      dlSpy.mockImplementation(async () => '/some/temp/path');
      exSpy.mockImplementation(async () => '/some/other/temp/path');
      cacheSpy.mockImplementation(
        async (
          _sourceDirectory: string,
          _tool: string,
          version: string,
          arch: string
        ) => {
          installedVersion = version;
          return path.normalize(`/cache/node/${version}/${arch}`);
        }
      );
      getExecOutputSpy.mockImplementation(async () => ({
        stdout: `v${installedVersion}\n`,
        stderr: '',
        exitCode: 0
      }));
    });

    describe.each([
      {versionSpec: 'lts/erbium', checkLatest: 'false'},
      {versionSpec: 'lts/erbium', checkLatest: 'true'},
      {versionSpec: '12', checkLatest: 'false'},
      {versionSpec: '12', checkLatest: 'true'}
    ])('$versionSpec, check-latest: $checkLatest', mode => {
      beforeEach(() => {
        inputs['node-version'] = mode.versionSpec;
        inputs['check-latest'] = mode.checkLatest;
      });

      it('uses the authenticated API without requesting raw', async () => {
        await runWithRetries();

        expect(getJsonSpy).not.toHaveBeenCalled();
        expect(getManifestSpy).toHaveBeenCalledTimes(1);
        expect(getManifestSpy).toHaveBeenCalledWith(
          'actions',
          'node-versions',
          'token manifest-token',
          'main'
        );
        expect(core.setOutput).toHaveBeenCalledWith('node-version', 'v12.16.2');
        expect(setFailedSpy).not.toHaveBeenCalled();
      });

      it.each([403, 429])(
        'falls back to raw immediately after API HTTP %i',
        async statusCode => {
          getManifestSpy.mockImplementation(() => {
            throw Object.assign(new Error('API unavailable'), {statusCode});
          });
          const startedAt = Date.now();

          await runWithRetries();

          expect(setFailedSpy).not.toHaveBeenCalled();
          expect(getManifestSpy).toHaveBeenCalledTimes(1);
          expect(getJsonSpy).toHaveBeenCalledTimes(1);
          expect(getJsonSpy).toHaveBeenCalledWith(nodeVersionsManifestUrl);
          expect(getManifestSpy.mock.invocationCallOrder[0]).toBeLessThan(
            getJsonSpy.mock.invocationCallOrder[0]
          );
          expect(Date.now()).toBe(startedAt);
          expect(core.setOutput).toHaveBeenCalledWith(
            'node-version',
            'v12.16.2'
          );
        }
      );
    });

    it('refreshes the manifest for a later action invocation', async () => {
      inputs['node-version'] = '12';
      await runWithRetries();
      getManifestSpy.mockClear();

      const latestVersion = '12.17.0';
      getManifestSpy.mockImplementation(() => [
        {
          version: latestVersion,
          stable: true,
          release_url: `https://github.com/actions/node-versions/releases/tag/${latestVersion}`,
          files: [
            {
              filename: `node-${latestVersion}-linux-x64.tar.gz`,
              arch: 'x64',
              platform: 'linux',
              download_url: `https://github.com/actions/node-versions/releases/download/${latestVersion}/node-${latestVersion}-linux-x64.tar.gz`
            }
          ]
        },
        ...nodeTestManifest
      ]);
      inputs['check-latest'] = 'true';

      await runWithRetries();

      expect(logSpy).toHaveBeenCalledWith(`Resolved as '${latestVersion}'`);
      expect(getJsonSpy).not.toHaveBeenCalled();
      expect(getManifestSpy).toHaveBeenCalledTimes(1);
      expect(core.setOutput).toHaveBeenCalledWith('node-version', 'v12.17.0');
      expect(setFailedSpy).not.toHaveBeenCalled();
    });

    it('does not fetch a manifest for an installed numeric version', async () => {
      inputs['node-version'] = '12';
      findSpy.mockReturnValue(path.normalize('/cache/node/12.16.2/x64'));

      await runWithRetries();

      expect(getManifestSpy).not.toHaveBeenCalled();
      expect(getJsonSpy).not.toHaveBeenCalled();
      expect(setFailedSpy).not.toHaveBeenCalled();
      expect(core.setOutput).toHaveBeenCalledWith('node-version', 'v12.16.2');
    });

    it('checks the manifest before using an installed version with check-latest', async () => {
      inputs['node-version'] = '12';
      inputs['check-latest'] = 'true';
      findSpy.mockReturnValue(path.normalize('/cache/node/12.16.2/x64'));

      await runWithRetries();

      expect(getJsonSpy).not.toHaveBeenCalled();
      expect(getManifestSpy).toHaveBeenCalledTimes(1);
      expect(getManifestSpy.mock.invocationCallOrder[0]).toBeLessThan(
        findSpy.mock.invocationCallOrder[0]
      );
      expect(setFailedSpy).not.toHaveBeenCalled();
    });

    it('uses an installed version when check-latest finds no matching release', async () => {
      os.arch = 'arm64';
      inputs['node-version'] = '12';
      inputs['check-latest'] = 'true';
      findSpy.mockReturnValue(path.normalize('/cache/node/12.16.2/arm64'));

      await runWithRetries();

      expect(getJsonSpy).not.toHaveBeenCalled();
      expect(getManifestSpy).toHaveBeenCalledTimes(1);
      expect(logSpy).toHaveBeenCalledWith(
        'Failed to resolve version 12 from manifest'
      );
      expect(setFailedSpy).not.toHaveBeenCalled();
      expect(core.setOutput).toHaveBeenCalledWith('node-version', 'v12.16.2');
    });

    it('retries a transient API failure before requesting raw', async () => {
      getManifestSpy.mockImplementationOnce(() => {
        throw new Error('transient network failure');
      });
      const startedAt = Date.now();

      await runWithRetries();

      expect(getJsonSpy).not.toHaveBeenCalled();
      expect(getManifestSpy).toHaveBeenCalledTimes(2);
      expect(Date.now() - startedAt).toBe(1000);
      expect(setFailedSpy).not.toHaveBeenCalled();
    });

    it.each(['empty', 'unavailable'])(
      'uses raw after retrying an %s API manifest',
      async failure => {
        getManifestSpy.mockImplementation(() => {
          if (failure === 'unavailable') {
            throw new Error('API unavailable');
          }
          return [];
        });
        const startedAt = Date.now();

        await runWithRetries();

        expect(getManifestSpy).toHaveBeenCalledTimes(3);
        expect(getJsonSpy).toHaveBeenCalledTimes(1);
        expect(getJsonSpy).toHaveBeenCalledWith(nodeVersionsManifestUrl);
        expect(Date.now() - startedAt).toBe(3000);
        expect(setFailedSpy).not.toHaveBeenCalled();
        expect(core.setOutput).toHaveBeenCalledWith('node-version', 'v12.16.2');
      }
    );

    it.each([
      ['empty', []],
      ['malformed', null]
    ])(
      'fails LTS setup when the API fails and raw is %s',
      async (_, result) => {
        getManifestSpy.mockImplementation(() => {
          throw Object.assign(new Error('API unavailable'), {statusCode: 429});
        });
        getJsonSpy.mockImplementationOnce(() => ({result}));

        await runWithRetries();

        expect(getJsonSpy).toHaveBeenCalledWith(nodeVersionsManifestUrl);
        expect(getManifestSpy).toHaveBeenCalledTimes(1);
        expect(dlSpy).not.toHaveBeenCalled();
        expect(setFailedSpy).toHaveBeenCalledWith(
          expect.stringContaining('API: API unavailable. Raw: The manifest')
        );
      }
    );

    it('retains both source errors when LTS setup cannot fetch a manifest', async () => {
      getManifestSpy.mockImplementation(() => {
        throw Object.assign(new Error('API unavailable'), {statusCode: 403});
      });
      getJsonSpy.mockImplementationOnce(() => {
        throw new Error('Raw unavailable');
      });

      await runWithRetries();

      expect(dlSpy).not.toHaveBeenCalled();
      expect(setFailedSpy).toHaveBeenCalledWith(
        expect.stringContaining('API: API unavailable. Raw: Raw unavailable')
      );
    });

    it.each(['false', 'true'])(
      'uses Node dist when both sources fail with check-latest: %s',
      async checkLatest => {
        inputs['node-version'] = '12';
        inputs['check-latest'] = checkLatest;
        getManifestSpy.mockImplementation(() => {
          throw Object.assign(new Error('API unavailable'), {statusCode: 403});
        });
        getJsonSpy.mockImplementation((url: string) => {
          if (url === nodeVersionsManifestUrl) {
            throw new Error('Raw unavailable');
          }
          return {result: nodeTestDist};
        });

        await runWithRetries();

        expect(setFailedSpy).not.toHaveBeenCalled();
        expect(getJsonSpy).toHaveBeenCalledWith(nodeVersionsManifestUrl);
        expect(dlSpy).toHaveBeenCalledWith(
          'https://nodejs.org/dist/v12.16.3/node-v12.16.3-linux-x64.tar.gz',
          undefined,
          undefined
        );
        expect(core.setOutput).toHaveBeenCalledWith('node-version', 'v12.16.3');
      }
    );
  });

  describe('node version verification', () => {
    beforeEach(() => {
      os.platform = 'linux';
      os.arch = 'x64';
      inputs['node-version'] = '12';
    });

    it('fails when the installed node version does not match the expected version', async () => {
      const toolPath = path.normalize('/cache/node/12.16.1/x64');
      findSpy.mockReturnValue(toolPath);
      getExecOutputSpy.mockImplementation(async () => ({
        stdout: 'v22.22.3\n',
        stderr: '',
        exitCode: 0
      }));

      await main.run();

      expect(setFailedSpy).toHaveBeenCalledWith(
        `Node v12.16.1 installation failed, likely due to an incomplete or corrupted download.`
      );
    });
    it('reports a missing Linux shared library', async () => {
      os.platform = 'linux';
      os.arch = 'x64';
      inputs['node-version'] = '26';

      const toolPath = path.normalize('/cache/node/26.12.1/x64');
      findSpy.mockReturnValue(toolPath);

      getExecOutputSpy.mockImplementation(async () => ({
        stdout: '',
        stderr:
          'node: error while loading shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory',
        exitCode: 127
      }));

      await main.run();

      expect(setFailedSpy).toHaveBeenCalledWith(
        expect.stringContaining('libatomic.so.1')
      );
    });

    it('reports a nonzero node exit code with stderr', async () => {
      os.platform = 'linux';
      os.arch = 'x64';
      inputs['node-version'] = '26';

      const toolPath = path.normalize('/cache/node/26.12.1/x64');
      findSpy.mockReturnValue(toolPath);

      getExecOutputSpy.mockImplementation(async () => ({
        stdout: '',
        stderr: 'node: unexpected runtime error',
        exitCode: 1
      }));

      await main.run();

      expect(setFailedSpy).toHaveBeenCalledWith(
        "Node installation failed: 'node --version' exited with code 1: node: unexpected runtime error"
      );
    });

    it('fails when the node executable cannot be invoked', async () => {
      const toolPath = path.normalize('/cache/node/12.16.1/x64');
      findSpy.mockReturnValue(toolPath);
      getExecOutputSpy.mockImplementation(async () => {
        throw new Error('node not found');
      });

      await main.run();

      expect(setFailedSpy).toHaveBeenCalledWith(
        `Node installation failed. Node may not be installed or not on PATH: node not found`
      );
    });
  });

  describe('force-mirror', () => {
    const mirror = 'https://my_mirror_url';

    beforeEach(() => {
      os.platform = 'linux';
      os.arch = 'x64';
      inputs['token'] = 'faketoken';
      inputs['mirror'] = mirror;
      inputs['mirror-token'] = 'fake-mirror-token';
      inputs['force-mirror'] = 'true';
    });

    function mockNodeVersion(version: string) {
      getExecOutputSpy.mockImplementation(async () => ({
        stdout: `v${version}\n`,
        stderr: '',
        exitCode: 0
      }));
    }

    it('downloads from the mirror without using the manifest, even if the version is in the manifest', async () => {
      // 12.16.2 is present in the test manifest
      const version = '12.16.2';
      inputs['node-version'] = version;
      findSpy.mockImplementation(() => '');
      dlSpy.mockImplementation(async () => '/some/temp/path');
      exSpy.mockImplementation(async () => '/some/other/temp/path');
      const toolPath = path.normalize(`/cache/node/${version}/x64`);
      cacheSpy.mockImplementation(async () => toolPath);
      mockNodeVersion(version);

      await main.run();

      expect(getManifestSpy).not.toHaveBeenCalled();
      expect(getJsonSpy).not.toHaveBeenCalledWith(
        nodeVersionsManifestUrl,
        expect.anything()
      );
      expect(dlSpy).toHaveBeenCalledTimes(1);
      expect(dlSpy).toHaveBeenCalledWith(
        `${mirror}/dist/v${version}/node-v${version}-linux-x64.tar.gz`,
        undefined,
        'fake-mirror-token'
      );
      expect(getJsonSpy).toHaveBeenCalledWith(`${mirror}/dist/index.json`, {
        Authorization: 'fake-mirror-token'
      });
      expect(addPathSpy).toHaveBeenCalledWith(path.join(toolPath, 'bin'));
      expect(setFailedSpy).not.toHaveBeenCalled();
    });

    it('uses the local tool cache without contacting the mirror', async () => {
      inputs['node-version'] = '12';
      const toolPath = path.normalize('/cache/node/12.16.2/x64');
      findSpy.mockReturnValue(toolPath);
      mockNodeVersion('12.16.2');

      await main.run();

      expect(getManifestSpy).not.toHaveBeenCalled();
      expect(getJsonSpy).not.toHaveBeenCalled();
      expect(dlSpy).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(`Found in cache @ ${toolPath}`);
      expect(addPathSpy).toHaveBeenCalledWith(path.join(toolPath, 'bin'));
    });

    it.each([
      ['erbium', '12'],
      ['*', '12'],
      ['-1', '10'],
      ['dubnium', '10']
    ])(
      'resolves LTS alias lts/%s from the mirror index',
      async (lts, expectedMajor) => {
        inputs['node-version'] = `lts/${lts}`;
        const toolPath = path.normalize(`/cache/node/${expectedMajor}.0.0/x64`);
        findSpy.mockReturnValue(toolPath);
        mockNodeVersion(`${expectedMajor}.0.0`);

        await main.run();

        expect(getManifestSpy).not.toHaveBeenCalled();
        expect(logSpy).toHaveBeenCalledWith(
          'Attempt to resolve LTS alias from mirror...'
        );
        expect(findSpy).toHaveBeenCalledWith('node', expectedMajor, 'x64');
        expect(setFailedSpy).not.toHaveBeenCalled();
      }
    );

    it('fails to resolve an unknown LTS alias', async () => {
      inputs['node-version'] = 'lts/unknown';

      await main.run();

      expect(getManifestSpy).not.toHaveBeenCalled();
      expect(setFailedSpy).toHaveBeenCalledWith(
        `Unable to find LTS release 'unknown' for Node version 'lts/unknown'.`
      );
    });

    it.each([
      ['10', '10.20.1'],
      ['latest', '14.1.0']
    ])(
      'resolves %s to the latest version from the mirror index',
      async (versionSpec, expectedVersion) => {
        inputs['node-version'] = versionSpec;
        inputs['check-latest'] = 'true';
        const toolPath = path.normalize(`/cache/node/${expectedVersion}/x64`);
        findSpy.mockReturnValue(toolPath);
        mockNodeVersion(expectedVersion);

        await main.run();

        expect(getManifestSpy).not.toHaveBeenCalled();
        expect(logSpy).toHaveBeenCalledWith(`Resolved as '${expectedVersion}'`);
        expect(findSpy).toHaveBeenCalledWith('node', expectedVersion, 'x64');
        expect(setFailedSpy).not.toHaveBeenCalled();
      }
    );

    function mockDownload(version: string) {
      findSpy.mockImplementation(() => '');
      dlSpy.mockImplementation(async () => '/some/temp/path');
      exSpy.mockImplementation(async () => '/some/other/temp/path');
      const toolPath = path.normalize(`/cache/node/${version}/x64`);
      cacheSpy.mockImplementation(async () => toolPath);
      mockNodeVersion(version);
      return toolPath;
    }

    it.each([500, 404, 403])(
      'fails without falling back to GitHub when the mirror download returns HTTP %s',
      async status => {
        inputs['node-version'] = '12.16.2';
        mockDownload('12.16.2');
        dlSpy.mockImplementation(async () => {
          throw new tc.HTTPError(status);
        });

        await main.run();

        expect(dlSpy).toHaveBeenCalledTimes(1);
        expect(dlSpy).toHaveBeenCalledWith(
          `${mirror}/dist/v12.16.2/node-v12.16.2-linux-x64.tar.gz`,
          undefined,
          'fake-mirror-token'
        );
        expect(getManifestSpy).not.toHaveBeenCalled();
        expect(setFailedSpy).toHaveBeenCalledWith(
          `Unexpected HTTP response: ${status}`
        );
      }
    );

    it('fails without falling back to GitHub when the mirror index cannot be fetched', async () => {
      inputs['node-version'] = '12.16.2';
      mockDownload('12.16.2');
      getJsonSpy.mockImplementation(async () => {
        throw new Error('mirror unavailable');
      });

      await main.run();

      expect(getManifestSpy).not.toHaveBeenCalled();
      expect(getJsonSpy).toHaveBeenCalledTimes(1);
      expect(getJsonSpy).toHaveBeenCalledWith(
        `${mirror}/dist/index.json`,
        expect.anything()
      );
      expect(dlSpy).not.toHaveBeenCalled();
      expect(setFailedSpy).toHaveBeenCalledWith(
        `'force-mirror' could not fetch ${mirror}/dist/index.json: mirror unavailable`
      );
    });

    describe.each([
      ['missing (HTTP 404)', {statusCode: 404, result: null}],
      ['empty', {statusCode: 200, result: []}]
    ])('when the mirror index is %s', (_, response) => {
      it.each([
        ['12.16.2', 'false'],
        ['lts/erbium', 'false'],
        ['12', 'true']
      ])(
        'fails with the index URL for node-version %s, check-latest: %s',
        async (versionSpec, checkLatest) => {
          inputs['node-version'] = versionSpec;
          inputs['check-latest'] = checkLatest;
          mockDownload('12.16.2');
          getJsonSpy.mockImplementation(async () => response);

          await main.run();

          expect(getManifestSpy).not.toHaveBeenCalled();
          expect(dlSpy).not.toHaveBeenCalled();
          expect(setFailedSpy).toHaveBeenCalledWith(
            `'force-mirror' requires ${mirror}/dist/index.json, but it was not found or contains no Node.js versions.`
          );
        }
      );
    });

    it('fails when the version is not available on the mirror', async () => {
      inputs['node-version'] = '99.0.0';
      mockDownload('99.0.0');

      await main.run();

      expect(getManifestSpy).not.toHaveBeenCalled();
      expect(dlSpy).not.toHaveBeenCalled();
      expect(setFailedSpy).toHaveBeenCalledWith(
        `Unable to find Node version '99.0.0' for platform linux and architecture x64.`
      );
    });

    it('resolves an LTS alias with check-latest using a single mirror index request', async () => {
      inputs['node-version'] = 'lts/dubnium';
      inputs['check-latest'] = 'true';
      const toolPath = mockDownload('10.20.1');

      await main.run();

      expect(getManifestSpy).not.toHaveBeenCalled();
      expect(getJsonSpy).toHaveBeenCalledTimes(1);
      expect(logSpy).toHaveBeenCalledWith(`Resolved as '10.20.1'`);
      expect(dlSpy).toHaveBeenCalledWith(
        `${mirror}/dist/v10.20.1/node-v10.20.1-linux-x64.tar.gz`,
        undefined,
        'fake-mirror-token'
      );
      expect(addPathSpy).toHaveBeenCalledWith(path.join(toolPath, 'bin'));
      expect(setFailedSpy).not.toHaveBeenCalled();
    });

    it.each(['true', 'TRUE', 'True'])(
      'treats force-mirror=%s as enabled',
      async value => {
        inputs['force-mirror'] = value;
        inputs['node-version'] = '12.16.2';
        mockDownload('12.16.2');

        await main.run();

        expect(getManifestSpy).not.toHaveBeenCalled();
        expect(logSpy).toHaveBeenCalledWith(
          `'force-mirror' is enabled. Skipping the actions/node-versions manifest and downloading from ${mirror}/dist`
        );
      }
    );

    it.each(['false', '', undefined])(
      'uses the manifest first when force-mirror is %p, even with a mirror set',
      async value => {
        inputs['force-mirror'] = value;
        inputs['node-version'] = '12.16.2';
        mockDownload('12.16.2');

        await main.run();

        expect(getManifestSpy).toHaveBeenCalled();
        expect(dlSpy).toHaveBeenCalledWith(
          'https://github.com/actions/node-versions/releases/download/12.16.2-20200507.95/node-12.16.2-linux-x64.tar.gz',
          undefined,
          'token faketoken'
        );
        expect(warningSpy).not.toHaveBeenCalledWith(
          expect.stringContaining('force-mirror')
        );
      }
    );

    it('logs and uses nodejs.org when no mirror is set', async () => {
      const version = '12.16.2';
      inputs['node-version'] = version;
      inputs['mirror'] = '';
      inputs['mirror-token'] = '';
      findSpy.mockImplementation(() => '');
      dlSpy.mockImplementation(async () => '/some/temp/path');
      exSpy.mockImplementation(async () => '/some/other/temp/path');
      const toolPath = path.normalize(`/cache/node/${version}/x64`);
      cacheSpy.mockImplementation(async () => toolPath);
      mockNodeVersion(version);

      await main.run();

      expect(logSpy).toHaveBeenCalledWith(
        '`force-mirror` is enabled but `mirror` is not set. Node.js will be downloaded directly from https://nodejs.org.'
      );
      expect(warningSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('force-mirror')
      );
      expect(getManifestSpy).not.toHaveBeenCalled();
      expect(dlSpy).toHaveBeenCalledWith(
        `https://nodejs.org/dist/v${version}/node-v${version}-linux-x64.tar.gz`,
        undefined,
        ''
      );
    });
  });
});
