import type { Config } from 'jest'

const config: Config = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/?(*.)+(spec|test).ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  // Each worker is restarted once it holds this much, so the full run no longer runs out of memory in CI (AUT-395).
  workerIdleMemoryLimit: '1536MB',
  // No test may send real email (AUT-50): transports off before .env loads, and a guard that fails any attempt.
  // Settings tests rely on are fixed too, so a run without `.env` (CI) behaves like a local one.
  setupFiles: ['<rootDir>/src/test/disableEmail.ts', '<rootDir>/src/test/fixedSettings.ts'],
  // TEST_CLOCK_SHIFT_DAYS moves the clock ahead to catch tests with fixed dates that will pass (AUT-420).
  setupFilesAfterEnv: ['<rootDir>/src/test/blockRealEmail.ts', '<rootDir>/src/test/shiftClock.ts'],
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/index.ts',
    '!src/**/*.routes.ts',
    '!src/scripts/**',
    '!src/migrations/**',
    '!src/test/**',
  ],
  coverageDirectory: '<rootDir>/coverage',
  coveragePathIgnorePatterns: ['/node_modules/', '/dist/'],
  coverageThreshold: {
    global: {
      branches: 80,
      functions: 80,
      lines: 80,
      statements: 80,
    },
  },
}

export default config
