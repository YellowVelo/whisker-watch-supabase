// TEMPORARY (spec 0092 AC6 review fix): types dummy values into the login
// form, then deliberately fails, to prove CI's failure files never contain
// a typed password. No real credentials, no sign-in, no data written.
// Reverted right after.
import { test, expect } from '@playwright/test'

test.use({ storageState: { cookies: [], origins: [] } })

test('spec 0092 AC6 dummy secret must not leak into artifact', async ({ page }) => {
  await page.goto('/login')
  await page.getByLabel('Email').fill('zz-dummy-email@example.invalid')
  await page.getByLabel('Password').fill('ZZ-DUMMY-SECRET-123')
  await expect(page.getByText('this text never appears zz')).toBeVisible({ timeout: 2000 })
})
