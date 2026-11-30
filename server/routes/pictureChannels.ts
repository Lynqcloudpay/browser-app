import { Router, Request } from 'express';
import { HttpError } from '../httpError';
import { route } from './helpers';
import {
  createPictureChannel,
  deletePictureChannel,
  generatePictureScheduleTimes,
  getPictureChannel,
  listPictureChannels,
  PICTURE_ACCOUNT_KEYS,
  PictureAccountKey,
  syncPictureChannelLaunchAgent,
  updatePictureChannel,
} from '../engine/pictureChannels';
import { getPictureAgent } from '../engine/pictureAutomation';
import {
  cancelPictureAccountOp,
  cancelPictureRun,
  deletePictureJob,
  getPictureAccountsOverview,
  getPictureRunStatus,
  listPictureJobs,
  listPictureRuns,
  publishExistingPicture,
  startPictureAccountCheck,
  startPictureAccountSwitch,
  startPictureRun,
} from '../engine/pictureRunner';

export const pictureChannelsRouter = Router();

function picChannelIdParam(req: Request): number {
  const text = String(req.params.id ?? '');
  if (!/^\d+$/.test(text)) throw new HttpError(400, 'Invalid picture channel id');
  const id = Number(text);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, 'Invalid picture channel id');
  return id;
}

function existingPicChannel(req: Request) {
  const id = picChannelIdParam(req);
  const ch = getPictureChannel(id);
  if (!ch) throw new HttpError(404, 'Picture channel not found');
  return ch;
}

function picChannelView(ch: ReturnType<typeof getPictureChannel> & {}) {
  return {
    ...ch,
    runStatus: getPictureRunStatus(ch.id),
    accounts: getPictureAccountsOverview(ch.id),
    browserOpen: getPictureAgent(ch.id).isBrowserOpen(),
  };
}

// ───────────────────────── Picture Channels CRUD ─────────────────────────

pictureChannelsRouter.get(
  '/picture-channels',
  route((_req, res) => {
    const channels = listPictureChannels().map(picChannelView);
    res.json({ channels });
  })
);

pictureChannelsRouter.post(
  '/picture-channels',
  route((req, res) => {
    const ch = createPictureChannel({
      name: req.body?.name,
      chatgpt_chat_url: req.body?.chatgpt_chat_url,
      chatgpt_chat_name: req.body?.chatgpt_chat_name,
      cta_footer: req.body?.cta_footer,
      aspect_ratio: req.body?.aspect_ratio,
    });
    res.status(201).json(picChannelView(ch));
  })
);

pictureChannelsRouter.get(
  '/picture-channels/:id',
  route((req, res) => {
    const ch = existingPicChannel(req);
    res.json(picChannelView(ch));
  })
);

pictureChannelsRouter.patch(
  '/picture-channels/:id',
  route(async (req, res) => {
    const id = picChannelIdParam(req);
    const updated = updatePictureChannel(id, req.body || {});
    if (req.body?.schedule_enabled !== undefined || req.body?.schedule_times !== undefined) {
      await syncPictureChannelLaunchAgent(id, updated.schedule_enabled, updated.schedule_times);
    }
    res.json(picChannelView(updated));
  })
);

pictureChannelsRouter.post(
  '/picture-channels/:id/schedule-preview',
  route((req, res) => {
    existingPicChannel(req);
    const mode = req.body?.mode === 'interval' ? 'interval' : 'random';
    const times = generatePictureScheduleTimes({
      mode,
      postsPerDay: Number(req.body?.postsPerDay ?? 1),
      intervalHours: req.body?.intervalHours !== undefined ? Number(req.body.intervalHours) : undefined,
      startTime: typeof req.body?.startTime === 'string' ? req.body.startTime : undefined,
    });
    res.json({ times });
  })
);

pictureChannelsRouter.delete(
  '/picture-channels/:id',
  route(async (req, res) => {
    const id = picChannelIdParam(req);
    await deletePictureChannel(id);
    res.json({ success: true });
  })
);

// ───────────────────────── Runs, Browser & Accounts ─────────────────────────

pictureChannelsRouter.post(
  '/picture-channels/:id/run',
  route((req, res) => {
    const { id } = existingPicChannel(req);
    const trigger = req.body?.trigger === 'schedule' ? 'schedule' : 'button';
    const noPost = Boolean(req.body?.noPost);
    const result = startPictureRun(trigger, id, { noPost });
    if (!result.started) throw new HttpError(409, result.reason || 'Could not start picture run');
    res.status(202).json({ started: true, ...getPictureRunStatus(id) });
  })
);

pictureChannelsRouter.post(
  '/picture-channels/:id/stop',
  route((req, res) => {
    const { id } = existingPicChannel(req);
    res.json(cancelPictureRun(id));
  })
);

pictureChannelsRouter.post(
  '/picture-channels/:id/open-browser',
  route(async (req, res) => {
    const { id } = existingPicChannel(req);
    const result = await getPictureAgent(id).openBrowser();
    res.json({ success: true, ...result });
  })
);

pictureChannelsRouter.post(
  '/picture-channels/:id/close-browser',
  route(async (req, res) => {
    const { id } = existingPicChannel(req);
    const agent = getPictureAgent(id);
    const wasOpen = agent.isBrowserOpen();
    await agent.shutdown();
    res.json({ success: true, wasOpen });
  })
);

pictureChannelsRouter.post(
  '/picture-channels/:id/detect-chatgpt-url',
  route(async (req, res) => {
    const { id } = existingPicChannel(req);
    res.json(await getPictureAgent(id).detectAndSetChatGptUrl());
  })
);

pictureChannelsRouter.post(
  '/picture-channels/:id/accounts/check',
  route((req, res) => {
    const { id } = existingPicChannel(req);
    const result = startPictureAccountCheck(id);
    if (!result.started) throw new HttpError(409, result.reason || 'Busy');
    res.status(202).json({ started: true, ...getPictureAccountsOverview(id) });
  })
);

pictureChannelsRouter.post(
  '/picture-channels/:id/accounts/:site/switch',
  route((req, res) => {
    const { id } = existingPicChannel(req);
    const site = String(req.params.site || '') as PictureAccountKey;
    if (!PICTURE_ACCOUNT_KEYS.includes(site)) throw new HttpError(400, 'Unknown platform');
    const result = startPictureAccountSwitch(site, id);
    if (!result.started) throw new HttpError(409, result.reason || 'Busy');
    res.status(202).json({ started: true, ...getPictureAccountsOverview(id) });
  })
);

pictureChannelsRouter.post(
  '/picture-channels/:id/accounts/cancel',
  route((req, res) => {
    const { id } = existingPicChannel(req);
    cancelPictureAccountOp(id);
    res.json({ success: true });
  })
);

pictureChannelsRouter.get(
  '/picture-channels/:id/runs',
  route((req, res) => {
    const { id } = existingPicChannel(req);
    const limit = req.query.limit ? Number(req.query.limit) : 30;
    res.json({ runs: listPictureRuns(id, limit) });
  })
);

// ───────────────────────── Pictures Gallery ─────────────────────────

pictureChannelsRouter.get(
  '/pictures',
  route((req, res) => {
    const chParam = req.query.channel ? Number(req.query.channel) : undefined;
    const channelId = chParam && Number.isFinite(chParam) ? chParam : undefined;
    res.json({ pictures: listPictureJobs(channelId) });
  })
);

pictureChannelsRouter.post(
  '/pictures/:id/publish',
  route(async (req, res) => {
    const id = String(req.params.id || '');
    const result = await publishExistingPicture(id);
    res.json(result);
  })
);

pictureChannelsRouter.delete(
  '/pictures/:id',
  route((req, res) => {
    const id = String(req.params.id || '');
    deletePictureJob(id);
    res.json({ success: true });
  })
);
