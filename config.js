// The mod's settings. Pure: storage is passed in so `node --test` can run it.

const KEY = "config";
const DEFAULTS = { projects: [], selected: null, statuses: [], types: [], sprint: "@active", mine: true, refreshMinutes: 0 };

export function loadConfig(storage) {
  let saved = {};
  try { saved = JSON.parse(storage.getItem(KEY) ?? "{}") ?? {}; } catch { saved = {}; }
  if (typeof saved !== "object" || Array.isArray(saved)) saved = {};
  const projects = Array.isArray(saved.projects) ? saved.projects.filter((p) => p && typeof p.key === "string") : [];
  return { ...DEFAULTS, ...saved, projects };
}

export function saveConfig(storage, config) {
  storage.setItem(KEY, JSON.stringify(config));
}

export function addProject(config, key, labels) {
  const k = String(key).replace(/\s+/g, "").toUpperCase();
  if (!k) return config;
  const clean = [...new Set(labels.map((l) => String(l).trim()).filter(Boolean))];
  const exists = config.projects.some((p) => p.key === k);
  const projects = exists
    ? config.projects.map((p) => (p.key === k ? { ...p, key: k, labels: clean } : p))
    : [...config.projects, { key: k, labels: clean }];
  return { ...config, projects, selected: config.selected ?? k };
}

export function removeProject(config, key) {
  const projects = config.projects.filter((p) => p.key !== key);
  const selected = config.selected === key ? projects[0]?.key ?? null : config.selected;
  return { ...config, projects, selected, statuses: selected === config.selected ? config.statuses : [], types: selected === config.selected ? config.types : [] };
}

// "@open" and specific statuses exclude each other: picking one replaces the other.
export function toggleStatus(config, name) {
  const on = config.statuses.includes(name);
  if (on) return { ...config, statuses: config.statuses.filter((s) => s !== name) };
  if (name === "@open") return { ...config, statuses: ["@open"] };
  return { ...config, statuses: [...config.statuses.filter((s) => s !== "@open"), name] };
}

export function toggleType(config, id) {
  const types = config.types.includes(id) ? config.types.filter((t) => t !== id) : [...config.types, id];
  return { ...config, types };
}

// Changes one followed project: labels (a list), repo (local clone) and gitlab (group/project or URL). Text is trimmed.
export function updateProject(config, key, patch) {
  const projects = config.projects.map((p) => {
    if (p.key !== key) return p;
    const next = { ...p };
    if (patch.labels) next.labels = [...new Set(patch.labels.map((l) => String(l).trim()).filter(Boolean))];
    if (patch.repo !== undefined) next.repo = String(patch.repo).trim();
    if (patch.gitlab !== undefined) next.gitlab = String(patch.gitlab).trim();
    return next;
  });
  return { ...config, projects };
}
