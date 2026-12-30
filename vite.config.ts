import { defineConfig } from 'vitest/config';
import prettierMax from 'prettier-max';

export default defineConfig({
  plugins: [prettierMax()],
  test: { include: ['tests/**/*.test.ts'], testTimeout: 15000 },
});
