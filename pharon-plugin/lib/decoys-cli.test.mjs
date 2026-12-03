import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fingerprints, keyId, matchHash, open, testMarker } from "./decoys.mjs";

const CLI = fileURLToPath(new URL("../bin/pharon", import.meta.url));

test("pharon decoys: init, add, list, test, remove against a fake API", async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "pharon-decoys-"));
  const repo = path.join(tmp, "repo");
  const home = path.join(tmp, "home");
  mkdirSync(repo);
  const git = (...a) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/acme/shop.git");
  git("-c", "user.email=t@pharon.test", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  mkdirSync(path.join(home, "projects"), { recursive: true });
  writeFileSync(path.join(home, "projects", "github.com_acme_shop.json"), JSON.stringify({ repo_id: "github.com/acme/shop", project_id: "p1", name: "shop" }));

  const seen = [];
  let testedAt = null;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const json = body ? JSON.parse(body) : null;
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, json });
    const send = (status, data) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    const base = `http://127.0.0.1:${server.address().port}`;
    if (req.url === "/v1/decoys/token") return send(200, { token: seen.filter((r) => r.url === "/v1/decoys/token").length === 1 ? "T".repeat(43) : null, list_url: `${base}/v1/decoys/list`, hits_url: `${base}/v1/decoys/hits` });
    if (req.method === "POST" && req.url === "/v1/decoys") return json.label === "too close" ? send(409, { error: "Too close to a decoy in another project (the same words in the path)." }) : send(201, { id: json.id });
    if (req.method === "GET" && req.url === "/v1/decoys?project=p1") return send(200, { key_id: "k", check: { last_fetched_at: null }, decoys: [{ id: "0123456789abcdef", kind: "key", label: "CI secrets", hits: 0, last_test_at: testedAt }] });
    if (req.method === "DELETE" && req.url === "/v1/decoys/0123456789abcdef?project=p1") return send(200, { ok: true });
    send(404, { error: "not found" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const env = { ...process.env, PHARON_HOME: home, PHARON_API_URL: `http://127.0.0.1:${server.address().port}`, PHARON_TOKEN: "test-access", PHARON_KEYCHAIN: "0", CLAUDE_PROJECT_DIR: repo };
  delete env.PHARON_DECOY_KEY;
  const run = (args, input = "") =>
    new Promise((resolve) => {
      const p = spawn(CLI, args, { cwd: repo, env });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      p.on("close", (code) => resolve({ code, out, err }));
      p.stdin.end(input);
    });

  try {
    const names = ["--env-names", "LEDGER_SIGNING_SALT,LEDGER_SYNC_TOKEN,LEDGER_SYNC_URL"];
    let r = await run(["decoys", "init", "--write-env", ".env.local", ...names]);
    assert.equal(r.code, 1);
    assert.match(r.err, /isn't ignored by git/, "refuses a file git would commit");
    assert.equal(seen.length, 0, "nothing sent before the env file is safe");

    writeFileSync(path.join(repo, ".gitignore"), ".env.local\n");
    r = await run(["decoys", "init", "--write-env", ".env.local", "--env-names", "PHARON_KEY,B_TOKEN,C_URL"]);
    assert.match(r.err, /neutral names/);

    r = await run(["decoys", "init", "--write-env", ".env.local", ...names]);
    assert.equal(r.code, 0, r.err);
    const key = JSON.parse(readFileSync(path.join(home, "decoys", "p1.json"), "utf8")).key;
    const envFile = () => readFileSync(path.join(repo, ".env.local"), "utf8");
    assert.match(envFile(), new RegExp(`^LEDGER_SIGNING_SALT=${key}$`, "m"));
    assert.match(envFile(), /^LEDGER_SYNC_TOKEN=T{43}$/m);
    assert.match(envFile(), /^LEDGER_SYNC_URL=http:\/\/127\.0\.0\.1:\d+\/v1\/decoys$/m);
    assert.equal(seen[0].json.key_id, keyId(key), "only the key id goes to the server");
    assert.ok(!JSON.stringify(seen).includes(key), "the project key never leaves the machine");

    r = await run(["decoys", "init", "--write-env", ".env.local", ...names]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /existing LEDGER_SYNC_TOKEN keeps working/);
    assert.equal(envFile().match(/LEDGER_SIGNING_SALT=/g).length, 1, "values replaced, not duplicated");
    assert.match(envFile(), /^LEDGER_SYNC_TOKEN=T{43}$/m, "the old token stays when none is issued");

    r = await run(["decoys", "add", "key", "--label", "CI secrets", "--neighbor", "STRIPE_SECRET_KEY", "--neighbor", "DATABASE_URL"], "shop_live_9fQ2xLmA\n");
    assert.equal(r.code, 0, r.err);
    let sent = seen.at(-1).json;
    assert.equal(sent.kind, "key");
    assert.deepEqual(sent.neighbors, ["STRIPE_SECRET_KEY", "DATABASE_URL"]);
    assert.deepEqual(open(key, sent.id, sent.sealed), { k: "key", h: matchHash(key, "shop_live_9fQ2xLmA") });
    assert.ok(!JSON.stringify(sent).includes("shop_live_9fQ2xLmA"), "the decoy value never leaves the machine");

    const body = "LEDGER_DB=postgres://ledger@10.2.0.7/ledger\n";
    r = await run(["decoys", "add", "path", "--label", "public site", "--path", "/internal/ledger-export.env", "--status", "200"], body);
    assert.equal(r.code, 0, r.err);
    sent = seen.at(-1).json;
    assert.deepEqual(open(key, sent.id, sent.sealed), { k: "path", m: "GET", p: "/internal/ledger-export.env", s: 200, t: "text/plain; charset=utf-8", b: body });
    assert.deepEqual(sent.fp, fingerprints("/internal/ledger-export.env", body));

    writeFileSync(path.join(tmp, "then.json"), '{"status":"queued","next":"/internal/exports?page={{next}}"}');
    r = await run(["decoys", "add", "path", "--label", "bait", "--path", "/internal/exports", "--status", "400", "--type", "application/json", "--ask", "X-Client-Purpose", "--then-status", "202", "--then-body-file", path.join(tmp, "then.json"), "--delay", "3000"], '{"error":"missing x-client-purpose"}');
    assert.equal(r.code, 0, r.err);
    sent = seen.at(-1).json;
    assert.deepEqual(open(key, sent.id, sent.sealed), { k: "path", m: "GET", p: "/internal/exports", s: 400, t: "application/json", b: '{"error":"missing x-client-purpose"}', a: ["x-client-purpose"], r2: { s: 202, t: "application/json", b: '{"status":"queued","next":"/internal/exports?page={{next}}"}' }, w: 3000 });
    r = await run(["decoys", "add", "path", "--label", "x", "--path", "/y", "--then-status", "200"], "z");
    assert.match(r.err, /give --ask too/);
    r = await run(["decoys", "add", "path", "--label", "x", "--path", "/y", "--delay", "99999"], "z");
    assert.match(r.err, /0 to 10000/);

    r = await run(["decoys", "add", "path", "--label", "too close", "--path", "/.env"], "x");
    assert.equal(r.code, 1);
    assert.match(r.err, /Too close to a decoy in another project/);
    r = await run(["decoys", "add", "key", "--label", "short"], "abc");
    assert.match(r.err, /at least 8 characters/);

    r = await run(["decoys", "list"]);
    assert.match(r.out, /0123456789abcdef +key +CI secrets +never used/);
    testedAt = new Date().toISOString();
    r = await run(["decoys", "test", "--wait", "5"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Test hits received: "CI secrets"/);

    r = await run(["decoys", "names"]);
    assert.deepEqual(JSON.parse(r.out), ["LEDGER_SIGNING_SALT", "LEDGER_SYNC_TOKEN", "LEDGER_SYNC_URL"]);
    r = await run(["decoys", "marker"]);
    assert.equal(r.out.trim(), testMarker(key));
    r = await run(["decoys", "remove", "0123456789abcdef"]);
    assert.equal(r.code, 0, r.err);
    assert.ok(seen.every((s) => s.auth === "Bearer test-access"));
  } finally {
    server.close();
  }
});
