/**
 * Certificate helper for the probe, copied from the Genesys engine's `webTransportCertificate.ts`: mints a
 * short-lived P-256 self-signed certificate and computes the SHA-256 hash clients pin. The X.509 DER is encoded by
 * hand and signed with WebCrypto.
 *
 * @module
 */
import { webcrypto, X509Certificate } from 'node:crypto';


export type ServerCertificateHash = { algorithm: 'sha-256'; value: Uint8Array };

const VALIDITY_MS = 7 * 24 * 60 * 60 * 1000;
/** Backdate `notBefore` so a slightly-slow client clock does not reject a just-minted cert. */
const NOT_BEFORE_SKEW_MS = 5 * 60 * 1000;

const OID_ECDSA_WITH_SHA256 = [1, 2, 840, 10045, 4, 3, 2];
const OID_COMMON_NAME = [2, 5, 4, 3];
const OID_KEY_USAGE = [2, 5, 29, 15];
const OID_BASIC_CONSTRAINTS = [2, 5, 29, 19];
const OID_SAN = [2, 5, 29, 17];
const OID_EKU = [2, 5, 29, 37];
const OID_SERVER_AUTH = [1, 3, 6, 1, 5, 5, 7, 3, 1];

function derToPem(der: Uint8Array, label: string): string {
  const body = Buffer.from(der).toString('base64').replace(/(.{64})/g, '$1\n').trim();
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----`;
}

function encodeLength(length: number): Uint8Array {
  if (length < 0x80) {
    return Uint8Array.of(length);
  }
  const bytes: number[] = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function encodeTag(tag: number, content: Uint8Array): Uint8Array {
  const length = encodeLength(content.byteLength);
  const out = new Uint8Array(1 + length.byteLength + content.byteLength);
  out[0] = tag;
  out.set(length, 1);
  out.set(content, 1 + length.byteLength);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function encodeSequence(...parts: Uint8Array[]): Uint8Array {
  return encodeTag(0x30, concatBytes(...parts));
}

function encodeInteger(value: Uint8Array | number): Uint8Array {
  const bytes = typeof value === 'number' ? Uint8Array.of(value) : value;
  const padded = bytes[0] & 0x80 ? concatBytes(Uint8Array.of(0), bytes) : bytes;
  return encodeTag(0x02, padded);
}

function encodeOid(oid: number[]): Uint8Array {
  const body: number[] = [oid[0] * 40 + oid[1]];
  for (const part of oid.slice(2)) {
    if (part < 0x80) {
      body.push(part);
      continue;
    }
    const stack: number[] = [];
    let n = part;
    stack.push(n & 0x7f);
    n >>= 7;
    while (n > 0) {
      stack.push(0x80 | (n & 0x7f));
      n >>= 7;
    }
    for (let i = stack.length - 1; i >= 0; i--) {
      body.push(stack[i]!);
    }
  }
  return encodeTag(0x06, Uint8Array.from(body));
}

function encodeUtf8String(value: string): Uint8Array {
  return encodeTag(0x0c, new TextEncoder().encode(value));
}

function encodeUtcTime(date: Date): Uint8Array {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return encodeTag(0x17, new TextEncoder().encode(`${yy}${mm}${dd}${hh}${mi}${ss}Z`));
}

function encodeBitString(bytes: Uint8Array, unusedBits = 0): Uint8Array {
  return encodeTag(0x03, concatBytes(Uint8Array.of(unusedBits), bytes));
}

function encodeOctetString(bytes: Uint8Array): Uint8Array {
  return encodeTag(0x04, bytes);
}

function encodeBool(value: boolean): Uint8Array {
  return encodeTag(0x01, Uint8Array.of(value ? 0xff : 0x00));
}

function encodeName(commonName: string): Uint8Array {
  const rdn = encodeSet(
    encodeSequence(encodeOid(OID_COMMON_NAME), encodeUtf8String(commonName)),
  );
  return encodeSequence(rdn);
}

function encodeSet(...parts: Uint8Array[]): Uint8Array {
  return encodeTag(0x31, concatBytes(...parts));
}

function encodeAlgorithmIdentifier(): Uint8Array {
  return encodeSequence(encodeOid(OID_ECDSA_WITH_SHA256));
}

function encodeExtension(oid: number[], critical: boolean, value: Uint8Array): Uint8Array {
  const parts = [encodeOid(oid)];
  if (critical) {
    parts.push(encodeBool(true));
  }
  parts.push(encodeOctetString(value));
  return encodeSequence(...parts);
}

function encodeIpv4(ip: string): Uint8Array {
  return Uint8Array.from(ip.split('.').map((octet) => Number(octet)));
}

function p1363ToDer(signature: Uint8Array): Uint8Array {
  const half = signature.byteLength / 2;
  const r = signature.subarray(0, half);
  const s = signature.subarray(half);
  const strip = (part: Uint8Array) => {
    let i = 0;
    while (i < part.byteLength - 1 && part[i] === 0) {
      i++;
    }
    return part.subarray(i);
  };
  return encodeSequence(encodeInteger(strip(r)), encodeInteger(strip(s)));
}

export type WebTransportCertificateMaterial = {
  cert: string;
  privKey: string;
  serverCertificateHashes: ServerCertificateHash[];
};

/**
 * Generate an ECDSA P-256 self-signed certificate valid for 7 days.
 * Chrome rejects `serverCertificateHashes` unless the cert is ≤ 14 days and P-256.
 *
 * @gotcha Nothing rotates the certificate: a server that outlives its 7-day validity is rejected by browsers.
 */
export async function createEphemeralWebTransportCertificate(): Promise<WebTransportCertificateMaterial> {
  const crypto = webcrypto as unknown as Crypto;
  const keys = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  ) as CryptoKeyPair;
  const notBefore = new Date(Date.now() - NOT_BEFORE_SKEW_MS);
  const notAfter = new Date(notBefore.getTime() + VALIDITY_MS);
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys.privateKey));
  const serial = crypto.getRandomValues(new Uint8Array(8));
  serial[0] = (serial[0] ?? 0) & 0x7f;

  const san = encodeSequence(
    encodeTag(0x82, new TextEncoder().encode('localhost')),
    encodeTag(0x87, encodeIpv4('127.0.0.1')),
  );
  const extensions = encodeTag(0xa3, encodeSequence(
    encodeExtension(OID_BASIC_CONSTRAINTS, true, encodeSequence(encodeBool(false))),
    encodeExtension(OID_KEY_USAGE, true, encodeBitString(Uint8Array.of(0x80), 7)),
    encodeExtension(OID_EKU, true, encodeSequence(encodeOid(OID_SERVER_AUTH))),
    encodeExtension(OID_SAN, false, san),
  ));

  const tbs = encodeSequence(
    encodeTag(0xa0, encodeInteger(2)),
    encodeInteger(serial),
    encodeAlgorithmIdentifier(),
    encodeName('localhost'),
    encodeSequence(encodeUtcTime(notBefore), encodeUtcTime(notAfter)),
    encodeName('localhost'),
    spki,
    extensions,
  );

  const ieeeSignature = new Uint8Array(await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    keys.privateKey,
    new Uint8Array(tbs),
  ));
  const der = encodeSequence(
    tbs,
    encodeAlgorithmIdentifier(),
    encodeBitString(p1363ToDer(ieeeSignature)),
  );
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(der)));

  return {
    cert: derToPem(der, 'CERTIFICATE'),
    privKey: derToPem(pkcs8, 'PRIVATE KEY'),
    serverCertificateHashes: [{ algorithm: 'sha-256', value: hash }],
  };
}
