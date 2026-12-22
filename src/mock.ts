import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountInfo, MediaItem, Provider } from './provider.js';

export const fixtureRoot = path.resolve(process.cwd(), 'test/fixtures');

interface MockFile {
  id: string;
  name: string;
  fixture: string;
  kind: 'video' | 'audio' | 'image' | 'doc' | 'other';
}

const ROOT_FILES: MockFile[] = [
  { id: '1001', name: 'Demo Clip (1080p).mp4', fixture: 'sample.mp4', kind: 'video' },
  { id: '1002', name: 'Sample Audio.mp3', fixture: 'sample.mp3', kind: 'audio' },
  { id: '1003', name: 'Sample Poster.jpg', fixture: 'sample.jpg', kind: 'image' },
];

const MOVIE_FILES: MockFile[] = [
  { id: '1101', name: 'Big Demo (1995).mp4', fixture: 'sample.mp4', kind: 'video' },
  { id: '1102', name: 'Another Demo.mkv', fixture: 'sample.mp4', kind: 'video' },
  { id: '1103', name: 'Demo Trailer.mp4', fixture: 'sample.mp4', kind: 'video' },
];

const CLIP_FILES: MockFile[] = [
  { id: '1201', name: 'Short Clip.mp4', fixture: 'sample.mp4', kind: 'video' },
  { id: '1202', name: 'Poster.jpg', fixture: 'sample.jpg', kind: 'image' },
];

function fixturePath(file: MockFile): string | null {
  const full = path.join(fixtureRoot, file.fixture);
  return fs.existsSync(full) ? full : null;
}

function sizeOf(file: MockFile): number {
  const full = fixturePath(file);
  return full ? fs.statSync(full).size : 0;
}

function toItem(file: MockFile, dir: string): MediaItem {
  const thumbFixture = path.join(fixtureRoot, 'sample.jpg');
  const hasThumb = file.kind !== 'image' && fs.existsSync(thumbFixture);
  return {
    id: file.id,
    name: file.name,
    path: `${dir === '/' ? '' : dir}/${file.name}`,
    isDir: false,
    size: sizeOf(file),
    mtime: Math.floor(Date.now() / 1000) - 86400,
    kind: file.kind,
    thumb: hasThumb ? '/mock-file/sample.jpg' : undefined,
  };
}

function folder(id: string, name: string): MediaItem {
  return {
    id,
    name,
    path: `/${name}`,
    isDir: true,
    size: 0,
    mtime: Math.floor(Date.now() / 1000) - 3600,
    kind: 'folder',
  };
}

const FOLDERS = [folder('2001', 'Movies'), folder('2002', 'Clips')];
const ALL_FILES = [...ROOT_FILES, ...MOVIE_FILES, ...CLIP_FILES];

/** Local demo library so the UI and range streaming can be tested without TeraBox. */
export class MockProvider implements Provider {
  readonly name = 'mock';
  private readonly hashes = new Map<string, string>();

  async list(dir: string): Promise<MediaItem[]> {
    switch (dir) {
      case '/':
        return [...FOLDERS, ...ROOT_FILES.map((f) => toItem(f, '/'))];
      case '/Movies':
        return MOVIE_FILES.map((f) => toItem(f, '/Movies'));
      case '/Clips':
        return CLIP_FILES.map((f) => toItem(f, '/Clips'));
      default:
        return [];
    }
  }

  async search(term: string): Promise<MediaItem[]> {
    const q = term.toLowerCase();
    return ALL_FILES.filter((f) => f.name.toLowerCase().includes(q)).map((f) => toItem(f, '/'));
  }

  async dlink(fsid: string): Promise<string> {
    const file = ALL_FILES.find((f) => f.id === fsid);
    if (!file) throw new Error('Not found');
    return `/mock-file/${file.fixture}`;
  }

  forgetDlink(): void {
    /* nothing to expire */
  }

  async hls(): Promise<string> {
    throw new Error('Transcoding is not available in mock mode');
  }

  async account(): Promise<AccountInfo | null> {
    return { loggedIn: true, used: 42 * 1024 ** 3, total: 1024 * 1024 ** 3, vip: false };
  }

  localFile(fsid: string): string | null {
    const file = ALL_FILES.find((f) => f.id === fsid);
    if (!file) return null;
    return fixturePath(file);
  }

  kindOf(fsid: string): MediaItem['kind'] | undefined {
    return ALL_FILES.find((f) => f.id === fsid)?.kind;
  }

  contentHash(fsid: string): string | undefined {
    const file = ALL_FILES.find((f) => f.id === fsid);
    const full = file && fixturePath(file);
    if (!full) return undefined;
    let hash = this.hashes.get(full);
    if (!hash) {
      hash = crypto.createHash('md5').update(fs.readFileSync(full)).digest('hex');
      this.hashes.set(full, hash);
    }
    return hash;
  }
}
