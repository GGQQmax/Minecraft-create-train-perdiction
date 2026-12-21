// Historical Data Recorder, Station Arrival Detector, Timetable Store, and Session Replay Controller

import { findNearestStation } from './ctmAdapter.js';
import { parseTimeToMinutes } from './predictor.js';

export const ARRIVAL_RADIUS_BLOCKS = 15.0;

const STORAGE_KEYS = {
  SESSIONS: 'railpulse_sessions_v1',
  OBSERVATIONS: 'railpulse_observations_v1',
  TIMETABLE: 'railpulse_timetable_v1',
};

/**
 * Pure arrival detector: compares previous train state map with current frame trains.
 * Triggers an arrival event when a train is within ARRIVAL_RADIUS_BLOCKS of a station
 * and transitions from moving (stopped=false) to stopped (stopped=true), OR enters radius while stopped
 * without having already logged an arrival at that same station.
 */
export function detectStationArrivals({
  prevTrainStates,
  currentTrains,
  stations,
  timestamp,
  timetable = [],
  congestionIndex = 0.1,
  radius = ARRIVAL_RADIUS_BLOCKS,
}) {
  const events = [];
  const nextStates = new Map();

  for (const tr of currentTrains) {
    const prev = prevTrainStates.get(tr.id);
    const nearest = findNearestStation(tr.x, tr.z, stations);
    const inStation = nearest && nearest.distance <= radius;
    const stationName = inStation ? nearest.station.name : null;

    const justArrived =
      inStation &&
      tr.stopped &&
      (!prev || !prev.stopped || prev.lastArrivedStation !== stationName);

    if (justArrived) {
      const dt = new Date(timestamp);
      const actualMinutes = dt.getHours() * 60 + dt.getMinutes() + dt.getSeconds() / 60;
      const ttEntry = timetable.find(
        (t) =>
          t.trainName === tr.name &&
          (!t.stationName || t.stationName.trim() === stationName.trim())
      );

      let delayMinutes = 0;
      let scheduledTime = null;
      if (ttEntry && ttEntry.scheduledTime) {
        scheduledTime = ttEntry.scheduledTime;
        const schedMin = parseTimeToMinutes(scheduledTime);
        if (schedMin !== null) {
          let diff = actualMinutes - schedMin;
          // Handle midnight wraparound
          if (diff < -720) diff += 1440;
          if (diff > 720) diff -= 1440;
          delayMinutes = Number(Math.max(0, diff).toFixed(1));
        }
      }

      events.push({
        id: `live-arr-${timestamp}-${tr.id.slice(0, 6)}`,
        timestamp,
        trainId: tr.id,
        trainName: tr.name,
        stationId: nearest.station.id,
        stationName,
        distanceBlocks: Number(nearest.distance.toFixed(1)),
        scheduledTime,
        delayMinutes,
        hourOfDay: dt.getHours(),
        dayOfWeek: dt.getDay(),
        congestionIndex,
        source: 'recorded_live',
      });
    }

    nextStates.set(tr.id, {
      stopped: tr.stopped,
      x: tr.x,
      z: tr.z,
      lastArrivedStation: inStation && tr.stopped ? stationName : null,
    });
  }

  return { events, nextStates };
}

export class HistoricalRecorder {
  constructor() {
    this.isRecording = false;
    this.currentFrames = [];
    this.detectedArrivals = [];
    this.prevTrainStates = new Map();
    this.savedSessions = this._loadJSON(STORAGE_KEYS.SESSIONS, []);
    this.observations = this._loadJSON(STORAGE_KEYS.OBSERVATIONS, []);
    this.timetable = this._loadJSON(STORAGE_KEYS.TIMETABLE, []);
    this.backendAvailable = false;
  }

  _loadJSON(key, fallback) {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  _saveJSON(key, data) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(key, JSON.stringify(data));
      }
    } catch {
      // Ignore quota errors gracefully
    }
  }

  async checkBackend() {
    try {
      const res = await fetch('/local-api/health', { cache: 'no-store' });
      this.backendAvailable = res.ok;
    } catch {
      this.backendAvailable = false;
    }
    return this.backendAvailable;
  }

  seedFromDemo(demoSession) {
    if (this.timetable.length === 0 && Array.isArray(demoSession.timetable)) {
      this.timetable = demoSession.timetable;
      this._saveJSON(STORAGE_KEYS.TIMETABLE, this.timetable);
    }
    if (this.observations.length === 0 && Array.isArray(demoSession.observations)) {
      this.observations = demoSession.observations;
      this._saveJSON(STORAGE_KEYS.OBSERVATIONS, this.observations);
    }
  }

  startRecording() {
    this.isRecording = true;
    this.currentFrames = [];
    this.detectedArrivals = [];
    this.prevTrainStates = new Map();
  }

  stopRecording() {
    this.isRecording = false;
  }

  captureFrame({ trains, stations, metrics, congestionIndex }) {
    if (!this.isRecording) return [];
    const timestamp = Date.now();
    this.currentFrames.push({
      timestamp,
      trains: trains.map((t) => t.raw || t),
      metrics: { ...metrics, congestionIndex },
    });

    const { events, nextStates } = detectStationArrivals({
      prevTrainStates: this.prevTrainStates,
      currentTrains: trains,
      stations,
      timestamp,
      timetable: this.timetable,
      congestionIndex,
    });
    this.prevTrainStates = nextStates;

    if (events.length > 0) {
      this.detectedArrivals.push(...events);
      this.observations.push(...events);
      this._saveJSON(STORAGE_KEYS.OBSERVATIONS, this.observations);
    }
    return events;
  }

  async saveCurrentSession(name) {
    const session = {
      id: `rec-${Date.now()}`,
      name: name || `Live Recording ${new Date().toLocaleString()}`,
      createdAt: new Date().toISOString(),
      sourceType: 'recorded_live',
      frames: this.currentFrames,
      arrivals: this.detectedArrivals,
    };
    this.savedSessions.unshift({
      id: session.id,
      name: session.name,
      createdAt: session.createdAt,
      sourceType: session.sourceType,
      frameCount: session.frames.length,
      frames: session.frames.slice(0, 200), // cap browser localStorage footprint
    });
    this._saveJSON(STORAGE_KEYS.SESSIONS, this.savedSessions.slice(0, 5));

    if (this.backendAvailable) {
      try {
        await fetch('/local-api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(session),
        });
      } catch {
        // Fallback already saved to localStorage
      }
    }
    return session;
  }

  addTimetableEntry(entry) {
    const item = {
      id: `tt-${Date.now()}`,
      trainName: entry.trainName.trim(),
      stationName: entry.stationName.trim(),
      scheduledTime: entry.scheduledTime.trim(),
      serviceType: entry.serviceType || 'Custom Schedule',
      route: entry.route || entry.stationName.trim(),
      isFictionalSchedule: true,
    };
    this.timetable.push(item);
    this._saveJSON(STORAGE_KEYS.TIMETABLE, this.timetable);
    return item;
  }

  deleteTimetableEntry(id) {
    this.timetable = this.timetable.filter((t) => t.id !== id);
    this._saveJSON(STORAGE_KEYS.TIMETABLE, this.timetable);
  }

  exportObservationsJSON() {
    return JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        observationCount: this.observations.length,
        timetable: this.timetable,
        observations: this.observations,
      },
      null,
      2
    );
  }

  exportObservationsCSV() {
    const header = [
      'id',
      'timestamp',
      'trainName',
      'stationName',
      'scheduledTime',
      'delayMinutes',
      'hourOfDay',
      'dayOfWeek',
      'congestionIndex',
      'source',
    ];
    const rows = this.observations.map((o) =>
      header
        .map((k) => {
          const val = o[k] ?? '';
          const str = String(val).replace(/"/g, '""');
          return /[",\n]/.test(str) ? `"${str}"` : str;
        })
        .join(',')
    );
    return [header.join(','), ...rows].join('\n');
  }
}
