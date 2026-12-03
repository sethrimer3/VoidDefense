/**
 * Whole-pixel unit sprites in the Resistance's electric-brass style, matching the structures: brass
 * helmets and gear, gunmetal armour, copper coats, and visors, guns and lamps that glow warm orange.
 * Each unit is a small picture standing on its cell (its feet on the unit's row), drawn facing right and
 * mirrored when it faces left. Legs step as the unit moves; muzzles flash just after it fires.
 * Pure data plus a pixel walker; the renderer lights the metal and leaves the glow self-lit.
 */
import type { AgentKind } from "./model.ts";

export type UnitPixelLight = "body" | "emit";

export type UnitSprite = {
  /** Column of the unit's own cell within each row. */
  anchor: number;
  /** Rows top to bottom; the last row stands on the unit's cell (or, airborne, `lift` rows above it). */
  rows: readonly string[];
  /** Legs for the two walk frames, replacing the last row while the unit moves. */
  stride?: readonly [string, string];
  /** Rows the picture floats above its cell (jetpack troops). */
  lift?: number;
};

export type UnitSpriteState = {
  /** Faces left (mirrored) instead of right. */
  left: boolean;
  /** 0 standing, 1 or 2 for the two walk frames. */
  step: number;
  /** True just after it fired. */
  fired: boolean;
  /** Engineer is hauling glowing matter. */
  carrying: boolean;
  tick: number;
  id: number;
  reduceEffects: boolean;
};

const BASE: Record<string, readonly [string, UnitPixelLight]> = {
  k: ["#0b0a0c", "body"],
  d: ["#24232a", "body"],
  m: ["#3b3940", "body"],
  n: ["#5c5864", "body"],
  q: ["#6b4a1f", "body"],
  u: ["#b8862f", "body"],
  U: ["#f0c060", "body"],
  x: ["#7f3d1c", "body"],
  X: ["#d9773a", "body"],
  o: ["#ff6a10", "emit"],
  O: ["#ff9a2e", "emit"],
  y: ["#ffb347", "emit"],
  Y: ["#ffd27a", "emit"],
  w: ["#fff1c4", "emit"],
};

/*
 * Live letters: M muzzle (white-hot just after firing, dim copper otherwise), C cargo (a glowing matter
 * canister while hauling, a brass tool box otherwise), F jet flame (flickers).
 */
export const UNIT_SPRITES: Record<AgentKind, UnitSprite> = {
  // Rifleman: brass helmet, glowing visor, copper greatcoat and an arc rifle.
  rifleman: {
    anchor: 1,
    rows: [".UU.", ".YX.", "XXuM", ".xx.", ".mm."],
    stride: [".m.m", "m.m."],
  },
  // Rocketeer: a copper launch tube across the shoulder.
  rocketeer: {
    anchor: 1,
    rows: [".UU..", "xXXXM", ".Yu..", ".xx..", ".mm.."],
    stride: [".m.m.", "m.m.."],
  },
  // Engineer: a hard hat, a work lamp, and a tool box or a glowing matter canister.
  engineer: {
    anchor: 1,
    rows: [".UU.", ".Yn.", "uXuC", ".xx.", ".mm."],
    stride: [".m.m", "m.m."],
  },
  // Heavy mech: a gunmetal walker with a glowing cockpit and twin arm cannons.
  heavyMech: {
    anchor: 2,
    rows: ["..n..", ".nnmk", "nmYmm", "MXmXM", ".unq.", ".m.m."],
    stride: [".m.m.", "m...m"],
  },
  // Wall serpent: drawn as a neon head; the renderer trails its coils behind it.
  wallSerpent: {
    anchor: 1,
    rows: [".o.", "oYo", ".o."],
  },
  // Beacon bearer: a lantern held high on a brass pole.
  lanternBearer: {
    anchor: 1,
    rows: ["..Y", "..q", ".Yu", ".Xx", ".mm"],
    stride: [".mm", "m.m"],
  },
  // Seamwalker: a tall stitcher with a neon needle.
  seamwalker: {
    anchor: 1,
    rows: [".O.", ".n.", "nOm", ".x.", ".mm"],
    stride: [".m.", "m.m"],
  },
  // Jetpack trooper: hovering on twin jets.
  jetpack: {
    anchor: 1,
    rows: [".UU.", ".YX.", "XXuM", "F.F."],
    lift: 2,
  },
};

function hash(a: number, b: number, c: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x632be5ab, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 15) ^ Math.imul(c + 0x2545f491, 0x27d4eb2f), 0x165667b1);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function liveColor(key: string, row: number, col: number, s: UnitSpriteState): readonly [string, UnitPixelLight] | null {
  switch (key) {
    case "M":
      return s.fired ? ["#fff1c4", "emit"] : ["#7f3d1c", "body"];
    case "C":
      return s.carrying ? ["#ffd27a", "emit"] : ["#6b4a1f", "body"];
    case "F": {
      if (s.reduceEffects) return ["#ff9a2e", "emit"];
      const v = hash(s.id, s.tick >> 1, col + row * 7);
      return v < 0.2 ? null : v < 0.55 ? ["#fff1c4", "emit"] : ["#ff6a10", "emit"];
    }
    default:
      return BASE[key] ?? null;
  }
}

/**
 * Visits every opaque pixel of a unit sprite: `dx`, `dy` are relative to the unit's own cell
 * (feet on `dy = 0`, or `-lift` when airborne).
 */
export function forEachUnitPixel(
  kind: AgentKind,
  state: UnitSpriteState,
  visit: (dx: number, dy: number, color: string, light: UnitPixelLight) => void,
): void {
  const sprite = UNIT_SPRITES[kind];
  const n = sprite.rows.length;
  const lift = sprite.lift ?? 0;
  for (let r = 0; r < n; r++) {
    const row = r === n - 1 && sprite.stride && state.step > 0 ? sprite.stride[(state.step - 1) & 1] : sprite.rows[r];
    const dy = r - (n - 1) - lift;
    for (let c = 0; c < row.length; c++) {
      const key = row[c];
      if (key === ".") continue;
      const lit = liveColor(key, r, c, state);
      if (!lit) continue;
      const dx = state.left ? sprite.anchor - c : c - sprite.anchor;
      visit(dx, dy, lit[0], lit[1]);
    }
  }
}
