/** High-performance world renderer for Void Defense.
 *
 * Key architecture:
 * - Dirty-chunk offscreen canvas caching (`CHUNK_SIZE = 16` cells, rendered at
 *   one raster pixel per simulation cell). The cached layer holds everything static: warm
 *   graphite streets and stepped skyscraper rooftops with directional shadows, the
 *   countryside (grass, meadow, forest canopy, crop rows, orchards, dirt lanes, river and
 *   bridges, homesteads and barns), the anomaly's spiral nebula and star field composed
 *   around the nearest portal, and the corruption band: land within `CORRUPTION_REACH`
 *   of the Void stained violet, cracked with magenta veins and ending in a dark cliff
 *   with a glowing rim. Only chunks touched by erosion, debris or construction repaint.
 * - Dynamic passes each frame: frontier corona and lightning veins, the black hole's
 *   photon ring, layered event-horizon rings, counter-rotating accretion arcs, lensed
 *   light streaks and orbiting sparkles, twinkling stars, torn-off land slabs drifting
 *   inward with prismatic sparks, traffic, towers, 1x1 riflemen, 1x2 engineers, 2x2
 *   mechs, shells, shockwaves and lasers.
 * - Integer camera zoom/pan math and precision placement Loupe. */

import { farmSoilColor, isWheat, wheatLean } from "./farms.ts";
import { dist } from "../exact.ts";
import { stream } from "../random.ts";
import {
  ARCH_PALETTES,
  type ArchPalette,
  type BuildingHeightMode,
  BuildingSpriteCache,
  type CachedBuildingSprite,
  cellTierElevation,
  elevationOf,
  MAX_ELEVATION_PX,
  TOWER_ELEVATION_PX,
  towerRoofElevation,
} from "./elevation.ts";
import {
  blendTimeOfDayPresets,
  BUILDING_LIGHT_BUDGET,
  collectSceneLights,
  INFANTRY_SOBEL_NORMALS,
  LightingEngine,
  type LightingQualityMode,
  normalizeVoidTimeOfDay,
  normalizeVoidWeather,
  parseColorRgb01,
  looseMaterialLight,
  shadeLooseMaterial,
  stepWetness,
  TIME_OF_DAY_PRESETS,
  type TimeOfDayPreset,
  TOWER_SOBEL_NORMALS,
  type VoidTimeOfDay,
  type VoidWeatherMode,
} from "./lighting.ts";
import { drawBlackHole } from "./black-hole.ts";
import { isOccludedByLedge, paintVoidLedge } from "./ledge.ts";
import { valueNoise } from "./portal-noise.ts";
import { computeOrganismContour, computeNodeContour, paintOrganismContour, paintNodeContour } from "./contour.ts";
import {
  paintVoidInteriorDirect,
  paintVoidRipples,
  sampleStarNest,
  starNestColor,
} from "./interior.ts";
import { pixelPainter } from "./pixel-painter.ts";
import { Loupe } from "./loupe.ts";
import { CHUNK_SIZE, CORRUPTION_REACH, PARKING_STREET_TIER, PIXEL_AREA, VOID_CONTEST_COSTS, pixels } from "./config.ts";
import { hash, hash01 } from "./grid.ts";
import {
  CellMaterial,
  type Civilian,
  type DebrisFragment,
  type FallingChunk,
  type LaserBeam,
  LandCover,
  type MetroBuilding,
  type PlacedTower,
  type StrikeId,
  type TowerTypeId,
  type VoidPortal,
} from "./model.ts";
import {
  computeDebrisHeat,
  FALL_GRAVITY_PX,
  MAX_DEBRIS_CHUNKS_DESKTOP,
  MAX_DEBRIS_CHUNKS_MOBILE,
  moltenColorAtHeat,
  moltenGlowColorAtHeat,
  VOID_ABYSS_Z,
} from "./physics.ts";
import {
  MAX_SPARKS_HIGH,
  MAX_SPARKS_LOW,
  MAX_SPARKS_MEDIUM,
} from "./void-fluid.ts";
import { reflectionColor, SurfaceReflections } from "./reflections.ts";
import { findStreetPath, isCityStreet, type StreetBfsScratch } from "./street-routes.ts";
import { deliveryCarPose, depotLinks, laneOffset, tripHeading, type DeliveryRoute } from "./deliveries.ts";
import { streetFireFlicker } from "./street-fires.ts";
import type { VoidSim } from "./sim.ts";
import { STRIKE_SPECS, TOWER_SPECS, canMountOnRoof, footprintBuilding, towerRange } from "./towers.ts";
import { forEachTowerSpritePixel, TOWER_HALO_ALPHA } from "./tower-sprites.ts";
import { forEachUnitPixel } from "./unit-sprites.ts";
import { GlassKind, type GlassShard, glassShardColor } from "./glass-shards.ts";
import type { VoidWorld } from "./world.ts";

export { findStreetPath, type StreetBfsScratch } from "./street-routes.ts";

const DEBRIS_HEAT_STEPS = 64;
const debrisGlowColors = Array.from({ length: DEBRIS_HEAT_STEPS + 1 }, (_, i) =>
  moltenGlowColorAtHeat(i / DEBRIS_HEAT_STEPS),
);

function fragmentHeat(fragment: DebrisFragment, distance: number, coreRadius: number): number {
  return computeDebrisHeat(distance, fragment.startDist ?? 24, coreRadius > 0 ? coreRadius : 5,
    fragment.life / Math.max(0.01, fragment.maxLife));
}

/** Side of the local window a chunk's distance-to-Void transform runs on (chunk plus margin). */
const DIST_WINDOW = CHUNK_SIZE + CORRUPTION_REACH * 2;
/** Padded stride (1-cell CHAMFER_INF border on all sides so inner loops need no bounds checks). */
const DIST_STRIDE = DIST_WINDOW + 2;
/** Chamfer 3-4 distance: orthogonal step 3, diagonal step 4, so `value / 3` approximates cells. */
const CHAMFER_INF = 0x7fff;

/** Quantized violet stain for the corruption band, indexed by chamfer distance (0..3*REACH). */
const CORRUPTION_ALPHAS: readonly number[] = (() => {
  const out: number[] = [];
  for (let k = 0; k <= CORRUPTION_REACH * 3 + 2; k++) {
    const dv = k / 3;
    const t = Math.pow(Math.max(0, 1 - dv / (CORRUPTION_REACH + 0.6)), 1.5);
    out.push(Math.round(0.7 * t * 256));
  }
  return out;
})();

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;
const hexAbgrCache = new Map<string, number>();

function packAbgr(r: number, g: number, b: number, alpha = 255): number {
  return IS_LITTLE_ENDIAN
    ? ((alpha << 24) | (b << 16) | (g << 8) | r) >>> 0
    : ((r << 24) | (g << 16) | (b << 8) | alpha) >>> 0;
}

/** Quantized frontier corona tints in world-raster RGBA format. */
const FRONTIER_TINTS = Uint32Array.from({ length: 32 }, (_, i) =>
  packAbgr(178, 62, 232, Math.round((0.1 + 0.28 * i / 31) * 255)),
);
const METEOR_SPRITE_CENTER = 14;
const METEOR_DIRECTIONS = [
  [1, 0], [0.707, 0.707], [0, 1], [-0.707, 0.707],
  [-1, 0], [-0.707, -0.707], [0, -1], [0.707, -0.707],
] as const;

function hexToAbgr(hex: string): number {
  let v = hexAbgrCache.get(hex);
  if (v !== undefined) return v;
  const r = parseInt(hex.slice(1, 3), 16) & 0xff;
  const g = parseInt(hex.slice(3, 5), 16) & 0xff;
  const b = parseInt(hex.slice(5, 7), 16) & 0xff;
  v = packAbgr(r, g, b);
  hexAbgrCache.set(hex, v);
  return v;
}

function blendAbgr(dst: number, or: number, og: number, ob: number, alpha256: number): number {
  if (alpha256 <= 0) return dst;
  const inv = 256 - alpha256;
  if (IS_LITTLE_ENDIAN) {
    const r = ((dst & 0xff) * inv + or * alpha256) >> 8;
    const g = (((dst >>> 8) & 0xff) * inv + og * alpha256) >> 8;
    const b = (((dst >>> 16) & 0xff) * inv + ob * alpha256) >> 8;
    return (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
  }
  const r = (((dst >>> 24) & 0xff) * inv + or * alpha256) >> 8;
  const g = (((dst >>> 16) & 0xff) * inv + og * alpha256) >> 8;
  const b = (((dst >>> 8) & 0xff) * inv + ob * alpha256) >> 8;
  return ((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0;
}

const RIM_ABGR_INNER = packAbgr(0x4b, 0x21, 0x70);
const RIM_ABGR_OUTER = packAbgr(0x34, 0x18, 0x4f);

/** Spiral-nebula colour ramp around a portal, from deep space to hot magenta. */
const NEBULA_RAMP: readonly string[] = [
  "#07041a",
  "#120a33",
  "#1f1050",
  "#2f176f",
  "#4a1f93",
  "#6e2bb4",
  "#9a36cf",
  "#c746dd",
  "#ff6ee8",
];

function nebulaColor(intensity: number): string {
  const i = Math.max(0, Math.min(NEBULA_RAMP.length - 1, Math.floor(intensity * (NEBULA_RAMP.length - 0.001))));
  return NEBULA_RAMP[i];
}

export type DragPreview =
  | { kind: "tower"; type: TowerTypeId; x: number; y: number; valid: boolean }
  | { kind: "strike"; strike: StrikeId; x: number; y: number; valid: boolean }
  | { kind: "reticle"; towerUid: number; x: number; y: number }
  | { kind: "blueprint"; points: { x: number; y: number }[] };

export interface BuildingDoor {
  bldIdx: number;
  x: number;
  y: number;
}

/** Delivery car light-trail length in world pixels. */
const DELIVERY_TRAIL_LEN = 12;
/** Depot beam: a Tron light pulse runs along the street route from depot A to B at `SPEED` px/s (each
 * leg clamped to `LEG_MIN..LEG_MAX` s), pauses `GAP` s, then runs back from B to A. Each lit pixel
 * fades over `WALL` s behind the head, down to the link's rest opacity. */
const DEPOT_BEAM_SPEED = 900;
const DEPOT_BEAM_LEG_MIN_S = 0.22;
const DEPOT_BEAM_LEG_MAX_S = 0.7;
const DEPOT_BEAM_GAP_S = 0.08;
const DEPOT_BEAM_WALL_S = 0.16;
export const DEPOT_LINK_REST_ALPHA = 0.05;

/** Whole-pixel bodies for street fire props (3 columns x 2 rows; trash cans use the first 2 columns). */
const STREET_FIRE_BODY: readonly (readonly string[])[] = [
  ["#7a828e", "#5d646f", "#000000", "#3b4049", "#2a2e35", "#000000"],
  ["#2f2a27", "#4a3f38", "#3d342e", "#5a4a3e", "#4a3f38", "#332c28"],
  ["#55524a", "#6a5d44", "#3a3a36", "#3a3d33", "#4b4a3a", "#2f3330"],
];

export interface TronCycle {
  fromDoorIdx: number;
  toDoorIdx: number;
  path: readonly { x: number; y: number }[];
  color: string;
  dist: number;
  speed: number;
}

export const TRON_CYCLE_COLORS = [
  "#00e5ff",
  "#18d8ff",
  "#48e5ff",
  "#00c8ff",
  "#66f0ff",
] as const;

function findBuildingDoor(world: VoidWorld, b: MetroBuilding): { x: number; y: number } | null {
  const cx = b.x + Math.floor(b.w / 2);
  const cy = b.y + Math.floor(b.h / 2);
  if (isCityStreet(world, cx, b.y - 1)) return { x: cx, y: b.y - 1 };
  if (isCityStreet(world, cx, b.y + b.h)) return { x: cx, y: b.y + b.h };
  if (isCityStreet(world, b.x - 1, cy)) return { x: b.x - 1, y: cy };
  if (isCityStreet(world, b.x + b.w, cy)) return { x: b.x + b.w, y: cy };
  for (let x = b.x; x < b.x + b.w; x++) {
    if (isCityStreet(world, x, b.y - 1)) return { x, y: b.y - 1 };
    if (isCityStreet(world, x, b.y + b.h)) return { x, y: b.y + b.h };
  }
  for (let y = b.y; y < b.y + b.h; y++) {
    if (isCityStreet(world, b.x - 1, y)) return { x: b.x - 1, y };
    if (isCityStreet(world, b.x + b.w, y)) return { x: b.x + b.w, y };
  }
  return null;
}

/** Collects all buildings that border at least one city street cell. */
export function collectBuildingDoors(world: VoidWorld): BuildingDoor[] {
  const doors: BuildingDoor[] = [];
  for (let i = 0; i < world.buildings.length; i++) {
    const door = findBuildingDoor(world, world.buildings[i]);
    if (door) doors.push({ bldIdx: i, x: door.x, y: door.y });
  }
  return doors;
}

export class VoidRenderer {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly terrainLayer: HTMLCanvasElement;
  private readonly sceneLayer: HTMLCanvasElement;
  private readonly ledgeLayer: HTMLCanvasElement;
  private readonly ledgeCtx: CanvasRenderingContext2D;
  private ledgeDirty = true;
  private ledgeFrontierRevision = -1;
  private ledgeQualityKey = "";
  private ledgeImage: ImageData | null = null;
  private readonly frontierLayer: HTMLCanvasElement;
  private readonly frontierCtx: CanvasRenderingContext2D;
  private frontierImage: ImageData | null = null;
  private frontierRaster = new Uint32Array(0);
  private readonly frontierPainted: number[] = [];
  private readonly frontierSparks: number[] = [];
  private readonly meteorTrails: ({ image: HTMLCanvasElement; x0: number; y0: number } | undefined)[] = [];
  private terrainImageData: ImageData | null = null;
  private terrainU32 = new Uint32Array(0);
  private shadowMap = new Uint8Array(0);
  private shadowQueued = new Uint8Array(0);
  private readonly shadowUpdates: number[] = [];
  private prevBuildingAt = new Int32Array(0);
  private prevColumnFloors = new Uint8Array(0);
  private prevTowerAt = new Int32Array(0);
  private prevMatCover = new Uint8Array(0);
  private buildingElevs = new Uint8Array(0);
  private livestockWorld: VoidWorld | null = null;
  private livestockList: { x: number; y: number; idx: number; isCow: boolean }[] = [];
  private wheatWorld: VoidWorld | null = null;
  private evenWheatCells: number[] = [];
  private walkerBuckets: { x: number; y: number }[][] = [];
  private walkerBucketW = 0;
  private readonly dirtyWalkerBuckets: number[] = [];
  private readonly nearbyWalkers: { x: number; y: number }[] = [];
  private farmScorch: Uint8Array = new Uint8Array(0);
  private readonly sceneCtx: CanvasRenderingContext2D;
  private readonly pixelCtx: CanvasRenderingContext2D;
  private readonly tctx: CanvasRenderingContext2D;
  private renderedWorld: VoidWorld | null = null;
  private renderedHeightMode: BuildingHeightMode = "full";
  /** Last painted state of each world pixel, including neighboring corrosion/shadow. */
  private paintedPixels = new Float64Array(0);
  private paintedNeighbors = new Float64Array(0);
  /** Cached deep-space backdrop (stars and a faint nebula wash) behind the board. */
  private backdrop: HTMLCanvasElement | null = null;
  /** Scratch chamfer distance-to-Void window for the chunk being painted (tenths of cells ×3). */
  private readonly distWindow = new Int16Array(DIST_STRIDE * DIST_STRIDE).fill(CHAMFER_INF);
  /** Origin of `distWindow` in cell coordinates for the chunk being painted. */
  private distOx = 0;
  private distOy = 0;
  /** Milliseconds spent in each pass of the last `draw` (`voidFrameTimes()` in the console). */
  readonly lastTimings: Record<string, number> = {};
  readonly loupe = new Loupe();
  /** When true, suppresses dynamic shimmer/lensing overlays for reduced-motion accessibility & comparison. */
  reduceEffects = false;
  /** Oblique building height projection (`full`, `low`, or `flat`). */
  buildingHeight: BuildingHeightMode = "full";
  /** User-selected lighting quality (`low`, `medium`, or `high`) and runtime auto-dropped tier. */
  lightingQuality: LightingQualityMode = "high";
  effectiveLightingQuality: LightingQualityMode = "high";
  private slowLightFrames = 0;
  private fastLightFrames = 0;
  /** Active Time of Day lighting preset (`day`, `sunset`, or `night`) with smooth mode blending. */
  timeOfDay: VoidTimeOfDay = "night";
  /** Active weather state (`clear` or `rain`) and surface wetness (`0..1`, ramps over 20 s, dries over 60 s). */
  weather: VoidWeatherMode = "clear";
  wetness = 0;
  private fromPreset: TimeOfDayPreset = TIME_OF_DAY_PRESETS.night;
  private toPreset: TimeOfDayPreset = TIME_OF_DAY_PRESETS.night;
  private presetBlendT = 1;
  private buildingLightBudget?: number;
  /** Per-building elevated roof & south-facade sprite cache. */
  readonly spriteCache = new BuildingSpriteCache();
  /** Tiled 2.5D bump-mapped surface lighting, surface glows and dynamic cast shadows. */
  readonly lighting = new LightingEngine();
  readonly reflections = new SurfaceReflections();
  private lastDirtyChunks = new Uint8Array(0);
  private geomDirtyChunks = new Uint8Array(0);
  private paintDirtyChunks = new Uint8Array(0);
  private reflDirtyChunks = new Uint8Array(0);
  private placementPulses: { x: number; y: number; ageMs: number }[] = [];
  private incomePopups: { x: number; y: number; text: string; ageMs: number }[] = [];
  private outcomeFlashMs = 0;
  private outcomeFlashWon = true;

  setWeather(mode: VoidWeatherMode, immediate = false): void {
    const clean = normalizeVoidWeather(mode);
    this.weather = clean;
    if (immediate) {
      this.wetness = clean === "rain" ? 1 : 0;
    }
  }

  setTimeOfDay(mode: VoidTimeOfDay, immediate = false): void {
    const clean = normalizeVoidTimeOfDay(mode);
    const nextPreset = TIME_OF_DAY_PRESETS[clean];
    if (immediate || this.reduceEffects) {
      this.timeOfDay = clean;
      this.fromPreset = nextPreset;
      this.toPreset = nextPreset;
      this.presetBlendT = 1;
      return;
    }
    if (this.toPreset.id === clean && this.presetBlendT >= 1) {
      this.timeOfDay = clean;
      return;
    }
    this.fromPreset = blendTimeOfDayPresets(this.fromPreset, this.toPreset, this.presetBlendT);
    this.toPreset = nextPreset;
    this.timeOfDay = clean;
    this.presetBlendT = 0;
  }

  triggerPlacementPulse(wx: number, wy: number): void {
    if (this.reduceEffects) return;
    if (this.placementPulses.length >= 12) this.placementPulses.shift();
    this.placementPulses.push({ x: wx, y: wy, ageMs: 0 });
  }

  triggerIncomePopup(wx: number, wy: number, amount: number): void {
    if (this.reduceEffects || amount <= 0) return;
    if (this.incomePopups.length >= 8) this.incomePopups.shift();
    this.incomePopups.push({ x: wx, y: wy, text: `+${amount}`, ageMs: 0 });
  }

  triggerOutcomeFlash(won: boolean): void {
    if (this.reduceEffects) return;
    this.outcomeFlashMs = 280;
    this.outcomeFlashWon = won;
  }

  // Tron light cycle trails along streets connecting random buildings across the map
  private buildingDoors: BuildingDoor[] = [];
  private cycles: TronCycle[] = [];
  /** Directed depot link keys seen last frame, so a new link retriggers its pair's beam. */
  private depotLinkKeys = new Set<string>();
  /** Beam run per linked depot pair (`lo|hi` uids): when it started (wall-clock seconds, null while
   * waiting for a street route) and the street path it runs, oriented from the depot that fires first. */
  private depotBeams = new Map<string, { firstUid: number; started: number | null; path: { x: number; y: number }[] | null }>();
  private cyclesWorld: VoidWorld | null = null;
  private bfsScratch: StreetBfsScratch | null = null;
  private lastTimeMs = 0;

  // Cached seeded spiral wisps for living Void interior

  /** Pre-allocated pool of 60 cosmetic street civilians who flee encroaching Void and fall if their street becomes Void. */
  readonly civilians: Civilian[] = Array.from({ length: 60 }, () => ({
    active: false,
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    color: "#ffe49e",
    falling: false,
  }));
  private civiliansWorld: VoidWorld | null = null;
  private civilianSpawnSlot = 0;
  private lastSeenCollapseTick = 0;
  private shakeMs = 0;
  private shakeCooldownUntil = 0;

  /** Camera state: `s` = zoom multiplier (1 = fit board), `x, y` = canvas pixel pan. */
  readonly cam = { s: 1, x: 0, y: 0 };
  px = 4; // device pixels per cell at zoom 1
  static readonly MAX_ZOOM = 7;
  /** Camera zoom at or above which a large building collapse may shake the view. */
  static readonly SHAKE_MIN_ZOOM = 2;
  private needsResize = true;
  private lastResizeW = 0;
  private lastResizeH = 0;
  private isPhoneDevice = false;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false })!;
    this.sceneLayer = document.createElement("canvas");
    this.sceneCtx = this.sceneLayer.getContext("2d", { alpha: false })!;
    this.pixelCtx = pixelPainter(this.sceneCtx);
    this.terrainLayer = document.createElement("canvas");
    this.tctx = this.terrainLayer.getContext("2d", { alpha: false })!;
    this.ledgeLayer = document.createElement("canvas");
    this.ledgeCtx = this.ledgeLayer.getContext("2d")!;
    this.frontierLayer = document.createElement("canvas");
    this.frontierCtx = this.frontierLayer.getContext("2d")!;
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => {
        this.needsResize = true;
      });
      ro.observe(canvas);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("resize", () => {
        this.needsResize = true;
      });
    }
  }

  resize(worldW: number, worldH: number): void {
    if (!this.needsResize && this.lastResizeW === worldW && this.lastResizeH === worldH && this.canvas.width > 0) {
      return;
    }
    this.needsResize = false;
    this.lastResizeW = worldW;
    this.lastResizeH = worldH;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const clientW = this.canvas.clientWidth || 800;
    const clientH = this.canvas.clientHeight || 600;
    const minViewport = typeof window !== "undefined" ? Math.min(window.innerWidth || clientW, window.innerHeight || clientH) : Math.min(clientW, clientH);
    const coarse = typeof window !== "undefined" && Boolean(window.matchMedia?.("(pointer: coarse)").matches);
    this.isPhoneDevice = minViewport <= 540 || (coarse && minViewport <= 820);
    const cw = Math.max(1, Math.round(clientW * dpr));
    const ch = Math.max(1, Math.round(clientH * dpr));
    const fit = Math.min(cw / worldW, ch / worldH);
    if (
      this.canvas.width !== cw ||
      this.canvas.height !== ch ||
      Math.abs(this.px - fit) > 0.01
    ) {
      this.canvas.width = cw;
      this.canvas.height = ch;
      this.px = fit;
      this.clampCam(worldW, worldH);
    }
  }

  private pixelScale(zoom = this.cam.s): number {
    const scale = zoom * this.px;
    // Keep the full-city overview fitted; close zoom uses uniform device-pixel blocks.
    return zoom > 1 && scale >= 1 ? Math.max(1, Math.round(scale)) : scale;
  }

  /** True when world pixel (`fx`, `fy`) is inside the visible canvas. */
  private isWorldPointOnScreen(fx: number, fy: number): boolean {
    const scale = this.pixelScale();
    const x = fx * scale + this.cam.x;
    const y = fy * scale + this.cam.y;
    return x >= 0 && y >= 0 && x <= this.canvas.width && y <= this.canvas.height;
  }

  toCell(clientX: number, clientY: number): { fx: number; fy: number; cx: number; cy: number } {
    const r = this.canvas.getBoundingClientRect();
    const x = ((clientX - r.left) / Math.max(1, r.width)) * this.canvas.width;
    const y = ((clientY - r.top) / Math.max(1, r.height)) * this.canvas.height;
    const fx = (x - this.cam.x) / this.pixelScale();
    const fy = (y - this.cam.y) / this.pixelScale();
    return { fx, fy, cx: Math.floor(fx), cy: Math.floor(fy) };
  }

  toClient(fx: number, fy: number): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    const x = fx * this.pixelScale() + this.cam.x;
    const y = fy * this.pixelScale() + this.cam.y;
    return {
      x: r.left + (x / Math.max(1, this.canvas.width)) * r.width,
      y: r.top + (y / Math.max(1, this.canvas.height)) * r.height,
    };
  }

  /** Read-only projection of a world coordinate into canvas viewport space for positional audio. */
  worldToViewport(fx: number, fy: number): { x: number; y: number; w: number; h: number; zoom: number } {
    const scale = this.pixelScale();
    return {
      x: fx * scale + this.cam.x,
      y: fy * scale + this.cam.y,
      w: Math.max(1, this.canvas.width),
      h: Math.max(1, this.canvas.height),
      zoom: this.cam.s,
    };
  }

  panBy(dxClient: number, dyClient: number, worldW: number, worldH: number): void {
    const r = this.canvas.getBoundingClientRect();
    this.cam.x += (dxClient / Math.max(1, r.width)) * this.canvas.width;
    this.cam.y += (dyClient / Math.max(1, r.height)) * this.canvas.height;
    this.clampCam(worldW, worldH);
  }

  zoomAt(clientX: number, clientY: number, factor: number, worldW: number, worldH: number): void {
    const r = this.canvas.getBoundingClientRect();
    const px = ((clientX - r.left) / Math.max(1, r.width)) * this.canvas.width;
    const py = ((clientY - r.top) / Math.max(1, r.height)) * this.canvas.height;
    const nextS = Math.max(0.85, Math.min(VoidRenderer.MAX_ZOOM, this.cam.s * factor));
    const k = this.pixelScale(nextS) / this.pixelScale();
    this.cam.x = px - (px - this.cam.x) * k;
    this.cam.y = py - (py - this.cam.y) * k;
    this.cam.s = nextS;
    this.clampCam(worldW, worldH);
  }

  resetCam(worldW: number, worldH: number): void {
    this.cam.s = 1;
    this.cam.x = 0;
    this.cam.y = 0;
    this.clampCam(worldW, worldH);
  }

  private clampCam(worldW: number, worldH: number): void {
    const scale = this.pixelScale();
    const bw = worldW * scale;
    const bh = worldH * scale;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const roofMargin = Math.ceil(MAX_ELEVATION_PX * scale);
    this.cam.x = bw <= cw ? (cw - bw) * 0.5 : Math.min(60, Math.max(cw - bw - 60, this.cam.x));
    this.cam.y =
      bh + roofMargin <= ch
        ? (ch - bh + roofMargin) * 0.5
        : Math.min(60 + roofMargin, Math.max(ch - bh - 60, this.cam.y));
    this.cam.x = Math.round(this.cam.x);
    this.cam.y = Math.round(this.cam.y);
  }

  /** The roof a tower placement preview would stand on: building id (-1 at street level) and its elevation. */
  private previewRoof(
    world: VoidWorld,
    preview: { type: TowerTypeId; x: number; y: number },
  ): { id: number; elev: number } {
    const spec = TOWER_SPECS[preview.type];
    const id = canMountOnRoof(preview.type) ? footprintBuilding(world, preview.x, preview.y, spec.w, spec.h) : -1;
    if (id < 0) return { id: -1, elev: 0 };
    return {
      id,
      elev: towerRoofElevation(world, { x: preview.x, y: preview.y, w: spec.w, h: spec.h, roofBuildingId: id }, this.buildingHeight),
    };
  }

  /** Whether a building south of rooftop turret `t` rises in front of it on screen. */
  private rooftopTowerOccluded(world: VoidWorld, t: PlacedTower): boolean {
    const { w, h } = world.grid;
    const screenY = t.y + t.h - 1 - towerRoofElevation(world, t, this.buildingHeight);
    for (let px = t.x; px < t.x + t.w; px += Math.max(1, t.w - 1)) {
      let lastBId = -1;
      for (let dy = 1; dy <= MAX_ELEVATION_PX; dy++) {
        const gy = t.y + t.h - 1 + dy;
        if (gy >= h || px < 0 || px >= w) break;
        const bId = world.buildingAt[gy * w + px];
        if (bId < 0 || bId === t.roofBuildingId || bId === lastBId) continue;
        lastBId = bId;
        const sp = this.spriteCache.getSprite(world, world.buildings[bId], this.buildingHeight, false);
        if (sp.intactCount > 0 && screenY >= sp.y && screenY < sp.bottomY) return true;
      }
    }
    return false;
  }

  /** Picks the topmost visible structure (tower or elevated building roof/facade) at client coordinates. */
  pickStructureAt(
    world: VoidWorld,
    towers: readonly PlacedTower[],
    clientX: number,
    clientY: number,
  ): { kind: "tower"; uid: number } | { kind: "building"; id: number } | null {
    const { fx, fy } = this.toCell(clientX, clientY);
    return this.spriteCache.pickStructureAt(world, towers, fx, fy, this.buildingHeight);
  }

  /** Picks a street route from `fromDoorIdx` (or a random building if -1 / eroded) to another random building on the map. */
  private pickRandomRoute(
    world: VoidWorld,
    fromDoorIdx: number,
  ): { fromDoorIdx: number; toDoorIdx: number; path: { x: number; y: number }[] } | null {
    const count = this.buildingDoors.length;
    if (count < 2) return null;

    const n = world.grid.w * world.grid.h;
    if (!this.bfsScratch || this.bfsScratch.parent.length !== n) {
      this.bfsScratch = { parent: new Int32Array(n), queue: new Int32Array(n) };
    }

    const validStart =
      fromDoorIdx >= 0 &&
      fromDoorIdx < count &&
      isCityStreet(world, this.buildingDoors[fromDoorIdx].x, this.buildingDoors[fromDoorIdx].y);

    const rand = stream("effects");
    for (let attempt = 0; attempt < 10; attempt++) {
      const startIdx =
        validStart && attempt < 5
          ? fromDoorIdx
          : Math.floor(rand() * count);
      const destIdx = Math.floor(rand() * count);
      if (destIdx === startIdx) continue;

      const start = this.buildingDoors[startIdx];
      const dest = this.buildingDoors[destIdx];
      const path = findStreetPath(world, start.x, start.y, dest.x, dest.y, this.bfsScratch);
      if (path) {
        return { fromDoorIdx: startIdx, toDoorIdx: destIdx, path };
      }
    }
    return null;
  }

  /** Paints deterministic slanted whole-pixel rain droplets (1–2 per 16x16 tile) and tiny impact splash pixels,
   * shaded by nearby point lights and neon halos so raindrops glint softly near bright fixtures. */
  /** Whole-pixel unit shots, drawn from their muzzle to their target and fading over their life. */
  private paintShots(ctx: CanvasRenderingContext2D, shots: readonly LaserBeam[], tick: number): void {
    const px = (x: number, y: number, color: string): void => {
      ctx.fillStyle = color;
      ctx.fillRect(x, y, 1, 1);
    };
    for (let si = 0; si < shots.length; si++) {
      const b = shots[si];
      const style = b.style ?? "arc";
      const age = b.life ? Math.max(0, Math.min(1, 1 - b.ttl / b.life)) : 0.3;
      // Start at the weapon's muzzle on the unit sprite (rifle, launch tube, arm cannon, needle).
      const x1 = Math.round(b.x1);
      const y1 = Math.round(b.y1);
      const face = x1 < Math.round(b.x0) ? -1 : 1;
      const muzzleX = style === "rocket" ? 3 : style === "stitch" ? 0 : 2;
      const x0 = Math.round(b.x0) + face * muzzleX;
      const y0 = Math.round(b.y0) - (style === "arc" || style === "stitch" ? 1 : 2);
      const dx = x1 - x0;
      const dy = y1 - y0;
      const steps = Math.max(Math.abs(dx), Math.abs(dy));
      // Perpendicular unit step for jitter and beam width.
      const perpX = Math.abs(dy) > Math.abs(dx) ? 1 : 0;
      const perpY = perpX ? 0 : 1;
      const seed = (x0 * 73856093) ^ (y0 * 19349663) ^ (tick * 83492791);
      const core = age < 0.5 ? "#fff1c4" : "#ffd27a";
      const rim = style === "rocket" ? "#ff6a10" : "#ff9a2e";
      const prev = ctx.globalCompositeOperation;
      if (style === "beam") {
        // Thick plasma beam: white-hot core, orange sheath and a soft additive glow.
        ctx.globalCompositeOperation = "lighter";
        ctx.fillStyle = `rgba(255, 120, 30, ${(0.32 * (1 - age)).toFixed(3)})`;
        for (let i = 0; i <= steps; i++) {
          const x = Math.round(x0 + (dx * i) / Math.max(1, steps));
          const y = Math.round(y0 + (dy * i) / Math.max(1, steps));
          ctx.fillRect(x - perpX * 2, y - perpY * 2, 1, 1);
          ctx.fillRect(x + perpX * 2, y + perpY * 2, 1, 1);
        }
        ctx.globalCompositeOperation = prev;
        for (let i = 0; i <= steps; i++) {
          const x = Math.round(x0 + (dx * i) / Math.max(1, steps));
          const y = Math.round(y0 + (dy * i) / Math.max(1, steps));
          px(x - perpX, y - perpY, rim);
          px(x + perpX, y + perpY, rim);
          px(x, y, core);
        }
      } else if (style === "rocket") {
        // Rocket streak: a smoke trail of grey puffs behind a white-hot head that has reached the target.
        for (let i = 0; i <= steps; i++) {
          const x = Math.round(x0 + (dx * i) / Math.max(1, steps));
          const y = Math.round(y0 + (dy * i) / Math.max(1, steps));
          const fromHead = steps - i;
          if (fromHead <= 1) px(x, y, core);
          else if (fromHead <= 3) px(x, y, "#ffb347");
          else if (((i + tick) & 1) === 0) px(x, y, age < 0.5 ? "#5c5864" : "#3b3940");
        }
      } else if (style === "stitch") {
        // Neon stitch: marching dashes of thread.
        for (let i = 0; i <= steps; i++) {
          if (((i + (tick >> 1)) % 3) === 2) continue;
          const x = Math.round(x0 + (dx * i) / Math.max(1, steps));
          const y = Math.round(y0 + (dy * i) / Math.max(1, steps));
          px(x, y, i % 3 === 0 ? "#ffd27a" : "#ff9a2e");
        }
      } else {
        // Arc bolt: electricity that kinks sideways every few pixels, with one short fork.
        let off = 0;
        const fork = 2 + (((seed >>> 3) & 7) % Math.max(1, steps - 2));
        ctx.globalCompositeOperation = "lighter";
        ctx.fillStyle = `rgba(255, 130, 40, ${(0.3 * (1 - age)).toFixed(3)})`;
        for (let i = 0; i <= steps; i++) {
          const x = Math.round(x0 + (dx * i) / Math.max(1, steps));
          const y = Math.round(y0 + (dy * i) / Math.max(1, steps));
          ctx.fillRect(x - perpX, y - perpY, 1, 1);
          ctx.fillRect(x + perpX, y + perpY, 1, 1);
        }
        ctx.globalCompositeOperation = prev;
        for (let i = 0; i <= steps; i++) {
          if (i > 0 && i < steps - 1 && i % 3 === 0) {
            const r = (seed >>> (i % 24)) & 3;
            off = r === 0 ? -1 : r === 1 ? 1 : 0;
          }
          if (i >= steps - 1) off = 0;
          const x = Math.round(x0 + (dx * i) / Math.max(1, steps)) + perpX * off;
          const y = Math.round(y0 + (dy * i) / Math.max(1, steps)) + perpY * off;
          px(x, y, i % 4 === 1 ? rim : core);
          if (i === fork && steps > 5) {
            const side = off >= 0 ? 1 : -1;
            px(x + perpX * side * 1 + Math.sign(dx), y + perpY * side * 1 + Math.sign(dy), rim);
            px(x + perpX * side * 2 + Math.sign(dx), y + perpY * side * 2 + Math.sign(dy), "#ff6a10");
          }
        }
      }
      // Muzzle flash: a white-hot pixel with a forward tongue, gone by mid-life.
      if (age < 0.5) {
        px(x0, y0, "#fff1c4");
        px(x0 + face, y0, "#ffb347");
      }
      // Impact: a bright cross while fresh, then two sparks kicked outward.
      if (age < 0.45) {
        px(x1, y1, "#ffffff");
        px(x1 - 1, y1, "#ffb347");
        px(x1 + 1, y1, "#ffb347");
        px(x1, y1 - 1, "#ffb347");
      } else {
        const reach = style === "rocket" ? 2 + Math.round(age * 2) : 1 + Math.round(age);
        px(x1, y1, "#ffd27a");
        px(x1 - face * reach, y1 - reach, "#ff9a2e");
        px(x1 + face, y1 - reach + 1, "#b8400c");
      }
    }
  }

  /** Last drawn position, facing and stride of each unit, for walk frames and facing. */
  private readonly unitTrack = new Map<number, { x: number; y: number; left: boolean; walked: number; seen: number }>();
  private unitFrame = 0;

  /** Facing (toward its shot, else its travel), heading and walk frame of a unit this frame. */
  private unitMotion(
    a: { id: number; x: number; y: number },
    lasers: readonly { x0: number; y0: number; x1: number }[],
  ): { left: boolean; step: number; dirX: number; dirY: number } {
    let t = this.unitTrack.get(a.id);
    if (!t) {
      t = { x: a.x, y: a.y, left: (a.id & 1) === 1, walked: 0, seen: this.unitFrame };
      this.unitTrack.set(a.id, t);
    }
    const mx = a.x - t.x;
    const my = a.y - t.y;
    const moved = Math.hypot(mx, my);
    if (moved > 0.02) {
      t.walked += moved;
      if (Math.abs(mx) > 0.01) t.left = mx < 0;
    }
    for (let i = 0; i < lasers.length; i++) {
      const l = lasers[i];
      if (l.x0 === a.x && l.y0 === a.y) {
        t.left = l.x1 < a.x;
        break;
      }
    }
    const len = Math.max(0.001, moved);
    const dirX = moved > 0.02 ? mx / len : t.left ? -1 : 1;
    const dirY = moved > 0.02 ? my / len : 0;
    t.x = a.x;
    t.y = a.y;
    t.seen = this.unitFrame;
    return { left: t.left, step: moved > 0.02 ? 1 + (Math.floor(t.walked * 1.5) & 1) : 0, dirX, dirY };
  }

  /** Additive warm halo one and two pixels around a tower's self-lit pixels (`px` holds dx, dy pairs). */
  private paintTowerHalo(ctx: CanvasRenderingContext2D, x0: number, y0: number, px: readonly number[], scale: number): void {
    if (px.length === 0) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < px.length; i += 2) {
      minX = Math.min(minX, px[i]);
      maxX = Math.max(maxX, px[i]);
      minY = Math.min(minY, px[i + 1]);
      maxY = Math.max(maxY, px[i + 1]);
    }
    const gw = maxX - minX + 5;
    const gh = maxY - minY + 5;
    const dist = new Uint8Array(gw * gh).fill(9);
    for (let i = 0; i < px.length; i += 2) {
      const cx = px[i] - minX + 2;
      const cy = px[i + 1] - minY + 2;
      dist[cy * gw + cx] = 0;
      for (let oy = -2; oy <= 2; oy++) {
        for (let ox = -2; ox <= 2; ox++) {
          const d = Math.max(Math.abs(ox), Math.abs(oy));
          // Round the outer ring's corners off.
          if (d === 2 && Math.abs(ox) === 2 && Math.abs(oy) === 2) continue;
          const j = (cy + oy) * gw + cx + ox;
          if (d < dist[j]) dist[j] = d;
        }
      }
    }
    const prev = ctx.globalCompositeOperation;
    ctx.globalCompositeOperation = "lighter";
    for (let ring = 1; ring <= 2; ring++) {
      ctx.fillStyle = `rgba(255, 140, 48, ${(TOWER_HALO_ALPHA[ring - 1] * scale).toFixed(3)})`;
      for (let gy = 0; gy < gh; gy++) {
        for (let gx = 0; gx < gw; gx++) {
          if (dist[gy * gw + gx] === ring) ctx.fillRect(x0 + minX - 2 + gx, y0 + minY - 2 + gy, 1, 1);
        }
      }
    }
    ctx.globalCompositeOperation = prev;
  }

  /** Whole-pixel glass shards: a soft ground shadow under airborne pieces, a trailing ember behind
   * filament sparks, and glints as tumbling glass turns toward the viewer. */
  private paintGlassShards(
    ctx: CanvasRenderingContext2D,
    shards: readonly GlassShard[],
    w: number,
    h: number,
  ): void {
    for (let i = 0; i < shards.length; i++) {
      const s = shards[i];
      if (!s.active) continue;
      const color = glassShardColor(s, this.reduceEffects);
      if (!color) continue;
      const sx = Math.round(s.x);
      const sy = Math.round(s.y - s.z);
      if (sx < 0 || sx >= w || sy < 0 || sy >= h) continue;
      if (s.kind === GlassKind.flash) {
        // Shrinking diamond of light with a dimmer rim.
        const r = Math.max(0, Math.round(s.spin * (1 - s.age / s.maxAge)));
        for (let dy = -r; dy <= r; dy++) {
          const span = r - Math.abs(dy);
          ctx.fillStyle = Math.abs(dy) === r ? "rgba(255, 122, 26, 0.55)" : color;
          ctx.fillRect(sx - span, sy + dy, span * 2 + 1, 1);
        }
        continue;
      }
      if (s.z > 0.6 && !s.sinking && s.kind !== GlassKind.spark) {
        const gy = Math.round(s.y);
        if (gy !== sy && gy >= 0 && gy < h) {
          ctx.fillStyle = "rgba(6, 4, 3, 0.32)";
          ctx.fillRect(sx, gy, 1, 1);
        }
      }
      if (s.kind === GlassKind.spark && !this.reduceEffects) {
        const tx = Math.round(s.x - s.vx * 0.045);
        const ty = Math.round(s.y - s.z - (s.vy - s.vz) * 0.045);
        if ((tx !== sx || ty !== sy) && tx >= 0 && tx < w && ty >= 0 && ty < h) {
          ctx.fillStyle = "rgba(255, 106, 16, 0.55)";
          ctx.fillRect(tx, ty, 1, 1);
        }
      }
      ctx.fillStyle = color;
      ctx.fillRect(sx, sy, 1, 1);
    }
  }

  private paintRainPass(
    rawScene: CanvasRenderingContext2D,
    world: VoidWorld,
    viewBounds: { x0: number; y0: number; x1: number; y1: number },
    animTime: number,
  ): void {
    const { w, h, chunksW, chunksH } = world.grid;
    const tx0 = Math.max(0, Math.floor(viewBounds.x0 / CHUNK_SIZE));
    const ty0 = Math.max(0, Math.floor(viewBounds.y0 / CHUNK_SIZE));
    const tx1 = Math.min(chunksW - 1, Math.floor(viewBounds.x1 / CHUNK_SIZE));
    const ty1 = Math.min(chunksH - 1, Math.floor(viewBounds.y1 / CHUNK_SIZE));
    const dropsPerTile = this.effectiveLightingQuality === "low" || this.isPhoneDevice ? 1 : 2;
    const period = 0.14;
    const invPeriod = 1 / period;
    const { material } = world;
    const { atlasElev } = this.spriteCache;
    const tileLights: Parameters<LightingEngine["filterLightsForRect"]>[4] = [];
    const batches = new Map<string, number[]>();
    const pushDrop = (style: string, x: number, y: number): void => {
      let arr = batches.get(style);
      if (!arr) {
        arr = [];
        batches.set(style, arr);
      }
      arr.push((x << 16) | y);
    };

    for (let ty = ty0; ty <= ty1; ty++) {
      const iy = ty * CHUNK_SIZE;
      for (let tx = tx0; tx <= tx1; tx++) {
        const ix = tx * CHUNK_SIZE;
        this.lighting.filterLightsForRect(ix, iy, ix + CHUNK_SIZE, iy + CHUNK_SIZE, tileLights);
        for (let k = 0; k < dropsPerTile; k++) {
          const hVal = hash(world.seed, 987, tx, ty, k);
          const phase = ((hVal >>> 8) & 255) * (1 / 256);
          const tPhase = animTime * invPeriod + phase;
          const u = this.reduceEffects ? phase : tPhase % 1;
          const slot = this.reduceEffects ? 0 : Math.floor(tPhase);
          const sHash = hash(world.seed, 989, tx, ty, k, slot);
          const lx = sHash & 15;
          const ly = (sHash >>> 4) & 15;
          const gx = ix + lx;
          const gy = iy + ly;
          if (gx < 2 || gx >= w - 1 || gy < 16 || gy >= h - 1) continue;
          const idx = gy * w + gx;
          if (material[idx] === CellMaterial.VOID) continue;
          const roofZ = atlasElev[idx];

          if (u < 0.82) {
            const f = u * (1 / 0.82);
            const altitude = Math.round((1 - f) * 14);
            const sx = gx - (altitude >> 2);
            const sy = gy - roofZ - altitude;
            if (sx < 0 || sx >= w - 1 || sy < 1 || sy >= h) continue;
            const style = this.lighting.rainGlintStyle(gx, gy, roofZ + altitude + 1, false, tileLights);
            pushDrop(style, sx, sy);
            if (this.cam.s >= 2.5 && ((sx + sy) & 1) === 0) {
              pushDrop(style, sx, sy - 1);
            }
          } else {
            // Tiny 1-pixel impact splash on ground or roof
            const sy = gy - roofZ;
            if (sy < 1 || sy >= h) continue;
            const style = this.lighting.rainGlintStyle(gx, gy, roofZ + 0.5, true, tileLights);
            pushDrop(style, gx, sy);
          }
        }
      }
    }

    for (const [style, coords] of batches) {
      rawScene.fillStyle = style;
      for (let i = 0; i < coords.length; i++) {
        const packed = coords[i];
        rawScene.fillRect(packed >>> 16, packed & 0xffff, 1, 1);
      }
    }
  }

  /** Draws a 2x2 orange Tron delivery car with a long fading light trail and a bright street glow. The
   * car sits `frac` of the way into the next sim tick so it glides at an even pace between 30 Hz ticks,
   * and each trail pixel takes the lane of its own heading so corners stay on the street. */
  private paintDeliveryCar(
    world: VoidWorld,
    c: CanvasRenderingContext2D,
    car: DeliveryRoute,
    frac: number,
    inner: string,
    outer: string,
  ): void {
    const path = car.path;
    const pose = deliveryCarPose(world, car, frac);
    if (!path || !pose) return;
    const { x, y, ox, oy, idx } = pose;
    this.paintVehicleSpill(world, x, y, inner, outer);
    this.paintVehicleSpill(world, x + ox, y + oy, inner, outer);
    const step = car.reverse ? 1 : -1;
    const laneAt = (i: number, p: { x: number; y: number }) => {
      const hd = tripHeading(path, i, car.reverse);
      return laneOffset(world, p.x, p.y, hd.dx, hd.dy);
    };
    c.globalCompositeOperation = "lighter";
    for (let t = 2; t <= DELIVERY_TRAIL_LEN + 1; t++) {
      const i = idx + step * t;
      const p = path[i];
      if (!p) break;
      const lane = laneAt(i, p);
      const a = (1 - (t - 1) / (DELIVERY_TRAIL_LEN + 1)) * 0.85;
      c.fillStyle = `rgba(255, 128, 26, ${a.toFixed(3)})`;
      c.fillRect(p.x, p.y, 1, 1);
      c.fillRect(p.x + lane.ox, p.y + lane.oy, 1, 1);
    }
    c.globalCompositeOperation = "source-over";
    const back = path[idx + step];
    if (back) {
      const lane = laneAt(idx + step, back);
      c.fillStyle = "#ff7a14";
      c.fillRect(back.x, back.y, 1, 1);
      c.fillRect(back.x + lane.ox, back.y + lane.oy, 1, 1);
    }
    c.fillStyle = "#ffd28a";
    c.fillRect(x, y, 1, 1);
    c.fillRect(x + ox, y + oy, 1, 1);
  }

  /** Depot links: when a link appears, a crisp Tron light pulse runs along the street route from one
   * depot to the other, then straight back, leaving a faint glowing trace on the route while the link lives. */
  private paintDepotLinks(sim: VoidSim, c: CanvasRenderingContext2D, now: number): void {
    const links = depotLinks(sim.combat.towers);
    const keys = new Set<string>();
    const livePairs = new Set<string>();
    for (const link of links) {
      keys.add(link.key);
      const pair = link.from.uid < link.to.uid ? `${link.from.uid}|${link.to.uid}` : `${link.to.uid}|${link.from.uid}`;
      livePairs.add(pair);
      if (!this.depotLinkKeys.has(link.key)) this.depotBeams.set(pair, { firstUid: link.from.uid, started: null, path: null });
    }
    this.depotLinkKeys = keys;
    for (const pair of this.depotBeams.keys()) if (!livePairs.has(pair)) this.depotBeams.delete(pair);
    if (this.depotBeams.size === 0) return;

    const routes = sim.deliveries.routes;
    c.globalCompositeOperation = "lighter";
    for (const [pair, beam] of this.depotBeams) {
      const [lo, hi] = pair.split("|").map(Number);
      const route = routes.find((r) => r.path && ((r.from.uid === lo && r.to.uid === hi) || (r.from.uid === hi && r.to.uid === lo)));
      // Faint rest trace along the street route the link's cars drive
      if (route?.path) {
        c.fillStyle = `rgba(255, 150, 52, ${DEPOT_LINK_REST_ALPHA})`;
        for (const p of route.path) c.fillRect(p.x, p.y, 1, 1);
      }
      if (this.reduceEffects) continue;
      if (beam.started === null) {
        // Wait for the street search (one route per sim tick) before firing.
        if (!route?.path) continue;
        beam.started = now;
        beam.path = route.from.uid === beam.firstUid ? route.path.slice() : route.path.slice().reverse();
      }
      const path = beam.path!;
      const age = now - beam.started;
      const leg = Math.max(DEPOT_BEAM_LEG_MIN_S, Math.min(DEPOT_BEAM_LEG_MAX_S, path.length / DEPOT_BEAM_SPEED));
      if (age > leg * 2 + DEPOT_BEAM_GAP_S + DEPOT_BEAM_WALL_S) continue;
      this.paintDepotBeamLeg(c, path, age, leg, false);
      this.paintDepotBeamLeg(c, path, age - leg - DEPOT_BEAM_GAP_S, leg, true);
    }
    c.globalCompositeOperation = "source-over";
  }

  /** One leg of a depot beam `t` seconds after it set off: a white-hot whole-pixel head with a short
   * fading light wall behind it, a soft glow on the pixels beside the core, and a flare where it lands. */
  private paintDepotBeamLeg(
    c: CanvasRenderingContext2D, path: readonly { x: number; y: number }[], t: number, leg: number, back: boolean,
  ): void {
    if (t < 0 || t > leg + DEPOT_BEAM_WALL_S) return;
    const last = path.length - 1;
    if (last < 1) return;
    const head = Math.min(last, Math.floor((t / leg) * last));
    const pxPerS = last / leg;
    const tailLen = Math.ceil(pxPerS * DEPOT_BEAM_WALL_S);
    const at = (k: number) => path[back ? last - k : k];
    for (let k = Math.max(0, head - tailLen); k <= head; k++) {
      // Seconds since the head passed this pixel; the head keeps glowing at the end of its leg until the wall fades.
      const since = t - (k / last) * leg;
      const glow = Math.max(0, 1 - since / DEPOT_BEAM_WALL_S);
      if (glow <= 0) continue;
      const p = at(k);
      const q = at(Math.min(last, k + 1));
      const sideX = q.y !== p.y ? 1 : 0;
      const sideY = q.x !== p.x ? 1 : 0;
      c.fillStyle = `rgba(255, 106, 18, ${(glow * glow * 0.3).toFixed(3)})`;
      c.fillRect(p.x - sideX, p.y - sideY, 1, 1);
      c.fillRect(p.x + sideX, p.y + sideY, 1, 1);
      c.fillStyle = k >= head - 2 && t <= leg
        ? "rgba(255, 246, 220, 0.95)"
        : `rgba(255, ${Math.round(150 + 70 * glow)}, ${Math.round(52 + 90 * glow)}, ${(glow * 0.9).toFixed(3)})`;
      c.fillRect(p.x, p.y, 1, 1);
    }
    // Arrival flare where the leg reaches the other depot's road
    if (t >= leg) {
      const fade = 1 - (t - leg) / DEPOT_BEAM_WALL_S;
      const end = at(last);
      c.fillStyle = `rgba(255, 170, 70, ${(0.65 * fade).toFixed(3)})`;
      c.fillRect(end.x - 2, end.y, 5, 1);
      c.fillRect(end.x, end.y - 2, 1, 5);
    }
  }

  /** Draws each persistent street fire as a whole-pixel prop with flickering flames, sparks and smoke,
   * or as charred remains once destroyed. All motion is a pure function of `time` and the fire's phase. */
  private paintStreetFires(
    sim: VoidSim,
    c: CanvasRenderingContext2D,
    time: number,
    view: { x0: number; y0: number; x1: number; y1: number },
    glow: number,
  ): void {
    const { world } = sim;
    for (const fire of sim.streetFires.fires) {
      const { x, y, w: fw } = fire;
      if (x < view.x0 - 8 || x > view.x1 + 8 || y < view.y0 - 8 || y > view.y1 + 8) continue;
      const base = fire.cells[0];
      if (world.towerAt[base] >= 0) continue;
      if (!fire.alive) {
        // Charred remains stay where the footprint is still street.
        for (let k = 0; k < fire.cells.length; k++) {
          const i = fire.cells[k];
          if (world.material[i] !== CellMaterial.STREET) continue;
          c.fillStyle = (k + fire.kind) % 3 === 0 ? "#2b2523" : "#1a1716";
          c.fillRect(i % world.grid.w, Math.floor(i / world.grid.w), 1, 1);
        }
        continue;
      }
      // Cheap additive warm glow on the street around the fire (always on, so low quality keeps it)
      const flick = this.reduceEffects ? 0.84 : streetFireFlicker(fire, time);
      this.paintVehicleSpill(world, x + (fw >> 1), y,
        `rgba(255, 120, 30, ${(glow * 0.42 * flick).toFixed(3)})`, `rgba(255, 96, 20, ${(glow * 0.18 * flick).toFixed(3)})`);
      // Prop body
      const body = STREET_FIRE_BODY[fire.kind];
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < fw; dx++) {
          c.fillStyle = body[dy * 3 + dx];
          c.fillRect(x + dx, y + dy, 1, 1);
        }
      }
      // Glowing coals along the top row
      const ph = fire.phase;
      const coal = 0.5 + 0.5 * Math.sin(time * 6.3 + ph);
      c.fillStyle = coal > 0.5 ? "#ff8a2a" : "#e0561c";
      c.fillRect(x + (fire.kind === 0 ? 0 : 1), y, 1, 1);
      if (fire.kind === 0) c.fillRect(x + 1, y, 1, 1);
      // Flame columns: 1..3 px tall, each column on its own deterministic flicker
      const cols = fire.kind === 1 ? [1] : fire.kind === 0 ? [0, 1] : [0, 1, 2];
      let top = y;
      for (let k = 0; k < cols.length; k++) {
        const fx = x + cols[k];
        const v = 0.5 + 0.5 * Math.sin(time * 9.1 + ph + k * 1.7) * (0.7 + 0.3 * Math.sin(time * 17.3 + k));
        const fh = fire.kind === 2 && k !== 1 ? (v > 0.55 ? 1 : 0) : 1 + Math.min(2, Math.floor(v * 3));
        for (let j = 1; j <= fh; j++) {
          c.fillStyle = j === fh ? (fh >= 3 ? "#ffe8b0" : "#ffc35a") : j === 1 ? "#ff5a1a" : "#ff9a2e";
          c.fillRect(fx, y - j, 1, 1);
        }
        top = Math.min(top, y - fh);
      }
      if (this.reduceEffects) continue;
      // Rising spark
      const sparkT = (time * 1.25 + ph * 0.37) % 1;
      if (sparkT < 0.7) {
        c.globalAlpha = 1 - sparkT / 0.7;
        c.fillStyle = "#ffd27a";
        c.fillRect(x + ((Math.floor(time * 1.25 + ph) & 1) ? fw - 1 : 0), top - 1 - Math.floor(sparkT * 6), 1, 1);
      }
      // Drifting smoke puff
      const smokeT = (time * 0.55 + ph * 0.21) % 1;
      c.globalAlpha = 0.32 * (1 - smokeT);
      c.fillStyle = "#6a6461";
      c.fillRect(x + (fw >> 1) + Math.floor(smokeT * 2.4), top - 2 - Math.floor(smokeT * 7), 1, 1);
      c.globalAlpha = 1;
    }
  }

  private paintVehicleSpill(world: VoidWorld, x: number, y: number, inner: string, outer: string): void {
    const c = this.sceneCtx;
    const { w, h } = world.grid;
    c.globalCompositeOperation = "lighter";
    for (let oy = -2; oy <= 2; oy++) {
      const py = y + oy;
      if (py < 0 || py >= h) continue;
      for (let ox = -2; ox <= 2; ox++) {
        const reach = Math.abs(ox) + Math.abs(oy);
        const px = x + ox;
        if (reach > 3 || px < 0 || px >= w) continue;
        const material = world.material[py * w + px];
        if (material !== CellMaterial.STREET && material !== CellMaterial.RECLAIMED && material !== CellMaterial.PARK) continue;
        c.fillStyle = reach <= 1 ? inner : outer;
        c.fillRect(px, py, 1, 1);
      }
    }
    c.globalCompositeOperation = "source-over";
  }

  /** Initializes Tron light cycles traveling between random buildings across the map. */
  private syncCycles(world: VoidWorld): void {
    if (this.cyclesWorld === world && this.buildingDoors.length > 0) return;
    this.cyclesWorld = world;
    this.buildingDoors = collectBuildingDoors(world);
    this.cycles = [];

    if (this.buildingDoors.length < 2) return;
    const rand = stream("effects");
    const cycleCount = Math.min(64, Math.max(8, Math.floor(this.buildingDoors.length * 0.45)));
    for (let c = 0; c < cycleCount; c++) {
      const route = this.pickRandomRoute(world, -1);
      if (!route) continue;
      this.cycles.push({
        fromDoorIdx: route.fromDoorIdx,
        toDoorIdx: route.toDoorIdx,
        path: route.path,
        color: TRON_CYCLE_COLORS[c % TRON_CYCLE_COLORS.length],
        dist: rand() * route.path.length,
        speed: pixels(5.5 + (c % 4) * 1.5),
      });
    }
  }

  /** Steps cosmetic street civilians near the active Void frontier and draws a whole-pixel
   * falling chunk (shrinking `6 -> 4 -> 2 -> 1` px and darkening as `z < 0` sinks into the abyss). */
  private stepCivilians(world: VoidWorld, frontierCells: readonly number[], dt: number): void {
    if (this.civiliansWorld !== world) {
      this.civiliansWorld = world;
      this.civilianSpawnSlot = 0;
      for (let i = 0; i < this.civilians.length; i++) {
        this.civilians[i].active = false;
      }
    }
    if (this.reduceEffects) return;

    const { w, h } = world.grid;
    const { material } = world;
    const civColors = ["#ffe49e", "#7afcff", "#ffd166", "#f4f6ff"];

    // Spawn up to 2 fleeing civilians per frame on streets near the Void frontier when slots are free
    if (frontierCells.length > 0) {
      let spawned = 0;
      for (let i = 0; i < this.civilians.length && spawned < 2; i++) {
        const civ = this.civilians[i];
        if (civ.active) continue;
        this.civilianSpawnSlot++;
        const fIdx =
          frontierCells[hash(world.seed, 981, this.civilianSpawnSlot, i) % frontierCells.length];
        const fx = fIdx % w;
        const fy = (fIdx / w) | 0;
        const ox = (hash(world.seed, 982, this.civilianSpawnSlot, i) % 9) - 4;
        const oy = (hash(world.seed, 983, this.civilianSpawnSlot, i) % 9) - 4;
        const sx = fx + ox;
        const sy = fy + oy;
        if (sx < 1 || sx >= w - 1 || sy < 1 || sy >= h - 1) continue;
        if (material[sy * w + sx] !== CellMaterial.STREET) continue;

        // Flee away from the nearest portal or Void neighbor
        const np = this.nearestPortal(world, sx, sy);
        const ang = np.p ? Math.atan2(sy - np.p.y, sx - np.p.x) : 0;
        const spd = 4.2 + hash01(world.seed, 984, this.civilianSpawnSlot, i) * 3.0;
        civ.active = true;
        civ.x = sx + 0.5;
        civ.y = sy + 0.5;
        civ.z = 0;
        civ.vx = Math.cos(ang) * spd;
        civ.vy = Math.sin(ang) * spd;
        civ.vz = 0;
        civ.color = civColors[i % civColors.length];
        civ.falling = false;
        spawned++;
      }
    }

    for (let i = 0; i < this.civilians.length; i++) {
      const civ = this.civilians[i];
      if (!civ.active) continue;
      const gx = Math.floor(civ.x);
      const gy = Math.floor(civ.y);
      if (gx < 0 || gx >= w || gy < 0 || gy >= h) {
        civ.active = false;
        continue;
      }
      const mat = material[gy * w + gx];
      if (!civ.falling) {
        if (mat === CellMaterial.VOID) {
          civ.falling = true;
          civ.vz = 0;
        } else {
          const nx = civ.x + civ.vx * dt;
          const ny = civ.y + civ.vy * dt;
          const ngx = Math.floor(nx);
          const ngy = Math.floor(ny);
          if (ngx >= 0 && ngx < w && ngy >= 0 && ngy < h) {
            const nMat = material[ngy * w + ngx];
            if (nMat === CellMaterial.STREET || nMat === CellMaterial.PARK || nMat === CellMaterial.VOID) {
              civ.x = nx;
              civ.y = ny;
            } else {
              civ.vx = -civ.vx;
              civ.vy = -civ.vy;
            }
          } else {
            civ.active = false;
          }
        }
      }
      if (civ.falling) {
        civ.vz -= FALL_GRAVITY_PX * dt;
        civ.x += civ.vx * 0.35 * dt;
        civ.y += civ.vy * 0.35 * dt;
        civ.z += civ.vz * dt;
        if (civ.z < VOID_ABYSS_Z) {
          civ.active = false;
        }
      }
    }
  }

  /** Draws a single 3D falling chunk at `(round(x), round(y - z))` with whole-pixel LOD shrinking
   * (`6 -> 4 -> 2 -> 1` px) and Void darkening when `z < 0`. When `underVoid` is true, clips pixels
   * hidden behind the subterranean ledge front face (`src/void/ledge.ts`). */
  private paintFallingChunk(
    c: CanvasRenderingContext2D,
    world: VoidWorld,
    ch: FallingChunk,
    underVoid: boolean,
  ): void {
    const px = Math.round(ch.x);
    const py = Math.round(ch.y - ch.z);
    const { w, h } = world.grid;
    if (px < 0 || px >= w || py < 0 || py >= h) return;

    // Intact initially (`z >= -4`), then disintegrating into separating individual 1x1 pixels and heating
    // into molten colors as the chunk plunges closer to the black hole
    const cw = ch.w;
    const chH = ch.h;
    let fill = ch.color;
    let edge = ch.edgeColor;
    let spread = 0;
    if (ch.z < 0) {
      const depth = -ch.z;
      const heatRaw = Math.min(1, Math.max(0, (depth - 3) / 17));
      const heat = heatRaw * heatRaw * (3 - 2 * heatRaw);
      fill = this.debrisColor(ch.color, Math.round(heat * DEBRIS_HEAT_STEPS));
      edge = this.debrisColor(ch.edgeColor, Math.round(Math.min(1, heat > 0.05 ? heat + 0.18 : heat) * DEBRIS_HEAT_STEPS));
      if (depth > 4) {
        spread = Math.min(2, Math.floor((depth - 3) / 4));
      }
    }

    if (ch.z >= 0) {
      const x = px + (cw - 1) * 0.5;
      const y = Math.round(ch.y) + (chH - 1) * 0.5;
      const surfaceZ = ch.z + Math.min(3, chH);
      fill = this.lighting.surfacePalette(x, y, surfaceZ, 0, 0, 1)(fill);
      edge = this.lighting.surfacePalette(x, y, surfaceZ, -0.55, -0.55, 0.63)(edge);
    }

    const halfW = (cw - 1) * 0.5;
    const halfH = (chH - 1) * 0.5;
    for (let dy = 0; dy < chH; dy++) {
      for (let dx = 0; dx < cw; dx++) {
        // When spread > 0, individual pixels separate outward from the chunk's center
        const ox = spread > 0 ? Math.round((dx - halfW) * (1 + spread * 0.85)) : dx;
        const oy = spread > 0 ? Math.round((dy - halfH) * (1 + spread * 0.85)) : dy;
        const sx = px + ox;
        const sy = py + oy;
        if (sx < 0 || sx >= w || sy < 0 || sy >= h) continue;
        if (underVoid) {
          // Beneath-ground chunks only render inside Void space and behind northern ledge front faces
          if (world.material[sy * w + sx] !== CellMaterial.VOID) continue;
          if (isOccludedByLedge(world, sx, sy)) continue;
        }
        const isRim = (cw > 1 || chH > 1) && (dx === 0 || dy === 0);
        c.fillStyle = isRim ? edge : fill;
        c.fillRect(sx, sy, 1, 1);
      }
    }
  }

  /** Repaints only dirtied 16x16 cell chunks into `this.terrainLayer`. */
  private syncDirtyChunks(world: VoidWorld): void {
    const { w, h, chunksW, chunksH, dirtyChunks } = world.grid;
    const targetW = w;
    const targetH = h;

    let fullRebuild = false;
    if (
      this.renderedWorld !== world ||
      this.renderedHeightMode !== this.buildingHeight ||
      this.terrainLayer.width !== targetW ||
      this.terrainLayer.height !== targetH ||
      !this.terrainImageData
    ) {
      this.renderedWorld = world;
      this.renderedHeightMode = this.buildingHeight;
      this.paintedPixels = new Float64Array(world.grid.count).fill(-1);
      this.paintedNeighbors = new Float64Array(world.grid.count).fill(-1);
      this.terrainLayer.width = targetW;
      this.terrainLayer.height = targetH;
      this.terrainImageData = this.tctx.createImageData(targetW, targetH);
      this.terrainU32 = new Uint32Array(this.terrainImageData.data.buffer);
      this.initShadowCache(world);
      this.ledgeDirty = true;
      world.grid.markAllDirty();
      fullRebuild = true;
    }

    if (this.lastDirtyChunks.length !== dirtyChunks.length) {
      this.lastDirtyChunks = new Uint8Array(dirtyChunks.length);
      this.geomDirtyChunks = new Uint8Array(dirtyChunks.length);
      this.paintDirtyChunks = new Uint8Array(dirtyChunks.length);
      this.reflDirtyChunks = new Uint8Array(dirtyChunks.length);
    }

    if (!world.grid.hasDirtyChunks()) {
      this.lastDirtyChunks.fill(0);
      this.geomDirtyChunks.fill(0);
      this.paintDirtyChunks.fill(0);
      this.reflDirtyChunks.fill(0);
      return;
    }

    if (fullRebuild) {
      this.geomDirtyChunks.fill(1);
    } else {
      this.geomDirtyChunks.fill(0);
    }
    this.paintDirtyChunks.fill(0);

    // Incrementally update shadowMap and track geometry-dirty chunks (material, landCover,
    // building footprints, columnFloors, or placed towers) separately from paint-only dirty chunks.
    const { buildingAt, columnFloors, towerAt, material, landCover } = world;
    if (!fullRebuild) {
      for (let cy = 0; cy < chunksH; cy++) {
        for (let cx = 0; cx < chunksW; cx++) {
          const chunkIdx = cy * chunksW + cx;
          if (!dirtyChunks[chunkIdx]) continue;
          const x0 = cx * CHUNK_SIZE;
          const y0 = cy * CHUNK_SIZE;
          const x1 = Math.min(targetW, x0 + CHUNK_SIZE);
          const y1 = Math.min(targetH, y0 + CHUNK_SIZE);
          let geomChanged = false;
          for (let y = y0; y < y1; y++) {
            const row = y * targetW;
            for (let x = x0; x < x1; x++) {
              const idx = row + x;
              const cur = buildingAt[idx];
              const curFloors = columnFloors ? columnFloors[idx] : 0;
              const curTower = towerAt[idx];
              const curMC = (material[idx] & 15) | (landCover[idx] << 4);
              const structChanged =
                cur !== this.prevBuildingAt[idx] ||
                curFloors !== this.prevColumnFloors[idx] ||
                curTower !== this.prevTowerAt[idx];
              if (structChanged) {
                this.prevBuildingAt[idx] = cur;
                this.prevColumnFloors[idx] = curFloors;
                this.prevTowerAt[idx] = curTower;
                this.queueShadowsAround(world, x, y);
                geomChanged = true;
              }
              if (curMC !== this.prevMatCover[idx]) {
                this.prevMatCover[idx] = curMC;
                geomChanged = true;
              }
            }
          }
          if (geomChanged) this.geomDirtyChunks[chunkIdx] = 1;
        }
      }
    }

    // A collapse can change many neighboring columns. Recompute each receiver once.
    const { buildings } = world;
    for (const idx of this.shadowUpdates) {
      this.shadowQueued[idx] = 0;
      const x = idx % w;
      const y = (idx / w) | 0;
      const bId = buildingAt[idx];
      const selfHeight = bId >= 0 ? (buildings[bId]?.height ?? 0) : 0;
      const selfElev = bId >= 0 ? (this.buildingElevs[bId] ?? 0) : 0;
      const next = Math.round(this.computeShadowAt(world, x, y, selfHeight, selfElev) * 100);
      if (this.shadowMap[idx] !== next) {
        this.shadowMap[idx] = next;
        const cIdx = world.grid.chunkIndexAtCell(x, y);
        dirtyChunks[cIdx] = 1;
        this.paintDirtyChunks[cIdx] = 1;
      }
    }
    this.shadowUpdates.length = 0;

    this.lastDirtyChunks.set(dirtyChunks);

    let minX = targetW;
    let minY = targetH;
    let maxX = 0;
    let maxY = 0;

    for (let cy = 0; cy < chunksH; cy++) {
      for (let cx = 0; cx < chunksW; cx++) {
        const chunkIdx = cy * chunksW + cx;
        if (!dirtyChunks[chunkIdx]) continue;
        const x0 = cx * CHUNK_SIZE;
        const y0 = cy * CHUNK_SIZE;
        const x1 = Math.min(targetW, x0 + CHUNK_SIZE);
        const y1 = Math.min(targetH, y0 + CHUNK_SIZE);
        if (this.paintChunk(world, x0, y0, x1, y1)) {
          this.paintDirtyChunks[chunkIdx] = 1;
          if (x0 < minX) minX = x0;
          if (y0 < minY) minY = y0;
          if (x1 > maxX) maxX = x1;
          if (y1 > maxY) maxY = y1;
        }
      }
    }

    this.lighting.syncChunks(world, this.buildingHeight, this.geomDirtyChunks, this.paintDirtyChunks);

    if (maxX > minX && maxY > minY) {
      this.tctx.putImageData(this.terrainImageData, 0, 0, minX, minY, maxX - minX, maxY - minY);
    }

    world.grid.clearDirtyFlags();
  }

  private initShadowCache(world: VoidWorld): void {
    const { w, h, count } = world.grid;
    const mode = this.buildingHeight === "flat" ? "full" : this.buildingHeight;
    this.buildingElevs = new Uint8Array(world.buildings.length);
    for (let i = 0; i < world.buildings.length; i++) {
      this.buildingElevs[i] = elevationOf(world.buildings[i], mode);
    }
    this.shadowMap = new Uint8Array(count);
    this.shadowQueued = new Uint8Array(count);
    this.shadowUpdates.length = 0;
    this.prevBuildingAt = new Int32Array(world.buildingAt);
    this.prevColumnFloors = world.columnFloors
      ? new Uint8Array(world.columnFloors)
      : new Uint8Array(count);
    this.prevTowerAt = new Int32Array(world.towerAt);
    this.prevMatCover = new Uint8Array(count);
    const { buildingAt, buildings, material, landCover } = world;
    for (let i = 0; i < count; i++) {
      this.prevMatCover[i] = (material[i] & 15) | (landCover[i] << 4);
    }
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const idx = row + x;
        if (material[idx] === CellMaterial.VOID) continue;
        const bId = buildingAt[idx];
        const selfHeight = bId >= 0 ? (buildings[bId]?.height ?? 0) : 0;
        const selfElev = bId >= 0 ? (this.buildingElevs[bId] ?? 0) : 0;
        this.shadowMap[idx] = Math.round(this.computeShadowAt(world, x, y, selfHeight, selfElev) * 100);
      }
    }
  }

  private queueShadowsAround(world: VoidWorld, x: number, y: number): void {
    const { w, h } = world.grid;
    const updateAt = (tx: number, ty: number): void => {
      if (tx < 0 || tx >= w || ty < 0 || ty >= h) return;
      const idx = ty * w + tx;
      if (!this.shadowQueued[idx]) {
        this.shadowQueued[idx] = 1;
        this.shadowUpdates.push(idx);
      }
    };
    updateAt(x, y);
    updateAt(x + 1, y);
    updateAt(x, y + 1);
    for (let step = 1; step <= 10; step++) {
      updateAt(x + step, y + step);
      if (step >= 2) {
        updateAt(x + step, y + step - 1);
        updateAt(x + step - 1, y + step);
      }
    }
  }

  /** Computes elevation-based directional 2.5D volume shadow darkness (0..0.68) cast onto `(x, y)`
   * toward the SE (umbra along `(-step, -step)` + soft penumbra flanks), respecting surviving `columnFloors` and placed towers. */
  private computeShadowAt(
    world: VoidWorld,
    x: number,
    y: number,
    selfHeight: number,
    selfElevOverride?: number,
  ): number {
    const { w, h } = world.grid;
    const mode = this.buildingHeight === "flat" ? "full" : this.buildingHeight;
    const tElev = this.buildingHeight === "flat" ? 1 : this.buildingHeight === "low" ? 2 : TOWER_ELEVATION_PX + 1;
    const selfElev = selfElevOverride !== undefined
      ? selfElevOverride
      : (selfHeight > 0 ? elevationOf({ height: selfHeight }, mode) : 0);
    const { buildingAt, buildings, columnFloors, towerAt } = world;
    const selfTower = towerAt[y * w + x];
    let maxShade = 0;

    const sampleCasterElev = (cx: number, cy: number): number => {
      if (cx < 0 || cy < 0 || cx >= w || cy >= h) return 0;
      const cIdx = cy * w + cx;
      let elev = 0;
      const bId = buildingAt[cIdx];
      if (bId >= 0) {
        const b = buildings[bId];
        if (b) {
          const floors = columnFloors ? columnFloors[cIdx] : b.height;
          if (floors > 0) {
            const fullElev = elevationOf({ height: floors, archStyle: b.archStyle }, mode);
            elev = cellTierElevation(b, cx, cy, fullElev);
          }
        }
      }
      const tw = towerAt[cIdx];
      if (tw >= 0 && tw !== selfTower) {
        // A rooftop turret rises from its roof; a street-level one from the ground.
        elev = elev > 0 ? elev + tElev : tElev;
      }
      return elev;
    };

    for (let step = 1; step <= 10; step++) {
      const nx = x - step;
      const ny = y - step;
      const bElev = sampleCasterElev(nx, ny);
      if (bElev > selfElev) {
        const deltaE = bElev - selfElev;
        const reach = Math.ceil(deltaE * 0.65);
        if (step <= reach) {
          maxShade = Math.max(maxShade, 0.64 - (step - 1) * (0.42 / Math.max(1, reach)));
        }
      }
      if (step >= 2) {
        const pElev1 = sampleCasterElev(nx, ny + 1);
        if (pElev1 > selfElev) {
          const deltaE = pElev1 - selfElev;
          const reach = Math.ceil(deltaE * 0.6);
          if (step <= reach) {
            maxShade = Math.max(maxShade, 0.36 - (step - 1) * (0.24 / Math.max(1, reach)));
          }
        }
        const pElev2 = sampleCasterElev(nx + 1, ny);
        if (pElev2 > selfElev) {
          const deltaE = pElev2 - selfElev;
          const reach = Math.ceil(deltaE * 0.6);
          if (step <= reach) {
            maxShade = Math.max(maxShade, 0.36 - (step - 1) * (0.24 / Math.max(1, reach)));
          }
        }
      }
      if (step === 1) {
        if (x > 0) {
          const wbId = buildingAt[y * w + (x - 1)];
          if (wbId >= 0 && (buildings[wbId]?.height ?? 0) > selfHeight + 2) {
            maxShade = Math.max(maxShade, 0.42);
          }
        }
        if (y > 0) {
          const nbId = buildingAt[(y - 1) * w + x];
          if (nbId >= 0 && (buildings[nbId]?.height ?? 0) > selfHeight + 2) {
            maxShade = Math.max(maxShade, 0.38);
          }
        }
      }
    }
    return maxShade;
  }

  private meteorTrail(direction: number, bright: boolean): { image: HTMLCanvasElement; x0: number; y0: number } {
    const key = direction + (bright ? 8 : 0);
    const existing = this.meteorTrails[key];
    if (existing) return existing;
    const image = document.createElement("canvas");
    const [dx, dy] = METEOR_DIRECTIONS[direction];
    const reach = bright ? 12 : 8;
    const endX = Math.round(-dx * reach);
    const endY = Math.round(-dy * reach);
    const x0 = Math.min(0, endX) - 1;
    const y0 = Math.min(0, endY) - 1;
    image.width = Math.abs(endX) + 3;
    image.height = Math.abs(endY) + 3;
    const ctx = image.getContext("2d")!;
    for (let step = reach; step >= 1; step--) {
      const x = Math.round(-dx * step) - x0;
      const y = Math.round(-dy * step) - y0;
      const opacity = (1 - step / (reach + 1)) * (bright ? 0.82 : 0.55);
      const wide = step <= 4;
      ctx.fillStyle = `rgba(233, 66, 32, ${opacity * 0.5})`;
      if (wide) ctx.fillRect(x - 1, y - 1, 3, 3);
      ctx.fillStyle = `rgba(255, ${bright ? 184 : 102}, 35, ${opacity})`;
      ctx.fillRect(x, y, 1, 1);
    }
    const sprite = { image, x0, y0 };
    this.meteorTrails[key] = sprite;
    return sprite;
  }

  private syncLedgeRaster(
    world: VoidWorld,
    frontier: readonly number[],
    revision: number,
    sunDir?: readonly [number, number, number],
    quality: "high" | "medium" | "low" = "high",
  ): void {
    const { w, h } = world.grid;
    if (this.ledgeLayer.width !== w || this.ledgeLayer.height !== h || !this.ledgeImage) {
      this.ledgeLayer.width = w;
      this.ledgeLayer.height = h;
      this.ledgeImage = this.ledgeCtx.createImageData(w, h);
      this.ledgeDirty = true;
    }
    const qKey = `${quality}:${sunDir ? `${Math.round(sunDir[0] * 10)},${Math.round(sunDir[1] * 10)}` : ""}`;
    if (!this.ledgeDirty && this.ledgeFrontierRevision === revision && this.ledgeQualityKey === qKey) return;
    const pixels = new Uint32Array(this.ledgeImage.data.buffer);
    pixels.fill(0);
    let packed = 0;
    paintVoidLedge(
      {
        set fillStyle(color: string) {
          packed = hexToAbgr(color);
        },
        fillRect(x, y) {
          pixels[y * w + x] = packed;
        },
      },
      world,
      frontier,
      { sunDir, quality },
    );
    this.ledgeCtx.putImageData(this.ledgeImage, 0, 0);
    this.ledgeDirty = false;
    this.ledgeFrontierRevision = revision;
    this.ledgeQualityKey = qKey;
  }

  private readonly debrisPalettes = new Map<string, string[]>();
  private debrisSky: readonly [number, number, number] = [1, 1, 1];

  private updateDebrisLighting(preset: TimeOfDayPreset): void {
    const light = looseMaterialLight(preset);
    // Quantize only palette gains during blends. Every fragment shares the same lookup.
    const next = [Math.round(light[0] * 48) / 48, Math.round(light[1] * 48) / 48,
      Math.round(light[2] * 48) / 48] as const;
    if (next[0] !== this.debrisSky[0] || next[1] !== this.debrisSky[1] || next[2] !== this.debrisSky[2]) {
      this.debrisSky = next;
      this.debrisPalettes.clear();
    }
  }

  private debrisColor(color: string, heatStep: number): string {
    const heat = heatStep / DEBRIS_HEAT_STEPS;
    const base = heat >= 0.32 ? "#000000" : color;
    let palette = this.debrisPalettes.get(base);
    if (!palette) {
      if (this.debrisPalettes.size >= 256) this.debrisPalettes.clear();
      palette = [];
      this.debrisPalettes.set(base, palette);
    }
    return palette[heatStep] ??= shadeLooseMaterial(moltenColorAtHeat(base, heat), heat, this.debrisSky);
  }

  /** Result of `nearestPortal` (reused to avoid an allocation per Void cell). */
  private readonly np: { p: VoidPortal | null; d: number; ang: number } = { p: null, d: 0, ang: 0 };

  /** Nearest portal (preferring active ones) to cell `(x, y)` with distance and angle;
   * the black hole's spiral nebula and the frontier's lightning are oriented around it. */
  private nearestPortal(world: VoidWorld, x: number, y: number): { p: VoidPortal | null; d: number; ang: number } {
    let best: VoidPortal | null = null;
    let bestD = Number.POSITIVE_INFINITY;
    let bestActive = false;
    const px = x + 0.5;
    const py = y + 0.5;
    for (const p of world.portals) {
      const d = dist(px - p.x, py - p.y);
      const better = p.active && !bestActive ? true : p.active === bestActive ? d < bestD : false;
      if (better) {
        best = p;
        bestD = d;
        bestActive = p.active;
      }
    }
    const np = this.np;
    if (!best) {
      const cx = world.grid.w * 0.5;
      const cy = world.grid.h * 0.5;
      np.p = null;
      np.d = dist(px - cx, py - cy);
      np.ang = Math.atan2(py - cy, px - cx);
      return np;
    }
    np.p = best;
    np.d = bestD;
    np.ang = Math.atan2(py - best.y, px - best.x);
    return np;
  }

  private paintChunk(world: VoidWorld, x0: number, y0: number, x1: number, y1: number): boolean {
    const { w, h } = world.grid;
    const { material, landCover, buildingAt, streetTier, hp: hpArr, maxHp: maxHpArr, isBaselineCell, buildings } = world;

    // Distance to the nearest Void cell for every cell of the chunk (plus margin), as a
    // two-pass chamfer transform over a small local window. Skipped when no Void is near
    // or when every cell in the chunk is already VOID/EMPTY (which ignore distWindow).
    let hasLand = false;
    for (let y = y0; y < y1 && !hasLand; y++) {
      const row = y * w;
      for (let x = x0; x < x1; x++) {
        const m = material[row + x];
        if (m !== CellMaterial.VOID && m !== CellMaterial.EMPTY) {
          hasLand = true;
          break;
        }
      }
    }
    const nearVoid = hasLand ? this.buildDistanceWindow(world, x0, y0) : false;
    let changed = false;

    for (let y = y0; y < y1; y++) {
      const row = y * w;
      const distRow = (y - this.distOy + 1) * DIST_STRIDE - this.distOx + 1;
      for (let x = x0; x < x1; x++) {
        const idx = row + x;
        const mat = material[idx];
        const bId = buildingAt[idx];
        const b = bId >= 0 ? buildings[bId] : undefined;
        const hp = maxHpArr[idx] > 0 ? hpArr[idx] / maxHpArr[idx] : 1;
        const damage = hp <= 0.3 ? 3 : hp < 0.4 ? 2 : hp < 0.75 ? 1 : 0;
        const shadow = mat !== CellMaterial.VOID ? this.shadowMap[idx] : 0;
        const shadowRaw = shadow * 0.01;
        const distance = nearVoid
          ? Math.min(127, this.distWindow[distRow + x]) : 127;
        const edges = nearVoid
          ? (x > 0 && material[idx - 1] === CellMaterial.VOID ? 1 : 0)
            + (x + 1 < w && material[idx + 1] === CellMaterial.VOID ? 2 : 0)
            + (y > 0 && material[idx - w] === CellMaterial.VOID ? 4 : 0)
            + (y + 1 < h && material[idx + w] === CellMaterial.VOID ? 8 : 0)
          : 0;
        // Exact integer packing below 2^53: all inputs used by static cell painting.
        const signature = mat + landCover[idx] * 16 + damage * 256
          + (b && b.development > 1.05 ? 1024 : 0) + shadow * 2048
          + distance * 262144 + edges * 33554432
          + isBaselineCell[idx] * 536870912 + (bId + 1) * 1073741824;
        // Bridges, grass verges and building bevels also depend on adjacent surfaces.
        let neighbors = streetTier[idx];
        let factor = 16;
        let sameBuilding = 0;
        const n0 = x > 0 ? idx - 1 : -1;
        const n1 = x + 1 < w ? idx + 1 : -1;
        const n2 = y > 0 ? idx - w : -1;
        const n3 = y + 1 < h ? idx + w : -1;
        neighbors += (n0 < 0 ? 255 : material[n0] + landCover[n0] * 16) * factor;
        if (n0 >= 0 && buildingAt[n0] === bId) sameBuilding += 1;
        factor *= 256;
        neighbors += (n1 < 0 ? 255 : material[n1] + landCover[n1] * 16) * factor;
        if (n1 >= 0 && buildingAt[n1] === bId) sameBuilding += 2;
        factor *= 256;
        neighbors += (n2 < 0 ? 255 : material[n2] + landCover[n2] * 16) * factor;
        if (n2 >= 0 && buildingAt[n2] === bId) sameBuilding += 4;
        factor *= 256;
        neighbors += (n3 < 0 ? 255 : material[n3] + landCover[n3] * 16) * factor;
        if (n3 >= 0 && buildingAt[n3] === bId) sameBuilding += 8;
        factor *= 256;
        neighbors += sameBuilding * factor;
        const previous = this.paintedPixels[idx];
        if (previous === signature && this.paintedNeighbors[idx] === neighbors) continue;
        // Low bits hold material and land cover. HP and shadow changes leave the cut unchanged.
        if ((previous & 255) !== (signature & 255)) this.ledgeDirty = true;
        this.paintCell(world, x, y, nearVoid, shadowRaw);
        this.paintedPixels[idx] = signature;
        this.paintedNeighbors[idx] = neighbors;
        changed = true;
      }
    }
    return changed;
  }

  /** Fills `distWindow` with chamfer 3-4 distances to the nearest Void cell for the window
   * around chunk `(x0, y0)`. Returns false (and skips the work) when the window holds no Void. */
  private buildDistanceWindow(world: VoidWorld, x0: number, y0: number): boolean {
    const { w, h } = world.grid;
    const mat = world.material;
    const ox = x0 - CORRUPTION_REACH;
    const oy = y0 - CORRUPTION_REACH;
    this.distOx = ox;
    this.distOy = oy;
    const D = this.distWindow;
    const N = DIST_WINDOW;
    const S = DIST_STRIDE;
    let any = false;
    if (ox >= 0 && oy >= 0 && ox + N <= w && oy + N <= h) {
      for (let ly = 0; ly < N; ly++) {
        const row = (oy + ly) * w + ox;
        const dRow = (ly + 1) * S + 1;
        for (let lx = 0; lx < N; lx++) {
          if (mat[row + lx] === CellMaterial.VOID) {
            D[dRow + lx] = 0;
            any = true;
          } else {
            D[dRow + lx] = CHAMFER_INF;
          }
        }
      }
    } else {
      for (let ly = 0; ly < N; ly++) {
        const y = oy + ly;
        const inY = y >= 0 && y < h;
        const row = y * w;
        const dRow = (ly + 1) * S + 1;
        for (let lx = 0; lx < N; lx++) {
          const x = ox + lx;
          if (inY && x >= 0 && x < w && mat[row + x] === CellMaterial.VOID) {
            D[dRow + lx] = 0;
            any = true;
          } else {
            D[dRow + lx] = CHAMFER_INF;
          }
        }
      }
    }
    if (!any) return false;
    // Forward pass (1-cell CHAMFER_INF border means zero bounds checks; only rows up to CORRUPTION_REACH + CHUNK_SIZE can reach chunk)
    const fwdMaxY = CORRUPTION_REACH + CHUNK_SIZE;
    for (let ly = 1; ly <= fwdMaxY; ly++) {
      const row = ly * S;
      for (let lx = 1; lx <= N; lx++) {
        const i = row + lx;
        let v = D[i];
        if (v === 0) continue;
        const t1 = D[i - 1] + 3;
        const t2 = D[i - S] + 3;
        const t3 = D[i - S - 1] + 4;
        const t4 = D[i - S + 1] + 4;
        if (t1 < v) v = t1;
        if (t2 < v) v = t2;
        if (t3 < v) v = t3;
        if (t4 < v) v = t4;
        D[i] = v;
      }
    }
    // Backward pass (only rows down to CORRUPTION_REACH + 1 can propagate NW/NE into chunk)
    for (let ly = N; ly >= CORRUPTION_REACH + 1; ly--) {
      const row = ly * S;
      for (let lx = N; lx >= 1; lx--) {
        const i = row + lx;
        let v = D[i];
        if (v === 0) continue;
        const t1 = D[i + 1] + 3;
        const t2 = D[i + S] + 3;
        const t3 = D[i + S + 1] + 4;
        const t4 = D[i + S - 1] + 4;
        if (t1 < v) v = t1;
        if (t2 < v) v = t2;
        if (t3 < v) v = t3;
        if (t4 < v) v = t4;
        D[i] = v;
      }
    }
    return true;
  }

  /** Native world-pixel art: every detail selects a whole simulation cell. */
  private paintCell(world: VoidWorld, x: number, y: number, nearVoid: boolean, shade: number): void {
    const { w, h } = world.grid;
    const idx = y * w + x;
    const mat = world.material[idx], cover = world.landCover[idx];
    const bId = world.buildingAt[idx];
    const b = bId >= 0 ? world.buildings[bId] : undefined;
    const r = hash01(world.seed, 951, x, y);
    const hp = world.maxHp[idx] ? world.hp[idx] / world.maxHp[idx] : 1;
    let color = "#040507";
    if (mat === CellMaterial.VOID) {
      const np = this.nearestPortal(world, x, y);
      const radius = np.p?.radius ?? 12;
      const core = Math.max(3.6, radius * 0.42);
      if (np.d < core) color = "#000000";
      else if (np.d < core + 1) color = "#3b1460";
      else {
        // Deep funnel interior: falls off darker toward the middle with faint stepped depth rings,
        // so the anomaly reads as a deep pit rather than a flat purple disc.
        const logR = Math.log(np.d + 1.0);
        const u = ((np.ang / (Math.PI * 2)) * 2.0 + logR * 0.35) % 1;
        const v = (np.d * 0.045) % 1;
        const intensity = sampleStarNest(u, v);

        const normD = Math.min(1, Math.max(0, (np.d - core) / Math.max(6, radius * 1.45)));
        const stepBand = Math.floor((np.d - core) / 3.2);
        const isRingEdge = Math.abs((np.d - core) - stepBand * 3.2) < 0.55 && stepBand >= 1 && stepBand <= 6;
        // Funnel depth: darker toward the middle (normD -> 0), rising slightly in stepped terraces toward the rim
        const funnelDepth = 0.14 + 0.58 * (normD * normD) + (isRingEdge ? 0.16 : 0);
        const compositeIntensity = Math.min(0.84, intensity * funnelDepth + (isRingEdge ? 0.12 : 0));
        color = starNestColor(compositeIntensity, (x * 7 + y * 13) & 15);
      }
      this.terrainU32[idx] = hexToAbgr(color);
      return;
    } else if (mat === CellMaterial.EMPTY) {
      // Void-scarred empty space left behind by Void removal: dark obsidian void-abyss grit,
      // visually distinct from active swirling Void and from ocean/river water.
      color = r < 0.14 ? "#141022" : r < 0.45 ? "#0b0a14" : "#06070d";
      this.terrainU32[idx] = hexToAbgr(color);
      return;
    } else if (mat === CellMaterial.UNCLAIMED) {
      color = cover === LandCover.RIVER ? (r < 0.2 ? "#4a9bd1" : "#2b6ca3") : "#11293d";
    } else if (mat === CellMaterial.WALL || mat === CellMaterial.BARRIER) {
      color = mat === CellMaterial.BARRIER ? "#48c9e0" : (x + y) % 4 === 0 ? "#788ca8" : "#5a6b82";
    } else if (mat === CellMaterial.RECLAIMED) {
      color = r < 0.3 ? "#9e7e4e" : "#7d623c";
    } else if (mat === CellMaterial.SALVAGE) {
      color = r < 0.18 ? "#995c38" : r < 0.55 ? "#5e4334" : "#3d353a";
    } else if (b) {
      // In oblique view, paintCell paints only the building's ground footprint
      // (foundation slab, plaza paving, or dark base). Roofs, roof features, and south
      // facades are drawn in the sorted structure pass.
      const palettes = ARCH_PALETTES[b.archStyle] ?? ARCH_PALETTES.glassTower;
      const pal = palettes[b.variant % palettes.length];
      const edge =
        x === 0 ||
        y === 0 ||
        x + 1 === w ||
        y + 1 === h ||
        world.buildingAt[idx - 1] !== bId ||
        world.buildingAt[idx + 1] !== bId ||
        world.buildingAt[idx - w] !== bId ||
        world.buildingAt[idx + w] !== bId;
      color = edge ? pal.podium : pal.shadeEdge;
      if (hp < 0.4) color = r < 0.2 ? "#7a2fb8" : "#221a24";
      else if (hp < 0.75 && r < 0.22) color = "#4a3b30";
    } else if (mat === CellMaterial.STREET) {
      // Plain dark asphalt so the lighter buildings read clearly: no lane paint, lights or furniture.
      const tier = world.streetTier[idx];
      if (hp < 0.85 && (x + y) % 2 === 0) {
        color = "#1d222b";
      } else if (tier === PARKING_STREET_TIER) {
        // Lots keep only faint bay lines
        color = (y & 7) === 0 || (x % 5 === 0 && (y & 7) < 4) ? "#1c2128" : "#111419";
      } else if (tier === 8) {
        color = cover === LandCover.BRIDGE
          ? (x + y) % 3 === 0 ? "#523b28" : "#876948"
          : valueNoise(x * 0.25, y * 0.25) > 0.55 ? "#a38152" : "#8c6d45";
      } else if (tier === 3) {
        // Boulevard median: a barely raised strip
        color = "#13171d";
      } else {
        const kerb = (x > 0 && world.buildingAt[idx - 1] >= 0) || (x + 1 < w && world.buildingAt[idx + 1] >= 0) ||
          (y > 0 && world.buildingAt[idx - w] >= 0) || (y + 1 < h && world.buildingAt[idx + w] >= 0);
        color = kerb ? "#191d24" : tier === 4 ? "#101318" : "#0c0f13";
      }
    } else if (mat === CellMaterial.PARK) {
      const patch = valueNoise(x * 0.14 + (world.seed & 255), y * 0.14);
      switch (cover) {
        case LandCover.NONE:
          color = patch > 0.55 ? "#294a33" : "#223d2b";
          break;
        case LandCover.FOREST: {
          const canopy = valueNoise(x * 0.38 + (world.seed & 127), y * 0.38);
          color = canopy > 0.64 ? "#3a6e3b" : canopy > 0.36 ? "#29542e" : "#1c3d22";
          break;
        }
        case LandCover.FIELD_H: color = y % 3 === 0 ? "#695238" : "#c99b3c"; break;
        case LandCover.FIELD_V: color = x % 3 === 0 ? "#695238" : "#a8b347"; break;
        case LandCover.ORCHARD: {
          const gx = Math.floor(x / 4);
          const gy = Math.floor(y / 4);
          const jx = ((gx * 73 + gy * 37 + world.seed) & 1);
          const jy = ((gx * 29 + gy * 83 + world.seed) & 1);
          const cx = gx * 4 + 1 + jx;
          const cy = gy * 4 + 1 + jy;
          const dx = x - cx;
          const dy = y - cy;
          const d2 = dx * dx + dy * dy;
          if (d2 <= 1.3) {
            const fleck = ((x * 31 + y * 17 + world.seed) & 15);
            if (fleck === 0) color = "#d97a3e";
            else if (fleck === 1) color = "#e6ad4c";
            else color = dx + dy <= 0 ? "#4a8c42" : "#346e38";
          } else if (d2 <= 2.6) {
            color = dx + dy <= 0 ? "#38733b" : "#26522b";
          } else {
            color = patch > 0.55 ? "#466e30" : "#3b5e28";
          }
          break;
        }
        case LandCover.SILO: {
          const leftSilo = x > 0 && world.landCover[idx - 1] === LandCover.SILO;
          const rightSilo = x + 1 < w && world.landCover[idx + 1] === LandCover.SILO;
          color = !leftSilo ? "#cfd8e3" : !rightSilo ? "#55606d" : "#8b96a6";
          break;
        }
        default:
          color = patch > 0.65 ? "#507d39" : patch > 0.35 ? "#467032" : "#3d632b";
      }
    }
    if (isWheat(cover) && bId < 0) color = farmSoilColor(x, y, cover, this.farmScorch[idx]);
    let abgr = hexToAbgr(color);
    if (shade > 0) {
      abgr = blendAbgr(abgr, 2, 3, 5, Math.round(shade * 0.75 * 256));
    }
    if (nearVoid) {
      const distance = this.distWindow[(y - this.distOy + 1) * DIST_STRIDE + x - this.distOx + 1];
      const crackSeed = hash(world.seed, 1291, x, y);
      if (distance <= 3) {
        // Torn rim edge: keep the real ground material color at the lip, with dark stress cracks and loose rim chips
        if (crackSeed % 4 === 0) {
          abgr = packAbgr(0x16, 0x11, 0x1e); // dark fracture crack right at the rim
        } else if (crackSeed % 5 === 1) {
          abgr = blendAbgr(abgr, 210, 195, 175, 58); // sun-caught loose chip at the torn lip
        } else {
          abgr = blendAbgr(abgr, 36, 18, 52, 64);
        }
      } else if (distance <= 9 && mat !== CellMaterial.WALL && mat !== CellMaterial.BARRIER) {
        // Hairline stress cracks and loose displaced gravel/asphalt pixels 1-3 cells outside the rim
        const isCrack =
          ((x + y * 2 + (crackSeed & 3)) % 5 === 0 && (crackSeed & 7) < 3) ||
          (distance <= 6 && (crackSeed % 9 === 0));
        if (isCrack) {
          abgr = blendAbgr(abgr, 14, 11, 20, 148);
        } else if (distance <= 6 && crackSeed % 11 === 0) {
          abgr = blendAbgr(abgr, 165, 152, 138, 64); // loose pebble/chip outside the rim
        } else {
          abgr = blendAbgr(abgr, 58, 8, 96, CORRUPTION_ALPHAS[distance] >> 1);
        }
      } else if (distance <= CORRUPTION_REACH * 3 && mat !== CellMaterial.WALL && mat !== CellMaterial.BARRIER) {
        abgr = blendAbgr(abgr, 58, 8, 96, CORRUPTION_ALPHAS[distance] >> 1);
      }
    }
    this.terrainU32[idx] = abgr;
  }

  /** The space behind the board: near-black indigo with sparse crisp stars and a faint
   * violet wash, so the margins around a portrait board read as the same cosmos the
   * anomaly opens onto rather than a blank panel. Rebuilt only when the canvas resizes. */
  private backdropFor(cw: number, ch: number, seed: number): HTMLCanvasElement {
    if (this.backdrop && this.backdrop.width === cw && this.backdrop.height === ch) return this.backdrop;
    const bd = this.backdrop ?? document.createElement("canvas");
    bd.width = cw;
    bd.height = ch;
    const b = bd.getContext("2d")!;
    b.fillStyle = "#05060e";
    b.fillRect(0, 0, cw, ch);
    const wash = b.createRadialGradient(cw * 0.5, ch * 0.5, Math.min(cw, ch) * 0.2, cw * 0.5, ch * 0.5, Math.max(cw, ch) * 0.75);
    wash.addColorStop(0, "rgba(40, 14, 70, 0.35)");
    wash.addColorStop(1, "rgba(5, 6, 14, 0)");
    b.fillStyle = wash;
    b.fillRect(0, 0, cw, ch);
    const stars = Math.floor((cw * ch) / 2600);
    for (let i = 0; i < stars; i++) {
      const sx = Math.floor(hash01(seed, 870, i) * cw);
      const sy = Math.floor(hash01(seed, 871, i) * ch);
      const r = hash01(seed, 872, i);
      b.fillStyle = r < 0.08 ? "#7afcff" : r < 0.16 ? "#ff94e8" : r < 0.3 ? "#8a68d6" : r < 0.6 ? "#c9d3e6" : "#f4f6ff";
      b.globalAlpha = 0.35 + 0.65 * hash01(seed, 873, i);
      b.fillRect(sx, sy, r > 0.96 ? 2 : 1, r > 0.96 ? 2 : 1);
    }
    b.globalAlpha = 1;
    this.backdrop = bd;
    return bd;
  }

  /** Renders the complete metropolitan board, active Void frontier, portals,
   * ambient traffic, towers, 1-pixel soldiers, 1x2 engineers, projectiles, and overlays. */
  draw(
    sim: VoidSim,
    nowMs: number,
    selectedTowerUid: number | null,
    preview: DragPreview | null,
    pointerForLoupe: { clientX: number; clientY: number; cellX: number; cellY: number } | null,
    showMagnifier: boolean,
  ): void {
    const { world, voidField, combat, physics } = sim;
    this.farmScorch = sim.farms.scorch;
    const T = this.lastTimings;
    let tMark = performance.now();
    const lap = (name: string): void => {
      const now = performance.now();
      T[name] = now - tMark;
      tMark = now;
    };
    this.resize(world.grid.w, world.grid.h);
    this.syncDirtyChunks(world);
    lap("chunks");

    if (this.sceneLayer.width !== world.grid.w || this.sceneLayer.height !== world.grid.h) {
      this.sceneLayer.width = world.grid.w;
      this.sceneLayer.height = world.grid.h;
    }
    const c = this.pixelCtx;
    const rawScene = this.sceneCtx;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.imageSmoothingEnabled = false;

    // 1. Draw cached metropolitan terrain layer + tiled 2.5D bump lighting & dynamic cast shadows
    const dt = this.lastTimeMs > 0 ? Math.max(0, Math.min(0.08, (nowMs - this.lastTimeMs) * 0.001)) : 0.016;
    this.lastTimeMs = nowMs;
    this.wetness = stepWetness(this.wetness, this.weather, dt);
    const animTime = this.reduceEffects ? 0 : nowMs * 0.001;
    const pulse = this.reduceEffects ? 0.75 : 0.65 + 0.35 * Math.sin(animTime * 5.2);
    const cleanTod = normalizeVoidTimeOfDay(this.timeOfDay);
    if (this.toPreset.id !== cleanTod) {
      this.fromPreset = TIME_OF_DAY_PRESETS[cleanTod];
      this.toPreset = TIME_OF_DAY_PRESETS[cleanTod];
      this.presetBlendT = 1;
    } else if (this.presetBlendT < 1) {
      this.presetBlendT = this.reduceEffects ? 1 : Math.min(1, this.presetBlendT + dt / 0.32);
    }
    const activePreset = blendTimeOfDayPresets(
      this.fromPreset,
      this.toPreset,
      this.reduceEffects ? 1 : this.presetBlendT,
    );
    this.updateDebrisLighting(activePreset);
    const atlas = this.spriteCache.getBoardAtlas(world, this.buildingHeight, this.lastDirtyChunks);
    this.reflDirtyChunks.set(this.geomDirtyChunks);
    if (this.spriteCache.lastDirtyRects.length > 0) {
      this.lighting.markAtlasDirtyRects(this.spriteCache.lastDirtyRects);
      const { chunksW, chunksH } = world.grid;
      for (let r = 0; r < this.spriteCache.lastDirtyRects.length; r++) {
        const [rx0, ry0, rx1, ry1] = this.spriteCache.lastDirtyRects[r];
        const cx0 = Math.max(0, (rx0 / CHUNK_SIZE) | 0);
        const cy0 = Math.max(0, (ry0 / CHUNK_SIZE) | 0);
        const cx1 = Math.min(chunksW - 1, ((rx1 - 1) / CHUNK_SIZE) | 0);
        const cy1 = Math.min(chunksH - 1, ((ry1 - 1) / CHUNK_SIZE) | 0);
        for (let cy = cy0; cy <= cy1; cy++) {
          this.reflDirtyChunks.fill(1, cy * chunksW + cx0, cy * chunksW + cx1 + 1);
        }
      }
    }
    const scale = this.pixelScale();
    const viewBounds = {
      x0: -this.cam.x / scale,
      y0: -this.cam.y / scale,
      x1: (this.canvas.width - this.cam.x) / scale,
      y1: (this.canvas.height - this.cam.y) / scale,
    };
    if (
      this.effectiveLightingQuality === "high" &&
      this.lightingQuality !== "high"
    ) {
      this.effectiveLightingQuality = this.lightingQuality;
    } else if (
      this.effectiveLightingQuality === "medium" &&
      this.lightingQuality === "low"
    ) {
      this.effectiveLightingQuality = "low";
    }
    const targetBudget = BUILDING_LIGHT_BUDGET[this.effectiveLightingQuality];
    const previousBudget = this.buildingLightBudget ?? targetBudget;
    const budgetDelta = targetBudget - previousBudget;
    // Fade toward the new tier's fixed ranks over several draws, including automatic tier changes.
    this.buildingLightBudget = this.reduceEffects ? targetBudget : previousBudget +
      Math.sign(budgetDelta) * Math.min(Math.abs(budgetDelta), Math.max(0, dt) * 36);
    const sceneLights = collectSceneLights(
      sim,
      animTime,
      this.reduceEffects,
      this.buildingHeight,
      this.effectiveLightingQuality,
      viewBounds,
      activePreset,
      this.buildingLightBudget,
    );
    this.lighting.syncMovingCasters(combat.agents, this.reduceEffects ? [] : physics.fallingChunks, sim.tick);
    const reflectionQuality = this.effectiveLightingQuality;
    // Configure Void fluid grid resolution, spark budget, and live chunk cap by quality tier & device class
    const isMobileView = this.isPhoneDevice || (this.canvas.width > 0 && this.canvas.width <= 860);
    const fluidCellSize = reflectionQuality === "low" ? 2 : 1;
    physics.maxChunks = isMobileView || reflectionQuality === "low" ? MAX_DEBRIS_CHUNKS_MOBILE : MAX_DEBRIS_CHUNKS_DESKTOP;
    physics.voidFluid.sparkCap =
      reflectionQuality === "low"
        ? MAX_SPARKS_LOW
        : reflectionQuality === "medium" || isMobileView
          ? MAX_SPARKS_MEDIUM
          : MAX_SPARKS_HIGH;
    physics.voidFluid.ensureSize(world.grid.w, world.grid.h, fluidCellSize);
    const wetActive = this.wetness > 0.001;
    this.lighting.renderLighting(
      world,
      this.terrainU32,
      this.spriteCache,
      sceneLights,
      activePreset,
      viewBounds,
      this.shadowMap,
      this.presetBlendT < 1,
      reflectionQuality === "low" ? 0 : MAX_ELEVATION_PX + 1,
      this.wetness,
      physics.voidFluid,
    );
    lap("lighting");

    this.reflections.begin(world, this.reflDirtyChunks, viewBounds);
    if (reflectionQuality === "high") {
      const surface = this.lighting.terrainSurface;
      const towerRise = this.buildingHeight === "flat" ? 1 : this.buildingHeight === "low" ? 2 : TOWER_ELEVATION_PX + 1;
      const litColor = (x: number, y: number, z: number, color: string, uid?: number) => {
        const [r, g, b] = parseColorRgb01(this.lighting.surfacePalette(x, y, z, 0, 0, 1, uid)(color));
        return reflectionColor([r * 255, g * 255, b * 255]);
      };
      for (const tower of combat.towers) {
        if (tower.roofBuildingId !== undefined) continue;
        const y = tower.y + tower.h - 1;
        for (let z = 1; z <= towerRise; z++) {
          const color = z === towerRise ? TOWER_SPECS[tower.type].color : "#424657";
          this.reflections.stampActor(surface, tower.x, y, tower.w, z, () =>
            litColor(tower.x + tower.w * 0.5, y, z, color, tower.uid), wetActive);
        }
      }
      for (const agent of combat.agents) {
        if (agent.hp <= 0) continue;
        const x = Math.floor(agent.x);
        const y = Math.floor(agent.y);
        const wide = agent.kind === "heavyMech" || agent.kind === "wallSerpent";
        const height = agent.layer === "air" || wide ? 2 : 1;
        const color = agent.layer === "air" || agent.kind === "wallSerpent" ? "#6ad8ff" : "#ffd15c";
        this.reflections.stampActor(surface, wide ? x - 1 : x, y, wide ? 2 : 1, height, () =>
          litColor(x, y, height, color), wetActive);
      }
    }
    this.reflections.paint(this.spriteCache, this.lighting, this.terrainU32, sceneLights,
      activePreset, reflectionQuality, animTime, this.wetness);
    lap("reflections");

    // Auto-drop lighting quality on slow/mobile devices when lighting + reflections exceeds frame budget;
    // recover one tier at a time so phones don't stutter by jumping straight from low to high.
    const lightMs = (T["lighting"] ?? 0) + (T["reflections"] ?? 0);
    const dropThreshold = isMobileView ? 18 : 24;
    if (lightMs > 11.5) {
      this.slowLightFrames++;
      this.fastLightFrames = 0;
      if (this.slowLightFrames >= dropThreshold) {
        this.slowLightFrames = 0;
        if (this.effectiveLightingQuality === "high") this.effectiveLightingQuality = "medium";
        else if (this.effectiveLightingQuality === "medium") this.effectiveLightingQuality = "low";
      }
    } else if (lightMs < 4.5) {
      this.fastLightFrames++;
      this.slowLightFrames = 0;
      if (this.fastLightFrames >= 90 && this.effectiveLightingQuality !== this.lightingQuality) {
        this.fastLightFrames = 0;
        if (this.effectiveLightingQuality === "low") {
          this.effectiveLightingQuality = this.lightingQuality === "high" ? "medium" : this.lightingQuality;
        } else if (this.effectiveLightingQuality === "medium" && this.lightingQuality === "high") {
          this.effectiveLightingQuality = "high";
        }
      }
    }

    rawScene.drawImage(this.terrainLayer, 0, 0, world.grid.w, world.grid.h);
    const lBounds = this.lighting.dirtyBounds;
    if (lBounds.hasTerrain && this.lighting.terrainCanvas && lBounds.x1 > lBounds.x0 && lBounds.y1 > lBounds.y0) {
      const dw = lBounds.x1 - lBounds.x0;
      const dh = lBounds.y1 - lBounds.y0;
      rawScene.drawImage(this.lighting.terrainCanvas, lBounds.x0, lBounds.y0, dw, dh, lBounds.x0, lBounds.y0, dw, dh);
    }

    const waterBlit = performance.now();
    this.reflections.drawWater(rawScene);
    T.reflections += performance.now() - waterBlit;

    lap("terrain");

    // 2. Neon-blue Tron Light Cycles & Stream Trails traveling between random buildings on the map
    this.syncCycles(world);

    const closeZoom = this.cam.s >= 2.0;
    const glow = Math.min(1, activePreset.neonIntensity * 0.65 + 0.12);
    const blueInner = `rgba(7, 125, 255, ${glow * 0.28})`;
    const blueOuter = `rgba(7, 95, 245, ${glow * 0.12})`;
    const amberInner = `rgba(255, 140, 34, ${Math.min(0.85, glow * 0.6)})`;
    const amberOuter = `rgba(255, 112, 22, ${glow * 0.28})`;
    const vehicleVisible = (x: number, y: number) => x >= viewBounds.x0 - 10 && x <= viewBounds.x1 + 10 &&
      y >= viewBounds.y0 - 10 && y <= viewBounds.y1 + 10;
    const TRAIL_LEN = closeZoom ? pixels(4) : pixels(2);
    let reroutedThisFrame = 0;
    for (const cyc of this.cycles) {
      const pLen = cyc.path.length;
      if (pLen < 2) continue;

      cyc.dist += cyc.speed * dt;
      if (cyc.dist >= pLen) {
        if (reroutedThisFrame < 4) {
          reroutedThisFrame++;
          const next = this.pickRandomRoute(world, cyc.toDoorIdx);
          if (next) {
            cyc.fromDoorIdx = next.fromDoorIdx;
            cyc.toDoorIdx = next.toDoorIdx;
            cyc.path = next.path;
            cyc.dist = 0;
          } else {
            cyc.dist %= pLen;
          }
        } else {
          cyc.dist = pLen - 0.01;
        }
      }

      const headIdx = Math.min(cyc.path.length - 1, Math.floor(cyc.dist));
      const head = cyc.path[headIdx];
      if (!head || !vehicleVisible(head.x, head.y)) continue;
      if (isCityStreet(world, head.x, head.y)) this.paintVehicleSpill(world, head.x, head.y, blueInner, blueOuter);
      const maxTrail = Math.min(TRAIL_LEN, headIdx);

      // Neon-blue light cycle head and fading ribbon trail
      for (let t = maxTrail; t >= 0; t--) {
        const pt = cyc.path[headIdx - t];
        if (!pt) continue;
        if (world.material[world.grid.index(pt.x, pt.y)] !== CellMaterial.STREET) continue;

        if (t === 0) {
          c.fillStyle = cyc.color;
          c.fillRect(pt.x, pt.y, 1, 1);
        } else {
          const alpha = (1 - t / (TRAIL_LEN + 1)) * (closeZoom ? 0.6 : 0.45);
          c.fillStyle = `rgba(0, 229, 255, ${alpha.toFixed(2)})`;
          if (closeZoom) {
            c.fillRect(pt.x + 0.15, pt.y + 0.15, 0.7, 0.7);
          } else {
            c.fillRect(pt.x, pt.y, 1, 1);
          }
        }
      }
    }

    const selectedRoute = selectedTowerUid === null ? undefined : sim.deliveries.routeFor(selectedTowerUid);
    if (selectedRoute?.path) {
      rawScene.fillStyle = "rgba(255, 173, 73, 0.37)";
      for (let i = 0; i < selectedRoute.path.length; i += 3) {
        const p = selectedRoute.path[i];
        if (vehicleVisible(p.x, p.y) && isCityStreet(world, p.x, p.y, true)) rawScene.fillRect(p.x, p.y, 1, 1);
      }
    }
    const carFrac = sim.tickFraction;
    for (const car of sim.deliveries.routes) {
      if (!car.path || !vehicleVisible(car.x, car.y)) continue;
      this.paintDeliveryCar(world, rawScene, car, carFrac, amberInner, amberOuter);
    }

    const { w, h } = world.grid;
    lap("traffic");

    // 3. Living frontier: a soft violet corona on threatened cells, matter sparks, and
    //    flickering lightning veins reaching from the land into the anomaly
    const activePortals = world.portals.filter((p) => p.active);
    let vx0 = w;
    let vy0 = h;
    let vx1 = 0;
    let vy1 = 0;
    if (!this.frontierImage || this.frontierLayer.width !== w || this.frontierLayer.height !== h) {
      this.frontierLayer.width = w;
      this.frontierLayer.height = h;
      this.frontierImage = this.frontierCtx.createImageData(w, h);
      this.frontierRaster = new Uint32Array(this.frontierImage.data.buffer);
      this.frontierPainted.length = 0;
    }
    const raster = this.frontierRaster;
    const painted = this.frontierPainted;
    const sparks = this.frontierSparks;
    for (const idx of painted) raster[idx] = 0;
    painted.length = 0;
    sparks.length = 0;
    let glowX0 = w;
    let glowY0 = h;
    let glowX1 = 0;
    let glowY1 = 0;
    // Keep the loupe and camera shake within the rendered margin.
    const margin = 16;
    const sparkTick = Math.floor(animTime * 6);
    for (const idx of voidField.frontierCells) {
      const fx = idx % w;
      const fy = (idx / w) | 0;
      vx0 = Math.min(vx0, fx);
      vy0 = Math.min(vy0, fy);
      vx1 = Math.max(vx1, fx);
      vy1 = Math.max(vy1, fy);
      if (fx < viewBounds.x0 - margin || fx > viewBounds.x1 + margin ||
          fy < viewBounds.y0 - margin || fy > viewBounds.y1 + margin) continue;
      glowX0 = Math.min(glowX0, fx);
      glowY0 = Math.min(glowY0, fy);
      glowX1 = Math.max(glowX1, fx);
      glowY1 = Math.max(glowY1, fy);
      const intensity = Math.min(1, 0.25 + voidField.cellMicroWork[idx] * PIXEL_AREA / 450);
      raster[idx] = FRONTIER_TINTS[Math.min(31, (intensity * pulse * 31) | 0)];
      painted.push(idx);
      if (intensity > 0.55 && ((fx * 7 + fy * 13 + sparkTick) & 15) === 0) sparks.push(idx);
    }
    if (painted.length > 0) {
      const gw = glowX1 - glowX0 + 1;
      const gh = glowY1 - glowY0 + 1;
      this.frontierCtx.putImageData(this.frontierImage, 0, 0, glowX0, glowY0, gw, gh);
      rawScene.drawImage(this.frontierLayer, glowX0, glowY0, gw, gh, glowX0, glowY0, gw, gh);
      rawScene.fillStyle = "#e08aff";
      for (const idx of sparks) rawScene.fillRect(idx % w, (idx / w) | 0, 1, 1);
    }

    // Contested pixels: neon orange fading back to dark Void color over contestHoldTicks (1s / voidDifficulty)
    if (voidField.contestedCells.size > 0) {
      const holdDur = Math.max(1, voidField.contestHoldTicks);
      for (const [cIdx, rem] of voidField.contestedCells) {
        const ratio = Math.max(0, Math.min(1, rem / holdDur));
        const r = Math.round(10 + (255 - 10) * ratio);
        const g = Math.round(6 + (128 - 6) * ratio);
        const b = Math.round(18 + (24 - 18) * ratio);
        rawScene.fillStyle = `rgb(${r},${g},${b})`;
        rawScene.fillRect(world.grid.xOf(cIdx), world.grid.yOf(cIdx), 1, 1);
      }
    }

    if (!this.reduceEffects && voidField.frontierCells.length > 0) {
      // Short crackling purple Void tendrils at the active frontier
      const slot = Math.floor(animTime * 4);
      const boltCount = Math.min(5, Math.max(1, Math.floor(voidField.frontierCells.length / 45)));
      for (let b = 0; b < boltCount; b++) {
        const cIdx = voidField.frontierCells[hash(world.seed, 760, slot, b) % voidField.frontierCells.length];
        const sx = world.grid.xOf(cIdx) + 0.5;
        const sy = world.grid.yOf(cIdx) + 0.5;
        // Head into the Void: toward the nearest active portal, else away from the land
        let dx = 0;
        let dy = 0;
        let best = Number.POSITIVE_INFINITY;
        for (const p of activePortals) {
          const d = dist(p.x - sx, p.y - sy);
          if (d < best) {
            best = d;
            dx = (p.x - sx) / d;
            dy = (p.y - sy) / d;
          }
        }
        if (!Number.isFinite(best)) {
          if (cIdx > 0 && world.material[cIdx - 1] === CellMaterial.VOID) dx = -1;
          else if (world.material[cIdx + 1] === CellMaterial.VOID) dx = 1;
          else if (cIdx >= w && world.material[cIdx - w] === CellMaterial.VOID) dy = -1;
          else dy = 1;
        }
        const len = 2.5 + hash01(world.seed, 761, slot, b) * 3.5;
        const segs = 4;
        const flick = 0.45 + 0.35 * hash01(world.seed, 762, slot, b);
        c.strokeStyle = `rgba(186, 78, 240, ${(0.75 * flick).toFixed(3)})`;
        c.lineWidth = 0.28;
        c.beginPath();
        c.moveTo(sx, sy);
        for (let k = 1; k <= segs; k++) {
          const t = k / segs;
          const jit = (hash01(world.seed, 763, slot, b, k) - 0.5) * 1.4;
          c.lineTo(sx + dx * len * t - dy * jit, sy + dy * len * t + dx * jit);
        }
        c.stroke();
      }

      // Sparse, dim cosmic stars inside the calm Void interior
      if (vx1 >= vx0 && vy1 >= vy0) {
        const slow = Math.floor(animTime * 0.4);
        for (let i = 0; i < 12; i++) {
          const tx = vx0 + Math.floor(hash01(world.seed, 770, slow, i) * (vx1 - vx0 + 1));
          const ty = vy0 + Math.floor(hash01(world.seed, 771, slow, i) * (vy1 - vy0 + 1));
          if (!world.grid.inBounds(tx, ty) || world.material[ty * w + tx] !== CellMaterial.VOID) continue;
          const tw = Math.abs(Math.sin(animTime * (1.5 + hash01(world.seed, 772, i) * 2) + i));
          const tint = i % 2 === 0 ? "180, 140, 235" : "220, 195, 255";
          c.fillStyle = `rgba(${tint}, ${(0.15 + 0.35 * tw).toFixed(3)})`;
          c.fillRect(tx, ty, 1, 1);
        }
      }
    }

    lap("frontier");

    // Living, moving Void interior: subtle inward-flowing nebula wisps behind the cliff ledge and fluid streams
    if (activePortals.length > 0) {
      paintVoidInteriorDirect(rawScene, world, animTime, this.reduceEffects, viewBounds);
    }
    paintVoidRipples(rawScene, world, physics.voidRipples, this.reduceEffects);
    lap("interior");

    // Exposed strata cliff walls occlude the deep Void funnel interior, while torn-off fluid streams
    // pour over the crater rim and spiral inward in front of the subterranean cliff face.
    this.syncLedgeRaster(
      world,
      voidField.frontierCells,
      voidField.frontierRevision,
      activePreset.sunDir,
      this.effectiveLightingQuality,
    );
    rawScene.drawImage(this.ledgeLayer, 0, 0);

    // 3b. Grid-based Void accretion fluid & short-lived spark/flash layer (rendered in one ImageData putImageData + drawImage pass)
    physics.voidFluid.render(
      rawScene,
      world,
      activePreset,
      this.weather,
      this.wetness,
      animTime,
      this.reduceEffects,
      viewBounds,
    );
    lap("voidFluid");

    // 4. Black-hole silhouette, reservoir gauge and deployment markers.
    const energy = sim.scenario.endless ? 1 :
      Math.max(0, Math.min(1, voidField.energyRemaining / Math.max(1, sim.scenario.initialVoidEnergy)));
    for (const p of world.portals) {
      if (p.active) {
        drawBlackHole(rawScene, {
          x: p.x,
          y: p.y,
          coreR: Math.max(3.6, p.radius * 0.42),
          energy,
          animTime,
          seed: p.id * 7.31,
        });
      } else {
        // A dashed survey ring and small diamond mark the breach on intact terrain.
        c.strokeStyle = "#251533";
        c.lineWidth = 1.8;
        c.setLineDash([2.5, 2]);
        c.beginPath();
        c.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
        c.stroke();
        c.strokeStyle = `rgba(234, 190, 255, ${0.58 + 0.34 * pulse})`;
        c.lineWidth = 0.85;
        c.stroke();
        c.setLineDash([]);
        c.lineWidth = 1;
        c.beginPath();
        c.moveTo(p.x, p.y - 3);
        c.lineTo(p.x + 3, p.y);
        c.lineTo(p.x, p.y + 3);
        c.lineTo(p.x - 3, p.y);
        c.closePath();
        c.stroke();
      }
    }

    lap("portals");

    const swallowPortals = activePortals.map((p) => {
      const coreR = Math.max(3.6, p.radius * 0.42);
      return { x: p.x, y: p.y, r2: coreR * coreR };
    });
    const swallowCount = swallowPortals.length;

    const isInsideInnerCircle = (px: number, py: number): boolean => {
      for (let j = 0; j < swallowCount; j++) {
        const sp = swallowPortals[j];
        const dx = px - sp.x;
        const dy = py - sp.y;
        if (dx * dx + dy * dy <= sp.r2) return true;
      }
      return false;
    };

    // Meteor plumes pass behind the exposed cliff faces and elevated structures.
    for (const meteor of physics.debris) {
      if (!meteor.mergedGrains) continue;
      const { x, y, vx, vy } = meteor;
      const pad = METEOR_SPRITE_CENTER;
      if (x + pad < viewBounds.x0 || x - pad > viewBounds.x1 ||
          y + pad < viewBounds.y0 || y - pad > viewBounds.y1 ||
          isInsideInnerCircle(x, y)) continue;
      const distance = dist(x - meteor.portalX, y - meteor.portalY);
      const coreRadius = meteor.coreRadius ?? 5;
      if (distance <= coreRadius) continue;
      const heat = fragmentHeat(meteor, distance, coreRadius);
      const px = Math.floor(x);
      const py = Math.floor(y);
      if (!this.reduceEffects && (vx !== 0 || vy !== 0)) {
        const direction = Math.round(Math.atan2(vy, vx) / (Math.PI / 4)) & 7;
        const trail = this.meteorTrail(direction, heat >= 0.48);
        rawScene.drawImage(trail.image, px + trail.x0, py + trail.y0);
      }
      const size = Math.min(4, Math.round(meteor.size), Math.max(1, Math.floor(distance - coreRadius)));
      rawScene.fillStyle = this.debrisColor(meteor.color, Math.round(heat * DEBRIS_HEAT_STEPS));
      rawScene.fillRect(px - (size >> 1), py - (size >> 1), size, size);
    }
    lap("meteors");

    // Step cosmetic fleeing civilians and draw beneath-ground falling chunks/civilians (`z < 0`),
    // clipped behind northern ledge front faces.
    this.stepCivilians(world, voidField.frontierCells, dt);
    if (!this.reduceEffects) {
      for (let i = 0; i < physics.fallingChunks.length; i++) {
        const ch = physics.fallingChunks[i];
        if (ch.active && ch.z < 0) {
          this.paintFallingChunk(c, world, ch, true);
        }
      }
      for (let i = 0; i < this.civilians.length; i++) {
        const civ = this.civilians[i];
        if (civ.active && civ.z < 0) {
          const sx = Math.round(civ.x);
          const sy = Math.round(civ.y - civ.z);
          if (
            sx >= 0 &&
            sx < w &&
            sy >= 0 &&
            sy < h &&
            world.material[sy * w + sx] === CellMaterial.VOID &&
            !isOccludedByLedge(world, sx, sy)
          ) {
            c.fillStyle = civ.z < -10 ? "#6e2bb4" : "#df42d1";
            c.fillRect(sx, sy, 1, 1);
          }
        }
      }
    }
    lap("ledge");

    // 5. Draw crystalline Void Nodes (Phase 6+ infantry targets) with organic nebula contours
    for (const node of voidField.nodes) {
      paintNodeContour(rawScene, node, animTime, this.reduceEffects);
      c.fillStyle = "#59127a";
      c.fillRect(node.x - 1.2, node.y - 1.2, 2.4, 2.4);
      c.fillStyle = "#e056fd";
      c.fillRect(node.x - 0.85, node.y - 0.85, 1.7, 1.7);
      c.fillStyle = "#7afcff";
      c.fillRect(node.x - 0.4, node.y - 0.4, 0.8, 0.8);
    }

    // 6. Draw user-drawn wall blueprints
    for (const bp of combat.blueprints) {
      rawScene.fillStyle = "rgba(255, 168, 52, 0.42)";
      for (const cIdx of bp.cells) {
        if (world.material[cIdx] !== CellMaterial.WALL) {
          rawScene.fillRect(world.grid.xOf(cIdx), world.grid.yOf(cIdx), 1, 1);
        }
      }
    }

    // 7. Draw Shield Projector arcs & Gravity Anchor fields on the ground plane
    for (const t of combat.towers) {
      const cx = t.x + t.w * 0.5;
      const cy = t.y + t.h * 0.5;
      if (t.type === "shieldProjector") {
        const pool = combat.shieldPools.get(t.uid) ?? 0;
        if (pool > 5) {
          const r = towerRange(t, TOWER_SPECS.shieldProjector.range + sim.tech.shieldExtraRadius);
          c.strokeStyle = `rgba(72, 229, 255, ${Math.min(0.75, pool / 160)})`;
          c.lineWidth = 0.55;
          c.beginPath();
          c.arc(cx, cy, r, 0, Math.PI * 2);
          c.stroke();
        }
      } else if (t.type === "gravityAnchor") {
        c.strokeStyle = "rgba(116, 148, 255, 0.38)";
        c.lineWidth = 0.42;
        c.beginPath();
        c.arc(cx, cy, towerRange(t), 0, Math.PI * 2);
        c.stroke();
      } else if (t.type === "voidSiphon") {
        const s = combat.siphonStates.get(t.uid);
        const r = TOWER_SPECS.voidSiphon.range;
        if (s?.phase === "venting") {
          const pulse = 0.35 + 0.25 * Math.sin((sim.tick * 0.05) * 10);
          c.strokeStyle = `rgba(255, 176, 82, ${pulse})`;
          c.lineWidth = 0.55;
          c.beginPath();
          c.arc(cx, cy, r * 0.45, 0, Math.PI * 2);
          c.stroke();
        } else {
          c.strokeStyle = "rgba(154, 107, 255, 0.36)";
          c.lineWidth = 0.4;
          c.beginPath();
          c.arc(cx, cy, r, 0, Math.PI * 2);
          c.stroke();
          // Inward-flowing dark-violet streams
          for (let k = 0; k < 4; k++) {
            const ang = (k * Math.PI) / 2 + (sim.tick * 0.05) * 0.8;
            const prog = ((sim.tick * 0.05) * 0.9 + k * 0.25) % 1;
            const distR = r * (1 - prog);
            c.fillStyle = "rgba(180, 140, 255, 0.75)";
            c.fillRect(cx + Math.cos(ang) * distR - 0.3, cy + Math.sin(ang) * distR - 0.3, 0.6, 0.6);
          }
        }
      } else if (t.type === "boundaryPrism") {
        const p = combat.prismStates.get(t.uid);
        const ang = p?.angleRad ?? 0;
        const halfLen = (p?.planeLength ?? TOWER_SPECS.boundaryPrism.range) * 0.5;
        const dx = Math.cos(ang) * halfLen;
        const dy = Math.sin(ang) * halfLen;
        const nx = -Math.sin(ang);
        const ny = Math.cos(ang);
        c.strokeStyle = "rgba(92, 225, 230, 0.72)";
        c.lineWidth = 0.7;
        c.beginPath();
        c.moveTo(cx - dx, cy - dy);
        c.lineTo(cx + dx, cy + dy);
        c.stroke();
        // Directional chevrons toward receiving flank (animated)
        const pulseOff = ((sim.tick * 0.08) % 1) * 1.2;
        c.strokeStyle = "rgba(184, 244, 255, 0.88)";
        c.lineWidth = 0.5;
        for (const sgn of [-0.5, 0, 0.5]) {
          const px = cx + dx * sgn;
          const py = cy + dy * sgn;
          c.beginPath();
          c.moveTo(px + nx * (1.2 + pulseOff), py + ny * (1.2 + pulseOff));
          c.lineTo(px + nx * (2.6 + pulseOff) + Math.cos(ang) * 0.8, py + ny * (2.6 + pulseOff) + Math.sin(ang) * 0.8);
          c.stroke();
        }
      } else if (t.type === "chronoCannon") {
        c.strokeStyle = "rgba(242, 193, 78, 0.42)";
        c.lineWidth = 0.45;
        c.setLineDash([2.2, 1.8]);
        c.beginPath();
        c.arc(cx, cy, towerRange(t), -(sim.tick * 0.05) * 0.5, -(sim.tick * 0.05) * 0.5 + Math.PI * 1.75);
        c.stroke();
        c.setLineDash([]);
      }
    }

    // Living wheat: sparse crop index, spatial buckets for ground-unit parting.
    // Use simulation time so pause and speed apply; reduced motion retains parted paths.
    const farmTime = this.reduceEffects ? 0 : sim.elapsedSeconds;
    const bucketW = Math.ceil(world.grid.w / 8);
    const bucketH = Math.ceil(world.grid.h / 8);
    const totalBuckets = bucketW * bucketH;
    if (this.walkerBuckets.length < totalBuckets) {
      while (this.walkerBuckets.length < totalBuckets) this.walkerBuckets.push([]);
    }
    this.walkerBucketW = bucketW;
    for (let i = 0; i < this.dirtyWalkerBuckets.length; i++) {
      this.walkerBuckets[this.dirtyWalkerBuckets[i]].length = 0;
    }
    this.dirtyWalkerBuckets.length = 0;
    const pushWalker = (a: { x: number; y: number }): void => {
      const bx = Math.floor(a.x / 8);
      const by = Math.floor(a.y / 8);
      if (bx < 0 || bx >= bucketW || by < 0 || by >= bucketH) return;
      const key = by * bucketW + bx;
      const bucket = this.walkerBuckets[key];
      if (bucket.length === 0) this.dirtyWalkerBuckets.push(key);
      bucket.push(a);
    };
    for (let i = 0; i < combat.agents.length; i++) {
      const a = combat.agents[i];
      if (a.layer !== "air") pushWalker(a);
    }
    for (let i = 0; i < combat.organisms.length; i++) {
      const a = combat.organisms[i];
      if (a.kind !== "voidBee" && a.kind !== "nebulaQueen") pushWalker(a);
    }
    for (let i = 0; i < this.civilians.length; i++) {
      const a = this.civilians[i];
      if (a.active && a.z === 0) pushWalker(a);
    }
    if (this.wheatWorld !== world) {
      this.wheatWorld = world;
      this.evenWheatCells = [];
      for (const idx of world.wheatCells) {
        const wx = idx % world.grid.w;
        const wy = (idx / world.grid.w) | 0;
        if (((wx + (wy & 1)) & 1) === 0 && ((wx * 7 + wy * 13) & 7) !== 0) {
          this.evenWheatCells.push(idx);
        }
      }
    }
    const hasWalkers = this.dirtyWalkerBuckets.length > 0;
    const nearby = this.nearbyWalkers;
    const wx0 = Math.floor(viewBounds.x0) - 4;
    const wx1 = Math.ceil(viewBounds.x1) + 4;
    const wy0 = Math.floor(viewBounds.y0) - 4;
    const wy1 = Math.ceil(viewBounds.y1) + 4;
    const wheatBase0X: number[] = [];
    const wheatBase0Y: number[] = [];
    const wheatBase1X: number[] = [];
    const wheatBase1Y: number[] = [];
    const wheatTipX: [number[], number[], number[], number[]] = [[], [], [], []];
    const wheatTipY: [number[], number[], number[], number[]] = [[], [], [], []];
    for (let wi = 0; wi < this.evenWheatCells.length; wi++) {
      const idx = this.evenWheatCells[wi];
      const x = idx % world.grid.w, y = (idx / world.grid.w) | 0;
      if (x < wx0 || x > wx1 || y < wy0 || y > wy1) continue;
      if (world.material[idx] === CellMaterial.VOID ||
          world.material[idx] === CellMaterial.SALVAGE || world.buildingAt[idx] >= 0 ||
          !isWheat(world.landCover[idx]) || sim.farms.scorch[idx]) continue;
      nearby.length = 0;
      if (hasWalkers) {
        const bx = x >> 3, by = y >> 3;
        const oyMin = by > 0 ? -1 : 0;
        const oyMax = by + 1 < bucketH ? 1 : 0;
        const oxMin = bx > 0 ? -1 : 0;
        const oxMax = bx + 1 < bucketW ? 1 : 0;
        for (let oy = oyMin; oy <= oyMax; oy++) {
          const row = (by + oy) * this.walkerBucketW;
          for (let ox = oxMin; ox <= oxMax; ox++) {
            const bucket = this.walkerBuckets[row + bx + ox];
            for (let k = 0; k < bucket.length; k++) nearby.push(bucket[k]);
          }
        }
      }
      const lean = Math.round(wheatLean(x, y, farmTime, nearby));
      let close = false;
      for (let k = 0; k < nearby.length; k++) {
        const a = nearby[k];
        const dx = a.x - x, dy = a.y - y;
        if (dx * dx + dy * dy < 1.69) { close = true; break; }
      }
      const tipX = x + lean, tipY = y - (close ? 0 : 1);
      if (tipX < 0 || tipX >= w || tipY < 0 || tipY >= h) continue;
      const tipIdx = tipY * w + tipX;
      if (!isWheat(world.landCover[tipIdx]) ||
          world.material[tipIdx] === CellMaterial.VOID || world.buildingAt[tipIdx] >= 0) continue;
      if (((x + y) & 1) === 0) {
        wheatBase0X.push(x);
        wheatBase0Y.push(y);
      } else {
        wheatBase1X.push(x);
        wheatBase1Y.push(y);
      }
      const grainTone = (x * 11 + y * 17) & 3;
      wheatTipX[grainTone].push(tipX);
      wheatTipY[grainTone].push(tipY);
      if (closeZoom && !close && ((x + y) & 3) === 0) {
        wheatTipX[3].push(tipX);
        wheatTipY[3].push(tipY - 1);
      }
    }
    if (wheatBase0X.length > 0) {
      rawScene.fillStyle = "#6c7137";
      for (let i = 0; i < wheatBase0X.length; i++) rawScene.fillRect(wheatBase0X[i], wheatBase0Y[i], 1, 1);
    }
    if (wheatBase1X.length > 0) {
      rawScene.fillStyle = "#787c3d";
      for (let i = 0; i < wheatBase1X.length; i++) rawScene.fillRect(wheatBase1X[i], wheatBase1Y[i], 1, 1);
    }
    const wheatTipColors = ["#e6c86e", "#d4ad4c", "#c2963b", "#edd585"];
    for (let t = 0; t < 4; t++) {
      const xs = wheatTipX[t];
      if (xs.length === 0) continue;
      const ys = wheatTipY[t];
      rawScene.fillStyle = wheatTipColors[t];
      for (let i = 0; i < xs.length; i++) rawScene.fillRect(xs[i], ys[i], 1, 1);
    }

    // 7a. Farmland livestock: pre-indexed sparse pixel-art sheep and cows on intact meadow/farmland
    const { w: gw, h: gh } = world.grid;
    if (this.livestockWorld !== world) {
      this.livestockWorld = world;
      this.livestockList = [];
      for (let gy = 0; gy < gh; gy += 2) {
        const row = gy * gw;
        for (let gx = 0; gx < gw; gx += 2) {
          const idx = row + gx;
          const lc = world.landCover[idx];
          if (lc !== LandCover.FIELD_H && lc !== LandCover.FIELD_V && lc !== LandCover.MEADOW) continue;
          const hVal = ((gx * 73856093) ^ (gy * 19349663) ^ (world.seed * 83492791)) >>> 0;
          const threshold = lc === LandCover.MEADOW ? 0.025 : 0.015;
          if ((hVal % 1000) / 1000 >= threshold) continue;
          this.livestockList.push({ x: gx, y: gy, idx, isCow: ((hVal >>> 10) & 1) === 1 });
        }
      }
    }
    for (let i = 0; i < this.livestockList.length; i++) {
      const lv = this.livestockList[i];
      const idx = lv.idx;
      if (world.material[idx] === CellMaterial.VOID || sim.farms.scorch[idx]) continue;
      if (!closeZoom) {
        rawScene.fillStyle = lv.isCow ? "#d8d0c0" : "#e3ded3";
        rawScene.fillRect(lv.x, lv.y, 1, 1);
      } else if (lv.isCow) {
        const ax = lv.x + 0.25;
        const ay = lv.y + 0.25;
        // 0.5-px pixel-art cow (4x2 half-pixels = 2.0 x 1.0 world px)
        c.fillStyle = "#e8e2d5";
        c.fillRect(ax, ay, 1.5, 1.0);
        c.fillStyle = "#3b281c";
        c.fillRect(ax + 0.5, ay, 0.5, 0.5); // spot
        c.fillRect(ax + 1.5, ay, 0.5, 0.5); // head
        c.fillRect(ax, ay + 1.0, 0.5, 0.5); // back leg
        c.fillRect(ax + 1.0, ay + 1.0, 0.5, 0.5); // front leg
      } else {
        const ax = lv.x + 0.25;
        const ay = lv.y + 0.25;
        // 0.5-px pixel-art sheep (3x2 half-pixels = 1.5 x 1.0 world px)
        c.fillStyle = "#edeae2";
        c.fillRect(ax, ay, 1.5, 1.0);
        c.fillStyle = "#2c2623";
        c.fillRect(ax + 1.5, ay + 0.25, 0.5, 0.5); // head
        c.fillRect(ax, ay + 1.0, 0.5, 0.5); // back leg
        c.fillRect(ax + 1.0, ay + 1.0, 0.5, 0.5); // front leg
      }
    }

    // 7a0. Seamwalker frozen-Void cells (dark stationary purple interior with angular amber staples)
    if (sim.voidField.frozenVoidCells.size > 0) {
      for (const [idx, rem] of sim.voidField.frozenVoidCells) {
        if (world.material[idx] !== CellMaterial.VOID) continue;
        const cx = idx % gw;
        const cy = (idx / gw) | 0;
        const expiring = rem < 0.6 && !this.reduceEffects && ((sim.tick >> 2) & 1) === 1;
        // Dark motionless interior
        rawScene.fillStyle = expiring ? "#26123d" : "#160b26";
        rawScene.fillRect(cx, cy, 1, 1);
        // Whole-pixel angular amber staple marks on alternating 2x2 grid
        if ((cx & 1) === 0 && (cy & 1) === 0) {
          rawScene.fillStyle = expiring ? "#ffcf70" : "#e09132";
          rawScene.fillRect(cx, cy, 1, 1);
        }
      }
    }

    // 7a1. Countervoid Heart luminous flowing orange field (distinct from dark stapled frozen Void)
    if (sim.voidField.countervoidCells.size > 0) {
      const phase = this.reduceEffects ? 0 : sim.tick * 0.14;
      for (const idx of sim.voidField.countervoidCells) {
        const cx = idx % gw;
        const cy = (idx / gw) | 0;
        const wave = this.reduceEffects ? 0.5 : 0.5 + 0.5 * Math.sin(phase + cx * 0.7 + cy * 0.5);
        rawScene.fillStyle = wave > 0.65 ? "#ffa238" : wave > 0.35 ? "#eb7a1e" : "#c75914";
        rawScene.fillRect(cx, cy, 1, 1);
        // Frontier contact sparks against purple Void
        const touchesVoid =
          (cx > 0 && world.material[idx - 1] === CellMaterial.VOID) ||
          (cx + 1 < gw && world.material[idx + 1] === CellMaterial.VOID) ||
          (cy > 0 && world.material[idx - gw] === CellMaterial.VOID) ||
          (cy + 1 < gh && world.material[idx + gw] === CellMaterial.VOID);
        if (touchesVoid) {
          rawScene.fillStyle = "#ffe6a3";
          rawScene.fillRect(cx, cy, 1, 1);
        }
      }
    }

    // 7a2. Chrono Cannon upward reconstruction & returning projectile
    for (const ef of combat.chronoEffects) {
      const p = Math.min(1, ef.life / Math.max(0.05, ef.maxLife));
      // Broken clock-ring at target
      c.strokeStyle = `rgba(242, 193, 78, ${1 - p * 0.7})`;
      c.lineWidth = 0.55;
      c.setLineDash([2.0, 1.4]);
      c.beginPath();
      c.arc(ef.sx, ef.sy, ef.radius * (1 - p * 0.3), -p * 4, -p * 4 + Math.PI * 1.65);
      c.stroke();
      c.setLineDash([]);
      // Upward reconstruction of real restored objects (buildings, units, terrain)
      const riseScale = this.reduceEffects ? 0 : 1 - p;
      const alpha = Math.max(0.2, 1 - p * 0.75);
      if (ef.items && ef.items.length > 0) {
        for (const item of ef.items) {
          if (item.kind === "building") {
            const floors = Math.max(1, item.floors ?? 1);
            const h = Math.min(4.5, 1 + floors * 0.85);
            const iy = item.y + riseScale * 5.0 - h + 1;
            c.fillStyle = `rgba(196, 168, 118, ${alpha})`;
            c.fillRect(item.x - 0.15, iy, 1.3, h);
            c.fillStyle = `rgba(255, 226, 138, ${alpha})`;
            c.fillRect(item.x - 0.15, iy, 1.3, 0.45);
          } else if (item.kind === "unit") {
            const iy = item.y + riseScale * 4.0;
            const unitColor =
              item.agentKind === "engineer"
                ? `rgba(255, 209, 92, ${alpha})`
                : item.agentKind === "heavyMech"
                  ? `rgba(122, 252, 255, ${alpha})`
                  : item.agentKind === "lanternBearer"
                    ? `rgba(255, 226, 138, ${alpha})`
                    : item.agentKind === "seamwalker"
                      ? `rgba(242, 157, 56, ${alpha})`
                      : `rgba(255, 123, 36, ${alpha})`;
            c.fillStyle = unitColor;
            c.fillRect(item.x - 0.5, iy - 0.8, 1.0, 1.2);
          } else {
            const iy = item.y + riseScale * 3.0;
            c.fillStyle = `rgba(212, 180, 92, ${alpha * 0.85})`;
            c.fillRect(item.x, iy, 1.0, 1.0);
          }
        }
      } else {
        c.fillStyle = `rgba(255, 226, 138, ${1 - p})`;
        for (let k = 0; k < 6; k++) {
          const ang = (k / 6) * Math.PI * 2 + p * 1.5;
          const rx = ef.sx + Math.cos(ang) * ef.radius * 0.45;
          const ry = ef.sy + Math.sin(ang) * ef.radius * 0.45 + riseScale * 3.5;
          c.fillRect(rx - 0.35, ry - 0.35, 0.7, 0.7);
        }
      }
      // Contracting reverse flash -> projectile returning FROM restored area BACK INTO barrel
      if (!this.reduceEffects) {
        if (p < 0.35) {
          const fp = 1 - p / 0.35;
          c.strokeStyle = "rgba(255, 243, 209, 0.85)";
          c.lineWidth = 0.45;
          c.beginPath();
          c.arc(ef.sx, ef.sy, Math.max(0.4, ef.radius * 0.5 * fp), 0, Math.PI * 2);
          c.stroke();
        } else {
          const rp = (p - 0.35) / 0.65;
          const px = ef.sx + (ef.tx - ef.sx) * rp;
          const py = ef.sy + (ef.ty - ef.sy) * rp;
          c.fillStyle = "#fff3d1";
          c.beginPath();
          c.arc(px, py, 0.9, 0, Math.PI * 2);
          c.fill();
        }
      }
    }

    // 7b. Quarantine Bell closed circular seals
    for (const seal of sim.voidField.quarantineSeals) {
      const alpha = Math.max(0.2, Math.min(0.85, seal.remaining / Math.max(0.1, seal.duration)));
      c.strokeStyle = `rgba(212, 180, 92, ${alpha})`;
      c.lineWidth = 0.65;
      c.beginPath();
      c.arc(seal.x, seal.y, seal.radius, 0, Math.PI * 2);
      c.stroke();
      const marks = 12;
      c.fillStyle = `rgba(255, 226, 138, ${alpha})`;
      for (let m = 0; m < marks; m++) {
        const a = (m / marks) * Math.PI * 2;
        c.fillRect(seal.x + Math.cos(a) * seal.radius - 0.35, seal.y + Math.sin(a) * seal.radius - 0.35, 0.7, 0.7);
      }
      // Translucent swinging bell apparition on cast
      const age = seal.duration - seal.remaining;
      if (age < 1.2) {
        const bellAlpha = (1 - age / 1.2) * 0.85;
        const swing = Math.sin(age * 10) * 0.8;
        c.fillStyle = `rgba(255, 232, 160, ${bellAlpha})`;
        c.beginPath();
        c.moveTo(seal.x + swing, seal.y - 4.2);
        c.lineTo(seal.x + 2.0 + swing, seal.y - 0.8);
        c.lineTo(seal.x - 2.0 + swing, seal.y - 0.8);
        c.closePath();
        c.fill();
      }
    }

    // 8. Sorted Structure Pass: placed towers (elevated 2 px), autonomous agents (0-1 px),
    //    and elevated building roofs/south facades sorted back-to-front by footprint bottom `y`.
    const tElev =
      this.buildingHeight === "flat" ? 0 : this.buildingHeight === "low" ? 1 : TOWER_ELEVATION_PX;

    // Edison glass and neon on the towers spill a whole-pixel warm halo, strongest at night.
    const towerGlowPx: number[] = [];
    const towerGlowScale = Math.min(1.35, Math.max(0.35, activePreset.neonIntensity * 0.7 + 0.12));
    const drawTower = (t: (typeof combat.towers)[number]): void => {
      const spec = TOWER_SPECS[t.type];
      // Rooftop turrets stand on their roof's raised surface; street structures on the ground.
      const rElev = towerRoofElevation(world, t, this.buildingHeight);
      const topY = t.y - tElev - rElev;
      const centerX = t.x + (t.w - 1) * 0.5;
      const centerY = t.y + (t.h - 1) * 0.5;
      const top = this.lighting.surfacePalette(
        centerX,
        centerY,
        rElev + tElev + 0.8,
        TOWER_SOBEL_NORMALS.nx[4],
        TOWER_SOBEL_NORMALS.ny[4],
        TOWER_SOBEL_NORMALS.nz[4],
        t.uid,
      );
      const front = this.lighting.surfacePalette(
        centerX,
        t.y + t.h - 1,
        rElev + tElev * 0.5,
        TOWER_SOBEL_NORMALS.nx[7],
        TOWER_SOBEL_NORMALS.ny[7],
        TOWER_SOBEL_NORMALS.nz[7],
        t.uid,
      );
      // Hand-drawn whole-pixel sprite: roof, raised parts and south wall, each pixel lit by its face.
      const litCache = new Map<string, string>();
      const siphon = t.type === "voidSiphon" ? combat.siphonStates.get(t.uid) : undefined;
      forEachTowerSpritePixel(
        t.type,
        spec.color,
        t.w,
        t.h,
        tElev,
        {
          tick: sim.tick,
          uid: t.uid,
          fired: spec.cooldownSeconds > 0 && t.cooldown > spec.cooldownSeconds * 0.72,
          fill: siphon ? Math.min(1, siphon.stored / Math.max(1, siphon.maxStorage)) : 0,
          venting: siphon?.phase === "venting",
          reduceEffects: this.reduceEffects,
          damage: t.maxHp > 0 ? Math.max(0, 1 - t.hp / t.maxHp) : 0,
        },
        (dx, dy, color, light) => {
          let style = color;
          if (light === "emit") {
            towerGlowPx.push(dx, dy);
          } else {
            const key = light + color;
            const cached = litCache.get(key);
            if (cached) style = cached;
            else {
              style = light === "top" ? top(color) : front(color);
              litCache.set(key, style);
            }
          }
          rawScene.fillStyle = style;
          rawScene.fillRect(t.x + dx, topY + dy, 1, 1);
        },
      );
      this.paintTowerHalo(rawScene, t.x, topY, towerGlowPx, towerGlowScale);
      towerGlowPx.length = 0;

      if (t.uid === selectedTowerUid) {
        c.strokeStyle = "#ffbe3b";
        c.lineWidth = 0.4;
        c.strokeRect(t.x - 0.35, topY - 0.35, t.w + 0.7, t.h + tElev + 0.7);
        c.strokeStyle = "rgba(255, 190, 59, 0.42)";
        c.lineWidth = 0.35;
        c.beginPath();
        c.arc(t.x + t.w * 0.5, t.y + t.h * 0.5, towerRange(t), 0, Math.PI * 2);
        c.stroke();
      }

      if (t.focus) {
        c.strokeStyle = "rgba(255, 145, 45, 0.65)";
        c.lineWidth = 0.28;
        c.beginPath();
        c.moveTo(t.x + t.w * 0.5, topY + t.h * 0.5);
        c.lineTo(t.focus.x, t.focus.y);
        c.stroke();
        c.strokeRect(t.focus.x - 1.1, t.focus.y - 1.1, 2.2, 2.2);
      }
    };

    this.unitFrame++;
    if ((this.unitFrame & 127) === 0) {
      for (const [id, t] of this.unitTrack) if (this.unitFrame - t.seen > 120) this.unitTrack.delete(id);
    }
    const drawAgent = (a: (typeof combat.agents)[number]): void => {
      const ax = Math.floor(a.x);
      const ay = Math.floor(a.y);
      const elevation = a.layer === "air" ? 2.3 : a.kind === "heavyMech" ? 2.4 : 1.4;
      const head = this.lighting.surfacePalette(
        ax,
        ay,
        elevation,
        INFANTRY_SOBEL_NORMALS.nx[1],
        INFANTRY_SOBEL_NORMALS.ny[1],
        INFANTRY_SOBEL_NORMALS.nz[1],
      );
      const body = this.lighting.surfacePalette(
        ax,
        ay,
        elevation - 0.7,
        INFANTRY_SOBEL_NORMALS.nx[4],
        INFANTRY_SOBEL_NORMALS.ny[4],
        INFANTRY_SOBEL_NORMALS.nz[4],
      );
      // Soft penumbra sun shadow cast toward the SE (+1, +1) on non-Void ground
      const sIdx = world.grid.inBounds(ax + 1, ay + 1) ? world.grid.index(ax + 1, ay + 1) : -1;
      if (sIdx >= 0 && world.material[sIdx] !== CellMaterial.VOID) {
        rawScene.fillStyle = "rgba(8, 10, 16, 0.34)";
        rawScene.fillRect(ax + 1, ay + 1, 1, 1);
      }
      if (a.kind === "lanternBearer") {
        // Warm safe-ground footprint halo around the beacon bearer.
        const haloR = a.coverageRadius ?? pixels(2 + sim.tech.lanternRadiusBonus);
        c.strokeStyle = "rgba(255, 214, 112, 0.36)";
        c.lineWidth = 0.25;
        c.beginPath();
        c.arc(a.x, a.y, haloR, 0, Math.PI * 2);
        c.stroke();
        c.fillStyle = "rgba(255, 200, 92, 0.10)";
        c.fill();
      }
      const motion = this.unitMotion(a, combat.lasers);
      if (a.kind === "wallSerpent") {
        // Neon coils trailing back along its path, dimming toward the tail.
        for (let i = 4; i >= 1; i--) {
          const tx = Math.round(a.x - motion.dirX * i * 1.4);
          const ty = Math.round(a.y - motion.dirY * i * 1.4);
          rawScene.fillStyle = i & 1 ? "#ff6a10" : "#b8400c";
          rawScene.fillRect(tx, ty, 1, 1);
          if (i < 3) {
            rawScene.fillStyle = "#24232a";
            rawScene.fillRect(tx + (motion.dirY > 0 ? 1 : -1) * (i & 1), ty + 1, 1, 1);
          }
        }
      }
      const cooldown = a.kind === "heavyMech" ? 0.45 : a.kind === "rocketeer" ? 0.85 : 0.55;
      forEachUnitPixel(
        a.kind,
        {
          left: motion.left,
          step: motion.step,
          fired: a.cooldown > cooldown - 0.12,
          carrying: a.carryingMatter > 0,
          tick: sim.tick,
          id: a.id,
          reduceEffects: this.reduceEffects,
        },
        (dx, dy, color, light) => {
          if (light === "emit") {
            rawScene.fillStyle = color;
          } else {
            rawScene.fillStyle = dy <= -2 ? head(color) : body(color);
          }
          rawScene.fillRect(ax + dx, ay + dy, 1, 1);
        },
      );
      if (a.layer === "air") {
        // Ground shadow under the hovering trooper.
        const gIdx = world.grid.inBounds(ax, ay) ? world.grid.index(ax, ay) : -1;
        if (gIdx >= 0 && world.material[gIdx] !== CellMaterial.VOID) {
          rawScene.fillStyle = "rgba(0, 0, 0, 0.45)";
          rawScene.fillRect(ax - 1, ay + 1, 3, 1);
        }
      }
    };

    // Draw placed Resistance towers and occluded agents before the building atlas so north-of-building
    // towers/agents are naturally occluded by southern building roofs.
    // Non-occluded agents and unoccluded rooftop turrets draw after the atlas (each agent drawn at most once).
    const rooftopFront = new Set<number>();
    for (let i = 0; i < combat.towers.length; i++) {
      const t = combat.towers[i];
      if (t.roofBuildingId !== undefined && this.buildingHeight !== "flat" &&
        !this.rooftopTowerOccluded(world, t)) {
        rooftopFront.add(t.uid);
      } else {
        drawTower(t);
      }
    }
    const frontAgents: (typeof combat.agents)[number][] = [];
    const agX0 = viewBounds.x0 - 16;
    const agX1 = viewBounds.x1 + 16;
    const agY0 = viewBounds.y0 - 16;
    const agY1 = viewBounds.y1 + 16;
    for (let i = 0; i < combat.agents.length; i++) {
      const a = combat.agents[i];
      if (a.x < agX0 || a.x > agX1 || a.y < agY0 || a.y > agY1) continue;
      if (this.buildingHeight === "flat") {
        drawAgent(a);
        continue;
      }
      const ax = Math.floor(a.x);
      const ay = Math.floor(a.y);
      let occludedBySouthernBuilding = false;
      if (ax >= 0 && ax < w && ay + 1 < h) {
        let lastBId = -1;
        for (let dy = 1; dy <= MAX_ELEVATION_PX && ay + dy < h; dy++) {
          const bId = world.buildingAt[(ay + dy) * w + ax];
          if (bId >= 0 && bId !== lastBId) {
            lastBId = bId;
            const sp = this.spriteCache.getSprite(world, world.buildings[bId], this.buildingHeight, false);
            if (sp.intactCount > 0 && ay >= sp.y && ay < sp.bottomY) {
              occludedBySouthernBuilding = true;
              break;
            }
          }
        }
      }
      if (occludedBySouthernBuilding) {
        drawAgent(a);
      } else {
        frontAgents.push(a);
      }
    }

    // Composite the sorted building structure atlas + bump-mapped 2.5D lighting & dynamic shadows
    if (atlas) {
      rawScene.drawImage(atlas, 0, 0);
    }
    if (lBounds.hasBuilding && this.lighting.buildingCanvas && lBounds.x1 > lBounds.x0 && lBounds.y1 > lBounds.y0) {
      const dw = lBounds.x1 - lBounds.x0;
      const dh = lBounds.y1 - lBounds.y0;
      rawScene.drawImage(this.lighting.buildingCanvas, lBounds.x0, lBounds.y0, dw, dh, lBounds.x0, lBounds.y0, dw, dh);
    }

    const glassBlit = performance.now();
    this.reflections.drawGlass(rawScene);
    T.reflections += performance.now() - glassBlit;
    for (let i = 0; i < combat.towers.length; i++) {
      if (rooftopFront.has(combat.towers[i].uid)) drawTower(combat.towers[i]);
    }

    // Fire is authoritative; flames/smoke are bounded visual witnesses, including elevated farm roofs.
    for (const [idx, fire] of sim.farms.active) {
      const x = world.grid.xOf(idx), y = world.grid.yOf(idx);
      if (world.material[idx] === CellMaterial.VOID) continue;
      const b = world.buildings[world.buildingAt[idx]];
      const rise = b ? elevationOf(b, this.buildingHeight) : 0;
      const fy = y - rise;
      const flicker = this.reduceEffects ? 0 : (Math.floor(sim.elapsedSeconds * 9) + idx) % 3;
      rawScene.fillStyle = "#d55b28"; rawScene.fillRect(x, fy - 1, 1, 2);
      rawScene.fillStyle = "#ffe1a0"; rawScene.fillRect(x, fy - 1 - (flicker === 0 ? 1 : 0), 1, 1);
      if (!this.reduceEffects && idx % 3 === 0) {
        rawScene.fillStyle = "#635b56"; rawScene.fillRect(x + flicker - 1, fy - 3 - Math.floor(fire.age % 2), 1, 1);
      }
    }

    // Persistent street fires: trash cans, debris piles and trash heaps that burn all level until destroyed
    this.paintStreetFires(sim, rawScene, animTime, viewBounds, glow);

    // Draw above-ground falling chunks (`z >= 0`) and fleeing street civilians (`z >= 0`)
    if (!this.reduceEffects) {
      for (let i = 0; i < physics.fallingChunks.length; i++) {
        const ch = physics.fallingChunks[i];
        if (ch.active && ch.z >= 0) {
          this.paintFallingChunk(c, world, ch, false);
        }
      }
      for (let i = 0; i < this.civilians.length; i++) {
        const civ = this.civilians[i];
        if (civ.active && civ.z >= 0) {
          const sx = Math.round(civ.x);
          const sy = Math.round(civ.y - civ.z);
          if (sx >= 0 && sx < w && sy >= 0 && sy < h) {
            rawScene.fillStyle = civ.color;
            rawScene.fillRect(sx, sy, 1, 1);
          }
        }
      }
      for (let i = 0; i < physics.dustPuffs.length; i++) {
        const p = physics.dustPuffs[i];
        if (!p.active) continue;
        const sx = Math.round(p.x);
        const sy = Math.round(p.y - p.z);
        if (sx >= 0 && sx < w && sy >= 0 && sy < h) {
          rawScene.fillStyle = p.color;
          rawScene.fillRect(sx, sy, 1, 1);
        }
      }
    }
    this.paintGlassShards(rawScene, physics.glass.shards, w, h);

    // Re-draw any tower or agent whose footprint bottom is south of an overlapping northern building's
    // footprint bottom so southern units stand in front of northern building facades.
    for (let i = 0; i < combat.towers.length; i++) {
      const t = combat.towers[i];
      if (t.roofBuildingId !== undefined) continue;
      const ty0 = Math.max(0, t.y - tElev);
      const ty1 = Math.min(h - 1, t.y + t.h - 1);
      let needsFront = false;
      for (let py = ty0; py <= ty1 && !needsFront; py++) {
        for (let px = Math.max(0, t.x); px < Math.min(w, t.x + t.w); px++) {
          const bId = world.buildingAt[py * w + px];
          if (bId >= 0 && world.buildings[bId] && world.buildings[bId].y + world.buildings[bId].h <= t.y + t.h) {
            needsFront = true;
            break;
          }
        }
      }
      if (needsFront) drawTower(t);
    }
    for (let i = 0; i < frontAgents.length; i++) {
      drawAgent(frontAgents[i]);
    }

    // Occlusion fade: when a placement preview or selected tower lies north of a tall building
    // whose raised roof overlaps it, punch a whole-pixel checkerboard dither through that building
    // and re-stamp any towers/agents that sit in front of (south of) that building.
    const occluders: { x0: number; y0: number; x1: number; y1: number; footY: number; ownBuilding?: number }[] = [];
    if (preview) {
      if (preview.kind === "tower") {
        const spec = TOWER_SPECS[preview.type];
        const roof = this.previewRoof(world, preview);
        occluders.push({
          ownBuilding: roof.id >= 0 ? roof.id : undefined,
          x0: preview.x - 1,
          y0: preview.y - roof.elev - 1,
          x1: preview.x + spec.w + 1,
          y1: preview.y + spec.h + 1,
          footY: preview.y + spec.h,
        });
      } else if (preview.kind === "strike") {
        const r = Math.min(8, STRIKE_SPECS[preview.strike].radius);
        occluders.push({
          x0: preview.x - r,
          y0: preview.y - r,
          x1: preview.x + r,
          y1: preview.y + r,
          footY: preview.y,
        });
      } else if (preview.kind === "reticle") {
        occluders.push({
          x0: preview.x - 2,
          y0: preview.y - 2,
          x1: preview.x + 2,
          y1: preview.y + 2,
          footY: preview.y + 1,
        });
      } else if (preview.kind === "blueprint") {
        for (let i = 0; i < preview.points.length; i++) {
          const pt = preview.points[i];
          occluders.push({ x0: pt.x - 1, y0: pt.y - 1, x1: pt.x + 2, y1: pt.y + 2, footY: pt.y + 1 });
        }
      }
    }
    if (selectedTowerUid !== null) {
      const st = combat.towers.find((tw) => tw.uid === selectedTowerUid);
      if (st) {
        occluders.push({
          x0: st.x,
          y0: st.y - tElev - towerRoofElevation(world, st, this.buildingHeight),
          x1: st.x + st.w,
          y1: st.y + st.h,
          footY: st.y + st.h,
          ownBuilding: st.roofBuildingId,
        });
      }
    }

    if (occluders.length > 0) {
      for (let i = 0; i < world.buildings.length; i++) {
        const sp = this.spriteCache.getSprite(world, world.buildings[i], this.buildingHeight, false);
        if (sp.intactCount === 0 || sp.maxElev === 0) continue;
        let occluded = false;
        for (let j = 0; j < occluders.length; j++) {
          const occ = occluders[j];
          if (
            occ.ownBuilding !== sp.id &&
            occ.footY <= sp.bottomY - 1 &&
            occ.x1 > sp.x &&
            occ.x0 < sp.x + sp.w &&
            occ.y1 > sp.y &&
            occ.y0 < sp.bottomY
          ) {
            occluded = true;
            break;
          }
        }
        if (occluded) {
          // Punch whole-pixel checkerboard dither holes revealing the terrain/preview behind the roof
          for (let k = 0; k < sp.ops.length; k++) {
            const op = sp.ops[k];
            const wx = sp.x + op.dx;
            const wy = sp.y + op.dy;
            if (((wx + wy) & 1) === 1 && wy < sp.bottomY - sp.maxElev) {
              rawScene.drawImage(this.terrainLayer, wx, wy, 1, 1, wx, wy, 1, 1);
            }
          }
        }
      }
    }

    // Delivery Depot links: a crisp Tron beam runs the street route A to B and back whenever a link appears, then a faint trace lingers
    this.paintDepotLinks(sim, rawScene, nowMs * 0.001);

    lap("towers");

    // 10. Draw cosmic Void organisms with nebula contours
    for (const o of combat.organisms) {
      // Nebula-colored organic contour around organism silhouette
      paintOrganismContour(rawScene, o, animTime, this.reduceEffects);

      if (o.trail) {
        c.fillStyle = "rgba(195, 92, 255, 0.55)";
        for (const pt of o.trail) {
          c.fillRect(pt.x - 0.65, pt.y - 0.65, 1.3, 1.3);
        }
      }
      if (o.kind === "nebulaWorm") {
        c.fillStyle = "#e066ff";
        c.fillRect(o.x - 1.2, o.y - 1.2, 2.4, 2.4);
        c.fillStyle = "#ffffff";
        c.fillRect(o.x - 0.5, o.y - 0.5, 1.0, 1.0);
      } else if (o.kind === "constellationSpider") {
        c.strokeStyle = "#7afcff";
        c.lineWidth = 0.28;
        for (let leg = 0; leg < 6; leg++) {
          const ang = (leg / 6) * Math.PI * 2 + animTime * 2.5;
          c.beginPath();
          c.moveTo(o.x, o.y);
          c.lineTo(o.x + Math.cos(ang) * 2.4, o.y + Math.sin(ang) * 2.4);
          c.stroke();
        }
        c.fillStyle = "#c88aff";
        c.fillRect(o.x - 0.8, o.y - 0.8, 1.6, 1.6);
      } else if (o.kind === "voidBloom") {
        c.fillStyle = "#ff66c4";
        c.fillRect(o.x - 1.3, o.y - 1.3, 2.6, 2.6);
        c.fillStyle = "#6ef3ff";
        c.fillRect(o.x - 0.5, o.y - 0.5, 1.0, 1.0);
      } else if (o.kind === "nebulaQueen") {
        const cx = Math.round(o.x), cy = Math.round(o.y);
        c.fillStyle = "#9d4edd";
        c.fillRect(cx - 2, cy - 2, 4, 4);
        c.fillStyle = "#7afcff";
        c.fillRect(cx - 1, cy - 1, 2, 2);
      } else if (o.kind === "honeycombCrystal") {
        const cx = Math.round(o.x), cy = Math.round(o.y);
        c.fillStyle = "#c77dff";
        c.fillRect(cx - 1, cy - 1, 3, 3);
        c.fillStyle = "#ff9ebb";
        c.fillRect(cx, cy, 1, 1);
      } else if (o.kind === "nexusCrystal") {
        const cx = Math.round(o.x), cy = Math.round(o.y);
        c.strokeStyle = "#48cae4";
        c.lineWidth = 1;
        c.strokeRect(cx - 2, cy - 2, 4, 4);
        c.fillStyle = "#7209b7";
        c.fillRect(cx - 1, cy - 1, 2, 2);
        c.fillStyle = "#90e0ef";
        c.fillRect(cx, cy, 1, 1);
      } else {
        // 1-pixel Void bee
        const cx = Math.round(o.x), cy = Math.round(o.y);
        c.fillStyle = "#e0aaff";
        c.fillRect(cx, cy, 1, 1);
      }
    }

    lap("units");

    // 11. Draw Matter Cannon & Rocket Team parabolic shells with glowing pixel trails
    for (const p of combat.pellets) {
      const arcLift = Math.sin(p.progress * Math.PI) * 3.8;
      const px = p.x + (p.tx - p.x) * p.progress;
      const py = p.y + (p.ty - p.y) * p.progress - arcLift;

      // Parabolic trail ribbon
      for (let step = 1; step <= 5; step++) {
        const tp = Math.max(0, p.progress - step * 0.045);
        const tLift = Math.sin(tp * Math.PI) * 3.8;
        const tx = p.x + (p.tx - p.x) * tp;
        const ty = p.y + (p.ty - p.y) * tp - tLift;
        c.fillStyle = p.wallPayload ? "rgba(72, 229, 255, 0.45)" : "rgba(255, 158, 56, 0.48)";
        const sz = Math.max(0.4, 1.2 - step * 0.16);
        c.fillRect(tx - sz * 0.5, ty - sz * 0.5, sz, sz);
      }

      // Target impact ring preview on ground
      c.strokeStyle = p.wallPayload ? "rgba(72, 229, 255, 0.32)" : "rgba(255, 174, 66, 0.32)";
      c.lineWidth = 0.25;
      c.beginPath();
      c.arc(p.tx, p.ty, p.radius, 0, Math.PI * 2);
      c.stroke();

      // Shell head
      c.fillStyle = p.wallPayload ? "#48e5ff" : "#ff9e38";
      c.fillRect(px - 0.85, py - 0.85, 1.7, 1.7);
      c.fillStyle = "#ffffff";
      c.fillRect(px - 0.4, py - 0.4, 0.8, 0.8);
    }

    // 12. Draw expanding impact & strike shockwaves
    for (const s of physics.shockwaves) {
      const t = s.life / Math.max(0.01, s.maxLife);
      const r = Math.max(0.5, s.maxRadius * t);
      c.strokeStyle = s.color;
      c.lineWidth = Math.max(0.25, (1 - t) * 0.9);
      c.beginPath();
      c.arc(s.x, s.y, r, 0, Math.PI * 2);
      c.stroke();

      if (r > 1.2) {
        c.strokeStyle = s.secondaryColor;
        c.lineWidth = Math.max(0.2, (1 - t) * 0.5);
        c.beginPath();
        c.arc(s.x, s.y, r * 0.72, 0, Math.PI * 2);
        c.stroke();
      }
      // Hearthseed ("landfall") seed-drop -> rising earth -> sprouting sequence
      if (s.color === "#58c443") {
        if (t < 0.35 && !this.reduceEffects) {
          const dropY = s.y - (1 - t / 0.35) * 6;
          c.fillStyle = "#f2c14e";
          c.fillRect(s.x - 0.4, dropY - 0.4, 0.8, 0.8);
        } else if (t < 0.7) {
          c.strokeStyle = "#b8844c";
          c.lineWidth = 0.45;
          c.beginPath();
          c.arc(s.x, s.y, Math.max(0.6, s.maxRadius * (t - 0.2)), 0, Math.PI * 2);
          c.stroke();
        } else {
          c.fillStyle = "#76e05b";
          c.fillRect(s.x - 1.0, s.y - 1.0, 0.7, 0.7);
          c.fillRect(s.x + 0.4, s.y - 0.6, 0.7, 0.7);
          c.fillRect(s.x - 0.2, s.y + 0.5, 0.7, 0.7);
        }
      }
    }

    // 13. Unit shots: crackling arc bolts, plasma beams, rocket streaks and neon stitches, with muzzle and impact flashes.
    this.paintShots(rawScene, combat.lasers, sim.tick);

    lap("shots");

    // 14. Short-lived torn-off chunks (~0.4-0.6 s, capped at 150 desktop / 60 mobile) before they melt into the Void fluid grid:
    let lastRawFill = "";
    const viewLeft = -this.cam.x / scale;
    const viewRight = (this.canvas.width - this.cam.x) / scale;
    const viewTop = -this.cam.y / scale;
    const viewBottom = (this.canvas.height - this.cam.y) / scale;
    for (let i = 0; i < physics.debris.length; i++) {
      const d = physics.debris[i];
      if (d.mergedGrains) continue;
      const padding = (d.intact ? d.size * 0.5 : 0) + 2;
      if (Math.max(d.x, d.px) + padding < viewLeft || Math.min(d.x, d.px) - padding > viewRight ||
          Math.max(d.y, d.py) + padding < viewTop || Math.min(d.y, d.py) - padding > viewBottom) continue;
      if (isInsideInnerCircle(d.x, d.y)) continue;

      const distToPortal = dist(d.portalX - d.x, d.portalY - d.y);
      const coreR = d.coreRadius ?? 5;
      if (coreR > 0 && distToPortal <= coreR) continue;

      const heat = fragmentHeat(d, distToPortal, coreR);
      const heatStep = Math.round(heat * DEBRIS_HEAT_STEPS);
      const bodyColor = this.debrisColor(d.color, heatStep);
      const zOff = d.z ?? 0;
      const screenY = d.y - zOff;

      if (d.intact) {
        const bw = Math.max(2, Math.round(d.size));
        const bh = Math.max(2, Math.round(d.size));
        const bx = Math.round(d.x - bw * 0.5);
        const by = Math.round(screenY - bh * 0.5);
        // Drop shadow below the lifted/falling chunk so it visibly separates from the rim and drops into the crater
        const shadowDrop = Math.max(1, Math.min(3, Math.round(1.2 + Math.abs(zOff))));
        rawScene.fillStyle = "rgba(5, 3, 12, 0.62)";
        rawScene.fillRect(bx + 1, by + shadowDrop, bw, bh);
        rawScene.fillStyle = bodyColor;
        rawScene.fillRect(bx, by, bw, bh);
        if (d.accentColor) {
          rawScene.fillStyle = this.debrisColor(d.accentColor, heatStep);
          rawScene.fillRect(bx, by, 1, 1);
          if (bw >= 3) rawScene.fillRect(bx + bw - 1, by, 1, 1);
        }
        // Crisp 1-px dark underside edge giving the torn-up chunk 3D thickness before it melts
        rawScene.fillStyle = "rgba(0, 0, 0, 0.52)";
        rawScene.fillRect(bx, by + bh - 1, bw, 1);
        lastRawFill = "";
      } else {
        const x1 = Math.floor(d.x);
        const y1 = Math.floor(screenY);
        if (zOff !== 0) {
          rawScene.fillStyle = "rgba(5, 3, 12, 0.55)";
          rawScene.fillRect(x1, y1 + 1, 1, 1);
          lastRawFill = "";
        }
        if (lastRawFill !== bodyColor) {
          rawScene.fillStyle = bodyColor;
          lastRawFill = bodyColor;
        }
        rawScene.fillRect(x1, y1, 1, 1);
      }
    }

    lap("debris");

    // 14b. Rain particles: thin, slanted whole-pixel streaks (a few per 16x16 tile) with tiny splash pixels on impact,
    //      lit by nearby point lights and emissive neon halos so they glint near neon.
    if (this.weather === "rain") {
      this.paintRainPass(rawScene, world, viewBounds, animTime);
    }

    // 15. Draw interactive drag preview (tower footprint, strike radius, reticle, or wall blueprint)
    if (preview) {
      if (preview.kind === "tower") {
        const spec = TOWER_SPECS[preview.type];
        // A rooftop footprint is outlined on the raised roof it will stand on.
        const roof = this.previewRoof(world, preview);
        const py0 = preview.y - roof.elev;
        c.fillStyle = preview.valid ? "rgba(255, 174, 56, 0.48)" : "rgba(255, 68, 68, 0.48)";
        c.fillRect(preview.x, py0, spec.w, spec.h);
        // Ghost of the tower sprite so the player sees what will stand there.
        rawScene.globalAlpha = preview.valid ? 0.72 : 0.4;
        forEachTowerSpritePixel(
          preview.type, spec.color, spec.w, spec.h, tElev,
          { tick: sim.tick, uid: 0, fired: false, fill: 0, venting: false, reduceEffects: true },
          (dx, dy, color) => {
            rawScene.fillStyle = color;
            rawScene.fillRect(preview.x + dx, py0 - tElev + dy, 1, 1);
          },
        );
        rawScene.globalAlpha = 1;
        c.strokeStyle = preview.valid ? "#ffbe3b" : "#ff4444";
        c.lineWidth = 0.35;
        c.strokeRect(preview.x, py0, spec.w, spec.h);
        c.beginPath();
        c.arc(
          preview.x + spec.w * 0.5,
          preview.y + spec.h * 0.5,
          towerRange({ type: preview.type, roofBuildingId: roof.id >= 0 ? roof.id : undefined }),
          0,
          Math.PI * 2,
        );
        c.stroke();
        if (preview.type === "boundaryPrism") {
          const px = preview.x + spec.w * 0.5;
          const py = preview.y + spec.h * 0.5;
          const len = spec.range + (sim.tech.prismLengthBonus ?? 0);
          c.strokeStyle = "#8bf6ff";
          c.lineWidth = 0.45;
          c.beginPath();
          c.moveTo(px - len * 0.5, py);
          c.lineTo(px + len * 0.5, py);
          c.stroke();
        }
      } else if (preview.kind === "strike") {
        const spec = STRIKE_SPECS[preview.strike];
        const previewRadius =
          preview.strike === "landfall"
            ? pixels(4 + sim.tech.hearthseedRank)
            : preview.strike === "quarantineBell"
              ? spec.radius + pixels(sim.tech.quarantineRadiusBonus)
              : spec.radius;
        c.fillStyle = preview.valid ? "rgba(72, 229, 255, 0.26)" : "rgba(255, 68, 68, 0.28)";
        c.strokeStyle = preview.valid ? "#48e5ff" : "#ff4444";
        c.lineWidth = 0.45;
        c.beginPath();
        c.arc(preview.x, preview.y, previewRadius, 0, Math.PI * 2);
        c.fill();
        c.stroke();
      } else if (preview.kind === "reticle") {
        c.strokeStyle = "#ff9933";
        c.lineWidth = 0.38;
        c.strokeRect(preview.x - 1.5, preview.y - 1.5, 3, 3);
      } else if (preview.kind === "blueprint" && preview.points.length > 0) {
        c.strokeStyle = "#ffbe3b";
        c.lineWidth = 0.55;
        c.beginPath();
        c.moveTo(preview.points[0].x, preview.points[0].y);
        for (let i = 1; i < preview.points.length; i++) {
          c.lineTo(preview.points[i].x, preview.points[i].y);
        }
        c.stroke();
      }
    }

    // Slight 1 device-pixel camera shake, only when the player is zoomed in close and a
    // significant share of an on-screen building collapses at once (disabled under reduceEffects).
    if (physics.lastLargeCollapseTick > this.lastSeenCollapseTick) {
      this.lastSeenCollapseTick = physics.lastLargeCollapseTick;
      if (
        !this.reduceEffects &&
        this.cam.s >= VoidRenderer.SHAKE_MIN_ZOOM &&
        nowMs >= this.shakeCooldownUntil &&
        this.isWorldPointOnScreen(physics.lastLargeCollapseX, physics.lastLargeCollapseY)
      ) {
        this.shakeMs = 90;
        this.shakeCooldownUntil = nowMs + 900;
      }
    }
    let shakeX = 0;
    let shakeY = 0;
    if (this.shakeMs > 0) {
      this.shakeMs = Math.max(0, this.shakeMs - dt * 1000);
      if (!this.reduceEffects && this.shakeMs > 0) {
        // One axis at a time, 45 ms per step: a soft rumble rather than a diagonal jitter.
        const phase = Math.floor(nowMs / 45) & 3;
        if (phase === 0) shakeX = 1;
        else if (phase === 1) shakeY = 1;
        else if (phase === 2) shakeX = -1;
        else shakeY = -1;
      }
    }

    // Magnify the same world-pixel raster; camera zoom reveals no sub-cell detail.
    const output = this.ctx;
    const drawX = this.cam.x + shakeX;
    const drawY = this.cam.y + shakeY;
    const coversCanvas =
      drawX <= 0 &&
      drawY <= 0 &&
      drawX + world.grid.w * scale >= this.canvas.width &&
      drawY + world.grid.h * scale >= this.canvas.height;
    if (!coversCanvas) {
      output.setTransform(1, 0, 0, 1, 0, 0);
      output.drawImage(this.backdropFor(this.canvas.width, this.canvas.height, world.seed), 0, 0);
    }
    output.imageSmoothingEnabled = false;
    output.setTransform(scale, 0, 0, scale, drawX, drawY);
    output.drawImage(this.sceneLayer, 0, 0);
    output.setTransform(1, 0, 0, 1, 0, 0);

    lap("composite");

    // Pooled whole-pixel placement pulses, income popups & outcome flash
    if (!this.reduceEffects) {
      const dtMs = dt * 1000;
      for (let i = this.placementPulses.length - 1; i >= 0; i--) {
        const p = this.placementPulses[i];
        p.ageMs += dtMs;
        if (p.ageMs >= 320) {
          this.placementPulses.splice(i, 1);
          continue;
        }
        const t = p.ageMs / 320;
        const sx = Math.round(this.cam.x + p.x * scale);
        const sy = Math.round(this.cam.y + p.y * scale);
        const rad = Math.round((3 + t * 9) * scale);
        output.save();
        output.globalAlpha = (1 - t) * 0.85;
        output.strokeStyle = "#ffb84d";
        output.lineWidth = Math.max(1, Math.round(scale * 0.5));
        output.beginPath();
        output.arc(sx, sy, rad, 0, Math.PI * 2);
        output.stroke();
        output.fillStyle = "#d8c9a8";
        for (let k = 0; k < 4; k++) {
          const ang = k * Math.PI * 0.5 + 0.4;
          const dx = Math.round(sx + Math.cos(ang) * rad * 0.85);
          const dy = Math.round(sy + Math.sin(ang) * rad * 0.85);
          output.fillRect(dx, dy, Math.max(2, Math.round(scale)), Math.max(2, Math.round(scale)));
        }
        output.restore();
      }

      for (let i = this.incomePopups.length - 1; i >= 0; i--) {
        const pop = this.incomePopups[i];
        pop.ageMs += dtMs;
        if (pop.ageMs >= 900) {
          this.incomePopups.splice(i, 1);
          continue;
        }
        const t = pop.ageMs / 900;
        const sx = Math.round(this.cam.x + pop.x * scale);
        const sy = Math.round(this.cam.y + pop.y * scale - t * 20);
        output.save();
        output.globalAlpha = 1 - t;
        output.font = "bold 11px monospace";
        output.textAlign = "center";
        output.fillStyle = "#000000";
        output.fillText(pop.text, sx + 1, sy + 1);
        output.fillStyle = "#ffb833";
        output.fillText(pop.text, sx, sy);
        output.restore();
      }

      if (this.outcomeFlashMs > 0) {
        this.outcomeFlashMs = Math.max(0, this.outcomeFlashMs - dtMs);
        output.save();
        output.globalAlpha = (this.outcomeFlashMs / 280) * 0.32;
        output.fillStyle = this.outcomeFlashWon ? "#48e5ff" : "#ff334b";
        output.fillRect(0, 0, this.canvas.width, this.canvas.height);
        output.restore();
      }
    }

    // 16. Touch/drag magnifying glass (`Loupe`)
    if (showMagnifier && pointerForLoupe) {
      const pt = { x: pointerForLoupe.clientX, y: pointerForLoupe.clientY };
      this.loupe.show(pt, pt);
      this.loupe.draw(this.canvas);
    } else {
      this.loupe.hide();
    }
  }
}
