// A stand-in for plex.tv, servers.plex.tv and a pubsub server, on one plain HTTP port. It has every
// endpoint of src/plextv/client.ts and the PubSub connection. The paths of the hosts do not collide.
//
// Run directly, it listens on PORT (80). Tests steer it through /test/...:
//   GET  /test/ca.pem    the CA that signs certificate requests
//   GET  /test/requests  what was published: { connections, registrations }
//   GET  /test/subscribers      how many PubSub connections are open: { count }
//   POST /test/share?shared=0|1   takes the shared user off the access list, or puts them back, and says so
//                                 on every PubSub connection
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

export const TOKENS = {
  server: 'fake-server-token',
  owner: 'fake-owner-token',
  shared: 'fake-shared-token',
  stranger: 'fake-stranger-token',
};
export const CLAIM_TOKEN = 'claim-fake-owner';
export const CERT_HASH = '0123456789abcdef0123456789abcdef';

const account = (id, username) => ({
  id,
  uuid: `uuid-${username}`,
  username,
  title: username,
  friendlyName: username,
  email: `${username}@example.invalid`,
  thumb: '',
  home: false,
  homeAdmin: false,
});
const OWNER = account(1001, 'owner');
// The server's token belongs to the owner's account, which is how a claim learns who the owner is.
const ACCOUNTS = new Map([
  [TOKENS.server, OWNER],
  [TOKENS.owner, OWNER],
  [TOKENS.shared, account(1002, 'shared')],
  [TOKENS.stranger, account(1003, 'stranger')],
]);

const openssl = (...args) => promisify(execFile)('openssl', args);
const MAX_BODY = 64 * 1024;

/** A throwaway CA in its own directory. */
async function createCa() {
  const dir = await mkdtemp(join(tmpdir(), 'fakeplextv-'));
  const key = join(dir, 'ca.key');
  const cert = join(dir, 'ca.pem');
  await openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30',
    '-subj', '/CN=Fake plex.tv test CA', '-keyout', key, '-out', cert);
  const pem = await readFile(cert, 'utf8');
  let signed = 0;

  return {
    dir,
    pem,
    /** Returns the leaf followed by the CA. The names are ours, whatever the request asks for. */
    async sign(csrPem) {
      const name = join(dir, `leaf-${++signed}`);
      await writeFile(`${name}.csr`, csrPem);
      await writeFile(`${name}.ext`, `subjectAltName=DNS:*.${CERT_HASH}.plex.direct\nextendedKeyUsage=serverAuth\n`);
      await openssl('req', '-in', `${name}.csr`, '-verify', '-noout');
      await openssl('x509', '-req', '-in', `${name}.csr`, '-CA', cert, '-CAkey', key, '-days', '90',
        '-set_serial', `0x${randomBytes(8).toString('hex')}`, '-extfile', `${name}.ext`, '-out', `${name}.pem`);
      return (await readFile(`${name}.pem`, 'utf8')) + pem;
    },
  };
}

export async function startFake({ port = 0, host } = {}) {
  const ca = await createCa();
  const pins = new Map();
  const certificates = new Map();
  const published = { connections: [], registrations: [] };
  let shared = true;
  const subscribers = new Set();

  async function handle(req, body) {
    const url = new URL(req.url, 'http://fake');
    const route = `${req.method} ${url.pathname}`;
    const token = req.headers['x-plex-token'];
    const json = (value, status = 200) => [status, 'application/json', JSON.stringify(value)];
    const xml = (value, status = 200) => [status, 'application/xml', `<?xml version="1.0" encoding="UTF-8"?>\n${value}\n`];
    const denied = json({ errors: [{ code: 1001, message: 'User could not be authenticated' }] }, 401);
    let match;

    if (route === 'GET /test/ca.pem') return [200, 'application/x-pem-file', ca.pem];
    if (route === 'GET /test/requests') return json(published);
    if (route === 'GET /test/subscribers') return json({ count: subscribers.size });
    if (route === 'POST /test/share') {
      shared = url.searchParams.get('shared') !== '0';
      for (const res of subscribers) res.write('data: <Message command="notifySharingChange"/>\n\n');
      return [204];
    }

    // PIN login: approved by the owner as soon as it is polled.
    if (route === 'POST /api/v2/pins') {
      const pin = {
        id: pins.size + 1,
        code: randomBytes(12).toString('hex'),
        clientIdentifier: req.headers['x-plex-client-identifier'] ?? '',
        authToken: null,
        expiresIn: 1800,
        expiresAt: new Date(Date.now() + 1_800_000).toISOString(),
      };
      pins.set(pin.id, pin);
      return json(pin, 201);
    }
    if ((match = route.match(/^GET \/api\/v2\/pins\/(\d+)$/))) {
      const pin = pins.get(Number(match[1]));
      if (!pin || url.searchParams.get('code') !== pin.code) return json({ errors: [] }, 404);
      return json({ ...pin, authToken: TOKENS.owner });
    }

    // Claiming.
    if (route === 'GET /api/claim/token.json') {
      return ACCOUNTS.get(token) === OWNER ? json({ token: CLAIM_TOKEN }) : denied;
    }
    if (route === 'POST /api/claim/exchange') {
      if (url.searchParams.get('token') !== CLAIM_TOKEN) return xml('<errors><error>Invalid claim token</error></errors>', 422);
      return xml(`<user authenticationToken="${TOKENS.server}"><authentication-token>${TOKENS.server}</authentication-token></user>`);
    }

    if (route === 'GET /api/v2/user') {
      const user = ACCOUNTS.get(token);
      return user ? json({ ...user, authToken: token }) : denied;
    }

    // Everything below is the server talking about itself. /servers.xml takes its token in the query.
    if (route === 'POST /servers.xml') {
      if (url.searchParams.get('auth_token') !== TOKENS.server) return denied;
      published.registrations.push(body);
      return xml('<MediaContainer size="0"/>', 201);
    }
    if (token !== TOKENS.server) return denied;

    if (/^PUT \/devices\/[^/]+$/.test(route)) {
      published.connections.push(url.searchParams.getAll('Connection[][uri]').filter(Boolean));
      return xml('<MediaContainer size="0"/>');
    }
    if (/^GET \/api\/servers\/[^/]+\/access_tokens\.xml$/.test(route)) {
      return xml(shared ? `<access_tokens><access_token token="${TOKENS.shared}"/></access_tokens>` : '<access_tokens/>');
    }
    if (route === 'GET /services/pubsub/servers') {
      const name = new URL(`http://${req.headers.host}`).hostname;
      return xml(`<MediaContainer size="1"><Server host="${name}"/></MediaContainer>`);
    }
    if ((match = route.match(/^(GET|PUT) \/api\/v2\/devices\/([^/]+)\/certificate\/(subject|csr|download)$/))) {
      const [, method, device, what] = match;
      if (method === 'GET' && what === 'subject') {
        return xml(`<certificate commonName="*.${CERT_HASH}.plex.direct"/>`);
      }
      if (method === 'PUT' && what === 'csr') {
        const csr = body.match(/-----BEGIN (NEW )?CERTIFICATE REQUEST-----[\s\S]+?-----END \1CERTIFICATE REQUEST-----\r?\n?/);
        if (!csr) return json({ errors: [] }, 400);
        try {
          certificates.set(device, await ca.sign(csr[0]));
        } catch (err) {
          console.error(`fake plex.tv: cannot sign the certificate request: ${err.message}`);
          return json({ errors: [] }, 400);
        }
        return xml('<MediaContainer size="0"/>', 201);
      }
      if (method === 'GET' && what === 'download') {
        const pem = certificates.get(device);
        return pem ? [200, 'application/x-pem-file', pem] : [202];
      }
    }
    return json({ errors: [{ message: 'Not found' }] }, 404);
  }

  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY) return void res.writeHead(413).end();
        chunks.push(chunk);
      }
      // The PubSub connection stays open. It takes its token in the query.
      const url = new URL(req.url, 'http://fake');
      if (req.method === 'GET' && /^\/sub\/eventsource\/\d+\/[^/]+$/.test(url.pathname)) {
        if (url.searchParams.get('X-Plex-Token') !== TOKENS.server) return void res.writeHead(401).end();
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write(': connected\n\n');
        subscribers.add(res);
        res.once('close', () => subscribers.delete(res));
        return;
      }
      const [status, type, body] = await handle(req, Buffer.concat(chunks).toString('utf8'));
      res.writeHead(status, type ? { 'Content-Type': type } : {}).end(body);
    } catch (err) {
      console.error(`fake plex.tv: ${err.message}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, host, resolve));

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(ca.dir, { recursive: true, force: true });
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const fake = await startFake({ port: Number(process.env.PORT ?? 80) });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => fake.close());
  console.log(`fake plex.tv listening on ${fake.url}`);
}
