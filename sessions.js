// Les sessions lancées depuis un ticket : logique pure (le stockage est passé en argument, `node --test` la charge).
// Chaque lancement est enregistré : le terminal disparaît à sa fermeture, la conversation (`id`) permet de la reprendre.

const KEY = "sessions";

// Un « stockage » au-dessus de l'état partagé de l'hôte (`shared` / `setShared`). Le localStorage d'une vue ouverte avec des props
// (la fenêtre « Lancer ») n'est pas celui de la fiche ; l'état partagé, lui, est vu par toutes les copies du mod.
export const sharedStorage = (get, set) => ({
  getItem: (k) => { const v = get(`jira.${k}`); return v == null ? null : JSON.stringify(v); },
  setItem: (k, v) => set(`jira.${k}`, JSON.parse(v)),
});

// Ce qu'on garde d'un lancement : le ticket, l'agent, le dossier, la date, l'identifiant de conversation et le prompt.
export const sessionRecord = ({ id, ticket, title, agent, cwd, prompt, now }) => ({ id, ticket, title, agent, cwd, date: now, prompt });

// Les sessions enregistrées ; un stockage vide, illisible ou d'une autre forme donne une liste vide.
export function loadSessions(storage) {
  let saved = [];
  try { saved = JSON.parse(storage.getItem(KEY) ?? "[]"); } catch { saved = []; }
  if (!Array.isArray(saved)) return [];
  return saved.filter((r) => r && typeof r === "object" && typeof r.id === "string" && typeof r.ticket === "string");
}

// Enregistre une session, une seule fois par conversation.
export function addSession(storage, record) {
  const list = loadSessions(storage);
  if (list.some((r) => r.id === record.id)) return list;
  const next = [...list, record];
  storage.setItem(KEY, JSON.stringify(next));
  return next;
}

// Les sessions d'un ticket, la plus récente d'abord.
export function sessionsFor(list, key) {
  if (!Array.isArray(list)) return [];
  return list.filter((r) => r.ticket === key).sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")));
}

// « live » tant qu'un terminal vivant porte le label de cette session (jira.session), sinon « done ».
export function sessionState(record, terminals) {
  const terminal = Array.isArray(terminals) ? terminals.find((t) => t?.state === "live" && t.labels?.["jira.session"] === record.id) : null;
  return terminal ? { state: "live", terminal } : { state: "done", terminal: null };
}

// Le début du prompt : sa première ligne non vide, coupée à `max` caractères.
export function promptStart(prompt, max = 80) {
  const line = String(prompt ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
