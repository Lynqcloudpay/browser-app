import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import db from '../db/database';
import { HttpError } from '../httpError';
import { PICTURES_DIR } from '../paths';
import {
  getPictureAccountStatuses,
  getPictureChannel,
  PICTURE_ACCOUNT_KEYS,
  PictureAccountKey,
} from './pictureChannels';
import { getPictureAgent, PictureAccountOp } from './pictureAutomation';

export type PictureRunState = 'idle' | 'running' | 'waiting_login' | 'done' | 'error' | 'cancelled';
export type PictureRunStage = 'login' | 'chatgpt' | 'grok' | 'post' | 'finished';

export interface PictureRunStatus {
  state: PictureRunState;
  stage?: PictureRunStage;
  step: string;
  trigger?: 'button' | 'schedule' | 'republish';
  runId?: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

export interface PictureJob {
  id: string;
  channel_id: number;
  channel_name: string;
  title: string;
  caption: string;
  prompt: string;
  image_path: string;
  image_url: string;
  state: 'ready_to_publish' | 'published' | 'submitted' | 'failed';
  instagram_status: string;
  instagram_share_url: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface PictureRun {
  id: string;
  channel_id: number;
  channel_name: string;
  trigger: string;
  state: string;
  stage: string;
  message: string;
  job_id: string | null;
  started_at: string;
  finished_at: string | null;
}

const statuses = new Map<number, PictureRunStatus>();
const accountOps = new Map<number, PictureAccountOp>();
const waitResolvers = new Map<number, Array<(s: PictureRunStatus) => void>>();

function stageFromStep(step: string, cur: PictureRunStage = 'login'): PictureRunStage {
  if (/chatgpt|prompt/i.test(step)) return 'chatgpt';
  if (/grok|generating ai model/i.test(step)) return 'grok';
  if (/instagram|uploading/i.test(step)) return 'post';
  return cur;
}

export function getPictureRunStatus(channelId: number): PictureRunStatus {
  return statuses.get(channelId) || { state: 'idle', step: '' };
}

export function isPictureRunBusy(channelId: number): boolean {
  const s = getPictureRunStatus(channelId);
  return s.state === 'running' || s.state === 'waiting_login';
}

export function getPictureAccountOp(channelId: number): PictureAccountOp {
  return accountOps.get(channelId) || { state: 'idle', step: '' };
}

export function isPictureAccountOpBusy(channelId: number): boolean {
  const op = getPictureAccountOp(channelId);
  return op.state === 'working' || op.state === 'waiting_login';
}

export function getPictureAccountsOverview(channelId: number) {
  const s = getPictureAccountStatuses(channelId);
  const labels: Record<PictureAccountKey, string> = {
    chatgpt: 'ChatGPT',
    grok: 'Grok',
    instagram: 'Instagram',
  };
  return {
    sites: PICTURE_ACCOUNT_KEYS.map((key) => ({ key, name: labels[key], ...s[key] })),
    op: { ...getPictureAccountOp(channelId) },
  };
}

export function startPictureAccountCheck(channelId: number): { started: boolean; reason?: string } {
  if (isPictureRunBusy(channelId)) return { started: false, reason: 'A picture run is in progress.' };
  if (isPictureAccountOpBusy(channelId)) return { started: false, reason: 'An account check is already running.' };
  accountOps.set(channelId, {
    state: 'working',
    kind: 'check',
    step: 'Opening Picture Channel browser and checking ChatGPT, Grok & Instagram…',
    startedAt: new Date().toISOString(),
  });
  const say = (step: string, kind?: 'running' | 'waiting_login') => {
    accountOps.set(channelId, { ...getPictureAccountOp(channelId), step, state: kind === 'waiting_login' ? 'waiting_login' : 'working' });
  };
  const agent = getPictureAgent(channelId);
  void agent
    .checkAccounts(say)
    .then(() => {
      accountOps.set(channelId, {
        ...getPictureAccountOp(channelId),
        state: 'done',
        step: agent.isBrowserOpen() ? 'Finished checking logins (browser stays open).' : 'Finished checking logins.',
        finishedAt: new Date().toISOString(),
      });
    })
    .catch((err: any) => {
      accountOps.set(channelId, {
        ...getPictureAccountOp(channelId),
        state: 'error',
        step: err?.message || 'Check failed.',
        finishedAt: new Date().toISOString(),
      });
    });
  return { started: true };
}

export function startPictureAccountSwitch(site: PictureAccountKey, channelId: number): { started: boolean; reason?: string } {
  if (!PICTURE_ACCOUNT_KEYS.includes(site)) return { started: false, reason: 'Unknown site.' };
  if (isPictureRunBusy(channelId)) return { started: false, reason: 'A picture run is in progress.' };
  if (isPictureAccountOpBusy(channelId)) return { started: false, reason: 'An account sign-in is already running.' };
  accountOps.set(channelId, {
    state: 'working',
    kind: 'switch',
    site,
    step: `Opening ${site}…`,
    startedAt: new Date().toISOString(),
  });
  const say = (step: string, kind?: 'running' | 'waiting_login') => {
    accountOps.set(channelId, { ...getPictureAccountOp(channelId), step, state: kind === 'waiting_login' ? 'waiting_login' : 'working' });
  };
  void getPictureAgent(channelId)
    .switchAccount(site, say)
    .then((msg) => {
      accountOps.set(channelId, { ...getPictureAccountOp(channelId), state: 'done', step: msg, finishedAt: new Date().toISOString() });
    })
    .catch((err: any) => {
      accountOps.set(channelId, {
        ...getPictureAccountOp(channelId),
        state: 'error',
        step: err?.message || 'Sign-in failed.',
        finishedAt: new Date().toISOString(),
      });
    });
  return { started: true };
}

export function cancelPictureAccountOp(channelId: number): void {
  getPictureAgent(channelId).cancelAccountWait();
}

function rowToPictureJob(row: any): PictureJob {
  const filename = row.image_path ? path.basename(row.image_path) : '';
  return {
    id: row.id,
    channel_id: row.channel_id,
    channel_name: row.channel_name || `Picture Channel ${row.channel_id}`,
    title: row.title || 'Untitled Model',
    caption: row.caption || '',
    prompt: row.prompt || '',
    image_path: row.image_path || '',
    image_url: filename ? `/media/pictures/${encodeURIComponent(filename)}` : '',
    state: row.state,
    instagram_status: row.instagram_status || 'pending',
    instagram_share_url: row.instagram_share_url || null,
    error: row.error || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listPictureJobs(channelId?: number): PictureJob[] {
  const sql = `
    SELECT j.*, c.name AS channel_name
    FROM picture_jobs j
    LEFT JOIN picture_channels c ON c.id = j.channel_id
    ${channelId ? 'WHERE j.channel_id = ?' : ''}
    ORDER BY j.created_at DESC
  `;
  const rows = (channelId ? db.prepare(sql).all(channelId) : db.prepare(sql).all()) as any[];
  return rows.map(rowToPictureJob);
}

export function getPictureJob(id: string): PictureJob | null {
  const row = db
    .prepare(
      `SELECT j.*, c.name AS channel_name
       FROM picture_jobs j
       LEFT JOIN picture_channels c ON c.id = j.channel_id
       WHERE j.id = ?`
    )
    .get(id) as any;
  return row ? rowToPictureJob(row) : null;
}

export function deletePictureJob(id: string): void {
  const job = getPictureJob(id);
  if (!job) throw new HttpError(404, 'Picture not found.');
  db.prepare('DELETE FROM picture_jobs WHERE id = ?').run(id);
  if (job.image_path) {
    const resolved = path.resolve(job.image_path);
    const root = path.resolve(PICTURES_DIR);
    if (resolved.startsWith(root + path.sep) && fs.existsSync(resolved)) {
      try {
        fs.unlinkSync(resolved);
      } catch {}
    }
  }
}

export function listPictureRuns(channelId?: number, limit = 30): PictureRun[] {
  const lim = Math.min(Math.max(Number(limit) || 30, 1), 200);
  const rows = (
    channelId
      ? db
          .prepare(
            `SELECT r.*, c.name AS channel_name FROM picture_runs r
             LEFT JOIN picture_channels c ON c.id = r.channel_id
             WHERE r.channel_id = ? ORDER BY r.started_at DESC LIMIT ?`
          )
          .all(channelId, lim)
      : db
          .prepare(
            `SELECT r.*, c.name AS channel_name FROM picture_runs r
             LEFT JOIN picture_channels c ON c.id = r.channel_id
             ORDER BY r.started_at DESC LIMIT ?`
          )
          .all(lim)
  ) as any[];
  return rows.map((r) => ({
    id: r.id,
    channel_id: r.channel_id,
    channel_name: r.channel_name || `Picture Channel ${r.channel_id}`,
    trigger: r.trigger,
    state: r.state,
    stage: r.stage || '',
    message: r.message || '',
    job_id: r.job_id || null,
    started_at: r.started_at,
    finished_at: r.finished_at || null,
  }));
}

export function closeInterruptedPictureRuns(): number {
  const open = db
    .prepare(`SELECT id, pid FROM picture_runs WHERE state IN ('running', 'waiting_login')`)
    .all() as Array<{ id: string; pid: number }>;
  let closed = 0;
  for (const r of open) {
    let alive = false;
    try {
      if (r.pid && r.pid !== process.pid) {
        process.kill(r.pid, 0);
        alive = true;
      }
    } catch {}
    if (alive) continue;
    db.prepare(`UPDATE picture_runs SET state = 'error', message = ?, finished_at = ? WHERE id = ?`).run(
      'Interrupted: the app closed or restarted while this picture run was in progress.',
      new Date().toISOString(),
      r.id
    );
    closed++;
  }
  return closed;
}

function finishWaiters(channelId: number, status: PictureRunStatus): void {
  const list = waitResolvers.get(channelId);
  if (list) {
    waitResolvers.delete(channelId);
    for (const r of list) r(status);
  }
}

export function waitForPictureRun(channelId: number): Promise<PictureRunStatus> {
  const st = getPictureRunStatus(channelId);
  if (st.state !== 'running' && st.state !== 'waiting_login') return Promise.resolve(st);
  return new Promise((resolve) => {
    const arr = waitResolvers.get(channelId) || [];
    arr.push(resolve);
    waitResolvers.set(channelId, arr);
  });
}

export function startPictureRun(
  trigger: 'button' | 'schedule',
  channelId: number,
  opts: { noPost?: boolean } = {}
): { started: boolean; reason?: string } {
  const ch = getPictureChannel(channelId);
  if (!ch) return { started: false, reason: 'Picture channel not found.' };
  if (isPictureRunBusy(channelId)) return { started: false, reason: 'A picture run is already active on this channel.' };
  if (isPictureAccountOpBusy(channelId)) return { started: false, reason: 'Finish checking/signing in accounts first.' };

  const runId = 'picrun_' + crypto.randomUUID().slice(0, 12);
  const startedAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO picture_runs (id, channel_id, trigger, state, stage, message, pid, started_at)
     VALUES (?, ?, ?, 'running', 'login', 'Opening Picture Channel browser…', ?, ?)`
  ).run(runId, channelId, trigger, process.pid, startedAt);

  statuses.set(channelId, {
    state: 'running',
    stage: 'login',
    step: 'Opening Picture Channel browser…',
    trigger,
    runId,
    startedAt,
  });

  const say = (step: string, kind?: 'running' | 'waiting_login') => {
    const prev = statuses.get(channelId)!;
    const state = kind === 'waiting_login' ? 'waiting_login' : 'running';
    const stage = stageFromStep(step, prev.stage);
    statuses.set(channelId, { ...prev, state, stage, step });
    db.prepare(`UPDATE picture_runs SET state = ?, stage = ?, message = ? WHERE id = ?`).run(state, stage, step, runId);
  };

  void getPictureAgent(channelId)
    .runFullPipeline({
      noPost: Boolean(opts.noPost),
      onProgress: say,
      onSavedImage: ({ title, caption, prompt, imagePath }) => {
        const jobId = 'pic_' + crypto.randomUUID().slice(0, 10);
        db.prepare(
          `INSERT INTO picture_jobs (id, channel_id, title, caption, prompt, image_path, state, instagram_status)
           VALUES (?, ?, ?, ?, ?, ?, 'ready_to_publish', 'pending')`
        ).run(jobId, channelId, title, caption, prompt, imagePath);
        db.prepare(`UPDATE picture_runs SET job_id = ? WHERE id = ?`).run(jobId, runId);
        return jobId;
      },
      onPosted: (jobId, res) => {
        const jobState = res.success ? (res.verified ? 'published' : 'submitted') : 'failed';
        const igStatus = res.success ? (res.verified ? 'published' : 'submitted') : 'failed';
        db.prepare(
          `UPDATE picture_jobs
           SET state = ?, instagram_status = ?, instagram_share_url = ?, error = ?, updated_at = datetime('now')
           WHERE id = ?`
        ).run(jobState, igStatus, res.shareUrl || null, res.success ? null : res.message, jobId);
      },
    })
    .then((result) => {
      const done: PictureRunStatus = {
        ...statuses.get(channelId)!,
        state: 'done',
        stage: 'finished',
        step: result.message,
        finishedAt: new Date().toISOString(),
      };
      statuses.set(channelId, done);
      db.prepare(`UPDATE picture_runs SET state = 'done', stage = 'finished', message = ?, finished_at = ? WHERE id = ?`).run(
        result.message,
        done.finishedAt,
        runId
      );
      finishWaiters(channelId, done);
    })
    .catch((err: any) => {
      const cancelled = err?.code === 'RUN_CANCELLED';
      const state: PictureRunState = cancelled ? 'cancelled' : 'error';
      const msg = cancelled ? 'Run stopped.' : err?.message || 'Picture run failed.';
      const end: PictureRunStatus = {
        ...statuses.get(channelId)!,
        state,
        step: msg,
        error: cancelled ? undefined : msg,
        finishedAt: new Date().toISOString(),
      };
      statuses.set(channelId, end);
      db.prepare(`UPDATE picture_runs SET state = ?, message = ?, finished_at = ? WHERE id = ?`).run(state, msg, end.finishedAt, runId);
      finishWaiters(channelId, end);
    });

  return { started: true };
}

export function cancelPictureRun(channelId: number): { cancelled: boolean } {
  if (!isPictureRunBusy(channelId)) return { cancelled: false };
  void getPictureAgent(channelId).requestCancel();
  return { cancelled: true };
}

export async function publishExistingPicture(jobId: string): Promise<{ ok: boolean; message: string; job: PictureJob }> {
  const job = getPictureJob(jobId);
  if (!job) throw new HttpError(404, 'Picture not found.');
  if (!job.image_path || !fs.existsSync(job.image_path)) {
    throw new HttpError(400, 'Picture file is missing on disk.');
  }
  const ch = getPictureChannel(job.channel_id);
  if (!ch) throw new HttpError(404, 'Picture channel not found.');
  if (isPictureRunBusy(ch.id)) throw new HttpError(409, 'This Picture Channel is currently busy.');

  const agent = getPictureAgent(ch.id);
  const context = await agent.launchContext(false);
  await agent.ensureLoggedIn(context, () => {}, true);
  const res = await agent.uploadPictureToInstagram(context, job.image_path, job.caption, () => {});
  const nextState = res.success ? (res.verified ? 'published' : 'submitted') : 'failed';
  db.prepare(
    `UPDATE picture_jobs
     SET state = ?, instagram_status = ?, instagram_share_url = COALESCE(?, instagram_share_url), error = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).run(nextState, nextState, res.shareUrl || null, res.success ? null : res.message, jobId);

  if (res.success && !ch.keep_browser_open) {
    await agent.shutdown();
  }
  return { ok: res.success, message: res.message, job: getPictureJob(jobId)! };
}
