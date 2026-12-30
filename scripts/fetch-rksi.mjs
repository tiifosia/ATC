import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = path.resolve(__dirname, '../public/data/rksi.json');

// RKSI (Incheon International Airport) reference center
const REF_LAT = 37.4602;
const REF_LON = 126.4407;
const DEG_TO_RAD = Math.PI / 180;
const EARTH_RADIUS_M = 6378137;
const COS_REF_LAT = Math.cos(REF_LAT * DEG_TO_RAD);

// Generous bounding box covering all 4 runways, T1, T2, Concourse, cargo & aprons
const BBOX = {
  south: 37.425,
  west: 126.395,
  north: 37.505,
  east: 126.495,
};

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
];

function round2(v) {
  return Math.round(v * 100) / 100;
}

function latLonToMeters(lat, lon) {
  const x = (lon - REF_LON) * DEG_TO_RAD * EARTH_RADIUS_M * COS_REF_LAT;
  const y = (lat - REF_LAT) * DEG_TO_RAD * EARTH_RADIUS_M;
  return [round2(x), round2(y)];
}

function buildOverpassQuery() {
  const b = `${BBOX.south},${BBOX.west},${BBOX.north},${BBOX.east}`;
  return `
[out:json][timeout:60];
(
  way["aeroway"="runway"](${b});
  way["aeroway"="taxiway"](${b});
  way["aeroway"="taxilane"](${b});
  way["aeroway"="apron"](${b});
  relation["aeroway"="apron"](${b});
  way["aeroway"="terminal"](${b});
  relation["aeroway"="terminal"](${b});
  node["aeroway"="parking_position"](${b});
  way["aeroway"="parking_position"](${b});
  node["aeroway"="gate"](${b});
  way["aeroway"="gate"](${b});
);
out body;
>;
out skel qt;
`.trim();
}

async function fetchOverpass(query) {
  let lastError = null;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        console.log(`[fetch-rksi] Querying ${endpoint} (attempt ${attempt})...`);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 70_000);
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'User-Agent': 'RKSI-ATC-Simulator/0.1 (OSM data fetcher)',
          },
          body: `data=${encodeURIComponent(query)}`,
          signal: controller.signal,
        });
        clearTimeout(timer);

        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
        }
        const data = await res.json();
        if (!Array.isArray(data.elements) || data.elements.length === 0) {
          throw new Error('Empty elements array returned from Overpass');
        }
        console.log(`[fetch-rksi] Received ${data.elements.length} OSM elements from ${endpoint}`);
        return data;
      } catch (err) {
        lastError = err;
        console.warn(`[fetch-rksi] Failed (${endpoint}, attempt ${attempt}): ${err.message}`);
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }
  throw new Error(`All Overpass endpoints failed. Last error: ${lastError?.message}`);
}

/**
 * Stitch an array of open/closed node-id chains into closed polygon rings.
 */
function stitchRings(wayNodeLists) {
  const rings = [];
  const open = [];

  for (const nodes of wayNodeLists) {
    if (!nodes || nodes.length < 2) continue;
    if (nodes[0] === nodes[nodes.length - 1] && nodes.length >= 4) {
      rings.push(nodes);
    } else {
      open.push([...nodes]);
    }
  }

  while (open.length > 0) {
    const chain = open.shift();
    let changed = true;
    while (changed && chain[0] !== chain[chain.length - 1]) {
      changed = false;
      const head = chain[0];
      const tail = chain[chain.length - 1];
      for (let i = 0; i < open.length; i++) {
        const seg = open[i];
        const segHead = seg[0];
        const segTail = seg[seg.length - 1];
        if (tail === segHead) {
          chain.push(...seg.slice(1));
          open.splice(i, 1);
          changed = true;
          break;
        } else if (tail === segTail) {
          chain.push(...seg.slice(0, -1).reverse());
          open.splice(i, 1);
          changed = true;
          break;
        } else if (head === segTail) {
          chain.unshift(...seg.slice(0, -1));
          open.splice(i, 1);
          changed = true;
          break;
        } else if (head === segHead) {
          chain.unshift(...seg.slice(1).reverse());
          open.splice(i, 1);
          changed = true;
          break;
        }
      }
    }
    if (chain.length >= 3) {
      rings.push(chain);
    }
  }

  return rings;
}

function nodesToCoords(nodeIds, nodeMap) {
  const coords = [];
  for (const id of nodeIds) {
    const n = nodeMap.get(id);
    if (n) {
      coords.push(latLonToMeters(n.lat, n.lon));
    }
  }
  return coords;
}

function parseWidthMeters(raw, fallback) {
  if (!raw) return fallback;
  const parsed = parseFloat(String(raw).replace(/[^\d.]/g, ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseRunwayEnds(ref, points) {
  if (!ref || points.length < 2) return null;
  const parts = ref.split(/[/\-–—\s]+/).map((s) => s.trim()).filter(Boolean);
  if (parts.length !== 2) return null;

  const pStart = points[0];
  const pEnd = points[points.length - 1];
  // Vector from start to end in (East+, North+)
  const dx = pEnd[0] - pStart[0];
  const dy = pEnd[1] - pStart[1];
  // Compass bearing from start toward end (0 = North, 90 = East, 180 = South, 270 = West)
  const bearingStartToEnd = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;

  const parseDesignatorHeading = (desig) => {
    const m = desig.match(/^(\d{1,2})/);
    if (!m) return null;
    return (parseInt(m[1], 10) % 36) * 10;
  };

  const h0 = parseDesignatorHeading(parts[0]);
  const h1 = parseDesignatorHeading(parts[1]);
  if (h0 === null || h1 === null) {
    return { startLabel: parts[0], endLabel: parts[1] };
  }

  const angleDiff = (a, b) => {
    const d = Math.abs(a - b) % 360;
    return d > 180 ? 360 - d : d;
  };

  // A runway threshold label (e.g. "15R") sits at the start end of heading 150°
  if (angleDiff(bearingStartToEnd, h0) <= angleDiff(bearingStartToEnd, h1)) {
    return { startLabel: parts[0], endLabel: parts[1] };
  }
  return { startLabel: parts[1], endLabel: parts[0] };
}

function computePolygonCentroid(ring) {
  if (!ring || ring.length === 0) return [0, 0];
  let sx = 0;
  let sy = 0;
  const n = ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]
    ? ring.length - 1
    : ring.length;
  for (let i = 0; i < n; i++) {
    sx += ring[i][0];
    sy += ring[i][1];
  }
  return [round2(sx / n), round2(sy / n)];
}

function computePolylineLength(points) {
  let len = 0;
  for (let i = 1; i < points.length; i++) {
    len += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  }
  return round2(len);
}

function processElements(elements) {
  const nodeMap = new Map();
  const wayMap = new Map();
  const relations = [];

  for (const el of elements) {
    if (el.type === 'node') nodeMap.set(el.id, el);
    else if (el.type === 'way') wayMap.set(el.id, el);
    else if (el.type === 'relation') relations.push(el);
  }

  // Track way IDs consumed as multipolygon members so we don't duplicate them
  const relationMemberWayIds = new Set();
  for (const rel of relations) {
    if (rel.tags?.aeroway === 'terminal' || rel.tags?.aeroway === 'apron') {
      for (const m of rel.members ?? []) {
        if (m.type === 'way') relationMemberWayIds.add(m.ref);
      }
    }
  }

  const runways = [];
  const taxiways = [];
  const aprons = [];
  const terminals = [];
  const parkings = [];

  // Process relations (multipolygon terminals & aprons)
  for (const rel of relations) {
    const aeroway = rel.tags?.aeroway;
    if (aeroway !== 'terminal' && aeroway !== 'apron') continue;

    const outerWays = [];
    const innerWays = [];
    for (const m of rel.members ?? []) {
      if (m.type !== 'way') continue;
      const w = wayMap.get(m.ref);
      if (!w || !w.nodes) continue;
      if (m.role === 'inner') innerWays.push(w.nodes);
      else outerWays.push(w.nodes);
    }

    const outerRings = stitchRings(outerWays)
      .map((nids) => nodesToCoords(nids, nodeMap))
      .filter((r) => r.length >= 3);
    const innerRings = stitchRings(innerWays)
      .map((nids) => nodesToCoords(nids, nodeMap))
      .filter((r) => r.length >= 3);

    if (outerRings.length === 0) continue;

    const entry = {
      id: `rel/${rel.id}`,
      name: rel.tags?.['name:en'] || rel.tags?.name || rel.tags?.ref || undefined,
      nameKo: rel.tags?.['name:ko'] || rel.tags?.name || undefined,
      outer: outerRings,
      inner: innerRings.length > 0 ? innerRings : undefined,
      centroid: computePolygonCentroid(outerRings[0]),
    };

    if (aeroway === 'terminal') terminals.push(entry);
    else aprons.push(entry);
  }

  // Process ways
  for (const w of wayMap.values()) {
    const tags = w.tags;
    if (!tags || !tags.aeroway) continue;
    const aeroway = tags.aeroway;
    const coords = nodesToCoords(w.nodes ?? [], nodeMap);
    if (coords.length < 2) continue;

    const isClosed =
      w.nodes.length >= 4 && w.nodes[0] === w.nodes[w.nodes.length - 1];

    if (aeroway === 'runway') {
      // Skip runway area polygons if any; we want centerlines for runways
      if (tags.area === 'yes' || (isClosed && !tags.ref)) continue;
      const lengthM = computePolylineLength(coords);
      // Filter out tiny non-runway segments if any exist
      if (lengthM < 500) continue;
      const ref = tags.ref || tags.name || '';
      const ends = parseRunwayEnds(ref, coords);
      runways.push({
        id: `way/${w.id}`,
        ref,
        widthM: parseWidthMeters(tags.width, 60),
        lengthM,
        surface: tags.surface || undefined,
        points: coords,
        startLabel: ends?.startLabel,
        endLabel: ends?.endLabel,
      });
    } else if (aeroway === 'taxiway' || aeroway === 'taxilane') {
      if (tags.area === 'yes') continue;
      taxiways.push({
        id: `way/${w.id}`,
        ref: tags.ref || undefined,
        kind: aeroway,
        widthM: parseWidthMeters(tags.width, aeroway === 'taxilane' ? 15 : 23),
        points: coords,
      });
    } else if (aeroway === 'apron') {
      if (relationMemberWayIds.has(w.id)) continue;
      if (coords.length < 3) continue;
      aprons.push({
        id: `way/${w.id}`,
        name: tags['name:en'] || tags.name || tags.ref || undefined,
        outer: [coords],
        centroid: computePolygonCentroid(coords),
      });
    } else if (aeroway === 'terminal') {
      if (relationMemberWayIds.has(w.id)) continue;
      if (coords.length < 3) continue;
      terminals.push({
        id: `way/${w.id}`,
        name: tags['name:en'] || tags.name || tags.ref || undefined,
        nameKo: tags['name:ko'] || tags.name || undefined,
        outer: [coords],
        centroid: computePolygonCentroid(coords),
      });
    } else if (aeroway === 'parking_position' || aeroway === 'gate') {
      // Way-based parking position: use the end point (nose stop position) or midpoint
      const pt = coords[coords.length - 1];
      const prev = coords[coords.length - 2];
      const heading =
        prev && pt
          ? round2(((Math.atan2(pt[0] - prev[0], pt[1] - prev[1]) * 180) / Math.PI + 360) % 360)
          : undefined;
      parkings.push({
        id: `way/${w.id}`,
        ref: tags.ref || tags.name || undefined,
        kind: aeroway,
        x: pt[0],
        y: pt[1],
        heading,
      });
    }
  }

  // Process nodes (parking positions & gates)
  for (const n of nodeMap.values()) {
    const tags = n.tags;
    if (!tags || !tags.aeroway) continue;
    const aeroway = tags.aeroway;
    if (aeroway !== 'parking_position' && aeroway !== 'gate') continue;
    const [x, y] = latLonToMeters(n.lat, n.lon);
    parkings.push({
      id: `node/${n.id}`,
      ref: tags.ref || tags.name || undefined,
      kind: aeroway,
      x,
      y,
    });
  }

  // Compute overall bounds in meters
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const includePt = ([x, y]) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  for (const r of runways) r.points.forEach(includePt);
  for (const t of taxiways) t.points.forEach(includePt);
  for (const a of aprons) a.outer.forEach((ring) => ring.forEach(includePt));
  for (const t of terminals) t.outer.forEach((ring) => ring.forEach(includePt));
  for (const p of parkings) includePt([p.x, p.y]);

  return {
    meta: {
      icao: 'RKSI',
      name: "Incheon International Airport",
      refLat: REF_LAT,
      refLon: REF_LON,
      cosRefLat: COS_REF_LAT,
      bbox: BBOX,
      boundsMeters: {
        minX: round2(minX),
        maxX: round2(maxX),
        minY: round2(minY),
        maxY: round2(maxY),
      },
      fetchedAt: new Date().toISOString(),
      source: 'OpenStreetMap via Overpass API',
      counts: {
        runways: runways.length,
        taxiways: taxiways.length,
        aprons: aprons.length,
        terminals: terminals.length,
        parkings: parkings.length,
      },
    },
    runways,
    taxiways,
    aprons,
    terminals,
    parkings,
  };
}

async function main() {
  const query = buildOverpassQuery();
  const raw = await fetchOverpass(query);
  const airportData = processElements(raw.elements);

  console.log('[fetch-rksi] Summary:', JSON.stringify(airportData.meta.counts));
  console.log(
    '[fetch-rksi] Runways:',
    airportData.runways.map((r) => `${r.ref || '(no-ref)'} (${r.lengthM}m, ${r.startLabel}/${r.endLabel})`)
  );
  console.log(
    '[fetch-rksi] Terminals:',
    airportData.terminals.map((t) => t.name || t.nameKo || t.id)
  );

  if (
    airportData.runways.length === 0 ||
    airportData.taxiways.length === 0 ||
    airportData.terminals.length === 0
  ) {
    throw new Error('Validation failed: runways, taxiways, or terminals are empty!');
  }

  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_PATH, JSON.stringify(airportData), 'utf-8');
  const stat = await fs.stat(OUTPUT_PATH);
  console.log(`[fetch-rksi] Saved ${OUTPUT_PATH} (${(stat.size / 1024).toFixed(1)} KB)`);
}

main().catch((err) => {
  console.error('[fetch-rksi] ERROR:', err);
  process.exit(1);
});
