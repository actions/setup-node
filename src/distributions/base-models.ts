export interface NodeInputs {
  versionSpec: string;
  arch: string;
  auth?: string;
  checkLatest: boolean;
  allowAlpha: boolean;
  stable: boolean;
  mirror: string;
  mirrorToken: string;
  forceMirror?: boolean;
}

export interface INodeVersionInfo {
  downloadUrl: string;
  resolvedVersion: string;
  arch: string;
  fileName: string;
}

export interface INodeVersion {
  version: string;
  files: string[];
  lts?: string | false;
}
