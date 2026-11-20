import { describe, expect, test } from "bun:test";
import icons from "../vscode-icons.json";
import manifest from "../vscode-icon-associations.json";
import { resolveVscodeIconsTreeIcon } from "../vscodeIcons.js";

const icon = (name: string, directory = false, expanded = false) =>
  decodeURIComponent(resolveVscodeIconsTreeIcon(name, directory, expanded));

function expectArtwork(name: string, id: keyof typeof icons.icons, directory = false, expanded = false) {
  expect(icon(name, directory, expanded)).toContain(icons.icons[id].body);
}

describe("generated upstream associations", () => {
  test("include hundreds of file names, extensions and folders without hand-maintained aliases", () => {
    expect(Object.keys(manifest.fileNames).length).toBeGreaterThan(1000);
    expect(Object.keys(manifest.fileExtensions).length).toBeGreaterThan(400);
    expect(Object.keys(manifest.languageExtensions).length).toBeGreaterThan(400);
    expect(Object.keys(manifest.folderNames).length).toBeGreaterThan(400);
    expect(manifest.fileNames["package.json"]).toBe("file-type-npm");
    expect(manifest.folderNames["node_modules"]).toBe("folder-type-node");
  });

  test("exact names win over extensions, with case-insensitive Windows paths", () => {
    expectArtwork("package.json", "file-type-npm");
    expect(icon("package.json")).toBe(icon("package-lock.json"));
    expect(icon(" C:\\repo\\README.MD ")).toBe(icon("README.md"));
    expectArtwork("tsconfig.build.json", "file-type-tsconfig");
    expectArtwork("astro.config.ts", "file-type-astroconfig");
    expectArtwork("Dockerfile", "file-type-docker");
    expectArtwork("LICENSE", "file-type-license");
    expectArtwork(".gitignore", "file-type-git");
  });

  test("multi-part suffix and language fallback select a real matching icon", () => {
    expectArtwork("model.d.ts", "file-type-typescriptdef");
    expectArtwork("main.tsx", "file-type-reactts");
    expectArtwork("main.jsx", "file-type-reactjs");
    expectArtwork("main.ts", "file-type-typescript");
    expectArtwork("data.yml", "file-type-yaml");
    expectArtwork("data.yaml", "file-type-yaml");
    expectArtwork("main.cpp", "file-type-cpp");
    expectArtwork("photo.png", "file-type-image");
    expect(icon("main.tsx")).not.toBe(icon("main.ts"));
  });

  test("unrecognized types use the default artwork, not an unrelated filename stem", () => {
    expectArtwork("my-custom-name.unknown-wild-extension", "default-file");
    expectArtwork("unrecognized-folder", "default-folder", true);
    expectArtwork("unrecognized-folder", "default-folder-opened", true, true);
  });

  test("folder associations cover named folders and their opened artwork", () => {
    expectArtwork("lib", "folder-type-library", true);
    expectArtwork("lib", "folder-type-library-opened", true, true);
    expectArtwork("__mocks__", "folder-type-mock", true);
    expectArtwork(".github", "folder-type-github", true);
    expectArtwork("D:\\repo\\node_modules", "folder-type-node", true);
    expectArtwork("build-cache", "folder-type-dist", true);
    expectArtwork("src-generated", "folder-type-src", true);
    expect(icon("lib", true)).not.toBe(icon("lib", true, true));
  });

  test("local compatibility covers Oxlint variants absent from upstream source", () => {
    expectArtwork("oxlint.config.js", "file-type-oxc");
    expectArtwork(".oxlintrc", "file-type-oxc");
  });
});
