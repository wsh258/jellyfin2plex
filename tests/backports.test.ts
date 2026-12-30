import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { convertedAudioBitrate, decideWithLimits, scaledSize, videoShare } from '../src/plex/playback/limits.js';
import { createAdminHandler, type AdminContext } from '../src/admin/ui.js';
import {
  cleanSubtitleText,
  disposePlaybackManagers,
  handleTranscodeSessionAsset,
  hlsUrlSigner,
  issueAssetToken,
  rewriteHlsPlaylist,
} from '../src/plex/routes/playback.js';
import { mapJellyfinItemToPlex } from '../src/plex/mapper.js';
import { loadConfig } from '../src/config.js';
import { JellyfinClient } from '../src/jellyfin/client.js';
import { Store } from '../src/store.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleMediaProviders } from '../src/plex/routes/server.js';
import type { PlexRequestContext } from '../src/plex/auth.js';
import type { PlexDeps } from '../src/plex/types.js';
import { buildPlexContext } from '../src/plex/auth.js';
import type { EventEmitter } from 'node:events';
import { GdmResponder } from '../src/plextv/gdm.js';






function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-backport-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('playback reports save the resume position for the mapped user', async (t) => {
  const config = loadConfig({ JELLYFIN_URL: 'http://jf.test', JELLYFIN_API_KEY: 'k', JELLYFIN_USER_ID: 'u1', DATA_DIR: tempDir(t) });
  const jellyfin = new JellyfinClient(config, new Store(config.dataDir));
  const calls: Array<{ path: string; body?: { PlaybackPositionTicks?: number } }> = [];
  t.mock.method(jellyfin, 'requestJson', async (url: string, opts?: { method?: string; body?: never }) => {
    if (opts?.method) calls.push({ path: url, body: opts.body });
    return { RunTimeTicks: 1000 };
  });
  const saved = () => calls.filter((c) => !c.path.startsWith('/Sessions/'));

  await jellyfin.reportPlaybackProgress('i', 'i', 500, false);
  assert.equal(saved()[0]?.path, '/UserItems/i/UserData');
  assert.equal(saved()[0]?.body?.PlaybackPositionTicks, 500);
  calls.length = 0;
  await jellyfin.reportPlaybackProgress('i', 'i', 10, false);
  await jellyfin.reportPlaybackProgress('i', 'i', 950, false);
  assert.equal(saved().length, 0);
  await jellyfin.reportPlaybackStopped('i', 'i', 10);
  assert.equal(saved()[0]?.body?.PlaybackPositionTicks, 0);
  calls.length = 0;
  await jellyfin.reportPlaybackStopped('i', 'i', 950);
  assert.equal(saved()[0]?.path, '/Users/u1/PlayedItems/i');
});

test('/media/providers tells clients where to send the timeline', async (t) => {
  const config = loadConfig({ JELLYFIN_URL: 'http://jf.test', JELLYFIN_API_KEY: 'k', DATA_DIR: tempDir(t) });
  let body = '';
  const res = { setHeader() {}, getHeader() {}, end(chunk: Buffer | string) { body = String(chunk); } };
  const deps = { jellyfin: { refreshSections: async () => [] }, config, store: new Store(config.dataDir), activeSessions: new Map() };
  await handleMediaProviders(
    { headers: { accept: 'application/json' }, method: 'GET' } as unknown as IncomingMessage,
    res as unknown as ServerResponse,
    {} as PlexRequestContext,
    deps as unknown as PlexDeps,
  );
  assert.match(body, /"key":"\/:\/timeline"[^}]*"type":"timeline"/);
});

function contextFrom(t: TestContext, address: string, env: Record<string, string> = {}) {
  const config = loadConfig({ JELLYFIN_URL: 'http://jf.test', JELLYFIN_API_KEY: 'k', DATA_DIR: tempDir(t), ...env });
  const req = { url: '/library/sections', headers: {}, socket: { remoteAddress: address } };
  return buildPlexContext(req as unknown as IncomingMessage, config, new Store(config.dataDir));
}

test('ALLOW_UNAUTHENTICATED_LAN does not open an unclaimed server to the internet', (t) => {
  const env = { ALLOW_UNAUTHENTICATED_LAN: 'true' };
  assert.equal(contextFrom(t, '8.8.8.8', env).authenticated, false);
  assert.equal(contextFrom(t, '192.168.1.50', env).authenticated, true);
});

test('carrier-grade NAT addresses are not the LAN', (t) => {
  for (const address of ['100.64.0.1', '::ffff:100.127.255.254']) {
    assert.equal(contextFrom(t, address).authenticated, false, address);
  }
});

test('GDM answers only LAN addresses', (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const gdm = new GdmResponder({ name: 'n', port: 32400, machineIdentifier: 'm', version: '1' });
  gdm.start();
  t.after(() => gdm.stop());
  const socket = (gdm as unknown as { socket: EventEmitter & { send: () => void } }).socket;
  const send = t.mock.method(socket, 'send', () => {});
  const search = (address: string) =>
    socket.emit('message', Buffer.from('M-SEARCH * HTTP/1.1\r\n\r\n'), { address, port: 5000 });
  search('8.8.8.8');
  search('100.64.0.1');
  assert.equal(send.mock.callCount(), 0);
  search('192.168.1.50');
  assert.equal(send.mock.callCount(), 1);
});

const film = {
  container: 'mkv',
  videoCodec: 'hevc',
  audioCodec: 'aac',
  audioChannels: 6,
  directPlayRequested: false,
  directStreamRequested: true,
  protocol: 'dash' as const,
  subtitlesMode: 'auto',
  sourceBitrateKbps: 3000,
  sourceWidth: 3840,
  sourceHeight: 2160,
  bitDepth: 10,
  platform: 'Generic',
  product: 'Plex for Smart TVs',
  device: 'panasonic',
  profileName: 'Generic',
};

function limitation(scope: string, name: string, value: number, extra = ''): string {
  return `add-limitation(scope=${scope}&scopeName=*&type=upperBound&name=${name}&value=${value}${extra})`;
}

test('videoResolution converts and scales down a larger picture', () => {
  const decision = decideWithLimits(film, { profileExtra: '', videoResolution: '1920x1080' });
  assert.equal(decision.videoDecision, 'transcode');
  assert.deepEqual(scaledSize(decision, 3840, 2160), { width: 1920, height: 1080 });
});

test('a profile limit on converted video applies only when converting for its protocol', () => {
  const profileExtra = limitation('videoTranscodeTarget', 'video.bitrate', 4000, '&protocol=dash');
  // Nothing else asks for a conversion, so the video is copied and the limit does not count.
  const copied = decideWithLimits(film, { profileExtra });
  assert.equal(copied.videoDecision, 'copy');
  assert.equal(copied.maxVideoBitrateKbps, undefined);
  const converted = decideWithLimits({ ...film, sourceBitrateKbps: 12000, maxVideoBitrateKbps: 8000 }, { profileExtra });
  assert.equal(converted.maxVideoBitrateKbps, 4000);
  const hls = decideWithLimits({ ...film, protocol: 'hls', maxVideoBitrateKbps: 2000 }, { profileExtra });
  assert.equal(hls.maxVideoBitrateKbps, 2000);
});

test('profile limits on the source codec cover bit depth, size and channels', () => {
  assert.equal(decideWithLimits(film, { profileExtra: limitation('videoCodec', 'video.bitDepth', 8) }).videoDecision, 'transcode');
  const narrow = decideWithLimits(film, { profileExtra: limitation('videoCodec', 'video.width', 1280) });
  assert.deepEqual(scaledSize(narrow, 3840, 2160), { width: 1280, height: 720 });
  const stereo = decideWithLimits(film, { profileExtra: limitation('videoAudioCodec', 'audio.channels', 2) });
  assert.equal(stereo.audioDecision, 'transcode');
  assert.equal(stereo.maxAudioChannels, 2);
  assert.equal(decideWithLimits(film, { profileExtra: '', maxAudioChannels: 2 }).audioDecision, 'transcode');
});

test('remote STRM media is not downgraded by client limits', () => {
  const decision = decideWithLimits(
    { ...film, isRemoteStrm: true },
    { profileExtra: limitation('videoCodec', 'video.width', 1280), videoResolution: '1280x720' },
  );
  assert.equal(decision.videoDecision, 'copy');
});

test('a DASH manifest keeps the two bitrates within the limit', () => {
  const audio = convertedAudioBitrate(4_000_000);
  assert.equal(videoShare(12_000_000, 4_000_000, audio) + audio, 4_000_000);
  assert.equal(videoShare(12_000_000, undefined, audio), 12_000_000);
});

test('a malformed request is refused and does not end the process', async (t) => {
  const server = http.createServer(createAdminHandler({} as AdminContext));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as net.AddressInfo;
  const send = (head: string) =>
    new Promise<string>((resolve, reject) => {
      let reply = '';
      const socket = net.connect(port, '127.0.0.1', () => socket.end(`${head}\r\nConnection: close\r\n\r\n`));
      socket.on('data', (chunk) => (reply += chunk));
      socket.on('end', () => resolve(reply.split('\r\n')[0]));
      socket.on('error', reject);
    });
  assert.match(await send('GET /%zz HTTP/1.1\r\nHost: x'), / 400 /);
  assert.match(await send('GET / HTTP/1.1\r\nHost: a b'), / 400 /);
  assert.match(await send('GET // HTTP/1.1\r\nHost: x'), / (200|404|500) /);
});

test('asset URLs carry a random token and a signature, not the session ID', async (t) => {
  t.after(() => disposePlaybackManagers());
  const token = issueAssetToken('abc', 'item-1');
  assert.match(token, /^[0-9a-f]{32}$/);
  assert.equal(issueAssetToken('abc', 'item-1'), token);
  assert.notEqual(issueAssetToken('abc', 'item-2'), token);

  const playlist = rewriteHlsPlaylist('main.m3u8?api_key=secret&x=1', token, '', hlsUrlSigner(token));
  assert.match(playlist, new RegExp(`session/${token}/main\\.m3u8\\?x=1&j2pSig=`));
  assert.doesNotMatch(playlist, /secret/);

  const status = async (session: string, rest: string) => {
    const res = { statusCode: 200, headersSent: false, setHeader() {}, getHeader() {}, end() {} };
    await handleTranscodeSessionAsset(
      { method: 'GET', headers: {} } as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      { url: new URL('http://x/?static=true') } as PlexRequestContext,
      { config: {} } as PlexDeps,
      session,
      rest,
    );
    return res.statusCode;
  };
  assert.equal(await status('abc', 'stream'), 404);
  assert.equal(await status(issueAssetToken('abc', 'item-2'), 'stream'), 404);
});

test('cleaning a hostile subtitle takes linear time', () => {
  const started = performance.now();
  cleanSubtitleText('{\\'.repeat(128 * 1024), 'srt');
  cleanSubtitleText(`00:00:01.000 --> 00:00:02.000${' '.repeat(256 * 1024)}x`, 'vtt');
  assert.ok(performance.now() - started < 2000);
  assert.equal(cleanSubtitleText('{\\an8}Hello\\Nthere', 'srt').trim(), 'Hello\nthere');
});

test('Plex clients are not told where media is on the server', (t) => {
  const item = {
    Id: 'a'.repeat(32),
    Name: 'Film',
    Type: 'Movie',
    MediaSources: [{ Id: 's', Container: 'strm', Path: 'https://user:secret@cdn.example/film.mkv?sig=1' }],
  };
  const node = JSON.stringify(mapJellyfinItemToPlex(item, new Store(tempDir(t)), undefined, { includeMedia: true }));
  assert.match(node, /"file":"\/media\/\d+\.\w+"/);
  assert.doesNotMatch(node, /secret|cdn\.example/);
});
