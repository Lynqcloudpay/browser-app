import fs from 'fs';
import path from 'path';
import { chromium, BrowserContext, FileChooser, Locator, Page } from 'playwright';
import {
  getPictureChannel,
  getPictureAccountStatuses,
  pictureCookiesFile,
  pictureProfileDir,
  PICTURE_ACCOUNT_KEYS,
  PictureAccountKey,
  PictureAspectRatio,
  recordPictureAccountStatus,
  registerPictureChannelBusyChecker,
  registerPictureChannelDeleteHook,
  updatePictureChannel,
} from './pictureChannels';
import { dismissPopups, installPopupGuards } from './popups';
import { withGrokSlot } from './grokSemaphore';
import { findWithJev } from './jevAssist';
import db from '../db/database';
import { isImageBuffer, pickInstagramReelLink, setInstagramCropOriginal } from './jevBrowserAutomation';
import { FRAMES_DIR } from '../paths';

export interface ParsedPictureReply {
  prompt: string;
  title: string;
  caption: string;
}

/** Pick 1 item uniformly at random from a non-empty array. Returns null if empty. */
export function pickRandomItem<T>(items: readonly T[], rng: () => number = Math.random): T | null {
  if (!items || items.length === 0) return null;
  const idx = Math.min(items.length - 1, Math.max(0, Math.floor(rng() * items.length)));
  return items[idx];
}

function appendCta(caption: string, ctaFooter: string): string {
  const base = caption.trim();
  const cta = (ctaFooter || '').trim();
  if (!cta) return base;
  if (base.toLowerCase().includes(cta.toLowerCase())) return base;
  return base ? `${base}\n\n${cta}` : cta;
}

/**
 * Parse ChatGPT's reply for a Picture Channel into:
 *  - `prompt`: the image prompt to send to Grok Imagine
 *  - `title`: model name / title for the Picture gallery & card
 *  - `caption`: Instagram caption + hashtags (+ optional fixed CTA footer)
 *
 * Works with code-blocked prompts, writing cards, or labeled prose without requiring video keywords.
 */
export function parsePictureChatGptReply(
  raw: string,
  ctaFooter = '',
  channelName = 'AI Model'
): ParsedPictureReply {
  const text = (raw || '').replace(/\r\n/g, '\n').trim();
  const safeChannel = channelName.trim() || 'AI Model';

  // Clean any leaked conversation chrome before parsing
  const sanitized = text.replace(/^.*?\bChatGPT said:\s*/s, '').trim();
  const sourceText = sanitized.length >= 25 ? sanitized : text;

  const cleanHeading = (s: string) =>
    s
      .replace(/^#+\s*/, '')
      .replace(/^\*{1,2}|\*{1,2}$/g, '')
      .replace(/^(?:model\s*name|name|title|instagram\s*title)\s*[:\-—]\s*/i, '')
      .replace(/^["'🍎📸✨🌟💫]+|["'\s]+$/g, '')
      .trim();

  // Extract labeled field value if ChatGPT outputs sections like "Name: ...", "Caption: ...", "Prompt: ..."
  const matchSection = (labelRe: RegExp): string => {
    const lines = sourceText.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(labelRe);
      if (!m) continue;
      const inline = (m[1] || '').trim();
      const collected: string[] = inline ? [inline] : [];
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j];
        if (/^(?:\*{0,2}(?:model\s*name|name|title|prompt|grok\s*prompt|image\s*prompt|instagram\s*caption|caption|hashtags?|cta)\*{0,2}\s*[:\-]|```)/i.test(l.trim())) {
          break;
        }
        collected.push(l);
      }
      const joined = collected.join('\n').trim();
      if (joined) return joined;
    }
    return '';
  };

  // 1. Prompt: prefer code block preceded by "Grok prompt" / "Image prompt", else longest code block, else labeled/prose
  let prompt = '';
  const codeMatches = [...sourceText.matchAll(/```(?:[a-zA-Z0-9_-]*\n)?([\s\S]*?)```/g)]
    .map((m) => ({
      body: (m[1] || '').trim(),
      index: m.index ?? 0,
    }))
    .filter((b) => b.body.length >= 25);
  let chosenBlockIdx = -1;
  if (codeMatches.length > 0) {
    const promptHeadingRe = /^(?:#+\s*)?(?:\*{0,2})(?:grok\s*(?:image\s*)?prompt|image\s*prompt)(?:\*{0,2})\s*[:\-]?$/i;
    const grokMatchIdx = codeMatches.findIndex((b) => {
      const before = sourceText.slice(Math.max(0, b.index - 120), b.index).trimEnd();
      const lastLine = (before.split('\n').pop() || '').trim();
      return promptHeadingRe.test(lastLine);
    });
    if (grokMatchIdx >= 0) {
      chosenBlockIdx = grokMatchIdx;
    } else {
      let bestIdx = 0;
      for (let i = 1; i < codeMatches.length; i++) {
        if (codeMatches[i].body.length > codeMatches[bestIdx].body.length) bestIdx = i;
      }
      chosenBlockIdx = bestIdx;
    }
    prompt = codeMatches[chosenBlockIdx].body;
  }
  if (!prompt) {
    const labeled = matchSection(/^\s*(?:\*{0,2})(?:grok\s*image\s*prompt|grok\s*prompt|image\s*prompt|prompt)(?:\*{0,2})\s*[:\-]\s*(.*)$/i);
    if (labeled.length >= 25) prompt = labeled;
  }
  if (!prompt) {
    // Strip hashtags-only trailing line / label prefixes / any "You said:" lines
    prompt = sourceText
      .split('\n')
      .filter((l) => !/^\s*(?:you said:|chatgpt said:|plain\s*text|copy(?:\s*code)?|work with chatgpt)\s*$/i.test(l))
      .join('\n')
      .replace(/```[a-zA-Z0-9_-]*\n?/g, '')
      .replace(/```/g, '')
      .trim();
  }
  prompt = prompt.replace(/```/g, '').trim();

  // Other code blocks (e.g. a separate caption/title block when ChatGPT sends two Plain text blocks)
  const otherBlocks = codeMatches.filter((_, i) => i !== chosenBlockIdx).map((b) => b.body);

  // 2. Title / Model Name
  let title = '';
  const labeledTitle = matchSection(/^\s*(?:\*{0,2})(?:model\s*name|name|title|instagram\s*title)(?:\*{0,2})\s*[:\-]\s*(.*)$/i);
  if (labeledTitle) {
    title = cleanHeading(labeledTitle.split('\n')[0]);
  }
  if (!title) {
    // Look outside code blocks for a short title / heading or non-hashtag line before hashtags
    const withoutCode = sourceText.replace(/```[\s\S]*?```/g, '\n').trim();
    const candidateLine = withoutCode
      .split('\n')
      .map((l) => l.trim())
      .find(
        (l) =>
          l.length >= 3 &&
          l.length <= 90 &&
          !l.startsWith('#') &&
          !/^(?:grok(?:\s*image)?\s*prompt|prompt|image\s*prompt|instagram\s*post\s*caption|post\s*caption|caption|instagram\s*caption|hashtags?|plain\s*text|you\s*said:?|chatgpt\s*said:?)$/i.test(l)
      );
    if (candidateLine) title = cleanHeading(candidateLine);
  }
  if (!title && otherBlocks.length > 0) {
    const line = otherBlocks
      .join('\n')
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length >= 3 && l.length <= 90 && !l.startsWith('#'));
    if (line) title = cleanHeading(line);
  }
  if (!title && prompt) {
    const first = cleanHeading(prompt.split('\n')[0]);
    if (first.length >= 3 && first.length <= 70) title = first;
  }
  if (!title) title = `${safeChannel} Model`;

  // 3. Caption & Hashtags
  let caption = matchSection(/^\s*(?:\*{0,2})(?:instagram\s*caption|caption)(?:\*{0,2})\s*[:\-]\s*(.*)$/i);
  const hashtagLines = sourceText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.includes('#') && !/^#+\s/.test(l));
  const hashtags = hashtagLines.join(' ').trim();

  if (!caption && otherBlocks.length > 0) {
    caption = otherBlocks.join('\n\n').trim();
  } else if (!caption) {
    caption = [title, hashtags || `#${safeChannel.replace(/\s+/g, '')} #AIModel #VirtualModel`]
      .filter(Boolean)
      .join('\n\n');
  } else if (hashtags && !caption.includes('#')) {
    caption = `${caption}\n\n${hashtags}`;
  }

  return {
    prompt,
    title: title.slice(0, 120),
    caption: appendCta(caption, ctaFooter),
  };
}

function imageExtForBuffer(buf: Buffer): string {
  if (buf.subarray(0, 4).toString('hex') === '89504e47') return '.png';
  if (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') return '.webp';
  return '.jpg';
}

export type PictureAccountOpState = 'idle' | 'working' | 'waiting_login' | 'done' | 'error';

export interface PictureAccountOp {
  state: PictureAccountOpState;
  kind?: 'check' | 'switch';
  site?: PictureAccountKey;
  step: string;
  startedAt?: string;
  finishedAt?: string;
}

const PICTURE_SITES: Record<PictureAccountKey, { name: string; url: string; host: string; cookieDomains: RegExp }> = {
  chatgpt: {
    name: 'ChatGPT',
    url: 'https://chatgpt.com/',
    host: 'chatgpt.com',
    cookieDomains: /(^|\.)(chatgpt\.com|openai\.com)$/i,
  },
  grok: {
    name: 'Grok',
    url: 'https://grok.com/imagine',
    host: 'grok.com',
    cookieDomains: /(^|\.)(grok\.com|x\.ai)$/i,
  },
  instagram: {
    name: 'Instagram',
    url: 'https://www.instagram.com/',
    host: 'instagram.com',
    cookieDomains: /(^|\.)(instagram\.com|cdninstagram\.com|fbcdn\.net)$/i,
  },
};

export class PictureBrowserAgent {
  public readonly channelId: number;
  private activeContext: BrowserContext | null = null;
  private launchPromise: Promise<BrowserContext> | null = null;
  private pipelineRunning = false;
  private cancelRequested = false;
  private accountCancel = false;
  private skipLogin = false;

  constructor(channelId: number) {
    this.channelId = channelId;
  }

  public isPipelineRunning(): boolean {
    return this.pipelineRunning;
  }

  public isBrowserOpen(): boolean {
    if (!this.activeContext) return false;
    try {
      this.activeContext.pages();
      return true;
    } catch {
      this.activeContext = null;
      return false;
    }
  }

  public skipLoginWait(): void {
    this.skipLogin = true;
  }

  public cancelAccountWait(): void {
    this.accountCancel = true;
  }

  public async requestCancel(): Promise<void> {
    this.cancelRequested = true;
    this.skipLogin = false;
    await this.shutdown();
  }

  public resetRunFlags(): void {
    this.cancelRequested = false;
    this.skipLogin = false;
  }

  private throwIfCancelled(): void {
    if (this.cancelRequested) {
      const err: any = new Error('Run stopped.');
      err.code = 'RUN_CANCELLED';
      throw err;
    }
  }

  private cleanupStaleLocks(dir: string): void {
    try {
      const target = fs.readlinkSync(path.join(dir, 'SingletonLock'));
      const pid = Number(target.split('-').pop());
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          throw new Error('This Picture Channel browser is already open in another window.');
        } catch (err: any) {
          if (err.code !== 'ESRCH') throw err;
        }
      }
    } catch (err: any) {
      if (err?.message?.includes('already open')) throw err;
    }
    for (const file of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      try {
        const p = path.join(dir, file);
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {}
    }
  }

  public async launchContext(headless = false): Promise<BrowserContext> {
    if (this.activeContext) {
      try {
        this.activeContext.pages();
        return this.activeContext;
      } catch {
        this.activeContext = null;
      }
    }
    if (!this.launchPromise) {
      this.launchPromise = (async () => {
        const dir = pictureProfileDir(this.channelId);
        fs.mkdirSync(dir, { recursive: true });
        this.cleanupStaleLocks(dir);

        const offset = ((this.channelId - 1) % 5) * 50;
        const context = await chromium.launchPersistentContext(dir, {
          headless,
          viewport: { width: 1280, height: 850 },
          userAgent:
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
          args: [
            '--no-sandbox',
            '--disable-blink-features=AutomationControlled',
            '--disable-dev-shm-usage',
            '--disable-session-crashed-bubble',
            '--hide-crash-restore-bubble',
            `--window-name=Picture Channel ${this.channelId}`,
            `--window-position=${80 + offset},${60 + offset}`,
          ],
        });
        await context.addInitScript('window.__name = window.__name || ((f) => f);');
        for (const p of context.pages()) void installPopupGuards(p);
        context.on('page', (p) => void installPopupGuards(p));

        await this.restoreCookies(context);
        this.activeContext = context;
        context.on('close', () => {
          if (this.activeContext === context) this.activeContext = null;
        });
        return context;
      })().finally(() => {
        this.launchPromise = null;
      });
    }
    return this.launchPromise;
  }

  private async saveCookies(context: BrowserContext): Promise<void> {
    try {
      const cookies = await context.cookies();
      if (cookies.length > 0) {
        const file = pictureCookiesFile(this.channelId);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(cookies, null, 2));
      }
    } catch {}
  }

  private async restoreCookies(context: BrowserContext): Promise<void> {
    try {
      const file = pictureCookiesFile(this.channelId);
      if (!fs.existsSync(file)) return;
      const cookies = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(cookies) && cookies.length > 0) {
        await context.addCookies(cookies);
      }
    } catch {}
  }

  public async shutdown(): Promise<void> {
    const ctx = this.activeContext;
    this.activeContext = null;
    if (ctx) {
      await this.saveCookies(ctx);
      await ctx.close().catch(() => {});
    }
  }

  public async openBrowser(): Promise<{ alreadyOpen: boolean }> {
    if (this.isBrowserOpen()) {
      const page = this.activeContext!.pages().find((p) => !p.isClosed());
      await page?.bringToFront().catch(() => {});
      return { alreadyOpen: true };
    }
    const ch = getPictureChannel(this.channelId);
    const context = await this.launchContext(false);
    const page = context.pages().find((p) => !p.isClosed()) || (await context.newPage());
    const target = ch?.chatgpt_chat_url?.trim() || 'https://chatgpt.com/';
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.bringToFront().catch(() => {});
    return { alreadyOpen: false };
  }

  public async siteLoginState(page: Page, site: PictureAccountKey): Promise<{ state: 'in' | 'out' | 'unknown'; why: string }> {
    try {
      const url = page.url();
      const authHost = /auth\.openai\.com|accounts\.google\.com|appleid\.apple\.com|login\.|accounts\.x\.ai|x\.com\/i\/flow|twitter\.com\/i\/flow/i;
      try {
        const authPopup = page.context().pages().find((p) => !p.isClosed() && authHost.test(p.url()));
        if (authPopup) return { state: 'out', why: 'OAuth sign-in window in progress' };
      } catch {}

      const host = PICTURE_SITES[site].host;
      if (!url.includes(host)) return authHost.test(url) ? { state: 'out', why: 'on sign-in page' } : { state: 'unknown', why: 'off-site' };

      const visible = (loc: Locator) => loc.first().isVisible({ timeout: 2500 }).catch(() => false);
      const anyVisible = async (locs: Locator[]) => {
        for (const l of locs) if (await visible(l)) return true;
        return false;
      };
      const named = (re: RegExp) => [
        page.getByRole('button', { name: re }),
        page.getByRole('link', { name: re }),
      ];

      if (site === 'chatgpt') {
        if (/\/auth\/|\/log-?in/i.test(url)) return { state: 'out', why: 'login URL' };
        if (await visible(page.locator('[data-testid="login-button"], a[href*="/auth/login"]'))) return { state: 'out', why: 'login button' };
        if (await anyVisible(named(/^\s*(Log in|Sign up for free|Sign in)\s*$/i))) return { state: 'out', why: 'Log in button' };
        if (await visible(page.locator('[data-testid="accounts-profile-button"], nav a[href*="/c/"], #prompt-textarea, form [contenteditable="true"]'))) {
          return { state: 'in', why: 'composer / history visible' };
        }
        return { state: 'unknown', why: 'page not ready' };
      }

      if (site === 'grok') {
        if (/sign-?in|login|auth/i.test(url)) return { state: 'out', why: 'login URL' };
        const signInBtn = await page
          .locator('button, a, [role="button"]')
          .filter({ hasText: /^\s*(Sign\s*in|Log\s*in|Sign\s*up|Continue with Google|Sign in with Google|Sign in with X)\s*$/i })
          .filter({ visible: true })
          .count()
          .catch(() => 0);
        if (signInBtn > 0) return { state: 'out', why: 'Sign in button visible' };
        const authDialog = await page
          .locator('[role="dialog"], [aria-modal="true"]')
          .filter({ hasText: /sign\s*in|log\s*in|google|x\.ai|register/i })
          .filter({ visible: true })
          .count()
          .catch(() => 0);
        if (authDialog > 0) return { state: 'out', why: 'Sign-in modal visible' };
        const profileBtn = await page
          .locator('button[aria-label*="profile" i], button[aria-label*="account" i], [data-testid*="user-nav"], [data-testid*="profile"], button:has(img[alt*="avatar" i])')
          .filter({ visible: true })
          .count()
          .catch(() => 0);
        if (profileBtn > 0) return { state: 'in', why: 'profile avatar visible' };
        const hasSession = await page
          .evaluate(() => document.querySelectorAll('nav img, aside img, [role="navigation"] img').length > 0)
          .catch(() => false);
        if (hasSession) return { state: 'in', why: 'user session visible' };
        return { state: 'unknown', why: 'Grok session not verified yet' };
      }

      // instagram
      if (/\/accounts\/login|\/challenge/i.test(url)) return { state: 'out', why: 'login URL' };
      if (await visible(page.locator('input[name="username"], input[name="password"]'))) return { state: 'out', why: 'login form' };
      if (await anyVisible(named(/^\s*(Log in|Sign up)\s*$/i))) return { state: 'out', why: 'Log in button' };
      if (await visible(page.locator('svg[aria-label="New post"], svg[aria-label="Create"], svg[aria-label="Home"], a[href="/explore/"], a[href*="/direct/"]'))) {
        return { state: 'in', why: 'Instagram navigation visible' };
      }
      if (await anyVisible([page.getByRole('link', { name: /^\s*(Create|Profile|Reels)\s*$/i })])) {
        return { state: 'in', why: 'Instagram nav link visible' };
      }
      return { state: 'unknown', why: 'page not ready' };
    } catch (err: any) {
      return { state: 'unknown', why: err?.message || 'error' };
    }
  }

  public async ensureLoggedIn(
    context: BrowserContext,
    say: (step: string, kind?: 'running' | 'waiting_login') => void,
    requireInstagram: boolean
  ): Promise<void> {
    this.skipLogin = false;
    const keys: PictureAccountKey[] = requireInstagram ? ['chatgpt', 'grok', 'instagram'] : ['chatgpt', 'grok'];
    say(`Checking ${keys.map((k) => PICTURE_SITES[k].name).join(', ')} logins…`);

    const openSite = async (k: PictureAccountKey): Promise<Page> => {
      const site = PICTURE_SITES[k];
      const existing = context.pages().find((p) => !p.isClosed() && p.url().includes(site.host));
      if (existing) return existing;
      const p = await context.newPage();
      await p.goto(site.url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      return p;
    };

    const tabs = {} as Record<PictureAccountKey, Page>;
    await Promise.all(
      keys.map(async (k) => {
        tabs[k] = await openSite(k);
      })
    );

    const checkAll = async (): Promise<PictureAccountKey[]> => {
      const signedOut: PictureAccountKey[] = [];
      for (const k of keys) {
        await tabs[k].waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
        await dismissPopups(tabs[k]);
        const res = await this.siteLoginState(tabs[k], k);
        recordPictureAccountStatus(k, res.state, this.channelId);
        if (res.state === 'out') signedOut.push(k);
      }
      return signedOut;
    };

    await new Promise((r) => setTimeout(r, 2000));
    let out = await checkAll();
    if (out.length === 0) {
      await this.saveCookies(context);
      return;
    }

    await tabs[out[0]].bringToFront().catch(() => {});
    const deadline = Date.now() + 10 * 60 * 1000;
    while (out.length > 0 && Date.now() < deadline && !this.skipLogin) {
      this.throwIfCancelled();
      say(`Waiting for sign-in on ${out.map((k) => PICTURE_SITES[k].name).join(', ')} in the channel browser window…`, 'waiting_login');
      await new Promise((r) => setTimeout(r, 3000));
      out = await checkAll();
    }
    this.throwIfCancelled();
    if (out.length > 0 && !this.skipLogin) {
      throw new Error(`Timed out waiting for sign-in on ${out.map((k) => PICTURE_SITES[k].name).join(', ')}.`);
    }
    await this.saveCookies(context);
  }

  public async checkAccounts(say: (step: string, kind?: 'running' | 'waiting_login') => void): Promise<void> {
    const context = await this.launchContext(false);
    try {
      for (const k of PICTURE_ACCOUNT_KEYS) {
        const site = PICTURE_SITES[k];
        say(`Checking ${site.name}…`);
        const page = context.pages().find((p) => !p.isClosed() && p.url().includes(site.host)) || (await context.newPage());
        await page.goto(site.url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        await page.waitForTimeout(2500);
        await dismissPopups(page);
        const st = await this.siteLoginState(page, k);
        recordPictureAccountStatus(k, st.state, this.channelId);
      }
      await this.saveCookies(context);
    } finally {
      const ch = getPictureChannel(this.channelId);
      if (!ch?.keep_browser_open) {
        await this.shutdown();
      }
    }
  }

  public async switchAccount(site: PictureAccountKey, say: (step: string, kind?: 'running' | 'waiting_login') => void): Promise<string> {
    this.accountCancel = false;
    const info = PICTURE_SITES[site];
    say(`Opening ${info.name} so you can sign into the account for this Picture Channel…`, 'waiting_login');
    const context = await this.launchContext(false);
    const existing = await context.cookies();
    const kept = existing.filter((c) => !info.cookieDomains.test(c.domain));
    await context.clearCookies();
    if (kept.length > 0) await context.addCookies(kept);

    const page = context.pages().find((p) => !p.isClosed() && p.url().includes(info.host)) || (await context.newPage());
    await page.goto(info.url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.bringToFront().catch(() => {});

    const deadline = Date.now() + 10 * 60 * 1000;
    while (Date.now() < deadline && !this.accountCancel) {
      await page.waitForTimeout(2000);
      const st = await this.siteLoginState(page, site);
      recordPictureAccountStatus(site, st.state, this.channelId);
      if (st.state === 'in') {
        await this.saveCookies(context);
        return `Signed into ${info.name} for this Picture Channel.`;
      }
    }
    throw new Error(this.accountCancel ? 'Account sign-in was cancelled.' : `Timed out waiting to sign into ${info.name}.`);
  }

  public async detectAndSetChatGptUrl(): Promise<{ found: boolean; url?: string; title?: string; message: string }> {
    const ch = getPictureChannel(this.channelId);
    if (!ch) throw new Error('Picture channel not found.');
    const context = await this.launchContext(false);
    const page = context.pages().find((p) => !p.isClosed() && p.url().includes('chatgpt.com')) || (await context.newPage());
    await page.bringToFront().catch(() => {});
    await page.goto('https://chatgpt.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(2500);
    await dismissPopups(page);

    const targetName = (ch.chatgpt_chat_name || ch.name).toLowerCase();
    const found = await page
      .evaluate((needle) => {
        const links = Array.from(document.querySelectorAll('nav a[href*="/c/"]')) as HTMLAnchorElement[];
        const match = links.find((a) => (a.innerText || '').toLowerCase().includes(needle)) || links[0];
        if (!match) return null;
        return { url: match.href, title: (match.innerText || '').trim() };
      }, targetName)
      .catch(() => null);

    if (!found?.url) {
      return { found: false, message: 'No ChatGPT conversation found in the sidebar. Open or create the chat first, or paste its URL.' };
    }
    updatePictureChannel(this.channelId, { chatgpt_chat_url: found.url, chatgpt_chat_name: found.title });
    return { found: true, url: found.url, title: found.title, message: `Linked ChatGPT chat "${found.title}".` };
  }

  private async chatGptIsWriting(page: Page): Promise<boolean> {
    return page
      .evaluate(() =>
        Array.from(document.querySelectorAll('button')).some((b) => {
          const r = b.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          if (b.getAttribute('data-testid') === 'stop-button') return true;
          const label = (b.getAttribute('aria-label') || '').trim().toLowerCase();
          return /^stop( generating| streaming| response| answering)?$/.test(label);
        })
      )
      .catch(() => false);
  }

  private async generatePicturePrompt(
    context: BrowserContext,
    say: (step: string, kind?: 'running' | 'waiting_login') => void
  ): Promise<ParsedPictureReply> {
    const ch = getPictureChannel(this.channelId);
    if (!ch) throw new Error('Picture channel not found.');
    const chatUrl = ch.chatgpt_chat_url.trim();
    if (!chatUrl) {
      throw new Error('No ChatGPT prompt chat URL is set on this Picture Channel. Paste the ChatGPT link first.');
    }

    say('Asking ChatGPT for a new picture idea & prompt…');
    const page = context.pages().find((p) => !p.isClosed() && p.url().includes('chatgpt.com')) || (await context.newPage());
    await page.bringToFront().catch(() => {});
    await page.goto(chatUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
    await page.waitForTimeout(2500);
    await dismissPopups(page);

    // Wait for prior thread history to finish rendering
    const loadDeadline = Date.now() + 20000;
    while (Date.now() < loadDeadline) {
      const ready = await page
        .evaluate(() => {
          const hasBlocks = document.querySelectorAll('article, [data-message-author-role], pre, #prompt-textarea').length > 0;
          const hasSpinner = !!document.querySelector('main svg.animate-spin');
          return hasBlocks && !hasSpinner;
        })
        .catch(() => false);
      if (ready) break;
      await page.waitForTimeout(500);
    }

    const beforeSnapshot = await page.evaluate(() => {
      const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
      const mainEl = (document.querySelector('main') as HTMLElement | null) || document.body;
      const blocksBefore = Array.from(document.querySelectorAll('pre, code, [data-testid="chatgpt-writing-block"]'))
        .filter((el) => !(el.tagName === 'CODE' && el.closest('pre')))
        .map((el) => norm((el as HTMLElement).innerText || ''))
        .filter(Boolean);
      return {
        pageTextBefore: norm(mainEl.innerText || ''),
        blocksBefore,
        sentCount: (document.body.innerText.match(/You said:/g) || []).length,
      };
    });

    // Locate composer and type "next"
    const composer = page.locator('#prompt-textarea, form [contenteditable="true"], form textarea').first();
    if (!(await composer.waitFor({ state: 'visible', timeout: 15000 }).then(() => true).catch(() => false))) {
      throw new Error('Could not find ChatGPT message box.');
    }
    await composer.scrollIntoViewIfNeeded().catch(() => {});
    await composer.click({ force: true });
    await page.keyboard.press('Meta+A');
    await page.keyboard.press('Backspace');
    await page.keyboard.type('next', { delay: 40 });
    await page.waitForTimeout(300);

    const pressSend = async () => {
      await page.keyboard.press('Enter');
      await page.waitForTimeout(600);
      const sendBtn = page.locator('button[data-testid="send-button"], button[aria-label="Send prompt"], button[aria-label="Send message"]').first();
      if ((await sendBtn.isVisible().catch(() => false)) && (await sendBtn.getAttribute('disabled')) === null) {
        await sendBtn.click({ force: true }).catch(() => {});
      }
    };
    const wasSent = async () => {
      const cur = await page
        .evaluate(() => {
          const box = document.querySelector('#prompt-textarea, form [contenteditable="true"], form textarea') as any;
          const val = (box?.value ?? box?.innerText ?? '').trim();
          const sent = (document.body.innerText.match(/You said:/g) || []).length;
          return { val, sent };
        })
        .catch(() => ({ val: 'next', sent: 0 }));
      return cur.sent > beforeSnapshot.sentCount || !cur.val || (await this.chatGptIsWriting(page));
    };

    await pressSend();
    const sentDeadline = Date.now() + 10_000;
    let confirmedSent = false;
    while (Date.now() < sentDeadline) {
      if (await wasSent()) {
        confirmedSent = true;
        break;
      }
      await page.waitForTimeout(500);
    }
    if (!confirmedSent) {
      await composer.click({ force: true }).catch(() => {});
      await pressSend();
      await page.waitForTimeout(2000);
      if (!(await wasSent())) throw new Error('The "next" message was not sent to ChatGPT.');
    }

    // Wait for ChatGPT's reply to stream and settle
    const waitDeadline = Date.now() + 240_000;
    const sentAt = Date.now();
    let sawWriting = false;
    let lastLen = 0;
    let stableTicks = 0;
    let extractedRaw = '';

    while (Date.now() < waitDeadline) {
      this.throwIfCancelled();
      await page.waitForTimeout(1500);
      await dismissPopups(page);

      if (await this.chatGptIsWriting(page)) {
        sawWriting = true;
        stableTicks = 0;
        continue;
      }
      if (Date.now() - sentAt < 5000) continue;

      // Scroll the conversation container to the bottom so the latest reply is rendered in the DOM
      await page
        .evaluate(() => {
          const main = document.querySelector('main') as HTMLElement | null;
          const scrollers = Array.from(document.querySelectorAll('main div, main section'));
          for (const s of scrollers) {
            const st = getComputedStyle(s);
            if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && s.scrollHeight > s.clientHeight) {
              s.scrollTop = s.scrollHeight;
            }
          }
          if (main) main.scrollTop = main.scrollHeight;
          window.scrollTo(0, document.body.scrollHeight);
        })
        .catch(() => {});

      const reply = await page.evaluate((prev) => {
        const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
        const stripBlockChrome = (raw: string) =>
          raw
            .replace(/^(?:plain\s*text|copy(?:\s*code)?|code)\s*\n+/i, '')
            .replace(/\n+(?:copy(?:\s*code)?)$/i, '')
            .trim();

        const isNewText = (candidate: string) => {
          const n = norm(candidate);
          if (n.length < 25) return false;
          if (prev.blocksBefore.includes(n)) return false;
          const head = n.slice(0, 120);
          if (head && prev.pageTextBefore.includes(head)) return false;
          return true;
        };

        // 1. Collect brand-new code blocks (<pre>/<code>) and writing cards in page order
        const blockNodes = Array.from(document.querySelectorAll('pre, code, [data-testid="chatgpt-writing-block"]')).filter(
          (el) => !(el.tagName === 'CODE' && el.closest('pre'))
        );
        const newBlocks: string[] = [];
        for (const el of blockNodes) {
          const rawEl = (el as HTMLElement).innerText || '';
          const nRaw = norm(rawEl);
          if (!nRaw || prev.blocksBefore.includes(nRaw)) continue;
          const body = stripBlockChrome(rawEl);
          if (!isNewText(body)) continue;
          // Preserve a preceding label like "Grok prompt" if one sits right above the code block
          let label = '';
          let cur: HTMLElement | null = el as HTMLElement;
          for (let depth = 0; depth < 4 && cur && !label; depth++) {
            const prevSib = cur.previousElementSibling as HTMLElement | null;
            const sibText = (prevSib?.innerText || '').trim();
            if (sibText && sibText.length <= 60 && !/you said|chatgpt/i.test(sibText) && /grok|prompt|caption|title/i.test(sibText)) {
              label = sibText;
              break;
            }
            cur = cur.parentElement;
          }
          const fenced = el.tagName === 'PRE' || el.tagName === 'CODE' ? `\`\`\`\n${body}\n\`\`\`` : body;
          newBlocks.push(label ? `${label}\n${fenced}` : fenced);
        }

        // 2. Only read prose strictly AFTER the last "ChatGPT said:" marker (never user messages or chat title)
        const mainText = ((document.querySelector('main') as HTMLElement | null)?.innerText || document.body.innerText || '').trim();
        let assistantReplyText = '';
        const chatGptMarkers = [...mainText.matchAll(/ChatGPT said:/gi)];
        if (chatGptMarkers.length > 0) {
          const lastIdx = chatGptMarkers[chatGptMarkers.length - 1].index ?? 0;
          assistantReplyText = mainText
            .slice(lastIdx)
            .replace(/^ChatGPT said:\s*/i, '')
            .replace(/\n\s*You said:[\s\S]*$/i, '')
            .trim();
        }

        if (newBlocks.length > 0 && assistantReplyText) {
          const extraLines = assistantReplyText
            .split('\n')
            .map((l) => l.trim())
            .filter(
              (l) =>
                l &&
                !/^(?:plain\s*text|copy(?:\s*code)?|you\s*said:?|work\s*with\s*chatgpt)$/i.test(l) &&
                !newBlocks.some((b) => b.includes(l))
            )
            .join('\n');
          return { text: [newBlocks.join('\n\n'), extraLines].filter(Boolean).join('\n\n') };
        }
        if (newBlocks.length > 0) return { text: newBlocks.join('\n\n') };
        if (assistantReplyText && isNewText(assistantReplyText)) return { text: assistantReplyText };
        return { text: '' };
      }, beforeSnapshot);

      if (!reply.text || reply.text.length < 40) {
        stableTicks = 0;
        lastLen = 0;
        continue;
      }
      if (reply.text.length === lastLen) stableTicks++;
      else {
        lastLen = reply.text.length;
        stableTicks = 0;
      }
      if (stableTicks >= (sawWriting ? 2 : 3)) {
        extractedRaw = reply.text;
        break;
      }
    }

    if (!extractedRaw) {
      throw new Error('ChatGPT did not finish generating a new picture prompt.');
    }

    const parsed = parsePictureChatGptReply(extractedRaw, ch.cta_footer, ch.name);
    if (!parsed.prompt || parsed.prompt.length < 25) {
      throw new Error('Could not extract an image prompt from ChatGPT’s reply.');
    }
    console.log(`[PictureChannel-${this.channelId}] Prompt ready (${parsed.prompt.length} chars) — "${parsed.title}"`);
    return parsed;
  }

  /**
   * Generate images on Grok Imagine in Image mode, wait for finished full-size renders, pick 1 at random,
   * download it to `outBasePath` (adjusting extension to actual JPEG/PNG/WebP), and return the saved file path.
   */
  public async createRandomImageViaGrok(
    context: BrowserContext,
    prompt: string,
    aspectRatio: PictureAspectRatio,
    outBasePath: string,
    say: (step: string) => void
  ): Promise<string> {
    say('Opening Grok Imagine and generating AI model pictures…');
    const page = context.pages().find((p) => !p.isClosed() && p.url().includes('grok.com')) || (await context.newPage());
    await page.bringToFront().catch(() => {});

    const shot = path.join(FRAMES_DIR, `picture_grok_${this.channelId}_${Date.now()}.png`);
    const fail = async (message: string): Promise<never> => {
      await page.screenshot({ path: shot }).catch(() => {});
      throw new Error(`${message} Screenshot: ${shot}`);
    };

    return withGrokSlot(async () => {
      await page.goto('https://grok.com/imagine', { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(800);
      await dismissPopups(page);

      const composer = page.locator('form').filter({ has: page.locator('[role="textbox"], [contenteditable="true"], textarea') }).first();
      const textbox = composer.locator('[role="textbox"], [contenteditable="true"], textarea').first();
      if (!(await textbox.waitFor({ state: 'visible', timeout: 20000 }).then(() => true).catch(() => false))) {
        await fail('Grok Imagine prompt box did not load.');
      }

      // Switch to Image mode
      const imageBtn = page
        .locator('button[aria-label="Image"], [role="radio"]:has-text("Image"), button:has-text("Image")')
        .filter({ visible: true })
        .first();
      if (await imageBtn.isVisible().catch(() => false)) {
        const pressed = await imageBtn.getAttribute('aria-pressed').catch(() => null);
        const checked = await imageBtn.getAttribute('aria-checked').catch(() => null);
        if (pressed !== 'true' && checked !== 'true') {
          await imageBtn.click().catch(() => {});
          await page.waitForTimeout(400);
        }
      }

      // Aspect ratio dropdown
      const aspectBtn = page.locator('button[aria-label="Aspect Ratio"]').first();
      if ((await aspectBtn.isVisible().catch(() => false)) && (await aspectBtn.innerText().catch(() => '')).trim() !== aspectRatio) {
        await aspectBtn.click().catch(() => {});
        const item = page.locator('[role="menuitemradio"]').filter({ hasText: aspectRatio }).first();
        if (await item.waitFor({ state: 'visible', timeout: 2500 }).then(() => true).catch(() => false)) {
          await item.click();
        } else {
          await page.keyboard.press('Escape').catch(() => {});
        }
      }

      // Snapshot all visible images before submitting so we only pick from newly generated pictures
      const oldSrcs = await page
        .evaluate(() => Array.from(document.querySelectorAll('img')).map((i) => (i as HTMLImageElement).src).filter(Boolean))
        .catch(() => [] as string[]);

      await textbox.click();
      await page.keyboard.press('Meta+A');
      await page.keyboard.press('Backspace');
      await page.keyboard.insertText(prompt);

      // Wait until Submit is enabled and confirm Grok accepted the prompt
      const ready = await page
        .waitForFunction(
          () => {
            const b = document.querySelector('form button[aria-label="Submit"]') as HTMLButtonElement | null;
            return !!b && !b.disabled && b.getAttribute('aria-disabled') !== 'true';
          },
          undefined,
          { timeout: 60_000, polling: 250 }
        )
        .then(() => true)
        .catch(() => false);
      if (!ready) await fail('Grok Submit button stayed disabled.');

      const submitBtn = composer.locator('button[aria-label="Submit"], button[type="submit"]').first();
      await submitBtn.click({ timeout: 15_000 });

      const accepted = async () => {
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          const ok = await page
            .evaluate((len) => {
              const box = document.querySelector('form [role="textbox"], form [contenteditable="true"], form textarea') as any;
              const boxLen = box ? ((box.value ?? box.innerText) || '').trim().length : 0;
              return location.pathname.includes('/imagine/post/') || /\b\d{1,2}%/.test(document.body.innerText || '') || boxLen < len * 0.3;
            }, prompt.length)
            .catch(() => false);
          if (ok) return true;
          await page.waitForTimeout(500);
        }
        return false;
      };
      if (!(await accepted())) {
        await textbox.click().catch(() => {});
        await page.keyboard.press('Enter');
        if (!(await accepted())) await fail('Grok did not accept the image prompt.');
      }

      // Wait for at least one finished full-size generated image, then wait briefly so sibling results settle
      const deadline = Date.now() + 3 * 60 * 1000;
      let candidates: string[] = [];
      const pollGrokImages = () =>
        page
          .evaluate((old) => {
            const text = document.body.innerText || '';
            const err = text.match(/limit reached|usage limit|content moderated|couldn['’]t generate|failed to generate|something went wrong/i);
            const pct = Array.from(document.querySelectorAll('body *')).some(
              (e) => e.childElementCount === 0 && /^\s*\d{1,2}\s*%\s*$/.test((e as HTMLElement).innerText || '')
            );
            const srcs = Array.from(document.querySelectorAll('img'))
              .filter((el) => !el.closest('nav, aside, header'))
              .map((el) => el as HTMLImageElement)
              .filter((i) => {
                if (!i.src || old.includes(i.src)) return false;
                if (!/^(?:https?:|data:image\/|blob:)/i.test(i.src)) return false;
                if (!i.complete || i.naturalWidth < 300 || i.naturalHeight < 300) return false;
                const r = i.getBoundingClientRect();
                return r.width >= 150 && r.height >= 150;
              })
              .map((i) => i.src);
            return { err: err ? err[0] : null, pct, srcs: Array.from(new Set(srcs)) };
          }, oldSrcs)
          .catch(() => null);

      while (Date.now() < deadline) {
        this.throwIfCancelled();
        await page.waitForTimeout(2000);
        const st = await pollGrokImages();
        if (!st) continue;
        if (st.err && st.srcs.length === 0) await fail(`Grok reported: "${st.err}"`);
        if (st.srcs.length > 0 && !st.pct) {
          // Give Grok 3s for any other pictures in the batch to finish loading, then re-read and pick one at random.
          await page.waitForTimeout(3000);
          const finalSt = await pollGrokImages();
          candidates = finalSt && finalSt.srcs.length > 0 ? finalSt.srcs : st.srcs;
          break;
        }
      }

      if (candidates.length === 0) await fail('Grok did not finish generating pictures within 3 minutes.');
      const chosenUrl = pickRandomItem(candidates)!;
      console.log(`[PictureChannel-${this.channelId}] Grok generated ${candidates.length} picture(s); randomly picked 1.`);

      let buf: Buffer | null = null;
      if (/^data:image\/[^;]+;base64,/i.test(chosenUrl)) {
        buf = Buffer.from(chosenUrl.split(',')[1] || '', 'base64');
      } else {
        const resp = await page.request.get(chosenUrl).catch(() => null);
        if (resp && resp.ok()) {
          buf = await resp.body().catch(() => null);
        }
        // Blob or credential-gated CDN URLs: fetch directly inside the browser page
        if (!buf || !isImageBuffer(buf)) {
          const b64 = await page
            .evaluate(async (url) => {
              const r = await fetch(url);
              const arr = new Uint8Array(await r.arrayBuffer());
              let bin = '';
              for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
              return btoa(bin);
            }, chosenUrl)
            .catch(() => '');
          if (b64) buf = Buffer.from(b64, 'base64');
        }
      }
      if (!buf || !isImageBuffer(buf)) await fail('Grok finished the picture, but downloading it failed.');

      const ext = imageExtForBuffer(buf);
      const finalPath = `${outBasePath.replace(/\.[^.]+$/, '')}${ext}`;
      fs.mkdirSync(path.dirname(finalPath), { recursive: true });
      fs.writeFileSync(finalPath, buf);
      return finalPath;
    });
  }

  public async uploadPictureToInstagram(
    context: BrowserContext,
    imagePath: string,
    caption: string,
    say: (step: string) => void
  ): Promise<{ success: boolean; verified: boolean; shareUrl?: string; message: string }> {
    say('Uploading picture to Instagram…');
    const page = context.pages().find((p) => !p.isClosed() && p.url().includes('instagram.com')) || (await context.newPage());
    await page.bringToFront().catch(() => {});
    fs.mkdirSync(FRAMES_DIR, { recursive: true });
    const snap = (tag: string) => page.screenshot({ path: path.join(FRAMES_DIR, `pic_ig_${tag}_${Date.now()}.png`) }).catch(() => {});

    const onChooser = async (fc: FileChooser) => {
      await fc.setFiles(imagePath).catch(() => {});
    };
    page.on('filechooser', onChooser);

    let postClicked = false;
    try {
      if (!fs.existsSync(imagePath)) return { success: false, verified: false, message: 'Picture file missing on disk.' };

      await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForTimeout(3000);
      await dismissPopups(page);

      const loginRes = await this.siteLoginState(page, 'instagram');
      if (loginRes.state === 'out') {
        await snap('needs_login');
        return { success: false, verified: false, message: 'Instagram is not signed in. Sign into Instagram in this Picture Channel browser first.' };
      }

      const createCandidates = [
        page.locator('a:has(svg[aria-label="New post"]), a:has(svg[aria-label="Create"]), [role="button"]:has(svg[aria-label="New post"])'),
        page.locator('a:has(svg[aria-label="Post"]), [role="button"]:has(svg[aria-label="Post"])'),
        page.locator('svg[aria-label="New post"], svg[aria-label="Create"]'),
        page.getByRole('link', { name: /^\s*Create\s*$/i }),
        page.locator('span:text-is("Create")'),
      ];
      let createBtn: Locator | null = null;
      for (const loc of createCandidates) {
        if ((await loc.filter({ visible: true }).count().catch(() => 0)) > 0) {
          createBtn = loc.filter({ visible: true }).first();
          break;
        }
      }
      if (!createBtn) createBtn = await findWithJev(page, 'open Create / New post dialog on Instagram', 'Instagram web');
      if (!createBtn) {
        await snap('no_create');
        return { success: false, verified: false, message: 'Could not find Instagram Create button.' };
      }
      await createBtn.click({ timeout: 10000 });
      await page.waitForTimeout(1000);

      const postSubItem = page
        .locator('[role="menuitem"], [role="menu"] a, [role="menu"] [role="button"], span:text-is("Post")')
        .filter({ hasText: /^\s*Post\s*$/i })
        .filter({ visible: true })
        .first();
      if (await postSubItem.waitFor({ state: 'visible', timeout: 2500 }).then(() => true).catch(() => false)) {
        await postSubItem.click({ timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(800);
      }

      const dialog = page.locator('[role="dialog"]').filter({ visible: true }).last();
      await dialog.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});

      const fileInput = page.locator('div[role="dialog"] input[type="file"], input[type="file"]').first();
      if (await fileInput.waitFor({ state: 'attached', timeout: 10000 }).then(() => true).catch(() => false)) {
        await fileInput.setInputFiles(imagePath);
      } else {
        const selectBtn = page.getByRole('button', { name: /select from computer/i }).first();
        if (!(await selectBtn.isVisible({ timeout: 5000 }).catch(() => false))) {
          await snap('no_file_input');
          return { success: false, verified: false, message: 'Instagram file selector did not appear.' };
        }
        await selectBtn.click({ timeout: 8000 });
      }
      await page.waitForTimeout(2000);

      // Keep Original aspect ratio instead of cropping to a square
      await setInstagramCropOriginal(page).catch(() => false);

      // Click Next twice (Crop -> Filters/Adjustments -> Caption & Share)
      for (let step = 0; step < 2; step++) {
        let nextBtn: Locator | null = page
          .locator('div[role="dialog"] button, div[role="dialog"] [role="button"]')
          .filter({ hasText: /^\s*Next\s*$/i })
          .filter({ visible: true })
          .first();
        if (!(await nextBtn.waitFor({ state: 'visible', timeout: 15000 }).then(() => true).catch(() => false))) {
          nextBtn = await findWithJev(page, 'go to the next step in the Instagram post dialog (Next button)', 'Instagram post upload');
        }
        if (!nextBtn) {
          await snap(`no_next_${step}`);
          return { success: false, verified: false, message: `Instagram Next button not found at step ${step + 1}.` };
        }
        await nextBtn.click({ timeout: 10000 });
        await page.waitForTimeout(1500);
      }

      const captionBox = page
        .locator('div[role="dialog"] div[role="textbox"][contenteditable="true"], div[aria-label*="caption" i][contenteditable="true"], textarea[aria-label*="caption" i]')
        .filter({ visible: true })
        .first();
      if (await captionBox.waitFor({ state: 'visible', timeout: 12000 }).then(() => true).catch(() => false)) {
        await captionBox.click();
        await page.waitForTimeout(200);
        await page.keyboard.insertText(caption);
        await page.waitForTimeout(400);
      }

      let shareBtn: Locator | null = page
        .locator('div[role="dialog"] button, div[role="dialog"] [role="button"]')
        .filter({ hasText: /^\s*Share\s*$/i })
        .filter({ visible: true })
        .first();
      if (!(await shareBtn.waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false))) {
        shareBtn = await findWithJev(page, 'publish the Instagram post now (Share button)', 'Instagram post upload');
      }
      if (!shareBtn) {
        await snap('no_share');
        return { success: false, verified: false, message: 'Instagram Share button not found.' };
      }

      postClicked = true;
      await shareBtn.click({ timeout: 15000 });

      let confirmed = false;
      const start = Date.now();
      while (Date.now() - start < 90_000) {
        await page.waitForTimeout(2000);
        const doneCount = await page
          .getByText(/your post has been shared|post shared/i)
          .or(page.locator('img[alt*="checkmark" i]'))
          .filter({ visible: true })
          .count()
          .catch(() => 0);
        if (doneCount > 0) {
          confirmed = true;
          break;
        }
      }

      await snap(confirmed ? 'published' : 'unconfirmed');
      const shareUrl = await page
        .locator('[role="dialog"] a[href*="/p/"]')
        .first()
        .getAttribute('href', { timeout: 2000 })
        .then((h) => (h ? (h.startsWith('http') ? h : `https://www.instagram.com${h}`) : undefined))
        .catch(() => undefined);

      const closeBtn = page.locator('button[aria-label="Close"], svg[aria-label="Close"]').filter({ visible: true }).first();
      if (await closeBtn.isVisible().catch(() => false)) await closeBtn.click().catch(() => {});
      else await page.keyboard.press('Escape').catch(() => {});

      const finalUrl =
        shareUrl ||
        (confirmed
          ? await this.instagramPostLink(page).catch((e: any) => {
              console.warn('[PictureChannel] Could not read the new Instagram post link:', e?.message || e);
              return undefined;
            })
          : undefined) ||
        undefined;

      if (confirmed) {
        return { success: true, verified: true, shareUrl: finalUrl, message: 'Picture posted to Instagram.' };
      }
      return { success: true, verified: false, shareUrl: finalUrl, message: 'Instagram Share was clicked; confirmation pending.' };
    } catch (err: any) {
      await snap('error');
      if (postClicked) return { success: true, verified: false, message: `Share clicked, then: ${err?.message || err}` };
      return { success: false, verified: false, message: err?.message || 'Instagram upload failed.' };
    } finally {
      page.off('filechooser', onChooser);
    }
  }

  private async instagramPostLink(page: Page): Promise<string | null> {
    const profileHref = await page
      .getByRole('link', { name: /^\s*Profile\s*$/i })
      .or(page.locator('a:has(img[alt$="profile picture" i])'))
      .first()
      .getAttribute('href', { timeout: 5000 })
      .catch(() => null);
    const user = (profileHref || '').match(/^(?:https:\/\/www\.instagram\.com)?\/([A-Za-z0-9._]+)\/?$/)?.[1];
    if (!user) return null;
    const known = (
      db
        .prepare('SELECT instagram_share_url AS u FROM picture_jobs WHERE channel_id = ? AND instagram_share_url IS NOT NULL')
        .all(this.channelId) as Array<{ u: string }>
    ).map((r) => r.u);

    await page.goto(`https://www.instagram.com/${user}/`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const start = Date.now();
    while (Date.now() - start < 45_000) {
      await page.waitForTimeout(4000);
      const items = await page
        .locator('a[href*="/p/"], a[href*="/reel/"]')
        .evaluateAll((els) =>
          els.map((a) => ({
            href: (a as HTMLAnchorElement).href,
            pinned: !!a.querySelector('svg[aria-label*="pinned" i], [aria-label*="pinned" i]'),
          }))
        )
        .catch(() => [] as Array<{ href: string; pinned: boolean }>);
      const link = pickInstagramReelLink(items, known);
      if (link) return link;
      await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
    }
    return null;
  }

  public async runFullPipeline(opts: {
    noPost?: boolean;
    onProgress: (step: string, kind?: 'running' | 'waiting_login') => void;
    onSavedImage: (data: { title: string; caption: string; prompt: string; imagePath: string }) => string;
    onPosted: (jobId: string, res: { success: boolean; verified: boolean; shareUrl?: string; message: string }) => void;
  }): Promise<{ jobId: string; title: string; imagePath: string; posted: boolean; message: string }> {
    if (this.pipelineRunning) {
      throw new Error('A picture is already being made for this channel.');
    }
    this.pipelineRunning = true;
    this.resetRunFlags();
    const { onProgress } = opts;

    try {
      const ch = getPictureChannel(this.channelId);
      if (!ch) throw new Error('Picture channel not found.');

      const context = await this.launchContext(false);
      await this.ensureLoggedIn(context, onProgress, !opts.noPost);

      const { prompt, title, caption } = await this.generatePicturePrompt(context, onProgress);
      const baseOut = path.join(path.dirname(pictureChannelDirSafe()), `pic_ch${this.channelId}_${Date.now()}.png`);
      const imagePath = await this.createRandomImageViaGrok(context, prompt, ch.aspect_ratio, baseOut, onProgress);

      const jobId = opts.onSavedImage({ title, caption, prompt, imagePath });

      if (opts.noPost) {
        if (!ch.keep_browser_open) await this.shutdown();
        return {
          jobId,
          title,
          imagePath,
          posted: false,
          message: `Made "${title}" without posting. View it on the Pictures page and click "Post now" when ready.`,
        };
      }

      const igRes = await this.uploadPictureToInstagram(context, imagePath, caption, onProgress);
      opts.onPosted(jobId, igRes);

      if (igRes.success && !ch.keep_browser_open) {
        await this.shutdown();
      } else {
        await this.saveCookies(context);
      }

      if (!igRes.success) {
        throw new Error(`"${title}" was saved, but Instagram posting failed: ${igRes.message}`);
      }
      return {
        jobId,
        title,
        imagePath,
        posted: true,
        message: igRes.verified
          ? `Made and posted "${title}" to Instagram.`
          : `Made "${title}" and clicked Instagram Share (${igRes.message}).`,
      };
    } finally {
      this.pipelineRunning = false;
    }
  }
}

// Helper avoiding circular import complexity while storing pictures in PICTURES_DIR
import { PICTURES_DIR } from '../paths';
function pictureChannelDirSafe(): string {
  fs.mkdirSync(PICTURES_DIR, { recursive: true });
  return path.join(PICTURES_DIR, 'placeholder');
}

// ───────────────────────── Registry ─────────────────────────

const agents = new Map<number, PictureBrowserAgent>();

export function getPictureAgent(channelId: number): PictureBrowserAgent {
  let agent = agents.get(channelId);
  if (!agent) {
    agent = new PictureBrowserAgent(channelId);
    agents.set(channelId, agent);
  }
  return agent;
}

export async function disposePictureAgent(channelId: number): Promise<void> {
  const agent = agents.get(channelId);
  if (agent) {
    await agent.shutdown().catch(() => {});
    agents.delete(channelId);
  }
}

export function isPictureAgentBusy(channelId: number): { busy: boolean; reason?: string } {
  const agent = agents.get(channelId);
  if (agent && agent.isPipelineRunning()) {
    return { busy: true, reason: 'A picture is currently being generated in this Picture Channel.' };
  }
  return { busy: false };
}

export async function shutdownAllPictureAgents(timeoutMs = 6000): Promise<void> {
  const all = [...agents.values()];
  agents.clear();
  if (all.length === 0) return;
  const work = Promise.all(all.map((a) => a.shutdown().catch(() => {})));
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    work,
    new Promise<void>((r) => {
      timer = setTimeout(r, timeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
}

registerPictureChannelBusyChecker(isPictureAgentBusy);
registerPictureChannelDeleteHook(disposePictureAgent);
