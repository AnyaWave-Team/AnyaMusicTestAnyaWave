import { bigger, fromDeezer, fromItunes, getJson, plain, type Album, type DeezerAlbum } from './albums';
import { config } from './config';
import type { Played } from './history';

/**
 * What the web player recommends: the charts of the country, charts of every genre, mixes of an artist and of those
 * who are like him. The start page is a feed without an end: first the charts, then one artist after another.
 * Everything comes from public lists of Apple Music / iTunes and Deezer (no key). A list that cannot be read is
 * simply left out.
 */

/** a song of a catalogue. Its id says where it is ("as-th-1" Apple Music, "ds-1" Deezer); AnyaWave opens it when it is played */
export interface Song {
  id: string;
  title: string;
  author: string;
  length: number; // 0 = the list does not say
  live: false;
  source: string;
  art: string | null;
  album: string | null;
  link: string;
}

export interface Block {
  type: 'songs' | 'albums';
  title: string;
  /** the whole list: #/mix/<mix> */
  mix?: string;
  songs?: Song[];
  albums?: Album[];
}

const HOUR = 3_600_000;
const cc = config.webCountry;
const thai = cc === 'th';

// ------------------------------------------------------------------ reading the lists
interface Label { label: string }
interface RssEntry { 'im:name': Label; 'im:artist': Label; 'im:image': Label[]; 'im:releaseDate'?: Label; id: { label: string; attributes: { 'im:id': string } } }
interface Rss { feed?: { entry?: RssEntry | RssEntry[] } }
interface AppleFeed { feed?: { results?: { id: string; name: string; artistName: string; artworkUrl100?: string; releaseDate?: string; url?: string }[] } }
interface DeezerTrack { id: number; title: string; duration: number; readable?: boolean; artist: { name: string }; album?: { id: number; cover_big?: string }; link: string }
interface DeezerArtist { id: number; name: string; nb_fan?: number }

const albumIn = (link: string | undefined): string | null => {
  const m = /\/album\/(?:[^/?]+\/)?(\d+)/.exec(link ?? '');
  return m ? `am-${cc}-${m[1]}` : null;
};
const appleSong = (id: string, title: string, author: string, art: string | undefined, link: string | undefined): Song => ({
  id: `as-${cc}-${id}`, title, author, length: 0, live: false, source: 'Apple Music', art: bigger(art), album: albumIn(link), link: `https://music.apple.com/${cc}/song/x/${id}`,
});
const deezerSong = (t: DeezerTrack): Song => ({
  id: `ds-${t.id}`, title: t.title, author: t.artist.name, length: t.duration * 1000, live: false, source: 'Deezer',
  art: t.album?.cover_big ?? null, album: t.album ? `dz-${t.album.id}` : null, link: `https://www.deezer.com/track/${t.id}`,
});

const entries = (r: Rss): RssEntry[] => (r.feed?.entry ? [r.feed.entry].flat() : []);
const rssSongs = (genre: string): Promise<Song[]> => getJson<Rss, Song[]>(
  `https://itunes.apple.com/${cc}/rss/topsongs/limit=100/genre=${genre}/json`, 6 * HOUR,
  (r) => entries(r).map((e) => appleSong(e.id.attributes['im:id'], e['im:name'].label, e['im:artist'].label, e['im:image'].at(-1)?.label, e.id.label)));
const rssAlbums = (genre: string): Promise<Album[]> => getJson<Rss, Album[]>(
  `https://itunes.apple.com/${cc}/rss/topalbums/limit=30/genre=${genre}/json`, 6 * HOUR,
  (r) => entries(r).map((e) => fromItunes({
    collectionId: Number(e.id.attributes['im:id']), collectionName: e['im:name'].label, artistName: e['im:artist'].label,
    artworkUrl100: e['im:image'].at(-1)?.label, releaseDate: e['im:releaseDate']?.label,
  })));
const topSongs = (): Promise<Song[]> => getJson<AppleFeed, Song[]>(
  `https://rss.marketingtools.apple.com/api/v2/${cc}/music/most-played/100/songs.json`, 3 * HOUR,
  (r) => (r.feed?.results ?? []).map((x) => appleSong(x.id, x.name, x.artistName, x.artworkUrl100, x.url)));
const topAlbums = (): Promise<Album[]> => getJson<AppleFeed, Album[]>(
  `https://rss.marketingtools.apple.com/api/v2/${cc}/music/most-played/50/albums.json`, 3 * HOUR,
  (r) => (r.feed?.results ?? []).filter((a) => /^\d+$/.test(a.id)).map((a) => fromItunes({
    collectionId: Number(a.id), collectionName: a.name, artistName: a.artistName, artworkUrl100: a.artworkUrl100, releaseDate: a.releaseDate,
  })));
const deezerTracks = (path: string, keep = 6 * HOUR): Promise<Song[]> => getJson<{ data?: DeezerTrack[] }, Song[]>(
  `https://api.deezer.com/${path}`, keep, (r) => (r.data ?? []).filter((t) => t.readable !== false).map(deezerSong));

// ------------------------------------------------------------------ genres
interface Genre { id: string; title: string; load: () => Promise<Song[]> }
const country = new Intl.DisplayNames(['th'], { type: 'region' }).of(cc.toUpperCase()) ?? cc.toUpperCase();
const rss = (id: string, title: string, genre: string): Genre => ({ id, title, load: () => rssSongs(genre) });

const GENRES: Genre[] = [
  { id: 'top', title: `เพลงฮิตใน${country}`, load: topSongs },
  ...(thai ? [rss('tpop', 'T-Pop', '50000163')] : []),
  { id: 'world', title: 'ฮิตทั่วโลก', load: () => deezerTracks('chart/0/tracks?limit=100') },
  rss('rock', 'ร็อก', '21'),
  rss('hiphop', 'ฮิปฮอป แร็ป', '18'),
  rss('kpop', 'K-Pop', '51'),
  rss('rnb', 'R&B และโซล', '15'),
  ...(thai ? [rss('country', 'ลูกทุ่ง คันทรี', '6'), rss('thaipop', 'ไทยป๊อป', '1260')] : [rss('country', 'คันทรี', '6')]),
  { id: 'pop', title: 'ป๊อปสากล', load: () => deezerTracks('chart/132/tracks?limit=100') },
  rss('alternative', 'อินดี้', '20'),
  rss('jpop', 'J-Pop', '27'),
  rss('anime', 'เพลงอนิเมะ', '29'),
  rss('electronic', 'อิเล็กทรอนิกส์', '7'),
  rss('dance', 'แดนซ์', '17'),
  { id: 'rap', title: 'แร็ปสากล', load: () => deezerTracks('chart/116/tracks?limit=100') },
  rss('soundtrack', 'เพลงประกอบ หนังและซีรีส์', '16'),
  rss('easy', 'ฟังสบาย', '25'),
  rss('jazz', 'แจ๊ส', '11'),
  rss('reggae', 'เร็กเก้', '24'),
  rss('acoustic', 'นักร้อง นักแต่งเพลง', '10'),
  rss('workout', 'ออกกำลังกาย', '50'),
  rss('instrumental', 'ดนตรีบรรเลง', '53'),
  rss('blues', 'บลูส์', '2'),
  rss('classical', 'คลาสสิก', '5'),
];

// ------------------------------------------------------------------ helpers
const today = (): number => Math.floor(Date.now() / 86_400_000);

/** the same order all day, another one tomorrow */
function mixed<T>(list: T[], salt: string): T[] {
  let x = today() * 2654435761;
  for (const c of salt) x = Math.imul(x ^ c.charCodeAt(0), 16777619);
  const next = (): number => {
    x = Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9;
    return ((x ^ (x >>> 13)) >>> 0) / 2 ** 32;
  };
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

const songKey = (s: { title: string; author: string }): string => `${plain(s.title)}|${plain(s.author)}`;
function unique(list: Song[]): Song[] {
  const seen = new Set<string>();
  return list.filter((s) => !seen.has(songKey(s)) && !!seen.add(songKey(s)));
}
const orNone = async <T>(p: Promise<T[]>): Promise<T[]> => p.catch(() => []);

/** charts by genre keep the hits in front, but not the same two dozen every day */
async function genreSongs(g: Genre): Promise<Song[]> {
  const all = unique(await g.load());
  return g.id === 'top' ? all : [...mixed(all.slice(0, 40), g.id), ...mixed(all.slice(40), g.id)];
}

// ------------------------------------------------------------------ artists
/** "A & B, C (feat. D)" -> "A" */
const firstArtist = (names: string): string => names.split(/\s*(?:,|&|\/|;| x | feat\.? | ft\.? )\s*/i)[0]!.replace(/ - Topic$|VEVO$/i, '').trim();

/** the artist of exactly this name with the most listeners */
async function findArtist(name: string): Promise<DeezerArtist | null> {
  const wanted = plain(name);
  if (!wanted) return null;
  return getJson<{ data?: DeezerArtist[] }, DeezerArtist | null>(`https://api.deezer.com/search/artist?q=${encodeURIComponent(name.slice(0, 80))}&limit=8`, 48 * HOUR, (r) => {
    const fits = (r.data ?? []).filter((a) => plain(a.name) === wanted).sort((a, b) => (b.nb_fan ?? 0) - (a.nb_fan ?? 0));
    return fits[0] ? { id: fits[0].id, name: fits[0].name, nb_fan: fits[0].nb_fan } : null;
  }).catch(() => null);
}
const topOf = (id: number): Promise<Song[]> => orNone(deezerTracks(`artist/${id}/top?limit=50`, 24 * HOUR));
const relatedTo = (id: number): Promise<DeezerArtist[]> => orNone(getJson<{ data?: DeezerArtist[] }, DeezerArtist[]>(
  `https://api.deezer.com/artist/${id}/related?limit=15`, 48 * HOUR, (r) => (r.data ?? []).map((a) => ({ id: a.id, name: a.name }))));

/** songs by those who are like this artist, a few of each */
async function likeArtist(id: number): Promise<Song[]> {
  const others = (await relatedTo(id)).slice(0, 10);
  const tops = await Promise.all([topOf(id), ...others.map((a) => topOf(a.id))]);
  return unique(mixed(tops.flatMap((t, i) => mixed(t.slice(0, 15), `${id}/${i}`).slice(0, i ? 5 : 4)), `like${id}`));
}

const NEAR = ['top', 'tpop', 'thaipop', 'rock'];
const FAR = ['hiphop', 'kpop', 'world', 'pop', 'rnb', 'alternative', 'jpop'];
/** names from the charts: what the feed goes on with when the charts are through */
async function chartArtists(ids: string[]): Promise<string[]> {
  const from = GENRES.filter((g) => ids.includes(g.id));
  const lists = await Promise.all(from.map((g) => orNone(g.load())));
  const seen = new Set<string>();
  const names = lists.flat().map((s) => firstArtist(s.author)).filter((n) => plain(n).length > 1 && !seen.has(plain(n)) && !!seen.add(plain(n)));
  return mixed(names, `artists${ids[0]}`);
}

// ------------------------------------------------------------------ a whole list
export async function mix(id: string): Promise<{ title: string; songs: Song[] } | null> {
  const g = GENRES.find((x) => x.id === id);
  if (g) return { title: g.title, songs: await genreSongs(g) };
  const m = /^(ar|li)-(\d{1,15})$/.exec(id);
  if (!m) return null;
  const artist = Number(m[2]);
  const { name } = await getJson<DeezerArtist, { name: string }>(`https://api.deezer.com/artist/${artist}`, 48 * HOUR, (a) => ({ name: a.name }));
  return m[1] === 'ar' ? { title: `รวมเพลงของ ${name}`, songs: unique(await topOf(artist)) } : { title: `คนฟัง ${name} ก็ฟัง`, songs: await likeArtist(artist) };
}

/** the genres with a cover to show on their tile */
export async function genres(): Promise<{ id: string; title: string; art: string | null }[]> {
  const all = await Promise.all(GENRES.map(async (g) => ({ id: g.id, title: g.title, songs: await orNone(genreSongs(g)) })));
  const used = new Set<string>();
  return all.filter((g) => g.songs.length).map((g) => {
    const art = g.songs.find((s) => s.art && !used.has(s.art))?.art ?? null;
    if (art) used.add(art);
    return { id: g.id, title: g.title, art };
  });
}

// ------------------------------------------------------------------ the feed of the start page
type Maker = () => Promise<Block | null>;
const SHOWN = 24;

const songBlock = (title: string, id: string, load: () => Promise<Song[]>): Maker => async () => {
  const songs = await orNone(load());
  return songs.length >= 4 ? { type: 'songs', title, mix: id, songs: songs.slice(0, SHOWN) } : null;
};
const albumBlock = (title: string, load: () => Promise<Album[]>): Maker => async () => {
  const albums = await orNone(load());
  return albums.length >= 3 ? { type: 'albums', title, albums } : null;
};
const likeBlock = (name: string): Maker => async () => {
  const a = await findArtist(firstArtist(name));
  if (!a) return null;
  const songs = await likeArtist(a.id);
  return songs.length >= 4 ? { type: 'songs', title: `เพราะคุณฟัง ${a.name}`, mix: `li-${a.id}`, songs: songs.slice(0, SHOWN) } : null;
};

/** `cursor`: "" = from the start; `heard` = artists this browser played lately */
export async function feed(cursor: string, heard: string[]): Promise<{ blocks: Block[]; next: string | null }> {
  const m = /^([ba])(\d{1,5})$/.exec(cursor);
  let at = m ? Number(m[2]) : 0;
  if (!m || m[1] === 'b') {
    const genre = (id: string): Maker[] => GENRES.filter((g) => g.id === id).map((g) => songBlock(g.title, g.id, () => genreSongs(g)));
    const liked = heard.slice(0, 4).map(likeBlock);
    const plan: Maker[] = [
      ...genre('top'), albumBlock(`อัลบั้มฮิตใน${country}`, topAlbums), ...liked.slice(0, 1), ...genre('tpop'), ...genre('world'),
      ...liked.slice(1, 2), ...genre('rock'), ...(thai ? [albumBlock('อัลบั้ม T-Pop', () => rssAlbums('50000163'))] : []), ...genre('hiphop'), ...genre('kpop'),
      ...liked.slice(2, 3), albumBlock('อัลบั้มฮิตทั่วโลก', () => getJson<{ data?: DeezerAlbum[] }, Album[]>('https://api.deezer.com/chart/0/albums?limit=40', 6 * HOUR, (r) => (r.data ?? []).map(fromDeezer))),
      ...genre('rnb'), ...genre('country'), ...genre('alternative'), albumBlock('อัลบั้มร็อก', () => rssAlbums('21')), ...liked.slice(3), ...genre('thaipop'), ...genre('pop'),
      ...genre('jpop'), ...genre('anime'), albumBlock('อัลบั้ม K-Pop', () => rssAlbums('51')), ...genre('electronic'), ...genre('dance'), ...genre('soundtrack'), ...genre('rap'),
      ...genre('easy'), albumBlock('อัลบั้มอนิเมะ', () => rssAlbums('29')), ...genre('jazz'), ...genre('reggae'), ...genre('acoustic'), ...genre('workout'), ...genre('instrumental'), ...genre('blues'), ...genre('classical'),
    ];
    const blocks = (await Promise.all(plan.slice(at, at + 5).map((f) => f()))).filter((b) => b !== null);
    at += 5;
    return { blocks, next: at < plan.length ? `b${at}` : 'a0' };
  }
  // from here on: one artist after another, in an order that changes every day
  const names = await chartArtists(NEAR.concat(FAR));
  const blocks: Block[] = [];
  while (blocks.length < 4 && at < names.length) {
    const some = await Promise.all(names.slice(at, at + 4).map(async (name, i): Promise<Block | null> => {
      const a = await findArtist(name);
      if (!a) return null;
      const like = (at + i) % 3 === 2;
      const songs = like ? await likeArtist(a.id) : unique(await topOf(a.id));
      if (songs.length < 4) return null;
      return { type: 'songs', title: like ? `คนฟัง ${a.name} ก็ฟัง` : `รวมเพลงของ ${a.name}`, mix: `${like ? 'li' : 'ar'}-${a.id}`, songs: songs.slice(0, SHOWN) };
    }));
    blocks.push(...some.filter((b) => b !== null));
    at += 4;
  }
  return { blocks, next: at < names.length ? `a${at}` : null };
}

// ------------------------------------------------------------------ for one server
/** artists a server plays, the favourite first. Uploads are often called "Artist - Song" by somebody else */
async function favourites(played: Played[]): Promise<DeezerArtist[]> {
  const names = new Map<string, { tries: string[]; plays: number }>();
  for (const p of played.slice(0, 120)) {
    const { title, author } = p.track.info;
    const parts = title.split(/\s[-–|]\s/);
    const tries = [parts.length > 1 ? firstArtist(parts[0]!) : '', firstArtist(author)].filter(Boolean);
    const key = tries.map(plain).join('|');
    if (key) names.set(key, { tries, plays: (names.get(key)?.plays ?? 0) + p.count });
  }
  const best = [...names.values()].sort((a, b) => b.plays - a.plays).slice(0, 14);
  const found = await Promise.all(best.map(async ({ tries }) => {
    for (const t of tries) {
      const a = await findArtist(t);
      if (a) return a;
    }
    return null;
  }));
  const seen = new Set<number>();
  return found.filter((a) => a !== null).filter((a) => !seen.has(a.id) && !!seen.add(a.id));
}

/** songs a server probably likes and has not played yet, 20 at a time and (nearly) without an end */
export async function picks(played: Played[], cursor: number): Promise<{ songs: Song[]; next: number | null; personal: boolean }> {
  const liked = await favourites(played);
  const circles = await Promise.all(liked.map((a) => relatedTo(a.id)));
  // round by round: the favourites, then the nearest neighbour of each, and so on
  const line: (DeezerArtist | string)[] = [...liked];
  for (let i = 0; i < 15; i++) for (const c of circles) if (c[i]) line.push(c[i]!);
  if (!liked.length && cursor === 0) {
    const g = GENRES[0]!;
    const songs = mixed((await orNone(g.load())).slice(0, 60), 'picks').slice(0, 20);
    if (songs.length) return { songs: unique(songs), next: 1, personal: false };
  }
  line.push(...(await chartArtists(NEAR)), ...(await chartArtists(FAR)));
  const seen = new Set<string>();
  const artists = line.filter((a) => { const k = plain(typeof a === 'string' ? a : a.name); return !seen.has(k) && !!seen.add(k); });
  const heard = new Set(played.map((p) => plain(p.track.info.title)));
  const known = (s: Song): boolean => { const t = plain(s.title); return !t || [...heard].some((h) => h === t || (t.length > 5 && h.includes(t))); };

  const SIZE = 6;
  let page = cursor;
  let songs: Song[] = [];
  while (songs.length < 14 && page * SIZE < artists.length && page < cursor + 4) {
    const tops = await Promise.all(artists.slice(page * SIZE, (page + 1) * SIZE).map(async (a) => {
      const artist = typeof a === 'string' ? await findArtist(a) : a;
      return artist ? mixed((await topOf(artist.id)).slice(0, 20).filter((s) => !known(s)), `pick${artist.id}`).slice(0, 4) : [];
    }));
    // one of each artist in turn
    for (let i = 0; i < 4; i++) for (const t of tops) if (t[i]) songs.push(t[i]!);
    page++;
  }
  songs = unique(songs);
  return { songs, next: page * SIZE < artists.length ? page : null, personal: liked.length > 0 };
}

/** the link AnyaWave opens for a song of these lists; undefined = not such an id */
export function songLink(id: string): string | undefined {
  const m = /^(?:as-([a-z]{2})|ds)-(\d{1,20})$/.exec(id);
  if (!m) return undefined;
  return m[1] ? `https://music.apple.com/${m[1]}/song/x/${m[2]}` : `https://www.deezer.com/track/${m[2]}`;
}
