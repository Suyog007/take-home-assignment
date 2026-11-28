// Shared flat ESLint config. Each package's eslint.config.js picks `node` or `web`.
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";

const base = tseslint.config(
  { ignores: ["dist/**", "coverage/**", "**/*.config.*", "**/generated/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "@typescript-eslint/consistent-type-imports": "error",
      // Floating promises in a job/queue system are how work silently disappears.
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
    },
  },
);

// Vitest's asymmetric matchers (expect.stringMatching, expect.any, ...) are typed `any`.
const tests = {
  files: ["**/*.test.ts", "**/*.test.tsx"],
  rules: { "@typescript-eslint/no-unsafe-assignment": "off" },
};

export const node = tseslint.config(...base, tests, {
  languageOptions: { globals: globals.node },
});

export const web = tseslint.config(...base, tests, reactHooks.configs.flat.recommended, {
  languageOptions: { globals: globals.browser },
});
