# Chat UI SDK — local integration

**0.3.0 migration:** headless presentation/selection operations now live in two
independent SDKs. React receives caller-composed ports, not SDK dependencies.
See [Presentation / Composer SDK integration](PRESENTATION_COMPOSER_SDK_INTEGRATION.md)
for changed exports, ownership, verification and build/remove/reinstall commands.

## Ownership and installation mode

- `package/chat-ui-react`: reusable browser/React presentation, its CSS/assets and dictionaries.
- `package/chat-client`: independent headless viewport, Send recovery and explicit resync.
- `workspace-frontend`: Desktop application transport, client/Host adapters and composition. The independent Rust `workspace-backend` owns backend operations.
  See [Chat Client SDK integration](CHAT_CLIENT_SDK_INTEGRATION.md).
- `plugins/chat-workspace`: launcher, browser bundle and application Host adapters.
- Each owner has its **own** node_modules. Do not junction the composition's
  node_modules to the launcher, and do not copy SDK dist into node_modules by hand.
- The Chat Workspace application uses npm with `install-links=true`: its `file:`
  dependencies are packed, not installed as directory junctions. This setting
  belongs to the two application owners and its installer, not the independent
  Chat UI SDK (which has no local `file:` dependencies or package `.npmrc`).
- SDK `react`/`react-dom` remain peer dependencies. The launcher browser builds
  explicitly alias React and its subpaths to the launcher's installation.
  SDK-only first-paint markup is packaged as `@hh/chat-ui-react/skeleton.html`;
  the launcher never resolves the SDK's internal React installation.

## Commands (PowerShell, repository root)

Requires Node 24+ and npm. Existing UI build/test tooling also requires Bun;
Bun is a build/test tool, never the production Session/SQLite runtime.
Close a running dev build/watcher before installing dependencies.

### Develop and package the SDK alone

```powershell
cd D:\homegrowh_harness
cd package\chat-ui-react
npm ci                 # install SDK dependencies only
npm run build           # build SDK only
npm run typecheck
npm test
npm pack --dry-run      # inspect the distributable without writing it
npm pack                # create a versioned .tgz when needed
```

Install the resulting `.tgz` from the **consumer's** directory using ordinary
`npm install <tarball-path>`. If/when the SDK is released to a registry,
consumers can instead install it by package name and version. Its current
`private: true` forbids publishing it to the npm registry.
The SDK's `package.json` owns its own `build`, `typecheck` and `test` scripts;
there is no root `sdk:install` command that mixes installing with building.

### Set up the complete Chat Workspace application

The following commands are for the **whole Chat Workspace application**, not
for installing or updating the SDK alone:

```powershell
cd D:\homegrowh_harness
npm run chat:install -- --plan   # optional: no changes/install
npm run chat:install
npm run chat:build
npm run chat:check
```

Run one command at a time; stop if any command fails. SDK **0.2.0** has
**zero `@hh/*` or local `file:` dependencies**. React and React DOM remain
peers, and the remaining UI dependencies are ordinary third-party packages.
Standalone installation is validated by packing the SDK into a real tarball and
installing/rendering it in package-owned `.test-artifacts/` consumer fixtures.
Caller-composed headless packages are separately packed and installed, not React
SDK dependencies. No package is copied manually into node_modules.
The application owns protocol conversion, HHError normalization, and an optional
VS Code file icon provider; the SDK owns only presentation-facing types.

The application-wide `chat:install`:

1. Detaches **only** the recognized legacy junction
   `package/chat-workspace/node_modules -> plugins/chat-workspace/node_modules`.
   Its target is retained. A regular directory is left for npm to manage; an
   unexpected user-defined junction is rejected, never recursively deleted.
2. Runs real npm installs, in order: desktop protocol, file explorer icons,
   Chat UI SDK, Chat Client SDK, MCP workspace, Parse Token SDK, Tool Status SDK, event dispatcher,
   composition, launcher. Builds
   standalone SDKs before packing them for consumers. It does not use `--force`,
   `--legacy-peer-deps`, manual package copies or a fallback install strategy.
   The other package/library owners here are dependencies of the **application
   install workflow**, not dependencies of the standalone Chat UI SDK.
3. Consumers whose v3 lockfile root metadata matches the current manifest use
   `npm ci` to replace installed package copies deterministically. A missing or
   stale lockfile (for example after adding `@hh/parse-token`) selects
   `npm install` up front to refresh the lockfile. Malformed JSON and npm failures
   stop immediately; there is no retry from a failed `ci` to `install`.

`chat:build` compiles the backend and desktop renderer using the already
installed SDK artifact, without rebuilding or importing its source. Runtime dependencies/native executables of the
existing application must already be available; this command does not compile
C++ or install the Electron Host.

`chat:check` runs SDK artifact/boundary tests, application typechecks and the
focused UI integration suite. It does **not** replace `verify:semantic` or the
full legacy chat tests; those gates retain their own known failures.

## Lockfiles

The first install after this migration is `npm install` (as run by chat:install),
not `npm ci`: it replaces old linked SDK directories with packed dependencies and
refreshes npm lockfiles. Commit the resulting package-lock.json files once
the installation and checks succeed. Subsequent `npm ci` must use the same
`install-links=true` configuration and pack locally declared dependencies.

The old launcher bun.lock is retained, not hand-edited or treated as proof of an
npm install. Do not run `bun install --frozen-lockfile` against that legacy lock
for this npm migration. Bun can still run the renderer build/tests without
managing dependency installation.

## Rebuilding UI changes

After editing SDK source, run `npm run build` or `npm test` from the SDK
package directory, independently of application installs.
For the application to consume the updated SDK, update the SDK version and
reinstall its packed artifact in the application (`chat:install`) before
`npm run chat:build`. This application-wide step is not needed to build/test
the SDK alone.
Consumers import only enumerated `@hh/chat-ui-react` exports. Wire schema,
HHError, Session/DB permissions and native ownership do not change as part of
this integration.

## Why package-level commands instead of a root SDK installer?

Production monorepos use package-owned `build`/`test` scripts and invoke them
through a workspace/task-runner filter when they need orchestration. For example:
[Vercel AI SDK](https://github.com/vercel/ai/blob/main/packages/ai/package.json)
uses package-level scripts with a Turborepo build,
[Radix Primitives](https://github.com/radix-ui/primitives/blob/main/package.json)
uses `pnpm --filter`, and
[Fluent UI Contrib](https://github.com/microsoft/fluentui-contrib/blob/main/CONTRIBUTING.md)
uses `yarn nx run <name>:build`.
This repository does **not** opt into root npm workspaces at this stage:
npm auto-links local workspace packages during install, which would undo the
explicit packed/no-junction boundary currently required by Chat Workspace.
