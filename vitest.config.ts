import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(fileURLToPath(new URL("./migrations/data", import.meta.url)));
  const authMigrations = await readD1Migrations(fileURLToPath(new URL("./migrations/auth", import.meta.url)));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            TEST_AUTH_MIGRATIONS: authMigrations,
            // テスト用の値（秘密ではない）。GitHub は偽の認可サーバー（worker/test/github.ts）に向ける
            GITHUB_CLIENT_ID: "test-client",
            GITHUB_CLIENT_SECRET: "test-secret",
            COOKIE_SECRET: "test-cookie-secret-with-at-least-32-characters",
            ALLOWED_GITHUB_LOGINS: "Owner:1, helper:2",
            DEV_LOGIN: "",
            GITHUB_OAUTH_URL: "https://fake-github.test",
            GITHUB_API_URL: "https://fake-github.test/api",
          },
        },
      }),
    ],
    test: {
      include: ["worker/**/*.test.ts", "web/**/*.test.ts"],
      setupFiles: ["./worker/test/setup.ts"],
    },
  };
});
