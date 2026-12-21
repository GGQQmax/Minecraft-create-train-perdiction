// Statistical Delay Prediction Engine (Zero AI / Pure Transparent Statistics)
// Uses historical arrival delays, train service, station, time-of-day, day-of-week, and congestion index.

export const DB_PUNCTUALITY_THRESHOLD_MIN = 6.0; // Deutsche Bahn defines punctual as < 6 minutes late
export const MIN_SUFFICIENT_OBSERVATIONS = 5;
export const MIN_LIMITED_OBSERVATIONS = 3;

/**
 * Parse "HH:MM" into minutes since midnight
 */
export function parseTimeToMinutes(hhmm) {
  if (!hhmm || typeof hhmm !== 'string') return null;
  const parts = hhmm.trim().split(':');
  if (parts.length < 2) return null;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return ((h % 24) + 24) % 24 * 60 + Math.max(0, Math.min(59, m));
}

/**
 * Format minutes since midnight back to "HH:MM"
 */
export function formatMinutesToTime(totalMinutes) {
  if (!Number.isFinite(totalMinutes)) return '--:--';
  const rounded = Math.round(totalMinutes);
  const norm = ((rounded % 1440) + 1440) % 1440;
  const h = Math.floor(norm / 60);
  const m = norm % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Map hour (0..23) into coarse time-of-day bucket
 */
export function getTimeBucket(hour) {
  if (hour >= 6 && hour < 10) return 'morning_peak';
  if (hour >= 10 && hour < 16) return 'midday';
  if (hour >= 16 && hour < 20) return 'evening_peak';
  return 'off_peak';
}

/**
 * Compute statistical delay prediction for a specific train/station/schedule.
 *
 * @param {Object} params
 * @param {string} params.trainName
 * @param {string} params.stationName
 * @param {string} params.scheduledTime - "HH:MM"
 * @param {number} params.targetDayOfWeek - 0 (Sun) .. 6 (Sat)
 * @param {number} params.expectedCongestion - 0..1 network congestion index
 * @param {Array}  params.observations - historical arrival observations
 * @param {number} [params.delayThreshold=6.0] - minutes threshold for delay frequency
 */
export function predictDelay({
  trainName,
  stationName,
  scheduledTime = '08:30',
  targetDayOfWeek = new Date(Date.now() + 86400000).getDay(),
  expectedCongestion = 0.12,
  observations = [],
  delayThreshold = DB_PUNCTUALITY_THRESHOLD_MIN,
}) {
  const schedMin = parseTimeToMinutes(scheduledTime);
  const targetHour = schedMin !== null ? Math.floor(schedMin / 60) : 9;
  const targetBucket = getTimeBucket(targetHour);
  const isTargetWeekend = targetDayOfWeek === 0 || targetDayOfWeek === 6;

  // 1. Filter matching observations (prefer exact train+station, fallback to train-only if station name differs slightly)
  const exactMatches = observations.filter(
    (o) =>
      o.trainName === trainName &&
      (!stationName || o.stationName === stationName || o.stationName?.trim() === stationName?.trim()) &&
      Number.isFinite(Number(o.delayMinutes))
  );

  const matched = exactMatches.length > 0
    ? exactMatches
    : observations.filter((o) => o.trainName === trainName && Number.isFinite(Number(o.delayMinutes)));

  const n = matched.length;
  const matchScope = exactMatches.length > 0 ? 'train_and_station' : 'train_only';

  if (n < MIN_LIMITED_OBSERVATIONS) {
    return {
      available: false,
      status: 'insufficient',
      trainName,
      stationName,
      scheduledTime,
      estimatedDelayMin: null,
      estimatedArrival: null,
      delayFrequencyPct: null,
      reliabilityPct: null,
      observationCount: n,
      matchScope,
      riskLevel: 'unknown',
      breakdown: {
        baseWeightedMean: null,
        congestionAdjustment: 0,
        targetBucket,
        targetDayOfWeek,
        expectedCongestion,
        reason: `Only ${n} historical observation(s); at least ${MIN_LIMITED_OBSERVATIONS} required.`,
      },
    };
  }

  // 2. Context-weighted mean:
  //    - Base weight = 1.0
  //    - Same time-of-day bucket: +0.7
  //    - Same weekday/weekend type: +0.5 (exact day of week: +0.8)
  let weightedSum = 0;
  let totalWeight = 0;
  let delayedCount = 0;
  let avgHistCongestion = 0;

  for (const obs of matched) {
    const delay = Number(obs.delayMinutes);
    const obsHour = Number.isFinite(obs.hourOfDay) ? obs.hourOfDay : targetHour;
    const obsBucket = getTimeBucket(obsHour);
    const obsDow = Number.isFinite(obs.dayOfWeek) ? obs.dayOfWeek : targetDayOfWeek;
    const obsIsWeekend = obsDow === 0 || obsDow === 6;

    let w = 1.0;
    if (obsBucket === targetBucket) w += 0.7;
    if (obsDow === targetDayOfWeek) w += 0.8;
    else if (obsIsWeekend === isTargetWeekend) w += 0.5;

    weightedSum += delay * w;
    totalWeight += w;
    if (delay >= delayThreshold) delayedCount++;
    avgHistCongestion += Number.isFinite(obs.congestionIndex) ? obs.congestionIndex : 0.1;
  }

  const baseWeightedMean = weightedSum / totalWeight;
  avgHistCongestion /= n;

  // 3. Congestion adjustment: linear sensitivity (+25 min per +1.0 congestion delta, clamped to [-2, +8] min)
  const congestionDelta = expectedCongestion - avgHistCongestion;
  const rawCongAdj = congestionDelta * 25.0;
  const congestionAdjustment = Math.max(-2.0, Math.min(8.0, rawCongAdj));

  const estimatedDelayMin = Math.max(0, Number((baseWeightedMean + congestionAdjustment).toFixed(1)));
  const estimatedArrival = schedMin !== null ? formatMinutesToTime(schedMin + estimatedDelayMin) : null;
  const delayFrequencyPct = Math.round((delayedCount / n) * 100);
  const reliabilityPct = 100 - delayFrequencyPct;

  const status = n >= MIN_SUFFICIENT_OBSERVATIONS ? 'sufficient' : 'limited';
  const riskLevel =
    estimatedDelayMin >= delayThreshold || delayFrequencyPct >= 45
      ? 'high'
      : estimatedDelayMin >= 3.0 || delayFrequencyPct >= 20
      ? 'medium'
      : 'low';

  return {
    available: true,
    status,
    trainName,
    stationName,
    scheduledTime,
    estimatedDelayMin,
    estimatedArrival,
    delayFrequencyPct,
    reliabilityPct,
    observationCount: n,
    matchScope,
    riskLevel,
    breakdown: {
      baseWeightedMean: Number(baseWeightedMean.toFixed(2)),
      avgHistCongestion: Number(avgHistCongestion.toFixed(3)),
      expectedCongestion: Number(expectedCongestion.toFixed(3)),
      congestionAdjustment: Number(congestionAdjustment.toFixed(2)),
      targetBucket,
      targetDayOfWeek,
      delayThreshold,
    },
  };
}

/**
 * Evaluate all passenger options for tomorrow and rank by reliability & lowest delay.
 */
export function comparePassengerOptions({
  timetable = [],
  observations = [],
  targetDayOfWeek,
  expectedCongestion = 0.12,
}) {
  const results = timetable.map((entry) => {
    const pred = predictDelay({
      trainName: entry.trainName,
      stationName: entry.stationName,
      scheduledTime: entry.scheduledTime,
      targetDayOfWeek,
      expectedCongestion,
      observations,
    });
    return {
      ...entry,
      prediction: pred,
    };
  });

  // Identify most reliable available option (highest reliabilityPct, then lowest estimatedDelayMin, then highest n)
  const eligible = results.filter((r) => r.prediction.available);
  eligible.sort((a, b) => {
    if (b.prediction.reliabilityPct !== a.prediction.reliabilityPct) {
      return b.prediction.reliabilityPct - a.prediction.reliabilityPct;
    }
    if (a.prediction.estimatedDelayMin !== b.prediction.estimatedDelayMin) {
      return a.prediction.estimatedDelayMin - b.prediction.estimatedDelayMin;
    }
    return b.prediction.observationCount - a.prediction.observationCount;
  });

  const bestId = eligible.length > 0 ? eligible[0].id : null;
  return results.map((r) => ({
    ...r,
    isRecommended: bestId !== null && r.id === bestId,
  }));
}

/**
 * Leave-one-out backtest: compare historical statistical predictions against actual recorded outcomes.
 */
export function evaluateHistoricalBacktest(observations = []) {
  const pairs = [];
  for (let i = 0; i < observations.length; i++) {
    const target = observations[i];
    const prior = observations.filter((_, idx) => idx !== i);
    const pred = predictDelay({
      trainName: target.trainName,
      stationName: target.stationName,
      scheduledTime: target.scheduledTime || '08:30',
      targetDayOfWeek: target.dayOfWeek ?? 1,
      expectedCongestion: target.congestionIndex ?? 0.12,
      observations: prior,
    });
    if (pred.available) {
      const actual = Number(target.delayMinutes);
      const err = Math.abs(pred.estimatedDelayMin - actual);
      pairs.push({
        trainName: target.trainName,
        stationName: target.stationName,
        predicted: pred.estimatedDelayMin,
        actual,
        absError: Number(err.toFixed(2)),
      });
    }
  }
  const mae = pairs.length > 0
    ? Number((pairs.reduce((s, p) => s + p.absError, 0) / pairs.length).toFixed(2))
    : null;
  return { count: pairs.length, mae, pairs };
}
