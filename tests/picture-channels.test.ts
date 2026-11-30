import { TEST_STORAGE, cleanup } from './helpers/env';
import fs from 'fs';
import path from 'path';
import assert from 'assert';
import { AddressInfo } from 'net';

import { createApp } from '../server/index';
import db from '../server/db/database';
import { PICTURES_DIR } from '../server/paths';
import { parsePictureChatGptReply, pickRandomItem, shutdownAllPictureAgents } from '../server/engine/pictureAutomation';

async function runTests(): Promise<void> {
  console.log('--- RUNNING PICTURE CHANNELS TESTS ---');

  // 1. Pure helpers: parsePictureChatGptReply (code block, prose, CTA footer)
  {
    const codeReply = [
      'Title: Aria — Sunset Yacht Model',
      '```',
      'Photorealistic portrait of a redhead fashion model standing on a luxury yacht deck at golden hour, sunlit waves, crisp editorial photography.',
      '```',
      '#AIModel #YachtLife #MusicVideoModel',
    ].join('\n');

    const parsed = parsePictureChatGptReply(codeReply, 'DM to book this model for your music video!', 'AI Models');
    assert(parsed.prompt.includes('redhead fashion model standing on a luxury yacht deck'), 'extracts code-block prompt');
    assert.strictEqual(parsed.title, 'Aria — Sunset Yacht Model');
    assert(parsed.caption.includes('#AIModel'), 'keeps hashtags');
    assert(parsed.caption.includes('DM to book this model for your music video!'), 'appends CTA footer');

    // Does not duplicate CTA footer if already present
    const parsed2 = parsePictureChatGptReply(
      'Name: Sienna\nPrompt: Editorial studio portrait of a brunette model in satin dress.\nCaption: Book Sienna.\n\nDM to book!',
      'DM to book!',
      'AI Models'
    );
    assert.strictEqual(parsed2.title, 'Sienna');
    assert.strictEqual(parsed2.caption.split('DM to book!').length - 1, 1, 'CTA footer not duplicated');
    assert(parsed2.prompt.includes('brunette model in satin dress'));

    // Two Plain text blocks where the second one is preceded by "Grok prompt" (matching ChatGPT screenshot layout)
    const twoBlockReply = [
      '```',
      'Midnight Subway Editorial — Iman\n\nMeet Iman, styled in metallic satin and leather.\n#AIModel #Editorial #Fashion',
      '```',
      'Grok prompt',
      '```',
      'Create a photorealistic fashion editorial in vertical 4:5 format for Instagram. Imani is a fictional 28-year-old Black woman on an Art Deco subway platform.',
      '```',
    ].join('\n');
    const parsed3 = parsePictureChatGptReply(twoBlockReply, 'DM to book', 'AI Models');
    assert(parsed3.prompt.startsWith('Create a photorealistic fashion editorial'), 'selects Grok prompt block over caption block');
    assert.strictEqual(parsed3.title, 'Midnight Subway Editorial — Iman');
    assert(parsed3.caption.includes('Meet Iman'), 'uses first block for Instagram caption');
    assert(parsed3.caption.includes('DM to book'), 'appends CTA footer');

    // Strips leaked conversation header ("You said: ... ChatGPT said:") if passed in
    const leakedReply = [
      'Instagram Prompt Generation',
      'You said: Make sure the easy copy works',
      'ChatGPT said:',
      '```',
      'Zuri on the Salt Flats\n#AIModel #Editorial',
      '```',
      'Grok prompt',
      '```',
      'Create a photorealistic fashion portrait of Zuri wearing a copper satin dress on reflective salt flats at sunset.',
      '```',
    ].join('\n');
    const parsed4 = parsePictureChatGptReply(leakedReply, 'DM to book', 'AI Models');
    assert(!parsed4.prompt.includes('You said:'), 'prompt never contains user prompt chrome');
    assert(parsed4.prompt.startsWith('Create a photorealistic fashion portrait of Zuri'));
    assert.strictEqual(parsed4.title, 'Zuri on the Salt Flats');

    // Skips generic "Instagram post caption" heading and picks the actual model line/caption
    const captionHeadingReply = [
      'Instagram post caption',
      '```',
      'Isabel by the Cove — Coastal Gold\n\nIsabel took the long way down to the water.\n#AIModel #CoastalEditorial',
      '```',
      'Grok prompt',
      '```',
      'Editorial sunny coastal portrait of Isabel on sunlit cliffside rocks wearing a lemon yellow bikini.',
      '```',
    ].join('\n');
    const parsed5 = parsePictureChatGptReply(captionHeadingReply, '', 'AI MODELS');
    assert.strictEqual(parsed5.title, 'Isabel by the Cove — Coastal Gold');
    assert(parsed5.caption.includes('Isabel took the long way down to the water'));
    assert(parsed5.prompt.includes('sunny coastal portrait of Isabel'));
    console.log('ok parsePictureChatGptReply (code blocks, labeled sections, two-block Grok prompt, CTA footer)');
  }

  // 2. Random selection helper
  {
    assert.strictEqual(pickRandomItem([]), null);
    assert.strictEqual(pickRandomItem(['a'], () => 0.99), 'a');
    assert.strictEqual(pickRandomItem(['a', 'b', 'c'], () => 0.5), 'b');
    assert.strictEqual(pickRandomItem(['a', 'b', 'c'], () => 0), 'a');
    assert.strictEqual(pickRandomItem(['a', 'b', 'c'], () => 0.999), 'c');
    console.log('ok pickRandomItem');
  }

  // 3. Express API CRUD, /media/pictures, and /media/picture_channels guard (never touches Video Channels or launches browser)
  const app = createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // Video channels untouched
    const vidCh = await fetch(`${base}/api/channels`).then((r) => r.json() as any);
    assert(Array.isArray(vidCh.channels) && vidCh.channels.length >= 1, 'Video Channel 1 untouched');

    // Empty initially
    const list0 = await fetch(`${base}/api/picture-channels`);
    assert.strictEqual(list0.status, 200);
    assert.deepStrictEqual((await list0.json() as any).channels, []);

    // Bad input rejected
    const badCreate = await fetch(`${base}/api/picture-channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '   ' }),
    });
    assert.strictEqual(badCreate.status, 400);

    // Create Picture Channel
    const createdRes = await fetch(`${base}/api/picture-channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'AI Models',
        aspect_ratio: '9:16',
        cta_footer: 'DM to book this model for your music video',
      }),
    });
    assert.strictEqual(createdRes.status, 201);
    const created: any = await createdRes.json();
    assert.strictEqual(created.name, 'AI Models');
    assert.strictEqual(created.aspect_ratio, '9:16');
    assert.strictEqual(created.cta_footer, 'DM to book this model for your music video');

    // Patch settings & schedule (KINDRED_NO_LAUNCHD=1 prevents launchctl calls)
    const patchedRes = await fetch(`${base}/api/picture-channels/${created.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chatgpt_chat_url: 'https://chatgpt.com/c/12345678-1234-1234-1234-1234567890ab',
        schedule_enabled: true,
        schedule_times: ['09:00', '16:00'],
      }),
    });
    assert.strictEqual(patchedRes.status, 200);
    const patched: any = await patchedRes.json();
    assert.strictEqual(patched.schedule_enabled, true);
    assert.deepStrictEqual(patched.schedule_times, ['09:00', '16:00']);

    // Invalid ID & missing ID checks
    assert.strictEqual((await fetch(`${base}/api/picture-channels/abc`)).status, 400);
    assert.strictEqual((await fetch(`${base}/api/picture-channels/9999`)).status, 404);

    // Media security: picture_channels forbidden, pictures served
    assert.strictEqual((await fetch(`${base}/media/picture_channels/1/browser_cookies.json`)).status, 403);
    fs.mkdirSync(PICTURES_DIR, { recursive: true });
    const imgFile = path.join(PICTURES_DIR, 'sample_model.jpg');
    fs.writeFileSync(imgFile, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    const served = await fetch(`${base}/media/pictures/sample_model.jpg`);
    assert.strictEqual(served.status, 200);

    // Picture job list + delete
    db.prepare(
      `INSERT INTO picture_jobs (id, channel_id, title, caption, prompt, image_path, state, instagram_status)
       VALUES (?, ?, ?, ?, ?, ?, 'ready_to_publish', 'pending')`
    ).run('pic_test1', created.id, 'Aria on Yacht', 'Aria caption', 'Aria prompt', imgFile);

    const pics: any = await fetch(`${base}/api/pictures?channel=${created.id}`).then((r) => r.json());
    assert.strictEqual(pics.pictures.length, 1);
    assert.strictEqual(pics.pictures[0].image_url, '/media/pictures/sample_model.jpg');

    const delPic = await fetch(`${base}/api/pictures/pic_test1`, { method: 'DELETE' });
    assert.strictEqual(delPic.status, 200);
    assert.strictEqual(fs.existsSync(imgFile), false, 'deleted picture file from disk');

    // Delete Picture Channel
    const delCh = await fetch(`${base}/api/picture-channels/${created.id}`, { method: 'DELETE' });
    assert.strictEqual(delCh.status, 200);
    assert.strictEqual((await fetch(`${base}/api/picture-channels/${created.id}`)).status, 404);

    console.log('ok Picture Channels API, gallery & security');
  } finally {
    await shutdownAllPictureAgents();
    server.close();
    cleanup();
    void TEST_STORAGE;
  }

  console.log('--- ALL PICTURE CHANNELS TESTS PASSED ---');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('PICTURE CHANNELS TEST FAILED:', err);
    cleanup();
    process.exit(1);
  });
