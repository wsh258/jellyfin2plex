import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import { buildPlexContext, resetAuthCaches, tokenGrantHash } from '../src/plex/auth.js';
import { cleanSubtitleText } from '../src/plex/routes/playback.js';
import { createPlexHandler } from '../src/plex/router.js';
import type { PlexDeps } from '../src/plex/types.js';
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
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: requestPath, method: options.method ?? 'GET', headers: options.headers },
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
      assert.ok(tokenGrantHash(ctx, fixture.deps), 'and what it starts stays revocable');
    }
    const lan = fixture.context({ host: '192.168.1.2', 'x-plex-token': 'server-token' });
    assert.equal(tokenGrantHash(lan, fixture.deps) === undefined, fixture.config.allowUnauthenticatedLan);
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
