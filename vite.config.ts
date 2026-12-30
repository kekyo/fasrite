// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { defineConfig } from 'vitest/config';
import prettierMax from 'prettier-max';

export default defineConfig({
  plugins: [prettierMax()],
  test: { include: ['tests/**/*.test.ts'], testTimeout: 15000 },
});
