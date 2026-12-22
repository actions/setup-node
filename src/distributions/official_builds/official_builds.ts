import path from 'node:path';

import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as tc from '@actions/tool-cache';
import semver from 'semver';

import BaseDistribution from '../base-distribution.js';
import {NodeInputs, INodeVersion, INodeVersionInfo} from '../base-models.js';

interface INodeRelease extends tc.IToolRelease {
  lts?: string;
}

const nodeVersionsManifestUrl =
  'https://raw.githubusercontent.com/actions/node-versions/main/versions-manifest.json';
const invalidManifestMessage =
  'The manifest fetched is empty, truncated, or does not contain any valid tool release entries.';

function isValidManifest(manifest: unknown): manifest is tc.IToolRelease[] {
  return Array.isArray(manifest) && manifest.length > 0;
}

export default class OfficialBuilds extends BaseDistribution {
  constructor(nodeInfo: NodeInputs) {
    super(nodeInfo);
  }

  public async setupNodeJs() {
    if (this.nodeInfo.forceMirror) {
      await this.setupNodeJsFromMirror();
      return;
    }

    let manifest: tc.IToolRelease[] | undefined;
    let nodeJsVersions: INodeVersion[] | undefined;
    const osArch = this.translateArchToDistUrl(this.nodeInfo.arch);

    if (this.isLtsAlias(this.nodeInfo.versionSpec)) {
      core.info('Attempt to resolve LTS alias from manifest...');

      // No try-catch since it's not possible to resolve LTS alias without manifest
      manifest = await this.getManifest();

      this.nodeInfo.versionSpec = this.resolveLtsAliasFromManifest(
        this.nodeInfo.versionSpec,
        this.nodeInfo.stable,
        manifest
      );
    }

    if (this.isLatestSyntax(this.nodeInfo.versionSpec)) {
      nodeJsVersions = await this.getNodeJsVersions();
      const versions = this.filterVersions(nodeJsVersions);
      this.nodeInfo.versionSpec = this.evaluateVersions(versions);

      core.info('getting latest node version...');
    }

    if (this.nodeInfo.checkLatest) {
      core.info('Attempt to resolve the latest version from manifest...');
      let resolvedVersion: string | undefined;
      try {
        manifest ??= await this.getManifest();
        const info = await this.getInfoFromManifest(
          this.nodeInfo.versionSpec,
          this.nodeInfo.stable,
          osArch,
          manifest
        );
        resolvedVersion = info?.resolvedVersion;
      } catch (error) {
        core.info('Unable to resolve version from manifest...');
        core.debug((error as Error).message);
      }
      if (resolvedVersion) {
        this.nodeInfo.versionSpec = resolvedVersion;
        core.info(`Resolved as '${resolvedVersion}'`);
      } else {
        core.info(
          `Failed to resolve version ${this.nodeInfo.versionSpec} from manifest`
        );
      }
    }

    let toolPath = this.findVersionInHostedToolCacheDirectory();

    if (toolPath) {
      core.info(`Found in cache @ ${toolPath}`);
      const installedDir = toolPath;
      this.addToolPath(toolPath);
      await this.verifyNodeVersion(installedDir);
      return;
    }

    let downloadPath = '';
    try {
      core.info(`Attempting to download ${this.nodeInfo.versionSpec}...`);

      const versionInfo = await this.getInfoFromManifest(
        this.nodeInfo.versionSpec,
        this.nodeInfo.stable,
        osArch,
        manifest
      );

      if (versionInfo) {
        core.info(
          `Acquiring ${versionInfo.resolvedVersion} - ${versionInfo.arch} from ${versionInfo.downloadUrl}`
        );
        downloadPath = await tc.downloadTool(
          versionInfo.downloadUrl,
          undefined,
          this.nodeInfo.auth
        );

        if (downloadPath) {
          toolPath = await this.extractArchive(
            downloadPath,
            versionInfo,
            false
          );
        }
      } else {
        core.info(
          `Not found in manifest. Falling back to download directly from ${
            this.nodeInfo.mirror || 'Node'
          }`
        );
      }
    } catch (err) {
      // Rate limit?
      if (
        err instanceof tc.HTTPError &&
        (err.httpStatusCode === 403 || err.httpStatusCode === 429)
      ) {
        core.info(
          `Received HTTP status code ${err.httpStatusCode}. This usually indicates the rate limit has been exceeded`
        );
      } else {
        core.info((err as Error).message);
      }
      core.debug((err as Error).stack ?? 'empty stack');
      core.info('Falling back to download directly from Node');
    }

    if (!toolPath) {
      toolPath = await this.downloadDirectlyFromNode(nodeJsVersions);
    }

    const installedDir = toolPath;
    if (this.osPlat != 'win32') {
      toolPath = path.join(toolPath, 'bin');
    }

    core.addPath(toolPath);
    await this.verifyNodeVersion(installedDir);
  }

  // Resolves and downloads Node.js using only the mirror (or nodejs.org),
  // never the GitHub-hosted actions/node-versions manifest or releases.
  private async setupNodeJsFromMirror() {
    const distUrl = this.getDistributionUrl(this.nodeInfo.mirror);
    core.info(
      `'force-mirror' is enabled. Skipping the actions/node-versions manifest and downloading from ${distUrl}`
    );

    let nodeJsVersions: INodeVersion[] | undefined;

    if (this.isLtsAlias(this.nodeInfo.versionSpec)) {
      core.info('Attempt to resolve LTS alias from mirror...');
      nodeJsVersions = await this.getMirrorNodeJsVersions();
      this.nodeInfo.versionSpec = this.resolveLtsAlias(
        this.nodeInfo.versionSpec,
        nodeJsVersions
      );
    }

    if (
      this.isLatestSyntax(this.nodeInfo.versionSpec) ||
      this.nodeInfo.checkLatest
    ) {
      core.info('Attempt to resolve the latest version from mirror...');
      nodeJsVersions ??= await this.getMirrorNodeJsVersions();
      this.nodeInfo.versionSpec = (
        await this.findVersionInDist(nodeJsVersions)
      ).replace(/^v/, '');
      core.info(`Resolved as '${this.nodeInfo.versionSpec}'`);
    }

    const cachedPath = this.findVersionInHostedToolCacheDirectory();
    if (cachedPath) {
      core.info(`Found in cache @ ${cachedPath}`);
      this.addToolPath(cachedPath);
      await this.verifyNodeVersion(cachedPath);
      return;
    }

    core.info(
      `Attempting to download ${this.nodeInfo.versionSpec} from ${distUrl}...`
    );
    const installedDir = await this.downloadDirectlyFromNode(
      nodeJsVersions ?? (await this.getMirrorNodeJsVersions())
    );
    this.addToolPath(installedDir);
    await this.verifyNodeVersion(installedDir);
  }

  // getNodeJsVersions() returns [] when index.json is missing (HTTP 404) or
  // empty, which would surface later as a misleading "Unable to find Node
  // version" error. In force-mirror mode the mirror is the only source, so
  // fail with an error that points at the index URL instead.
  private async getMirrorNodeJsVersions(): Promise<INodeVersion[]> {
    const indexUrl = `${this.getDistributionUrl(this.nodeInfo.mirror)}/index.json`;

    const nodeJsVersions = await this.getNodeJsVersions().catch(err => {
      throw new Error(
        `'force-mirror' could not fetch ${indexUrl}: ${(err as Error).message}`
      );
    });

    if (!Array.isArray(nodeJsVersions) || nodeJsVersions.length === 0) {
      throw new Error(
        `'force-mirror' requires ${indexUrl}, but it was not found or contains no Node.js versions.`
      );
    }

    return nodeJsVersions;
  }

  protected addToolPath(toolPath: string) {
    if (this.osPlat != 'win32') {
      toolPath = path.join(toolPath, 'bin');
    }

    core.addPath(toolPath);
  }

  protected async downloadDirectlyFromNode(nodeJsVersions?: INodeVersion[]) {
    nodeJsVersions ??= await this.getNodeJsVersions();
    const versions = this.filterVersions(nodeJsVersions);
    const evaluatedVersion = this.evaluateVersions(versions);

    if (!evaluatedVersion) {
      let message = `Unable to find Node version '${this.nodeInfo.versionSpec}' for platform ${this.osPlat} and architecture ${this.nodeInfo.arch}.`;
      if (!this.nodeInfo.allowAlpha && this.findAlphaVersion(versions)) {
        message += ` A matching alpha release is available; set 'allow-alpha: true' to use it.`;
      }
      throw new Error(message);
    }

    // The tool cache cannot match prereleases against a range such as `27`, so reuse a cached alpha here.
    if (semver.prerelease(evaluatedVersion)) {
      const cachedPath = tc.find(
        'node',
        evaluatedVersion,
        this.translateArchToDistUrl(this.nodeInfo.arch)
      );
      if (cachedPath) {
        core.info(`Found in cache @ ${cachedPath}`);
        return cachedPath;
      }
    }

    const toolName = this.getNodejsDistInfo(evaluatedVersion);

    try {
      const toolPath = await this.downloadNodejs(toolName);
      return toolPath;
    } catch (error) {
      if (error instanceof tc.HTTPError && error.httpStatusCode === 404) {
        core.warning(
          `Node version ${this.nodeInfo.versionSpec} for platform ${this.osPlat} and architecture ${this.nodeInfo.arch} was found but failed to download. ` +
            'This usually happens when downloadable binaries are not fully updated at https://nodejs.org/. ' +
            'To resolve this issue you may either fall back to the older version or try again later.'
        );
      }

      throw error;
    }
  }

  protected evaluateVersions(versions: string[]): string {
    if (this.isLatestSyntax(this.nodeInfo.versionSpec)) {
      core.info(`getting latest node version...`);

      const stableVersion = versions.find(
        potential => semver.prerelease(potential) === null
      );

      if (!stableVersion) {
        throw new Error(
          `Unable to find a stable Node version for '${this.nodeInfo.versionSpec}' on platform ${this.osPlat} and architecture ${this.nodeInfo.arch}.`
        );
      }

      return stableVersion;
    }

    const version = super.evaluateVersions(versions);
    if (version || !this.nodeInfo.allowAlpha) {
      return version;
    }

    // Only fall back to an alpha when no stable release matches the spec.
    const alphaVersion = this.findAlphaVersion(versions);
    if (alphaVersion) {
      core.info(
        `No stable release matches '${this.nodeInfo.versionSpec}', using ${alphaVersion}`
      );
    }

    return alphaVersion;
  }

  // Alphas are matched by their release version, so `27.0.0` or `^27.0.0` select `27.0.0-alpha.*`.
  // Ranges with explicit prerelease bounds are already handled by standard semver.
  private findAlphaVersion(versions: string[]): string {
    const {range} = this.validRange(this.nodeInfo.versionSpec);
    if (!semver.validRange(range) || this.hasPrereleaseBound(range)) {
      return '';
    }

    return (
      versions.find(potential => {
        const parsed = semver.parse(potential);
        return (
          parsed?.prerelease[0] === 'alpha' &&
          semver.satisfies(
            `${parsed.major}.${parsed.minor}.${parsed.patch}`,
            range
          )
        );
      }) ?? ''
    );
  }

  private hasPrereleaseBound(range: string): boolean {
    // semver desugars `27`, `^27.0.0`, etc. into an upper bound such as `<28.0.0-0`; ignore that synthetic `-0`.
    return new semver.Range(range).set.some(comparators =>
      comparators.some(({operator, semver: bound}) => {
        const prerelease = bound.prerelease ?? [];
        const isSyntheticUpperBound =
          operator === '<' && prerelease.length === 1 && prerelease[0] === 0;
        return prerelease.length > 0 && !isSyntheticUpperBound;
      })
    );
  }

  protected getDistributionUrl(mirror: string): string {
    const url = mirror || 'https://nodejs.org';
    return `${url}/dist`;
  }

  private async getManifest(): Promise<tc.IToolRelease[]> {
    let lastError: Error | undefined;
    const maxAttempts = 3;
    core.debug('Getting manifest from actions/node-versions@main');
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const manifest = await tc.getManifestFromRepo(
          'actions',
          'node-versions',
          this.nodeInfo.auth,
          'main'
        );
        if (isValidManifest(manifest)) {
          return manifest;
        }
        lastError = new Error(invalidManifestMessage);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        const status = (error as {statusCode?: number})?.statusCode;
        if (status === 403 || status === 429) {
          core.debug(
            `GitHub API returned HTTP ${status}; trying raw manifest.`
          );
          break;
        }
      }
      core.debug(
        `Attempt ${attempt}/${maxAttempts} to fetch the manifest failed: ${lastError.message}`
      );
      if (attempt < maxAttempts) {
        core.info('Retrying to fetch the manifest...');
        await new Promise(resolve =>
          setTimeout(resolve, 1000 * 2 ** (attempt - 1))
        );
      }
    }

    core.debug(`GitHub API manifest fetch failed: ${lastError?.message}`);
    core.debug(`Getting manifest from ${nodeVersionsManifestUrl}`);
    try {
      const {result} = await this.httpClient.getJson<tc.IToolRelease[]>(
        nodeVersionsManifestUrl
      );
      if (!isValidManifest(result)) {
        throw new Error(invalidManifestMessage);
      }
      return result;
    } catch (error) {
      const message = (error as Error).message;
      throw new Error(
        `Failed to fetch a valid manifest from the GitHub API and raw URL. API: ${lastError?.message}. Raw: ${message}`,
        {cause: error}
      );
    }
  }

  private resolveLtsAliasFromManifest(
    versionSpec: string,
    stable: boolean,
    manifest: INodeRelease[]
  ): string {
    return this.resolveLtsAlias(
      versionSpec,
      manifest.filter(x => x.stable === stable)
    );
  }

  // `releases` must be sorted from newest to oldest, as in both the
  // actions/node-versions manifest and the Node.js dist index.json.
  private resolveLtsAlias(
    versionSpec: string,
    releases: {version: string; lts?: string | false}[]
  ): string {
    const alias = versionSpec.split('lts/')[1]?.toLowerCase();

    if (!alias) {
      throw new Error(
        `Unable to parse LTS alias for Node version '${versionSpec}'`
      );
    }

    core.debug(`LTS alias '${alias}' for Node version '${versionSpec}'`);

    // Supported formats are `lts/<alias>`, `lts/*`, and `lts/-n`. Where asterisk means highest possible LTS and -n means the nth-highest.
    const n = Number(alias);
    const aliases = Object.fromEntries(
      releases
        .filter((x): x is typeof x & {lts: string} => !!x.lts)
        .map(x => [x.lts.toLowerCase(), x])
        .reverse()
    );
    const numbered = Object.values(aliases);
    const release =
      alias === '*'
        ? numbered[numbered.length - 1]
        : n < 0
          ? numbered[numbered.length - 1 + n]
          : aliases[alias];

    if (!release) {
      throw new Error(
        `Unable to find LTS release '${alias}' for Node version '${versionSpec}'.`
      );
    }

    const releaseVersion = release.version.replace(/^v/, '');
    core.debug(
      `Found LTS release '${releaseVersion}' for Node version '${versionSpec}'`
    );

    return releaseVersion.split('.')[0];
  }

  private async getInfoFromManifest(
    versionSpec: string,
    stable: boolean,
    osArch: string,
    manifest: tc.IToolRelease[] | undefined
  ): Promise<INodeVersionInfo | null> {
    let info: INodeVersionInfo | null = null;
    if (!manifest) {
      core.debug('No manifest cached');
      manifest = await this.getManifest();
    }

    const rel = await tc.findFromManifest(
      versionSpec,
      stable,
      manifest,
      osArch
    );

    if (rel && rel.files.length > 0) {
      info = <INodeVersionInfo>{};
      info.resolvedVersion = rel.version;
      info.arch = rel.files[0].arch;
      info.downloadUrl = rel.files[0].download_url;
      info.fileName = rel.files[0].filename;
    }

    return info;
  }

  private isLtsAlias(versionSpec: string): boolean {
    return versionSpec.startsWith('lts/');
  }

  private isLatestSyntax(versionSpec): boolean {
    return ['current', 'latest', 'node'].includes(versionSpec);
  }

  private async verifyNodeVersion(installedDir: string) {
    // tool-cache layout: <root>/node/<version>/<arch>
    const expectedVersion = 'v' + path.basename(path.dirname(installedDir));

    let result: Awaited<ReturnType<typeof exec.getExecOutput>>;

    try {
      result = await exec.getExecOutput('node', ['--version'], {
        silent: true,
        ignoreReturnCode: true
      });
    } catch (err) {
      throw new Error(
        `Node installation failed. Node may not be installed or not on PATH: ${(err as Error).message}`,
        {cause: err}
      );
    }

    if (result.exitCode !== 0) {
      const missingLibrary =
        this.osPlat === 'linux'
          ? result.stderr.match(
              /error while loading shared libraries:\s*(\S+\.so(?:\.\d+)*):\s*cannot open shared object file/i
            )
          : null;

      if (missingLibrary) {
        throw new Error(
          `Node installation failed: missing system library ${missingLibrary[1]}. Install the required library on the runner and retry.`
        );
      }

      throw new Error(
        `Node installation failed: 'node --version' exited with code ${result.exitCode}${result.stderr.trim() ? `: ${result.stderr.trim()}` : ''}`
      );
    }

    const actualVersion = result.stdout.trim();

    if (actualVersion !== expectedVersion) {
      core.debug(
        `Node installation failed: expected ${expectedVersion} but "node --version" reported ${actualVersion || '(empty)'} (installedDir: ${installedDir}).`
      );

      throw new Error(
        `Node ${expectedVersion} installation failed, likely due to an incomplete or corrupted download.`
      );
    }
  }
}
