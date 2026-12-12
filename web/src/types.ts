/** GET /api/auth. */
export interface AuthStatus {
  /** APP_PASSWORD is set. */
  required: boolean;
  /** This browser is signed in (always true when not required). */
  ok: boolean;
  /** After the right password: which second step this browser is on ('enroll' = no authenticator set up yet). */
  pending?: 'enroll' | 'totp' | null;
}

/** GET /api/auth/enroll: the authenticator secret to add, shown only until a code confirms it. */
export interface TotpEnrollment {
  /** Base32 secret. */
  secret: string;
  /** The secret in groups of four, for reading. */
  grouped: string;
  otpauthUrl: string;
  /** QR code of otpauthUrl as an SVG data URL. */
  qr: string;
}

export interface SyncState {
  running: boolean;
  stage: string;
  progress: number | null;
  error: string | null;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface Portal {
  id: number;
  name: string;
  url: string;
  mac: string;
  serial: string | null;
  device_id: string | null;
  device_id2: string | null;
  signature: string | null;
  login: string | null;
  timezone: string | null;
  api_url: string | null;
  stb_model: string | null;
  detected_model: string | null;
  expiry: string | null;
  last_sync_at: number | null;
  last_epg_at: number | null;
  has_password: boolean;
  sync: SyncState;
}

export interface Category {
  id: string;
  title: string;
  hidden: number;
  censored: number;
  count: number | null;
}

export interface Channel {
  id: string;
  number: number | null;
  name: string;
  logo: string | null;
  genre_id: string | null;
  archive: number;
  archive_hours: number | null;
  now_title: string | null;
  now_start: number | null;
  now_stop: number | null;
}

export interface Program {
  channel_id?: string;
  start: number;
  stop: number;
  title: string | null;
  descr: string | null;
  program_id: string | null;
}

export type VodKind = 'vod' | 'series';

export interface VodItem {
  id: string;
  category_id?: string;
  name: string;
  o_name?: string | null;
  year?: string | null;
  rating?: string | null;
  poster: string | null;
  duration?: string | null;
  genres?: string | null;
  extra?: string | null;
  description?: string | null;
  director?: string | null;
  actors?: string | null;
}

export interface Episode {
  num: number;
  name: string;
  cmd: string;
  /** Set on portals that list files per episode (play by id when cmd is empty). */
  id?: string;
}

export interface Season {
  id: string;
  name: string;
  episodes: Episode[];
}

export interface PlayResult {
  sessionId: string;
  url: string;
  type: 'hls' | 'file' | 'ts';
  offset: number;
  seek: number;
}

export type PlayRequest =
  | { kind: 'live'; id: string }
  | { kind: 'catchup'; channelId: string; programId: string }
  | { kind: 'vod'; id: string; start?: number }
  | {
      kind: 'episode';
      seriesKind: VodKind;
      seriesId: string;
      cmd?: string;
      episode: number;
      seasonId?: string;
      episodeId?: string;
      start?: number;
    };

export interface HistoryEntry {
  kind: string;
  id: string;
  name: string | null;
  poster: string | null;
  data: string | null;
  position: number;
  duration: number;
  watched_at: number;
}

export interface Favorite {
  kind: string;
  id: string;
  name: string | null;
  poster: string | null;
  data: string | null;
}

/** A movie/episode saved on the server (see server/src/downloads.ts). */
export interface Download {
  id: string;
  portalId: number;
  /** 'recording': live TV recorded between startAt and endAt. */
  kind: 'vod' | 'episode' | 'recording';
  itemId: string;
  title: string;
  subtitle: string | null;
  poster: string | null;
  /** History data (episode details), stored as sent. */
  data: unknown;
  request: PlayRequest;
  /** 'scheduled': a recording waiting for its start time. 'downloading' is also "recording now". */
  status: 'queued' | 'scheduled' | 'downloading' | 'ready' | 'failed';
  /** 0–1 while downloading, when the length is known. */
  progress: number | null;
  bytes: number | null;
  /** Bytes per second while downloading (null otherwise). */
  speed?: number | null;
  /** Queued, but outside the download hours. */
  waiting?: boolean;
  duration: number | null;
  error: string | null;
  createdAt: number;
  /** Recordings: when recording starts and stops (unix seconds). */
  startAt?: number | null;
  endAt?: number | null;
}

/** Hours (server time) when queued downloads may start; start > end wraps past midnight. */
export interface DownloadWindow {
  start: number;
  end: number;
}

/** A show whose new episodes download automatically. */
export interface Follow {
  portalId: number;
  kind: 'series' | 'vod';
  seriesId: string;
  title: string;
  poster: string | null;
  episodes: number;
  createdAt: number;
  checkedAt: number | null;
  error: string | null;
}
