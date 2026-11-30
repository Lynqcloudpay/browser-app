import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import db from '../db/database';
import { HttpError } from '../httpError';
import { PICTURE_CHANNELS_DIR, REPO_ROOT } from '../paths';
import { cleanTimes, normalizeTimes, parseTime, LAUNCHD_LOG_DIR, MIN_GAP_MINUTES, MAX_POSTS_PER_DAY } from './dailySchedule';

const execFileAsync = promisify(execFile);
const execFileP = promisify(execFile);

export type PictureAspectRatio = '9:16' | '4:5' | '3:4' | '1:1';
export const PICTURE_ASPECT_RATIOS: PictureAspectRatio[] = ['9:16', '4:5', '3:4', '1:1'];

export type PictureAccountKey = 'chatgpt' | 'grok' | 'instagram';
export const PICTURE_ACCOUNT_KEYS: PictureAccountKey[] = ['chatgpt', 'grok', 'instagram'];

export interface PictureAccountStatus {
  state: 'in' | 'out' | 'unknown';
  checkedAt?: string;
}

export interface PictureChannel {
  id: number;
  name: string;
  chatgpt_chat_url: string;
  chatgpt_chat_name: string;
  cta_footer: string;
  aspect_ratio: PictureAspectRatio;
  schedule_enabled: boolean;
  schedule_times: string[];
  keep_browser_open: boolean;
  created_at: string;
  updated_at: string;
}

export function pictureChannelDir(id: number): string {
  return path.join(PICTURE_CHANNELS_DIR, String(id));
}

export function pictureProfileDir(id: number): string {
  return path.join(pictureChannelDir(id), 'browser_profile');
}

export function pictureCookiesFile(id: number): string {
  return path.join(pictureChannelDir(id), 'browser_cookies.json');
}

export function pictureAccountStatusFile(id: number): string {
  return path.join(pictureChannelDir(id), 'account_status.json');
}

export function pictureScheduleStateFile(id: number): string {
  return path.join(pictureChannelDir(id), 'schedule_state.json');
}

export function getPictureAccountStatuses(channelId: number): Record<PictureAccountKey, PictureAccountStatus> {
  const file = pictureAccountStatusFile(channelId);
  let raw: any = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    /* nothing recorded yet */
  }
  const out = {} as Record<PictureAccountKey, PictureAccountStatus>;
  for (const k of PICTURE_ACCOUNT_KEYS) {
    const v = raw[k];
    out[k] =
      v && ['in', 'out', 'unknown'].includes(v.state)
        ? { state: v.state, checkedAt: v.checkedAt }
        : { state: 'unknown' };
  }
  return out;
}

export function recordPictureAccountStatus(
  key: PictureAccountKey,
  state: PictureAccountStatus['state'],
  channelId: number
): void {
  try {
    const file = pictureAccountStatusFile(channelId);
    const all = getPictureAccountStatuses(channelId);
    all[key] = { state, checkedAt: new Date().toISOString() };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(all, null, 2));
  } catch {
    /* status is informational only */
  }
}

function rowToPictureChannel(row: any): PictureChannel {
  let times: string[] = ['10:00'];
  try {
    const parsed = JSON.parse(row.schedule_times);
    if (Array.isArray(parsed) && parsed.length > 0) times = parsed;
  } catch {}
  const ratio: PictureAspectRatio = PICTURE_ASPECT_RATIOS.includes(row.aspect_ratio) ? row.aspect_ratio : '9:16';
  return {
    id: row.id,
    name: row.name,
    chatgpt_chat_url: row.chatgpt_chat_url || '',
    chatgpt_chat_name: row.chatgpt_chat_name || '',
    cta_footer: row.cta_footer || '',
    aspect_ratio: ratio,
    schedule_enabled: Boolean(row.schedule_enabled),
    schedule_times: times,
    keep_browser_open: row.keep_browser_open === undefined ? true : Boolean(row.keep_browser_open),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listPictureChannels(): PictureChannel[] {
  const rows = db.prepare('SELECT * FROM picture_channels ORDER BY id ASC').all() as any[];
  return rows.map(rowToPictureChannel);
}

export function getPictureChannel(id: number): PictureChannel | null {
  const row = db.prepare('SELECT * FROM picture_channels WHERE id = ?').get(id) as any;
  return row ? rowToPictureChannel(row) : null;
}

function validateChatGptUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  if (!/^https:\/\/(chat\.openai\.com|chatgpt\.com)\//i.test(trimmed)) {
    throw new HttpError(400, 'ChatGPT URL must start with https://chatgpt.com/ or https://chat.openai.com/.');
  }
  return trimmed;
}

export function createPictureChannel(input: {
  name: string;
  chatgpt_chat_url?: string;
  chatgpt_chat_name?: string;
  cta_footer?: string;
  aspect_ratio?: PictureAspectRatio;
}): PictureChannel {
  const name = (input.name || '').trim();
  if (!name) throw new HttpError(400, 'Picture channel name is required.');
  if (name.length > 80) throw new HttpError(400, 'Picture channel name is too long (max 80 chars).');

  const url = validateChatGptUrl(input.chatgpt_chat_url || '');
  const chatName = (input.chatgpt_chat_name || '').trim().slice(0, 120);
  const ctaFooter = (input.cta_footer || '').trim().slice(0, 1000);
  const ratio: PictureAspectRatio =
    input.aspect_ratio && PICTURE_ASPECT_RATIOS.includes(input.aspect_ratio) ? input.aspect_ratio : '9:16';

  const result = db
    .prepare(
      `INSERT INTO picture_channels (name, chatgpt_chat_url, chatgpt_chat_name, cta_footer, aspect_ratio)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(name, url, chatName, ctaFooter, ratio);

  const id = Number(result.lastInsertRowid);
  fs.mkdirSync(pictureChannelDir(id), { recursive: true });
  return getPictureChannel(id)!;
}

export function updatePictureChannel(
  id: number,
  patch: Partial<{
    name: string;
    chatgpt_chat_url: string;
    chatgpt_chat_name: string;
    cta_footer: string;
    aspect_ratio: PictureAspectRatio;
    schedule_enabled: boolean;
    schedule_times: string[];
    keep_browser_open: boolean;
  }>
): PictureChannel {
  const existing = getPictureChannel(id);
  if (!existing) throw new HttpError(404, `Picture channel ${id} not found.`);

  const updates: string[] = [];
  const params: any[] = [];

  if (patch.name !== undefined) {
    const name = String(patch.name).trim();
    if (!name) throw new HttpError(400, 'Picture channel name cannot be empty.');
    if (name.length > 80) throw new HttpError(400, 'Picture channel name is too long (max 80 chars).');
    updates.push('name = ?');
    params.push(name);
  }
  if (patch.chatgpt_chat_url !== undefined) {
    updates.push('chatgpt_chat_url = ?');
    params.push(validateChatGptUrl(String(patch.chatgpt_chat_url)));
  }
  if (patch.chatgpt_chat_name !== undefined) {
    updates.push('chatgpt_chat_name = ?');
    params.push(String(patch.chatgpt_chat_name).trim().slice(0, 120));
  }
  if (patch.cta_footer !== undefined) {
    updates.push('cta_footer = ?');
    params.push(String(patch.cta_footer).trim().slice(0, 1000));
  }
  if (patch.aspect_ratio !== undefined) {
    if (!PICTURE_ASPECT_RATIOS.includes(patch.aspect_ratio)) {
      throw new HttpError(400, `Aspect ratio must be one of: ${PICTURE_ASPECT_RATIOS.join(', ')}.`);
    }
    updates.push('aspect_ratio = ?');
    params.push(patch.aspect_ratio);
  }
  if (patch.schedule_enabled !== undefined) {
    updates.push('schedule_enabled = ?');
    params.push(patch.schedule_enabled ? 1 : 0);
  }
  if (patch.schedule_times !== undefined) {
    let times: string[];
    try {
      times = normalizeTimes(Array.isArray(patch.schedule_times) ? patch.schedule_times : []);
    } catch (err: any) {
      throw new HttpError(400, err?.message || 'Invalid schedule times.');
    }
    updates.push('schedule_times = ?');
    params.push(JSON.stringify(times));
  }
  if (patch.keep_browser_open !== undefined) {
    updates.push('keep_browser_open = ?');
    params.push(patch.keep_browser_open ? 1 : 0);
  }

  if (updates.length > 0) {
    updates.push("updated_at = datetime('now')");
    params.push(id);
    db.prepare(`UPDATE picture_channels SET ${updates.join(', ')} WHERE id = ?`).run(...params);
  }

  return getPictureChannel(id)!;
}

type BusyChecker = (channelId: number) => { busy: boolean; reason?: string };
let busyChecker: BusyChecker | null = null;
export function registerPictureChannelBusyChecker(fn: BusyChecker): void {
  busyChecker = fn;
}

type DeleteHook = (channelId: number) => Promise<void> | void;
const deleteHooks: DeleteHook[] = [];
export function registerPictureChannelDeleteHook(fn: DeleteHook): void {
  deleteHooks.push(fn);
}

export async function deletePictureChannel(id: number): Promise<void> {
  const ch = getPictureChannel(id);
  if (!ch) throw new HttpError(404, `Picture channel ${id} not found.`);

  if (busyChecker) {
    const check = busyChecker(id);
    if (check.busy) throw new HttpError(409, check.reason || 'Picture channel is currently busy.');
  }

  await removePictureChannelLaunchAgent(id);
  for (const hook of deleteHooks) {
    try {
      await hook(id);
    } catch {}
  }

  db.prepare('DELETE FROM picture_channels WHERE id = ?').run(id);
  const dir = pictureChannelDir(id);
  if (fs.existsSync(dir)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

// ───────────────────────── Launchd schedule & state ─────────────────────────

export function pictureChannelLabel(channelId: number): string {
  return `com.kindredstudio.picture_channel.${channelId}`;
}

export function pictureChannelPlistPath(channelId: number): string {
  return path.join(os.homedir(), 'Library/LaunchAgents', `${pictureChannelLabel(channelId)}.plist`);
}

export function pictureLaunchdLogFile(channelId: number): string {
  return path.join(LAUNCHD_LOG_DIR, `picture_channel_${channelId}.log`);
}

const LAUNCHER_JS = [
  "const fs=require('fs'),cp=require('child_process');",
  'const [tsx,script,...rest]=process.argv.slice(1);',
  'try{fs.readFileSync(script);fs.readFileSync(tsx);}catch(e){',
  "console.log('['+new Date().toLocaleString()+'] BLOCKED: macOS did not let node read '+script+' ('+e.code+'). '+",
  "'Fix: System Settings > Privacy & Security > Full Disk Access > + > add '+process.execPath+' and switch it on.');",
  'process.exit(1);}',
  "const r=cp.spawnSync(process.execPath,[tsx,script,...rest],{stdio:'inherit'});",
  'process.exit(r.status===null?1:r.status);',
].join('');

export function buildPictureChannelPlist(channelId: number, times: string[]): string {
  const slots = cleanTimes(times).map(parseTime);
  const tsxCli = path.join(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');
  const nodeDir = path.dirname(process.execPath);
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const calendar = slots
    .map(
      (s) => `    <dict>
      <key>Hour</key><integer>${s.hour}</integer>
      <key>Minute</key><integer>${s.minute}</integer>
    </dict>`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${pictureChannelLabel(channelId)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(process.execPath)}</string>
    <string>-e</string>
    <string>${esc(LAUNCHER_JS)}</string>
    <string>${esc(tsxCli)}</string>
    <string>${esc(path.join(REPO_ROOT, 'scripts/dailyPictureRun.ts'))}</string>
    <string>--channel</string>
    <string>${channelId}</string>
  </array>
  <key>WorkingDirectory</key><string>${esc(os.homedir())}</string>
  <key>StartCalendarInterval</key>
  <array>
${calendar}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${esc(nodeDir)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>StandardOutPath</key><string>${esc(pictureLaunchdLogFile(channelId))}</string>
  <key>StandardErrorPath</key><string>${esc(pictureLaunchdLogFile(channelId))}</string>
  <key>RunAtLoad</key><false/>
</dict>
</plist>
`;
}

const launchdDisabled = () => process.env.KINDRED_NO_LAUNCHD === '1';

export async function syncPictureChannelLaunchAgent(channelId: number, enabled: boolean, times: string[]): Promise<void> {
  if (process.platform !== 'darwin' || launchdDisabled()) return;
  const clean = cleanTimes(times);
  const domain = `gui/${os.userInfo().uid}`;
  const label = pictureChannelLabel(channelId);
  const plistPath = pictureChannelPlistPath(channelId);
  const logFile = pictureLaunchdLogFile(channelId);

  await execFileAsync('/bin/launchctl', ['bootout', `${domain}/${label}`]).catch(() => {});

  if (enabled) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, buildPictureChannelPlist(channelId, clean));
    await execFileAsync('/bin/launchctl', ['bootstrap', domain, plistPath]);
  } else if (fs.existsSync(plistPath)) {
    try {
      fs.unlinkSync(plistPath);
    } catch {}
  }
}

export async function removePictureChannelLaunchAgent(channelId: number): Promise<void> {
  if (process.platform !== 'darwin' || launchdDisabled()) return;
  const domain = `gui/${os.userInfo().uid}`;
  const label = pictureChannelLabel(channelId);
  const plistPath = pictureChannelPlistPath(channelId);
  await execFileAsync('/bin/launchctl', ['bootout', `${domain}/${label}`]).catch(() => {});
  if (fs.existsSync(plistPath)) {
    try {
      fs.unlinkSync(plistPath);
    } catch {}
  }
}

const pad = (n: number) => String(n).padStart(2, '0');
const localDate = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export interface PictureScheduleState {
  date: string;
  doneSlots: string[];
  lastRun?: { at: string; outcome: 'success' | 'failed' | 'skipped'; message: string };
}

export function readPictureChannelState(channelId: number): PictureScheduleState {
  const filePath = pictureScheduleStateFile(channelId);
  let prev: Partial<PictureScheduleState> = {};
  try {
    prev = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {}
  const sameDay = prev.date === localDate();
  return {
    date: localDate(),
    doneSlots: sameDay && Array.isArray(prev.doneSlots) ? prev.doneSlots : [],
    lastRun: prev.lastRun,
  };
}

export function recordPictureChannelRun(
  channelId: number,
  outcome: 'success' | 'failed' | 'skipped',
  message: string,
  slot?: string | null
): PictureScheduleState {
  const st = readPictureChannelState(channelId);
  if (outcome === 'success' && slot && !st.doneSlots.includes(slot)) st.doneSlots.push(slot);
  st.lastRun = { at: new Date().toISOString(), outcome, message: message.slice(0, 300) };
  const filePath = pictureScheduleStateFile(channelId);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(st, null, 2));
  return st;
}

/**
 * Generate a daily list of `HH:MM` slots for a Picture Channel:
 *  - `random`: N random times across the day (00:00–23:59) spaced at least MIN_GAP_MINUTES (30 min) apart.
 *  - `interval`: evenly spaced every `intervalHours` hours (1=hourly, 2, 3, 4, 6, 8, 12) from `startTime`.
 */
export function generatePictureScheduleTimes(opts: {
  mode: 'random' | 'interval';
  postsPerDay: number;
  intervalHours?: number;
  startTime?: string;
  rng?: () => number;
}): string[] {
  const count = Number(opts.postsPerDay);
  if (!Number.isInteger(count) || count < 1 || count > MAX_POSTS_PER_DAY) {
    throw new HttpError(400, `Posts per day must be between 1 and ${MAX_POSTS_PER_DAY}.`);
  }
  const toHHMM = (mins: number) => `${pad(Math.floor(mins / 60))}:${pad(mins % 60)}`;

  if (opts.mode === 'interval') {
    const intervalHours = Number(opts.intervalHours ?? 1);
    if (!Number.isFinite(intervalHours) || intervalHours < 1 || intervalHours > 24) {
      throw new HttpError(400, 'Interval hours must be between 1 and 24.');
    }
    const stepMins = Math.round(intervalHours * 60);
    if (stepMins < MIN_GAP_MINUTES) {
      throw new HttpError(400, `Interval must be at least ${MIN_GAP_MINUTES} minutes.`);
    }
    let startMins = 0;
    if (opts.startTime) {
      try {
        const parsed = parseTime(opts.startTime);
        startMins = parsed.hour * 60 + parsed.minute;
      } catch (err: any) {
        throw new HttpError(400, err?.message || 'Invalid start time.');
      }
    }
    const mins: number[] = [];
    for (let i = 0; i < count; i++) {
      const t = startMins + i * stepMins;
      if (t >= 24 * 60) break;
      mins.push(t);
    }
    return mins.map(toHHMM);
  }

  // Random mode: pick `count` sorted offsets in [0, slack] and spread by MIN_GAP_MINUTES so every gap >= 30m.
  const rng = opts.rng ?? Math.random;
  const maxMin = 24 * 60 - 1;
  const slack = maxMin - (count - 1) * MIN_GAP_MINUTES;
  const offsets = Array.from({ length: count }, () => Math.floor(rng() * (slack + 1))).sort((a, b) => a - b);
  return offsets.map((o, i) => toHHMM(o + i * MIN_GAP_MINUTES));
}
