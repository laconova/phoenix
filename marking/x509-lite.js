'use strict';
// Minimal hand-built X.509 (DER) for the per-install C2PA signer: an EC P-256 CA + leaf, node:crypto only.
// No user identity anywhere in the certificates. The CA key is used once to issue the leaf and is not returned.

const crypto = require('crypto');

const len = (n) => {
  if (n < 0x80) return Buffer.from([n]);
  const b = []; let v = n;
  while (v > 0) { b.unshift(v & 0xff); v = Math.floor(v / 256); }
  return Buffer.from([0x80 | b.length].concat(b));
};
const tlv = (tag, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), len(body.length), body]); };
const seq = (...p) => tlv(0x30, ...p);
const set = (...p) => tlv(0x31, ...p);
const octets = (b) => tlv(0x04, b);
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));

function oid(str) {
  const a = str.split('.').map(Number);
  const out = [a[0] * 40 + a[1]];
  for (const n of a.slice(2)) {
    const t = [n & 0x7f]; let v = Math.floor(n / 128);
    while (v > 0) { t.unshift(0x80 | (v & 0x7f)); v = Math.floor(v / 128); }
    out.push(...t);
  }
  return tlv(0x06, Buffer.from(out));
}

const OID = {
  cn: '2.5.4.3', org: '2.5.4.10', ecdsaSha256: '1.2.840.10045.4.3.2',
  basicConstraints: '2.5.29.19', keyUsage: '2.5.29.15', eku: '2.5.29.37', ski: '2.5.29.14', aki: '2.5.29.35',
  emailProtection: '1.3.6.1.5.5.7.3.4',
};

// CN + O=Phoenix as PrintableString (c2patool 0.27 reports claimSignature.mismatch for a subject without O=)
const name = (cn) => seq(
  set(seq(oid(OID.cn), tlv(0x13, Buffer.from(cn, 'ascii')))),
  set(seq(oid(OID.org), tlv(0x13, Buffer.from('Phoenix', 'ascii'))))
);
const algId = () => seq(oid(OID.ecdsaSha256));

function time(d) {
  const p = (n, w) => String(n).padStart(w || 2, '0');
  const y = d.getUTCFullYear();
  const rest = p(d.getUTCMonth() + 1) + p(d.getUTCDate()) + p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds()) + 'Z';
  if (y < 2050) return tlv(0x17, Buffer.from(p(y % 100) + rest, 'ascii'));
  return tlv(0x18, Buffer.from(p(y, 4) + rest, 'ascii'));
}

function ext(oidStr, critical, value) {
  return seq(oid(oidStr), ...(critical ? [bool(true)] : []), octets(value));
}

// SHA-1 of the public key BIT STRING contents (RFC 5280 method 1). For P-256 SPKI the point is the last 65 bytes.
const skiOf = (spki) => crypto.createHash('sha1').update(spki.subarray(spki.length - 65)).digest();

function tbs({ serial, issuerCn, subjectCn, notBefore, notAfter, spki, extensions }) {
  return seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, serial),
    algId(),
    name(issuerCn),
    seq(time(notBefore), time(notAfter)),
    name(subjectCn),
    spki,
    tlv(0xa3, seq(...extensions))
  );
}

function certificate(tbsDer, signerKey) {
  const sig = crypto.sign('sha256', tbsDer, { key: signerKey, dsaEncoding: 'der' });
  return seq(tbsDer, algId(), tlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
}

const pem = (der, label) => '-----BEGIN ' + label + '-----\n' + der.toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END ' + label + '-----\n';

function serial() {
  const b = crypto.randomBytes(16);
  b[0] = (b[0] & 0x3f) | 0x40; // positive, non-zero leading byte -> minimal encoding
  return b;
}

// -> { certPem, caPem, keyPem } ; keyPem = leaf private key, PKCS#8
function generateSignerChain() {
  const notBefore = new Date(Date.now() - 5 * 60 * 1000);
  const notAfter = new Date(Date.now() + 3650 * 864e5);
  const ec = () => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ca = ec(), leaf = ec();
  const caSpki = ca.publicKey.export({ type: 'spki', format: 'der' });
  const leafSpki = leaf.publicKey.export({ type: 'spki', format: 'der' });
  const caSki = skiOf(caSpki), leafSki = skiOf(leafSpki);
  const CA_CN = 'Phoenix local signer CA', LEAF_CN = 'Phoenix local signer';

  const caTbs = tbs({
    serial: serial(), issuerCn: CA_CN, subjectCn: CA_CN, notBefore, notAfter, spki: caSpki,
    extensions: [
      ext(OID.basicConstraints, true, seq(bool(true))),
      ext(OID.keyUsage, true, tlv(0x03, Buffer.from([0x01, 0x06]))), // keyCertSign, cRLSign
      ext(OID.ski, false, octets(caSki)),
    ],
  });
  const leafTbs = tbs({
    serial: serial(), issuerCn: CA_CN, subjectCn: LEAF_CN, notBefore, notAfter, spki: leafSpki,
    extensions: [
      ext(OID.basicConstraints, true, seq()),
      ext(OID.keyUsage, true, tlv(0x03, Buffer.from([0x07, 0x80]))), // digitalSignature
      ext(OID.eku, true, seq(oid(OID.emailProtection))),
      ext(OID.ski, false, octets(leafSki)),
      ext(OID.aki, false, seq(tlv(0x80, caSki))),
    ],
  });
  return {
    certPem: pem(certificate(leafTbs, ca.privateKey), 'CERTIFICATE'),
    caPem: pem(certificate(caTbs, ca.privateKey), 'CERTIFICATE'),
    keyPem: leaf.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

module.exports = { generateSignerChain };
