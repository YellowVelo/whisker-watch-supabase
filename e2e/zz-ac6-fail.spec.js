// TEMPORARY (spec 0092 AC6): deliberately fails to prove CI uploads the
// playwright-report artifact. Writes no data. Reverted right after.
import { test, expect } from '@playwright/test'

test('spec 0092 AC6 deliberate failure', async () => {
  expect(1).toBe(2)
})
