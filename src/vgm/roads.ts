/**
 * The Builder's roads (plan 7): when a place is founded, a road links it to the network along the cheapest
 * way over the land (@futuremagic/settlement routeRoad: grades, fords, round the houses). The road is a
 * decision with its route and profile in it, so it is routed once and never moves.
 */
import { deriveSeed } from '@futuremagic/core';
import { roadProfile, routeRoad } from '@futuremagic/settlement';
import type { DecisionLog, RoadDecision, RoadWay } from '../world/decisions';
import type { Terrain } from '../world/terrain';
import { emptyWater, inChannel } from '@futuremagic/land';

/** A place a road can lead to: its middle and how far its houses reach, m. */
export interface Place {
  readonly id: string;
  readonly x: number;
  readonly z: number;
  readonly r: number;
}

/** How far beyond a camp's edge a road keeps (m): the widest aggro and a margin (Z5). */
const CAMP_REACH = 30;

/** A point where a new road may join the network, and what it joins (a town or a road). */
interface Join { x: number; z: number; id: string }

/** The ends of every town's roads out (past its fields), and every tenth point of the roads already laid. */
function joins(t: Terrain, log: DecisionLog, not: string): Join[] {
  const out: Join[] = [];
  for (const town of t.towns) {
    if (town.decision.id === not) continue;
    for (const s of town.plan.streets) {
      if (s.kind !== 'road' || s.pts.length < 4) continue;
      const x = s.pts[s.pts.length - 2], z = s.pts[s.pts.length - 1];
      // A road out that ends at a river's ford is no place to join (no way leads into deep water).
      if (t.waterDepth(x, z) > 0.7) continue;
      out.push({ x, z, id: town.decision.id });
    }
  }
  for (const d of log) {
    if (d.kind !== 'road' || d.from === not) continue;
    for (let k = 0; k < d.pts.length; k += 30) out.push({ x: d.pts[k], z: d.pts[k + 2], id: d.id });
  }
  return out;
}

/**
 * A road from `place` to the nearest point of the network (a town's road out, or a road already laid), or
 * null when there is nothing to join or no way over the land. Deterministic per seed, log and place.
 */
export function linkRoad(t: Terrain, log: DecisionLog, place: Place, way: RoadWay = 'track', at?: number): RoadDecision | null {
  const targets = joins(t, log, place.id);
  if (!targets.length) return null;
  const to = targets.reduce((a, b) => (Math.hypot(b.x - place.x, b.z - place.z) < Math.hypot(a.x - place.x, a.z - place.z) ? b : a));
  // From the end of the place's own road out nearest the network (a settlement planned as a town), else
  // from the edge of its houses, towards the network.
  const dx = to.x - place.x, dz = to.z - place.z, L = Math.hypot(dx, dz) || 1;
  let from: [number, number] = [place.x + (dx / L) * Math.min(place.r, L / 2), place.z + (dz / L) * Math.min(place.r, L / 2)];
  for (const s of t.town(place.id)?.plan.streets ?? []) {
    if (s.kind !== 'road' || s.pts.length < 4) continue;
    const e: [number, number] = [s.pts[s.pts.length - 2], s.pts[s.pts.length - 1]];
    if (Math.hypot(e[0] - to.x, e[1] - to.z) < Math.hypot(from[0] - to.x, from[1] - to.z)) from = e;
  }
  const w = emptyWater();
  const id = `road-${log.filter((d) => d.kind === 'road').length + 1}`;
  // Roads are the safe lanes (D69, Z5): a road keeps out of every camp's reach near its way (if it can: else it goes as it must).
  const span = Math.hypot(to.x - from[0], to.z - from[1]) / 2 + 400, mx = (to.x + from[0]) / 2, mz = (to.z + from[1]) / 2;
  const camps = [...t.camps].filter((c) => Math.hypot(c.x - mx, c.z - mz) < span).map((c) => ({ x: c.x, z: c.z, r: c.r + CAMP_REACH }));
  const routed = (avoid: boolean) => routeRoad({
    seed: deriveSeed(t.seed, 'road', id),
    height: t.height.bind(t),
    // The banks of a brook count as wet: a road crosses it once, it does not run along it in its channel.
    water: (x, z) => Math.max(t.waterDepth(x, z), inChannel(t.hydro.query(x, z, w), 8) && w.brook ? 0.05 : 0),
    blocked: (x, z) => t.towns.some((town) => town.solid(x, z, 2)) || (avoid && camps.some((c) => Math.abs(c.x - x) < c.r && Math.abs(c.z - z) < c.r && Math.hypot(c.x - x, c.z - z) < c.r)),
  }, from, [to.x, to.z]);
  const route = (camps.length ? routed(true) : null) ?? routed(false);
  if (!route) return null;
  const ys = roadProfile(route.pts, t.height.bind(t));
  const pts: number[] = [];
  for (let k = 0; k < ys.length; k++) pts.push(round(route.pts[k * 2]), round(ys[k]), round(route.pts[k * 2 + 1]));
  return { kind: 'road', id, way, from: place.id, to: to.id, pts, ...(at === undefined ? {} : { at }) };
}

/** A coordinate kept to the centimetre (what the log holds). */
export const round = (v: number): number => Math.round(v * 100) / 100;
