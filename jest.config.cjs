module.exports = {
  testEnvironment: "jsdom",
  testMatch: ["<rootDir>/tests/frontend/**/*.test.[tj]s?(x)"],
  setupFilesAfterEnv: ["@testing-library/jest-dom"],
  transform: { "^.+\\.tsx?$": "<rootDir>/tests/frontend/typescript-transform.cjs" },
  moduleNameMapper: {
    "^@vexel/ui$": "<rootDir>/packages/ui/index.ts",
    "^@vexel/contracts$": "<rootDir>/packages/contracts/demo-trading.ts",
  },
};
