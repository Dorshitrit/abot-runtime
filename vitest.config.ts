import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { defineConfig } from "vitest/config";

const tempRoot = realpathSync(tmpdir());

export default defineConfig({
  test: {
    // Start fixtures under the same physical root used by filesystem checks (e.g. /var on macOS).
    env: tempRoot === tmpdir() ? {} : { TMPDIR: tempRoot },
    include: [
      "src/runtime/__tests__/**/*.test.ts",
      "src/capabilities/__tests__/**/*.test.ts",
      "src/model-gateway/**/*.test.ts",
      "src/provider-auth/**/*.test.ts",
      "src/sessions/**/*.test.ts",
      "src/shared/**/*.test.ts",
      "src/web-ui/**/*.test.ts",
      "tests/private/**/*.test.ts",
      "plugins/gmail/tests/**/*.test.ts",
      "plugins/google-calendar/tests/**/*.test.ts",
    ],
  },
});
