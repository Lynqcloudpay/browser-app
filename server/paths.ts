import fs from 'fs';
import path from 'path';

/** Absolute repo root (server/ lives directly under it). */
export const REPO_ROOT = path.resolve(__dirname, '..');

/** All mutable state (db, channels, videos, frames, thumbnails, logs). Overridable for tests. */
export const STORAGE_ROOT = process.env.KINDRED_STORAGE_DIR
  ? path.resolve(process.env.KINDRED_STORAGE_DIR)
  : path.join(REPO_ROOT, 'storage');

/** Seed configurations and assets for channels tracked in git. */
export const CHANNEL_SEEDS_DIR = path.join(REPO_ROOT, 'channel_seeds');

export const VIDEOS_DIR = path.join(STORAGE_ROOT, 'videos');
export const FRAMES_DIR = path.join(STORAGE_ROOT, 'frames');
export const THUMBNAILS_DIR = path.join(STORAGE_ROOT, 'thumbnails');
export const PICTURES_DIR = path.join(STORAGE_ROOT, 'pictures');
export const PICTURE_CHANNELS_DIR = path.join(STORAGE_ROOT, 'picture_channels');
export const LOGS_DIR = path.join(STORAGE_ROOT, 'logs');

/** Creates the storage folders the app writes into. Safe to call repeatedly. */
export function ensureStorageDirs(): void {
  for (const dir of [
    VIDEOS_DIR,
    FRAMES_DIR,
    THUMBNAILS_DIR,
    PICTURES_DIR,
    PICTURE_CHANNELS_DIR,
    LOGS_DIR,
    path.join(STORAGE_ROOT, 'channels'),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
