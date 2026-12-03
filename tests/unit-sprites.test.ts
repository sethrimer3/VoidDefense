import assert from "node:assert/strict";
import test from "node:test";
import { forEachUnitPixel, UNIT_SPRITES } from "../src/void/unit-sprites.ts";
import type { AgentKind } from "../src/void/model.ts";

const KINDS = Object.keys(UNIT_SPRITES) as AgentKind[];

test("Every unit has a whole-pixel sprite with matching rows and strides", () => {
  for (const kind of KINDS) {
    const sprite = UNIT_SPRITES[kind];
    const width = sprite.rows[0].length;
    for (const row of [...sprite.rows, ...(sprite.stride ?? [])]) assert.equal(row.length, width, `${kind} row width`);
    assert.ok(sprite.anchor >= 0 && sprite.anchor < width, `${kind} anchor`);
  }
});

test("Unit sprites mirror when facing left, step while walking and flash when firing", () => {
  for (const kind of KINDS) {
    const base = { left: false, step: 0, fired: false, carrying: false, tick: 4, id: 7, reduceEffects: true };
    const right: string[] = [];
    const left: string[] = [];
    forEachUnitPixel(kind, base, (dx, dy, color) => {
      assert.ok(Number.isInteger(dx) && Number.isInteger(dy));
      assert.match(color, /^#[0-9a-f]{6}$/);
      assert.ok(dy <= 0, `${kind} stands on its cell`);
      right.push(`${dx},${dy},${color}`);
    });
    forEachUnitPixel(kind, { ...base, left: true }, (dx, dy, color) => left.push(`${-dx},${dy},${color}`));
    assert.deepEqual(left.sort(), right.sort(), `${kind} mirrors`);
    if (UNIT_SPRITES[kind].stride) {
      const a: string[] = [];
      const b: string[] = [];
      forEachUnitPixel(kind, { ...base, step: 1 }, (dx, dy) => a.push(`${dx},${dy}`));
      forEachUnitPixel(kind, { ...base, step: 2 }, (dx, dy) => b.push(`${dx},${dy}`));
      assert.notDeepEqual(a, b, `${kind} legs move`);
    }
  }
  const muzzle = (fired: boolean): string[] => {
    const out: string[] = [];
    forEachUnitPixel("rifleman", { left: false, step: 0, fired, carrying: false, tick: 0, id: 0, reduceEffects: true },
      (_dx, _dy, color, light) => { if (light === "emit") out.push(color); });
    return out;
  };
  assert.ok(muzzle(true).length > muzzle(false).length, "the rifle flashes after firing");
});
