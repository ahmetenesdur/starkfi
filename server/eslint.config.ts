import eslint from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";
import prettierConfig from "eslint-config-prettier";
import globals from "globals";

export default defineConfig(
	globalIgnores(["dist/", "node_modules/"]),
	eslint.configs.recommended,
	tseslint.configs.recommendedTypeChecked,
	prettierConfig,
	{
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
			globals: {
				...globals.node,
			},
			parserOptions: {
				projectService: {
					allowDefaultProject: ["eslint.config.ts", "vitest.config.ts"],
				},
				tsconfigRootDir: import.meta.dirname,
			},
		},
		rules: {
			"@typescript-eslint/no-unused-vars": [
				"error",
				{ argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
			],
			"@typescript-eslint/consistent-type-imports": "error",
		},
	},
	{
		// Mocks have async signatures without awaiting anything, and Vitest types its matchers as any.
		files: ["src/**/*.test.ts", "src/testing/**"],
		rules: {
			"@typescript-eslint/require-await": "off",
			"@typescript-eslint/no-unsafe-assignment": "off",
		},
	}
);
