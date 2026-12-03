import test from "node:test";
import assert from "node:assert/strict";
import { loadSessions, addSession, sessionsFor, sessionState, promptStart, sessionRecord, sharedStorage } from "./sessions.js";
import { newConversationId, sessionName, runArgs, agentCommand, resumeCommand, resumeSession, startSession } from "./launch.js";

const memory = (initial) => {
  const m = new Map(initial ? [["sessions", initial]] : []);
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
};
const CLAUDE = { key: "claude", name: "Claude", run: ["claude"] };
const ID = "0b9d1c3e-5f3a-4c52-9d3b-1d2e3f4a5b6c";

test("newConversationId: a v4 UUID, built from the given random source", () => {
  assert.match(newConversationId(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(newConversationId(() => 0), "00000000-0000-4000-8000-000000000000");
  assert.notEqual(newConversationId(), newConversationId());
});

test("loadSessions: empty, corrupted or foreign storage gives an empty list", () => {
  assert.deepEqual(loadSessions(memory()), []);
  assert.deepEqual(loadSessions(memory("not json")), []);
  assert.deepEqual(loadSessions(memory('{"a":1}')), []);
  assert.deepEqual(loadSessions(memory('[null, 3, {"id":"x"}, {"id":"y","ticket":"AD-1"}]')), [{ id: "y", ticket: "AD-1" }]);
});

test("addSession: keeps what was recorded, once per conversation", () => {
  const s = memory();
  const rec = sessionRecord({ id: ID, ticket: "AD-14", title: "t", agent: "claude", cwd: "/w", prompt: "Tu travailles\nsur", now: "2026-12-03T10:00:00Z" });
  assert.deepEqual(rec, { id: ID, ticket: "AD-14", title: "t", agent: "claude", cwd: "/w", date: "2026-12-03T10:00:00Z", prompt: "Tu travailles\nsur" });
  addSession(s, rec);
  addSession(s, rec);
  assert.deepEqual(loadSessions(s), [rec]);
});

test("sessionsFor: this ticket's sessions, newest first", () => {
  const list = [
    { id: "a", ticket: "AD-14", date: "2026-12-01T10:00:00Z" },
    { id: "b", ticket: "AD-1", date: "2026-12-02T10:00:00Z" },
    { id: "c", ticket: "AD-14", date: "2026-12-03T10:00:00Z" },
  ];
  assert.deepEqual(sessionsFor(list, "AD-14").map((r) => r.id), ["c", "a"]);
  assert.deepEqual(sessionsFor(list, "AD-9"), []);
  assert.deepEqual(sessionsFor(null, "AD-14"), []);
});

test("sessionState: live when a live terminal carries its session label, else done", () => {
  const t = (address, id, state = "live") => ({ address, state, labels: id ? { "jira.session": id } : {} });
  const live = sessionState({ id: "a" }, [t("t1", "b"), t("t2", "a")]);
  assert.deepEqual({ state: live.state, address: live.terminal.address }, { state: "live", address: "t2" });
  assert.equal(sessionState({ id: "a" }, [t("t2", "a", "exited")]).state, "done");
  assert.equal(sessionState({ id: "a" }, [{ address: "t3", state: "live" }]).state, "done");
  assert.equal(sessionState({ id: "a" }, null).state, "done");
});

test("promptStart: the first non-empty line, cut with an ellipsis", () => {
  assert.equal(promptStart("\n  Tu travailles sur AD-14\nsuite"), "Tu travailles sur AD-14");
  assert.equal(promptStart("x".repeat(100), 10), "xxxxxxxxx…");
  assert.equal(promptStart(""), "");
  assert.equal(promptStart(undefined), "");
});

test("claude starts with --session-id so the conversation can be resumed", () => {
  assert.deepEqual(agentCommand(CLAUDE, "go", ID), { argv: ["claude", "--session-id", ID, "go"], send: null });
  const other = { key: "codex", run: ["codex"] };
  assert.deepEqual(agentCommand(other, "go", ID), { argv: ["codex"], send: "go" });
  assert.deepEqual(agentCommand(CLAUDE, "go"), { argv: ["claude", "go"], send: null }, "no id: as before");
});

test("sessionName: unique per conversation when an id is given, still valid for hc", () => {
  assert.equal(sessionName("AD-14", ID), "ad-14-0b9d");
  assert.match(sessionName("A".repeat(40), ID), /^[a-z0-9_-]{1,32}$/);
  assert.equal(sessionName("A".repeat(40), ID).length, 32);
  assert.equal(sessionName("AD-14"), "ad-14");
});

test("runArgs: the session label ties the terminal to its conversation", () => {
  const args = runArgs({ name: "n", key: "AD-14", title: "T", cwd: "/w", argv: ["claude"], session: ID });
  assert.deepEqual(args.slice(0, 10), ["run", "--bg", "--name", "n", "--label", "jira.ticket=AD-14", "--label", "jira.title=T", "--label", `jira.session=${ID}`]);
  assert.ok(!runArgs({ name: "n", key: "AD-14", title: "T", cwd: "/w", argv: ["claude"] }).some((a) => String(a).startsWith("jira.session")));
});

test("resumeCommand: claude --resume <id>, no prompt; other agents are not resumed", () => {
  assert.deepEqual(resumeCommand(CLAUDE, ID), ["claude", "--resume", ID]);
  assert.equal(resumeCommand({ key: "codex", run: ["codex"] }, ID), null);
});

test("startSession records nothing itself but passes the conversation id to hc", async () => {
  const calls = [];
  const deps = { hc: async (a) => (calls.push(a), { code: 0, stdout: "", stderr: "" }), sleep: async () => {} };
  const r = await startSession(deps, { name: "n", key: "AD-14", title: "T", cwd: "/w", agent: CLAUDE, prompt: "go", conversation: ID });
  assert.deepEqual(r, { ok: true });
  assert.ok(calls[0].includes(`jira.session=${ID}`));
  assert.deepEqual(calls[0].slice(calls[0].indexOf("--") + 1), ["claude", "--session-id", ID, "go"]);
});

test("resumeSession: same conversation, same folder, same ticket label", async () => {
  const calls = [];
  const deps = { hc: async (a) => (calls.push(a), { code: 0, stdout: "", stderr: "" }) };
  const rec = { id: ID, ticket: "AD-14", title: "T", agent: "claude", cwd: "/w/dir" };
  assert.deepEqual(await resumeSession(deps, rec, CLAUDE), { ok: true });
  assert.deepEqual(calls[0], ["run", "--bg", "--name", sessionName("AD-14", ID), "--label", "jira.ticket=AD-14", "--label", "jira.title=T", "--label", `jira.session=${ID}`, "--cwd", "/w/dir", "--", "claude", "--resume", ID]);
});

test("resumeSession: an agent that cannot resume, or hc failing, is reported", async () => {
  const rec = { id: ID, ticket: "AD-14", title: "T", agent: "codex", cwd: "/w" };
  const r1 = await resumeSession({ hc: async () => assert.fail("must not run") }, rec, { key: "codex", run: ["codex"] });
  assert.equal(r1.ok, false);
  const r2 = await resumeSession({ hc: async () => ({ code: 1, stdout: "", stderr: "boom" }) }, { ...rec, agent: "claude" }, CLAUDE);
  assert.deepEqual(r2, { ok: false, error: "boom" });
});

test("sharedStorage: sessions go through the shared state, which every copy of the mod sees", () => {
  const shared = new Map();
  const storage = sharedStorage((k) => shared.get(k), (k, v) => shared.set(k, v));
  assert.deepEqual(loadSessions(storage), []);
  const rec = { id: "a", ticket: "AD-14", date: "2026-12-03T10:00:00Z" };
  addSession(storage, rec);
  assert.deepEqual(shared.get("jira.sessions"), [rec], "a plain value in the shared state, not a string");
  const other = sharedStorage((k) => shared.get(k), () => assert.fail("read only"));
  assert.deepEqual(loadSessions(other), [rec], "another copy reads the same list");
});
