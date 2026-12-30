/**
 * Unified Jest Configuration
 *
 * Uses Jest's `projects` feature to run backend (node) and frontend (jsdom)
 * tests from a single config. This replaces the previous separate configs:
 *   - jest.config.ts.js (backend)
 *   - jest.config.frontend.js (frontend)
 */

/** Shared settings applied to all projects */
const sharedConfig = {
    preset: 'ts-jest',
    rootDir: '.',
    transform: {
        '^.+\\.tsx?$': [
            'ts-jest',
            {
                tsconfig: 'tsconfig.json',
            },
        ],
    },
    moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
    clearMocks: true,
    restoreMocks: true,
};

module.exports = {
    // Top-level settings
    verbose: true,
    // Note: forceExit is NOT set here so local runs surface unclosed handle warnings.
    // CI uses --forceExit on the command line as a safety net against hangs.
    detectOpenHandles: true,
    testTimeout: 15000,
    coverageDirectory: 'coverage',
    // 'json-summary' writes coverage/coverage-summary.json — the input the CI PR
    // "Coverage summary" step reads (guarded by -f, so it silently no-ops without
    // it). Without this reporter the advertised per-PR coverage table never
    // renders. (N30)
    coverageReporters: ['text', 'lcov', 'html', 'json-summary'],

    // Coverage thresholds MUST live here at the root: Jest ignores
    // coverageThreshold inside a `projects` entry (it only prints a validation
    // warning), which left the documented thresholds unenforced until R78.
    // `global` covers the backend; the frontend has its own path key. Values are
    // ratchets set just below the 2026-12-05 measurement: raise them as coverage
    // grows, never lower them to get green.
    coverageThreshold: {
        global: { statements: 87, branches: 77, functions: 84, lines: 88 },
        './src/frontend/': { statements: 87, branches: 72, functions: 78, lines: 89 },
    },
    projects: [
        // ── Backend tests (Node environment) ──
        {
            ...sharedConfig,
            displayName: 'backend',
            testEnvironment: 'node',
            moduleDirectories: ['node_modules', 'src'],
            testMatch: ['**/__tests__/**/*.test.ts'],
            testPathIgnorePatterns: ['/node_modules/', '/dist/', '/helpers/', '/__tests__/frontend/'],
            transformIgnorePatterns: ['/node_modules/(?!(@socket.io|socket.io-client)/)'],
            moduleNameMapper: {
                '^@/(.*)$': '<rootDir>/src/$1',
                '^@config/(.*)$': '<rootDir>/src/config/$1',
                '^@services/(.*)$': '<rootDir>/src/services/$1',
                '^@errors/(.*)$': '<rootDir>/src/errors/$1',
                '^@utils/(.*)$': '<rootDir>/src/utils/$1',
                '^@middleware/(.*)$': '<rootDir>/src/middleware/$1',
                '^@routes/(.*)$': '<rootDir>/src/routes/$1',
                '^@socket/(.*)$': '<rootDir>/src/socket/$1',
                '^@validators/(.*)$': '<rootDir>/src/validators/$1',
                '^@types/(.*)$': '<rootDir>/src/types/$1',
                '^@shared/(.*)$': '<rootDir>/src/shared/$1',
            },
            collectCoverageFrom: [
                'src/**/*.ts',
                '!src/index.ts',
                '!src/__tests__/**',
                '!src/types/**',
                '!src/frontend/**',
            ],
        },

        // ── Frontend tests (jsdom environment) ──
        {
            ...sharedConfig,
            displayName: 'frontend',
            // Compile with the browser settings (bundler resolution). Under the
            // server's node16 module mode, dynamic import() stays native, which
            // Jest cannot run; here ts-jest turns it into a mockable require().
            transform: {
                '^.+\\.tsx?$': ['ts-jest', { tsconfig: 'tsconfig.frontend.json' }],
            },
            testEnvironment: 'jsdom',
            // jsdom lacks TextEncoder/TextDecoder (used by the URL word codec, R6)
            setupFiles: ['<rootDir>/src/__tests__/helpers/jsdomPolyfills.ts'],
            testMatch: ['**/__tests__/frontend/**/*.test.ts'],
            testPathIgnorePatterns: ['/node_modules/', '/dist/'],
            // Map .js imports in frontend source to .ts files so ts-jest can resolve them
            moduleNameMapper: {
                '^(\\.\\.?\\/.*)\\.js$': '$1',
            },
            collectCoverageFrom: ['src/frontend/**/*.ts', '!src/frontend/types/**'],
        },
    ],
};
