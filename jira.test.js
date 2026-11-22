import test from "node:test";
import assert from "node:assert/strict";
import { buildJql, searchArgs, parseTickets, sprintNames, classifyError } from "./jira.js";

const base = { project: "AD", labels: [], sprint: null, mine: false };

test("buildJql: project only", () => {
  assert.equal(buildJql(base, true), 'project = "AD" ORDER BY updated DESC');
});
test("buildJql: labels are any-of", () => {
  assert.match(buildJql({ ...base, labels: ["DevOps", "Infra"] }, true), /labels in \("DevOps", "Infra"\)/);
});
test("buildJql: no labels clause when list is empty", () => {
  assert.doesNotMatch(buildJql(base, true), /labels/);
});
test("buildJql: active sprint", () => {
  assert.match(buildJql({ ...base, sprint: "@active" }, true), /sprint in openSprints\(\)/);
});
test("buildJql: named sprint", () => {
  assert.match(buildJql({ ...base, sprint: "Sprint 4" }, true), /sprint = "Sprint 4"/);
});
test("buildJql: sprint ignored when unsupported", () => {
  assert.doesNotMatch(buildJql({ ...base, sprint: "@active" }, false), /sprint/);
});
test("buildJql: mine", () => {
  assert.match(buildJql({ ...base, mine: true }, true), /assignee = currentUser\(\)/);
});
test("buildJql: quotes and backslashes are escaped", () => {
  assert.match(buildJql({ ...base, labels: ['a"b'] }, true), /"a\\"b"/);
  assert.match(buildJql({ ...base, project: 'A"D' }, true), /project = "A\\"D"/);
  assert.match(buildJql({ ...base, labels: ["a\\b"] }, true), /"a\\\\b"/);
});
test("searchArgs: shape and sprint field only when supported", () => {
  const a = searchArgs(base, true);
  assert.deepEqual(a.slice(0, 5), ["jira", "workitem", "search", "--jql", buildJql(base, true)]);
  assert.deepEqual(a.slice(5, 9), ["--json", "--limit", "50", "--fields"]);
  assert.match(a[9], /\bsprint\b/);
  assert.doesNotMatch(searchArgs(base, false)[9], /sprint/);
});

const real = JSON.stringify([
  { key: "AD-1", fields: { summary: "Un", status: { name: "Terminé(e)", statusCategory: { key: "done" } }, assignee: null, labels: [] } },
  { key: "AD-2", fields: { summary: "Deux", status: { id: "10000", name: "À faire", statusCategory: { key: "new" } }, assignee: { displayName: "Q B" }, labels: ["DevOps"], sprint: [{ name: "S1" }, { name: "S2" }] } },
]);
test("parseTickets: null assignee, no labels, no sprint field", () => {
  const [t] = parseTickets(real);
  assert.deepEqual(t, { key: "AD-1", summary: "Un", status: "Terminé(e)", statusId: "", statusCategory: "done", assignee: null, labels: [], sprints: [] });
});
test("parseTickets: sprints and assignee", () => {
  const t = parseTickets(real)[1];
  assert.deepEqual(t.sprints, ["S1", "S2"]);
  assert.equal(t.assignee, "Q B");
});
test("parseTickets: invalid JSON throws, empty array is empty", () => {
  assert.throws(() => parseTickets("not json"));
  assert.deepEqual(parseTickets("[]"), []);
});
test("sprintNames: unique, in order of appearance", () => {
  const ts = parseTickets(real);
  ts.push({ ...ts[1], key: "AD-3", sprints: ["S2", "S3"] });
  assert.deepEqual(sprintNames(ts), ["S1", "S2", "S3"]);
});
test("classifyError", () => {
  assert.equal(classifyError("unauthorized: use 'acli jira auth login' to authenticate"), "auth");
  assert.equal(classifyError("field 'sprint' is not allowed"), "no-sprint");
  assert.equal(classifyError("failed to parse JQL query: le champ 'sprint' n'existe pas."), "no-sprint");
  assert.equal(classifyError("boom"), "other");
});

import { statusList, mergeStatuses, discoverArgs } from "./jira.js";

test("buildJql: statuses are any-of, absent when empty or undefined", () => {
  assert.match(buildJql({ ...base, statuses: ["3", "10010"] }, true), /status in \("3", "10010"\)/);
  assert.doesNotMatch(buildJql({ ...base, statuses: [] }, true), /status/);
  assert.doesNotMatch(buildJql(base, true), /status/);
});
test("buildJql: status values are escaped", () => {
  assert.match(buildJql({ ...base, statuses: ['a"b'] }, true), /status in \("a\\"b"\)/);
});
const tk = (status, statusCategory, statusId = status) => ({ key: "X", summary: "", status, statusId, statusCategory, assignee: null, labels: [], sprints: [] });
test("statusList: unique by id, ordered new, indeterminate, done", () => {
  const l = statusList([tk("Terminé(e)", "done", "10010"), tk("En cours", "indeterminate", "3"), tk("Backlog", "new", "10000"), tk("En cours", "indeterminate", "3")]);
  assert.deepEqual(l, [{ id: "10000", name: "Backlog", category: "new" }, { id: "3", name: "En cours", category: "indeterminate" }, { id: "10010", name: "Terminé(e)", category: "done" }]);
});
test("statusList: tickets without a status id are left out", () => {
  assert.deepEqual(statusList([tk("X", "new", "")]), []);
});
test("mergeStatuses: union by id, later name and category win, still ordered", () => {
  const m = mergeStatuses([{ id: "1", name: "A", category: "done" }, { id: "2", name: "B", category: "new" }], [{ id: "1", name: "A2", category: "new" }, { id: "3", name: "C", category: "indeterminate" }]);
  assert.deepEqual(m.map((s) => s.id), ["1", "2", "3"]);
  assert.equal(m[0].name, "A2");
});
test("discoverArgs: whole project, status only, 200 max", () => {
  const a = discoverArgs("AD");
  assert.deepEqual(a, ["jira", "workitem", "search", "--jql", 'project = "AD" ORDER BY updated DESC', "--json", "--limit", "200", "--fields", "status"]);
});
test("parseTickets: status id is read", () => {
  assert.equal(parseTickets(real)[1].statusId, "10000");
});

import { parseProjects, projectsArgs } from "./jira.js";

test("projectsArgs: all visible projects as JSON", () => {
  assert.deepEqual(projectsArgs(), ["jira", "project", "list", "--paginate", "--json"]);
});
test("parseProjects: id, key and name only, sorted by key", () => {
  const raw = JSON.stringify([
    { id: "10002", key: "AD", name: "Admiral", archived: null, deleted: null, lead: {}, roles: {} },
    { id: "10000", key: "ABC", name: "Billing", archived: false, deleted: false },
  ]);
  assert.deepEqual(parseProjects(raw), [{ id: "10000", key: "ABC", name: "Billing" }, { id: "10002", key: "AD", name: "Admiral" }]);
});
test("parseProjects: archived and deleted projects are left out", () => {
  const raw = JSON.stringify([
    { id: "1", key: "OLD", name: "Old", archived: true },
    { id: "2", key: "GONE", name: "Gone", deleted: true },
    { id: "3", key: "OK", name: "Ok" },
  ]);
  assert.deepEqual(parseProjects(raw).map((p) => p.key), ["OK"]);
});
test("parseProjects: entries without a key are left out; bad JSON or non-array throws", () => {
  assert.deepEqual(parseProjects(JSON.stringify([{ id: "1", name: "x" }])), []);
  assert.throws(() => parseProjects("nope"));
  assert.throws(() => parseProjects("{}"));
});

test('buildJql: "@open" means every status except the done category', () => {
  const j = buildJql({ ...base, statuses: ["@open"] }, true);
  assert.match(j, /statusCategory != 3/);
  assert.doesNotMatch(j, /status in/);
});
test('buildJql: "@open" wins over ids if both are stored', () => {
  const j = buildJql({ ...base, statuses: ["3", "@open"] }, true);
  assert.match(j, /statusCategory != 3/);
  assert.doesNotMatch(j, /status in/);
});

import { openArgs } from "./jira.js";

test("openArgs: acli opens the ticket's page in the browser", () => {
  assert.deepEqual(openArgs("AD-1"), ["jira", "workitem", "view", "AD-1", "--web"]);
  assert.deepEqual(openArgs("SAM1-123"), ["jira", "workitem", "view", "SAM1-123", "--web"]);
});
test("openArgs: anything that isn't a ticket key is refused (no flag injection)", () => {
  assert.equal(openArgs("--help"), null);
  assert.equal(openArgs("AD-1 --json"), null);
  assert.equal(openArgs(""), null);
  assert.equal(openArgs(undefined), null);
});
