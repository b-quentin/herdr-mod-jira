import test from "node:test";
import assert from "node:assert/strict";
import { keyRegex, parseRefs, parseCommits, mergeCommits, keepKeyed, gitlabProject, mrsPath, parseMrs, expandHome, REFS_ARGS, COMMITS_FORMAT } from "./dev.js";

test("keyRegex: the key as a whole word, any case, not AD-1 inside AD-10", () => {
  const r = keyRegex("AD-1");
  assert.ok(r.test("AD-1-react"));
  assert.ok(r.test("worktree-ad-1-solid"));
  assert.ok(r.test("fix (AD-1)"));
  assert.ok(!r.test("AD-10-react"));
  assert.ok(!r.test("MAD-1"));
});

test("parseRefs: local and remote branches whose name has the key", () => {
  const raw = ["refs/heads/main", "refs/heads/AD-8-react", "refs/remotes/origin/AD-8-react", "refs/remotes/origin/HEAD", "refs/remotes/origin/worktree-AD-3-solid-2", "refs/heads/AD-80-x"].join("\n");
  assert.deepEqual(parseRefs(raw, "AD-8"), [{ name: "AD-8-react", local: true, remote: true }]);
  assert.deepEqual(parseRefs(raw, "AD-3"), [{ name: "worktree-AD-3-solid-2", local: false, remote: true }]);
  assert.deepEqual(parseRefs("", "AD-3"), []);
});
test("parseRefs: a branch name with slashes", () => {
  const r = parseRefs("refs/heads/feat/AD-5-x\nrefs/remotes/origin/feat/AD-5-x", "AD-5");
  assert.deepEqual(r, [{ name: "feat/AD-5-x", local: true, remote: true }]);
});

test("parseCommits reads git log with the unit separator", () => {
  const raw = `aaa111\x1faaa\x1fAD-5 bench\x1fAnn\x1f2026-11-21T18:20:00+01:00\nbbb222\x1fbbb\x1ffix\x1fBob\x1f2026-11-20T10:00:00+01:00\n`;
  assert.deepEqual(parseCommits(raw), [
    { hash: "aaa111", short: "aaa", subject: "AD-5 bench", author: "Ann", date: "2026-11-21T18:20:00+01:00" },
    { hash: "bbb222", short: "bbb", subject: "fix", author: "Bob", date: "2026-11-20T10:00:00+01:00" },
  ]);
  assert.deepEqual(parseCommits(""), []);
});
test("mergeCommits: no duplicates, newest first, at most 30", () => {
  const c = (h, d) => ({ hash: h, short: h, subject: "", author: "", date: d });
  const m = mergeCommits([c("a", "2026-01-01T00:00:00+00:00"), c("b", "2026-03-01T00:00:00+00:00")], [c("a", "2026-01-01T00:00:00+00:00")]);
  assert.deepEqual(m.map((x) => x.hash), ["b", "a"]);
  const many = Array.from({ length: 40 }, (_, i) => c(`h${i}`, `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00+00:00`));
  assert.equal(mergeCommits(many).length, 30);
});
test("keepKeyed keeps the commits whose message has the key as a whole word", () => {
  const c = (subject) => ({ hash: subject, subject });
  assert.deepEqual(keepKeyed([c("AD-1 ok"), c("AD-10 no"), c("x")], "AD-1").map((x) => x.subject), ["AD-1 ok"]);
});

test("gitlabProject: from an ssh or https remote", () => {
  assert.deepEqual(gitlabProject("git@gitlab.com:bquentin/apps/admiral.git\n"), { host: "gitlab.com", path: "bquentin/apps/admiral" });
  assert.deepEqual(gitlabProject("https://gitlab.com/group/proj.git"), { host: "gitlab.com", path: "group/proj" });
  assert.deepEqual(gitlabProject("ssh://git@git.corp.fr:2222/a/b.git"), { host: "git.corp.fr", path: "a/b" });
  assert.equal(gitlabProject("/srv/git/local.git"), null);
  assert.equal(gitlabProject(""), null);
});
test("GitLab API paths", () => {
  const p = { host: "gitlab.com", path: "bquentin/apps/admiral" };
  assert.equal(mrsPath(p), "projects/bquentin%2Fapps%2Fadmiral/merge_requests?state=all&per_page=100&order_by=updated_at");
});
test("parseMrs: MRs whose branch, title or description has the key", () => {
  const mr = (iid, source_branch, title, description = "") => ({ iid, state: "opened", source_branch, title, description, web_url: `https://gitlab.com/g/p/-/merge_requests/${iid}`, author: { name: "Ann" }, draft: false });
  const raw = JSON.stringify([mr(1, "AD-5-x", "t"), mr(2, "other", "Fix AD-5"), mr(3, "o", "t", "closes AD-5."), mr(4, "AD-50-x", "AD-50"), mr(5, "o", "t")]);
  const r = parseMrs(raw, "AD-5");
  assert.deepEqual(r.map((m) => m.iid), [1, 2, 3]);
  assert.deepEqual(r[0], { iid: 1, title: "t", state: "opened", url: "https://gitlab.com/g/p/-/merge_requests/1", branch: "AD-5-x", author: "Ann", draft: false, host: "gitlab.com", project: "g/p" });
  assert.throws(() => parseMrs("{}", "AD-5"));
});
test("expandHome", () => {
  assert.equal(expandHome("~/x/y", "/home/u"), "/home/u/x/y");
  assert.equal(expandHome("~", "/home/u"), "/home/u");
  assert.equal(expandHome("/abs", "/home/u"), "/abs");
  assert.equal(expandHome("  ", "/home/u"), "");
});
test("git arguments", () => {
  assert.deepEqual(REFS_ARGS.slice(0, 2), ["for-each-ref", "refs/heads"]);
  assert.ok(COMMITS_FORMAT.includes("%x1f"));
});

import { repoFlag, mrsSearchPath, mergeMrs, mrProject, namespaces, groupSearchPath, groupRecentPath, onlyProjects, scanRepos, mapLimit } from "./dev.js";
test("repoFlag and search path", () => {
  assert.equal(repoFlag({ host: null, path: "a/b" }), "a/b");
  assert.equal(repoFlag({ host: "h.fr", path: "a/b" }), "h.fr/a/b");
  assert.equal(mrsSearchPath({ host: null, path: "a/b" }, "AD-5"), "projects/a%2Fb/merge_requests?state=all&search=AD-5&per_page=50&order_by=updated_at");
});
test("mergeMrs: by iid, newest first", () => {
  assert.deepEqual(mergeMrs([{ iid: 2 }, { iid: 5 }], [{ iid: 2 }, { iid: 9 }]).map((m) => m.iid), [9, 5, 2]);
});

test("mrProject: the project and host from a merge request URL", () => {
  assert.deepEqual(mrProject("https://gitlab.com/bquentin/apps/admiral/-/merge_requests/12"), { host: "gitlab.com", project: "bquentin/apps/admiral" });
  assert.deepEqual(mrProject("nope"), { host: "", project: "" });
});
test("namespaces: the top-level group of each project, once", () => {
  assert.deepEqual(namespaces(["a/b/c", "a/d", "z/y", "", null]), ["a", "z"]);
});
test("group paths", () => {
  assert.equal(groupSearchPath("a", "AD-5"), "groups/a/merge_requests?state=all&search=AD-5&per_page=50&order_by=updated_at");
  assert.equal(groupRecentPath("a"), "groups/a/merge_requests?state=all&per_page=100&order_by=updated_at");
});
test("onlyProjects keeps the merge requests of our projects", () => {
  assert.deepEqual(onlyProjects([{ iid: 1, project: "a/b" }, { iid: 2, project: "x/y" }], ["a/b"]).map((m) => m.iid), [1]);
});

// A fake tree: path -> [{ name, isDir }]
const tree = {
  "/r": [{ name: "app", isDir: true }, { name: "solo", isDir: true }, { name: ".hidden", isDir: true }, { name: "notes.txt", isDir: false }],
  "/r/app": [{ name: "devops", isDir: true }, { name: "api", isDir: true }],
  "/r/app/devops": [{ name: "infra", isDir: true }],
  "/r/app/devops/infra": [{ name: ".git", isDir: true }, { name: "src", isDir: true }],
  "/r/app/devops/infra/src": [{ name: "deep", isDir: true }],
  "/r/app/api": [{ name: ".git", isDir: true }, { name: "node_modules", isDir: true }],
  "/r/solo": [{ name: ".git", isDir: false }, { name: "wt", isDir: true }],
  "/r/solo/wt": [],
  "/r/.hidden": [{ name: ".git", isDir: true }],
};
const list = async (dir) => { if (!(dir in tree)) throw new Error("nope"); return tree[dir]; };
test("scanRepos: repos at any depth, named by their path under the root, not searched inside, no worktrees or hidden folders", async () => {
  const found = await scanRepos(list, "/r/");
  assert.deepEqual(found, [{ path: "/r/app/api", name: "app/api" }, { path: "/r/app/devops/infra", name: "app/devops/infra" }]);
});
test("scanRepos: depth limit, unreadable root", async () => {
  assert.deepEqual(await scanRepos(list, "/r", 1), []);
  assert.deepEqual(await scanRepos(list, "/missing"), []);
});
test("mapLimit: results in order, at most `limit` at a time", async () => {
  let running = 0, peak = 0;
  const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => { running++; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 5)); running--; return n * 2; });
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12]);
  assert.ok(peak <= 2);
  assert.deepEqual(await mapLimit([], 3, async (n) => n), []);
});

import { commitUrl } from "./dev.js";
test("commitUrl: the commit's page on GitLab", () => {
  assert.equal(commitUrl("gitlab.com", "bquentin/apps/admiral", "ec5e0b4a1b2c"), "https://gitlab.com/bquentin/apps/admiral/-/commit/ec5e0b4a1b2c");
  assert.equal(commitUrl("", "a/b", "abcdef1"), "");
  assert.equal(commitUrl("gitlab.com", "", "abcdef1"), "");
  assert.equal(commitUrl("gitlab.com", "a/b", "not a hash"), "");
});
