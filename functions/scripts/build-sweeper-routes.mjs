#!/usr/bin/env node
/**
 * Dev-time generator for the District 2 street sweeper route geometry (feature-plan Amendment A2).
 *
 *   node scripts/build-sweeper-routes.mjs            # fetch, check, write the generated seed
 *   node scripts/build-sweeper-routes.mjs --dry-run  # fetch and check only, write nothing
 *
 * For each sweeper it sends hand-picked waypoints placed ON the assigned street (start, optional
 * vias, end) to a public OSRM router (foot profile) once, and keeps the full road geometry (every vertex)
 * from OpenStreetMap data. It records the share of the route distance whose step name matches the
 * expected street name(s), and FAILS (exit 1, nothing written) when any route:
 *   - matches its expected street(s) for less than 80% of its distance,
 *   - has fewer than 10 points or the same start and end,
 *   - leaves the Cebu bbox or the District 2 outline.
 * Fix a failure by moving waypoints, never by loosening the checks.
 *
 * Only public street coordinates are sent (no user data). Requests are sequential with a delay,
 * as the public OSRM servers' usage policies ask. The portal never calls a router at runtime: it only
 * reads Firestore; this script refreshes `scripts/data/district-2-routes.json`, which the emulator
 * seed (`npm run seed:sweepers`) turns into route corridors. Moved here from the portal (v2, D13).
 *
 * Map data © OpenStreetMap contributors, ODbL (https://www.openstreetmap.org/copyright).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Public OSRM instance with a real FOOT profile (FOSSGIS, over OpenStreetMap). Sweepers walk their
 * street, so one-way rules must not apply. The OSRM project demo server (router.project-osrm.org)
 * ignores the profile in the URL and always routes by car, which detours around one-way blocks and
 * divided boulevards; it is kept here as a documented alternative only.
 */
const OSRM_BASES = {
  foot: 'https://routing.openstreetmap.de/routed-foot',
  // For one-way carriageways whose mapped sidewalks pull the foot router off the road centerline:
  // routed in the legal direction, the car profile stays on the centerline.
  car: 'https://routing.openstreetmap.de/routed-car',
};
// The FOSSGIS instances serve one profile each under the fixed OSRM path segment "driving".
const OSRM_PROFILE_PATH = 'driving';
const REQUEST_DELAY_MS = 1200;
const MIN_MATCHED_SHARE = 0.8;
const MIN_POINTS = 10;
/** Every route point must be inside this box (the downtown Cebu City bbox, feature plan AC-28). */
const BBOX = { south: 10.285, north: 10.315, west: 123.885, east: 123.905 };

const OUT_FILE = join(dirname(fileURLToPath(import.meta.url)), 'data', 'district-2-routes.json');

/**
 * Rough District 2 outline (approximate, NOT an official boundary): encloses every route with
 * about 150-300 m of margin. [lat, lng].
 */
const OUTLINE = [
  [10.3125, 123.8915],
  [10.3118, 123.8952],
  [10.3075, 123.8995],
  [10.3048, 123.9012],
  [10.3040, 123.9042],
  [10.2995, 123.9046],
  [10.2972, 123.9035],
  [10.2908, 123.8975],
  [10.2905, 123.8935],
  [10.2950, 123.8855],
  [10.2990, 123.8855],
  [10.3050, 123.8915],
  [10.3090, 123.8905],
];

/**
 * Per sweeper: the expected OSM street name(s) and waypoints on that street, [lat, lng], in the
 * direction of travel (start, vias, end). Hand-picked from the OSM street centerlines. `profile`
 * defaults to foot; `car` is used on one-way carriageways (waypoints in the legal direction).
 */
const ROUTES = [
  // Osmeña Boulevard, from Fuente Osmeña Circle south-east (routes 1 -> 2 -> 14 -> 4).
  { route: 1, streets: ['Osmeña Boulevard'], waypoints: [[10.3089, 123.8934], [10.3061, 123.8945]] },
  { route: 2, streets: ['Osmeña Boulevard'], waypoints: [[10.3061, 123.8945], [10.3037, 123.8954]] },
  { route: 14, streets: ['Osmeña Boulevard'], waypoints: [[10.3037, 123.8954], [10.3012, 123.8962]] },
  { route: 4, streets: ['Osmeña Boulevard'], waypoints: [[10.3012, 123.8962], [10.2988, 123.8971]] },
  // P. del Rosario Street from the Leon Kilat / N. Bacalso junction to Pelaez.
  { route: 3, streets: ['P. del Rosario Street'], profile: 'car', waypoints: [[10.2991, 123.8959], [10.3001, 123.8979]] },
  // Pelaez Street, north (Cebu Normal University) and south (USC Main) halves. They share the
  // ~30 m P. del Rosario intersection so each keeps at least 10 real road vertices.
  { route: 5, streets: ['Pelaez Street'], waypoints: [[10.3026, 123.8970], [10.29985, 123.89807]] },
  { route: 11, streets: ['Pelaez Street'], waypoints: [[10.3001, 123.8980], [10.2968, 123.8990]] },
  // Natalio Bacalso Avenue: CCMC sector, then east to Elizabeth Mall.
  { route: 6, streets: ['Natalio Bacalso Avenue'], waypoints: [[10.2970, 123.8866], [10.2979, 123.8915]] },
  { route: 7, streets: ['Natalio Bacalso Avenue'], profile: 'car', waypoints: [[10.2979, 123.8915], [10.2988, 123.8955]] },
  // Panganiban Street (south corridor).
  { route: 8, streets: ['Panganiban Street'], waypoints: [[10.2979, 123.8916], [10.2933, 123.8954]] },
  // Sanciangko Street: west (GV Tower / ACT; its westernmost stub is not routable), then east to
  // the Colon corner.
  { route: 9, streets: ['Sanciangko Street'], waypoints: [[10.29773, 123.89741], [10.2964, 123.8929]] },
  { route: 10, streets: ['Sanciangko Street'], waypoints: [[10.2977, 123.8974], [10.2992, 123.9016]] },
  // R. R. Landon Street (Junquera sector).
  { route: 12, streets: ['R. R. Landon Street'], waypoints: [[10.3018, 123.8952], [10.3034, 123.9001]] },
  // P. del Rosario Street east of Pelaez (Kamagayan).
  { route: 13, streets: ['P. del Rosario Street'], profile: 'car', waypoints: [[10.3005, 123.8986], [10.3020, 123.9021]] },
  // General Junquera Street (OSM: "Junquera Street") toward P. del Rosario.
  { route: 15, streets: ['Junquera Street'], waypoints: [[10.3032, 123.8982], [10.2989, 123.9000]] },
  // F. Ramos Street to Cogon Ramos.
  { route: 16, streets: ['F. Ramos Street'], waypoints: [[10.3099, 123.8944], [10.3048, 123.8982]] },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const norm = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const round6 = (n) => Math.round(n * 1e6) / 1e6;

function inBbox([lat, lng]) {
  return lat >= BBOX.south && lat <= BBOX.north && lng >= BBOX.west && lng <= BBOX.east;
}

function inPolygon([lat, lng], polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [yi, xi] = polygon[i];
    const [yj, xj] = polygon[j];
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

async function fetchRoute(waypoints, profile) {
  const coords = waypoints.map(([lat, lng]) => `${lng},${lat}`).join(';');
  const url = `${OSRM_BASES[profile]}/route/v1/${OSRM_PROFILE_PATH}/${coords}?overview=full&geometries=geojson&steps=true`;
  const res = await fetch(url, { headers: { 'User-Agent': 'route-seed-builder/1.0', Accept: 'application/json' } });
  if (!res.ok) throw new Error(`OSRM HTTP ${res.status}`);
  const body = await res.json();
  if (body.code !== 'Ok' || !body.routes?.[0]) throw new Error(`OSRM ${body.code}: ${body.message ?? 'no route'}`);
  return body.routes[0];
}

/** Share of the route's distance on steps whose name matches an expected street. */
function matchedShare(osrmRoute, streets) {
  const expected = streets.map(norm);
  let total = 0;
  let matched = 0;
  const seen = new Map();
  for (const leg of osrmRoute.legs) {
    for (const step of leg.steps) {
      total += step.distance;
      const name = norm(step.name ?? '');
      seen.set(step.name || '(unnamed)', (seen.get(step.name || '(unnamed)') ?? 0) + step.distance);
      if (expected.some((e) => name === e || name.includes(e))) matched += step.distance;
    }
  }
  return { share: total > 0 ? matched / total : 0, total, seen };
}

function toPath(osrmRoute) {
  const path = [];
  for (const [lng, lat] of osrmRoute.geometry.coordinates) {
    const p = [round6(lat), round6(lng)];
    const last = path[path.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) path.push(p);
  }
  return path;
}

/**
 * Street Sweepers v2 (D13): writes `scripts/data/district-2-routes.json`. Only the outline and the
 * paths come from this generator; each route's label and street and the landmarks are kept from
 * the existing JSON (they are not routing data). No names other than landmark names.
 */
function render(results) {
  const existing = JSON.parse(readFileSync(OUT_FILE, 'utf8'));
  const routes = results.map((r) => {
    const prior = existing.routes.find((e) => e.number === r.route);
    if (!prior) throw new Error(`No label/street for route ${r.route} in ${OUT_FILE}`);
    return { number: r.route, label: prior.label, street: prior.street, path: r.path };
  });
  return `${JSON.stringify({ outline: OUTLINE, landmarks: existing.landmarks, routes }, null, 1)}\n`;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const results = [];
  const failures = [];
  for (const [i, spec] of [...ROUTES].sort((a, b) => a.route - b.route).entries()) {
    if (i > 0) await sleep(REQUEST_DELAY_MS);
    const profile = spec.profile ?? 'foot';
    const osrm = await fetchRoute(spec.waypoints, profile);
    const path = toPath(osrm);
    const { share, seen } = matchedShare(osrm, spec.streets);
    const problems = [];
    if (share < MIN_MATCHED_SHARE) problems.push(`matchedShare ${share.toFixed(3)} < ${MIN_MATCHED_SHARE}`);
    if (path.length < MIN_POINTS) problems.push(`${path.length} points < ${MIN_POINTS}`);
    const start = path[0];
    const end = path[path.length - 1];
    if (!start || (start[0] === end[0] && start[1] === end[1])) problems.push('start equals end');
    if (!path.every(inBbox)) problems.push('leaves the Cebu bbox');
    if (!path.every((p) => inPolygon(p, OUTLINE))) problems.push('leaves the District 2 outline');
    const names = [...seen].map(([n, d]) => `${n} ${Math.round(d)}m`).join(', ');
    console.log(
      `route ${String(spec.route).padStart(2)}: ${problems.length ? 'FAIL' : 'ok  '} share=${share.toFixed(3)} points=${path.length} ` +
        `distance=${Math.round(osrm.distance)}m  [${names}]${problems.length ? `  -> ${problems.join('; ')}` : ''}`,
    );
    if (problems.length) failures.push(spec.route);
    results.push({
      route: spec.route,
      streets: spec.streets,
      profile,
      matchedShare: Math.round(share * 1000) / 1000,
      distanceMeters: Math.round(osrm.distance),
      path,
    });
  }
  if (failures.length) {
    console.error(`\n${failures.length} route(s) failed: ${failures.join(', ')}. Move their waypoints; nothing was written.`);
    process.exit(1);
  }
  if (dryRun) {
    console.log('\nAll routes pass (dry run, nothing written).');
    return;
  }
  writeFileSync(OUT_FILE, render(results));
  console.log(`\nAll routes pass. Wrote ${OUT_FILE}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
