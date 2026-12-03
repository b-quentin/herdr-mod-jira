// Lancer un agent depuis un ticket : logique pure (aucun import de l'hôte, `node --test` la charge).
// Le lancement ne touche pas à git : c'est l'agent qui crée ses worktrees, d'après les consignes du prompt.

// Nom du terminal pour hc : la clé en minuscules, 1 à 32 caractères parmi a-z 0-9 - _.
// Avec l'identifiant de conversation, 4 caractères de plus le rendent unique : un ticket a plusieurs sessions.
export function sessionName(key, id) {
  const base = String(key ?? "").toLowerCase().replace(/[^a-z0-9_-]/g, "-");
  if (!id) return base.slice(0, 32);
  return `${base.slice(0, 27)}-${String(id).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 4)}`;
}

// Un UUID v4 : l'identifiant de conversation que Claude reçoit avec --session-id.
export function newConversationId(random = Math.random) {
  const hex = (n) => Array.from({ length: n }, () => Math.floor(random() * 16).toString(16)).join("");
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${"89ab"[Math.floor(random() * 4)]}${hex(3)}-${hex(12)}`;
}

// La session vivante d'un ticket : le terminal qui porte exactement ce label, ou null.
export function findSession(terminals, key) {
  if (!key || !Array.isArray(terminals)) return null;
  return terminals.find((t) => t?.state === "live" && t.labels?.["jira.ticket"] === key) ?? null;
}

// Le premier message de l'agent : le ticket, ses dépôts (niveau ticket), son parent à titre d'information, les consignes.
// `parent.repos` : les dépôts rattachés au parent ; ils ne deviennent pas ceux du ticket.
export function buildPrompt({ ticket, parent, repos, workspace }) {
  const lines = [`Tu travailles sur le ticket Jira ${ticket.key} : ${ticket.summary}.`, `Type : ${ticket.type}.`];
  if (parent?.key) {
    let line = `Ce ticket fait partie de ${parent.key} (${parent.summary}).`;
    if (parent.repos?.length) line += ` La tâche parente ${parent.key} traite les dépôts ${parent.repos.join(", ")}.`;
    lines.push(line);
  }
  if (ticket.description?.trim()) lines.push("", "Description :", ticket.description.trim());
  lines.push("");
  if (repos?.length) {
    lines.push(`Dépôts rattachés à ce ticket (dans ${workspace}/repos/) :`, ...repos.map((r) => `- ${r.repo} (${r.dir})`));
  } else {
    lines.push("Aucun dépôt n'est rattaché à ce ticket : demande-moi sur quels dépôts travailler avant de commencer.");
  }
  const prefix = String(ticket.type ?? "").toLowerCase() === "bug" ? "bugfix" : "feature";
  lines.push(
    "",
    "Consignes :",
    "- Travaille dans un worktree par dépôt, dans <dépôt>/.worktrees/<branche>, jamais directement dans le clone. Si .worktrees/ n'est pas dans .git/info/exclude du dépôt, ajoute-l'y.",
    `- Nomme la branche ${prefix}/${ticket.key}-<titre court>, créée depuis main.`,
    "- N'écris rien dans Jira (commentaire, statut, champ) sans mon accord explicite : propose-le-moi d'abord et attends ma validation.",
  );
  return lines.join("\n");
}

// Comment démarrer l'agent : Claude reçoit le prompt en argument, et l'identifiant de sa conversation (--session-id) pour pouvoir
// la reprendre ; un autre agent démarre sans, le prompt part ensuite (`send`).
export function agentCommand(agent, prompt, conversation) {
  if (agent.key === "claude") return { argv: [...agent.run, ...(conversation ? ["--session-id", conversation] : []), prompt], send: null };
  return { argv: [...agent.run], send: prompt };
}

// Reprendre une conversation : seul Claude sait la rouvrir (claude --resume <id>) ; sinon null.
export const resumeCommand = (agent, conversation) => (agent?.key === "claude" && conversation ? [...agent.run, "--resume", conversation] : null);

// Les arguments de `hc run` : en arrière-plan, nommé, avec le ticket en label ; chaque valeur reste un seul argument (pas de shell).
// `session` : l'identifiant de conversation, en label (jira.session) pour retrouver le terminal de cette session.
export const runArgs = ({ name, key, title, cwd, argv, session }) =>
  ["run", "--bg", "--name", name, "--label", `jira.ticket=${key}`, "--label", `jira.title=${title}`, ...(session ? ["--label", `jira.session=${session}`] : []), "--cwd", cwd, "--", ...argv];

const message = (r, fallback) => (r.stderr || r.stdout || fallback).trim();

// Lance la session. `deps` : { hc(args) -> { code, stdout, stderr }, sleep(ms) }. Un agent autre que Claude doit annoncer un statut
// (au plus `timeoutMs`) avant de recevoir son prompt ; sinon il est arrêté et l'échec est rapporté.
export async function startSession(deps, { name, key, title, cwd, agent, prompt, conversation }, { timeoutMs = 30000, stepMs = 500 } = {}) {
  const { argv, send } = agentCommand(agent, prompt, conversation);
  const started = await deps.hc(runArgs({ name, key, title, cwd, argv, session: conversation }));
  if (started.code !== 0) return { ok: false, error: message(started, "hc run a échoué") };
  if (send === null) return { ok: true };
  for (let waited = 0; ; waited += stepMs) {
    const got = await deps.hc(["get", name, "--json"]);
    let status = null;
    try { status = JSON.parse(got.stdout).status; } catch { /* pas encore lisible */ }
    if (status?.state) break;
    if (waited >= timeoutMs) {
      await deps.hc(["kill", name]);
      return { ok: false, error: `L'agent n'a pas annoncé de statut après ${Math.round(timeoutMs / 1000)} s : session arrêtée.` };
    }
    await deps.sleep(stepMs);
  }
  const sent = await deps.hc(["send", name, send]);
  return sent.code === 0 ? { ok: true } : { ok: false, error: message(sent, "hc send a échoué") };
}

// Reprend une session terminée : même conversation, même dossier, même label jira.ticket, en arrière-plan.
// `deps` : { hc(args) }. `agent` : l'agent installé de la session (sa commande `run`).
export async function resumeSession(deps, record, agent) {
  const argv = resumeCommand(agent, record.id);
  if (!argv) return { ok: false, error: `${agent?.name ?? record.agent} ne sait pas reprendre une conversation.` };
  const r = await deps.hc(runArgs({ name: sessionName(record.ticket, record.id), key: record.ticket, title: record.title, cwd: record.cwd, argv, session: record.id }));
  return r.code === 0 ? { ok: true } : { ok: false, error: message(r, "hc run a échoué") };
}
