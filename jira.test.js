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
  assert.deepEqual(t, { key: "AD-1", summary: "Un", status: "Terminé(e)", statusId: "", statusCategory: "done", typeId: "", type: "", typeLevel: 0, assignee: null, labels: [], sprints: [] });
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
  assert.deepEqual(a, ["jira", "workitem", "search", "--jql", 'project = "AD" ORDER BY updated DESC', "--json", "--limit", "200", "--fields", "status,issuetype"]);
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

import { detailArgs, adfToText, parseDetail } from "./jira.js";

test("detailArgs: the full sheet of one ticket, sprint only if the site has it", () => {
  const a = detailArgs("AD-1", true);
  assert.deepEqual(a.slice(0, 4), ["jira", "workitem", "view", "AD-1"]);
  assert.ok(a.includes("--json"));
  const fields = a[a.indexOf("--fields") + 1].split(",");
  for (const f of ["summary", "status", "description", "reporter", "priority", "created", "updated", "labels", "sprint"]) assert.ok(fields.includes(f), f);
  assert.ok(!detailArgs("AD-1", false)[detailArgs("AD-1", false).indexOf("--fields") + 1].split(",").includes("sprint"));
});
test("detailArgs: refuses anything that isn't a ticket key", () => {
  assert.equal(detailArgs("--help", true), null);
  assert.equal(detailArgs(undefined, true), null);
});

const doc = (...content) => ({ type: "doc", version: 1, content });
const p = (...c) => ({ type: "paragraph", content: c });
const tx = (text, marks) => ({ type: "text", text, ...(marks ? { marks } : {}) });

test("adfToText: paragraphs, headings and inline code", () => {
  const d = doc(p(tx("Hello "), tx("code", [{ type: "code" }])), { type: "heading", attrs: { level: 2 }, content: [tx("À faire")] });
  assert.equal(adfToText(d), "Hello code\n\nÀ faire");
});
test("adfToText: bullet and ordered lists", () => {
  const li = (s) => ({ type: "listItem", content: [p(tx(s))] });
  const d = doc({ type: "bulletList", content: [li("a"), li("b")] }, { type: "orderedList", content: [li("x"), li("y")] });
  assert.equal(adfToText(d), "• a\n• b\n\n1. x\n2. y");
});
test("adfToText: code block, quote, rule, line break, mention", () => {
  const d = doc(
    { type: "codeBlock", content: [tx("a\nb")] },
    { type: "blockquote", content: [p(tx("cité"))] },
    { type: "rule" },
    p(tx("l1"), { type: "hardBreak" }, tx("l2 "), { type: "mention", attrs: { text: "@Ann" } }),
  );
  assert.equal(adfToText(d), "a\nb\n\n> cité\n\n---\n\nl1\nl2 @Ann");
});
test("adfToText: unknown nodes keep their text; empty or missing is empty", () => {
  assert.equal(adfToText(doc({ type: "panel", content: [p(tx("dans un panneau"))] })), "dans un panneau");
  assert.equal(adfToText(null), "");
  assert.equal(adfToText(undefined), "");
  assert.equal(adfToText("texte brut"), "texte brut");
});

test("parseDetail: reads the sheet of one ticket", () => {
  const raw = JSON.stringify({ key: "AD-1", fields: {
    summary: "S", status: { name: "En cours", statusCategory: { key: "indeterminate" } }, issuetype: { name: "Tâche" },
    assignee: { displayName: "Ann" }, reporter: { displayName: "Bob" }, priority: { name: "Medium" }, labels: ["devops"],
    created: "2026-11-20T18:18:08.985+0100", updated: "2026-11-21T10:00:00.000+0100",
    sprint: [{ name: "Sprint 1" }], description: doc(p(tx("Desc"))) } });
  assert.deepEqual(parseDetail(raw), { key: "AD-1", summary: "S", status: "En cours", statusCategory: "indeterminate", type: "Tâche",
    assignee: "Ann", reporter: "Bob", priority: "Medium", labels: ["devops"], sprints: ["Sprint 1"],
    created: "2026-11-20T18:18:08.985+0100", updated: "2026-11-21T10:00:00.000+0100", description: "Desc", comments: [], commentTotal: 0, parent: null, typeId: "" });
});
test("parseDetail: tolerates missing fields; acli may wrap the result in an array", () => {
  const d = parseDetail(JSON.stringify([{ key: "AD-2", fields: { summary: "X" } }]));
  assert.equal(d.key, "AD-2");
  assert.equal(d.assignee, null);
  assert.equal(d.reporter, null);
  assert.equal(d.priority, null);
  assert.deepEqual(d.labels, []);
  assert.deepEqual(d.sprints, []);
  assert.equal(d.description, "");
});
test("parseDetail: throws on output that isn't a ticket", () => {
  assert.throws(() => parseDetail("[]"));
  assert.throws(() => parseDetail("not json"));
});

import { shortDate } from "./jira.js";
test("shortDate: day/month/year hour:minute, empty when unknown", () => {
  assert.equal(shortDate("2026-11-20T18:18:08.985+0100"), "20/11/2026 18:18");
  assert.equal(shortDate(null), "");
  assert.equal(shortDate("n'importe quoi"), "");
});

import { typeList, mergeTypes } from "./jira.js";
test("buildJql: issue types by id", () => {
  assert.match(buildJql({ ...base, types: ["10001", "10012"] }, true), /issuetype in \("10001", "10012"\)/);
  assert.doesNotMatch(buildJql({ ...base, types: [] }, true), /issuetype/);
  assert.doesNotMatch(buildJql(base, true), /issuetype/);
});
test("searchArgs asks for the issue type", () => {
  assert.ok(searchArgs(base, true).at(-1).split(",").includes("issuetype"));
});
test("parseTickets reads the issue type", () => {
  const [t] = parseTickets(JSON.stringify([{ key: "A-1", fields: { issuetype: { id: "10001", name: "Epic", hierarchyLevel: 1 } } }]));
  assert.deepEqual([t.typeId, t.type, t.typeLevel], ["10001", "Epic", 1]);
});
test("typeList: by id, epics first, sub-tasks last; mergeTypes keeps known ones", () => {
  const mk = (typeId, type, typeLevel) => ({ typeId, type, typeLevel });
  const list = typeList([mk("2", "Tâche", 0), mk("3", "Subtask", -1), mk("1", "Epic", 1), mk("2", "Tâche", 0), mk("", "", 0)]);
  assert.deepEqual(list.map((x) => x.id), ["1", "2", "3"]);
  assert.deepEqual(mergeTypes(list, [{ id: "9", name: "Story", level: 0 }]).map((x) => x.id), ["1", "2", "9", "3"]);
});

test("detailArgs asks for the comments", () => {
  const a = detailArgs("AD-1", false);
  assert.ok(a[a.indexOf("--fields") + 1].split(",").includes("comment"));
});
test("parseDetail: comments, oldest first, body flattened", () => {
  const c = (id, name, created, text) => ({ id, author: { displayName: name }, created, body: doc(p(tx(text))) });
  const d = parseDetail(JSON.stringify({ key: "AD-1", fields: { comment: { total: 2, comments: [c("1", "Ann", "2026-11-20T19:23:30.848+0100", "Un"), c("2", "Bob", "2026-11-21T08:00:00.000+0100", "Deux")] } } }));
  assert.deepEqual(d.comments, [
    { id: "1", author: "Ann", created: "2026-11-20T19:23:30.848+0100", body: "Un" },
    { id: "2", author: "Bob", created: "2026-11-21T08:00:00.000+0100", body: "Deux" },
  ]);
  assert.equal(d.commentTotal, 2);
});
test("parseDetail: no comment field, or an author left out", () => {
  assert.deepEqual(parseDetail(JSON.stringify({ key: "A-1", fields: {} })).comments, []);
  const d = parseDetail(JSON.stringify({ key: "A-1", fields: { comment: { total: 1, comments: [{ id: "9", body: "texte brut" }] } } }));
  assert.deepEqual(d.comments, [{ id: "9", author: null, created: null, body: "texte brut" }]);
});

import { ancestorArgs } from "./jira.js";
test("parseDetail: the parent, with its type; null when there is none", () => {
  const raw = JSON.stringify({ key: "AD-8", fields: { issuetype: { id: "10010", name: "Subtask" }, parent: { key: "AD-2", fields: { summary: "Story", status: { name: "En cours", statusCategory: { key: "indeterminate" } }, issuetype: { id: "10012", name: "Story", hierarchyLevel: 0 } } } } });
  const d = parseDetail(raw);
  assert.deepEqual(d.parent, { key: "AD-2", summary: "Story", status: "En cours", statusCategory: "indeterminate", type: "Story", typeId: "10012", typeLevel: 0 });
  assert.equal(d.typeId, "10010");
  assert.equal(parseDetail(JSON.stringify({ key: "A-1", fields: {} })).parent, null);
});
test("detailArgs asks for the parent; ancestorArgs is light and refuses non-keys", () => {
  const a = detailArgs("AD-1", false);
  assert.ok(a[a.indexOf("--fields") + 1].split(",").includes("parent"));
  const b = ancestorArgs("AD-2");
  assert.deepEqual(b.slice(0, 4), ["jira", "workitem", "view", "AD-2"]);
  assert.ok(b[b.indexOf("--fields") + 1].split(",").includes("parent"));
  assert.equal(ancestorArgs("--web"), null);
});

import { childrenArgs } from "./jira.js";
test("childrenArgs: the tickets under a story or epic, oldest first", () => {
  const a = childrenArgs("AD-2");
  assert.deepEqual(a.slice(0, 3), ["jira", "workitem", "search"]);
  assert.equal(a[a.indexOf("--jql") + 1], 'parent = "AD-2" ORDER BY created ASC');
  assert.ok(a.includes("--json"));
  const fields = a[a.indexOf("--fields") + 1].split(",");
  for (const f of ["key", "summary", "status", "issuetype", "assignee"]) assert.ok(fields.includes(f), f);
});
test("childrenArgs refuses anything that isn't a ticket key", () => {
  assert.equal(childrenArgs('AD-2" OR project = "X'), null);
  assert.equal(childrenArgs(undefined), null);
});

import { kanbanColumns } from "./jira.js";
const kst = (id, name, category) => ({ id, name, category });
const ktk = (key, statusId, status, statusCategory) => ({ key, statusId, status, statusCategory });
test("kanbanColumns: one column per known status, to do first, done last, empty ones kept", () => {
  const known = [kst("1", "À faire", "new"), kst("3", "En cours", "indeterminate"), kst("10", "Terminé", "done")];
  const cols = kanbanColumns([ktk("A-1", "3", "En cours", "indeterminate"), ktk("A-2", "10", "Terminé", "done"), ktk("A-3", "3", "En cours", "indeterminate")], known);
  assert.deepEqual(cols.map((c) => [c.name, c.tickets.map((x) => x.key)]), [["À faire", []], ["En cours", ["A-1", "A-3"]], ["Terminé", ["A-2"]]]);
});
test("kanbanColumns: a status missing from the known ones gets its column", () => {
  const cols = kanbanColumns([ktk("A-1", "7", "Revue", "indeterminate")], [kst("1", "À faire", "new")]);
  assert.deepEqual(cols.map((c) => c.id), ["1", "7"]);
});
test("kanbanColumns: the status filter narrows the columns", () => {
  const known = [kst("1", "À faire", "new"), kst("3", "En cours", "indeterminate"), kst("10", "Terminé", "done")];
  assert.deepEqual(kanbanColumns([], known, ["3", "10"]).map((c) => c.id), ["3", "10"]);
  assert.deepEqual(kanbanColumns([], known, ["@open"]).map((c) => c.id), ["1", "3"]);
  assert.deepEqual(kanbanColumns([], known, []).map((c) => c.id), ["1", "3", "10"]);
});

import { transitionArgs } from "./jira.js";
test("transitionArgs: the key and the status name, confirmed (the user already said yes in the mod)", () => {
  assert.deepEqual(transitionArgs("AD-5", "Terminé(e)"), ["jira", "workitem", "transition", "--key", "AD-5", "--status", "Terminé(e)", "--yes"]);
  assert.deepEqual(transitionArgs("AD-5", "  En cours "), ["jira", "workitem", "transition", "--key", "AD-5", "--status", "En cours", "--yes"]);
});
test("transitionArgs refuses a bad key or an empty status", () => {
  assert.equal(transitionArgs("--help", "Done"), null);
  assert.equal(transitionArgs("AD-5", ""), null);
  assert.equal(transitionArgs("AD-5", undefined), null);
  assert.equal(transitionArgs("AD-5 --jql x", "Done"), null);
});
