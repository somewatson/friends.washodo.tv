import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
    eslint.configs.recommended,
    ...tseslint.configs.recommended,
    {
        ignores: ["dist/**", "node_modules/**"],
    },
    {
        files: ["public/**/*.js"],
        languageOptions: {
            globals: {
                window: "readonly",
                document: "readonly",
                navigator: "readonly",
                console: "readonly",
                fetch: "readonly",
                AbortController: "readonly",
                setTimeout: "readonly",
                clearTimeout: "readonly",
                confirm: "readonly",
                Sortable: "readonly",
                api: "readonly",
                notify: "readonly",
                BASE_URL: "readonly",
                renderStreamers: "readonly",
                renderDiscord: "readonly",
                updateDiscordGlobalStatus: "readonly",
                renderMattermost: "readonly",
                renderBroadcasts: "readonly",
                renderSystem: "readonly",
                renderLogs: "readonly",
                renderDiscordLogs: "readonly",
                renderAnalytics: "readonly",
            },
            ecmaVersion: "latest",
            sourceType: "module",
        },
        rules: {
            "no-unused-vars": "off",
            "@typescript-eslint/no-unused-vars": "off",
            "no-console": "off",
        },
    },
    {
        files: ["src/**/*.ts"],
        rules: {
            "no-console": "off",
            "@typescript-eslint/no-explicit-any": "off",
            "@typescript-eslint/no-unused-vars": "off",
            "@typescript-eslint/no-require-imports": "off",
            "@typescript-eslint/ban-ts-comment": "off",
            "prefer-const": "off",
            "preserve-caught-error": "off",
        },
    },
);
