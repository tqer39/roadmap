import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const metadataFile = ".vite/licenses.json";
export const licenseFile = "THIRD_PARTY_LICENSES.txt";

type License = { name: string; version: string; identifier?: string; text?: string };
type Package = { directory: string; name: string; version: string; license?: string };

// 配布元が依存を取り込み済みの場合、残された出典から版を読み、保存した原文と照合する。
export function bundledLicenses(code: string, noticesDirectory: string): License[] {
  const entries = new Map<string, License>();
  for (const match of code.matchAll(
    /node_modules\/\.pnpm\/[^/\s]+@([^/@\s]+)\/node_modules\/((?:@[^/\s]+\/)?[^/\s]+)/g,
  )) {
    const [, version, name] = match;
    const key = `${name}@${version}`;
    if (entries.has(key)) continue;
    const directory = join(noticesDirectory, `${name.replaceAll("/", "__")}@${version}`);
    if (!existsSync(join(directory, "package.json"))) throw new Error("取り込み済み依存の許諾文がありません");
    const pkg = packageOf(join(directory, "index.js"));
    if (pkg.name !== name || pkg.version !== version) throw new Error("取り込み済み依存の版が一致しません");
    entries.set(key, licenseOf(pkg));
  }
  return [...entries.values()];
}

function packageOf(id: string): Package {
  let directory = dirname(id.split("?")[0]);
  while (true) {
    const file = join(directory, "package.json");
    if (existsSync(file)) {
      const data = JSON.parse(readFileSync(file, "utf8"));
      if (data.name && data.version) {
        return { directory, name: data.name, version: data.version, license: data.license };
      }
    }
    const parent = dirname(directory);
    if (parent === directory) throw new Error("配布モジュールのパッケージ情報が見つかりません");
    directory = parent;
  }
}

export function completeLicense(entry: License, directory: string): License {
  if (!entry.name || !entry.version || !entry.identifier?.trim() || !entry.text?.trim()) {
    throw new Error("配布依存のライセンス情報または許諾文がありません");
  }
  // Vite は最初の LICENSE だけを読むため、追加の許諾文と NOTICE も保持する。
  const texts = [entry.text.trim()];
  for (const file of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!file.isFile() || !/^(licen[cs]e|copying|notice|copyright)(?:[._-]|$)/i.test(file.name)) continue;
    const text = readFileSync(join(directory, file.name), "utf8").trim();
    if (text && !texts.includes(text)) texts.push(text);
  }
  // package.json の作者・リポジトリ・端末のパス等を公開しない。
  return { name: entry.name, version: entry.version, identifier: entry.identifier, text: texts.join("\n\n") };
}

function licenseOf(pkg: Package): License {
  const file = readdirSync(pkg.directory, { withFileTypes: true }).find(
    (file) => file.isFile() && /^(licen[cs]e|copying)(?:[._-]|$)/i.test(file.name),
  );
  let text = file && readFileSync(join(pkg.directory, file.name), "utf8");
  // この版の npm 配布には本文がない。公式のリリースタグと同じ許諾文だけを補い、更新時は再確認する。
  // https://github.com/cloudflare/workers-sdk/blob/d075a365c9ea0e9d7016090b39601e826f63b205/LICENSE-MIT
  if (!text && pkg.name === "@cloudflare/vite-plugin" && pkg.version === "1.72.2") {
    text = readFileSync(new URL("./third-party/cloudflare-vite-plugin/LICENSE", import.meta.url), "utf8");
  }
  return completeLicense(
    {
      name: pkg.name,
      version: pkg.version,
      identifier: pkg.license,
      text,
    },
    pkg.directory,
  );
}

export function renderLicenses(entries: License[]): string {
  const unique = new Map<string, License>();
  for (const entry of entries) {
    const key = `${entry.name}@${entry.version}`;
    const previous = unique.get(key);
    if (previous && (previous.text !== entry.text || previous.identifier !== entry.identifier)) {
      throw new Error("同じ配布依存のライセンス情報が一致しません");
    }
    unique.set(key, entry);
  }
  return [...unique.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, entry]) => `${entry.name} ${entry.version}\nLicense: ${entry.identifier}\n\n${entry.text}\n`)
    .join("\n----------------------------------------\n\n");
}

export function thirdPartyLicenses(): Plugin {
  const environments = new Map<string, License[]>();
  const cssPackages = new Map<string, Map<string, Package>>();
  return {
    name: "roadmap-third-party-licenses",
    apply: "build",
    enforce: "pre",
    sharedDuringBuild: true,
    async transform(code, id) {
      if (!id.endsWith(".css")) return;
      // CSS の @import は生成後の JS チャンクに残らないので、変換前の解決先を補う。
      const packages = cssPackages.get(this.environment.name) ?? new Map<string, Package>();
      cssPackages.set(this.environment.name, packages);
      const css = code.replace(/\/\*[\s\S]*?\*\//g, "");
      for (const match of css.matchAll(/@(?:import|plugin)\s+(?:url\(\s*)?(?:["']([^"']+)["']|([^\s);]+))/g)) {
        const source = match[1] ?? match[2];
        if (/^(https?:|data:)/.test(source)) continue;
        const resolved = await this.resolve(source, id);
        if (!resolved) throw new Error("CSS の依存を解決できません");
        if (resolved?.id.includes("/node_modules/")) {
          const pkg = packageOf(resolved.id);
          packages.set(`${pkg.name}@${pkg.version}`, pkg);
        }
      }
    },
    generateBundle: {
      order: "post",
      handler(_, bundle) {
        const metadata = bundle[metadataFile];
        if (metadata?.type !== "asset") throw new Error("Vite のライセンス出力がありません");
        const entries: License[] = JSON.parse(String(metadata.source));
        const packages = new Map<string, Package>();
        const bundled: License[] = [];
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== "chunk") continue;
          for (const id of chunk.moduleIds) {
            let pkg: Package | undefined;
            if (!id.startsWith("\0") && id.includes("/node_modules/")) {
              pkg = packageOf(id);
              bundled.push(
                ...bundledLicenses(
                  readFileSync(id.split("?")[0], "utf8"),
                  fileURLToPath(new URL("./third-party", import.meta.url)),
                ),
              );
            }
            // 標準の収集から除外される仮想コードの生成元を、実際の出力にある場合だけ補う。
            if (id === "\0vite/modulepreload-polyfill.js") pkg = packageOf(fileURLToPath(import.meta.resolve("vite")));
            if (id === "\0virtual:cloudflare/worker-entry") {
              pkg = packageOf(fileURLToPath(import.meta.resolve("@cloudflare/vite-plugin")));
            }
            if (id === "\0rolldown/runtime.js") {
              pkg = packageOf(createRequire(import.meta.resolve("vite")).resolve("rolldown"));
            }
            if (id.startsWith("\0") && !pkg) throw new Error("仮想モジュールの許諾文がありません");
            if (pkg) packages.set(`${pkg.name}@${pkg.version}`, pkg);
          }
        }
        for (const [key, pkg] of cssPackages.get(this.environment.name) ?? []) packages.set(key, pkg);
        const completed = entries.map((entry) => {
          const pkg = packages.get(`${entry.name}@${entry.version}`);
          if (!pkg) throw new Error("配布依存のライセンス照合に失敗しました");
          packages.delete(`${entry.name}@${entry.version}`);
          return completeLicense(entry, pkg.directory);
        });
        completed.push(...[...packages.values()].map(licenseOf));
        completed.push(...bundled);
        environments.set(this.environment.name, completed);
        delete bundle[metadataFile];
      },
    },
    buildApp: {
      order: "post",
      async handler(builder) {
        const built = Object.values(builder.environments).filter((environment) => environment.isBuilt);
        if (!built.some((environment) => environment.name === "client")) throw new Error("静的配布先がありません");
        const entries = built.flatMap((environment) => {
          const entries = environments.get(environment.name);
          if (!entries) throw new Error("ビルド環境のライセンス収集が完了していません");
          return entries;
        });
        const text = renderLicenses(entries);
        for (const environment of built) {
          writeFileSync(resolve(environment.config.root, environment.config.build.outDir, licenseFile), text);
        }
      },
    },
  };
}
