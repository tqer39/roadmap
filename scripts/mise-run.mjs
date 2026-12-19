import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cache = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "roadmap-mise");
const release = JSON.parse(await readFile(new URL("./mise-release.json", import.meta.url), "utf8"));
const task = process.argv[2];
const prepare = task === "--prepare";
if (
  (!prepare && !["repo:build", "repo:deploy:cloudflare", "repo:deploy:apply", "repo:deploy:check"].includes(task)) ||
  process.argv.length !== 3
) {
  throw new Error("Cloudflare 用の build・deploy・check タスクだけを指定してください");
}

async function miseBinary() {
  const platform = `${process.platform === "darwin" ? "macos" : process.platform}-${process.arch}`;
  const expected = release.sha256[platform];
  if (!expected) throw new Error("この OS・CPU 用の mise はサポートしていません");
  const verified = (bytes) => createHash("sha256").update(bytes).digest("hex") === expected;
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = resolve(directory, "mise");
    if (candidate.startsWith(`${root}${sep}`)) continue;
    try {
      await access(candidate, constants.X_OK);
      if (verified(await readFile(candidate))) return candidate;
    } catch {
      // PATH にない場合だけ、検証した配布物を専用キャッシュへ導入する。
    }
  }
  const directory = join(cache, release.version);
  const binary = join(directory, "mise");
  let bytes;
  try {
    bytes = await readFile(binary);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!bytes) {
    const url = `https://github.com/jdx/mise/releases/download/v${release.version}/mise-v${release.version}-${platform}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`mise の取得に失敗しました（HTTP ${response.status}）`);
    bytes = Buffer.from(await response.arrayBuffer());
  }
  if (!verified(bytes)) {
    throw new Error("mise の SHA-256 検査に失敗しました。実行しません");
  }
  await mkdir(directory, { recursive: true });
  const temporary = `${binary}.${process.pid}.tmp`;
  await writeFile(temporary, bytes, { mode: 0o700 });
  await chmod(temporary, 0o700);
  await rename(temporary, binary);
  return binary;
}

const binary = await miseBinary();
const state = await mkdtemp(join(tmpdir(), "roadmap-mise-state-"));
// Node と pnpm だけを有効にし、手元用の uv・Terraform・認証ラッパーを要求しない。
const env = {
  ...process.env,
  PATH: `${dirname(binary)}${delimiter}${process.env.PATH ?? ""}`,
  MISE_ENABLE_TOOLS: "node,pnpm",
  PNPM_HOME: process.env.PNPM_HOME || join(cache, "pnpm"),
  MISE_CONFIG_DIR: join(cache, "config"),
  MISE_DATA_DIR: join(cache, "data"),
  MISE_CACHE_DIR: join(cache, "tools"),
  MISE_STATE_DIR: state,
};
let handedOff = false;
try {
  for (const args of [
    ["trust", join(root, "mise.toml")],
    ["run", task],
  ]) {
    if (prepare && args[0] === "run") break;
    const result = spawnSync(binary, args, { cwd: root, env, stdio: prepare ? ["inherit", 2, "inherit"] : "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1;
      break;
    }
  }
  if (prepare && !process.exitCode) {
    const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
    const lines = [
      "PATH",
      "MISE_ENABLE_TOOLS",
      "PNPM_HOME",
      "MISE_CONFIG_DIR",
      "MISE_DATA_DIR",
      "MISE_CACHE_DIR",
      "MISE_STATE_DIR",
    ].map((key) => `export ${key}=${quote(env[key])}`);
    lines.push(`trap 'rm -rf -- "$MISE_STATE_DIR"' EXIT`, `cd ${quote(root)}`);
    console.log(lines.join("\n"));
    handedOff = true;
  }
} finally {
  // 信頼の記録はこの実行だけに限定し、利用者の恒久的な許可を増やさない。
  if (!handedOff) await rm(state, { recursive: true, force: true });
}
