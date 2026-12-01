/**
 * Glass shards: when a Resistance structure is destroyed its Edison bulbs, neon tubes and gauge glass
 * burst into 1-pixel shards that arc up, tumble (glinting as they turn), bounce and skitter across the
 * ground, then lie sparkling before they fade. Shards that land on the Void drop into the abyss.
 * Hot filament sparks fly out with them and burn out mid-air; brass splinters bounce heavily.
 * Collapsing city columns throw a few cool window-glass shards the same way.
 *
 * A fixed pool stepped on the simulation tick and seeded by `hash01`, so bursts replay identically.
 */
import { hash01 } from "./grid.ts";
import { CellMaterial } from "./model.ts";
import type { VoidWorld } from "./world.ts";

/** Pooled shard count (the oldest shard is recycled when a burst needs more). */
export const MAX_GLASS_SHARDS = 256;
/** Shard gravity in world pixels / s² (a touch lighter than masonry so glass hangs and sparkles). */
export const GLASS_GRAVITY_PX = 52;
/** Depth below the ground plane at which a shard that fell into the Void is gone. */
export const GLASS_ABYSS_Z = -14;

export const GlassKind = {
  /** Warm amber bulb glass from a Resistance structure. */
  bulb: 0,
  /** White-hot filament spark that burns out in the air. */
  spark: 1,
  /** Brass or copper splinter: heavy, few bounces. */
  brass: 2,
  /** Cool blue window glass from a collapsing city building. */
  window: 3,
  /** The filaments' white-hot pop: a whole-pixel diamond that shrinks away (`spin` holds its radius). */
  flash: 4,
} as const;
export type GlassKindId = (typeof GlassKind)[keyof typeof GlassKind];

export type GlassShard = {
  active: boolean;
  kind: GlassKindId;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  maxAge: number;
  /** Tumble rate (radians / s) and phase: the shard glints when its face turns toward the viewer. */
  spin: number;
  phase: number;
  bounces: number;
  /** Fell over the Void: no more bounces, it sinks into the abyss. */
  sinking: boolean;
  /** Resting on the ground. */
  resting: boolean;
};

/** Glass shard pool with deterministic bursts and bounce/skitter physics. */
export class GlassShardPool {
  readonly shards: GlassShard[] = Array.from({ length: MAX_GLASS_SHARDS }, () => ({
    active: false,
    kind: GlassKind.bulb,
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    age: 0,
    maxAge: 1,
    spin: 0,
    phase: 0,
    bounces: 0,
    sinking: false,
    resting: false,
  }));
  private slot = 0;
  /** Bursts since the audio layer last drained them, and where the latest one broke. */
  bursts = 0;
  burstX = 0;
  burstY = 0;
  burstSize = 0;

  activeCount(): number {
    let n = 0;
    for (let i = 0; i < this.shards.length; i++) if (this.shards[i].active) n++;
    return n;
  }

  private take(): GlassShard {
    // Prefer a free slot; otherwise recycle the oldest shard.
    let oldest = this.slot;
    let oldestAge = -1;
    for (let i = 0; i < this.shards.length; i++) {
      const idx = (this.slot + i) % this.shards.length;
      const s = this.shards[idx];
      if (!s.active) {
        this.slot = (idx + 1) % this.shards.length;
        return s;
      }
      const lifeUsed = s.age / Math.max(0.01, s.maxAge);
      if (lifeUsed > oldestAge) {
        oldestAge = lifeUsed;
        oldest = idx;
      }
    }
    this.slot = (oldest + 1) % this.shards.length;
    return this.shards[oldest];
  }

  private emit(
    kind: GlassKindId,
    x: number,
    y: number,
    z: number,
    angle: number,
    speed: number,
    vz: number,
    maxAge: number,
    spin: number,
    phase: number,
  ): GlassShard {
    const s = this.take();
    s.active = true;
    s.kind = kind;
    s.x = x;
    s.y = y;
    s.z = z;
    s.vx = Math.cos(angle) * speed;
    s.vy = Math.sin(angle) * speed;
    s.vz = vz;
    s.age = 0;
    s.maxAge = maxAge;
    s.spin = spin;
    s.phase = phase;
    s.bounces = 0;
    s.sinking = false;
    s.resting = false;
    return s;
  }

  /**
   * Shatters a structure of `w x h` pixels centred on `(cx, cy)` at height `z`: bulb glass, filament
   * sparks and brass splinters scaled to its footprint, thrown radially (biased by `pushX/pushY`).
   */
  shatterStructure(
    seed: number,
    uid: number,
    cx: number,
    cy: number,
    z: number,
    w: number,
    h: number,
    pushX = 0,
    pushY = 0,
  ): void {
    const area = w * h;
    const glass = Math.min(48, 10 + Math.round(area * 0.7));
    const sparks = Math.min(18, 4 + Math.round(area * 0.22));
    const brass = Math.min(12, 2 + Math.round(area * 0.14));
    const total = glass + sparks + brass;
    this.emit(GlassKind.flash, cx, cy, z, 0, 0, 0, 0.16, Math.max(2, Math.round(Math.max(w, h) * 0.5)), 0);
    for (let i = 0; i < total; i++) {
      const r = (k: number): number => hash01(seed, 7301, uid, i, k);
      let s: GlassShard;
      const kind = i < glass ? GlassKind.bulb : i < glass + sparks ? GlassKind.spark : GlassKind.brass;
      const angle = ((i + r(1) * 0.85) / total) * Math.PI * 2 + r(2) * 0.6;
      const ox = (r(3) - 0.5) * w * 0.6;
      const oy = (r(4) - 0.5) * h * 0.6;
      if (kind === GlassKind.spark) {
        s = this.emit(kind, cx + ox, cy + oy, z + 1 + r(5) * 2, angle, 14 + r(6) * 22, 10 + r(7) * 16,
          0.28 + r(8) * 0.4, 0, 0);
      } else if (kind === GlassKind.brass) {
        s = this.emit(kind, cx + ox, cy + oy, z + r(5), angle, 5 + r(6) * 9, 8 + r(7) * 10,
          2.2 + r(8) * 1.4, 6 + r(9) * 8, r(10) * 6.283);
      } else {
        // Bulb glass: a fast ring of fine shards plus slower heavy pieces near the base.
        const fast = r(11) < 0.6;
        s = this.emit(kind, cx + ox, cy + oy, z + 0.5 + r(5) * 2.5, angle,
          (fast ? 12 : 4) + r(6) * (fast ? 20 : 9), (fast ? 9 : 5) + r(7) * 15,
          2.6 + r(8) * 2.4, 9 + r(9) * 18, r(10) * 6.283);
      }
      s.vx += pushX;
      s.vy += pushY;
    }
    this.bursts++;
    this.burstX = cx;
    this.burstY = cy;
    this.burstSize = Math.max(this.burstSize, area);
  }

  /** A few cool window-glass shards from a city column falling at `(x, y)` from height `z`. */
  shatterWindow(seed: number, key: number, x: number, y: number, z: number, outX: number, outY: number): void {
    const n = 2 + Math.floor(hash01(seed, 7311, key) * 3);
    const base = Math.atan2(outY, outX);
    for (let i = 0; i < n; i++) {
      const r = (k: number): number => hash01(seed, 7313, key, i, k);
      this.emit(GlassKind.window, x + 0.5, y + 0.5, z, base + (r(1) - 0.5) * 2.2, 4 + r(2) * 10, 3 + r(3) * 9,
        1.8 + r(4) * 1.8, 8 + r(5) * 16, r(6) * 6.283);
    }
  }

  /** Advances every shard one tick: gravity, bounce with energy loss, skitter friction, and Void sinking. */
  step(world: VoidWorld, dt: number): void {
    const { w, h } = world.grid;
    for (let i = 0; i < this.shards.length; i++) {
      const s = this.shards[i];
      if (!s.active) continue;
      s.age += dt;
      if (s.age >= s.maxAge) {
        s.active = false;
        continue;
      }
      if (s.kind === GlassKind.flash) continue;
      if (s.kind === GlassKind.spark) {
        // Sparks are light: strong drag, little gravity, and they burn out before landing.
        const drag = Math.exp(-3.2 * dt);
        s.vx *= drag;
        s.vy *= drag;
        s.vz -= GLASS_GRAVITY_PX * 0.45 * dt;
        s.x += s.vx * dt;
        s.y += s.vy * dt;
        s.z = Math.max(0, s.z + s.vz * dt);
        continue;
      }
      if (s.resting) {
        // Lying shards slow to a stop; a slab of the ground giving way to the Void drops them.
        const fric = Math.exp(-9 * dt);
        s.vx *= fric;
        s.vy *= fric;
        s.x += s.vx * dt;
        s.y += s.vy * dt;
        const gx = Math.floor(s.x);
        const gy = Math.floor(s.y);
        if (gx >= 0 && gx < w && gy >= 0 && gy < h && world.material[gy * w + gx] === CellMaterial.VOID) {
          s.resting = false;
          s.sinking = true;
        }
        continue;
      }
      s.vz -= GLASS_GRAVITY_PX * dt;
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      s.z += s.vz * dt;
      if (s.sinking) {
        if (s.z < GLASS_ABYSS_Z) s.active = false;
        continue;
      }
      if (s.z > 0) continue;
      const gx = Math.floor(s.x);
      const gy = Math.floor(s.y);
      if (gx < 0 || gx >= w || gy < 0 || gy >= h) {
        s.active = false;
        continue;
      }
      if (world.material[gy * w + gx] === CellMaterial.VOID) {
        s.sinking = true;
        continue;
      }
      // Bounce: glass keeps a little lift and skids; brass thuds.
      s.z = 0;
      s.bounces++;
      const restitution = s.kind === GlassKind.brass ? 0.22 : 0.36;
      const skid = s.kind === GlassKind.brass ? 0.45 : 0.62;
      s.vz = -s.vz * restitution;
      s.vx *= skid;
      s.vy *= skid;
      // Each impact knocks the tumble a little slower.
      s.spin *= 0.7;
      if (s.vz < 2.2 || s.bounces >= 4) {
        s.vz = 0;
        s.resting = true;
      }
    }
  }
}

/** Shard colours: dim, body and glint per kind. */
const GLASS_COLORS: Record<GlassKindId, readonly [string, string, string]> = {
  [GlassKind.bulb]: ["#8a4f22", "#f0a659", "#fff4d6"],
  [GlassKind.spark]: ["#ff6a10", "#ffb347", "#fff1c4"],
  [GlassKind.brass]: ["#5b3a1e", "#a8792f", "#f2cf7a"],
  [GlassKind.window]: ["#4b6f86", "#9fd2ec", "#f2fbff"],
  [GlassKind.flash]: ["#ff7a1a", "#ffd27a", "#fff8e6"],
};

/**
 * Colour of a shard this frame, or null when it should not be drawn. Glass glints white whenever its
 * tumbling face catches the light (and once in a while when lying still), fading out at end of life.
 */
export function glassShardColor(s: GlassShard, reduceEffects: boolean): string | null {
  const life = s.age / s.maxAge;
  const [dim, body, glint] = GLASS_COLORS[s.kind];
  if (s.kind === GlassKind.flash) return life < 0.35 ? glint : life < 0.7 ? body : dim;
  if (s.kind === GlassKind.spark) {
    if (life > 0.75) return dim;
    return life < 0.3 ? glint : body;
  }
  // Last fifth of life: the shard flickers out on alternating frames of a fixed schedule.
  if (life > 0.8 && Math.floor(s.age * 20 + s.phase * 3) % 3 === 0) return null;
  if (s.sinking) return s.z < -6 ? dim : body;
  if (reduceEffects) return body;
  const face = Math.sin(s.age * s.spin + s.phase);
  if (!s.resting) return face > 0.72 ? glint : face < -0.4 ? dim : body;
  // Resting glass catches the light in brief, rare twinkles.
  const twinkle = Math.sin(s.age * 5.3 + s.phase * 7.1);
  return twinkle > 0.97 ? glint : life > 0.6 ? dim : body;
}
