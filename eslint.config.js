import tseslint from "typescript-eslint";

const LINTED_FILES = ["src/**/*.ts", "test/**/*.ts"];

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
          // The built-in agents run on the agent runtime and stay in the
          // deploying gate. A published adapter package that imported
          // it would pull the runtime's release train into every gate.
          paths: [
            {
              name: "@dynamicagents/agents-core",
              message:
                "An adapter does not host agents: the built-ins live in the deploying gate."
            },
            {
              name: "@dynamicagents/core",
              message:
                "An adapter does not host agents: the built-ins live in the deploying gate."
            }
          ],
          patterns: [
            {
              group: ["@dynamicagents/agents-core/*", "@dynamicagents/core/*"],
              message:
                "An adapter does not host agents: the built-ins live in the deploying gate."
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
