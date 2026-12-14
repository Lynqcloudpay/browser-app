import { cleanup } from './helpers/env';
import assert from 'assert';

import { initDatabase } from '../server/db/database';
import { createChannel, updateChannel, getChannel } from '../server/engine/channels';
import { parseStoryPrompts, isNewStory, STORY_SCENES } from '../server/engine/storyVideo';

/** Story videos: ChatGPT's picture + 4 scene prompts (parsing, newest-answer rule), and the channel switch. */

const scene = (n: number, extra = '') =>
  `Create a 15-second vertical 9:16 cinematic 3D cartoon animation. Start from the exact uploaded image as frame one. ` +
  `Scene ${n}: grandpa and the little girl run across the sunny yard, the red airplane wobbles and lands with a bounce. ` +
  `Keep the same faces, colours and light all the way through. Music is warm and playful. ${extra}`.trim();

const answer = (tag: string) =>
  [
    `Prompt 1 — The unexpected discovery (0–15 seconds)`,
    scene(1, tag),
    `Prompt 2 — A dream takes shape (15–30 seconds)`,
    scene(2),
    `Prompt 3 — One more chance (30–45 seconds)`,
    scene(3),
    `Prompt 4 — The greatest prize (45–60 seconds)`,
    scene(4),
  ].join('\n');

async function run(): Promise<void> {
  console.log('--- RUNNING STORY VIDEO TESTS ---');
  initDatabase();
  assert.strictEqual(STORY_SCENES, 4, 'four scenes');

  // 1. The newest complete block is read, with its title and hashtags, and they stay out of prompt 4.
  const sample = [
    'You said:', 'next prompt', 'ChatGPT said:',
    answer('old answer'),
    'Title: The Red Airplane',
    '#grandpa #airplane #family #shorts',
    'ChatGPT can make mistakes.',
  ].join('\n');
  const parsed = parseStoryPrompts(sample);
  assert.ok(parsed, 'the sample parses');
  assert.strictEqual(parsed!.prompts.length, 4, 'four prompts');
  assert.ok(parsed!.prompts[3].includes('Scene 4'), 'prompt 4 is the last scene');
  assert.ok(!/Title:|#grandpa|shorts/.test(parsed!.prompts[3]), 'prompt 4 does not carry the title or hashtags');
  assert.ok(!parsed!.prompts[0].startsWith('Prompt 1'), 'heading lines are not part of the prompts');
  assert.strictEqual(parsed!.title, 'The Red Airplane', 'title read from the Title line');
  assert.strictEqual(parsed!.hashtags, '#grandpa #airplane #family #shorts', 'hashtags read');
  console.log('ok parse 4 prompts, title and hashtags');

  // 2. An older complete block above a newer one: the newer one is returned.
  const twoBlocks = [answer('OLDER'), 'Title: Old One', '#old #one', 'Ask anything', 'You said: next prompt', answer('NEWER'), 'Title: New One', '#new #one'].join('\n');
  const newer = parseStoryPrompts(twoBlocks);
  assert.ok(newer && newer.prompts[0].includes('NEWER') && newer.title === 'New One', 'the newest block wins');
  console.log('ok newest block wins');

  // 3. Missing prompt 4, out of order, too short: null.
  const noFour = answer('x').split('\n').slice(0, 6).join('\n');
  assert.strictEqual(parseStoryPrompts(noFour), null, 'missing prompt 4 is not a story');
  const outOfOrder = answer('x').replace('Prompt 2 —', 'Prompt 3 —');
  assert.strictEqual(parseStoryPrompts(outOfOrder), null, 'out of order is not a story');
  const short = answer('x').replace(scene(3), 'Too short.');
  assert.strictEqual(parseStoryPrompts(short), null, 'a prompt under 80 characters is not a story');
  console.log('ok incomplete or out-of-order answers rejected');

  // 4. No title line: title is the Prompt 1 heading name.
  const noTitle = parseStoryPrompts(answer('no title'));
  assert.ok(noTitle, 'a story without a title line still parses');
  assert.strictEqual(noTitle!.title, 'The unexpected discovery', 'fallback title is the Prompt 1 name');
  assert.strictEqual(noTitle!.hashtags, '', 'no hashtags: empty');
  console.log('ok title fallback');

  // 5. Same Prompt 1 already on the page before "next prompt": not new.
  assert.strictEqual(isNewStory(parsed!, 'earlier chat ' + answer('old answer')), false, 'the same story is not new');
  assert.strictEqual(isNewStory(parsed!, 'earlier chat with other text'), true, 'a different story is new');
  console.log('ok isNewStory');

  // 6. Channel switch: default off, mutually exclusive with 1-minute videos.
  const ch = createChannel('Story Test Channel');
  assert.strictEqual(getChannel(ch.id)!.story_video, false, 'story videos are off by default');
  updateChannel(ch.id, { story_video: true });
  assert.strictEqual(getChannel(ch.id)!.story_video, true, 'the story switch is saved');
  updateChannel(ch.id, { long_video: true });
  assert.strictEqual(getChannel(ch.id)!.long_video, true, '1-minute videos turn on');
  assert.strictEqual(getChannel(ch.id)!.story_video, false, '1-minute videos turn story videos off');
  updateChannel(ch.id, { story_video: true });
  assert.strictEqual(getChannel(ch.id)!.story_video, true, 'story videos turn back on');
  assert.strictEqual(getChannel(ch.id)!.long_video, false, 'story videos turn 1-minute videos off');
  updateChannel(ch.id, { story_video: true, long_video: true });
  assert.strictEqual(getChannel(ch.id)!.story_video, true, 'both in one patch: story wins');
  assert.strictEqual(getChannel(ch.id)!.long_video, false, 'both in one patch: long_video off');
  console.log('ok channel switch exclusive');

  cleanup();
  console.log('--- ALL STORY VIDEO TESTS PASSED ---');
}

run().then(() => process.exit(0)).catch((err) => {
  console.error('STORY VIDEO TESTS FAILED:', err);
  cleanup();
  process.exit(1);
});
