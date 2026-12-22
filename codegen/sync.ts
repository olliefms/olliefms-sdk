// Pins the SDK to a server version: fetches that version's openapi.json from
// GitHub into spec/, records it in spec/server.json, and regenerates.
//
//   npm run sync               # the server's main branch
//   npm run sync -- v3.0.0-alpha.2
//   npm run sync -- <commit sha>
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { ROOT, SPEC_PATH } from "./spec.js";

const REPO = "olliefms/olliefms-server";
const ref = process.argv[2] ?? "main";

async function get(url: string): Promise<Response> {
  const res = await fetch(url, { headers: { "user-agent": "olliefms-sdk-sync" } });
  if (!res.ok) throw new Error(`${url}: ${res.status} ${await res.text()}`);
  return res;
}

// A branch or tag resolves through git; a full commit sha is used as given.
function resolve(ref: string): string {
  if (/^[0-9a-f]{40}$/.test(ref)) return ref;
  const out = execFileSync("git", ["ls-remote", `https://github.com/${REPO}.git`, ref, `${ref}^{}`], {
    encoding: "utf8",
  });
  const lines = out.trim().split("\n").filter(Boolean);
  // An annotated tag lists the tag object and, with ^{}, the commit it points at.
  const line = lines.find((l) => l.endsWith("^{}")) ?? lines[0];
  if (!line) throw new Error(`${REPO} has no branch or tag ${ref}`);
  return line.split("\t")[0] as string;
}

const commit = { sha: resolve(ref) };
const spec = await (await get(`https://raw.githubusercontent.com/${REPO}/${commit.sha}/openapi.json`)).text();
const parsed = JSON.parse(spec) as { info: { version: string } };

writeFileSync(SPEC_PATH, spec.endsWith("\n") ? spec : `${spec}\n`);
const pinPath = `${ROOT}spec/server.json`;
const before = readFileSync(pinPath, "utf8");
const pin = { repository: REPO, ref, commit: commit.sha, apiVersion: parsed.info.version };
writeFileSync(pinPath, `${JSON.stringify(pin, null, 2)}\n`);
console.log(`Pinned ${REPO}@${ref} (${commit.sha.slice(0, 7)}, API ${parsed.info.version}).`);
if (before.includes(commit.sha)) console.log("Same commit as before.");

execFileSync("npm", ["run", "generate"], { cwd: ROOT, stdio: "inherit" });
