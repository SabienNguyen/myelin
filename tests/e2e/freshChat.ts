import { expect, type Page } from '@playwright/test';

/** Start the spec on an empty chat, through Start fresh, on whichever backend the spec's baseURL
 *  points at.
 *
 * Specs used to isolate themselves by opening their own `#/t/<id>` conversation. With one chat,
 * every spec on a backend shares it, and a spec that runs after gap-help finds that spec's code
 * exercise still on stage. Start fresh archives whatever is there, the same way a learner clears
 * the chat. It refuses with 409 while a turn is still running (a previous spec's last turn can
 * outlive its page), so it is retried briefly rather than failing the spec on timing. */
export async function freshChat(page: Page): Promise<void> {
  await expect.poll(async () => (await page.request.post('/api/thread/reset')).status(), {
    timeout: 15_000,
    intervals: [100, 250, 500, 1000],
  }).toBe(200);
}
