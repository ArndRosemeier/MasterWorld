/**
 * The land, pinned (World ledger row 11: the natural land moves to a shared package, and MasterWorld's land must come
 * out unchanged). Heights, biomes and open water at fixed points, as the land was before the move, in
 * test/golden/land.json:
 * - wide: every 2 km over 90 km of the start's drainage tile, rivers and lakes but no brooks (sea, coast, ranges,
 *   mesas, volcanoes, islands, rivers, lakes);
 * - near: every 25 m over a kilometre at the start, at a stretch of coast and in high ground, brooks too (landforms,
 *   detail, ponds, brooks, the beach, cliffs);
 * - settled: every 30 m over the start town and round it, on the frontier's land (towns calm their ground, roads level
 *   theirs, the holds and ruins).
 *
 * `LAND_GOLDEN=write node --import tsx --test test/landGolden.test.ts` writes the file anew, only when the land is
 * meant to change (say why in the PR).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseSeed } from '@futuremagic/core';
import { classic } from '../src/setting/classic/index';
import { Terrain } from '../src/world/terrain';
import { SMALL } from './small';
import { frontierLand } from './frontierLand';

const FILE = new URL('./golden/land.json', import.meta.url);
const WRITE = process.env.LAND_GOLDEN === 'write';
/** Metres (heights, water depths): far below anything drawn, far above float rounding. */
const EPS = 1e-6;

interface Points {
  /** x0, z0, step (m), columns, rows. */
  readonly grid: readonly [number, number, number, number, number];
  readonly height: number[];
  readonly biome?: number[];
  readonly water?: number[];
}
type Golden = Record<string, Points>;

const golden: Golden = WRITE ? {} : JSON.parse(readFileSync(FILE, 'utf8'));
const seed = parseSeed('masterworld');
const round = (v: number): number => Math.round(v * 1e6) / 1e6;

function sample(t: Terrain, grid: Points['grid'], what: { biome?: boolean; water?: boolean }): Points {
  const [x0, z0, step, nx, nz] = grid;
  const out = { grid, height: [] as number[], ...(what.biome ? { biome: [] as number[] } : {}), ...(what.water ? { water: [] as number[] } : {}) };
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const x = x0 + i * step, z = z0 + j * step, h = t.height(x, z);
      out.height.push(round(h));
      out.biome?.push(t.biomeAt(x, z));
      out.water?.push(round(t.waterDepth(x, z, h)));
    }
  }
  return out;
}

/** Checks (or, writing, records) the points named `name`, sampled on `grid`. */
function pin(name: string, t: Terrain, grid: Points['grid'], what: { biome?: boolean; water?: boolean } = {}): void {
  const got = sample(t, grid, what);
  if (WRITE) { golden[name] = got; return; }
  const want = golden[name];
  assert.ok(want, `${name}: not in test/golden/land.json (write it with LAND_GOLDEN=write)`);
  assert.deepEqual(want.grid, grid, `${name}: the golden was sampled on another grid`);
  const [x0, z0, step, nx] = grid;
  const at = (k: number): string => `(${x0 + (k % nx) * step}, ${z0 + Math.floor(k / nx) * step})`;
  for (const key of ['height', 'water'] as const) {
    const a = got[key], b = want[key];
    if (!a || !b) continue;
    for (let k = 0; k < b.length; k++) assert.ok(Math.abs(a[k]! - b[k]!) <= EPS, `${name}: ${key} at ${at(k)} is ${a[k]}, was ${b[k]}`);
  }
  if (got.biome && want.biome) for (let k = 0; k < want.biome.length; k++) assert.equal(got.biome[k], want.biome[k], `${name}: biome at ${at(k)}`);
}

test('the land, pinned: its big shapes over 90 km (sea, coast, ranges, kinds, rivers, lakes)', () => {
  const t = new Terrain(seed, classic, SMALL, null);
  pin('wide', t, [-92_000, 4_000, 2_000, 45, 45], { biome: true, water: true });
});

/** The land with brooks, shared by the tests up close. */
let withBrooks: Terrain | null = null;
const near = (): Terrain => (withBrooks ??= new Terrain(seed, classic, SMALL));

test('the land, pinned: up close at the start and on a coast (landforms, detail, brooks, the beach)', () => {
  pin('near: start', near(), [-32_000, 32_000, 25, 40, 40], { water: true });
  pin('near: coast', near(), [-38_500, 7_500, 25, 40, 40], { water: true });
});

test('the land, pinned: up close in the mountains and by a river', () => {
  pin('near: mountains', near(), [-54_500, 19_500, 25, 40, 40], { water: true });
  pin('near: river', near(), [-72_500, 27_500, 25, 40, 40], { water: true });
});

test('the land, pinned: settled (the start town, its roads and what stands round it)', () => {
  const land = frontierLand(), home = land.home;
  pin('settled: start town', land.terrain, [Math.round(home.x) - 600, Math.round(home.z) - 600, 30, 41, 41]);
});

test.after(() => {
  if (WRITE) writeFileSync(FILE, JSON.stringify(golden) + '\n');
});
