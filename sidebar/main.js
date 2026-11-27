import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, shared, setShared } from "herdr";

// Sidebar de l'app Jira : la liste des projets suivis. Elle ne lit aucune configuration (le stockage d'un mod est
// privé) : l'instance principale du mod `jira` publie `jira.projects` ; ici on lit cette liste et on écrit `jira.nav`.
const NAV = "jira.nav"; // { view: "home" | "project" | "project-settings" | "settings" | "add", key? }
const PROJECTS = "jira.projects"; // [{ key, name, labels }]

export default class JiraSidebar extends View {
  // Petit bouton icône (roue crantée, plus) : sans texte.
  iconButton(t, id, glyph, action) {
    return h_flex().id(id).size(28).flex_none().items_center().justify_center().rounded(8).text_size(15).text_color(t.muted)
      .cursor_pointer().hover((x) => x.bg(t.hover).text_color(t.foreground)).on_click(action).child(glyph);
  }

  render() {
    const t = theme();
    const nav = shared(NAV) ?? { view: "home" };
    const projects = Array.isArray(shared(PROJECTS)) ? shared(PROJECTS) : [];
    const go = (view) => setShared(NAV, view);
    const row = (p) => {
      const on = (nav.view === "project" || nav.view === "project-settings") && nav.key === p.key;
      return h_flex().id(`jp-${p.key}`).h(30).pl(10).pr(4).gap(6).items_center().rounded(8).text_size(13)
        .bg(on ? t.hover : "#00000000").text_color(on ? t.foreground : t.muted).hover((x) => x.bg(t.hover).text_color(t.foreground))
        .child(h_flex().id(`jp-${p.key}-open`).flex_1().min_w(0).h_full().items_center().gap(8).cursor_pointer()
          .on_click(() => go({ view: "project", key: p.key }))
          .child(div().flex_none().font_semibold().child(p.key))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(p.name ?? "")))
        .child(this.iconButton(t, `jp-${p.key}-gear`, "⚙", () => go({ view: "project-settings", key: p.key })));
    };
    return v_flex().id("jira-side").size_full().min_h(0).p(8).gap(6).text_color(t.foreground)
      .child(h_flex().h(34).px(6).gap(2).items_center()
        .child(h_flex().id("jira-side-title").flex_1().min_w(0).h(28).px(6).items_center().rounded(8).text_size(14).font_semibold()
          .cursor_pointer().hover((x) => x.bg(t.hover)).on_click(() => go({ view: "home" })).child("Jira"))
        .child(this.iconButton(t, "jira-side-gear", "⚙", () => go({ view: "settings" })))
        .child(this.iconButton(t, "jira-side-plus", "+", () => go({ view: "add" }))))
      .child(v_flex().id("jira-side-list").flex_1().min_h(0).overflow_y_scrollbar().gap(2)
        .children(projects.map(row))
        .when(projects.length === 0, (el) => el.child(div().px(10).text_size(12).text_color(t.dim).child("aucun projet suivi"))));
  }
}
