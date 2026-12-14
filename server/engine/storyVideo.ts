/**
 * Story videos: ChatGPT's picture (after "next") and four 15-second scene prompts (after "next prompt"), read from the
 * page text. Grok makes scene 1 from the picture and each later scene from the previous scene's last frame; the clips
 * are then joined (audioMix.concatClips). This file only parses ChatGPT's answer; the browser steps live in
 * jevBrowserAutomation.ts (generateStoryViaChatGPT).
 */

export const STORY_SCENES = 4;
export const STORY_SECONDS = 15;

export interface StoryPrompts {
  prompts: string[];
  title: string;
  hashtags: string;
}

const PROMPT_HEADING = /^[\s#>*_]*Prompt\s+(\d)\b\s*(?:[—–\-:]\s*(.*?))?[\s*_]*$/i;
const TITLE_LINE = /^[\s#*_]*(video\s+)?title\s*[:\-–—]/i;
const TITLE_VALUE = /^[\s#*_]*(?:video\s+)?title\s*[:\-–—]\s*(.*)$/i;
const HASHTAG_LABEL = /^[\s#*_]*hashtags\s*[:\-–—]\s*(.*)$/i;
const CAPTION_LABEL = /^[\s#*_]*(caption|description|hashtags)\s*[:\-–—]?/i;
const FOOTER = /^(ChatGPT can make mistakes|Ask anything|Ask ChatGPT)/i;
const MIN_PROMPT_CHARS = 80;

function hashtagTokens(line: string): string[] {
  return line
    .trim()
    .split(/\s+/)
    .filter((t) => t.startsWith('#'))
    .map((t) => t.replace(/[*_,.;]+$/g, ''))
    .filter((t) => t.length > 1);
}

/** A line that is mostly hashtags (at least 2, and more than half of its words). */
function isHashtagLine(line: string): boolean {
  const words = line.trim().split(/\s+/).filter(Boolean);
  const tags = hashtagTokens(line);
  return tags.length >= 2 && tags.length * 2 > words.length;
}

function cleanTitle(raw: string): string {
  return raw
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[*_"“”'‘’]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function endsPromptBody(line: string): boolean {
  return (
    TITLE_LINE.test(line) ||
    isHashtagLine(line) ||
    CAPTION_LABEL.test(line) ||
    FOOTER.test(line.trim())
  );
}

/**
 * Reads the newest complete "Prompt 1 … Prompt 4" block from ChatGPT's page text. The chat holds older answers above
 * the newest one, so the LAST "Prompt 1" heading starts the block. Returns null when the block is incomplete, out of
 * order, or any prompt is too short (the reply is still being written).
 */
export function parseStoryPrompts(pageText: string): StoryPrompts | null {
  const lines = pageText.replace(/\r/g, '').split('\n');

  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = PROMPT_HEADING.exec(lines[i]);
    if (m && Number(m[1]) === 1) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;

  // Collect the four headings in order (stop once Prompt 4 is found).
  const headings: Array<{ index: number; name: string }> = [];
  for (let i = start; i < lines.length && headings.length < STORY_SCENES; i++) {
    const m = PROMPT_HEADING.exec(lines[i]);
    if (!m) continue;
    const expected = headings.length + 1;
    if (Number(m[1]) !== expected) return null;
    // The heading name without its timing, e.g. "The unexpected discovery (0–15 seconds)" -> "The unexpected discovery".
    const name = (m[2] || '').replace(/\s*\([^)]*\)\s*$/, '').replace(/[*_\s]+$/g, '').trim();
    headings.push({ index: i, name });
  }
  if (headings.length !== STORY_SCENES) return null;

  const prompts: string[] = [];
  for (let k = 0; k < STORY_SCENES; k++) {
    const from = headings[k].index + 1;
    const to = k + 1 < STORY_SCENES ? headings[k + 1].index : lines.length;
    const body: string[] = [];
    for (let i = from; i < to; i++) {
      // The last prompt ends at the title, hashtags, caption or footer that follows it.
      if (k === STORY_SCENES - 1 && endsPromptBody(lines[i])) break;
      body.push(lines[i]);
    }
    const text = body.join('\n').trim().replace(/[*_\s]+$/g, '').trim();
    if (text.length < MIN_PROMPT_CHARS) return null;
    prompts.push(text);
  }

  // Title: the first "Title:" line after Prompt 1, else the Prompt 1 heading name.
  let title = '';
  let hashtags = '';
  for (let i = headings[0].index + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!title) {
      const t = TITLE_VALUE.exec(line);
      if (t) title = cleanTitle(t[1]);
    }
    if (!hashtags) {
      const label = HASHTAG_LABEL.exec(line);
      if (label && hashtagTokens(label[1]).length > 0) {
        hashtags = hashtagTokens(label[1]).join(' ');
      } else if (isHashtagLine(line)) {
        hashtags = hashtagTokens(line).join(' ');
      }
    }
    if (title && hashtags) break;
  }
  if (!title) title = cleanTitle(headings[0].name);

  return { prompts, title, hashtags };
}

const normalise = (s: string) => s.replace(/\s+/g, ' ').toLowerCase().trim();

/**
 * True when the story's first prompt was NOT already on the page before "next prompt" was sent. A story that is already
 * there is an older answer, not the new one.
 */
export function isNewStory(p: StoryPrompts, pageTextBefore: string): boolean {
  const key = normalise(p.prompts[0]).slice(0, 200);
  return !normalise(pageTextBefore).includes(key);
}
