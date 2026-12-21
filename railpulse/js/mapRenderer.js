// High-performance HTML5 Canvas 2D Railway Network Renderer
// Renders 15,000+ Create Track Map straight & cubic Bézier track segments smoothly with pan/zoom,
// signal states, occupied blocks, stations, multi-car trains, and follow-train camera mode.

export class RailwayMapRenderer {
  constructor(canvas, callbacks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelectTrain = callbacks.onSelectTrain || (() => {});
    this.onSelectStation = callbacks.onSelectStation || (() => {});

    this.network = null;
    this.trains = [];
    this.signals = [];
    this.blocks = null;
    this.selectedTrainId = null;
    this.followSelected = false;
    this.congestionHighlight = false;

    this.layers = {
      signals: true,
      blocks: true,
      stations: true,
    };

    // Camera state in Minecraft world coordinates (X right, Z down)
    this.camX = 7500;
    this.camZ = -9500;
    this.zoom = 0.25; // pixels per Minecraft block

    // Interaction state
    this._dragging = false;
    this._dragMoved = false;
    this._lastMouseX = 0;
    this._lastMouseY = 0;

    // Pre-bucketed track Path2D for ultra-fast drawing (created once per network load)
    this._trackPath = null;
    this._rafPending = false;

    this._bindEvents();
    this._resizeObserver = new ResizeObserver(() => {
      requestAnimationFrame(() => this.resize());
    });
    this._resizeObserver.observe(canvas.parentElement || canvas);
    this.resize();
  }

  _bindEvents() {
    this.canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = this.canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const worldBefore = this.screenToWorld(mx, my);

      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      this.zoom = Math.max(0.03, Math.min(8.0, this.zoom * factor));

      // Keep cursor anchored on same world point
      const worldAfter = this.screenToWorld(mx, my);
      this.camX += worldBefore.x - worldAfter.x;
      this.camZ += worldBefore.z - worldAfter.z;
      this.requestRender();
    }, { passive: false });

    this.canvas.addEventListener('mousedown', (e) => {
      this._dragging = true;
      this._dragMoved = false;
      this._lastMouseX = e.clientX;
      this._lastMouseY = e.clientY;
      this.canvas.style.cursor = 'grabbing';
    });

    window.addEventListener('mousemove', (e) => {
      if (!this._dragging) return;
      const dx = e.clientX - this._lastMouseX;
      const dy = e.clientY - this._lastMouseY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        this._dragMoved = true;
        this.followSelected = false;
      }
      this.camX -= dx / this.zoom;
      this.camZ -= dy / this.zoom;
      this._lastMouseX = e.clientX;
      this._lastMouseY = e.clientY;
      this.requestRender();
    });

    window.addEventListener('mouseup', () => {
      if (!this._dragging) return;
      this._dragging = false;
      this.canvas.style.cursor = 'grab';
    });

    this.canvas.addEventListener('click', (e) => {
      if (this._dragMoved) return;
      const rect = this.canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      this._handleHitTest(mx, my);
    });
  }

  _handleHitTest(mx, my) {
    // 1. Check trains first (18px hit radius)
    let bestTrain = null;
    let bestDist = 20;
    for (const tr of this.trains) {
      const pt = this.worldToScreen(tr.x, tr.z);
      const d = Math.hypot(pt.x - mx, pt.y - my);
      if (d < bestDist) {
        bestDist = d;
        bestTrain = tr;
      }
    }
    if (bestTrain) {
      this.selectedTrainId = bestTrain.id;
      this.onSelectTrain(bestTrain);
      this.requestRender();
      return;
    }

    // 2. Check stations (14px hit radius)
    if (this.network && this.layers.stations) {
      let bestStation = null;
      let bestSDist = 16;
      for (const st of this.network.stations) {
        const pt = this.worldToScreen(st.x, st.z);
        const d = Math.hypot(pt.x - mx, pt.y - my);
        if (d < bestSDist) {
          bestSDist = d;
          bestStation = st;
        }
      }
      if (bestStation) {
        this.onSelectStation(bestStation);
      }
    }
  }

  resize() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(300, parent.clientWidth);
    const h = Math.max(300, parent.clientHeight);
    this.width = w;
    this.height = h;
    this.canvas.width = Math.floor(w * dpr);
    this.canvas.height = Math.floor(h * dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.requestRender();
  }

  setNetwork(network) {
    this.network = network;
    // Build single Path2D for all 15,064 tracks (2-point lines & 4-point cubic Béziers)
    const p = new Path2D();
    for (const trk of network.tracks) {
      const pts = trk.path;
      if (!pts || pts.length < 2) continue;
      if (pts.length === 2) {
        p.moveTo(pts[0].x, pts[0].z);
        p.lineTo(pts[1].x, pts[1].z);
      } else if (pts.length === 4) {
        p.moveTo(pts[0].x, pts[0].z);
        p.bezierCurveTo(pts[1].x, pts[1].z, pts[2].x, pts[2].z, pts[3].x, pts[3].z);
      } else {
        p.moveTo(pts[0].x, pts[0].z);
        for (let i = 1; i < pts.length; i++) p.lineTo(pts[i].x, pts[i].z);
      }
    }
    this._trackPath = p;
    this.fitBounds(network.activeBounds);
  }

  setLiveData({ trains, signals, blocks }) {
    if (trains) this.trains = trains;
    if (signals) this.signals = signals;
    if (blocks) this.blocks = blocks;

    if (this.followSelected && this.selectedTrainId) {
      const tr = this.trains.find((t) => t.id === this.selectedTrainId);
      if (tr) {
        this.camX = tr.x;
        this.camZ = tr.z;
      }
    }
    this.requestRender();
  }

  fitBounds(bounds) {
    if (!bounds || !this.width || !this.height) return;
    const bw = Math.max(100, bounds.maxX - bounds.minX);
    const bh = Math.max(100, bounds.maxZ - bounds.minZ);
    this.camX = (bounds.minX + bounds.maxX) / 2;
    this.camZ = (bounds.minZ + bounds.maxZ) / 2;
    const padding = 0.86;
    this.zoom = Math.max(0.03, Math.min(4.0, Math.min((this.width * padding) / bw, (this.height * padding) / bh)));
    this.requestRender();
  }

  focusOnPoint(x, z, targetZoom = 1.4) {
    this.camX = x;
    this.camZ = z;
    if (targetZoom) this.zoom = Math.max(0.05, Math.min(6.0, targetZoom));
    this.requestRender();
  }

  zoomBy(factor) {
    this.zoom = Math.max(0.03, Math.min(8.0, this.zoom * factor));
    this.requestRender();
  }

  worldToScreen(wx, wz) {
    return {
      x: (wx - this.camX) * this.zoom + this.width / 2,
      y: (wz - this.camZ) * this.zoom + this.height / 2,
    };
  }

  screenToWorld(sx, sy) {
    return {
      x: (sx - this.width / 2) / this.zoom + this.camX,
      z: (sy - this.height / 2) / this.zoom + this.camZ,
    };
  }

  requestRender() {
    if (this._rafPending) return;
    this._rafPending = true;
    requestAnimationFrame(() => {
      this._rafPending = false;
      this.render();
    });
  }

  render() {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    if (!w || !h) return;

    // 1. Background
    ctx.fillStyle = '#0b1220';
    ctx.fillRect(0, 0, w, h);

    // 2. Subtle coordinate grid
    this._drawGrid(ctx, w, h);

    // 3. World-space transform for tracks & blocks
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.scale(this.zoom, this.zoom);
    ctx.translate(-this.camX, -this.camZ);

    // Base tracks
    if (this._trackPath) {
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = Math.max(1.3 / this.zoom, 1.8);
      ctx.lineCap = 'round';
      ctx.stroke(this._trackPath);

      ctx.strokeStyle = '#64748b';
      ctx.lineWidth = Math.max(0.7 / this.zoom, 0.7);
      ctx.stroke(this._trackPath);
    }

    // Active occupied / reserved signal blocks
    if (this.layers.blocks && this.blocks && this.blocks.activeBlocks) {
      for (const blk of this.blocks.activeBlocks) {
        ctx.beginPath();
        for (const seg of blk.segments) {
          const pts = seg.path;
          if (!pts || pts.length < 2) continue;
          if (pts.length === 2) {
            ctx.moveTo(pts[0].x, pts[0].z);
            ctx.lineTo(pts[1].x, pts[1].z);
          } else if (pts.length === 4) {
            ctx.moveTo(pts[0].x, pts[0].z);
            ctx.bezierCurveTo(pts[1].x, pts[1].z, pts[2].x, pts[2].z, pts[3].x, pts[3].z);
          }
        }
        ctx.strokeStyle = blk.occupied ? '#ef4444' : '#f59e0b';
        ctx.lineWidth = Math.max(3.2 / this.zoom, 3.0);
        ctx.stroke();
      }
    }

    ctx.restore();

    // 4. Screen-space overlays (crisp symbols & readable typography at any zoom)
    // Signals
    if (this.layers.signals && this.signals.length > 0 && this.zoom >= 0.08) {
      const r = this.zoom > 0.6 ? 3.5 : 2.3;
      for (const sg of this.signals) {
        const pt = this.worldToScreen(sg.x, sg.z);
        if (pt.x < -10 || pt.x > w + 10 || pt.y < -10 || pt.y > h + 10) continue;
        ctx.fillStyle = sg.state === 'RED' ? '#ef4444' : sg.state === 'YELLOW' ? '#facc15' : '#22c55e';
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, sg.state === 'RED' ? r + 0.8 : r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Stations
    if (this.layers.stations && this.network) {
      const drawnLabels = [];
      ctx.font = '600 12px "Inter", "Noto Sans TC", sans-serif';
      for (const st of this.network.stations) {
        const pt = this.worldToScreen(st.x, st.z);
        if (pt.x < -40 || pt.x > w + 40 || pt.y < -40 || pt.y > h + 40) continue;

        // Station diamond marker
        ctx.fillStyle = st.isNamed ? '#38bdf8' : '#94a3b8';
        ctx.strokeStyle = '#0f172a';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.rect(pt.x - 4, pt.y - 4, 8, 8);
        ctx.fill();
        ctx.stroke();

        // Draw non-overlapping labels (prioritize named stations; show coord stations when zoomed in)
        if (st.isNamed || this.zoom > 0.65) {
          const tooClose = drawnLabels.some((l) => Math.abs(l.x - pt.x) < 120 && Math.abs(l.y - pt.y) < 18);
          if (!tooClose) {
            drawnLabels.push({ x: pt.x, y: pt.y });
            const label = st.name.length > 22 ? st.name.slice(0, 21) + '…' : st.name;
            const tw = ctx.measureText(label).width;
            ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
            ctx.fillRect(pt.x + 7, pt.y - 10, tw + 8, 17);
            ctx.fillStyle = st.isNamed ? '#e0f2fe' : '#cbd5e1';
            ctx.fillText(label, pt.x + 11, pt.y + 3);
          }
        }
      }
    }

    // Trains (cars + marker + label)
    for (const tr of this.trains) {
      const isSelected = tr.id === this.selectedTrainId;
      const pt = this.worldToScreen(tr.x, tr.z);
      if (pt.x < -60 || pt.x > w + 60 || pt.y < -60 || pt.y > h + 60) continue;

      // Draw multi-car body when zoomed in enough
      if (this.zoom > 0.25 && Array.isArray(tr.cars)) {
        ctx.strokeStyle = isSelected ? '#fde047' : tr.stopped ? '#94a3b8' : '#22d3ee';
        ctx.lineWidth = isSelected ? 6 : 4;
        ctx.lineCap = 'round';
        for (const car of tr.cars) {
          const p1 = car.leading?.location;
          const p2 = car.trailing?.location;
          if (!p1 || !p2) continue;
          const s1 = this.worldToScreen(p1.x, p1.z);
          const s2 = this.worldToScreen(p2.x, p2.z);
          ctx.beginPath();
          ctx.moveTo(s1.x, s1.y);
          ctx.lineTo(s2.x, s2.y);
          ctx.stroke();
        }
      }

      // Congestion halo during presentation congestion step or selected train
      if (isSelected) {
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 16, 0, Math.PI * 2);
        ctx.fillStyle = this.congestionHighlight ? 'rgba(239, 68, 68, 0.28)' : 'rgba(250, 204, 21, 0.24)';
        ctx.fill();
        ctx.strokeStyle = this.congestionHighlight ? '#ef4444' : '#facc15';
        ctx.lineWidth = 2;
        ctx.stroke();
      }

      // Train dot
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, isSelected ? 7.5 : 5.5, 0, Math.PI * 2);
      ctx.fillStyle = isSelected ? '#facc15' : tr.stopped ? '#64748b' : '#06b6d4';
      ctx.fill();
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 2;
      ctx.stroke();

      // Train badge label
      ctx.font = isSelected ? '700 13px "Inter", "Noto Sans TC", sans-serif' : '600 11px "Inter", "Noto Sans TC", sans-serif';
      const label = tr.name;
      const tw = ctx.measureText(label).width;
      const bx = pt.x - tw / 2 - 5;
      const by = pt.y - (isSelected ? 28 : 22);
      ctx.fillStyle = isSelected ? '#facc15' : tr.stopped ? 'rgba(30, 41, 59, 0.9)' : 'rgba(8, 145, 178, 0.92)';
      ctx.fillRect(bx, by, tw + 10, 17);
      ctx.fillStyle = isSelected ? '#0f172a' : '#f8fafc';
      ctx.fillText(label, bx + 5, by + 12.5);
    }

    // Scale indicator bottom-left
    this._drawScaleBar(ctx, w, h);
  }

  _drawGrid(ctx, w, h) {
    const stepWorld = this.zoom > 1.2 ? 50 : this.zoom > 0.3 ? 250 : 1000;
    const tl = this.screenToWorld(0, 0);
    const br = this.screenToWorld(w, h);
    const startX = Math.floor(tl.x / stepWorld) * stepWorld;
    const startZ = Math.floor(tl.z / stepWorld) * stepWorld;

    ctx.strokeStyle = 'rgba(51, 65, 85, 0.25)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = startX; x <= br.x; x += stepWorld) {
      const sx = this.worldToScreen(x, 0).x;
      ctx.moveTo(sx, 0);
      ctx.lineTo(sx, h);
    }
    for (let z = startZ; z <= br.z; z += stepWorld) {
      const sy = this.worldToScreen(0, z).y;
      ctx.moveTo(0, sy);
      ctx.lineTo(w, sy);
    }
    ctx.stroke();
  }

  _drawScaleBar(ctx, w, h) {
    const targetPx = 90;
    const rawBlocks = targetPx / this.zoom;
    const niceSteps = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000];
    const blocks = niceSteps.find((s) => s >= rawBlocks) || 5000;
    const px = blocks * this.zoom;

    ctx.fillStyle = 'rgba(15, 23, 42, 0.78)';
    ctx.fillRect(14, h - 38, px + 24, 24);
    ctx.strokeStyle = '#94a3b8';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(24, h - 22);
    ctx.lineTo(24 + px, h - 22);
    ctx.stroke();
    ctx.fillStyle = '#e2e8f0';
    ctx.font = '600 11px monospace';
    ctx.fillText(`${blocks} blocks`, 24, h - 26);
  }
}
