# Root build artifacts

Root-generated build outputs live under `build/`:

| Path | Owner / command |
| --- | --- |
| `build/` | Production CMake tree (`cmake --preset release`) and dependency cache |
| `build/checkout/` | Checkout native CMake tree (`cmake --preset checkout`, `npm run app:setup`) |
| `build/lint/` | Lint compile database and isolated LLVM environment (`npm run lint:cpp:configure`, `npm run lint:cpp:install`) |
| `build/Debug/` | Windows standalone native executables, tests and Job Owner |
| `build/ci/` | CI CMake tree |
| `build/release-dist/` | Release staging, installers, archives and isolated release smoke fixtures |
| `build/legacy/` | Archived old root build trees; not active CMake build directories |

`node_modules/` and package-local outputs are unchanged. `executable/` remains the explicit checkout runtime/deployment destination: configuration, bootstrap and runtime locators depend on it. `.local/` is not a disposable build directory: it contains configuration and Git worktrees. Never bulk-delete it.

Old CMake caches contain absolute paths. Do not build or reuse a cache after moving it. Configure the new checkout/lint tree afresh; recreate the lint virtual environment at its new location. The production CMake tree stays at `build/`, so its existing cache does not need relocation. Run configure again to update native output paths:

```powershell
cmake --preset checkout
cmake --build --preset checkout-native
# Only when using these workflows:
npm run lint:cpp:install
npm run lint:cpp:configure
```

Root artifact reorganization does not reclaim space by itself. Archived build trees can be removed later after confirming no builds/processes need them. Do not move/delete runtime binaries while they are in use.
