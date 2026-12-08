// node streampi/streampi-selftest.mjs — the pure parts of streampi.js: settings, camera and sound
// card picking, ffmpeg's arguments. No camera, no ffmpeg, no browser.
import assert from 'node:assert/strict'
import { RECORDING_RE, CONSOLE_PASS_RE, todaysGames, pickedGame, zurichIso, ytScheduleBroadcast, buildConfig, missing, maskOutput, cleanSettings, publicSettings, pickVideoDevice, pickAudioCard, ffmpegArgs, overlayRegion, pickInputFormat, LEDBOX_TAILNET, makeTitle, ytSetLiveTitle, ytDevicePoll, splitTerse, bestNetwork, goproAddress, GOPRO_UDP } from './streampi.js'

// settings → one stream: YouTube by default, the key after the slash, 1080p unless 720p
const cfg = buildConfig({}, { overlayUrl: 'http://192.168.5.1:8890/overlay', streamKey: 'abcd-1234' })
assert.equal(cfg.OUTPUT, 'rtmps://a.rtmps.youtube.com:443/live2/abcd-1234')
assert.equal(cfg.SIZE, '1920x1080')
assert.equal(cfg.BITRATE, '4500k')
assert.deepEqual(missing(cfg), [])
assert.deepEqual(missing(buildConfig({}, {})), ['the stream key'], 'the LedBox overlay is the default address')
assert.equal(buildConfig({}, {}).OVERLAY_URL, LEDBOX_TAILNET)
assert.equal(buildConfig({}, {}).FALLBACK_URL, '', 'no backup without a game number')
assert.equal(buildConfig({}, { ovGame: 'abcd-2345' }).FALLBACK_URL, 'https://livescore.openvolley.app/board?overlay#abcd2345')
assert.equal(buildConfig({}, { ovGame: ' 12345 ' }).FALLBACK_URL, 'https://livescore.openvolley.app/board?overlay#12345')
assert.deepEqual(missing(buildConfig({}, { overlayUrl: 'nope', streamKey: 'k' })), ['the score overlay address'])
const c720 = buildConfig({}, { quality: '720p', platform: 'other', server: 'rtmp://example.org/live/', streamKey: 'k', source: 'test' })
assert.equal(c720.SIZE, '1280x720')
assert.equal(c720.OUTPUT, 'rtmp://example.org/live/k')
assert.equal(c720.VIDEO_DEVICE, 'test')
// the environment wins (tests write a file)
assert.equal(buildConfig({ OUTPUT: '/tmp/x.mkv' }, { streamKey: 'k' }).OUTPUT, '/tmp/x.mkv')
// the key never reaches a log line or the console
assert.equal(maskOutput('rtmps://a.rtmps.youtube.com:443/live2/abcd-1234'), 'rtmps://a.rtmps.youtube.com:443/live2/•••')
assert.equal(maskOutput('/tmp/x.mkv'), '/tmp/x.mkv')
const saved = cleanSettings({ streamKey: 'secret', platform: 'nope', quality: '4k', autostart: 'yes' })
assert.equal(saved.platform, 'youtube')
assert.equal(saved.quality, '1080p')
assert.equal(saved.autostart, false)
assert.equal(cleanSettings({ streamKey: '' }, saved).streamKey, 'secret', 'an empty key field keeps the saved key')
assert.equal(publicSettings(saved).streamKey, undefined)
assert.equal(publicSettings(saved).streamKeySet, true)

// camera: the Osmo's capture node (index 0), never its metadata node or the laptop's camera
const fw13 = [
  { dev: '/dev/video0', name: 'Laptop Webcam Module (2nd Gen)', index: '0\n' },
  { dev: '/dev/video1', name: 'Laptop Webcam Module (2nd Gen)', index: '1\n' },
  { dev: '/dev/video2', name: 'OsmoAction6_SN:398D5537: OsmoAc', index: '0\n' },
  { dev: '/dev/video3', name: 'OsmoAction6_SN:398D5537: OsmoAc', index: '1\n' },
]
assert.equal(pickVideoDevice(fw13), '/dev/video2')
assert.equal(pickVideoDevice(fw13.slice(0, 2)), null)
assert.equal(pickVideoDevice([{ dev: '/dev/video0', name: 'USB Camera', index: '0' }]), '/dev/video0')
// a Pi 5's own video nodes are not cameras (the 29.11 bug: /dev/video19 rpi-hevc-dec was picked)
const pi5 = [{ dev: '/dev/video19', name: 'rpi-hevc-dec', index: '0', usb: false }, { dev: '/dev/video20', name: 'pispbe-input', index: '0', usb: false }]
assert.equal(pickVideoDevice(pi5), null)
assert.equal(pickVideoDevice([...pi5, { dev: '/dev/video0', name: 'OsmoAction6_SN:1: OsmoAc', index: '0', usb: true }]), '/dev/video0')

// sound card: the Osmo's, as fw13's /proc/asound/cards lists it (26.11.2026)
const cards = ` 0 [Generic        ]: HDA-Intel - HD-Audio Generic
                      HD-Audio Generic at 0xb04c8000 irq 151
 3 [OsmoAction6SN39]: USB-Audio - OsmoAction6_SN:398D5537
                      DJI OsmoAction6_SN:398D5537 at usb-0000:c3:00.4-1, high speed`
assert.equal(pickAudioCard(cards), 'OsmoAction6SN39')
assert.equal(pickAudioCard(' 0 [Generic ]: HDA-Intel - HD-Audio Generic'), null)
// another camera or an HDMI dongle: any USB sound card; the Osmo wins when both are there
const dongle = ' 0 [Generic        ]: HDA-Intel - HD-Audio Generic\n 2 [MS2109         ]: USB-Audio - USB Video'
assert.equal(pickAudioCard(dongle), 'MS2109')
assert.equal(pickAudioCard(dongle + '\n' + cards), 'OsmoAction6SN39')

// ffmpeg: camera + microphone on the wall clock, the scorebug file re-read inside the filtergraph; steady fps; x264 off a Pi 4
const osmo = { format: 'h264', size: '1920x1080' }
const a = ffmpegArgs(cfg, { video: '/dev/video2', audioCard: 'OsmoAction6SN39', pi4: false, input: osmo })
const s = a.join(' ')
assert.match(s, /-f v4l2 -input_format h264 -video_size 1920x1080 -framerate 30 -use_wallclock_as_timestamps 1 .*-i \/dev\/video2/)
assert.match(s, /-f alsa -use_wallclock_as_timestamps 1 .*-i plughw:CARD=OsmoAction6SN39/)
assert.match(s, /movie=[^:]+\/scorebug\.png:f=image2:loop=0,setpts=N\/\(4\*TB\)/)
assert.ok(!s.includes('pipe:0'), 'no scorebug pipe: it stalled the camera at 1080p')
assert.throws(() => ffmpegArgs({ ...cfg, SCOREBUG_PNG: '/tmp/a:b.png' }, { video: 'test', audioCard: null, pi4: false }))
assert.match(s, /\[0:v\]fps=30\[cam\].*overlay=0:0:eof_action=repeat.*\[1:a\]aresample=async=1000\[a\]/)

// only the scorebug's corner is captured and blended: half the width, 45 % of the height
assert.deepEqual(overlayRegion(cfg), { x: 0, y: 0, width: 960, height: 486 })
assert.deepEqual(overlayRegion({ ...cfg, OVERLAY_URL: 'http://b:8890/overlay?corner=br' }), { x: 960, y: 594, width: 960, height: 486 })
assert.deepEqual(overlayRegion({ ...c720, OVERLAY_URL: 'http://b:8890/overlay?corner=tr' }), { x: 640, y: 0, width: 640, height: 324 })
assert.deepEqual(overlayRegion({ ...cfg, OVERLAY_REGION: 'full' }), { x: 0, y: 0, width: 1920, height: 1080 })
assert.match(ffmpegArgs({ ...cfg, OVERLAY_URL: 'http://b:8890/overlay?corner=bl' }, { video: 'test', audioCard: null, pi4: false }).join(' '), /overlay=0:594:/)
assert.match(s, /-c:v libx264 -preset veryfast/)
assert.match(s, /-b:v 4500k -maxrate 4500k -bufsize 9000k -g 60 -keyint_min 60/)
assert.deepEqual(a.slice(-3), ['-f', 'flv', 'rtmps://a.rtmps.youtube.com:443/live2/abcd-1234'])
assert.ok(!s.includes('h264_v4l2m2m'))

// test pattern: no camera, no microphone; a Pi 4: hardware decode + encode; a file: no -f flv
const t = ffmpegArgs({ ...c720, OUTPUT: '/tmp/x.mkv', DURATION: '30' }, { video: 'test', audioCard: null, pi4: false }).join(' ')
assert.match(t, /-re -f lavfi -i testsrc2=size=1280x720:rate=30/)
assert.match(t, /anullsrc/)
assert.match(t, /-t 30 -y \/tmp\/x\.mkv$/)
assert.ok(!t.includes('flv'))
const pi = ffmpegArgs(cfg, { video: '/dev/video0', audioCard: null, pi4: true, input: osmo }).join(' ')
assert.match(pi, /-c:v h264_v4l2m2m -i \/dev\/video0/)
assert.match(pi, /-c:v h264_v4l2m2m -b:v/)

// camera formats: the Osmo's list (fw13, 26.11.2026) gives MJPEG at 1080p (its H.264 smeared, 29.11);
// H.264 only where MJPEG lacks the size
const osmoList = `[video4linux2,v4l2 @ 0x5806d6ef2f40] Compressed:       mjpeg :          Motion-JPEG : 1280x720 720x1280 1920x1080 1080x1920
[video4linux2,v4l2 @ 0x5806d6ef2f40] Compressed:        h264 :                H.264 : 1280x720 720x1280 1920x1080 1080x1920 3840x2160 2160x3840`
assert.deepEqual(pickInputFormat(osmoList, '1920x1080'), { format: 'mjpeg', size: '1920x1080' })
assert.deepEqual(pickInputFormat(osmoList, '3840x2160'), { format: 'h264', size: '3840x2160' })
// a cheap webcam: MJPEG at 720p only, raw at 640x480 → MJPEG 720p, scaled up (and padded) in the filter
const cheap = `[video4linux2,v4l2 @ 0x1] Raw       :     yuyv422 :           YUYV 4:2:2 : 640x480 320x240
[video4linux2,v4l2 @ 0x1] Compressed:       mjpeg :          Motion-JPEG : 1280x720 640x480`
const pickCheap = pickInputFormat(cheap, '1920x1080')
assert.deepEqual(pickCheap, { format: 'mjpeg', size: '1280x720' })
const c = ffmpegArgs(cfg, { video: '/dev/video0', audioCard: null, pi4: false, input: pickCheap }).join(' ')
assert.match(c, /-input_format mjpeg -video_size 1280x720/)
assert.match(c, /fps=30,scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080/)
// a raw-only camera, and nothing usable at all (ffmpeg's own default, no -input_format)
assert.deepEqual(pickInputFormat('[v4l2] Raw : yuyv422 : YUYV 4:2:2 : 640x480 1280x720', '1920x1080'), { format: 'yuyv422', size: '1280x720' })
assert.equal(pickInputFormat('nothing here', '1920x1080'), null)
assert.ok(!ffmpegArgs(cfg, { video: '/dev/video0', audioCard: null, pi4: false, input: null }).join(' ').includes('-input_format'))
// the Osmo at its own size: no scaling
assert.ok(!s.includes('scale='))

// the YouTube title: both names and the Zurich date; nothing without both names
assert.equal(makeTitle('KSCW H1', 'Volley Zürich', new Date('2026-11-28T19:30:00Z')), 'KSCW H1 – Volley Zürich · 28.11.2026')
assert.equal(makeTitle('KSCW', '', new Date()), null)
assert.equal(makeTitle('A', 'B', new Date('2026-11-28T23:30:00Z')), 'A – B · 29.11.2026', 'Zurich midnight, not UTC')
// secrets never go to the console
const pub = publicSettings({ streamKey: 'k', ytClientSecret: 's', ytRefresh: 'r', ytClientId: 'id' })
assert.equal(pub.ytClientSecret, undefined); assert.equal(pub.ytRefresh, undefined)
assert.equal(pub.ytConnected, true); assert.equal(pub.ytClientSecretSet, true); assert.equal(pub.ytClientId, 'id')
assert.equal(cleanSettings({ ytClientSecret: '' }, { ytClientSecret: 'keep' }).ytClientSecret, 'keep')
assert.equal(cleanSettings({ autoTitle: true }).autoTitle, true)

// renaming: list the live broadcast, then PUT its snippet with the new title (fake YouTube)
const calls = []
const fakeYt = (live) => async (url, opts = {}) => {
  calls.push({ url, opts })
  if (!opts.method || opts.method === 'GET') return { ok: true, json: async () => ({ items: live ? [{ id: 'b1', snippet: { title: 'KSCW live', description: 'd', actualStartTime: '2026-11-28T19:00:00Z' } }] : [] }) }
  return { ok: true, json: async () => ({}) }
}
assert.equal(await ytSetLiveTitle('tok', 'X – Y · 28.11.2026', fakeYt(false)), 'none', 'no live broadcast yet')
calls.length = 0
assert.equal(await ytSetLiveTitle('tok', 'X – Y · 28.11.2026', fakeYt(true)), 'renamed')
assert.match(calls[0].url, /liveBroadcasts\?part=snippet&broadcastStatus=active/)
assert.equal(calls[0].opts.headers.authorization, 'Bearer tok')
const put = JSON.parse(calls[1].opts.body)
assert.equal(calls[1].opts.method, 'PUT')
assert.deepEqual(put, { id: 'b1', snippet: { title: 'X – Y · 28.11.2026', description: 'd', scheduledStartTime: '2026-11-28T19:00:00Z' } })
// device flow: pending until the person said yes
assert.equal(await ytDevicePoll('c', 's', 'd', async () => ({ ok: false, json: async () => ({ error: 'authorization_pending' }) })), null)
assert.equal(await ytDevicePoll('c', 's', 'd', async () => ({ ok: true, json: async () => ({ refresh_token: 'R' }) })), 'R')

// Wi-Fi: nmcli -t lines with escaped colons; the better saved network in range
assert.deepEqual(splitTerse('yes:Luca\\:s Net:72'), ['yes', 'Luca:s Net', '72'])
assert.deepEqual(splitTerse('a\\\\b:c'), ['a\\b', 'c'])
const nets = [
  { name: 'streampi-schulen', ssid: 'SCHULEN_KTZH', priority: 40 },
  { name: 'streampi-kscw', ssid: 'KSCW_eScoresheet', priority: 30 },
  { name: 'streampi-hotspot', ssid: 'Luca_Hotspot', priority: 20 },
]
assert.equal(bestNetwork(nets, ['KSCW_eScoresheet', 'SCHULEN_KTZH'], 'KSCW_eScoresheet').ssid, 'SCHULEN_KTZH', 'moves up')
assert.equal(bestNetwork(nets, ['KSCW_eScoresheet', 'Luca_Hotspot'], 'KSCW_eScoresheet'), null, 'never down')
assert.equal(bestNetwork(nets, ['Luca_Hotspot'], null).ssid, 'Luca_Hotspot', 'anything beats nothing')
assert.equal(bestNetwork(nets, ['SCHULEN_KTZH'], 'Some_Cafe_WiFi').ssid, 'SCHULEN_KTZH', 'a saved one beats an unknown one')

// GoPro: its USB network gives this computer 172.2x.1yz.52; the camera is .51; picture + sound from the UDP stream
assert.equal(goproAddress({ eth1: [{ family: 'IPv4', address: '172.25.195.52' }], wlan0: [{ family: 'IPv4', address: '10.0.0.148' }] }), '172.25.195.51')
assert.equal(goproAddress({ wlan0: [{ family: 'IPv4', address: '10.0.0.148' }] }), null)
const g = ffmpegArgs(cfg, { video: GOPRO_UDP, audioCard: null, pi4: false, input: null }).join(' ')
assert.match(g, /-use_wallclock_as_timestamps 1 -i udp:\/\/@0\.0\.0\.0:8554/)
assert.match(g, /\[0:a\]aresample/)
assert.match(g, /fps=30,scale=1920:1080:force_original_aspect_ratio=decrease/, 'GoPro picture fitted to the stream size, so the scorebug keeps its proportion')

// the LedBox over Tailscale has the cable address as its backup; a page typed in by hand has none
assert.equal(buildConfig({}, {}).CABLE_URL, 'http://192.168.5.1:8890/overlay')
assert.equal(buildConfig({}, { overlayUrl: 'http://example.test/overlay' }).CABLE_URL, '')

// today's games from the club schedule; the picked one names the broadcast, only on its own day
{
  const when = new Date('2026-12-07T18:00:00Z')
  let asked = ''
  const games = await todaysGames(async (u) => { asked = u; return { ok: true, json: async () => ({ data: [{ id: 7, date: '2026-12-07', time: '20:45:00', home_team: 'VBC Züri Unterland H2', away_team: 'KSC Wiedikon H3', league: 'Züri Cup' }] }) } }, when)
  assert.match(asked, /filter%5Bdate%5D%5B_eq%5D=2026-12-07/)
  assert.deepEqual(games[0], { id: 7, date: '2026-12-07', time: '20:45', home: 'VBC Züri Unterland H2', away: 'KSC Wiedikon H3', league: 'Züri Cup' })
  const raw = JSON.stringify({ date: '2026-12-07', home: 'VBC Züri Unterland H2', away: 'KSC Wiedikon H3' })
  assert.deepEqual(pickedGame(raw, when), ['VBC Züri Unterland H2', 'KSC Wiedikon H3'])
  assert.equal(pickedGame(raw, new Date('2026-12-08T18:00:00Z')), null, 'yesterday\'s pick is ignored')
  assert.equal(pickedGame('', when), null)
}

// scheduling: Zurich wall clock → UTC (winter +1, summer +2); broadcast created, then bound to the key's stream
assert.equal(zurichIso('2026-12-07', '20:45'), '2026-12-07T19:45:00.000Z')
assert.equal(zurichIso('2026-07-01', '20:00'), '2026-07-01T18:00:00.000Z')
{
  const calls = []
  const fake = async (url, init = {}) => {
    calls.push([init.method || 'GET', url.replace('https://www.googleapis.com/youtube/v3', ''), init.body ? JSON.parse(init.body) : null])
    if (url.includes('/liveStreams')) return { ok: true, json: async () => ({ items: [{ id: 'S0', cdn: { ingestionInfo: { streamName: 'other' } } }, { id: 'S1', cdn: { ingestionInfo: { streamName: 'abcd-key' } } }] }) }
    if (url.includes('/bind')) return { ok: true, json: async () => ({}) }
    return { ok: true, json: async () => ({ id: 'B9', snippet: { title: 'A – B · 07.12.2026' } }) }
  }
  const b = await ytScheduleBroadcast('tok', { title: 'A – B · 07.12.2026', startIso: '2026-12-07T19:45:00.000Z', streamKey: 'abcd-key' }, fake)
  assert.equal(b.url, 'https://youtube.com/live/B9')
  assert.equal(calls[1][2].status.privacyStatus, 'unlisted')
  assert.equal(calls[1][2].contentDetails.enableAutoStart, true)
  assert.match(calls[2][1], /bind\?id=B9&.*streamId=S1/, 'bound to the stream of the saved key')
  await assert.rejects(ytScheduleBroadcast('tok', { title: 'x', startIso: 'x', streamKey: 'missing' }, fake), /not one of this channel/)
}

// record + stream: one encode, a tee to the platform (non-blocking fifo, drops on a slow line) and a matroska file
{
  const live = ffmpegArgs({ ...cfg, OUTPUT: 'rtmps://a.rtmps.youtube.com:443/live2/abc', RECORD_FILE: '/x/recordings/2026-12-07_204500.mkv' }, { video: 'test', audioCard: null, pi4: false }).join(' ')
  assert.match(live, /-f tee \[f=flv:onfail=ignore:use_fifo=1:fifo_options=drop_pkts_on_overflow=1\]rtmps:\/\/a\.rtmps\.youtube\.com:443\/live2\/abc\|\[f=matroska\]\/x\/recordings\/2026-12-07_204500\.mkv/)
  assert.match(live, /-flags:v \+global_header/)
  const plain = ffmpegArgs({ ...cfg, OUTPUT: 'rtmps://a.rtmps.youtube.com:443/live2/abc', RECORD_FILE: '' }, { video: 'test', audioCard: null, pi4: false }).join(' ')
  assert.ok(!plain.includes('-f tee') && plain.endsWith('-f flv rtmps://a.rtmps.youtube.com:443/live2/abc'))
  assert.ok(RECORDING_RE.test('2026-12-07_204500.mkv') && !RECORDING_RE.test('../settings.json') && !RECORDING_RE.test('2026-12-07_204500.mkv/x'))
}

// console password: letters, digits and symbols (it travels in a header: printable ASCII only)
assert.ok(CONSOLE_PASS_RE.test('2468') && CONSOLE_PASS_RE.test('@Club_stream-2026!'))
assert.ok(!CONSOLE_PASS_RE.test('123') && !CONSOLE_PASS_RE.test('pass\nword') && !CONSOLE_PASS_RE.test('pässword'))

console.log('streampi selftest: ok')
