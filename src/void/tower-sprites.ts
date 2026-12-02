/**
 * Whole-pixel tower sprites in the Resistance's electric-brass style: dark gunmetal machines with
 * brass and copper fittings, wound coils, and Edison-bulb glass and neon tubes that burn a warm orange.
 *
 * Each structure is one hand-drawn picture standing on its footprint: tall parts rise above the roof's
 * north edge (`over` rows), the base covers the footprint (`h` rows) and the south wall shows below it
 * (`face`, two rows). Pictures are `pad` pixels wider than the footprint on each side, so the machines
 * read bigger than the ground they take. Pure data plus a pixel walker; the renderer lights each pixel
 * and haloes the self-lit ones.
 */
import type { TowerTypeId } from "./model.ts";

/** How the renderer shades a sprite pixel: roof light, south-wall light, or self-lit glass and neon. */
export type TowerPixelLight = "top" | "front" | "emit";

export type TowerSprite = {
  /** Rows drawn above the roof's north edge (pylons, barrels, masts, domes, jibs). */
  over: number;
  /** Columns the picture overhangs the footprint on each side. */
  pad: number;
  /** `over + h` rows of `w + 2 * pad` characters; `.` is transparent. */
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

/** The electric-brass palette. Metals take the light; glass and neon glow on their own. */
const BASE: Record<string, readonly [string, TowerPixelLight]> = {
  // Gunmetal: soot outline, shadowed edge, plate, lit edge and highlight.
  k: ["#0b0a0c", "top"],
  i: ["#17161a", "top"],
  d: ["#24232a", "top"],
  m: ["#3b3940", "top"],
  n: ["#5c5864", "top"],
  // Brass and copper.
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

/*
 * Live letters: M muzzle flash, L Edison filament, A Tesla arc, R dynamo rotor (sweeps round the
 * centre of its R cells), F reservoir glass (fills from the bottom), Q dial (a hand steps backwards
 * round the Q cells), P pulsing eye, H heartbeat filament.
 */
export const TOWER_SPRITES: Record<TowerTypeId, TowerSprite> = {
  // Power generator: a dynamo drum with a spinning rotor, arcing between two tall brass pylons.
  deliveryDepot: {
    over: 6,
    pad: 1,
    top: [
      ".U....U.",
      ".u.AA.u.",
      ".q.AA.q.",
      ".qkkkkq.",
      "kmnnnnik",
      "mnRRRRdi",
      "mRRwwRRi",
      "mRRwwRRi",
      "mnRRRRdi",
      "kddddddk",
      "kUuuuuqk",
      "kdoOOodk",
    ],
    face: ["dxooooxd", "kiiiiiik"],
  },
  // Plasma land thrower: a copper-coiled barrel raised over a glowing Edison chamber.
  matterCannon: {
    over: 6,
    pad: 1,
    top: [
      "...MM...",
      "...Xx...",
      "...mi...",
      "...Xx...",
      "..nmdi..",
      "..XXxx..",
      ".kqUuqk.",
      "kmyYYyik",
      "myLwwLyi",
      "myYLLYyi",
      "kmyyyyik",
      "kqUuuuqk",
    ],
    face: ["dxoOOoxd", "kiiiiiik"],
  },
  // Repair workshop: a sawtooth-roofed shop under a neon cross sign, with a smoking stack.
  repairDepot: {
    over: 6,
    pad: 1,
    top: [
      "..o...n.",
      ".oOo..m.",
      "..o...d.",
      "..u..kdk",
      "kmnnnnik",
      "mnikmnik",
      "mUuuuuqi",
      "mdyddydi",
      "mdyddydi",
      "mmmmmmmi",
      "mqXXXXqi",
      "kiiiiiik",
    ],
    face: ["dqyyyyqd", "kiiiiiik"],
  },
  // Barracks: a domed bunker with lamplit firing slits, sandbags, and a beacon on its radio mast.
  infantryBarracks: {
    over: 6,
    pad: 1,
    top: [
      "......L.",
      "......u.",
      ".....Aq.",
      "......q.",
      ".kmnnmqk",
      "kmnmmmdk",
      "mnddddik",
      "mdyydyyi",
      "mddddddi",
      "mdyydyyi",
      "mxXxXxXi",
      "kiiiiiik",
    ],
    face: ["dmOyyOmd", "kiiiiiik"],
  },
  // Constructor crane: a lattice mast and brass jib with a hook lamp over a hazard-striped neon pad.
  constructorHub: {
    over: 6,
    pad: 1,
    top: [
      "UUUUUUU.",
      "u.....k.",
      "uk....k.",
      "u.....k.",
      "uk...kLk",
      "u.....q.",
      "uXkXkXkX",
      "Xmddddik",
      "kmdOOdiX",
      "XmdOOdik",
      "kmddddiX",
      "XkXkXkXk",
    ],
    face: ["dxdyydxd", "kiiiiiik"],
  },
  // Barrier projector: a great Tesla glass sphere on a copper-wound tower, spitting arcs.
  shieldProjector: {
    over: 6,
    pad: 1,
    top: [
      "A.yYYy.A",
      ".yYwwYy.",
      ".yYLLYy.",
      "A.yyyy.A",
      "...UU...",
      "..XxxX..",
      ".kXxxXk.",
      "kmXxxXik",
      "mnUuuqdi",
      "mdxOOxdi",
      "mdxxxxdi",
      "kiiiiiik",
    ],
    face: ["dxOOOOxd", "kiiiiiik"],
  },
  // Wall serpent bay: a neon serpent rears its glowing head out of its coiled pen.
  wallSerpent: {
    over: 6,
    pad: 1,
    top: [
      "..kook..",
      ".koYYok.",
      ".kooook.",
      "...oo...",
      "....oo..",
      "...oo...",
      "kmmoommk",
      "mOooooOi",
      "mokkkkoi",
      "mokOOkoi",
      "mOooooOi",
      "kiiiiiik",
    ],
    face: ["dxddddxd", "kiOOOOik"],
  },
  // Gravity anchor: an upright horseshoe electromagnet, the field blazing between its brass poles.
  gravityAnchor: {
    over: 6,
    pad: 1,
    top: [
      "UU....UU",
      "xX.ee.xX",
      "xX.oo.xX",
      "xXeyyexX",
      "xX.oo.xX",
      ".xXXXXx.",
      "kqUUUUqk",
      "mnmmmmdi",
      "mdkkkkdi",
      "mdeoOedi",
      "mddddddi",
      "kiiiiiik",
    ],
    face: ["dqOOOOqd", "kiiiiiik"],
  },
  // Rocket battery: three copper-nosed rockets standing in a brass gantry.
  rocketTeam: {
    over: 6,
    pad: 1,
    top: [
      "...Xx...",
      "...mi...",
      ".XxmiXx.",
      ".mimimi.",
      ".mioOmi.",
      ".mimimi.",
      "kUuuuuqk",
      "mMdMdMdi",
      "mddddddi",
      "mxXxXxXi",
      "mdyddydi",
      "kiiiiiik",
    ],
    face: ["dxOOOOxd", "kiiiiiik"],
  },
  // Heavy mech bay: an arched hangar around an arc reactor, with Edison lamps on tall corner posts.
  heavyMechBay: {
    over: 6,
    pad: 1,
    top: [
      "L........L",
      "u...kk...u",
      "u.kmnnmk.u",
      "ukmnnnndku",
      "kmnnnnnnik",
      "mnnmmmmddi",
      "mUuuuuuuqi",
      "mdkkkkkkdi",
      "mdkxLLxkdi",
      "mdkxwwxkdi",
      "mdkkkkkkdi",
      "mdoOOOOodi",
      "mddddddddi",
      "kiiiiiiiik",
    ],
    face: ["dxoyyyyoxd", "kiiiiiiiik"],
  },
  // Void siphon: a tall glass tank under a brass valve wheel, filling with drawn-off pressure.
  voidSiphon: {
    over: 4,
    pad: 1,
    top: [
      "..UU..",
      "..qq..",
      ".kmmk.",
      ".mFFi.",
      "kmFFik",
      "kmFFik",
      "kxXXxk",
      "kiiiik",
    ],
    face: ["dxOOxd", "kiiiik"],
  },
  // Boundary prism: a tall glass obelisk of neon light held in brass clamps.
  boundaryPrism: {
    over: 4,
    pad: 1,
    top: [
      "..Yy..",
      "..Yo..",
      ".uYoq.",
      "..Yo..",
      ".kYoi.",
      ".uYoq.",
      ".mYei.",
      "kqUUqk",
    ],
    face: ["dmOOmd", "kiiiik"],
  },
  // Chrono cannon: a standing brass pocket watch whose hand ticks backwards.
  chronoCannon: {
    over: 4,
    pad: 1,
    top: [
      "..UU..",
      "..qq..",
      ".kUUk.",
      "kUddUk",
      "UdQQdq",
      "UdQQdq",
      "kUddqk",
      ".kqqk.",
    ],
    face: ["kdyydk", "kiiiik"],
  },
  // Beacon drone post: a neon landing pad; its bulb drone hovers above it.
  lanternBearer: {
    over: 4,
    pad: 1,
    top: [
      "......",
      "......",
      "......",
      "......",
      "kmnnik",
      "mOooOi",
      "moOOoi",
      "kiiiik",
    ],
    face: ["dyyyyd", "kiiiik"],
  },
  // Seamwalker post: a tall needle trailing a stitched thread of neon.
  seamwalker: {
    over: 4,
    pad: 1,
    top: [
      "...n..",
      "...m..",
      ".O.m..",
      "..Om..",
      "kmOmik",
      "mOkOdi",
      "mkOkOi",
      "kiiiik",
    ],
    face: ["dxOOxd", "kiiiik"],
  },
  // Echo mine: a squat spiked dome with a pulsing glass eye and a whip antenna.
  echoMine: {
    over: 4,
    pad: 1,
    top: [
      "......",
      "..U...",
      "..q...",
      ".kmnk.",
      "kmPPik",
      "mnPPdi",
      "XkmdkX",
      "kiiiik",
    ],
    face: ["kdoodk", "kiiiik"],
  },
  // Countervoid heart: a great Edison bulb on a brass socket, its filament beating.
  countervoidHeart: {
    over: 4,
    pad: 1,
    top: [
      ".yYYy.",
      "yYwwYy",
      "yYLLYy",
      "yyHHyy",
      ".yHHy.",
      ".kUUk.",
      ".mxxi.",
      "kqUUqk",
    ],
    face: ["dmOOmd", "kiiiik"],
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

/** Per-sprite layout of the live letters, derived once from the picture. */
type LiveLayout = {
  rotorX: number;
  rotorY: number;
  /** `col,row` of each F cell -> fill order (bottom row first, left to right). */
  fill: Map<number, number>;
  fillCells: number;
  /** `col,row` of each Q cell -> clockwise position round the dial. */
  dial: Map<number, number>;
  dialCells: number;
};

const layouts = new Map<TowerTypeId, LiveLayout>();

function cellKey(col: number, row: number): number {
  return row * 64 + col;
}

function layoutOf(type: TowerTypeId): LiveLayout {
  const cached = layouts.get(type);
  if (cached) return cached;
  const rows = TOWER_SPRITES[type].top;
  const cells = (letter: string): [number, number][] => {
    const out: [number, number][] = [];
    rows.forEach((row, r) => {
      for (let c = 0; c < row.length; c++) if (row[c] === letter) out.push([c, r]);
    });
    return out;
  };
  const rotor = [...cells("R"), ...cells("w")];
  const rotorX = rotor.length ? rotor.reduce((s, p) => s + p[0], 0) / rotor.length : 0;
  const rotorY = rotor.length ? rotor.reduce((s, p) => s + p[1], 0) / rotor.length : 0;
  const fills = cells("F").sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  const dials = cells("Q");
  const dx = dials.reduce((s, p) => s + p[0], 0) / Math.max(1, dials.length);
  const dy = dials.reduce((s, p) => s + p[1], 0) / Math.max(1, dials.length);
  // Clockwise from the top-left cell (screen y points down).
  dials.sort((a, b) => Math.atan2(a[1] - dy, a[0] - dx) - Math.atan2(b[1] - dy, b[0] - dx));
  const layout: LiveLayout = {
    rotorX,
    rotorY,
    fill: new Map(fills.map((p, i) => [cellKey(p[0], p[1]), i])),
    fillCells: fills.length,
    dial: new Map(dials.map((p, i) => [cellKey(p[0], p[1]), i])),
    dialCells: dials.length,
  };
  layouts.set(type, layout);
  return layout;
}

function liveColor(
  key: string,
  col: number,
  row: number,
  layout: LiveLayout | null,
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
      // Tesla arc: crackles on and off between electrodes; damaged or firing gear spits more.
      if (state.reduceEffects) return null;
      const v = flick(state.uid, Math.floor(state.tick / 2), col, row + 97);
      const rate = 0.32 + damage * 0.3 + (state.fired ? 0.25 : 0);
      if (v >= rate) return null;
      return v < rate * 0.4 ? ["#fff1c4", "emit"] : ["#ffb347", "emit"];
    }
    case "R": {
      // Dynamo rotor: a bright vane sweeps round the rotor centre, trailing warm light.
      if (!layout) return ["#24232a", "top"];
      const angle = Math.atan2(row - layout.rotorY, col - layout.rotorX);
      const turn = state.reduceEffects ? 0 : state.tick * 0.22 + state.uid;
      let diff = (angle - turn) % (Math.PI * 2);
      if (diff < 0) diff += Math.PI * 2;
      if (diff < 0.7) return ["#fff1c4", "emit"];
      if (diff < 1.6) return ["#ff9a2e", "emit"];
      if (diff > Math.PI * 2 - 0.45) return ["#ff6a10", "emit"];
      return ["#24232a", "top"];
    }
    case "F": {
      // Reservoir glass fills bottom row first.
      const order = layout?.fill.get(cellKey(col, row)) ?? 0;
      const cells = layout?.fillCells ?? 1;
      if (state.fill * cells > order + 0.05) return [state.venting ? "#fff1c4" : "#ff9a2e", "emit"];
      return ["#2b2420", "top"];
    }
    case "Q": {
      // Watch dial: the lit hand steps backwards round the face.
      const cells = layout?.dialCells ?? 1;
      const step = state.reduceEffects ? 0 : Math.floor(state.tick / 15);
      const hand = (cells - (step % cells)) % cells;
      return layout?.dial.get(cellKey(col, row)) === hand ? ["#fff1c4", "emit"] : ["#2a2016", "top"];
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

/** The beacon drone: a brass-capped Edison bulb with rotor arms, as rows over its 4-wide pad. */
const BEACON_DRONE = ["m.Uq.i", "..yy..", ".yYwy.", ".yLLy.", "..yy.."] as const;

/**
 * Visits every opaque pixel of a tower sprite. `dx` is relative to the footprint's west column
 * (negative on the overhang), `dy` to the roof's north row (negative above it, `h..h+faceRows-1` for
 * the south wall). `accent` is the tower's spec colour, kept for callers; the sprites draw from
 * their own warm palette.
 */
export function forEachTowerSpritePixel(
  type: TowerTypeId,
  _accent: string,
  _w: number,
  h: number,
  faceRows: number,
  state: TowerSpriteState,
  visit: (dx: number, dy: number, color: string, light: TowerPixelLight) => void,
): void {
  const sprite = TOWER_SPRITES[type];
  const layout = layoutOf(type);
  const rows = sprite.top;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const dy = r - sprite.over;
    for (let c = 0; c < row.length; c++) {
      const key = row[c];
      if (key === ".") continue;
      const lit = liveColor(key, c, r, layout, state);
      if (lit) visit(c - sprite.pad, dy, lit[0], lit[1]);
    }
  }
  for (let f = 0; f < faceRows && f < 2; f++) {
    const row = sprite.face[f];
    for (let c = 0; c < row.length; c++) {
      const key = row[c];
      if (key === ".") continue;
      const lit = liveColor(key, c, rows.length + f, null, state);
      if (lit) visit(c - sprite.pad, h + f, lit[0], lit[1] === "top" ? "front" : lit[1]);
    }
  }
  // Animated parts that float above the roof.
  if (type === "lanternBearer") {
    const bob = state.reduceEffects ? 0 : Math.round((Math.sin(state.tick * 0.08 + state.uid) + 1) * 0.5);
    const spin = state.reduceEffects ? 0 : Math.floor(state.tick / 3) & 1;
    for (let r = 0; r < BEACON_DRONE.length; r++) {
      const row = BEACON_DRONE[r];
      for (let c = 0; c < row.length; c++) {
        let key = row[c];
        if (key === ".") continue;
        // Rotor arms blink between their two tips.
        if (r === 0 && (c === 0 || c === 5) && (c === 0) === (spin === 1)) continue;
        if (key === "i") key = "m";
        const lit = liveColor(key, c, r + 40, null, state);
        if (lit) visit(c - sprite.pad, r - 6 - bob, lit[0], lit[1]);
      }
    }
  } else if (type === "voidSiphon" && state.venting) {
    const plume = state.reduceEffects ? 2 : 2 + Math.round((Math.sin(state.tick * 0.35) + 1) * 0.5);
    for (let i = 1; i <= plume; i++) {
      visit(1 - (i & 1), -sprite.over - i, i === plume ? "#fff1c4" : "#ffb347", "emit");
    }
  }
}

/** Halo strength around self-lit sprite pixels at Chebyshev distance 1 and 2. */
export const TOWER_HALO_ALPHA = [0.18, 0.07] as const;
