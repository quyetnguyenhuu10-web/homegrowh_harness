# Shared file and folder icons

`resolveVscodeIconsTreeIcon(name, isDirectory, expanded)` is the single resolver
used by Git Explorer, Open File, and the Chat Workspace folder picker. It uses
vendored artwork and an offline, generated name/extension/folder manifest.

The resolver prefers exact filenames (including generated config filenames),
then the longest matching file extension, then a matching language association.
Folders use official folder-name associations and opened variants. Unrecognized
items always get the corresponding default icon. No network request or
filesystem probe happens when rendering a tree row.

## Updating associations

To regenerate `vscode-icon-associations.json` from the upstream
[`vscode-icons` manifests](https://github.com/vscode-icons/vscode-icons/tree/master/src/iconsManifest):

```powershell
npm --prefix package/file-explorer-icons run refresh:associations
npm --prefix package/file-explorer-icons run test
npm --prefix package/file-explorer-icons run build
```

This is an explicit **maintainer** action. Normal development builds and
installed releases consume only the checked-in JSON and artwork. Entries whose
artwork is not in the vendored icon set are excluded rather than producing
broken images. When publishing an updated SDK, refresh its `file:`-dependent
consumer installation before building the Chat Workspace UI; those dependencies
are packed copies, not live links.

Artwork comes from `@iconify-json/vscode-icons` 1.2.70. The underlying
`vscode-icons` artwork has its own CC BY-SA and brand licensing; the project
source is MIT-licensed. Preserve the applicable upstream notices.
