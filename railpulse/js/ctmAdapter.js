// Create Track Map API Adapter
// Preserves original Create Track Map JSON format and adapts it into RailPulse's internal model.

export const DEFAULT_CTM_BASE_URL = 'https://mc8-track.yuaner.tw';

/**
 * Normalize raw Create Track Map /api/network response
 * Original schema: { tracks: [{ dimension, path: [{x,y,z}, ...] }], portals: [...], stations: [{ id, name, dimension, location: {x,y,z}, angle, assembling }] }
 */
export function adaptNetwork(raw) {
  const tracks = Array.isArray(raw?.tracks) ? raw.tracks : [];
  const stations = Array.isArray(raw?.stations) ? raw.stations : [];
  const portals = Array.isArray(raw?.portals) ? raw.portals : [];

  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const t of tracks) {
    if (!Array.isArray(t.path)) continue;
    for (const p of t.path) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    }
  }
  if (!Number.isFinite(minX)) {
    minX = 0; maxX = 1000; minZ = 0; maxZ = 1000;
  }

  // Compute active station cluster bounds (where most stations & trains operate)
  let sMinX = Infinity, sMaxX = -Infinity, sMinZ = Infinity, sMaxZ = -Infinity;
  for (const s of stations) {
    const loc = s.location;
    if (!loc) continue;
    if (loc.x < sMinX) sMinX = loc.x;
    if (loc.x > sMaxX) sMaxX = loc.x;
    if (loc.z < sMinZ) sMinZ = loc.z;
    if (loc.z > sMaxZ) sMaxZ = loc.z;
  }
  const activeBounds = Number.isFinite(sMinX)
    ? { minX: sMinX - 300, maxX: sMaxX + 300, minZ: sMinZ - 300, maxZ: sMaxZ + 300 }
    : { minX, maxX, minZ, maxZ };

  return {
    raw,
    tracks,
    portals,
    stations: stations.map((s) => ({
      id: s.id,
      name: (s.name || 'Unnamed Station').trim(),
      rawName: s.name || '',
      dimension: s.dimension || 'minecraft:overworld',
      x: s.location?.x ?? 0,
      y: s.location?.y ?? 0,
      z: s.location?.z ?? 0,
      angle: s.angle ?? 0,
      assembling: Boolean(s.assembling),
      isNamed: !(s.name || '').startsWith('x = '),
    })),
    bounds: { minX, maxX, minZ, maxZ },
    activeBounds,
  };
}

/**
 * Normalize raw Create Track Map /api/trains or /api/trains.rt response
 * Original schema: { trains: [{ id, name, owner, cars: [{ id, leading: {dimension, location}, trailing: {dimension, location} }], backwards, stopped }] }
 */
export function adaptTrains(raw) {
  const list = Array.isArray(raw?.trains) ? raw.trains : [];
  return list.map((tr) => {
    const cars = Array.isArray(tr.cars) ? tr.cars : [];
    const leadCar = cars[0];
    const loc = leadCar?.leading?.location || leadCar?.trailing?.location || { x: 0, y: 0, z: 0 };
    const dim = leadCar?.leading?.dimension || 'minecraft:overworld';
    return {
      id: tr.id,
      name: (tr.name || tr.id?.slice(0, 8) || 'Unknown').trim(),
      owner: tr.owner || null,
      stopped: Boolean(tr.stopped),
      backwards: Boolean(tr.backwards),
      carCount: cars.length,
      dimension: dim,
      x: loc.x,
      y: loc.y,
      z: loc.z,
      cars,
      raw: tr,
    };
  });
}

/**
 * Normalize raw Create Track Map /api/signals response
 */
export function adaptSignals(raw) {
  const list = Array.isArray(raw?.signals) ? raw.signals : [];
  let green = 0, yellow = 0, red = 0;
  const normalized = list.map((sg) => {
    const states = [];
    if (sg.forward?.state) states.push(sg.forward.state);
    if (sg.reverse?.state) states.push(sg.reverse.state);
    for (const st of states) {
      if (st === 'GREEN') green++;
      else if (st === 'YELLOW') yellow++;
      else if (st === 'RED') red++;
    }
    // Highest-severity state for map rendering
    const primaryState = states.includes('RED')
      ? 'RED'
      : states.includes('YELLOW')
      ? 'YELLOW'
      : 'GREEN';
    return {
      id: sg.id,
      dimension: sg.dimension || 'minecraft:overworld',
      x: sg.location?.x ?? 0,
      y: sg.location?.y ?? 0,
      z: sg.location?.z ?? 0,
      state: primaryState,
      forward: sg.forward || null,
      reverse: sg.reverse || null,
    };
  });
  return { signals: normalized, counts: { green, yellow, red, total: normalized.length } };
}

/**
 * Normalize raw Create Track Map /api/blocks response
 */
export function adaptBlocks(raw) {
  const list = Array.isArray(raw?.blocks) ? raw.blocks : [];
  let occupied = 0, reserved = 0;
  const activeBlocks = [];
  for (const b of list) {
    if (b.occupied) occupied++;
    if (b.reserved) reserved++;
    if (b.occupied || b.reserved) {
      activeBlocks.push({
        id: b.id,
        occupied: Boolean(b.occupied),
        reserved: Boolean(b.reserved),
        segments: Array.isArray(b.segments) ? b.segments : [],
      });
    }
  }
  return {
    totalBlocks: list.length,
    occupiedCount: occupied,
    reservedCount: reserved,
    activeBlocks,
  };
}

/**
 * Compute network congestion index in [0, 1] from live block occupancy & red signal ratio
 */
export function computeCongestionIndex({ occupiedBlocks = 0, totalBlocks = 1, redSignals = 0, totalSignals = 1 }) {
  const blockRatio = totalBlocks > 0 ? occupiedBlocks / totalBlocks : 0;
  const redRatio = totalSignals > 0 ? redSignals / totalSignals : 0;
  // Weighted index: red signals carry stronger delay signal than idle parked blocks
  const idx = Math.min(1, Math.max(0, blockRatio * 0.45 + redRatio * 0.55));
  return Number(idx.toFixed(4));
}

/**
 * Find the nearest station to a given (x, z) position
 */
export function findNearestStation(x, z, stations) {
  if (!Array.isArray(stations) || stations.length === 0) return null;
  let best = null;
  let bestDistSq = Infinity;
  for (const s of stations) {
    const dx = s.x - x;
    const dz = s.z - z;
    const d2 = dx * dx + dz * dz;
    if (d2 < bestDistSq) {
      bestDistSq = d2;
      best = s;
    }
  }
  return best ? { station: best, distance: Math.sqrt(bestDistSq) } : null;
}

export class CTMApiClient {
  constructor(baseUrl = DEFAULT_CTM_BASE_URL) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.useLocalProxy = false;
  }

  async _fetchJson(endpoint, timeoutMs = 9000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const url = this.useLocalProxy
      ? `/local-api/proxy${endpoint}`
      : `${this.baseUrl}${endpoint}`;
    try {
      const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status} on ${endpoint}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async fetchNetwork() {
    return adaptNetwork(await this._fetchJson('/api/network', 15000));
  }

  async fetchTrains(preferRealtime = true) {
    if (preferRealtime) {
      try {
        return adaptTrains(await this._fetchJson('/api/trains.rt', 6000));
      } catch (_) {
        // Fallback to standard /api/trains
      }
    }
    return adaptTrains(await this._fetchJson('/api/trains', 8000));
  }

  async fetchSignals() {
    return adaptSignals(await this._fetchJson('/api/signals', 8000));
  }

  async fetchBlocks() {
    return adaptBlocks(await this._fetchJson('/api/blocks', 12000));
  }

  async loadBundledSnapshots(prefix = './data') {
    const [netRaw, trainsRaw, signalsRaw, blocksRaw] = await Promise.all([
      fetch(`${prefix}/snapshot_network.json`).then((r) => r.json()),
      fetch(`${prefix}/snapshot_trains.json`).then((r) => r.json()),
      fetch(`${prefix}/snapshot_signals.json`).then((r) => r.json()),
      fetch(`${prefix}/snapshot_blocks.json`).then((r) => r.json()),
    ]);
    return {
      network: adaptNetwork(netRaw),
      trains: adaptTrains(trainsRaw),
      signals: adaptSignals(signalsRaw),
      blocks: adaptBlocks(blocksRaw),
    };
  }
}
