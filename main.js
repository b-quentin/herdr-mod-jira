import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, theme, checking, notify, openOverlay, closeOverlay, props, home } from "herdr";
import { searchArgs, parseTickets, sprintNames, statusList, mergeStatuses, typeList, mergeTypes, discoverArgs, projectsArgs, parseProjects, openArgs, detailArgs, ancestorArgs, childrenArgs, parseDetail, shortDate, classifyError, OPEN } from "./jira.js";
import { REFS_ARGS, COMMITS_FORMAT, parseRefs, parseCommits, mergeCommits, keepKeyed, gitlabProject, mrsPath, branchesPath, parseMrs, parseRemoteBranches, mergeBranches, expandHome, parseGitlabInput, repoFlag, mrsSearchPath, mrCommitsPath, mergeMrs, parseGitlabCommits } from "./dev.js";
import { loadConfig, saveConfig, addProject, removeProject, toggleStatus, toggleType, updateProject } from "./config.js";

const SPRINT_KEY = "sprintSupported";
const cacheKey = (project) => `cache:${project}`;
const sprintsKey = (project) => `sprints:${project}`;
const statusesKey = (project) => `statuses:${project}`;
const typesKey = (project) => `types:${project}`;
const PROJECTS_KEY = "projects:list";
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
    if (given?.ticket) return this.initDetail(given, cx);
    this.config = loadConfig(localStorage);
    this.sprintSupported = localStorage.getItem(SPRINT_KEY) !== "false";
    this.status = "idle"; // idle | loading | ok | auth | missing | error
    this.error = "";
    this.tickets = this.readCache(this.config.selected);
    this.busy = false;
    this.again = false;
    this.fetchedAt = 0;
    // Views with different props get separate storage: open this mod with no props.
    this.view = "list"; // list | settings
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
    this.settingsTab = "general";
    this.settingsProject = this.config.selected;
    this.adding = false;
    this.pLabels = InputState.new({ placeholder: "Libellés, séparés par des virgules (facultatif)" });
    this.pGitlab = InputState.new({ placeholder: "Dépôt GitLab : groupe/projet ou URL (pour les MRs)" });
    this.pRepo = InputState.new({ placeholder: "Dépôt local : ~/projets/app (facultatif, pour les commits)" });
    for (const input of [this.pLabels, this.pGitlab, this.pRepo]) input.on("submit", (_e, cx) => this.saveProject(cx));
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
  }

  initDetail(props, cx) {
    this.overlay = props.overlay;
    this.sprint = props.sprint !== false;
    this.repos = props.projects ?? {}; // Jira project key -> { repo: local clone, gitlab }
    this.chain = []; // the ticket's ancestors, topmost first, shown above it
    this.loadDetail(props.ticket, null, cx);
  }

  // Shows one ticket in the dialog. `known`: its ancestors when they're already known (we came from one of them).
  loadDetail(key, known, cx) {
    this.detailKey = key;
    this.detail = null;
    this.detailState = "loading"; // loading | ok | auth | error
    this.detailError = "";
    this.children = []; // the tickets under this one, read after the sheet
    this.dev = { state: "idle", branches: [], commits: [], mrs: [], notes: [], cwd: "" }; // branches, commits and MRs, read after the sheet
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

  // Branches, commits and merge requests whose name or message has the ticket's key: git in the local clone (if any), glab for GitLab.
  // Each step that fails adds a note and the others still show.
  loadDev(key, cx) {
    const cfg = this.repos[key.split("-")[0].toUpperCase()] ?? {};
    const dir = expandHome(cfg.repo ?? "", home());
    const configured = parseGitlabInput(cfg.gitlab);
    const dev = { state: dir || configured ? "loading" : "norepo", branches: [], commits: [], mrs: [], notes: [], cwd: dir, glabRepo: configured ? repoFlag(configured) : "" };
    this.dev = dev;
    if (dev.state === "norepo") return;
    const alive = () => this.detailKey === key && this.dev === dev;
    const first = (e) => String(e?.message ?? e).split("\n")[0];
    const git = async (args) => {
      const r = await exec("git", args, { cwd: dir, timeout: 30000 });
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
      return r.stdout;
    };
    cx.spawn(async (cx) => {
      let remote = configured;
      if (dir) {
        try {
          dev.branches = parseRefs(await git(REFS_ARGS), key);
          let found = keepKeyed(parseCommits(await git(["log", "--all", "-i", `--grep=${key}`, COMMITS_FORMAT, "-n", "100", "--"])), key);
          if (dev.branches.length) {
            let base = "main";
            try { base = (await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).trim() || base; } catch { /* no origin/HEAD: main */ }
            const refs = dev.branches.map((b) => (b.local ? b.name : `origin/${b.name}`));
            try { found = [...found, ...parseCommits(await git(["log", ...refs, "--not", base, COMMITS_FORMAT, "-n", "50", "--"]))]; } catch { /* base branch missing: only the messages */ }
          }
          dev.commits = mergeCommits(found);
        } catch (e) { dev.notes.push(`git : ${first(e)}`); }
        if (!remote) {
          try { remote = gitlabProject(await git(["remote", "get-url", "origin"])); } catch { /* no origin */ }
        }
      }
      if (!alive()) return;
      cx.notify();
      if (remote) {
        dev.glabRepo = repoFlag(remote);
        const glab = async (path) => {
          const r = await exec("glab", ["api", ...(remote.host ? ["--hostname", remote.host] : []), path], { ...(dir ? { cwd: dir } : {}), timeout: 30000 });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
          return r.stdout;
        };
        // The search finds old tickets' MRs (title, description); the recent list finds those named only by their branch.
        const [search, recent, names] = await Promise.allSettled([glab(mrsSearchPath(remote, key)), glab(mrsPath(remote)), glab(branchesPath(remote, key))]);
        const lists = [];
        let failure = null;
        for (const r of [search, recent]) {
          try { if (r.status === "rejected") throw r.reason; lists.push(parseMrs(r.value, key)); } catch (e) { failure = e; }
        }
        if (!lists.length) dev.notes.push(`GitLab : ${first(failure)}`);
        dev.mrs = mergeMrs(...lists);
        try { if (names.status === "fulfilled") dev.branches = mergeBranches(dev.branches, parseRemoteBranches(names.value)); } catch { /* the MRs note is enough */ }
        if (!dir && dev.mrs.length) {
          // No local clone: the commits of the first MRs stand in for it.
          const got = await Promise.allSettled(dev.mrs.slice(0, 5).map((m) => glab(mrCommitsPath(remote, m.iid))));
          dev.commits = mergeCommits(...got.map((g) => { try { return g.status === "fulfilled" ? parseGitlabCommits(g.value) : []; } catch { return []; } }));
        }
      } else if (!dev.notes.length) dev.notes.push("Aucun dépôt GitLab connu : renseigne-le dans les réglages pour voir les MRs.");
      if (!alive()) return;
      dev.state = "ok";
      cx.notify();
    });
  }

  openMr(iid, cx) {
    cx.spawn(async () => {
      try {
        const args = ["mr", "view", String(iid), "--web", ...(this.dev.glabRepo ? ["-R", this.dev.glabRepo] : [])];
        const r = await exec("glab", args, { ...(this.dev.cwd ? { cwd: this.dev.cwd } : {}), timeout: 20000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
      } catch (e) {
        notify({ title: `Impossible d'ouvrir la MR !${iid}`, body: String(e?.message ?? e), level: "error" });
      }
    });
  }

  // Opens a ticket from the list under the open one: the open one becomes its last parent.
  goChild(child, cx) {
    const d = this.detail;
    if (!d) return;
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
    if (target) this.loadDetail(target.key, this.chain.slice(0, index), cx);
  }

  // The list row opens the ticket's sheet in a dialog (the same mod, given the ticket as props).
  showTicket(key) {
    openOverlay({ mod: "jira", kind: "dialog", width: 640, height: 520, props: { ticket: key, sprint: this.sprintSupported, projects: Object.fromEntries(this.config.projects.filter((p) => p.repo || p.gitlab).map((p) => [p.key, { repo: p.repo ?? "", gitlab: p.gitlab ?? "" }])) } });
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
    this.pGitlab.set_value(p?.gitlab ?? "");
    this.pRepo.set_value(p?.repo ?? "");
  }

  saveProject(cx) {
    const p = this.editedProject();
    if (!p) return;
    this.update(updateProject(this.config, p.key, { labels: this.pLabels.value().split(","), gitlab: this.pGitlab.value(), repo: this.pRepo.value() }), cx);
  }

  chooseProject(key, cx) {
    this.settingsProject = key;
    this.adding = false;
    this.menu = null;
    this.syncProjectInputs();
    cx.notify();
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
      .on_click((_e, _cx) => this.showTicket(tk.key))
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

  body(t) {
    if (!this.config.projects.length) return this.message(t, "Aucun projet Jira configuré", "Ouvre les réglages pour ajouter un projet.");
    if (this.status === "auth") return this.message(t, "acli n'est pas authentifié", "Lance : acli jira auth login");
    if (this.status === "missing") return this.message(t, "acli est introuvable", this.error);
    if (this.status === "error") return this.message(t, "Erreur Jira", this.error);
    if (this.status === "loading" && !this.tickets.length) return this.message(t, "Chargement…");
    if (!this.tickets.length) return this.message(t, "Aucun ticket");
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
      .child(this.dropdown("project", c.selected ?? "Projet", c.projects.map((p) => [p.key, p.key]), c.selected, t, (key, cx) => this.update({ ...c, selected: key, sprint: "@active", statuses: [], types: [] }, cx)))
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
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.settingsProject = p.key; this.adding = false; this.update(addProject(c, p.key, []), cx); this.syncProjectInputs(); })
        .child(div().font_semibold().child(p.key))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(p.name))
        .child(div().text_size(12).text_color(t.accent).child("Ajouter"))))
      .when(left.length === 0 && this.availableState === "ok", (e) => e.child(div().text_size(12).text_color(t.muted).child("Tous les projets sont déjà suivis.")));
  }

  settings(t) {
    const tab = (id, label) => this.button(`tab-${id}`, label, t, (_e, cx) => { this.settingsTab = id; this.menu = null; cx.notify(); }, this.settingsTab === id);
    return v_flex().id("jira-settings").flex_1().min_h(0).overflow_y_scrollbar().p(12).gap(10)
      .child(h_flex().gap(6).child(tab("general", "Général")).child(tab("projects", "Projets")))
      .child(this.settingsTab === "projects" ? this.projectsTab(t) : this.generalTab(t));
  }

  field(input, t) {
    return div().h(32).px(10).flex().items_center().rounded(8).border_1().border_color(t.border).bg(t.background).child(Input.new(input).h_full().flex_1().text_size(12).text_color(t.foreground));
  }

  generalTab(t) {
    const c = this.config;
    return v_flex().gap(10)
      .child(div().text_size(11).text_color(t.dim).child("Rafraîchissement automatique"))
      .child(h_flex().gap(6).children(REFRESH_CHOICES.map(([m, text]) =>
        this.button(`refresh-${m}`, text, t, (_e, cx) => this.update({ ...c, refreshMinutes: m }, cx), c.refreshMinutes === m))));
  }

  // Pick a followed project and edit it; "+ Ajouter un projet" opens the list of Jira's projects.
  projectsTab(t) {
    const c = this.config;
    const p = this.editedProject();
    const label = (text) => div().text_size(11).text_color(t.dim).child(text);
    const hint = (text) => div().text_size(11).text_color(t.muted).child(text);
    // Name and numeric id come from the list of Jira projects (loaded when the settings open).
    const info = p ? this.available.find((x) => x.key === p.key) : null;
    return v_flex().gap(10)
      .child(h_flex().gap(8).items_start().flex_wrap()
        .child(this.dropdown("sproject", p?.key ?? "Aucun projet", c.projects.map((x) => [x.key, x.key]), p?.key, t, (key, cx) => this.chooseProject(key, cx)))
        .child(this.button("add-toggle", "+ Ajouter un projet", t, (_e, cx) => { this.adding = !this.adding; this.menu = null; cx.notify(); }, this.adding)))
      .when(!this.adding && Boolean(p) && Boolean(info), (e) => e.child(div().text_size(12).text_color(t.muted).child(`${info.name}${info.name ? " · " : ""}ID Jira ${info.id}`)))
      .when(this.adding, (e) => e.child(v_flex().gap(8)
        .child(this.availableProjects(t))
        .child(div().pt(6).text_size(11).text_color(t.dim).child("Ajouter un projet à la main"))
        .child(this.field(this.keyInput, t))
        .child(this.field(this.labelsInput, t))
        .child(h_flex().child(this.button("add", "Ajouter", t, (_e, cx) => this.add(cx), true)))))
      .when(!this.adding && !p, (e) => e.child(div().text_size(12).text_color(t.muted).child("Aucun projet suivi. Ajoutes-en un.")))
      .when(!this.adding && Boolean(p), (e) => e.child(v_flex().gap(8)
        .child(label(`Libellés de ${p.key}`)).child(this.field(this.pLabels, t))
        .child(label("Dépôt local (commits, branches locales)")).child(this.field(this.pRepo, t))
        .child(hint("Le plus simple : indique seulement le dépôt local. Le dépôt GitLab (MRs, branches distantes) est alors déduit automatiquement de son remote git, sans rien renseigner de plus."))
        .child(label("Dépôt GitLab (MRs, branches distantes)")).child(this.field(this.pGitlab, t))
        .child(hint("Facultatif si le dépôt local est renseigné. À remplir seul si tu n'as pas de clone sur cette machine : groupe/projet ou URL du dépôt, tu verras alors les MRs et les branches distantes, mais pas les commits locaux."))
        .child(h_flex().gap(8)
          .child(this.button("save-project", "Enregistrer", t, (_e, cx) => this.saveProject(cx), true))
          .child(div().flex_1())
          .child(this.button(`rm-${p.key}`, "Retirer ce projet", t, (_e, cx) => { this.update(removeProject(c, p.key), cx); this.syncProjectInputs(); })))));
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

  devSection(t) {
    const dev = this.dev;
    if (dev.state === "idle") return div();
    const title = (text) => div().text_size(11).text_color(t.dim).child(text);
    if (dev.state === "norepo") return v_flex().gap(4).child(title("Développement")).child(div().text_size(12).text_color(t.muted).child("Renseigne le dépôt GitLab (et si tu veux le dépôt local) de ce projet dans les réglages (⚙) pour voir branches, commits et MRs."));
    const chip = (text, color) => div().flex_none().px(5).rounded(4).border_1().border_color(color).text_size(10).text_color(color).child(text);
    const mrColor = (m) => (m.state === "merged" ? t.done : m.state === "closed" ? t.blocked : t.working);
    const none = !dev.branches.length && !dev.commits.length && !dev.mrs.length;
    return v_flex().gap(8).child(title(dev.state === "loading" ? "Développement…" : "Développement"))
      .when(dev.state === "ok" && none, (e) => e.child(div().text_size(12).text_color(t.muted).child("Aucune branche, commit ni MR avec cette clé.")))
      .when(dev.branches.length > 0, (e) => e.child(v_flex().gap(3).child(div().text_size(11).text_color(t.dim).child(`Branches (${dev.branches.length})`))
        .children(dev.branches.map((b) => h_flex().gap(6).items_center().px(8).py(4).rounded(6).bg(t.raised)
          .child(div().flex_1().min_w(0).truncate().text_size(12).child(b.name))
          .when(b.local, (x) => x.child(chip("local", t.accent)))
          .when(b.remote, (x) => x.child(chip("distante", t.idle)))))))
      .when(dev.mrs.length > 0, (e) => e.child(v_flex().gap(3).child(div().text_size(11).text_color(t.dim).child(`Merge requests (${dev.mrs.length})`))
        .children(dev.mrs.map((m) => h_flex().id(`mr-${m.iid}`).gap(8).items_center().px(8).py(5).rounded(6).bg(t.raised).cursor_pointer().hover((s) => s.bg(t.hover))
          .tooltip("Ouvrir la MR dans GitLab")
          .on_click((_e, cx) => this.openMr(m.iid, cx))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(`!${m.iid}`))
          .child(div().flex_1().min_w(0).truncate().text_size(12).child(m.title))
          .when(m.draft, (x) => x.child(chip("brouillon", t.muted)))
          .child(chip(m.state === "opened" ? "ouverte" : m.state === "merged" ? "fusionnée" : m.state === "closed" ? "fermée" : m.state, mrColor(m)))))))
      .when(dev.commits.length > 0, (e) => e.child(v_flex().gap(3).child(div().text_size(11).text_color(t.dim).child(`Commits (${dev.commits.length})`))
        .children(dev.commits.map((c) => h_flex().gap(8).items_center().px(8).py(4).rounded(6).bg(t.raised)
          .child(div().flex_none().text_size(11).text_color(t.dim).child(c.short))
          .child(div().flex_1().min_w(0).truncate().text_size(12).child(c.subject))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(`${c.author} · ${shortDate(c.date).slice(0, 10)}`))))))
      .children(dev.notes.map((n) => div().text_size(11).text_color(t.muted).child(n)));
  }

  renderDetail() {
    const t = theme();
    const d = this.detail;
    const shell = (...kids) => v_flex().id("jira-detail").size_full().min_h(0).bg(t.surface).text_color(t.foreground).text_size(13).children(kids);
    const head = h_flex().flex_none().h(40).px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .child(div().text_size(12).text_color(t.dim).child(d ? `${d.key}${d.type ? ` · ${d.type}` : ""}` : this.detailKey))
      .child(div().flex_1())
      .child(this.button("detail-close", "Fermer", t, () => closeOverlay(this.overlay)));
    if (this.detailState !== "ok") {
      const msg = this.detailState === "loading" ? this.message(t, "Chargement…")
        : this.detailState === "auth" ? this.message(t, "acli n'est pas authentifié", "Lance : acli jira auth login")
        : this.message(t, "Impossible de lire le ticket", this.detailError);
      return shell(head, ...(this.chain.length ? [this.crumbs(t)] : []), msg);
    }
    const color = d.statusCategory === "done" ? t.done : d.statusCategory === "indeterminate" ? t.working : t.idle;
    const rows = [
      ["Assigné à", d.assignee ?? "Non assigné"], ["Rapporteur", d.reporter ?? "—"], ["Priorité", d.priority ?? "—"],
      ...(d.sprints.length ? [["Sprint", d.sprints.join(", ")]] : []),
      ["Libellés", d.labels.length ? d.labels.join(", ") : "—"],
      ["Créé le", shortDate(d.created) || "—"], ["Mis à jour le", shortDate(d.updated) || "—"],
    ];
    return shell(head, ...(this.chain.length ? [this.crumbs(t)] : []),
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
        .child(this.devSection(t))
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
        .child(this.button("detail-open", "Ouvrir dans Jira", t, (_e, cx) => this.openTicket(d.key, cx), true)));
  }

  render() {
    if (this.detailKey) return this.renderDetail();
    const t = theme();
    const settings = this.view === "settings";
    const c = this.config;
    return v_flex().id("jira").size_full().min_h(0).bg(t.surface).text_color(t.foreground).text_size(13).track_focus(this.handle)
      .on_mouse_down("left", (_e, cx) => { if (this.menu) { this.menu = null; cx.notify(); } })
      .on_key_down((e, cx) => { if (e.key === "escape" && this.menu) { this.menu = null; cx.stop_propagation(); cx.notify(); } })
      .child(h_flex().h(40).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child(settings ? "Jira · Réglages" : "Jira"))
        .child(div().flex_1())
        .when(this.status === "loading", (e) => e.child(div().text_size(11).text_color(t.dim).child("…")))
        .when(!settings && Boolean(c.selected), (e) => e.child(this.button("refresh", "Rafraîchir", t, (_e, cx) => { this.discovered = null; this.fetch(cx); })))
        .child(this.button("gear", settings ? "Retour" : "⚙", t, (_e, cx) => { this.view = settings ? "list" : "settings"; this.menu = null; if (!settings) this.syncProjectInputs(); if (!settings && this.availableState !== "ok") this.loadProjects(cx); cx.notify(); }, settings)))
      .when(!settings && c.projects.length > 0, (e) => e.child(this.filterBar(t)))
      .child(settings ? this.settings(t) : this.body(t));
  }
}
