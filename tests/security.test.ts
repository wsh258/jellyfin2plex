import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import vm from 'node:vm';
import { createAdminHandler } from '../src/admin/ui.js';
import { isFfmpegAvailable, resetFfmpegAvailability } from '../src/plex/playback/dashManager.js';
import { LocalHlsManager } from '../src/plex/playback/localHlsManager.js';
import { probeStrmUrl, resolveDirectStrmUrl } from '../src/plex/playback/strmProbe.js';
import { isPrivateIp, loadConfig } from '../src/config.js';
import {
  authenticateRequest,
  buildPlexContext,
  isOwnerToken,
  LAN_BYPASS,
  resetAuthCaches,
} from '../src/plex/auth.js';
import { cleanSubtitleText, disposePlaybackManagers } from '../src/plex/routes/playback.js';
import { createPlexHandler } from '../src/plex/router.js';
import type { PlexDeps } from '../src/plex/types.js';
import { PlexTvError } from '../src/plextv/client.js';
import { GdmResponder } from '../src/plextv/gdm.js';
import { PlexRegistrar } from '../src/plextv/registrar.js';
import { Store } from '../src/store.js';

const nativeFetch = globalThis.fetch;

/** A server whose plex.tv calls are stubbed; any other fetch by the service fails. */
function makeFixture(t: TestContext, env: Record<string, string> = {}, { realFetch = false } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-sec-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  resetAuthCaches();
  t.after(() => resetAuthCaches());
  // Only once per test: stacked mocks of one method are not restored to the original.
  if (!realFetch && globalThis.fetch === nativeFetch) {
    t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('Tests must not contact outside hosts');
    });
  }
  const config = loadConfig({
    JELLYFIN_URL: 'http://127.0.0.1:1',
    JELLYFIN_API_KEY: 'k',
    DATA_DIR: tmpDir,
    ADVERTISE_IP: '192.168.1.2',
    ...env,
  });
  const store = new Store(tmpDir);
  const registrar = new PlexRegistrar({ config, store, onCertUpdated: () => {} });
  const jellyfin = {
    getCachedSystemInfo: () => undefined,
    getResolvedUser: () => ({ id: 'u', name: 'n' }),
  } as unknown as PlexDeps['jellyfin'];
  const deps: PlexDeps = { config, store, jellyfin, registrar, activeSessions: new Map() };
  const context = (headers: Record<string, string>, remoteAddress = '192.168.1.50') => {
    const req = { url: '/clients', headers, socket: { remoteAddress } } as unknown as http.IncomingMessage;
    return buildPlexContext(req, config, store);
  };
  const claim = () => store.updateState({ claimed: true, plexToken: 'server-token', ownerId: 7 });
  return { config, store, registrar, deps, context, claim };
}

async function listenOnLoopback(t: TestContext, handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as { port: number }).port;
}

function localRequest(
  port: number,
  requestPath: string,
  options: { method?: string; headers?: Record<string, string>; localAddress?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method: options.method ?? 'GET',
        headers: options.headers,
        localAddress: options.localAddress,
      },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const FOREIGN: Record<string, string>[] = [
  { host: '192.168.1.2:32400', origin: 'https://evil.example' },
  { host: '192.168.1.2:32400', origin: 'null' },
  { host: '192.168.1.2:32400', origin: 'http://app.plex.tv' },
  // DNS rebinding: a public name pointed at this server, so the page is same-origin with it.
  { host: 'evil.example:32400', origin: 'http://evil.example:32400' },
  { host: 'evil.example:32400' },
  { host: 'plex.direct.evil.example' },
];

const ORDINARY: Record<string, string>[] = [
  {},
  { host: '192.168.1.2:32400' },
  { host: '[fd00::2]:32400' },
  { host: 'localhost:32400' },
  { host: 'nas:32400' },
  { host: 'NAS.Local.:32400' },
  { host: 'nas.lan' },
  { host: 'nas.home' },
  { host: 'nas.internal' },
  { host: 'nas.home.arpa' },
  { host: 'j2p.localhost' },
  { host: '192-168-1-2.0123abcd.plex.direct:32400' },
  { host: '192.168.1.2:32400', origin: 'http://192.168.1.2:32400' },
  { host: '192.168.1.2:32400', origin: 'https://app.plex.tv' },
];

test('websites cannot use the LAN bypass, ordinary LAN apps still can', (t) => {
  const envs: Record<string, string>[] = [{}, { ALLOW_UNAUTHENTICATED_LAN: 'true' }];
  for (const env of envs) {
    const fixture = makeFixture(t, env);
    for (const claimed of [false, true]) {
      if (claimed) fixture.claim();
      // A claimed server only has a bypass when it was asked for.
      const bypass = !claimed || fixture.config.allowUnauthenticatedLan;
      for (const headers of ORDINARY) {
        assert.equal(fixture.context(headers).authenticated, bypass, JSON.stringify({ env, claimed, headers }));
      }
      for (const headers of FOREIGN) {
        assert.equal(fixture.context(headers).authenticated, false, JSON.stringify({ env, claimed, headers }));
      }
    }
    for (const headers of FOREIGN) {
      const ctx = fixture.context({ ...headers, 'x-plex-token': 'server-token' });
      assert.equal(ctx.authenticated, true, 'a stored token works from anywhere');
      assert.notEqual(ctx.access, LAN_BYPASS, 'and what it starts stays revocable');
    }
    const lan = fixture.context({ host: '192.168.1.2', 'x-plex-token': 'server-token' });
    assert.equal(lan.access === LAN_BYPASS, fixture.config.allowUnauthenticatedLan);
  }
});

test('a website can neither read nor claim an unclaimed server', async (t) => {
  const { deps, registrar, claim } = makeFixture(t);
  const exchange = t.mock.method(registrar, 'claimWithCode', async () => {});
  const port = await listenOnLoopback(t, createPlexHandler({ deps }));
  for (const headers of FOREIGN) {
    assert.equal((await localRequest(port, '/clients', { headers })).status, 401);
    const res = await localRequest(port, '/myplex/claim?token=claim-attacker', { method: 'POST', headers });
    assert.ok(res.status === 401 || res.status === 403, JSON.stringify(headers));
    assert.equal((await localRequest(port, '/identity', { headers })).status, 200);
  }
  assert.equal(exchange.mock.callCount(), 0);
  assert.equal((await localRequest(port, '/clients')).status, 200);

  claim();
  const headers = { host: 'media.example.com', origin: 'https://other.example', 'x-plex-token': 'server-token' };
  const res = await localRequest(port, '/clients', { headers });
  assert.equal(res.status, 200);
  assert.equal(res.headers['access-control-allow-origin'], 'https://other.example');
});

test('ALLOW_UNAUTHENTICATED_LAN never admits an internet address, claimed or not', (t) => {
  const fixture = makeFixture(t, { ALLOW_UNAUTHENTICATED_LAN: 'true' });
  for (const claimed of [false, true]) {
    if (claimed) fixture.claim();
    for (const address of ['8.8.8.8', '::ffff:8.8.8.8', '2001:4860:4860::8888']) {
      assert.equal(fixture.context({}, address).authenticated, false, `${address} claimed=${claimed}`);
    }
    for (const address of ['192.168.1.50', '::ffff:192.168.1.50', '::1']) {
      assert.equal(fixture.context({}, address).authenticated, true, `${address} claimed=${claimed}`);
    }
  }
});

test('hostile subtitles are cleaned in linear time', () => {
  const size = 1024 * 1024;
  const run = ' '.repeat(size);
  const inputs = [
    '{\\'.repeat(size / 2),
    `00:00:01.000 --> 00:00:02.000${run}x`,
    `00:00:01.000 --> 00:00:02.000${run}region:`,
    `00:00:01.000 --> 00:00:02.000${run}line:5`,
    `WEBVTT${'\n'.repeat(size)}x`,
    ' \t'.repeat(size / 2),
  ];
  for (const [index, input] of inputs.entries()) {
    for (const format of ['srt', 'vtt'] as const) {
      const started = process.hrtime.bigint();
      cleanSubtitleText(input, format);
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      assert.ok(ms < 1500, `input ${index} as ${format} took ${Math.round(ms)} ms`);
    }
  }
  assert.equal(
    cleanSubtitleText('00:00:01.000 --> 00:00:02.000  region:a \t line:90%\n{\\an8}Hi', 'vtt'),
    '00:00:01.000 --> 00:00:02.000\nHi',
  );
});

test('an oversized upstream subtitle is refused, not buffered', async (t) => {
  // Real fetch, to reach the stand-in for Jellyfin below.
  const { deps, store, claim } = makeFixture(t, {}, { realFetch: true });
  claim();
  const chunk = Buffer.alloc(1024 * 1024, 'a');
  let megabytes = 33;
  const jfPort = await listenOnLoopback(t, (_req, res) => {
    let sent = 0;
    const write = () => {
      while (sent < megabytes) {
        sent++;
        if (!res.write(chunk)) return void res.once('drain', write);
      }
      res.end();
    };
    write();
  });
  const source = { Id: 'src1', Container: 'mkv', MediaStreams: [] };
  deps.jellyfin = {
    canAccess: async () => true,
    authHeaders: () => ({}),
    buildUrl: (p: string) => `http://127.0.0.1:${jfPort}${p}`,
    getItem: async () => ({ Id: 'film', Name: 'film', Type: 'Movie', MediaSources: [source] }),
  } as unknown as PlexDeps['jellyfin'];
  const port = await listenOnLoopback(t, createPlexHandler({ deps }));
  const ratingKey = store.getOrAssignRatingKey('film');
  const paths = [
    `/library/streams/${ratingKey * 1000 + 2}?format=srt`,
    `/video/:/transcode/universal/subtitles?path=/library/metadata/${ratingKey}&subtitleStreamID=${ratingKey * 1000 + 2}`,
  ];
  const headers = { 'x-plex-token': 'server-token' };
  for (const requestPath of paths) {
    assert.equal((await localRequest(port, requestPath, { headers })).status, 502, requestPath);
  }
  megabytes = 2;
  for (const requestPath of paths) {
    const res = await localRequest(port, requestPath, { headers });
    assert.equal(res.status, 200, requestPath);
    assert.equal(res.body.length, 2 * chunk.length);
  }
});

/** A claimed server whose plex.tv stub says that tokens starting "owner" are the owner's. */
function makeLookupFixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const fixture = makeFixture(t);
  fixture.claim();
  const getUser = t.mock.method(fixture.registrar.serverClient, 'getUser', async (token: string) => {
    if (!token.startsWith('owner')) throw new PlexTvError(401, 'HTTP 401');
    return { id: 7, username: 'owner', email: 'o@example.test' };
  });
  const check = (token: string, address = '203.0.113.5') =>
    authenticateRequest(fixture.context({ 'x-plex-token': token }, address), fixture.deps);
  return { ...fixture, getUser, check };
}

test('over-long tokens are refused without asking plex.tv', async (t) => {
  const { check, deps, getUser } = makeLookupFixture(t);
  const long = 'owner'.padEnd(4097, 'x');
  assert.equal(await check(long), false);
  assert.equal(await isOwnerToken(long, deps, '203.0.113.5'), false);
  assert.equal(getUser.mock.callCount(), 0);
  assert.equal(await check(long.slice(0, 4096)), true);
});

test('unknown token lookups are rationed for each address', async (t) => {
  const { check, deps, getUser } = makeLookupFixture(t);
  for (let i = 0; i < 30; i++) assert.equal(await check(`junk-${i}`), false);
  assert.equal(getUser.mock.callCount(), 10);
  assert.equal(await isOwnerToken('junk-claim', deps, '203.0.113.5'), false);
  assert.equal(await check('owner-new-device'), false);
  assert.equal(getUser.mock.callCount(), 10, 'the claim route has no budget of its own');
  assert.equal(await check('server-token'), true, 'stored tokens need no budget');
  assert.equal(await check('owner-elsewhere', '198.51.100.7'), true, 'other addresses are not starved');

  t.mock.timers.tick(3000);
  assert.equal(await check('owner-new-device'), true, 'a refusal for lack of budget is not remembered');
});

test('unknown token lookups are rationed in total', async (t) => {
  const { check, getUser } = makeLookupFixture(t);
  for (let i = 0; i < 100; i++) await check(`junk-${i}`, `203.0.113.${i}`);
  assert.equal(getUser.mock.callCount(), 60);
  t.mock.timers.tick(1000);
  assert.equal(await check('owner-new-device', '198.51.100.7'), true);
});

test('carrier-grade NAT addresses are not the LAN', (t) => {
  for (const address of ['100.64.0.1', '100.100.100.100', '100.127.255.254', '::ffff:100.64.0.1']) {
    assert.equal(isPrivateIp(address), false, address);
  }
  assert.equal(makeFixture(t).context({}, '100.64.0.1').authenticated, false);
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
  for (const address of ['8.8.8.8', '203.0.113.9', '100.64.0.1', '172.32.0.1']) search(address);
  assert.equal(send.mock.callCount(), 0);
  search('192.168.1.50');
  assert.equal(send.mock.callCount(), 1);
});

const SESSION_BASE = '/video/:/transcode/universal/session/';

/** A server in front of a loopback stand-in for Jellyfin, playing one film. */
async function makePlayback(t: TestContext, env: Record<string, string> = {}) {
  const transcodeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-sec-tc-'));
  // Real fetch, to reach the stand-in.
  const fixture = makeFixture(t, { TRANSCODE_DIR: transcodeDir, ...env }, { realFetch: true });
  disposePlaybackManagers();
  t.after(() => {
    disposePlaybackManagers();
    fs.rmSync(transcodeDir, { recursive: true, force: true });
  });
  const jfPort = await listenOnLoopback(t, (req, res) => {
    if (req.url?.includes('master.m3u8')) res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nmain.m3u8?a=1\n');
    else if (req.url?.includes('main.m3u8')) {
      res.end('#EXTM3U\n#EXT-X-MAP:URI="hls1/main/-1.mp4"\n#EXTINF:6.0,\nhls1/main/0.mp4\n');
    } else res.end('media-bytes');
  });
  const jfUrl = `http://127.0.0.1:${jfPort}`;
  const streams = [
    { Type: 'Video', Index: 0, Codec: 'h264', Width: 1280, Height: 720 },
    { Type: 'Audio', Index: 1, Codec: 'aac', Channels: 2 },
  ];
  const source = {
    Id: 'src1',
    Container: 'mkv',
    RunTimeTicks: 600_000_000,
    MediaStreams: streams,
    ...(env.STRM ? { IsRemote: true, Protocol: 'Http', Path: `${jfUrl}/remote.mkv` } : {}),
  };
  const hooks: { onGetItem?: () => void } = {};
  fixture.deps.jellyfin = {
    baseUrl: jfUrl,
    apiKey: 'SECRET',
    authHeaders: () => ({}),
    buildUrl: (p: string) => `${jfUrl}${p}?x=1`,
    getItem: async () => {
      hooks.onGetItem?.();
      return { Id: 'film', Name: 'film', Type: 'Movie', RunTimeTicks: 600_000_000, MediaSources: [source] };
    },
    stopActiveEncoding: async () => {},
    canAccess: async () => true,
    findSectionForItem: async () => undefined,
    reportPlaybackStart: async () => {},
    reportPlaybackProgress: async () => {},
    reportPlaybackStopped: async () => {},
  } as unknown as PlexDeps['jellyfin'];
  const port = await listenOnLoopback(t, createPlexHandler({ deps: fixture.deps, eventKeepaliveMs: 20_000 }));
  const ratingKey = fixture.store.getOrAssignRatingKey('film');
  const start = (manifest: 'start.m3u8' | 'start.mpd', query: string) =>
    localRequest(port, `/video/:/transcode/universal/${manifest}?path=/library/metadata/${ratingKey}&${query}`);
  return { ...fixture, port, ratingKey, hooks, source, start };
}

/** The first playlist URL, which is served without a token. */
const assetUrl = (playlist: string) => playlist.split('\n').find((line) => line.startsWith(SESSION_BASE))!;

test('no session URL is issued if access is withdrawn while playback starts', async (t) => {
  const { store, claim, hooks, start, port } = await makePlayback(t);
  // Claimed while a tokenless LAN client's request waits on Jellyfin.
  hooks.onGetItem = claim;
  assert.equal((await start('start.m3u8', 'session=a')).status, 401);
  for (const manifest of ['start.m3u8', 'start.mpd'] as const) {
    store.updateState({ ownerTokens: [{ token: 'device', verifiedAt: Date.now() }] });
    hooks.onGetItem = () => store.updateState({ ownerTokens: [] });
    assert.equal((await start(manifest, 'session=b&X-Plex-Token=device')).status, 401, manifest);
  }
  assert.equal((await localRequest(port, '/identity')).status, 200);
});

test('tokenless session URLs stop working once the server is claimed', async (t) => {
  for (const allow of ['false', 'true']) {
    const { claim, start, port } = await makePlayback(t, { ALLOW_UNAUTHENTICATED_LAN: allow });
    const url = assetUrl((await start('start.m3u8', 'session=a')).body);
    assert.equal((await localRequest(port, url)).status, 200);
    claim();
    assert.equal((await localRequest(port, url)).status, allow === 'true' ? 200 : 404, allow);
  }
});

test('a tokenless notification stream ends once the server is claimed', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  for (const allow of ['false', 'true']) {
    const { claim, port } = await makePlayback(t, { ALLOW_UNAUTHENTICATED_LAN: allow });
    let received = '';
    const res = await new Promise<http.IncomingMessage>((resolve) =>
      http.get({ host: '127.0.0.1', port, path: '/:/eventsource/notifications' }, resolve),
    );
    res.on('data', (c) => (received += c));
    const ended = new Promise((resolve) => res.on('end', () => resolve('ended')));
    claim();
    t.mock.timers.tick(20_000);
    const kept = new Promise((resolve) => res.on('data', () => received.includes('keepalive') && resolve('kept')));
    assert.equal(await Promise.race([ended, kept]), allow === 'true' ? 'kept' : 'ended', allow);
    res.destroy();
  }
});

test('shared users cannot see, stop or replace other playback sessions', async (t) => {
  const { store, claim, start, port, ratingKey } = await makePlayback(t, { JELLYFIN_USERNAME: 'family' });
  claim();
  store.updateState({
    ownerTokens: [{ token: 'device', verifiedAt: Date.now() }],
    sharedTokens: ['friend', 'other'],
  });
  const call = (route: string, token: string) =>
    localRequest(port, `${route}${route.includes('?') ? '&' : '?'}X-Plex-Token=${token}`);
  const seen = async (token: string) =>
    [...(await call('/status/sessions', token)).body.matchAll(/sessionKey="([^"]*)"/g)].map((m) => m[1]).sort();
  const transcodes = async (token: string) =>
    (await call('/', token)).body.match(/transcoderActiveVideoSessions="(\d+)"/)![1];

  const owners = assetUrl((await start('start.m3u8', 'session=victim&X-Plex-Token=server-token')).body);
  assert.deepEqual(await seen('friend'), []);
  assert.equal(await transcodes('friend'), '0');

  for (const token of ['friend', 'other']) {
    await call('/video/:/transcode/universal/stop?session=victim', token);
    await call(`/:/timeline?ratingKey=${ratingKey}&state=stopped&X-Plex-Session-Identifier=victim`, token);
  }
  const friends = assetUrl((await start('start.m3u8', 'session=victim&X-Plex-Token=friend')).body);
  assert.notEqual(friends, owners);
  assert.equal((await localRequest(port, owners)).status, 200, 'neither stopped nor replaced');

  assert.deepEqual(await seen('friend'), ['victim']);
  assert.deepEqual(await seen('other'), []);
  assert.deepEqual(await seen('device'), ['victim', 'victim']);
  assert.equal(await transcodes('friend'), '1');
  assert.equal(await transcodes('server-token'), '2');

  // All of the owner's tokens act on the same sessions.
  await call('/video/:/transcode/universal/stop?session=victim', 'device');
  assert.equal((await localRequest(port, owners)).status, 404);
  assert.equal((await localRequest(port, friends)).status, 200);
});

test('owner devices on the access list act on the owner\'s sessions', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { store, registrar, claim, start, port } = await makePlayback(t, { JELLYFIN_USERNAME: 'family' });
  claim();
  store.updateState({ sharedTokens: ['owner-tv', 'owner-slow', 'friend'] });
  let online = true;
  let answerSlow = () => {};
  const getUser = t.mock.method(registrar.serverClient, 'getUser', async (token: string) => {
    if (!online) throw new Error('getaddrinfo ENOTFOUND plex.tv');
    if (token === 'owner-slow') await new Promise<void>((resolve) => (answerSlow = resolve));
    return { id: token.startsWith('owner') ? 7 : 8, username: 'n' };
  });
  const seen = async (token: string) => {
    const { status, body } = await localRequest(port, `/status/sessions?X-Plex-Token=${token}`);
    return status === 200 ? [...body.matchAll(/sessionKey="([^"]*)"/g)].map((m) => m[1]) : status;
  };
  await start('start.m3u8', 'session=film&X-Plex-Token=server-token');

  // No answer: not taken for the owner, and not asked about again for a while.
  online = false;
  assert.deepEqual(await seen('owner-tv'), []);
  online = true;
  assert.deepEqual(await seen('owner-tv'), []);
  assert.equal(getUser.mock.callCount(), 1);
  t.mock.timers.tick(5 * 60_000);
  await seen('owner-tv'); // Asks again without waiting.
  assert.deepEqual(await seen('owner-tv'), ['film']);
  assert.deepEqual(await seen('friend'), []);
  assert.deepEqual(await seen('friend'), []);
  assert.equal(getUser.mock.callCount(), 3);

  // An outage at the daily check changes nothing.
  online = false;
  t.mock.timers.tick(25 * 60 * 60_000);
  assert.deepEqual(await seen('owner-tv'), ['film']);
  assert.deepEqual(await seen('owner-tv'), ['film']);
  assert.equal(getUser.mock.callCount(), 4);
  online = true;

  // A plex.tv which does not answer delays a request only briefly.
  assert.deepEqual(await seen('owner-slow'), []);
  answerSlow();
  assert.deepEqual(await seen('owner-slow'), ['film']);

  // Access still rests on the list alone.
  assert.deepEqual(store.getState().ownerTokens, []);
  store.updateState({ sharedTokens: ['friend'] });
  t.mock.method(registrar, 'syncSharedTokens', async () => {});
  getUser.mock.mockImplementation(async () => {
    throw new PlexTvError(401, 'HTTP 401');
  });
  assert.equal(await seen('owner-tv'), 401);
});

test('long session ids stay distinct, and clients are given back their own', async (t) => {
  const { claim, start, port } = await makePlayback(t);
  claim();
  const long = 'x'.repeat(64);
  const urls: string[] = [];
  for (const id of [`${long}a`, `${long}b`]) {
    urls.push(assetUrl((await start('start.m3u8', `session=${id}&X-Plex-Token=server-token`)).body));
  }
  for (const url of urls) assert.equal((await localRequest(port, url)).status, 200);
  const { body } = await localRequest(port, '/status/sessions?X-Plex-Token=server-token');
  assert.match(body, new RegExp(`sessionKey="${long}"`));
  assert.doesNotMatch(body, /"own-/);
});

test('the LAN bypass sees every session', async (t) => {
  const { claim, start, port } = await makePlayback(t, { ALLOW_UNAUTHENTICATED_LAN: 'true' });
  claim();
  await start('start.m3u8', 'session=owners&X-Plex-Token=server-token');
  assert.match((await localRequest(port, '/status/sessions')).body, /sessionKey="owners"/);
});

/** Puts an executable shell script on PATH for the duration of the test. */
function fakeExecutable(t: TestContext, name: string, script: string): void {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-sec-bin-'));
  const oldPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = oldPath;
    fs.rmSync(bin, { recursive: true, force: true });
    resetFfmpegAvailability();
  });
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}`, { mode: 0o755 });
  process.env.PATH = `${bin}:${oldPath}`;
  resetFfmpegAvailability();
}

// Stands in for ffmpeg: writes one segment next to the requested output, then idles.
const FAKE_FFMPEG =
  '[ "$1" = "-version" ] && exit 0\nfor last; do :; done\n' +
  'echo x > "$(dirname "$last")/seg_00000.ts"\nexec sleep 30\n';

test('local transcodes are limited, in total and for each user', async (t) => {
  fakeExecutable(t, 'ffmpeg', FAKE_FFMPEG);
  const env = { STRM: '1', MAX_TRANSCODES: '3', JELLYFIN_USERNAME: 'family' };
  const { store, claim, start, port } = await makePlayback(t, env);
  claim();
  store.updateState({ sharedTokens: ['friend', 'other'] });
  const play = (session: string, token: string, offset = 0, manifest: 'start.m3u8' | 'start.mpd' = 'start.m3u8') =>
    start(manifest, `session=${session}&offset=${offset}&X-Plex-Token=${token}`);
  const alive = async (url: string) => (await localRequest(port, url)).status === 200;
  const urlOf = async (session: string, token: string) => {
    const res = await play(session, token);
    assert.equal(res.status, 200);
    return assetUrl(res.body);
  };

  const a = await urlOf('a', 'server-token');
  const b = await urlOf('b', 'server-token');
  // Half of three, rounded up, is two: a third takes the place of the least recently used, which is b.
  assert.ok(await alive(a));
  const c = await urlOf('c', 'server-token');
  assert.deepEqual([await alive(a), await alive(b), await alive(c)], [true, false, true]);

  const friends = await urlOf('d', 'friend');
  // Every slot is taken by others: refused for either protocol, and not handed to Jellyfin instead.
  assert.equal((await play('e', 'other')).status, 503);
  assert.equal((await play('e', 'other', 0, 'start.mpd')).status, 503);
  assert.ok(await alive(friends));
  // Seeking and refetching an existing session are not refused.
  assert.equal((await play('d', 'friend', 60)).status, 200);
  assert.equal((await play('d', 'friend', 60)).status, 200);
});

test('MAX_TRANSCODES must be a positive integer', () => {
  const max = (value?: string) => loadConfig({ JELLYFIN_URL: 'http://j', MAX_TRANSCODES: value }).maxTranscodes;
  assert.equal(max('3'), 3);
  for (const bad of [undefined, '', '0', '-1', '2.5', '4x', 'lots']) assert.equal(max(bad), 8, String(bad));
});

test('only a few ffprobe runs happen at once', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const log = path.join(os.tmpdir(), `j2p-sec-probes-${process.pid}`);
  t.after(() => fs.rmSync(log, { force: true }));
  fakeExecutable(t, 'ffprobe', `echo start >> ${log}\nsleep 0.3\necho end >> ${log}\nexit 1\n`);
  await Promise.all(Array.from({ length: 10 }, (_, i) => probeStrmUrl(`http://127.0.0.1:1/${i}`)));
  let running = 0;
  let peak = 0;
  for (const line of fs.readFileSync(log, 'utf8').trim().split('\n')) {
    running += line === 'start' ? 1 : -1;
    peak = Math.max(peak, running);
  }
  assert.equal(peak, 4);
});

const SECRET_HEADERS = { 'User-Agent': 'ua', Referer: 'r', Authorization: 'Bearer s3cret', Cookie: 'c=1', 'X-Api-Key': 'k' };

/** Two origins: "/hop" on the first leads to the second, and everything received is recorded. */
async function makeRedirects(t: TestContext) {
  const seen: { path: string; headers: http.IncomingHttpHeaders }[] = [];
  const otherPort = await listenOnLoopback(t, (req, res) => {
    seen.push({ path: `other${req.url}`, headers: req.headers });
    res.end('media');
  });
  const port = await listenOnLoopback(t, (req, res) => {
    seen.push({ path: req.url!, headers: req.headers });
    const to: Record<string, string> = {
      '/same': '/media',
      '/hop': `http://127.0.0.1:${otherPort}/media`,
      '/data': 'data:video/mp4;base64,AAAA',
      '/loop': '/loop',
      '/n4': '/n3',
      '/n3': '/n2',
      '/n2': '/n1',
      '/n1': '/n0',
      '/n0': 'file:///etc/passwd',
    };
    if (to[req.url!]) res.writeHead(302, { location: to[req.url!] }).end();
    else res.end('media');
  });
  return { seen, base: `http://127.0.0.1:${port}`, other: `http://127.0.0.1:${otherPort}` };
}

test('a .strm redirect can only lead to HTTP(S)', async (t) => {
  const { base } = await makeRedirects(t);
  for (const from of ['/data', '/n4', '/n0', '/loop']) {
    await assert.rejects(resolveDirectStrmUrl(`${base}${from}`, {}, true), /\.strm URL/, from);
  }
  await assert.rejects(resolveDirectStrmUrl('file:///etc/passwd'), /not HTTP/);
});

test('.strm headers are not passed to another origin', async (t) => {
  const { seen, base, other } = await makeRedirects(t);
  const safe = { 'User-Agent': 'ua', Referer: 'r' };
  const same = await resolveDirectStrmUrl(`${base}/same`, SECRET_HEADERS);
  assert.deepEqual(same, { url: `${base}/media`, headers: SECRET_HEADERS });
  for (const attempt of ['fetched', 'cached']) {
    const moved = await resolveDirectStrmUrl(`${base}/hop`, SECRET_HEADERS);
    assert.deepEqual(moved, { url: `${other}/media`, headers: safe }, attempt);
  }
  const received = seen.find((r) => r.path === 'other/media')!.headers;
  assert.equal(received.referer, 'r');
  for (const name of ['authorization', 'cookie', 'x-api-key']) assert.equal(received[name], undefined, name);
});

test('proxied direct play and ffmpeg get only safe headers after a redirect', async (t) => {
  const argsFile = path.join(os.tmpdir(), `j2p-sec-args-${process.pid}`);
  t.after(() => fs.rmSync(argsFile, { force: true }));
  fakeExecutable(t, 'ffmpeg', `[ "$1" = "-version" ] && exit 0\necho "$@" > ${argsFile}\n${FAKE_FFMPEG}`);
  const { seen, base } = await makeRedirects(t);
  const { claim, start, port, ratingKey, source } = await makePlayback(t, { STRM: '1', STRM_MODE: 'proxy' });
  claim();
  Object.assign(source, { Path: `${base}/hop`, RequiredHttpHeaders: SECRET_HEADERS });

  const part = `/library/parts/${ratingKey}?X-Plex-Token=server-token`;
  assert.equal((await localRequest(port, part, { headers: { range: 'bytes=0-' } })).body, 'media');
  const media = seen.filter((r) => r.path === 'other/media');
  assert.equal(media.at(-1)!.headers.range, 'bytes=0-');
  for (const request of media) assert.equal(request.headers.authorization, undefined);

  assert.equal((await start('start.m3u8', 'session=a&X-Plex-Token=server-token')).status, 200);
  const args = fs.readFileSync(argsFile, 'utf8');
  assert.match(args, /-protocol_whitelist http,https,httpproxy,tls,tcp,crypto,data -i /);
  assert.match(args, /-user_agent ua/);
  assert.doesNotMatch(args, /s3cret|c=1|X-Api-Key/);

  Object.assign(source, { Path: `${base}/data` });
  assert.equal((await localRequest(port, part)).status, 502);
});

test('real ffmpeg still probes and plays an http input', { skip: !isFfmpegAvailable() }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-sec-media-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'clip.ts');
  const made = spawnSync('ffmpeg', [
    ...['-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=24', '-f', 'lavfi', '-i', 'sine'],
    ...['-t', '1', '-c:v', 'libx264', '-c:a', 'aac', file],
  ]);
  assert.equal(made.status, 0);
  const port = await listenOnLoopback(t, (_req, res) => {
    res.writeHead(200, { 'content-length': fs.statSync(file).size });
    fs.createReadStream(file).pipe(res);
  });
  const url = `http://127.0.0.1:${port}/clip.ts`;
  const probed = await probeStrmUrl(url);
  assert.ok(probed?.streams.some((s) => s.Type === 'Video'));

  const manager = new LocalHlsManager(path.join(dir, 'hls'));
  t.after(() => manager.dispose());
  await manager.startOrReuse({
    sessionId: 's',
    urlId: 's',
    signature: 's',
    inputUrl: url,
    hasAudio: true,
    copyVideo: true,
    copyAudio: true,
    audioChannels: 2,
    startSec: 0,
    durationMs: 1000,
    width: 64,
    height: 64,
    videoCodec: 'h264',
    audioCodec: 'aac',
    bandwidthBps: 1_000_000,
  });
});

function adminHandler(deps: PlexDeps, adminToken = 'admin-secret') {
  return createAdminHandler({ deps, hasRealCert: () => false, adminToken });
}

test('the admin page is locked down and its buttons work without inline handlers', async (t) => {
  const port = await listenOnLoopback(t, adminHandler(makeFixture(t).deps));
  const { headers, body } = await localRequest(port, '/');
  const nonce = body.match(/<script nonce="([^"]+)">/)![1];
  assert.equal(
    headers['content-security-policy'],
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; ` +
      "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );
  assert.equal(headers['x-frame-options'], 'DENY');
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['referrer-policy'], 'no-referrer');
  assert.equal(headers['cache-control'], 'no-store');
  assert.ok(!(await localRequest(port, '/')).body.includes(nonce), 'a nonce for each response');
  assert.equal((await localRequest(port, '/api/status')).headers['x-content-type-options'], 'nosniff');

  assert.doesNotMatch(body, /[\s"']on[a-z]+\s*=/i);
  for (const [, id] of body.matchAll(/(?:getElementById|showMsg)\('([^']+)'/g)) {
    assert.ok(body.includes(`id="${id}"`), id);
  }

  // Run against a stand-in page: every button must be wired to something.
  const script = new vm.Script(body.match(/<script[^>]*>([\s\S]*)<\/script>/)![1]);
  const listeners = new Map<string, () => unknown>();
  const requested: string[] = [];
  script.runInNewContext({
    document: {
      getElementById: (id: string) => ({
        value: 'x',
        style: {},
        addEventListener: (_type: string, listener: () => unknown) => listeners.set(id, listener),
      }),
    },
    localStorage: { getItem: () => '', setItem: () => {} },
    confirm: () => true,
    fetch: (url: string) => {
      requested.push(url);
      return new Promise(() => {});
    },
  });
  const buttons = [...body.matchAll(/<button\b[^>]*>/g)].map((m) => m[0].match(/id="([^"]+)"/)![1]);
  assert.equal(buttons.length, 10);
  requested.length = 0;
  for (const id of buttons) void listeners.get(id)!();
  assert.deepEqual(requested.sort(), [
    '/api/claim',
    '/api/pin/start',
    '/api/publish',
    '/api/refresh-cert',
    '/api/refresh-libraries',
    '/api/settings/playback',
    '/api/status',
    '/api/status',
    '/api/strm/clear-cache',
    '/api/unclaim',
  ]);
});

test('wrong admin tokens are rationed for each address', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { deps } = makeFixture(t);
  // An unknown action, so that a request which gets past authentication is answered 404.
  const port = await listenOnLoopback(t, adminHandler(deps));
  const attempt = (headers: Record<string, string>, localAddress?: string) =>
    localRequest(port, '/api/nothing', { headers, localAddress });
  const right = { 'x-admin-token': 'admin-secret' };
  const wrong = { authorization: 'Bearer guess' };

  for (let i = 0; i < 30; i++) {
    assert.equal((await attempt({})).status, 401);
    assert.equal((await attempt(right)).status, 404);
  }
  for (let i = 0; i < 10; i++) assert.equal((await attempt(wrong)).status, 401, `guess ${i}`);
  for (const headers of [wrong, right]) {
    const res = await attempt(headers);
    assert.equal(res.status, 429);
    assert.equal(res.headers['retry-after'], '6');
  }
  assert.equal((await attempt({})).status, 401);
  assert.equal((await attempt(right, '127.0.0.2')).status, 404, 'other addresses are unaffected');

  t.mock.timers.tick(6000);
  assert.equal((await attempt(right)).status, 404);
  assert.equal((await attempt(wrong)).status, 401);
  assert.equal((await attempt(wrong)).status, 429);
});
