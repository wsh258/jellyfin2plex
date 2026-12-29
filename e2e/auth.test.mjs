// Who the proxy lets in, once claimed through the fake plex.tv. It needs no library. The share it takes
// away is not given back, so the other tests use the server's own token.
import assert from 'node:assert/strict';
import tls from 'node:tls';
import { describe, test } from 'node:test';
import { CERT_HASH, TOKENS } from './fakeplextv.mjs';

const PLEX = new URL(process.env.PLEX_URL);
const PLEXTV = process.env.PLEXTV_URL;

const fetchOk = (url, options) => fetch(url, { signal: AbortSignal.timeout(20_000), ...options });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function status(token, path = '/') {
  const res = await fetchOk(new URL(path, PLEX), { headers: token ? { 'X-Plex-Token': token } : {} });
  await res.arrayBuffer();
  return res.status;
}

async function eventually(what, check, timeoutMs = 30_000, everyMs = 500) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    assert.ok(Date.now() < deadline, `still not true: ${what}`);
    await sleep(everyMs);
  }
}

/** Resolves once a TLS connection verifies against the CA of the fake. */
function verifies(ca) {
  return new Promise((resolve) => {
    const socket = tls.connect({ host: PLEX.hostname, port: Number(PLEX.port), ca,
      servername: `10-0-0-1.${CERT_HASH}.plex.direct` });
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('secureConnect', () => {
      resolve(socket.authorized);
      socket.destroy();
    });
    socket.on('error', () => resolve(false));
    socket.on('close', () => resolve(false));
  });
}

describe('access', () => {
  test('only /identity and preflights need no token', async () => {
    assert.equal(await status(undefined, '/identity'), 200);
    for (const path of ['/', '/library/sections', '/media/providers', '/:/eventsource/notifications']) {
      assert.equal(await status(undefined, path), 401, path);
    }
  });

  test('the admin page is served on its own port, and its API needs the admin token', async () => {
    const admin = Object.assign(new URL(process.env.PLEX_URL), { port: '32401' }).origin;
    for (const [path, type] of [['/', 'text/html'], ['/admin.js', 'text/javascript'], ['/admin.css', 'text/css']]) {
      const res = await fetchOk(admin + path);
      assert.equal(res.status, 200, path);
      assert.ok(res.headers.get('content-type').startsWith(type), path);
      await res.arrayBuffer();
    }
    assert.equal((await fetchOk(`${admin}/api/status`)).status, 401);
    const res = await fetchOk(`${admin}/api/status`, { headers: { 'X-Admin-Token': 'e2e-admin-token' } });
    assert.equal(res.status, 200);
    await res.arrayBuffer();
  });

  test('the server, its owner and the person it is shared with are let in', async () => {
    for (const who of ['server', 'shared', 'owner']) assert.equal(await status(TOKENS[who]), 200, who);
    const inQuery = await fetchOk(new URL(`/?X-Plex-Token=${TOKENS.shared}`, PLEX));
    assert.equal(inQuery.status, 200);
  });

  test('a stranger is not', async () => {
    for (const token of [TOKENS.stranger, 'made-up']) assert.equal(await status(token), 401, token);
  });

  test('the server is published and serves its plex.direct certificate', async () => {
    const ca = await (await fetchOk(`${PLEXTV}/test/ca.pem`)).text();
    await eventually('the certificate verifies', () => verifies(ca));
    const { connections, registrations } = await (await fetchOk(`${PLEXTV}/test/requests`)).json();
    assert.ok(connections.some((uris) => uris.some((uri) => uri.endsWith(':32400'))), JSON.stringify(connections));
    assert.ok(registrations.some((xml) => /<Server name="[^"]+"/.test(xml)));
  });

  test('a revoked token is refused, and its event stream ends', { timeout: 90_000 }, async () => {
    const stream = await fetch(new URL('/:/eventsource/notifications', PLEX), {
      headers: { 'X-Plex-Token': TOKENS.shared },
      signal: AbortSignal.timeout(80_000),
    });
    assert.equal(stream.status, 200);
    const ended = stream.text(); // resolves when the server ends the stream

    await eventually('the proxy is connected to pubsub', async () =>
      (await (await fetchOk(`${PLEXTV}/test/subscribers`)).json()).count > 0);
    assert.equal((await fetchOk(`${PLEXTV}/test/share?shared=0`, { method: 'POST' })).status, 204);
    // No unknown token is sent here, which would also make the proxy read the list again: only the
    // notification can.
    await eventually('the shared token is refused', async () => (await status(TOKENS.shared)) === 401, 10_000);
    assert.match(await ended, /^event: ping/);
    assert.equal(await status(TOKENS.server), 200);
  });
});
