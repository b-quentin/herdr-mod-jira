import test from "node:test";
import assert from "node:assert/strict";
import { currentArgs, findArgs, linkArgs, unlinkArgs, reposArgs, parseLinks, sourceLabel, openRepo, execWithFallback, callAdmiral } from "./links.js";

const LINK = { repo: "gitlab.com/acme/api", host: "gitlab.com", path: "acme/api", dir: "/r/api", workspace: "acme/infra", key: "PROJ-1", kind: "ticket", source: "derived" };

test("args: exact admiral command lines", () => {
  assert.deepEqual(findArgs("PROJ-1"), ["link", "find", "PROJ-1", "--all", "--json", "--no-input"]);
  assert.deepEqual(linkArgs("gitlab.com/acme/api", "PROJ-1"), ["repo", "link", "gitlab.com/acme/api", "PROJ-1", "--json", "--no-input"]);
  assert.deepEqual(unlinkArgs("gitlab.com/acme/api", "PROJ-1"), ["repo", "unlink", "gitlab.com/acme/api", "PROJ-1", "--json", "--no-input"]);
  assert.deepEqual(currentArgs(), ["current", "--json", "--no-input"]);
  assert.deepEqual(reposArgs(), ["repo", "list", "--json", "--no-input"]);
});

test("parseLinks: a list of links", () => {
  assert.deepEqual(parseLinks(JSON.stringify([LINK])), { ok: true, data: [LINK] });
  assert.deepEqual(parseLinks("[]"), { ok: true, data: [] });
});
test("parseLinks: the CLI's error is relayed as is", () => {
  const raw = JSON.stringify({ error: { code: "no_current", message: "no current workspace" } });
  assert.deepEqual(parseLinks(raw), { ok: false, error: { code: "no_current", message: "no current workspace" } });
});
test("parseLinks: empty or unreadable output is an error, never a throw", () => {
  assert.equal(parseLinks("").ok, false);
  const r = parseLinks("not json");
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "bad_output");
});

test("sourceLabel", () => {
  assert.equal(sourceLabel("declared"), "déclaré");
  assert.equal(sourceLabel("derived"), "déduit");
  assert.equal(sourceLabel("other"), "other");
});

const deps = (over = {}) => {
  const calls = [];
  return { calls, spaces: () => [], run: (c, a) => calls.push([c, a]), exists: async () => true, ...over };
};

test("openRepo: selects the space already open on the folder", async () => {
  const d = deps({ spaces: () => [{ id: "s1", machine: null, folder: "/r/api/" }, { id: "s2", machine: "other", folder: "/r/api" }] });
  assert.deepEqual(await openRepo(d, LINK), { ok: true });
  assert.deepEqual(d.calls, [["space.select", { id: "s1" }]]);
});
test("openRepo: opens a new space in the folder otherwise", async () => {
  const d = deps();
  assert.deepEqual(await openRepo(d, LINK), { ok: true });
  assert.deepEqual(d.calls, [["space.new", { folder: "/r/api", name: "gitlab.com/acme/api" }]]);
});
test("openRepo: a missing folder is an error and nothing is opened", async () => {
  const d = deps({ exists: async () => false });
  const r = await openRepo(d, LINK);
  assert.equal(r.ok, false);
  assert.match(r.error.message, /\/r\/api/);
  assert.deepEqual(d.calls, []);
});

test("execWithFallback: tries the next binary only when exec rejects", async () => {
  const tried = [];
  const exec = async (bin) => { tried.push(bin); if (bin === "admiral") throw new Error("ENOENT"); return { code: 0, stdout: "[]" }; };
  const run = execWithFallback(exec, ["admiral", "/home/u/go/bin/admiral"]);
  assert.equal((await run("x", [])).code, 0);
  assert.deepEqual(tried, ["admiral", "/home/u/go/bin/admiral"]);
  await run("x", []);
  assert.deepEqual(tried.slice(2), ["/home/u/go/bin/admiral"], "the working binary is remembered");
});

test("callAdmiral: parses the output, and a missing admiral is a clear error", async () => {
  const ok = await callAdmiral(async () => ({ code: 0, stdout: JSON.stringify([LINK]) }), findArgs("PROJ-1"));
  assert.deepEqual(ok, { ok: true, data: [LINK] });
  const gone = await callAdmiral(async () => { throw new Error("ENOENT"); }, findArgs("PROJ-1"));
  assert.equal(gone.ok, false);
  assert.equal(gone.error.code, "not_found");
  assert.match(gone.error.message, /admiral/);
});
