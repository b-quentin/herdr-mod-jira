// Navigation de l'app Jira : vues, fil d'Ariane et liste de projets publiée. Pur : aucune dépendance à `herdr`.
// Vues : home | project {key} | project-settings {key} | settings | add.

export const NAV_HOME = { view: "home" };

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Ramène la navigation à ce qui existe : un projet non suivi, une vue inconnue ou une valeur invalide donnent l'accueil.
export function normalizeNav(nav, projects) {
  if (!isObject(nav)) return NAV_HOME;
  const followed = new Set((Array.isArray(projects) ? projects : []).map((p) => p?.key));
  if (nav.view === "settings" || nav.view === "add") return { view: nav.view };
  if ((nav.view === "project" || nav.view === "project-settings") && followed.has(nav.key)) return { view: nav.view, key: nav.key };
  return NAV_HOME;
}

// Fil d'Ariane de la page de droite ; `ticket` = la clé du ticket ouvert dans la page, s'il y en a un.
export function breadcrumbModel(nav, ticket) {
  const home = { label: "Jira", nav: NAV_HOME };
  switch (nav?.view) {
    case "project": {
      const project = { view: "project", key: nav.key };
      return ticket ? [home, { label: nav.key, nav: project }, { label: ticket, nav: null }] : [home, { label: nav.key, nav: null }];
    }
    case "project-settings": return [home, { label: nav.key, nav: { view: "project", key: nav.key } }, { label: "Réglages", nav: null }];
    case "settings": return [home, { label: "Réglages", nav: null }];
    case "add": return [home, { label: "Ajouter un projet", nav: null }];
    default: return ticket ? [home, { label: ticket, nav: null }] : [{ label: "Jira", nav: null }];
  }
}

// Les projets suivis, dans l'ordre de la configuration, tels que la sidebar les affiche.
export function projectList(config, available) {
  const names = new Map((Array.isArray(available) ? available : []).map((p) => [p.key, p.name ?? ""]));
  return (config?.projects ?? []).map((p) => ({ key: p.key, name: names.get(p.key) ?? "", labels: Array.isArray(p.labels) ? p.labels : [] }));
}

export const navAfterAdd = (key) => ({ view: "project", key });

// Un projet retiré ramène à l'accueil quand la vue le concernait.
export function navAfterRemove(nav, removedKey) {
  return (nav?.view === "project" || nav?.view === "project-settings") && nav.key === removedKey ? NAV_HOME : nav;
}
