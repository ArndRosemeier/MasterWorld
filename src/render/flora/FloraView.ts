/**
 * Trees and shrubs around the camera (@futuremagic/vegetation's `FloraDraws`, drawn instanced). Placements come
 * from the world worker (world/flora.ts) in square cells (@futuremagic/instances `CameraCells`): near cells hold
 * every plant, far cells a thinned set of bigger stand-ins. Up close a tree is its full model (wood and leaf cards);
 * further out its far canopy hull; past the near cells only the far cells' hulls remain. The levels, and on WebGPU
 * the culling to the view (and to shadows falling into it), are the packages'.
 */
import { Vector3, type Camera, type DirectionalLight } from 'three/webgpu';
import { type TreeSpecies } from '@futuremagic/vegetation';
import { FloraDraws } from '@futuremagic/vegetation/flora';
import { CameraCells, type PlacedCell } from '@futuremagic/instances';
import { ORIGIN } from '../origin';
import type { Stage } from '@futuremagic/stage';
import { FLORA_KINDS, FLORA_STRIDE, NEAR_SPACING } from '../../world/flora';
import { until, type WorldJobs } from '../../workers/pool';
import { WOODS } from '../materials';

/** Near cells: side (m) and how many around the camera's cell either way. */
const NEAR_CELL = 64, NEAR_REACH = 6;
/** Far cells: side (m) and reach; their candidate spacing. */
const FAR_CELL = 512, FAR_REACH = 2, FAR_SPACING = 16;
/** Full models within this distance (m), hulls beyond. Shrubs end here too. */
const FULL = 60;
/** Hulls end here (m); the ground's canopy (materials.ts WOODS) rises over the last HULL_THIN m before. Within what the far cells always cover. */
const HULL_END = FAR_REACH * FAR_CELL - 24;
/** Over this last stretch (m) the hulls thin out at random as the canopy rises, so the woods have no edge where they hand over. */
const HULL_THIN = 300;
/** How far a tree's shadow reaches (m): trees just out of view whose shadows fall into it stay drawn. */
const SHADOW_REACH = 80;

export class FloraView {
  /** Near cells hold every plant, far cells a thinned set of bigger stand-ins. */
  private readonly near: CameraCells;
  private readonly far: CameraCells;
  /** Every plant as an instance; levels (full model, hull) and, on WebGPU, view culling done there. */
  readonly flora: FloraDraws;
  private center = { i: NaN, j: NaN };
  private dirty = true;
  /** Cells being placed anew after the land changed: every plant is rebuilt once when the last is back, not once per cell. */
  private anew = 0;
  private readonly sunDir = new Vector3(0, -1, 0);

  /** `leafDepth`: leaves with a depth pre-pass (each leaf pixel lit once); `shadows`: trees cast shadows. */
  constructor(private readonly stage: Stage, jobs: WorldJobs, private readonly sun?: DirectionalLight, opts: { leafDepth?: boolean; shadows?: boolean } = {}) {
    // A road laid through cells has them placed anew; every plant is rebuilt once the last is back.
    const hooks = {
      placed: (c: PlacedCell) => { if (c.anew) { c.anew = false; this.anew--; } this.dirty = true; },
      touched: (c: PlacedCell) => { if (!c.anew) { c.anew = true; this.anew++; } },
    };
    this.near = new CameraCells(NEAR_CELL, NEAR_REACH, (x0, z0, side) => jobs.flora(x0, z0, side, NEAR_SPACING), hooks);
    this.far = new CameraCells(FAR_CELL, FAR_REACH, (x0, z0, side) => jobs.flora(x0, z0, side, FAR_SPACING), hooks);
    WOODS.band.value.set(HULL_END - HULL_THIN, HULL_END);
    // Drawn relative to the floating origin (wind and tints read the world position through it).
    this.flora = new FloraDraws(stage.renderer, FLORA_KINDS.map((k) => ({ species: k.species as TreeSpecies | 'shrub', variant: k.variant })), {
      full: FULL, hullEnd: HULL_END, thin: HULL_THIN, shadows: opts.shadows ?? true, leafDepth: opts.leafDepth ?? true,
      sun: this.sunDir, shadowReach: SHADOW_REACH, origin: ORIGIN.at,
    });
    ORIGIN.pin(this.flora.group);
  }

  get group() { return this.flora.group; }

  /** Placements for the start, before the first frame. */
  async placeStart(cam: Vector3): Promise<void> {
    this.follow(cam);
    await until(() => this.near.allHere && this.far.allHere);
    this.rebuild();
  }

  /** Cells around the camera: asks for the missing ones. */
  private follow(cam: Vector3): void {
    const [ci, cj] = this.near.cellOf(cam.x, cam.z);
    if (ci !== this.center.i || cj !== this.center.j) {
      this.center = { i: ci, j: cj };
      this.dirty = true;
    }
    this.near.askAround(cam.x, cam.z);
    this.far.askAround(cam.x, cam.z);
  }

  /** The plants of every cell `touches` names are placed anew (a road was laid through them). */
  refresh(touches: (x0: number, z0: number, x1: number, z1: number) => boolean): void {
    this.near.placeAnew(touches);
    this.far.placeAnew(touches);
  }

  update(dt: number, camera: Camera): void {
    this.follow(camera.position);
    if (this.dirty && !this.anew) this.rebuild();
    if (this.sun) this.sunDir.subVectors(this.sun.target.position, this.sun.position).normalize();
    this.flora.update(dt, camera);
  }

  /** Every plant anew, around the camera's current cell (the draws pick each one's level). */
  private rebuild(): void {
    this.dirty = false;
    const cx = (this.center.i + 0.5) * NEAR_CELL, cz = (this.center.j + 0.5) * NEAR_CELL;
    const nearHalf = (NEAR_REACH + 0.5) * NEAR_CELL, f = this.flora;
    const add = (d: Float32Array, keep: (x: number, z: number, kind: number) => boolean) => {
      for (let r = 0; r < d.length; r += FLORA_STRIDE) {
        const x = d[r], z = d[r + 2], kind = d[r + 5];
        if (keep(x, z, kind)) f.add(x, d[r + 1], z, d[r + 3], d[r + 4], kind);
      }
    };
    f.begin();
    for (const c of this.near.cells.values()) {
      if (!c.data) continue;
      if (Math.max(Math.abs(c.i - this.center.i), Math.abs(c.j - this.center.j)) > NEAR_REACH) continue;
      add(c.data, () => true);
    }
    // The near cells cover their square; far stand-ins (trees, drawn as hulls) only outside it.
    for (const c of this.far.cells.values()) {
      if (c.data) add(c.data, (x, z, kind) => f.hasHull[kind] && Math.max(Math.abs(x - cx), Math.abs(z - cz)) >= nearHalf);
    }
    f.end();
  }

  /** Put the plants into the scene once their shaders are built (every part, also of kinds not around yet). */
  async plant(): Promise<void> {
    await this.flora.prepare((g) => this.stage.prepare(g));
    await this.stage.add(this.group);
  }
}
