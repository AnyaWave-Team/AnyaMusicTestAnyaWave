# AnyaWave Test Bot 🎧

A Discord music bot written in TypeScript, made to **test every feature of [AnyaWave](https://github.com/catlookkas24-beluga/anyawave-native)** (the Lavalink v4 compatible audio server). It talks to AnyaWave directly with **API v5** (no Lavalink library). The queue, repeat, gapless and crossfade run on the server. Needs the `New-Update` branch of anyawave-native.

บอทเพลง Discord เขียนด้วย TypeScript สำหรับ **ทดสอบทุกระบบของ AnyaWave** ใช้ **API v5** ของ AnyaWave คิว เล่นซ้ำ ต่อเพลงไร้รอยต่อ และครอสเฟดทำงานฝั่งเซิร์ฟเวอร์ (ต้องใช้ branch `New-Update`) อีเวนต์ยังรับผ่าน WebSocket `/v4/websocket` เพราะ v5 ยังไม่มีของตัวเอง

## What it covers / รองรับอะไรบ้าง

| AnyaWave feature | In the bot |
|---|---|
| Links: **Spotify, Apple Music, Deezer, Tidal**, YouTube, SoundCloud (tracks, albums, playlists) | `/play <link>` |
| Text search: SoundCloud `scsearch`, YouTube `ytsearch`, Apple Music `amsearch`, Deezer `dzsearch`, Tidal `tidalsearch` | `/play`, `/search` with the `source` option |
| Server queue (v5) | `/queue /move /undo /dedupe /fair /timeline /skipto`, revision check + Idempotency-Key |
| Sleep timer, snapshot, live events (v5) | `/sleep`, `/snapshot`, `/live` |
| More sources | Spotify `spsearch`, Audius, Bandcamp, QQ Music, JOOX, Mixcloud search; Amazon Music links |
| Crossfade (`crossfade`: smart / fixed) | `/crossfade`, also used by `/skip` |
| Filters: 16 presets, equalizer, parametric EQ, timescale, tremolo, vibrato, 8D rotation, karaoke, low pass, reverb, echo, stereo, compressor, limiter, preamp, raw JSON | `/filters ...` |
| Hi-fi output (`/hifi/stream`, FLAC / ALAC / WAV) | `/hifi tiers`, `/hifi link` (owner only) |
| Stats with stutter counter (`frameStats.deficit`) | `/node stats` |
| Decode speed test (`/debug/probe`), SoundCloud diagnostics (`/debug/sc`) | `/node probe`, `/node sc` (owner only) |
| Server info, plugins, filter schema | `/node info`, `/node filters` |
| Server restart / sleeping Render instance | the bot reconnects and **continues the song where it stopped** |
| Voice websocket closed (`WebSocketClosedEvent`) | rejoins the voice channel by itself |

## Web player / เว็บเลือกเพลง

The bot serves its own website on `PORT`. Type **`/web`** in Discord: the button signs you in as yourself (works once, 10 minutes; the browser stays signed in for a week).

- **Search** every source of the bot, or paste a link (song, album, playlist, radio).
- **Listen here:** real audio in the browser, not a preview. AnyaWave encodes it (`/hifi/stream`, AAC 256 kbps), the bot repacks it so it starts in about a second and can be seeked. Queue, repeat, shuffle, lock screen controls. The AnyaWave password never reaches the browser.
- **Discord voice channel:** play, queue, skip, seek, volume and repeat for your server, live. The same rule as the slash commands: you must sit in the bot's voice channel.
- **The scene (WebGL2, no library):** the cover hangs over a sea like a moon; the sea is the spectrum of the song you hear, and takes the colours of the cover. In Discord mode the browser has no sound to measure, so the sea is calm.

พิมพ์ **`/web`** ใน Discord แล้วกดปุ่ม จะค้นหาเพลง ฟังเสียงจริงในเบราว์เซอร์ หรือสั่งเล่นในห้องเสียงได้เลย

Needs `ffmpeg` on the AnyaWave server (its Dockerfile has it). AnyaWave encodes 2 songs at a time by default: raise `AW_HIFI_MAX` there for more listeners. A song is encoded once (a few seconds), then shared from memory.

Player commands: `/web /play /search /nowplaying /pause /resume /skip /previous /skipto /stop /leave /queue /seek /volume /loop /shuffle /remove /clear`. The Now Playing message has buttons (previous, pause, skip, loop, shuffle, stop).

## 1. Create the Discord bot

1. https://discord.com/developers/applications → **New Application** → **Bot** → copy the **token**.
2. No privileged intents are needed (leave them all off).
3. Invite it (replace `YOUR_CLIENT_ID`):

```
https://discord.com/oauth2/authorize?client_id=YOUR_CLIENT_ID&permissions=3165184&scope=bot%20applications.commands
```

## 2. Settings

Copy `.env.example` to `.env` (or set the same names in your host's environment variables):

| Name | Needed | Meaning |
|---|---|---|
| `DISCORD_TOKEN` | yes | bot token |
| `DISCORD_CLIENT_ID` | yes | application id |
| `ANYAWAVE_URL` | yes | e.g. `https://your-anyawave.onrender.com` |
| `ANYAWAVE_PASSWORD` | yes | the same password as `AW_PASSWORD` on AnyaWave (**not** the Argon2 hash) |
| `DISCORD_GUILD_ID` | no | your test server: slash commands appear instantly |
| `OWNER_IDS` | no | Discord user ids allowed to use `/node probe`, `/node sc`, `/hifi link` |
| `DEFAULT_SOURCE` | no | `scsearch` (default), `ytsearch`, `amsearch`, `dzsearch`, `tidalsearch` |
| `DEFAULT_CROSSFADE_MS` | no | crossfade for new players, 0 = off |
| `IDLE_LEAVE_SECONDS` / `ALONE_LEAVE_SECONDS` | no | auto-leave timers |
| `WEB_URL` | no | address of the web player, e.g. `https://my-bot.onrender.com`. Found by itself on Render and Railway |
| `WEB_PUBLIC` | no | `true` = anybody with the address may search and listen in the browser (Discord still needs `/web`). Default `false` |
| `WEB_QUALITY` | no | `high` (AAC 256 kbps, default) or `efficient` (about 96 kbps, less traffic) |
| `WEB_CACHE_MB` | no | memory for finished songs, default 96 |

## 3. Run it

Needs Node.js 20 or newer.

```bash
npm install
npm run build
npm start          # or: npm run dev
```

**On Render:** New → Web Service → this repo → Build Command `npm install && npm run build` → Start Command `npm start` → add the environment variables. The web player is the address Render gives the service. `/health` on the same `PORT` answers `ok`, so Render health checks and UptimeRobot work.

## 4. Test plan for AnyaWave

1. `/play` with a link from each service: Spotify track / album / playlist, Apple Music, Deezer, Tidal, YouTube. The footer shows `Source → audio from ...` (which service the sound really came from).
2. Add 3 songs, then `/crossfade duration:4000`: songs should flow into each other without a gap; `/skip` should fade quickly.
3. `/filters preset name:nightcore`, `/filters timescale speed:0.85 pitch:0.85`, `/filters reverb wet:0.3`, `/filters clear`.
4. `/node stats`: **Underruns** should stay near 0%. If the sound stutters, run `/node probe` (owner): `realtime_factor` below about 1.3 means the server is too slow for that stream.
5. Restart or redeploy AnyaWave while a song plays: the bot should say it came back and continue.
6. `/loop mode:track`, `/loop mode:queue`, `/previous`, `/seek time:1:30`, `/volume level:150`.

## Notes

- Tidal links and `tidalsearch` need `AW_TIDAL_CLIENT_ID` and `AW_TIDAL_CLIENT_SECRET` on the AnyaWave server.
- Spotify search (`spsearch`) needs `AW_SPOTIFY_CLIENT_ID` and `AW_SPOTIFY_CLIENT_SECRET` on AnyaWave; Spotify links work without them.
- `/hifi link` makes a URL that contains the AnyaWave password. It is sent privately to owners only; never post it.
- Audio of Spotify / Apple Music / Deezer / Tidal / YouTube tracks is matched on SoundCloud (then Audius) by AnyaWave. A song that does not exist there fails with "no playable SoundCloud match".
- Voice: the bot joins with raw gateway opcode 4 and forwards `VOICE_STATE_UPDATE` / `VOICE_SERVER_UPDATE` to AnyaWave (with `channelId`, which AnyaWave needs for DAVE).
