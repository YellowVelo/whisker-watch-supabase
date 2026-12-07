// Spec 0092 QA (FR1, AC1): checks the shared waitForAnimations helper itself
// on a hand-built page, so it doesn't depend on how fast the real app's data
// loads (the real AC10 dialog usually finishes zooming before its sitter list
// arrives, so it can't show the race on a fast machine). No app page, no
// network, no sign-in: page.setContent only.
import { test, expect } from '@playwright/test';
import { waitForAnimations } from './fixtures.js';

// A "dialog" that zooms from 50% to 100% over 800ms (much slower than Radix's
// 200ms, so a measurement taken too early is clearly too small), a spinner
// that spins forever, and an unrelated element outside the dialog that keeps
// animating for 3s.
const PAGE = `
<style>
  @keyframes zoom { from { transform: scale(0.5); } to { transform: scale(1); } }
  @keyframes spin { to { transform: rotate(360deg); } }
  @keyframes slide { from { transform: translateX(0); } to { transform: translateX(40px); } }
  #dlg { animation: zoom 800ms linear; width: 300px; padding: 20px; }
  #btn { width: 44px; height: 44px; }
  #spinner { width: 10px; height: 10px; animation: spin 1s linear infinite; }
  #outside { width: 10px; height: 10px; animation: slide 3000ms linear; }
</style>
<div id="outside"></div>
<div id="dlg" role="dialog">
  <div id="spinner"></div>
  <button id="btn">x</button>
</div>`;

test.use({ storageState: { cookies: [], origins: [] } });

test.describe('waitForAnimations (spec 0092 QA)', () => {
  test('waits for the dialog zoom before measuring; a spinner and an animation outside the dialog are ignored', async ({ page }) => {
    await page.setContent(PAGE);
    const btn = page.locator('#btn');

    // Control: measured straight away, the button is mid-zoom and too small.
    const early = await btn.boundingBox();
    expect(early.width).toBeLessThan(44);

    const started = Date.now();
    await waitForAnimations(page, btn);
    const waited = Date.now() - started;

    const box = await btn.boundingBox();
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    // Returned once the 800ms zoom ended, not after the 3s outside animation,
    // and didn't hang on the infinite spinner.
    expect(waited).toBeLessThan(2500);
  });

  test('without a locator it waits for every finite animation on the page, still ignoring the spinner', async ({ page }) => {
    await page.setContent(PAGE);
    const started = Date.now();
    await waitForAnimations(page, undefined, { timeout: 6000 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(2000);
    const left = await page.evaluate(() =>
      document.getAnimations().filter((a) => a.playState === 'running' && a.effect.getComputedTiming().iterations !== Infinity).length,
    );
    expect(left).toBe(0);
  });

  test('gives up after its timeout with an error naming the animation still running', async ({ page }) => {
    await page.setContent(PAGE);
    const started = Date.now();
    const err = await waitForAnimations(page, undefined, { timeout: 500 }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('animations still running after 500ms');
    expect(err.message).toContain('slide on div');
    expect(err.message).not.toContain('spin on div');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test('returns at once when nothing is animating', async ({ page }) => {
    await page.setContent('<div role="dialog"><button id="b" style="width:44px;height:44px">x</button></div>');
    const started = Date.now();
    await waitForAnimations(page, page.locator('#b'));
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
