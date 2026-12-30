import { expect, test } from 'vitest';
import { verifiedTarget } from '../compatibility/runner/registration.ts';

test('official results require evidence of the selected native operation', () => {
  expect(verifiedTarget('blob/conditions', ['headers'], 170)).toBe(false);
  expect(verifiedTarget('blob/conditions', ['headers', 'read'], 170)).toBe(
    true
  );
  expect(verifiedTarget('blob/conditions', [], 17)).toBe(false);
  expect(verifiedTarget('table/unit/serialization.unit', ['decode'], 22)).toBe(
    false
  );
  expect(verifiedTarget('table/unit/serialization.unit', ['encode'], 22)).toBe(
    true
  );
});
