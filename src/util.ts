import type { Track } from './node';

export function fmtTime(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0:00';
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export function fmtDuration(ms: number): string {
  const total = Math.floor(ms / 1000);
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const parts: string[] = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  parts.push(`${m}m`);
  return parts.join(' ');
}

/** "83", "1:23", "1:02:03", "1h2m3s", "90s" -> milliseconds (null = not understood) */
export function parseTime(input: string): number | null {
  const s = input.trim().toLowerCase();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  if (/^\d+(:\d{1,2}){1,2}$/.test(s)) {
    const parts = s.split(':').map(Number);
    let sec = 0;
    for (const p of parts) sec = sec * 60 + p;
    return sec * 1000;
  }
  const m = /^(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?$/.exec(s);
  if (m && (m[1] || m[2] || m[3])) {
    return ((Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 1000;
  }
  return null;
}

export function progressBar(pos: number, len: number, width = 18): string {
  if (!len || len <= 0) return '`live / unknown length`';
  const filled = Math.max(0, Math.min(width, Math.round((pos / len) * width)));
  return `${'▬'.repeat(filled)}🔘${'▬'.repeat(Math.max(0, width - filled))}`;
}

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

/** escape the characters that would break a markdown link label */
export function mdLabel(s: string): string {
  return s.replace(/[\[\]]/g, '').replace(/\*/g, '\\*');
}

export function trackLink(t: Track): string {
  const title = truncate(mdLabel(t.info.title || 'Unknown title'), 70);
  const uri = t.info.uri;
  return uri && /^https?:\/\//.test(uri) ? `[${title}](${uri})` : title;
}

export function trackLine(t: Track): string {
  const len = t.info.isStream ? 'LIVE' : fmtTime(t.info.length);
  return `${trackLink(t)} — ${truncate(t.info.author || 'Unknown', 40)} \`${len}\``;
}

/** the hidden `aw` object of a plugin track (Lavalink binary format v3, or the old base64 JSON) */
function hiddenOf(encoded: string): { play?: string } | undefined {
  const b = Buffer.from(encoded, 'base64');
  if (b[0] === 0x7b) return (JSON.parse(b.toString('utf8')) as { aw?: { play?: string } }).aw;
  let at = 4; // size + flags
  const skip = (n: number) => { at += n; };
  const utf = (): string => {
    const n = b.readUInt16BE(at);
    const s = b.toString('utf8', at + 2, at + 2 + n);
    at += 2 + n;
    return s;
  };
  skip(1); utf(); utf(); skip(8); utf(); skip(1); // version, title, author, length, identifier, isStream
  for (let i = 0; i < 3; i++) if (b[at++]) utf(); // uri, artworkUrl, isrc
  utf(); // sourceName
  if (at >= b.length - 8) return undefined;
  // modified UTF-8 writes emoji as two halves; URLs inside are ASCII, so plain decoding is enough here
  return JSON.parse(utf()) as { play?: string };
}

/**
 * The URL the server really opens for a track. Metadata tracks (Spotify, Apple Music, ...) hide an `aw.play`
 * URL inside `encoded`; the server uses it (else `uri`). /hifi/stream and /debug/probe need it.
 */
export function playUrlOf(t: Track): string {
  try {
    return hiddenOf(t.encoded)?.play ?? t.info.uri ?? '';
  } catch {
    return t.info.uri ?? '';
  }
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function shuffleInPlace<T>(a: T[]): void {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
}
