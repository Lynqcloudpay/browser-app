import { cleanup } from './helpers/env';
import assert from 'assert';
import { chromium } from 'playwright';

import { clickTikTokRetry, pickTikTokLink, tikTokPostOutcome } from '../server/engine/jevBrowserAutomation';

/**
 * TikTok Studio's Posts list as seen live: "Retry" is a <span> inside plain <div>s (no button, no role).
 * A stand-in page in a throw-away headless browser; TikTok is never contacted.
 */
const row = (id: string, title: string, status: string) =>
  `<div class="row"><div><div>${title} #TuneToonProductions #Shorts</div>${status}</div><div>Everyone</div><div>0</div></div>`.replace(
    'ID',
    id
  );
const failed = `<div><div>Failed to publish</div><div onclick="window.clicked.push('ID')"><div><span>Retry</span></div></div></div>`;
const gaveUp = '<div>Re-upload your video and try publishing again</div>';
const published = '<div>Dec 15, 7:12 PM</div>';

async function main(): Promise<void> {
  console.log('--- RUNNING TIKTOK RETRY TESTS ---');
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    await context.addInitScript('window.__name = window.__name || ((f) => f); window.clicked = [];');
    const page = await context.newPage();
    let html = '';
    await page.route('**/*', (r) => r.fulfill({ contentType: 'text/html', body: `<!doctype html><body><div>${html}</div></body>` }));
    const show = async (rows: string) => {
      html = rows;
      await page.goto('https://studio.test/tiktokstudio/content');
    };
    const clicked = () => page.evaluate(() => (window as any).clicked as string[]);

    await show(
      row('dream', 'The dream nobody believed in', published) +
        row('rain', 'Alone in the rain', failed) +
        row('little', 'A little dream destroyed', failed) +
        row('promise', 'A forgotten promise', gaveUp)
    );
    assert.strictEqual(await clickTikTokRetry(page, 'A little dream destroyed #TuneToonProductions'), true);
    assert.deepStrictEqual(await clicked(), ['little'], "only this video's Retry is pressed");
    assert.strictEqual(await clickTikTokRetry(page, 'The dream nobody believed in'), false, 'a published first row never borrows another Retry');
    assert.strictEqual(await clickTikTokRetry(page, 'A forgotten promise'), false, 'no Retry left on that row');
    assert.deepStrictEqual(await clicked(), ['little']);
    console.log('ok Retry is found by its text, on the right row only');

    assert.strictEqual(await tikTokPostOutcome(page, 'The dream nobody believed in', 5000), 'ok');
    assert.notStrictEqual(await tikTokPostOutcome(page, 'A forgotten promise', 5000), 'ok', '"Re-upload your video" is not published');
    const href = 'https://www.tiktok.com/@me/video/1';
    assert.strictEqual(pickTikTokLink([{ href, text: `A forgotten promise\nRe-upload your video and try publishing again` }], 'A forgotten promise'), null);
    console.log('ok a post TikTok gave up on is never reported as published');
  } finally {
    await browser.close();
  }
}

main()
  .then(() => cleanup())
  .catch((err) => {
    console.error(err);
    cleanup();
    process.exit(1);
  });
