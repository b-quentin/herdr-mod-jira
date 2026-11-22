// Pure logic for the Development section (branches, commits, merge requests): no host imports.

export const COMMITS_FORMAT = "--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI";
export const REFS_ARGS = ["for-each-ref", "refs/heads", "refs/remotes", "--format=%(refname)"];
const MAX_COMMITS = 30;

// The ticket key as a whole word, in any case: AD-1 matches AD-1-react but not AD-10.
export function keyRegex(key) {
  const k = String(key).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9])${k}(?![0-9])`, "i");
}

// `git for-each-ref` output: the branches (local and origin/) whose name has the key.
export function parseRefs(raw, key) {
  const re = keyRegex(key);
  const byName = new Map();
  for (const line of String(raw).split("\n")) {
    const ref = line.trim();
    let name = null;
    let local = false;
    if (ref.startsWith("refs/heads/")) { name = ref.slice(11); local = true; }
    else if (ref.startsWith("refs/remotes/")) {
      name = ref.slice(13).replace(/^[^/]+\//, "");
      if (name === "HEAD" || ref.slice(13) === name) continue;
    }
    if (!name || !re.test(name)) continue;
    const b = byName.get(name) ?? { name, local: false, remote: false };
    if (local) b.local = true; else b.remote = true;
    byName.set(name, b);
  }
  return [...byName.values()];
}

export function parseCommits(raw) {
  return String(raw).split("\n").filter(Boolean).map((l) => {
    const [hash, short, subject, author, date] = l.split("\x1f");
    return { hash, short, subject: subject ?? "", author: author ?? "", date: date ?? "" };
  });
}

export function mergeCommits(...lists) {
  const seen = new Map();
  for (const c of lists.flat()) if (!seen.has(c.hash)) seen.set(c.hash, c);
  return [...seen.values()].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)).slice(0, MAX_COMMITS);
}

export function keepKeyed(commits, key) {
  const re = keyRegex(key);
  return commits.filter((c) => re.test(c.subject));
}

// "git@gitlab.com:group/sub/proj.git", "https://host/group/proj.git", "ssh://git@host:2222/a/b.git".
export function gitlabProject(url) {
  const s = String(url ?? "").trim();
  let m = /^[\w.-]+@([^:/]+):(?!\/)(.+?)(?:\.git)?\/?$/.exec(s);
  if (!m) m = /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/.exec(s);
  return m ? { host: m[1], path: m[2] } : null;
}

const enc = (p) => encodeURIComponent(p.path);
export const mrsPath = (p) => `projects/${enc(p)}/merge_requests?state=all&per_page=100&order_by=updated_at`;

export function parseMrs(raw, key) {
  const items = JSON.parse(raw);
  if (!Array.isArray(items)) throw new Error("unexpected glab output");
  const re = keyRegex(key);
  return items
    .filter((m) => re.test(m.source_branch ?? "") || re.test(m.title ?? "") || re.test(m.description ?? ""))
    .map((m) => ({ iid: m.iid, title: m.title ?? "", state: m.state ?? "", url: m.web_url ?? "", branch: m.source_branch ?? "", author: m.author?.name ?? "", draft: Boolean(m.draft), ...mrProject(m.web_url) }));
}



export function expandHome(path, home) {
  const p = String(path ?? "").trim();
  if (p === "~") return home;
  if (p.startsWith("~/")) return `${home}/${p.slice(2)}`;
  return p;
}


// glab's -R: [HOST/]group/project
export const repoFlag = (p) => (p.host ? `${p.host}/${p.path}` : p.path);

// GitLab searches the title and the description; the branch name is matched by the caller (parseMrs).
export const mrsSearchPath = (p, key) => `projects/${enc(p)}/merge_requests?state=all&search=${encodeURIComponent(key)}&per_page=50&order_by=updated_at`;

export function mergeMrs(...lists) {
  const seen = new Map();
  for (const m of lists.flat()) if (!seen.has(m.iid)) seen.set(m.iid, m);
  return [...seen.values()].sort((a, b) => b.iid - a.iid);
}


// "https://gitlab.com/group/sub/proj/-/merge_requests/12" -> { host, project: "group/sub/proj" }
export function mrProject(url) {
  const m = /^https?:\/\/([^/]+)\/(.+?)\/-\/merge_requests\/\d+/.exec(String(url ?? ""));
  return m ? { host: m[1], project: m[2] } : { host: "", project: "" };
}

// The top-level group of each GitLab project: one group request covers all its subgroups.
export function namespaces(projects) {
  return [...new Set(projects.filter(Boolean).map((p) => p.split("/")[0]))];
}
export const groupSearchPath = (ns, key) => `groups/${encodeURIComponent(ns)}/merge_requests?state=all&search=${encodeURIComponent(key)}&per_page=50&order_by=updated_at`;
export const groupRecentPath = (ns) => `groups/${encodeURIComponent(ns)}/merge_requests?state=all&per_page=100&order_by=updated_at`;

// Keeps the merge requests that belong to one of these GitLab projects (a same key in another team's project is not ours).
export function onlyProjects(mrs, projects) {
  const ours = new Set(projects);
  return mrs.filter((m) => ours.has(m.project));
}

// Finds the git repositories under `root` (any depth up to maxDepth): a folder holding a `.git` folder is one,
// and is not searched further. `list(dir)` -> [{ name, isDir }] (may throw). Result: [{ path, name }], name relative to root.
export async function scanRepos(list, root, maxDepth = 6) {
  const base = root.replace(/\/+$/, "");
  const found = [];
  const walk = async (dir, rel, depth) => {
    let entries;
    try { entries = await list(dir); } catch { return; }
    if (entries.some((e) => e.name === ".git" && e.isDir)) { found.push({ path: dir, name: rel || dir.split("/").pop() }); return; }
    if (depth >= maxDepth) return;
    for (const e of entries) {
      if (!e.isDir || e.name.startsWith(".") || e.name === "node_modules") continue;
      await walk(`${dir}/${e.name}`, rel ? `${rel}/${e.name}` : e.name, depth + 1);
    }
  };
  await walk(base, "", 0);
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

// Runs fn over items, `limit` at a time, results in order.
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// The commit's page on GitLab; "" when the repository has no GitLab remote.
export function commitUrl(host, project, hash) {
  return host && project && /^[0-9a-f]{7,64}$/i.test(String(hash ?? "")) ? `https://${host}/${project}/-/commit/${hash}` : "";
}
