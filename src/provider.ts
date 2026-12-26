export type Kind = 'folder' | 'video' | 'audio' | 'image' | 'doc' | 'other';

export interface MediaItem {
  /** TeraBox fs_id (string for cache keys / URLs). */
  id: string;
  name: string;
  /** Full remote path, e.g. /Movies/Heat (1995).mkv */
  path: string;
  isDir: boolean;
  size: number;
  mtime: number;
  kind: Kind;
  /** Remote thumbnail URL (not signed). */
  thumb?: string;
  /** Whole-file MD5 when the provider exposes it (used for content dedupe). */
  md5?: string;
}

export interface AccountInfo {
  loggedIn: boolean;
  used?: number;
  total?: number;
  vip?: boolean;
}

export interface UploadResult {
  id?: string;
  path: string;
  size: number;
}

/** Random-access byte source so big staged files never need a full local copy. */
export interface UploadSource {
  size: number;
  /** Read [start, start + length); may return fewer bytes only at EOF. */
  read(start: number, length: number): Promise<Buffer>;
}

export interface Provider {
  readonly name: string;
  list(dir: string): Promise<MediaItem[]>;
  search(term: string): Promise<MediaItem[]>;
  /** Resolve a short-lived direct download URL for an fs_id. */
  dlink(fsid: string): Promise<string>;
  /** Drop a cached download URL after the CDN rejects it. */
  forgetDlink(fsid: string): void;
  /** Resolve (and cache) a download URL ahead of time. Best effort. */
  prefetchDlink?(fsid: string): Promise<void>;
  /** Drop cached folder listings after an out-of-band change (optional). */
  invalidate?(dir?: string): void;
  /** Whether an fs_id is known to belong to the exposed library (optional). */
  isKnown?(fsid: string): boolean;
  /** File kind for an fs_id if the provider has seen it (used to gate auto-cache). */
  kindOf?(fsid: string): Kind | undefined;
  /** Whole-file MD5 for an fs_id if known (used to dedupe identical content). */
  contentHash?(fsid: string): string | undefined;
  /** Fetch an HLS playlist for on-the-fly transcoding. */
  hls(path: string, quality: string): Promise<string>;
  account(): Promise<AccountInfo | null>;
  /** Upload a local temp file into a remote folder. */
  upload?(filePath: string, fileName: string, remoteDir: string): Promise<UploadResult>;
  /** Upload from a random-access source (e.g. a staged S3/B2 object). */
  uploadFromSource?(source: UploadSource, fileName: string, remoteDir: string): Promise<UploadResult>;
  /** Mock mode only: a local file that can be served with Range support. */
  localFile?(fsid: string): string | null;
}
