/** A role added to the settings during a run resolves without a restart; known roles keep their meaning. */
import test from "node:test";
import assert from "node:assert/strict";
import { applyRoleFresh } from "../../examples/extensions/subagents/models.js";

test("an unknown role is looked up in fresh settings and added", () => {
  const roles: Record<string, any> = { main: { model: "p:a" } };
  let reads = 0;
  const reload = () => { reads++; return { main: { model: "p:changed" }, extra: { model: "p:b", thinking: "medium" } }; };
  const spec = applyRoleFresh({ role: "extra" }, roles, reload);
  assert.equal(spec.model, "p:b");
  assert.equal(spec.thinking, "medium");
  assert.equal(roles.main.model, "p:a", "a known role is not replaced");
  applyRoleFresh({ role: "extra" }, roles, reload);
  assert.equal(reads, 1, "a role once added is not reloaded again");
});

test("a known role does not trigger a reload", () => {
  let reads = 0;
  const spec = applyRoleFresh({ role: "main" }, { main: { model: "p:a" } }, () => { reads++; return {}; });
  assert.equal(spec.model, "p:a");
  assert.equal(reads, 0);
});

test("a role in neither table is still an error naming the known roles", () => {
  assert.throws(() => applyRoleFresh({ role: "nope" }, { main: { model: "p:a" } }, () => ({})), /unknown role "nope".*main/);
});
