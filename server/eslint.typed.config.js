// Type-aware promise-safety lint (R82). Separate from eslint.config.js because
// type information makes it several times slower; CI runs it as its own step
// (`npm run lint:promises`). A floating promise rejects unhandled, and
// production shuts down on any unhandled rejection (src/index.ts), so every
// fire-and-forget call must be awaited, .catch()ed, or explicitly `void`ed.
module.exports = [
    { ignores: ['node_modules/**', 'coverage/**', 'dist/**', 'src/__tests__/**', 'src/frontend/**'] },
    {
        files: ['src/**/*.ts'],
        languageOptions: {
            parser: require('@typescript-eslint/parser'),
            parserOptions: { project: './tsconfig.json', tsconfigRootDir: __dirname },
        },
        plugins: { '@typescript-eslint': require('@typescript-eslint/eslint-plugin') },
        linterOptions: { reportUnusedDisableDirectives: 'off' },
        rules: {
            '@typescript-eslint/no-floating-promises': 'error',
            '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { arguments: false } }],
            '@typescript-eslint/await-thenable': 'error',
        },
    },
];
