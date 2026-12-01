/**
 * Whole-pixel tower sprites in the Resistance's electric-brass style: dark riveted iron chassis, brass
 * and copper fittings, wound coils, and Edison-bulb glass and neon tubes that burn a warm orange.
 * Each structure is a hand-drawn pixel grid (its roof, any parts that rise above it, and its two-pixel
 * south wall). Pure data plus a pixel walker; the renderer lights each pixel and haloes the self-lit ones.
 */
import type { TowerTypeId } from "./model.ts";

/** How the renderer shades a sprite pixel: roof light, south-wall light, or self-lit glass and neon. */
export type TowerPixelLight = "top" | "front" | "emit";

export type TowerSprite = {
  /** Rows drawn above the roof's north edge (barrels, masts, bulbs, coils). */
  over: number;
  /** `over + h` rows of `w` characters; `.` is transparent. */
  top: readonly string[];
  /** The south wall, top row first; `h`-elevation towers show both rows, low elevation only the first. */
  face: readonly [string, string];
};

/** Animation inputs for the live pixels (muzzle flash, filaments, arcs, rotor, reservoir, dial, pulses). */
export type TowerSpriteState = {
  tick: number;
  uid: number;
  /** True just after the tower fired. */
  fired: boolean;
  /** Void Siphon reservoir fill, 0..1. */
  fill: number;
  venting: boolean;
  reduceEffects: boolean;
  /** Lost share of hit points, 0..1: damaged structures' bulbs stutter and their arcs spit. */
  damage?: number;
};

/** The electric-brass palette. Lower-case metals take the light; glass and neon glow on their own. */
const BASE: Record<string, readonly [string, TowerPixelLight]> = {
  // Gunmetal chassis: soot outline, shadowed right edge, plate, and the lit left and top edges.
  k: ["#0b0a0c", "top"],
  i: ["#17161a", "top"],
  d: ["#24232a", "top"],
  m: ["#3b3940", "top"],
  // Brass and copper fittings.
  q: ["#6b4a1f", "top"],
  u: ["#b8862f", "top"],
  U: ["#f0c060", "top"],
  x: ["#7f3d1c", "top"],
  X: ["#d9773a", "top"],
  // Smoked, unlit glass.
  g: ["#2b2420", "top"],
  // Edison glass, filaments and neon.
  e: ["#b8400c", "emit"],
  o: ["#ff6a10", "emit"],
  O: ["#ff9a2e", "emit"],
  y: ["#ffb347", "emit"],
  Y: ["#ffd27a", "emit"],
  w: ["#fff1c4", "emit"],
};

export const TOWER_SPRITES: Record<TowerTypeId, TowerSprite> = {
  // Power generator: a dynamo whose rotor sweeps around a white-hot core, arcing between brass terminals.
  deliveryDepot: {
    over: 2,
    top: ["..AA..", ".U..U.", "kuUuqk", "mRRRRi", "mRwwRi", "mRwwRi", "mRRRRi", "kiiiik"],
    face: ["dOooOd", "kiddik"],
  },
  // Plasma land thrower: a copper-coiled barrel over an Edison chamber on a brass socket.
  matterCannon: {
    over: 3,
    top: ["..MM..", "..Xx..", "..mi..", "kmUuik", "mkyYki", "myLwyi", "myLLyi", "mkuqki", "kiiiik"],
    face: ["dxOOxd", "kiddik"],
  },
  // Repair workshop: a neon cross on a gunmetal plate, with a soot-black stack.
  repairDepot: {
    over: 2,
    top: ["....m.", "....d.", "kmmmdk", "mdoOdi", "moOwOi", "moOOoi", "mdoOdi", "kiiiik"],
    face: ["dqyyqd", "kiddik"],
  },
  // Barracks: lamplit bunk windows and a beacon bulb on a brass mast.
  infantryBarracks: {
    over: 3,
    top: ["....L.", "....u.", "....q.", "kmmmqk", "mddddi", "mydydi", "mddddi", "mdydyi", "kiiiik"],
    face: ["dmyymd", "kiOOik"],
  },
  // Constructor crane: a brass jib with a hook lamp over a hazard-striped neon pad.
  constructorHub: {
    over: 3,
    top: ["UUuuq.", "u...k.", "u...L.", "uXkXkX", "kmmmdX", "XmOOdk", "kmOOdX", "Xddddk", "kXkXkX"],
    face: ["dxddxd", "kiyyik"],
  },
  // Barrier projector: a Tesla glass dome on a copper-wound collar, spitting arcs.
  shieldProjector: {
    over: 3,
    top: [".A..A.", "..yY..", ".yYwy.", "kyYLyk", "mqyyqi", "mUxxUi", "mxOOxi", "mdxxdi", "kiiiik"],
    face: ["dxOOxd", "kiddik"],
  },
  // Wall serpent bay: a neon serpent coiled in a gunmetal pen, its head glowing.
  wallSerpent: {
    over: 0,
    top: ["kmmmmk", "moooOi", "mkkkoi", "moYkoi", "moooOi", "kiiiik"],
    face: ["dxddxd", "kiOOik"],
  },
  // Gravity anchor: a horseshoe electromagnet, copper windings and a glowing field between its poles.
  gravityAnchor: {
    over: 2,
    top: ["..UU..", ".U..q.", "kxXXxk", "xXkkxx", "xXeexx", "xXooxx", "UuwwuU", "kiiiik"],
    face: ["dqOOqd", "kiddik"],
  },
  // Rocket battery: twin copper-nosed rockets on a neon launch band.
  rocketTeam: {
    over: 2,
    top: [".X..X.", ".m..m.", "kmddmk", "kmddmi", "oOMMOo", "dmddmi", "dyddyi", "kiiiik"],
    face: ["dxddxd", "kiOOik"],
  },
  // Heavy mech bay: a hangar around an arc reactor, with Edison lamps on its corner posts.
  heavyMechBay: {
    over: 3,
    top: [
      "L......L",
      "u......u",
      "q......q",
      "kUmmmmUk",
      "mddddddi",
      "mdkxxkdi",
      "mdxLwxdi",
      "mdxwLxdi",
      "mdkxxkdi",
      "mdoOOodi",
      "kiiiiiik",
    ],
    face: ["dxoddoxd", "kiyyyyik"],
  },
  // Void siphon: a glass tank under a brass valve, filling with drawn-off pressure.
  voidSiphon: {
    over: 1,
    top: [".uq.", "kUqk", "mFFi", "mFFi", "kiik"],
    face: ["dxxd", "kOOk"],
  },
  // Boundary prism: a tall glass column of neon light in a brass clamp.
  boundaryPrism: {
    over: 3,
    top: [".yy.", ".Yo.", ".Yo.", "uYoi", "qYoi", "qyei", "kiik"],
    face: ["dOOd", "kiik"],
  },
  // Chrono cannon: a brass pocket-watch dial whose hand ticks backwards.
  chronoCannon: {
    over: 1,
    top: [".UU.", "kUUk", "UQQq", "UQQq", "kqqk"],
    face: ["dyyd", "kiik"],
  },
  // Beacon drone post: a neon landing pad (the drone bulb hovers above it).
  lanternBearer: {
    over: 0,
    top: ["kmmk", "mOoi", "moOi", "kiik"],
    face: ["dyyd", "kiik"],
  },
  // Seamwalker post: a stitched seam of neon in a gunmetal frame.
  seamwalker: {
    over: 1,
    top: [".u..", "kmmk", "mOki", "mkOi", "kiik"],
    face: ["dxxd", "kOOk"],
  },
  // Echo mine: a squat brass charge with a pulsing glass eye.
  echoMine: {
    over: 0,
    top: ["kqqk", "qPPi", "qPPi", "kiik"],
    face: ["dood", "kiik"],
  },
  // Countervoid heart: a great Edison bulb on a brass socket, its filament beating.
  countervoidHeart: {
    over: 3,
    top: [".yy.", "yYwy", "yLLy", "yHHy", "kUUk", "mxxi", "kiik"],
    face: ["dOOd", "kiik"],
  },
};

/** Small deterministic hash in [0, 1) for flicker and arcs. */
function flick(a: number, b: number, c: number, d: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x632be5ab, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 15) ^ Math.imul(c + 0x2545f491, 0x27d4eb2f), 0x165667b1);
  h ^= Math.imul(d + 0x7f4a7c15, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 13), 0x85ebca6b);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Clockwise interior cells of a 4x4 dial, used for the Chrono Cannon's backward-ticking hand. */
const DIAL = [
  [1, 1],
  [2, 1],
  [2, 2],
  [1, 2],
] as const;

/** A pixel that is not drawn this frame (a resting arc). */
const NONE = null;

function liveColor(
  key: string,
  col: number,
  row: number,
  w: number,
  h: number,
  state: TowerSpriteState,
): readonly [string, TowerPixelLight] | null {
  const damage = state.damage ?? 0;
  switch (key) {
    case "M":
      return state.fired ? ["#fff1c4", "emit"] : ["#3b3940", "top"];
    case "L": {
      // Edison filament: a steady warm glow with a faint shimmer; a damaged one stutters dark.
      if (state.reduceEffects) return ["#ffd27a", "emit"];
      const slow = Math.floor(state.tick / 5);
      if (damage > 0.45 && flick(state.uid, slow, col, row + 31) < (damage - 0.35) * 0.5) return ["#3a2a1c", "top"];
      const v = flick(state.uid, slow, col, row);
      return v > 0.82 ? ["#fff1c4", "emit"] : v < 0.18 ? ["#ffb347", "emit"] : ["#ffd27a", "emit"];
    }
    case "A": {
      // Tesla arc: crackles on and off between electrodes; damaged gear spits more.
      if (state.reduceEffects) return NONE;
      const v = flick(state.uid, Math.floor(state.tick / 2), col, row + 97);
      const rate = 0.32 + damage * 0.3 + (state.fired ? 0.25 : 0);
      if (v >= rate) return NONE;
      return v < rate * 0.4 ? ["#fff1c4", "emit"] : ["#ffb347", "emit"];
    }
    case "R": {
      // Dynamo rotor: a bright vane sweeps around the roof centre, trailing warm light.
      const cx = (w - 1) * 0.5;
      const cy = (h - 1) * 0.5;
      const angle = Math.atan2(row - cy, col - cx);
      const turn = state.reduceEffects ? 0 : state.tick * 0.22 + state.uid;
      let diff = (angle - turn) % (Math.PI * 2);
      if (diff < 0) diff += Math.PI * 2;
      if (diff < 0.8) return ["#fff1c4", "emit"];
      if (diff < 1.8) return ["#ff9a2e", "emit"];
      if (diff > Math.PI * 2 - 0.5) return ["#ff6a10", "emit"];
      return ["#24232a", "top"];
    }
    case "F": {
      // Reservoir fills bottom row first, left to right.
      const order = (2 - row) * 2 + (col - 1);
      if (state.fill * 4 > order + 0.05) return [state.venting ? "#fff1c4" : "#ff9a2e", "emit"];
      return ["#2b2420", "top"];
    }
    case "Q": {
      const step = state.reduceEffects ? 0 : Math.floor(state.tick / 15);
      const hand = DIAL[(4 - (step % 4)) % 4];
      return hand[0] === col && hand[1] === row ? ["#fff1c4", "emit"] : ["#2a2016", "top"];
    }
    case "P": {
      const pulse = state.reduceEffects ? 0.65 : 0.45 + 0.55 * Math.abs(Math.sin(state.tick * 0.12 + state.uid));
      if (pulse > 0.8) return ["#ffd6a0", "emit"];
      return pulse > 0.55 ? ["#ff8830", "emit"] : ["#7a3426", "top"];
    }
    case "H": {
      const beat = state.reduceEffects ? 0.8 : 0.65 + 0.35 * Math.sin(state.tick * 0.16);
      return beat > 0.75 ? ["#fff1c4", "emit"] : ["#ff9a2e", "emit"];
    }
    default:
      return BASE[key] ?? BASE.k;
  }
}

/**
 * Visits every opaque pixel of a tower sprite. `dy` is relative to the roof's north row (negative
 * above it, `h..h+faceRows-1` for the south wall). `accent` is the tower's spec colour, kept for
 * callers; the electric-brass sprites draw from their own warm palette.
 */
export function forEachTowerSpritePixel(
  type: TowerTypeId,
  _accent: string,
  w: number,
  h: number,
  faceRows: number,
  state: TowerSpriteState,
  visit: (dx: number, dy: number, color: string, light: TowerPixelLight) => void,
): void {
  const sprite = TOWER_SPRITES[type];
  const rows = sprite.top;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const dy = r - sprite.over;
    for (let dx = 0; dx < w && dx < row.length; dx++) {
      const key = row[dx];
      if (key === ".") continue;
      const lit = liveColor(key, dx, dy, w, h, state);
      if (lit) visit(dx, dy, lit[0], lit[1]);
    }
  }
  for (let f = 0; f < faceRows && f < 2; f++) {
    const row = sprite.face[f];
    for (let dx = 0; dx < w && dx < row.length; dx++) {
      const key = row[dx];
      if (key === ".") continue;
      const lit = liveColor(key, dx, h + f, w, h, state);
      if (lit) visit(dx, h + f, lit[0], lit[1] === "top" ? "front" : lit[1]);
    }
  }
  // Animated parts that float above the roof.
  if (type === "lanternBearer") {
    // The beacon drone: a brass-capped Edison bulb bobbing over its pad.
    const bob = state.reduceEffects ? 0 : Math.round((Math.sin(state.tick * 0.08 + state.uid) + 1) * 0.5);
    const cx = Math.floor((w - 2) / 2);
    visit(cx, -4 - bob, "#9c6b28", "top");
    visit(cx + 1, -4 - bob, "#5e3d1c", "top");
    visit(cx, -3 - bob, "#ffd27a", "emit");
    visit(cx + 1, -3 - bob, "#fff1c4", "emit");
    visit(cx, -2 - bob, "#ffb347", "emit");
    visit(cx + 1, -2 - bob, "#ff9a2e", "emit");
  } else if (type === "voidSiphon" && state.venting) {
    const plume = state.reduceEffects ? 2 : 2 + Math.round((Math.sin(state.tick * 0.35) + 1) * 0.5);
    for (let i = 2; i <= plume + 1; i++) visit(Math.floor(w / 2) - (i & 1), -i, i === plume + 1 ? "#fff1c4" : "#ffb347", "emit");
  }
}

/** Halo strength around self-lit sprite pixels at Chebyshev distance 1 and 2. */
export const TOWER_HALO_ALPHA = [0.18, 0.07] as const;
