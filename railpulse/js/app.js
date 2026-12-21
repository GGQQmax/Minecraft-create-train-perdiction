// RailPulse Main Application Controller
import { I18n } from './i18n.js';
import {
  CTMApiClient,
  adaptNetwork,
  adaptTrains,
  adaptSignals,
  adaptBlocks,
  computeCongestionIndex,
  findNearestStation,
} from './ctmAdapter.js';
import {
  predictDelay,
  comparePassengerOptions,
  evaluateHistoricalBacktest,
} from './predictor.js';
import { HistoricalRecorder } from './recorder.js';
import { RailwayMapRenderer } from './mapRenderer.js';

const i18n = new I18n('zh-TW');
const api = new CTMApiClient();
const recorder = new HistoricalRecorder();

const state = {
  mode: 'live', // 'live' | 'snapshot' | 'replay'
  network: null,
  trains: [],
  signals: { signals: [], counts: { green: 0, yellow: 0, red: 0, total: 0 } },
  blocks: { totalBlocks: 0, occupiedCount: 0, reservedCount: 0, activeBlocks: [] },
  selectedTrainId: null,
  lastUpdated: null,
  livePollTimer: null,
  demoSession: null,

  // Replay state
  replaySession: null,
  replayIndex: 0,
  replayPlaying: false,
  replayTimer: null,
  replaySpeed: 2,

  // Presentation state
  presentationActive: false,
  presentationStep: 0,
};

let map = null;

// Initialize DOM & Data
async function init() {
  i18n.applyToDOM();

  const canvas = document.getElementById('railwayCanvas');
  map = new RailwayMapRenderer(canvas, {
    onSelectTrain: (tr) => selectTrain(tr.id),
    onSelectStation: (st) => {
      map.focusOnPoint(st.x, st.z, Math.max(map.zoom, 1.0));
    },
  });

  bindUIEvents();

  // Check optional Python SQLite backend
  await recorder.checkBackend();

  // Load bundled offline demo session for sample history & replay fallback
  try {
    state.demoSession = await fetch('./data/demo_session.json').then((r) => r.json());
    recorder.seedFromDemo(state.demoSession);
  } catch (err) {
    console.warn('Could not load demo_session.json:', err);
  }

  // Try connecting to live mc8-track.yuaner.tw first; fallback gracefully to bundled real snapshot
  await switchDataSource('live');

  // Set default passenger travel day to tomorrow
  const tomorrowDow = new Date(Date.now() + 86400000).getDay();
  document.getElementById('passengerDaySelect').value = String(tomorrowDow);
  renderPassengerView();
}

function bindUIEvents() {
  // Navigation tabs
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const view = btn.dataset.view;
      if (view === 'presentation') {
        enterPresentationMode();
        return;
      }
      exitPresentationMode(false);
      switchView(view);
    });
  });

  // Language toggle
  document.getElementById('langToggleBtn').addEventListener('click', () => {
    i18n.setLang(i18n.lang === 'zh-TW' ? 'en' : 'zh-TW');
    i18n.applyToDOM();
    updateStatusPill();
    renderTrainList();
    renderSelectedTrainAndPrediction();
    renderPassengerView();
    if (state.presentationActive) renderPresentationStep();
  });

  // Data source switcher
  document.getElementById('dataSourceSelect').addEventListener('change', (e) => {
    switchDataSource(e.target.value);
  });

  // Map toolbar
  document.getElementById('btnFitActive').addEventListener('click', () => {
    if (state.network) map.fitBounds(state.network.activeBounds);
  });
  document.getElementById('btnFitAll').addEventListener('click', () => {
    if (state.network) map.fitBounds(state.network.bounds);
  });
  document.getElementById('btnZoomIn').addEventListener('click', () => map.zoomBy(1.35));
  document.getElementById('btnZoomOut').addEventListener('click', () => map.zoomBy(1 / 1.35));
  document.getElementById('btnFollowTrain').addEventListener('click', () => {
    map.followSelected = !map.followSelected;
    updateFollowButton();
    if (map.followSelected && state.selectedTrainId) {
      const tr = state.trains.find((t) => t.id === state.selectedTrainId);
      if (tr) map.focusOnPoint(tr.x, tr.z, Math.max(map.zoom, 1.2));
    }
  });
  document.getElementById('chkStations').addEventListener('change', (e) => {
    map.layers.stations = e.target.checked;
    map.requestRender();
  });
  document.getElementById('chkSignals').addEventListener('change', (e) => {
    map.layers.signals = e.target.checked;
    map.requestRender();
  });
  document.getElementById('chkBlocks').addEventListener('change', (e) => {
    map.layers.blocks = e.target.checked;
    map.requestRender();
  });

  // Train search
  document.getElementById('trainSearchInput').addEventListener('input', () => renderTrainList());

  // Recording & Replay controls
  document.getElementById('btnStartRec').addEventListener('click', () => {
    recorder.startRecording();
    updateRecordingUI();
  });
  document.getElementById('btnStopRec').addEventListener('click', () => {
    recorder.stopRecording();
    updateRecordingUI();
  });
  document.getElementById('btnSaveSession').addEventListener('click', async () => {
    if (recorder.currentFrames.length === 0) return;
    const saved = await recorder.saveCurrentSession();
    alert(i18n.lang === 'zh-TW'
      ? `已儲存錄製工作階段：${saved.name} (${saved.frames.length} 幀)`
      : `Saved session: ${saved.name} (${saved.frames.length} frames)`);
  });
  document.getElementById('btnLoadDemo').addEventListener('click', () => {
    if (state.demoSession) {
      startReplaySession(state.demoSession);
    }
  });
  document.getElementById('btnReplayToggle').addEventListener('click', () => {
    state.replayPlaying = !state.replayPlaying;
    updateReplayTimer();
  });
  document.getElementById('replaySlider').addEventListener('input', (e) => {
    state.replayIndex = Number(e.target.value);
    applyReplayFrame(state.replayIndex);
  });
  document.getElementById('replaySpeedSelect').addEventListener('change', (e) => {
    state.replaySpeed = Number(e.target.value) || 2;
    if (state.replayPlaying) updateReplayTimer();
  });

  // Exports
  document.getElementById('btnExportJson').addEventListener('click', () => {
    downloadTextFile('railpulse_observations.json', recorder.exportObservationsJSON(), 'application/json');
  });
  document.getElementById('btnExportCsv').addEventListener('click', () => {
    downloadTextFile('railpulse_observations.csv', recorder.exportObservationsCSV(), 'text/csv');
  });

  // Snapshot / Session JSON import
  document.getElementById('importSnapshotInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (Array.isArray(parsed.frames)) {
        startReplaySession(parsed);
      } else if (Array.isArray(parsed.tracks)) {
        state.network = adaptNetwork(parsed);
        map.setNetwork(state.network);
        updateKPIs();
      } else if (Array.isArray(parsed.trains)) {
        state.trains = adaptTrains(parsed);
        map.setLiveData({ trains: state.trains });
        renderTrainList();
        updateKPIs();
      } else if (Array.isArray(parsed.observations)) {
        recorder.observations.push(...parsed.observations);
        renderSelectedTrainAndPrediction();
        renderPassengerView();
      }
    } catch (err) {
      alert('Invalid JSON snapshot: ' + err.message);
    }
    e.target.value = '';
  });

  // Timetable modal
  const modal = document.getElementById('timetableModal');
  document.getElementById('btnOpenTimetable').addEventListener('click', () => {
    renderTimetableModal();
    modal.classList.add('open');
  });
  document.getElementById('btnCloseTimetable').addEventListener('click', () => modal.classList.remove('open'));
  document.getElementById('btnAddTimetable').addEventListener('click', () => {
    const trainName = document.getElementById('ttTrainInput').value;
    const stationName = document.getElementById('ttStationInput').value;
    const scheduledTime = document.getElementById('ttTimeInput').value;
    if (!trainName.trim() || !scheduledTime) return;
    recorder.addTimetableEntry({ trainName, stationName, scheduledTime });
    document.getElementById('ttTrainInput').value = '';
    document.getElementById('ttStationInput').value = '';
    renderTimetableModal();
    renderSelectedTrainAndPrediction();
    renderPassengerView();
  });

  // Passenger filters
  document.getElementById('passengerDaySelect').addEventListener('change', renderPassengerView);
  document.getElementById('passengerCongSelect').addEventListener('change', renderPassengerView);

  // Presentation overlay controls
  document.getElementById('btnPresPrev').addEventListener('click', () => {
    if (state.presentationStep > 0) {
      state.presentationStep--;
      renderPresentationStep();
    }
  });
  document.getElementById('btnPresNext').addEventListener('click', () => {
    if (state.presentationStep < 6) {
      state.presentationStep++;
      renderPresentationStep();
    }
  });
  document.getElementById('btnPresReplay').addEventListener('click', () => {
    if (state.demoSession) {
      startReplaySession(state.demoSession);
      state.replayIndex = 0;
      state.replayPlaying = true;
      updateReplayTimer();
    }
  });
  document.getElementById('btnPresExit').addEventListener('click', () => exitPresentationMode(true));
}

function switchView(viewName) {
  document.querySelectorAll('.view-section').forEach((s) => s.classList.remove('active'));
  const target = document.getElementById(`view-${viewName}`);
  if (target) target.classList.add('active');

  document.querySelectorAll('.nav-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === viewName);
  });

  if (viewName === 'dashboard') {
    requestAnimationFrame(() => {
      map.resize();
      map.render();
    });
  } else if (viewName === 'passenger') {
    renderPassengerView();
  }
}

async function switchDataSource(mode) {
  stopLivePolling();
  stopReplay();
  state.mode = mode;
  document.getElementById('dataSourceSelect').value = mode;
  document.getElementById('replayControlsRow').style.display = mode === 'replay' ? 'flex' : 'none';

  if (mode === 'live') {
    try {
      updateStatusPill('connecting');
      const [network, trains, signals, blocks] = await Promise.all([
        api.fetchNetwork(),
        api.fetchTrains(true),
        api.fetchSignals(),
        api.fetchBlocks(),
      ]);
      state.network = network;
      state.trains = trains;
      state.signals = signals;
      state.blocks = blocks;
      state.lastUpdated = new Date();
      map.setNetwork(network);
      map.setLiveData({ trains, signals: signals.signals, blocks });
      autoSelectDefaultTrain();
      updateStatusPill('live');
      updateAllDashboardUI();
      startLivePolling();
    } catch (err) {
      console.warn('Live API failed, falling back to real bundled snapshot:', err);
      await loadOfflineSnapshot(true);
    }
  } else if (mode === 'snapshot') {
    await loadOfflineSnapshot(false);
  } else if (mode === 'replay') {
    if (state.demoSession) {
      startReplaySession(state.demoSession);
    }
  }
}

async function loadOfflineSnapshot(wasErrorFallback) {
  state.mode = 'snapshot';
  document.getElementById('dataSourceSelect').value = 'snapshot';
  const snap = await api.loadBundledSnapshots('./data');
  state.network = snap.network;
  state.trains = snap.trains;
  state.signals = snap.signals;
  state.blocks = snap.blocks;
  state.lastUpdated = new Date();
  map.setNetwork(snap.network);
  map.setLiveData({ trains: snap.trains, signals: snap.signals.signals, blocks: snap.blocks });
  autoSelectDefaultTrain();
  updateStatusPill(wasErrorFallback ? 'error' : 'snapshot');
  updateAllDashboardUI();
}

function startLivePolling() {
  stopLivePolling();
  let tick = 0;
  state.livePollTimer = setInterval(async () => {
    if (state.mode !== 'live') return;
    tick++;
    try {
      const trains = await api.fetchTrains(true);
      state.trains = trains;
      // Refresh signals & blocks every 2nd tick to keep bandwidth light
      if (tick % 2 === 0) {
        const [signals, blocks] = await Promise.all([api.fetchSignals(), api.fetchBlocks()]);
        state.signals = signals;
        state.blocks = blocks;
      }
      state.lastUpdated = new Date();
      map.setLiveData({ trains: state.trains, signals: state.signals.signals, blocks: state.blocks });

      if (recorder.isRecording) {
        const metrics = getCurrentNetworkMetrics();
        const cong = computeCongestionIndex(metrics);
        recorder.captureFrame({
          trains: state.trains,
          stations: state.network?.stations || [],
          metrics,
          congestionIndex: cong,
        });
        updateRecordingUI();
      }
      updateAllDashboardUI();
    } catch (err) {
      console.warn('Polling tick skipped:', err);
    }
  }, 3000);
}

function stopLivePolling() {
  if (state.livePollTimer) {
    clearInterval(state.livePollTimer);
    state.livePollTimer = null;
  }
}

// Replay Controller
function startReplaySession(session) {
  stopLivePolling();
  stopReplay();
  state.mode = 'replay';
  state.replaySession = session;
  state.replayIndex = 0;
  state.replayPlaying = true;
  document.getElementById('dataSourceSelect').value = 'replay';
  document.getElementById('replayControlsRow').style.display = 'flex';
  const slider = document.getElementById('replaySlider');
  slider.max = Math.max(0, (session.frames?.length || 1) - 1);
  slider.value = 0;

  const srcTag = document.getElementById('replaySourceTag');
  srcTag.textContent = session.sourceType === 'recorded_live' ? 'RECORDED LIVE' : 'SIMULATED DEMO';
  srcTag.className = session.sourceType === 'recorded_live' ? 'tag tag-rec' : 'tag tag-sim';

  updateStatusPill('replay');
  applyReplayFrame(0);
  updateReplayTimer();
}

function applyReplayFrame(idx) {
  const frames = state.replaySession?.frames || [];
  if (frames.length === 0) return;
  const clamped = Math.max(0, Math.min(frames.length - 1, idx));
  const frame = frames[clamped];

  state.trains = adaptTrains({ trains: frame.trains });
  state.lastUpdated = new Date(frame.timestamp);
  if (frame.metrics) {
    state.blocks.occupiedCount = frame.metrics.occupiedBlocks ?? state.blocks.occupiedCount;
    state.signals.counts.red = frame.metrics.redSignals ?? state.signals.counts.red;
    map.congestionHighlight = Boolean(frame.metrics.congested);
  }
  map.setLiveData({ trains: state.trains });

  document.getElementById('replaySlider').value = clamped;
  document.getElementById('replayTimeLabel').textContent = `${clamped + 1} / ${frames.length}`;
  updateAllDashboardUI();
}

function updateReplayTimer() {
  if (state.replayTimer) {
    clearInterval(state.replayTimer);
    state.replayTimer = null;
  }
  const btn = document.getElementById('btnReplayToggle');
  btn.textContent = state.replayPlaying ? i18n.t('btnPause') : i18n.t('btnReplay');
  if (!state.replayPlaying) return;

  const intervalMs = Math.max(150, Math.round(1200 / state.replaySpeed));
  state.replayTimer = setInterval(() => {
    const len = state.replaySession?.frames?.length || 0;
    if (len === 0) return;
    state.replayIndex = (state.replayIndex + 1) % len;
    applyReplayFrame(state.replayIndex);
  }, intervalMs);
}

function stopReplay() {
  state.replayPlaying = false;
  if (state.replayTimer) {
    clearInterval(state.replayTimer);
    state.replayTimer = null;
  }
  if (map) map.congestionHighlight = false;
}

function getCurrentNetworkMetrics() {
  return {
    occupiedBlocks: state.blocks?.occupiedCount || 0,
    totalBlocks: state.blocks?.totalBlocks || 1,
    redSignals: state.signals?.counts?.red || 0,
    totalSignals: state.signals?.counts?.total || 1,
  };
}

function autoSelectDefaultTrain() {
  if (state.selectedTrainId && state.trains.some((t) => t.id === state.selectedTrainId)) return;
  const preferred = state.trains.find((t) => t.name === 'EXPTL02-01') || state.trains.find((t) => !t.stopped) || state.trains[0];
  if (preferred) {
    state.selectedTrainId = preferred.id;
    map.selectedTrainId = preferred.id;
  }
}

function selectTrain(trainId) {
  state.selectedTrainId = trainId;
  map.selectedTrainId = trainId;
  const tr = state.trains.find((t) => t.id === trainId);
  if (tr) {
    map.focusOnPoint(tr.x, tr.z, Math.max(map.zoom, 0.85));
  }
  renderTrainList();
  renderSelectedTrainAndPrediction();
}

function updateFollowButton() {
  const btn = document.getElementById('btnFollowTrain');
  btn.textContent = map.followSelected ? i18n.t('unfollowTrain') : i18n.t('followTrain');
  btn.classList.toggle('btn-primary', map.followSelected);
}

function updateStatusPill(status) {
  const pill = document.getElementById('statusPill');
  const txt = document.getElementById('statusText');
  const mode = status || state.mode;
  pill.className = 'status-pill';
  if (mode === 'live') {
    txt.textContent = i18n.t('statusConnected');
  } else if (mode === 'snapshot') {
    pill.classList.add('offline');
    txt.textContent = i18n.t('statusSnapshot');
  } else if (mode === 'replay') {
    pill.classList.add('replay');
    txt.textContent = i18n.t('statusReplay');
  } else if (mode === 'error') {
    pill.classList.add('error');
    txt.textContent = i18n.t('statusError');
  } else {
    txt.textContent = 'Connecting...';
  }
}

function updateAllDashboardUI() {
  updateKPIs();
  renderTrainList();
  renderSelectedTrainAndPrediction();
  document.getElementById('lastUpdatedText').textContent = state.lastUpdated
    ? state.lastUpdated.toLocaleTimeString(i18n.lang === 'en' ? 'en-US' : 'zh-TW')
    : '--';
}

function updateKPIs() {
  document.getElementById('kpiTracks').textContent = (state.network?.tracks?.length || 0).toLocaleString();
  document.getElementById('kpiStations').textContent = state.network?.stations?.length || 0;
  document.getElementById('kpiTrains').textContent = state.trains.length;
  document.getElementById('kpiMoving').textContent = state.trains.filter((t) => !t.stopped).length;
  document.getElementById('kpiOccupied').textContent = state.blocks?.occupiedCount ?? '--';
  document.getElementById('kpiRedSignals').textContent = state.signals?.counts?.red ?? '--';
}

function updateRecordingUI() {
  const badge = document.getElementById('recBadge');
  badge.textContent = recorder.isRecording ? i18n.t('recStatusRecording') : i18n.t('recStatusIdle');
  badge.className = recorder.isRecording ? 'tag tag-high' : 'tag tag-rec';
  document.getElementById('btnStartRec').disabled = recorder.isRecording;
  document.getElementById('btnStopRec').disabled = !recorder.isRecording;
  document.getElementById('btnSaveSession').disabled = recorder.currentFrames.length === 0;
  document.getElementById('recFrameCount').textContent = recorder.currentFrames.length;
  document.getElementById('recArrivalCount').textContent = recorder.detectedArrivals.length;
}

function renderTrainList() {
  const container = document.getElementById('trainListContainer');
  const q = (document.getElementById('trainSearchInput').value || '').toLowerCase().trim();
  const sorted = [...state.trains]
    .filter((t) => !q || t.name.toLowerCase().includes(q))
    .sort((a, b) => Number(a.stopped) - Number(b.stopped) || a.name.localeCompare(b.name));

  container.innerHTML = sorted
    .map((tr) => {
      const sel = tr.id === state.selectedTrainId ? 'selected' : '';
      const statusTag = tr.stopped
        ? `<span class="tag" style="background:#334155;color:#cbd5e1;">${i18n.t('stopped')}</span>`
        : `<span class="tag tag-live">${i18n.t('moving')}</span>`;
      return `
        <div class="train-row ${sel}" data-train-id="${tr.id}">
          <div>
            <strong>${escapeHtml(tr.name)}</strong>
            <div style="font-size:11px; color:var(--muted);">${tr.carCount} ${i18n.t('carsUnit')}</div>
          </div>
          ${statusTag}
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.train-row').forEach((el) => {
    el.addEventListener('click', () => selectTrain(el.dataset.trainId));
  });
}

function renderSelectedTrainAndPrediction() {
  const trainBox = document.getElementById('selectedTrainBody');
  const predBox = document.getElementById('predictionBody');
  const tr = state.trains.find((t) => t.id === state.selectedTrainId);

  if (!tr) {
    trainBox.innerHTML = `<p style="color:var(--muted); font-size:13px;">${i18n.t('noTrainSelected')}</p>`;
    predBox.innerHTML = '';
    drawDelayChart([]);
    return;
  }

  const nearest = findNearestStation(tr.x, tr.z, state.network?.stations || []);
  const nearestText = nearest
    ? `${nearest.station.name} (${nearest.distance.toFixed(0)} ${i18n.t('blocksUnit')})`
    : '--';

  trainBox.innerHTML = `
    <div class="kv-grid">
      <div class="kv-box">
        <div class="k">${i18n.t('colTrain')}</div>
        <div class="v">${escapeHtml(tr.name)}</div>
      </div>
      <div class="kv-box">
        <div class="k">${i18n.t('trainState')}</div>
        <div class="v" style="color:${tr.stopped ? 'var(--muted)' : 'var(--green)'}">
          ${tr.stopped ? i18n.t('stopped') : i18n.t('moving')} (${tr.carCount} ${i18n.t('carsUnit')})
        </div>
      </div>
      <div class="kv-box">
        <div class="k">${i18n.t('trainPosition')}</div>
        <div class="v" style="font-family:monospace; font-size:12.5px;">${tr.x.toFixed(1)}, ${tr.z.toFixed(1)}</div>
      </div>
      <div class="kv-box">
        <div class="k">${i18n.t('nearestStation')}</div>
        <div class="v" style="font-size:12px;">${escapeHtml(nearestText)}</div>
      </div>
    </div>
  `;

  // Find matching timetable entry for tomorrow prediction
  const tt = recorder.timetable.find((t) => t.trainName === tr.name);
  const congIdx = computeCongestionIndex(getCurrentNetworkMetrics());
  const tomorrowDow = new Date(Date.now() + 86400000).getDay();

  const pred = predictDelay({
    trainName: tr.name,
    stationName: tt?.stationName || nearest?.station?.name || '',
    scheduledTime: tt?.scheduledTime || '08:30',
    targetDayOfWeek: tomorrowDow,
    expectedCongestion: congIdx,
    observations: recorder.observations,
  });

  const trainObs = recorder.observations.filter((o) => o.trainName === tr.name);
  drawDelayChart(trainObs);

  if (!pred.available) {
    predBox.innerHTML = `
      <div class="warn-box">
        <strong>${i18n.t('confidenceInsufficient')}</strong><br/>
        ${i18n.t('observationsCount')}: <strong>${pred.observationCount}</strong> (min 3 required).
        Record more live arrivals or select a train with historical data (e.g. EXPTL02-01, EXPTL01-01).
      </div>
    `;
    return;
  }

  const confLabel = pred.status === 'sufficient' ? i18n.t('confidenceSufficient') : i18n.t('confidenceLimited');
  const confClass = pred.status === 'sufficient' ? 'tag-low' : 'tag-med';

  predBox.innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
      <span style="font-size:12px; color:var(--muted);">${escapeHtml(pred.stationName || 'Target Station')}</span>
      <span class="tag ${confClass}">${confLabel}</span>
    </div>
    <div class="kv-grid">
      <div class="kv-box">
        <div class="k">${i18n.t('scheduledArrival')}</div>
        <div class="v">${pred.scheduledTime}</div>
      </div>
      <div class="kv-box">
        <div class="k">${i18n.t('estimatedArrival')}</div>
        <div class="v" style="color:var(--accent);">${pred.estimatedArrival}</div>
      </div>
      <div class="kv-box">
        <div class="k">${i18n.t('estimatedDelay')}</div>
        <div class="v" style="color:${pred.estimatedDelayMin >= 6 ? 'var(--red)' : pred.estimatedDelayMin >= 3 ? 'var(--yellow)' : 'var(--green)'};">
          +${pred.estimatedDelayMin} ${i18n.t('minutesUnit')}
        </div>
      </div>
      <div class="kv-box">
        <div class="k">${i18n.t('delayFrequency')}</div>
        <div class="v">${pred.delayFrequencyPct}% (n=${pred.observationCount})</div>
      </div>
    </div>
    <div style="font-size:11.5px; color:var(--muted); margin-top:8px;">
      <strong>${i18n.t('predictionFormula')}:</strong>
      Weighted mean ${pred.breakdown.baseWeightedMean}m + congestion adj ${pred.breakdown.congestionAdjustment >= 0 ? '+' : ''}${pred.breakdown.congestionAdjustment}m
      (load ${(pred.breakdown.expectedCongestion * 100).toFixed(1)}%).
    </div>
  `;
}

// Historical Delay Bar Chart on Canvas
function drawDelayChart(observations) {
  const canvas = document.getElementById('delayChartCanvas');
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  if (!observations || observations.length === 0) {
    ctx.fillStyle = '#94a3b8';
    ctx.font = '12px sans-serif';
    ctx.fillText('No historical delay observations for this train yet.', 18, h / 2);
    return;
  }

  const recent = observations.slice(-12);
  const maxDelay = Math.max(10, ...recent.map((o) => Number(o.delayMinutes) || 0));
  const padL = 32, padR = 12, padT = 16, padB = 24;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  // 6-minute DB punctuality threshold line
  const y6 = padT + plotH * (1 - 6 / maxDelay);
  ctx.strokeStyle = 'rgba(239, 68, 68, 0.7)';
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(padL, y6);
  ctx.lineTo(w - padR, y6);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#f87171';
  ctx.font = '10px monospace';
  ctx.fillText('6m', 6, y6 + 3);

  const barW = Math.max(10, (plotW / recent.length) - 6);
  recent.forEach((o, i) => {
    const val = Number(o.delayMinutes) || 0;
    const bh = (val / maxDelay) * plotH;
    const x = padL + i * (plotW / recent.length) + 3;
    const y = padT + plotH - bh;
    ctx.fillStyle = val >= 6 ? '#ef4444' : val >= 3 ? '#facc15' : '#22c55e';
    ctx.fillRect(x, y, barW, bh);

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '10px monospace';
    ctx.fillText(val.toFixed(0), x + 2, y - 3);
    ctx.fillStyle = '#64748b';
    ctx.fillText(`#${i + 1}`, x + 1, h - 7);
  });
}

// Passenger Decision View
function renderPassengerView() {
  const dow = Number(document.getElementById('passengerDaySelect').value);
  const cong = Number(document.getElementById('passengerCongSelect').value);

  const options = comparePassengerOptions({
    timetable: recorder.timetable,
    observations: recorder.observations,
    targetDayOfWeek: dow,
    expectedCongestion: cong,
  });

  const best = options.find((o) => o.isRecommended);
  const spotlight = document.getElementById('passengerSpotlight');
  if (best) {
    const p = best.prediction;
    spotlight.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
        <div>
          <span class="tag tag-live">${i18n.t('recommendedBadge')}</span>
          <h3 style="font-size:20px; margin-top:6px;">${escapeHtml(best.trainName)} — ${escapeHtml(best.serviceType || '')}</h3>
          <div style="color:var(--muted); font-size:13px;">${escapeHtml(best.route || best.stationName)}</div>
        </div>
        <div style="text-align:right;">
          <div style="font-size:26px; font-weight:900; color:var(--green);">${p.reliabilityPct}% ${i18n.t('colReliability')}</div>
          <div style="font-size:13px;">${i18n.t('scheduledArrival')} ${p.scheduledTime} → <strong>${i18n.t('estimatedArrival')} ${p.estimatedArrival}</strong> (+${p.estimatedDelayMin}m)</div>
        </div>
      </div>
      <div style="margin-top:10px; font-size:12.5px; color:#d1fae5;">
        <strong>${i18n.t('whyRecommendedTitle')}:</strong>
        Based on ${p.observationCount} historical observations, ${escapeHtml(best.trainName)} has the highest on-time rate (&lt;6m late: ${p.reliabilityPct}%) and lowest weighted expected delay (${p.breakdown.baseWeightedMean}m base + ${p.breakdown.congestionAdjustment}m congestion adjustment).
      </div>
    `;
  } else {
    spotlight.innerHTML = `<p>${i18n.t('confidenceInsufficient')}</p>`;
  }

  const tbody = document.getElementById('passengerTableBody');
  tbody.innerHTML = options
    .map((opt) => {
      const p = opt.prediction;
      const riskMap = {
        low: `<span class="tag tag-low">${i18n.t('riskLow')}</span>`,
        medium: `<span class="tag tag-med">${i18n.t('riskMedium')}</span>`,
        high: `<span class="tag tag-high">${i18n.t('riskHigh')}</span>`,
        unknown: `<span class="tag" style="background:#334155;color:#cbd5e1;">${i18n.t('riskUnknown')}</span>`,
      };
      return `
        <tr class="${opt.isRecommended ? 'recommended-row' : ''}">
          <td>
            <strong>${escapeHtml(opt.trainName)}</strong>
            ${opt.isRecommended ? ` <span class="tag tag-live">★</span>` : ''}
            <div style="font-size:11px; color:var(--muted);">${escapeHtml(opt.serviceType || '')}</div>
          </td>
          <td>${escapeHtml(opt.route || '')}<div style="font-size:11px; color:var(--muted);">${escapeHtml(opt.stationName)}</div></td>
          <td><strong>${opt.scheduledTime}</strong></td>
          <td>${p.available ? `<strong style="color:var(--accent);">${p.estimatedArrival}</strong>` : '--'}</td>
          <td>${p.available ? `+${p.estimatedDelayMin} ${i18n.t('minutesUnit')}` : '--'}</td>
          <td>${riskMap[p.riskLevel] || riskMap.unknown}</td>
          <td>${p.available ? `<strong>${p.reliabilityPct}%</strong> <span style="font-size:11px;color:var(--muted);">(n=${p.observationCount})</span>` : `<span style="color:var(--muted);">n=${p.observationCount}</span>`}</td>
        </tr>
      `;
    })
    .join('');
}

// Presentation Mode (7 Guided Steps on Minecraft Railway Network)
function enterPresentationMode() {
  switchView('dashboard');
  state.presentationActive = true;
  state.presentationStep = 0;
  document.getElementById('presOverlay').classList.add('active');
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === 'presentation'));
  renderPresentationStep();
}

function exitPresentationMode(restoreDashboardTab = true) {
  state.presentationActive = false;
  document.getElementById('presOverlay').classList.remove('active');
  map.followSelected = false;
  map.congestionHighlight = false;
  updateFollowButton();
  if (restoreDashboardTab) {
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === 'dashboard'));
  }
}

function renderPresentationStep() {
  const isZh = i18n.lang === 'zh-TW';
  const backtest = evaluateHistoricalBacktest(recorder.observations);

  const steps = [
    {
      tag: state.mode === 'live' ? 'LIVE MC8 DATA' : 'REAL MC8 SNAPSHOT',
      tagClass: 'tag-live',
      title: isZh ? '1. 真實 Minecraft Create 鐵路路網總覽' : '1. Real Minecraft Create Railway Network',
      body: isZh
        ? `直接串接現有 mc8-track.yuaner.tw 公開 API，載入真實 ${state.network?.tracks?.length?.toLocaleString() || 15064} 段軌道、${state.network?.stations?.length || 69} 座車站與 ${state.trains.length} 列列車，無須重畫虛擬路線。`
        : `Connected directly to mc8-track.yuaner.tw public API: ${state.network?.tracks?.length?.toLocaleString() || 15064} real track segments, ${state.network?.stations?.length || 69} stations, and ${state.trains.length} trains — zero manual track rebuilding.`,
      action: () => {
        map.followSelected = false;
        map.congestionHighlight = false;
        if (state.network) map.fitBounds(state.network.activeBounds);
      },
    },
    {
      tag: state.mode === 'live' ? 'LIVE TRACKING' : 'SNAPSHOT / REPLAY',
      tagClass: 'tag-live',
      title: isZh ? '2. 鎖定並追蹤指標列車 (EXPTL02-01)' : '2. Follow Selected Train (EXPTL02-01)',
      body: isZh
        ? '點擊並追蹤 8 節編組的 EXPTL02-01 主力列車，即時監控座標、運行狀態與鄰近車站（主世界重生點車站）。'
        : 'Lock camera onto 8-car express train EXPTL02-01, inspecting live coordinates, motion state, and proximity to Overworld Spawn Central Station.',
      action: () => {
        const target = state.trains.find((t) => t.name === 'EXPTL02-01') || state.trains[0];
        if (target) {
          selectTrain(target.id);
          map.followSelected = true;
          map.focusOnPoint(target.x, target.z, 1.35);
          updateFollowButton();
        }
      },
    },
    {
      tag: 'SIMULATED DEMO REPLAY',
      tagClass: 'tag-sim',
      title: isZh ? '3. 重現號誌閉塞延誤事件' : '3. Observe Recorded/Simulated Signal Delay',
      body: isZh
        ? '切換至離線示範回放（確保課堂不斷線）：第 13–25 幀中，EXPTL02-01 於主世界重生點車站南側受阻於紅燈閉塞區間，被迫停等造成誤點。'
        : 'Switching to offline demo replay: during frames 13–25, EXPTL02-01 is held at a red signal block south of Spawn Central Station, accumulating arrival delay.',
      action: () => {
        if (state.demoSession) {
          startReplaySession(state.demoSession);
          state.replayIndex = 16;
          applyReplayFrame(16);
          const target = state.trains.find((t) => t.name === 'EXPTL02-01');
          if (target) {
            selectTrain(target.id);
            map.focusOnPoint(target.x, target.z, 1.8);
          }
        }
      },
    },
    {
      tag: 'CONGESTION ANALYSIS',
      tagClass: 'tag-sim',
      title: isZh ? '4. 壅塞連鎖效應與號誌閉塞機制' : '4. How Congestion Cascades Across Trains',
      body: isZh
        ? '當主線佔用閉塞與紅燈號誌比例上升（圖中紅色警示光環），後方列車必須在閉塞邊界減速停等，使延誤擴散至後續班次——與德國鐵路高負荷幹線原理一致。'
        : 'As occupied blocks and red signals spike (highlighted in red), following trains must hold at block boundaries—propagating delays downstream just like congested real-world DB corridors.',
      action: () => {
        map.congestionHighlight = true;
        map.requestRender();
      },
    },
    {
      tag: 'TOMORROW ESTIMATE',
      tagClass: 'tag-future',
      title: isZh ? '5. 透明統計模型預測明日誤點' : '5. Statistical Delay Prediction for Tomorrow',
      body: isZh
        ? '右側面板顯示 EXPTL02-01 明日預估誤點、預估抵達時間與歷史誤點率（採用 DB 6 分鐘準點標準）。全程為可解釋統計公式，不依賴付費 AI API。'
        : 'The sidebar computes tomorrow’s estimated delay, arrival time, and historical delay frequency (using DB’s 6-minute threshold) via transparent weighted statistics—no black-box AI.',
      action: () => {
        map.congestionHighlight = false;
        renderSelectedTrainAndPrediction();
      },
    },
    {
      tag: 'BACKTEST VALIDATION',
      tagClass: 'tag-rec',
      title: isZh ? '6. 歷史預測 vs 實際結果驗證' : '6. Historical Predictions vs Recorded Outcomes',
      body: isZh
        ? `以留一法交叉驗證（Leave-One-Out）檢驗歷史觀測資料：共驗證 ${backtest.count} 筆紀錄，平均絕對誤差 (MAE) 為 ${backtest.mae ?? '--'} 分鐘，並可切換至「旅客選車建議」推薦最準點班次。`
        : `Leave-one-out validation across ${backtest.count} historical observations achieves a Mean Absolute Error (MAE) of ${backtest.mae ?? '--'} min. Passengers can compare options before booking.`,
      action: () => {},
    },
    {
      tag: 'REPLAY READY',
      tagClass: 'tag-rec',
      title: isZh ? '7. 一鍵重播與課堂互動展示' : '7. One-Click Demo Replay',
      body: isZh
        ? '點擊下方「重播延誤示範」即可即時重播完整延誤過程，或隨時切回「即時伺服器」展示真實運作中的 MC8 鐵路網路！'
        : 'Click "Replay Delay Demo" below to loop the full congestion event, or switch back to Live Server anytime to inspect real-time MC8 operations.',
      action: () => {},
    },
  ];

  const cur = steps[state.presentationStep];
  document.getElementById('presStepCounter').textContent = `Step ${state.presentationStep + 1} / ${steps.length}`;
  const tagEl = document.getElementById('presDataTag');
  tagEl.textContent = cur.tag;
  tagEl.className = `tag ${cur.tagClass}`;
  document.getElementById('presStepTitle').textContent = cur.title;
  document.getElementById('presStepBody').textContent = cur.body;
  document.getElementById('btnPresPrev').disabled = state.presentationStep === 0;
  document.getElementById('btnPresNext').disabled = state.presentationStep === steps.length - 1;

  cur.action();
}

function renderTimetableModal() {
  const list = document.getElementById('timetableList');
  list.innerHTML = recorder.timetable
    .map(
      (t) => `
      <div class="train-row" style="margin-bottom:6px; cursor:default;">
        <div>
          <strong>${escapeHtml(t.trainName)}</strong> @ <strong>${escapeHtml(t.scheduledTime)}</strong>
          <div style="font-size:11.5px; color:var(--muted);">${escapeHtml(t.stationName)}</div>
        </div>
        <button class="btn btn-danger" data-del-tt="${t.id}" style="padding:3px 8px;">✕</button>
      </div>
    `
    )
    .join('');

  list.querySelectorAll('[data-del-tt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      recorder.deleteTimetableEntry(btn.dataset.delTt);
      renderTimetableModal();
      renderSelectedTrainAndPrediction();
      renderPassengerView();
    });
  });
}

function downloadTextFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

init();
