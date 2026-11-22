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
  if (sprintSupported && f.sprint) where.push(f.sprint === "@active" ? "sprint in openSprints()" : `sprint = ${q(f.sprint)}`);
  if (f.mine) where.push("assignee = currentUser()");
  return `${where.join(" AND ")} ORDER BY updated DESC`;
}

export function searchArgs(f, sprintSupported) {
  const fields = ["key", "summary", "status", "assignee", "labels", ...(sprintSupported ? ["sprint"] : [])];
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
      assignee: f.assignee?.displayName ?? null,
      labels: Array.isArray(f.labels) ? f.labels : [],
      sprints: Array.isArray(f.sprint) ? f.sprint.map((s) => s?.name).filter(Boolean) : [],
    };
  });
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
  return ["jira", "workitem", "search", "--jql", `project = ${q(project)} ORDER BY updated DESC`, "--json", "--limit", "200", "--fields", "status"];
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
