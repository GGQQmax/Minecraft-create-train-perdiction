// Automated unit tests for RailPulse core logic (CTM adapter, arrival detector, statistical predictor)
// Run with: node railpulse/tests/test_core.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  adaptNetwork,
  adaptTrains,
  adaptSignals,
  adaptBlocks,
  computeCongestionIndex,
  findNearestStation,
} from '../js/ctmAdapter.js';
import {
  predictDelay,
  comparePassengerOptions,
  evaluateHistoricalBacktest,
  parseTimeToMinutes,
  formatMinutesToTime,
} from '../js/predictor.js';
import { detectStationArrivals } from '../js/recorder.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(__dirname, '..', 'data');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS: ${name}`);
}

console.log('Running RailPulse Core Unit Tests...');

// 1. Test CTM Adapter on real MC8 snapshots
test('CTM adapter parses real MC8 network, trains, signals, and blocks snapshots', () => {
  const net = adaptNetwork(JSON.parse(fs.readFileSync(path.join(dataDir, 'snapshot_network.json'), 'utf8')));
  const trains = adaptTrains(JSON.parse(fs.readFileSync(path.join(dataDir, 'snapshot_trains.json'), 'utf8')));
  const signals = adaptSignals(JSON.parse(fs.readFileSync(path.join(dataDir, 'snapshot_signals.json'), 'utf8')));
  const blocks = adaptBlocks(JSON.parse(fs.readFileSync(path.join(dataDir, 'snapshot_blocks.json'), 'utf8')));

  assert.ok(net.tracks.length > 10000, 'Expected >10,000 real tracks');
  assert.equal(net.stations.length, 69, 'Expected 69 real stations');
  assert.equal(trains.length, 15, 'Expected 15 real trains');
  assert.ok(signals.counts.total > 500, 'Expected >500 real signals');
  assert.ok(blocks.totalBlocks > 800, 'Expected >800 real blocks');

  const nearest = findNearestStation(8593.5, -11447.5, net.stations);
  assert.ok(nearest && nearest.distance < 1.0, 'Expected exact match at Spawn Central Station');
});

// 2. Test congestion index bounds
test('Congestion index stays bounded in [0, 1]', () => {
  assert.equal(computeCongestionIndex({ occupiedBlocks: 0, totalBlocks: 100, redSignals: 0, totalSignals: 100 }), 0);
  const mid = computeCongestionIndex({ occupiedBlocks: 20, totalBlocks: 100, redSignals: 30, totalSignals: 100 });
  assert.ok(mid > 0.2 && mid < 0.3, `Unexpected mid congestion: ${mid}`);
  assert.equal(computeCongestionIndex({ occupiedBlocks: 999, totalBlocks: 10, redSignals: 999, totalSignals: 10 }), 1);
});

// 3. Test time parsing & formatting
test('Time parsing and formatting handle midnight wraparound', () => {
  assert.equal(parseTimeToMinutes('08:30'), 510);
  assert.equal(formatMinutesToTime(510 + 9.4), '08:39');
  assert.equal(formatMinutesToTime(1435 + 10), '00:05');
});

// 4. Test statistical predictor: sufficient, limited, and insufficient cases
test('Statistical predictor handles sufficient, limited, and insufficient sample sizes', () => {
  const demo = JSON.parse(fs.readFileSync(path.join(dataDir, 'demo_session.json'), 'utf8'));

  // Sufficient (EXPTL02-01 has n=10)
  const pSufficient = predictDelay({
    trainName: 'EXPTL02-01',
    stationName: '主世界重生點車站 - 中側月臺南',
    scheduledTime: '08:30',
    targetDayOfWeek: 2,
    expectedCongestion: 0.15,
    observations: demo.observations,
  });
  assert.equal(pSufficient.available, true);
  assert.equal(pSufficient.status, 'sufficient');
  assert.equal(pSufficient.observationCount, 10);
  assert.ok(pSufficient.estimatedDelayMin > 6, 'EXPTL02-01 should show high expected delay');
  assert.equal(pSufficient.riskLevel, 'high');

  // Limited (STEAM01-01 has n=3)
  const pLimited = predictDelay({
    trainName: 'STEAM01-01',
    stationName: '高塔站 Tower - 南側月臺　東向',
    scheduledTime: '10:00',
    targetDayOfWeek: 3,
    expectedCongestion: 0.12,
    observations: demo.observations,
  });
  assert.equal(pLimited.available, true);
  assert.equal(pLimited.status, 'limited');

  // Insufficient (CARGO01-01 has n=1)
  const pInsuff = predictDelay({
    trainName: 'CARGO01-01',
    stationName: '中央站郵政物流',
    scheduledTime: '10:30',
    targetDayOfWeek: 2,
    expectedCongestion: 0.12,
    observations: demo.observations,
  });
  assert.equal(pInsuff.available, false);
  assert.equal(pInsuff.status, 'insufficient');
  assert.equal(pInsuff.estimatedDelayMin, null);
});

// 5. Test congestion sensitivity
test('Higher expected congestion increases estimated delay', () => {
  const demo = JSON.parse(fs.readFileSync(path.join(dataDir, 'demo_session.json'), 'utf8'));
  const lowCong = predictDelay({
    trainName: 'EXPTL01-02',
    stationName: '主世界重生點車站 - 北側月臺　',
    scheduledTime: '09:00',
    targetDayOfWeek: 2,
    expectedCongestion: 0.06,
    observations: demo.observations,
  });
  const highCong = predictDelay({
    trainName: 'EXPTL01-02',
    stationName: '主世界重生點車站 - 北側月臺　',
    scheduledTime: '09:00',
    targetDayOfWeek: 2,
    expectedCongestion: 0.25,
    observations: demo.observations,
  });
  assert.ok(highCong.estimatedDelayMin > lowCong.estimatedDelayMin);
});

// 6. Test passenger option comparison & recommendation
test('Passenger comparison highlights the most reliable train option', () => {
  const demo = JSON.parse(fs.readFileSync(path.join(dataDir, 'demo_session.json'), 'utf8'));
  const options = comparePassengerOptions({
    timetable: demo.timetable,
    observations: demo.observations,
    targetDayOfWeek: 2,
    expectedCongestion: 0.12,
  });
  const recommended = options.filter((o) => o.isRecommended);
  assert.equal(recommended.length, 1);
  assert.equal(recommended[0].trainName, 'ENGNR04-01', 'ENGNR04-01 has 100% reliability and lowest delay');
});

// 7. Test leave-one-out backtest
test('Leave-one-out backtest computes finite MAE across demo observations', () => {
  const demo = JSON.parse(fs.readFileSync(path.join(dataDir, 'demo_session.json'), 'utf8'));
  const bt = evaluateHistoricalBacktest(demo.observations);
  assert.ok(bt.count >= 30);
  assert.ok(Number.isFinite(bt.mae) && bt.mae < 3.0, `Expected reasonable MAE, got ${bt.mae}`);
});

// 8. Test station arrival event detection
test('Arrival detector triggers once when moving train stops near station', () => {
  const stations = [{ id: 'st-1', name: 'Central', x: 100, z: 200 }];
  const timetable = [{ trainName: 'T1', stationName: 'Central', scheduledTime: '08:00' }];
  const tMoving = [{ id: 'tr-1', name: 'T1', x: 105, z: 200, stopped: false }];
  const tStopped = [{ id: 'tr-1', name: 'T1', x: 102, z: 200, stopped: true }];

  const r1 = detectStationArrivals({
    prevTrainStates: new Map(),
    currentTrains: tMoving,
    stations,
    timestamp: new Date('2026-12-21T08:04:00').getTime(),
    timetable,
  });
  assert.equal(r1.events.length, 0);

  const r2 = detectStationArrivals({
    prevTrainStates: r1.nextStates,
    currentTrains: tStopped,
    stations,
    timestamp: new Date('2026-12-21T08:05:00').getTime(),
    timetable,
  });
  assert.equal(r2.events.length, 1);
  assert.equal(r2.events[0].stationName, 'Central');
  assert.equal(r2.events[0].delayMinutes, 5);

  // Staying stopped at same station should not duplicate event
  const r3 = detectStationArrivals({
    prevTrainStates: r2.nextStates,
    currentTrains: tStopped,
    stations,
    timestamp: new Date('2026-12-21T08:06:00').getTime(),
    timetable,
  });
  assert.equal(r3.events.length, 0);
});

console.log(`\nAll ${passed} tests passed!`);
