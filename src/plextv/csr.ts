import crypto from 'node:crypto';

/**
 * Minimal pure-Node ASN.1 DER encoder for PKCS#10 CSR and self-signed X.509 certificates.
 * Zero external dependencies and works identically on Alpine Linux and Windows.
 */
function derLength(length: number): Buffer {
  if (length < 0x80) {
    return Buffer.from([length]);
  }
  const bytes: number[] = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTlv(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTlv(0x31, Buffer.concat(items));
}

function derInteger(buf: Buffer): Buffer {
  let b = buf;
  while (b.length > 1 && b[0] === 0 && (b[1] & 0x80) === 0) {
    b = b.subarray(1);
  }
  if (b[0] & 0x80) {
    b = Buffer.concat([Buffer.from([0x00]), b]);
  }
  return derTlv(0x02, b);
}

function derSmallInt(value: number): Buffer {
  if (value === 0) return derInteger(Buffer.from([0x00]));
  const bytes: number[] = [];
  let n = value;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return derInteger(Buffer.from(bytes));
}

function derBitString(content: Buffer, unusedBits = 0): Buffer {
  return derTlv(0x03, Buffer.concat([Buffer.from([unusedBits]), content]));
}

function derOctetString(content: Buffer): Buffer {
  return derTlv(0x04, content);
}

function derNull(): Buffer {
  return Buffer.from([0x05, 0x00]);
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map((p) => Number.parseInt(p, 10));
  const bytes: number[] = [40 * parts[0] + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    if (v === 0) {
      bytes.push(0);
      continue;
    }
    const chunk: number[] = [];
    while (v > 0) {
      chunk.unshift(v & 0x7f);
      v >>= 7;
    }
    for (let j = 0; j < chunk.length - 1; j++) {
      chunk[j] |= 0x80;
    }
    bytes.push(...chunk);
  }
  return derTlv(0x06, Buffer.from(bytes));
}

function derUtf8String(value: string): Buffer {
  return derTlv(0x0c, Buffer.from(value, 'utf8'));
}

function derExplicit(tagNum: number, content: Buffer): Buffer {
  return derTlv(0xa0 + tagNum, content);
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0');
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derTlv(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function derGeneralizedTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0');
  const yyyy = String(date.getUTCFullYear());
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derTlv(0x18, Buffer.from(`${yyyy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function derTime(date: Date): Buffer {
  const year = date.getUTCFullYear();
  return year >= 2050 ? derGeneralizedTime(date) : derUtcTime(date);
}

function buildNameCN(commonName: string): Buffer {
  return derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8String(commonName))));
}

function sha256WithRsaAlgId(): Buffer {
  return derSeq(derOid('1.2.840.113549.1.1.11'), derNull());
}

export function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

export interface GeneratedCsr {
  csrPem: string;
  keyPem: string;
  publicKeyPem: string;
}

/**
 * Generates an RSA-2048 keypair and PKCS#10 CSR matching PMS 1.43.4 / Ether:
 * - Uses verbatim rawSubject DER from plex.tv /certificate/subject when provided
 * - Adds no SAN extensions (plex.tv CA adds the wildcard SAN)
 * - Encodes PEM with "NEW CERTIFICATE REQUEST" header (matching OpenSSL PEM_write_bio_X509_REQ_NEW)
 */
export function generatePlexDirectCsr(commonName: string, rawSubjectDer?: Buffer): GeneratedCsr {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 0x10001,
  });

  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;

  const subjectDer = rawSubjectDer && rawSubjectDer.length > 0 ? rawSubjectDer : buildNameCN(commonName);
  const attributes = derTlv(0xa0, Buffer.alloc(0)); // empty [0] IMPLICIT Attributes

  const certReqInfo = derSeq(derSmallInt(0), subjectDer, spkiDer, attributes);
  const sig = crypto.sign('sha256', certReqInfo, privateKey);
  const csrDer = derSeq(certReqInfo, sha256WithRsaAlgId(), derBitString(sig, 0));

  return {
    csrPem: derToPem('NEW CERTIFICATE REQUEST', csrDer),
    keyPem,
    publicKeyPem,
  };
}

/**
 * Generates a self-signed X.509 v3 certificate for local pre-claim HTTPS fallback.
 */
export function generateSelfSignedCert(commonName = 'jellyfin2plex.local', validityDays = 3650): {
  certPem: string;
  keyPem: string;
} {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 0x10001,
  });

  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const now = new Date();
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + validityDays * 86_400_000);

  const name = buildNameCN(commonName);

  // SAN: DNS:localhost, DNS:<commonName>, IP:127.0.0.1
  const sanEntries: Buffer[] = [
    derTlv(0x82, Buffer.from(commonName, 'ascii')),
    derTlv(0x82, Buffer.from('localhost', 'ascii')),
    derTlv(0x87, Buffer.from([127, 0, 0, 1])),
  ];
  const sanExt = derSeq(derOid('2.5.29.17'), derOctetString(derSeq(...sanEntries)));
  const basicConstraintsExt = derSeq(
    derOid('2.5.29.19'),
    derTlv(0x01, Buffer.from([0xff])), // critical = TRUE
    derOctetString(derSeq()),
  );
  const extensions = derExplicit(3, derSeq(basicConstraintsExt, sanExt));

  const tbsCert = derSeq(
    derExplicit(0, derSmallInt(2)), // v3
    derInteger(serial),
    sha256WithRsaAlgId(),
    name,
    derSeq(derTime(notBefore), derTime(notAfter)),
    name,
    spkiDer,
    extensions,
  );

  const sig = crypto.sign('sha256', tbsCert, privateKey);
  const certDer = derSeq(tbsCert, sha256WithRsaAlgId(), derBitString(sig, 0));

  return {
    certPem: derToPem('CERTIFICATE', certDer),
    keyPem,
  };
}
