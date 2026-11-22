import test from "node:test";
import assert from "node:assert/strict";
import { keyRegex, parseRefs, parseCommits, mergeCommits, keepKeyed, gitlabProject, mrsPath, branchesPath, parseMrs, parseRemoteBranches, mergeBranches, expandHome, REFS_ARGS, COMMITS_FORMAT } from "./dev.js";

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
  assert.equal(branchesPath(p, "AD-5"), "projects/bquentin%2Fapps%2Fadmiral/repository/branches?search=AD-5&per_page=50");
});
test("parseMrs: MRs whose branch, title or description has the key", () => {
  const mr = (iid, source_branch, title, description = "") => ({ iid, state: "opened", source_branch, title, description, web_url: `https://x/!${iid}`, author: { name: "Ann" }, draft: false });
  const raw = JSON.stringify([mr(1, "AD-5-x", "t"), mr(2, "other", "Fix AD-5"), mr(3, "o", "t", "closes AD-5."), mr(4, "AD-50-x", "AD-50"), mr(5, "o", "t")]);
  const r = parseMrs(raw, "AD-5");
  assert.deepEqual(r.map((m) => m.iid), [1, 2, 3]);
  assert.deepEqual(r[0], { iid: 1, title: "t", state: "opened", url: "https://x/!1", branch: "AD-5-x", author: "Ann", draft: false });
  assert.throws(() => parseMrs("{}", "AD-5"));
});
test("parseRemoteBranches: names from the GitLab answer", () => {
  assert.deepEqual(parseRemoteBranches(JSON.stringify([{ name: "AD-5-x" }, { name: "AD-5-y" }])), ["AD-5-x", "AD-5-y"]);
});
test("mergeBranches: the GitLab ones count as remote", () => {
  const m = mergeBranches([{ name: "a", local: true, remote: false }], ["a", "b"]);
  assert.deepEqual(m, [{ name: "a", local: true, remote: true }, { name: "b", local: false, remote: true }]);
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

import { parseGitlabInput, repoFlag, mrsSearchPath, mrCommitsPath, mergeMrs, parseGitlabCommits } from "./dev.js";
test("parseGitlabInput: a plain path, a URL or an ssh remote", () => {
  assert.deepEqual(parseGitlabInput("bquentin/apps/admiral"), { host: null, path: "bquentin/apps/admiral" });
  assert.deepEqual(parseGitlabInput(" /a/b/ "), { host: null, path: "a/b" });
  assert.deepEqual(parseGitlabInput("https://git.corp.fr/a/b.git"), { host: "git.corp.fr", path: "a/b" });
  assert.deepEqual(parseGitlabInput("git@gitlab.com:a/b.git"), { host: "gitlab.com", path: "a/b" });
  assert.equal(parseGitlabInput(""), null);
  assert.equal(parseGitlabInput("pas un dépôt"), null);
  assert.equal(parseGitlabInput("seul"), null);
});
test("repoFlag, search and commit paths", () => {
  assert.equal(repoFlag({ host: null, path: "a/b" }), "a/b");
  assert.equal(repoFlag({ host: "h.fr", path: "a/b" }), "h.fr/a/b");
  const p = { host: null, path: "a/b" };
  assert.equal(mrsSearchPath(p, "AD-5"), "projects/a%2Fb/merge_requests?state=all&search=AD-5&per_page=50&order_by=updated_at");
  assert.equal(mrCommitsPath(p, 12), "projects/a%2Fb/merge_requests/12/commits?per_page=30");
});
test("mergeMrs: by iid, newest first", () => {
  assert.deepEqual(mergeMrs([{ iid: 2 }, { iid: 5 }], [{ iid: 2 }, { iid: 9 }]).map((m) => m.iid), [9, 5, 2]);
});
test("parseGitlabCommits", () => {
  const raw = JSON.stringify([{ id: "abcdef123", short_id: "abcdef12", title: "AD-5 x", author_name: "Ann", created_at: "2026-11-21T18:20:00.000+01:00" }, { title: "sans id" }]);
  assert.deepEqual(parseGitlabCommits(raw), [{ hash: "abcdef123", short: "abcdef12", subject: "AD-5 x", author: "Ann", date: "2026-11-21T18:20:00.000+01:00" }]);
});
