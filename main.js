import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, hc, knownAgents, theme, checking, notify, openOverlay, closeOverlay, props, home, shared, setShared, spaces, run, terminals, panes } from "herdr";
import * as fs from "fs/promises";
import { kanbanColumns, transitionArgs, searchArgs, parseTickets, sprintNames, statusList, mergeStatuses, typeList, mergeTypes, discoverArgs, projectsArgs, parseProjects, openArgs, detailArgs, ancestorArgs, childrenArgs, parseDetail, shortDate, classifyError, OPEN } from "./jira.js";
import { REFS_ARGS, COMMITS_FORMAT, parseRefs, parseCommits, mergeCommits, keepKeyed, gitlabProject, mrsPath, parseMrs, expandHome, mrsSearchPath, mergeMrs, repoFlag, namespaces, groupSearchPath, groupRecentPath, onlyProjects, scanRepos, mapLimit, commitUrl } from "./dev.js";
import { findArgs, linkArgs, unlinkArgs, reposArgs, currentArgs, sourceLabel, openRepo, execWithFallback, callAdmiral } from "./links.js";
import { NAV_HOME, normalizeNav, breadcrumbModel, projectList, navAfterAdd, navAfterRemove } from "./nav.js";
import { renderSide } from "./side.js";
import { LaunchDialog } from "./launch-dialog.js";
import { resumeSession } from "./launch.js";
import { loadSessions, sessionsFor, sessionState, promptStart, sharedStorage } from "./sessions.js";
import { loadConfig, saveConfig, addProject, removeProject, toggleStatus, toggleType, updateProject } from "./config.js";

// Herdr lancé depuis le bureau n'a pas ~/go/bin dans son PATH : repli sur le chemin absolu d'admiral.
const admiralExec = execWithFallback(exec, ["admiral", `${home()}/go/bin/admiral`]);
const dirExists = (p) => exec("test", ["-d", p]).then((r) => r.code === 0, () => false);

const NAV = "jira.nav"; // navigation : { view: "home" | "project" | "project-settings" | "settings" | "add", key? }, écrite aussi par la sidebar
const PROJECTS_SHARED = "jira.projects"; // [{ key, name, labels }] publié pour la sidebar (son stockage n'est pas lisible par un autre mod)
const SPRINT_KEY = "sprintSupported";
const cacheKey = (project) => `cache:${project}`;
const sprintsKey = (project) => `sprints:${project}`;
const statusesKey = (project) => `statuses:${project}`;
const typesKey = (project) => `types:${project}`;
const PROJECTS_KEY = "projects:list";
const SCAN_KEY = "repos:scan";
const SCAN_MAX_AGE = 10 * 60 * 1000;
const REFRESH_CHOICES = [[0, "Désactivé"], [5, "5 min"], [15, "15 min"]];

// One color per issue type, stable across sessions: from the type's id, so it doesn't depend on what else was discovered.
const typeColor = (tk, t) => {
  const palette = [t.accent, t.done, t.working, t.blocked, t.idle];
  return palette[(Number(tk.typeId) || 0) % palette.length];
};

export default class Jira extends View {
  init(_props, cx) {
    // Opened as a dialog with { ticket }: shows that ticket's sheet and nothing else.
    const given = props();
    if (given?.part === "sidebar") { this.sidebar = true; return; } // la sidebar de l'app : voir side.js
    if (given?.launch) { this.dialog = new LaunchDialog(given, { admiralExec }, cx); return; } // la fenêtre « Lancer » : voir launch-dialog.js
    if (given?.move) return this.initMove(given);
    if (given?.ticket) return this.initDetail(given, cx);
    this.config = loadConfig(localStorage);
    this.sprintSupported = localStorage.getItem(SPRINT_KEY) !== "false";
    this.status = "idle"; // idle | loading | ok | auth | missing | error
    this.error = "";
    this.tickets = this.readCache(this.config.selected);
    this.busy = false;
    this.again = false;
    this.fetchedAt = 0;
    this.drag = null; // a card being dragged on the board: { key, summary, from (status id), fromName, started }
    this.over = null; // the status id of the column under the pointer while dragging
    // Views with different props get separate storage: open this mod with no props.
    this.lastPublished = ""; // dernière liste de projets publiée pour la sidebar
    this.lastNavJson = ""; // dernière navigation vue (un changement ferme la fiche ouverte dans la page)
    this.menu = null; // null | "project" | "sprint"
    this.knownSprints = this.readSprints(this.config.selected);
    this.knownStatuses = this.readStatuses(this.config.selected);
    this.knownTypes = this.readTypes(this.config.selected);
    // Projects Jira says the user can see, for the settings: the last list is shown while a new one loads.
    try { this.available = JSON.parse(localStorage.getItem(PROJECTS_KEY) ?? "[]"); } catch { this.available = []; }
    this.availableState = "idle"; // idle | loading | ok | error
    this.availableError = "";
    this.discovered = null; // the project whose statuses were looked up this session
    this.handle = cx.focus_handle();
    // The settings: a tab (projects | general), the project being edited, and its fields.
    this.settingsProject = this.config.selected;
    this.adding = false;
    this.pLabels = InputState.new({ placeholder: "Libellés, séparés par des virgules (facultatif)" });
    this.pLabels.on("submit", (_e, cx) => this.saveProject(cx));
    this.rootInput = InputState.new({ placeholder: "Dossier de tes dépôts, ex. ~/gitlab" });
    this.rootInput.set_value(this.config.reposRoot);
    this.rootInput.on("submit", (_e, cx) => this.saveRoot(cx));
    // The repositories found under that folder: { path, name, project (GitLab path from the remote) }[], with the time of the scan.
    try { this.scan = JSON.parse(localStorage.getItem(SCAN_KEY) ?? "null") ?? { at: 0, root: "", repos: [] }; } catch { this.scan = { at: 0, root: "", repos: [] }; }
    this.scanning = null; // the promise of the scan in progress
    this.keyInput = InputState.new({ placeholder: "Clé du projet (ex. ABC)" });
    this.labelsInput = InputState.new({ placeholder: "Libellés, séparés par des virgules (facultatif)" });
    this.keyInput.on("submit", (_e, cx) => this.add(cx));
    this.labelsInput.on("submit", (_e, cx) => this.add(cx));
    this.syncProjectInputs();
    // One cheap check a minute; the request only goes out when the setting says so.
    cx.timer.every(60000, (cx) => {
      const m = this.config.refreshMinutes;
      if (m > 0 && Date.now() - this.fetchedAt >= m * 60000) this.fetch(cx);
    });
    if (this.config.selected && !checking()) this.fetch(cx);
    if (this.config.reposRoot && Date.now() - this.scan.at > SCAN_MAX_AGE) this.scanNow(cx);
    // Au lancement de Herdr (une fois, pas à chaque rechargement du mod) : on commence par la liste des projets.
    if (!checking() && !globalThis.__jiraNavBooted) { globalThis.__jiraNavBooted = true; setShared(NAV, NAV_HOME); }
    if (!checking() && this.available.length === 0) this.loadProjects(cx);
    this.publishProjects();
  }

  // The confirmation dialog of a move: it only acts when the user presses "Confirmer".
  initMove(props) {
    this.move = props.move; // { key, summary, from, to }
    this.overlay = props.overlay;
    this.moveState = "ask"; // ask | working | error
    this.moveError = "";
  }

  confirmMove(cx) {
    const args = transitionArgs(this.move.key, this.move.to);
    if (!args || this.moveState === "working") return;
    this.moveState = "working";
    this.moveError = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("acli", args, { timeout: 60000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        setShared("jira.refresh", { id: Date.now() }); // the list view refreshes itself
        closeOverlay(this.overlay);
        return;
      } catch (e) {
        this.moveState = "error";
        this.moveError = String(e?.message ?? e);
      }
      cx.notify();
    });
  }

  renderMove() {
    const t = theme();
    const m = this.move;
    return v_flex().id("jira-move").size_full().bg(t.surface).text_color(t.foreground).text_size(13).p(16).gap(12)
      .child(div().text_size(15).font_semibold().child(`Déplacer ${m.key} ?`))
      .child(div().text_size(12).text_color(t.muted).child(m.summary))
      .child(h_flex().gap(8).items_center().flex_wrap()
        .child(div().px(8).py(2).rounded(5).border_1().border_color(t.border).child(m.from))
        .child(div().text_color(t.dim).child("→"))
        .child(div().px(8).py(2).rounded(5).border_1().border_color(t.accent).child(m.to)))
      .child(div().text_size(11).text_color(t.dim).child("Le statut du ticket sera modifié dans Jira."))
      // What acli said, as is (a required field such as the time spent when closing a ticket, a transition the workflow forbids...).
      .when(this.moveState === "error", (e) => e.child(v_flex().gap(4).p(8).rounded(6).border_1().border_color(t.blocked)
        .child(div().text_size(11).font_semibold().text_color(t.blocked).child("Jira a refusé le déplacement"))
        .child(v_flex().id("move-error").max_h(110).overflow_y_scrollbar().text_size(12)
          .children(this.moveError.split("\n").filter((l) => l.trim()).map((l) => div().child(l))))
        .child(div().text_size(11).text_color(t.muted).child("Le ticket n'a pas changé. Si Jira demande un champ (par exemple le temps passé), fais le déplacement depuis Jira."))))
      .child(div().flex_1())
      .child(h_flex().gap(8).justify_end()
        .when(this.moveState === "error", (e) => e.child(this.button("move-jira", "Ouvrir dans Jira", t, (_e, cx) => this.openTicket(m.key, cx))))
        .child(this.button("move-cancel", this.moveState === "error" ? "Fermer" : "Annuler", t, () => closeOverlay(this.overlay)))
        .child(this.button("move-ok", this.moveState === "working" ? "Déplacement…" : this.moveState === "error" ? "Réessayer" : "Confirmer", t, (_e, cx) => this.confirmMove(cx), true)));
  }

  initDetail(props, cx) {
    this.overlay = props.overlay;
    this.sprint = props.sprint !== false;
    this.repos = props.repos ?? []; // the repositories found under the user's folder
    this.rootSet = props.rootSet === true;
    this.chain = []; // the ticket's ancestors, topmost first, shown above it
    this.inPage = false; // true when the sheet fills the pane (the list's own view) instead of a dialog
    this.history = Array.isArray(props.history) ? props.history : []; // { key, chain } of the tickets left behind, for "Retour"
    this.loadDetail(props.ticket, Array.isArray(props.chain) ? props.chain : null, cx);
  }

  // Shows one ticket in the dialog. `known`: its ancestors when they're already known (we came from one of them).
  loadDetail(key, known, cx) {
    this.detailKey = key;
    this.detail = null;
    this.detailState = "loading"; // loading | ok | auth | error
    this.detailError = "";
    this.children = []; // the tickets under this one, read after the sheet
    this.dev = { state: "idle", branches: [], commits: [], mrs: [], notes: [], cwd: "" }; // branches, commits and MRs, read after the sheet
    this.links = { state: "idle", data: [], error: "", mine: "", pick: null, busy: false }; // the local repositories tied to the ticket (Admiral)
    if (known) this.chain = known;
    const args = detailArgs(key, this.sprint);
    if (!args || checking()) { this.detailState = "error"; this.detailError = "Clé de ticket invalide"; cx.notify(); return; }
    cx.spawn(async (cx) => {
      try {
        const r = await exec("acli", args, { timeout: 60000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        const d = parseDetail(r.stdout);
        if (this.detailKey !== key) return; // the user moved to another ticket meanwhile
        this.detail = d;
        this.detailState = "ok";
        cx.notify();
        this.loadChildren(key, cx);
        this.loadDev(key, cx);
        this.loadLinks(key, cx);
        if (!known) await this.climb(key, d.parent, cx);
      } catch (e) {
        if (this.detailKey !== key) return;
        this.detailState = classifyError(e?.message) === "auth" ? "auth" : "error";
        this.detailError = String(e?.message ?? e);
      }
      cx.notify();
    });
  }

  loadChildren(key, cx) {
    const args = childrenArgs(key);
    if (!args) return;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("acli", args, { timeout: 30000 });
        if (r.code === 0 && this.detailKey === key) this.children = parseTickets(r.stdout);
      } catch { /* the sheet is already shown; the children are a bonus */ }
      cx.notify();
    });
  }

  // Branches, commits and merge requests whose name or message has the ticket's key, in every repository found under the user's folder.
  // git reads the clones (6 at a time); glab asks GitLab once per top-level group. A failing step adds a note, the rest still shows.
  loadDev(key, cx) {
    const repos = this.repos;
    const dev = { state: repos.length ? "loading" : "norepo", branches: [], commits: [], mrs: [], notes: [], total: repos.length };
    this.dev = dev;
    if (!repos.length) return;
    const alive = () => this.detailKey === key && this.dev === dev;
    const first = (e) => String(e?.message ?? e).split("\n")[0];
    const git = async (dir, args) => {
      const r = await exec("git", args, { cwd: dir, timeout: 30000 });
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
      return r.stdout;
    };
    const named = (repo, list) => list.map((x) => ({ ...x, repo: repo.name }));
    const withUrl = (repo, list) => named(repo, list).map((c) => ({ ...c, url: commitUrl(repo.host, repo.project, c.hash) }));
    cx.spawn(async (cx) => {
      const local = mapLimit(repos, 6, async (repo) => {
        try {
          const branches = parseRefs(await git(repo.path, REFS_ARGS), key);
          let found = keepKeyed(parseCommits(await git(repo.path, ["log", "--all", "-i", `--grep=${key}`, COMMITS_FORMAT, "-n", "100", "--"])), key);
          if (branches.length) {
            let base = "main";
            try { base = (await git(repo.path, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).trim() || base; } catch { /* no origin/HEAD: main */ }
            const refs = branches.map((b) => (b.local ? b.name : `origin/${b.name}`));
            try { found = [...found, ...parseCommits(await git(repo.path, ["log", ...refs, "--not", base, COMMITS_FORMAT, "-n", "50", "--"]))]; } catch { /* base branch missing: only the messages */ }
          }
          if (!alive()) return;
          dev.branches.push(...named(repo, branches));
          dev.commits = mergeCommits(dev.commits, withUrl(repo, found));
          cx.notify();
        } catch (e) { dev.notes.push(`${repo.name} : ${first(e)}`); }
      });
      const projects = repos.map((r) => r.project).filter(Boolean);
      const remote = (async () => {
        if (!projects.length) { dev.notes.push("Aucun dépôt avec un remote GitLab : MRs indisponibles."); return; }
        const names = new Map(repos.filter((r) => r.project).map((r) => [r.project, r.name]));
        const glab = async (path) => {
          const r = await exec("glab", ["api", path], { timeout: 30000 });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
          return r.stdout;
        };
        // One group request covers its subgroups; a namespace that isn't a group falls back to one request per project.
        const lists = await mapLimit(namespaces(projects), 4, async (ns) => {
          try {
            const [a, b] = await Promise.all([glab(groupSearchPath(ns, key)), glab(groupRecentPath(ns))]);
            return [parseMrs(a, key), parseMrs(b, key)];
          } catch {
            const own = projects.filter((p) => p.split("/")[0] === ns);
            const got = await Promise.allSettled(own.flatMap((p) => [glab(mrsSearchPath({ path: p }, key)), glab(mrsPath({ path: p }))]));
            return got.map((g) => { try { return g.status === "fulfilled" ? parseMrs(g.value, key) : []; } catch { return []; } });
          }
        });
        dev.mrs = onlyProjects(mergeMrs(...lists.flat()), projects).map((m) => ({ ...m, repo: names.get(m.project) ?? m.project }));
      })().catch((e) => dev.notes.push(`GitLab : ${first(e)}`));
      await Promise.all([local, remote]);
      if (!alive()) return;
      dev.state = "ok";
      cx.notify();
    });
  }

  // The local repositories tied to the ticket, from Admiral's local database (no push needed). Never touches Jira.
  loadLinks(key, cx) {
    const links = { state: "loading", data: [], error: "", mine: "", pick: null, busy: false };
    this.links = links;
    cx.spawn(async (cx) => {
      try {
        const [found, cur] = await Promise.all([callAdmiral(admiralExec, findArgs(key), { timeout: 30000 }), callAdmiral(admiralExec, currentArgs(), { timeout: 10000 })]);
        if (this.detailKey !== key || this.links !== links) return;
        links.mine = cur.ok ? `${cur.data.org}/${cur.data.workspace}` : "";
        if (found.ok) { links.data = found.data; links.state = "ok"; } else { links.error = found.error.message; links.state = "error"; }
      } catch (e) { links.error = String(e?.message ?? e); links.state = "error"; }
      cx.notify();
    });
  }

  // Runs an Admiral change (link or unlink), shows its error as is, then reads the links again.
  changeLink(cx, args) {
    const links = this.links;
    if (links.busy) return;
    links.busy = true;
    links.error = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await callAdmiral(admiralExec, args, { timeout: 30000 });
        if (!r.ok) links.error = r.error.message;
        else links.pick = null;
      } catch (e) { links.error = String(e?.message ?? e); }
      links.busy = false;
      const err = links.error;
      this.loadLinks(this.detailKey, cx);
      this.links.error = err;
      cx.notify();
    });
  }

  // Lists the repositories of the current workspace that can be tied to the ticket.
  togglePick(cx) {
    const links = this.links;
    if (links.pick) { links.pick = null; cx.notify(); return; }
    links.pick = { state: "loading", repos: [] };
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await callAdmiral(admiralExec, reposArgs(), { timeout: 30000 });
      if (!links.pick) return;
      links.pick = r.ok ? { state: "ok", repos: r.data } : { state: "error", repos: [], error: r.error.message };
      cx.notify();
    });
  }

  // Opens the repository's space in Herdr (selects the one already open on its folder).
  openLinked(cx, link) {
    cx.spawn(async (cx) => {
      const r = await openRepo({ spaces, run, exists: dirExists }, link);
      this.links.error = r.ok ? "" : r.error.message;
      cx.notify();
    });
  }

  // Opens a ticket from the list under the open one: the open one becomes its last parent.
  goChild(child, cx) {
    const d = this.detail;
    if (!d) return;
    this.remember();
    const me = { key: d.key, summary: d.summary, status: d.status, statusCategory: d.statusCategory, type: d.type, typeId: d.typeId, typeLevel: 0 };
    this.loadDetail(child.key, [...this.chain, me], cx);
  }

  // The parents above a ticket (its parent, then that one's parent...): one light request each, shown as they arrive.
  async climb(key, parent, cx) {
    const up = [];
    this.chain = [];
    for (let depth = 0; parent && depth < 6; depth++) {
      up.unshift(parent);
      if (this.detailKey !== key) return;
      this.chain = [...up];
      cx.notify();
      const args = ancestorArgs(parent.key);
      if (!args) return;
      try {
        const r = await exec("acli", args, { timeout: 30000 });
        if (r.code !== 0) return;
        parent = parseDetail(r.stdout).parent;
      } catch { return; }
    }
    if (this.detailKey === key) { this.chain = [...up]; cx.notify(); }
  }

  goTo(index, cx) {
    const target = this.chain[index];
    if (!target) return;
    this.remember();
    this.loadDetail(target.key, this.chain.slice(0, index), cx);
  }

  // The ticket being left is kept so "Retour" can come back to it.
  remember() {
    if (this.detailKey) this.history.push({ key: this.detailKey, chain: this.chain });
  }

  // The dialog's expand icon: the list view shows the sheet in the whole pane, as a page (it picks the request up through shared state).
  expand() {
    setShared("jira.page", { id: Date.now(), ticket: this.detailKey, chain: this.chain, history: this.history });
    closeOverlay(this.overlay);
  }

  // In the list view: the sheet takes the pane's place until "Retour".
  openPage(req, cx) {
    this.inPage = true;
    this.sprint = this.sprintSupported;
    this.rootSet = Boolean(this.config.reposRoot);
    this.repos = this.rootSet ? this.scan.repos : [];
    this.chain = [];
    this.history = Array.isArray(req.history) ? req.history : [];
    // Un ticket demandé depuis une autre app : on affiche son projet, s'il est suivi.
    const project = /^([A-Za-z][A-Za-z0-9_]*)-\d+$/.exec(String(req.ticket ?? ""))?.[1]?.toUpperCase();
    if (project && this.config.projects.some((p) => p.key === project)) setShared(NAV, { view: "project", key: project });
    this.loadDetail(req.ticket, Array.isArray(req.chain) ? req.chain : null, cx);
  }

  // "Retour": the ticket we came from, else (in the pane) the list.
  back(cx) {
    const last = this.history.pop();
    if (last) { this.loadDetail(last.key, last.chain, cx); return; }
    if (this.inPage) { this.inPage = false; this.detailKey = null; this.detail = null; setShared("jira.page", null); cx.notify(); } // the request is cleared: shared state is kept on disk
  }


  // The list row opens the ticket's sheet in the whole pane (no dialog): "← Liste" / "← Retour" come back.
  // The repositories found under the folder are read first, the sheet lists them.
  async showTicket(key, cx) {
    if (this.config.reposRoot) {
      const changed = this.scan.root !== this.config.reposRoot || this.scan.repos.some((r) => r.project && !r.host); // an older scan lacks the GitLab host
      if (changed) await this.scanNow(cx); // nothing usable yet: wait for it
      else if (Date.now() - this.scan.at > SCAN_MAX_AGE) this.scanNow(cx); // the known repos do for now; a fresh scan follows
    }
    this.openPage({ ticket: key, chain: null, history: [] }, cx);
  }

  readSprints(project) {
    if (!project) return [];
    try { return JSON.parse(localStorage.getItem(sprintsKey(project)) ?? "[]"); } catch { return []; }
  }

  loadProjects(cx) {
    if (this.availableState === "loading") return;
    this.availableState = "loading";
    cx.spawn(async (cx) => {
      try {
        const r = await exec("acli", projectsArgs(), { timeout: 60000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        this.available = parseProjects(r.stdout);
        localStorage.setItem(PROJECTS_KEY, JSON.stringify(this.available));
        this.availableState = "ok";
        this.publishProjects();
      } catch (e) {
        this.availableState = "error";
        this.availableError = classifyError(e?.message) === "auth" ? "acli n'est pas authentifié : lance acli jira auth login" : String(e?.message ?? e);
      }
      cx.notify();
    });
    cx.notify();
  }

  // Opens the ticket's page in the browser (acli does it, on the right site).
  openTicket(key, cx) {
    const args = openArgs(key);
    if (!args) return;
    cx.spawn(async () => {
      try {
        const r = await exec("acli", args, { timeout: 20000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
      } catch (e) {
        notify({ title: `Impossible d'ouvrir ${key}`, body: String(e?.message ?? e), level: "error" });
      }
    });
  }

  readStatuses(project) {
    if (!project) return [];
    try { return JSON.parse(localStorage.getItem(statusesKey(project)) ?? "[]").filter((s) => s?.id); } catch { return []; }
  }

  readTypes(project) {
    if (!project) return [];
    try { return JSON.parse(localStorage.getItem(typesKey(project)) ?? "[]").filter((s) => s?.id); } catch { return []; }
  }

  addTypes(project, found) {
    if (this.config.selected !== project) return;
    const merged = mergeTypes(this.knownTypes, found);
    if (JSON.stringify(merged) === JSON.stringify(this.knownTypes)) return;
    this.knownTypes = merged;
    localStorage.setItem(typesKey(project), JSON.stringify(merged));
  }

  addStatuses(project, found) {
    if (this.config.selected !== project) return;
    const merged = mergeStatuses(this.knownStatuses, found);
    if (JSON.stringify(merged) === JSON.stringify(this.knownStatuses)) return;
    this.knownStatuses = merged;
    localStorage.setItem(statusesKey(project), JSON.stringify(merged));
  }

  // acli can't list a workflow: read the statuses off the project's tickets, once per project and session.
  discover(project, cx) {
    if (this.discovered === project) return;
    this.discovered = project;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("acli", discoverArgs(project), { timeout: 60000 });
        if (r.code === 0) {
          const found = parseTickets(r.stdout);
          this.addStatuses(project, statusList(found));
          this.addTypes(project, typeList(found));
        }
        else this.discovered = null;
      } catch { this.discovered = null; }
      cx.notify();
    });
  }

  // A change to the config: save it, show that project's cached list, ask Jira again.
  update(config, cx, keepMenu = false) {
    const projectChanged = config.selected !== this.config.selected;
    this.config = config;
    saveConfig(localStorage, config);
    this.publishProjects();
    if (projectChanged) {
      this.tickets = this.readCache(config.selected);
      this.knownSprints = this.readSprints(config.selected);
      this.knownStatuses = this.readStatuses(config.selected);
      this.knownTypes = this.readTypes(config.selected);
      this.status = "idle";
    }
    if (!keepMenu) this.menu = null;
    this.fetch(cx);
    cx.notify();
  }

  // The project edited in the settings: the one chosen there, else the first one.
  editedProject() {
    const ps = this.config.projects;
    return ps.find((p) => p.key === this.settingsProject) ?? ps[0] ?? null;
  }

  syncProjectInputs() {
    const p = this.editedProject();
    this.settingsProject = p?.key ?? null;
    this.pLabels.set_value(p ? p.labels.join(", ") : "");
  }

  saveProject(cx) {
    const p = this.editedProject();
    if (!p) return;
    this.update(updateProject(this.config, p.key, { labels: this.pLabels.value().split(",") }), cx);
  }

  // Looks for the git repositories under the folder: each one's GitLab project comes from its `origin` remote.
  // Cheap enough to redo every ten minutes; the result is kept for the ticket dialogs.
  scanNow(cx) {
    const root = expandHome(this.config.reposRoot, home());
    if (!root) return Promise.resolve();
    if (this.scanning) return this.scanning; // a scan is running: whoever asks waits for that one
    cx.notify();
    this.scanning = (async () => {
      try {
        const list = async (dir) => (await fs.readdir(dir, { withFileTypes: true })).map((e) => ({ name: e.name, isDir: e.isDirectory() }));
        const found = await scanRepos(list, root);
        const repos = await mapLimit(found, 8, async (r) => {
          let project = "";
          let host = "";
          try {
            const o = await exec("git", ["remote", "get-url", "origin"], { cwd: r.path, timeout: 10000 });
            const remote = o.code === 0 ? gitlabProject(o.stdout) : null;
            project = remote?.path ?? "";
            host = remote?.host ?? "";
          } catch { /* no origin: still searched for branches and commits */ }
          return { ...r, project, host };
        });
        this.scan = { at: Date.now(), root: this.config.reposRoot, repos };
        localStorage.setItem(SCAN_KEY, JSON.stringify(this.scan));
      } catch { /* the previous scan stays */ }
      this.scanning = null;
      cx.notify();
    })();
    return this.scanning;
  }

  saveRoot(cx) {
    this.update({ ...this.config, reposRoot: this.rootInput.value().trim() }, cx);
    this.scan = { at: 0, root: "", repos: [] };
    this.scanNow(cx);
  }

  add(cx) {
    const labels = this.labelsInput.value().split(",");
    const key = this.keyInput.value().replace(/\s+/g, "").toUpperCase();
    const next = addProject(this.config, key, labels);
    if (next === this.config) return;
    this.keyInput.set_value("");
    this.labelsInput.set_value("");
    this.settingsProject = key;
    this.adding = false;
    this.update(next, cx);
    this.syncProjectInputs();
    setShared(NAV, navAfterAdd(key));
  }


  readCache(project) {
    if (!project) return [];
    try { return JSON.parse(localStorage.getItem(cacheKey(project)) ?? "[]"); } catch { return []; }
  }

  filters() {
    const p = this.config.projects.find((x) => x.key === this.config.selected);
    if (!p) return null;
    return { project: p.key, labels: p.labels, statuses: this.config.statuses, types: this.config.types, sprint: this.config.sprint, mine: this.config.mine };
  }

  // One request at a time. A site without the sprint field is retried once without it.
  fetch(cx) {
    if (!this.filters()) return;
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    this.status = "loading";
    this.fetchedAt = Date.now(); // also after a failure: the timer must not hammer a broken acli
    const project = this.config.selected;
    cx.spawn(async (cx) => {
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const r = await exec("acli", searchArgs(this.filters(), this.sprintSupported), { timeout: 60000 });
          if (r.code === 0) {
            const tickets = parseTickets(r.stdout);
            localStorage.setItem(cacheKey(project), JSON.stringify(tickets));
            // The user may have switched project while this ran: the refetch queued by `again` shows theirs.
            if (this.config.selected === project) {
              this.tickets = tickets;
              const seen = [...new Set([...this.knownSprints, ...sprintNames(tickets)])];
              if (seen.length !== this.knownSprints.length) {
                this.knownSprints = seen;
                localStorage.setItem(sprintsKey(project), JSON.stringify(seen));
              }
              this.status = "ok";
              this.addStatuses(project, statusList(tickets));
              this.addTypes(project, typeList(tickets));
              this.discover(project, cx);
            }
            return;
          }
          const text = r.stderr || r.stdout;
          const kind = classifyError(text);
          if (kind === "no-sprint" && this.sprintSupported) {
            this.sprintSupported = false;
            localStorage.setItem(SPRINT_KEY, "false");
            continue;
          }
          this.status = kind === "auth" ? "auth" : "error";
          this.error = text.trim();
          return;
        }
      } catch (e) {
        // exec rejects when acli can't start; a bad JSON body lands here too.
        this.status = e instanceof SyntaxError || e?.message === "unexpected acli output" ? "error" : "missing";
        this.error = String(e?.message ?? e);
      } finally {
        this.busy = false;
        if (this.again) { this.again = false; this.fetch(cx); }
        cx.notify();
      }
    });
  }

  message(t, title, detail) {
    return v_flex().p(14).gap(6).child(div().text_color(t.foreground).child(title)).when(Boolean(detail), (e) => e.child(div().text_size(12).text_color(t.muted).child(detail)));
  }

  row(tk, t) {
    const color = tk.statusCategory === "done" ? t.done : tk.statusCategory === "indeterminate" ? t.working : t.idle;
    return v_flex().id(`tk-${tk.key}`).flex_none().px(12).py(8).gap(3).border_b(1).border_color(t.border).hover((s) => s.bg(t.hover)).cursor_pointer()
      .on_click((_e, cx) => this.showTicket(tk.key, cx))
      .child(h_flex().gap(8).items_center()
        .when(Boolean(tk.type), (e) => e.child(div().flex_none().px(6).py(1).rounded(4).bg(typeColor(tk, t)).text_size(11).text_color(t.background).child(tk.type)))
        .child(div().flex_none().text_size(12).text_color(t.dim).child(tk.key))
        .child(div().flex_1().min_w(0).truncate().child(tk.summary))
        .child(div().flex_none().px(6).py(1).rounded(4).border_1().border_color(color).text_size(11).text_color(color).child(tk.status))
        .child(div().id(`open-${tk.key}`).flex_none().size(22).flex().items_center().justify_center().rounded(5).cursor_pointer()
          .text_color(t.muted).hover((s) => s.bg(t.raised).text_color(t.foreground)).tooltip("Ouvrir dans Jira")
          .on_click((_e, cx) => { cx.stop_propagation(); this.openTicket(tk.key, cx); })
          .child(svg("mods/jira/open.svg").size(14))))
      .child(h_flex().gap(8).text_size(11).text_color(t.dim)
        .child(div().child(tk.assignee ?? "Non assigné"))
        .children(tk.labels.map((l) => div().px(5).rounded(4).bg(t.raised).child(l))));
  }

  // List or board: only a display choice, nothing to fetch again.
  setDisplay(display, cx) {
    this.config = { ...this.config, display };
    saveConfig(localStorage, this.config);
    cx.notify();
  }

  // The board: one column per status, a card per ticket; a click opens the ticket's sheet. Read-only (no moving cards: that would write to Jira).
  kanban(t) {
    const cols = kanbanColumns(this.tickets, this.knownStatuses, this.config.statuses);
    const dragging = this.drag?.started;
    return v_flex().flex_1().min_h(0)
      .when(Boolean(dragging), (e) => e.child(div().flex_none().px(12).py(4).text_size(11).text_color(t.muted).bg(t.raised).child(`Déplacement de ${this.drag.key} : relâche sur une colonne (Échap pour annuler)`)))
      .child(h_flex().id("jira-kanban").flex_1().min_h(0).p(12).gap(10).items_start().overflow_x_scroll()
        .children(cols.map((col) => {
          const color = col.category === "done" ? t.done : col.category === "indeterminate" ? t.working : t.idle;
          const target = dragging && this.over === col.id && this.drag.from !== col.id;
          return v_flex().id(`col-${col.id}`).flex_none().w(250).h_full().min_h(0).gap(8).p(4).rounded(8).border_1().border_color(target ? t.accent : t.surface).bg(target ? t.selected : t.surface)
            .on_mouse_move((_e, cx) => { if (this.drag) { this.drag.started = true; this.over = col.id; cx.notify(); } })
            .on_mouse_up("left", (_e, cx) => this.dropOn(col, cx))
            .child(h_flex().flex_none().gap(8).items_center().pb(6).border_b(2).border_color(color)
              .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().child(col.name))
              .child(div().flex_none().text_size(11).text_color(t.dim).child(String(col.tickets.length))))
            .child(v_flex().id(`cards-${col.id}`).flex_1().min_h(0).overflow_y_scrollbar().gap(6)
              .children(col.tickets.map((tk) => this.card(tk, t, col))));
        })));
  }

  // Released over a column other than the card's own: ask first, the status only changes when confirmed.
  dropOn(col, cx) {
    const d = this.drag;
    this.drag = null;
    this.over = null;
    cx.notify();
    this.suppressClick = Boolean(d?.started); // the release of a drag is not a click on the card
    if (!d?.started || d.from === col.id) return;
    openOverlay({ mod: "jira", kind: "dialog", modal: true, width: 460, height: 340, props: { move: { key: d.key, summary: d.summary, from: d.fromName, to: col.name } } });
  }

  card(tk, t, col) {
    return v_flex().id(`card-${tk.key}`).flex_none().p(8).gap(6).rounded(8).bg(t.raised).border_1().border_color(t.border).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { if (this.suppressClick) { this.suppressClick = false; return; } this.showTicket(tk.key, cx); })
      .on_mouse_down("left", () => { this.suppressClick = false; this.drag = { key: tk.key, summary: tk.summary, from: col.id, fromName: col.name, started: false }; })
      .child(h_flex().gap(6).items_center()
        .when(Boolean(tk.type), (e) => e.child(div().flex_none().px(5).rounded(4).bg(typeColor(tk, t)).text_size(10).text_color(t.background).child(tk.type)))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(tk.key))
        .child(div().id(`kopen-${tk.key}`).flex_none().size(20).flex().items_center().justify_center().rounded(5).cursor_pointer()
          .text_color(t.muted).hover((s) => s.bg(t.popover).text_color(t.foreground)).tooltip("Ouvrir dans Jira")
          .on_click((_e, cx) => { cx.stop_propagation(); this.openTicket(tk.key, cx); })
          .child(svg("mods/jira/open.svg").size(13))))
      .child(div().text_size(12).child(tk.summary))
      .child(h_flex().gap(6).flex_wrap().text_size(11).text_color(t.dim)
        .child(div().child(tk.assignee ?? "Non assigné"))
        .children(tk.labels.map((l) => div().px(5).rounded(4).bg(t.surface).child(l))));
  }

  body(t) {
    if (!this.config.projects.length) return this.message(t, "Aucun projet Jira suivi", "Ajoute un projet avec le + de la liste.");
    if (this.status === "auth") return this.message(t, "acli n'est pas authentifié", "Lance : acli jira auth login");
    if (this.status === "missing") return this.message(t, "acli est introuvable", this.error);
    if (this.status === "error") return this.message(t, "Erreur Jira", this.error);
    if (this.status === "loading" && !this.tickets.length) return this.message(t, "Chargement…");
    if (!this.tickets.length) return this.message(t, "Aucun ticket");
    if (this.config.display === "kanban") return this.kanban(t);
    return div().id("jira-list").flex_1().min_h(0).overflow_y_scrollbar().child(v_flex().children(this.tickets.map((tk) => this.row(tk, t))));
  }

  button(id, label, t, onClick, on = false) {
    return div().id(id).flex_none().h(26).px(9).flex().items_center().rounded(6).text_size(12).cursor_pointer()
      .border_1().border_color(on ? t.accent : t.border).bg(on ? t.selected : t.raised).text_color(on ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover)).on_click(onClick).child(label);
  }

  // multi: `current` is a list; picking toggles and keeps the menu open.
  dropdown(id, label, options, current, t, onPick, multi = false) {
    const open = this.menu === id;
    const chosen = (value) => (multi ? (value === null ? current.length === 0 : current.includes(value)) : value === current);
    return v_flex().id(`dd-box-${id}`).gap(3).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(this.button(`dd-${id}`, `${label} ▾`, t, (_e, cx) => { this.menu = open ? null : id; if (!open) this.handle.focus(); cx.notify(); }, open))
      .when(open, (e) => e.child(v_flex().p(3).gap(1).rounded(6).border_1().border_color(t.border).bg(t.popover).children(options.map(([value, text]) =>
        div().id(`${id}-${value ?? "none"}`).px(8).py(4).rounded(4).text_size(12).cursor_pointer()
          .bg(chosen(value) ? t.selected : t.popover).hover((s) => s.bg(t.hover)).truncate()
          .on_click((_e, cx) => onPick(value, cx)).child(multi && chosen(value) ? `✓ ${text}` : text)))));
  }

  filterBar(t) {
    const c = this.config;
    const sprintOptions = [["@active", "Sprint actif"], [null, "Tous les sprints"], ...this.knownSprints.map((n) => [n, n])];
    const sprintLabel = (sprintOptions.find(([v]) => v === c.sprint) ?? [0, c.sprint])[1];
    const nameOf = (id) => (id === OPEN ? "Tous sauf terminés" : this.knownStatuses.find((x) => x.id === id)?.name ?? id);
    const statusOptions = [[OPEN, "Tous sauf terminés"], ...this.knownStatuses.map((x) => [x.id, x.name]), ...c.statuses.filter((id) => id !== OPEN && !this.knownStatuses.some((x) => x.id === id)).map((id) => [id, id])];
    const statusLabel = c.statuses.length === 0 ? "Tous les statuts" : c.statuses.length === 1 ? nameOf(c.statuses[0]) : `${c.statuses.length} statuts`;
    const tnameOf = (id) => this.knownTypes.find((x) => x.id === id)?.name ?? id;
    const typeOptions = [[null, "Tous les types"], ...this.knownTypes.map((x) => [x.id, x.name]), ...c.types.filter((id) => !this.knownTypes.some((x) => x.id === id)).map((id) => [id, id])];
    const typeLabel = c.types.length === 0 ? "Tous les types" : c.types.length === 1 ? tnameOf(c.types[0]) : `${c.types.length} types`;
    return h_flex().flex_none().px(12).py(8).gap(8).items_start().flex_wrap().border_b(1).border_color(t.border)
      .when(this.sprintSupported, (e) => e.child(this.dropdown("sprint", sprintLabel, sprintOptions, c.sprint, t, (v, cx) => this.update({ ...c, sprint: v }, cx))))
      .child(this.dropdown("status", statusLabel, statusOptions, c.statuses, t, (id, cx) => this.update(toggleStatus(c, id), cx, id !== OPEN), true))
      .child(this.dropdown("type", typeLabel, typeOptions, c.types, t, (id, cx) => (id === null ? this.update({ ...c, types: [] }, cx) : this.update(toggleType(c, id), cx, true)), true))
      .child(this.button("mine", c.mine ? "Mes tickets" : "Tous les tickets", t, (_e, cx) => this.update({ ...c, mine: !c.mine }, cx), c.mine));
  }

  // The projects found in Jira that aren't followed yet: one click adds one.
  availableProjects(t) {
    const c = this.config;
    const followed = new Set(c.projects.map((p) => p.key));
    const left = this.available.filter((p) => !followed.has(p.key));
    return v_flex().gap(6).pt(6)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().text_size(11).text_color(t.dim).child("Projets disponibles dans Jira"))
        .child(this.button("projects-reload", this.availableState === "loading" ? "…" : "Actualiser", t, (_e, cx) => this.loadProjects(cx))))
      .when(this.availableState === "error", (e) => e.child(div().text_size(12).text_color(t.blocked).child(this.availableError)))
      .children(left.map((p) => h_flex().id(`avail-${p.key}`).gap(8).items_center().px(10).py(6).rounded(8).bg(t.raised).cursor_pointer()
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.settingsProject = p.key; this.adding = false; this.update(addProject(c, p.key, []), cx); this.syncProjectInputs(); setShared(NAV, navAfterAdd(p.key)); })
        .child(div().font_semibold().child(p.key))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(p.name))
        .child(div().text_size(12).text_color(t.accent).child("Ajouter"))))
      .when(left.length === 0 && this.availableState === "ok", (e) => e.child(div().text_size(12).text_color(t.muted).child("Tous les projets sont déjà suivis.")));
  }

  field(input, t) {
    return div().h(32).px(10).flex().items_center().rounded(8).border_1().border_color(t.border).bg(t.background).child(Input.new(input).h_full().flex_1().text_size(12).text_color(t.foreground));
  }

  generalTab(t) {
    const c = this.config;
    const found = this.scan.repos.length;
    return v_flex().gap(10)
      .child(div().text_size(11).text_color(t.dim).child("Dossier de tes dépôts git"))
      .child(this.field(this.rootInput, t))
      .child(div().text_size(11).text_color(t.muted).child("Un dossier qui contient tes dépôts, avec ou sans sous-dossiers (par exemple la même arborescence que sur GitLab). Pour chaque ticket, je cherche sa clé (AD-5…) dans les noms de branches, les messages de commits et les MRs de tous les dépôts trouvés : un projet Jira se rattache tout seul aux dépôts où sa clé apparaît, sans rien configurer par projet. Les MRs sont lues sur GitLab avec glab ; les branches distantes viennent de tes clones (à jour après un git fetch)."))
      .child(h_flex().gap(8).items_center()
        .child(this.button("root-save", "Enregistrer", t, (_e, cx) => this.saveRoot(cx), true))
        .child(this.button("root-rescan", this.scanning ? "Analyse…" : "Réanalyser", t, (_e, cx) => { this.scan = { ...this.scan, at: 0 }; this.scanNow(cx); }))
        .child(div().text_size(12).text_color(t.muted).child(c.reposRoot ? `${found} dépôt${found > 1 ? "s" : ""} trouvé${found > 1 ? "s" : ""}` : "Aucun dossier renseigné")))
      .child(div().pt(6).text_size(11).text_color(t.dim).child("Rafraîchissement automatique"))
      .child(h_flex().gap(6).children(REFRESH_CHOICES.map(([m, text]) =>
        this.button(`refresh-${m}`, text, t, (_e, cx) => this.update({ ...c, refreshMinutes: m }, cx), c.refreshMinutes === m))));
  }

  // --- Navigation (sidebar, fil d'Ariane, pages) ---------------------------------------------------
  // Publie la liste des projets pour la sidebar, seulement quand elle change.
  publishProjects() {
    if (checking()) return;
    const list = projectList(this.config, this.available);
    const json = JSON.stringify(list);
    if (json === this.lastPublished) return;
    this.lastPublished = json;
    setShared(PROJECTS_SHARED, list);
  }

  navState() {
    return normalizeNav(shared(NAV), this.config.projects);
  }

  // Met l'état local d'accord avec la navigation (écrite par la sidebar ou par un clic) : projet affiché, réglages, chargement.
  reconcile(nav, cx) {
    const json = JSON.stringify(nav);
    if (json !== this.lastNavJson) {
      this.lastNavJson = json;
      if (this.inPage) this.closeSheet(cx); // une autre vue demandée : la fiche ouverte dans la page se ferme
    }
    const c = this.config;
    if (nav.view === "project" && nav.key !== c.selected) this.update({ ...c, selected: nav.key, sprint: "@active", statuses: [], types: [] }, cx);
    if (nav.view === "project-settings" && this.settingsProject !== nav.key) { this.settingsProject = nav.key; this.syncProjectInputs(); }
    if (nav.view === "add" && this.availableState === "idle") this.loadProjects(cx);
  }

  closeSheet(cx) {
    this.inPage = false;
    this.detailKey = null;
    this.detail = null;
    this.history = [];
    setShared("jira.page", null);
    cx.notify();
  }

  // Fil d'Ariane de la page de droite ; `ticket` = la clé de la fiche ouverte dans la page, s'il y en a une.
  renderCrumbs(t, nav, ticket) {
    return h_flex().id("jira-crumbs").flex_none().px(14).pt(12).pb(4).gap(2).items_center().flex_wrap().text_size(12)
      .children(breadcrumbModel(nav, ticket).flatMap((c, i) => [
        ...(i > 0 ? [div().text_color(t.dim).child("›")] : []),
        c.nav
          ? div().id(`jira-crumb-${i}`).px(6).h(24).flex().items_center().rounded(5).text_color(t.muted).cursor_pointer()
            .hover((x) => x.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => { if (this.inPage) this.closeSheet(cx); setShared(NAV, c.nav); }).child(c.label)
          : div().px(6).h(24).flex().items_center().text_color(t.foreground).font_semibold().child(c.label),
      ]));
  }

  renderHome(t) {
    const none = this.config.projects.length === 0;
    return v_flex().p(20).gap(6)
      .child(div().text_size(15).font_semibold().child("Jira"))
      .child(div().text_size(12).text_color(t.dim).child(none ? "Aucun projet suivi. Ajoute-en un avec le + de la liste." : "Choisis un projet dans la liste."));
  }

  // Les tickets du projet choisi : barre d'outils (liste ou kanban, rafraîchir), filtres, puis la liste ou le tableau.
  renderProjectPage(t) {
    const c = this.config;
    return v_flex().flex_1().min_h(0)
      .child(h_flex().h(40).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1())
        .when(this.status === "loading", (e) => e.child(div().text_size(11).text_color(t.dim).child("…")))
        .child(this.button("view-list", "Liste", t, (_e, cx) => this.setDisplay("list", cx), c.display !== "kanban"))
        .child(this.button("view-kanban", "Kanban", t, (_e, cx) => this.setDisplay("kanban", cx), c.display === "kanban"))
        .child(this.button("refresh", "Rafraîchir", t, (_e, cx) => { this.discovered = null; this.fetch(cx); })))
      .child(this.filterBar(t))
      .child(this.body(t));
  }

  // Réglages d'un projet : ses libellés, ce que Jira en dit, et « Retirer ce projet ».
  renderProjectSettings(t, key) {
    const c = this.config;
    const p = c.projects.find((x) => x.key === key);
    if (!p) return this.renderHome(t);
    const info = this.available.find((x) => x.key === key);
    return v_flex().id("jira-project-settings").flex_1().min_h(0).overflow_y_scrollbar().p(14).gap(10)
      .child(div().text_size(15).font_semibold().child(`Réglages de ${key}`))
      .when(Boolean(info), (e) => e.child(div().text_size(12).text_color(t.muted).child(`${info.name}${info.name ? " · " : ""}ID Jira ${info.id}`)))
      .child(div().text_size(11).text_color(t.dim).child(`Libellés de ${key}`))
      .child(this.field(this.pLabels, t))
      .child(h_flex().gap(8)
        .child(this.button("save-project", "Enregistrer", t, (_e, cx) => this.saveProject(cx), true))
        .child(div().flex_1())
        .child(this.button(`rm-${key}`, "Retirer ce projet", t, (_e, cx) => {
          this.update(removeProject(c, key), cx);
          setShared(NAV, navAfterRemove(this.navState(), key));
          this.syncProjectInputs();
        })));
  }

  // Les réglages de Jira en général : dossier des dépôts, rafraîchissement automatique.
  renderGlobalSettings(t) {
    return v_flex().id("jira-settings").flex_1().min_h(0).overflow_y_scrollbar().p(14).gap(10)
      .child(div().text_size(15).font_semibold().child("Réglages de Jira"))
      .child(this.generalTab(t));
  }

  // Ajouter un projet : ceux que Jira te laisse voir (un clic), ou une clé saisie avec ses libellés.
  renderAddProject(t) {
    return v_flex().id("jira-add-project").flex_1().min_h(0).overflow_y_scrollbar().p(14).gap(10)
      .child(div().text_size(15).font_semibold().child("Ajouter un projet"))
      .child(this.availableProjects(t))
      .child(div().pt(6).text_size(11).text_color(t.dim).child("Ajouter un projet à la main"))
      .child(this.field(this.keyInput, t))
      .child(this.field(this.labelsInput, t))
      .child(h_flex().child(this.button("add", "Ajouter", t, (_e, cx) => this.add(cx), true)));
  }

  metaRow(t, label, value) {
    return h_flex().gap(10).text_size(12)
      .child(div().flex_none().w(96).text_color(t.dim).child(label))
      .child(div().flex_1().min_w(0).text_color(t.foreground).child(value));
  }

  // The parents above the open ticket, topmost first: a click opens that one in the same dialog.
  crumbs(t) {
    return h_flex().flex_none().px(14).py(6).gap(6).items_center().flex_wrap().border_b(1).border_color(t.border).bg(t.raised)
      .children(this.chain.flatMap((p, i) => [
        h_flex().id(`crumb-${p.key}`).gap(6).items_center().max_w(260).px(6).py(2).rounded(5).cursor_pointer().hover((s) => s.bg(t.hover))
          .tooltip(`${p.type} ${p.key} : ${p.summary}`)
          .on_click((_e, cx) => this.goTo(i, cx))
          .child(div().flex_none().px(5).rounded(4).bg(typeColor(p, t)).text_size(10).text_color(t.background).child(p.type))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(p.key))
          .child(div().min_w(0).truncate().text_size(11).text_color(t.muted).child(p.summary)),
        div().flex_none().text_size(11).text_color(t.dim).child("›"),
      ]));
  }

  // The local repositories tied to this ticket, declared by hand or found in git; a wrong one can be decoupled.
  linksSection(t) {
    const L = this.links;
    if (L.state === "idle") return div();
    const key = this.detailKey;
    const chip = (text, color) => div().flex_none().px(5).rounded(4).border_1().border_color(color).text_size(10).text_color(color).child(text);
    const tied = new Set(L.data.map((l) => l.repo));
    const small = (id, text, action) => div().id(id).flex_none().px(8).h(22).flex().items_center().rounded(5).border_1().border_color(t.border)
      .text_size(11).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(text);
    return v_flex().gap(4)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().text_size(11).text_color(t.dim).child(L.state === "loading" ? "Dépôts liés…" : `Dépôts liés (${L.data.length})`))
        .child(small("links-pick", L.pick ? "Annuler" : "+ Lier un dépôt", (_e, cx) => this.togglePick(cx))))
      .when(L.state === "ok" && L.data.length === 0, (e) => e.child(div().text_size(12).text_color(t.muted).child("Aucun dépôt lié à ce ticket.")))
      .children(L.data.map((l) => h_flex().id(`link-${l.workspace}-${l.repo}`).gap(8).items_center().px(8).py(4).rounded(6).bg(t.raised)
        .child(div().flex_1().min_w(0).truncate().text_size(12).tooltip(l.dir).child(l.repo))
        .child(chip(l.workspace, t.dim))
        .child(chip(sourceLabel(l.source), l.source === "declared" ? t.accent : t.idle))
        .child(small(`link-open-${l.workspace}-${l.repo}`, "Ouvrir", (_e, cx) => this.openLinked(cx, l)))
        .when(l.workspace === L.mine, (x) => x.child(small(`link-cut-${l.repo}`, "Découpler", (_e, cx) => this.changeLink(cx, unlinkArgs(l.repo, key)))))))
      .when(Boolean(L.pick), (e) => e.child(v_flex().gap(3).p(6).rounded(6).border_1().border_color(t.border)
        .child(div().text_size(11).text_color(t.dim).child("Dépôts du workspace courant"))
        .when(L.pick?.state === "loading", (x) => x.child(div().text_size(12).text_color(t.muted).child("Chargement…")))
        .when(L.pick?.state === "error", (x) => x.child(div().text_size(12).text_color(t.blocked).child(L.pick.error)))
        .children((L.pick?.repos ?? []).filter((r) => !tied.has(`${r.host}/${r.path}`)).map((r) =>
          h_flex().id(`pick-${r.host}-${r.path}`).px(8).h(26).items_center().rounded(5).cursor_pointer().hover((s) => s.bg(t.hover)).text_size(12)
            .on_click((_e, cx) => this.changeLink(cx, linkArgs(`${r.host}/${r.path}`, key)))
            .child(div().flex_1().min_w(0).truncate().child(`${r.host}/${r.path}`))))))
      .when(Boolean(L.error), (e) => e.child(div().text_size(12).text_color(t.blocked).child(L.error)));
  }

  devSection(t) {
    const dev = this.dev;
    if (dev.state === "idle") return div();
    const title = (text) => div().text_size(11).text_color(t.dim).child(text);
    if (dev.state === "norepo") return v_flex().gap(4).child(title("Développement")).child(div().text_size(12).text_color(t.muted).child(this.rootSet ? "Aucun dépôt git trouvé dans le dossier des dépôts (réglages ⚙ › Général)." : "Renseigne le dossier de tes dépôts dans les réglages (⚙ › Général) pour voir branches, commits et MRs."));
    const chip = (text, color) => div().flex_none().px(5).rounded(4).border_1().border_color(color).text_size(10).text_color(color).child(text);
    const mrColor = (m) => (m.state === "merged" ? t.done : m.state === "closed" ? t.blocked : t.working);
    const multi = new Set([...dev.branches, ...dev.commits, ...dev.mrs].map((x) => x.repo)).size > 1;
    const repoChip = (x) => (multi ? chip(x.repo, t.dim) : div());
    const none = !dev.branches.length && !dev.commits.length && !dev.mrs.length;
    return v_flex().gap(8).child(title(dev.state === "loading" ? "Développement…" : "Développement"))
      .when(dev.state === "ok" && none, (e) => e.child(div().text_size(12).text_color(t.muted).child("Aucune branche, commit ni MR avec cette clé.")))
      .when(dev.branches.length > 0, (e) => e.child(v_flex().gap(3).child(div().text_size(11).text_color(t.dim).child(`Branches (${dev.branches.length})`))
        .children(dev.branches.map((b) => h_flex().gap(6).items_center().px(8).py(4).rounded(6).bg(t.raised)
          .child(div().flex_1().min_w(0).truncate().text_size(12).child(b.name))
          .child(repoChip(b))
          .when(b.local, (x) => x.child(chip("local", t.accent)))
          .when(b.remote, (x) => x.child(chip("distante", t.idle)))))))
      .when(dev.mrs.length > 0, (e) => e.child(v_flex().gap(3).child(div().text_size(11).text_color(t.dim).child(`Merge requests (${dev.mrs.length})`))
        .children(dev.mrs.map((m) => h_flex().id(`mr-${m.iid}`).gap(8).items_center().px(8).py(5).rounded(6).bg(t.raised).cursor_pointer().hover((s) => s.bg(t.hover))
          .tooltip("Ouvrir la MR dans GitLab")
          .on_click((_e, cx) => cx.open_url(m.url))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(`!${m.iid}`))
          .child(div().flex_1().min_w(0).truncate().text_size(12).child(m.title))
          .child(repoChip(m))
          .when(m.draft, (x) => x.child(chip("brouillon", t.muted)))
          .child(chip(m.state === "opened" ? "ouverte" : m.state === "merged" ? "fusionnée" : m.state === "closed" ? "fermée" : m.state, mrColor(m)))))))
      .when(dev.commits.length > 0, (e) => e.child(v_flex().gap(3).child(div().text_size(11).text_color(t.dim).child(`Commits (${dev.commits.length})`))
        .children(dev.commits.map((c) => h_flex().gap(8).items_center().px(8).py(2).rounded(6).bg(t.raised)
          .child(div().flex_none().text_size(11).text_color(t.dim).child(c.short))
          .child(div().flex_1().min_w(0).truncate().text_size(12).child(c.subject))
          .child(repoChip(c))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(`${c.author} · ${shortDate(c.date).slice(0, 10)}`))
          .child(c.url
            ? div().id(`commit-open-${c.hash}`).flex_none().size(22).flex().items_center().justify_center().rounded(5).cursor_pointer()
              .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Ouvrir le commit dans GitLab")
              .on_click((_e, cx) => cx.open_url(c.url))
              .child(svg("mods/jira/open.svg").size(14))
            : div().flex_none().size(22))))))
      .children(dev.notes.map((n) => div().text_size(11).text_color(t.muted).child(n)));
  }

  renderDetail() {
    const t = theme();
    const d = this.detail;
    const top = this.inPage && this.config ? [this.renderCrumbs(t, this.navState(), this.detailKey)] : [];
    const shell = (...kids) => v_flex().id("jira-detail").size_full().min_h(0).bg(t.surface).text_color(t.foreground).text_size(13).children(kids);
    const head = h_flex().flex_none().h(40).px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .when(this.history.length > 0 || this.inPage, (e) => e.child(this.button("detail-back", this.history.length ? `← Retour (${this.history[this.history.length - 1].key})` : "← Liste", t, (_e, cx) => this.back(cx))))
      .child(div().text_size(12).text_color(t.dim).child(d ? `${d.key}${d.type ? ` · ${d.type}` : ""}` : this.detailKey))
      .child(div().flex_1())
      .when(!this.inPage, (e) => e
        .child(div().id("detail-expand").flex_none().size(26).flex().items_center().justify_center().rounded(6).cursor_pointer().border_1().border_color(t.border).bg(t.raised)
          .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Afficher dans tout le panneau")
          .on_click(() => this.expand())
          .child(svg("mods/jira/expand.svg").size(14)))
        .child(this.button("detail-close", "Fermer", t, () => closeOverlay(this.overlay))));
    if (this.detailState !== "ok") {
      const msg = this.detailState === "loading" ? this.message(t, "Chargement…")
        : this.detailState === "auth" ? this.message(t, "acli n'est pas authentifié", "Lance : acli jira auth login")
        : this.message(t, "Impossible de lire le ticket", this.detailError);
      return shell(...top, head, ...(this.chain.length ? [this.crumbs(t)] : []), msg);
    }
    const color = d.statusCategory === "done" ? t.done : d.statusCategory === "indeterminate" ? t.working : t.idle;
    const rows = [
      ["Assigné à", d.assignee ?? "Non assigné"], ["Rapporteur", d.reporter ?? "—"], ["Priorité", d.priority ?? "—"],
      ...(d.sprints.length ? [["Sprint", d.sprints.join(", ")]] : []),
      ["Libellés", d.labels.length ? d.labels.join(", ") : "—"],
      ["Créé le", shortDate(d.created) || "—"], ["Mis à jour le", shortDate(d.updated) || "—"],
    ];
    return shell(...top, head, ...(this.chain.length ? [this.crumbs(t)] : []),
      v_flex().id("detail-body").flex_1().min_h(0).overflow_y_scrollbar().p(14).gap(12)
        .child(h_flex().gap(10).items_start()
          .child(div().flex_1().min_w(0).text_size(16).font_semibold().child(d.summary))
          .child(div().flex_none().px(6).py(1).rounded(4).border_1().border_color(color).text_size(11).text_color(color).child(d.status)))
        .child(v_flex().gap(4).children(rows.map(([l, v]) => this.metaRow(t, l, v))))
        .when(this.children.length > 0, (e) => e.child(v_flex().gap(4)
          .child(div().text_size(11).text_color(t.dim).child(`Sous-tickets (${this.children.length})`))
          .children(this.children.map((c) => {
            const col = c.statusCategory === "done" ? t.done : c.statusCategory === "indeterminate" ? t.working : t.idle;
            return h_flex().id(`child-${c.key}`).gap(8).items_center().px(8).py(5).rounded(6).bg(t.raised).cursor_pointer().hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.goChild(c, cx))
              .child(div().flex_none().px(5).rounded(4).bg(typeColor(c, t)).text_size(10).text_color(t.background).child(c.type))
              .child(div().flex_none().text_size(11).text_color(t.dim).child(c.key))
              .child(div().flex_1().min_w(0).truncate().text_size(12).child(c.summary))
              .child(div().flex_none().px(6).rounded(4).border_1().border_color(col).text_size(10).text_color(col).child(c.status));
          }))))
        .child(this.linksSection(t))
        .child(this.devSection(t))
        .child(this.sessionsSection(t, d))
        .child(div().text_size(11).text_color(t.dim).child("Description"))
        .child(d.description
          ? v_flex().gap(0).children(d.description.split("\n").map((l) => div().min_h(18).child(l)))
          : div().text_size(12).text_color(t.muted).child("Pas de description."))
        .child(div().pt(6).text_size(11).text_color(t.dim).child(`Commentaires (${d.commentTotal || d.comments.length})`))
        .when(!d.comments.length, (e) => e.child(div().text_size(12).text_color(t.muted).child("Aucun commentaire.")))
        .children(d.comments.map((c) => v_flex().gap(4).p(10).rounded(8).bg(t.raised)
          .child(h_flex().gap(8).text_size(11).text_color(t.dim)
            .child(div().font_semibold().text_color(t.foreground).child(c.author ?? "Inconnu"))
            .child(div().child(shortDate(c.created))))
          .child(v_flex().children(c.body.split("\n").map((l) => div().min_h(18).child(l))))))
        .when(d.commentTotal > d.comments.length, (e) => e.child(div().text_size(12).text_color(t.muted).child(`${d.commentTotal - d.comments.length} autres commentaires sur Jira.`))),
      h_flex().flex_none().h(44).px(14).gap(8).items_center().justify_end().border_t(1).border_color(t.border)
        .child(this.button("detail-launch", "Lancer", t, () => this.openLaunch(d)))
        .child(this.button("detail-open", "Ouvrir dans Jira", t, (_e, cx) => this.openTicket(d.key, cx), true)));
  }

  // Les sessions lancées depuis ce ticket (« Lancer »), en cours ou terminées : une ligne chacune, avec « Revenir à la session » ou « Reprendre ».
  sessionsSection(t, d) {
    const list = sessionsFor(loadSessions(sharedStorage(shared, setShared)), d.key);
    if (!list.length) return div();
    const chip = (text, color) => div().flex_none().px(5).rounded(4).border_1().border_color(color).text_size(10).text_color(color).child(text);
    const all = terminals();
    return v_flex().gap(3).child(div().text_size(11).text_color(t.dim).child(`Sessions (${list.length})`))
      .children(list.map((r) => {
        const { state, terminal } = sessionState(r, all);
        const live = state === "live";
        return h_flex().gap(8).items_center().px(8).py(3).rounded(6).bg(t.raised)
          .child(chip(live ? "en cours" : "terminée", live ? t.working : t.idle))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(shortDate(r.date)))
          .child(div().flex_1().min_w(0).truncate().text_size(12).child(promptStart(r.prompt) || r.title || r.id))
          .child(live
            ? this.button(`session-back-${r.id}`, "Revenir à la session", t, () => this.backToSession(terminal))
            : r.agent === "claude" ? this.button(`session-resume-${r.id}`, "Reprendre", t, (_e, cx) => this.resume(r, cx)) : div());
      }));
  }

  // Relance en arrière-plan une session terminée : même conversation, même dossier, même label jira.ticket.
  resume(record, cx) {
    cx.spawn(async (cx) => {
      let r;
      try {
        const agent = (await knownAgents()).find((a) => a.key === record.agent && a.installed && a.run?.length);
        r = agent ? await resumeSession({ hc }, record, agent) : { ok: false, error: `${record.agent} n'est pas installé.` };
      } catch (e) {
        r = { ok: false, error: String(e?.message ?? e) };
      }
      if (!r.ok) notify({ title: `Impossible de reprendre ${record.ticket}`, body: r.error, level: "error" });
      cx.notify();
    });
  }

  openLaunch(d) {
    const ticket = { key: d.key, summary: d.summary, type: d.type, description: d.description };
    openOverlay({ mod: "jira", kind: "dialog", modal: true, width: 680, height: 600, props: { launch: { ticket, parent: d.parent ? { key: d.parent.key, summary: d.parent.summary } : null } } });
  }

  // Une session dans un onglet reprend le focus ; une session en arrière-plan s'ouvre par-dessus (peek).
  backToSession(session) {
    if (this.overlay) closeOverlay(this.overlay);
    if (panes().some((p) => p.terminal === session.address)) {
      run("layout.select", { stack: "apps", child: "herdr" }); // les onglets sont dans l'app Herdr, pas dans l'app Jira
      run("pane.focus", { terminal: session.address });
    } else run("terminal.peek", { terminal: session.address });
  }

  render(cx) {
    if (this.sidebar) return renderSide(theme(), shared(NAV) ?? { view: "home" }, Array.isArray(shared(PROJECTS_SHARED)) ? shared(PROJECTS_SHARED) : [], (view) => setShared(NAV, view));
    if (this.dialog) return this.dialog.render(theme());
    if (this.move) return this.renderMove();
    // The dialog's expand icon asks, through shared state, for the sheet to fill this pane (a request older than 10 s is stale).
    const req = shared("jira.page");
    if (req && req.id !== this.lastPageId && !this.overlay && Date.now() - req.id < 10000) { this.lastPageId = req.id; this.openPage(req, cx); }
    // A confirmed move (the confirmation dialog is another copy of the mod) asks this view to refresh, through shared state.
    const refresh = shared("jira.refresh");
    if (refresh && refresh.id !== this.lastRefreshId && !this.overlay && Date.now() - refresh.id < 10000) { this.lastRefreshId = refresh.id; this.fetch(cx); }
    // La navigation (sidebar, fil d'Ariane) : une valeur invalide est réécrite normalisée, puis l'état local la suit.
    const nav = this.overlay ? null : this.navState();
    if (nav) {
      if (JSON.stringify(shared(NAV) ?? null) !== JSON.stringify(nav)) setShared(NAV, nav);
      this.reconcile(nav, cx);
    }
    if (this.detailKey) return this.renderDetail();
    const t = theme();
    const page = nav.view === "project" ? this.renderProjectPage(t)
      : nav.view === "project-settings" ? this.renderProjectSettings(t, nav.key)
      : nav.view === "settings" ? this.renderGlobalSettings(t)
      : nav.view === "add" ? this.renderAddProject(t)
      : this.renderHome(t);
    return v_flex().id("jira").size_full().min_h(0).bg(t.surface).text_color(t.foreground).text_size(13).track_focus(this.handle)
      .on_mouse_down("left", (_e, cx) => { if (this.menu) { this.menu = null; cx.notify(); } })
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.drag) { this.drag = null; this.over = null; cx.stop_propagation(); cx.notify(); }
        else if (e.key === "escape" && this.menu) { this.menu = null; cx.stop_propagation(); cx.notify(); }
      })
      .on_mouse_up("left", (_e, cx) => { if (this.drag) { this.drag = null; this.over = null; cx.notify(); } })
      .child(this.renderCrumbs(t, nav, null))
      .child(page);
  }
}
