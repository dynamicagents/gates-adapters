import tseslint from "typescript-eslint";

const LINTED_FILES = ["src/**/*.ts", "test/**/*.ts"];

/**
 * The boundary. The built-in agents run on the agent runtime and are a package of
 * their own, `@dynamicagents/gates-builtins`, which depends on this one. An adapter
 * that imported either would pull the runtime's release train into every adapter
 * release.
 */
const BOUNDARY_MESSAGE =
  "An adapter does not host agents: the built-ins live in gates-builtins.";

export default tseslint.config(
  {
    extends: [...tseslint.configs.recommended],
    files: LINTED_FILES,
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      // A storage statement (`sql`…``) is a tagged template run for its side
      // effect; the rule stays for everything else.
      "no-unused-expressions": "off",
      "@typescript-eslint/no-unused-expressions": [
        "error",
        { allowTaggedTemplates: true }
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_"
        }
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            { name: "@dynamicagents/agents-core", message: BOUNDARY_MESSAGE },
            { name: "@dynamicagents/core", message: BOUNDARY_MESSAGE },
            { name: "@dynamicagents/gates-builtins", message: BOUNDARY_MESSAGE }
          ],
          patterns: [
            {
              group: [
                "@dynamicagents/agents-core/*",
                "@dynamicagents/core/*",
                "@dynamicagents/gates-builtins/*"
              ],
              message: BOUNDARY_MESSAGE
            }
          ]
        }
      ]
    }
  },
  {
    // Type-aware pass: enables @deprecated detection without switching the
    // whole config to recommendedTypeChecked and its stricter rule set.
    files: LINTED_FILES,
    plugins: { "@typescript-eslint": tseslint.plugin },
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname
      }
    },
    rules: {
      "@typescript-eslint/no-deprecated": "error"
    }
  },
  {
    ignores: [
      "dist/",
      "node_modules/",
      ".wrangler/",
      "worker-configuration.d.ts"
    ]
  }
);
