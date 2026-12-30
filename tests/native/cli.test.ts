// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { test } from 'vitest';
import { checkArguments } from '../cli.ts';

test(
  'help and invalid options exit without creating a workspace',
  checkArguments,
  60000
);
