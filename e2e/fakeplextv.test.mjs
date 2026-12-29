// Self-test of the fake plex.tv: the requests src/plextv/client.ts makes, and the shapes it reads.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { CERT_HASH, CLAIM_TOKEN, TOKENS, startFake } from './fakeplextv.mjs';

const DEVICE = 'self-test-device';
let fake;

before(async () => {
  fake = await startFake();
});
after(() => fake.close());

async function call(method, path, token, body, headers = {}) {
  const res = await fetch(`${fake.url}${path}`, {
    method,
    headers: { ...headers, ...(token ? { 'X-Plex-Token': token } : {}) },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, text: await res.text() };
}

test('a PIN is approved by the owner, who can then get a claim token', async () => {
  const pin = JSON.parse((await call('POST', '/api/v2/pins?strong=true', '', undefined,
    { 'X-Plex-Client-Identifier': DEVICE })).text);
  assert.equal(pin.clientIdentifier, DEVICE);
  assert.equal(pin.authToken, null);
  assert.equal((await call('GET', `/api/v2/pins/${pin.id}?code=wrong`)).status, 404);
  const checked = JSON.parse((await call('GET', `/api/v2/pins/${pin.id}?code=${pin.code}`)).text);
  assert.equal(checked.authToken, TOKENS.owner);
  const claim = await call('GET', '/api/claim/token.json', checked.authToken);
  assert.equal(JSON.parse(claim.text).token, CLAIM_TOKEN);
  assert.equal((await call('GET', '/api/claim/token.json', TOKENS.shared)).status, 401);
});

test('a claim is exchanged for the server token', async () => {
  const res = await call('POST', `/api/claim/exchange?token=${CLAIM_TOKEN}`);
  assert.ok(res.text.includes(`<authentication-token>${TOKENS.server}</authentication-token>`));
  assert.equal((await call('POST', '/api/claim/exchange?token=claim-other')).status, 422);
});

test('each token has its account, and unknown tokens none', async () => {
  const id = async (token) => JSON.parse((await call('GET', '/api/v2/user', token)).text).id;
  assert.equal(await id(TOKENS.server), await id(TOKENS.owner));
  assert.equal(new Set([await id(TOKENS.owner), await id(TOKENS.shared), await id(TOKENS.stranger)]).size, 3);
  assert.equal((await call('GET', '/api/v2/user', 'made-up')).status, 401);
});

test('publishing is recorded and needs the server token', async () => {
  const uri = 'https://10-0-0-1.example.plex.direct:32400';
  const query = new URLSearchParams({ 'Connection[][uri]': uri });
  assert.equal((await call('PUT', `/devices/${DEVICE}?${query}`, TOKENS.owner)).status, 401);
  assert.equal((await call('PUT', `/devices/${DEVICE}?${query}`, TOKENS.server)).status, 200);
  assert.equal((await call('POST', `/servers.xml?auth_token=${TOKENS.server}`, '', '<MediaContainer/>')).status, 201);
  const published = JSON.parse((await call('GET', '/test/requests')).text);
  assert.deepEqual(published, { connections: [[uri]], registrations: ['<MediaContainer/>'] });
});

test('the shared user can be taken off the access list', async () => {
  const list = async () => (await call('GET', `/api/servers/${DEVICE}/access_tokens.xml`, TOKENS.server)).text;
  assert.ok((await list()).includes(`<access_token token="${TOKENS.shared}"/>`));
  await call('POST', '/test/share?shared=0');
  assert.match(await list(), /<access_tokens\/>\s*$/);
  await call('POST', '/test/share?shared=1');
  assert.ok((await list()).includes(TOKENS.shared));
});

test('there is a pubsub server to connect to', async () => {
  const res = await call('GET', '/services/pubsub/servers', TOKENS.server);
  assert.match(res.text, /<Server\b[^>]*host="127\.0\.0\.1"/);
});

test('the pubsub connection announces sharing changes', async () => {
  const path = `${fake.url}/sub/eventsource/1001/${DEVICE}?X-Plex-Token=`;
  const refused = await fetch(`${path}${TOKENS.shared}`, { signal: AbortSignal.timeout(20_000) });
  assert.equal(refused.status, 401);

  const stream = await fetch(`${path}${TOKENS.server}`, { signal: AbortSignal.timeout(20_000) });
  assert.equal(stream.status, 200);
  assert.equal(JSON.parse((await call('GET', '/test/subscribers')).text).count, 1);
  await call('POST', '/test/share?shared=1');
  const reader = stream.body.getReader();
  let text = '';
  while (!text.includes('command="notifySharingChange"')) {
    const { value, done } = await reader.read();
    assert.ok(!done, text);
    text += Buffer.from(value).toString('utf8');
  }
  await reader.cancel();
});

test('a certificate request is signed by the test CA', async () => {
  const base = `/api/v2/devices/${DEVICE}/certificate`;
  const subject = await call('GET', `${base}/subject`, TOKENS.server);
  assert.ok(subject.text.includes(`commonName="*.${CERT_HASH}.plex.direct"`));
  assert.equal((await call('GET', `${base}/download`, TOKENS.server)).status, 202);
  assert.equal((await call('PUT', `${base}/csr`, TOKENS.server, 'nonsense')).status, 400);

  const dir = await mkdtemp(join(tmpdir(), 'fakeplextv-test-'));
  try {
    await promisify(execFile)('openssl', ['req', '-new', '-newkey', 'rsa:2048', '-nodes',
      '-subj', `/CN=*.${CERT_HASH}.plex.direct`, '-keyout', join(dir, 'key'), '-out', join(dir, 'csr')]);
    // The body client.ts sends: one part named "file", without a file name.
    const part = `--x\r\nContent-Disposition: form-data; name="file"\r\nContent-Type: application/x-pem-file\r\n\r\n${
      // Labelled as client.ts's caller labels it, like Plex Media Server.
      (await readFile(join(dir, 'csr'), 'utf8')).replaceAll(' CERTIFICATE REQUEST', ' NEW CERTIFICATE REQUEST')
        .replaceAll('NEW NEW', 'NEW')}\r\n--x--\r\n`;
    const upload = await call('PUT', `${base}/csr?reason=missing&invalidIn=0`, TOKENS.server, part,
      { 'Content-Type': 'multipart/form-data; boundary=x' });
    assert.equal(upload.status, 201);

    const chain = (await call('GET', `${base}/download`, TOKENS.server)).text;
    const [leaf, ca] = chain.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)
      .map((pem) => new X509Certificate(pem));
    assert.ok(leaf.verify(ca.publicKey));
    assert.ok(leaf.checkPrivateKey(createPrivateKey(await readFile(join(dir, 'key')))));
    assert.equal(leaf.subjectAltName, `DNS:*.${CERT_HASH}.plex.direct`);
    assert.equal(ca.toString().trim(), (await call('GET', '/test/ca.pem')).text.trim());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
