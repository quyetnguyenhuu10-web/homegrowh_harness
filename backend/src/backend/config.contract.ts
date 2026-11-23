/** Root-owned configuration, with no workspace/composer/Host lifecycle fields. */

export type RootConfig = {
  root: string;
  databaseRoot: string;
  catalogDbPath: string;
  backendConfigPath: string;
  runtimePath: string;
  protocolPath: string;
  nativeExecutable: string;
};
