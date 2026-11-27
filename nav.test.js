import test from "node:test";
import assert from "node:assert/strict";
import { NAV_HOME, normalizeNav, breadcrumbModel, projectList, navAfterAdd, navAfterRemove } from "./nav.js";

const PROJECTS = [{ key: "ABC", labels: ["web"] }, { key: "XYZ" }];
const AVAILABLE = [{ key: "ABC", name: "Alpha", id: "1" }];

test("normalizeNav: valid views are kept", () => {
  assert.deepEqual(normalizeNav({ view: "project", key: "ABC" }, PROJECTS), { view: "project", key: "ABC" });
  assert.deepEqual(normalizeNav({ view: "project-settings", key: "XYZ" }, PROJECTS), { view: "project-settings", key: "XYZ" });
  assert.deepEqual(normalizeNav({ view: "settings" }, PROJECTS), { view: "settings" });
  assert.deepEqual(normalizeNav({ view: "add" }, PROJECTS), { view: "add" });
  assert.deepEqual(normalizeNav({ view: "home" }, PROJECTS), NAV_HOME);
});
test("normalizeNav: an unfollowed project, an unknown view or garbage go home, never throw", () => {
  assert.deepEqual(normalizeNav({ view: "project", key: "ZZZ" }, PROJECTS), NAV_HOME);
  assert.deepEqual(normalizeNav({ view: "project-settings", key: "ZZZ" }, PROJECTS), NAV_HOME);
  assert.deepEqual(normalizeNav({ view: "project" }, PROJECTS), NAV_HOME);
  for (const bad of [{ view: "weird" }, null, undefined, 42, "x", []]) assert.deepEqual(normalizeNav(bad, PROJECTS), NAV_HOME);
  assert.deepEqual(normalizeNav({ view: "project", key: "ABC" }, undefined), NAV_HOME);
});

test("breadcrumbModel: every view", () => {
  const home = { label: "Jira", nav: NAV_HOME };
  assert.deepEqual(breadcrumbModel({ view: "home" }), [{ label: "Jira", nav: null }]);
  assert.deepEqual(breadcrumbModel({ view: "project", key: "ABC" }), [home, { label: "ABC", nav: null }]);
  assert.deepEqual(breadcrumbModel({ view: "project", key: "ABC" }, "ABC-12"), [home, { label: "ABC", nav: { view: "project", key: "ABC" } }, { label: "ABC-12", nav: null }]);
  assert.deepEqual(breadcrumbModel({ view: "project-settings", key: "ABC" }), [home, { label: "ABC", nav: { view: "project", key: "ABC" } }, { label: "Réglages", nav: null }]);
  assert.deepEqual(breadcrumbModel({ view: "settings" }), [home, { label: "Réglages", nav: null }]);
  assert.deepEqual(breadcrumbModel({ view: "add" }), [home, { label: "Ajouter un projet", nav: null }]);
  // A ticket opened while no project is shown (a click from another app): Jira › ticket.
  assert.deepEqual(breadcrumbModel({ view: "home" }, "ABC-12"), [home, { label: "ABC-12", nav: null }]);
});

test("projectList: followed projects in order, names from Jira, labels always an array", () => {
  assert.deepEqual(projectList({ projects: PROJECTS }, AVAILABLE), [
    { key: "ABC", name: "Alpha", labels: ["web"] }, { key: "XYZ", name: "", labels: [] }]);
  assert.deepEqual(projectList({ projects: [] }, AVAILABLE), []);
  assert.deepEqual(projectList({ projects: PROJECTS }, undefined).map((p) => p.name), ["", ""]);
});

test("navAfterAdd / navAfterRemove", () => {
  assert.deepEqual(navAfterAdd("ABC"), { view: "project", key: "ABC" });
  assert.deepEqual(navAfterRemove({ view: "project", key: "ABC" }, "ABC"), NAV_HOME);
  assert.deepEqual(navAfterRemove({ view: "project-settings", key: "ABC" }, "ABC"), NAV_HOME);
  assert.deepEqual(navAfterRemove({ view: "project", key: "XYZ" }, "ABC"), { view: "project", key: "XYZ" });
  assert.deepEqual(navAfterRemove({ view: "settings" }, "ABC"), { view: "settings" });
});
