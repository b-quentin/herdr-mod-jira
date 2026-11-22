import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig, saveConfig, addProject, removeProject } from "./config.js";

const mem = (init = {}) => { const m = { ...init }; return { getItem: (k) => m[k] ?? null, setItem: (k, v) => { m[k] = v; }, m }; };
const defaults = { projects: [], selected: null, statuses: [], types: [], sprint: "@active", mine: true, refreshMinutes: 0 };

test("loadConfig: defaults on empty storage", () => {
  assert.deepEqual(loadConfig(mem()), defaults);
});
test("loadConfig: defaults on corrupted JSON", () => {
  assert.deepEqual(loadConfig(mem({ config: "{not json" })), defaults);
});
test("save then load round-trips", () => {
  const s = mem();
  const c = addProject(defaults, "ad", ["DevOps"]);
  saveConfig(s, c);
  assert.deepEqual(loadConfig(s), c);
});
test("addProject: normalizes key and labels, selects first project", () => {
  const c = addProject(defaults, " ab ", [" DevOps ", "", "DevOps"]);
  assert.deepEqual(c.projects, [{ key: "AB", labels: ["DevOps"] }]);
  assert.equal(c.selected, "AB");
});
test("addProject: same key updates, does not duplicate", () => {
  let c = addProject(defaults, "AB", ["x"]);
  c = addProject(c, "ab", ["y"]);
  assert.deepEqual(c.projects, [{ key: "AB", labels: ["y"] }]);
});
test("addProject: empty key is ignored; selection kept when one exists", () => {
  assert.deepEqual(addProject(defaults, "  ", ["x"]), defaults);
  let c = addProject(defaults, "AB", []);
  c = addProject(c, "CD", []);
  assert.equal(c.selected, "AB");
});
test("removeProject: moves selection, or null when none left", () => {
  let c = addProject(addProject(defaults, "AB", []), "CD", []);
  c = removeProject(c, "AB");
  assert.equal(c.selected, "CD");
  c = removeProject(c, "CD");
  assert.equal(c.selected, null);
  assert.deepEqual(c.projects, []);
});
test("functions do not mutate their input", () => {
  const c = addProject(defaults, "AB", []);
  const frozen = JSON.stringify(c);
  removeProject(c, "AB"); addProject(c, "CD", []);
  assert.equal(JSON.stringify(c), frozen);
});

import { toggleStatus } from "./config.js";

test("defaults include an empty statuses filter", () => {
  assert.deepEqual(loadConfig(mem()).statuses, []);
});
test("toggleStatus adds then removes, without mutating", () => {
  const c = loadConfig(mem());
  const on = toggleStatus(c, "Backlog");
  assert.deepEqual(on.statuses, ["Backlog"]);
  assert.deepEqual(c.statuses, []);
  assert.deepEqual(toggleStatus(on, "Backlog").statuses, []);
});
test("changing project clears the statuses filter", () => {
  let c = addProject(addProject(loadConfig(mem()), "AB", []), "CD", []);
  c = toggleStatus(c, "Backlog");
  assert.deepEqual(removeProject(c, "AB").statuses, []);
});
test("a config saved before the statuses filter existed loads with an empty one", () => {
  const c = loadConfig(mem({ config: JSON.stringify({ projects: [{ key: "AD", labels: [] }], selected: "AD" }) }));
  assert.deepEqual(c.statuses, []);
  assert.equal(c.selected, "AD");
});

test('toggleStatus: "@open" replaces specific statuses, and a specific one replaces "@open"', () => {
  const c = { ...loadConfig(mem()), statuses: ["3", "10"] };
  const open = toggleStatus(c, "@open");
  assert.deepEqual(open.statuses, ["@open"]);
  assert.deepEqual(toggleStatus(open, "10010").statuses, ["10010"]);
  assert.deepEqual(toggleStatus(open, "@open").statuses, []);
  assert.deepEqual(c.statuses, ["3", "10"]);
});

import { toggleType } from "./config.js";
test("toggleType adds then removes an issue type id", () => {
  const c = loadConfig({ getItem: () => null });
  assert.deepEqual(c.types, []);
  const a = toggleType(c, "10001");
  assert.deepEqual(a.types, ["10001"]);
  assert.deepEqual(toggleType(a, "10012").types, ["10001", "10012"]);
  assert.deepEqual(toggleType(a, "10001").types, []);
});

import { updateProject } from "./config.js";
test("updateProject changes one project only; text is trimmed, labels deduped", () => {
  let c = addProject(loadConfig({ getItem: () => null }), "AD", []);
  c = addProject(c, "SAM", []);
  const a = updateProject(c, "AD", { repo: "  ~/x/admiral  ", gitlab: " a/b ", labels: [" devops", "devops", ""] });
  const ad = a.projects.find((p) => p.key === "AD");
  assert.deepEqual([ad.repo, ad.gitlab, ad.labels], ["~/x/admiral", "a/b", ["devops"]]);
  assert.equal(a.projects.find((p) => p.key === "SAM").repo, undefined);
  assert.equal(updateProject(a, "AD", { repo: "" }).projects[0].repo, "");
  assert.deepEqual(updateProject(a, "AD", { repo: "/z" }).projects[0].labels, ["devops"]);
});
test("addProject on a known key keeps its repo", () => {
  let c = updateProject(addProject(loadConfig({ getItem: () => null }), "AD", []), "AD", { repo: "/r" });
  c = addProject(c, "AD", ["devops"]);
  assert.deepEqual(c.projects[0], { key: "AD", labels: ["devops"], repo: "/r" });
});
