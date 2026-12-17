# AGENTS.md — KindredStudio (read this first)

Instructions for any AI coding agent (Claude, Codex, etc.) working in this repo.

## What this app is
A Mac-local studio. Each **channel** (e.g. "Mr. Apple") makes one short video per run and posts it to **TikTok and
YouTube Shorts** by driving a **real browser** (Playwright Chromium): ChatGPT writes the prompt, Grok Imagine makes the
video from the channel's reference image, a keyword kids-safety check runs, then TikTok Studio and YouTube Studio post it.
React UI (Vite, `:5173`) + Express/SQLite API (`127.0.0.1:3000`). It needs **no** OpenAI/xAI/Buffer API keys.
User-facing docs: [README.md](README.md).

## Set it up
```bash
node scripts/setup.mjs     # installs deps + Chromium, creates .env, type-checks, tests, builds. Must end with SETUP OK
npm run dev                # http://localhost:5173
```
`npm run doctor` only reports problems. Needs macOS, Node 20+, git. One-line installer: `scripts/bootstrap.sh`.

## Verify any change
```bash
npm run check     # = type-check server + web page, all tests, vite build. Must pass before every commit
```
Tests (`tests/`) run each file in its own process against a throw-away storage folder (`tests/helpers/env.ts` sets
`KINDRED_STORAGE_DIR`, `DATABASE_PATH`, `KINDRED_NO_LAUNCHD`). **Import `./helpers/env` first in every test file.** Tests
never start a browser: do not add a test that calls a route that launches one (`/run`, `/open-browser`,
`/detect-chatgpt-url`, `/accounts/check`, `/accounts/*/switch`, a successful `/videos/:id/publish`, `POST /films`).

## Steps only the human can do — STOP and tell them
Never ask for, type or store the owner's passwords or tokens.
1. **Sign into ChatGPT, Grok, TikTok, YouTube** in the channel's browser window (channel page → Logins → Check logins).
2. **Link the ChatGPT chat**: channel page → ChatGPT prompt chat → Auto-detect from sidebar (or paste the URL).
3. **Switching an account** is the "Switch account" button on the channel page; the human signs in.
4. **Daily schedule** (channel page): turn on for **one computer only**, or videos double up.
5. **GitHub push access** (owner `Lynqcloudpay`): the human adds a collaborator or types a token at the terminal.

## Real-world side effects — never trigger without being asked
A run **posts a public video** to the owner's accounts and uses Grok credits. Do not click "Make and post a video",
`POST /api/channels/:id/run`, `POST /api/videos/:id/publish`, `npm run daily -- --force`, or `npm run youtube:test` unless
the user explicitly asked for a live run. Test selectors with a throw-away browser (see gotchas).

## Architecture
```
client/src/            React app. api.ts (typed client), types.ts, pages/, components/, hooks/. Hash routing.
server/index.ts        createApp() (no listen, used by tests) + startServer(). Local-only: Host and Origin checks.
server/routes/api.ts   channels, runs, run control, reference image. helpers.ts, library.ts (videos), system.ts (overview,
                       system check, storage).
server/engine/         channels.ts (CRUD + paths), agentRegistry.ts (one ChannelBrowserAgent per channel),
                       jevBrowserAutomation.ts (ALL browser steps), dailyRunner.ts (run state machine, republish, stop),
                       runs.ts (persistent run history), qaInspector.ts (safety scan), accounts.ts / accountStatus.ts,
                       dailySchedule.ts (launchd), clipboardLock.ts, grokSemaphore.ts, videoFile.ts, types.ts
server/db/             SQLite. Tables: channels, jobs (= videos), qa_inspections, runs. Old databases keep legacy tables
                       (settings, series, ...) untouched; never DROP them.
server/paths.ts        STORAGE_ROOT and friends. Always use these, never `__dirname/../storage`.
scripts/               setup.mjs, bootstrap.sh, dailyRun.ts (launchd entry), youtubeTest.ts
```
- `jobs.state`: `rendering` → `ready_to_publish` | `held_for_review` → `published` | `scheduled` (Post clicked, platform has
  not confirmed) | `failed` | `rejected`. `tiktok_status` / `youtube_status`: `published`, `submitted`, `failed`, `skipped`,
  `held_for_review`, `off`.
- A video row is inserted as soon as Grok's file exists, so a later failure or a Stop never loses it. `POST /videos/:id/publish`
  posts the existing file (no new Grok credits) and re-runs the safety check first when none is on record.
- Run status is in memory per channel (`getRunStatus`); every run is also a row in `runs`. On start the server closes out
  runs whose process died. A run owned by another live process (the scheduled job) blocks starting one from the app.
- **Unattended recovery** (`dailyRunner.makeVideoUnattended`, `retryStep`, `server/engine/popups.ts`): pop-ups (cookie
  banners, promos, "verify your phone", surveys) are closed automatically before clicks and during long waits; dialogs the
  run needs are never touched. ChatGPT is retried once; Grok once only if the prompt was not yet submitted (credits); a
  TikTok/YouTube upload once only when Post/Publish was never clicked (`success: false`). A run that fails before a video
  exists starts over once with a fresh browser after 1 minute; a platform whose upload failed is posted again once after
  2 minutes; an attempt stuck for 25 minutes is stopped (browser closed). Sign-in problems, usage limits and Stop are never
  retried. Failures show a macOS notification. Rules: `isRetryableError`, `platformsToRepost`.
- **Speed:** TikTok and YouTube upload at the same time in separate tabs (Playwright keeps background tabs live); Grok
  is opened and set to Video in its own tab while ChatGPT writes (`prepareGrok`). Every run stores seconds per station in
  `runs.timings` and logs `[timing]` lines — measure before changing waits.
- **Jev backup** (`server/engine/jevAssist.ts`, key `TYPESAFE_API_KEY` in `.env`): only when a scripted lookup finds
  nothing (ChatGPT message box, Grok Video toggle, TikTok Post, YouTube Next / visibility), the visible controls are sent to
  Jev; code clicks only if Jev says a matching control exists (Noul >= 0.7) and favours one (>= 0.6). Tests never call the
  API unless `KINDRED_TEST_LIVE_JEV=1`.
- **Safety check** is advisory by default: flags are recorded and the video still posts. A channel with
  `hold_flagged_videos` on holds flagged videos instead. A missing or broken video file always blocks.
- Stop = `ChannelBrowserAgent.requestCancel()`: closes the browser; the step in flight fails and is reported as stopped.
  If Post was already clicked the platform may still publish.

## Gotchas (each cost real debugging time)
- **Never open a second browser on `storage/channels/*/browser_profile`** while the app's window may be open: it wiped the saved
  logins once. Inspect sites with a throw-away `chromium.launch()` and cookies from `storage/channels/<id>/browser_cookies.json`.
- **Ports:** the backend reads `SERVER_PORT` (default 3000), not `PORT` (launchers set `PORT=5173` for Vite).
- **Grok** shows resolution and length as dropdown buttons (`aria-label="Video resolution"` / `"Video duration"`, items are
  `menuitemradio`). If Grok's server fails the run stops; there is no automatic retry (it may use credits).
- **ChatGPT's layout has no message containers** (no `<article>`, no `data-message-author-role`, no conversation-turn test ids — only `data-testid="chatgpt-writing-block"` cards and "Plain text" code blocks), and its **Stop button is labelled just `Stop`** (no test id). So "is ChatGPT still writing?" is `chatGptIsWriting` (all Stop labels), and the new reply is recognised as a prompt that was NOT on the page before "next" was sent (`isOldPrompt`) — never by comparing against the last reply, and never by turn counts. A prompt this channel already used is refused (`promptWasUsedBefore`). Regression test: `tests/chatgpt-wait.test.ts` (old reply on the page, new one streams in; run with and without a Stop button).
- **Two ChatGPT answer formats.** Mr. Apple's chat puts the prompt in a **"Plain text" code block**; Mr Watermelon's puts it in a **writing card** (`[data-testid="chatgpt-writing-block"]` → `<header>` with the story title, then the prompt body, ending with the settings line). The code-block reader runs first and is unchanged; the writing-card reader (`writingPrompt` / `writingTitle`) is used only when there is no NEW code-block prompt. A writing card is accepted early only once it ends with its settings line. Both formats are covered by `tests/chatgpt-wait.test.ts`.
- **Under `tsx`**, functions passed to `page.evaluate` get an injected `__name()` helper; `window.__name` is shimmed in
  `launchPersistent` and `extractCoverFrame`. Keep that when adding in-page code.
- **Sound (per channel, per platform)** — `server/engine/audioMix.ts` (Homebrew ffmpeg) runs before upload, in `prepareAudio`:
  Grok's sound (the raw file, as before) | "my song" (`storage/channels/<id>/song.*` replaces Grok's sound, looped/cut to the
  video, short fade) | TikTok library (`tiktok_sound` is a pasted sound link, short `vm.tiktok.com` links too, or a name; "A - B" is read as title + artist first, then as a whole title, because songs like "Papaoutai - Afro Soul" have a dash in the title; a link is opened in a spare tab to read `data-e2e="music-title"` / `"music-creator"`; a muted file is uploaded, then TikTok Studio → Sounds → search → "+" → Save; the
  editor re-renders and re-uploads, wait for "Uploaded") | YouTube Audio Library (a track the owner downloaded,
  `youtube_track.*`, mixed like "my song", plus an optional credit line in the description). If the sound cannot be set the
  platform is NOT posted (never silent or wrong audio). YouTube Studio's own "Add audio" editor was rejected: it asks
  "Verify it's you" and only works after the Short is public.
- **TikTok share link** = the Posts-list row whose caption starts like the title and is NOT "Failed to publish"
  (`tikTokVideoLink(page, title)` / `pickTikTokLink`). Failed posts stay at the top of the list, so "first video link"
  saved an old failed post's link once.
- **Repeated ideas:** before Grok, `repeatsEarlierIdea` rejects a title sharing a distinctive two-word phrase with ONE
  earlier title ("snoot dance"); phrases in 2+ titles are the channel's style. ChatGPT is asked again (max 2), then the
  run stops with nothing spent. Smart prompts must never present winning titles as examples: ChatGPT copied one.
- **TikTok "Failed to publish"** after Post (seen with a library sound): `clickTikTokRetry` presses TikTok's own Retry on that
  row (it re-sends the same post, so no duplicate), up to 3 times, re-checking `tikTokPostOutcome` after each. Never re-upload
  (a new upload added another row). Only after 3 failed retries is it reported as unconfirmed. TikTok's Retry is plain text in
  divs, **not a button** (a role lookup found nothing, so Retry was never pressed); once TikTok gives up, the row says
  "Re-upload your video and try publishing again" with no Retry, which also counts as failed. Test: `tests/tiktok-retry.test.ts`.
- **YouTube "Verify it's you"** is never clicked through: before Publish the upload fails with a clear message; after
  Publish it is reported as unconfirmed (never a failure, or the repost could post twice).
- **Smart features** (`server/engine/insights.ts`, channel page → Smart features; master switch + one switch each, all off by
  default, stored in `channels.smart_json`): only on "Refresh now" (never automatically after a post: the owner asked for manual refresh), `collectInsights` reads views
  from TikTok Studio → Posts and YouTube Studio → Shorts (`video_stats`), TikTok Studio → Inspiration topics, and a
  ChatGPT **temporary** chat research answer (`TRENDLIST`/`ENDLIST`; the page text loses the bullets, so lines are
  "Name: why"); Jev rates each trend kid-safe (>= 0.7) and a fit (>= 0.75) (`trends`). **The channel chat only ever receives "next"** (`CHANNEL_CHAT_MESSAGE`; owner: any other words change its prompts), so smart prompts and the repeated-idea retry no longer add text and no trend is sent; the trend code below is kept but unused by runs. (Old behaviour: smart prompts sent "next." plus ONE usable
  trend per run, chosen like a marketing manager (`pickTrendForRun`): untried trends are tested (every run until a
  winner exists, then 35%), otherwise Jev's manager Choice (with each trend's real average views) picks, and a winner
  (avg views >= max(20, 2x the channel median), `jobs.trend` + `video_stats`) may repeat, even back to back. A
  winner's title may be copied; `repeatsEarlierIdea` only guards non-winners; title check (`rateHook`) asks ChatGPT once more below 0.4; best times draws 30
  random days and keeps the best-viewed hours (`pickBestDay`); TikTok sounds and first comments rotate
  (`nextInRotation`). The TikTok first comment uses `[data-e2e="comment-icon"|"comment-input"|"comment-post"]`. YouTube
  made-for-kids videos have comments disabled, so there is no YouTube comment. `isPrivateAccount` on tiktok.com/explore
  shows a warning (a private account keeps views near zero). Parsers are pure and tested in `tests/insights.test.ts`. After research, each usable trend's real song and moves are looked up in the same temporary chat (TRENDDETAILS/ENDDETAILS, `parseTrendDetails`, stored in `trends.song`/`moves`); the run message carries the moves, song and the Grok duration (`trendFacts`). On TikTok the trend's song is added through the Sounds library, overriding Grok's sound and the rotation (never "my song"); if TikTok cannot add it, the video posts with Grok's own sound instead. YouTube cannot get the trend's song.
- **YouTube** goes through Studio's upload dialog: answers "made for kids" from the channel, always publishes Public, saves
  screenshots to `storage/frames/youtube_*.png`. YouTube sign-in is optional: after 4 minutes unsigned the run posts to TikTok only.
- **Pop-ups that are not dialogs:** Grok's "Shape your scene, start to finish … Try it now" promo is a plain floating `<div>` (no `role=dialog`) with an icon button labelled "Dismiss". `popups.ts` marks small boxes (≤ 600 chars) whose text is a known nag AND that have their own Dismiss/Close/Not now button, and closes them with that button — never "Try it now". Covered by `tests/popups.test.ts`.
- **Grok's Submit arrow is DISABLED while it processes the reference image** (a spinner on the thumbnail; Mr Watermelon's 2.3 MB PNG takes tens of seconds, Mr. Apple's 52 KB JPEG under a second), and a click/Enter on a disabled Submit is silently ignored. `submitGrokPrompt` waits until Submit is enabled, clicks once, then requires proof Grok took it (page moves to `/imagine/post/…`, a progress %, or the prompt box empties); it presses Enter once if the click is ignored, and throws with nothing submitted otherwise (so the step may be retried). Never mark a video "submitted" (`grokSubmitted`) before that proof. Test: `tests/grok-submit.test.ts`. Keep reference images small if runs feel slow.
- **File pickers:** TikTok's "Upload cover" opens a native Mac window unless a `filechooser` listener intercepts it. Keep them.
- **1-minute videos** (`channels.long_video`, channel page → "1-minute videos"; `server/engine/longVideo.ts`): the channel
  chat's "next" answer is only the idea. A ChatGPT **temporary** chat plans a fun, energetic, physically real toddler story
  (owner: "flat and stupid" stories and broken physics, e.g. a bowling ball throwing itself; so: one funny premise, rule of
  three, surprise twist; Mr. Marshmallow + 2 friends; energy from bodies, faces, camera and music, NOT objects; no throwing,
  catching, balls, sports, passing, vehicles; at most 2 big fixed props; no decorations from nowhere, no size/species changes;
  after "a zebra hiding under a striped box" melted into a box with legs: no hiding in/under objects, disguises or partial
  bodies, characters apart, steady wide camera, 3 beats of 5 s with one main action each; at most 3 different short lines
  per scene, no catchphrase, never the word "silly" — Grok spoke "silly gift/pig/day" over and over from prompt text) as a CAST IMAGE prompt, a PLACE IMAGE prompt and 4 scene prompts
  (`SCENES_BEGIN … SCENES_END`, `parsePlan` reads only the last complete block). Grok **Image mode** draws the cast (with the
  channel reference attached) and the place (`createImageViaGrok`, `/imagine/post/…`, `assets.grok.com/…/generated/…`).
  Every scene is made in Video mode with 4 pictures (`sceneImages`, `attachGrokImages`): @Image 1 First frame (scene 1:
  the cast picture; later: the previous scene's **last frame**, `lastFrame`), @Image 2 Mr. Marshmallow, @Image 3 cast,
  @Image 4 place, all Reference. Roles are set from the picture's menu (First frame / Intermediate frame / Last frame /
  Loop / Reference; Reference is Grok's default). The code prepends `sceneImageLegend` to each scene prompt so the numbers
  never drift. `concatClips` joins the clips. 4 videos + 2 pictures per video; attempt limit 60 min. Long messages to
  ChatGPT are pasted (clipboard), never typed (`keyboard.type` sent every line as its own message).
- **Story videos** (`channels.story_video`, channel page → "Story videos"; `server/engine/storyVideo.ts`,
  `generateStoryViaChatGPT`; exclusive with 1-minute videos, story wins): for general-audience channels. In the channel's
  own chat the app sends "next" (ChatGPT draws ONE picture, saved from the page; WebP is converted to JPEG), then
  "next prompt" (the owner's one exception to "only ever next", story mode only), which returns "Prompt 1 … Prompt 4"
  headings (`parseStoryPrompts` reads the newest block; title from a "Title:" line, else Prompt 1's heading name;
  hashtags from a #-line). Scene 1 is made in Grok with that picture attached; scenes 2–4 start from the previous
  scene's last frame; 4 × 15 s joined. The picture and title readers were written without a live ChatGPT page: if a
  run fails there, the page is saved as `storage/frames/story_state_*.html`.
- **Make a video, don't post** (channel card and channel page, works with every posting switch off; `POST /channels/:id/run` with `noPost: true`, optional `longVideo` override): makes and checks
  the video, posts nowhere, skips platform sign-ins; the video waits on the Videos page for "Post now".
- **Claude films** (`server/engine/claudeFilm.ts`, page #/films): runs the `claude` CLI headless in `~/lemo-opuscar`
  (`KINDRED_OPUSCAR_HOME`) with the owner's claude.ai login (never an API key: `claudeEnv` strips ANTHROPIC_*), hooks off
  (`disableAllHooks`), no MCP, user CLAUDE.md overridden by `FILM_SYSTEM_APPEND`. Opus may hit the Pro plan's rate limit;
  Sonnet is the default. The film's sound is kept as made (`format = 'claude_film'` skips prepareAudio). One film at a time;
  Stop kills the process group. Tests use `setSpawner` and never start claude.
- **Multi-channel:** each channel has its own browser context, reference image, ChatGPT chat, Grok settings, destinations and
  LaunchAgent (`com.kindredstudio.channel.<id>` → `scripts/dailyRun.ts --channel <id>`). Grok generations are throttled by
  `withGrokSlot`; macOS clipboard use is serialized by `withClipboard`.
- **Schedule:** a slot is done only when ITS video was made (`storage/channels/<id>/schedule_state.json`); a missed slot is
  caught up once; log in `~/Library/Logs/KindredStudio/channel_<id>.log`.
- **`/media`** serves only `storage/videos`, `frames`, `thumbnails`. Channel folders hold saved logins and must never be served.
- The browser window closes by itself after every platform confirmed the post; the next run restores cookies.

## Git rules (standing instruction from the owner)
- **After every change: commit and push to `main`** (repo `Lynqcloudpay/browser-app`) once `npm run check` passes.
- **Never commit private files:** `.env`, `storage/channels/`, `storage/*.db*`, `storage/logs/`, anything in `storage/` except
  `.gitkeep`. They are git-ignored; scan the diff for keys/tokens before committing.
- Write a clear message explaining *why*. End it with the attribution line your tool requires.

## Troubleshooting
See the table in README.md. `Port 3000 is already in use` means the app is already running; do not start a second copy.
