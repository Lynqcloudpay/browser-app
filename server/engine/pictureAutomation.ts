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
import { isImageBuffer, setInstagramCropOriginal } from './jevBrowserAutomation';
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

  const cleanHeading = (s: string) =>
    s
      .replace(/^#+\s*/, '')
      .replace(/^\*{1,2}|\*{1,2}$/g, '')
      .replace(/^(?:model\s*name|name|title|instagram\s*title)\s*[:\-—]\s*/i, '')
      .replace(/^["'🍎📸✨🌟💫]+|["'\s]+$/g, '')
      .trim();

  // Extract labeled field value if ChatGPT outputs sections like "Name: ...", "Caption: ...", "Prompt: ..."
  const matchSection = (labelRe: RegExp): string => {
    const lines = text.split('\n');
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

  // 1. Prompt: prefer code block if >= 40 chars, else labeled Prompt section, else longest prose block
  let prompt = '';
  const codeBlocks = [...text.matchAll(/```(?:[a-zA-Z0-9_-]*\n)?([\s\S]*?)```/g)]
    .map((m) => (m[1] || '').trim())
    .filter((b) => b.length >= 25);
  if (codeBlocks.length > 0) {
    prompt = codeBlocks.reduce((best, cur) => (cur.length > best.length ? cur : best), '');
  }
  if (!prompt) {
    const labeled = matchSection(/^\s*(?:\*{0,2})(?:grok\s*image\s*prompt|grok\s*prompt|image\s*prompt|prompt)(?:\*{0,2})\s*[:\-]\s*(.*)$/i);
    if (labeled.length >= 25) prompt = labeled;
  }
  if (!prompt) {
    // Strip hashtags-only trailing line / label prefixes
    prompt = text
      .replace(/```[a-zA-Z0-9_-]*\n?/g, '')
      .replace(/```/g, '')
      .trim();
  }
  prompt = prompt.replace(/```/g, '').trim();

  // 2. Title / Model Name
  let title = '';
  const labeledTitle = matchSection(/^\s*(?:\*{0,2})(?:model\s*name|name|title|instagram\s*title)(?:\*{0,2})\s*[:\-]\s*(.*)$/i);
  if (labeledTitle) {
    title = cleanHeading(labeledTitle.split('\n')[0]);
  }
  if (!title) {
    // Look outside code blocks for a short title / heading or non-hashtag line before hashtags
    const withoutCode = text.replace(/```[\s\S]*?```/g, '\n').trim();
    const candidateLine = withoutCode
      .split('\n')
      .map((l) => l.trim())
      .find(
        (l) =>
          l.length >= 3 &&
          l.length <= 90 &&
          !l.startsWith('#') &&
          !/^(?:grok|prompt|image\s*prompt|caption|instagram\s*caption|hashtags?)\s*[:\-]?$/i.test(l)
      );
    if (candidateLine) title = cleanHeading(candidateLine);
  }
  if (!title && prompt) {
    const first = cleanHeading(prompt.split('\n')[0]);
    if (first.length >= 3 && first.length <= 70) title = first;
  }
  if (!title) title = `${safeChannel} Model`;

  // 3. Caption & Hashtags
  let caption = matchSection(/^\s*(?:\*{0,2})(?:instagram\s*caption|caption)(?:\*{0,2})\s*[:\-]\s*(.*)$/i);
  const hashtagLines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.includes('#') && !/^#+\s/.test(l));
  const hashtags = hashtagLines.join(' ').trim();

  if (!caption) {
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
      const turns = Array.from(document.querySelectorAll('article, [data-message-author-role="assistant"]'));
      const last = turns[turns.length - 1] as HTMLElement | undefined;
      return {
        turnCount: turns.length,
        lastText: (last?.innerText || '').trim(),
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

      const reply = await page.evaluate((prev) => {
        const turns = Array.from(document.querySelectorAll('article, [data-message-author-role="assistant"]'));
        // Prefer assistant turns if attribute present
        const assistants = Array.from(document.querySelectorAll('[data-message-author-role="assistant"]'));
        const list = assistants.length > 0 ? assistants : turns;
        const last = list[list.length - 1] as HTMLElement | undefined;
        const text = (last?.innerText || '').replace(/^ChatGPT said:\s*/i, '').trim();
        // If there is a writing card inside the last turn, grab its body too
        const card = last?.querySelector('[data-testid="chatgpt-writing-block"]') as HTMLElement | null;
        const cardText = (card?.innerText || '').trim();
        const combined = cardText && !text.includes(cardText.slice(0, 60)) ? `${text}\n\n${cardText}` : text;
        const isNew = list.length > prev.turnCount || (combined.length >= 40 && combined !== prev.lastText);
        return { text: isNew ? combined : '' };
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

      // Snapshot already-visible /generated/ images so we never confuse old gallery thumbnails with the new batch
      const oldSrcs = await page
        .evaluate(() =>
          Array.from(document.querySelectorAll('img'))
            .map((i) => (i as HTMLImageElement).src)
            .filter((s) => /\/generated\//.test(s))
        )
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
      while (Date.now() < deadline) {
        this.throwIfCancelled();
        await page.waitForTimeout(2000);
        const st = await page
          .evaluate((old) => {
            const text = document.body.innerText || '';
            const err = text.match(/limit reached|usage limit|content moderated|couldn['’]t generate|failed to generate|something went wrong/i);
            const pct = Array.from(document.querySelectorAll('body *')).some(
              (e) => e.childElementCount === 0 && /^\s*\d{1,2}\s*%\s*$/.test((e as HTMLElement).innerText || '')
            );
            const srcs = Array.from(document.querySelectorAll('img'))
              .map((el) => el as HTMLImageElement)
              .filter((i) => /\/generated\//.test(i.src) && !old.includes(i.src) && i.complete && i.naturalWidth >= 500)
              .map((i) => i.src);
            return { err: err ? err[0] : null, pct, srcs: Array.from(new Set(srcs)) };
          }, oldSrcs)
          .catch(() => null);

        if (!st) continue;
        if (st.err && st.srcs.length === 0) await fail(`Grok reported: "${st.err}"`);
        if (st.srcs.length > 0 && !st.pct) {
          // Give Grok 3s for any other pictures in the batch to finish loading, then re-read and pick one at random.
          await page.waitForTimeout(3000);
          const finalSrcs = await page
            .evaluate((old) => {
              const srcs = Array.from(document.querySelectorAll('img'))
                .map((el) => el as HTMLImageElement)
                .filter((i) => /\/generated\//.test(i.src) && !old.includes(i.src) && i.complete && i.naturalWidth >= 500)
                .map((i) => i.src);
              return Array.from(new Set(srcs));
            }, oldSrcs)
            .catch(() => st.srcs);
          candidates = finalSrcs.length > 0 ? finalSrcs : st.srcs;
          break;
        }
      }

      if (candidates.length === 0) await fail('Grok did not finish generating pictures within 3 minutes.');
      const chosenUrl = pickRandomItem(candidates)!;
      console.log(`[PictureChannel-${this.channelId}] Grok generated ${candidates.length} picture(s); randomly picked 1.`);

      const resp = await page.request.get(chosenUrl).catch(() => null);
      const buf = resp && resp.ok() ? await resp.body().catch(() => null) : null;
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

      if (confirmed) {
        return { success: true, verified: true, shareUrl, message: 'Picture posted to Instagram.' };
      }
      return { success: true, verified: false, shareUrl, message: 'Instagram Share was clicked; confirmation pending.' };
    } catch (err: any) {
      await snap('error');
      if (postClicked) return { success: true, verified: false, message: `Share clicked, then: ${err?.message || err}` };
      return { success: false, verified: false, message: err?.message || 'Instagram upload failed.' };
    } finally {
      page.off('filechooser', onChooser);
    }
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
