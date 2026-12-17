import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createBuilder } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { bundledLicenses, completeLicense, licenseFile, renderLicenses, thirdPartyLicenses } from "./build-licenses";

const directories: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "license-test-"));
  directories.push(root);
  return root;
}
function put(root: string, path: string, text: string) {
  const full = join(root, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, text);
}
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("配布許諾文", () => {
  it("NOTICE と追加の許諾文を保持し、パッケージの私的メタデータを出力しない", () => {
    const root = fixture();
    put(root, "LICENSE", "許諾文");
    put(root, "LICENSE.extra", "追加の許諾文");
    put(root, "NOTICE.txt", "必要な帰属表示");
    const entry = completeLicense(
      { name: "example", version: "1.0.0", identifier: "MIT", text: "許諾文", privatePath: root } as never,
      root,
    );
    const text = renderLicenses([entry, entry]);
    expect(text).toContain("追加の許諾文");
    expect(text).toContain("必要な帰属表示");
    expect(text.match(/example 1.0.0/g)).toHaveLength(1);
    expect(text).not.toContain(root);
    expect(text).not.toContain("privatePath");
  });

  it.each([undefined, "", "   "])("許諾文が欠落・空の場合は拒否する: %s", (text) => {
    expect(() => completeLicense({ name: "example", version: "1", identifier: "MIT", text }, fixture())).toThrow(
      "許諾文がありません",
    );
  });

  it("同じ名前と版の本文が異なれば拒否する", () => {
    const entry = { name: "example", version: "1", identifier: "MIT", text: "許諾文" };
    expect(() => renderLicenses([entry, { ...entry, text: "異なる許諾文" }])).toThrow("一致しません");
  });

  it("パッケージに取り込み済みの依存を出典の版と照合し、欠落と版の不一致を拒否する", () => {
    const root = fixture();
    const code = "//#region ../../node_modules/.pnpm/nested-example@2.0.0/node_modules/nested-example/index.js";
    expect(() => bundledLicenses(code, root)).toThrow("許諾文がありません");
    put(
      root,
      "nested-example@2.0.0/package.json",
      JSON.stringify({ name: "nested-example", version: "2.0.0", license: "MIT" }),
    );
    put(root, "nested-example@2.0.0/LICENSE", "取り込み済み依存の許諾文");
    expect(renderLicenses(bundledLicenses(code, root))).toContain("取り込み済み依存の許諾文");
    expect(renderLicenses(bundledLicenses(code, root))).not.toContain("node_modules");
    put(
      root,
      "nested-example@2.0.0/package.json",
      JSON.stringify({ name: "nested-example", version: "3.0.0", license: "MIT" }),
    );
    expect(() => bundledLicenses(code, root)).toThrow("版が一致しません");
  });
});

async function buildFixture(missing?: "client" | "server" | "css") {
  const root = fixture();
  for (const environment of ["client", "server"]) {
    const name = `${environment}-example`;
    put(root, `${environment}.js`, `import { value } from "${name}"; console.log(value);`);
    put(
      root,
      `node_modules/${name}/package.json`,
      JSON.stringify({ name, version: "1.2.3", license: "Apache-2.0", type: "module", main: "index.js" }),
    );
    put(root, `node_modules/${name}/index.js`, `export const value = "${environment}";`);
    if (missing !== environment) put(root, `node_modules/${name}/LICENSE`, `${environment} の許諾文`);
    put(root, `node_modules/${name}/NOTICE`, `${environment} の帰属表示`);
  }
  put(root, "style.css", '/* @import "unused-comment"; */ @import url(style-example);');
  put(root, "client.js", 'import "./style.css"; import { value } from "client-example"; console.log(value);');
  put(
    root,
    "node_modules/style-example/package.json",
    JSON.stringify({ name: "style-example", version: "1.0.0", license: "MIT", exports: "./style.css" }),
  );
  put(root, "node_modules/style-example/style.css", "body { color: red; }");
  if (missing !== "css") put(root, "node_modules/style-example/LICENSE", "CSS の許諾文");
  put(root, "node_modules/unused-example/package.json", JSON.stringify({ name: "unused-example", version: "1" }));
  const builder = await createBuilder({
    configFile: false,
    root,
    logLevel: "silent",
    plugins: [thirdPartyLicenses()],
    build: { license: { fileName: ".vite/licenses.json" }, modulePreload: false },
    environments: {
      client: { build: { outDir: "dist/client", rolldownOptions: { input: join(root, "client.js") } } },
      server: {
        consumer: "server",
        build: { outDir: "dist/server", ssr: true, rolldownOptions: { input: join(root, "server.js") } },
        resolve: { noExternal: true },
      },
    },
    builder: {
      buildApp: async (builder) => {
        await Promise.all(Object.values(builder.environments).map((environment) => builder.build(environment)));
      },
    },
  });
  await builder.buildApp();
  return root;
}

it("Vite の実ビルドで client と Worker 相当の環境を統合し、両配布先に同じ本文を出す", async () => {
  const root = await buildFixture();
  const text = readFileSync(join(root, "dist/client", licenseFile), "utf8");
  expect(text).toContain("client-example 1.2.3");
  expect(text).toContain("server-example 1.2.3");
  expect(text).toContain("server の帰属表示");
  expect(text).toContain("client の許諾文");
  expect(text).toContain("CSS の許諾文");
  expect(text).not.toContain("unused-example");
  expect(text).not.toContain(root);
  expect(readFileSync(join(root, "dist/server", licenseFile), "utf8")).toBe(text);
});

it.each(["client", "server", "css"] as const)("%s の依存の許諾文が欠けた場合は実ビルドが失敗する", async (missing) => {
  await expect(buildFixture(missing)).rejects.toThrow("許諾文がありません");
});

it("実際の Cloudflare 構成でも CSS・仮想コード・取り込み済み依存の許諾文を静的に配布する", () => {
  execFileSync(process.execPath, ["node_modules/vite/bin/vite.js", "build"], { stdio: "pipe" });
  const text = readFileSync(join("dist/client", licenseFile), "utf8");
  const names = text.split("\n----------------------------------------\n\n").map((section) => section.split(" ")[0]);
  for (const name of [
    "@cfworker/json-schema",
    "content-type",
    "rolldown",
    "tailwindcss",
    "vite",
    "@cloudflare/vite-plugin",
  ]) {
    expect(names).toContain(name);
  }
  expect(text).toContain("END OF TERMS AND CONDITIONS");
  expect(text).not.toContain(process.cwd());
  expect(text).not.toContain(homedir());
  expect(existsSync("dist/client/.vite/licenses.json")).toBe(false);
  expect(readFileSync(join("dist/roadmap", licenseFile), "utf8")).toBe(text);
}, 30_000);
