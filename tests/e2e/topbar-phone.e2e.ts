import { test, expect } from '@playwright/test';

// The phone topbar has no spare width: Add material, search and the status badges once pushed each
// other past the right edge at 390 px, where overflow-x: clip left no way to scroll to it.
test('Add material stays on screen at phone widths', async ({ page }) => {
  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/#/stage');
    await expect(page.locator('.add-material-trigger')).toBeVisible();
    const trigger = await page.locator('.add-material-trigger').boundingBox();
    expect(trigger!.x + trigger!.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});
