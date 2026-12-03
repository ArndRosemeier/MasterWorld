/**
 * The terrain surface: the natural land (@futuremagic/land: the skeleton's elevation, the water, landforms, volcanoes
 * and local detail; the height field layer of 5.6) with what the decision log builds on it (towns, roads, holds, the
 * camps' ruins, rock volumes, clearings). Pure, deterministic, evaluated in workers for meshes and on the main thread
 * for walking.
 */
import { lerp, smin, smoothstep } from '@futuremagic/core';
import { BROOKS, HYDRO, Land, inChannel, nearVent, scorched, shapeByWater, type HydroOptions, type WaterHere } from '@futuremagic/land';
import { campDefOf, type SettingModule, type WorldShape } from '../setting/contract';
import { ArchField, BLEND } from './volumes';
import { settlementOf, type CampDecision, type Decision, type DecisionLog, type HoldDecision, type RoadDecision, type TownDecision } from './decisions';
import { holdBare, holdGround } from './hold';
import { RETREAT_CLEARING, clearingOf, type Clearing } from './dungeon/site';
import { SIGHT_CLEARING, campPiece } from './sites';
import { RUIN_OPEN, campRuin, onRuins, ruinReach, type CampRuin } from './campRuin';
import { RoadNet } from './roads';
import { brookCuts } from './bridges';
import type { Field, TownPlan } from '@futuremagic/settlement';
import { Town, TownGround } from './town';

export class Terrain extends Land<WorldShape> {
  /** `hydro`, `brooks`: tile sizes for drainage (tests use small tiles; null: no brooks). */
  constructor(seed: number, readonly setting: SettingModule, hydro: HydroOptions = HYDRO, brooks: HydroOptions | null = BROOKS) {
    super(seed, setting.world, { hydro, brooks });
  }

  /** The towns calm their ground and hold no landforms or volcanoes (a town levels its ground). */
  private freeTowns(): void {
    this.calmAround(this.townSpots.map((s) => ({ x: s.d.x, z: s.d.z, radius: s.d.radius, level: s.level })));
  }

  private fields: ArchField[] = [];
  private townSpots: { d: TownDecision; level: number }[] = [];
  private townList: Town[] | null = null;
  /** Town plans made elsewhere for the towns of the last `settle` (by town id): taken instead of planning them again. */
  private givenPlans: ReadonlyMap<string, TownPlan> | null = null;
  private holdList: HoldDecision[] = [];
  /** The camps in the log (D69, Z2): roads keep out of their reach (Z5). */
  private readonly campMap = new Map<string, CampDecision>();
  /** The camps' great ruins (D69, Z4 in play): they shape the ground they stand on. */
  private readonly ruinMap = new Map<string, CampRuin>();
  private ruinList: CampRuin[] = [];
  private roadNet = new RoadNet();
  private readonly clearingMap = new Map<string, Clearing>();
  /** Counts up whenever the land's heights may change (a road laid, a town founded): caches of them start over (world/drawnGround.ts). */
  version = 0;

  /**
   * Build what the decision log says stands on the land (plan 5.1): rock volumes and towns (the start's,
   * and the hamlets and villages the VGM founded in regions it opened). The land
   * under a town calms down (less small relief, a level market), so call this before anything is built
   * from the heights.
   */
  settle(log: DecisionLog, plans?: ReadonlyMap<string, TownPlan>): void {
    this.givenPlans = plans ?? null;
    this.version++;
    this.fields = [];
    this.townSpots = [];
    this.townList = null;
    this.roadNet = new RoadNet();
    this.holdList = [];
    for (const d of log) {
      if (d.kind === 'town') this.townSpots.push({ d, level: this.erodedLand(d.x, d.z) });
      else if (d.kind === 'hold') this.holdList.push(d);
    }
    this.freeTowns();
    // Volumes read the ground as the towns have shaped it.
    for (const d of log) if (d.kind === 'volume') this.fields.push(new ArchField(this, d.site));
    this.clearingMap.clear();
    this.campMap.clear();
    this.ruinMap.clear();
    this.ruinList = [];
    // Roads, clearings, and the settlements founded in regions (after the towns of the log, in its order).
    this.settleMore(log);
  }

  /**
   * Lay a road decided while the game runs (plan 7): the ground under it is levelled from now on. Whatever
   * was built from the old heights near it (meshes, plants) is for the caller to build again.
   */
  addRoad(d: RoadDecision): void {
    this.version++;
    this.roadNet.insert(d);
  }

  /**
   * Decisions made while the game runs that change the land, in workers as on the main thread (they reach
   * the workers as a `decisions` job): roads, and the clearings round places out on the land (dungeons, the
   * teachers' towers, the places of opened regions and the sights by the way). Others leave
   * the land as it is.
   */
  settleMore(ds: readonly Decision[]): void {
    for (const d of ds) {
      if (d.kind === 'road') this.addRoad(d);
      else if (d.kind === 'dungeon' && d.site) {
        const c = clearingOf(this.setting.dungeons[d.template]?.form.clearing, d.site);
        if (c) this.clearingMap.set(d.id, c);
      } else if (d.kind === 'retreat') {
        // A teacher's tower (C3) stands in the open like a ruined tower's.
        const c = clearingOf(RETREAT_CLEARING, d);
        if (c) this.clearingMap.set(d.id, c);
      } else if (d.kind === 'camp') {
        // A camp (D69): its landmark piece stands in a clearing of its own; roads keep out of its reach.
        this.campMap.set(d.id, d);
        const ruin = this.ruinFor(d);
        if (ruin) this.clearingMap.set(d.id, { x: d.x, z: d.z, r: ruinReach(ruin) + RUIN_OPEN });
        // (Its whole ground is open: the camp reads as a place from its edge, not a few stones in the trees.)
        else if (campPiece(d)) this.clearingMap.set(d.id, { x: d.x, z: d.z, r: d.r + 6 });
      } else if (d.kind === 'sight') {
        // A sight by the way (C9) stands in a glade of its own.
        this.clearingMap.set(d.id, { x: d.x, z: d.z, r: SIGHT_CLEARING });
      } else if (d.kind === 'region' && d.site) {
        // A place the VGM opened as the hero walked: a settlement is a town of its size (its fields clear
        // the wood); another place keeps its footprint and what was cleared round it free of trees.
        const fills = this.setting.regions?.fills ?? [], town = settlementOf(d, fills);
        if (town) { this.addTown(town); continue; }
        const f = fills.find((k) => k.id === d.fill), { x, z, r } = d.site;
        if (f && f.place !== 'none') this.clearingMap.set(d.id, { x, z, r: r + (f.clearing ?? 0) });
      }
    }
  }

  /**
   * A town founded while the game runs (a region's hamlet or village): its ground calms from now on.
   * `plan`: its plan, if a worker planned it (planning takes too long for a frame); else planned when asked.
   * Settling it twice changes nothing.
   */
  addTown(d: TownDecision, plan?: TownPlan): void {
    if (this.townSpots.some((s) => s.d.id === d.id)) return;
    this.version++;
    this.townSpots.push({ d, level: this.erodedLand(d.x, d.z) });
    this.freeTowns();
    if (this.townList) this.townList.push(new Town(d, this, plan));
  }

  /** The town of this id (the start's or a settlement founded since), if it stands on this land. */
  town(id: string): Town | undefined {
    const i = this.townSpots.findIndex((s) => s.d.id === id);
    return i < 0 ? undefined : this.towns[i];
  }

  /** Ground kept free of trees round the places out on the land (by the place's id). */
  /** The camps settled so far (D69). */
  get camps(): Iterable<CampDecision> { return this.campMap.values(); }

  /** A camp's great ruin (D69, Z4), if it stands in one. */
  ruinOf(id: string): CampRuin | null { return this.ruinMap.get(id) ?? null; }

  /** A camp's great ruin planned on the land as it lies (the ground before any ruin), once; null if its landmark is no ruin. */
  private ruinFor(d: CampDecision): CampRuin | null {
    const known = this.ruinMap.get(d.id);
    if (known) return known;
    const defs = this.setting.structures;
    if (d.landmark !== 'great-ruin' || !defs?.kinds.find((k) => k.id === d.landmark)?.play) return null;
    const holder = campDefOf(this.setting.camps, d.camp)?.holder;
    const r = campRuin(d, defs, (x, z) => this.beforeRuins(x, z), holder);
    this.ruinMap.set(d.id, r);
    this.ruinList.push(r);
    return r;
  }

  get clearings(): ReadonlyMap<string, Clearing> {
    return this.clearingMap;
  }

  /** How far (x, z) lies outside the nearest clearing, metres (negative inside; Infinity with none). */
  fromClearing(x: number, z: number): number {
    let best = Infinity;
    for (const c of this.clearingMap.values()) best = Math.min(best, Math.hypot(x - c.x, z - c.z) - c.r);
    return best;
  }

  /** The roads on this land. */
  get roads(): RoadNet {
    return this.roadNet;
  }

  /** The rock volumes standing on this land. */
  get volumes(): readonly ArchField[] {
    return this.fields;
  }

  /** The peoples' holds on this land (plan 11.6): their gates and courts. */
  get holds(): readonly HoldDecision[] {
    return this.holdList;
  }

  /** The towns standing on this land (planned when first asked for). */
  get towns(): readonly Town[] {
    if (!this.townList) this.townList = this.townSpots.map(({ d }) => new Town(d, this, this.givenPlans?.get(d.id)));
    return this.townList;
  }

  /** What a town has made of the ground here (TownGround.None outside every town). */
  townGround(x: number, z: number): TownGround {
    for (let i = 0; i < this.townSpots.length; i++) {
      const town = this.towns[i];
      if (!town.near(x, z, 0)) continue;
      const g = town.groundAt(x, z);
      if (g !== TownGround.None) return g;
    }
    return TownGround.None;
  }

  /** Whether (x, z) is within a town's wall (Town.walled). */
  townWalled(x: number, z: number): boolean {
    for (const town of this.towns) if (town.near(x, z, 0) && town.walled(x, z)) return true;
    return false;
  }

  /** The field at a point (its crop and rows), or null. */
  fieldAt(x: number, z: number): Field | null {
    for (const town of this.towns) if (town.near(x, z, 0)) { const f = town.fieldAt(x, z); if (f) return f; }
    return null;
  }

  /**
   * The solid ground near a volume as a signed distance (positive in air): its rock blended into the
   * height field, as it is meshed. Null away from every volume (the height field alone holds there).
   */
  rockSurface(x: number, y: number, z: number): number | null {
    for (const f of this.volumes) if (f.inBounds(x, y, z)) return smin(y - this.height(x, z), f.at(x, y, z), BLEND);
    return null;
  }

  /** Whether rock of a volume, or a hold's gate and court, stands on the ground here (`h` the ground height): nothing grows there. */
  rockAt(x: number, z: number, h: number): boolean {
    for (const f of this.volumes) if (f.inBounds(x, h + 0.3, z) && f.at(x, h + 0.3, z) < 0.8) return true;
    for (const d of this.holdList) if (holdBare(d, x, z)) return true;
    // Lava, the sulphur crusts round a volcano's vents, its crater and the ground beside its flows: nothing grows there.
    const v = this.volcanoes.holding(x, z);
    if (v && (this.lavaAt(x, z) !== null || nearVent(v, x, z) || scorched(v, x, z))) return true;
    return false;
  }

  /** Ground height above the sea surface, metres: the land's own, as the holds and the camps' great ruins shape it. */
  override height(x: number, z: number): number {
    return onRuins(this.ruinList, x, z, this.beforeRuins(x, z));
  }

  /** The land as the holds shape it, before the camps' ruins stand on it (what a ruin is planned on). */
  private beforeRuins(x: number, z: number): number {
    let h = this.landHeight(x, z);
    for (let i = 0; i < this.holdList.length; i++) h = holdGround(this.holdList[i], x, z, h);
    return h;
  }

  /**
   * A road levels its bed and shoulders; a river still cuts its ford, and a brook its channel through the shoulders
   * and, under the road's bridge, its bed (world/bridges.ts).
   */
  protected override shapeBuilt(x: number, z: number, level: number, r: WaterHere, bk: WaterHere): number {
    if (this.roadNet.empty) return level;
    const land = level;
    level = this.roadNet.level(x, z, level);
    if (inChannel(r)) level = Math.min(level, shapeByWater(r, level));
    // (Eased back to the road over a metre and a half: a step there fell between the ground mesh's vertices.)
    else if (inChannel(bk, 2) && brookCuts(this.roadNet, this.hydro, x, z)) {
      level = Math.min(level, lerp(land, level, smoothstep(bk.half + 0.5, bk.half + 2, bk.dist)));
    }
    return level;
  }
}
