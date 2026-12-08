#!/usr/bin/env node
// Stream Pi: a USB camera (a DJI Osmo Action 6 in Webcam mode) with the board's livestream
// scorebug (/overlay, or any see-through page) laid over it, sent as one stream to YouTube, Twitch
// or any RTMP server. Runs on a small computer next to the camera, so the board keeps driving its
// panel and the camera can stand anywhere. A phone opens http://<stream-pi>:8080 to set it up and
// start or stop it (console.html).
//
//   camera video (UVC, H.264) ──────────────────────────┐
//   camera microphone (USB audio) ──────────────────────┤ ffmpeg: overlay → H.264 + AAC → RTMP
//   Chromium renders the overlay page → a PNG on change ┘   (re-read FEED_FPS times a second)
//
// The scorebug is a PNG file the renderer replaces on every change; a movie= source inside ffmpeg's
// filtergraph re-reads it (see ffmpegArgs for why not a pipe). Every input is stamped with the wall clock and the camera goes through fps=, so a camera that slows down (dim
// light) gives a steady stream with repeated frames instead of a stalled one.
//
//   node streampi.js              the console + the stream (settings in STATE_DIR/settings.json)
//   node streampi.js set-pin 1234 the console PIN (a scrypt hash in STATE_DIR/pin)
//
// Environment (a systemd EnvironmentFile on the Pi): STATE_DIR, CONTROL_PORT, CHROME_PATH,
// PLAYWRIGHT_CORE, FFMPEG, plus the DEFAULTS below. OUTPUT and OVERLAY_URL in the environment win
// over the console (tests write to a file with OUTPUT=/tmp/x.mkv DURATION=30).

import fs from 'node:fs'
import crypto from 'node:crypto'
import os from 'node:os'
import http from 'node:http'
import path from 'node:path'
import { spawn, spawnSync, execFile } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { hashAdminPin, makeAdminPin } from '../src/adminPin.js'

// The console is reachable from the internet (Cloudflare tunnel), so a password, not only digits.
// Printable ASCII only: it travels in an HTTP header (x-pin).
export const CONSOLE_PASS_RE = /^[\x20-\x7e]{4,64}$/

const HERE = path.dirname(fileURLToPath(import.meta.url))

export const DEFAULTS = {
  FPS: '30',
  INPUT_FORMAT: 'auto', // what the camera offers: h264 (the Osmo), else mjpeg (most webcams, HDMI dongles), else raw
  X264_PRESET: 'veryfast',
  FEED_FPS: '4',
  AUDIO_DEVICE: 'auto',
  VIDEO_DEVICE: 'auto',
  ENCODER: 'auto',
}

export const QUALITY = {
  '720p': { SIZE: '1280x720', BITRATE: '2500k' },
  '1080p': { SIZE: '1920x1080', BITRATE: '4500k' },
  '480p': { SIZE: '854x480', BITRATE: '800k' }, // weak mobile upload (away game 07.12: ~1 Mbit/s to YouTube)
}

// Where each platform takes a stream; the key goes after the slash. "other" = a full URL typed in.
export const LEDBOX_OVERLAY = 'http://192.168.5.1:8890/overlay' // over the network cable
export const LEDBOX_TAILNET = 'http://ledbox-c0270:8890/overlay' // the hall LedBox over Tailscale
export const OV_BOARD = 'https://livescore.openvolley.app/board' // OpenVolley's scorebug: ?overlay#<code or game number>

export const PLATFORMS = {
  youtube: 'rtmps://a.rtmps.youtube.com:443/live2',
  twitch: 'rtmp://live.twitch.tv/app',
  facebook: 'rtmps://live-api-s.facebook.com:443/rtmp',
}

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)

/**
 * What one stream runs with: DEFAULTS, then the console's saved settings, then the environment.
 * @param {Record<string,string>} env
 * @param {{ overlayUrl?, platform?, server?, streamKey?, quality?, source? }} saved
 */
export function buildConfig(env = {}, saved = {}) {
  const cfg = { ...DEFAULTS, ...QUALITY[QUALITY[saved.quality] ? saved.quality : '1080p'] }
  cfg.SCOREBUG_PNG = path.join(env.STATE_DIR || os.tmpdir(), 'scorebug.png') // the renderer replaces it, ffmpeg re-reads it
  // A: the LedBox's own scorebug (over Tailscale unless the console names another page);
  // B: OpenVolley's online scorebug for a game number or scoreboard code, when A can't be reached
  cfg.OVERLAY_URL = saved.overlayUrl || LEDBOX_TAILNET
  const game = String(saved.ovGame || '').replace(/[^A-Za-z0-9]/g, '')
  cfg.FALLBACK_URL = game ? `${OV_BOARD}?overlay#${game}` : ''
  // the LedBox over Tailscale (the default) has the network cable as its own backup, before OpenVolley
  cfg.CABLE_URL = cfg.OVERLAY_URL === LEDBOX_TAILNET ? LEDBOX_OVERLAY : ''
  const server = saved.platform === 'other' ? (saved.server || '') : (PLATFORMS[saved.platform] || PLATFORMS.youtube)
  cfg.OUTPUT = server && saved.streamKey ? `${server.replace(/\/+$/, '')}/${saved.streamKey}` : (saved.platform === 'other' ? server : '')
  if (saved.source === 'test') cfg.VIDEO_DEVICE = 'test'
  cfg.RECORD = saved.record === true
  for (const k of [...Object.keys(DEFAULTS), 'SIZE', 'BITRATE', 'OVERLAY_URL', 'OUTPUT', 'DURATION', 'CHROME_PATH', 'DECODER', 'OVERLAY_REGION', 'FALLBACK_URL']) {
    if (env[k] != null && env[k] !== '') cfg[k] = String(env[k])
  }
  return cfg
}

/** What is still missing before a stream can start, as words for the console. */
export function missing(cfg) {
  const out = []
  if (!/^https?:\/\//i.test(cfg.OVERLAY_URL)) out.push('the score overlay address')
  if (!cfg.OUTPUT) out.push('the stream key')
  return out
}

/** The stream address with its key hidden, for logs and the console. */
export const maskOutput = (url) => String(url || '').replace(/^(rtmps?:\/\/[^/]+\/.+?\/)[^/]+$/i, '$1•••')

/**
 * The camera's capture node: the first /dev/videoN whose name looks like the Osmo (else any
 * camera that is not the laptop's own), and only index 0 — a UVC camera also makes a metadata
 * node (index 1) that gives no picture.
 * @param {{ name: string, index: string, dev: string }[]} nodes  from /sys/class/video4linux
 */
export function pickVideoDevice(nodes) {
  // USB cameras only: a Pi 5 also has its own video nodes (rpi-hevc-dec, pispbe-*) that give no picture
  const capture = nodes.filter((n) => n.index.trim() === '0' && n.usb !== false)
  const osmo = capture.find((n) => /osmo|dji/i.test(n.name))
  if (osmo) return osmo.dev
  const other = capture.find((n) => !/integrated|laptop|webcam module|facetime/i.test(n.name))
  return other ? other.dev : null
}

/**
 * The camera's sound card id from /proc/asound/cards: the Osmo's (e.g. "OsmoAction6SN39"), else
 * any USB sound card (another camera in webcam mode, an HDMI capture dongle), else null (silence).
 */
export function pickAudioCard(cards) {
  const usb = []
  for (const line of String(cards).split('\n')) {
    const m = line.match(/^\s*\d+\s+\[(\S+)\s*\]:\s+USB-Audio\s+-\s+(.*)$/)
    if (m) usb.push({ id: m[1], name: m[2] })
  }
  return (usb.find((c) => /osmo|dji/i.test(c.name)) || usb[0])?.id || null
}

function listVideoNodes() {
  const base = '/sys/class/video4linux'
  if (!fs.existsSync(base)) return []
  return fs.readdirSync(base).sort().map((d) => ({
    dev: `/dev/${d}`,
    name: fs.readFileSync(`${base}/${d}/name`, 'utf8').trim(),
    index: fs.existsSync(`${base}/${d}/index`) ? fs.readFileSync(`${base}/${d}/index`, 'utf8') : '0',
    usb: (() => { try { return fs.realpathSync(`${base}/${d}/device`).includes('/usb') } catch { return false } })(),
  }))
}

/**
 * What to ask the camera for, from `ffmpeg -f v4l2 -list_formats all` (its stderr): H.264 (the
 * Osmo; least USB traffic), else MJPEG (most webcams and HDMI capture dongles), else raw, at the
 * wanted size, else the biggest landscape size not wider than it (the picture is scaled up).
 * Null when the list says nothing usable: ffmpeg then takes the camera's own default.
 * @param {string} listText
 * @param {string} want  '1920x1080'
 * @returns {{ format: string, size: string } | null}
 */
export function pickInputFormat(listText, want) {
  const offers = new Map() // format -> sizes
  for (const line of String(listText).split('\n')) {
    const m = line.match(/(Compressed|Raw)\s*:\s*(\S+)\s*:[^:]*:\s*(.*)$/)
    if (!m) continue
    const sizes = (m[3].match(/\b\d+x\d+\b/g) || [])
    if (sizes.length) offers.set(m[2], sizes)
  }
  const raw = [...offers.keys()].filter((f) => !['h264', 'mjpeg', 'hevc'].includes(f))
  // MJPEG first: every frame stands alone. The Osmo's H.264 smeared players into blocks whenever a
  // USB packet went missing (match 29.11); MJPEG then just skips one frame.
  for (const f of ['mjpeg', 'h264']) if (offers.get(f)?.includes(want)) return { format: f, size: want }
  const wantW = Number(want.split('x')[0])
  for (const f of ['mjpeg', 'h264', ...raw]) {
    const fit = (offers.get(f) || [])
      .map((sz) => sz.split('x').map(Number))
      .filter(([w, h]) => w >= h && w <= wantW)
      .sort((a, b) => b[0] * b[1] - a[0] * a[1])[0]
    if (fit) return { format: f, size: fit.join('x') }
  }
  return null
}

function probeFormats(dev) {
  const r = spawnSync(process.env.FFMPEG || 'ffmpeg', ['-hide_banner', '-f', 'v4l2', '-list_formats', 'all', '-i', dev], { encoding: 'utf8', timeout: 10000 })
  return `${r.stderr || ''}${r.stdout || ''}`
}

// ── GoPro (HERO9 and newer): its USB webcam is a small network (the camera at 172.2x.1yz.51) and the
// video an MPEG-TS stream (H.264 + AAC) sent to this computer's UDP port 8554 once started.
export const GOPRO_UDP = 'udp://@0.0.0.0:8554?overrun_nonfatal=1&fifo_size=50000000'
const GOPRO_RES = { '1920x1080': 12, '1280x720': 7 }

/** The GoPro's address from this computer's addresses on its USB network, or null. */
export function goproAddress(ifaces = os.networkInterfaces()) {
  for (const list of Object.values(ifaces)) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && /^172\.2\d\.1\d\d\.\d+$/.test(a.address)) return a.address.replace(/\.\d+$/, '.51')
    }
  }
  return null
}

/** Starts the GoPro's webcam (linear lens) and answers true, or false when no GoPro answers. */
async function startGoPro(cfg) {
  const cam = goproAddress()
  if (!cam) return false
  try {
    const res = GOPRO_RES[cfg.SIZE] || 12
    // a webcam already running keeps its old resolution (it stayed 720p on a 1080p stream, 02.12)
    await fetch(`http://${cam}:8080/gopro/webcam/stop`, { signal: AbortSignal.timeout(4000) }).catch(() => {})
    await new Promise((r) => setTimeout(r, 1500))
    const r = await fetch(`http://${cam}:8080/gopro/webcam/start?res=${res}&fov=4`, { signal: AbortSignal.timeout(8000) })
    return r.ok
  } catch { return false }
}

const isPi4 = () => {
  try { return /Raspberry Pi 4|Compute Module 4/.test(fs.readFileSync('/proc/device-tree/model', 'utf8')) } catch { return false }
}

/**
 * The part of the frame the scorebug can be in: half the width and 45 % of the height at the
 * corner the overlay URL names (?corner=tl|tr|bl|br, the LedBox's own option; default top left).
 * Only this part is captured and blended: a full transparent frame cost a Pi 5 a blend of two
 * million pixels 30 times a second (27.11.2026). OVERLAY_REGION=full takes the whole frame (a big
 * ?scale= on the LedBox page, or a page that draws elsewhere).
 */
export function overlayRegion(cfg) {
  const [width, height] = cfg.SIZE.split('x').map(Number)
  if (cfg.OVERLAY_REGION === 'full') return { x: 0, y: 0, width, height }
  let corner = 'tl'
  try { corner = new URL(cfg.OVERLAY_URL).searchParams.get('corner') || 'tl' } catch { /* not a URL: the default */ }
  if (!/^[tb][lr]$/.test(corner)) corner = 'tl'
  const w = Math.round(width / 4) * 2
  const h = Math.round(height * 0.225) * 2
  return { x: corner[1] === 'r' ? width - w : 0, y: corner[0] === 'b' ? height - h : 0, width: w, height: h }
}

/**
 * ffmpeg's arguments. Input 0 = the camera (or a test pattern), 1 = its microphone (or silence);
 * the scorebug (overlayRegion's part of the frame) is read from cfg.SCOREBUG_PNG inside the filtergraph. Pure, so the selftest holds it.
 * @param {object} cfg  buildConfig's answer
 * @param {{ video: string, audioCard: string|null, pi4: boolean, input?: { format: string, size: string } | null }} hw
 *   video 'test' = test pattern; input = pickInputFormat's answer
 */
export function ffmpegArgs(cfg, hw) {
  const region = overlayRegion(cfg)
  const fps = Number(cfg.FPS)
  const gop = String(fps * 2) // a keyframe every 2 s: what YouTube asks for
  const bitrate = cfg.BITRATE
  const bufsize = `${parseInt(bitrate, 10) * 2}${bitrate.replace(/^\d+/, '')}`
  const encoder = cfg.ENCODER === 'auto' ? (hw.pi4 ? 'h264_v4l2m2m' : 'libx264') : cfg.ENCODER
  // shortcut: the Pi 4 path (hardware decode + encode) is untested until a Pi 4 runs it; ENCODER=libx264 overrides
  const input = cfg.INPUT_FORMAT === 'auto' ? (hw.input || null) : { format: cfg.INPUT_FORMAT, size: cfg.SIZE }
  const decoder = cfg.DECODER || (hw.pi4 && input?.format === 'h264' ? 'h264_v4l2m2m' : null)
  const args = ['-hide_banner', '-loglevel', 'warning', '-nostdin', '-progress', 'pipe:1', '-stats_period', '5']
  if (hw.video === 'test') {
    // no camera: a moving test picture, to check the stream path at home or in the hall
    args.push('-re', '-f', 'lavfi', '-i', `testsrc2=size=${cfg.SIZE}:rate=${fps}`)
  } else if (/^udp:/.test(hw.video)) {
    // a GoPro's webcam stream: picture and sound in one MPEG-TS
    args.push('-thread_queue_size', '512', '-use_wallclock_as_timestamps', '1', '-i', hw.video)
  } else {
    args.push('-f', 'v4l2')
    if (input) args.push('-input_format', input.format, '-video_size', input.size)
    args.push('-framerate', String(fps), '-use_wallclock_as_timestamps', '1', '-thread_queue_size', '512')
    if (decoder) args.push('-c:v', decoder)
    args.push('-i', hw.video)
  }
  // microphone, or silence (YouTube warns about a stream without sound)
  if (hw.audioCard) args.push('-f', 'alsa', '-use_wallclock_as_timestamps', '1', '-thread_queue_size', '1024', '-i', `plughw:CARD=${hw.audioCard}`)
  else args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000')
  // The scorebug: a source inside the filtergraph that re-reads the PNG file FEED_FPS times a second
  // of video. Not a second ffmpeg input (a pipe): the overlay then held every camera frame until the
  // next scorebug picture arrived, and ffmpeg 7 stalled the camera meanwhile (1080p fell to 5–16 fps
  // on the Pi 5 with the CPU half idle, 29.11). f=image2 opens the file by name on every loop.
  if (!/^[\w./-]+$/.test(cfg.SCOREBUG_PNG)) throw new Error(`scorebug path needs filtergraph escaping: ${cfg.SCOREBUG_PNG}`)
  const bugSrc = `movie=${cfg.SCOREBUG_PNG}:f=image2:loop=0,setpts=N/(${Number(cfg.FEED_FPS)}*TB),format=rgba[bug]`
  // a camera that gives another size (or shape) than the stream: scaled to fit, black bars if needed
  const [w, h] = cfg.SIZE.split('x')
  // the GoPro's size is only known once it streams: always fitted (a no-op when it already matches),
  // or the scorebug, drawn for cfg.SIZE, came out 1.5× too big on its 720p picture (02.12)
  const camScale = hw.video !== 'test' && input?.size !== cfg.SIZE
    ? `,scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`
    : ''
  args.push('-filter_complex',
    `${bugSrc};[0:v]fps=${fps}${camScale}[cam];[cam][bug]overlay=${region.x}:${region.y}:eof_action=repeat:format=auto,format=yuv420p[v];${/^udp:/.test(hw.video) ? '[0:a]' : '[1:a]'}aresample=async=1000[a]`,
    '-map', '[v]', '-map', '[a]')
  if (encoder === 'libx264') {
    args.push('-c:v', 'libx264', '-preset', cfg.X264_PRESET, '-tune', 'zerolatency', '-profile:v', 'high')
  } else {
    args.push('-c:v', encoder)
  }
  args.push('-b:v', bitrate, '-maxrate', bitrate, '-bufsize', bufsize, '-g', gop, '-keyint_min', gop, '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2')
  if (cfg.DURATION) args.push('-t', cfg.DURATION)
  const live = /^rtmps?:\/\//i.test(cfg.OUTPUT)
  if (live && cfg.RECORD_FILE) {
    // One encode, two outputs: the platform through a buffer that drops packets when the upload
    // stalls (never blocking the encoder), and the file with every frame. The recording stays smooth
    // even when the stream stutters (away game 07.12: ~1 Mbit/s to YouTube). Matroska survives a cut.
    if (/[|[\]]/.test(cfg.OUTPUT + cfg.RECORD_FILE)) throw new Error('stream address or recording path has a | [ or ]')
    // shortcut: a stream server that accepts but never answers makes ffmpeg hang at the end (the trailer
    // waits for the fifo thread); stop()'s SIGKILL after 5 s ends it and the file loses its last ~2 s.
    // Fine for a game; a protocol rw_timeout on the tee slave would fix it properly.
    // only drop_pkts: the fifo's own recovery options leak to the flv muxer on a reconnect ("Unknown option
    // recover_any_error", tested 08.12); a lost connection is handled by restarting ffmpeg instead
    const fifo = 'drop_pkts_on_overflow=1'
    args.push('-flags:v', '+global_header', '-flags:a', '+global_header',
      '-f', 'tee', `[f=flv:onfail=ignore:use_fifo=1:fifo_options=${fifo}]${cfg.OUTPUT}|[f=matroska]${cfg.RECORD_FILE}`)
  } else if (live) args.push('-f', 'flv', cfg.OUTPUT)
  else args.push('-y', cfg.OUTPUT)
  return args
}

// The club's public game schedule (the same one kscw.ch shows): today's games, for the YouTube title
// when no LedBox is there (away games).
export const CLUB_GAMES = 'https://directus.kscw.ch/items/games'
export const zurichDay = (when = new Date()) => when.toLocaleDateString('en-CA', { timeZone: 'Europe/Zurich' })
export async function todaysGames(fetchImpl = fetch, when = new Date()) {
  const q = new URLSearchParams({ limit: '50', sort: 'time', fields: 'id,date,time,home_team,away_team,league', 'filter[date][_eq]': zurichDay(when) })
  const r = await fetchImpl(`${CLUB_GAMES}?${q}`, { signal: AbortSignal.timeout(8000) })
  if (!r.ok) throw new Error(`club schedule: HTTP ${r.status}`)
  return ((await r.json()).data || []).map((g) => ({ id: g.id, date: g.date, time: String(g.time || '').slice(0, 5), home: g.home_team, away: g.away_team, league: g.league || '' }))
}
/** The game picked on the page ({ date, home, away } as JSON), only on its own day. */
export function pickedGame(raw, when = new Date()) {
  try { const g = JSON.parse(raw || ''); return g && g.date === zurichDay(when) && g.home && g.away ? [g.home, g.away] : null } catch { return null }
}

/** "KSCW H1 – Volley Zürich · 28.11.2026" (Zurich date), or null without both names. */
export function makeTitle(a, b, when = new Date()) {
  const clean = (v) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 40)
  if (!clean(a) || !clean(b)) return null
  const d = new Intl.DateTimeFormat('de-CH', { timeZone: 'Europe/Zurich', day: '2-digit', month: '2-digit', year: 'numeric' }).format(when)
  return `${clean(a)} – ${clean(b)} · ${d}`.slice(0, 100)
}

// ── YouTube: renaming the live broadcast (optional) ─────────────────────────────────────────
// One-time permission with Google's device flow (a code typed on a phone, like a TV app), the
// refresh token kept in settings.json (0600). Needs an OAuth client of type "TVs and Limited Input
// devices" with the YouTube Data API v3 enabled, in a Google Cloud project of the channel's account.
const YT_SCOPE = 'https://www.googleapis.com/auth/youtube'
const form = (o) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() })

export async function ytDeviceStart(clientId, fetchImpl = fetch) {
  const r = await fetchImpl('https://oauth2.googleapis.com/device/code', form({ client_id: clientId, scope: YT_SCOPE }))
  const j = await r.json()
  if (!r.ok) throw new Error(j.error_description || j.error || `HTTP ${r.status}`)
  return j // { device_code, user_code, verification_url, interval, expires_in }
}

/** One poll: the refresh token once the person said yes, null while they haven't yet. */
export async function ytDevicePoll(clientId, clientSecret, deviceCode, fetchImpl = fetch) {
  const r = await fetchImpl('https://oauth2.googleapis.com/token', form({ client_id: clientId, client_secret: clientSecret, device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }))
  const j = await r.json()
  if (j.error === 'authorization_pending' || j.error === 'slow_down') return null
  if (!r.ok || !j.refresh_token) throw new Error(j.error_description || j.error || `HTTP ${r.status}`)
  return j.refresh_token
}

async function ytAccessToken(clientId, clientSecret, refreshToken, fetchImpl = fetch) {
  const r = await fetchImpl('https://oauth2.googleapis.com/token', form({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }))
  const j = await r.json()
  if (!r.ok) throw new Error(j.error_description || j.error || `HTTP ${r.status}`)
  return j.access_token
}

/**
 * Renames the channel's live broadcast. 'renamed', or 'none' while YouTube has no live broadcast
 * yet (auto-start takes a moment after the stream begins).
 */
export async function ytSetLiveTitle(accessToken, title, fetchImpl = fetch) {
  const api = 'https://www.googleapis.com/youtube/v3/liveBroadcasts'
  const auth = { authorization: `Bearer ${accessToken}` }
  const l = await fetchImpl(`${api}?part=snippet&broadcastStatus=active&broadcastType=all&maxResults=5`, { headers: auth })
  const lj = await l.json()
  if (!l.ok) throw new Error(lj.error?.message || `HTTP ${l.status}`)
  const item = (lj.items || [])[0]
  if (!item) return 'none'
  if (item.snippet?.title === title) return 'renamed'
  const snippet = { title, description: item.snippet?.description || '', scheduledStartTime: item.snippet?.scheduledStartTime || item.snippet?.actualStartTime }
  const u = await fetchImpl(`${api}?part=snippet`, { method: 'PUT', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ id: item.id, snippet }) })
  if (!u.ok) { const uj = await u.json().catch(() => ({})); throw new Error(uj.error?.message || `HTTP ${u.status}`) }
  return 'renamed'
}

export const recordingsDir = (env = process.env) => path.join(env.STATE_DIR || os.tmpdir(), 'recordings')
export const RECORDING_RE = /^\d{4}-\d{2}-\d{2}_\d{6}\.mkv$/
export function listRecordings(dir) {
  try {
    return fs.readdirSync(dir).filter((n) => RECORDING_RE.test(n))
      .map((n) => { const st = fs.statSync(path.join(dir, n)); return { name: n, bytes: st.size, modified: st.mtimeMs } })
      .sort((a, b) => b.modified - a.modified)
  } catch { return [] }
}

/** "2026-12-07" + "20:45" (Zurich wall clock) → ISO UTC, DST-correct. */
export function zurichIso(date, time) {
  const guess = new Date(`${date}T${time}:00Z`)
  const asZurich = new Date(guess.toLocaleString('en-US', { timeZone: 'Europe/Zurich' }))
  const asUtc = new Date(guess.toLocaleString('en-US', { timeZone: 'UTC' }))
  return new Date(guess.getTime() - (asZurich - asUtc)).toISOString()
}

// Scheduling: a YouTube broadcast for a game, Unlisted, starting and ending by itself, bound to
// the stream key the Pi sends on, so the link can be shared before the game.
export async function ytScheduleBroadcast(accessToken, { title, startIso, streamKey, privacy = 'unlisted' }, fetchImpl = fetch) {
  const yt = 'https://www.googleapis.com/youtube/v3'
  const auth = { authorization: `Bearer ${accessToken}` }
  const call = async (url, init = {}) => {
    const r = await fetchImpl(url, { ...init, headers: { ...auth, ...(init.body ? { 'content-type': 'application/json' } : {}) } })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(j.error?.message || `HTTP ${r.status}`)
    return j
  }
  const streams = await call(`${yt}/liveStreams?part=id,cdn&mine=true&maxResults=50`)
  const stream = (streams.items || []).find((x) => x.cdn?.ingestionInfo?.streamName === streamKey)
  if (!stream) throw new Error('The saved stream key is not one of this channel\'s keys')
  const b = await call(`${yt}/liveBroadcasts?part=snippet,status,contentDetails`, {
    method: 'POST',
    body: JSON.stringify({
      snippet: { title: String(title).slice(0, 100), scheduledStartTime: startIso },
      status: { privacyStatus: privacy, selfDeclaredMadeForKids: false },
      contentDetails: { enableAutoStart: true, enableAutoStop: true, enableDvr: true, latencyPreference: 'normal' },
    }),
  })
  await call(`${yt}/liveBroadcasts/bind?id=${encodeURIComponent(b.id)}&part=id,contentDetails&streamId=${encodeURIComponent(stream.id)}`, { method: 'POST' })
  return { id: b.id, title: b.snippet?.title, start: startIso, url: `https://youtube.com/live/${b.id}` }
}

export async function ytUpcoming(accessToken, fetchImpl = fetch) {
  const r = await fetchImpl('https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet,status&broadcastStatus=upcoming&broadcastType=all&maxResults=25', { headers: { authorization: `Bearer ${accessToken}` } })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error?.message || `HTTP ${r.status}`)
  return (j.items || []).map((b) => ({ id: b.id, title: b.snippet?.title, start: b.snippet?.scheduledStartTime, privacy: b.status?.privacyStatus, url: `https://youtube.com/live/${b.id}` }))
}

/**
 * One stream at a time: Chromium on the overlay page + ffmpeg, both started again after a
 * failure until stop(). `status` is what the console shows.
 */
export function makeStreamer({ env = process.env, getSettings = () => ({}) } = {}) {
  const status = { state: 'stopped', detail: '', camera: null, sound: null, overlay: 'off', overlaySource: null, fps: null, bitrate: null, speed: null, dropped: null, since: null, output: '', title: null }
  let run = null // { cfg, stop: bool, ff, browser, latest }

  async function renderer(r) {
    const { chromium } = await import(env.PLAYWRIGHT_CORE || 'playwright-core')
    const [width, height] = r.cfg.SIZE.split('x').map(Number)
    const clip = overlayRegion(r.cfg)
    // Starting Chromium costs a Pi a whole core for seconds: after the first start (which gives the
    // see-through frame ffmpeg begins with), only start it again once a page answers a plain request.
    const reachable = async (url) => {
      if (!url) return false
      try { await fetch(url, { signal: AbortSignal.timeout(4000) }); return true } catch { return false }
    }
    // No automatic retries (owner 29.11): one try at start, then only when the page's "Connect score"
    // button asks (r.retryOverlay); the stream goes on without the scorebug meanwhile.
    let first = true
    while (!r.stop) {
      if (!first) {
        status.overlay = status.overlay === 'on' ? 'lost' : 'unreachable'
        await new Promise((res) => { r.retryOverlay = res })
        r.retryOverlay = null
        if (r.stop) break
        status.overlay = 'loading'
        if (!(await reachable(r.cfg.OVERLAY_URL)) && !(await reachable(r.cfg.CABLE_URL)) && !(await reachable(r.cfg.FALLBACK_URL))) continue
      }
      first = false
      try {
        r.browser = await chromium.launch({ executablePath: r.cfg.CHROME_PATH || undefined, args: ['--disable-gpu', '--hide-scrollbars'] })
        const ctx = await r.browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
        let page = await ctx.newPage()
        let timer = null
        let busy = false
        // Only the see-through first frame and a page that really loaded are captured: while a page fails,
        // Chromium shows its own error page, which would land in the stream's corner and, being opaque,
        // switch the PNG format mid-stream (ffmpeg's filter then stops with EINVAL; seen 08.12).
        let loaded = false
        let first = true
        const capture = async () => {
          if (!first && !loaded) return
          first = false
          if (busy) { timer = setTimeout(capture, 100); return }
          busy = true
          try {
            const png = await page.screenshot({ type: 'png', omitBackground: true, clip })
            // replaced in one step: ffmpeg never reads a half-written picture
            await fs.promises.writeFile(`${r.cfg.SCOREBUG_PNG}.tmp`, png)
            await fs.promises.rename(`${r.cfg.SCOREBUG_PNG}.tmp`, r.cfg.SCOREBUG_PNG)
            r.latest = true
          } catch { /* page navigating */ }
          busy = false
        }
        const changed = () => { clearTimeout(timer); timer = setTimeout(capture, 80) }
        await ctx.exposeFunction('__streampiChanged', changed)
        await ctx.addInitScript(() => {
          new MutationObserver(() => window.__streampiChanged?.()).observe(document, { subtree: true, childList: true, characterData: true, attributes: true })
        })
        await capture() // about:blank: a see-through frame of the right size before the page answers
        // The LedBox over Tailscale first, then the LedBox over the network cable, then OpenVolley
        const tries = [[r.cfg.OVERLAY_URL, 'ledbox'], [r.cfg.CABLE_URL, 'ledbox'], [r.cfg.FALLBACK_URL, 'openvolley']].filter(([u]) => u)
        let source = null
        let used = null
        let lastErr = null
        for (const [i, [url, src]] of tries.entries()) {
          if (i > 0) {
            if (!(await reachable(url))) continue
            // a fresh tab: the failed one is still busy loading Chromium's own error page
            const failed = page
            page = await ctx.newPage()
            await failed.close().catch(() => {})
          }
          try {
            await page.goto(url, { waitUntil: 'load', timeout: 15000 })
            source = src
            used = url
            break
          } catch (err) {
            lastErr = err
            log(`overlay: ${url} did not answer:`, err.message.split('\n')[0])
          }
        }
        if (!source) throw lastErr || new Error('no score page answered')
        loaded = true
        r.overlayUsed = used
        r.page = page
        r.source = source
        await capture()
        Object.assign(status, { overlay: 'on', overlaySource: source })
        log('overlay: showing', used)
        const safety = setInterval(changed, 2000) // a change the observer cannot see (a CSS animation's end)
        await new Promise((resolve) => r.browser.on('disconnected', resolve))
        clearInterval(safety)
        r.page = null
      } catch (err) {
        if (!r.stop) { status.overlay = 'unreachable'; log('overlay:', err.message.split('\n')[0]) }
        try { await r.browser?.close() } catch { /* gone */ }
      }
    }
  }

  /** The page's "Connect score": try the LedBox (then OpenVolley) again, once. */
  function retryOverlay() {
    if (!run) return { ok: false, error: 'Start the stream first' }
    if (status.overlay === 'on') { run.browser?.close().catch(() => {}); return { ok: true } } // reload it
    if (run.retryOverlay) { run.retryOverlay(); return { ok: true } }
    return { ok: false, error: 'Still trying' }
  }

  async function ffmpegLoop(r) {
    if (r.stop) return
    let video = r.cfg.VIDEO_DEVICE === 'auto' ? pickVideoDevice(listVideoNodes()) : r.cfg.VIDEO_DEVICE
    if (!video && r.cfg.VIDEO_DEVICE === 'auto' && await startGoPro(r.cfg)) { video = GOPRO_UDP; log('camera: GoPro webcam started') }
    status.camera = video
    if (!video) {
      Object.assign(status, { state: 'waiting', detail: 'No camera: plug in the Osmo and tap Webcam on it' })
      r.retry = setTimeout(() => ffmpegLoop(r), 3000)
      return
    }
    let audioCard = null
    if (r.cfg.AUDIO_DEVICE === 'auto' && video !== 'test' && !/^udp:/.test(video)) {
      try { audioCard = pickAudioCard(fs.readFileSync('/proc/asound/cards', 'utf8')) } catch { /* no ALSA */ }
    } else if (!['auto', 'none'].includes(r.cfg.AUDIO_DEVICE)) audioCard = r.cfg.AUDIO_DEVICE
    status.sound = audioCard
    const input = video !== 'test' && !/^udp:/.test(video) && r.cfg.INPUT_FORMAT === 'auto' ? pickInputFormat(probeFormats(video), r.cfg.SIZE) : null
    if (input) log(`camera: ${input.format} ${input.size}`)
    // a new file for every ffmpeg start (a restart after a stall starts the next part)
    r.cfg.RECORD_FILE = ''
    status.recording = null
    if (r.cfg.RECORD && /^rtmps?:\/\//i.test(r.cfg.OUTPUT)) {
      const dir = recordingsDir(env)
      try {
        fs.mkdirSync(dir, { recursive: true })
        const fsInfo = fs.statfsSync(dir)
        if (fsInfo.bavail * fsInfo.bsize < 2e9) log('record: less than 2 GB free on the card, streaming without recording')
        else {
          const stamp = new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Zurich' }).replace(' ', '_').replace(/:/g, '').slice(0, 17)
          r.cfg.RECORD_FILE = path.join(dir, `${stamp}.mkv`)
          status.recording = path.basename(r.cfg.RECORD_FILE)
          log('record: also recording to', r.cfg.RECORD_FILE)
        }
      } catch (err) { log('record: not recording:', err.message) }
    }
    const args = ffmpegArgs(r.cfg, { video, audioCard, pi4: isPi4(), input })
    log(`stream: ${video}${audioCard ? ` + sound ${audioCard}` : ' (no sound card: silence)'} → ${maskOutput(r.cfg.OUTPUT)}`)
    Object.assign(status, { state: 'starting', detail: 'Connecting…' })
    const ff = spawn(env.FFMPEG || 'ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    r.ff = ff
    let progress = {}
    // Watchdog: a camera that stops sending leaves ffmpeg waiting forever while the page says live
    // (29.11). No new frame for 10 s = kill it; the exit handler below starts it again.
    let frames = -1
    let lastNew = Date.now() + 20000 // 30 s for the first frame: RTMP connect over mobile data took >20 s
    const watchdog = setInterval(() => {
      if (Date.now() - lastNew > 10000) { log('stream: no new frame for 10 s, restarting ffmpeg'); ff.kill('SIGKILL') }
    }, 2000)
    ff.stdout.on('data', (b) => {
      if (r.stop) return // ffmpeg's last report after Stop must not set the page back to "live"
      for (const line of b.toString().split('\n')) {
        const i = line.indexOf('=')
        if (i > 0) progress[line.slice(0, i).trim()] = line.slice(i + 1).trim()
        if (line.startsWith('progress=')) {
          if (Number(progress.frame) > frames) { frames = Number(progress.frame); lastNew = Date.now() }
          Object.assign(status, { state: 'live', detail: '', fps: Number(progress.fps) || 0, bitrate: progress.bitrate, speed: progress.speed, dropped: Number(progress.drop_frames) || 0 })
          if (!status.since) { status.since = Date.now(); titleJob(r) }
          log(`stream: fps ${progress.fps} · ${progress.bitrate} · speed ${progress.speed} · dropped ${progress.drop_frames}`)
          progress = {}
        }
      }
    })
    let tail = ''
    let reconnect = null
    ff.stderr.on('data', (b) => {
      const chunk = b.toString()
      tail = (tail + chunk).slice(-2000)
      // stream + record: the platform branch gave up (connection lost); the file keeps going until a
      // restart in 30 s brings the stream back (and starts the next recording part)
      if (r.cfg.RECORD_FILE && !reconnect && /Slave muxer #\d+ failed/.test(chunk)) {
        log('stream: connection to the platform lost, recording continues; reconnecting in 30 s')
        status.detail = 'Stream connection lost: still recording, reconnecting in 30 s'
        reconnect = setTimeout(() => { if (!r.stop && r.ff === ff) ff.kill('SIGINT') }, 30000)
      }
    })
    ff.on('exit', (code) => {
      clearInterval(watchdog)
      clearTimeout(reconnect)
      r.ff = null
      if (r.stop) return
      if (code === 0 && r.cfg.DURATION) { log('stream: done'); stop(); return }
      const last = tail.trim().split('\n').slice(-2).join(' | ').replace(r.cfg.OUTPUT, maskOutput(r.cfg.OUTPUT))
      log(`stream: ffmpeg stopped (${code}): ${last}`)
      Object.assign(status, { state: 'retrying', detail: `Stream stopped, trying again: ${last.slice(0, 200)}`, since: null })
      r.retry = setTimeout(() => ffmpegLoop(r), 5000)
    })
  }

  // The team names of the game on screen: the LedBox's JSON (A) or OpenVolley's scorebug page (B).
  async function gameNames(r) {
    const picked = pickedGame(getSettings().game)
    if (picked) return picked
    if (r.source === 'ledbox') {
      const j = await (await fetch(new URL('/api/overlay.json', r.overlayUsed || r.cfg.OVERLAY_URL), { signal: AbortSignal.timeout(4000) })).json()
      return j.status === 'idle' ? [] : [j.team_a_name, j.team_b_name]
    }
    if (r.source === 'openvolley' && r.page) {
      return r.page.evaluate(() => [...document.querySelectorAll('[data-testid^="overlay-name-"]')].map((e) => e.getAttribute('title') || e.textContent))
    }
    return []
  }

  // Rename the live YouTube broadcast after the game, once, when it can (names known, broadcast up).
  async function titleJob(r) {
    const s = getSettings()
    if (!s.autoTitle || !s.ytRefresh || !s.ytClientId || !s.ytClientSecret) return
    for (let i = 0; i < 40 && !r.stop; i++) {
      try {
        const title = makeTitle(...(await gameNames(r)))
        if (title) {
          const token = await ytAccessToken(s.ytClientId, s.ytClientSecret, s.ytRefresh)
          if (await ytSetLiveTitle(token, title) === 'renamed') { status.title = title; log('youtube: title', title); return }
        }
      } catch (err) { log('youtube: title not set yet:', err.message) }
      await new Promise((res) => setTimeout(res, 30000))
    }
  }

  async function start(saved) {
    if (run) return { ok: false, error: 'already running' }
    const cfg = buildConfig(env, saved)
    const gaps = missing(cfg)
    if (gaps.length) return { ok: false, error: `Missing ${gaps.join(' and ')}` }
    const r = { cfg, stop: false, latest: null }
    run = r
    Object.assign(status, { state: 'starting', detail: 'Starting…', output: maskOutput(cfg.OUTPUT), since: null, fps: null, bitrate: null, speed: null, dropped: null, overlay: 'loading', overlaySource: null, title: null })
    renderer(r)
    // the first (blank) frame first, so ffmpeg never starts on an empty pipe
    const t0 = Date.now()
    while (!r.latest && !r.stop && Date.now() - t0 < 30000) await new Promise((res) => setTimeout(res, 100))
    if (r.stop) return { ok: false, error: 'stopped' }
    if (!r.latest) { stop(); Object.assign(status, { detail: 'The browser for the overlay did not start' }); return { ok: false, error: status.detail } }
    ffmpegLoop(r)
    return { ok: true }
  }

  function stop() {
    const r = run
    if (!r) return
    r.stop = true
    clearTimeout(r.retry)
    if (r.ff) {
      const ff = r.ff
      ff.kill('SIGINT') // ffmpeg ends the stream cleanly
      // a GoPro run waiting on UDP ignores SIGINT; never leave it holding the camera
      setTimeout(() => { if (ff.exitCode === null && ff.signalCode === null) ff.kill('SIGKILL') }, 5000).unref()
    }
    r.browser?.close().catch(() => {})
    run = null
    Object.assign(status, { recording: null, state: 'stopped', detail: '', overlay: 'off', overlaySource: null, since: null, fps: null, bitrate: null, speed: null })
    log('stream: stopped')
  }

  return { status, start, stop, retryOverlay, running: () => !!run }
}

// ── Wi-Fi (NetworkManager) ───────────────────────────────────────────────────────────────────
// The page can show the network, scan, join one, connect a saved one, forget one and move it up.
// Order = NM autoconnect priority (higher first): setup.sh saves SCHULEN_KTZH 40, KSCW_eScoresheet
// 30, Luca_Hotspot 20, open networks 10. NM only picks by priority when it (re)connects, so
// bestNetwork() moves up to a better saved network that is in range, never during a stream.

/** One line of `nmcli -t` output split at its unescaped colons. */
export function splitTerse(line) {
  const out = ['']
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\' && i + 1 < line.length) { out[out.length - 1] += line[++i]; continue }
    if (line[i] === ':') { out.push(''); continue }
    out[out.length - 1] += line[i]
  }
  return out
}

/**
 * The saved network to move to, or null: in range, higher priority than the current one.
 * @param {{ name: string, ssid: string, priority: number }[]} saved
 * @param {string[]} visible  SSIDs in range
 * @param {string|null} current  the connected SSID
 */
export function bestNetwork(saved, visible, current) {
  const cur = saved.find((n) => n.ssid === current)
  const curPrio = current ? (cur ? cur.priority : -Infinity) : -Infinity
  const better = saved.filter((n) => visible.includes(n.ssid) && n.ssid !== current && n.priority > curPrio)
  return better.sort((a, b) => b.priority - a.priority)[0] || null
}

const nm = (args) => new Promise((resolve, reject) => {
  execFile('nmcli', args, { timeout: 45000 }, (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout)))
})
// Changing saved networks goes through a root helper (streampi-wifi.sh, via sudo): the service user
// itself may only scan and switch, so it cannot read saved passwords (SCHULEN_KTZH's). The Wi-Fi
// password travels on stdin, never on a command line.
const nmAdmin = (args, input = '') => new Promise((resolve, reject) => {
  const p = execFile('sudo', ['-n', process.env.STREAMPI_WIFI || '/usr/local/sbin/streampi-wifi', ...args], { timeout: 60000 },
    (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout)))
  p.stdin.end(input ? `${input}\n` : '\n')
})

export const wifi = {
  async current() {
    const lines = (await nm(['-t', '-f', 'ACTIVE,SSID,SIGNAL', 'device', 'wifi'])).split('\n')
    const row = lines.map(splitTerse).find((f) => f[0] === 'yes')
    return row ? { ssid: row[1], signal: Number(row[2]) } : null
  },
  async scan() {
    const lines = (await nm(['-t', '-f', 'SSID,SIGNAL,SECURITY', 'device', 'wifi', 'list', '--rescan', 'auto'])).split('\n')
    const best = new Map()
    for (const f of lines.map(splitTerse)) {
      if (!f[0]) continue
      const prev = best.get(f[0])
      if (!prev || Number(f[1]) > prev.signal) best.set(f[0], { ssid: f[0], signal: Number(f[1]), security: f[2] || 'open' })
    }
    return [...best.values()].sort((a, b) => b.signal - a.signal)
  },
  async saved() {
    const rows = (await nm(['-t', '-f', 'NAME,TYPE,AUTOCONNECT-PRIORITY', 'connection', 'show'])).split('\n').map(splitTerse)
    const out = []
    for (const [name, type, prio] of rows) {
      if (type !== '802-11-wireless') continue
      const ssid = (await nm(['-g', '802-11-wireless.ssid', 'connection', 'show', name])).trim()
      out.push({ name, ssid, priority: Number(prio) || 0 })
    }
    return out.sort((a, b) => b.priority - a.priority)
  },
  join: (ssid, password) => nmAdmin(['join', ssid], password || ''),
  up: (name) => nm(['connection', 'up', name]),
  forget: (name) => nmAdmin(['forget', name]),
  // swap priorities with the network above
  async moveUp(name) {
    const list = await wifi.saved()
    const i = list.findIndex((n) => n.name === name)
    if (i <= 0) return
    const above = list[i - 1]
    const mine = list[i]
    const top = above.priority === mine.priority ? above.priority + 1 : above.priority
    await nmAdmin(['prio', mine.name, String(top)])
    await nmAdmin(['prio', above.name, String(mine.priority)])
  },
}

// ── settings + console ──────────────────────────────────────────────────────────────────────

const SETTING_KEYS = ['game', 'record', 'overlayUrl', 'ovGame', 'platform', 'server', 'streamKey', 'quality', 'source', 'autostart', 'autoTitle', 'ytClientId', 'ytClientSecret']
const SECRET_KEYS = ['streamKey', 'ytClientSecret'] // an empty field keeps the saved value

export function cleanSettings(body, prev = {}) {
  const out = { ...prev }
  for (const k of SETTING_KEYS) {
    if (!(k in (body || {}))) continue
    const v = body[k]
    if (SECRET_KEYS.includes(k) && (v == null || v === '')) continue // empty = keep the saved key
    if (k === 'autostart' || k === 'autoTitle' || k === 'record') out[k] = v === true
    else out[k] = String(v ?? '').trim().slice(0, 500)
  }
  if (out.platform && !['youtube', 'twitch', 'facebook', 'other'].includes(out.platform)) out.platform = 'youtube'
  if (out.quality && !QUALITY[out.quality]) out.quality = '1080p'
  if (out.source && !['camera', 'test'].includes(out.source)) out.source = 'camera'
  return out
}

/** The settings as the console may see them: never the key itself. */
export const publicSettings = (s) => ({ ...s, streamKey: undefined, streamKeySet: !!s.streamKey, ytClientSecret: undefined, ytClientSecretSet: !!s.ytClientSecret, ytRefresh: undefined, ytConnected: !!s.ytRefresh })

function main() {
  const stateDir = process.env.STATE_DIR || path.join(HERE, '.state')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const settingsFile = path.join(stateDir, 'settings.json')
  const pinFile = path.join(stateDir, 'pin')
  // A second credential for servers (Wiedisync's backend): sent as x-api-token, kept as a hash like
  // the password, with its own lockout counter so a person's wrong tries never block it.
  const tokenFile = path.join(stateDir, 'api-token')

  if (process.argv[2] === 'set-pin') {
    // "set-pin -" reads it from stdin, so a password never sits on a command line
    const pin = (process.argv[3] === '-' ? fs.readFileSync(0, 'utf8') : process.argv[3] || '').replace(/\r?\n$/, '')
    if (!CONSOLE_PASS_RE.test(pin)) { console.error('a console password is 4 to 64 printable characters (letters, digits, symbols; digits alone are fine)'); process.exit(1) }
    fs.writeFileSync(pinFile, hashAdminPin(pin), { mode: 0o600 })
    console.log('console password set')
    return
  }

  if (process.argv[2] === 'set-token') {
    const tok = fs.readFileSync(0, 'utf8').trim()
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(tok)) { console.error('a token is 32 to 128 characters of A-Z a-z 0-9 _ - (read from stdin)'); process.exit(1) }
    fs.writeFileSync(tokenFile, hashAdminPin(tok), { mode: 0o600 })
    console.log('api token set')
    return
  }

  // Plug and play for the YouTube title: STATE_DIR/youtube.json ({ "clientId", "clientSecret" }, the
  // club's OAuth client, put there once at setup) fills in what the page left empty.
  const ytBuiltIn = () => { try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'youtube.json'), 'utf8')) } catch { return {} } }
  const readSettings = () => {
    let s = {}
    try { s = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) } catch { /* none yet */ }
    const d = ytBuiltIn()
    return { ...s, ytClientId: s.ytClientId || d.clientId || '', ytClientSecret: s.ytClientSecret || d.clientSecret || '', ytBuiltIn: !!(d.clientId && d.clientSecret) }
  }
  const writeSettings = (next) => {
    // the built-in YouTube client stays in youtube.json, not copied into settings.json
    const d = ytBuiltIn()
    const s = { ...next, ytBuiltIn: undefined }
    if (s.ytClientId === d.clientId) s.ytClientId = ''
    if (s.ytClientSecret === d.clientSecret) s.ytClientSecret = ''
    fs.writeFileSync(`${settingsFile}.tmp`, JSON.stringify(s, null, 2), { mode: 0o600 })
    fs.renameSync(`${settingsFile}.tmp`, settingsFile)
  }
  const pin = makeAdminPin(pinFile)
  const apiToken = makeAdminPin(tokenFile)
  const streamer = makeStreamer({ getSettings: () => readSettings() })
  let ytFlow = null // the device-flow code being shown, while the person approves it
  const page = fs.readFileSync(path.join(HERE, 'console.html'))

  const send = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }
  const readBody = (req) => new Promise((resolve) => {
    let b = ''
    req.on('data', (c) => { b += c; if (b.length > 20000) req.destroy() })
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')) } catch { resolve(null) } })
  })

  const dlTokens = new Map() // one-off download links for recordings
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x')
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(page)
    }
    // A recording download: a browser cannot send the password header, so the page asks for a link
    // first (POST /api/recordings/link) that carries a one-off token, valid 30 minutes.
    if (req.method === 'GET' && url.pathname.startsWith('/rec/')) {
      const name = decodeURIComponent(url.pathname.slice(5))
      const t = dlTokens.get(url.searchParams.get('t') || '')
      if (!t || t.name !== name || t.until < Date.now() || !RECORDING_RE.test(name)) return send(res, 403, { error: 'link expired: ask the page for a new one' })
      const file = path.join(recordingsDir(), name)
      let st
      try { st = fs.statSync(file) } catch { return send(res, 404, { error: 'not found' }) }
      res.writeHead(200, { 'content-type': 'video/x-matroska', 'content-length': st.size, 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store' })
      return fs.createReadStream(file).pipe(res)
    }
    if (!url.pathname.startsWith('/api/') || !['GET', 'POST'].includes(req.method)) return send(res, 404, { error: 'not found' })
    // everything under /api needs the password, reading too: the console is on the internet (stream.kscw.ch)
    const check = req.headers['x-api-token'] ? apiToken.check(req.headers['x-api-token']) : pin.check(req.headers['x-pin'])
    if (!check.ok) {
      if (check.unset) return send(res, 403, { error: 'No password set yet: run "node streampi.js set-pin -" on the Stream Pi' })
      if (check.locked) return send(res, 429, { error: `Too many wrong tries: wait ${Math.ceil(check.retryAfterMs / 1000)} s` })
      return send(res, 401, { error: 'Wrong password' })
    }
    if (req.method === 'GET' && url.pathname === '/api/wifi') {
      try { return send(res, 200, { current: await wifi.current(), saved: await wifi.saved() }) } catch (err) { return send(res, 200, { error: err.message }) }
    }
    // For a second camera (a phone app, an action cam's own live mode) on the same key: server + key,
    // only behind the password or the server token like everything here. One sender per key at a time.
    if (req.method === 'GET' && url.pathname === '/api/rtmp') {
      const st = readSettings()
      const server = st.platform === 'other' ? (st.server || '') : (PLATFORMS[st.platform] || PLATFORMS.youtube)
      return send(res, 200, { ok: true, platform: st.platform || 'youtube', server, serverPlain: server.replace(/^rtmps:\/\/a\.rtmps\.youtube\.com:443\/live2$/, 'rtmp://a.rtmp.youtube.com/live2'), key: st.streamKey || '', piState: streamer.status.state })
    }
    if (req.method === 'GET' && url.pathname === '/api/recordings') {
      const dir = recordingsDir()
      let freeBytes = null
      try { const i = fs.statfsSync(fs.existsSync(dir) ? dir : stateDir); freeBytes = i.bavail * i.bsize } catch { /* unknown */ }
      return send(res, 200, { ok: true, recordings: listRecordings(dir), freeBytes, recordingNow: streamer.status.recording || null })
    }
    if (req.method === 'GET' && url.pathname === '/api/games') {
      try { return send(res, 200, { ok: true, games: await todaysGames() }) } catch (err) { return send(res, 200, { ok: false, error: err.message, games: [] }) }
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      return send(res, 200, { ...streamer.status, settings: publicSettings(readSettings()), pinSet: pin.isSet(), ytFlow })
    }
    if (req.method !== 'POST' && url.pathname !== '/api/youtube/upcoming') return send(res, 404, { error: 'not found' })
    if (url.pathname === '/api/settings') {
      const body = await readBody(req)
      if (!body) return send(res, 400, { error: 'not JSON' })
      const next = cleanSettings(body, readSettings())
      writeSettings(next)
      return send(res, 200, { ok: true, settings: publicSettings(next) })
    }
    if (url.pathname === '/api/start') return send(res, 200, await streamer.start(readSettings()))
    if (url.pathname === '/api/stop') { streamer.stop(); return send(res, 200, { ok: true }) }
    if (url.pathname === '/api/overlay/retry') return send(res, 200, streamer.retryOverlay())
    if (url.pathname === '/api/pin') return send(res, 200, { ok: true }) // only checks the password
    if (url.pathname === '/api/recordings/link' || url.pathname === '/api/recordings/delete') {
      const body = await readBody(req)
      const name = String(body?.name || '')
      if (!RECORDING_RE.test(name) || !fs.existsSync(path.join(recordingsDir(), name))) return send(res, 404, { error: 'no such recording' })
      if (url.pathname.endsWith('/delete')) {
        if (streamer.status.recording === name) return send(res, 409, { error: 'this file is being recorded right now' })
        fs.unlinkSync(path.join(recordingsDir(), name)); log('record: deleted', name)
        return send(res, 200, { ok: true })
      }
      const tok = crypto.randomBytes(24).toString('base64url')
      dlTokens.set(tok, { name, until: Date.now() + 30 * 60000 })
      for (const [k, v] of dlTokens) if (v.until < Date.now()) dlTokens.delete(k)
      return send(res, 200, { ok: true, url: `/rec/${encodeURIComponent(name)}?t=${tok}` })
    }
    if (url.pathname === '/api/youtube/schedule' || url.pathname === '/api/youtube/upcoming') {
      const s = readSettings()
      if (!s.ytRefresh || !s.ytClientId || !s.ytClientSecret) return send(res, 400, { error: 'Connect YouTube first' })
      try {
        const token = await ytAccessToken(s.ytClientId, s.ytClientSecret, s.ytRefresh)
        if (url.pathname === '/api/youtube/upcoming') return send(res, 200, { ok: true, broadcasts: await ytUpcoming(token) })
        const body = await readBody(req)
        if (!body || !/^\d{4}-\d{2}-\d{2}$/.test(body.date || '') || !/^\d{2}:\d{2}$/.test(body.time || '')) return send(res, 400, { error: 'date (YYYY-MM-DD) and time (HH:MM) needed' })
        if (s.platform && s.platform !== 'youtube') return send(res, 400, { error: 'Scheduling works for YouTube only' })
        if (!s.streamKey) return send(res, 400, { error: 'Save the stream key first' })
        const title = (body.title && String(body.title).trim()) || makeTitle(body.home, body.away, new Date(`${body.date}T12:00:00Z`))
        if (!title) return send(res, 400, { error: 'home and away, or a title, needed' })
        const startIso = zurichIso(body.date, body.time)
        const b = await ytScheduleBroadcast(token, { title, startIso, streamKey: s.streamKey })
        log('youtube: scheduled', b.title, b.start, b.url)
        return send(res, 200, { ok: true, broadcast: b })
      } catch (err) { return send(res, 502, { error: `YouTube said: ${err.message}` }) }
    }
    if (url.pathname === '/api/youtube/connect') {
      const s = readSettings()
      if (!s.ytClientId || !s.ytClientSecret) return send(res, 400, { error: 'Save the Google client ID and secret first' })
      try {
        const flow = await ytDeviceStart(s.ytClientId)
        ytFlow = { code: flow.user_code, url: flow.verification_url }
        const until = Date.now() + flow.expires_in * 1000
        ;(async () => {
          while (Date.now() < until && ytFlow?.code === flow.user_code) {
            await new Promise((r) => setTimeout(r, (flow.interval || 5) * 1000))
            try {
              const refresh = await ytDevicePoll(s.ytClientId, s.ytClientSecret, flow.device_code)
              if (refresh) { writeSettings({ ...readSettings(), ytRefresh: refresh }); log('youtube: connected'); break }
            } catch (err) {
              // a network hiccup (fetch throws TypeError) must not lose an approval: try again next round
              if (err instanceof TypeError) { log('youtube: no answer from Google, trying again:', err.message); continue }
              log('youtube: connect failed:', err.message); break
            }
          }
          // only clear our own flow: a newer Connect press must keep its code (02.12 bug: the first,
          // expired flow cleared the second, so its approval was never picked up)
          if (ytFlow?.code === flow.user_code) ytFlow = null
        })()
        return send(res, 200, { ok: true, ...ytFlow })
      } catch (err) { return send(res, 502, { error: `Google said: ${err.message}` }) }
    }
    if (url.pathname.startsWith('/api/wifi/')) {
      const body = (await readBody(req)) || {}
      const action = url.pathname.slice('/api/wifi/'.length)
      try {
        if (action === 'scan') return send(res, 200, { ok: true, networks: await wifi.scan() })
        if (streamer.running() && action !== 'moveup') return send(res, 409, { error: 'Stop the stream first: changing the Wi-Fi would cut it' })
        if (action === 'join') {
          if (!body.ssid) return send(res, 400, { error: 'Pick a network' })
          await wifi.join(String(body.ssid).slice(0, 64), body.password ? String(body.password).slice(0, 128) : '')
        } else if (action === 'up') await wifi.up(String(body.name))
        else if (action === 'forget') await wifi.forget(String(body.name))
        else if (action === 'moveup') await wifi.moveUp(String(body.name))
        else return send(res, 404, { error: 'not found' })
        return send(res, 200, { ok: true })
      } catch (err) { return send(res, 502, { error: `Wi-Fi: ${err.message.slice(0, 200)}` }) }
    }
    if (url.pathname === '/api/youtube/disconnect') {
      const s = readSettings(); delete s.ytRefresh; writeSettings(s); ytFlow = null
      return send(res, 200, { ok: true })
    }
    return send(res, 404, { error: 'not found' })
  })
  const port = Number(process.env.CONTROL_PORT || 8080)
  server.listen(port, () => log(`console: http://<this computer>:${port}`))

  // A stream that was set to start by itself (power cut in the hall): start once the console is up.
  const saved = readSettings()
  if (saved.autostart && !missing(buildConfig(process.env, saved)).length) streamer.start(saved)
  // Move up to a better saved network in range, every 2 minutes, never during a stream.
  setInterval(async () => {
    if (streamer.running()) return
    try {
      const [saved, cur, seen] = await Promise.all([wifi.saved(), wifi.current(), wifi.scan()])
      const best = bestNetwork(saved, seen.map((n) => n.ssid), cur?.ssid || null)
      if (best) { log(`wifi: moving to ${best.ssid} (higher in the list than ${cur?.ssid || 'nothing'})`); await wifi.up(best.name) }
    } catch { /* no NetworkManager here (a laptop test) */ }
  }, 120000)
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { streamer.stop(); setTimeout(() => process.exit(0), 1500) })
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main()
