// HTTP control server for the LedBox appliance — serves the web UI and a small JSON API
// to drive the board manually or link it to a live LAN match. Zero dependencies (node:http/fs).
//
//   web UI --fetch--> controlServer --> SourceManager --state--> LedboxClient --> LedBox

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { LanSource, resultFromLiveState } from './lanSource.js'
import { parseRelayAddress, relayWsUrl, relayHttpCandidates, relayHostLabel, discoverRelays } from './relayAddress.js'
import { toLeftRight, teamsCrossed, resultWinnerLine } from './volleyballMapper.js'
import { teamRgb } from './ledColor.js'
import { subNoticeLines } from './boardNotices.js'
import { cleanPin } from './relaySubscriber.js'
import { extractCode, codeRef, FollowCodeStore, CODE_MAX_LIFE_MS } from './followCode.js'
import { cleanGameNumber } from './linkedView.js'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { HistoryStore } from './historyStore.js'
import { ResumeStore } from './resumeStore.js'
import { SPORT_LIST, getSport } from './sports.js'
import { PER_SPORT_KEYS, PIN_RE } from './settings.js'
import { log, LEVELS } from './logStore.js'
import { systemInfo, parseThrottled } from './systemInfo.js'
import { PinGate, safeEqual } from './pinGate.js'
import { makeAdminPin } from './adminPin.js'
import { makeCableTrust } from './cableTrust.js'
import { boardIdentity, readPanelGeometry } from './boardIdentity.js'
import os from 'node:os'
import { GameSheet } from './gameSheet.js'
import { ClockSync } from './clockSync.js'
import { SeasonSchedule } from './seasonSchedule.js'
import { AutoPrepare, inWindow } from './autoPrepare.js'
import { zurichDate } from './schedule.js'
import { Uplink, ERR as UPLINK_ERR } from './hallLogin.js'
import { PortalProxy } from './portalProxy.js'
import { fixtureOf, homeSide } from './liveFixture.js'
import { isOver } from './livePush.js'
import { applyBrightness, liveDriver, PANEL_PATHS } from './panelBrightness.js'
import { toRow } from './livePush.js'
import { toOverlay } from './overlay.js'
import { EventEmitter } from 'node:events'
import { REFUSAL as OV_REFUSAL } from './ovOnline.js'

const clog = log.child('control')
const alog = log.child('action')

// The browser can post its own errors to /api/logs. That endpoint is deliberately open (a
// spectator's phone hitting a bug is exactly what we want to see, and it has no PIN), so it is
// rate-limited instead — one misbehaving tab in a reload loop must not fill the card.
const UI_LOG_PER_MIN = 60
// One window PER SOURCE ADDRESS rather than a single shared counter. A global counter had both
// halves wrong: one phone in a reload loop silenced every other browser's error reports, and
// 60 accepted posts/min from a single address was still enough to be the heap bomb (measured:
// 59 x 1 MB posts took RSS 67 → 169 MB and wrote 15 MB to the card).
const uiRate = new Map() // ip -> { windowStart, count }
const UI_RATE_MAX_IPS = 256
// A browser error report is a few hundred bytes. The general 1 MiB body cap on this — the one
// mutating route with no PIN — is what a phone in RF range of the board's own AP used to fill
// the heap with, so it gets its own, much smaller ceiling.
const UI_LOG_MAX_BODY = 8 * 1024
const UI_LOG_MAX_MSG = 300

// What a write is refused with on a board that must have a scorer PIN and has none yet. Shown as it
// is by the tablet app (1.1.x): as the toast on a refused point, and inside its PIN pad when someone
// types into it — so it has to name the way out, and it has to contain "PIN" (that word is how the
// app tells a PIN refusal from a fault). The console shows its own "Set a scorer PIN" screen.
export const PIN_SETUP_MSG = 'This board has no scorer PIN yet — set one in Settings before scoring.'

// Actions that set a game up rather than play it. During a pre-match they keep the board on the
// clock and the pre-match on; every other action starts the match (see `prematch`).
const PREMATCH_ACTIONS = new Set(['team', 'serve', 'serve-order', 'serve-player', 'swap', 'undo'])

const ACTION_TYPES = new Set(['point', 'set', 'timeout', 'sub', 'serve', 'serve-order', 'serve-player', 'swap', 'team', 'next-set', 'remove-set', 'reset', 'set-state', 'undo'])

// A linked match's break that ends with no more than this left on the board's own clock ran its
// full length (see watchLinkedMatch). The scorer's clock and the board's start a relay hop apart,
// and the board ticks once a second, so the laptop's "time's up" can land a moment before the
// board's own zero: that is still time's up, and it gets the horn. An earlier end is the scorer
// stopping the break, silent like a skip on the console.
const LINK_END_GRACE_MS = 3000
// The routes that put something on the panel. While the panel test is up, each of them first ends
// it — the panel goes back to what it showed — and only then does its own work, so a point scored
// or a countdown started during a test is on the glass at once instead of 20 s later.
// What a tap on the Game tab gets while the board follows the scoresheet (409 reason 'following').
export const FOLLOWING_TEXT = 'The board is following the OpenVolley eScoresheet, so scoring here is off. To score here instead, tap Stop following.'

const TAKES_PANEL = new Set(['/api/action', '/api/manual', '/api/link', '/api/countdown', '/api/idle',
  '/api/prematch', '/api/game', '/api/message', '/api/result'])
// How long the test screen stays up when the console does not say (it does not); and the bounds.
const PANEL_TEST_DEFAULT_S = 20
const PANEL_TEST_MAX_S = 60

// Open /api/overlay/stream connections, at most. The route is open (no PIN, like every read), and
// each stream is a socket held for hours; a production has one or two. Past the cap the page falls
// back to polling /api/overlay.json, which costs nothing to hold.
const MAX_OVERLAY_STREAMS = 8
// The scorebug is meant to be read from anywhere a production builds its graphics: a vMix machine,
// an OBS scene, a page of the producer's own on another origin. Its data is the public /live row
// (see overlay.js), so unlike every other read on this board it answers cross-origin reads too.
const OVERLAY_CORS = { 'Access-Control-Allow-Origin': '*' }

// A team colour ends up inside a `style` attribute in the console and as a SetSections colour on
// the panel. Only a #rrggbb literal is ever legitimate, and anything else is either a mistake or
// the stored-XSS path the review found — so it never gets past this regex.
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  // The install manifest. Chrome accepts it as application/json too, but this is its registered
  // type, and the one a strict parser (and our selftest) holds it to.
  '.webmanifest': 'application/manifest+json; charset=utf-8',
}

// The console, the mirror and the log page are all served from this very origin, so nothing we
// ship needs CORS at all. What `Access-Control-Allow-Origin: *` was buying instead was a
// cross-origin READ of /api/status, /api/history and the whole 15 MB /api/logs/export by any
// other page open on the venue LAN. So: no wildcard — reflect a same-origin Origin (see
// corsHeaders) and send nothing at all to a foreign one.
const CORS = {
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  // Deliberately NOT X-Scorer-Pin. Leaving it out is what makes a browser's preflight fail on a
  // cross-origin mutating request, which is half of why a PIN-protected board is CSRF-safe.
  'Access-Control-Allow-Headers': 'Content-Type',
  Vary: 'Origin',
}

// Max accepted request body — one bad/slow-drip POST must not exhaust the heap.
const MAX_BODY = 1 << 20 // 1 MiB

// Captive-portal / connectivity checks, answered the way each vendor expects a working network to
// answer. Every one of these is a well-known fixed URL, so serving them is not guesswork.
//   Android/Chrome  -> 204 with an empty body
//   Apple           -> a page whose body is exactly "Success"
//   Windows NCSI    -> "Microsoft NCSI" / "Microsoft Connect Test"
//   Firefox         -> "success\n"
// Getting these wrong (a 404, or our own HTML) is what tells a device it is behind a portal.
const PROBE_204 = new Set([
  '/generate_204', '/gen_204', '/mobile/status.php', '/connectivity-check.html',
])
const APPLE_SUCCESS = '<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>\n'
const PROBE_BODIES = {
  '/hotspot-detect.html': { type: 'text/html', body: APPLE_SUCCESS },
  '/library/test/success.html': { type: 'text/html', body: APPLE_SUCCESS },
  '/ncsi.txt': { type: 'text/plain', body: 'Microsoft NCSI' },
  '/connecttest.txt': { type: 'text/plain', body: 'Microsoft Connect Test' },
  '/success.txt': { type: 'text/plain', body: 'success\n' },
}

// setting.ini's [DISPLAY] block: the board's panel geometry for /api/status.board.caps.
const SETTING_INI = PANEL_PATHS.settingIni

export function createControlServer({ hardware = null, localRelayUrl = null, boardOpenVolley = false, sourceManager, manualSource, ledbox, relayHttpUrl, relayUrl, relayUrlExplicit = !!relayUrl, relayDiscovery = false, relayDiscover = null, relayDesktopPort = undefined, webDir, dataDir, reconnectMs, settings, clockSync: clockSyncIn = null, schedule: scheduleIn = null, autoPrepare: autoIn = null, background = false, uplink: uplinkIn = null, uplinkOptions = {}, uplinkWatch = false, matchUpload = null, appDistDir = null, gameSheet: gameSheetIn = null, cableTrust = null, pinMandatory = false, adminPinFile = null, hostname = null, settingIni = SETTING_INI, ovOnline = null, cloudRelay = null, followCodeOptions = {} }) {
  // What the last look at the board's own OpenVolley found (BOARD_OPENVOLLEY=1 only; see
  // checkBoardOV). Up here because status() reads it.
  const boardOV = { running: null, live: 0, checkedAt: null }
  const opt = (k) => (settings ? settings.values[k] : undefined)
  // Where match state lives. Defaults beside the bridge, but the appliance passes it explicitly so
  // a test can be pointed at a temp dir instead of the board's real history (see startAppliance).
  const stateHome = dataDir ? path.resolve(dataDir) : path.resolve(webDir, '..', 'data')
  // The tablet app's release, as android/build-release.sh leaves it: pointhub.apk + version.json.
  // Read per request (no caching), so dropping a new build in needs no restart.
  const appDist = appDistDir ? path.resolve(appDistDir) : path.resolve(webDir, '..', 'android', 'dist')
  // Which console this board serves. The tablet keeps the page open for days, so after a deploy it
  // would go on running the old page against the new server; it compares this with the build it
  // loaded and reloads itself at the next quiet moment. A hash of the files it loads, not a version
  // number someone has to remember to bump. Computed once: a deploy restarts the bridge.
  const consoleBuild = (() => {
    const h = createHash('sha1')
    for (const f of ['index.html', 'logs.html', 'i18n.js', 'qrcode-generator.js', 'i18n/de.json', 'i18n/de-CH.json']) {
      try { h.update(fs.readFileSync(path.join(webDir, f))) } catch {}
    }
    return h.digest('hex').slice(0, 12)
  })()
  // Where the SAME console is served over HTTPS, when the board has a certificate — e.g.
  // https://ledbox-c0270.noodlefish-pence.ts.net:8891. The appliance sets it from the loaded cert
  // (see httpsOriginFromCert) and again on every renewal; null means no TLS listener. A console
  // opened on plain http moves itself there when it can reach it: only a secure context gets the
  // screen wake lock and can be installed as the tablet's app.
  // `httpsValidTo` is the cert's expiry: past it the origin is no longer offered, even if the
  // renewal never arrived to replace it.
  let httpsOrigin = null, httpsValidTo = null
  // Which board this is (gap-07, boardIdentity.js). The hostname and the panel size are read once:
  // neither changes under a running board. Both injectable so a test is not about the machine it
  // runs on.
  const boardHost = hostname != null ? String(hostname) : (() => { try { return os.hostname() } catch { return '' } })()
  const panelGeometry = readPanelGeometry(settingIni)
  const identity = () => boardIdentity({
    boardId: opt('boardId'), boardLabel: opt('boardLabel'), hostname: boardHost,
    sports: SPORT_LIST.map((s) => s.key), panel: panelGeometry, info: ledbox && ledbox.deviceInfo,
  })
  // Completed-match log (History tab + CSV/JSON export).
  const history = new HistoryStore({ file: path.resolve(stateHome, 'history.json'), sport: () => activeSport() })
  // Each finished match's play-by-play goes to wiedisync for the club's stats (matchUpload.js):
  // store-and-forward from this log, so a hall with no uplink uploads it the next time there is one.
  if (matchUpload) matchUpload.attach(history)
  // The per-sport "last game" slot behind the New / Continue / Delete menu (see resumeStore.js).
  const resume = new ResumeStore({ file: path.resolve(stateHome, 'resume.json') })
  const activeSport = () => (settings ? settings.values.sport : 'volleyball')
  // Every change to the live score goes into the match log and the resume slot — not only the ones
  // that arrive through /api/action. The set interval's next-set (/api/countdown swapFirst) and the
  // announced change of ends (/api/message swap) mutate the board too, and skipping them left the
  // slot at the FINISHED set: a restart during the interval, or Continue, brought back 25-23 on the
  // old ends with the set closed, and the next +1 made it 26-23. Both halves are wrapped because
  // persistence must never break scoring. A decided match is dropped from the slot instead: it is
  // already archived in the history, and offering to "continue" a match that is over is worse than
  // offering nothing.
  //
  // `undoable` defaults to whether the source just journaled the action (every caller persists
  // straight after apply()), which is what keeps the log's undo steps in lock-step with the
  // source's: a no-op the source didn't journal must not become a step the log would undo instead.
  //
  // A sport can opt out of the match log (sports.js `history: false` — the simple scoreboard, whose
  // "match" never ends and so would never leave the buffer). The resume slot it keeps either way.
  const keepsHistory = () => getSport(activeSport()).history !== false
  // Whether anything has changed the live board since it was last (re)started — boot, New,
  // Continue, crash restore. Deleting the saved game uses it: with nothing done since, the board is
  // still showing exactly what was saved (or a blank boot board), so clearing it is what the
  // operator means by "delete".
  let touchedSinceStart = false
  const persist = (action, state, event, { undoable = !!(manualSource && manualSource.lastJournaled), label = '' } = {}) => {
    touchedSinceStart = true
    if (keepsHistory()) try { history.record(action, state, event, nowStamp(), nowClock(), { undoable, label }) } catch (e) { log.error('history', `record failed: ${e && e.message}`, e) }
    if (matchUpload && (event === 'match-end' || event === 'game-end')) matchUpload.matchFinished()
    try {
      if (event === 'match-end' || event === 'game-end') resume.clear(activeSport())
      else resume.save(activeSport(), state, nowStamp(), { prematch, gameId: currentGameId() })
    } catch (e) { log.error('resume', `save failed: ${e && e.message}`, e) }
  }
  // PRE-MATCH: a game started from the schedule is set up (names, 0-0) but not yet on the panel —
  // the hall keeps the wall clock until the warm-up ends or the scorer starts the match. While this
  // is true the board is on the held clock (or the warm-up countdown), /api/status says so and the
  // console shows its "Ready: … — board shows the clock" banner. Ends — the 0-0 scoreboard painted
  // — when the warm-up countdown ends or is skipped, on "Start match now" (POST /api/prematch), on
  // the first scoring action, and whenever the operator starts, continues or deletes a game, links
  // a LAN match or turns idle off. Kept in the resume slot, so a restart comes back to it.
  //
  // Starting the match is NOT undoable, and undo never reaches back across it: beginMatch() clears
  // the undo trail, so the first undo after the start takes back the first point and stops at 0-0
  // on the scoreboard — it never returns the hall to the clock or unwinds a name typed beforehand.
  let prematch = false
  // Open /api/logs/stream responses. An SSE response never ends by itself, and http.Server.close()
  // waits for every active one — so a /logs tab left open on some laptop held every shutdown (sport
  // switch, deploy, poweroff) until systemd's stop timeout SIGKILLed us. closeStreams() ends them.
  const streams = new Set()
  // The livestream overlay (overlay.js): every change that can move the scorebug says so here, and
  // each open /api/overlay/stream sends a frame if its object actually changed. The board's state
  // (every scored action, a link, a reset), the countdown starting and ending, and a linked match
  // going away are all it takes.
  const overlayBus = new EventEmitter()
  overlayBus.setMaxListeners(0) // bounded by MAX_OVERLAY_STREAMS, not by the default warning
  const overlayChanged = () => overlayBus.emit('change')
  sourceManager.on('state', overlayChanged)
  let overlayStreams = 0
  // Scorer lock: with a PIN set, mutating requests must carry it (X-Scorer-Pin header) — a
  // spectator who scanned the QR can watch but not score. GET reads stay open.
  // Brute-force gate — see pinGate.js. Without it, /api/unlock is an oracle that answers
  // "is this PIN right?" to anyone, unthrottled.
  const pinGate = new PinGate()
  // A tablet on the board's cable is never asked for the PIN (owner decision, see cableTrust.js):
  // decided from the TCP connection alone — the address it arrived on and the one it came from —
  // never from a header. Off unless the appliance hands one in.
  const cable = cableTrust && typeof cableTrust.trusts === 'function' ? cableTrust : makeCableTrust({ enabled: false })
  // The Point Hub board's own touchscreen reaches the console over loopback, and whoever touches it
  // is standing at the board, like the person at the other end of the cable. Both ends of the socket
  // must be loopback, and only on a board with the hardware: the C0270 has no screen, and on it a
  // loopback request stays an ordinary one.
  // What the start screen chose since power-up. Null: what Settings says.
  let screenNow = null
  const adminPin = adminPinFile ? makeAdminPin(adminPinFile) : null
  const localScreen = (req) => {
    if (!hardware || !hardware.present || !req.socket) return false
    const isLoop = (a) => /^(::ffff:)?127\.0\.0\.1$/.test(String(a)) || a === '::1'
    return isLoop(req.socket.localAddress) && isLoop(req.socket.remoteAddress)
  }
  // 'cable' or 'screen' for a trusted request, else null. Cached on the request: asked several times each.
  const trustOf = (req) => {
    if (!req) return null
    if (req._pinTrust === undefined) req._pinTrust = cable.trusts(req.socket) ? 'cable' : null
    if (req._pinTrust === null && localScreen(req)) req._pinTrust = 'screen'
    return req._pinTrust
  }
  // Shared by pinOk and /api/unlock so guesses against either path count towards the same lock.
  // Returns { ok, locked, retryAfterMs }.
  const tryPin = (req, supplied) => {
    const need = settings ? settings.values.scorerPin : ''
    // No PIN set: the gate is open — unless this board must have one (pinSetup). Then nothing is
    // let through until the first operator sets it; there is no PIN to guess, so nothing is counted.
    if (!need) return pinSetup() ? { ok: false, locked: false, setup: true, retryAfterMs: 0 } : { ok: true, locked: false, retryAfterMs: 0 }
    const ip = clientIp(req)
    const g = pinGate.check(ip)
    if (!g.allowed) return { ok: false, locked: true, retryAfterMs: g.retryAfterMs }
    const ok = safeEqual(supplied, need)
    if (ok) pinGate.succeed(ip)
    else {
      const r = pinGate.fail(ip)
      if (r.lockedMs) clog.warn(`scorer PIN locked out ${ip} for ${Math.round(r.lockedMs / 1000)}s after ${r.fails} failures`, { ip, fails: r.fails, lockedMs: r.lockedMs })
    }
    return { ok, locked: false, retryAfterMs: 0 }
  }
  const pinOk = (req) => {
    // Cable-trusted: through every PIN gate, whatever the header says (a stale PIN the app still
    // holds from the Wi-Fi included). Not counted by the brute-force gate either way.
    if (trustOf(req)) return true
    const r = tryPin(req, req.headers['x-scorer-pin'] || '')
    // A locked board rejecting a phone is normally a spectator poking at it, but it is also
    // what a scorer sees when they mistype — either way it belongs in the record.
    if (!r.ok) clog.warn(`rejected ${req.method} ${req.url} — ${r.setup ? 'no scorer PIN set yet' : r.locked ? 'PIN locked out' : 'wrong or missing scorer PIN'}`, { path: req.url, ip: clientIp(req), locked: r.locked, setup: !!r.setup })
    req._pinDenial = r
    return r.ok
  }
  const denyPin = (res, req) => {
    const r = (req && req._pinDenial) || {}
    if (r.locked) {
      const secs = Math.ceil(r.retryAfterMs / 1000)
      res.setHeader('Retry-After', String(secs))
      return sendJson(res, 429, { error: `too many wrong PINs — try again in ${secs}s`, retryAfterMs: r.retryAfterMs })
    }
    // 403 like any PIN refusal — the tablet app opens its PIN pad on exactly that — but saying what
    // is actually missing, and flagged, so the console can show its setup screen instead.
    if (r.setup) return sendJson(res, 403, { error: PIN_SETUP_MSG, pinSetup: true })
    return sendJson(res, 403, { error: 'scorer PIN required' })
  }
  // MANDATORY PIN (system-12). On a real boot (loadConfig) the board must have a scorer PIN: its AP
  // passphrase is on the panel as a QR, so "no PIN" means anyone in the hall can score, or halt the
  // board. A board that has none — every board on the day this shipped, the C0270 included — does
  // not lock anyone out: it refuses writes from the Wi-Fi with PIN_SETUP_MSG until the first
  // operator sets one, which needs no PIN (POST /api/settings with a valid scorerPin), and the
  // console puts a "Set a scorer PIN" screen in front of everything until then. The cable is
  // exempt as always. Off for a hand-built test config, which keeps the old open no-PIN board.
  function pinSetup() {
    return !!pinMandatory && !(settings && settings.values.scorerPin)
  }
  // The PIN as one requester sees it, for /api/status. `pinRequired` is per requester: true when
  // this client's writes need a PIN — never for a cable-trusted one, which is how the tablet app
  // (1.1.x reads exactly this) shows no padlock and dims nothing on the cable. `pinTrust` says
  // why: 'cable', or null. `pinConfigured` is the board's own fact — a PIN exists — for a console
  // that has to word Settings ▸ Access right whatever its own connection is.
  // `pinSetup` (and `pinMandatory`): the board must have a PIN and has none yet — writes from the
  // Wi-Fi are refused until one is set, so `pinRequired` is true there too (the app shows its
  // padlock), while the cable is told it needs none and gets the setup only as a reminder.
  function pinView(req) {
    const configured = !!(settings && settings.values.scorerPin)
    const trust = trustOf(req)
    const setup = pinSetup()
    return { pinRequired: (configured || setup) && !trust, pinTrust: trust, pinConfigured: configured, pinMandatory: !!pinMandatory, pinSetup: setup }
  }
  // The same for /api/settings. `pinSet` keeps the meaning every shipped client gives it — "this
  // board will ask you for a PIN" — so the tablet app's start-up lock (it reads pinSet and nothing
  // else) stays down on the cable. Whether one exists at all is `pinConfigured`.
  //
  // NOT pinRequired: during the setup there is no PIN anyone could type, and the app's start-up
  // screen — the only thing that reads pinSet — has no way past it but a PIN. Answering true there
  // would trap the first operator behind it; false lets them through to the PIN pad (which says
  // where to set one) and to Settings.
  function pinSettingsView(req) {
    const v = pinView(req)
    return { pinSet: v.pinConfigured && !v.pinTrust, pinTrust: v.pinTrust, pinConfigured: v.pinConfigured, pinMandatory: v.pinMandatory, pinSetup: v.pinSetup }
  }
  // Ephemeral display countdown (timeout 30s / set interval / side switch). Owned here
  // so it reaches every surface from ONE source: the control UI banner, the
  // /mockledbox mirror (via /api/board), AND the physical LedBox (pushed once a second
  // by the ticker below). Not part of the board liveState — a transient overlay.
  let countdown = null // { label, endsAt } | null
  let cdTicker = null
  // Read-only, and it has to stay that way: this is reached from the open GET /api/board that
  // web/mockledbox.html polls twice a second. It used to reap an expired countdown itself with a
  // bare stopCountdown() — which defaults expired=false — so a poll landing on the zero-crossing
  // nulled the countdown, killed the ticker, and swallowed the end-of-timeout horn: the referee
  // got no buzzer and the later POST /api/countdown/stop {expired:true} hit the `if (!countdown)`
  // guard. The 1s ticker below is the only thing that knows the clock genuinely ran out, so it
  // is the only thing allowed to end one.
  // `link` says a linked eScoresheet started it ('timeout' | 'interval'), null for the console's.
  function countdownView() {
    if (!countdown) return null
    const remainingMs = countdown.endsAt - Date.now()
    if (remainingMs <= 0) return null
    return { label: countdown.label, remainingMs, link: countdown.link }
  }
  // `side` rides along with `team` so the break screen can size the name with the SAME per-side
  // ceiling the operator set for the scoreboard — a name that is 24px while play is on should not
  // drop to the layout's hard-coded 15 the moment that team calls a timeout.
  // `link` is the break of a linked match that started it (see watchLinkedMatch). Returns the
  // countdown itself: whoever started it can later tell whether it is still the one running.
  function startCountdown(seconds, label, content = 'full', team = '', side = null, { link = null } = {}) {
    clog.info(`countdown started: ${label || '(no label)'} ${seconds}s${link ? ' (linked match)' : ''}`, { seconds, label: String(label || ''), content, team: String(team || ''), side, link })
    countdown = { label: String(label || ''), content, team: String(team || ''), side, link, endsAt: Date.now() + seconds * 1000 }
    overlayChanged()
    if (cdTicker) clearInterval(cdTicker)
    const tick = () => {
      const remainingMs = countdown ? countdown.endsAt - Date.now() : -1
      if (remainingMs <= 0) { stopCountdown({ expired: true }).catch(() => {}); return }
      // Best-effort push to the physical board (no-op when not ready / no method).
      if (ledbox && typeof ledbox.pushCountdown === 'function') {
        ledbox.pushCountdown(Math.ceil(remainingMs / 1000), countdown.label, { content: countdown.content, team: countdown.team, side: countdown.side }).catch(() => {})
      }
    }
    const started = countdown
    tick()
    cdTicker = setInterval(tick, 1000)
    // Don't let this daemon-side timer keep the process (or a test) alive.
    if (cdTicker.unref) cdTicker.unref()
    return started
  }
  // expired=true means the clock reached zero (time's up); false is a manual skip. Guarded so
  // that whichever of {server tick, client /stop} fires first wins — the other is a no-op, so
  // the horn sounds exactly once.
  //
  // `repaint: false` is for the callers that are about to put the idle clock up (Show clock, the
  // game menu's Clock and Delete): the countdown has to END first — its 1 s ticker re-asserts the
  // break screen and knocks `_idle` off on every tick, so a clock requested over a running warm-up
  // was gone within a second — but going back to the match on the way would flash the scoreboard.
  // Such a stop also leaves a pending pre-match as it is: the hall asked for the clock, not the game.
  //
  // Returns a promise that settles once the panel has left the break screen, so a caller can put
  // the clock up after it rather than race it. Never rejects.
  function stopCountdown({ expired = false, repaint = true } = {}) {
    if (!countdown) return Promise.resolve(false)
    clog.info(expired ? 'countdown reached zero' : 'countdown skipped', {
      expired, label: countdown.label, horn: !!(expired && opt('hornOnCountdownEnd')), repaint, prematch, link: countdown.link,
    })
    countdown = null
    overlayChanged()
    if (cdTicker) { clearInterval(cdTicker); cdTicker = null }
    const cleared = ledbox && typeof ledbox.pushCountdown === 'function'
      ? Promise.resolve(ledbox.pushCountdown(null, '', { repaint })).catch(() => {})
      : Promise.resolve()
    if (expired && opt('hornOnCountdownEnd') && ledbox && typeof ledbox.horn === 'function') {
      ledbox.horn().catch(() => {})
    }
    // The warm-up of a pre-match ran out (or was skipped): the match is on.
    if (repaint && prematch) return cleared.then(() => beginMatch(expired ? 'warm-up over' : 'warm-up stopped')).catch(() => true)
    return cleared.then(() => true)
  }
  // Leave the pre-match: clear the flag, rewrite the resume slot without it, and make sure the 0-0
  // scoreboard is what the panel shows (after a countdown, pushCountdown(null) has already painted
  // it and `_idle` is off; from the held clock, lifting idle repaints from the state the client
  // holds). Not undoable — see `prematch` above. Returns whether there was a pre-match to leave.
  async function beginMatch(reason) {
    if (!prematch) return false
    prematch = false
    prematchGameId = null
    clearUndo()
    try {
      const state = manualSource ? manualSource.getState() : null
      if (state) resume.save(activeSport(), state, nowStamp(), { prematch: false, gameId: currentGameId() })
    } catch (e) { log.error('resume', `save failed: ${e && e.message}`, e) }
    clog.info(`match started from the pre-match clock (${reason})`, { reason })
    if (ledbox && ledbox._idle && typeof ledbox.showIdle === 'function') await ledbox.showIdle(false)
    return true
  }
  // Any path that replaces the game on the board (New, Continue, Delete, a LAN link) drops a
  // pending pre-match without painting anything — that path paints whatever it puts up itself.
  const dropPrematch = (why) => {
    if (!prematch) return
    prematch = false
    prematchGameId = null
    clog.info(`pre-match dropped (${why})`, { why })
  }
  // Adopting the console's wall clock when we have no uplink — see clockSync.js for why this
  // exists at all. `isBusy` is the gate that keeps a clock jump away from anything that measures
  // an interval with Date.now(): a live countdown deadline (above) and a match mid-record.
  // Injectable so a test never reaches for `sudo date` on the machine running it.
  const clockSync = clockSyncIn || new ClockSync({
    isBusy: () => countdown !== null || history.current !== null,
    // A countdown is what a jump would break on screen; a held match only defers small corrections.
    isTiming: () => countdown !== null,
  })
  // The season's home games, downloaded whenever there is an uplink and kept in data/schedule.json
  // (see seasonSchedule.js) — GET /api/schedule is served from that copy. Injectable so a test can
  // point it at a local fake instead of the network. The clock hook refreshes it the moment NTP
  // syncs, which is also the moment an uplink has appeared.
  const clockTrusted = () => (typeof clockSync.trusted === 'function' ? clockSync.trusted() : false)
  const schedule = scheduleIn || new SeasonSchedule({ file: path.resolve(stateHome, 'schedule.json'), trusted: clockTrusted })
  const offTrusted = typeof clockSync.onTrusted === 'function' && typeof schedule.onClockTrusted === 'function'
    ? clockSync.onTrusted(() => schedule.onClockTrusted())
    : () => {}
  // Which of today's games the pre-match on the board belongs to (the console sends its id with the
  // schedule tap; the automatic pre-match sets it). null = unknown — then the names decide.
  let prematchGameId = null
  // Tonight's home game, suggested to the console (see autoPrepare.js). Its clock probe awaits a fresh NTP answer, since
  // nothing else polls it on a board with no console open. `autoIn` lets a test replace the clock,
  // the probe and the tick with its own.
  const autoOpts = autoIn || {}
  const autoPrepare = new AutoPrepare({
    file: path.resolve(stateHome, 'autoprepare.json'),
    now: autoOpts.now || (() => Date.now()),
    trusted: autoOpts.trusted || (async () => {
      if (typeof clockSync.synchronized === 'function') await clockSync.synchronized().catch(() => null)
      return clockTrusted()
    }),
    enabled: () => opt('autoPrepare') !== false,
    games: (date) => (typeof schedule.gamesFor === 'function' ? schedule.gamesFor(activeSport()) : []).filter((g) => g.date === date),
    boardFree: (game) => autoBoardFree(game, autoOpts.now ? autoOpts.now() : Date.now()),
    tickMs: autoOpts.tickMs,
  })
  // The suggestion as the console should see it NOW: the 30 s tick decided it, and a pre-match, a
  // countdown or a linked match that began since takes it off at once rather than up to 30 s later.
  const liveSuggestion = () => {
    const list = autoPrepare.suggestion
    if (!list.length || prematch || countdown || sourceManager.status.mode === 'lan') return []
    return list
  }
  // The KSCW match sheet for the game on the board (gameSheet.js) — roster for the scorer to copy.
  const currentGameId = () => history.gameId ?? (prematch ? prematchGameId : null)
  // Kickoff of the game on the board (epoch ms), for T-mm:ss. Null for a game not from the schedule.
  const kickoffOfGame = () => {
    const id = currentGameId()
    const g = id != null && typeof schedule.game === 'function' ? schedule.game(id) : null
    return g ? GameSheet.kickoff(g) : null
  }
  if (ledbox) ledbox.kickoffAt = kickoffOfGame
  const gameSheet = gameSheetIn || new GameSheet({
    file: path.resolve(stateHome, 'gamesheet.json'),
    trusted: clockTrusted,
    // No PIN on the board = the roster could never be shown, so it is never fetched either.
    enabled: () => opt('liveScoring') === 'kscw' && !!(settings && settings.values.scorerPin),
    currentGame: () => {
      const id = currentGameId()
      return id != null && typeof schedule.game === 'function' ? schedule.game(id) : null
    },
  })
  if (background) {
    if (typeof schedule.start === 'function') schedule.start()
    autoPrepare.start()
    gameSheet.start()
  }
  // Which game the score on the board belongs to, for livePush's `game-<id>` row (liveFixture.js),
  // asked with every state the board publishes:
  //   - a linked OpenVolley match: its match number (liveState.game_n) looked up in the season copy,
  //     and nothing else — the schedule game the board was set up for before the link is a
  //     different match. OpenVolley's team A is whoever the scorer entered first, so the names
  //     decide who is home;
  //   - otherwise the schedule game the board was set up for (currentGameId). The schedule start
  //     put home on the LEFT, so the state's `ends_swapped` knows where home is when the names
  //     alone cannot tell.
  // null = unscheduled: the board's own channel only. A KSCW-vs-KSCW game is a `games` row per team;
  // the season copy holds the home team's (type 'home'), so that is the id the game is published
  // under, once — the away team's copy is not written (see the derby note in README).
  // The last game found is kept, so a late game is not dropped mid-match when the copy prunes it
  // after midnight.
  let lastFixtureGame = null
  function liveFixture(state) {
    const sport = activeSport()
    const keep = (g) => { if (g) lastFixtureGame = g; return g }
    if (sourceManager.status.mode === 'lan') {
      const n = state && state.game_n != null ? String(state.game_n).trim().replace(/^[a-z]+_/i, '') : ''
      if (!n) return null
      const g = (typeof schedule.gameByNumber === 'function' ? schedule.gameByNumber(n, { sport }) : null)
        || (lastFixtureGame && lastFixtureGame.number === n ? lastFixtureGame : null)
      return g ? fixtureOf(keep(g), { homeStartsLeft: false }) : null
    }
    const id = currentGameId()
    if (id == null) return null
    const g = (typeof schedule.game === 'function' ? schedule.game(id) : null)
      || (lastFixtureGame && Number(lastFixtureGame.id) === Number(id) ? lastFixtureGame : null)
    return g ? fixtureOf(keep(g), { homeStartsLeft: true }) : null
  }
  // The hall's internet and its Wi-Fi login (see hallLogin.js). Probed every minute while it is
  // not online, every ten when it is — only on a real boot, like the schedule: a test's hand-built
  // config leaves the watch off, and points the probe at a fake portal (or nowhere) when it asks.
  const uplink = uplinkIn || new Uplink({
    file: path.resolve(stateHome, 'uplink.json'),
    probeUrl: uplinkOptions.probeUrl,
    portalUrl: uplinkOptions.portalUrl,
  })
  if (uplinkWatch) uplink.start()
  // The hall's login page itself, opened on the tablet and walked by the board (portalProxy.js):
  // the way through when the scripted login above cannot get the portal to answer.
  const portalProxy = new PortalProxy({ uplink, portalUrl: uplinkOptions.portalUrl })
  // For the hall login routes below.
  const fixClockFrom = (body) => (body && Number.isFinite(Number(body.epochMs))
    ? () => clockSync.setFromConsole(Number(body.epochMs), { evenIfBusy: true })
    : null)
  const errKey = (msg) => Object.keys(UPLINK_ERR).find((k) => UPLINK_ERR[k] === msg) || 'other'

  // Put the wall clock on the panel and keep it there (see LedboxClient.showIdle's `screen`). A
  // running countdown is ended first (quietly, see stopCountdown's `repaint`): left running, its
  // ticker took the panel back to the break screen within a second.
  const holdClock = async () => {
    await stopCountdown({ expired: false, repaint: false })
    if (ledbox && typeof ledbox.showIdle === 'function') await ledbox.showIdle(true, { screen: 'clock' })
  }

  // The pre-match: the names and the time until the warm-up or the start. A 0-0 this early reads as
  // a match begun.
  const holdPrematchScreen = async () => {
    await stopCountdown({ expired: false, repaint: false })
    if (ledbox && typeof ledbox.showIdle === 'function') await ledbox.showIdle(true, { screen: 'auto' })
  }

  // --- the scorer laptop's relay ------------------------------------------------------------
  // Where the Link tab's match list comes from, and what /api/link subscribes to. In order:
  //   1. Settings ▸ Scorer laptop address (`relayAddress`) — what the operator typed tonight
  //   2. RELAY_URL / RELAY_HTTP_URL from .env — a per-board deploy default
  //   3. the default ws://127.0.0.1:8080 (the board itself — a relay running on the same box)
  // and when none of those answers, a short search of the board's own networks (relayAddress.js
  // discoverRelays), if this boot allows it. The relay that answered the list is the one a link
  // subscribes to, so a laptop found by the search is linked without anyone typing its address.
  const rlog = log.child('relay')
  let activeRelay = null // { wsUrl, httpUrl, source } — the relay that last answered the list
  let scanning = null    // the discovery in flight, shared by concurrent refreshes
  let lastScan = null    // { at, found, subnets, ms } — reused for SCAN_REUSE_MS
  const SCAN_REUSE_MS = 20000
  // The desktop relay's HTTP port (5173); a test moves it off whatever this machine runs there.
  const httpOpts = relayDesktopPort ? { desktopPort: relayDesktopPort } : {}
  const discoverImpl = typeof relayDiscover === 'function' ? relayDiscover
    : () => discoverRelays({ own: relayDiscovery !== 'all' })
  const discoveryOn = ['own', 'all', true].includes(relayDiscovery) || typeof relayDiscover === 'function'
  const configuredRelay = () => {
    const addr = opt('relayAddress')
    if (addr) return { wsUrl: relayWsUrl(addr), httpOverride: '', source: 'settings' }
    if (relayUrl || relayHttpUrl) return { wsUrl: relayUrl || '', httpOverride: relayHttpUrl || '', source: relayUrlExplicit ? 'env' : 'default' }
    return null
  }
  const discover = () => {
    if (scanning) return scanning
    if (lastScan && Date.now() - lastScan.at < SCAN_REUSE_MS) return Promise.resolve(lastScan)
    rlog.info('looking for the scorer laptop on this board\'s networks')
    scanning = Promise.resolve()
      .then(() => discoverImpl())
      .then((r) => {
        lastScan = { at: Date.now(), found: (r && r.found) || [], subnets: (r && r.subnets) || [], ms: (r && r.ms) || 0 }
        const where = lastScan.subnets.map((p) => `${p}.x`).join(', ') || 'no private network'
        if (lastScan.found.length) rlog.info(`found ${lastScan.found.length} scorer laptop(s) on ${where}: ${lastScan.found.map((f) => relayHostLabel(f.wsUrl)).join(', ')}`, { found: lastScan.found, ms: lastScan.ms })
        else rlog.warn(`no scorer laptop answered on ${where}`, { subnets: lastScan.subnets, ms: lastScan.ms })
        return lastScan
      })
      .catch((err) => {
        rlog.error(`the network search failed: ${err.message}`, { error: err.message })
        lastScan = { at: Date.now(), found: [], subnets: [], ms: 0, error: err.message }
        return lastScan
      })
      .finally(() => { scanning = null })
    return scanning
  }
  // A changed address makes everything learned about the old one meaningless.
  const forgetRelay = () => { activeRelay = null; lastScan = null }
  // The relay a link subscribes to. GET /api/matches needs no PIN, so whatever it last found must
  // not decide on its own where a PIN-guarded link goes. Each listed match carries `relay` (the
  // host:port that listed it); the console sends it back with the link, and it must name a relay
  // the board knows — the configured one or the one that answered the list — or the link is
  // refused with "refresh". A caller that sends no `relay` gets the address the operator set
  // (Settings, or RELAY_URL in .env), and a laptop found by the search only when nothing was set.
  // Resolves { wsUrl, source } or { error }.
  const linkRelay = (wanted) => {
    const conf = configuredRelay()
    const known = []
    if (conf && conf.wsUrl) known.push({ wsUrl: conf.wsUrl, source: conf.source })
    if (activeRelay && activeRelay.wsUrl && !known.some((k) => k.wsUrl === activeRelay.wsUrl)) known.push({ wsUrl: activeRelay.wsUrl, source: activeRelay.source })
    if (wanted != null && wanted !== '') {
      const w = String(wanted).slice(0, 300)
      const hit = known.find((k) => relayHostLabel(k.wsUrl) === w)
      return hit || { error: `The scorer laptop at ${w.replace(/[^\w.:-]/g, '').slice(0, 80)} is no longer the one this board is listing from — tap Refresh and link again` }
    }
    if (conf && conf.wsUrl && conf.source !== 'default') return { wsUrl: conf.wsUrl, source: conf.source }
    if (activeRelay && activeRelay.wsUrl) return { wsUrl: activeRelay.wsUrl, source: activeRelay.source }
    if (conf && conf.wsUrl) return { wsUrl: conf.wsUrl, source: conf.source }
    return { error: 'No scorer laptop to link to — refresh the match list, or set its address in Settings' }
  }

  // A linked match's end, deletion and un-end, on the panel. Before this the board stayed on the
  // linked match's last score whatever the scorer did, with the console still reporting 'lan'.
  //   ended   -> the result screen (winner, sets); the clock when the board has no result layout
  //   resumed -> the scorer undid the end: back to the live scoreboard
  //   gone    -> unlinked; the clock, unless the result is already up (ending a match and then
  //              deleting it is the normal order, and the result should outlast the delete)
  //
  // And the scorer's breaks, on the board's own countdowns (LanSource 'timeout-start' …), through
  // the same startCountdown / stopCountdown the console's taps reach via /api/countdown — so the
  // break screen, its label, the sport's own lengths (Settings) and the end horn are exactly what a
  // hand-started break gets. Each is timed from the moment the board sees it. `linked` is the
  // countdown this link started, and a link edge only ever ends THAT one: a skip, a warm-up or a
  // timeout the operator started over it since is the operator's call, and the laptop's end of its
  // own break must not take it down.
  // How the linked match is doing, for the console's Live tag and Link button:
  // connecting (no score yet) | live | lost (the relay went away, retrying) | ended.
  let linkState = null
  // Where the linked match comes from, for the console and the cloud follow below: 'lan' (a scorer
  // laptop, linked on the Link tab), 'board' (the board's own OpenVolley, followed by itself) or
  // 'cloud' (OpenVolley's server, linked on the Link tab or followed with OpenVolley online on).
  let linkKind = null
  // The match number each match was listed under (GET /api/matches), so a link to a match whose
  // live state carries no game_n still finds its game's own live row (linkedView.js). Bounded.
  const listedGames = new Map()
  const rememberListedGame = (id, n) => {
    const g = cleanGameNumber(n)
    if (!id || !g) return
    listedGames.delete(id)
    listedGames.set(id, g)
    if (listedGames.size > 50) listedGames.delete(listedGames.keys().next().value)
  }
  // A LanSource for a linked match, as every link path makes it: the panel mirrored by Settings ▸
  // Scorer sits behind the board, asked on every state (see lanSource.js, so the console can switch
  // it mid-match), the PIN offered with the subscription when the operator gave one, the listed
  // match number.
  // code / codeConfirmed: a link by scoreboard code (linkByCode below).
  const linkedSource = (relayUrl, matchId, { pin = null, code = null, codeConfirmed = false } = {}) => new LanSource({
    relayUrl, matchId, reconnectMs, pin,
    ...(code ? { code, codeConfirmed, codeOptions: followCodeOptions } : {}),
    // OpenVolley's sides are the scorer's own (their left on the tablet is team A's side when
    // side_a is 'left'). Behind the board — the default — the scorer's left is the panel's right,
    // so the panel turns them round; facing the board, they are the panel's as they come.
    mirror: () => (opt('orientation') || 'behind') !== 'front',
    gameNumber: listedGames.get(matchId) || null,
  })
  // How long a break that was already running when the link began still has to go, from the
  // match's own start of it (LanSource `late`). null = leave it off the panel: the start is not
  // known, the board's own clock is not to be trusted, or the break is already over by it. A start
  // a little in the future (the scorer device's clock ahead of the board's) counts as now.
  const lateRemaining = (seconds, { startedAt = null } = {}) => {
    if (startedAt == null || !clockTrusted()) return null
    const left = seconds * 1000 - Math.max(0, Date.now() - startedAt)
    return left >= 1000 ? left / 1000 : null
  }
  const watchLinkedMatch = (lan, matchId) => {
    const mine = () => sourceManager.active === lan
    let scored = false
    linkState = 'connecting'
    lan.on('status', (s) => { if (mine() && linkState !== 'ended') linkState = s !== 'open' ? 'lost' : scored ? 'live' : 'connecting' })
    lan.on('state', () => { if (mine() && linkState !== 'ended') { scored = true; linkState = 'live' } })
    lan.on('match-ended', () => { if (mine()) linkState = 'ended' })
    lan.on('match-resumed', () => { if (mine()) linkState = 'live' })
    let linked = null
    // Only for a sport whose eScoresheet is known to publish its breaks (sports.js `linkBreaks`),
    // only when Settings wants a countdown for that break at all, and never over a screen the
    // operator put up by hand (Show clock, the names): the linked score already waits behind it.
    const startLinked = (kind, setting, what, start) => {
      if (!mine() || getSport(activeSport()).linkBreaks !== true) return
      if (opt(setting) === false) { clog.info(`linked match ${matchId}: ${what} — no countdown (off in Settings)`, { matchId, kind }); return }
      if (ledbox && ledbox._idle) { clog.info(`linked match ${matchId}: ${what} — no countdown over the idle screen the operator chose`, { matchId, kind }); return }
      clog.info(`linked match ${matchId}: ${what} — countdown on the board`, { matchId, kind })
      linked = start()
    }
    // A break already running when the link began (`late`, see lanSource.js): resumed from the
    // match's own start, or left off when that cannot be told. Never the full length again.
    const lengthOf = (kind, full, info) => {
      if (!info || !info.late) return full
      const left = lateRemaining(full, info)
      clog.info(`linked match ${matchId}: a ${kind} was already running when the link began — ${left == null ? (info.startedAt == null ? 'its start is not known' : clockTrusted() ? 'it is over by its own start' : 'the board\'s clock is not set') + ', so no countdown' : `${Math.round(left)} s of ${full} left by its own start`}`, { matchId, kind, startedAt: info.startedAt ?? null, left })
      return left
    }
    lan.on('timeout-start', (state, info = {}) => {
      const { side = null } = info
      // The team's name on the break screen, resolved against the state on the board exactly as
      // /api/countdown resolves a console tap's `side`.
      let team = ''
      if (side) { const v = toLeftRight(state); team = side === 'left' ? v.leftName : v.rightName }
      const seconds = lengthOf('timeout', Number(opt('timeoutSeconds')) || 30, info)
      if (seconds == null) return
      startLinked('timeout', 'countdownOnTimeout', `timeout${team ? ` ${team}` : ''} on the eScoresheet`,
        () => startCountdown(seconds, 'TIME OUT', 'full', team, side, { link: 'timeout' }))
    })
    // No swap first, unlike the console's interval: the set_end state already has the next set's
    // ends, so the break screen shows the set score the right way round.
    lan.on('interval-start', (state, info = {}) => {
      const seconds = lengthOf('set interval', Number(opt('setIntervalSeconds')) || 180, info)
      if (seconds == null) return
      startLinked('interval', 'countdownOnSetInterval', 'set ended on the eScoresheet',
        () => startCountdown(seconds, 'INTERVAL', 'sets', '', null, { link: 'interval' }))
    })
    // A substitution on the eScoresheet: WECHSEL 12 ⇄ 7 on the announcement screen for a few
    // seconds (Settings ▸ Display ▸ Substitutions on the board, boardNotices.js subNoticeLines). The
    // full-panel announcement the change of ends already uses, rather than a corner of the
    // scoreboard: the C0270's vendor layout has no free section for it, a substitution is made while
    // play is stopped, and "12 ⇄ 7" has to read from the far end of the hall. Several at once (a
    // double substitution) are one screen each, one after the other, and the board then goes back
    // to the score. Not over a countdown, the idle screen, the result or a panel test, not for a match
    // that is over, never for a libero replacement (LanSource never reports one).
    lan.on('substitution', (state, { subs = [] } = {}) => {
      if (!mine() || activeSport() !== 'volleyball') return
      const mode = opt('subNotice') || 'all'
      if (mode === 'off') return
      const language = opt('language') || 'en'
      const screens = subs.map((x) => ({ x, lines: subNoticeLines(x, { language, numbersOnly: mode === 'numbers' }) })).filter((y) => y.lines)
      if (!screens.length) {
        clog.info(`linked match ${matchId}: substitution — no notice (${mode === 'numbers' ? 'no shirt numbers' : 'no team to name'})`, { matchId, subs: subs.length })
        return
      }
      // Each screen 3 s; a long batch shorter each, never past about 9 s in all.
      const ms = Math.round(Math.max(2, Math.min(3, 9 / screens.length)) * 1000)
      const free = () => mine() && !countdown && !(ledbox && (ledbox._idle || ledbox._test)) &&
        !(ledbox && ledbox.resultLayout && ledbox.currentLayout === ledbox.resultLayout) && !(lan.over)
      if (!free()) { clog.info(`linked match ${matchId}: substitution — no notice over the screen that is up`, { matchId, countdown: !!countdown }); return }
      for (const { x, lines } of screens) {
        clog.info(`linked match ${matchId}: substitution notice ${lines.join(' ')}`, { matchId, side: x.side, numbers: !!(x.playerOut && x.playerIn) })
        if (ledbox && typeof ledbox.showMessage === 'function') {
          ledbox.showMessage(lines.join(' '), { ms, lines, color: x.color ? teamRgb(x.color) : undefined, when: free }).catch(() => {})
        }
      }
    })
    lan.on('pin-refused', ({ code } = {}) => { if (mine()) clog.warn(`linked match ${matchId}: the relay refused the match PIN (${code}) — following without it, substitutions counted by the board`, { matchId, code }) })
    const endLinked = (kind) => {
      const cd = linked
      if (!mine() || !cd || cd.link !== kind) return
      linked = null
      if (countdown !== cd) return // already over: ran out (horn and all), skipped, or replaced
      const leftMs = cd.endsAt - Date.now()
      const ranOut = leftMs <= LINK_END_GRACE_MS
      clog.info(`linked match ${matchId}: ${kind} over on the eScoresheet with ${Math.max(0, Math.ceil(leftMs / 1000))}s left on the board — ${ranOut ? 'time\'s up' : 'ended early'}`, { matchId, kind, leftMs, ranOut })
      stopCountdown({ expired: ranOut })
    }
    lan.on('timeout-end', () => endLinked('timeout'))
    lan.on('interval-end', () => endLinked('interval'))
    lan.on('match-ended', async (state) => {
      if (!mine()) return
      // Whatever break is on the board is over with the match (the deciding set's interval above
      // all) — quietly, and without going back to the scoreboard first: its 1 s ticker would put
      // the break screen back over the result, and a repaint on the way would flash the score.
      linked = null
      await stopCountdown({ expired: false, repaint: false })
      const lines = resultFromLiveState(state)
      const clean = lines && { winner: resultLine(resultWinnerLine(resultLine(lines.winner, 60), state), 60), score: resultLine(lines.score, 24), history: resultLine(lines.history, 60) }
      let shown = false
      try { shown = !!(clean && ledbox && typeof ledbox.showResult === 'function' && await ledbox.showResult(clean)) } catch { shown = false }
      if (!shown) { try { await holdClock() } catch { /* the log has it */ } }
      clog.info(`linked match ${matchId} ended — ${shown ? `result screen: ${clean.winner} ${clean.score}` : 'board on the clock (no result screen)'}`, { matchId, result: clean || null, shown })
    })
    lan.on('match-resumed', async () => {
      if (!mine()) return
      clog.info(`linked match ${matchId} is live again (the scorer undid the end)`, { matchId })
      try {
        if (ledbox && ledbox.resultLayout && ledbox.currentLayout === ledbox.resultLayout && typeof ledbox.clearResult === 'function') await ledbox.clearResult()
        // Lifting idle repaints the scoreboard from the client's last state (the live one).
        if (ledbox && typeof ledbox.showIdle === 'function') await ledbox.showIdle(false)
      } catch (err) { clog.warn(`could not put the live score back: ${err.message}`, { matchId, error: err.message }) }
    })
    lan.on('match-gone', async () => {
      if (!mine()) return
      const resultUp = !!(ledbox && ledbox.resultLayout && ledbox.currentLayout === ledbox.resultLayout)
      clog.warn(`linked match ${matchId} was deleted by the scorer — unlinked, board ${resultUp ? 'keeps the result' : 'on the clock'}`, { matchId, resultUp })
      sourceManager.clear('the linked match was deleted')
      overlayChanged() // clear() emits no state: the scorebug would keep the deleted match
      if (!resultUp) { try { await holdClock() } catch { /* the log has it */ } }
    })
  }

  // --- following a match by its scoreboard code (followCode.js) --------------------------------------
  // The scorer's Match ▸ Show on a scoreboard gives a short read-only code. With it the board finds the
  // match on the relay its scorer uses — OpenVolley's cloud from any network (so the tablet no longer
  // has to share the board's internet), the board's own OpenVolley, or a scorer laptop — and follows it
  // through the same LanSource as every other link: mirror, the substitution count, the set history,
  // SATZBALL / WECHSEL, the result screen and livePush all work as for a link by match. The code is
  // kept on disk (0600) for a reconnect or a bridge restart until it ends, and never logged: a line
  // names it by its ref (followCode.js codeRef), as OpenVolley's relays do.
  const followCodeStore = new FollowCodeStore({ file: path.resolve(stateHome, 'follow-code.json') })
  // Anything else driving the board (a match linked by hand, the console, an unlink) ends the follow.
  sourceManager.on('source', (src) => { if (!(src && src.byCode)) followCodeStore.clear() })
  // What became of the last code link once it is over, for the console's status line:
  // { state: 'ended' | 'not-found' | 'rate-limited' | 'unsupported', relay, at, retryAt }.
  let codeOutcome = null
  const CODE_OUTCOME_SHOWN_MS = 30 * 60 * 1000
  let codeRelayNow = null // the relay kind of the running code link
  const boardRunsOpenVolley = () => boardOpenVolley || !!(hardware && hardware.present) || !!localRelayUrl
  const codeRelays = () => [cloudWs ? 'cloud' : null, boardRunsOpenVolley() ? 'board' : null, 'laptop'].filter(Boolean)
  // Where a code is looked up: { relay, wsUrl, httpBases } or { status, error }.
  const codeRelayTarget = (relay, laptop) => {
    const r = relay == null || relay === '' ? 'cloud' : String(relay)
    if (r === 'cloud') {
      return cloudWs ? { relay: 'cloud', wsUrl: cloudWs, httpBases: cloudHttp ? [cloudHttp] : [] }
        : { status: 501, error: 'This board does not use OpenVolley\'s server — choose the scorer laptop or the board\'s own OpenVolley' }
    }
    if (r === 'board') {
      return boardRunsOpenVolley() ? { relay: 'board', wsUrl: LOCAL_RELAY, httpBases: relayHttpCandidates(LOCAL_RELAY, '', httpOpts) }
        : { status: 409, error: 'This board does not run OpenVolley itself' }
    }
    if (r === 'laptop') {
      const t = linkRelay(laptop)
      if (t.error) return { status: 409, error: t.error }
      const conf = configuredRelay()
      return { relay: 'laptop', wsUrl: t.wsUrl, httpBases: relayHttpCandidates(t.wsUrl, conf && conf.wsUrl === t.wsUrl ? conf.httpOverride : '', httpOpts) }
    }
    return { status: 400, error: 'unknown relay' }
  }
  // POST /api/display/lookup on the relay's HTTP side, before the panel is touched: a wrong or ended
  // code is answered at once and the board stays as it is. { ok, matchId, endsAt } | { ok: false,
  // reason, retryAfter? } | null when no HTTP side answered as one (an older relay, a WebSocket-only
  // port, no network): then the WebSocket decides.
  async function lookupCode(bases, code) {
    for (const base of bases) {
      let resp
      try {
        resp = await fetch(`${base}/api/display/lookup`, {
          method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ code }), signal: AbortSignal.timeout(5000),
        })
      } catch { continue }
      let body = null
      try { body = await resp.json() } catch { body = null }
      const ov = body && typeof body.code === 'string' ? body.code : ''
      if (resp.status === 200 && body && body.ok === true && body.matchId != null) {
        return { ok: true, matchId: safeMatchId(body.matchId), endsAt: Number(body.endsAt) > 0 ? Number(body.endsAt) : null }
      }
      if (resp.status === 404 && ov === 'OV_DISPLAY_NOT_FOUND') return { ok: false, reason: 'not-found' }
      if (resp.status === 410 && ov === 'OV_DISPLAY_ENDED') return { ok: false, reason: 'ended' }
      if (resp.status === 429) {
        const wait = Number(resp.headers.get('retry-after')) || Number(body && body.retryAfter) || 60
        return { ok: false, reason: 'rate-limited', retryAfter: Math.min(3600, Math.max(5, Math.round(wait))) }
      }
    }
    return null
  }
  const CODE_REFUSAL = {
    'not-found': 'OpenVolley does not know this scoreboard code. Check it, and the relay: the code works on the relay the scorer uses',
    ended: 'This scoreboard code has ended. Ask the scorer for the new one (Match ▸ Show on a scoreboard)',
    'rate-limited': 'Too many tries with wrong codes from this board. Wait, then try again',
    unsupported: 'This OpenVolley does not know scoreboard codes yet',
  }
  // Follow `code` on `target`: the same steps as a link by match.
  async function linkByCode(code, target, { matchId = null, endsAt = null, confirmed = false, savedAt = Date.now(), why = '', ip = null } = {}) {
    const ref = codeRef(code)
    if (ledbox && ledbox.resultLayout && ledbox.currentLayout === ledbox.resultLayout && typeof ledbox.clearResult === 'function') await ledbox.clearResult().catch(() => {})
    if (ledbox && ledbox._idle && typeof ledbox.showIdle === 'function') await ledbox.showIdle(false)
    dropPrematch(`followed a match by its scoreboard code (${why})`)
    clog.info(`following by scoreboard code ref=${ref} on ${relayHostLabel(target.wsUrl)} (${target.relay}, ${why})`, { ref, relay: target.relay, relayUrl: target.wsUrl, matchId, ip })
    const known = confirmed || !!matchId
    const lan = linkedSource(target.wsUrl, matchId, { code, codeConfirmed: known })
    watchLinkedMatch(lan, matchId || `ref=${ref}`)
    watchCode(lan, { ref, relay: target.relay })
    linkKind = 'code'
    codeRelayNow = target.relay
    codeOutcome = null
    sourceManager.setSource(lan, { mode: 'lan', matchId })
    followCodeStore.save({ code, relay: target.relay, wsUrl: target.wsUrl, endsAt, confirmed: known, savedAt })
    return lan
  }
  // The relay's answers to the code: ok → the room is known (and remembered); final → unlinked, the
  // board on the result if it is up, else the clock (as for a deleted match). Not final (not found
  // for a while, rate-limited): the subscriber waits, the console's status line says so.
  const watchCode = (lan, { ref, relay }) => {
    lan.on('code', async (info = {}) => {
      if (sourceManager.active !== lan) return
      if (info.ok) {
        sourceManager.setMatchId(lan, info.matchId)
        followCodeStore.update({ endsAt: info.endsAt, confirmed: true })
        return
      }
      if (!info.final) return
      codeOutcome = { state: info.reason, relay, at: Date.now(), retryAt: null }
      const resultUp = !!(ledbox && ledbox.resultLayout && ledbox.currentLayout === ledbox.resultLayout)
      clog[info.reason === 'ended' ? 'info' : 'warn'](`scoreboard code ref=${ref}: ${info.reason} — unlinked, board ${resultUp ? 'keeps the result' : 'on the clock'}`, { ref, relay, reason: info.reason, resultUp })
      followCodeStore.clear()
      sourceManager.clear(`the scoreboard code: ${info.reason}`)
      overlayChanged()
      if (!resultUp) { try { await holdClock() } catch { /* the log has it */ } }
    })
  }
  // For /api/status: the running code link, else how the last one ended. Never the code itself.
  const followCodeView = () => {
    const lan = sourceManager.status.mode === 'lan' && sourceManager.active && sourceManager.active.byCode ? sourceManager.active : null
    if (lan) return { relays: codeRelays(), linked: true, state: lan.codeState, ref: lan.codeRef, relay: codeRelayNow, endsAt: lan.codeEndsAt, retryAt: lan.codeRetryAt }
    const o = codeOutcome && Date.now() - codeOutcome.at < CODE_OUTCOME_SHOWN_MS ? codeOutcome : null
    return { relays: codeRelays(), linked: false, state: o ? o.state : null, ref: null, relay: o ? o.relay : null, endsAt: null, retryAt: o && o.retryAt && o.retryAt > Date.now() ? o.retryAt : null }
  }
  // A bridge restart: the code that was followed is followed again, until it ends. Not when it has
  // run out by the board's clock (when the clock can be trusted), nor over anything else on the board.
  // (Put on `server` below, once it exists.)
  const savedFollowCode = () => !!followCodeStore.get()
  const resumeFollowCode = async () => {
    const saved = followCodeStore.get()
    if (!saved) return null
    const ref = codeRef(saved.code)
    const endsAt = saved.endsAt || (saved.savedAt ? saved.savedAt + CODE_MAX_LIFE_MS : null)
    if (endsAt && clockTrusted() && Date.now() >= endsAt) {
      clog.info(`the saved scoreboard code ref=${ref} has run out — not followed again`, { ref })
      followCodeStore.clear()
      return null
    }
    if (sourceManager.status.mode !== 'idle') {
      clog.info(`the saved scoreboard code ref=${ref} is not followed again: something else is on the board`, { ref, mode: sourceManager.status.mode })
      followCodeStore.clear()
      return null
    }
    let target
    if (saved.relay === 'cloud') target = cloudWs ? { relay: 'cloud', wsUrl: cloudWs } : null
    else if (saved.relay === 'board') target = boardRunsOpenVolley() ? { relay: 'board', wsUrl: LOCAL_RELAY } : null
    else target = { relay: 'laptop', wsUrl: saved.wsUrl }
    if (!target) { followCodeStore.clear(); return null }
    await linkByCode(saved.code, target, { endsAt: saved.endsAt, confirmed: saved.confirmed, savedAt: saved.savedAt, why: 'restored after a restart' })
    return { ref, relay: target.relay }
  }

  // Named rather than inline so the appliance can hand the SAME handler to an https.Server and
  // serve both listeners from one implementation. Everything per-request (res._cors, the timing
  // log) is resolved inside here, so a second transport needs no special-casing at all.
  const handler = async (req, res) => {
    // Every request is timed and recorded once it completes. GETs are polled about once a
    // second by every open tab, so they sit at `debug`; anything that mutates the board, and
    // anything that failed, is `info` or louder.
    const started = Date.now()
    // Resolved once per request and read by send() below, so every response — including the SSE
    // stream and the log export — answers with the same origin decision.
    res._cors = corsHeaders(req)
    res.on('finish', () => {
      const ms = Date.now() - started
      const line = `${req.method} ${req.url} → ${res.statusCode} (${ms}ms)`
      const data = { method: req.method, path: req.url, status: res.statusCode, ms, ip: clientIp(req) }
      if (res.statusCode >= 500) clog.error(line, data)
      else if (res.statusCode >= 400) clog.warn(line, data)
      else if (req.method === 'GET') clog.debug(line, data)
      else clog.info(line, data)
    })
    try {
      const url = new URL(req.url, 'http://localhost')
      const { pathname } = url

      // Before the generic OPTIONS: the login page's own preflights are answered by the proxy.
      if (portalProxy.owns(pathname)) return await portalProxy.handle(req, res, url, clientIp(req))
      const strayTo = portalProxy.stray(req, pathname, clientIp(req))
      if (strayTo) { res.writeHead(302, { Location: strayTo + url.search, 'Cache-Control': 'no-store' }); return res.end() }

      if (req.method === 'OPTIONS') return send(res, 204, null)

      if (pathname.startsWith('/api/')) return await handleApi(req, res, pathname)

      // Connectivity checks from devices joined to the board's own Wi-Fi.
      //
      // A phone or tablet on an AP asks a fixed URL whether it can reach the internet, and decides
      // what the network IS from the answer. Our 404 is the answer that means "a captive portal is
      // intercepting you": the device keeps re-probing (the board's log has one every ~3 s all
      // evening from the scorer's tablet), shows a "sign in to network" nag, and on Android is
      // liable to hold the Wi-Fi at arm's length or drift back to mobile data — which for a
      // scoring console served over that same Wi-Fi is not a cosmetic problem.
      //
      // The truthful answer for this appliance is "yes, you are connected, there is nothing to
      // sign in to", which is what each vendor's expected reply below means. There is no internet
      // out here, but nothing the tablet needs is out there either.
      if (PROBE_204.has(pathname)) return send(res, 204, null)
      if (PROBE_BODIES[pathname]) {
        const { type, body } = PROBE_BODIES[pathname]
        return send(res, 200, body, { 'Content-Type': type })
      }

      // Pretty route for the virtual-board mirror (both the correct + user-typed spelling).
      if (pathname === '/mockledbox' || pathname === '/mochledbox') {
        return serveStatic(res, '/mockledbox.html', webDir)
      }

      // Pretty route for the log viewer.
      if (pathname === '/logs') return serveStatic(res, '/logs.html', webDir)
      if (pathname === '/choose') return serveStatic(res, '/choose.html', webDir)

      // The livestream scorebug: an OBS browser source (1920x1080, transparent). Reads
      // /api/overlay/stream, so it needs no PIN and nothing else from the board.
      if (pathname === '/overlay') return serveStatic(res, '/overlay.html', webDir)

      // The tablet app (android/). Open like every read, and deliberately no PIN: /app is what a
      // fresh tablet opens in Chrome to install the app at all, and the app's self-update fetches
      // the other two with no scorer PIN to send. Nothing here is secret — the APK is signed, and
      // the app checks the signature and the sha256 before it installs anything.
      if (pathname === '/app' || pathname === '/app/' || APP_FILES[pathname]) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed', { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' })
        if (APP_FILES[pathname]) return serveAppFile(res, appDist, APP_FILES[pathname])
        return send(res, 200, appPage(readAppVersion(appDist), String(req.headers['user-agent'] || '')), {
          'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        })
      }

      // Static web UI.
      return serveStatic(res, pathname, webDir)
    } catch (err) {
      // Malformed JSON bodies are a client error, not a server crash.
      if (err instanceof SyntaxError) return sendJson(res, 400, { error: 'invalid JSON body' })
      // A tagged client error (e.g. body too large) carries its own status code.
      if (err && err.statusCode) {
        // A refused ERROR REPORT is the one refusal worth a line of its own. The console posts its
        // own faults here, so a 413 means a browser tried to tell us something went wrong and we
        // threw the message away — which is exactly the state the log was in after the
        // "tablet went black" report. The report itself is gone; the fact of it should not be.
        if (err.statusCode === 413 && req.url && req.url.startsWith('/api/logs')) {
          clog.warn('a console error report was too large to accept — the fault it described is not recorded', {
            bytes: Number(req.headers['content-length']) || null, limit: UI_LOG_MAX_BODY, ip: clientIp(req),
          })
        }
        return sendJson(res, err.statusCode, { error: err.message })
      }
      // Don't leak internal error detail to clients; log it server-side instead.
      clog.error(`request error: ${err && err.message}`, { method: req.method, path: req.url, error: err })
      return sendJson(res, 500, { error: 'internal error' })
    }
  }

  const server = http.createServer(handler)
  // Handed to the appliance so an optional https.Server can serve the identical implementation.
  server.handler = handler
  server.setHttpsOrigin = (origin, validTo = null) => { httpsOrigin = origin || null; httpsValidTo = validTo || null }

  async function handleApi(req, res, pathname) {
    // A web page open on some other device must not be able to drive the board. Both guards are
    // free for the real client: a same-origin fetch sends no Origin header at all, and every
    // caller we ship already sends `content-type: application/json`. What they stop is a page on
    // a spectator's phone POSTing /api/action — or /api/shutdown — at a board with no PIN set,
    // which is the shipped default. The Content-Type requirement is the important half: without
    // it a text/plain POST is a CORS "simple request" that succeeds with no preflight to fail.
    // HEAD is listed with GET because it is a safe method that carries no body — uptime probes and
    // curl -I were answering 415 otherwise, which reads as a broken board rather than a refused one.
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
      if (!isSameOrigin(req)) {
        clog.warn(`rejected a cross-origin ${req.method} ${pathname}`, { path: pathname, origin: String(req.headers.origin || ''), ip: clientIp(req) })
        return sendJson(res, 403, { error: 'cross-origin request refused' })
      }
      const ctype = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
      if (ctype !== 'application/json') {
        clog.warn(`rejected ${req.method} ${pathname} — Content-Type ${ctype || '(none)'}`, { path: pathname, contentType: ctype, ip: clientIp(req) })
        return sendJson(res, 415, { error: 'Content-Type: application/json required' })
      }
    }
    // A panel test on the glass gives the panel back first (see TAKES_PANEL). Behind the PIN like
    // the route itself, so a refused request cannot cut somebody's test short either.
    if (req.method === 'POST' && TAKES_PANEL.has(pathname) && ledbox && typeof ledbox.testView === 'function' && ledbox.testView()) {
      if (!pinOk(req)) return denyPin(res, req)
      await ledbox.endTest(`${pathname} took the panel`)
    }
    // GET /api/status
    if (pathname === '/api/status' && req.method === 'GET') {
      return sendJson(res, 200, status(req))
    }
    // GET /api/board — the exact section map pushed to the LedBox (1:1 mirror for the web view)
    if (pathname === '/api/board' && req.method === 'GET') {
      return sendJson(res, 200, board())
    }
    // GET /api/overlay.json — the livestream scorebug as one flat object (overlay.js): a vMix Data
    // Source, or anything else that reads JSON. Open like every read, and cross-origin as well (see
    // OVERLAY_CORS); never cached, since a stale score on a broadcast is the one thing it must not be.
    if (pathname === '/api/overlay.json' && req.method === 'GET') {
      return send(res, 200, JSON.stringify(overlayView()), {
        ...OVERLAY_CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      })
    }
    // GET /api/overlay/stream — the same object as Server-Sent Events: one frame on connect, then one
    // per change (a frame is sent only when the object actually differs). What /overlay listens to.
    // SSE for the reason /api/logs/stream is: no WebSocket dependency in production, and an
    // EventSource reconnects by itself (retry: 3 s). Capped at MAX_OVERLAY_STREAMS; past it a 503,
    // and the page polls the JSON instead.
    if (pathname === '/api/overlay/stream' && req.method === 'GET') {
      if (overlayStreams >= MAX_OVERLAY_STREAMS) {
        clog.warn(`refused an overlay stream — ${overlayStreams} already open`, { ip: clientIp(req) })
        res.setHeader('Retry-After', '30')
        return send(res, 503, JSON.stringify({ error: 'too many overlay streams — read /api/overlay.json instead' }), {
          ...OVERLAY_CORS, 'Content-Type': 'application/json; charset=utf-8',
        })
      }
      overlayStreams++
      res.writeHead(200, {
        ...res._cors, ...OVERLAY_CORS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      // Headers out now (see /api/logs/stream), and how soon to come back after a drop.
      res.write('retry: 3000\n\n')
      let last = ''
      const frame = () => {
        const json = JSON.stringify(overlayView())
        if (json === last) return
        last = json
        try { res.write(`data: ${json}\n\n`) } catch { /* client went away */ }
      }
      frame()
      overlayBus.on('change', frame)
      const keepAlive = setInterval(() => { try { res.write(': keep-alive\n\n') } catch { /* ignore */ } }, 20000)
      if (keepAlive.unref) keepAlive.unref()
      streams.add(res)
      clog.info(`overlay stream opened (${overlayStreams} open)`, { ip: clientIp(req), open: overlayStreams })
      let closed = false
      const done = () => {
        if (closed) return
        closed = true
        overlayStreams--
        clearInterval(keepAlive)
        overlayBus.off('change', frame)
        streams.delete(res)
        clog.info(`overlay stream closed (${overlayStreams} open)`, { ip: clientIp(req), open: overlayStreams })
      }
      res.on('close', done)
      req.on('error', done)
      return
    }
    // GET /api/matches
    if (pathname === '/api/matches' && req.method === 'GET') {
      return sendJson(res, 200, await listMatches())
    }
    // GET /api/system — host diagnostics: temperature, throttling, disk, memory, interfaces, and
    // whether the clock is actually synced. This is the substitute for a screen and keyboard: the
    // C0270's enclosure has no micro-HDMI cutout, so the Pi's HDMI ports cannot be reached without
    // opening the box, and the tablet running this console is the only display the board will get.
    //
    // Open, like every other read (docs/logging-DESIGN.md). See src/systemInfo.js for what is
    // deliberately excluded — the AP's SSID above all, which appears nowhere else in the API.
    // GET /api/schedule[?refresh=1] — today's home games for this board's sport, for the console's
    // "start from the schedule" list. Open like every other read; the data is public anyway. Always
    // 200: a board with no uplink is the normal case, so failure is `{ ok:false, error }` in words
    // the console can show as they are, never a 5xx.
    //
    // Served from the season copy on disk (seasonSchedule.js), so it answers in a hall with no
    // uplink; ?refresh=1 goes to Directus first. `?range=season` is the whole rest of the season:
    //   { ok, date, fetchedAt, stale, clockSynced, today:[…], upcoming:[{ date, games:[…] }] }
    // ok:true whenever a copy exists (stale:true when it is over 12 h old or this boot has not
    // fetched yet); ok:false with a plain `error` only when there is no copy at all.
    if (pathname === '/api/schedule' && req.method === 'GET') {
      const q = new URL(req.url, 'http://localhost').searchParams
      const refresh = q.get('refresh') === '1'
      // The console's own date (its tablet keeps real time): the list's "today" until the board's
      // clock can be believed — see seasonSchedule.js dateFor().
      const hint = q.get('today')
      if (q.get('range') === 'season' && typeof schedule.season === 'function') {
        return sendJson(res, 200, { ...(await schedule.season({ sport: activeSport(), refresh, hint })), sport: activeSport() })
      }
      const r = await schedule.today({ sport: activeSport(), refresh, hint })
      const age = 'fetchedAt' in r ? { fetchedAt: r.fetchedAt, stale: r.stale } : {}
      return sendJson(res, 200, r.ok
        ? { ok: true, date: r.date, sport: activeSport(), games: r.games, ...age }
        : { ok: false, error: r.error, games: [] })
    }
    if (pathname === '/api/system' && req.method === 'GET') {
      const info = await systemInfo()
      // Newer kernels (the Point Hub's Pi 5) have no get_throttled in sysfs and this route never forks,
      // so the flags come from pointhubd, which asks the firmware anyway.
      if (hardware && hardware.present && info.cpu && !info.cpu.throttle) {
        const { hw } = hardware.read()
        if (hw && hw.throttled) info.cpu.throttle = parseThrottled(hw.throttled.raw)
      }
      return sendJson(res, 200, info)
    }
    // GET /api/uplink — the hall internet: { status: online|portal|offline|checking, portal, ssid,
    // validUntil, loggedInAt, step: idle|code, codeExpiresAt, checkedAt }. Open like every read.
    // `ssid` is named only while the portal is in the way (a public network with a login page),
    // so the scorer knows which login this is; otherwise null — see systemInfo.js on SSIDs.
    if (pathname === '/api/uplink' && req.method === 'GET') {
      return sendJson(res, 200, uplink.view())
    }
    // POST /api/uplink/check — look now instead of waiting for the next poll.
    if (pathname === '/api/uplink/check' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      await readJson(req) // drain
      return sendJson(res, 200, await uplink.check())
    }
    // POST /api/uplink/login { phone } — ask the hall's portal to text a code to this number.
    // POST /api/uplink/code { code }  — finish the login with it.
    // Always 200, like /api/schedule: a refusal is `{ ok:false, error }` in words the console shows
    // as they are. The number goes straight to the portal and nowhere else — it is not logged (the
    // request line carries no body, and logStore redacts it by key and by shape anyway), not saved,
    // and not even kept for the code step. The scorer changes every match, so the console asks
    // every time.
    //
    // Both also carry the console's `epochMs`. It is used only when the portal's certificate was
    // refused for its dates — a board with no RTC whose clock is behind the certificate's renewal
    // — and then it is adopted even during a match (see clockSync.js `evenIfBusy`): a scorer who
    // cannot log in has no live scoring at all, which is worse than one jump of a countdown.
    // The log line names the refusal by its key, not its words: the number example inside
    // ERR.number would only come out of the redaction as "[phone]".
    if (pathname === '/api/uplink/login' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      const body = await readJson(req)
      const r = await uplink.sendCode(body && body.phone, { fixClock: fixClockFrom(body) })
      alog.info(r.ok ? 'hall Wi-Fi login: code requested' : `hall Wi-Fi login refused: ${errKey(r.error)}`, { ip: clientIp(req), ok: r.ok })
      return sendJson(res, 200, { ...r, uplink: uplink.view() })
    }
    if (pathname === '/api/uplink/code' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      const body = await readJson(req)
      const r = await uplink.submitCode(body && body.code, { fixClock: fixClockFrom(body) })
      alog.info(r.ok ? 'hall Wi-Fi login: online' : `hall Wi-Fi login: ${errKey(r.error)}`, { ip: clientIp(req), ok: r.ok, validUntil: r.validUntil || null })
      return sendJson(res, 200, { ...r, uplink: uplink.view() })
    }
    // POST /api/uplink/portal — open the hall's login page through the board, for this tablet,
    // for ten minutes: { ok, url }. PIN-gated like the scripted login it stands in for.
    if (pathname === '/api/uplink/portal' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      await readJson(req) // drain
      const r = portalProxy.open(clientIp(req))
      alog.info('hall Wi-Fi login page opened', { ip: clientIp(req) })
      return sendJson(res, 200, { ok: true, ...r })
    }
    // GET /api/ovonline — OpenVolley online for devices on the board's Wi-Fi, asked afresh:
    // { available, enabled, active, reason, upstream, addresses, pieces, checkedAt }. Open like every read.
    // POST /api/ovonline { on: true|false } — the owner's switch, behind the scorer PIN. Always 200
    // when the board has the switch: a refusal is { ok:false, reason, error } in words the console
    // shows as they are (ovOnline.js REFUSAL); nothing is opened when it refuses.
    if (pathname === '/api/ovonline' && req.method === 'GET') {
      if (!ovOnline) return sendJson(res, 404, { error: 'this board has no OpenVolley-online switch' })
      await ovOnline.refresh()
      return sendJson(res, 200, ovOnline.detail())
    }
    if (pathname === '/api/ovonline' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      if (!ovOnline) return sendJson(res, 404, { error: 'this board has no OpenVolley-online switch' })
      const body = await readJson(req)
      if (!body || typeof body.on !== 'boolean') return sendJson(res, 400, { error: 'on: true or false required' })
      const r = await ovOnline.set(body.on)
      alog.info(r.ok ? `OpenVolley online for the board's Wi-Fi turned ${body.on ? 'ON' : 'off'}${r.reason ? ` (not active yet: ${r.reason})` : ''}` : `OpenVolley online: turning it ${body.on ? 'on' : 'off'} was refused (${r.reason})`,
        { ip: clientIp(req), on: body.on, ok: r.ok, reason: r.reason || null })
      if (body.on && r.ok) cloudFollowSoon()
      return sendJson(res, 200, { ok: r.ok, reason: r.reason || null, ...(r.ok ? {} : { error: OV_REFUSAL[r.reason] || OV_REFUSAL.failed }), ovOnline: { ...r.view, autoLink: !!cloudWs } })
    }
    // POST /api/manual — score here. { takeOver: true } while the board follows the eScoresheet:
    // "Stop following and score here", carrying the score the board shows over, so the panel does
    // not jump back to whatever was last scored by hand.
    if (pathname === '/api/manual' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      const mbody = await readJson(req)
      if (mbody && mbody.takeOver === true && !['manual', 'idle'].includes(sourceManager.status.mode)) {
        takeOverFromScoresheet(req)
        return sendJson(res, 200, status(req))
      }
      // Leave the crest/idle screen so the manual scoreboard paints — from a pre-match, that is
      // starting the match.
      if (prematch) await beginMatch('manual mode')
      if (ledbox && ledbox._idle && typeof ledbox.showIdle === 'function') await ledbox.showIdle(false)
      sourceManager.setSource(manualSource, { mode: 'manual' })
      return sendJson(res, 200, status(req))
    }
    // POST /api/action { action }
    if (pathname === '/api/action' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      const body = await readJson(req)
      const action = body && body.action
      if (!action || !ACTION_TYPES.has(action.type)) {
        alog.warn('rejected an unknown action', { action, ip: clientIp(req) })
        return sendJson(res, 400, { error: 'unknown or missing action.type' })
      }
      // Colours are dropped, not rejected: an operator renaming a team should never lose the
      // edit because something upstream handed us a colour we don't recognise. The source has
      // to be clean because the value persists — resume.save writes it, and it comes back
      // through set-state after a reboot.
      scrubColors(action, (bad) => {
        alog.warn(`dropped an invalid team colour: ${bad.slice(0, 40)}`, { color: bad.slice(0, 120), side: action.side, ip: clientIp(req) })
      })
      // "Reset match" says it: throw this match away and start again from 0-0. During an unfinished
      // scheduled game that means THIS game. Clearing the names too cut it from its game row, its
      // sheet and its result prefill, and the crew retyped the teams as short codes (D1, 07.11). A
      // finished match, a hand-typed game or a linked one reset to a clean board as before.
      let keptGame = null
      delete action.keep
      if (action.type === 'reset' && sourceManager.status.mode === 'manual' && currentGameId() != null) {
        const s = manualSource.getState()
        if (!isOver(s, activeSport())) {
          keptGame = currentGameId()
          // Home back on the left, where a schedule start puts it (liveFixture homeStartsLeft).
          const [l, r] = s.ends_swapped ? ['b', 'a'] : ['a', 'b']
          action.keep = {
            team_a_name: s[`team_${l}_name`], team_a_short: s[`team_${l}_short`], team_a_color: s[`team_${l}_color`],
            team_b_name: s[`team_${r}_name`], team_b_short: s[`team_${r}_short`], team_b_color: s[`team_${r}_color`],
          }
        }
      }
      // While the board follows the OpenVolley eScoresheet, scoring here is off: a + on the board
      // as well counts the rally twice, and a tap used to drop the link without a word (the board
      // went to hand scoring and stopped following the scoresheet). Only an explicit take-over
      // ("Stop following and score here", takeOver: true) switches to scoring here.
      const following = !['manual', 'idle'].includes(sourceManager.status.mode)
      if (following && body.takeOver !== true) {
        alog.info(`${action.type} refused — the board follows the OpenVolley eScoresheet`, { type: action.type, mode: sourceManager.status.mode, matchId: sourceManager.status.matchId, ip: clientIp(req) })
        return sendJson(res, 409, { ok: false, reason: 'following', error: FOLLOWING_TEXT })
      }
      if (following) takeOverFromScoresheet(req)
      if (sourceManager.status.mode !== 'manual') {
        sourceManager.setSource(manualSource, { mode: 'manual' })
      }
      // Getting the teams right before the start — names, colours, who serves, which end — is
      // part of the pre-match, so those keep the board on the clock (their paint is held while idle
      // is up) and leave the flag alone. Anything that scores starts the match: the undo trail is
      // cut first, so the start itself can never be undone (see `prematch`).
      const keepsPrematch = prematch && PREMATCH_ACTIONS.has(action.type)
      if (prematch && !keepsPrematch) {
        prematch = false
        clearUndo()
        clog.info(`match started from the pre-match clock (${action.type})`, { reason: action.type })
      }
      // Any live action (point, serve, …) means the match is on — drop the idle screen so
      // the state push below actually paints the scoreboard.
      if (!keepsPrematch && ledbox && ledbox._idle && typeof ledbox.showIdle === 'function') ledbox.showIdle(false)
      // Read BEFORE the undo pops it: the log's undo marker says what was taken back.
      const undoing = action.type === 'undo' ? String(manualSource.undoLabel || '') : ''
      manualSource.apply(action)
      const newState = manualSource.getState()
      const event = manualSource.lastEvent || null
      // Refused (the set is already won) or nothing to undo: the board did not change, so there is
      // nothing to log as scoring, persist or blink. The console turns the event into a toast.
      if (event === 'set-closed' || event === 'undo-empty') {
        alog.info(event === 'set-closed'
          ? `point ${action.side === 'right' ? 'right' : 'left'} refused — the set is already won`
          : 'undo — nothing to undo', { ...action, event, ip: clientIp(req) })
        return sendJson(res, 200, { ok: true, state: newState, event, ...undoView(), ...logView() })
      }
      if (event === 'undo') {
        alog.info(`undo: ${undoing || 'last action'} → ${count(newState.points_a)}-${count(newState.points_b)}`, {
          type: 'undo', undid: undoing,
          score: `${count(newState.points_a)}-${count(newState.points_b)}`,
          sets: `${count(newState.sets_won_a)}-${count(newState.sets_won_b)}`,
          ip: clientIp(req),
        })
        // Undoing the match point while the result screen holds the panel: pushState will not paint
        // over another layout, so the restored score would sit behind the winner until New game.
        if (ledbox && ledbox.resultLayout && ledbox.currentLayout === ledbox.resultLayout) {
          if (typeof ledbox.clearResult === 'function') await ledbox.clearResult().catch(() => {})
          if (typeof ledbox.showIdle === 'function') await ledbox.showIdle(false)
        }
        persist(action, newState, 'undo', { undoable: false, label: undoing })
        return sendJson(res, 200, { ok: true, state: newState, event, ...undoView(), ...logView() })
      }
      // The scoring trail: every hand-entered action with the score it produced. This is what
      // answers "the away team says the score was wrong at 18-17" after the fact.
      alog.info(actionLine(action, newState), {
        ...action,
        score: `${count(newState.points_a)}-${count(newState.points_b)}`,
        sets: `${count(newState.sets_won_a)}-${count(newState.sets_won_b)}`,
        event: manualSource.lastEvent || null,
        ip: clientIp(req),
      })
      pulseForAction(ledbox, action, settings, newState)
      // Match history + resume slot, so a power cut mid-set loses nothing (see persist()).
      persist(action, newState, manualSource.lastEvent)
      if (keptGame != null) {
        // The reset closed the match in the history, which forgets the game; the next one is the same game.
        history.setGame(keptGame)
        try { resume.save(activeSport(), newState, nowStamp(), { prematch, gameId: keptGame }) } catch (e) { log.error('resume', `save failed: ${e && e.message}`, e) }
      }
      return sendJson(res, 200, { ok: true, state: newState, event: manualSource.lastEvent, ...undoView(), ...logView() })
    }
    // GET /api/settings — operator preferences (persisted on the Pi)
    if (pathname === '/api/settings' && req.method === 'GET') {
      if (!settings) return sendJson(res, 200, {})
      // Never hand the PIN to a client — expose only whether one is set.
      // perSportKeys tells the UI which fields belong to the active sport (settings.values already
      // carries the active sport's values, since it's a flat merged view).
      return sendJson(res, 200, { ...panelFontView(settings.values), scorerPin: '', ...pinSettingsView(req), perSportKeys: PER_SPORT_KEYS })
    }
    // POST /api/screen { app } — the start screen's choice, or back to it. Only from the board's own
    // screen: a tablet on the cable must not close the app the scorer is using.
    if (pathname === '/api/screen' && req.method === 'POST') {
      if (!localScreen(req)) return sendJson(res, 403, { error: "Only the board's own screen can switch what it shows" })
      const body = await readJson(req)
      const app = body && body.app
      if (!['ask', 'console', 'openvolley'].includes(app)) return sendJson(res, 400, { error: 'unknown app' })
      screenNow = app
      if (typeof server.onScreenChoice === 'function') server.onScreenChoice(app)
      return sendJson(res, 200, { ok: true, app })
    }
    // POST /api/admin { pin } — the start screen's Admin button: opens a terminal on the board's own
    // screen after the Admin PIN (a hash in <state>/admin-pin, see adminPin.js). Never from the
    // network: only the board's own screen, like /api/screen. Its own lockout, not the scorer PIN's.
    if (pathname === '/api/admin' && req.method === 'POST') {
      if (!localScreen(req)) return sendJson(res, 403, { error: "Only the board's own screen can open Admin" })
      if (!adminPin) return sendJson(res, 501, { error: 'Admin is not set up on this board' })
      const body = await readJson(req)
      const r = adminPin.check(body && body.pin)
      if (r.unset) return sendJson(res, 501, { error: 'No Admin PIN set on this board' })
      if (r.locked) {
        clog.warn(`Admin PIN locked for ${Math.round(r.retryAfterMs / 1000)}s`, { ip: clientIp(req) })
        return sendJson(res, 429, { error: 'Too many tries', retryAfterMs: r.retryAfterMs })
      }
      if (!r.ok) {
        clog.warn('wrong Admin PIN', { ip: clientIp(req) })
        return sendJson(res, 403, { error: 'Wrong PIN' })
      }
      screenNow = 'admin'
      if (typeof server.onScreenChoice === 'function') server.onScreenChoice('admin')
      return sendJson(res, 200, { ok: true })
    }
    // POST /api/settings — partial update; unknown keys are dropped and numbers clamped
    if (pathname === '/api/settings' && req.method === 'POST') {
      const body = await readJson(req)
      if (!settings) return sendJson(res, 501, { error: 'settings unavailable' })
      // The setup (see pinSetup): with no PIN on a board that must have one, the save that sets the
      // first PIN needs none — it is the only write that does. Anything else, and a malformed PIN,
      // is refused as usual (the latter with its reason, not as a missing PIN).
      const offered = body && body.scorerPin != null ? String(body.scorerPin).trim() : ''
      const firstPin = pinSetup() && !!offered && PIN_RE.test(offered) && !(body && body.clearPin === true)
      if (pinSetup() && offered && !PIN_RE.test(offered)) return sendJson(res, 400, { error: 'PIN must be 1–8 digits' })
      if (!firstPin && !pinOk(req)) return denyPin(res, req)
      const patch = { ...(body || {}) }
      // The PIN is validated here, not quietly repaired. An empty field means "leave the current
      // PIN unchanged" (else every ordinary save would wipe the lock). Anything else must be 1-8
      // digits or the whole save is refused: stripping it to its digits turned "abcd" into "" —
      // the lock silently removed under a "Saved." — and "12.34" into a PIN that was not the one
      // the scorer typed. Removing the PIN is its own explicit request, { clearPin: true }.
      const clearPin = patch.clearPin === true
      delete patch.clearPin
      const pin = patch.scorerPin == null ? '' : String(patch.scorerPin).trim()
      if (pin && !PIN_RE.test(pin)) {
        clog.warn('rejected a malformed scorer PIN', { ip: clientIp(req) })
        return sendJson(res, 400, { error: 'PIN must be 1–8 digits' })
      }
      if (pin) patch.scorerPin = pin
      else delete patch.scorerPin
      // A board that must have a PIN keeps it: it can be changed (a new one in the field), never
      // removed. Refused before anything in the patch is applied.
      if (clearPin && pinMandatory) {
        clog.warn('refused to remove the scorer PIN — this board must have one', { ip: clientIp(req) })
        return sendJson(res, 400, { error: "The scorer PIN can't be removed on this board — type a new one to change it." })
      }
      if (clearPin) patch.scorerPin = ''
      // Same rule as the PIN: refused with the reason, never quietly repaired into some other host.
      if ('relayAddress' in patch) {
        const r = parseRelayAddress(patch.relayAddress)
        if (!r.ok) {
          clog.warn(`rejected a malformed scorer laptop address: ${r.error}`, { ip: clientIp(req) })
          return sendJson(res, 400, { error: r.error })
        }
        patch.relayAddress = r.value
      }
      const before = { ...settings.values }
      const prevBrightness = settings.values.brightness
      const updated = settings.update(panelFontView(patch))
      if (before.relayAddress !== updated.relayAddress) forgetRelay()
      if (clearPin) clog.warn('scorer PIN removed — scoring is open to anyone on the network', { ip: clientIp(req) })
      if (firstPin) clog.warn('scorer PIN set for the first time — the board now asks every Wi-Fi device for it', { ip: clientIp(req), cable: !!trustOf(req) })
      // The match format is read live by the scoring engine, not just by the console header. Without
      // this a "Best of 3" save changed the header's idea of the deciding set while the engine kept
      // playing best-of-5: set 3 went to 25, and a 2-0 or 2-1 match never ended. Sources without a
      // format (basketball) simply have no setFormat.
      if (manualSource && typeof manualSource.setFormat === 'function') manualSource.setFormat({ bestOf: updated.bestOf })
      // Only what actually CHANGED, so the trail reads as a history of decisions rather than a
      // wall of unchanged preferences. Values are redacted by key name in the log store.
      const changes = {}
      for (const k of Object.keys(updated)) {
        if (JSON.stringify(before[k]) !== JSON.stringify(updated[k])) changes[k] = { from: before[k], to: updated[k] }
      }
      if (Object.keys(changes).length) clog.info(`settings changed: ${Object.keys(changes).join(', ')}`, changes)
      else clog.debug('settings saved with no change', { requested: Object.keys(patch) })
      // Brightness change → the panel driver: live if it reads its control file, otherwise
      // rewrite setting.ini + bounce it (panelBrightness.js). Only when it actually changed, so an
      // unrelated settings save never blinks the panel.
      if ('brightness' in patch && updated.brightness !== prevBrightness) {
        clog.info(`panel brightness ${prevBrightness} → ${updated.brightness}${updated.brightness <= 0 ? ' (panel OFF)' : ''}`, {
          from: prevBrightness, to: updated.brightness, panelOff: updated.brightness <= 0,
        })
        applyBrightness(updated.brightness)
      }
      // The counter-colour thresholds live on the client; push the new totals so the board
      // recolours immediately. Brightness too: the client floors dark team colours against it.
      if (ledbox && typeof ledbox.setLimits === 'function') {
        ledbox.setLimits({
          totalTimeouts: updated.totalTimeouts,
          totalSubs: updated.totalSubs,
          idleFullNames: updated.idleFullNames,
          idleFontMax: updated.idleFontMax,
          matchFontMaxLeft: updated.matchFontMaxLeft,
          matchFontMaxRight: updated.matchFontMaxRight,
          clubName: updated.clubName,
          intervalHistory: updated.intervalHistory,
          brightness: updated.brightness,
          gamePointCallout: updated.gamePointCallout,
          language: updated.language,
          bestOf: updated.bestOf,
        })
      }
      // The linked match follows the orientation at once (lanSource.js mirror): the panel turns
      // round now, not at the scorer's next rally.
      if (updated.orientation !== before.orientation && sourceManager.status.mode === 'lan' && sourceManager.active && typeof sourceManager.active.refresh === 'function') {
        sourceManager.active.refresh()
      }
      // …and so does the live page (livePush.js: its board row is the scorer's view), for the board's
      // own sources too, whose state does not change with it.
      if (updated.orientation !== before.orientation && typeof server.onOrientationChange === 'function') server.onOrientationChange()
      if (updated.screenApp !== before.screenApp) screenNow = null
      if (typeof server.onScreenAppChange === 'function') server.onScreenAppChange(updated.screenApp !== before.screenApp)
      return sendJson(res, 200, { ...panelFontView(updated), scorerPin: '', ...pinSettingsView(req) })
    }
    // GET /api/sport — the active sport + the pickable list (drives the UI's sport selector).
    if (pathname === '/api/sport' && req.method === 'GET') {
      return sendJson(res, 200, { sport: settings ? settings.values.sport : 'volleyball', sports: SPORT_LIST })
    }
    // POST /api/sport { sport } — switch sport. Persists the choice and restarts the appliance so
    // the new scoring rules, match layout and mapper are built cleanly at boot. Sport changes are
    // rare (once per event), so a ~6s restart beats the edge cases of a live hot-swap.
    if (pathname === '/api/sport' && req.method === 'POST') {
      const body = await readJson(req)
      if (!settings) return sendJson(res, 501, { error: 'settings unavailable' })
      if (!pinOk(req)) return denyPin(res, req)
      const wanted = String((body && body.sport) || '')
      if (!SPORT_LIST.some((s) => s.key === wanted)) {
        clog.warn(`rejected an unknown sport: ${wanted}`, { requested: wanted, known: SPORT_LIST.map((s) => s.key) })
        return sendJson(res, 400, { error: 'unknown sport' })
      }
      const prev = settings.values.sport
      // `allowSport` is what makes this the ONLY route that can change sport. The generic
      // POST /api/settings refuses it, because switching there would persist the new sport and
      // reshape the console while the running engine kept the old one — and without the marker
      // below or the restart, the board would never announce or apply the change.
      const updated = settings.update({ sport: wanted }, { allowSport: true })
      const changed = updated.sport !== prev
      // A sport change restarts the service, so this is the last line before a gap in the log —
      // worth being explicit about, or the restart reads as a crash.
      if (changed) clog.info(`sport ${prev} → ${updated.sport}; restarting the appliance`, { from: prev, to: updated.sport })
      else clog.debug('sport unchanged', { sport: updated.sport })
      // Leave a one-shot marker for the next boot to announce the new sport on the panel. The
      // idle screens are sport-neutral, so without it the switch is invisible on the board.
      // Best-effort: a failed write must never block the switch itself.
      if (changed && settings.file) {
        try {
          fs.writeFileSync(path.join(path.dirname(settings.file), '.sport-switch'), updated.sport)
        } catch (err) { console.error('[sport] could not mark switch:', err.message) }
      }
      sendJson(res, 200, { ok: true, sport: updated.sport, changed, restarting: changed })
      // Restart after the response flushes. On dev (no systemd unit) execFile just errors into the
      // ignored callback; the choice is persisted either way and applied on the next boot.
      if (changed) setTimeout(() => { execFile('sudo', ['systemctl', 'restart', 'ledbox-bridge'], () => {}) }, 700)
      return
    }
    // POST /api/link { source, matchId, relay? } — relay: the host:port /api/matches listed it under
    if (pathname === '/api/link' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      const body = await readJson(req)
      const source = body && body.source
      // A match on OpenVolley's server (the cloud list below, GET /api/matches): the board subscribes
      // to it there over its own uplink, as it does to a scorer laptop on the hall network.
      if (source === 'cloud') {
        if (!cloudWs) return sendJson(res, 501, { error: 'This board does not link matches on OpenVolley\'s server' })
        if (body.matchId == null || body.matchId === '') return sendJson(res, 400, { error: 'matchId required' })
        // The optional match PIN, as for a laptop's match below (the cloud then sends the substitutions).
        const cpin = cleanPin(body.pin)
        if (body.pin != null && String(body.pin).trim() !== '' && !cpin) return sendJson(res, 400, { error: 'That PIN cannot be right — check it in OpenVolley' })
        await linkCloudMatch(safeMatchId(body.matchId), { why: 'linked on the console', ip: clientIp(req), pin: cpin })
        return sendJson(res, 200, { ...status(req), relay: { address: relayHostLabel(cloudWs), source: 'cloud' } })
      }
      // By the scorer's scoreboard code (followCode.js): { code, relay?: 'cloud' | 'board' | 'laptop',
      // laptop?: the host:port the Link tab listed }. The code as typed, or the board page's address
      // from the scorer's QR code. Never logged.
      if (source === 'code') {
        const code = extractCode(typeof body.code === 'string' ? body.code : '')
        if (!code) return sendJson(res, 400, { error: 'That is not a scoreboard code: 8 letters and digits, like ABCD-2345', reason: 'bad-code' })
        const target = codeRelayTarget(body.relay, body.laptop)
        if (target.error) return sendJson(res, target.status, { error: target.error })
        const ref = codeRef(code)
        const look = await lookupCode(target.httpBases, code)
        if (look && !look.ok) {
          clog.warn(`scoreboard code ref=${ref} on ${relayHostLabel(target.wsUrl)}: ${look.reason} — not linked`, { ref, relay: target.relay, reason: look.reason, retryAfter: look.retryAfter ?? null, ip: clientIp(req) })
          codeOutcome = { state: look.reason, relay: target.relay, at: Date.now(), retryAt: look.retryAfter ? Date.now() + look.retryAfter * 1000 : null }
          const httpStatus = look.reason === 'rate-limited' ? 429 : look.reason === 'ended' ? 410 : 404
          return sendJson(res, httpStatus, { ...status(req), error: CODE_REFUSAL[look.reason] || CODE_REFUSAL['not-found'], reason: look.reason, retryAfter: look.retryAfter ?? null })
        }
        await linkByCode(code, target, { matchId: look ? look.matchId : null, endsAt: look ? look.endsAt : null, why: 'linked on the console', ip: clientIp(req) })
        return sendJson(res, 200, { ...status(req), relay: { address: relayHostLabel(target.wsUrl), source: target.relay } })
      }
      if (source !== 'lan') return sendJson(res, 400, { error: 'unknown source' })
      if (body.matchId == null) return sendJson(res, 400, { error: 'matchId required' })
      const target = linkRelay(body.relay)
      if (target.error) return sendJson(res, 409, { error: target.error })
      const wsUrl = target.wsUrl
      const conf = configuredRelay()
      if (target.source === 'discovered' && conf && conf.source !== 'default') {
        clog.warn(`linking to ${relayHostLabel(wsUrl)}, found on the network — not the saved scorer laptop address ${relayHostLabel(conf.wsUrl)}`, { relayUrl: wsUrl, configured: conf.wsUrl, ip: clientIp(req) })
      }
      // A result left up from the previous match would hold the panel: pushState will not paint
      // over another layout.
      if (ledbox && ledbox.resultLayout && ledbox.currentLayout === ledbox.resultLayout && typeof ledbox.clearResult === 'function') await ledbox.clearResult().catch(() => {})
      // Linking a live match leaves the crest/idle screen so the scoreboard paints.
      if (ledbox && (ledbox._idle || (ledbox.resultLayout && ledbox.currentLayout === ledbox.resultLayout)) && typeof ledbox.showIdle === 'function') await ledbox.showIdle(false)
      dropPrematch('linked a LAN match')
      const matchId = safeMatchId(body.matchId)
      // The match PIN, optional: offered to the relay with the subscription, so the cloud sends the
      // full live state (the substitutions). Held by the link in memory only, never logged.
      const pin = cleanPin(body.pin)
      if (body.pin != null && String(body.pin).trim() !== '' && !pin) return sendJson(res, 400, { error: 'That PIN cannot be right — check it in OpenVolley' })
      clog.info(`linking to LAN match ${matchId} at ${relayHostLabel(wsUrl)} (${target.source})${pin ? ', with the match PIN' : ''}`, { matchId, relayUrl: wsUrl, source: target.source, ip: clientIp(req) })
      const lan = linkedSource(wsUrl, matchId, { pin })
      watchLinkedMatch(lan, matchId)
      linkKind = 'lan'
      sourceManager.setSource(lan, { mode: 'lan', matchId })
      return sendJson(res, 200, { ...status(req), relay: { address: relayHostLabel(wsUrl), source: target.source } })
    }
    // POST /api/link/pin { pin } — offer the linked match's PIN on the running link (an empty one
    // takes it back). The relay is asked again at once; nothing on the panel moves until it answers.
    if (pathname === '/api/link/pin' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      const body = await readJson(req) || {}
      const lan = sourceManager.status.mode === 'lan' ? sourceManager.active : null
      if (!lan || typeof lan.setPin !== 'function') return sendJson(res, 409, { error: 'No OpenVolley match is linked' })
      if (lan.byCode) return sendJson(res, 409, { error: 'Following by scoreboard code: the board gets the public live state, no PIN needed' })
      const wanted = body.pin == null ? '' : String(body.pin).trim()
      const pin = cleanPin(wanted)
      if (wanted && !pin) return sendJson(res, 400, { error: 'That PIN cannot be right — check it in OpenVolley' })
      lan.setPin(pin)
      clog.info(`linked match ${sourceManager.status.matchId}: match PIN ${pin ? 'offered' : 'taken back'}`, { matchId: sourceManager.status.matchId, ip: clientIp(req) })
      return sendJson(res, 200, { ok: true, ...status(req) })
    }
    // POST /api/countdown { seconds, label, content, swapFirst } — start the shared timer.
    // swapFirst (the set interval) applies next-set FIRST — swap ends + reset points — with the
    // board paint suppressed, so we go straight from the final score to the interval screen with
    // the swapped sets. One atomic sequence, no match-layout repaint to race the layout switch.
    if (pathname === '/api/countdown' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      const body = await readJson(req)
      const seconds = Number(body && body.seconds)
      if (!Number.isFinite(seconds) || seconds <= 0) {
        return sendJson(res, 400, { error: 'seconds must be a positive number' })
      }
      const content = ['full', 'sets', 'none'].includes(body && body.content) ? body.content : 'full'
      let state
      if (body && body.swapFirst) {
        ledbox._suppressPaint = true // update the state (+ _lastState) without painting the match
        manualSource.apply({ type: 'next-set' })
        ledbox._suppressPaint = false
        state = manualSource.getState()
        persist({ type: 'next-set' }, state, manualSource.lastEvent)
      }
      // `side` names the team that called the timeout; the board shows its short code so
      // the hall can see whose break it is. Resolved here rather than client-side so the
      // name always matches the state the board is painted from.
      let team = ''
      if (body && (body.side === 'left' || body.side === 'right')) {
        const v = toLeftRight(manualSource.getState())
        team = body.side === 'left' ? v.leftName : v.rightName
      }
      startCountdown(seconds, body && body.label, content, team, (body && (body.side === 'left' || body.side === 'right')) ? body.side : null)
      return sendJson(res, 200, { ok: true, state })
    }
    // POST /api/countdown/stop { expired } — clear the display timer. The UI-driven clock
    // reaches zero before the server tick does, so the client tells us WHY it stopped:
    // expired=true fires the end horn, a manual skip does not.
    if (pathname === '/api/countdown/stop' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      const body = await readJson(req)
      stopCountdown({ expired: !!(body && body.expired) })
      return sendJson(res, 200, { ok: true })
    }
    // POST /api/idle { on, screen } — show the names+VS pre-match screen (on=false returns to
    // scoring). screen:'clock' is the console's "Show clock": the wall clock even with teams set,
    // held until scoring resumes or idle is turned off. Without it, today's screen (names if any).
    if (pathname === '/api/idle' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      const body = await readJson(req)
      // { timeMode } alone: the "H / T-" button, the time line and nothing else.
      if (body && (body.timeMode === 'clock' || body.timeMode === 'countdown')) {
        if (ledbox && typeof ledbox.setTimeMode === 'function') await ledbox.setTimeMode(body.timeMode)
        return sendJson(res, 200, { ok: true, timeMode: body.timeMode, kickoffAt: kickoffOfGame() })
      }
      const on = body ? body.on !== false : true
      const screen = on && body && body.screen === 'clock' ? 'clock' : 'auto'
      clog.info(on ? `operator switched to the idle screen${screen === 'clock' ? ' (clock)' : ''}` : 'operator returned to scoring', { idle: on, screen, ip: clientIp(req) })
      // An idle screen over a running countdown has to end the countdown — see holdClock.
      if (on) await stopCountdown({ expired: false, repaint: false })
      // Back to scoring from a pre-match is "Start match now" by another name.
      if (!on && prematch) await beginMatch('idle turned off')
      if (ledbox && typeof ledbox.showIdle === 'function') await ledbox.showIdle(on, { screen })
      return sendJson(res, 200, { ok: true, idle: on, screen: on ? screen : null, prematch })
    }
    // POST /api/prematch { action: 'start' } — the console's "Start match now": leave the pre-match
    // clock for the 0-0 scoreboard straight away. A warm-up still running is ended without the horn
    // (the scorer called it, the clock did not run out). Answers 200 with `started:false` when there
    // is no pre-match — a second tap from another tablet is not an error.
    // POST /api/suggestion { action: 'dismiss' } — "Not now" on the console's suggestion of tonight's
    // game(s): none of them is offered again today (autoPrepare.js). Setting one up is the ordinary
    // schedule start (POST /api/game with its gameId), which answers the suggestion too.
    if (pathname === '/api/suggestion' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      const body = await readJson(req)
      if (!body || body.action !== 'dismiss') return sendJson(res, 400, { error: "action must be 'dismiss'" })
      const ids = autoPrepare.dismiss()
      return sendJson(res, 200, { ok: true, dismissed: ids, ...status(req) })
    }
    if (pathname === '/api/prematch' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      const body = await readJson(req)
      if (!body || body.action !== 'start') return sendJson(res, 400, { error: "action must be 'start'" })
      const was = prematch
      if (was && countdown) await stopCountdown({ expired: false })
      const started = was && (prematch ? await beginMatch('start now') : true)
      if (was) alog.info('start match now', { ip: clientIp(req) })
      return sendJson(res, 200, { ok: true, started, ...status(req) })
    }
    // POST /api/gamesheet { refresh? } — Game info + the KSCW roster for the game on the board, so
    // the scorer can copy them into the eScoresheet. Game info is the public schedule. The roster
    // holds birthdates (minors included), so unlike every other read it needs the scorer PIN, and a
    // board with no PIN set refuses rather than show it to the whole hall Wi-Fi. A POST because it
    // carries the PIN. Always 200: { ok, live, info, roster:{ ok, players, officials, … | error, locked? } }.
    if (pathname === '/api/gamesheet' && req.method === 'POST') {
      const body = await readJson(req)
      const live = opt('liveScoring') === 'kscw'
      const id = currentGameId()
      const g = id != null && typeof schedule.game === 'function' ? schedule.game(id) : null
      if (!g) return sendJson(res, 200, { ok: false, live, error: 'Start a game from the schedule first — the sheet belongs to the game on the board.' })
      const info = {
        id: g.id, number: g.number || null, date: g.date, time: g.time, home: g.home, away: g.away,
        league: g.league, round: g.round || null, hall: g.hall, referees: Array.isArray(g.referees) ? g.referees : [],
        kscwIsHome: g.kscwIsHome,
      }
      let roster
      if (!live) roster = { ok: false, error: 'Turn on Settings ▸ Connect to live scoring to load the roster.' }
      else if (!(settings && settings.values.scorerPin)) roster = { ok: false, error: 'Set a scorer PIN first (Settings) — the roster holds birthdates, so the board only shows it behind the PIN.' }
      // No PIN sent = a locked tablet asking for the card, not a guess: it must not count towards
      // the lock-out, or a tablet left on this tab would lock itself out by polling.
      // On the cable the roster's PIN gate is passed like every other (cableTrust.js); the rule above
      // — no roster at all on a board with no PIN — stays, as it is about the board, not the asker.
      else if (trustOf(req)) roster = await gameSheet.view({ refresh: !!(body && body.refresh) })
      else if (!req.headers['x-scorer-pin']) roster = { ok: false, locked: true, error: 'The roster holds birthdates — enter the scorer PIN to see it.' }
      else if (!pinOk(req)) {
        const d = req._pinDenial || {}
        roster = { ok: false, locked: true, error: d.locked ? `Too many wrong PINs — try again in ${Math.ceil(d.retryAfterMs / 1000)}s.` : 'Wrong scorer PIN — enter it again to see the roster.' }
      } else roster = await gameSheet.view({ refresh: !!(body && body.refresh) })
      return sendJson(res, 200, { ok: true, live, info, roster })
    }
    // POST /api/unlock { pin } — verify a scorer PIN without performing an action.
    if (pathname === '/api/unlock' && req.method === 'POST') {
      const body = await readJson(req)
      // On the cable there is nothing to unlock. A PIN that is offered is still checked truthfully
      // (a client that stores whatever "worked" must not carry a wrong one back onto the Wi-Fi),
      // but never counted towards a lock-out: there is no guessing to slow down on a cable.
      if (trustOf(req)) {
        const need = settings ? settings.values.scorerPin : ''
        const offered = String((body && body.pin) || '')
        return sendJson(res, 200, { ok: !need || !offered || safeEqual(offered, need), trusted: 'cable' })
      }
      // The setup: there is no PIN to check a guess against. Not `ok:false` — the app would say
      // "Wrong PIN" — but a refusal with the way out, which the app's PIN pad shows as it is. 409,
      // not 403: a 403 makes every client forget its PIN and ask again, which is the loop to avoid.
      if (pinSetup()) return sendJson(res, 409, { ok: false, pinSetup: true, error: PIN_SETUP_MSG })
      // Goes through the same gate as the header path — this endpoint is the cheapest oracle on
      // the board, so guesses here must count towards the same lock, not get their own budget.
      const r = tryPin(req, (body && body.pin) || '')
      if (r.locked) {
        const secs = Math.ceil(r.retryAfterMs / 1000)
        res.setHeader('Retry-After', String(secs))
        return sendJson(res, 429, { ok: false, error: `too many wrong PINs — try again in ${secs}s`, retryAfterMs: r.retryAfterMs })
      }
      return sendJson(res, 200, { ok: r.ok })
    }
    // POST /api/clock { epochMs } — the console offering its own wall clock, for a board with no
    // RTC and no uplink. PIN-gated like every other mutation: it is privileged (it shells out to
    // `sudo date`) and a wildly wrong clock invalidates the board's TLS cert, which would lock the
    // operator out of the HTTPS console. Answers 200 with `applied:false` far more often than it
    // actually moves anything — see clockSync.js for the five gates and what each `reason` means.
    if (pathname === '/api/clock' && req.method === 'POST') {
      // During the PIN setup the clock offer is let through: the tablet app makes it at start-up,
      // and a refusal would open its PIN pad over a board that has no PIN to type. Guarding it then
      // would protect nothing — the open setup itself hands out every right — and the five gates in
      // clockSync.js still apply.
      if (!pinSetup() && !pinOk(req)) return denyPin(res, req)
      const body = await readJson(req)
      const r = await clockSync.setFromConsole(body && body.epochMs)
      return sendJson(res, r.ok ? 200 : 400, r)
    }
    // GET /api/game — what the New / Continue / Delete / Clock menu needs for the active sport.
    if (pathname === '/api/game' && req.method === 'GET') {
      return sendJson(res, 200, { sport: activeSport(), saved: resume.summary(activeSport()) })
    }
    // POST /api/game { choice: 'new' | 'continue' | 'delete' | 'clock', teams? }
    // POST /api/game/link { gameId } — this match IS that game, without touching the score: after a
    // reset, or when a game was set up by hand and only now turns out to be on the schedule. The full
    // names go in, so /live, the game row and the result prefill all find it. gameId null takes the
    // link off. Refused, not guessed, when the board's names fit neither way round: that would write
    // the score the wrong way round into a game's row.
    if (pathname === '/api/game/link' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      const body = await readJson(req)
      if (sourceManager.status.mode !== 'manual') return sendJson(res, 200, { ok: false, reason: 'following', ...status(req) })
      const state = manualSource.getState()
      const save = (gameId) => { try { resume.save(activeSport(), manualSource.getState(), nowStamp(), { prematch, gameId }) } catch (e) { log.error('resume', `save failed: ${e && e.message}`, e) } }
      if (body.gameId == null) {
        history.linkGame(null)
        prematchGameId = null
        clog.info('game link taken off the match on the board')
        manualSource.emit('state', manualSource.getState())
        save(null)
        return sendJson(res, 200, { ok: true, gameId: null, ...status(req) })
      }
      const g = typeof schedule.game === 'function' ? schedule.game(Number(body.gameId)) : null
      if (!g) return sendJson(res, 200, { ok: false, reason: 'unknown', ...status(req) })
      const nothingPlayed = !count(state.points_a) && !count(state.points_b) && !count(state.sets_won_a) && !count(state.sets_won_b)
      const side = homeSide(state, fixtureOf(g, { homeStartsLeft: false })) || (nothingPlayed ? 'a' : null)
      if (!side) return sendJson(res, 200, { ok: false, reason: 'names', ...status(req) })
      history.linkGame(g.id)
      if (prematch) prematchGameId = g.id
      autoPrepare.markPrepared(g.id)
      const [left, right] = side === 'a' ? [[g.home, g.homeShort], [g.away, g.awayShort]] : [[g.away, g.awayShort], [g.home, g.homeShort]]
      for (const [sideName, cur, shortNow, [name, short]] of [['left', state.team_a_name, state.team_a_short, left], ['right', state.team_b_name, state.team_b_short, right]]) {
        const action = { type: 'team', side: sideName }
        if (String(cur || '').toUpperCase() !== String(name || '').toUpperCase()) action.name = name
        // The short code is what the panel shows: left alone mid-match, the schedule's on a fresh board.
        if (nothingPlayed && short && String(shortNow || '').toUpperCase() !== String(short).toUpperCase()) action.short = short
        if (action.name != null || action.short != null) manualSource.apply(action)
      }
      clog.info(`match on the board linked to game ${g.id}: ${g.home} v ${g.away}`, { gameId: g.id, side })
      manualSource.emit('state', manualSource.getState())
      save(g.id)
      gameSheet.refresh().catch(() => {})
      return sendJson(res, 200, { ok: true, gameId: g.id, ...status(req) })
    }
    if (pathname === '/api/game' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      const body = await readJson(req)
      const choice = body && body.choice
      const sport = activeSport()

      // Delete the saved game. When the board is still showing that game — or nothing has been
      // done since boot / Continue — the panel is cleared too: a fresh 0-0 with no names, and the
      // wall clock held on the panel. Deleting only the file left the deleted match on the wall,
      // which reads to the volunteer as "Delete did nothing". A board showing some OTHER match
      // (a finished one whose slot is already gone, a linked LAN match) is left alone.
      if (choice === 'delete') {
        const saved = resume.get(sport)
        const manual = sourceManager.status.mode !== 'lan'
        const live = manualSource ? manualSource.getState() : null
        const showingSaved = !!(saved && live && sameBoard(saved, live))
        const clears = !!manualSource && manual && (showingSaved || !touchedSinceStart)
        resume.clear(sport)
        if (clears) {
          if (ledbox && typeof ledbox.clearResult === 'function') await ledbox.clearResult()
          // Clock FIRST: pushState is held while idle is up, so the reset below never flashes a
          // 0-0 scoreboard between the old match and the clock.
          await holdClock()
          sourceManager.setSource(manualSource, { mode: 'manual' })
          manualSource.apply({ type: 'reset' })
          clearUndo()
          dropPrematch('saved game deleted')
          // Same as New: an abandoned match must not stay open in the log and swallow the next one.
          if (keepsHistory()) try { history.record({ type: 'reset' }, manualSource.getState(), null, nowStamp(), nowClock()) } catch (e) { log.error('history', `record failed: ${e && e.message}`, e) }
          touchedSinceStart = false
        }
        clog.info(clears ? 'saved game deleted — board cleared to the clock' : 'saved game deleted — board left as it is', {
          sport, hadSaved: !!saved, showingSaved, cleared: clears, ip: clientIp(req),
        })
        return sendJson(res, 200, { ok: true, saved: null, cleared: clears, ...status(req) })
      }
      // "Just show the clock": park the panel on the clock without touching the score.
      if (choice === 'clock') {
        await holdClock()
        return sendJson(res, 200, { ok: true, saved: resume.summary(sport), ...status(req) })
      }
      if (choice === 'new' || choice === 'continue') {
        const saved = choice === 'continue' ? resume.get(sport) : null
        if (choice === 'continue' && !saved) return sendJson(res, 404, { error: 'no saved game for this sport' })
        const teams = choice === 'new' ? cleanTeams(body && body.teams) : null
        if (teams) return startScheduledGame(res, req, sport, teams, { prematch: !!(body && body.prematch === true), gameId: cleanGameId(body && body.gameId) })
        // Continuing a game saved during its pre-match goes back to the pre-match: names set,
        // 0-0, the clock on the panel.
        if (saved && resume.isPrematch(sport)) return restorePrematch(res, req, sport, saved)
        dropPrematch(choice === 'new' ? 'new game' : 'continued a saved game')
        // Lift idle FIRST: pushState is deliberately suppressed while an idle screen is up, so
        // restoring the state before this would leave the crest on the panel and the scoreboard
        // unpainted until the next point.
        // Lift whatever non-match screen is up. This used to test `_idle` alone, which was true of
        // the only other screen that existed; the result screen is held up by its LAYOUT instead
        // (pushState refuses to paint while another layout is current), so an `_idle`-only check
        // left the finished match on the panel and the new game unpainted until the first point.
        const offMatch = ledbox && (ledbox._idle || (ledbox.currentLayout && ledbox.currentLayout !== ledbox.layout))
        // Wipe the result screen while it is still the layout in front of us. The board keeps
        // every layout's section values, so leaving it holding this match's winner means the NEXT
        // match end briefly shows the previous team's name.
        if (ledbox && typeof ledbox.clearResult === 'function') await ledbox.clearResult()
        if (offMatch && typeof ledbox.showIdle === 'function') await ledbox.showIdle(false)
        sourceManager.setSource(manualSource, { mode: 'manual' })
        // A continued match is still the game it was started for — after a restart the log has
        // forgotten it, the slot has not. Before the state goes up, so its first publish has it.
        if (saved) restoreGame(sport)
        manualSource.apply(saved ? { type: 'set-state', state: saved } : { type: 'reset' })
        clearUndo()
        // Starting fresh discards the old slot; it refills from the first point of the new match.
        // It also closes the match log's open buffer. The log only starts a new match on a `reset`
        // it is shown, and this reset never went through /api/action — so an abandoned match (a
        // friendly stopped at 1-1) stayed open and the next match's rallies were appended to it,
        // archived under the old match's date. Continue leaves the buffer alone: it is the same match.
        if (choice === 'new') {
          resume.clear(sport)
          if (keepsHistory()) try { history.record({ type: 'reset' }, manualSource.getState(), null, nowStamp(), nowClock()) } catch (e) { log.error('history', `record failed: ${e && e.message}`, e) }
        }
        touchedSinceStart = false
        return sendJson(res, 200, { ok: true, saved: resume.summary(sport), ...status(req) })
      }
      return sendJson(res, 400, { error: 'choice must be new, continue, delete or clock' })
    }
    // POST /api/message { text, seconds, swap } — hold a full-panel announcement, then return to
    // the match. Used for the change of ends, which wants an instruction rather than a countdown.
    //
    // `swap` flips the ends BEHIND the announcement (paint suppressed, exactly as
    // /api/countdown{swapFirst} does), so the board comes back already showing the new
    // arrangement instead of flashing the old one on the way past.
    //
    // Answers immediately rather than holding the socket open for the whole hold — the console
    // has a match to run, and a request that blocks for three seconds is three seconds in which a
    // scored point queues behind it.
    if (pathname === '/api/message' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      const body = await readJson(req) || {}
      // Same clamp as the result screen: operator-typed text landing on the hall's scoreboard.
      const text = String(body.text == null ? '' : body.text).replace(/[^\x20-\x7EÀ-ÿ]/g, '').slice(0, 32)
      if (!text) return sendJson(res, 400, { error: 'text is required' })
      const seconds = Number(body.seconds)
      const ms = Math.round(Math.min(15, Math.max(0.5, Number.isFinite(seconds) ? seconds : 3)) * 1000)
      let state
      if (body.swap && ledbox) {
        ledbox._suppressPaint = true
        manualSource.apply({ type: 'swap' })
        ledbox._suppressPaint = false
        state = manualSource.getState()
        persist({ type: 'swap' }, state, manualSource.lastEvent)
      }
      clog.info(`announcement: ${text}`, { text, ms, swap: !!body.swap, ip: clientIp(req) })
      const shown = ledbox && typeof ledbox.showMessage === 'function'
      // Deliberately not awaited (see above). Failures land in the log via the client's own
      // error path; the console does not need to wait to find out the panel lacks the layout.
      if (shown) ledbox.showMessage(text, { ms }).catch(() => {})
      return sendJson(res, 200, { ok: !!shown, state })
    }
    // POST /api/result — put the finished match on the panel (winner / set score / every set).
    // The console works out the wording, because what the "score" line means is sport-specific
    // (sets won for volleyball and beach, final points for basketball) and the board does not
    // need to know. Everything is clamped here rather than trusted: these strings are built from
    // operator-typed team names and land straight on the hall's scoreboard.
    if (pathname === '/api/result' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      const body = await readJson(req) || {}
      // Printable ASCII plus the accented Latin-1 letters the panel font actually carries
      // (ARIAL.TTF: äöüÄÖÜéèàçñÉÈÀ). ASCII-only silently ate them — "ZÜRICH WINS" reached the
      // hall as "ZRICH WINS", and it only became reachable once team names started being
      // upper-cased for the board. Anything outside both sets is still dropped.
      const line = resultLine
      const color = HEX_COLOR.test(String(body.color || '')) ? teamRgb(body.color) : undefined
      const winner = line(resultWinnerLine(line(body.winner, 60), sourceManager.getState()), 60) // not 24: a long name kept its WINS only after resultWinnerLine shortened it
      const ok = ledbox && typeof ledbox.showResult === 'function'
        ? await ledbox.showResult({
          winner, score: line(body.score, 24), history: line(body.history, 60), color,
        })
        : false
      if (!ok) return sendJson(res, 200, { ok: false, error: 'the board has no result screen', ...status(req) })
      clog.info(`result screen shown: ${winner} ${line(body.score, 24)}`)
      return sendJson(res, 200, { ok: true, ...status(req) })
    }
    // GET /api/history — completed matches (newest first) for the History tab + export
    if (pathname === '/api/history' && req.method === 'GET') {
      return sendJson(res, 200, history.list())
    }
    // GET /api/history/current — the play-by-play of the match on the board (or the one it just
    // finished), for the Game tab's log: { match: { team_a, team_b, events:[…] } | null }.
    if (pathname === '/api/history/current' && req.method === 'GET') {
      const m = keepsHistory() ? history.live() : null
      return sendJson(res, 200, { match: m ? { team_a: m.team_a, team_b: m.team_b, events: m.events || [] } : null })
    }
    // POST /api/history/clear — wipe the log
    if (pathname === '/api/history/clear' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      await readJson(req) // drain
      clog.warn('match history cleared', { matches: history.list().matches.length, ip: clientIp(req) })
      history.clear()
      return sendJson(res, 200, { ok: true })
    }
    // POST /api/shutdown — halt the board cleanly (protects the SD card). Fires after the
    // response flushes; the bridge runs as pi with passwordless sudo for systemctl.
    if (pathname === '/api/shutdown' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      await readJson(req) // drain
      // The last line before the card goes quiet. Flushed immediately so it survives the halt.
      clog.warn('shutdown requested — halting the board', { ip: clientIp(req) })
      log.flush()
      sendJson(res, 200, { ok: true })
      setTimeout(() => { execFile('sudo', ['systemctl', 'poweroff'], () => {}) }, 700)
      return
    }
    // POST /api/reboot — the same clean halt, then straight back up (~45 s). For a board that
    // looks stuck, and for the firmware's in-memory layouts: it only re-reads the layout XMLs at
    // start, so a label another sport blanked stays blank until the firmware restarts.
    if (pathname === '/api/reboot' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      await readJson(req) // drain
      clog.warn('restart requested — rebooting the board', { ip: clientIp(req) })
      log.flush()
      sendJson(res, 200, { ok: true })
      setTimeout(() => { execFile('sudo', ['systemctl', 'reboot'], () => {}) }, 700)
      return
    }
    // POST /api/paneltest { action: 'start' | 'stop' | 'horn', seconds? } — Diagnostics ▸ Panel test,
    // the volunteer's self-check of the hardware: the test screen (each module numbered 1 | 2 | 3,
    // colour bars, a frame per module) for `seconds` (default 20), back to normal at once, or one
    // blast of the horn. PIN-gated like every write.
    //
    // `start` and `horn` are refused (409, in words) while a match is being played or a countdown
    // runs: a test screen hides the score and a horn stops play. The horn honours Settings ▸ Horn
    // when a countdown ends — switched off, the test does not sound it either, and says why, since
    // a silent horn is then the setting and not a fault. `stop` is never refused. The test screen
    // always goes back by itself (see LedboxClient.showTest), so nothing here can strand the panel.
    if (pathname === '/api/paneltest' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      const body = await readJson(req) || {}
      const action = body.action
      if (action === 'stop') {
        const stopped = ledbox && typeof ledbox.endTest === 'function' ? await ledbox.endTest('back to normal from the console') : false
        if (stopped) alog.info('panel test: back to the normal screen', { ip: clientIp(req) })
        return sendJson(res, 200, { ok: true, stopped, ...status() })
      }
      if (action !== 'start' && action !== 'horn') return sendJson(res, 400, { error: 'action must be start, stop or horn' })
      if (!ledbox || ledbox.ready !== true) {
        return sendJson(res, 200, { ok: false, error: 'The board is not connected — there is no panel to test yet.' })
      }
      const busy = panelTestRefusal()
      if (busy) {
        clog.info(`panel test ${action} refused: ${busy}`, { action, ip: clientIp(req) })
        return sendJson(res, 409, { ok: false, error: busy })
      }
      if (action === 'horn') {
        if (!opt('hornOnCountdownEnd')) {
          alog.info('panel test: horn not sounded — it is switched off in Settings', { ip: clientIp(req) })
          return sendJson(res, 200, { ok: false, horn: 'off', error: 'The horn is switched off: Settings ▸ Countdowns ▸ Horn when a countdown ends. Switch it on to test it.' })
        }
        const r = typeof ledbox.horn === 'function' ? await ledbox.horn(1, 0.3) : false
        const sounded = r !== false
        alog.info(sounded ? 'panel test: horn sounded' : 'panel test: the board did not take the horn command', { ip: clientIp(req), sounded })
        return sendJson(res, 200, sounded
          ? { ok: true, horn: 'sounded' }
          : { ok: false, horn: 'failed', error: 'The board did not take the horn command — check /logs.' })
      }
      const s = Number(body.seconds)
      const seconds = Number.isFinite(s) && s > 0 ? Math.min(PANEL_TEST_MAX_S, Math.max(1, Math.round(s))) : PANEL_TEST_DEFAULT_S
      const r = typeof ledbox.showTest === 'function' ? await ledbox.showTest({ ms: seconds * 1000 }) : { ok: false, reason: 'missing' }
      if (!r.ok) {
        const why = {
          missing: 'The board has no test screen yet — it arrives with the next board update (layouts/36_kscw_test.xml).',
          busy: 'Something else just took the panel — try again in a moment.',
          'not-ready': 'The board is not connected — there is no panel to test yet.',
        }[r.reason] || 'The test screen did not reach the panel — check /logs.'
        clog.warn(`panel test could not start: ${r.reason}${r.error ? ` (${r.error})` : ''}`, { reason: r.reason, ip: clientIp(req) })
        return sendJson(res, 200, { ok: false, error: why, ...status() })
      }
      alog.info(`panel test: test screen up for ${seconds}s`, { seconds, ip: clientIp(req) })
      return sendJson(res, 200, { ok: true, endsAt: r.endsAt, seconds, ...status() })
    }

    // ── /logs ────────────────────────────────────────────────────────────────
    // GET /api/hardware — the Point Hub board's charger, sensors and checks (boardHardware.js). Open,
    // like every read. { present: false } on a board without the hardware.
    if (pathname === '/api/hardware' && req.method === 'GET') {
      return sendJson(res, 200, hardware ? hardware.view() : { present: false })
    }
    // POST /api/hardware/selftest — each module alone in white while the 5 V sensor reads its current.
    // PIN-gated, and refused during a match or a countdown for the reason the panel test is: it hides
    // the score. Goes back to the screen it replaced whatever happens, through showTest's own timer.
    if (pathname === '/api/hardware/selftest' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      if (!hardware || !hardware.present) return sendJson(res, 200, { ok: false, error: 'This board has no hardware service.' })
      if (!ledbox || ledbox.ready !== true) return sendJson(res, 200, { ok: false, error: 'The board is not connected — there is no panel to test yet.' })
      const busy = panelTestRefusal()
      if (busy) return sendJson(res, 409, { ok: false, error: busy })
      const result = await runHardwareSelfTest()
      alog.info(`self-test: ${result.ok ? 'every module draws current' : (result.error || `no current on ${result.failed.join(', ')}`)}`, { stepsMa: result.stepsMa, failed: result.failed })
      return sendJson(res, 200, { ...result, hardware: hardware.view() })
    }

    // GET /api/logs?level=&scope=&q=&sinceId=&limit= — filtered slice of the ring buffer,
    // plus the stats the page needs to render its filter chips and counters.
    if (pathname === '/api/logs' && req.method === 'GET') {
      const p = new URL(req.url, 'http://localhost').searchParams
      return sendJson(res, 200, {
        entries: log.query({
          level: p.get('level') || undefined,
          scope: p.get('scope') || undefined,
          q: p.get('q') || undefined,
          sinceId: p.get('sinceId') || undefined,
          limit: p.get('limit') || undefined,
        }),
        stats: log.stats(),
      })
    }
    // GET /api/logs/stream — Server-Sent Events live tail. Chosen over a WebSocket because
    // the appliance has no ws dependency in production and SSE reconnects on its own.
    if (pathname === '/api/logs/stream' && req.method === 'GET') {
      const p = new URL(req.url, 'http://localhost').searchParams
      const level = p.get('level') || undefined
      const scope = p.get('scope') || undefined
      res.writeHead(200, {
        ...res._cors,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      // Send the headers NOW. writeHead only queues them, and on a quiet board nothing else is
      // written until a log line or the 20s keep-alive — EventSource.onopen waits for them, so the
      // /logs chip sat on "connecting…" while the stream was perfectly healthy.
      res.write(': open\n\n')
      // Catch up on what the client missed, then stream. An EventSource reconnecting on its own
      // sends the last id it saw as Last-Event-ID, not as ?sinceId — without honouring it, every
      // reconnect replayed the last 200 lines as if they were new. The header wins over the URL:
      // both pages put ?sinceId in the URL, and an automatic reconnect reuses that stale URL, so
      // the header is always the more recent of the two. A fresh page load sends no header.
      const sinceId = req.headers['last-event-id'] || p.get('sinceId') || undefined
      for (const e of log.query({ level, scope, sinceId, limit: 200 })) {
        res.write(`id: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`)
      }
      const matches = (e) => {
        if (level && LEVELS[level] && LEVELS[e.level] < LEVELS[level]) return false
        if (scope && !scope.split(',').map((s) => s.trim()).includes(e.scope)) return false
        return true
      }
      const unsubscribe = log.subscribe((e) => {
        if (!matches(e)) return
        try { res.write(`id: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`) } catch { /* client went away */ }
      })
      // Proxies and phones drop an idle connection; a comment frame every 20s keeps it up.
      const keepAlive = setInterval(() => { try { res.write(': keep-alive\n\n') } catch { /* ignore */ } }, 20000)
      if (keepAlive.unref) keepAlive.unref()
      streams.add(res)
      const done = () => { clearInterval(keepAlive); unsubscribe(); streams.delete(res) }
      req.on('close', done)
      req.on('error', done)
      return
    }
    // POST /api/logs { level, msg, data } — the browser's own errors. Deliberately open (no
    // PIN): a spectator's phone hitting a bug is exactly what this is for. Rate-limited above.
    if (pathname === '/api/logs' && req.method === 'POST') {
      // Its own small cap, not MAX_BODY: at 1 MiB this route was a remote OOM.
      const body = await readJson(req, UI_LOG_MAX_BODY)
      if (!uiRateOk(clientIp(req), Date.now())) return sendJson(res, 429, { error: 'too many log posts' })
      const level = LEVELS[body && body.level] ? body.level : 'error'
      log.log(level, 'ui', String((body && body.msg) || 'ui event').slice(0, UI_LOG_MAX_MSG), {
        ...(body && typeof body.data === 'object' ? body.data : { detail: body && body.data }),
        ua: String(req.headers['user-agent'] || '').slice(0, 120),
        ip: clientIp(req),
      })
      return sendJson(res, 200, { ok: true })
    }
    // POST /api/logs/level { level } — turn the firehose on for a match without a restart.
    if (pathname === '/api/logs/level' && req.method === 'POST') {
      const body = await readJson(req)
      if (!pinOk(req)) return denyPin(res, req)
      const wanted = String((body && body.level) || '')
      if (!LEVELS[wanted]) return sendJson(res, 400, { error: 'unknown level' })
      const prev = log.level
      log.setLevel(wanted)
      clog.info(`log level ${prev} → ${wanted}`, { from: prev, to: wanted, ip: clientIp(req) })
      return sendJson(res, 200, { ok: true, level: wanted })
    }
    // POST /api/logs/clear — wipe memory + the files on disk.
    if (pathname === '/api/logs/clear' && req.method === 'POST') {
      if (!pinOk(req)) return denyPin(res, req)
      await readJson(req) // drain
      log.clear()
      clog.warn('logs cleared', { ip: clientIp(req) })
      return sendJson(res, 200, { ok: true, stats: log.stats() })
    }
    // GET /api/logs/export — the whole trail as JSONL, oldest rotation first, for an email
    // or a bug report. Falls back to the memory ring when nothing was persisted.
    if (pathname === '/api/logs/export' && req.method === 'GET') {
      log.flush()
      const files = log.files().reverse() // .2 → .1 → active, so the download reads forward in time
      const headers = {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Content-Disposition': `attachment; filename="ledbox-logs-${new Date().toISOString().slice(0, 10)}.jsonl"`,
      }
      // Nothing on disk (memory-only board, or the logs were just cleared): serve the ring.
      if (!files.length) {
        return send(res, 200, log.query({ limit: log.stats().maxEntries }).map((e) => JSON.stringify(e)).join('\n'), headers)
      }
      // Streamed one rotation at a time rather than concatenated into a single ~15 MB string.
      // The route stays open by design (docs/logging-DESIGN.md: reads stay open, writes need the
      // PIN), so the cost of someone looping it has to be bounded here instead — and the old
      // blocking readFileSync ran on the same event loop that paints the panel, which is a
      // frozen scoreboard during a rally, not just a slow download.
      res.writeHead(200, { ...res._cors, ...headers })
      for (const f of files) {
        if (res.writableEnded || res.destroyed) break // the client went away mid-download
        await pipeFile(f.path, res)
      }
      return res.end()
    }
    return sendJson(res, 404, { error: 'not found' })
  }

  // New game with both teams already named — the console's "start from today's schedule", home on
  // the left. The names go in BEFORE anything is painted: the reset and both team edits are applied
  // with the paint held, so the hall never sees HOME / AWAY (or the previous match) in between,
  // and the first frame is the new match at 0-0 under its own names. Persisted like any scoring
  // action, so a power cut before the first rally still brings the names back.
  //
  // `prematch` (the console always sends it from the schedule) sets the game up but keeps the hall
  // on the clock: the clock goes up FIRST — pushState is held while idle is up, so nothing of the
  // new match reaches the panel — and the match itself is painted later by beginMatch().
  async function startScheduledGame(res, req, sport, teams, { prematch: pre = false, gameId = null } = {}) {
    await setupScheduledGame(sport, teams, { prematch: pre, gameId, why: 'schedule', ip: clientIp(req) })
    return sendJson(res, 200, { ok: true, saved: resume.summary(sport), ...status(req) })
  }
  // The part of the schedule start that the automatic pre-match shares (see autoPrepare.js):
  // exactly the same board, with no HTTP request behind it.
  async function setupScheduledGame(sport, teams, { prematch: pre = false, gameId = null, why = 'schedule', ip = null } = {}) {
    const offMatch = ledbox && (ledbox._idle || (ledbox.currentLayout && ledbox.currentLayout !== ledbox.layout))
    if (ledbox && typeof ledbox.clearResult === 'function') await ledbox.clearResult()
    if (pre) await holdPrematchScreen()
    // Without a pre-match the new game is painted at once, so a countdown still running (a warm-up
    // started before the game was picked) must not keep the break screen over it.
    else await stopCountdown({ expired: false, repaint: false })
    if (ledbox) ledbox._suppressPaint = true
    try {
      sourceManager.setSource(manualSource, { mode: 'manual' })
      manualSource.apply({ type: 'reset' })
      for (const side of ['left', 'right']) {
        const t = teams[side]
        manualSource.apply({ type: 'team', side, name: t.name, short: t.short })
      }
    } finally {
      if (ledbox) ledbox._suppressPaint = false
    }
    const state = manualSource.getState()
    clearUndo()
    resume.clear(sport)
    prematch = pre
    prematchGameId = pre ? gameId : null
    // A game started by hand is filed as prepared too, so the automatic pre-match never puts it
    // back after the scorer has moved on from it.
    if (gameId != null) autoPrepare.markPrepared(gameId)
    if (keepsHistory()) try { history.record({ type: 'reset' }, state, null, nowStamp(), nowClock()) } catch (e) { log.error('history', `record failed: ${e && e.message}`, e) }
    // File the match about to be played against its fixture, so its uploaded log links to the game.
    history.setGame(gameId)
    // A new game on the board: fetch its sheet now, while there may be an uplink.
    gameSheet.refresh().catch(() => {})
    try { resume.save(sport, state, nowStamp(), { prematch: pre, gameId }) } catch (e) { log.error('resume', `save failed: ${e && e.message}`, e) }
    touchedSinceStart = false
    // One paint, of the new state. Lifting idle repaints from the state the client now holds;
    // already on the scoreboard, push it. A pre-match: the names, now that the client has them,
    // until beginMatch().
    if (pre) { if (ledbox && typeof ledbox.showIdle === 'function') await ledbox.showIdle(true, { screen: 'auto' }) }
    else if (offMatch && typeof ledbox.showIdle === 'function') await ledbox.showIdle(false)
    else if (ledbox && typeof ledbox.pushState === 'function') await Promise.resolve(ledbox.pushState(state)).catch(() => {})
    clog.info(`new game from the ${why === 'automatic' ? 'schedule, automatically' : 'schedule'}${pre ? ' (pre-match: the board keeps the clock)' : ''}: ${teams.left.short || teams.left.name} v ${teams.right.short || teams.right.name}`, {
      sport, left: teams.left, right: teams.right, prematch: pre, gameId, ...(ip ? { ip } : {}),
    })
  }

  // May tonight's game be suggested for the board right now? { free, reason }. The rule is
  // "never interrupt a match": no countdown, no linked LAN match, and no match in the resume slot.
  //
  // The slot is the test, not the score. A match that has begun sits at 0-0 until the first rally
  // (the warm-up ran out, "Start match now", names typed and New pressed), and after a clean
  // restart the live board is blank while the real match waits in the slot for "Continue". Judging
  // by the live score took both for a free board and set another game up over them, which clears
  // the slot. So any saved game that is not a pre-match keeps the board busy; the slot empties on
  // its own when a match ends (archived), on Delete and on New, which is when the board is free.
  //
  // A pending pre-match is left alone while its own game is still current — 'already' when it IS
  // this game; one for an earlier slot the hall never started makes way.
  function autoBoardFree(game, nowMs) {
    if (countdown) return { free: false, reason: 'countdown' }
    if (sourceManager.status.mode === 'lan') return { free: false, reason: 'linked' }
    if (!manualSource) return { free: false, reason: 'no-source' }
    const sport = activeSport()
    const live = manualSource.getState() || {}
    const saved = resume.get(sport)
    const savedPre = !!saved && resume.isPrematch(sport)
    if (saved && !savedPre && !prematch) {
      return { free: false, reason: sameBoard(saved, live) ? 'match-in-progress' : 'saved-match' }
    }
    if (prematch || savedPre) {
      // Live pre-match first; a saved one not (yet) restored is judged by the slot.
      const s = prematch ? live : saved
      const preId = prematch ? prematchGameId : resume.prematchGameId(sport)
      const names = [s.team_a_name || s.team_a_short, s.team_b_name || s.team_b_short].map((n) => String(n || '').toLowerCase())
      const isGame = (g) => g && [g.home, g.away].every((n) => names.includes(String(n || '').toLowerCase()))
      if ((preId != null && String(preId) === String(game.id)) || (preId == null && isGame(game))) {
        return { free: false, reason: 'already' }
      }
      // Some other game's pre-match: keep it while that game is still due; a leftover from an
      // earlier slot the hall never started makes way. Unknown (typed by hand) always stays.
      const today = typeof schedule.gamesFor === 'function' ? schedule.gamesFor(sport).filter((g) => g.date === zurichDate(new Date(nowMs))) : []
      const other = preId != null ? today.find((g) => String(g.id) === String(preId)) : today.find(isGame)
      if (!other || inWindow(other, nowMs)) return { free: false, reason: 'prematch' }
      return { free: true, reason: 'stale-prematch' }
    }
    const fresh = !(Number(live.points_a) || Number(live.points_b) || Number(live.sets_won_a) || Number(live.sets_won_b))
    return { free: true, reason: fresh ? 'fresh' : 'match-over' }
  }

  // May the panel test (or its horn) take the panel right now? null = yes, else the refusal in the
  // words the console shows. The rule is "never over a match being played": not during a countdown
  // (a timeout, an interval, a warm-up — the hall is reading that clock), not on a linked match
  // (its score can arrive any second and would sit behind the test), and not while the scoreboard
  // shows a match that has started and is not over. Everything else is fine — the clock, the crest,
  // a pre-match, a fresh 0-0, a finished result: the test goes back to exactly that afterwards.
  function panelTestRefusal() {
    if (countdown) return 'A countdown is running — try again once it has ended.'
    if (sourceManager.status.mode === 'lan') return 'A linked match is on the board — the test would hide its score. Unlink it first.'
    const onScoreboard = !!ledbox && !ledbox._idle && (!ledbox.currentLayout || ledbox.currentLayout === ledbox.layout)
    if (onScoreboard && matchInPlay(sourceManager.getState())) {
      return 'A match is being played — the test would hide the score. Run it between matches, or put the clock up first (Game ▸ Clock).'
    }
    return null
  }
  // Started (anything scored) and not over, by the same rule the /live page uses (livePush toRow).
  function matchInPlay(state) {
    if (!state) return false
    const started = count(state.points_a) || count(state.points_b) || count(state.sets_won_a) || count(state.sets_won_b)
    if (!started) return false
    try { return !toRow(state, null, activeSport()).over } catch { return true }
  }

  // Bring back a game saved during its pre-match (Continue, or a restart — see
  // server.resumeInterruptedGame): the state goes in behind the names, and the pre-match is on
  // again exactly as it was left.
  async function applyPrematch(sport, saved) {
    if (ledbox && typeof ledbox.clearResult === 'function') await ledbox.clearResult()
    await holdPrematchScreen()
    sourceManager.setSource(manualSource, { mode: 'manual' })
    manualSource.apply({ type: 'set-state', state: saved })
    clearUndo()
    prematch = true
    if (ledbox && typeof ledbox.showIdle === 'function') await ledbox.showIdle(true, { screen: 'auto' })
    // The schedule's id for it, saved with the slot: without it a restored pre-match is known only
    // by its names, and one left over from an earlier slot could never give way (autoBoardFree).
    prematchGameId = resume.prematchGameId(sport)
    // …and the match about to start is that game's, as after the schedule tap itself. Without this
    // the first point (which ends the pre-match) left the board with no game at all: the match log
    // went up without its game_id and the game's live row was never written.
    history.setGame(prematchGameId)
    touchedSinceStart = false
    clog.info('pre-match restored — the board keeps the clock until the match starts', { sport })
  }
  // The saved game's schedule id back on the match log (history.setGame), which a restart empties.
  // Only when the slot has one: a slot saved without it (typed by hand, or by an older build) leaves
  // the log as it is.
  function restoreGame(sport) {
    const id = resume.gameId(sport)
    if (id != null) history.setGame(id)
  }
  async function restorePrematch(res, req, sport, saved) {
    await applyPrematch(sport, saved)
    return sendJson(res, 200, { ok: true, saved: resume.summary(sport), ...status(req) })
  }

  function status(req = null) {
    const { mode, matchId } = sourceManager.status
    return {
      mode, matchId,
      sport: settings ? settings.values.sport : 'volleyball',
      // A schedule start waiting on the clock for its warm-up / "Start match now" (see `prematch`).
      prematch,
      // Which of today's games that pre-match is (a Directus id), when the board knows; else null.
      prematchGameId: prematch ? prematchGameId : null,
      timeMode: ledbox && ledbox.timeMode === 'countdown' ? 'countdown' : 'clock',
      link: sourceManager.status.mode === 'lan' ? linkState : null,
      // Where the linked match comes from: 'lan' | 'board' | 'cloud' (see linkKind); null unlinked.
      linkSource: sourceManager.status.mode === 'lan' ? linkKind : null,
      // The linked match's PIN, never the PIN itself: 'none' | 'offered' | 'accepted' | 'refused'.
      linkPin: sourceManager.status.mode === 'lan' && sourceManager.active && typeof sourceManager.active.pinState === 'string' ? sourceManager.active.pinState : null,
      // Following by scoreboard code (followCode.js): the relays this board can look one up on, and the
      // running code link's state ('looking' | 'following' | 'lost' | 'rate-limited'), or how the last
      // one ended ('ended' | 'not-found' | 'rate-limited' | 'unsupported'). Never the code.
      followCode: followCodeView(),
      kickoffAt: kickoffOfGame(),
      // Tonight's home game(s) the console offers to set up (autoPrepare.js): [] or
      // [{ id, date, time, home, away, homeShort, awayShort, hall, league }] — public schedule data.
      suggestion: liveSuggestion(),
      // The schedule game the board is set up for (a Directus id), pre-match or not; null = a hand-
      // typed game. The console's match-sheet card follows it.
      gameId: currentGameId(),
      // Where the scorer sits (settings.js). The console mirrors its team cards by it; nothing on
      // the server side changes with it.
      orientation: settings ? settings.values.orientation : 'behind',
      language: settings ? settings.values.language : 'en',
      // Whether THIS requester needs the PIN to write, and why not when it doesn't (see pinView).
      ...pinView(req),
      build: consoleBuild,
      httpsOrigin: httpsOrigin && !(httpsValidTo && Date.now() >= httpsValidTo) ? httpsOrigin : null,
      // So the console knows whether its clock is wanted. `synchronized:false` is the console's
      // cue to offer one at unlock; `true` means NTP has it and the offer would be ignored anyway.
      clock: clockSync.viewSync(),
      // The hall internet, for the header: 'portal' means live scoring is paused until someone
      // logs the board in (Settings ▸ Hall internet); validUntil is when the portal's auto login
      // lapses. GET /api/uplink has the rest.
      uplink: { status: uplink.state.status, validUntil: uplink.state.validUntil },
      // OpenVolley on the board (BOARD_OPENVOLLEY=1, the C0270): whether its relay answers, and how
      // many matches it has live, for the Link tab's "Score with the OpenVolley eScoresheet" card. Null elsewhere.
      openvolley: boardOpenVolley ? { ...boardOV } : null,
      // OpenVolley online for devices on the board's Wi-Fi (ovOnline.js): Settings' switch, and on
      // the Link tab whether the board follows a live cloud match from this hall by itself. Null on a
      // board that has no such switch (the Point Hub DIY board, a test config).
      ovOnline: ovOnline && !(hardware && hardware.present) ? { ...ovOnline.view(), autoLink: !!cloudWs } : null,
      ledbox: {
        connected: ledbox.ready === true, host: ledbox.host, port: ledbox.port, layout: ledbox.currentLayout,
        // What the idle screen is doing, so the console can show 'Show clock' as the active choice.
        idle: !!ledbox._idle, clockHeld: !!(ledbox._idle && ledbox._clockHeld),
        // The panel test, while it is on the glass: { endsAt, remainingMs }; else null.
        test: typeof ledbox.testView === 'function' ? ledbox.testView() : null,
      },
      // The name sizes the match screen is painted with, per PANEL side — the operator's ceiling
      // after the mapper's shrink-to-fit — so the console's preview draws the names at the board's
      // own size instead of guessing (and a long name no longer runs into the set score there).
      // …and, beside it, which board this is and what it can do (boardIdentity.js): id, idSource,
      // label, caps { sports, panel, renderer }. Added, nothing renamed: fontsize stays where it was.
      board: { fontsize: matchFontsize(), fontMax: matchFontMax(), ...identity() },
      // The Point Hub board's charger and health, for the console header. Absent on the C0270.
      ...(hardware && hardware.present ? { hardware: hardware.brief() } : {}),
      state: sourceManager.getState(),
      ...undoView(),
      ...logView(),
    }
  }

  // The Game tab's live log line: how many entries the match in progress has, and the newest one
  // with the team names it is worded in. The whole list is GET /api/history/current, fetched only
  // when the scorer opens it — a five-setter's ~300 entries have no business on every poll.
  function logView() {
    if (!keepsHistory()) return { log: null }
    let m = null
    try { m = history.live() } catch { /* the log must never break the status */ }
    if (!m || !Array.isArray(m.events) || !m.events.length) return { log: null }
    return { log: { n: m.events.length, last: m.events[m.events.length - 1], team_a: m.team_a, team_b: m.team_b } }
  }

  // What the console's Undo button needs: whether there is anything to take back, and in words what
  // it is. Only while the hand-scored source is the one on the board — linked to a LAN match, an
  // undo would silently repaint a different score than the one the hall is watching.
  function undoView() {
    const live = sourceManager.status.mode === 'manual' && manualSource && manualSource.canUndo === true
    return { canUndo: !!live, undoLabel: live ? String(manualSource.undoLabel || '') : '' }
  }

  // A fresh match on the board: nothing before it is undoable, in the source or in the log.
  function clearUndo() {
    if (manualSource && typeof manualSource.clearUndo === 'function') manualSource.clearUndo()
    history.clearUndo()
  }

  // The exact SetSections payload the LedBox is showing right now, folded into a
  // { sectionName: {text,color} } map so a browser can render a 1:1 mirror of the
  // physical board. Works with or without hardware (it maps the live liveState the
  // same way the LedboxClient does before pushing).
  function board() {
    return {
      layout: ledbox.layout,
      connected: ledbox.ready === true,
      mode: sourceManager.status.mode,
      countdown: countdownView(),
      screen: matchScreen(),
    }
  }

  // The livestream scorebug (overlay.js) for the match on the board, and the countdown the panel is
  // showing, if any — the same one countdownView() serves the mirror.
  function overlayView() {
    const cd = countdownView()
    return toOverlay(sourceManager.getState(), {
      sport: activeSport(),
      countdown: cd ? { label: cd.label, team: countdown ? countdown.team : '', remainingMs: cd.remainingMs } : null,
    })
  }

  // The match screen exactly as the real paint builds it — same mapper, same options — so
  // /api/board (and the virtual panel it feeds) and the console preview show the same name sizes
  // and counter colours as the panel on the wall.
  function matchScreen() {
    const state = sourceManager.getState() || {}
    return sectionsToScreen(ledbox.mapper.toSections(state, {
      totalTimeouts: ledbox.totalTimeouts, totalSubs: ledbox.totalSubs,
      ...ledbox.fontCeilings(state),
      // SATZBALL / MATCHBALL while its turn is up, as on the panel.
      callout: typeof ledbox.calloutNow === 'function' ? ledbox.calloutNow() : null,
    }))
  }

  // The name sizes are stored per team, as the left and the right team at the start of the match,
  // so a court switch takes each size along. Every client speaks panel halves, the tablet app's
  // Game tab included, so the API swaps the two keys while the teams are on the other halves. The
  // same swap works in both directions, and on a patch that carries only one of the keys.
  function panelFontView(values) {
    if (!teamsCrossed(sourceManager.getState())) return values
    const out = { ...values }
    delete out.matchFontMaxLeft
    delete out.matchFontMaxRight
    if ('matchFontMaxLeft' in values) out.matchFontMaxRight = values.matchFontMaxLeft
    if ('matchFontMaxRight' in values) out.matchFontMaxLeft = values.matchFontMaxRight
    return out
  }

  // The ceilings per panel half, so a console notices that a court switch moved them.
  function matchFontMax() {
    if (!settings) return null
    const v = panelFontView(settings.values)
    return { left: v.matchFontMaxLeft, right: v.matchFontMaxRight }
  }

  // Per-side team-name font size of the match screen (team1 = panel left, team2 = panel right in
  // every sport's mapper). Never throws: a status poll must not fail over a preview nicety.
  function matchFontsize() {
    try {
      const screen = matchScreen()
      const px = (n) => { const v = Number(screen[n] && screen[n].fontsize); return Number.isFinite(v) && v > 0 ? v : null }
      return { left: px('team1'), right: px('team2') }
    } catch { return { left: null, right: null } }
  }

  // Query the scorer laptop's relay for its match list; never throws (failures land in errors[]).
  // Tries the configured relay (see configuredRelay) at each of its HTTP bases — its own origin,
  // then :5173 — then a laptop found earlier this session, then, if nothing answered and this boot
  // allows it, searches the board's networks. Answers { matches, errors, relay } where `relay` says
  // which address answered or what was tried, so the Link tab can show it instead of an empty list.
  async function listMatches() {
    const errors = []
    const matches = []
    const tried = []
    // OpenVolley's server, asked alongside the laptop search (it is the board's uplink either way, and
    // a hall without internet answers fast): its rows come after the laptop's.
    const cloudP = cloudWs ? cloudMatches() : null
    const conf = configuredRelay()
    const label = (wsUrl, http) => (wsUrl ? relayHostLabel(wsUrl) : relayHostLabel(http))
    const candidates = []
    if (conf) candidates.push({ wsUrl: conf.wsUrl, source: conf.source, httpUrls: relayHttpCandidates(conf.wsUrl, conf.httpOverride, httpOpts) })
    if (activeRelay && activeRelay.source === 'discovered' && !candidates.some((c) => c.wsUrl === activeRelay.wsUrl)) {
      candidates.push({ wsUrl: activeRelay.wsUrl, source: 'discovered', httpUrls: uniq([activeRelay.httpUrl, ...relayHttpCandidates(activeRelay.wsUrl, '', httpOpts)]) })
    }
    let hit = null
    for (const c of candidates) {
      const r = await listFrom(c.httpUrls, tried)
      if (r) { hit = { ...c, ...r }; break }
    }
    let scan = null
    if (!hit && discoveryOn) {
      scan = await discover()
      for (const f of scan.found) {
        if (candidates.some((c) => c.wsUrl === f.wsUrl)) continue
        const r = await listFrom(uniq([f.httpUrl, ...relayHttpCandidates(f.wsUrl, '', httpOpts)]), tried)
        if (r) { hit = { wsUrl: f.wsUrl, source: 'discovered', ...r }; break }
      }
    }
    const configured = conf ? { address: label(conf.wsUrl, conf.httpOverride), source: conf.source } : null
    const searched = scan ? scan.subnets : null
    if (hit) {
      activeRelay = { wsUrl: hit.wsUrl, httpUrl: hit.httpUrl, source: hit.source }
      for (const m of hit.list) {
        if (!m || typeof m !== 'object') continue
        const num = m.gameNumber || m.game_n || m.id
        const home = m.homeShort || m.home_short || m.homeTeam || m.home || ''
        const away = m.awayShort || m.away_short || m.awayTeam || m.away || ''
        const teams = home || away ? ` ${home}-${away}` : ''
        // Clamped rather than passed through: this id is rendered by the console's match list
        // and posted straight back to /api/link, so whatever answers at the relay address gets a
        // say in what lands there. An id can only ever be word characters, a dot or a dash.
        // `relay` names the laptop that listed it; POST /api/link sends it back (see linkRelay).
        matches.push({ source: 'lan', id: safeMatchId(m.id), label: `${num}${teams}`, live: m.status === 'live', relay: relayHostLabel(hit.wsUrl) })
        rememberListedGame(safeMatchId(m.id), m.gameNumber ?? m.game_n)
      }
      clog.debug(`relay ${label(hit.wsUrl, hit.httpUrl)} listed ${matches.length} match(es)`, { count: matches.length, httpUrl: hit.httpUrl, source: hit.source })
      if (hit.source === 'discovered' && conf && conf.source !== 'default') {
        clog.warn(`the scorer laptop address ${configured.address} did not answer; using ${label(hit.wsUrl)}, found on the network`, { configured, found: hit.wsUrl })
      }
    } else {
      activeRelay = null
      const nets = searched && searched.length ? searched.map((p) => `${p}.x`).join(', ') : ''
      if (!conf && !discoveryOn) {
        errors.push('lan: no relay configured (no scorer laptop address set)')
      } else if (!conf || conf.source === 'default') {
        // Nothing was set up, so nothing was expected: the board itself and the search came up empty.
        const at = conf ? ` at ${configured.address}` : ''
        errors.push(scan
          ? `lan: no scorer laptop found${nets ? ` on ${nets}` : ' (the board runs no network to search)'}${tried.length ? `; nothing answered${at}` : ''}`
          : `lan: no OpenVolley relay answered${at} — ${tried.map((t) => t.error).join('; ') || 'nothing to try'}`)
      } else {
        errors.push(`lan: no OpenVolley relay answered at ${configured.address} — ${tried.slice(0, 2).map((t) => `${t.url}: ${t.error}`).join('; ')}${scan ? (nets ? `; searched ${nets}: no other scorer laptop found` : '') : ''}`)
      }
      clog.warn(`could not list matches: ${errors[errors.length - 1].replace(/^lan: /, '')}`, { configured, tried, searched })
    }
    const cloud = cloudP ? await cloudP : null
    if (cloud && cloud.ok) matches.push(...cloud.rows)
    return {
      matches,
      errors,
      // The cloud list: { ok, address, count, hall, error }; null on a board that does not ask it.
      cloud: cloud ? { ok: cloud.ok, address: relayHostLabel(cloudWs), count: cloud.ok ? cloud.rows.length : 0, hall: cloud.ok ? cloud.rows.filter((m) => m.hall).length : 0, error: cloud.error || null } : null,
      relay: {
        ok: !!hit,
        address: hit ? label(hit.wsUrl, hit.httpUrl) : (configured && configured.address) || null,
        source: hit ? hit.source : (conf ? conf.source : null),
        configured,
        tried: tried.map((t) => `${t.url} — ${t.error}`),
        searched,
        found: scan ? scan.found.length : null,
      },
    }
  }

  // GET <base>/api/match/list for each base in turn; the first real match list wins. Every failure
  // is recorded in `tried` with the URL, so the console can say WHERE it looked.
  async function listFrom(httpUrls, tried) {
    for (const httpUrl of httpUrls) {
      const url = `${httpUrl}/api/match/list`
      try {
        const resp = await fetch(url, { signal: AbortSignal.timeout(2000), headers: { accept: 'application/json' } })
        if (!resp.ok) {
          try { await resp.body?.cancel() } catch { /* already gone */ }
          throw new Error(`answered HTTP ${resp.status}`)
        }
        const data = await resp.json().catch(() => null)
        const list = Array.isArray(data) ? data : (data && typeof data === 'object' ? (data.matches || data.list) : null)
        if (!Array.isArray(list)) throw new Error('answered, but not with a match list')
        return { list, httpUrl }
      } catch (err) {
        const why = err && err.name === 'TimeoutError' ? 'timed out'
          : (err && err.cause && (err.cause.code || err.cause.message)) || (err && err.message) || String(err)
        tried.push({ url, error: why })
        clog.debug(`no match list at ${url}: ${why}`, { url, error: why })
      }
    }
    return null
  }

  // --- OpenVolley's server (the cloud) ---------------------------------------------------------
  // GET https://backend.openvolley.app/api/match/list lists a match with the referee connection on to
  // everyone, and any other match only to a caller on the same public address as its scorer — so the
  // board, behind the hall's NAT with the scorer's tablet (OpenVolley online, ovOnline.js), sees the
  // hall's own matches. A row is `hall` when that is provable: listed with the referee connection off
  // (only the hall's address gets those), or its game number is one of this board's own games in the
  // schedule. Only the board's sport (indoor for volleyball, beach for beach volleyball), never a test
  // match, only scheduled or live. Clamped like the laptop's rows: they are rendered by the console
  // and posted straight back to /api/link.
  const cloudWs = cloudRelay ? String(cloudRelay) : ''
  const cloudHttp = cloudWs ? (relayHttpCandidates(cloudWs)[0] || '') : ''
  const CLOUD_LIST_TIMEOUT_MS = 4000
  const CLOUD_OTHER_MAX = 30
  const cloudText = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max)
  async function cloudMatches() {
    const sportType = activeSport() === 'volleyball' ? 'indoor' : activeSport() === 'beach' ? 'beach' : null
    if (!sportType || !cloudHttp) return { ok: true, rows: [] }
    let list
    try {
      const resp = await fetch(`${cloudHttp}/api/match/list`, { signal: AbortSignal.timeout(CLOUD_LIST_TIMEOUT_MS), headers: { accept: 'application/json' } })
      if (!resp.ok) { try { await resp.body?.cancel() } catch { /* gone */ } throw new Error(`answered HTTP ${resp.status}`) }
      const data = await resp.json().catch(() => null)
      list = Array.isArray(data) ? data : (data && Array.isArray(data.matches) ? data.matches : null)
      if (!list) throw new Error('answered, but not with a match list')
    } catch (err) {
      const why = err && err.name === 'TimeoutError' ? 'timed out'
        : (err && err.cause && (err.cause.code || err.cause.message)) || (err && err.message) || String(err)
      clog.debug(`no cloud match list at ${cloudHttp}: ${why}`, { url: cloudHttp, error: why })
      return { ok: false, rows: [], error: `cloud: ${why}` }
    }
    const rows = []
    for (const m of list) {
      if (!m || typeof m !== 'object' || m.id == null || m.test === true) continue
      if ((m.sportType === 'beach' ? 'beach' : 'indoor') !== sportType) continue
      const st = m.status == null || m.status === '' ? 'scheduled' : String(m.status)
      if (st !== 'live' && st !== 'scheduled') continue
      const id = safeMatchId(m.id)
      if (!id) continue
      const num = cloudText(m.gameNumber || m.game_n || '', 24)
      const home = cloudText(m.homeShort || m.homeTeam || m.home || '', 40)
      const away = cloudText(m.awayShort || m.awayTeam || m.away || '', 40)
      const referee = m.refereeConnectionEnabled === true
      let ours = false
      try { ours = !!(num && typeof schedule.gameByNumber === 'function' && schedule.gameByNumber(num, { sport: activeSport() })) } catch { ours = false }
      const teams = home || away ? `${home}-${away}` : ''
      rememberListedGame(id, num)
      rows.push({ source: 'cloud', id, label: [num, teams].filter(Boolean).join(' ') || id, live: st === 'live', relay: relayHostLabel(cloudWs), hall: !referee || ours, referee })
    }
    // The hall's own first, live before scheduled; somebody else's (referee connection on, not in the
    // schedule) after, and only so many — the cloud lists those for every hall in the country.
    const rank = (m) => (m.hall ? 0 : 2) + (m.live ? 0 : 1)
    rows.sort((a, b) => rank(a) - rank(b))
    const hall = rows.filter((m) => m.hall)
    return { ok: true, rows: [...hall, ...rows.filter((m) => !m.hall).slice(0, CLOUD_OTHER_MAX)] }
  }

  // Link a cloud match: the same steps as POST /api/link's LAN branch.
  async function linkCloudMatch(matchId, { why = '', ip = null, pin = null } = {}) {
    if (ledbox && ledbox.resultLayout && ledbox.currentLayout === ledbox.resultLayout && typeof ledbox.clearResult === 'function') await ledbox.clearResult().catch(() => {})
    if (ledbox && ledbox._idle && typeof ledbox.showIdle === 'function') await ledbox.showIdle(false)
    dropPrematch(`linked a match on OpenVolley's server (${why})`)
    clog.info(`linking to match ${matchId} on OpenVolley's server ${relayHostLabel(cloudWs)} (${why})${pin ? ', with the match PIN' : ''}`, { matchId, relayUrl: cloudWs, why, ip })
    const lan = linkedSource(cloudWs, matchId, { pin })
    watchLinkedMatch(lan, matchId)
    linkKind = 'cloud'
    sourceManager.setSource(lan, { mode: 'lan', matchId })
  }

  // With OpenVolley online ON the scorer's tablet is on the cloud, so nobody is at the console to
  // link the board: it follows the one live match from this hall by itself — the same rules as the
  // board's own OpenVolley below (followLocalScorer): only when exactly one is live, never over a
  // hand-scored game in play or a countdown, never over a laptop's or the board's own match, and
  // never while the board's own OpenVolley has one live. A linked cloud match that is still going
  // stays linked; once it has ended the next live one takes over. Every 10 s, and only while the
  // switch is on — off, the board never asks the cloud by itself.
  let cloudFollowTimer = null
  let cloudLinking = false
  const CLOUD_FOLLOW_MS = 10_000
  async function followCloudScorer() {
    if (!cloudWs || !ovOnline || cloudLinking) return
    if (!ovOnline.view().enabled) return
    if (!ledbox || ledbox.ready !== true || countdown) return
    const { mode, matchId } = sourceManager.status
    if (mode === 'lan' && linkKind !== 'cloud') return
    if (mode === 'lan' && linkState !== 'ended') return
    if (mode !== 'lan' && !ledbox._idle && matchInPlay(sourceManager.getState())) return
    if (boardOpenVolley && boardOV.live > 0) return
    cloudLinking = true
    try {
      const r = await cloudMatches()
      if (!r.ok) return
      const live = r.rows.filter((m) => m.live && m.hall)
      if (live.length !== 1) return
      if (mode === 'lan' && live[0].id === matchId) return
      // Looked again after the wait: the operator may have started something meanwhile.
      const now = sourceManager.status
      if (countdown || (now.mode === 'lan' && (linkKind !== 'cloud' || linkState !== 'ended')) || (now.mode !== 'lan' && !ledbox._idle && matchInPlay(sourceManager.getState()))) return
      await linkCloudMatch(live[0].id, { why: 'OpenVolley online: the one live match from this hall' })
    } catch (err) {
      clog.warn(`could not follow the cloud match: ${err.message}`, { error: err.message })
    } finally {
      cloudLinking = false
    }
  }
  server.followCloudScorer = followCloudScorer
  server.savedFollowCode = savedFollowCode
  server.resumeFollowCode = resumeFollowCode
  // Right after the switch goes on, rather than up to 10 s later.
  const cloudFollowSoon = () => { if (cloudFollowTimer) setTimeout(() => { followCloudScorer().catch(() => {}) }, 1500).unref?.() }
  server.startCloudFollow = () => {
    if (!cloudWs || !ovOnline || cloudFollowTimer) return
    cloudFollowTimer = setInterval(() => { followCloudScorer().catch(() => {}) }, CLOUD_FOLLOW_MS)
    if (cloudFollowTimer.unref) cloudFollowTimer.unref()
  }

  // Boot recovery after a crash. The unit is Restart=always, and until this existed a bridge that
  // died at 22-21 came back on the crest with 0-0 behind it and stayed there until somebody
  // realised and pressed Continue — so a repeating fault (an OOM, a bad reply from the panel)
  // meant the scoreboard silently lost the match in front of the hall, while `systemctl is-active`
  // still said `active`.
  //
  // Caller decides WHETHER to call this; see the unclean-shutdown marker in appliance.js. The
  // deliberate restarts (a deploy, a sport switch) shut down cleanly and do not, because an
  // operator is standing there and the game menu is the right answer for them. Note we cannot
  // key this on the slot's age instead: the board has no RTC, and its clock has been 36 h out.
  //
  // Same steps as the "continue" branch of POST /api/game, in the same order and for the same
  // reason — pushState is suppressed while an idle screen is up, so idle must be lifted first or
  // the crest stays on the panel and the scoreboard goes unpainted until the next point.
  server.resumeInterruptedGame = async () => {
    const sport = activeSport()
    const saved = resume.get(sport)
    if (!saved) return null
    const info = resume.summary(sport)
    // A game still in its pre-match comes back to the pre-match: the clock, not the scoreboard.
    if (resume.isPrematch(sport)) {
      await applyPrematch(sport, saved)
      return info
    }
    if (ledbox && ledbox._idle && typeof ledbox.showIdle === 'function') await ledbox.showIdle(false)
    sourceManager.setSource(manualSource, { mode: 'manual' })
    restoreGame(sport) // see the continue branch of POST /api/game
    manualSource.apply({ type: 'set-state', state: saved })
    clearUndo()
    touchedSinceStart = false
    dropPrematch('restored an interrupted match')
    clog.warn('restored the interrupted match after an unclean shutdown — press New if this is not the game in the room', {
      sport, teams: info && info.teams, points: info && info.points, sets: info && info.sets, updatedAt: info && info.updatedAt,
    })
    return info
  }

  // End every open log stream. Called by the appliance's close() before it closes the listeners,
  // so an open /logs tab can't hold the shutdown; the browser's EventSource reconnects on its own
  // once the new process is up.
  // Whether the saved slot for the active sport is a pre-match. The appliance restores one at every
  // boot, clean or not: the board shows the clock at boot anyway, so bringing the pre-match back
  // only puts the console's "Ready" banner (and the names) back where the scorer left them.
  server.savedPrematch = () => resume.isPrematch(activeSport())

  // The game a state belongs to, for the live publisher's per-game row (see liveFixture above).
  server.liveFixture = liveFixture

  // One automatic pre-match decision, now (the selftest drives it; the board runs it every 30 s).
  server.autoPrepareTick = () => autoPrepare.tick()
  // Stop the schedule's timers and the auto-prepare ticker, and abort a fetch in flight. The
  // appliance calls it on shutdown.
  // The self-test on the panel: the test screen goes up first, because it owns the way back. After
  // the modules, the numbers and colour bars stay a few seconds for the eye: dead pixels and wrong
  // colours cannot be measured. Exposed for the appliance's run at boot.
  async function runHardwareSelfTest() {
    const up = await ledbox.showTest({ ms: 30000 })
    if (!up.ok) return { ok: false, failed: [], stepsMa: [], error: up.reason === 'missing' ? 'The board has no test screen yet.' : 'The test screen did not reach the panel.' }
    const result = await hardware.runSelfTest({
      modules: ledbox.testModules,
      paint: (i) => ledbox.paintSelfTest(i),
    })
    await ledbox.showTest({ ms: 4000 }).catch(() => {})
    return result
  }
  server.runHardwareSelfTest = runHardwareSelfTest

  // The board's own OpenVolley on its touchscreen: nobody is at a second device to link the board to
  // the match, so it follows the local relay by itself. The same on a C0270 that serves OpenVolley
  // itself (BOARD_OPENVOLLEY=1, provisioning/setup-openvolley-web.sh): the scorer is on a phone or
  // tablet in OpenVolley, not at the console. On the touchscreen board only the console rules it out: after an
  // appliance restart the start-screen choice is gone, and with no OpenVolley running there is no
  // relay to find anyway. Only ever a LIVE
  // match, only one at a time, and never over a hand-scored game in play or a countdown. A match that
  // is still live stays linked; a new one takes over once the old one has left the live list.
  const LOCAL_RELAY = localRelayUrl || 'ws://127.0.0.1:8080'
  let localRelayTimer = null
  let localLinking = false
  async function followLocalScorer() {
    if (localLinking || (!boardOpenVolley && (screenNow || opt('screenApp')) === 'console') || !ledbox || ledbox.ready !== true || countdown) return
    const { mode, matchId } = sourceManager.status
    if (mode !== 'lan' && !ledbox._idle && matchInPlay(sourceManager.getState())) return
    // A match followed by its scoreboard code was chosen on the console: it stays until it has ended.
    if (mode === 'lan' && linkKind === 'code' && linkState !== 'ended') return
    localLinking = true
    try {
      const r = await listFrom(relayHttpCandidates(LOCAL_RELAY, '', httpOpts), [])
      if (!r) return
      const live = r.list.filter((m) => m && m.status === 'live').map((m) => safeMatchId(m.id))
      // The same match linked through the cloud: taken here instead, or the score stops when the
      // hall's internet does.
      if (mode === 'lan' && linkKind !== 'cloud' && live.includes(matchId)) return
      if (live.length !== 1) return
      if (ledbox.resultLayout && ledbox.currentLayout === ledbox.resultLayout && typeof ledbox.clearResult === 'function') await ledbox.clearResult()
      if (ledbox._idle && typeof ledbox.showIdle === 'function') await ledbox.showIdle(false)
      dropPrematch('the board\'s own OpenVolley has a live match')
      clog.info(`following the live match ${live[0]} in the board's own OpenVolley`, { matchId: live[0] })
      const lan = linkedSource(LOCAL_RELAY, live[0])
      watchLinkedMatch(lan, live[0])
      linkKind = 'board'
      sourceManager.setSource(lan, { mode: 'lan', matchId: live[0] })
    } catch (err) {
      clog.warn(`could not follow the board's own OpenVolley: ${err.message}`, { error: err.message })
    } finally {
      localLinking = false
    }
  }
  // The hardware and the screen exist only where pointhubd runs: nothing starts on the C0270.
  server.startHardware = (inputs) => {
    if (!hardware) return
    hardware.start(() => ({ ...inputs(), uplink: uplink.state.status, panelConnected: !!ledbox && ledbox.ready === true, driverLive: !!liveDriver() }))
    localRelayTimer = setInterval(() => { if (hardware.present) followLocalScorer().catch(() => {}) }, 3000)
    if (localRelayTimer.unref) localRelayTimer.unref()
  }
  server.followLocalScorer = followLocalScorer

  // Stop following the eScoresheet and score here, from the score the board shows now (the linked
  // state, OpenVolley's own format, which the scoring sources load as they load a resume).
  function takeOverFromScoresheet(req) {
    const from = { mode: sourceManager.status.mode, matchId: sourceManager.status.matchId }
    const shown = sourceManager.getState()
    try {
      if (shown && typeof shown === 'object') manualSource.apply({ type: 'set-state', state: shown })
    } catch (err) {
      clog.warn(`could not carry the scoresheet's score over: ${err.message}`, { error: err.message })
    }
    sourceManager.setSource(manualSource, { mode: 'manual' })
    clog.warn('the scorer stopped following the OpenVolley eScoresheet and scores here', { ...from, ip: clientIp(req) })
  }
  // The C0270 with OpenVolley on the board: the same follow, with no hardware behind it.
  // Its own timer: on the C0270 startHardware's one runs too, but only acts where the hardware is.
  // Each tick also asks the board's OpenVolley for its list, for /api/status.openvolley.
  let boardFollowTimer = null
  // Only the newest look writes: one still in flight from before a change must not overwrite it.
  let boardOVSeq = 0
  async function checkBoardOV() {
    const mine = ++boardOVSeq
    const r = await listFrom(relayHttpCandidates(LOCAL_RELAY, '', httpOpts), [])
    if (mine !== boardOVSeq) return
    boardOV.running = !!r
    boardOV.live = r ? r.list.filter((m) => m && m.status === 'live').length : 0
    boardOV.checkedAt = Date.now()
  }
  server.checkBoardOpenVolley = checkBoardOV
  server.startLocalFollow = () => {
    if (!boardOpenVolley || boardFollowTimer) return
    const tick = () => { checkBoardOV().catch(() => {}).then(() => followLocalScorer()).catch(() => {}) }
    tick()
    boardFollowTimer = setInterval(tick, 3000)
    if (boardFollowTimer.unref) boardFollowTimer.unref()
  }

  server.stopBackground = () => {
    if (localRelayTimer) clearInterval(localRelayTimer)
    if (boardFollowTimer) clearInterval(boardFollowTimer)
    if (cloudFollowTimer) clearInterval(cloudFollowTimer)
    if (hardware) hardware.stop()
    if (matchUpload) matchUpload.stop()
    gameSheet.stop()
    autoPrepare.stop()
    uplink.stop()
    uplink.login.dropSession()
    if (typeof schedule.stop === 'function') schedule.stop()
    offTrusted()
  }

  server.closeStreams = () => {
    for (const res of streams) { try { res.end() } catch { /* already gone */ } }
    streams.clear()
  }

  return server
}

// Acknowledge an entry ON THE BOARD, not just in the operator's app: the scored point (or
// the substitution just used up) blinks for a couple of seconds. The mapper always paints
// physical left -> section 1, so the action's side maps straight onto the section number.
// Only additions blink — correcting a mistake downward should be quiet.
function pulseForAction(ledbox, action = {}, settings = null, state = null) {
  if (!ledbox || typeof ledbox.pulse !== 'function') return
  if (!(Number(action.delta) > 0)) return // only a real +1 blinks — not a typed correction
  const s = settings ? settings.values : {}
  const ms = s.blinkMs
  const n = action.side === 'right' ? '2' : '1'
  // Blink in the team's own colour (the board would otherwise use the layout default).
  const v = state ? toLeftRight(state) : null
  const color = v ? (action.side === 'right' ? v.rightColor : v.leftColor) : null
  if (action.type === 'point' && s.blinkPoint !== false) ledbox.pulse(`score${n}`, ms, color)
  else if (action.type === 'sub' && s.blinkSub !== false) ledbox.pulse(`sub${n}`, ms, color)
}

// --- helpers ---

// A same-origin fetch — which is everything the console, the mirror and the log page do — sends
// no Origin header at all, so "absent" HAS to count as same-origin or the scorer's own tablet
// stops working. Non-browser clients (curl, the selftests, deploy-board.sh) send none either.
function isSameOrigin(req) {
  const origin = req.headers.origin
  if (!origin) return true
  const host = req.headers.host || ''
  return origin === `http://${host}` || origin === `https://${host}`
}

// Reflect a same-origin Origin; answer a foreign one with no Access-Control-Allow-Origin at all,
// which is what stops another LAN page reading the board's state and log trail out of it.
function corsHeaders(req) {
  const origin = req.headers.origin
  if (origin && isSameOrigin(req)) return { ...CORS, 'Access-Control-Allow-Origin': origin }
  return { ...CORS }
}

// One 60s window per source address. The map is swept of expired windows once it grows past
// UI_RATE_MAX_IPS, and cleared outright if that isn't enough — the rate limiter for an
// unauthenticated route must not itself become the unbounded thing it exists to prevent.
function uiRateOk(ip, now) {
  let r = uiRate.get(ip)
  if (!r || now - r.windowStart > 60000) { r = { windowStart: now, count: 0 }; uiRate.set(ip, r) }
  if (uiRate.size > UI_RATE_MAX_IPS) {
    for (const [k, v] of uiRate) if (now - v.windowStart > 60000) uiRate.delete(k)
    if (uiRate.size > UI_RATE_MAX_IPS) { uiRate.clear(); uiRate.set(ip, r) }
  }
  return ++r.count <= UI_LOG_PER_MIN
}

// Strip a team colour that isn't a #rrggbb literal out of an action before it reaches the
// source. Dropped rather than rejected, and reported through `onDrop` so the trail still shows
// that something tried. `set-state` is included because that is how a whole board — colours and
// all — arrives from the resume slot and from the direct-entry editor.
function scrubColors(action, onDrop) {
  if (action.type === 'team' && action.color != null && !HEX_COLOR.test(String(action.color))) {
    onDrop(String(action.color))
    delete action.color
  }
  if (action.type === 'set-state' && action.state && typeof action.state === 'object') {
    for (const k of ['team_a_color', 'team_b_color']) {
      const v = action.state[k]
      if (v != null && !HEX_COLOR.test(String(v))) { onDrop(String(v)); delete action.state[k] }
    }
  }
}

// `teams` from POST /api/game { choice:'new', teams:{ left:{name,short}, right:{name,short} } },
// clamped the way every other operator-typed string bound for the panel is (see /api/result):
// printable ASCII plus the accented Latin-1 letters the panel font carries. null when the body
// names no team at all, which keeps the plain New exactly as it was.
function cleanTeams(teams) {
  if (!teams || typeof teams !== 'object') return null
  const line = (v, max) => String(v == null ? '' : v).replace(/[^\x20-\x7EÀ-ÿ]/g, '').replace(/\s+/g, ' ').trim().slice(0, max)
  const side = (t) => ({ name: line(t && t.name, 40), short: line(t && t.short, 12) })
  const out = { left: side(teams.left), right: side(teams.right) }
  const any = (t) => t.name || t.short
  return any(out.left) || any(out.right) ? out : null
}

// Is the live board the same game as the saved slot? Compared by what the hall sees, key-order
// independent: the slot is a JSON round-trip of an earlier getState(), so reference or
// string equality of the objects would never hold.
function sameBoard(a, b) {
  const stable = (v) => (Array.isArray(v)
    ? `[${v.map(stable).join(',')}]`
    : v && typeof v === 'object'
      ? `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`
      : JSON.stringify(v))
  return stable(a) === stable(b)
}

// A relay-supplied match id, clamped to something that can only ever be an id.
// One line of the result screen: printable ASCII plus the accented Latin-1 letters the panel font
// carries, clamped to the box. Shared by POST /api/result and a linked match's end.
const uniq = (arr) => [...new Set(arr.filter(Boolean))]
const resultLine = (v, max) => String(v == null ? '' : v).replace(/[^\x20-\x7EÀ-ÿ]/g, '').slice(0, max)
const safeMatchId = (v) => String(v).replace(/[^\w.-]/g, '').slice(0, 64)
// A Directus game id from the console (a number today), clamped the same way; null when absent.
const cleanGameId = (v) => (v == null || v === '' ? null : String(v).replace(/[^\w.-]/g, '').slice(0, 64) || null)

// Pipe one log rotation into an already-open response. Resolves on 'close', which fires after
// end, error or destroy alike — an unreadable rotation is skipped exactly the way the old
// readFileSync's catch skipped it, because half a trail beats a failed download.
function pipeFile(filePath, res) {
  return new Promise((resolve) => {
    const stream = fs.createReadStream(filePath)
    stream.on('error', () => { /* skip an unreadable rotation */ })
    stream.on('close', resolve)
    res.on('close', () => stream.destroy())
    stream.pipe(res, { end: false })
  })
}

// Who sent this — enough to tell the scorer's tablet from a spectator's phone on the venue LAN.
function clientIp(req) {
  const raw = (req.socket && req.socket.remoteAddress) || ''
  return raw.replace(/^::ffff:/, '') // unwrap the IPv4-mapped IPv6 form
}

// Counters arrive either as a number or as an array of entries (timeouts/subs carry detail in
// some sources); both mean "how many".
const count = (v) => (Array.isArray(v) ? v.length : Number(v) || 0)

// One readable sentence per action for the log's message column. The structured payload
// logged alongside carries the raw action, so this only has to be scannable.
function actionLine(action, state) {
  const score = `${count(state.points_a)}-${count(state.points_b)}`
  const side = action.side === 'right' ? 'right' : 'left'
  const d = Number(action.delta)
  const delta = Number.isFinite(d) ? `${d > 0 ? '+' : ''}${d}` : ''
  switch (action.type) {
    case 'point': return `point ${side} ${delta} → ${score}`
    case 'set': return `set ${side} ${delta}`
    case 'timeout': return `timeout ${side} ${delta}`
    case 'sub': return `sub ${side} ${delta}`
    case 'serve': return `serve → ${action.side || action.value || '?'}`
    case 'serve-order': return 'beach serve order set'
    case 'serve-player': return `serving player → ${action.player ?? '?'}`
    case 'swap': return 'sides swapped'
    case 'team': return `team ${side} edited`
    case 'next-set': return `next set → ${count(state.sets_won_a)}-${count(state.sets_won_b)}`
    case 'remove-set': return 'set removed'
    case 'reset': return 'match reset'
    case 'set-state': return `state set directly → ${score}`
    default: return `${action.type} ${side}`.trim()
  }
}

// Local wall-clock stamp "YYYY-MM-DD HH:MM" for history entries. (The board clock may be
// off until it gets NTP on the venue LAN; the timeline stays internally consistent.)
function nowStamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

// Time of day for a single entry in the match log. Seconds, not minutes: a rally, its correction
// and the timeout that followed can all fall inside one minute, and a play-by-play in which they
// share a timestamp cannot be read back in order.
function nowClock() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

// Fold a SetSections `value` array into { sectionName: { text, color } } — mirrors
// MockLedbox._applySections so the web view shows exactly what the device holds.
function sectionsToScreen(sections) {
  const screen = {}
  for (const s of sections) {
    // The WRITE shape carries ONE attribute per entry, so a section appears once per
    // attribute. Accumulate into the existing entry — replacing it lets the `color`
    // entry wipe the `text` the same section set a moment earlier.
    const cur = screen[s.name] || (screen[s.name] = {})
    const attrs = Array.isArray(s.value) ? s.value : [s.value]
    for (const a of attrs) {
      if (a.attrib === 'text') cur.text = a.value
      if (a.attrib === 'color') cur.color = a.value
      if (a.attrib === 'fontsize') cur.fontsize = a.value
    }
  }
  return screen
}

// ── The tablet app's release (/app/…) ─────────────────────────────────────────────────────────
// A fixed map, never a path taken from the URL: only these two files are ever read from the dist
// directory. no-store on both, because the app decides whether to update from version.json and a
// cached copy would hide a release (or offer one that is gone).
const APP_FILES = {
  '/app/version.json': { file: 'version.json', type: 'application/json; charset=utf-8' },
  '/app/pointhub.apk': { file: 'pointhub.apk', type: 'application/vnd.android.package-archive', download: 'pointhub.apk' },
}

function serveAppFile(res, dir, { file, type, download }) {
  fs.readFile(path.join(dir, file), (err, buf) => {
    if (err) return send(res, 404, 'not found', { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Length': buf.length }
    if (download) headers['Content-Disposition'] = `attachment; filename="${download}"`
    send(res, 200, buf, headers)
  })
}

// version.json, or null when there is no release (or it does not parse).
function readAppVersion(dir) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dir, 'version.json'), 'utf8'))
    if (!v || typeof v !== 'object' || !fs.existsSync(path.join(dir, 'pointhub.apk'))) return null
    return v
  } catch { return null }
}

const escHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

// GET /app — what a volunteer opens in Chrome on a fresh tablet: one button, and the one Android
// prompt they will meet. Self-contained (the board has no internet), light and dark.
function appPage(v, ua) {
  const inApp = /\bPointHubApp\/(\S+)/.exec(ua)
  const mb = v && Number(v.size) > 0 ? ` · ${(Number(v.size) / 1048576).toFixed(1)} MB` : ''
  const body = !v
    ? `<p class="lead">This board has no copy of the tablet app yet.</p>
    <p class="hint">It is built on the club laptop (<code>android/build-release.sh</code>) and shipped with the next board update. The console still works in Chrome: <a href="/">open it</a>.</p>`
    : `<p class="lead">The board's own control screen: full screen, always awake, and it finds the scoreboard by itself.</p>
    ${inApp ? `<p class="note">You are already in the app (version ${escHtml(inApp[1])}). Updates install from its admin menu.</p>` : ''}
    <a class="btn" id="download" href="/app/pointhub.apk" download="pointhub.apk">Download Point Hub</a>
    <p class="ver" id="ver">Version ${escHtml(v.versionName || '?')} (${escHtml(v.versionCode ?? '?')})${mb}</p>
    ${v.notes ? `<p class="notes">${escHtml(v.notes)}</p>` : ''}
    <ol>
      <li>Tap <b>Download Point Hub</b>. Chrome warns that the file might be harmful — every app that
        does not come from the Play Store gets that warning. Tap <b>Download anyway</b>.</li>
      <li>When the download finishes, tap <b>Open</b> (or find <b>pointhub.apk</b> in the Downloads).</li>
      <li><b>Only the first time:</b> Android says installing apps from Chrome is blocked. Tap <b>Settings</b>, turn on <b>Allow from this source</b>, go back, and tap <b>Install</b>.</li>
      <li>Open <b>Point Hub</b> from the home screen. It asks for the scoreboard Wi-Fi password and an admin PIN once, then opens the console. Later versions install themselves from the board.</li>
    </ol>`
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Point Hub app</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
  :root{--bg:#ffffff;--fg:#0A0B0D;--muted:#5a606b;--line:#e3e5ea;--blue:#0A34D6;--card:#fafafc}
  @media (prefers-color-scheme: dark){:root{--bg:#0d0f13;--fg:#eef0f4;--muted:#a1a7b3;--line:#2a2e36;--blue:#4d74ff;--card:#161920}}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
  main{max-width:560px;margin:0 auto;padding:32px 16px 48px}
  h1{font-size:26px;line-height:1.2;margin:0 0 8px}
  .lead{color:var(--muted);margin:0 0 24px}
  .btn{display:flex;align-items:center;justify-content:center;min-height:64px;border-radius:12px;background:var(--blue);color:#fff;font-weight:800;font-size:20px;text-decoration:none}
  .ver{color:var(--muted);font-size:14px;margin:10px 0 0;text-align:center;font-variant-numeric:tabular-nums}
  .notes{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 12px;font-size:14px}
  .note{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 12px}
  ol{padding-left:20px;margin:24px 0 0}
  li{margin:0 0 10px}
  .hint{color:var(--muted)}
  a{color:var(--blue)}
  code{font-size:14px}
</style></head>
<body><main>
  <h1>Install Point Hub on this tablet</h1>
  ${body}
</main></body></html>
`
}

// Serve a file from webDir (or index.html for "/"), rejecting any path escaping webDir.
function serveStatic(res, pathname, webDir) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const full = path.resolve(webDir, rel)
  const root = path.resolve(webDir)
  if (full !== root && !full.startsWith(root + path.sep)) return send(res, 403, 'forbidden')
  fs.readFile(full, (err, buf) => {
    if (err) return send(res, 404, 'not found')
    const type = CONTENT_TYPES[path.extname(full).toLowerCase()] || 'application/octet-stream'
    // The whole UI is one self-contained file that we redeploy often; never let a phone serve a
    // stale cached copy (that surfaced as "the board doesn't switch" after a fix was deployed).
    send(res, 200, buf, { 'Content-Type': type, 'Cache-Control': 'no-cache, no-store, must-revalidate' })
  })
}

// Read + JSON-parse a request body. Empty body -> {}. Invalid JSON throws SyntaxError.
// `limit` lets a route ask for a tighter ceiling than the general one — /api/logs is
// unauthenticated, so 1 MiB there is a remote heap bomb rather than a generous default.
function readJson(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    // Reject an oversized Content-Length up front so a well-behaved client still gets
    // a clean 413 (leave the socket alive to carry the response).
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > limit) {
      const e = new Error('request body too large'); e.statusCode = 413
      return reject(e)
    }
    let raw = ''
    let size = 0
    let done = false
    req.on('data', (c) => {
      if (done) return
      size += c.length
      // Cap accumulation so a slow-drip / chunked body can't exhaust the heap; a client
      // that lies about its length gets the connection torn down.
      if (size > limit) {
        done = true
        const e = new Error('request body too large'); e.statusCode = 413
        req.destroy()
        return reject(e)
      }
      raw += c
    })
    req.on('end', () => {
      if (!raw.trim()) return resolve({})
      try { resolve(JSON.parse(raw)) } catch (e) { reject(e) }
    })
    req.on('error', reject)
  })
}

function sendJson(res, code, obj) {
  send(res, code, obj == null ? '' : JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8' })
}

function send(res, code, body, headers = {}) {
  res.writeHead(code, { ...(res._cors || CORS), ...headers })
  res.end(body == null ? undefined : body)
}
