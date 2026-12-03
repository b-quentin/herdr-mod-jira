// Liens entre les tickets et les dépôts locaux, lus dans Admiral (`admiral link find`, `repo link|unlink`).
// Le mod Jira n'écrit jamais dans Jira : tout vient de la base locale d'Admiral.

const NOT_FOUND = "admiral est introuvable : installe-le dans ~/go/bin ou ajoute-le au PATH.";
const fail = (code, message) => ({ ok: false, error: { code, message } });

export const findArgs = (key) => ["link", "find", key, "--all", "--json", "--no-input"];
// Les dépôts liés à un ticket dans le workspace courant seulement (findArgs cherche dans tous les workspaces).
export const findCurrentArgs = (key) => ["link", "find", key, "--json", "--no-input"];
export const linkArgs = (repo, key) => ["repo", "link", repo, key, "--json", "--no-input"];
export const unlinkArgs = (repo, key) => ["repo", "unlink", repo, key, "--json", "--no-input"];
export const currentArgs = () => ["current", "--json", "--no-input"];
export const reposArgs = () => ["repo", "list", "--json", "--no-input"];

// Sortie JSON d'admiral : une liste, ou { error: { code, message } } relayé tel quel. Ne lève jamais.
export function parseLinks(raw) {
  const text = (raw ?? "").trim();
  if (!text) return fail("bad_output", "sortie d'admiral vide");
  let data;
  try { data = JSON.parse(text); } catch { return fail("bad_output", `sortie d'admiral illisible : ${text.slice(0, 200)}`); }
  if (data && !Array.isArray(data) && typeof data === "object" && data.error) {
    return fail(String(data.error.code ?? "unknown"), String(data.error.message ?? ""));
  }
  return { ok: true, data };
}

export const sourceLabel = (source) => (source === "declared" ? "déclaré" : source === "derived" ? "déduit" : source);

// Herdr lancé depuis le bureau n'a pas ~/go/bin dans son PATH : on essaie chaque chemin candidat et on retient
// celui qui marche. Seul un binaire absent (exec qui rejette) passe au suivant.
export function execWithFallback(exec, candidates) {
  let good = null;
  return async (cmd, args, opts) => {
    const order = good ? [good, ...candidates.filter((c) => c !== good)] : candidates;
    let last;
    for (const bin of order) {
      try { const r = await exec(bin, args, opts); good = bin; return r; } catch (e) { last = e; }
    }
    throw last;
  };
}

// Lance admiral avec `args` et renvoie { ok, data } ou { ok: false, error }.
export async function callAdmiral(exec, args, opts) {
  let res;
  try { res = await exec("admiral", args, opts); } catch { return fail("not_found", NOT_FOUND); }
  return parseLinks(res?.stdout);
}

const trim = (p) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

// Ouvre le dépôt dans Herdr : sélectionne le space déjà ouvert sur son dossier, sinon en crée un.
// `deps` : { spaces, run, exists }. Un dossier absent est une erreur et rien n'est ouvert.
export async function openRepo(deps, link) {
  if (!(await deps.exists(link.dir))) return fail("missing_folder", `Le dossier du dépôt ${link.repo} n'existe plus : ${link.dir}`);
  const open = deps.spaces().find((s) => s.machine === null && trim(s.folder) === trim(link.dir));
  if (open) deps.run("space.select", { id: open.id });
  else deps.run("space.new", { folder: link.dir, name: link.repo });
  return { ok: true };
}
