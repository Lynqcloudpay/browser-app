import { cleanup } from './helpers/env';
import assert from 'assert';
import { chromium } from 'playwright';

import { initDatabase } from '../server/db/database';
import { getAgent } from '../server/engine/agentRegistry';
import { isOldPrompt, promptWasUsedBefore, normalizePromptText } from '../server/engine/jevBrowserAutomation';

/**
 * Regression: a run sent "next" and then pasted the PREVIOUS reply's prompt into Grok, because the app did not notice that
 * ChatGPT was still writing the new reply (its Stop button is labelled just "Stop") and took the only prompt on the page.
 * This test feeds the waiting code a stand-in ChatGPT page that already holds an OLD reply, then slowly "writes" a NEW one.
 */

const OLD_ANIMAL = 'alpaca';
const NEW_ANIMAL = 'octopus';
const SETTINGS = '6 seconds • Vertical 9:16 • 340p • Sound enabled';

const promptLines = (animal: string): string[] => [
  `CRITICAL: EXACTLY TWO ANIMATED CHARACTERS: ONE Mr. Apple and ONE adorable baby ${animal}. NO duplicate apples, extra animals, clones, or additional characters.`,
  `Mr. Apple starts dancing IMMEDIATELY FROM FRAME ONE inside a spectacular neon stage while the baby ${animal} bounces in from the side.`,
  `0-1 SECOND: An incredibly catchy original high-energy disco-funk beat explodes with powerful bouncing bass and playful synth melodies.`,
  `1-3 SECONDS: Both characters launch into HUGE exaggerated synchronized side-to-side dancing, shoulders bouncing, feet shuffling lightning-fast.`,
  `3-5 SECONDS: The camera sweeps around both dancers, dives toward their dancing feet, and rises into a dramatic hero shot of the ${animal}.`,
  `5-6 SECONDS: The colorful spiral reveals the identical opening camera angle with Mr. Apple already dancing for a perfect seamless loop.`,
  `AUDIO: Original ultra-catchy bouncy dance music with big bass, playful synths, and joyful cartoon sound effects. Sound enabled.`,
  `VISUAL QUALITY: Premium cinematic 3D animated-feature quality, adorable expressive faces, rich saturated colors, smooth motion.`,
  SETTINGS,
];

/** A page that already shows the OLD reply, then (startNext) streams a NEW reply the way ChatGPT does. */
function standInPage(): string {
  const old = promptLines(OLD_ANIMAL).map((l) => `<div>${l}</div>`).join('');
  return `<!doctype html><html><body>
  <nav>${Array.from({ length: 12 }, (_, i) => `<a>Older chat ${i}</a>`).join('<br>')}</nav>
  <main id="chat">
    <div>
      <h3>Mr. Apple vs. Baby ${OLD_ANIMAL} — The Fluffy Fiesta Shuffle!</h3>
      <h4>Grok Video Prompt</h4><div>${SETTINGS}</div>
      <div><div>Plain text</div><div>${old}</div></div>
      <h3>TikTok Title</h3><div><div>Writing</div><p>This Fluffy Baby ${OLD_ANIMAL} Just STOLE the Dance Floor!</p><p>#MrApple #Baby${OLD_ANIMAL} #FunnyDance</p></div>
    </div>
  </main>
  <form><div contenteditable="true"></div><div id="composer-actions"></div></form>
  <script>(() => {
    // Scoped: setContent reuses the same window, so a top-level const from the previous stand-in would collide.
    const NEW_LINES = ${JSON.stringify(promptLines(NEW_ANIMAL))};
    window.startNext = (withStopButton) => {
      setTimeout(() => {
        const chat = document.getElementById('chat');
        chat.insertAdjacentHTML('beforeend', '<div style="text-align:right">next</div>');
        chat.insertAdjacentHTML('beforeend',
          '<div id="newReply"><h3>Mr. Apple vs. Baby ${NEW_ANIMAL} — The Eight-Arm Disco Challenge!</h3><h4>Grok Video Prompt</h4>' +
          '<div>${SETTINGS}</div><div><div>Plain text</div><div id="newCode"></div></div></div>');
        if (withStopButton) document.getElementById('composer-actions').innerHTML = '<button aria-label="Stop" style="width:30px;height:30px">■</button>';
        let i = 0;
        const timer = setInterval(() => {
          document.getElementById('newCode').insertAdjacentHTML('beforeend', '<div>' + NEW_LINES[i] + '</div>');
          i++;
          if (i >= NEW_LINES.length) {
            clearInterval(timer);
            document.getElementById('newReply').insertAdjacentHTML('beforeend',
              '<h3>TikTok Title</h3><div><div>Writing</div><p>This Baby ${NEW_ANIMAL} Just DOMINATED the Disco Floor!</p><p>#MrApple #Baby${NEW_ANIMAL} #FunnyDance</p></div>');
            document.getElementById('composer-actions').innerHTML = '';
          }
        }, 900);
      }, 800);
    };
  })();</script></body></html>`;
}

/** Writing-card format (Mr Watermelon): no "Plain text" block; each prompt is the body of a ChatGPT writing card. */
const WM_SETTINGS = '10 seconds • Vertical 9:16 • 720p • Full synchronized audio • Premium cinematic 3D animation';
const wmLines = (place: string): string[] => [
  `Create a spectacular, ultra-high-energy 10-second vertical 9:16 animated dance video featuring EXACTLY TWO animated characters TOTAL: ONE Mr. Watermelon and ONE supporting co-star at the ${place}.`,
  'Never create duplicate characters, clones, extra animals, extra people, reflections that look like characters, or additional living creatures.',
  'MAIN CHARACTER — MR. WATERMELON',
  'Exactly ONE adorable anthropomorphic watermelon character with a round, slightly oval bright-green body covered in dark-green stripes.',
  `0-3 SECONDS: Mr. Watermelon bursts into a joyful dance move on the ${place} while the beat drops.`,
  '3-7 SECONDS: Both characters dance in perfect sync, spinning and hopping, camera circling them.',
  '7-10 SECONDS: A final heroic pose and a seamless loop back to the first frame. Sound enabled.',
  'NO TEXT, CAPTIONS, LOGOS, OR WATERMARKS.',
  WM_SETTINGS,
];
function writingCard(title: string, lines: string[], id = ''): string {
  return `<div data-testid="chatgpt-writing-block"><div><header><div>${title}</div><div><button aria-label="Copy"></button></div></header>
    <div><div id="${id}">${lines.map((l) => `<p>${l}</p>`).join('')}</div></div></div></div>`;
}
function writingCardPage(): string {
  return `<!doctype html><html><body>
  <main id="chat">${writingCard('Mr. Watermelon — Sky Castle Dance Rush', wmLines('sky castle'))}</main>
  <form><div contenteditable="true"></div><div id="composer-actions"></div></form>
  <script>(() => {
    // Scoped: setContent reuses the same window, so a top-level const from the previous stand-in would collide.
    const NEW_LINES = ${JSON.stringify(wmLines('neon rain city'))};
    window.startNext = (withStopButton) => {
      setTimeout(() => {
        const chat = document.getElementById('chat');
        chat.insertAdjacentHTML('beforeend', '<div style="text-align:right">next</div>');
        chat.insertAdjacentHTML('beforeend', ${JSON.stringify(writingCard('Mr. Watermelon — Neon Rain Dance', [], 'newBody'))});
        if (withStopButton) document.getElementById('composer-actions').innerHTML = '<button aria-label="Stop" style="width:30px;height:30px">■</button>';
        let i = 0;
        const timer = setInterval(() => {
          document.getElementById('newBody').insertAdjacentHTML('beforeend', '<p>' + NEW_LINES[i] + '</p>');
          i++;
          if (i >= NEW_LINES.length) { clearInterval(timer); document.getElementById('composer-actions').innerHTML = ''; }
        }, 900);
      }, 800);
    };
  })();</script></body></html>`;
}

async function main(): Promise<void> {
  console.log('--- RUNNING CHATGPT WAIT TESTS ---');
  initDatabase();
  const browser = await chromium.launch({ headless: true });
  try {
    // ── pure helpers ──────────────────────────────────────────────────────────
    const oldPrompt = promptLines(OLD_ANIMAL).join('\n');
    const newPrompt = promptLines(NEW_ANIMAL).join('\n');
    const before = normalizePromptText(`next chat text ${oldPrompt} more text`);
    assert(isOldPrompt(oldPrompt, before), 'a prompt already on the page is recognised as OLD');
    assert(isOldPrompt('  ' + oldPrompt.toUpperCase().replace(/\n/g, '   '), before), 'case and spacing do not hide an old prompt');
    assert(!isOldPrompt(newPrompt, before), 'a prompt that was not on the page is NEW');
    assert(!isOldPrompt('short', before), 'text too short to identify is never called old');
    assert(promptWasUsedBefore(oldPrompt, ['something else entirely that is long enough to count as a prompt text', oldPrompt]), 'a prompt used for an earlier video is refused');
    assert(!promptWasUsedBefore(newPrompt, [oldPrompt]), 'a prompt never used before is allowed');
    // Mr. Banana's chat opens every prompt with the same long boilerplate; the guest animal only comes ~400 chars in.
    const boiler =
      'Create a spectacular 10-second, vertical 9:16, 720p, SILENT 3D animated dance video using the uploaded ORIGINAL Mr. Banana image.\n\n' +
      'IMPORTANT: Animate the EXACT character in the uploaded image. Treat his appearance as a FIXED design. Do not recreate, redesign, ' +
      'reshape, or reinterpret him. His face, body, proportions, and features must stay identical in every frame. Exactly ONE Mr. Banana.\n\n';
    const oldBanana = boiler + 'Add ONE adorable baby pudu as his dance partner.\n\n10 seconds. Vertical 9:16. 720p. Seamless loop.';
    const newBanana = boiler + 'Add ONE adorable fluffy baby polar bear as his dance partner.\n\n10 seconds. Vertical 9:16. 720p. Seamless loop.';
    const bananaBefore = normalizePromptText(`next Writing ${oldBanana} Writing title #MrBanana you said: next`);
    assert(isOldPrompt(oldBanana, bananaBefore), 'the old Mr. Banana prompt is OLD');
    assert(!isOldPrompt(newBanana, bananaBefore), 'a new prompt with the same long opening is NEW');
    assert(!promptWasUsedBefore(newBanana, [oldBanana]), 'a new prompt with the same long opening was not used before');
    assert(promptWasUsedBefore(newBanana.replace('polar bear', '**polar bear**'), [newBanana]), 'markdown does not hide a reused prompt');
    console.log('ok old/new prompt rules');

    const agent = getAgent(1);
    const context = await browser.newContext();
    await context.addInitScript('window.__name = window.__name || ((f) => f);'); // same shim the app installs
    const page = await context.newPage();

    // ── the Stop button is recognised ───────────────────────────────────────────
    const writingOn = async (html: string) => {
      await page.setContent(html);
      return agent.chatGptIsWriting(page);
    };
    assert(await writingOn('<button aria-label="Stop">■</button>'), 'the "Stop" button means ChatGPT is writing');
    assert(await writingOn('<button aria-label="Stop streaming">■</button>'), '"Stop streaming" too');
    assert(await writingOn('<button data-testid="stop-button">■</button>'), 'the stop-button test id too');
    assert(!(await writingOn('<button aria-label="Stop voice mode">x</button><button aria-label="Send">y</button>')), 'voice-mode and Send buttons are not the Stop button');
    assert(!(await writingOn('<button aria-label="Stop" style="display:none">■</button>')), 'a hidden Stop button does not count');
    assert(!(await writingOn('<div>idle</div>')), 'no button: ChatGPT is idle');
    console.log('ok Stop button detection');

    // ── the real bug, two ways ───────────────────────────────────────────────────
    for (const withStop of [true, false]) {
      await page.setContent(standInPage());
      const snapshot = await agent.chatGptPageText(page);
      assert(snapshot.includes(OLD_ANIMAL), 'the stand-in page starts with the OLD reply');
      // the old prompt is readable right now, exactly like the moment the buggy run grabbed it:
      const stale = await agent.extractPromptAndTitleFromChatGpt(page);
      assert(stale.grokPrompt.includes(OLD_ANIMAL), 'the OLD prompt is what the reader sees before the new reply exists');

      const sentAt = Date.now();
      await page.evaluate((w) => (window as any).startNext(w), withStop);
      const got = await agent.waitForNewChatGptReply(page, snapshot, sentAt);
      const secs = Math.round((Date.now() - sentAt) / 1000);

      assert(got.grokPrompt.includes(NEW_ANIMAL), `the NEW prompt is returned ${withStop ? 'with' : 'without'} a Stop button (got "${got.grokPrompt.slice(0, 80)}")`);
      assert(!got.grokPrompt.includes(OLD_ANIMAL), 'the OLD prompt is never returned');
      assert(got.grokPrompt.endsWith('Sound enabled'), 'the whole prompt was waited for, not a half-written one');
      assert(secs >= 8, `it waited for the reply to be written (${secs}s)`);
      assert(new RegExp(NEW_ANIMAL, 'i').test(got.cleanTitle), `the title belongs to the new reply (got "${got.cleanTitle}")`);
      console.log(`ok new prompt ${withStop ? 'with' : 'WITHOUT'} a Stop button (${secs}s, ${got.grokPrompt.length} chars)`);
    }
    // ── Mr Watermelon's writing-card format ──────────────────────────────────────
    await page.setContent(writingCardPage());
    const wmStart = await agent.extractPromptAndTitleFromChatGpt(page);
    assert(wmStart.grokPrompt === '' || !wmStart.grokPrompt.includes('neon'), 'no code-block prompt in this format');
    assert(wmStart.writingPrompt.includes('sky castle'), 'the existing writing card is read as a prompt');
    assert(wmStart.writingTitle === 'Mr. Watermelon — Sky Castle Dance Rush', `the card header is the title (got "${wmStart.writingTitle}")`);
    assert(!wmStart.writingPrompt.startsWith('Mr. Watermelon —'), 'the card header is not part of the prompt');
    for (const withStop of [true, false]) {
      await page.setContent(writingCardPage());
      const snapshot = await agent.chatGptPageText(page);
      const sentAt = Date.now();
      await page.evaluate((w) => (window as any).startNext(w), withStop);
      const got = await agent.waitForNewChatGptReply(page, snapshot, sentAt);
      const secs = Math.round((Date.now() - sentAt) / 1000);
      assert(got.grokPrompt.includes('neon rain city'), `writing card: the NEW prompt is returned (got "${got.grokPrompt.slice(0, 80)}")`);
      assert(!got.grokPrompt.includes('sky castle'), 'writing card: the OLD prompt is never returned');
      assert(got.grokPrompt.endsWith(WM_SETTINGS), 'writing card: the whole prompt was waited for');
      assert(got.cleanTitle === 'Mr. Watermelon — Neon Rain Dance', `writing card: title from the new card (got "${got.cleanTitle}")`);
      console.log(`ok writing-card format ${withStop ? 'with' : 'WITHOUT'} a Stop button (${secs}s, ${got.grokPrompt.length} chars)`);
    }

    // ── a long multi-line message (1-minute story request) is entered whole and sent ONCE ──
    // keyboard.type() pressed Enter at every line break, so ChatGPT got each line as its own message.
    await page.setContent(`<!doctype html><html><body><main></main>
      <form><div id="box" contenteditable="true" style="min-height:40px;width:400px;white-space:pre-wrap"></div></form>
      <script>window.sent = [];
        document.getElementById('box').addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); window.sent.push(e.target.innerText); e.target.innerText = ''; }
          else if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); document.execCommand('insertLineBreak'); }
        });</script></body></html>`);
    const longMessage = ['Line one of the instructions.', 'Line two: scenes.', '', 'ORIGINAL PROMPT:', 'Mr. Marshmallow finds treasure. 15 seconds • Vertical 9:16'].join('\n');
    const t0 = Date.now();
    await agent.submitChatGptPrompt(page, longMessage);
    const sent: string[] = await page.evaluate(() => (window as any).sent);
    assert.strictEqual(sent.length, 1, `the message is sent once, not once per line (sent ${sent.length} times)`);
    assert.ok(sent[0].includes('Line one') && sent[0].includes('finds treasure'), `the whole message went in one send (${JSON.stringify(sent[0]).slice(0, 120)})`);
    assert.ok(Date.now() - t0 < 15000, 'entered quickly, not typed letter by letter');
    console.log(`ok long message sent once (${Date.now() - t0} ms)`);

    // ── Mr. Marshmallow: prompt card, then a title card and a YouTube "description — SEO" card, all headed "Writing" ──
    // The description mentions a "15-second animated video" and is the newest card; it was once pasted into Grok.
    const mmPrompt = [
      'Create an ADORABLE, FUNNY, EXACTLY 15-SECOND vertical 9:16 3D animated children\'s YouTube Short using the uploaded reference image.',
      'The baby parrot character opens a pirate chest and finds golden treasure; the scene stays bright and simple.',
      'Cheerful original pirate music and one metallic CLINK. No morphing or duplicate characters.',
    ];
    const mmDescription = [
      'WAIT! DID THAT BABY PARROT JUST TRY TO EAT A GOLDEN TREASURE?!',
      'Welcome back to Marshmallow Village for another adorable and hilarious 3D animated kids cartoon!',
      'Watch this funny 15-second animated YouTube Short for the cutest pirate treasure surprise!',
      'Subscribe to Mr. Marshmallow for more funny animal cartoons and characters!',
      '#Shorts #MrMarshmallow #PirateTreasure #FunnyParrot #MarshmallowVillage',
    ];
    await page.setContent(`<!doctype html><html><body><main>
      ${writingCard('Writing', mmPrompt)}
      <h3>YouTube Shorts Title</h3>${writingCard('Writing', ['The Pirate Parrot Tried to EAT the Golden Treasure! #Shorts'])}
      <h3>YouTube Description — SEO Optimized</h3>${writingCard('Writing', mmDescription)}
    </main></body></html>`);
    const mm = await agent.extractPromptAndTitleFromChatGpt(page);
    assert(mm.writingPrompt.includes('pirate chest'), `the video prompt card is read, not the description (got "${mm.writingPrompt.slice(0, 80)}")`);
    assert(!/subscribe|#MrMarshmallow/i.test(mm.writingPrompt), 'the SEO description is never read as the prompt');
    console.log('ok prompt card chosen over a later SEO description card');

    // ── channel 1's format must not change: its title/hashtag card is not mistaken for a prompt ──
    await page.setContent(standInPage());
    const ch1 = await agent.extractPromptAndTitleFromChatGpt(page);
    assert(ch1.grokPrompt.includes(OLD_ANIMAL), 'code-block format still reads the code-block prompt');
    assert(ch1.writingPrompt === '', 'a title/hashtag card is never read as a prompt');
    console.log('ok code-block format unchanged');

    // ── Mr.Banana writing card headed "Grok video prompt": heading must not become writingTitle ──
    await page.setContent(`<!doctype html><html><body><main>
      <h3>Grok video prompt</h3>
      ${writingCard('Grok video prompt', [
        'Create a funny 6-second vertical 9:16 animation featuring Mr Banana and a baby gecko doing a temple tile dance.',
        '6 seconds • Vertical 9:16 • 720p • Sound enabled',
      ])}
      <pre>The Baby Gecko's Temple Tile Challenge! #MrBanana #Dance</pre>
    </main></body></html>`);
    const mb = await agent.extractPromptAndTitleFromChatGpt(page);
    assert.strictEqual(mb.writingTitle, '', 'section heading in writing card header is discarded');
    assert(mb.cleanTitle.includes('Baby Gecko'), `falls back to caption title instead of section heading (got "${mb.cleanTitle}")`);
    console.log('ok writing card section heading discarded');

    // ── Mr.Banana exact two-card layout ("Grok video prompt" card + "Title and hashtags" card with wrapped hashtags) ──
    await page.setContent(`<!doctype html><html><body><main>
      ${writingCard('Grok video prompt', [
        'Create a funny 6-second vertical 9:16 animation featuring Mr Banana and a baby snow leopard doing a summit step dance.',
        '6 seconds • Vertical 9:16 • 720p • Sound enabled',
      ])}
      ${writingCard('Title and hashtags', [
        'The Baby Snow Leopard’s Summit Step! 🐆⛰️🍌 #MrBanana #BabySnowLeopard #SummitStep',
        '#KidsDance #CuteAnimals',
      ])}
    </main></body></html>`);
    const mb2 = await agent.extractPromptAndTitleFromChatGpt(page);
    assert.strictEqual(mb2.cleanTitle, 'The Baby Snow Leopard’s Summit Step! 🐆⛰️🍌');
    assert(!/grok video prompt|title and hashtags/i.test(mb2.cleanTitle), 'headings never leak into cleanTitle');
    assert(mb2.cleanHook.includes('#SummitStep') && mb2.cleanHook.includes('#KidsDance'), 'keeps wrapped hashtag lines');
    console.log('ok Title and hashtags card extracted cleanly');

    await context.close();
  } finally {
    await browser.close();
    cleanup();
  }
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('CHATGPT WAIT TESTS FAILED:', err);
  cleanup();
  process.exit(1);
});
