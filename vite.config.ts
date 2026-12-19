import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { unstable_getVarsForDev } from "wrangler";
import { thirdPartyLicenses } from "./build-licenses";

export default defineConfig(({ command, isPreview }) => ({
  plugins: [
    react(),
    thirdPartyLicenses(),
    tailwindcss(),
    cloudflare({
      config: (config) => {
        if (command === "build") {
          const domain = process.env.ROADMAP_CUSTOM_DOMAIN;
          const workersDev = process.env.ROADMAP_WORKERS_DEV;
          if (workersDev) {
            if (workersDev !== "false" || domain) {
              throw new Error("ROADMAP_WORKERS_DEV は false だけを指定でき、ROADMAP_CUSTOM_DOMAIN と併用できません");
            }
            return { workers_dev: false, preview_urls: false };
          }
          if (!domain) return;
          if (
            !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domain) ||
            domain.length > 253
          ) {
            throw new Error(
              "ROADMAP_CUSTOM_DOMAIN は小文字の DNS ホスト名だけを指定してください（URL・空白・末尾ドットは不可）",
            );
          }
          return { routes: [{ pattern: domain, custom_domain: true }], workers_dev: false, preview_urls: false };
        }
        if (command !== "serve" || isPreview) return;
        // secrets.required があっても .dev.vars の DEV_LOGIN を読めるよう、開発時だけ宣言する。
        const localVars = { ...config.vars, DEV_LOGIN: "" };
        const keys = config.secrets?.required ?? [];
        const overrides = Object.fromEntries(
          keys.flatMap((key) => {
            const value = process.env[`ROADMAP_KEYCHAIN_${key}`];
            return value ? [[key, value]] : [];
          }),
        );
        if (Object.keys(overrides).length === 0) return { vars: localVars };
        const fallback = unstable_getVarsForDev(
          config.userConfigPath,
          undefined,
          localVars,
          process.env.CLOUDFLARE_ENV,
          true,
          config.secrets,
        );
        // .dev.vars は環境変数より優先される。既存値をメモリへ読み、再読込先は空の
        // ディレクトリへ向ける。キーチェーンの値を平文ファイルへ書かない。
        const directory = mkdtempSync(join(tmpdir(), "roadmap-dev-env-"));
        process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
        return {
          userConfigPath: join(directory, "wrangler.jsonc"),
          vars: {
            ...Object.fromEntries(Object.entries(fallback).map(([key, binding]) => [key, binding.value])),
            ...overrides,
          },
          secrets: { required: [] },
        };
      },
    }),
  ],
  resolve: { alias: { "@": fileURLToPath(new URL("./web", import.meta.url)) } },
  // 本番のビルドではソースマップを出さない（設計書 8.2）
  build: { sourcemap: false, license: { fileName: ".vite/licenses.json" } },
}));
