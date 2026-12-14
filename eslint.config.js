import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/dist/**", "packages/abi/generated/**", "packages/quickjs/lib/abi.ts", "**/node_modules/**", ".cache/**", ".wd/**", ".ro/**", "playwright-report/**", "test-results/**", "components/webdog/ports/webdog/quickjs/**", "components/webdog/ports/webdog/test/pages/**", "components/webdog/ports/webdog/intl/**", "components/webdog/ports/webdog/test/vite/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
);
