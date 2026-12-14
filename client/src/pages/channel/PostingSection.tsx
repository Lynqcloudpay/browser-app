import { useState } from 'react';
import { Section } from '../../components/Section';
import { Switch } from '../../components/Switch';
import { useToast } from '../../components/Toasts';
import type { ChannelView } from '../../types';
import type { PatchFn } from './ChannelHeader';

export function PostingSection({ channel, patch }: { channel: ChannelView; patch: PatchFn }) {
  const toast = useToast();
  const [saving, setSaving] = useState(false);

  const save = async (
    change: Partial<
      Pick<ChannelView, 'post_tiktok' | 'post_youtube' | 'post_instagram' | 'post_facebook' | 'youtube_made_for_kids' | 'keep_browser_open' | 'long_video' | 'story_video'>
    >,
  ) => {
    setSaving(true);
    try {
      await patch(change);
    } catch (err) {
      toast.failure(err);
    } finally {
      setSaving(false);
    }
  };

  const nothingOn = !channel.post_tiktok && !channel.post_youtube && !channel.post_instagram && !channel.post_facebook;

  return (
    <Section title="Where to post" description="Each finished video goes to the platforms turned on here, from the accounts signed in for this channel.">
      <Switch checked={channel.post_tiktok} disabled={saving} onChange={(v) => void save({ post_tiktok: v })}>
        <span className="block font-semibold">TikTok Studio</span>
        <span className="block text-[14px] text-ink-soft">Posts to the TikTok account signed in for this channel.</span>
      </Switch>
      <Switch checked={channel.post_youtube} disabled={saving} onChange={(v) => void save({ post_youtube: v })}>
        <span className="block font-semibold">YouTube Shorts</span>
        <span className="block text-[14px] text-ink-soft">Posts publicly to the YouTube channel signed in for this channel.</span>
      </Switch>
      <Switch checked={channel.post_instagram} disabled={saving} onChange={(v) => void save({ post_instagram: v })}>
        <span className="block font-semibold">Instagram Reels</span>
        <span className="block text-[14px] text-ink-soft">Shares as a Reel to the Instagram account signed in for this channel.</span>
      </Switch>
      <Switch checked={channel.post_facebook} disabled={saving} onChange={(v) => void save({ post_facebook: v })}>
        <span className="block font-semibold">Facebook Reels</span>
        <span className="block text-[14px] text-ink-soft">Publishes as a Reel to the Facebook account or Page signed in for this channel.</span>
      </Switch>
      {channel.post_youtube && (
        <div className="border-t border-line pt-4">
          <Switch checked={channel.youtube_made_for_kids} disabled={saving} onChange={(v) => void save({ youtube_made_for_kids: v })}>
            <span className="block font-semibold">YouTube made for kids</span>
            <span className="block text-[14px] text-ink-soft">Sets the required children's content flag on YouTube.</span>
          </Switch>
        </div>
      )}
      <div className="border-t border-line pt-4">
        <Switch checked={channel.long_video} disabled={saving} onChange={(v) => void save({ long_video: v })}>
          <span className="block font-semibold">1-minute videos</span>
          <span className="block text-[14px] text-ink-soft">
            ChatGPT splits each story into 4 scenes, Grok makes each 15-second scene from the reference image, and they are
            joined into one 60-second video. Uses 4 times the Grok credits and takes about 4 times as long.
          </span>
        </Switch>
      </div>
      <div className="border-t border-line pt-4">
        <Switch checked={channel.story_video} disabled={saving} onChange={(v) => void save({ story_video: v })}>
          <span className="block font-semibold">Story videos (ChatGPT picture + 4 scenes)</span>
          <span className="block text-[14px] text-ink-soft">
            ChatGPT's chat makes a picture after "next" and four 15-second scene prompts after "next prompt". Grok starts
            scene 1 from that picture and every later scene from the previous scene's last frame; the scenes are joined into
            one 60-second video. Uses 4 times the Grok credits. Turns off 1-minute videos.
          </span>
        </Switch>
      </div>
      <div className="border-t border-line pt-4">
        <Switch checked={channel.keep_browser_open} disabled={saving} onChange={(v) => void save({ keep_browser_open: v })}>
          <span className="block font-semibold">Keep the browser open between videos</span>
          <span className="block text-[14px] text-ink-soft">
            Faster: the next video skips opening the browser and checking logins. Posting tabs are closed after each post to save memory.
          </span>
        </Switch>
      </div>
      {nothingOn && <p className="text-[14px] font-medium text-honey-ink">Turn on at least one platform to make videos.</p>}
    </Section>
  );
}
