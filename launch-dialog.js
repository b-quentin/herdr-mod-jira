import { div } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea } from "gpui-base";
import { hc, exec, closeOverlay, knownAgents, shared, setShared } from "herdr";
import { buildPrompt, sessionName, startSession, newConversationId } from "./launch.js";
import { addSession, sessionRecord, sharedStorage } from "./sessions.js";
import { currentArgs, findCurrentArgs, callAdmiral } from "./links.js";

// La fenêtre de lancement d'une session d'agent depuis un ticket (`props.launch` du mod `jira`) : l'agent, le prompt modifiable,
// « Lancer ». Le lancement lui-même (hc run --bg) est dans launch.js ; ici on charge le contexte du prompt et on affiche.

// Les dépôts rattachés à CE ticket (niveau ticket), sans doublon : [{ repo, dir }].
const ticketRepos = (links, key) => {
  const seen = new Set();
  return links.filter((l) => l.kind === "ticket" && l.key === key && !seen.has(l.repo) && seen.add(l.repo)).map((l) => ({ repo: l.repo, dir: l.dir }));
};

export class LaunchDialog {
  // `given` : { launch: { ticket: { key, summary, type, description }, parent: { key, summary } | null }, overlay }.
  // Les états de saisie se créent ici (init) : jamais dans render.
  constructor(given, deps, cx) {
    this.ticket = given.launch.ticket;
    this.parent = given.launch.parent;
    this.overlay = given.overlay;
    this.admiralExec = deps.admiralExec;
    this.state = "loading"; // loading | ready | launching | error
    this.error = "";
    this.agents = [];
    this.agent = null; // la clé de l'agent choisi
    this.workspace = "";
    this.prompt = TextareaState.new({ placeholder: "Le premier message de l'agent", rows: 14 });
    this.load(cx);
  }

  load(cx) {
    cx.spawn(async (cx) => {
      try {
        const current = await callAdmiral(this.admiralExec, currentArgs());
        if (!current.ok) throw new Error(current.error.message);
        this.workspace = current.data.path;
        const found = await callAdmiral(this.admiralExec, findCurrentArgs(this.ticket.key));
        const repos = found.ok ? ticketRepos(found.data, this.ticket.key) : [];
        let parent = null;
        if (this.parent?.key) {
          const up = await callAdmiral(this.admiralExec, findCurrentArgs(this.parent.key));
          parent = { ...this.parent, repos: up.ok ? ticketRepos(up.data, this.parent.key).map((r) => r.repo) : [] };
        }
        const agents = (await knownAgents()).filter((a) => a.installed && a.run?.length);
        if (agents.length === 0) throw new Error("Aucun agent installé.");
        agents.sort((a, b) => (b.key === "claude") - (a.key === "claude"));
        this.agents = agents;
        this.agent = agents[0].key;
        this.prompt.set_value(buildPrompt({ ticket: this.ticket, parent, repos, workspace: this.workspace }));
        this.state = "ready";
      } catch (e) {
        this.state = "error";
        this.error = String(e?.message ?? e);
      }
      cx.notify();
    });
  }

  launch(cx) {
    if (this.state !== "ready" && this.state !== "error") return;
    const agent = this.agents.find((a) => a.key === this.agent);
    const prompt = this.prompt.value().trim();
    if (!agent || !this.workspace) return;
    if (!prompt) { this.state = "error"; this.error = "Le prompt est vide."; cx.notify(); return; }
    this.state = "launching";
    this.error = "";
    cx.notify();
    const conversation = newConversationId();
    cx.spawn(async (cx) => {
      let r;
      try {
        // Pas de setTimeout dans un mod : l'attente passe par `sleep`.
        r = await startSession(
          { hc, sleep: (ms) => exec("sleep", [String(ms / 1000)]) },
          { name: sessionName(this.ticket.key, conversation), key: this.ticket.key, title: this.ticket.summary, cwd: this.workspace, agent, prompt, conversation },
        );
      } catch (e) {
        r = { ok: false, error: String(e?.message ?? e) };
      }
      if (r.ok) {
        // La session est enregistrée une fois lancée : elle restera dans la fiche du ticket après sa fermeture.
        addSession(sharedStorage(shared, setShared), sessionRecord({ id: conversation, ticket: this.ticket.key, title: this.ticket.summary, agent: agent.key, cwd: this.workspace, prompt, now: new Date().toISOString() }));
        closeOverlay(this.overlay);
        return;
      }
      this.state = "error";
      this.error = r.error;
      cx.notify();
    });
  }

  button(t, id, label, onClick, on = false) {
    return div().id(id).flex_none().h(26).px(9).flex().items_center().rounded(6).text_size(12).cursor_pointer()
      .border_1().border_color(on ? t.accent : t.border).bg(on ? t.selected : t.raised).text_color(on ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover)).on_click(onClick).child(label);
  }

  render(t) {
    const ready = this.agents.length > 0;
    return v_flex().id("jira-launch").size_full().bg(t.surface).text_color(t.foreground).text_size(13).p(16).gap(10)
      .child(div().text_size(15).font_semibold().child(`Lancer une session pour ${this.ticket.key}`))
      .child(div().text_size(12).text_color(t.muted).child(this.ticket.summary))
      .when(this.state === "loading", (e) => e.child(div().text_size(12).text_color(t.dim).child("Chargement du contexte…")))
      .when(ready, (e) => e
        .child(h_flex().gap(6).items_center().flex_wrap()
          .child(div().text_size(11).text_color(t.dim).child("Agent"))
          .children(this.agents.map((a) => this.button(t, `agent-${a.key}`, a.name, (_e, cx) => { this.agent = a.key; cx.notify(); }, a.key === this.agent))))
        .child(Textarea.new(this.prompt).h(360).px(10).py(8).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.5).text_color(t.foreground))
        .child(div().text_size(11).text_color(t.dim).child(`La session démarre en arrière-plan dans ${this.workspace}.`)))
      .when(this.state === "error", (e) => e.child(v_flex().gap(4).p(8).rounded(6).border_1().border_color(t.blocked)
        .child(div().text_size(11).font_semibold().text_color(t.blocked).child("Le lancement a échoué"))
        .child(v_flex().id("launch-error").max_h(90).overflow_y_scrollbar().text_size(12)
          .children(this.error.split("\n").filter((l) => l.trim()).map((l) => div().child(l))))))
      .child(div().flex_1())
      .child(h_flex().gap(8).justify_end()
        .child(this.button(t, "launch-cancel", "Annuler", () => closeOverlay(this.overlay)))
        .when(ready, (e) => e.child(this.button(t, "launch-ok", this.state === "launching" ? "Lancement…" : "Lancer", (_e, cx) => this.launch(cx), true))));
  }
}
