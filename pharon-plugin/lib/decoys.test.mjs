import { test } from "node:test";
import assert from "node:assert/strict";
import { fingerprints, keyId, matchHash, newDecoyId, newProjectKey, open, seal, testMarker, VECTOR } from "./decoys.mjs";

test("the published vector holds (customers' generated tests use it)", () => {
  const K = VECTOR.projectKey;
  assert.equal(keyId(K), VECTOR.keyId);
  assert.equal(matchHash(K, VECTOR.value), VECTOR.matchHash);
  assert.equal(testMarker(K), VECTOR.testMarker);
  assert.deepEqual(open(K, VECTOR.id, VECTOR.sealed), VECTOR.payload);
  assert.equal(seal(K, VECTOR.id, VECTOR.payload, Buffer.alloc(12)), VECTOR.sealed);
});

test("sealed entries only open with the same key and decoy id", () => {
  const K = newProjectKey();
  const id = newDecoyId();
  const s = seal(K, id, { k: "key", h: matchHash(K, "secret") });
  assert.deepEqual(open(K, id, s), { k: "key", h: matchHash(K, "secret") });
  assert.equal(open(newProjectKey(), id, s), null, "another project's key");
  assert.equal(open(K, newDecoyId(), s), null, "moved to another decoy");
  const tampered = Buffer.from(s, "base64url");
  tampered[14] ^= 1;
  assert.equal(open(K, id, tampered.toString("base64url")), null, "tampered");
  assert.equal(open(K, id, "garbage"), null);
  assert.notEqual(seal(K, id, { a: 1 }), seal(K, id, { a: 1 }), "fresh iv each time");
});

test("keys are checked", () => {
  assert.throws(() => keyId("short"), /32 bytes/);
  assert.equal(Buffer.from(newProjectKey(), "base64url").length, 32);
  assert.match(newDecoyId(), /^[0-9a-f]{16}$/);
  assert.notEqual(matchHash(newProjectKey(), "x"), matchHash(newProjectKey(), "x"), "keyed per project");
});

test("fingerprints hash words, not the decoy", () => {
  const a = fingerprints("/api/internal/invoice-exports", "DATABASE_URL=postgres://x\nSTRIPE_KEY=sk");
  const b = fingerprints("/API/Internal/Invoice_Exports");
  assert.deepEqual(a.path, b.path);
  assert.equal(a.path.length, 4);
  assert.ok(a.path.every((h) => /^[0-9a-f]{16}$/.test(h)));
  assert.ok(!JSON.stringify(a).includes("invoice"));
  assert.equal(a.body.length, new Set(a.body).size);
  assert.deepEqual(fingerprints("/", "").path, []);
});
