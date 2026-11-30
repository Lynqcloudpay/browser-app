/**
 * Scheduled daily job for a Picture Channel (started by launchd):
 * opens the browser, gets a prompt from ChatGPT, generates a picture in Grok, and posts 1 to Instagram.
 *
 *   npx tsx scripts/dailyPictureRun.ts --channel 1
 *   npx tsx scripts/dailyPictureRun.ts --channel 1 --force
 */
import { spawn, execFile } from 'child_process';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.join(__dirname, '../.env') });

const FORCE = process.argv.includes('--force');
const chArgIdx = process.argv.indexOf('--channel');
const CHANNEL_ID = chArgIdx !== -1 && process.argv[chArgIdx + 1] ? Number(process.argv[chArgIdx + 1]) || 1 : 1;

const PORT = Number(process.env.SERVER_PORT) || 3000;
const BASE = `http://127.0.0.1:${PORT}`;

const log = (msg: string) => console.log(`[${new Date().toLocaleString()}] [daily-pic-ch${CHANNEL_ID}] ${msg}`);

function notify(title: string, message: string) {
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  execFile('osascript', ['-e', `display notification "${esc(message)}" with title "${esc(title)}"`], () => {});
}

async function serverIsUp(): Promise<boolean> {
  try {
    const r = await fetch(`${BASE}/api/picture-channels/${CHANNEL_ID}`, { signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch {
    return false;
  }
}

async function runViaRunningApp(): Promise<{ ok: boolean; message: string }> {
  const start = await fetch(`${BASE}/api/picture-channels/${CHANNEL_ID}/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trigger: 'schedule' }),
  });
  if (!start.ok) return { ok: false, message: (await start.json().catch(() => ({}))).error || `HTTP ${start.status}` };

  let lastStep = '';
  const deadline = Date.now() + 30 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5000));
    const ch: any = await (await fetch(`${BASE}/api/picture-channels/${CHANNEL_ID}`)).json();
    const st = ch?.runStatus;
    if (!st) continue;
    if (st.step && st.step !== lastStep) {
      lastStep = st.step;
      log(st.step);
    }
    if (st.state === 'done') return { ok: true, message: st.step };
    if (st.state === 'error') return { ok: false, message: st.error || st.step };
    if (st.state === 'cancelled') return { ok: false, message: 'The run was stopped from the app.' };
  }
  return { ok: false, message: 'Timed out after 30 minutes.' };
}

async function runDirect(): Promise<{ ok: boolean; message: string }> {
  const { initDatabase } = await import('../server/db/database');
  const { startPictureRun, waitForPictureRun, getPictureRunStatus, closeInterruptedPictureRuns } = await import(
    '../server/engine/pictureRunner'
  );
  initDatabase();
  closeInterruptedPictureRuns();

  const started = startPictureRun('schedule', CHANNEL_ID);
  if (!started.started) return { ok: false, message: started.reason || 'Could not start.' };

  let lastStep = '';
  const ticker = setInterval(() => {
    const st = getPictureRunStatus(CHANNEL_ID);
    if (st.step !== lastStep) {
      lastStep = st.step;
      log(st.step);
    }
  }, 2000);
  const final = await waitForPictureRun(CHANNEL_ID);
  clearInterval(ticker);
  return { ok: final.state === 'done', message: final.step };
}

async function main() {
  log(`Scheduled picture run starting for channel ${CHANNEL_ID}${FORCE ? ' (--force)' : ''}.`);

  const caffeinate = spawn('/usr/bin/caffeinate', ['-i', '-m', '-s', '-w', String(process.pid)], { stdio: 'ignore' });
  caffeinate.on('error', () => {});

  const { getPictureChannel, readPictureChannelState, recordPictureChannelRun } = await import(
    '../server/engine/pictureChannels'
  );
  const { pickDueSlot } = await import('../server/engine/dailySchedule');

  const ch = getPictureChannel(CHANNEL_ID);
  const channelName = ch ? ch.name : `Picture Channel ${CHANNEL_ID}`;

  let slot: string | null = null;
  if (!FORCE && ch) {
    const times = ch.schedule_times;
    const st = readPictureChannelState(CHANNEL_ID);
    const pick = pickDueSlot(times, st.doneSlots);
    if (pick.allDue.length > 0 && !pick.slot) {
      const msg = `Skipped: every slot due so far (${pick.allDue.join(', ')}) already has its picture today.`;
      log(msg);
      recordPictureChannelRun(CHANNEL_ID, 'skipped', msg);
      notify(`${channelName} daily picture skipped`, msg);
      process.exit(0);
    }
    slot = pick.slot;
    log(slot ? `Slot ${slot} has no picture yet today.` : `Started manually before due slot.`);
  }

  const viaApp = await serverIsUp();
  log(viaApp ? 'App is open — running through it.' : 'App is closed — running directly.');

  const result = viaApp ? await runViaRunningApp() : await runDirect();
  log(result.ok ? `SUCCESS: ${result.message}` : `FAILED: ${result.message}`);
  recordPictureChannelRun(CHANNEL_ID, result.ok ? 'success' : 'failed', result.message, slot);
  notify(result.ok ? `${channelName} picture posted` : `${channelName} picture FAILED`, result.message.slice(0, 200));

  if (!viaApp) {
    const { disposePictureAgent } = await import('../server/engine/pictureAutomation');
    await disposePictureAgent(CHANNEL_ID);
  }
  process.exit(result.ok ? 0 : 1);
}

main().catch(async (err) => {
  log(`CRASHED: ${err?.message || err}`);
  notify(`Picture Channel ${CHANNEL_ID} FAILED`, String(err?.message || err).slice(0, 200));
  process.exit(1);
});
