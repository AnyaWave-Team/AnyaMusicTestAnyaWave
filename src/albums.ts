import { config } from './config';
import type { Track } from './node';

/**
 * Whole albums for the web player. AnyaWave opens an album when it gets its link, but its search only knows songs, so
 * albums are looked up here in the public catalogues of Apple Music (iTunes Search API) and Deezer; neither needs a
 * key. An album is known by a short id ("am-th-123", "dz-456") that says where it is, so ids survive a restart.
 */

export interface Album {
  id: string;
  title: string;
  artist: string;
  art: string | null;
  songs: number;
  year: string;
  single: boolean;
}

const HOUR = 3_600_000;
const cc = config.webCountry;

// ------------------------------------------------------------------ fetching, with a small memory
const cache = new Map<string, { until: number; value: Promise<unknown> }>();

export function getJson<T>(url: string, keepMs: number): Promise<T>;
export function getJson<T, R>(url: string, keepMs: number, pick: (data: T) => R): Promise<R>;
export function getJson<T, R>(url: string, keepMs: number, pick?: (data: T) => R): Promise<R> {
  const old = cache.get(url);
  if (old && old.until > Date.now()) return old.value as Promise<R>;
  cache.delete(url);
  if (cache.size > 1500) cache.delete(cache.keys().next().value!);
  const value = (async () => {
    const res = await fetch(url, { signal: AbortSignal.timeout(8_000), headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as T & { error?: { message?: string } };
    if (data.error) throw new Error(data.error.message ?? 'error'); // Deezer answers errors with 200
    return pick ? pick(data) : (data as unknown as R);
  })();
  cache.set(url, { until: Date.now() + keepMs, value });
  value.catch(() => cache.delete(url));
  return value;
}

// ------------------------------------------------------------------ the two catalogues
interface ItunesAlbum { wrapperType?: string; collectionId?: number; collectionName?: string; artistName?: string; artworkUrl100?: string; trackCount?: number; releaseDate?: string }
export interface DeezerAlbum { id: number; title: string; cover_big?: string; nb_tracks?: number; record_type?: string; release_date?: string; artist?: { name?: string } }

const SUFFIX = / - (Single|EP)$/i;
export const bigger = (url?: string): string | null => url?.replace(/\/\d+x\d+bb\./, '/400x400bb.') ?? null;

export const fromItunes = (a: ItunesAlbum): Album => ({
  id: `am-${cc}-${a.collectionId}`,
  title: (a.collectionName ?? '').replace(SUFFIX, ''),
  artist: a.artistName ?? '',
  art: bigger(a.artworkUrl100),
  songs: a.trackCount ?? 0,
  year: a.releaseDate?.slice(0, 4) ?? '',
  single: / - Single$/i.test(a.collectionName ?? '') || a.trackCount === 1,
});

export const fromDeezer = (a: DeezerAlbum): Album => ({
  id: `dz-${a.id}`,
  title: a.title,
  artist: a.artist?.name ?? '',
  art: a.cover_big ?? null,
  songs: a.nb_tracks ?? 0,
  year: a.release_date?.slice(0, 4) ?? '',
  single: a.record_type === 'single' || a.nb_tracks === 1,
});

export const plain = (s: string): string => s.toLowerCase().normalize('NFKC').replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, '');

/** albums that match the words; one catalogue being down or busy only makes the list shorter */
export async function searchAlbums(words: string): Promise<Album[]> {
  const q = encodeURIComponent(words.slice(0, 150));
  const [apple, deezer] = await Promise.allSettled([
    getJson<{ results?: ItunesAlbum[] }>(`https://itunes.apple.com/search?term=${q}&entity=album&country=${cc}&limit=20`, HOUR),
    getJson<{ data?: DeezerAlbum[] }>(`https://api.deezer.com/search/album?q=${q}&limit=20`, HOUR),
  ]);
  if (apple.status === 'rejected' && deezer.status === 'rejected') throw new Error('ค้นหาอัลบั้มไม่ได้ตอนนี้ ลองใหม่อีกครั้ง');
  const found = [
    ...(apple.status === 'fulfilled' ? (apple.value.results ?? []).filter((a) => a.collectionId).map(fromItunes) : []),
    ...(deezer.status === 'fulfilled' ? (deezer.value.data ?? []).map(fromDeezer) : []),
  ];
  const seen = new Set<string>();
  const once = found.filter((a) => {
    const key = `${plain(a.title)}|${plain(a.artist)}`;
    return !seen.has(key) && !!seen.add(key);
  });
  return [...once.filter((a) => !a.single), ...once.filter((a) => a.single)].slice(0, 24);
}

// ------------------------------------------------------------------ opening one
/** the link AnyaWave opens; undefined = not an album id */
export function albumLink(id: string): string | undefined {
  const m = /^(?:am-([a-z]{2})|dz)-(\d{1,20})$/.exec(id);
  if (!m) return undefined;
  return m[1] ? `https://music.apple.com/${m[1]}/album/x/${m[2]}` : `https://www.deezer.com/album/${m[2]}`;
}

/** the album a song is on: known by its own service, or searched for by title and artist */
export async function albumOf(t: Track): Promise<string | null> {
  const { info } = t;
  const apple = /^https:\/\/music\.apple\.com\/([a-z]{2})\/album\/(?:[^/?]+\/)?(\d+)/.exec(info.uri ?? '');
  if (apple) return `am-${apple[1]}-${apple[2]}`;
  if (info.sourceName === 'deezer' && /^\d+$/.test(info.identifier)) {
    const v = await getJson<{ album?: { id?: number } }>(`https://api.deezer.com/track/${info.identifier}`, HOUR);
    if (v.album?.id) return `dz-${v.album.id}`;
  }
  // uploads are often called "Artist - Song (Official MV)"
  const title = info.title.replace(/\(.*?\)|\[.*?\]/g, ' ').replace(/\s+/g, ' ').trim();
  const parts = title.split(/\s[-–|]\s/);
  const song = plain(parts.length > 1 ? parts.slice(1).join(' ') : title);
  const artist = plain(parts.length > 1 ? parts[0]! : info.author.replace(/ - Topic$|VEVO$/i, ''));
  const words = parts.length > 1 ? parts.join(' ') : `${title} ${info.author.replace(/ - Topic$|VEVO$/i, '')}`;
  const v = await getJson<{ results?: (ItunesAlbum & { trackName?: string })[] }>(
    `https://itunes.apple.com/search?term=${encodeURIComponent(words.slice(0, 150))}&entity=song&country=${cc}&limit=15`, HOUR);
  const same = (a: string, b: string): boolean => !!a && !!b && (a.includes(b) || b.includes(a));
  const fits = (v.results ?? []).filter((r) => r.collectionId && same(plain(r.trackName ?? ''), song)
    && (same(plain(r.artistName ?? ''), artist) || same(plain(r.artistName ?? ''), plain(info.author))));
  const best = fits.find((r) => (r.trackCount ?? 0) > 1) ?? fits[0];
  return best ? `am-${cc}-${best.collectionId}` : null;
}
