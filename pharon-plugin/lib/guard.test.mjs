import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decide, installs, resolveVersion } from "./guard.mjs";

const names = (cmd) => installs(cmd).map((p) => `${p.ecosystem}:${p.name}${p.spec ? `@${p.spec}` : ""}`);

test("finds the registry packages a command installs or runs", () => {
  assert.deepEqual(names("npm i -D zod@3 @types/node"), ["npm:zod@3", "npm:@types/node"]);
  assert.deepEqual(names("cd web && pnpm add react@^18 --filter app && yarn add lodash"), ["npm:react@^18", "npm:lodash"]);
  assert.deepEqual(names("npx -y create-next-app@latest my-app"), ["npm:create-next-app@latest"]);
  assert.deepEqual(names("bun add hono; bunx cowsay hi"), ["npm:hono", "npm:cowsay"]);
  assert.deepEqual(names("npm install alias@npm:real-pkg@2.0.0"), ["npm:real-pkg@2.0.0"]);
  assert.deepEqual(names("pip install -U 'fastapi[standard]>=0.110' requests==2.32.3"), ["pypi:fastapi@>=0.110", "pypi:requests@==2.32.3"]);
  assert.deepEqual(names("python3 -m pip install --index-url https://x.example/simple httpx"), ["pypi:httpx"]);
  assert.deepEqual(names("uv add pydantic && uvx ruff@0.6.0 check ."), ["pypi:pydantic", "pypi:ruff@==0.6.0"]);
  assert.deepEqual(names("sudo FOO=1 poetry add celery"), ["pypi:celery"]);
  // Lockfile installs, local paths, git and requirement files are not a package name to check.
  for (const cmd of ["npm install", "npm ci", "pip install -r requirements.txt", "pip install -e .", "npm i ./pkg file:../x github:a/b user/repo", "npm run build", "echo npm install x"])
    assert.deepEqual(names(cmd), [], cmd);
});

test("resolves what a spec installs", () => {
  const vs = ["1.0.0", "1.2.0", "2.0.0", "2.1.0-beta.1"];
  assert.equal(resolveVersion(vs, "", { latest: "2.0.0" }), "2.0.0");
  assert.equal(resolveVersion(vs, "^1", {}), "1.2.0");
  assert.equal(resolveVersion(vs, "==1.0.0", {}), "1.0.0");
  assert.equal(resolveVersion(vs, "next", { next: "2.1.0-beta.1" }), "2.1.0-beta.1");
  assert.equal(resolveVersion(vs, ">=1,<2", {}), "1.2.0");
  assert.equal(resolveVersion(vs, "^9", {}), null);
});

const NOW = Date.parse("2026-11-29T12:00:00Z");
const iso = (hoursAgo) => new Date(NOW - hoursAgo * 3600e3).toISOString();
const npmDoc = (versions, created) => ({
  "dist-tags": { latest: versions.at(-1)[0] },
  versions: Object.fromEntries(versions.map(([v]) => [v, {}])),
  time: { created: created ?? versions[0][1], ...Object.fromEntries(versions) },
});
const REGISTRY = {
  "old-lib": npmDoc([["1.0.0", iso(9000)], ["1.1.0", iso(2000)]]),
  "fresh-lib": npmDoc([["3.0.0", iso(9000)], ["3.1.0", iso(5)]]),
  "new-pkg": npmDoc([["0.1.0", iso(72)]]),
  "evil-lib": npmDoc([["1.0.0", iso(9000)], ["1.0.1", iso(9000)]]),
  "fixy": npmDoc([["4.0.0", iso(9000)], ["4.0.1", iso(10)]]),
};
const OSV = {
  "evil-lib": [{ id: "MAL-2026-1", affected: [{ package: { name: "evil-lib" }, versions: ["1.0.1"] }] }],
  "fixy": [{ id: "GHSA-xxxx", affected: [{ package: { name: "fixy" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "4.0.1" }] }] }] }],
};
const urls = { npm: "npm", pypi: "pypi", osv: "osv" };
const fake = async (url, body) => {
  if (url === "osv/v1/query") return { vulns: OSV[body.package.name] ?? [] };
  if (url === "npm/broken-lib") throw new Error("timeout");
  return REGISTRY[url.slice(4)] ?? null;
};
const run = (cmd, extra = {}) => decide(cmd, { fetchJson: fake, urls, now: NOW, cooldownDays: 2, ...extra });

test("stops compromised versions, asks about brand-new ones, lets the rest and security fixes through", async () => {
  assert.deepEqual(await run("npm i old-lib"), { decision: null, reasons: [] });
  assert.equal((await run("npm i evil-lib")).decision, "deny");
  assert.match((await run("npm i evil-lib")).reasons[0], /evil-lib@1\.0\.1 is a known malicious package \(MAL-2026-1/);
  assert.deepEqual(await run("npm i evil-lib@1.0.0"), { decision: null, reasons: [] }, "a clean version of the same package");

  const fresh = await run("npm i fresh-lib");
  assert.equal(fresh.decision, "ask");
  assert.match(fresh.reasons[0], /fresh-lib@3\.1\.0 was published 5 hours ago, inside your 2-day cooldown/);
  assert.deepEqual(await run("npm i fresh-lib@3.0.0"), { decision: null, reasons: [] });
  assert.deepEqual(await run("npm i fresh-lib", { cooldownDays: 0 }), { decision: null, reasons: [] });

  const brandNew = await run("npm i new-pkg");
  assert.equal(brandNew.decision, "ask");
  assert.equal(brandNew.reasons.length, 1, "one question per package");
  assert.match(brandNew.reasons[0], /new-pkg was first published 3 days ago/);

  assert.deepEqual(await run("npm i fixy"), { decision: null, reasons: [] }, "4.0.1 fixes GHSA-xxxx, so no cooldown");

  const notices = [{ id: "old-lib-compromise-2026-11", title: "old-lib hijacked", affects: [{ kind: "package", ecosystem: "npm", name: "old-lib", versions: ["1.1.0"] }] }];
  const noticed = await run("npm i old-lib fresh-lib", { notices });
  assert.equal(noticed.decision, "deny");
  assert.deepEqual(noticed.reasons, ["old-lib@1.1.0 is marked compromised by Pharon notice old-lib-compromise-2026-11: old-lib hijacked."], "a deny shows only the deny reasons");

  // Fail open: an unknown name, a registry that times out.
  assert.deepEqual(await run("npm i not-a-real-pkg broken-lib"), { decision: null, reasons: [] });
});

test("the hook: silent when off or for other commands, a PreToolUse decision when it finds something", async () => {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const send = (code, data) => (res.writeHead(code, { "content-type": "application/json" }), res.end(JSON.stringify(data)));
      if (req.url === "/osv/v1/query") return send(200, { vulns: OSV[JSON.parse(body).package.name] ?? [] });
      if (req.url === "/api/v1/feed/compromised") return send(200, { incidents: [] });
      const doc = req.url.startsWith("/npm/") && REGISTRY[req.url.slice(5)];
      return doc ? send(200, doc) : send(404, { error: "not found" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const home = mkdtempSync(path.join(tmpdir(), "pharon-guard-"));
  const env = { ...process.env, PHARON_HOME: home, PHARON_API_URL: `${base}/api`, PHARON_NPM_REGISTRY: `${base}/npm`, PHARON_OSV_URL: `${base}/osv` };
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), "../bin/pharon");
  const hook = (command) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [bin, "guard", "--hook=pre-tool"], { env });
      let out = "";
      p.stdout.on("data", (c) => (out += c));
      p.on("close", () => resolve(out.trim()));
      p.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } }));
    });
  try {
    assert.equal(await hook("npm i evil-lib"), "", "off until the user turns it on");
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ guard: { on: true, cooldown_days: 2 } }));
    assert.equal(await hook("ls -la"), "");
    assert.equal(await hook("npm i old-lib"), "");
    const out = JSON.parse(await hook("npm i evil-lib"));
    assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /^Pharon install guard: evil-lib@1\.0\.1 is a known malicious package/);
  } finally {
    server.close();
  }
});
