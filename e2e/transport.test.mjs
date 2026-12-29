// What holds before any client is let in: one port for HTTP and HTTPS, XML and JSON, preflights and the
// refusal of malformed requests. Only /identity is asked for, which needs no token.
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { describe, test } from 'node:test';

const PLEX = new URL(process.env.PLEX_URL);
const SCHEMES = { http: [http, net.connect], https: [https, tls.connect] };

/** The certificate is self-signed until there is one from plex.tv. */
function request(scheme, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const options = { method, headers, rejectUnauthorized: false, agent: false, timeout: 10_000 };
    const req = SCHEMES[scheme][0].request(new URL(path, `${scheme}://${PLEX.host}`), options, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('timeout', () => req.destroy(new Error('no response')));
    req.on('error', reject);
    req.end();
  });
}

/** Sends bytes as given, and returns the status of the answer. */
function statusOf(scheme, target, host = PLEX.host) {
  return new Promise((resolve, reject) => {
    const socket = SCHEMES[scheme][1]({ host: PLEX.hostname, port: Number(PLEX.port), rejectUnauthorized: false });
    let received = '';
    socket.setTimeout(10_000, () => socket.destroy(new Error('no response')));
    socket.on('data', (chunk) => (received += chunk));
    socket.on('error', reject);
    socket.on('close', () => resolve(Number(received.split(' ')[1])));
    socket.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
  });
}

describe('transport', () => {
  const identifiers = new Set();

  for (const scheme of Object.keys(SCHEMES)) {
    test(`/identity is XML over ${scheme}`, async () => {
      const res = await request(scheme, '/identity');
      assert.equal(res.status, 200);
      assert.equal(res.headers['content-type'], 'text/xml; charset=utf-8');
      assert.match(res.body, /^<\?xml version="1\.0" encoding="UTF-8"\?>\s*<MediaContainer [^>]*claimed="[01]"/);
      identifiers.add(res.body.match(/machineIdentifier="([^"]+)"/)[1]);
      assert.equal(identifiers.size, 1);
    });

    test(`/identity is JSON when asked for over ${scheme}`, async () => {
      for (const [path, headers] of [['/identity', { Accept: 'application/json' }], ['/identity?X-Plex-Format=json', {}]]) {
        const res = await request(scheme, path, { headers });
        const { MediaContainer } = JSON.parse(res.body);
        assert.equal(typeof MediaContainer.claimed, 'boolean');
        assert.ok(identifiers.has(MediaContainer.machineIdentifier));
      }
    });

    test(`a preflight is allowed over ${scheme}`, async () => {
      const res = await request(scheme, '/library/sections', {
        method: 'OPTIONS',
        headers: { Origin: 'https://app.plex.tv', 'Access-Control-Request-Headers': 'X-Plex-Token' },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers['access-control-allow-origin'], 'https://app.plex.tv');
      assert.equal(res.headers['access-control-allow-headers'], 'X-Plex-Token');
      assert.equal(res.headers['access-control-allow-private-network'], 'true');
    });

    test(`malformed requests are refused over ${scheme}, and serving goes on`, async () => {
      assert.equal(await statusOf(scheme, '/identity', 'bad host'), 400);
      assert.equal(await statusOf(scheme, '/%zz'), 400);
      assert.equal(await statusOf(scheme, 'identity'), 400);
      assert.equal(await statusOf(scheme, '//identity'), 200);
    });
  }
});
