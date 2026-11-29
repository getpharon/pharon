// Install guard (spec §4.3): checks the npm and PyPI packages an AI agent is about to install or run, before the
// Bash command runs. Asks the public registry and OSV.dev; nothing about the packages goes to Pharon.
import { affected, cmpVersion, normName, satisfies } from "./match.mjs";

const DAY = 864e5;
export const NEW_PACKAGE_DAYS = 30;
export const DEFAULT_COOLDOWN_DAYS = 2;
const MAX_PACKAGES = 10; // a hook has seconds, not minutes
const TIMEOUT_MS = 5000;

// ---- which packages a command installs or runs ----

const WRAPPERS = new Set(["sudo", "env", "time", "nohup", "command", "exec"]);
// Flags whose value is the next word, so it isn't read as a package.
const VALUE_FLAGS = new Set([
  "--registry", "--tag", "-w", "--workspace", "--prefix", "--cache", "--userconfig", "-C", "--dir", "--filter", "--cwd",
  "-r", "--requirement", "-c", "--constraint", "-i", "--index-url", "--extra-index-url", "-f", "--find-links", "-t", "--target",
  "--python", "-p", "--group", "-G", "--source", "--root", "--platform", "--python-version", "--implementation", "--abi", "-e", "--editable",
  "--with", "--index", "--extra", "--optional", "--python-platform",
]);
const NPM_INSTALL = new Set(["install", "i", "in", "ins", "inst", "insta", "instal", "isnt", "isnta", "isntal", "isntall", "add", "a"]);

const words = (s) => [...s.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
const base = (w) => w.split("/").pop();

/** Positional arguments after `from`, skipping flags and the values of flags that take one. */
function positional(ws, from = 0) {
  const out = [];
  for (let i = from; i < ws.length; i++) {
    const w = ws[i];
    if (w === "--") continue;
    if (w.startsWith("-")) {
      if (VALUE_FLAGS.has(w)) i++;
      continue;
    }
    out.push(w);
  }
  return out;
}

/** `name@spec` for npm, scoped names included. Local paths, git and URLs are not registry packages. */
export function npmSpec(w) {
  if (/^[./~]|^(file|link|workspace|git|git\+[a-z]+|github|gitlab|bitbucket|http|https):|:\/\/|\.tgz$/i.test(w)) return null;
  const at = w.indexOf("@", w.startsWith("@") ? 1 : 0);
  const name = at === -1 ? w : w.slice(0, at);
  const spec = at === -1 ? "" : w.slice(at + 1);
  if (!/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(name)) return null; // "user/repo" is a GitHub shorthand
  if (spec.startsWith("npm:")) return npmSpec(spec.slice(4)); // alias: what gets installed is the target
  return { ecosystem: "npm", name, spec };
}

/** `name[extras]==1.2` for PyPI. Paths, URLs, wheels and `name @ url` are not checked. */
export function pypiSpec(w, atMeansExact = false) {
  if (/[/\\]|:\/\/|^\.|\.(whl|zip|tar\.gz)$/i.test(w)) return null;
  const s = atMeansExact ? w.replace("@", "==") : w; // uvx and pipx run take `ruff@0.5`
  const m = s.split(";")[0].match(/^([A-Za-z0-9][\w.-]*)(\[[^\]]*\])?\s*(.*)$/);
  if (!m || m[3].startsWith("@")) return null;
  return { ecosystem: "pypi", name: m[1], spec: m[3].trim() };
}

/** The registry packages one shell command would install or run, e.g. `npm i -D zod@3` -> zod. */
export function installs(command) {
  const out = [];
  for (const segment of String(command).split(/&&|\|\||[;|\n]/)) {
    let ws = words(segment.trim());
    while (ws.length && (/^\w+=/.test(ws[0]) || WRAPPERS.has(ws[0]))) ws = ws.slice(1);
    if (!ws.length) continue;
    let [tool, sub] = [base(ws[0]), ws[1]];
    if (/^python[\d.]*$/.test(tool) && sub === "-m" && /^pip\d?$/.test(ws[2] ?? "")) [ws, tool, sub] = [ws.slice(2), "pip", ws[3]];
    const npm = (from) => out.push(...positional(ws, from).map(npmSpec).filter(Boolean));
    const pypi = (from, exact) => out.push(...positional(ws, from).map((w) => pypiSpec(w, exact)).filter(Boolean));
    const first = (from, parse) => {
      const p = positional(ws, from)[0];
      const r = p && parse(p);
      if (r) out.push(r);
    };
    if (tool === "npm" && NPM_INSTALL.has(sub)) npm(2);
    else if ((tool === "pnpm" || tool === "bun") && NPM_INSTALL.has(sub)) npm(2);
    else if (tool === "yarn" && sub === "add") npm(2);
    else if (tool === "yarn" && sub === "global" && ws[2] === "add") npm(3);
    else if (tool === "npx" || tool === "bunx") first(1, npmSpec);
    else if ((tool === "pnpm" || tool === "yarn") && sub === "dlx") first(2, npmSpec);
    else if (tool === "bun" && sub === "x") first(2, npmSpec);
    else if (/^pip\d?$/.test(tool) && sub === "install") pypi(2);
    else if (tool === "uv" && sub === "pip" && ws[2] === "install") pypi(3);
    else if (tool === "uv" && sub === "add") pypi(2);
    else if (tool === "uv" && sub === "tool" && ws[2] === "install") pypi(3);
    else if (tool === "uv" && sub === "tool" && ws[2] === "run") first(3, (w) => pypiSpec(w, true));
    else if (tool === "uvx") first(1, (w) => pypiSpec(w, true));
    else if ((tool === "poetry" || tool === "pdm") && sub === "add") pypi(2);
    else if (tool === "pipx" && sub === "install") pypi(2);
    else if (tool === "pipx" && sub === "run") first(2, (w) => pypiSpec(w, true));
  }
  const seen = new Set();
  return out.filter((p) => !seen.has(`${p.ecosystem}:${p.name}`) && seen.add(`${p.ecosystem}:${p.name}`));
}

// ---- what the registry says ----

const isPre = (v) => /\d[-.]?(a|alpha|b|beta|rc|c|dev|pre|canary|next|nightly)/i.test(String(v).replace(/^v/, ""));

/** The version a spec would install: a dist-tag, an exact version, or the highest match, ignoring pre-releases. */
export function resolveVersion(versions, spec, tags = {}) {
  if (!spec || spec === "*") spec = tags.latest ?? "";
  if (tags[spec]) return tags[spec];
  const exact = spec.replace(/^(==|===|=|v)/, "");
  if (versions.includes(exact)) return exact;
  if (!spec) return versions.filter((v) => !isPre(v)).sort(cmpVersion).at(-1) ?? null;
  const ok = versions.filter((v) => (!isPre(v) || isPre(spec)) && satisfies(spec, v));
  return ok.sort(cmpVersion).at(-1) ?? null;
}

/** { version, published, created } from npm or PyPI, `{ missing: true }` when the name isn't registered. */
export async function registryInfo(pkg, fetchJson, urls) {
  if (pkg.ecosystem === "npm") {
    const doc = await fetchJson(`${urls.npm}/${pkg.name.replace("/", "%2F")}`);
    if (!doc) return { missing: true };
    const version = resolveVersion(Object.keys(doc.versions ?? {}), pkg.spec, doc["dist-tags"]);
    return { version, published: doc.time?.[version], created: doc.time?.created };
  }
  const doc = await fetchJson(`${urls.pypi}/pypi/${encodeURIComponent(pkg.name)}/json`);
  if (!doc) return { missing: true };
  const releases = Object.entries(doc.releases ?? {}).filter(([, files]) => files.length && !files.every((f) => f.yanked));
  const first = (files) => files.map((f) => f.upload_time_iso_8601 ?? f.upload_time).sort()[0];
  const version = resolveVersion(releases.map(([v]) => v), pkg.spec, { latest: doc.info?.version });
  return {
    version,
    published: first(doc.releases?.[version] ?? []),
    created: releases.map(([, files]) => first(files)).sort()[0],
  };
}

// ---- what OSV.dev says ----

/** OSV `affected` entry -> Pharon's { versions, ranges } so match.mjs's `affected` can read it. */
export function osvAffects(a) {
  const ranges = [];
  for (const r of a.ranges ?? []) {
    if (r.type === "GIT") continue;
    let cur = null;
    for (const e of r.events ?? []) {
      if (e.introduced !== undefined) ranges.push((cur = { introduced: e.introduced === "0" ? undefined : e.introduced }));
      else if (cur && e.fixed) cur.fixed = e.fixed;
      else if (cur && e.last_affected) cur.last_affected = e.last_affected;
    }
  }
  return { versions: a.versions ?? [], ranges };
}

async function osvVulns(pkg, fetchJson, urls) {
  const r = await fetchJson(`${urls.osv}/v1/query`, { package: { name: pkg.name, ecosystem: pkg.ecosystem === "npm" ? "npm" : "PyPI" } });
  return r?.vulns ?? [];
}

const sameName = (pkg, name) => normName(pkg.ecosystem, name) === normName(pkg.ecosystem, pkg.name);

// ---- the decision ----

const ago = (ms) => (ms < DAY ? `${Math.max(1, Math.round(ms / 3600e3))} hours` : `${Math.round(ms / DAY)} days`);

/** Findings for one package: [{ level: "deny" | "ask", text }]. Anything that fails to load finds nothing (fail open). */
export async function checkPackage(pkg, { fetchJson, urls, notices = [], cooldownDays = DEFAULT_COOLDOWN_DAYS, now = Date.now() }) {
  const [reg, vulns] = await Promise.all([registryInfo(pkg, fetchJson, urls).catch(() => null), osvVulns(pkg, fetchJson, urls).catch(() => [])]);
  if (reg?.missing) return []; // the install fails on its own
  const v = reg?.version ?? null;
  const label = v ? `${pkg.name}@${v}` : pkg.name;
  // Unknown version: only an advisory that covers every version is certain.
  const hits = (a) => (v ? affected(v, a) : !a.versions?.length && !a.ranges?.length);
  const found = [];

  for (const n of notices)
    if ((n.affects ?? []).some((a) => a.kind === "package" && a.ecosystem === pkg.ecosystem && sameName(pkg, a.name) && hits(a)))
      found.push({ level: "deny", text: `${label} is marked compromised by Pharon notice ${n.id}: ${n.title}.` });
  for (const x of vulns)
    if (x.id?.startsWith("MAL-") && (x.affected ?? []).some((a) => sameName(pkg, a.package?.name ?? "") && hits(osvAffects(a))))
      found.push({ level: "deny", text: `${label} is a known malicious package (${x.id} on OSV.dev).` });
  if (found.length) return found;

  const created = Date.parse(reg?.created ?? "");
  if (now - created < NEW_PACKAGE_DAYS * DAY)
    found.push({ level: "ask", text: `${pkg.name} was first published ${ago(now - created)} ago. AI tools sometimes invent package names that attackers then register: check it's the package you meant.` });
  const published = Date.parse(reg?.published ?? "");
  // A release that fixes a known vulnerability skips the cooldown: holding it back would hold back the fix.
  const fixes = v && vulns.some((x) => !x.id?.startsWith("MAL-") && (x.affected ?? []).some((a) => (a.ranges ?? []).some((r) => (r.events ?? []).some((e) => e.fixed === v))));
  if (now - published < cooldownDays * DAY && !fixes && !found.length)
    found.push({ level: "ask", text: `${label} was published ${ago(now - published)} ago, inside your ${cooldownDays}-day cooldown. Compromised releases are usually caught within a day or two: an older version is safer unless you need this one.` });
  return found;
}

/** { decision: "deny" | "ask" | null, reasons } for a whole command. */
export async function decide(command, opts) {
  const pkgs = installs(command).slice(0, MAX_PACKAGES);
  if (!pkgs.length) return { decision: null, reasons: [] };
  const found = (await Promise.all(pkgs.map((p) => checkPackage(p, opts).catch(() => [])))).flat();
  const decision = found.some((f) => f.level === "deny") ? "deny" : found.length ? "ask" : null;
  return { decision, reasons: found.filter((f) => decision !== "deny" || f.level === "deny").map((f) => f.text) };
}

/** fetch() as the guard needs it: JSON, null on 404, a timeout, an error on anything else. */
export async function fetchJson(url, body) {
  const r = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: { accept: "application/json", ...(body && { "content-type": "application/json" }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.json();
}

export const registryUrls = () => ({
  npm: (process.env.PHARON_NPM_REGISTRY ?? "https://registry.npmjs.org").replace(/\/+$/, ""),
  pypi: (process.env.PHARON_PYPI_URL ?? "https://pypi.org").replace(/\/+$/, ""),
  osv: (process.env.PHARON_OSV_URL ?? "https://api.osv.dev").replace(/\/+$/, ""),
});
