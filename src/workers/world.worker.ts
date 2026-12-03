/// <reference lib="webworker" />
/**
 * Jobs over the land around the camera: water and grass masks, and where plants grow. One worker, so the hydrology
 * tiles both need are computed once.
 */
import type { Terrain } from '../world/terrain';
import { openWorld } from '../vgm/builder';
import { waterMask, type MaskJob } from '../world/water';
import { floraPlacement, type FloraJob } from '../world/flora';
import { grassMask } from '../world/grass';
import { rockPlacement } from '../world/rocks';
import { settingById } from '../setting/index';
import { roadMask } from '../world/roads';
import type { Decision, RegionDecision, RoadDecision, RoadWay } from '../world/decisions';
import { linkRoad, type Place } from '../vgm/roads';
import { serve } from './serve';
import { packTile } from '@futuremagic/land';
import { nextRegion, type FrontierAsk } from '../vgm/frontier';
import { layOutZone, type ZoneAsk } from '../vgm/zones';

export type WorldJob = ({ kind: 'mask' } & MaskJob) | ({ kind: 'grass' } & MaskJob) | ({ kind: 'roads' } & MaskJob) | ({ kind: 'flora' } & FloraJob) | { kind: 'rocks'; seed: number; setting: string; x0: number; z0: number; size: number } | { kind: 'decisions'; seed: number; setting: string; decisions: readonly Decision[] }
  | { kind: 'link'; seed: number; setting: string; roads: readonly RoadDecision[]; place: Place; way: RoadWay; at?: number }
  | { kind: 'brooks'; seed: number; setting: string; tx: number; tz: number }
  | { kind: 'frontier'; seed: number; setting: string; ask: FrontierAsk }
  | { kind: 'zone'; seed: number; setting: string; ask: ZoneAsk };

/** What a job answers: a mask or plant placements; a road routed (or none); a brook tile's brooks; nothing for decisions. */
export type WorldResult = Float32Array | Float64Array | RoadDecision | RegionDecision | Decision[] | null;

let terrain: Terrain | null = null;

serve<WorldJob, WorldResult>((job) => {
  if (!terrain || terrain.seed !== job.seed || terrain.setting.id !== job.setting) terrain = openWorld(job.seed, settingById(job.setting)).terrain;
  if (job.kind === 'decisions') { terrain.settleMore(job.decisions); return { result: null, transfer: [] }; }
  // Routing a road takes a few hundred milliseconds: here, off the main thread (floor F2).
  if (job.kind === 'link') return { result: linkRoad(terrain, job.roads, job.place, job.way, job.at), transfer: [] };
  // The next region the frontier opens (up to a tenth of a second of looking for a place's spot): here, for the main thread (floor F2).
  if (job.kind === 'frontier') return { result: nextRegion({ ...job.ask, seed: job.seed, terrain, regions: terrain.setting.regions! }), transfer: [] };
  // A zone laid out whole (D69, Z3: its regions and 25 to 40 camps, a few tenths of a second): here, for the main thread (floor F2).
  if (job.kind === 'zone') return { result: layOutZone({ ...job.ask, seed: job.seed, terrain, setting: terrain.setting }, job.ask.key), transfer: [] };
  // Tracing a brook tile takes 0.2-0.3 s: here, for the main thread (D50, floor F2).
  if (job.kind === 'brooks') {
    const b = terrain.hydro.brooks!, side = b.core * b.cell;
    const packed = packTile(terrain.hydro.brookTileAt((job.tx + 0.5) * side, (job.tz + 0.5) * side)!);
    return { result: packed, transfer: [packed.buffer] };
  }
  const out = job.kind === 'mask' ? waterMask(terrain, job) : job.kind === 'grass' ? grassMask(terrain, job) : job.kind === 'roads' ? roadMask(terrain.roads, job) : job.kind === 'rocks' ? rockPlacement(terrain, job.x0, job.z0, job.size) : floraPlacement(terrain, job);
  return { result: out, transfer: [out.buffer] };
});
