import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as tc from '@actions/tool-cache';
import {createHash} from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {valid} from 'semver';

export async function installNpm(
  version: string,
  sha512: string
): Promise<void> {
  if (valid(version) !== version) {
    throw new Error('npm-version must be an exact semantic version');
  }
  if (!/^[a-fA-F0-9]{128}$/.test(sha512)) {
    throw new Error('npm-sha512 must be a SHA-512 checksum in hexadecimal');
  }

  const directory = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'setup-node-npm-')
  );
  try {
    const archive = path.join(directory, 'npm.tgz');
    await tc.downloadTool(
      `https://registry.npmjs.org/npm/-/npm-${version}.tgz`,
      archive
    );
    const hash = createHash('sha512');
    for await (const chunk of fs.createReadStream(archive)) {
      hash.update(chunk);
    }
    if (hash.digest('hex') !== sha512.toLowerCase()) {
      throw new Error(`SHA-512 checksum mismatch for npm ${version}`);
    }

    const runnerTemp = process.env['RUNNER_TEMP'];
    if (!runnerTemp) {
      throw new Error('Expected RUNNER_TEMP to be defined');
    }
    // Keep the installation available for later steps; the runner cleans it up.
    const prefix = await fs.promises.mkdtemp(
      path.join(runnerTemp, 'setup-node-npm-prefix-')
    );
    core.info(`Installing npm ${version}`);
    await exec.exec('npm', [
      'install',
      '--global',
      '--prefix',
      prefix,
      '--ignore-scripts',
      archive
    ]);
    core.addPath(
      process.platform === 'win32' ? prefix : path.join(prefix, 'bin')
    );
    const result = await exec.getExecOutput('npm', ['--version'], {
      silent: true
    });
    if (result.stdout.trim() !== version) {
      throw new Error(`Installed npm version does not match ${version}`);
    }
  } finally {
    await fs.promises.rm(directory, {recursive: true, force: true});
  }
}
