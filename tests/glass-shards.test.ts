import assert from "node:assert/strict";
import test from "node:test";
import { TICK_DT } from "../src/void/config.ts";
import { GlassKind, GlassShardPool, glassShardColor } from "../src/void/glass-shards.ts";
import { getScenario } from "../src/void/maps.ts";
import { CellMaterial } from "../src/void/model.ts";
import { VoidSim } from "../src/void/sim.ts";
import { emptyTechWallet } from "../src/void/tech/wallet.ts";
import { VoidWorld } from "../src/void/world.ts";

function snapshot(pool: GlassShardPool): string {
  return pool.shards
    .filter((s) => s.active)
    .map((s) => `${s.kind}:${s.x.toFixed(4)},${s.y.toFixed(4)},${s.z.toFixed(4)}:${s.resting}:${s.sinking}`)
    .join("|");
}

test("A shattered structure replays the same shards", () => {
  const world = new VoidWorld(getScenario("tutorialBreach"));
  const runs = [new GlassShardPool(), new GlassShardPool()].map((pool) => {
    pool.shatterStructure(world.seed, 7, 100, 200, 3, 6, 6, 1, -1);
    for (let i = 0; i < 45; i++) pool.step(world, TICK_DT);
    return snapshot(pool);
  });
  assert.ok(runs[0].length > 0);
  assert.equal(runs[0], runs[1]);
});

test("Bulb glass bounces, settles on solid ground and glints; sparks burn out in the air", () => {
  const world = new VoidWorld(getScenario("tutorialBreach"));
  const { w } = world.grid;
  // Solid street under the burst.
  for (let y = 180; y < 220; y++) for (let x = 80; x < 120; x++) world.material[y * w + x] = CellMaterial.STREET;
  const pool = new GlassShardPool();
  pool.shatterStructure(world.seed, 11, 100, 200, 3, 6, 6);
  assert.equal(pool.bursts, 1);
  const kinds = new Set(pool.shards.filter((s) => s.active).map((s) => s.kind));
  for (const k of [GlassKind.bulb, GlassKind.spark, GlassKind.brass, GlassKind.flash]) assert.ok(kinds.has(k));
  let bounced = 0;
  for (let i = 0; i < 60; i++) {
    pool.step(world, TICK_DT);
    bounced = Math.max(bounced, ...pool.shards.filter((s) => s.active && s.kind === GlassKind.bulb).map((s) => s.bounces));
  }
  assert.ok(bounced >= 2, "glass bounces more than once");
  const glass = pool.shards.filter((s) => s.active && s.kind === GlassKind.bulb);
  assert.ok(glass.length > 0, "glass is still lying around after two seconds");
  assert.ok(glass.every((s) => s.resting || s.sinking || s.z >= 0));
  assert.equal(pool.shards.filter((s) => s.active && s.kind === GlassKind.spark).length, 0, "sparks are gone");
  for (const s of glass) {
    const color = glassShardColor(s, false);
    if (color) assert.match(color, /^#[0-9a-f]{6}$/);
  }
});

test("Glass that lands on the Void sinks into the abyss", () => {
  const world = new VoidWorld(getScenario("tutorialBreach"));
  world.material.fill(CellMaterial.VOID);
  const pool = new GlassShardPool();
  pool.shatterStructure(world.seed, 3, 100, 200, 3, 4, 4);
  for (let i = 0; i < 30; i++) pool.step(world, TICK_DT);
  const glass = pool.shards.filter((s) => s.active && s.kind === GlassKind.bulb);
  assert.ok(glass.some((s) => s.sinking));
  assert.ok(glass.every((s) => !s.resting));
  for (let i = 0; i < 120; i++) pool.step(world, TICK_DT);
  assert.equal(pool.shards.filter((s) => s.active && s.kind !== GlassKind.flash).length, 0);
});

test("A destroyed tower shatters its glass and reports the burst for sound", () => {
  const sim = new VoidSim("tutorialBreach", "underSiege", emptyTechWallet(), true);
  const { w, h } = sim.world.grid;
  let placed: ReturnType<VoidSim["placeTower"]> = null;
  for (let y = Math.floor(h * 0.6); y < h - 10 && !placed; y++) {
    for (let x = 10; x < w - 10 && !placed; x++) placed = sim.placeTower("matterCannon", x, y);
  }
  assert.ok(placed, "placed a tower");
  sim.startBattle();
  placed.hp = 0;
  sim.stepTicks(1);
  assert.ok(!sim.combat.towers.includes(placed), "tower removed");
  assert.ok(sim.physics.glass.activeCount() > 20, "glass burst");
  assert.equal(sim.sfxEvents.glassShatters, 1);
});
