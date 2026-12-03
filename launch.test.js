import test from "node:test";
import assert from "node:assert/strict";
import { sessionName, findSession, buildPrompt, agentCommand, runArgs, startSession } from "./launch.js";
import { findCurrentArgs } from "./links.js";

test("findCurrentArgs: the current workspace only (no --all)", () => {
  assert.deepEqual(findCurrentArgs("AD-12"), ["link", "find", "AD-12", "--json", "--no-input"]);
});

test("sessionName: the key in lower case, valid for hc, 32 characters at most", () => {
  const cases = [
    ["AD-12", "ad-12"],
    ["PROJ_1-7", "proj_1-7"],
    ["AD 12/é", "ad-12--"],
    ["A".repeat(40), "a".repeat(32)],
  ];
  for (const [key, want] of cases) assert.equal(sessionName(key), want, key);
  assert.match(sessionName("AD-12"), /^[a-z0-9_-]{1,32}$/);
});

test("findSession: the live terminal that carries exactly this ticket", () => {
  const t = (address, ticket, state = "live") => ({ address, state, labels: ticket ? { "jira.ticket": ticket } : {} });
  const list = [t("t1", null), t("t2", "AD-1"), t("t3", "AD-12", "exited"), t("t4", "AD-12")];
  const cases = [
    ["AD-12", "t4"],
    ["AD-1", "t2"],
    ["AD-2", null],
    ["", null],
  ];
  for (const [key, want] of cases) assert.equal(findSession(list, key)?.address ?? null, want, key);
  assert.equal(findSession([t("t3", "AD-12", "exited")], "AD-12"), null, "a finished terminal is not a session");
  assert.equal(findSession(null, "AD-12"), null);
  assert.equal(findSession([{ address: "t9", state: "live" }], "AD-12"), null, "a terminal without labels");
});

const TICKET = { key: "AD-12", summary: "Lancer des sessions", type: "Story", description: "Une description\nsur deux lignes." };
const REPO = { repo: "gitlab.com/acme/api", dir: "/w/repos/gitlab.com/acme/api" };

test("buildPrompt: without repository nor parent, it asks the agent to ask", () => {
  const p = buildPrompt({ ticket: TICKET, parent: null, repos: [], workspace: "/w" });
  assert.match(p, /^Tu travailles sur le ticket Jira AD-12 : Lancer des sessions\./);
  assert.match(p, /Type : Story\./);
  assert.match(p, /Aucun dépôt n'est rattaché à ce ticket : demande-moi sur quels dépôts travailler avant de commencer\./);
  assert.doesNotMatch(p, /parent/i, "no parent line");
  assert.match(p, /Une description\nsur deux lignes\./);
  for (const need of ["sans mon accord explicite", ".worktrees/", "git/info/exclude", "feature/AD-12-", "depuis main"]) assert.ok(p.includes(need), need);
});

test("buildPrompt: the repositories linked to the ticket are listed", () => {
  const p = buildPrompt({ ticket: TICKET, parent: null, repos: [REPO, { repo: "github.com/me/web", dir: "/w/repos/github.com/me/web" }], workspace: "/w" });
  assert.match(p, /Dépôts rattachés à ce ticket \(dans \/w\/repos\/\) :/);
  assert.match(p, /- gitlab\.com\/acme\/api \(\/w\/repos\/gitlab\.com\/acme\/api\)\n- github\.com\/me\/web/);
  assert.doesNotMatch(p, /Aucun dépôt/);
});

test("buildPrompt: the parent is information only", () => {
  const withRepos = buildPrompt({ ticket: TICKET, parent: { key: "AD-9", summary: "La story", repos: ["gitlab.com/acme/api", "github.com/me/web"] }, repos: [], workspace: "/w" });
  assert.match(withRepos, /Ce ticket fait partie de AD-9 \(La story\)\./);
  assert.match(withRepos, /[Ll]a tâche parente AD-9 traite les dépôts gitlab\.com\/acme\/api, github\.com\/me\/web/);
  assert.match(withRepos, /Aucun dépôt n'est rattaché à ce ticket/, "the parent's repositories are not the ticket's");
  const noRepos = buildPrompt({ ticket: TICKET, parent: { key: "AD-9", summary: "La story", repos: [] }, repos: [], workspace: "/w" });
  assert.match(noRepos, /Ce ticket fait partie de AD-9/);
  assert.doesNotMatch(noRepos, /traite les dépôts/);
});

test("buildPrompt: branch prefix by type, empty description omitted", () => {
  const bug = buildPrompt({ ticket: { ...TICKET, type: "Bug", description: "" }, parent: null, repos: [], workspace: "/w" });
  assert.match(bug, /bugfix\/AD-12-/);
  assert.doesNotMatch(bug, /Description :/);
  const other = buildPrompt({ ticket: { ...TICKET, type: "Tâche" }, parent: null, repos: [], workspace: "/w" });
  assert.match(other, /feature\/AD-12-/);
});

test("agentCommand: Claude gets the prompt as an argument, the others get it afterwards", () => {
  assert.deepEqual(agentCommand({ key: "claude", run: ["claude"] }, "Bonjour"), { argv: ["claude", "Bonjour"], send: null });
  assert.deepEqual(agentCommand({ key: "codex", run: ["codex", "--no-daemon"] }, "Bonjour"), { argv: ["codex", "--no-daemon"], send: "Bonjour" });
});

test("runArgs: the exact hc command line, the prompt stays one argument", () => {
  const prompt = 'Titre "entre guillemets" et $HOME\nsecond ligne é';
  assert.deepEqual(runArgs({ name: "ad-12", key: "AD-12", title: "Lancer", cwd: "/w", argv: ["claude", prompt] }), [
    "run", "--bg", "--name", "ad-12", "--label", "jira.ticket=AD-12", "--label", "jira.title=Lancer", "--cwd", "/w", "--", "claude", prompt,
  ]);
});

// A fake hc: records the calls and answers with scripted results.
function fakeHc(script) {
  const calls = [];
  const hc = async (args) => {
    calls.push(args);
    const step = script(args, calls.length);
    return { code: 0, stdout: "", stderr: "", ...step };
  };
  return { hc, calls };
}
const noSleep = async () => {};
const OPTS = { name: "ad-12", key: "AD-12", title: "Lancer", cwd: "/w", prompt: "Bonjour" };

test("startSession: Claude starts with one hc run, nothing else", async () => {
  const { hc, calls } = fakeHc(() => ({}));
  const r = await startSession({ hc, sleep: noSleep }, { ...OPTS, agent: { key: "claude", run: ["claude"] } });
  assert.deepEqual(r, { ok: true });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(-2), ["claude", "Bonjour"]);
});

test("startSession: another agent gets its prompt once it reports a status", async () => {
  let gets = 0;
  const { hc, calls } = fakeHc((args) => {
    if (args[0] === "get") { gets += 1; return { stdout: JSON.stringify(gets < 3 ? { status: null } : { status: { app: "codex", state: "idle" } }) }; }
    return {};
  });
  const r = await startSession({ hc, sleep: noSleep }, { ...OPTS, agent: { key: "codex", run: ["codex", "--no-daemon"] } });
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(calls[0].slice(-2), ["codex", "--no-daemon"]);
  assert.equal(gets, 3);
  assert.deepEqual(calls.at(-1), ["send", "ad-12", "Bonjour"]);
});

test("startSession: an agent that never reports a status fails and is stopped", async () => {
  const { hc, calls } = fakeHc((args) => (args[0] === "get" ? { stdout: JSON.stringify({ status: null }) } : {}));
  const r = await startSession({ hc, sleep: noSleep }, { ...OPTS, agent: { key: "codex", run: ["codex"] } }, { timeoutMs: 2000, stepMs: 500 });
  assert.equal(r.ok, false);
  assert.match(r.error, /n'a pas annoncé de statut/);
  assert.deepEqual(calls.at(-1), ["kill", "ad-12"]);
  assert.ok(!calls.some((c) => c[0] === "send"), "the prompt is never sent");
});

test("startSession: a failing hc run reports hc's message", async () => {
  const { hc } = fakeHc(() => ({ code: 1, stderr: "name already in use\n" }));
  const r = await startSession({ hc, sleep: noSleep }, { ...OPTS, agent: { key: "claude", run: ["claude"] } });
  assert.deepEqual(r, { ok: false, error: "name already in use" });
});

test("startSession: a failing send reports the error", async () => {
  const { hc } = fakeHc((args) => {
    if (args[0] === "get") return { stdout: JSON.stringify({ status: { state: "idle" } }) };
    if (args[0] === "send") return { code: 1, stderr: "terminal gone" };
    return {};
  });
  const r = await startSession({ hc, sleep: noSleep }, { ...OPTS, agent: { key: "codex", run: ["codex"] } });
  assert.deepEqual(r, { ok: false, error: "terminal gone" });
});
