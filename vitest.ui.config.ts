import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { "@": fileURLToPath(new URL("./web", import.meta.url)) } },
  test: { environment: "happy-dom", include: ["web/**/*.test.tsx"] },
});
