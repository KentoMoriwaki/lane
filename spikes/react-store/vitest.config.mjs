import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// LANE = lanes/ 以下のどれを `@lane` として読むか（setup.sh が作る）
const lane = process.env.LANE ?? "released";

export default defineConfig({
  resolve: {
    alias: {
      "@lane": fileURLToPath(new URL(`./lanes/${lane}/index.ts`, import.meta.url)),
    },
  },
  test: { testTimeout: 20_000 },
});
