// Decoys (spec §20): the crypto every decoy check shares with this CLI. The customer's app re-implements exactly this
// (the /pharon:decoys skill writes it in their stack), so it stays small and is pinned by the test vector below.
//
// Project key: 32 random bytes, base64url. It never leaves the customer (secret store + ~/.pharon); Pharon only ever
// sees keyed hashes and sealed entries, so a Pharon breach reveals no decoy.
//   sub(label)       = HMAC-SHA256(projectKey, label)                       (raw 32 bytes)
//   keyId            = base64url(sub("id"))[0..16]                           (which key, without revealing it)
//   matchHash(value) = base64url(HMAC-SHA256(sub("match"), value))          (a decoy key, as the app compares it)
//   testMarker       = base64url(sub("test"))[0..32]                         (User-Agent of the owner's own test requests)
//   sealed           = base64url(iv[12] || AES-256-GCM(sub("seal"), iv, json, aad = decoy id) || tag[16])
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";

const b64 = (buf) => Buffer.from(buf).toString("base64url");

function raw(projectKey) {
  const k = Buffer.from(String(projectKey ?? ""), "base64url");
  if (k.length !== 32) throw new Error("The project key must be 32 bytes, base64url-encoded.");
  return k;
}
const sub = (projectKey, label) => createHmac("sha256", raw(projectKey)).update(label).digest();

export const newProjectKey = () => b64(randomBytes(32));
export const newDecoyId = () => randomBytes(8).toString("hex");
export const keyId = (projectKey) => b64(sub(projectKey, "id")).slice(0, 16);
export const matchHash = (projectKey, value) => b64(createHmac("sha256", sub(projectKey, "match")).update(value).digest());
export const testMarker = (projectKey) => b64(sub(projectKey, "test")).slice(0, 32);

/** Encrypt and authenticate one decoy entry. The id is bound in, so entries can't be swapped between decoys. */
export function seal(projectKey, id, payload, iv = randomBytes(12)) {
  const c = createCipheriv("aes-256-gcm", sub(projectKey, "seal"), iv).setAAD(Buffer.from(id));
  const ct = Buffer.concat([c.update(JSON.stringify(payload), "utf8"), c.final()]);
  return b64(Buffer.concat([iv, ct, c.getAuthTag()]));
}

/** The entry, or null when it was tampered with, belongs to another decoy or another key. */
export function open(projectKey, id, sealed) {
  try {
    const buf = Buffer.from(sealed, "base64url");
    const d = createDecipheriv("aes-256-gcm", sub(projectKey, "seal"), buf.subarray(0, 12)).setAAD(Buffer.from(id));
    d.setAuthTag(buf.subarray(buf.length - 16));
    return JSON.parse(Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]).toString("utf8"));
  } catch {
    return null;
  }
}

const tokenHash = (t) => createHash("sha256").update(`decoy-fp:${t}`).digest("hex").slice(0, 16);
const uniq = (xs) => [...new Set(xs)];

/**
 * What Pharon needs to keep decoys unique across projects (spec §20.5), without the decoy itself: hashed words of
 * the path and of the body. The server peppers them again before storing.
 */
export function fingerprints(pathname, body = "") {
  return {
    path: uniq(String(pathname).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)).slice(0, 40).map(tokenHash),
    body: uniq(String(body).toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).slice(0, 300).map(tokenHash),
  };
}

// Fixed values for the generated tests in customers' apps: their implementation must reproduce these exactly.
export const VECTOR = {
  projectKey: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
  id: "0123456789abcdef",
  value: "acme_live_4fX9qTz2",
  keyId: "ityJ-UGVgwNDeovJ",
  matchHash: "OvqUSseqsbqU4NgiPycDZYyYu5G0U5S7ISuOXf_Q29o",
  testMarker: "TnuSLuUfWqDmWBTY10d9rU6X3Im5k2kP",
  sealed: "AAAAAAAAAAAAAAAA9PfFSSh8Ha9Vp3qJZt-0oj1o1fvLvxwENWLFnl-5ASaEufF5DWoiBGz0gdbVh_6JayX8T7h_i4RLWtfiIXi3ht0Huk7rblQagXG-MZF1t83W",
  payload: { k: "path", m: "GET", p: "/x", s: 200, t: "text/plain", b: "hi" },
};
