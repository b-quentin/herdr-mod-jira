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
export const branchesPath = (p, key) => `projects/${enc(p)}/repository/branches?search=${encodeURIComponent(key)}&per_page=50`;

export function parseMrs(raw, key) {
  const items = JSON.parse(raw);
  if (!Array.isArray(items)) throw new Error("unexpected glab output");
  const re = keyRegex(key);
  return items
    .filter((m) => re.test(m.source_branch ?? "") || re.test(m.title ?? "") || re.test(m.description ?? ""))
    .map((m) => ({ iid: m.iid, title: m.title ?? "", state: m.state ?? "", url: m.web_url ?? "", branch: m.source_branch ?? "", author: m.author?.name ?? "", draft: Boolean(m.draft) }));
}

export function parseRemoteBranches(raw) {
  const items = JSON.parse(raw);
  if (!Array.isArray(items)) throw new Error("unexpected glab output");
  return items.map((b) => b?.name).filter(Boolean);
}

export function mergeBranches(branches, remoteNames) {
  const byName = new Map(branches.map((b) => [b.name, { ...b }]));
  for (const n of remoteNames) {
    const b = byName.get(n) ?? { name: n, local: false, remote: false };
    b.remote = true;
    byName.set(n, b);
  }
  return [...byName.values()];
}

export function expandHome(path, home) {
  const p = String(path ?? "").trim();
  if (p === "~") return home;
  if (p.startsWith("~/")) return `${home}/${p.slice(2)}`;
  return p;
}

// What the settings take for a GitLab project: a URL / ssh remote, or a plain "group/project" path.
// A plain path has no host: glab then uses gitlab.com (or the host it is logged in to).
export function parseGitlabInput(input) {
  const s = String(input ?? "").trim();
  if (!s) return null;
  const url = gitlabProject(s);
  if (url) return url;
  const path = s.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  return /^[\w.-]+(\/[\w.-]+)+$/.test(path) ? { host: null, path } : null;
}

// glab's -R: [HOST/]group/project
export const repoFlag = (p) => (p.host ? `${p.host}/${p.path}` : p.path);

// GitLab searches the title and the description; the branch name is matched by the caller (parseMrs).
export const mrsSearchPath = (p, key) => `projects/${enc(p)}/merge_requests?state=all&search=${encodeURIComponent(key)}&per_page=50&order_by=updated_at`;
export const mrCommitsPath = (p, iid) => `projects/${enc(p)}/merge_requests/${encodeURIComponent(iid)}/commits?per_page=30`;

export function mergeMrs(...lists) {
  const seen = new Map();
  for (const m of lists.flat()) if (!seen.has(m.iid)) seen.set(m.iid, m);
  return [...seen.values()].sort((a, b) => b.iid - a.iid);
}

// A merge request's commits as GitLab gives them, in the shape of parseCommits.
export function parseGitlabCommits(raw) {
  const items = JSON.parse(raw);
  if (!Array.isArray(items)) throw new Error("unexpected glab output");
  return items.map((c) => ({ hash: c.id ?? "", short: c.short_id ?? String(c.id ?? "").slice(0, 8), subject: c.title ?? "", author: c.author_name ?? "", date: c.created_at ?? "" })).filter((c) => c.hash);
}
