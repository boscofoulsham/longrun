import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules", "coverage", ".markscheme", ".longrun", ".traces", "examples/**/repo", ".tools"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { files: ["evals/**/*.mjs"], languageOptions: { globals: { console: "readonly", URL: "readonly", URLSearchParams: "readonly" } } },
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-irregular-whitespace": "error"
    }
  }
);
