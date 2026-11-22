// Pure logic for the Jira mod: no host imports, so `node --test` can run it.

export const OPEN = "@open";
const q = (s) => `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

// Filters: { project, labels: string[], statuses?: string[] (status ids), sprint: null | "@active" | name, mine }
export function buildJql(f, sprintSupported) {
  const where = [`project = ${q(f.project)}`];
  if (f.labels?.length) where.push(`labels in (${f.labels.map(q).join(", ")})`);
  // "@open": every status except the done category (id 3, the same in every project and language).
  if (f.statuses?.includes(OPEN)) where.push("statusCategory != 3");
  else if (f.statuses?.length) where.push(`status in (${f.statuses.map(q).join(", ")})`);
  if (f.types?.length) where.push(`issuetype in (${f.types.map(q).join(", ")})`);
  if (sprintSupported && f.sprint) where.push(f.sprint === "@active" ? "sprint in openSprints()" : `sprint = ${q(f.sprint)}`);
  if (f.mine) where.push("assignee = currentUser()");
  return `${where.join(" AND ")} ORDER BY updated DESC`;
}

export function searchArgs(f, sprintSupported) {
  const fields = ["key", "summary", "status", "issuetype", "assignee", "labels", ...(sprintSupported ? ["sprint"] : [])];
  return ["jira", "workitem", "search", "--jql", buildJql(f, sprintSupported), "--json", "--limit", "50", "--fields", fields.join(",")];
}

// acli prints a JSON array of { key, fields }. Throws on invalid JSON.
export function parseTickets(raw) {
  const items = JSON.parse(raw);
  if (!Array.isArray(items)) throw new Error("unexpected acli output");
  return items.map((it) => {
    const f = it.fields ?? {};
    return {
      key: it.key,
      summary: f.summary ?? "",
      status: f.status?.name ?? "",
      statusId: f.status?.id ?? "",
      statusCategory: f.status?.statusCategory?.key ?? "",
      typeId: f.issuetype?.id ?? "",
      type: f.issuetype?.name ?? "",
      typeLevel: f.issuetype?.hierarchyLevel ?? 0,
      assignee: f.assignee?.displayName ?? null,
      labels: Array.isArray(f.labels) ? f.labels : [],
      sprints: Array.isArray(f.sprint) ? f.sprint.map((s) => s?.name).filter(Boolean) : [],
    };
  });
}

// The project's issue types as seen in tickets: { id, name, level }, epics (highest level) first, sub-tasks last.
// Names are translated and differ per project, so the filter goes by id.
const byLevel = (list) => list.map((s, i) => [s, i]).sort(([a, i], [b, j]) => b.level - a.level || i - j).map(([s]) => s);
export function typeList(tickets) {
  const seen = new Map();
  for (const t of tickets) if (t.typeId && !seen.has(t.typeId)) seen.set(t.typeId, { id: t.typeId, name: t.type, level: t.typeLevel ?? 0 });
  return byLevel([...seen.values()]);
}
export function mergeTypes(known, found) {
  const all = new Map(known.map((s) => [s.id, s]));
  for (const s of found) all.set(s.id, s);
  return byLevel([...all.values()]);
}

export function sprintNames(tickets) {
  return [...new Set(tickets.flatMap((t) => t.sprints))];
}

export function classifyError(text) {
  const s = String(text);
  if (/unauthorized|auth login/i.test(s)) return "auth";
  if (/sprint/i.test(s) && /not allowed|n'existe pas|does not exist/i.test(s)) return "no-sprint";
  return "other";
}

const RANK = { new: 0, indeterminate: 1, done: 2 };
const sorted = (list) => list.map((s, i) => [s, i]).sort(([a, i], [b, j]) => (RANK[a.category] ?? 3) - (RANK[b.category] ?? 3) || i - j).map(([s]) => s);

// The project's statuses as seen in tickets: { id, name, category }, to do first, done last.
// JQL takes a status by id (or its original English name), not by the translated name Jira shows.
export function statusList(tickets) {
  const seen = new Map();
  for (const t of tickets) if (t.statusId && !seen.has(t.statusId)) seen.set(t.statusId, { id: t.statusId, name: t.status, category: t.statusCategory });
  return sorted([...seen.values()]);
}

export function mergeStatuses(known, found) {
  const all = new Map(known.map((s) => [s.id, s]));
  for (const s of found) all.set(s.id, s);
  return sorted([...all.values()]);
}

// acli can't list a project's workflow statuses: read them off up to 200 of its tickets.
export function discoverArgs(project) {
  return ["jira", "workitem", "search", "--jql", `project = ${q(project)} ORDER BY updated DESC`, "--json", "--limit", "200", "--fields", "status,issuetype"];
}

export function projectsArgs() {
  return ["jira", "project", "list", "--paginate", "--json"];
}

// The projects the user can see: { id, key, name }, by key. Archived and deleted ones are left out.
export function parseProjects(raw) {
  const items = JSON.parse(raw);
  if (!Array.isArray(items)) throw new Error("unexpected acli output");
  return items
    .filter((p) => p?.key && p.archived !== true && p.deleted !== true)
    .map((p) => ({ id: String(p.id ?? ""), key: p.key, name: p.name ?? "" }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

// acli opens the ticket's page itself (`--web`), on the right site, on any OS.
export function openArgs(key) {
  if (typeof key !== "string" || !/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(key)) return null;
  return ["jira", "workitem", "view", key, "--web"];
}

// The whole sheet of one ticket (the list only asks for a few fields).
export function detailArgs(key, sprintSupported) {
  if (!openArgs(key)) return null;
  const fields = ["summary", "status", "issuetype", "assignee", "reporter", "priority", "labels", "created", "updated", "description", "comment", "parent", ...(sprintSupported ? ["sprint"] : [])];
  return ["jira", "workitem", "view", key, "--json", "--fields", fields.join(",")];
}

const inline = (n) => {
  if (n.type === "text") return n.text ?? "";
  if (n.type === "hardBreak") return "\n";
  if (n.type === "mention") return n.attrs?.text ?? "";
  if (n.type === "emoji") return n.attrs?.text ?? n.attrs?.shortName ?? "";
  if (n.type === "inlineCard") return n.attrs?.url ?? "";
  return (n.content ?? []).map(inline).join("");
};
const indent = (s, pad) => s.split("\n").map((l, i) => (i ? pad + l : l)).join("\n");
const list = (n, mark) => (n.content ?? []).map((li, i) => {
  const parts = (li.content ?? []).map(block).filter(Boolean);
  return `${mark(i)}${indent(parts.join("\n"), "  ")}`;
}).join("\n");
function block(n) {
  switch (n.type) {
    case "heading": return inline(n);
    case "rule": return "---";
    case "bulletList": return list(n, () => "• ");
    case "orderedList": return list(n, (i) => `${i + 1}. `);
    case "blockquote": return (n.content ?? []).map(block).join("\n\n").split("\n").map((l) => `> ${l}`.trimEnd()).join("\n");
    case "codeBlock": case "paragraph": return inline(n);
    default: return n.content?.some((c) => c.type !== "text") ? (n.content ?? []).map(block).join("\n\n") : inline(n);
  }
}

// Jira's description is a tree (Atlassian Document Format): flattened to text, blocks separated by a blank line.
export function adfToText(doc) {
  if (typeof doc === "string") return doc;
  if (!doc || typeof doc !== "object") return "";
  return (doc.content ?? []).map(block).join("\n\n").trim();
}

// A ticket's parent only needs a few fields; its own parent comes with the same answer.
export function ancestorArgs(key) {
  if (!openArgs(key)) return null;
  return ["jira", "workitem", "view", key, "--json", "--fields", "summary,status,issuetype,parent"];
}

// The parent shown above a ticket (a sub-task's story, a story's epic): { key, summary, status, statusCategory, type, typeId, typeLevel }.
function parseParent(p) {
  if (!p?.key) return null;
  const f = p.fields ?? {};
  return { key: p.key, summary: f.summary ?? "", status: f.status?.name ?? "", statusCategory: f.status?.statusCategory?.key ?? "", type: f.issuetype?.name ?? "", typeId: f.issuetype?.id ?? "", typeLevel: f.issuetype?.hierarchyLevel ?? 0 };
}

export function parseDetail(raw) {
  let it = JSON.parse(raw);
  if (Array.isArray(it)) it = it[0];
  if (!it?.key) throw new Error("unexpected acli output");
  const f = it.fields ?? {};
  return {
    key: it.key,
    summary: f.summary ?? "",
    status: f.status?.name ?? "",
    statusCategory: f.status?.statusCategory?.key ?? "",
    type: f.issuetype?.name ?? "",
    assignee: f.assignee?.displayName ?? null,
    reporter: f.reporter?.displayName ?? null,
    priority: f.priority?.name ?? null,
    labels: Array.isArray(f.labels) ? f.labels : [],
    sprints: Array.isArray(f.sprint) ? f.sprint.map((s) => s?.name).filter(Boolean) : [],
    created: f.created ?? null,
    updated: f.updated ?? null,
    description: adfToText(f.description),
    parent: parseParent(f.parent),
    typeId: f.issuetype?.id ?? "",
    comments: (f.comment?.comments ?? []).map((c) => ({ id: String(c.id ?? ""), author: c.author?.displayName ?? null, created: c.created ?? null, body: adfToText(c.body) })),
    commentTotal: f.comment?.total ?? 0,
  };
}

// "2026-11-20T18:18:08.985+0100" -> "20/11/2026 18:18" (as written by Jira, no time zone conversion).
export function shortDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(iso ?? ""));
  return m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}` : "";
}

// The tickets under a story or an epic (its sub-tasks, its stories). The answer is read with parseTickets.
export function childrenArgs(key) {
  if (!openArgs(key)) return null;
  return ["jira", "workitem", "search", "--jql", `parent = ${q(key)} ORDER BY created ASC`, "--json", "--limit", "50", "--fields", "key,summary,status,issuetype,assignee"];
}

// The board's columns: one per status, to do first and done last, each with its tickets (in the list's order).
// `known`: the project's statuses ({ id, name, category }, already sorted); `filter`: the status filter of the settings
// (ids, or "@open" = everything but done). Empty columns stay when no filter narrows them: a status nobody is in is useful to see.
export function kanbanColumns(tickets, known, filter = []) {
  const byId = new Map(known.map((s) => [s.id, { ...s, tickets: [] }]));
  for (const t of tickets) {
    if (!byId.has(t.statusId)) byId.set(t.statusId, { id: t.statusId, name: t.status, category: t.statusCategory, tickets: [] });
    byId.get(t.statusId).tickets.push(t);
  }
  let cols = sorted([...byId.values()]);
  if (filter.includes(OPEN)) cols = cols.filter((c) => c.category !== "done");
  else if (filter.length) cols = cols.filter((c) => filter.includes(c.id));
  return cols;
}

// Moves a ticket to another status. This writes to Jira: only ever called after the user confirmed.
// acli takes the status by its name, as Jira shows it.
export function transitionArgs(key, statusName) {
  if (!openArgs(key)) return null;
  const name = String(statusName ?? "").trim();
  if (!name) return null;
  return ["jira", "workitem", "transition", "--key", key, "--status", name, "--yes"];
}
