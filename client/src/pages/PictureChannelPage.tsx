import { useCallback, useEffect, useState } from 'react';
import { Globe, Pencil, Plus, Trash2 } from 'lucide-react';
import { api } from '../api';
import { Button } from '../components/Button';
import { useConfirm } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { Section } from '../components/Section';
import { StatusDot, type DotTone } from '../components/StatusDot';
import { Switch } from '../components/Switch';
import { useToast } from '../components/Toasts';
import { navigate } from '../hooks/useRoute';
import { useAppData } from '../state/appData';
import type { PictureAspectRatio, PictureChannelView, PictureJob, PictureRunRecord } from '../types';

const RATIOS: Array<{ value: PictureAspectRatio; label: string }> = [
  { value: '9:16', label: '9:16 Vertical (full-screen portrait)' },
  { value: '4:5', label: '4:5 Portrait (Instagram feed)' },
  { value: '3:4', label: '3:4 Portrait' },
  { value: '1:1', label: '1:1 Square' },
];

const STATIONS = [
  { key: 'login', label: 'Sign-in' },
  { key: 'chatgpt', label: 'Prompt' },
  { key: 'grok', label: 'Picture' },
  { key: 'post', label: 'Instagram' },
] as const;

export function PictureChannelPage({ id }: { id: number }) {
  const toast = useToast();
  const { refresh: refreshApp } = useAppData();
  const { confirm, dialog: confirmDialog } = useConfirm();

  const [channel, setChannel] = useState<PictureChannelView | null>(null);
  const [pictures, setPictures] = useState<PictureJob[]>([]);
  const [runs, setRuns] = useState<PictureRunRecord[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);

  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [chatUrlDraft, setChatUrlDraft] = useState('');
  const [ctaDraft, setCtaDraft] = useState('');
  const [ratioDraft, setRatioDraft] = useState<PictureAspectRatio>('9:16');
  const [timesDraft, setTimesDraft] = useState<string[]>(['10:00']);
  const [newTime, setNewTime] = useState('14:00');
  const [schedMode, setSchedMode] = useState<'random' | 'interval' | 'custom'>('random');
  const [postsPerDay, setPostsPerDay] = useState<number>(6);
  const [intervalHours, setIntervalHours] = useState<number>(2);
  const [intervalStart, setIntervalStart] = useState<string>('08:00');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [showRuns, setShowRuns] = useState(false);
  const [showPics, setShowPics] = useState(false);

  const load = useCallback(async (syncDrafts = false) => {
    try {
      const [ch, picRes, runRes] = await Promise.all([
        api.pictureChannel(id),
        api.pictures(id),
        api.pictureRuns(id, 20),
      ]);
      setChannel(ch);
      setPictures(picRes.pictures);
      setRuns(runRes.runs);
      setLoadError(null);
      setMissing(false);
      if (syncDrafts) {
        setNameDraft(ch.name);
        setChatUrlDraft(ch.chatgpt_chat_url);
        setCtaDraft(ch.cta_footer);
        setRatioDraft(ch.aspect_ratio);
        setTimesDraft(ch.schedule_times);
        if (ch.schedule_times.length > 0) setPostsPerDay(ch.schedule_times.length);
      }
    } catch (err: any) {
      if (err?.status === 404) setMissing(true);
      else setLoadError(err?.message || 'Could not load picture channel.');
    }
  }, [id]);

  useEffect(() => {
    void load(true);
  }, [load]);

  useEffect(() => {
    const running =
      channel?.runStatus.state === 'running' ||
      channel?.runStatus.state === 'waiting_login' ||
      channel?.accounts.op.state === 'working' ||
      channel?.accounts.op.state === 'waiting_login';
    const interval = setInterval(() => void load(false), running ? 2000 : 5000);
    return () => clearInterval(interval);
  }, [load, channel?.runStatus.state, channel?.accounts.op.state]);

  if (missing) {
    return (
      <EmptyState
        title="This picture channel doesn't exist."
        action={
          <a href="#/" className="rounded-[10px] border border-ink-soft bg-sheet px-4 py-2 text-[15px] font-semibold">
            Back to Studio
          </a>
        }
      />
    );
  }
  if (!channel) {
    return loadError ? (
      <p role="alert" className="text-[15px] text-apple-deep">{loadError}</p>
    ) : (
      <p className="text-ink-soft">Loading picture channel…</p>
    );
  }

  const run = channel.runStatus;
  const runBusy = run.state === 'running' || run.state === 'waiting_login';
  const op = channel.accounts.op;
  const accountBusy = op.state === 'working' || op.state === 'waiting_login';

  const savePatch = async (patch: Partial<PictureChannelView>, okMsg: string, actionKey: string) => {
    setBusyAction(actionKey);
    try {
      const updated = await api.patchPictureChannel(id, patch);
      setChannel(updated);
      toast.success(okMsg);
      refreshApp();
    } catch (err) {
      toast.failure(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleRun = async (noPost: boolean) => {
    setBusyAction(noPost ? 'make' : 'run');
    try {
      await api.startPictureRun(id, { noPost });
      await load(false);
    } catch (err) {
      toast.failure(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleStop = async () => {
    setBusyAction('stop');
    try {
      await api.stopPictureRun(id);
      toast.success('Stopping picture run.');
      await load(false);
    } catch (err) {
      toast.failure(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleBrowser = async () => {
    setBusyAction('browser');
    try {
      if (channel.browserOpen) await api.closePictureBrowser(id);
      else await api.openPictureBrowser(id);
      await load(false);
    } catch (err) {
      toast.failure(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleDetectChat = async () => {
    setBusyAction('detect');
    try {
      const res = await api.detectPictureChatGptUrl(id);
      if (res.found && res.url) {
        setChatUrlDraft(res.url);
        toast.success(res.message);
        await load(false);
      } else {
        toast.failure(new Error(res.message));
      }
    } catch (err) {
      toast.failure(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleCheckLogins = async () => {
    setBusyAction('checkLogins');
    try {
      await api.checkPictureAccounts(id);
      await load(false);
    } catch (err) {
      toast.failure(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSwitchAccount = async (site: string) => {
    setBusyAction(`switch:${site}`);
    try {
      await api.switchPictureAccount(id, site);
      await load(false);
    } catch (err) {
      toast.failure(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleDelete = async () => {
    const ok = await confirm({
      title: `Delete "${channel.name}"?`,
      body: 'This removes the Picture Channel, its schedule, and its separate browser profile.',
      confirmLabel: 'Delete channel',
      tone: 'destructive',
    });
    if (!ok) return;
    setBusyAction('delete');
    try {
      await api.deletePictureChannel(id);
      toast.success(`Deleted "${channel.name}".`);
      refreshApp();
      navigate('#/');
    } catch (err) {
      toast.failure(err);
      setBusyAction(null);
    }
  };

  const stageIdx =
    run.stage === 'finished' ? 4 : STATIONS.findIndex((s) => s.key === run.stage);

  return (
    <>
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <a href="#/" className="text-[14px] font-medium text-ink-soft hover:text-ink">
            ← Studio
          </a>
          <div className="mt-1 flex flex-wrap items-center gap-3">
            {editingName ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void savePatch({ name: nameDraft }, 'Channel renamed.', 'rename').then(() => setEditingName(false));
                }}
                className="flex items-center gap-2"
              >
                <input
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  className="rounded-[10px] border border-line bg-sheet px-3 py-1.5 text-[22px] font-bold"
                  autoFocus
                />
                <Button type="submit" size="sm" variant="primary" busy={busyAction === 'rename'}>
                  Save
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setEditingName(false)}>
                  Cancel
                </Button>
              </form>
            ) : (
              <>
                <h1 className="text-[28px] font-bold leading-tight">{channel.name}</h1>
                <span className="rounded-full bg-leaf-wash px-2.5 py-0.5 text-[12px] font-semibold text-ink">
                  Picture Channel
                </span>
                <Button size="sm" icon={<Pencil className="size-3.5" />} onClick={() => setEditingName(true)}>
                  Rename
                </Button>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-3">
          <span className="flex items-center gap-1.5 text-[14px] text-ink-soft">
            <StatusDot tone={channel.browserOpen ? 'in' : 'idle'} />
            {channel.browserOpen ? 'Browser open' : 'Browser closed'}
          </span>
          <Button
            icon={<Globe className="size-4" />}
            busy={busyAction === 'browser'}
            onClick={() => void handleToggleBrowser()}
          >
            {channel.browserOpen ? 'Close browser' : 'Open browser'}
          </Button>
        </div>
      </header>

      {/* Production line */}
      <div className="mt-8 rounded-[16px] border border-line bg-sheet p-6">
        <div className="flex items-center justify-between text-[14px]">
          <span className="font-semibold">Picture production line</span>
          <span className="text-ink-soft">{channel.aspect_ratio} · Grok Image → Instagram</span>
        </div>

        <div className="mt-6 grid grid-cols-4 gap-3">
          {STATIONS.map((s, idx) => {
            const done = run.state === 'done' || (stageIdx > idx && run.state !== 'idle');
            const active = runBusy && stageIdx === idx;
            const failed = run.state === 'error' && stageIdx === idx;
            const statusText = done ? 'Done' : active ? 'Working' : failed ? 'Failed' : '';
            return (
              <div key={s.key} className="flex flex-col items-center text-center">
                <div
                  className={`size-6 rounded-full border-2 ${
                    done
                      ? 'border-leaf bg-leaf-wash'
                      : active
                        ? 'border-apple bg-apple-wash'
                        : failed
                          ? 'border-apple-deep bg-apple-wash'
                          : 'border-line bg-paper'
                  }`}
                />
                <span className="mt-2 text-[14px] font-medium">{s.label}</span>
                {statusText && <span className="text-[12px] text-ink-soft">{statusText}</span>}
              </div>
            );
          })}
        </div>

        <div className="mt-6 flex flex-wrap items-center gap-3">
          {runBusy ? (
            <Button variant="destructive" busy={busyAction === 'stop'} onClick={() => void handleStop()}>
              Stop
            </Button>
          ) : (
            <>
              <Button
                variant="primary"
                busy={busyAction === 'run'}
                disabled={accountBusy}
                onClick={() => void handleRun(false)}
              >
                Make and post a picture
              </Button>
              <Button
                busy={busyAction === 'make'}
                disabled={accountBusy}
                onClick={() => void handleRun(true)}
              >
                Make one, don't post
              </Button>
            </>
          )}
          <span className="text-[14px] text-ink-soft">
            ChatGPT prompt → Grok picks 1 random image → Instagram
          </span>
        </div>

        {run.step && (
          <p
            className={`mt-4 rounded-[10px] px-3.5 py-2.5 text-[14px] ${
              run.state === 'error'
                ? 'bg-apple-wash text-apple-deep'
                : run.state === 'done'
                  ? 'bg-leaf-wash text-ink'
                  : 'bg-paper text-ink'
            }`}
          >
            {run.step}
          </p>
        )}
      </div>

      {/* Recent pictures */}
      <Section title="Recent pictures" description="Pictures generated for this channel. View all on the Pictures page.">
        <div className="rounded-[12px] border border-line bg-sheet p-4">
          <button
            type="button"
            onClick={() => setShowPics((v) => !v)}
            className="flex w-full items-center justify-between text-left text-[15px] font-semibold"
          >
            <span>
              {pictures.length} {pictures.length === 1 ? 'picture' : 'pictures'}
              {pictures[0] ? ` · Latest: ${pictures[0].title}` : ''}
            </span>
            <span className="text-ink-soft">{showPics ? '▲' : '▼'}</span>
          </button>
          {showPics && pictures.length > 0 && (
            <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
              {pictures.slice(0, 6).map((p) => (
                <a
                  key={p.id}
                  href={`#/pictures?channel=${id}`}
                  className="overflow-hidden rounded-[10px] border border-line bg-paper hover:border-ink-soft"
                >
                  <img src={p.image_url} alt={p.title} className="aspect-[3/4] w-full object-cover" />
                  <p className="truncate px-2.5 py-2 text-[13px] font-medium">{p.title}</p>
                </a>
              ))}
            </div>
          )}
          <div className="mt-3">
            <a href={`#/pictures?channel=${id}`} className="text-[14px] font-semibold underline underline-offset-4">
              All pictures from this channel
            </a>
          </div>
        </div>
      </Section>

      {/* Recent runs */}
      <Section title="Recent runs" description="Latest attempts for this Picture Channel.">
        <div className="rounded-[12px] border border-line bg-sheet p-4">
          <button
            type="button"
            onClick={() => setShowRuns((v) => !v)}
            className="flex w-full items-center justify-between text-left text-[15px] font-semibold"
          >
            <span>{runs.length} {runs.length === 1 ? 'run' : 'runs'}</span>
            <span className="text-ink-soft">{showRuns ? '▲' : '▼'}</span>
          </button>
          {showRuns && (
            <ul className="mt-3 divide-y divide-line text-[14px]">
              {runs.map((r) => (
                <li key={r.id} className="py-2.5">
                  <div className="flex items-center justify-between gap-2 font-medium">
                    <span>{r.state} ({r.stage})</span>
                    <span className="text-[12px] text-ink-soft">{new Date(r.started_at).toLocaleString()}</span>
                  </div>
                  {r.message && <p className="mt-0.5 text-ink-soft">{r.message}</p>}
                </li>
              ))}
            </ul>
          )}
        </div>
      </Section>

      {/* Logins */}
      <Section title="Logins" description="This Picture Channel has its own isolated browser for ChatGPT, Grok, and Instagram.">
        <div className="space-y-3 rounded-[12px] border border-line bg-sheet p-4">
          <div className="flex items-center justify-between">
            <span className="text-[14px] text-ink-soft">{op.step || 'Check or switch signed-in accounts.'}</span>
            <Button size="sm" busy={busyAction === 'checkLogins'} disabled={runBusy || accountBusy} onClick={() => void handleCheckLogins()}>
              Check logins
            </Button>
          </div>
          <div className="divide-y divide-line">
            {channel.accounts.sites.map((s) => {
              const tone: DotTone = s.state === 'in' ? 'in' : s.state === 'out' ? 'error' : 'idle';
              const label = s.state === 'in' ? 'Signed in' : s.state === 'out' ? 'Signed out' : 'Not checked';
              return (
                <div key={s.key} className="flex items-center justify-between py-2.5">
                  <div className="flex items-center gap-2.5">
                    <StatusDot tone={tone} />
                    <span className="font-medium">{s.name}</span>
                    <span className="text-[13px] text-ink-soft">{label}</span>
                  </div>
                  <Button
                    size="sm"
                    disabled={runBusy || accountBusy}
                    busy={busyAction === `switch:${s.key}`}
                    onClick={() => void handleSwitchAccount(s.key)}
                  >
                    Switch account
                  </Button>
                </div>
              );
            })}
          </div>
          <Switch
            checked={channel.keep_browser_open}
            onChange={(keep_browser_open) => void savePatch({ keep_browser_open }, 'Browser setting saved.', 'keepBrowser')}
          >
            Keep browser window open between runs
          </Switch>
        </div>
      </Section>

      {/* ChatGPT prompt chat */}
      <Section title="ChatGPT prompt chat" description="Paste the link to the ChatGPT conversation where 'next' generates a new AI model picture prompt & name.">
        <div className="space-y-3">
          <input
            type="url"
            value={chatUrlDraft}
            onChange={(e) => setChatUrlDraft(e.target.value)}
            placeholder="https://chatgpt.com/c/..."
            className="w-full rounded-[10px] border border-line bg-sheet px-3.5 py-2.5 text-[15px]"
          />
          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              busy={busyAction === 'chatUrl'}
              onClick={() => void savePatch({ chatgpt_chat_url: chatUrlDraft }, 'ChatGPT chat link saved.', 'chatUrl')}
            >
              Save link
            </Button>
            <Button busy={busyAction === 'detect'} onClick={() => void handleDetectChat()}>
              Auto-detect from sidebar
            </Button>
          </div>
        </div>
      </Section>

      {/* Aspect ratio & CTA footer */}
      <Section title="Picture format & CTA" description="Aspect ratio sent to Grok Imagine, plus an optional contact footer added to every Instagram caption.">
        <div className="space-y-4">
          <div>
            <label className="block text-[14px] font-semibold">Aspect ratio</label>
            <select
              value={ratioDraft}
              onChange={(e) => setRatioDraft(e.target.value as PictureAspectRatio)}
              className="mt-1.5 w-full rounded-[10px] border border-line bg-sheet px-3 py-2 text-[15px]"
            >
              {RATIOS.map((r) => (
                <option key={r.value} value={r.value}>
                  {r.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[14px] font-semibold">Fixed Instagram CTA footer (optional)</label>
            <textarea
              rows={3}
              value={ctaDraft}
              onChange={(e) => setCtaDraft(e.target.value)}
              placeholder="e.g. Like this model for your music video or brand campaign? DM us to book this AI talent."
              className="mt-1.5 w-full rounded-[10px] border border-line bg-sheet px-3.5 py-2.5 text-[15px]"
            />
          </div>
          <Button
            variant="primary"
            busy={busyAction === 'format'}
            onClick={() =>
              void savePatch({ aspect_ratio: ratioDraft, cta_footer: ctaDraft }, 'Format & CTA saved.', 'format')
            }
          >
            Save format & CTA
          </Button>
        </div>
      </Section>

      {/* Daily schedule */}
      <Section title="Daily schedule" description="Choose how many AI model pictures to generate and post per day — at random hours, every X hours, or custom times (this Mac only).">
        <div className="space-y-4 rounded-[12px] border border-line bg-sheet p-4">
          <Switch
            checked={channel.schedule_enabled}
            onChange={(schedule_enabled) =>
              void savePatch({ schedule_enabled, schedule_times: timesDraft }, 'Schedule updated.', 'schedToggle')
            }
          >
            Enable daily schedule
          </Switch>

          <div className="flex flex-wrap gap-2 border-t border-line pt-4">
            {(
              [
                { id: 'random', label: 'Random hours' },
                { id: 'interval', label: 'Every X hours' },
                { id: 'custom', label: 'Custom times' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSchedMode(tab.id)}
                className={`rounded-full px-3.5 py-1.5 text-[13px] font-semibold ${
                  schedMode === tab.id ? 'bg-ink text-white' : 'border border-line bg-paper text-ink hover:border-ink-soft'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {schedMode === 'random' && (
            <div className="flex flex-wrap items-end gap-3 rounded-[10px] bg-paper p-3">
              <div>
                <label className="block text-[13px] font-semibold">Posts per day (1–48)</label>
                <input
                  type="number"
                  min={1}
                  max={48}
                  value={postsPerDay}
                  onChange={(e) => setPostsPerDay(Math.max(1, Math.min(48, Number(e.target.value) || 1)))}
                  className="mt-1 w-28 rounded-[10px] border border-line bg-sheet px-3 py-1.5 text-[14px]"
                />
              </div>
              <Button
                size="sm"
                busy={busyAction === 'schedPreview'}
                onClick={async () => {
                  setBusyAction('schedPreview');
                  try {
                    const res = await api.previewPictureSchedule(id, { mode: 'random', postsPerDay });
                    setTimesDraft(res.times);
                  } catch (err) {
                    toast.failure(err);
                  } finally {
                    setBusyAction(null);
                  }
                }}
              >
                Generate / Shuffle random hours
              </Button>
            </div>
          )}

          {schedMode === 'interval' && (
            <div className="flex flex-wrap items-end gap-3 rounded-[10px] bg-paper p-3">
              <div>
                <label className="block text-[13px] font-semibold">Repeat</label>
                <select
                  value={intervalHours}
                  onChange={(e) => setIntervalHours(Number(e.target.value))}
                  className="mt-1 rounded-[10px] border border-line bg-sheet px-3 py-1.5 text-[14px]"
                >
                  <option value={1}>Every 1 hour (Hourly)</option>
                  <option value={2}>Every 2 hours</option>
                  <option value={3}>Every 3 hours</option>
                  <option value={4}>Every 4 hours</option>
                  <option value={6}>Every 6 hours</option>
                  <option value={8}>Every 8 hours</option>
                  <option value={12}>Every 12 hours</option>
                </select>
              </div>
              <div>
                <label className="block text-[13px] font-semibold">Start at</label>
                <input
                  type="time"
                  value={intervalStart}
                  onChange={(e) => setIntervalStart(e.target.value)}
                  className="mt-1 rounded-[10px] border border-line bg-sheet px-3 py-1.5 text-[14px]"
                />
              </div>
              <div>
                <label className="block text-[13px] font-semibold">Max posts/day</label>
                <input
                  type="number"
                  min={1}
                  max={24}
                  value={postsPerDay}
                  onChange={(e) => setPostsPerDay(Math.max(1, Math.min(24, Number(e.target.value) || 1)))}
                  className="mt-1 w-24 rounded-[10px] border border-line bg-sheet px-3 py-1.5 text-[14px]"
                />
              </div>
              <Button
                size="sm"
                busy={busyAction === 'schedPreview'}
                onClick={async () => {
                  setBusyAction('schedPreview');
                  try {
                    const res = await api.previewPictureSchedule(id, {
                      mode: 'interval',
                      postsPerDay,
                      intervalHours,
                      startTime: intervalStart,
                    });
                    setTimesDraft(res.times);
                  } catch (err) {
                    toast.failure(err);
                  } finally {
                    setBusyAction(null);
                  }
                }}
              >
                Apply interval
              </Button>
            </div>
          )}

          {schedMode === 'custom' && (
            <div className="flex flex-wrap items-center gap-2 rounded-[10px] bg-paper p-3">
              <input
                type="time"
                value={newTime}
                onChange={(e) => setNewTime(e.target.value)}
                className="rounded-[10px] border border-line bg-sheet px-3 py-1.5 text-[14px]"
              />
              <Button
                size="sm"
                icon={<Plus className="size-3.5" />}
                onClick={() => {
                  if (!timesDraft.includes(newTime)) {
                    setTimesDraft((prev) => [...prev, newTime].sort());
                  }
                }}
              >
                Add time
              </Button>
            </div>
          )}

          <div>
            <p className="mb-2 text-[13px] font-semibold text-ink-soft">
              Scheduled slots ({timesDraft.length} {timesDraft.length === 1 ? 'post' : 'posts'}/day) — click Save schedule to apply
            </p>
            <div className="flex flex-wrap gap-2">
              {timesDraft.map((t) => (
                <span key={t} className="inline-flex items-center gap-1.5 rounded-full border border-line bg-paper px-3 py-1 text-[13px] font-medium">
                  {t}
                  {timesDraft.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setTimesDraft((prev) => prev.filter((x) => x !== t))}
                      className="text-ink-soft hover:text-apple-deep"
                      aria-label={`Remove ${t}`}
                    >
                      ×
                    </button>
                  )}
                </span>
              ))}
            </div>
          </div>

          <Button
            size="sm"
            variant="primary"
            busy={busyAction === 'schedTimes'}
            onClick={() =>
              void savePatch({ schedule_times: timesDraft, schedule_enabled: channel.schedule_enabled }, 'Schedule saved.', 'schedTimes')
            }
          >
            Save schedule
          </Button>
        </div>
      </Section>

      {/* Danger zone */}
      <Section title="Delete picture channel" description="Permanently delete this Picture Channel and its browser data.">
        <Button
          variant="destructive"
          icon={<Trash2 className="size-4" />}
          busy={busyAction === 'delete'}
          disabled={runBusy || accountBusy}
          onClick={() => void handleDelete()}
        >
          Delete {channel.name}
        </Button>
      </Section>

      {confirmDialog}
    </>
  );
}
