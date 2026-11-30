/**
 * Kirk Hill Wind Farm SCADA card.
 *
 * Renders a single-line SCADA-style diagram: 8 turbines feeding a site
 * collection bus, through a step-up transformer, into the national grid.
 * Each turbine shows live power, colour-coded status, last-status time,
 * today's generation and rotor speed. Flow dots animate at a speed
 * proportional to the power being transferred.
 *
 * Card type: custom:kirkhill-wind-scada
 *
 * Replace "@VERSION@" with the current release version before shipping; this
 * is done automatically by scripts/version_sync.py.
 */
const KIRKHILL_WIND_SCADA_VERSION = "4.19.2";
class KirkHillWindScada extends HTMLElement {
  static get VIEWBOX() {
    return { w: 1240, h: 1300, wMin: 900, wMax: 2200, hMin: 700, hMax: 1900 };
  }

  static get DESIGN_W() {
    return 1240;
  }

  static get MAX_ZOOM() {
    return 6;
  }

  static get MIN_ZOOM() {
    return 0.5;
  }

  static get TAP_MOVE_PX() {
    return 8;
  }

  static get DOUBLE_TAP_MS() {
    return 300;
  }

  static get STATUS() {
    return {
      running: { label: "RUNNING", class: "status-running", color: "var(--khscada-success-color)" },
      ready: { label: "READY", class: "status-ready", color: "var(--khscada-accent-color)" },
      starting: { label: "STARTING", class: "status-starting", color: "var(--khscada-warn-color)" },
      curtailed: { label: "CURTAILED", class: "status-curtailed", color: "var(--khscada-warn-color)" },
      no_wind: { label: "NO WIND", class: "status-no-wind", color: "var(--khscada-accent-color)" },
      stopped: { label: "STOPPED", class: "status-stopped", color: "var(--khscada-disabled-color)" },
      fault_thermal: { label: "THERMAL FAULT", class: "status-fault", color: "var(--khscada-error-color)" },
      fault_electrical: { label: "ELEC FAULT", class: "status-fault", color: "var(--khscada-error-color)" },
      maintenance: { label: "MAINTENANCE", class: "status-maintenance", color: "var(--khscada-accent-color)" },
      unavailable: { label: "UNAVAILABLE", class: "status-unavailable", color: "var(--khscada-disabled-color)" },
      unknown: { label: "UNKNOWN", class: "status-unknown", color: "var(--khscada-disabled-color)" },
    };
  }

  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._values = new Map();
    this._vbW = KirkHillWindScada.VIEWBOX.w;
    this._vbH = KirkHillWindScada.VIEWBOX.h;
    this._aspect = this._vbW / this._vbH;
    this._turbineEntities = new Map();
    this._zoom = { k: 1, tx: 0, ty: 0 };
    this._fitRaf = null;
    this._updateRaf = null;
  }

  connectedCallback() {
    if (this.config && !this.shadowRoot.innerHTML.trim()) this._render();
    if (!this._ro) {
      this._ro = new ResizeObserver(() => this._fit());
      this._ro.observe(this);
    }
  }

  disconnectedCallback() {
    if (this._ro) {
      this._ro.disconnect();
      this._ro = null;
    }
    if (this._fitRaf) { cancelAnimationFrame(this._fitRaf); this._fitRaf = null; }
    if (this._updateRaf) { cancelAnimationFrame(this._updateRaf); this._updateRaf = null; }
    if (this._mousePan) this._mousePan = null;
    document.removeEventListener("mousemove", this._onMouseMove);
    document.removeEventListener("mouseup", this._onMouseUp);
  }

  setConfig(config) {
    if (!config || !Array.isArray(config.turbines) || config.turbines.length === 0) {
      throw new Error("turbines must be a non-empty array");
    }
    this.config = { title: "", ...config };
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    if (this.config && !this._updateRaf) {
      this._updateRaf = requestAnimationFrame(() => {
        this._updateRaf = null;
        this._update();
      });
    }
  }

  getCardSize() {
    return 9;
  }

  getGridOptions() {
    return { columns: 12, rows: 12, min_rows: 8, max_rows: 16 };
  }

  // ---- global timeframe control -----------------------------------------

  _TIME_RANGES() {
    return [
      { key: "6h", label: "6H", ms: 6 * 3600 * 1000 },
      { key: "12h", label: "12H", ms: 12 * 3600 * 1000 },
      { key: "1d", label: "24H", ms: 24 * 3600 * 1000 },
      { key: "1w", label: "1W", ms: 7 * 24 * 3600 * 1000 },
      { key: "1m", label: "1M", ms: 30 * 24 * 3600 * 1000 },
      { key: "6m", label: "6M", ms: 180 * 24 * 3600 * 1000 },
      { key: "1y", label: "1Y", ms: 365 * 24 * 3600 * 1000 },
    ];
  }

  _modalTime(key) {
    if (!this._modalTimeRanges) this._modalTimeRanges = {};
    if (!this._modalTimeRanges[key]) this._modalTimeRanges[key] = "1d";
    return this._modalTimeRanges[key];
  }

  _timeRangeWindow(key) {
    const rk = this._modalTime(key);
    const found = this._TIME_RANGES().find(r => r.key === rk);
    return found ? found : this._TIME_RANGES()[2];
  }

  _turbineModalKey(tid) {
    return `turbine__${tid}`;
  }

  _setModalTimeRange(key, rangeKey) {
    if (!this._modalTimeRanges) this._modalTimeRanges = {};
    this._modalTimeRanges[key] = rangeKey;
    this.shadowRoot.querySelectorAll(`.time-range-bar[data-key="${key}"]`).forEach(bar => {
      bar.querySelectorAll("[data-range]").forEach(btn => {
        btn.classList.toggle("active", btn.getAttribute("data-range") === rangeKey);
      });
    });
  }

  _modalTimeRangeHTML(key) {
    const active = this._modalTime(key);
    return `
      <div class="time-range-bar modal-time-range" data-key="${key}">
        <span class="time-range-label">Chart timeframe</span>
        ${this._TIME_RANGES().map(r =>
          `<button class="time-range-btn${r.key === active ? " active" : ""}" data-range="${r.key}">${r.label}</button>`
        ).join("")}
      </div>`;
  }

  _bindModalTimeRange(key, refresh) {
    this.shadowRoot.querySelectorAll(`.time-range-bar[data-key="${key}"] button[data-range]`).forEach(btn => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const rk = btn.getAttribute("data-range");
        if (rk === this._modalTime(key)) return;
        this._setModalTimeRange(key, rk);
        this._updateModalChartLabel(key);
        if (refresh) refresh();
      });
    });
  }

  _updateModalChartLabel(key) {
    const range = this._timeRangeWindow(key);
    this.shadowRoot.querySelectorAll(`.time-range-bar[data-key="${key}"] .time-range-label`).forEach(l => {
      l.textContent = `Chart timeframe`;
    });
    const titles = this.shadowRoot.querySelectorAll(`.td-charts[data-key="${key}"] > h3`);
    titles.forEach(t => { t.textContent = `Historical Data (${range.label})`; });
  }

  // ---- value helpers ----------------------------------------------------

  _num(entityId) {
    const s = this._hass?.states?.[entityId]?.state;
    if (s === undefined || s === null || s === "" || s === "unavailable") return null;
    const n = parseFloat(String(s).replace(",", ""));
    return Number.isFinite(n) ? n : null;
  }

  _str(entityId) {
    return this._hass?.states?.[entityId]?.state ?? "";
  }

  _attr(entityId, key) {
    return this._hass?.states?.[entityId]?.attributes?.[key];
  }

  _isStale(entityId) {
    return this._attr(entityId, "data_stale") === true;
  }

  _setCellTone(el, entityId, force = null) {
    // The ROI panel's colour language, applied to measured data:
    //   green — a fresh API measurement, or an exact sum of them;
    //   amber — a derived or assumed figure: force="derived", the API's
    //           approximation when yearly frames are missing, or restored
    //           cache before the first fetch lands;
    //   red   — last-known data after a failed refresh, kept stronger than
    //           amber exactly as before (hidden numbers help nobody).
    if (!el) return;
    const source = this._attr(entityId, "generation_source");
    if (this._isStale(entityId)) {
      el.style.fill = "var(--khscada-error-color)";
      el.style.opacity = "1";
      return;
    }
    if (
      force === "derived"
      || source === "restored"
      || source === "api_alltime_missing_years"
    ) {
      el.style.fill = "var(--khscada-warn-color, #ffb300)";
      el.style.opacity = "1";
      return;
    }
    el.style.fill = "var(--success-color, #4caf50)";
    el.style.opacity = "1";
  }

  _fmt(n, decimals = 1) {
    if (n === null || n === undefined || !Number.isFinite(n)) return "—";
    const s = n.toLocaleString(undefined, {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
    // Strip trailing zeros after decimal point (e.g. "617.0" → "617")
    return decimals > 0 ? s.replace(/\.?0+$/, "") : s;
  }

  _scaleKwh(kwh) {
    if (kwh === null || kwh === undefined || !Number.isFinite(kwh)) {
      return { value: "—", unit: "kWh" };
    }
    if (Math.abs(kwh) >= 1e6) return { value: this._fmt(kwh / 1e6), unit: "GWh" };
    if (Math.abs(kwh) >= 1e3) return { value: this._fmt(kwh / 1e3), unit: "MWh" };
    return { value: this._fmt(kwh, 0), unit: "kWh" };
  }

  _powerText(kw) {
    if (kw === null || kw === undefined || !Number.isFinite(kw)) {
      return { value: "—", unit: "" };
    }
    // The owner's export is tiny (sub-kW), so fall back to watts below 1 kW.
    if (Math.abs(kw) < 1) return { value: this._fmt(kw * 1000, 0), unit: "W" };
    return { value: this._fmt(kw, 1), unit: "kW" };
  }

  _fmtTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return this._escape(iso);
    return d.toLocaleString(undefined, {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  _statusFor(stateText, category) {
    const key = (category && KirkHillWindScada.STATUS[category]) ? category : this._guessStatus(stateText);
    return { key, ...(KirkHillWindScada.STATUS[key] || KirkHillWindScada.STATUS.unknown) };
  }

  _guessStatus(stateText) {
    const s = stateText || "";
    if (s === "unavailable") return "unavailable";
    if (s.includes("operation")) return "running";
    if (s.includes("operational")) return "ready";
    if (s.includes("starting")) return "starting";
    if (s.includes("bird and bat")) return "curtailed";
    if (s.includes("Lack of wind")) return "no_wind";
    if (s.includes("temperature")) return "fault_thermal";
    if (s.includes("switched off") || s.includes("event management")) return "stopped";
    if (s.includes("Pulse inhibit")) return "fault_electrical";
    if (s.includes("Calibration")) return "maintenance";
    if (s.toLowerCase().includes("fault")) return "fault_electrical";
    return "unknown";
  }

  _dotDur(powerKw, lineLength) {
    const p = powerKw ?? 0;
    if (p < 1) return null; // no flow
    // Use a square-root curve so low power gets more visual spread:
    // 0 kW → 26s, ~500 kW → ~15s, 2400 kW → 2.5s.
    const ratio = Math.min(p / 2400, 1);
    const base = 2.5 + (1 - Math.sqrt(ratio)) * 23.5;
    const len = lineLength > 0 ? lineLength : 250;
    const t = Math.max(1.5, Math.min(60, base * (len / 250)));
    return `${t.toFixed(2)}s`;
  }

  _escape(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ---- render -----------------------------------------------------------

  _render() {
    if (!this.config || !this.shadowRoot) return;
    const vb = KirkHillWindScada.VIEWBOX;
    const layout = this._layout();
    const header = this.config.title ? ` header="${this._escape(this.config.title)}"` : "";
    const { turbinesHtml, linesHtml, dotsHtml } = this._buildStatic(layout);
    this.shadowRoot.innerHTML = `
      <style>${this._styles()}</style>
      <ha-card${header}>
        <div class="shell">
          <svg viewBox="0 0 ${layout.W} ${layout.H}" style="--khscada-fs: ${Math.min(1, layout.scaleX).toFixed(3)}" role="img" aria-label="Wind farm SCADA diagram">
            <defs>
              <pattern id="khscada-grid" width="40" height="40" patternUnits="userSpaceOnUse">
                <path d="M 40 0 L 0 0 0 40" fill="none" stroke="rgba(100,116,139,0.25)" stroke-width="1"/>
              </pattern>
              <marker id="khscada-arrow" viewBox="0 0 10 10" refX="9" refY="5"
                      markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--khscada-accent-color)"/>
              </marker>

            </defs>
            <rect class="bg" x="0" y="0" width="${layout.W}" height="${layout.H}" fill="url(#khscada-grid)"/>
            <g data-zoom="wrap" transform="translate(0 0) scale(1)">
              ${linesHtml}
              ${dotsHtml}
              ${turbinesHtml}
              ${this._buildBus(layout)}
              ${this._buildTransformer(layout)}
              ${this._buildGrid(layout)}
              ${this._buildHeaderChips(layout)}
            </g>
          </svg>
        </div>
      </ha-card>
    `;
    this._bindClicks();
    this._bindZoom();
    this._update();
  }

  _bindClicks() {
    const svg = this.shadowRoot.querySelector("svg");
    if (!svg) return;
    if (this._boundClick) svg.removeEventListener("click", this._boundClick);
    this._boundClick = (ev) => {
      const resetBtn = ev.target.closest('[data-zoom-reset="btn"]');
      if (resetBtn) {
        this._zoomReset();
        return;
      }
      const roiPanel = ev.target.closest("[data-roi-panel='group']");
      if (roiPanel) {
        this._openRoiDetail();
        return;
      }
      const site = ev.target.closest("[data-site-gen='panel']");
      if (site) { this._openSiteDetail(); return; }
      const owner = ev.target.closest("[data-user-gen='panel']");
      if (owner) { this._openOwnerDetail(); return; }
      const windPanel = ev.target.closest("[data-wind='panel']");
      if (windPanel) { this._openWindDetail(); return; }
      const gridPanel = ev.target.closest("[data-grid='panel']");
      if (gridPanel) { this._openGridDetail(); return; }
      const apiPill = ev.target.closest("[data-api='indicator']");
      if (apiPill) { this._openApiDetail(); return; }
      const alarmPill = ev.target.closest("[data-alarm='indicator']");
      if (alarmPill) { this._openTurbineStatus(); return; }
      const g = ev.target.closest("g.turbine");
      if (!g) return;
      this._openTurbine(g);
    };
    svg.addEventListener("click", this._boundClick);
  }

  _openTurbine(g) {
    const key = g.getAttribute("data-turbine");
    const turbine = this.config.turbines.find(t => (t.id || `T${this.config.turbines.indexOf(t) + 1}`) === key);
    if (!turbine) return;

    // Open custom detailed modal with historical charts
    this._showTurbineDetailModal(turbine);
  }

  _showTurbineDetailModal(turbine) {
    const hass = this._hass;
    const tid = turbine.id;
    const stateText = this._str(turbine.state_entity);
    const status = this._statusFor(stateText, this._attr(turbine.state_entity, "status_category"));

    const power = this._num(turbine.power_entity);
    const cf = this._num(turbine.capacity_entity);
    const wind = this._num(turbine.wind_speed_entity);
    const rotor = this._num(turbine.rotor_entity);
    const genToday = this._num(turbine.generation_today_entity);
    const genScaled = this._scaleKwh(genToday);
    const powerText = this._powerText(power);

    const statusStarted = this._attr(turbine.state_entity, "status_started_at");
    const stateStarted = this._attr(turbine.state_entity, "state_started_at");
    const lat = this._attr(turbine.state_entity, "latitude");
    const lon = this._attr(turbine.state_entity, "longitude");
    const coords = (lat != null && lon != null) ? `${lat}, ${lon}` : null;

    const modal = document.createElement("div");
    modal.className = "turbine-detail-modal";
    modal.innerHTML = `
      <div class="modal-backdrop" data-close="backdrop"></div>
      <div class="modal-content">
        <div class="modal-header">
          <h2>${this._escape(tid)} \u2014 Turbine Detail</h2>
          <button class="modal-close" data-close="close" aria-label="Close">\u2715</button>
        </div>
        <div class="modal-body">
          <div class="td-section td-live">
            <div class="td-status-badge" style="--badge-color: ${status.color}">
              <span class="td-status-dot"></span>${status.label}
            </div>
            <div class="td-kpi-grid">
              <div class="td-kpi"><span class="td-kpi-label">Power</span><span class="td-kpi-value">${powerText.value}</span><span class="td-kpi-unit">${powerText.unit}</span></div>
              <div class="td-kpi"><span class="td-kpi-label">Capacity</span><span class="td-kpi-value">${cf !== null ? this._fmt(cf) : "\u2014"}</span><span class="td-kpi-unit">%</span></div>
              <div class="td-kpi"><span class="td-kpi-label">Wind</span><span class="td-kpi-value">${wind !== null ? this._fmt(wind) : "\u2014"}</span><span class="td-kpi-unit">m/s</span></div>
              <div class="td-kpi"><span class="td-kpi-label">Rotor</span><span class="td-kpi-value">${rotor !== null ? this._fmt(rotor) : "\u2014"}</span><span class="td-kpi-unit">rpm</span></div>
              <div class="td-kpi"><span class="td-kpi-label">Gen Today</span><span class="td-kpi-value">${genScaled.value}</span><span class="td-kpi-unit">${genScaled.unit}</span></div>
            </div>
            <div class="td-state-line">${this._escape(stateText) || "\u2014"}</div>
          </div>

          <div class="td-section td-specs">
            <h3>Specifications</h3>
            <div class="td-spec-grid">
              <div class="td-spec"><span class="td-spec-label">Model</span><span class="td-spec-value">Enercon E92/2350</span></div>
              <div class="td-spec"><span class="td-spec-label">Rated Power</span><span class="td-spec-value">2.35 MW</span></div>
              <div class="td-spec"><span class="td-spec-label">Design</span><span class="td-spec-value">Direct drive (gearbox-free)</span></div>
              <div class="td-spec"><span class="td-spec-label">Peak Wind</span><span class="td-spec-value">\u2265 14 m/s (27.2 kn)</span></div>
              <div class="td-spec"><span class="td-spec-label">Coordinates</span><span class="td-spec-value">${coords ? '<a class="td-coords-link" href="https://www.google.com/maps?q=' + encodeURIComponent(coords) + '" target="_blank" rel="noopener">' + this._escape(coords) + '</a>' : "\u2014"}</span></div>
              <div class="td-spec"><span class="td-spec-label">Status since</span><span class="td-spec-value">${this._fmtTime(statusStarted)}</span></div>
              <div class="td-spec"><span class="td-spec-label">State since</span><span class="td-spec-value">${this._fmtTime(stateStarted)}</span></div>
            </div>
          </div>

          <div class="td-section td-charts" data-key="${this._turbineModalKey(tid)}">
            ${this._modalTimeRangeHTML(this._turbineModalKey(tid))}
            <h3>Historical Data (${this._timeRangeWindow(this._turbineModalKey(tid)).label})</h3>
            <div class="chart-grid">
              <div class="chart-item large">
                <h3>Power</h3>
                <div id="chart-power" class="apex-chart"></div>
              </div>
              <div class="chart-item large">
                <h3>Wind vs Power</h3>
                <div id="chart-wind-power" class="apex-chart"></div>
              </div>
              <div class="chart-item">
                <h3>Capacity Factor</h3>
                <div id="chart-capacity" class="apex-chart"></div>
              </div>
              <div class="chart-item">
                <h3>Rotor Speed</h3>
                <div id="chart-rotor" class="apex-chart"></div>
              </div>
              <div class="chart-item">
                <h3>Wind Speed</h3>
                <div id="chart-wind" class="apex-chart"></div>
              </div>
              <div class="chart-item">
                <h3>Generation Today</h3>
                <div id="chart-generation" class="apex-chart"></div>
              </div>
              <div class="chart-item large">
                <h3>Turbine Activity</h3>
                <div id="chart-activity" class="apex-chart"></div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    this.shadowRoot.appendChild(modal);
    this._turbineDetailTurbine = turbine;
    this._turbineDetailModal = modal;
    modal.querySelectorAll("[data-close]").forEach(el => {
      el.addEventListener("click", () => this._closeTurbineDetailModal());
    });

    this._boundKeydown = (e) => { if (e.key === "Escape") this._closeTurbineDetailModal(); };
    window.addEventListener("keydown", this._boundKeydown);

    this._bindModalTimeRange(this._turbineModalKey(turbine.id), () => this._initTurbineCharts(turbine));

    requestAnimationFrame(() => this._initTurbineCharts(turbine));
  }

  _closeTurbineDetailModal() {
    if (this._turbineDetailModal) {
      this._turbineDetailModal.remove();
      this._turbineDetailModal = null;
    }
    if (this._turbineDetailCharts) {
      Object.values(this._turbineDetailCharts).forEach(c => c.destroy && c.destroy());
      this._turbineDetailCharts = null;
    }
    if (this._turbineDetailTurbine) {
      // Reset to 24h so a heavy 6M/1Y window is not re-fetched on every reopen.
      const key = this._turbineModalKey(this._turbineDetailTurbine.id);
      if (this._modalTimeRanges) this._modalTimeRanges[key] = "1d";
    }
    this._turbineDetailTurbine = null;
    if (this._boundKeydown) {
      window.removeEventListener("keydown", this._boundKeydown);
      this._boundKeydown = null;
    }
  }

  // ---- Site / Owner detail modal --------------------------------------

  _openSiteDetail() { this._showSiteDetailModal(); }
  _openOwnerDetail() { this._showOwnerDetailModal(); }
  _openWindDetail() { this._showWindDetailModal(); }
  _openGridDetail() { this._showGridDetailModal(); }

  // ---- Site detail modal ------------------------------------------------

  _showSiteDetailModal() {
    const config = this.config;
    const sitePowerMw = this._num(config.farm_power_entity);
    const siteCap = this._num(config.capacity_entity);
    const siteGenToday = this._num(config.grid_energy_entity);
    const sitePowerText =
      sitePowerMw === null ? { value: "—", unit: "MW" } : { value: this._fmt(sitePowerMw, 2), unit: "MW" };
    const siteGenScaled = this._scaleKwh(siteGenToday);
    const vsP50 = this._num(config.site_vs_p50_today_entity);
    const forecastToday = this._num(config.site_forecast_today_entity);
    const p50Today = this._num(config.site_p50_today_entity);
    const vsP50Text = vsP50 !== null ? { value: this._fmt(vsP50, 0), unit: "%" } : { value: "—", unit: "" };
    const forecastTodayText = forecastToday !== null ? this._scaleKwh(forecastToday) : { value: "—", unit: "" };
    const p50TodayText = p50Today !== null ? this._scaleKwh(p50Today) : { value: "—", unit: "" };

    const modal = document.createElement("div");
    modal.className = "turbine-detail-modal";
    modal.innerHTML = `
      <div class="modal-backdrop" data-close="backdrop"></div>
      <div class="modal-content">
        <div class="modal-header">
          <h2>Site Generation &amp; Capacity</h2>
          <button class="modal-close" data-close="close" aria-label="Close">&#10005;</button>
        </div>
        <div class="modal-body">
          <div class="td-section td-live">
            <div class="td-kpi-grid">
              <div class="td-kpi"><span class="td-kpi-label">Site Power</span><span class="td-kpi-value">${sitePowerText.value}</span><span class="td-kpi-unit">${sitePowerText.unit}</span></div>
              <div class="td-kpi"><span class="td-kpi-label">Site Capacity</span><span class="td-kpi-value">${siteCap !== null ? this._fmt(siteCap, 1) : "—"}</span><span class="td-kpi-unit">%</span></div>
              <div class="td-kpi"><span class="td-kpi-label">Gen Today</span><span class="td-kpi-value">${siteGenScaled.value}</span><span class="td-kpi-unit">${siteGenScaled.unit}</span></div>
            </div>
          </div>
          <div class="td-section td-charts" data-key="site">
            ${this._modalTimeRangeHTML("site")}
            <h3>Historical Data (${this._timeRangeWindow("site").label})</h3>
            <div class="chart-grid">
              <div class="chart-item large">
                <h3>Site Power (MW)</h3>
                <div id="site-chart-power" class="apex-chart"></div>
              </div>
              <div class="chart-item">
                <h3>Site Capacity Factor</h3>
                <div id="site-chart-capacity" class="apex-chart"></div>
              </div>
              <div class="chart-item large">
                <h3>Site Generation Today (kWh)</h3>
                <div id="site-chart-gen" class="apex-chart"></div>
              </div>
            </div>
          </div>
          <div class="td-section td-charts">
            <div class="td-kpi-grid">
              <div class="td-kpi"><span class="td-kpi-label">vs P50 (today)</span><span class="td-kpi-value">${vsP50Text.value}</span><span class="td-kpi-unit">${vsP50Text.unit}</span></div>
              <div class="td-kpi"><span class="td-kpi-label">Forecast (today)</span><span class="td-kpi-value">${forecastTodayText.value}</span><span class="td-kpi-unit">${forecastTodayText.unit}</span></div>
              <div class="td-kpi"><span class="td-kpi-label">P50 (today)</span><span class="td-kpi-value">${p50TodayText.value}</span><span class="td-kpi-unit">${p50TodayText.unit}</span></div>
            </div>
            <h3>Forecast &amp; expectation</h3>
            <div class="chart-grid">
              <div class="chart-item large">
                <h3>Today: actual vs expected (kWh)</h3>
                <div id="site-chart-today-target" class="apex-chart"></div>
              </div>
              <div class="chart-item">
                <h3>Last 30 days: actual vs expected (kWh)</h3>
                <div id="site-chart-month-target" class="apex-chart"></div>
              </div>
            </div>
          </div>
        </div>
      </div>`;
    this.shadowRoot.appendChild(modal);
    this._siteDetailModal = modal;
    modal.querySelectorAll("[data-close]").forEach(el =>
      el.addEventListener("click", () => this._closeSiteDetailModal()));
    this._siteBoundKeydown = (e) => { if (e.key === "Escape") this._closeSiteDetailModal(); };
    window.addEventListener("keydown", this._siteBoundKeydown);
    this._bindModalTimeRange("site", () => this._initSiteCharts());
    requestAnimationFrame(() => this._initSiteCharts());
  }

  _closeSiteDetailModal() {
    if (this._siteDetailModal) { this._siteDetailModal.remove(); this._siteDetailModal = null; }
    if (this._siteDetailCharts) { Object.values(this._siteDetailCharts).forEach(c => c.destroy?.()); this._siteDetailCharts = null; }
    if (this._siteBoundKeydown) { window.removeEventListener("keydown", this._siteBoundKeydown); this._siteBoundKeydown = null; }
  }

  async _initSiteCharts() {
    if (this._siteDetailCharts) { Object.values(this._siteDetailCharts).forEach(c => c.destroy?.()); this._siteDetailCharts = null; }
    const config = this.config;
    const now = new Date();
    const startISO = new Date(now.getTime() - this._timeRangeWindow("site").ms).toISOString();
    const entities = {
      sitePower: config.farm_power_entity,
      capacity: config.capacity_entity,
      genSite: config.grid_energy_entity,
    };
    // Two fixed windows for the expectation charts. They deliberately do NOT
    // follow the time-range bar above: a P50 for today and a P50 for the last
    // 30 days are different figures, and letting the bar swap them would put a
    // target on a window it does not describe.
    const nowISO = now.toISOString();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    const monthStart = new Date(now.getTime() - 30 * 24 * 3600 * 1000).toISOString();
    const todayEntities = {
      genSite: config.grid_energy_entity,
      forecastToday: config.site_forecast_today_entity,
      p50Today: config.site_p50_today_entity,
      p75Today: config.site_p75_today_entity,
      p90Today: config.site_p90_today_entity,
    };
    const monthEntities = {
      genSite: config.site_gen_month_entity,
      p50Month: config.site_p50_month_entity,
      p75Month: config.site_p75_month_entity,
      p90Month: config.site_p90_month_entity,
    };
    this._setChartLoading();
    try {
      await this._ensureApexCharts();
      const [history, todayHistory, monthHistory] = await Promise.all([
        this._fetchHistory(entities, startISO, nowISO),
        this._fetchHistory(todayEntities, todayStart, nowISO),
        this._fetchHistory(monthEntities, monthStart, nowISO),
      ]);
      if (window.ApexCharts) {
        this._renderSiteCharts(history, todayHistory, monthHistory);
        this._clearChartPlaceholders();
      } else this._showChartError("Charts unavailable — ApexCharts failed to load");
    } catch (err) {
      console.error("Failed to load site history:", err);
      this._showChartError(`Charts unavailable — ${err.message || "unknown error"}`);
    }
  }

  _renderSiteCharts(history, todayHistory, monthHistory) {
    if (!window.ApexCharts) return;
    const charts = {};
    const ts = (id) => this.shadowRoot.querySelector(id);
    const toSeries = (arr) => (arr || []).map(p => [new Date(p.last_changed).getTime(), this._numVal(p.state)]).filter(d => d[1] !== null);

    const sitePowerData = toSeries(history.sitePower);
    if (sitePowerData.length) {
      charts.power = new ApexCharts(ts("#site-chart-power"), this._apexOpts({
        type: "line", height: 250,
        series: [{ name: "Site Power (MW)", data: sitePowerData }],
        xaxis: { type: "datetime" }, yaxis: { title: { text: "MW" }, labels: { formatter: (v) => this._fmt(v, 2) } },
        stroke: { curve: "smooth", width: 2 }, markers: { size: 0 }, colors: ["#0284c7"],
        tooltip: { x: { format: "HH:mm" } },
      }));
      charts.power.render();
    }

    const capData = toSeries(history.capacity);
    if (capData.length) {
      charts.capacity = new ApexCharts(ts("#site-chart-capacity"), this._apexOpts({
        type: "line", height: 250,
        series: [{ name: "Capacity %", data: capData }],
        xaxis: { type: "datetime" }, yaxis: { title: { text: "%" }, max: 100, labels: { formatter: (v) => this._fmt(v, 0) } },
        stroke: { curve: "smooth", width: 2 }, colors: ["#22c55e"],
        tooltip: { x: { format: "HH:mm" } },
      }));
      charts.capacity.render();
    }

    const genData = toSeries(history.genSite);
    if (genData.length) {
      const isDaily = this._isDailyData(history.genSite);
      if (isDaily) {
        // Daily statistics from API (max per day) — use bar chart
        charts.gen = new ApexCharts(ts("#site-chart-gen"), this._apexOpts({
          type: "bar", height: 250,
          series: [{ name: "Gen (kWh)", data: genData }],
          xaxis: { type: "datetime" }, yaxis: this._kwhAxis(),
          colors: ["#059669"],
          plotOptions: { bar: { borderRadius: 4, columnWidth: "60%" } },
          tooltip: { x: { format: "dd MMM" } },
        }));
      } else {
        // Hourly/realtime data — use step line
        charts.gen = new ApexCharts(ts("#site-chart-gen"), this._apexOpts({
          type: "line", height: 250,
          series: [{ name: "Gen (kWh)", data: genData }],
          xaxis: { type: "datetime" }, yaxis: this._kwhAxis(),
          stroke: { curve: "stepline", width: 2 }, colors: ["#059669"],
          tooltip: { x: { format: "HH:mm" } },
        }));
      }
      charts.gen.render();
    }

    // Forecast and expectation: one chart for today, one for the rolling 30
    // days the "Month" targets actually describe. Both share the kWh axis
    // with the generation chart above, so a target line and the actual it is
    // judged against are read in the same units.
    const targetSeries = (data, keys) => keys.map(([name, key]) => ({
      name,
      data: toSeries(data && data[key]),
    }));
    const todaySeries = [
      { name: "Actual", data: toSeries(todayHistory && todayHistory.genSite) },
      ...targetSeries(todayHistory, [
        ["Forecast", "forecastToday"],
        ["P50", "p50Today"],
        ["P75", "p75Today"],
        ["P90", "p90Today"],
      ]),
    ];
    if (todaySeries.some(s => s.data.length)) {
      charts.todayTarget = new ApexCharts(ts("#site-chart-today-target"), this._apexOpts({
        type: "line", height: 260,
        series: todaySeries,
        xaxis: { type: "datetime" },
        yaxis: this._kwhAxis(),
        // Actual solid, every expectation dashed: the distinction has to
        // survive a greyscale screenshot.
        stroke: { curve: "stepline", width: 2, dashArray: [0, 6, 5, 5, 5] },
        markers: { size: 0 },
        colors: ["#059669", "#0284c7", "#8b5cf6", "#a855f7", "#d946ef"],
        tooltip: { x: { format: "HH:mm" } },
        chartExtra: { legend: { show: true, position: "top", horizontalAlign: "left" } },
      }));
      charts.todayTarget.render();
    }

    const monthSeries = [
      { name: "Actual", data: toSeries(monthHistory && monthHistory.genSite) },
      ...targetSeries(monthHistory, [
        ["P50", "p50Month"],
        ["P75", "p75Month"],
        ["P90", "p90Month"],
      ]),
    ];
    if (monthSeries.some(s => s.data.length)) {
      charts.monthTarget = new ApexCharts(ts("#site-chart-month-target"), this._apexOpts({
        type: "line", height: 260,
        series: monthSeries,
        xaxis: { type: "datetime" },
        yaxis: this._kwhAxis(),
        stroke: { curve: "stepline", width: 2, dashArray: [0, 5, 5, 5] },
        markers: { size: 0 },
        colors: ["#059669", "#8b5cf6", "#a855f7", "#d946ef"],
        tooltip: { x: { format: "dd MMM" } },
        chartExtra: { legend: { show: true, position: "top", horizontalAlign: "left" } },
      }));
      charts.monthTarget.render();
    }

    this._siteDetailCharts = charts;
  }

  // ---- Grid detail modal ------------------------------------------------

  _showGridDetailModal() {
    const config = this.config;
    const sitePowerMw = this._num(config.farm_power_entity);
    const siteEnergyKwh = this._num(config.grid_energy_entity);
    const sitePowerText =
      sitePowerMw === null ? { value: "—", unit: "MW" } : { value: this._fmt(sitePowerMw, 2), unit: "MW" };
    const siteEnergyScaled = this._scaleKwh(siteEnergyKwh);

    const modal = document.createElement("div");
    modal.className = "turbine-detail-modal";
    modal.innerHTML = `
      <div class="modal-backdrop" data-close="backdrop"></div>
      <div class="modal-content">
        <div class="modal-header">
          <h2>National Grid — Export History</h2>
          <button class="modal-close" data-close="close" aria-label="Close">&#10005;</button>
        </div>
        <div class="modal-body">
          <div class="td-section td-live">
            <div class="td-kpi-grid">
              <div class="td-kpi"><span class="td-kpi-label">Current Export</span><span class="td-kpi-value">${sitePowerText.value}</span><span class="td-kpi-unit">${sitePowerText.unit}</span></div>
              <div class="td-kpi"><span class="td-kpi-label">Today To Grid</span><span class="td-kpi-value">${siteEnergyScaled.value}</span><span class="td-kpi-unit">${siteEnergyScaled.unit}</span></div>
            </div>
          </div>
          <div class="td-section td-charts" data-key="grid">
            ${this._modalTimeRangeHTML("grid")}
            <h3>Historical Data (${this._timeRangeWindow("grid").label})</h3>
            <div class="chart-grid">
              <div class="chart-item large">
                <h3>Export Power (MW)</h3>
                <div id="grid-chart-power" class="apex-chart"></div>
              </div>
              <div class="chart-item large">
                <h3>Energy To Grid (kWh)</h3>
                <div id="grid-chart-energy" class="apex-chart"></div>
              </div>
            </div>
          </div>
        </div>
      </div>`;
    this.shadowRoot.appendChild(modal);
    this._gridDetailModal = modal;
    modal.querySelectorAll("[data-close]").forEach(el =>
      el.addEventListener("click", () => this._closeGridDetailModal()));
    this._gridBoundKeydown = (e) => { if (e.key === "Escape") this._closeGridDetailModal(); };
    window.addEventListener("keydown", this._gridBoundKeydown);
    this._bindModalTimeRange("grid", () => this._initGridCharts());
    requestAnimationFrame(() => this._initGridCharts());
  }

  _closeGridDetailModal() {
    if (this._gridDetailModal) { this._gridDetailModal.remove(); this._gridDetailModal = null; }
    if (this._gridDetailCharts) { Object.values(this._gridDetailCharts).forEach(c => c.destroy?.()); this._gridDetailCharts = null; }
    if (this._gridBoundKeydown) { window.removeEventListener("keydown", this._gridBoundKeydown); this._gridBoundKeydown = null; }
  }

  async _initGridCharts() {
    if (this._gridDetailCharts) { Object.values(this._gridDetailCharts).forEach(c => c.destroy?.()); this._gridDetailCharts = null; }
    const config = this.config;
    const now = new Date();
    const startISO = new Date(now.getTime() - this._timeRangeWindow("grid").ms).toISOString();
    const entities = {
      power: config.farm_power_entity,
      energy: config.grid_energy_entity,
    };
    this._setChartLoading();
    try {
      await this._ensureApexCharts();
      const history = await this._fetchHistory(entities, startISO, now.toISOString());
      if (window.ApexCharts) { this._renderGridCharts(history); this._clearChartPlaceholders(); }
      else this._showChartError("Charts unavailable — ApexCharts failed to load");
    } catch (err) {
      console.error("Failed to load grid history:", err);
      this._showChartError(`Charts unavailable — ${err.message || "unknown error"}`);
    }
  }

  _renderGridCharts(history) {
    if (!window.ApexCharts) return;
    const charts = {};
    const ts = (id) => this.shadowRoot.querySelector(id);
    const toSeries = (arr) => (arr || []).map(p => [new Date(p.last_changed).getTime(), this._numVal(p.state)]).filter(d => d[1] !== null);

    const powerData = toSeries(history.power);
    if (powerData.length) {
      charts.power = new ApexCharts(ts("#grid-chart-power"), this._apexOpts({
        type: "line", height: 250,
        series: [{ name: "Export Power (MW)", data: powerData }],
        xaxis: { type: "datetime" }, yaxis: { title: { text: "MW" }, labels: { formatter: (v) => this._fmt(v, 2) } },
        stroke: { curve: "smooth", width: 2 }, markers: { size: 0 }, colors: ["var(--khscada-power-color)"],
        tooltip: { x: { format: "HH:mm" } },
      }));
      charts.power.render();
    }

    const energyData = toSeries(history.energy);
    if (energyData.length) {
      const isDaily = this._isDailyData(history.energy);
      if (isDaily) {
        // Daily statistics from API (max per day) — use bar chart
        charts.energy = new ApexCharts(ts("#grid-chart-energy"), this._apexOpts({
          type: "bar", height: 250,
          series: [{ name: "Energy To Grid (kWh)", data: energyData }],
          xaxis: { type: "datetime" }, yaxis: this._kwhAxis(),
          colors: ["var(--khscada-power-color)"],
          plotOptions: { bar: { borderRadius: 4, columnWidth: "60%" } },
          tooltip: { x: { format: "dd MMM" } },
        }));
      } else {
        // Hourly/realtime data — use step line
        charts.energy = new ApexCharts(ts("#grid-chart-energy"), this._apexOpts({
          type: "line", height: 250,
          series: [{ name: "Energy To Grid (kWh)", data: energyData }],
          xaxis: { type: "datetime" }, yaxis: this._kwhAxis(),
          stroke: { curve: "stepline", width: 2 }, colors: ["var(--khscada-power-color)"],
          tooltip: { x: { format: "HH:mm" } },
        }));
      }
      charts.energy.render();
    }

    this._gridDetailCharts = charts;
  }

  // ---- Owner detail modal -----------------------------------------------

  _showOwnerDetailModal() {
    const config = this.config;
    const ownerPowerKw = this._num(config.owner_power_entity);
    const ownerGenToday = this._num(config.owner_generation_today_entity);
    const ownerPowerText = this._powerText(ownerPowerKw);
    const ownerGenScaled = this._scaleKwh(ownerGenToday);

    const modal = document.createElement("div");
    modal.className = "turbine-detail-modal";
    modal.innerHTML = `
      <div class="modal-backdrop" data-close="backdrop"></div>
      <div class="modal-content">
        <div class="modal-header">
          <h2>Owner Generation &amp; Capacity</h2>
          <button class="modal-close" data-close="close" aria-label="Close">&#10005;</button>
        </div>
        <div class="modal-body">
          <div class="td-section td-live">
            <div class="td-kpi-grid">
              <div class="td-kpi"><span class="td-kpi-label">Owner Power</span><span class="td-kpi-value">${ownerPowerText.value}</span><span class="td-kpi-unit">${ownerPowerText.unit}</span></div>
              <div class="td-kpi"><span class="td-kpi-label">Gen Today</span><span class="td-kpi-value">${ownerGenScaled.value}</span><span class="td-kpi-unit">${ownerGenScaled.unit}</span></div>
            </div>
          </div>
          <div class="td-section td-charts" data-key="owner">
            ${this._modalTimeRangeHTML("owner")}
            <h3>Historical Data (${this._timeRangeWindow("owner").label})</h3>
            <div class="chart-grid">
              <div class="chart-item large">
                <h3>Owner Power (kW)</h3>
                <div id="owner-chart-power" class="apex-chart"></div>
              </div>
              <div class="chart-item large">
                <h3>Owner Generation Today (kWh)</h3>
                <div id="owner-chart-gen" class="apex-chart"></div>
              </div>
            </div>
          </div>
        </div>
      </div>`;
    this.shadowRoot.appendChild(modal);
    this._ownerDetailModal = modal;
    modal.querySelectorAll("[data-close]").forEach(el =>
      el.addEventListener("click", () => this._closeOwnerDetailModal()));
    this._ownerBoundKeydown = (e) => { if (e.key === "Escape") this._closeOwnerDetailModal(); };
    window.addEventListener("keydown", this._ownerBoundKeydown);
    this._bindModalTimeRange("owner", () => this._initOwnerCharts());
    requestAnimationFrame(() => this._initOwnerCharts());
  }

  _closeOwnerDetailModal() {
    if (this._ownerDetailModal) { this._ownerDetailModal.remove(); this._ownerDetailModal = null; }
    if (this._ownerDetailCharts) { Object.values(this._ownerDetailCharts).forEach(c => c.destroy?.()); this._ownerDetailCharts = null; }
    if (this._ownerBoundKeydown) { window.removeEventListener("keydown", this._ownerBoundKeydown); this._ownerBoundKeydown = null; }
  }

  // ---- Wind detail modal ------------------------------------------------

  _showWindDetailModal() {
    const config = this.config;
    const wind = this._num(config.wind_speed_entity);
    const forecast = this._num(config.wind_forecast_entity);
    const diff = (wind !== null && forecast !== null) ? wind - forecast : null;

    const modal = document.createElement("div");
    modal.className = "turbine-detail-modal";
    modal.innerHTML = `
      <div class="modal-backdrop" data-close="backdrop"></div>
      <div class="modal-content">
        <div class="modal-header">
          <h2>Wind Speed</h2>
          <button class="modal-close" data-close="close" aria-label="Close">&#10005;</button>
        </div>
        <div class="modal-body">
          <div class="td-section td-live">
            <div class="td-kpi-grid">
              <div class="td-kpi"><span class="td-kpi-label">Current Speed</span><span class="td-kpi-value">${wind !== null ? this._fmt(wind) : "—"}</span><span class="td-kpi-unit">m/s</span></div>
              <div class="td-kpi"><span class="td-kpi-label">Forecast (1h)</span><span class="td-kpi-value">${forecast !== null ? this._fmt(forecast) : "—"}</span><span class="td-kpi-unit">m/s</span></div>
              <div class="td-kpi"><span class="td-kpi-label">Difference</span><span class="td-kpi-value">${diff !== null ? (diff >= 0 ? "+" : "") + this._fmt(diff) : "—"}</span><span class="td-kpi-unit">m/s</span></div>
            </div>
          </div>
        </div>
      </div>`;
    this.shadowRoot.appendChild(modal);
    this._windDetailModal = modal;
    modal.querySelectorAll("[data-close]").forEach(el =>
      el.addEventListener("click", () => this._closeWindDetailModal()));
    this._windBoundKeydown = (e) => { if (e.key === "Escape") this._closeWindDetailModal(); };
    window.addEventListener("keydown", this._windBoundKeydown);
  }

  _closeWindDetailModal() {
    if (this._windDetailModal) { this._windDetailModal.remove(); this._windDetailModal = null; }
    if (this._windBoundKeydown) { window.removeEventListener("keydown", this._windBoundKeydown); this._windBoundKeydown = null; }
  }

  _openApiDetail() { this._showApiDetailModal(); }

  _showApiDetailModal() {
    const config = this.config;
    const hass = this._hass;
    const entity = config.api_status_entity;
    const state = entity ? this._str(entity) : "";
    const isUp = state === "on";
    const lastChanged = entity ? hass?.states?.[entity]?.last_changed : null;
    const since = lastChanged ? new Date(lastChanged) : null;
    const sinceStr = since ? `${String(since.getHours()).padStart(2,"0")}:${String(since.getMinutes()).padStart(2,"0")} on ${since.toLocaleDateString("en-GB",{day:"numeric",month:"short",year:"numeric"})}` : "\u2014";
    const rateLimited = isUp && this._attr(entity, "rate_limited") === true;
    const statusLabel = isUp ? (rateLimited ? "LIMITED" : "OK") : state === "unavailable" || state === "unknown" ? "UNKNOWN" : "DOWN";
    const statusColor = isUp ? (rateLimited ? "var(--khscada-warn-color, #ffb300)" : "var(--khscada-success-color)") : "var(--khscada-error-color)";

    const modal = document.createElement("div");
    modal.className = "turbine-detail-modal";
    modal.innerHTML = `
      <div class="modal-backdrop" data-close="backdrop"></div>
      <div class="modal-content">
        <div class="modal-header">
          <h2>API Status</h2>
          <button class="modal-close" data-close="close" aria-label="Close">&#10005;</button>
        </div>
        <div class="modal-body">
          <div class="td-section td-live">
            <div class="td-status-badge" style="--badge-color: ${statusColor}">
              <span class="td-status-dot"></span>${statusLabel}
            </div>
            <div class="td-kpi-grid">
              <div class="td-kpi"><span class="td-kpi-label">Status</span><span class="td-kpi-value">${statusLabel}</span></div>
              <div class="td-kpi"><span class="td-kpi-label">Since</span><span class="td-kpi-value">${sinceStr}</span></div>
              <div class="td-kpi"><span class="td-kpi-label">Entity</span><span class="td-kpi-value" style="font-size:0.8em;word-break:break-all">${entity || "\u2014"}</span></div>
            </div>
          </div>
          <div class="td-section">
            <h3>Recent History</h3>
            <div id="api-history-content"><span class="ts-hist-empty">Loading...</span></div>
          </div>
        </div>
      </div>`;
    this.shadowRoot.appendChild(modal);
    this._apiDetailModal = modal;
    modal.querySelectorAll("[data-close]").forEach(el =>
      el.addEventListener("click", () => this._closeApiDetailModal()));
    this._apiBoundKeydown = (e) => { if (e.key === "Escape") this._closeApiDetailModal(); };
    window.addEventListener("keydown", this._apiBoundKeydown);

    // Load history asynchronously
    this._loadApiHistory(entity);
  }

  async _loadApiHistory(entityId) {
    const container = this.shadowRoot.getElementById("api-history-content");
    if (!container || !entityId) return;
    const now = new Date();
    const startISO = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
    const endISO = now.toISOString();
    try {
      const path = `history/period/${startISO}?end_time=${endISO}&filter_entity_id=${encodeURIComponent(entityId)}&minimal_response&significant_changes_only`;
      const data = await this._hass.callApi("GET", path);
      const raw = Array.isArray(data) ? data[0] || [] : [];
      if (raw.length === 0) { container.innerHTML = '<span class="ts-hist-empty">No history available</span>'; return; }
      // Find status changes
      const changes = [];
      for (let i = 0; i < raw.length; i++) {
        const st = raw[i].state;
        let label, color;
        if (st === "on") { label = "OK"; color = "var(--khscada-success-color)"; }
        else if (st === "unavailable" || st === "unknown") { label = "UNKNOWN"; color = "var(--khscada-secondary-color)"; }
        else { label = "DOWN"; color = "var(--khscada-error-color)"; }
        if (i === 0 || label !== changes[changes.length - 1]?.label) {
          changes.push({ label, color, time: new Date(raw[i].last_changed), state: st });
        }
      }
      // Show last 10 changes, most recent first
      const recent = changes.slice(-10).reverse();
      let html = '<table class="ts-hist-table">';
      html += '<tr><th>Status</th><th>Time</th><th>Duration</th></tr>';
      for (let i = 0; i < recent.length; i++) {
        const c = recent[i];
        const hh = String(c.time.getHours()).padStart(2, "0");
        const mm = String(c.time.getMinutes()).padStart(2, "0");
        const dd = c.time.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
        // Duration: time until next change (or now)
        const nextTime = i > 0 ? recent[i - 1].time : now;
        const durMs = nextTime.getTime() - c.time.getTime();
        const durMin = Math.round(durMs / 60000);
        const durStr = durMin < 1 ? "<1m" : durMin < 60 ? `${durMin}m` : `${Math.floor(durMin/60)}h${durMin%60 > 0 ? (durMin%60)+"m" : ""}`;
        html += `<tr><td><span class="ts-dot" style="background:${c.color}"></span>${c.label}</td><td class="ts-since">${dd} ${hh}:${mm}</td><td class="ts-hist-detail">${durStr}</td></tr>`;
      }
      html += '</table>';
      container.innerHTML = html;
    } catch (err) {
      container.innerHTML = `<span class="ts-hist-empty">Failed to load: ${err.message || "unknown"}</span>`;
    }
  }

  _closeApiDetailModal() {
    if (this._apiDetailModal) { this._apiDetailModal.remove(); this._apiDetailModal = null; }
    if (this._apiBoundKeydown) { window.removeEventListener("keydown", this._apiBoundKeydown); this._apiBoundKeydown = null; }
  }

  // ---- return on investment modal -----------------------------------------
  //
  // The ROI panel opens this: the full ledger, the capital input and both
  // forms. It lives here rather than in a card of its own because the owner
  // wanted finance displayed the same way as the Owner and Site panels --
  // a panel on the SCADA card, detail on click.

  _openRoiDetail() { this._showRoiModal(); }

  _showRoiModal() {
    this._closeRoiModal();
    const modal = document.createElement("div");
    modal.className = "turbine-detail-modal";
    modal.innerHTML = `
      <div class="modal-backdrop" data-close="backdrop"></div>
      <div class="modal-content" style="max-width: 660px">
        <div class="modal-header">
          <h2>Return on investment</h2>
          <button class="modal-close" data-close="close" aria-label="Close">&#10005;</button>
        </div>
        <div class="modal-body">
          <div class="roi-summary" data-roi="summary"></div>
          <div class="roi-list" data-roi="list"></div>
          <div class="roi-caption" data-roi="caption"></div>
          <div data-roi="slot"></div>
        </div>
      </div>`;
    this.shadowRoot.appendChild(modal);
    this._roiModal = modal;
    this._roiFormOpen = false;
    modal.querySelectorAll("[data-close]").forEach((el) =>
      el.addEventListener("click", () => this._closeRoiModal()));
    this._renderRoiModal();
    this._roiBoundKeydown = (e) => { if (e.key === "Escape") this._closeRoiModal(); };
    window.addEventListener("keydown", this._roiBoundKeydown);
  }

  _closeRoiModal() {
    if (this._roiModal) { this._roiModal.remove(); this._roiModal = null; }
    this._roiFormOpen = false;
    if (this._roiBoundKeydown) { window.removeEventListener("keydown", this._roiBoundKeydown); this._roiBoundKeydown = null; }
  }

  _roiModalRoot(part) {
    return this._roiModal?.querySelector(`[data-roi="${part}"]`) || null;
  }

  _refreshRoiModal() {
    // State changes arrive after a service call resolves, so a list rendered
    // straight from a save can be one step behind; _update() calls this on
    // every state change, which catches the real value a moment later. A form
    // mid-entry is never rebuilt.
    if (this._roiModal && !this._roiFormOpen) this._renderRoiModal();
  }

  _roiLedger() {
    const id = this.config?.payment_ledger_entity;
    const state = id ? this._hass?.states?.[id] : null;
    if (!state) return null;
    const attrs = state.attributes || {};
    const records = Array.isArray(attrs.records) ? attrs.records.filter((r) => r && r.id) : [];
    return { id, attrs, records };
  }

  _gbp(v) {
    return v === null || v === undefined || !Number.isFinite(Number(v))
      ? "—"
      : `£${this._fmt(Number(v), 2)}`;
  }

  _renderRoiModal() {
    const ledger = this._roiLedger();
    const summary = this._roiModalRoot("summary");
    const list = this._roiModalRoot("list");
    const caption = this._roiModalRoot("caption");
    if (!summary || !list) return;

    if (!ledger) {
      summary.innerHTML = "";
      list.innerHTML = `<div class="roi-empty">The payment ledger entity is not available.</div>`;
      if (caption) caption.innerHTML = "";
      return;
    }

    const { attrs, records } = ledger;
    const invested = attrs.invested_gbp;
    // Provenance drives colour: green is their entry, amber the auto-fill,
    // grey nothing at all -- and what shows is the capital in force.
    const investedSrc = attrs.invested_source ?? null;
    const shownInvested = investedSrc === "user"
      ? invested
      : investedSrc === "derived" ? attrs.invested_derived_gbp : null;
    const investedCls = investedSrc === "user"
      ? " roi-capital-user"
      : investedSrc === "derived" ? " roi-capital-derived" : "";
    // Any own estimate in the ledger keeps the ROI provisional: the return
    // then rests on guesses, and provisional is amber wherever ROI shows.
    const selfMoney = attrs.self_total_gbp !== null && attrs.self_total_gbp !== undefined;
    const roiPct = attrs.total_roi_pct;
    // The capital/interest halves, entered by hand: shown only once at least
    // one record carries a split, and never derived when it does not.
    const capitalTotal = attrs.capital_total_gbp;
    const interestTotal = attrs.interest_total_gbp;
    const splitKnown = capitalTotal !== null && capitalTotal !== undefined
      || interestTotal !== null && interestTotal !== undefined;
    // Capital returned is payback of the investment; interest is the ROI each
    // payment grows -- the two percentages always sum to the Return, measured
    // against the capital in force (so derived capital flags the line amber,
    // and own estimates flag it for the same reason the Return does).
    const capitalInForce = investedSrc === "user"
      ? invested
      : investedSrc === "derived" ? attrs.invested_derived_gbp : null;
    const canPct = splitKnown
      && capitalInForce !== null && capitalInForce !== undefined && Number(capitalInForce) > 0;
    const capitalPct = canPct && capitalTotal !== null && capitalTotal !== undefined
      ? ` — capital returned <b>${this._fmt(Number(capitalTotal) / Number(capitalInForce) * 100, 2)}%</b> of ${this._gbp(capitalInForce)}`
      : "";
    const interestPct = canPct && interestTotal !== null && interestTotal !== undefined
      ? ` · interest <b>+${this._fmt(Number(interestTotal) / Number(capitalInForce) * 100, 2)}%</b> ROI`
      : "";
    const splitLine = splitKnown
      ? `<div class="roi-split${investedSrc === "derived" || selfMoney ? " roi-derived" : ""}">Of ${this._gbp(attrs.total_gbp)} recorded: <b>${this._gbp(capitalTotal)} capital</b> · <b>${this._gbp(interestTotal)} interest</b>${capitalPct}${interestPct}</div>`
      : "";
    // The projection: an annual rate the member chose to assume -- normally
    // the board's own published annual equivalent (21 p/W over 17 months ≈
    // 15 p/W over a year) -- run over the farm's lifespan. A labelled line
    // only: it fills no period and feeds no total. The lifetime estimate
    // follows it in the same breath: the board's actuals plus the years the
    // lifespan has left at that same stored rate, an estimate too.
    const lifespanGbp = attrs.lifespan_gbp;
    let projectionLine = "";
    if (lifespanGbp !== null && lifespanGbp !== undefined) {
      const lifetimeGbp = attrs.lifetime_estimate_gbp;
      let lifetimeTxt = "";
      if (lifetimeGbp !== null && lifetimeGbp !== undefined && Number.isFinite(Number(lifetimeGbp))) {
        const known = attrs.board_total_gbp;
        const knownNum = known === null || known === undefined ? 0 : Number(known);
        const remainder = Number(lifetimeGbp) - knownNum;
        const lifeRoi = attrs.lifetime_roi_pct;
        const yearsLeft = attrs.lifetime_remaining_years;
        const yearsTxt = yearsLeft === null || yearsLeft === undefined
          ? ""
          : ` over the ${this._fmt(Number(yearsLeft), 1)} years left`;
        const roiTxt = lifeRoi === null || lifeRoi === undefined
          ? ""
          : `, <b>${this._fmt(Number(lifeRoi), 2)}%</b> of what you invested`;
        lifetimeTxt = ` Lifetime estimate: known board payments <b>${known === null || known === undefined ? "none yet" : this._gbp(known)}</b> + <b>£${this._fmt(remainder, 2)}</b>${yearsTxt} at that rate ≈ <b>${this._gbp(Number(lifetimeGbp))}</b>${roiTxt} — an estimate too; totals and Return above stay actuals.`;
      }
      projectionLine = `<div class="roi-split roi-projection">Projection only — ${this._fmt(Number(attrs.annual_rate_p_per_w), 2)} p/W per year on your watts is about <b>£${this._fmt(Number(attrs.annual_gbp), 2)}/year</b> and <b>£${this._gbp(lifespanGbp)}</b> over ${this._fmt(Number(attrs.lifespan_years), 0)} years, if that rate held. Not a board figure.${lifetimeTxt}</div>`;
    }
    summary.innerHTML = `
      <div class="roi-capital-row">
        <button class="roi-capital${investedCls}" data-roi-action="edit-invested" title="Set what you invested">
          <span class="roi-capital-label">Invested</span>
          <span class="roi-capital-value">${shownInvested === null || shownInvested === undefined ? "Set amount" : this._gbp(shownInvested)}</span>
        </button>
        <button class="roi-capital" data-roi-action="edit-projection" title="Set the projection line">
          <span class="roi-capital-label">Projection</span>
          <span class="roi-capital-value">${lifespanGbp === null || lifespanGbp === undefined ? "Set" : this._gbp(lifespanGbp)}</span>
        </button>
      </div>
      <div class="roi-stats">
        <div class="roi-stat"><span>Payments from Co-op</span><b>${this._gbp(attrs.board_total_gbp)}</b></div>
        <div class="roi-stat"><span>Your estimates</span><b>${this._gbp(attrs.self_total_gbp)}</b></div>
        <div class="roi-stat"><span>All Payments</span><b>${this._gbp(attrs.total_gbp)}</b></div>
        <div class="roi-stat"><span>Total ROI</span><b${investedSrc === "derived" || selfMoney ? ' class="roi-derived"' : ""}>${roiPct === null || roiPct === undefined ? "—" : `${this._fmt(Number(roiPct), 2)}%`}</b></div>
      </div>${splitLine}${projectionLine}`;

    list.innerHTML =
      (records.length
        ? records.map((r) => this._roiRowHTML(r)).join("")
        : `<div class="roi-empty">No periods yet. Add the first one the board announced.</div>`) +
      `<div class="roi-actions"><button class="roi-btn roi-btn--primary" data-roi-action="add">Add period</button></div>`;

    if (caption) {
      // A period the board has not declared reports no figure at all -- the
      // estimate is withheld rather than invented -- but the situation is
      // worth stating: what we are waiting for is the board's next
      // declaration, not a capital/interest split the member already
      // entered. A self-entered record does have a figure, but it is the
      // member's, not the board's.
      const selfNow = attrs.current_source === "self";
      const figure = attrs.current_gbp === null || attrs.current_gbp === undefined || !Number.isFinite(Number(attrs.current_gbp))
        ? null : Number(attrs.current_gbp);
      if (figure === null) {
        caption.innerHTML =
          attrs.current_basis === "awaiting_next_declaration"
            ? `Current period — <b>awaiting the board's next declaration</b>`
            : "";
      } else if (selfNow) {
        caption.innerHTML = `Current period — <b>your own estimate</b>: <b>£${this._fmt(figure, 2)}</b>`;
      } else {
        caption.innerHTML = `Current period — <b>announced by the board</b>: <b>£${this._fmt(figure, 2)}</b>`;
      }
    }

    summary.querySelectorAll('[data-roi-action="edit-invested"]').forEach((btn) =>
      btn.addEventListener("click", () => this._showInvestedForm()));
    summary.querySelectorAll('[data-roi-action="edit-projection"]').forEach((btn) =>
      btn.addEventListener("click", () => this._showProjectionForm()));
    this._bindRoiList();
  }

  _roiRowHTML(record) {
    const value = Number.isFinite(Number(record.value_gbp)) ? Number(record.value_gbp) : null;
    const roiRaw = record.roi_pct;
    const roi = roiRaw === null || roiRaw === undefined || !Number.isFinite(Number(roiRaw)) ? null : Number(roiRaw);
    const self = record.source === "self";
    // The capital/interest halves as the user entered them (or as the backend
    // completed them from one half): a sub-line only when a split exists, and
    // never derived here.
    const capRaw = record.capital_gbp;
    const intRaw = record.interest_gbp;
    const capital = capRaw === null || capRaw === undefined || !Number.isFinite(Number(capRaw)) ? null : Number(capRaw);
    const interest = intRaw === null || intRaw === undefined || !Number.isFinite(Number(intRaw)) ? null : Number(intRaw);
    const split = capital === null && interest === null
      ? ""
      : `<span class="roi-row-split">Capital ${this._gbp(capital)} · Interest ${this._gbp(interest)}</span>`;
    return `
      <div class="roi-row${self ? " roi-row--self" : " roi-row--board"}" data-record="${this._escape(record.id)}">
        <div class="roi-row-main">
          <span class="roi-row-dates">${this._fmtMonth(record.period_start)} – ${this._fmtMonth(record.period_end)}${self ? ` <span class="roi-tag">your estimate</span>` : ""}</span>
          <span class="roi-row-rate">${this._fmt(Number(record.rate_p_per_w), 2)} p/W × ${this._fmt(Number(record.capacity_watts), 0)} W${record.note ? ` · <span class="roi-note">${this._escape(record.note)}</span>` : ""}</span>
          ${split}
        </div>
        <div class="roi-row-money">
          <span class="roi-row-value">${value === null ? "—" : `${self ? "~" : ""}£${this._fmt(value, 2)}`}</span>
          <span class="roi-row-roi">${roi === null ? "ROI —" : `ROI ${this._fmt(roi, 2)}%`}</span>
        </div>
        <div class="roi-row-actions">
          <button class="roi-btn roi-icon" data-roi-action="edit" aria-label="Edit this period">&#9998;</button>
          <button class="roi-btn roi-icon roi-icon--danger" data-roi-action="delete" aria-label="Remove this period">&#10005;</button>
        </div>
      </div>`;
  }

  _bindRoiList() {
    const list = this._roiModalRoot("list");
    if (!list) return;
    list.querySelectorAll('[data-roi-action="add"]').forEach((btn) =>
      btn.addEventListener("click", () => this._showRoiForm(null)));
    list.querySelectorAll('[data-roi-action="edit"]').forEach((btn) =>
      btn.addEventListener("click", () => {
        const record = (this._roiLedger()?.records || [])
          .find((r) => r.id === btn.closest("[data-record]")?.getAttribute("data-record"));
        if (record) this._showRoiForm(record);
      }));
    list.querySelectorAll('[data-roi-action="delete"]').forEach((btn) =>
      btn.addEventListener("click", async () => {
        const recordId = btn.closest("[data-record]")?.getAttribute("data-record");
        if (!recordId || !window.confirm("Remove this payment record?")) return;
        try {
          await this._hass.callService("kirkhill_wind", "remove_payment_record", { record_id: recordId });
          this._renderRoiModal();
        } catch (err) {
          this._roiFormError(err);
        }
      }));
  }

  // ---- ledger forms (periods + capital) -----------------------------------

  _fmtMonth(iso) {
    // Rows read as "Feb 2025 - Jun 2026": a period is whole months, so the
    // day of the stored 1st/last-day boundary is noise on screen.
    if (!iso) return "—";
    const d = new Date(`${String(iso).slice(0, 10)}T00:00:00`);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleDateString(undefined, { month: "short", year: "numeric" });
  }

  _monthLastDay(month) {
    // "2026-06" -> "2026-06-30". Day 0 of the next month is the last day of
    // this one, so leap February comes out right without a lookup table.
    const year = Number(month.slice(0, 4));
    const monthIndex = Number(month.slice(5, 7));
    const last = new Date(year, monthIndex, 0).getDate();
    return `${month}-${String(last).padStart(2, "0")}`;
  }

  _nextPeriodStart(records) {
    // A new line starts the month after the latest declared period ends:
    // Feb 2025 -> Jun 2026 offers 2026-07. Only the start is offered -- when
    // the board's next period ends is not ours to guess.
    if (!records || !records.length) return "";
    const latest = records.reduce((a, b) => ((a.period_end || "") > (b.period_end || "") ? a : b));
    const iso = String(latest.period_end || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return "";
    let year = Number(iso.slice(0, 4));
    let month = Number(iso.slice(5, 7)) + 1;
    if (month > 12) { month = 1; year += 1; }
    return `${year}-${String(month).padStart(2, "0")}`;
  }

  _roiSlot() {
    return this._roiModalRoot("slot");
  }

  _roiClearForm() {
    const slot = this._roiSlot();
    if (slot) slot.innerHTML = "";
    this._roiFormOpen = false;
  }

  _roiFormError(err) {
    const slot = this._roiSlot();
    const target = slot?.querySelector('[data-roi="error"]') || this._roiModalRoot("caption");
    if (target) {
      target.innerHTML = "";
      target.textContent = err?.message || "Save failed";
    }
  }

  _showRoiForm(record) {
    const slot = this._roiSlot();
    if (!slot) return;
    this._roiFormOpen = true;
    const r = record || {};
    // Capacity is blank for a new record: the service defaults it to the owner
    // watts the API reports now, while an edit sends the watts in force then.
    const startMonth = record ? String(r.period_start || "").slice(0, 7) : this._nextPeriodStart(this._roiLedger()?.records);
    const endMonth = record ? String(r.period_end || "").slice(0, 7) : "";
    const sourceChecked = record ? r.source !== "self" : true;

    slot.innerHTML = `
      <div class="roi-form">
        <div class="roi-form-title">${record ? "Edit period" : "Add period"}</div>
        <label class="roi-label" for="roi-start">Period start (month)</label>
        <input class="roi-input" id="roi-start" type="month" placeholder="YYYY-MM" value="${this._escape(startMonth)}" />
        <label class="roi-label" for="roi-end">Period end (month)</label>
        <input class="roi-input" id="roi-end" type="month" placeholder="YYYY-MM" value="${this._escape(endMonth)}" />
        <label class="roi-label" for="roi-rate">Rate announced (p/W)</label>
        <input class="roi-input" id="roi-rate" type="number" min="0.01" max="1000" step="0.1" value="${r.rate_p_per_w ?? ""}" />
        <label class="roi-label" for="roi-watts">Watts owned (W)</label>
        <input class="roi-input" id="roi-watts" type="number" min="0" step="1" value="${r.capacity_watts ?? ""}" placeholder="defaults to today's capacity" />
        <label class="roi-label" for="roi-note">Note (optional)</label>
        <input class="roi-input" id="roi-note" type="text" maxlength="200" value="${this._escape(r.note || "")}" placeholder="AGM, meeting, statement" />
        <label class="roi-label" for="roi-capital">Capital (GBP)</label>
        <input class="roi-input" id="roi-capital" type="number" min="0" step="0.01" value="${r.capital_gbp ?? ""}" placeholder="as reported by Ethex or the board" />
        <label class="roi-label" for="roi-interest">Interest (GBP)</label>
        <input class="roi-input" id="roi-interest" type="number" min="0" step="0.01" value="${r.interest_gbp ?? ""}" placeholder="worked out if left blank" />
        <div class="roi-hint">Split this payment as reported by Ethex or the board. Either half may be left blank — the other is worked out from it; if both are given they must add up to this period's figure.</div>
        <label class="roi-check">
          <input type="checkbox" id="roi-source" ${sourceChecked ? "checked" : ""} />
          <span>Announced by the board</span>
        </label>
        <div class="roi-hint">Untick to record it as your own estimate: it is tagged with ~ and counted under Your estimates.</div>
        <div class="roi-hint">Months only: a period runs from the 1st to the last day.</div>
        <div class="roi-actions">
          <button class="roi-btn" data-roi-action="cancel">Cancel</button>
          <button class="roi-btn roi-btn--primary" data-roi-action="save">Save</button>
        </div>
        <div class="roi-hint roi-error" data-roi="error"></div>
      </div>`;

    slot.querySelector('[data-roi-action="cancel"]').addEventListener("click", () => this._roiClearForm());
    slot.querySelector('[data-roi-action="save"]').addEventListener("click", () => this._saveRoiForm(slot, record));
    slot.querySelectorAll("input").forEach((input) =>
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") slot.querySelector('[data-roi-action="save"]').click();
      }));
    const first = slot.querySelector("input");
    if (first) first.focus();
  }

  async _saveRoiForm(slot, record) {
    const value = (sel) => slot.querySelector(sel)?.value?.trim() || "";
    const start = value("#roi-start");
    const end = value("#roi-end");
    const rate = parseFloat(value("#roi-rate"));
    const wattsRaw = value("#roi-watts");
    const watts = wattsRaw === "" ? null : parseFloat(wattsRaw);
    const note = value("#roi-note");
    const capitalRaw = value("#roi-capital");
    const capital = capitalRaw === "" ? null : parseFloat(capitalRaw);
    const interestRaw = value("#roi-interest");
    const interest = interestRaw === "" ? null : parseFloat(interestRaw);

    // Validate here as well as on the backend: a rejected service call is a
    // silent no-op from the user's side of a form unless the form says why.
    const fail = (message, input) => {
      const target = slot.querySelector('[data-roi="error"]');
      if (target) target.textContent = message;
      const el = slot.querySelector(input);
      if (el) { el.setAttribute("data-error", "true"); el.focus(); }
      return false;
    };
    if (!start || !end) return fail("Both period months are required.", start ? "#roi-end" : "#roi-start");
    const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
    if (!MONTH_RE.test(start) || !MONTH_RE.test(end)) {
      return fail("A period is two months, entered as YYYY-MM (e.g. 2026-07).", MONTH_RE.test(start) ? "#roi-end" : "#roi-start");
    }
    if (end < start) return fail("The end month must not be before the start month.", "#roi-end");
    if (!Number.isFinite(rate) || rate <= 0) return fail("Enter the rate the board announced, in p/W.", "#roi-rate");
    if (watts !== null && (!Number.isFinite(watts) || watts < 0)) return fail("Watts owned must be 0 or more.", "#roi-watts");
    if (capital !== null && (!Number.isFinite(capital) || capital < 0)) return fail("Capital must be 0 or more, or left blank.", "#roi-capital");
    if (interest !== null && (!Number.isFinite(interest) || interest < 0)) return fail("Interest must be 0 or more, or left blank.", "#roi-interest");
    // Both halves given must agree with the period to the penny -- the same
    // rule the backend enforces, checked here so the form can say why. With
    // watts blank on a new record the backend defaults it, so the sum is
    // checked there instead and its message is shown.
    const effectiveWatts = watts !== null ? watts : Number(record?.capacity_watts) || null;
    if (capital !== null && interest !== null && effectiveWatts !== null) {
      const periodFigure = Math.round(rate * effectiveWatts) / 100;
      const sum = Math.round((capital + interest) * 100) / 100;
      if (Math.abs(sum - periodFigure) > 0.01) {
        return fail(`Capital + interest (${this._fmt(sum, 2)}) must equal this period's figure (${this._fmt(periodFigure, 2)}).`, "#roi-capital");
      }
    }

    const payload = {
      period_start: `${start}-01`,
      period_end: this._monthLastDay(end),
      rate_p_per_w: rate,
      source: slot.querySelector("#roi-source")?.checked ? "board" : "self",
    };
    if (watts !== null) payload.capacity_watts = watts;
    if (capital !== null) payload.capital_gbp = capital;
    if (interest !== null) payload.interest_gbp = interest;
    if (note) payload.note = note;
    if (record) payload.record_id = record.id;

    try {
      await this._hass.callService(
        "kirkhill_wind",
        record ? "update_payment_record" : "add_payment_record",
        payload
      );
    } catch (err) {
      return fail(err?.message || "Save failed", null);
    }
    this._roiClearForm();
    this._renderRoiModal();
    this._update();
    return true;
  }

  _showInvestedForm() {
    const slot = this._roiSlot();
    if (!slot) return;
    this._roiFormOpen = true;
    const lAttrs = this._roiLedger()?.attrs ?? {};
    const userInvested = lAttrs.invested_gbp ?? null;
    const derived = lAttrs.invested_derived_gbp ?? null;
    const source = lAttrs.invested_source ?? null;
    const price = lAttrs.share_price_p_per_w ?? null;
    const watts = lAttrs.capacity_watts ?? null;
    // Prefill: their own figure when they have one, the auto-fill when it is
    // all there is (amber), empty otherwise -- and the input only turns green
    // behind a value they entered or confirmed themselves.
    const prefill = userInvested !== null
      ? String(userInvested)
      : derived !== null ? String(derived) : "";
    const sharePreview = price !== null && watts !== null && derived !== null
      ? `<div class="roi-hint roi-derived-note">Derived: <b>£${this._fmt(Number(derived), 2)}</b> from <b>${this._fmt(Number(price), 2)} p/W</b> × ${this._fmt(Number(watts), 3)} W${source === "derived" ? " — amber until you confirm it" : ""}.</div>`
      : "";
    const tickRow = source === "derived"
      ? `<label class="roi-label roi-tick"><input type="checkbox" id="roi-confirm-derived" /> This matches my investment — keep it</label>`
      : "";
    const inputCls = source === "user"
      ? " roi-input-user"
      : source === "derived" ? " roi-input-derived" : "";
    slot.innerHTML = `
      <div class="roi-form">
        <div class="roi-form-title">Invested amount</div>
        <label class="roi-label" for="roi-share-price">Share price (p/W)</label>
        <input class="roi-input" id="roi-share-price" type="number" min="0.01" step="0.01" value="${price ?? ""}" placeholder="e.g. 173" />
        <div class="roi-hint">Pence per watt you paid — the derived capital is this × your watts, taken from the API's capacity.</div>
        <label class="roi-label" for="roi-invested">Capital invested (GBP)</label>
        <input class="roi-input${inputCls}" id="roi-invested" type="number" min="0" step="0.01" value="${prefill}" placeholder="e.g. 5000" />
        ${sharePreview}
        ${tickRow}
        <div class="roi-hint"><i>Your initial investment through Ripple Energy will not match the figure the co-op holds or the one Ethex shows — Ripple's arrangement fee sits between them.</i></div>
        <div class="roi-hint">Stored with the ledger, never in the config entry. Every ROI figure is measured against it.</div>
        <div class="roi-actions">
          <button class="roi-btn" data-roi-action="cancel">Cancel</button>
          ${userInvested === null ? "" : `<button class="roi-btn roi-btn--danger" data-roi-action="clear">Clear</button>`}
          <button class="roi-btn roi-btn--primary" data-roi-action="save">Save</button>
        </div>
        <div class="roi-hint roi-error" data-roi="error"></div>
      </div>`;

    slot.querySelector('[data-roi-action="cancel"]').addEventListener("click", () => this._roiClearForm());
    const clearBtn = slot.querySelector('[data-roi-action="clear"]');
    if (clearBtn) {
      clearBtn.addEventListener("click", async () => {
        try {
          await this._hass.callService("kirkhill_wind", "set_invested_amount", { invested_gbp: null });
          this._roiClearForm();
          this._renderRoiModal();
          this._update();
        } catch (err) {
          this._roiFormError(err);
        }
      });
    }
    slot.querySelector('[data-roi-action="save"]').addEventListener("click", async () => {
      const target = slot.querySelector('[data-roi="error"]');
      const priceRaw = slot.querySelector("#roi-share-price")?.value?.trim() || "";
      const priceVal = priceRaw === "" ? null : parseFloat(priceRaw);
      if (priceVal !== null && (!Number.isFinite(priceVal) || priceVal <= 0)) {
        if (target) target.textContent = "Share price must be greater than 0, or leave it empty to clear it.";
        return;
      }
      const raw = slot.querySelector("#roi-invested")?.value?.trim() || "";
      const amount = raw === "" ? null : parseFloat(raw);
      if (amount !== null && (!Number.isFinite(amount) || amount < 0)) {
        if (target) target.textContent = "Enter an amount of 0 or more, or clear it.";
        return;
      }
      const confirmed = Boolean(slot.querySelector("#roi-confirm-derived")?.checked);
      const dirty = raw !== prefill;
      try {
        if (priceVal !== price) {
          await this._hass.callService("kirkhill_wind", "set_share_price", { share_price_p_per_w: priceVal });
        }
        if (amount === null) {
          // An emptied field only clears their own figure -- the auto-fill
          // reappears underneath whenever a share price still derives one.
          if (userInvested !== null && dirty) {
            await this._hass.callService("kirkhill_wind", "set_invested_amount", { invested_gbp: null });
          }
        } else if (dirty || confirmed) {
          // Their entry, or their tick that the auto-fill is right: green.
          await this._hass.callService("kirkhill_wind", "set_invested_amount", { invested_gbp: amount });
        }
        // Untouched auto-fill with no tick: nothing written -- it stays amber.
      } catch (err) {
        if (target) target.textContent = err?.message || "Save failed";
        return;
      }
      this._roiClearForm();
      this._renderRoiModal();
      this._update();
    });
    const input = slot.querySelector("#roi-invested");
    if (input) {
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") slot.querySelector('[data-roi-action="save"]').click();
      });
      input.focus();
      input.select();
    }
  }

  _showProjectionForm() {
    const slot = this._roiSlot();
    if (!slot) return;
    this._roiFormOpen = true;
    const attrs = this._roiLedger()?.attrs || {};
    const rate = attrs.annual_rate_p_per_w ?? null;
    const years = attrs.lifespan_years ?? null;
    slot.innerHTML = `
      <div class="roi-form">
        <div class="roi-form-title">Projection</div>
        <label class="roi-label" for="roi-annual">Annual rate (p/W per year)</label>
        <input class="roi-input" id="roi-annual" type="number" min="0.01" max="1000" step="0.1" value="${rate ?? ""}" placeholder="e.g. 15" />
        <label class="roi-label" for="roi-years">Lifespan (years)</label>
        <input class="roi-input" id="roi-years" type="number" min="1" max="200" step="1" value="${years ?? 25}" placeholder="25" />
        <div class="roi-hint">A projection only. Use the board's own published annual equivalent where it has given one — its Feb 2025 → Jun 2026 announcement equated 21 p/W over 17 months to <b>15 p/W over a year</b>. It never counts towards a total and fills no period.</div>
        <div class="roi-actions">
          <button class="roi-btn" data-roi-action="cancel">Cancel</button>
          <button class="roi-btn roi-btn--danger" data-roi-action="clear">Clear</button>
          <button class="roi-btn roi-btn--primary" data-roi-action="save">Save</button>
        </div>
        <div class="roi-hint roi-error" data-roi="error"></div>
      </div>`;

    slot.querySelector('[data-roi-action="cancel"]').addEventListener("click", () => this._roiClearForm());
    slot.querySelector('[data-roi-action="clear"]').addEventListener("click", async () => {
      try {
        await this._hass.callService("kirkhill_wind", "set_projection", {
          annual_rate_p_per_w: null,
          lifespan_years: null,
        });
        this._roiClearForm();
        this._renderRoiModal();
        this._update();
      } catch (err) {
        this._roiFormError(err);
      }
    });
    slot.querySelector('[data-roi-action="save"]').addEventListener("click", async () => {
      const rawRate = slot.querySelector("#roi-annual")?.value?.trim() || "";
      const rawYears = slot.querySelector("#roi-years")?.value?.trim() || "";
      const rateValue = rawRate === "" ? null : parseFloat(rawRate);
      const yearsValue = rawYears === "" ? null : parseFloat(rawYears);
      const target = slot.querySelector('[data-roi="error"]');
      if (rateValue !== null && (!Number.isFinite(rateValue) || rateValue <= 0)) {
        if (target) target.textContent = "Enter the annual p/W rate, or clear the projection.";
        return;
      }
      if (yearsValue !== null && (!Number.isFinite(yearsValue) || yearsValue < 1 || yearsValue > 200)) {
        if (target) target.textContent = "Enter the lifespan in years (1–200), or clear it.";
        return;
      }
      try {
        await this._hass.callService("kirkhill_wind", "set_projection", {
          annual_rate_p_per_w: rateValue,
          lifespan_years: yearsValue,
        });
      } catch (err) {
        if (target) target.textContent = err?.message || "Save failed";
        return;
      }
      this._roiClearForm();
      this._renderRoiModal();
      this._update();
    });
    const first = slot.querySelector("#roi-annual");
    if (first) {
      first.focus();
      first.select();
    }
  }

  _openTurbineStatus() { this._showTurbineStatusModal(); }

  _showTurbineStatusModal() {
    const config = this.config;
    const hass = this._hass;
    const active = this._num(config.active_entity);
    const total = config.turbines.length;
    const offline = active === null ? total : total - active;
    let summaryColor;
    if (offline === 0) { summaryColor = "var(--khscada-success-color)"; }
    else if (offline >= total) { summaryColor = "var(--khscada-error-color)"; }
    else { summaryColor = "var(--khscada-warn-color, #ffb300)"; }

    let rows = "";
    for (const t of config.turbines) {
      const tid = t.id || `T${config.turbines.indexOf(t) + 1}`;
      const stateText = this._str(t.state_entity);
      const category = this._attr(t.state_entity, "status_category");
      const status = this._statusFor(stateText, category);
      const lastChanged = hass?.states?.[t.state_entity]?.last_changed;
      const since = lastChanged ? new Date(lastChanged) : null;
      const sinceStr = since ? `${String(since.getHours()).padStart(2,"0")}:${String(since.getMinutes()).padStart(2,"0")}` : "\u2014";
      rows += `<tr class="ts-row" data-tid="${this._escape(tid)}" data-entity="${this._escape(t.state_entity)}" style="cursor:pointer"><td class="ts-tid">${this._escape(tid)}</td><td><span class="ts-dot" style="background:${status.color}"></span>${status.label}</td><td class="ts-since">${sinceStr}</td><td class="ts-state">${this._escape(stateText) || "\u2014"}</td></tr>`;
      rows += `<tr class="ts-history" data-history="${this._escape(tid)}" style="display:none"><td colspan="4"><div class="ts-history-content" id="ts-hist-${this._escape(tid)}">Loading...</div></td></tr>`;
    }

    const modal = document.createElement("div");
    modal.className = "turbine-detail-modal";
    modal.innerHTML = `
      <div class="modal-backdrop" data-close="backdrop"></div>
      <div class="modal-content" style="max-width:680px">
        <div class="modal-header">
          <h2>Turbine Status</h2>
          <button class="modal-close" data-close="close" aria-label="Close">&#10005;</button>
        </div>
        <div class="modal-body">
          <div class="td-section td-live">
            <div class="td-status-badge" style="--badge-color: ${summaryColor}">
              <span class="td-status-dot"></span>${active !== null ? active : "\u2014"} of ${total} Active
            </div>
            <div class="td-kpi-grid">
              <div class="td-kpi"><span class="td-kpi-label">Active</span><span class="td-kpi-value">${active !== null ? active : "\u2014"}</span></div>
              <div class="td-kpi"><span class="td-kpi-label">Offline</span><span class="td-kpi-value">${offline}</span></div>
              <div class="td-kpi"><span class="td-kpi-label">Total</span><span class="td-kpi-value">${total}</span></div>
            </div>
          </div>
          <div class="td-section">
            <h3>Per-Turbine <span style="font-weight:400;font-size:0.8em;color:var(--khscada-secondary-color)">\u2014 click a row for history</span></h3>
            <table class="ts-table"><thead><tr><th>ID</th><th>Status</th><th>Since</th><th>Detail</th></tr></thead><tbody>${rows}</tbody></table>
          </div>
        </div>
      </div>`;
    this.shadowRoot.appendChild(modal);
    this._turbineStatusModal = modal;
    modal.querySelectorAll("[data-close]").forEach(el =>
      el.addEventListener("click", () => this._closeTurbineStatusModal()));
    this._tsBoundKeydown = (e) => { if (e.key === "Escape") this._closeTurbineStatusModal(); };
    window.addEventListener("keydown", this._tsBoundKeydown);

    // Bind row clicks to expand/collapse history
    modal.querySelectorAll(".ts-row").forEach(row => {
      row.addEventListener("click", () => {
        const tid = row.getAttribute("data-tid");
        const histRow = modal.querySelector(`tr[data-history="${tid}"]`);
        if (!histRow) return;
        const isOpen = histRow.style.display !== "none";
        histRow.style.display = isOpen ? "none" : "";
        if (!isOpen && histRow.querySelector(".ts-history-content")?.textContent === "Loading...") {
          this._loadTurbineHistory(row.getAttribute("data-entity"), `ts-hist-${tid}`);
        }
      });
    });

    // Preload history for all turbines
    this._preloadAllTurbineHistory(config.turbines, modal);
  }

  async _preloadAllTurbineHistory(turbines, modal) {
    const now = new Date();
    const start = new Date(now.getTime() - 24 * 3600 * 1000);
    const startISO = start.toISOString();
    const endISO = now.toISOString();
    for (const t of turbines) {
      const tid = t.id || `T${turbines.indexOf(t) + 1}`;
      try {
        await this._loadTurbineHistory(t.state_entity, `ts-hist-${tid}`, startISO, endISO);
      } catch { /* ignore per-turbine failures */ }
    }
  }

  async _loadTurbineHistory(entityId, containerId, startISO, endISO) {
    const container = this.shadowRoot.getElementById(containerId);
    if (!container) return;
    if (!startISO) {
      const now = new Date();
      startISO = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
      endISO = now.toISOString();
    }
    try {
      const path = `history/period/${startISO}?end_time=${endISO}&filter_entity_id=${encodeURIComponent(entityId)}&minimal_response&significant_changes_only`;
      const data = await this._hass.callApi("GET", path);
      const raw = Array.isArray(data) ? data[0] || [] : [];
      if (raw.length === 0) { container.innerHTML = '<span class="ts-hist-empty">No history available</span>'; return; }
      // Find status changes: consecutive entries with different state values
      const changes = [];
      for (let i = 0; i < raw.length; i++) {
        const st = raw[i].state;
        const cat = raw[i].attributes?.status_category;
        const label = this._statusFor(st, cat).label;
        if (i === 0 || label !== changes[changes.length - 1]?.label) {
          changes.push({ label, color: this._statusFor(st, cat).color, time: new Date(raw[i].last_changed), detail: st });
        }
      }
      // Show last 8 changes, most recent first
      const recent = changes.slice(-8).reverse();
      let html = '<table class="ts-hist-table">';
      html += '<tr><th>Status</th><th>Time</th><th>Detail</th></tr>';
      for (const c of recent) {
        const hh = String(c.time.getHours()).padStart(2, "0");
        const mm = String(c.time.getMinutes()).padStart(2, "0");
        const dd = c.time.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
        html += `<tr><td><span class="ts-dot" style="background:${c.color}"></span>${c.label}</td><td class="ts-since">${dd} ${hh}:${mm}</td><td class="ts-hist-detail">${this._escape(c.detail) || "\u2014"}</td></tr>`;
      }
      html += '</table>';
      container.innerHTML = html;
    } catch (err) {
      container.innerHTML = `<span class="ts-hist-empty">Failed to load: ${err.message || "unknown"}</span>`;
    }
  }

  _closeTurbineStatusModal() {
    if (this._turbineStatusModal) { this._turbineStatusModal.remove(); this._turbineStatusModal = null; }
    if (this._tsBoundKeydown) { window.removeEventListener("keydown", this._tsBoundKeydown); this._tsBoundKeydown = null; }
  }

  async _initOwnerCharts() {
    if (this._ownerDetailCharts) { Object.values(this._ownerDetailCharts).forEach(c => c.destroy?.()); this._ownerDetailCharts = null; }
    const config = this.config;
    const now = new Date();
    const startISO = new Date(now.getTime() - this._timeRangeWindow("owner").ms).toISOString();
    const entities = {
      ownerPower: config.owner_power_entity,
      genOwner: config.owner_generation_today_entity,
    };
    this._setChartLoading();
    try {
      await this._ensureApexCharts();
      const history = await this._fetchHistory(entities, startISO, now.toISOString());
      if (window.ApexCharts) { this._renderOwnerCharts(history); this._clearChartPlaceholders(); }
      else this._showChartError("Charts unavailable — ApexCharts failed to load");
    } catch (err) {
      console.error("Failed to load owner history:", err);
      this._showChartError(`Charts unavailable — ${err.message || "unknown error"}`);
    }
  }

  _renderOwnerCharts(history) {
    if (!window.ApexCharts) return;
    const charts = {};
    const ts = (id) => this.shadowRoot.querySelector(id);
    const toSeries = (arr) => (arr || []).map(p => [new Date(p.last_changed).getTime(), this._numVal(p.state)]).filter(d => d[1] !== null);

    const ownerPowerData = toSeries(history.ownerPower);
    if (ownerPowerData.length) {
      charts.power = new ApexCharts(ts("#owner-chart-power"), this._apexOpts({
        type: "line", height: 250,
        series: [{ name: "Owner Power (kW)", data: ownerPowerData }],
        xaxis: { type: "datetime" }, yaxis: { title: { text: "kW" }, labels: { formatter: (v) => this._fmt(v, 0) } },
        stroke: { curve: "smooth", width: 2 }, markers: { size: 0 }, colors: ["#10b981"],
        tooltip: { x: { format: "HH:mm" } },
      }));
      charts.power.render();
    }

    const genData = toSeries(history.genOwner);
    if (genData.length) {
      const isDaily = this._isDailyData(history.genOwner);
      if (isDaily) {
        // Daily statistics from API (max per day) — use bar chart
        charts.gen = new ApexCharts(ts("#owner-chart-gen"), this._apexOpts({
          type: "bar", height: 250,
          series: [{ name: "Gen (kWh)", data: genData }],
          xaxis: { type: "datetime" }, yaxis: this._kwhAxis(),
          colors: ["#059669"],
          plotOptions: { bar: { borderRadius: 4, columnWidth: "60%" } },
          tooltip: { x: { format: "dd MMM" } },
        }));
      } else {
        // Hourly/realtime data — use step line
        charts.gen = new ApexCharts(ts("#owner-chart-gen"), this._apexOpts({
          type: "line", height: 250,
          series: [{ name: "Gen (kWh)", data: genData }],
          xaxis: { type: "datetime" }, yaxis: this._kwhAxis(),
          stroke: { curve: "stepline", width: 2 }, colors: ["#059669"],
          tooltip: { x: { format: "HH:mm" } },
        }));
      }
      charts.gen.render();
    }

    this._ownerDetailCharts = charts;
  }

  async _initTurbineCharts(turbine) {
    // Destroy any lingering charts from a previous open
    if (this._turbineDetailCharts) {
      Object.values(this._turbineDetailCharts).forEach(c => c.destroy && c.destroy());
      this._turbineDetailCharts = null;
    }

    const now = new Date();
    const start = new Date(now.getTime() - this._timeRangeWindow(this._turbineModalKey(turbine.id)).ms);
    const startISO = start.toISOString();
    const endISO = now.toISOString();

    const entities = {
      power: turbine.power_entity,
      wind: turbine.wind_speed_entity,
      capacity: turbine.capacity_entity,
      rotor: turbine.rotor_entity,
      generation: turbine.generation_today_entity,
      state: turbine.state_entity,
    };

    this._setChartLoading();
    try {
      await this._ensureApexCharts();
      const history = await this._fetchHistory(entities, startISO, endISO);
      if (window.ApexCharts) {
        this._renderCharts(turbine.id, history, start.getTime(), now.getTime());
        this._clearChartPlaceholders();
      } else {
        this._showChartError("Charts unavailable — ApexCharts failed to load");
      }
    } catch (err) {
      console.error("Failed to load turbine history:", err);
      this._showChartError(`Charts unavailable — ${err.message || "unknown error"}`);
    }
  }

  _ensureApexCharts() {
    if (window.ApexCharts) return Promise.resolve();
    if (this._apexLoadPromise) return this._apexLoadPromise;
    const src = `${this._hass.auth.data.hassUrl}/kirkhill_wind/apexcharts.js`;
    this._apexLoadPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._apexLoadPromise = null;
        reject(new Error("ApexCharts load timed out"));
      }, 15000);
      const script = document.createElement("script");
      script.src = src;
      script.onload = () => { clearTimeout(timer); resolve(); };
      script.onerror = () => { clearTimeout(timer); this._apexLoadPromise = null; reject(new Error("ApexCharts script failed to load")); };
      document.head.appendChild(script);
    });
    return this._apexLoadPromise;
  }

  async _fetchHistory(entities, start, end) {
    const hass = this._hass;
    const windowMs = new Date(end).getTime() - new Date(start).getTime();
    const long = windowMs > 7 * 24 * 3600 * 1000;
    const maxPts = long ? 500 : 800;

    const results = await Promise.all(Object.entries(entities).map(async ([key, entityId]) => {
      if (!entityId) return [key, []];
      if (long && key !== "state") {
        // For energy entities on long timeframes, use daily statistics (max per day)
        // to avoid the daily counter reset issue
        const isEnergy = key === "energy" || key === "generation" || key === "genOwner" || key === "genSite";
        if (isEnergy) {
          const dailyStats = await this._fetchDailyStatistics(entityId, start, end);
          if (dailyStats && dailyStats.length) return [key, dailyStats];
        }
        const stats = await this._fetchStatistics(entityId, start, end);
        if (stats && stats.length) return [key, this._downsample(stats, maxPts)];
      }
      try {
        const path = `history/period/${start}?end_time=${end}&filter_entity_id=${encodeURIComponent(entityId)}&minimal_response&significant_changes_only`;
        const data = await hass.callApi("GET", path);
        const raw = Array.isArray(data) ? data[0] || [] : [];
        return [key, key === "state" ? raw : this._downsample(raw, maxPts)];
      } catch {
        return [key, []];
      }
    }));

    return Object.fromEntries(results);
  }

  async _fetchStatistics(entityId, start, end) {
    const conn = this._hass?.connection;
    if (!conn?.sendMessagePromise) return null;
    try {
      const stats = await conn.sendMessagePromise({
        type: "recorder/statistics_during_period",
        start_time: start,
        end_time: end,
        statistic_ids: [entityId],
        period: "hour",
        types: ["mean", "state"],
      });
      const rows = stats?.[entityId];
      if (!Array.isArray(rows) || !rows.length) return null;
      return rows
        .map(r => ({ last_changed: r.start, state: r.mean ?? r.state }))
        .filter(p => p.state != null && p.state !== "");
    } catch {
      return null;
    }
  }

  async _fetchDailyStatistics(entityId, start, end) {
    const conn = this._hass?.connection;
    if (!conn?.sendMessagePromise) return null;
    try {
      const stats = await conn.sendMessagePromise({
        type: "recorder/statistics_during_period",
        start_time: start,
        end_time: end,
        statistic_ids: [entityId],
        period: "day",
        types: ["state", "sum"],
      });
      const rows = stats?.[entityId];
      if (!Array.isArray(rows) || !rows.length) return null;
      // These energy entities are daily counters: their state at end of day
      // is that day's total generation. The recorder's `sum` statistic is the
      // increase since its first recorded value (never reset for daily
      // counters), so it must NOT be preferred. Use `state` first.
      return rows
        .map(r => ({ last_changed: r.start, state: r.state ?? r.sum }))
        .filter(p => p.state != null && p.state !== "");
    } catch {
      return null;
    }
  }

  _isDailyData(data) {
    if (!data || data.length < 2) return false;
    // Check if data points are spaced ~24 hours apart (daily statistics)
    const intervals = [];
    for (let i = 1; i < Math.min(data.length, 5); i++) {
      const dt = new Date(data[i].last_changed).getTime() - new Date(data[i-1].last_changed).getTime();
      intervals.push(dt);
    }
    const avgInterval = intervals.reduce((a, b) => a + b, 0) / intervals.length;
    const dayMs = 24 * 3600 * 1000;
    return avgInterval > dayMs * 0.8 && avgInterval < dayMs * 1.2;
  }

  _renderCharts(turbineId, history, startEpoch, endEpoch) {
    if (!window.ApexCharts) return;

    const charts = {};

    // Pre-compute wind lookup once for the scatter chart
    const windMap = new Map();
    if (history.wind?.length) {
      for (const w of history.wind) {
        const t = new Date(w.last_changed).getTime();
        const v = this._numVal(w.state);
        if (v !== null) windMap.set(t, v);
      }
    }

    // Power chart
    const powerData = (history.power || [])
      .map(p => [new Date(p.last_changed).getTime(), this._numVal(p.state)])
      .filter(d => d[1] !== null);
    if (powerData.length) {
      charts.power = new ApexCharts(this.shadowRoot.querySelector("#chart-power"), this._apexOpts({
        type: "line", height: 300,
        series: [{ name: "Power (kW)", data: powerData }],
        xaxis: { type: "datetime" },
        yaxis: { title: { text: "kW" }, labels: { formatter: (v) => this._fmt(v, 0) } },
        stroke: { curve: "smooth", width: 2 },
        markers: { size: 0 },
        colors: ["#0284c7"],
        tooltip: { x: { format: "HH:mm" } },
      }));
      charts.power.render();
    }

    // Wind vs Power scatter
    if (windMap.size && powerData.length) {
      const scatterData = this._downsample(history.power
        .map(p => {
          const t = new Date(p.last_changed).getTime();
          const pv = this._numVal(p.state);
          if (pv === null) return null;
          const wv = windMap.get(t) ?? this._interpolateWind(history.wind, t);
          return wv !== null ? { x: pv, y: wv } : null;
        })
        .filter(d => d !== null), 400);
      if (scatterData.length) {
        charts.windPower = new ApexCharts(this.shadowRoot.querySelector("#chart-wind-power"), this._apexOpts({
          type: "scatter", height: 300,
          series: [{ name: "Wind vs Power", data: scatterData }],
          xaxis: { title: { text: "Power (kW)" }, labels: { formatter: (v) => this._fmt(v, 2) } },
          yaxis: { title: { text: "Wind (m/s)" }, labels: { formatter: (v) => this._fmt(v, 2) } },
          colors: ["#f59e0b"],
          markers: { size: 4 },
        }));
        charts.windPower.render();
      }
    }

    // Capacity factor
    const capData = (history.capacity || [])
      .map(p => [new Date(p.last_changed).getTime(), this._numVal(p.state)])
      .filter(d => d[1] !== null);
    if (capData.length) {
      charts.capacity = new ApexCharts(this.shadowRoot.querySelector("#chart-capacity"), this._apexOpts({
        type: "line", height: 250,
        series: [{ name: "Capacity %", data: capData }],
        xaxis: { type: "datetime" },
        yaxis: { title: { text: "%" }, max: 100, labels: { formatter: (v) => this._fmt(v, 0) } },
        stroke: { curve: "smooth", width: 2 },
        colors: ["#22c55e"],
      }));
      charts.capacity.render();
    }

    // Rotor speed
    const rotorData = (history.rotor || [])
      .map(p => [new Date(p.last_changed).getTime(), this._numVal(p.state)])
      .filter(d => d[1] !== null);
    if (rotorData.length) {
      charts.rotor = new ApexCharts(this.shadowRoot.querySelector("#chart-rotor"), this._apexOpts({
        type: "line", height: 250,
        series: [{ name: "RPM", data: rotorData }],
        xaxis: { type: "datetime" },
        yaxis: { title: { text: "RPM" }, labels: { formatter: (v) => this._fmt(v, 0) } },
        stroke: { curve: "smooth", width: 2 },
        colors: ["#8b5cf6"],
      }));
      charts.rotor.render();
    }

    // Wind speed
    const windData = (history.wind || [])
      .map(p => [new Date(p.last_changed).getTime(), this._numVal(p.state)])
      .filter(d => d[1] !== null);
    if (windData.length) {
      charts.wind = new ApexCharts(this.shadowRoot.querySelector("#chart-wind"), this._apexOpts({
        type: "line", height: 250,
        series: [{ name: "Wind (m/s)", data: windData }],
        xaxis: { type: "datetime" },
        yaxis: { title: { text: "m/s" }, labels: { formatter: (v) => this._fmt(v, 1) } },
        stroke: { curve: "smooth", width: 2 },
        markers: { size: 0 },
        colors: ["#f59e0b"],
      }));
      charts.wind.render();
    }

    // Generation today (step line)
    const genData = (history.generation || [])
      .map(p => [new Date(p.last_changed).getTime(), this._numVal(p.state)])
      .filter(d => d[1] !== null);
    if (genData.length) {
      const isDaily = this._isDailyData(history.generation);
      if (isDaily) {
        // Daily statistics from API (max per day) — use bar chart
        charts.generation = new ApexCharts(this.shadowRoot.querySelector("#chart-generation"), this._apexOpts({
          type: "bar", height: 250,
          series: [{ name: "Generation (kWh)", data: genData }],
          xaxis: { type: "datetime" },
          yaxis: this._kwhAxis(),
          colors: ["#059669"],
          plotOptions: { bar: { borderRadius: 4, columnWidth: "60%" } },
          tooltip: { x: { format: "dd MMM" } },
        }));
      } else {
        // Hourly/realtime data — use step line
        charts.generation = new ApexCharts(this.shadowRoot.querySelector("#chart-generation"), this._apexOpts({
          type: "line", height: 250,
          series: [{ name: "Generation (kWh)", data: genData }],
          xaxis: { type: "datetime" },
          yaxis: this._kwhAxis(),
          stroke: { curve: "stepline", width: 2 },
          colors: ["#059669"],
        }));
      }
      charts.generation.render();
    }

    // Turbine activity: a swimlane state timeline. One labelled row per status
    // the turbine was in during the window, with a coloured block for each
    // continuous stretch, so state changes and their durations read at a glance.
    const activity = this._buildActivityHistory(history.state || [], startEpoch, endEpoch);
    if (activity.segments.length) {
      const bg = this._cssVar("var(--khscada-card-bg)") || this._cssVar("var(--card-background-color)") || "#1c1c1c";
      const fg = this._cssVar("var(--khscada-primary-color)") || this._cssVar("var(--primary-text-color)") || "#e1e1e1";
      // ApexCharts rangeBar expects { x: <category>, y: [start, end] } for a
      // datetime timeline; per-segment colour must be fillColor (a plain
      // `color` key is ignored and every bar falls back to the default).
      const activityData = activity.segments.map(s => ({
        x: s.label,
        y: s.x,
        fillColor: s.color,
        key: s.key,
      }));
      const laneH = 30;
      charts.activity = new ApexCharts(this.shadowRoot.querySelector("#chart-activity"), this._apexOpts({
        type: "rangeBar",
        height: Math.max(120, activity.lanes.length * laneH + 40),
        series: [{ name: "Turbine Activity", data: activityData }],
        plotOptions: { bar: { horizontal: true, barHeight: "55%", rangeBarGroupRows: false } },
        xaxis: { type: "datetime", min: startEpoch, max: endEpoch },
        dataLabels: { enabled: false },
        tooltip: {
          custom: ({ seriesIndex, dataPointIndex, w }) => {
            const d = w.config.series[seriesIndex].data[dataPointIndex];
            if (!d) return "";
            const st = KirkHillWindScada.STATUS[d.key] || KirkHillWindScada.STATUS.unknown;
            return `<div style="padding:6px 10px;font-family:inherit;font-size:13px;background:${bg};color:${fg};border-radius:4px">
              <div style="font-weight:600;color:${this._cssVar(st.color)}">${st.label}</div>
              <div>${this._fmtTime(new Date(d.y[0]).toISOString())} \u2192 ${this._fmtTime(new Date(d.y[1]).toISOString())}</div>
              <div>Duration ${this._fmtDuration(d.y[1] - d.y[0])}</div>
            </div>`;
          },
        },
      }));
      charts.activity.render();
    }

    this._turbineDetailCharts = charts;
  }

  // Collapse consecutive history samples with the same status key into one
  // horizontal range segment, using the fixed window start/end as the
  // boundaries. Returns the segments plus the ordered lanes (one per status
  // that occurred) for the swimlane y-axis.
  _buildActivityHistory(stateHistory, startEpoch, endEpoch) {
    const empty = { segments: [], lanes: [] };
    if (!stateHistory || !stateHistory.length) return empty;
    const items = stateHistory
      .map(p => {
        const t = new Date(p.last_changed).getTime();
        if (!Number.isFinite(t)) return null;
        const st = this._statusFor(String(p.state ?? ""), null);
        return { t, key: st.key, label: st.label, color: st.color };
      })
      .filter(Boolean)
      .sort((a, b) => a.t - b.t);
    if (!items.length) return empty;

    // Expand the first and last samples to the window edges so the bands span
    // the full selected timeframe.
    const segs = [];
    let prev = null;
    for (const it of items) {
      if (prev === null) {
        prev = it;
        continue;
      }
      if (it.key === prev.key) {
        prev.t = it.t;
        continue;
      }
      segs.push({ key: prev.key, label: prev.label, color: prev.color, x: [prev.t, it.t] });
      prev = it;
    }
    if (prev) {
      segs.push({ key: prev.key, label: prev.label, color: prev.color, x: [prev.t, endEpoch] });
    }
    if (segs.length && segs[0].x[0] !== startEpoch) {
      segs[0].x[0] = startEpoch;
    }

    // One lane per status that occurred; the set is sorted into the STATUS
    // definition order so it is deterministic. Only `lanes.length` is used by
    // the caller (to size the chart) - ApexCharts orders the visible rows by
    // first occurrence in the window, so the top lane is the earliest state.
    const defined = Object.keys(KirkHillWindScada.STATUS);
    const present = [...new Set(segs.map(s => s.key))];
    present.sort((a, b) => defined.indexOf(a) - defined.indexOf(b));
    const lanes = present.map(key => {
      const st = KirkHillWindScada.STATUS[key] || KirkHillWindScada.STATUS.unknown;
      return { key, label: st.label, color: st.color };
    });
    return { segments: segs, lanes };
  }

  _fmtDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "\u2014";
    const mins = Math.round(ms / 60000);
    if (mins < 1) return "<1m";
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (h >= 24) {
      const d = Math.floor(h / 24);
      return `${d}d ${h % 24}h`;
    }
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  _cssVar(value) {
    const m = /^var\((--[\w-]+)(?:,\s*([^)]+))?\)$/.exec(value || "");
    if (!m) return value || "";
    const resolved = getComputedStyle(this).getPropertyValue(m[1]).trim() || (m[2] || "").trim();
    return resolved || value;
  }

  _isDark() {
    if (this._hass?.themes?.darkMode === true) return true;
    if (this._hass?.themes?.darkMode === false) return false;
    const bg = this._cssVar("var(--card-background-color, #ffffff)").trim();
    const hex = bg.match(/#([0-9a-f]{6})/i);
    if (hex) {
      const n = parseInt(hex[1], 16);
      const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 140;
    }
    const rgb = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (rgb) {
      return (0.2126 * +rgb[1] + 0.7152 * +rgb[2] + 0.0722 * +rgb[3]) < 140;
    }
    return true;
  }

  _apexOpts({ type, height, series, colors, stroke, markers, xaxis, yaxis, tooltip, plotOptions, dataLabels, chartExtra }) {
    const dark = this._isDark();
    const text = this._cssVar("var(--khscada-primary-color)") || this._cssVar("var(--primary-text-color)") || "#e1e1e1";
    const muted = this._cssVar("var(--khscada-secondary-color)") || this._cssVar("var(--secondary-text-color)") || "#9b9b9b";
    const divider = this._cssVar("var(--khscada-divider)") || this._cssVar("var(--divider-color)") || "#444";
    return {
      series,
      colors,
      ...(stroke ? { stroke } : {}),
      ...(markers ? { markers } : {}),
      ...(plotOptions ? { plotOptions } : {}),
      ...(dataLabels ? { dataLabels } : {}),
      chart: {
        type,
        height,
        toolbar: { show: false },
        background: "transparent",
        foreColor: text,
        legend: { show: false },
        ...(chartExtra || {}),
      },
      theme: { mode: dark ? "dark" : "light" },
      grid: { borderColor: divider, strokeDashArray: 3 },
      tooltip: {
        theme: dark ? "dark" : "light",
        style: { fontSize: "12px" },
        ...(tooltip || {}),
      },
      xaxis: {
        axisBorder: { color: divider },
        axisTicks: { color: divider },
        ...(xaxis || {}),
        labels: { style: { colors: muted }, ...((xaxis && xaxis.labels) || {}) },
      },
      yaxis: {
        ...(yaxis || {}),
        labels: { style: { colors: muted }, ...((yaxis && yaxis.labels) || {}) },
      },
    };
  }

  _kwhAxis() {
    // kWh charts share this y-axis: thousand separators, no decimal zeros,
    // so the axis reads "266,242" instead of "266242" or "400000".
    return {
      title: { text: "kWh" },
      labels: { formatter: (v) => this._fmt(v, 0) },
    };
  }

  _downsample(arr, maxPoints) {
    if (!arr || arr.length <= maxPoints) return arr || [];
    const step = (arr.length - 1) / (maxPoints - 1);
    const out = [];
    for (let i = 0; i < maxPoints; i++) out.push(arr[Math.round(i * step)]);
    return out;
  }

  _interpolateWind(windHistory, targetTime) {
    if (!windHistory.length) return null;
    let before = null, after = null;
    for (const w of windHistory) {
      const t = new Date(w.last_changed).getTime();
      if (t <= targetTime) before = this._numVal(w.state);
      else { after = this._numVal(w.state); break; }
    }
    if (before !== null && after !== null) return (before + after) / 2;
    return before ?? after ?? null;
  }

  _numVal(state) {
    const n = parseFloat(String(state ?? "").replace(",", ""));
    return Number.isFinite(n) ? n : null;
  }

  _showChartError(msg) {
    if (!this.shadowRoot) return;
    this._renderChartPlaceholders(msg);
  }

  _setChartLoading() {
    if (!this.shadowRoot) return;
    this._renderChartPlaceholders("Waiting for data\u2026");
  }

  _renderChartPlaceholders(msg) {
    this.shadowRoot.querySelectorAll(".apex-chart").forEach(el => {
      let overlay = el.querySelector(":scope > .chart-placeholder");
      if (!overlay) {
        overlay = document.createElement("div");
        overlay.className = "chart-placeholder";
        el.appendChild(overlay);
      }
      overlay.textContent = msg;
    });
  }

  _clearChartPlaceholders() {
    if (!this.shadowRoot) return;
    this.shadowRoot.querySelectorAll(".chart-placeholder").forEach(el => el.remove());
  }

  // ---- mobile pan / pinch-zoom ----------------------------------------

  _bindZoom() {
    const svg = this.shadowRoot.querySelector("svg");
    if (!svg) return;
    this._zoomReset();
    svg.addEventListener("touchstart", this._touchStart = this._touchStart.bind(this), { passive: false });
    svg.addEventListener("touchmove", this._touchMove = this._touchMove.bind(this), { passive: false });
    svg.addEventListener("touchend", this._touchEnd = this._touchEnd.bind(this), { passive: false });
    svg.addEventListener("touchcancel", this._touchEnd = this._touchEnd.bind(this), { passive: false });
    svg.addEventListener("wheel", this._onWheel = this._onWheel.bind(this), { passive: false });
    svg.addEventListener("mousedown", this._onMouseDown = this._onMouseDown.bind(this), { passive: false });
    svg.addEventListener("dblclick", this._onDoubleClick = this._onDoubleClick.bind(this), { passive: false });
    svg.addEventListener("mouseleave", this._onMouseLeave = this._onMouseLeave.bind(this), { passive: false });
    document.addEventListener("mousemove", this._onMouseMove = this._onMouseMove.bind(this), { passive: false });
    document.addEventListener("mouseup", this._onMouseUp = this._onMouseUp.bind(this), { passive: false });
    svg.style.cursor = "grab";
  }

  _zoomReset() {
    this._zoom = { k: 1, tx: 0, ty: 0 };
    this._pan = null;
    this._pinch = null;
    this._lastTap = null;
    this._applyZoom();
  }

  _applyZoom() {
    const g = this.shadowRoot?.querySelector('[data-zoom="wrap"]');
    if (!g) return;
    g.setAttribute(
      "transform",
      `translate(${this._zoom.tx} ${this._zoom.ty}) scale(${this._zoom.k})`
    );
  }

  _svgMetrics() {
    const svg = this.shadowRoot.querySelector("svg");
    if (!svg) return null;
    const r = svg.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return { r, w: KirkHillWindScada.VIEWBOX.w, h: this._vbH };
  }

  _touchStart(ev) {
    ev.preventDefault();
    const t = ev.touches;
    if (t.length === 1) {
      this._pinch = null;
      this._pan = {
        id: t[0].identifier,
        lastX: t[0].clientX,
        lastY: t[0].clientY,
        startX: t[0].clientX,
        startY: t[0].clientY,
        moved: false,
      };
    } else if (t.length >= 2) {
      this._pan = null;
      const d = Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
      this._pinch = { dist: d, k0: this._zoom.k };
    }
  }

  _touchMove(ev) {
    ev.preventDefault();
    const m = this._svgMetrics();
    if (!m) return;
    const t = ev.touches;

    if (this._pinch && t.length >= 2) {
      const d = Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
      if (!d) return;
      const midX = (t[0].clientX + t[1].clientX) / 2;
      const midY = (t[0].clientY + t[1].clientY) / 2;
      const vx = ((midX - m.r.left) * m.w) / m.r.width;
      const vy = ((midY - m.r.top) * m.h) / m.r.height;
      const z = this._zoom;
      const k2 = Math.min(
        KirkHillWindScada.MAX_ZOOM,
        Math.max(1, this._pinch.k0 * (d / this._pinch.dist))
      );
      const wx = (vx - z.tx) / z.k;
      const wy = (vy - z.ty) / z.k;
      z.k = k2;
      z.tx = vx - wx * k2;
      z.ty = vy - wy * k2;
      this._applyZoom();
    } else if (this._pan && t.length === 1 && t[0].identifier === this._pan.id) {
      const dx = t[0].clientX - this._pan.lastX;
      const dy = t[0].clientY - this._pan.lastY;
      this._pan.lastX = t[0].clientX;
      this._pan.lastY = t[0].clientY;
      if (
        Math.abs(t[0].clientX - this._pan.startX) > KirkHillWindScada.TAP_MOVE_PX ||
        Math.abs(t[0].clientY - this._pan.startY) > KirkHillWindScada.TAP_MOVE_PX
      ) {
        this._pan.moved = true;
      }
      this._zoom.tx += (dx * m.w) / m.r.width;
      this._zoom.ty += (dy * m.h) / m.r.height;
      this._applyZoom();
    }
  }

  _touchEnd(ev) {
    const t = ev.touches;

    if (this._pan && t.length === 0 && !this._pan.moved) {
      const c = ev.changedTouches[0];
      const now = Date.now();
      const dt = this._lastTap ? now - this._lastTap.at : Infinity;
      const dist = this._lastTap
        ? Math.hypot(c.clientX - this._lastTap.x, c.clientY - this._lastTap.y)
        : Infinity;
      this._lastTap = { x: c.clientX, y: c.clientY, at: now };
      if (dt < KirkHillWindScada.DOUBLE_TAP_MS && dist < 40) {
        this._zoomReset();
        this._pan = null;
        return;
      }
      const el = this.shadowRoot.elementFromPoint(c.clientX, c.clientY);
      if (el && el.closest && el.closest("[data-site-gen='panel']")) {
        this._openSiteDetail();
      } else if (el && el.closest && el.closest("[data-user-gen='panel']")) {
        this._openOwnerDetail();
      } else if (el && el.closest && el.closest("[data-grid='panel']")) {
        this._openGridDetail();
      } else {
        const g = el && el.closest ? el.closest("g.turbine") : null;
        if (g) this._openTurbine(g);
      }
      this._pan = null;
      return;
    }

    if (t.length === 1) {
      const f = t[0];
      this._pinch = null;
      this._pan = {
        id: f.identifier,
        lastX: f.clientX,
        lastY: f.clientY,
        startX: f.clientX,
        startY: f.clientY,
        moved: false,
      };
    } else if (t.length === 0) {
      this._pan = null;
      this._pinch = null;
    }
  }

  // ---- mouse wheel zoom / drag pan (browser displays) ----

  _onWheel(ev) {
    ev.preventDefault();
    const m = this._svgMetrics();
    if (!m) return;
    const delta = -ev.deltaY * 0.003;
    const factor = Math.exp(delta);
    const z = this._zoom;
    const k2 = Math.min(KirkHillWindScada.MAX_ZOOM, Math.max(KirkHillWindScada.MIN_ZOOM, z.k * factor));
    const vx = ((ev.clientX - m.r.left) * m.w) / m.r.width;
    const vy = ((ev.clientY - m.r.top) * m.h) / m.r.height;
    const wx = (vx - z.tx) / z.k;
    const wy = (vy - z.ty) / z.k;
    z.k = k2;
    z.tx = vx - wx * k2;
    z.ty = vy - wy * k2;
    this._applyZoom();
    this._updateZoomCursor();
  }

  _onMouseDown(ev) {
    if (ev.button !== 0) return;
    ev.preventDefault();
    const svg = this.shadowRoot.querySelector("svg");
    if (!svg) return;
    svg.style.cursor = "grabbing";
    this._mousePan = {
      lastX: ev.clientX,
      lastY: ev.clientY,
      moved: false,
    };
  }

  _onMouseMove(ev) {
    if (!this._mousePan) return;
    const m = this._svgMetrics();
    if (!m) return;
    const dx = (ev.clientX - this._mousePan.lastX) * m.w / m.r.width;
    const dy = (ev.clientY - this._mousePan.lastY) * m.h / m.r.height;
    this._mousePan.lastX = ev.clientX;
    this._mousePan.lastY = ev.clientY;
    if (Math.abs(dx) > 0 || Math.abs(dy) > 0) this._mousePan.moved = true;
    this._zoom.tx += dx;
    this._zoom.ty += dy;
    this._applyZoom();
  }

  _onMouseUp() {
    if (!this._mousePan) return;
    const svg = this.shadowRoot.querySelector("svg");
    if (svg) svg.style.cursor = "grab";
    if (!this._mousePan.moved) this._onDoubleClick();
    this._mousePan = null;
  }

  _onMouseLeave() {
    if (this._mousePan) {
      const svg = this.shadowRoot.querySelector("svg");
      if (svg) svg.style.cursor = "grab";
      this._mousePan = null;
    }
  }

  _onDoubleClick() {
    this._zoomReset();
    this._updateZoomCursor();
  }

  _updateZoomCursor() {
    const svg = this.shadowRoot.querySelector("svg");
    if (!svg) return;
    if (this._zoom.k > 1) {
      svg.style.cursor = "grab";
    } else {
      svg.style.cursor = "zoom-in";
    }
  }

  _zoomReset() {
    this._zoom = { k: 1, tx: 0, ty: 0 };
    this._pan = null;
    this._pinch = null;
    this._lastTap = null;
    this._mousePan = null;
    this._applyZoom();
    const svg = this.shadowRoot.querySelector("svg");
    if (svg) svg.style.cursor = "zoom-in";
  }

  _layout() {
    const tCount = this.config.turbines.length;
    const tTop = 64;
    const bh = Math.max(
      130,
      Math.min(140, Math.floor((1900 - 190 - tTop - 30) / Math.max(1, tCount)))
    );
    const pitch = bh;
    const tBottom = tTop + tCount * pitch;

    // ViewBox: dynamic height = content, width preserves container aspect ratio
    const H = tBottom + 24;
    const vb = KirkHillWindScada.VIEWBOX;
    this._vbH = H;
    this._vbW = Math.round((this._aspect || 1) * H);
    const W = this._vbW;
    const scaleX = W / KirkHillWindScada.DESIGN_W;
    const collapse = 0;
    const gridY = tBottom;
    // Scale horizontal positions from design width (1240) to current viewBox width.
    // The two columns start with a small gap (40) that shrinks to nothing, then the
    // right column keeps sliding left until it sits directly under the left column,
    // merging the staircase into a single column at narrow widths. The vertical
    // pitch gains a small gap as the columns merge so stacked boxes never touch.
    const busX = 700 * scaleX;
    const leftColX = 30 * scaleX;
    const rightColX = (30 + (190 + 40) * (1 - collapse)) * scaleX;
    const boxW = 190 * scaleX;
    const feedEndX = busX;
    const gridRectX = 930 * scaleX;
    const transformerLineEndX = gridRectX;
    const transformerLineEndY = gridY - 135;
    const gridRectW = 270 * scaleX;
    const gridRightX = gridRectX + gridRectW;
    const gridTitleX = (gridRectX + gridRightX) / 2;
    const gridDividerX1 = gridRectX + 10 * scaleX;
    const gridDividerX2 = gridRightX - 10 * scaleX;
    const chipLeftColX = 30 * scaleX;
    const chipUserGenX = 930 * scaleX;
    const chipUserGenW = gridRightX - chipUserGenX;
    // Three-column table inside the 450-px panel (750→1200):
    // Timeframe labels ≈ 101 px, Generation values ≈ 82 px, Value £ ≈ 118 px.
    // Generation right edge at 1025 (−175), Value right edge at 1184 (−16).
    // Timeframe x so widest label ends 40 px before Generation column's left
    // edge: 1025 − 82 − 40 − 101 = 802.
    const chipUserGenValueX = gridRightX - 95 * scaleX;
    const chipUserGenTitleX = 942 * scaleX;
    const chipSiteGenX = 930 * scaleX;
    const chipSiteGenW = gridRightX - chipSiteGenX;
    const chipSiteGenValueX = gridRightX - 95 * scaleX;
    const chipSiteGenTitleX = 942 * scaleX;
    const xfmrTitleX = 730 * scaleX;
    const xfmrRotateX = 730 * scaleX;

    return {
      H,
      W,
      scaleX,
      tTop,
      bh,
      pitch,
      gridY,
      busX,
      leftColX,
      rightColX,
      boxW,
      feedEndX,
      transformerLineEndX,
      transformerLineEndY,
      gridRectX,
      gridRectW,
      gridTitleX,
      gridDividerX1,
      gridDividerX2,
      chipLeftColX,
      chipUserGenX,
      chipUserGenW,
      chipUserGenTitleX,
      chipUserGenValueX,
      chipSiteGenX,
      chipSiteGenW,
      chipSiteGenTitleX,
      chipSiteGenValueX,
      xfmrTitleX,
      xfmrRotateX,
      tBottom: tTop + tCount * pitch,
    };
  }

  _fit() {
    if (!this.config || !this.shadowRoot) return;
    if (this._fitRaf) return;
    this._fitRaf = requestAnimationFrame(() => {
      this._fitRaf = null;
      this._fitNow();
    });
  }

  _fitNow() {
    if (!this.config || !this.shadowRoot) return;
    const shell = this.shadowRoot.querySelector(".shell");
    if (!shell) return;
    const r = shell.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const vb = KirkHillWindScada.VIEWBOX;
    const aspect = r.width / r.height;
    this._aspect = aspect;
    let w = Math.round(aspect * this._vbH);
    w = Math.max(vb.wMin, Math.min(vb.wMax, w));
    let h = Math.round(w / aspect);
    h = Math.max(vb.hMin, Math.min(vb.hMax, h));
    w = Math.round(aspect * h);
    if (w === this._vbW && h === this._vbH) return;
    this._vbW = w;
    this._vbH = h;
    this._render();
  }

  _buildStatic(layout) {
    const turbines = this.config.turbines;
    let turbinesHtml = "";
    let linesHtml = "";
    let dotsHtml = "";

    turbines.forEach((t, i) => {
      const x = i % 2 === 0 ? layout.leftColX : layout.rightColX;
      const cx = x + layout.boxW;
      const top = layout.tTop + i * layout.pitch;
      const cy = top + layout.bh / 2;
      const num = this._escape(t.id || `T${i + 1}`);
      const stateEntity = t.state_entity;
      if (stateEntity) this._turbineEntities.set(t.id || `T${i + 1}`, stateEntity);
      turbinesHtml += `
        <g class="turbine" data-turbine="${this._escape(t.id || `T${i + 1}`)}">
          <rect class="node-rect" x="${x}" y="${top}" width="${layout.boxW}" height="${layout.bh}" rx="8"/>
          <text class="t-id" x="${x + 14 * layout.scaleX}" y="${top + 28}">${num}</text>
          <rect class="status-pill" x="${x + 88 * layout.scaleX}" y="${top + 14}" width="${100 * layout.scaleX}" height="22" rx="11"/>
          <text class="t-status" x="${x + 138 * layout.scaleX}" y="${top + 29}"></text>
          <text class="t-label" x="${x + 14 * layout.scaleX}" y="${top + 50}">Capacity</text>
          <text class="t-op" x="${x + layout.boxW - 14 * layout.scaleX}" y="${top + 50}" text-anchor="end">—</text>
          <text class="t-label" x="${x + 14 * layout.scaleX}" y="${top + 64}">Generation</text>
          <text class="t-power" x="${x + layout.boxW - 14 * layout.scaleX}" y="${top + 64}" text-anchor="end">—</text>
          <text class="t-label" x="${x + 14 * layout.scaleX}" y="${top + 78}">Today</text>
          <text class="t-today" x="${x + layout.boxW - 14 * layout.scaleX}" y="${top + 78}" text-anchor="end">—</text>
          <text class="t-label" x="${x + 14 * layout.scaleX}" y="${top + 92}">Wind</text>
          <text class="t-wind" x="${x + layout.boxW - 14 * layout.scaleX}" y="${top + 92}" text-anchor="end">—</text>
          <text class="t-label" x="${x + 14 * layout.scaleX}" y="${top + 106}">Rotor</text>
          <text class="t-detail" x="${x + layout.boxW - 14 * layout.scaleX}" y="${top + 106}" text-anchor="end">—</text>
          <text class="t-label" x="${x + 14 * layout.scaleX}" y="${top + 120}">Since</text>
          <text class="t-last" x="${x + layout.boxW - 14 * layout.scaleX}" y="${top + 120}" text-anchor="end">—</text>
        </g>
      `;
      linesHtml += `<line class="feed-line" x1="${cx}" y1="${cy}" x2="${layout.feedEndX}" y2="${cy}"/>`;
      dotsHtml += `
        <circle class="flow-dot" data-flow="t${i}" r="5" data-len="${layout.feedEndX - cx}">
          <animateMotion dur="10s" repeatCount="indefinite"
            path="M ${cx} ${cy} L ${layout.feedEndX} ${cy}"/>
        </circle>
      `;
    });

    return { turbinesHtml, linesHtml, dotsHtml };
  }

  _buildBus(layout) {
    return `
      <g class="bus">
        <rect x="${layout.busX}" y="${layout.tTop}" width="${60 * layout.scaleX}" height="${layout.tBottom - layout.tTop}" rx="6"/>
      </g>
    `;
  }

  _buildTransformer(layout) {
    const cy = layout.gridY;
    const busCenterY = (30 + cy) / 2;
    const lineY = layout.transformerLineEndY;
    return `
      <g class="transformer">
        <line class="feed-line" x1="${layout.busX + 60 * layout.scaleX}" y1="${lineY}" x2="${layout.transformerLineEndX}" y2="${lineY}" marker-end="url(#khscada-arrow)"/>
        <text class="xfmr-title" transform="rotate(90 ${layout.xfmrRotateX} ${busCenterY})" x="${layout.xfmrTitleX}" y="${busCenterY}" text-anchor="middle">TRANSFORMER — 33 kV</text>
        <circle class="flow-dot" data-flow="grid" r="5" data-len="${layout.transformerLineEndX - (layout.busX + 60 * layout.scaleX)}">
          <animateMotion dur="10s" repeatCount="indefinite"
            path="M ${layout.busX + 60 * layout.scaleX} ${lineY} L ${layout.transformerLineEndX} ${lineY}"/>
        </circle>
      </g>
    `;
  }

  _buildGrid(layout) {
    const cy = layout.gridY;
    return `
      <g class="grid" data-grid="panel">
        <rect class="grid-rect" x="${layout.gridRectX}" y="${cy - 270}" width="${layout.gridRectW}" height="270" rx="10"/>
        <text class="grid-title" x="${layout.gridTitleX}" y="${cy - 245}" text-anchor="middle">NATIONAL</text>
        <text class="grid-title" x="${layout.gridTitleX}" y="${cy - 221}" text-anchor="middle">GRID</text>
        <line class="grid-divider" x1="${layout.gridDividerX1}" y1="${cy - 175}" x2="${layout.gridDividerX2}" y2="${cy - 175}"/>
        <text class="grid-label" x="${layout.gridTitleX}" y="${cy - 153}" text-anchor="middle">Current Export</text>
        <text class="grid-power" data-grid="power" x="${layout.gridTitleX}" y="${cy - 121}" text-anchor="middle">—</text>
        <text class="grid-unit" data-grid="power-unit" x="${layout.gridTitleX}" y="${cy - 103}" text-anchor="middle"></text>
        <line class="grid-divider" x1="${layout.gridDividerX1}" y1="${cy - 87}" x2="${layout.gridDividerX2}" y2="${cy - 87}"/>
        <text class="grid-label" x="${layout.gridTitleX}" y="${cy - 65}" text-anchor="middle">Today To Grid</text>
        <text class="grid-energy" data-grid="energy" x="${layout.gridTitleX}" y="${cy - 39}" text-anchor="middle">—</text>
        <text class="grid-unit" data-grid="energy-unit" x="${layout.gridTitleX}" y="${cy - 21}" text-anchor="middle">kWh</text>
      </g>
    `;
  }

_buildHeaderChips(layout) {
    return `
      <g class="chips">
        <!-- Top chip row: Refresh | Version | API | Alarm | Wind Speed -->
        <g class="zoom-overlay" data-zoom-reset="btn">
          <rect x="${layout.chipLeftColX}" y="24" width="${30 * layout.scaleX}" height="30" rx="8"/>
          <text x="${layout.chipLeftColX + 15 * layout.scaleX}" y="44" text-anchor="middle" style="font-size: calc(18px * var(--khscada-fs, 1))">⟲</text>
        </g>
        <g class="version-pill" data-version="indicator">
          <rect x="${layout.chipLeftColX + 40 * layout.scaleX}" y="24" width="${170 * layout.scaleX}" height="30" rx="15"/>
          <text class="version-text" data-version="text" x="${layout.chipLeftColX + 125 * layout.scaleX}" y="44" text-anchor="middle">v${KIRKHILL_WIND_SCADA_VERSION}</text>
        </g>
        <g class="api-status" data-api="indicator">
          <rect x="${layout.chipLeftColX + 220 * layout.scaleX}" y="24" width="${78 * layout.scaleX}" height="30" rx="15"/>
          <text class="api-status-text" data-api="text" x="${layout.chipLeftColX + 259 * layout.scaleX}" y="44" text-anchor="middle">API</text>
        </g>
        <g class="alarm" data-alarm="indicator">
          <rect x="${layout.chipLeftColX + 308 * layout.scaleX}" y="24" width="${130 * layout.scaleX}" height="30" rx="15"/>
          <text class="alarm-text" data-alarm="text" data-chip="active" x="${layout.chipLeftColX + 373 * layout.scaleX}" y="44" text-anchor="middle">—</text>
        </g>
        <g data-wind="panel">
          <rect x="${layout.chipLeftColX + 448 * layout.scaleX}" y="24" width="${280 * layout.scaleX}" height="30" rx="15"/>
          <text x="${layout.chipLeftColX + 458 * layout.scaleX}" y="44"><tspan class="chip-label">Wind Speed: Current </tspan><tspan class="chip-value" data-chip="wind">—</tspan><tspan class="chip-label"> Forecast: </tspan><tspan class="chip-value" data-chip="forecast">—</tspan></text>
        </g>

        <!-- Right side: Owner Generation & Capacity (below Return on investment) -->
        <text class="gen-section-heading" x="${layout.chipUserGenTitleX}" y="64">Generation, Capacity & Earnings</text>
        <g class="user-gen" data-user-gen="panel" transform="translate(0,24)">
          <rect x="${layout.chipUserGenX}" y="292" width="${layout.chipUserGenW}" height="232" rx="8"/>
          <text class="user-gen-title" x="${layout.chipUserGenTitleX}" y="314">Owner</text>
          <text class="user-gen-colh" data-colh="label" x="${layout.chipUserGenTitleX}" y="336">Timeframe</text>
          <text class="user-gen-colh" data-colh="gen" x="${layout.chipUserGenValueX}" y="336" text-anchor="end">Generation</text>
          <!-- Generation timeframes -->
          <text class="user-gen-label" x="${layout.chipUserGenTitleX}" y="358">Yesterday</text>
          <text class="user-gen-value" data-user-gen="gen-yesterday" x="${layout.chipUserGenValueX}" y="358" text-anchor="end">—</text>
          <text class="user-gen-label" x="${layout.chipUserGenTitleX}" y="378">Today</text>
          <text class="user-gen-value" data-user-gen="gen-today" x="${layout.chipUserGenValueX}" y="378" text-anchor="end">—</text>
          <text class="user-gen-label" x="${layout.chipUserGenTitleX}" y="398">Week</text>
          <text class="user-gen-value" data-user-gen="gen-week" x="${layout.chipUserGenValueX}" y="398" text-anchor="end">—</text>
          <text class="user-gen-label" x="${layout.chipUserGenTitleX}" y="418">Month</text>
          <text class="user-gen-value" data-user-gen="gen-month" x="${layout.chipUserGenValueX}" y="418" text-anchor="end">—</text>
          <text class="user-gen-label" x="${layout.chipUserGenTitleX}" y="438">YTD</text>
          <text class="user-gen-value" data-user-gen="gen-ytd" x="${layout.chipUserGenValueX}" y="438" text-anchor="end">—</text>
          <text class="user-gen-label" x="${layout.chipUserGenTitleX}" y="458">Last 12 months</text>
          <text class="user-gen-value" data-user-gen="gen-year" x="${layout.chipUserGenValueX}" y="458" text-anchor="end">—</text>
          <text class="user-gen-label" x="${layout.chipUserGenTitleX}" y="478">All time</text>
          <text class="user-gen-value" data-user-gen="gen-alltime" x="${layout.chipUserGenValueX}" y="478" text-anchor="end">—</text>
          <text class="user-gen-label" x="${layout.chipUserGenTitleX}" y="498">Your output (W)</text>
          <text class="user-gen-value user-gen-share" data-user-gen="share" x="${layout.chipUserGenValueX}" y="498" text-anchor="end">—</text>
          <text class="user-gen-label" x="${layout.chipUserGenTitleX}" y="518">Share (‱)</text>
          <text class="user-gen-value" data-user-gen="sharepct" x="${layout.chipUserGenValueX}" y="518" text-anchor="end">—</text>
        </g>

        <!-- Right side: Site Generation & Capacity (below Owner) -->
        <g class="site-gen" data-site-gen="panel" transform="translate(0,24)">
          <rect x="${layout.chipSiteGenX}" y="548" width="${layout.chipSiteGenW}" height="232" rx="8"/>
          <text class="site-gen-title" x="${layout.chipSiteGenTitleX}" y="570">Site</text>
          <text class="site-gen-colh" data-colh="label" x="${layout.chipSiteGenTitleX}" y="592">Timeframe</text>
          <text class="site-gen-colh" data-colh="gen" x="${layout.chipSiteGenValueX}" y="592" text-anchor="end">Generation</text>
          <!-- Site timeframes -->
          <text class="site-gen-label" x="${layout.chipSiteGenTitleX}" y="614">Yesterday</text>
          <text class="site-gen-value" data-site-gen="gen-yesterday" x="${layout.chipSiteGenValueX}" y="614" text-anchor="end">—</text>
          <text class="site-gen-label" x="${layout.chipSiteGenTitleX}" y="634">Today</text>
          <text class="site-gen-value" data-site-gen="gen-today" x="${layout.chipSiteGenValueX}" y="634" text-anchor="end">—</text>
          <text class="site-gen-label" x="${layout.chipSiteGenTitleX}" y="654">Week</text>
          <text class="site-gen-value" data-site-gen="gen-week" x="${layout.chipSiteGenValueX}" y="654" text-anchor="end">—</text>
          <text class="site-gen-label" x="${layout.chipSiteGenTitleX}" y="674">Month</text>
          <text class="site-gen-value" data-site-gen="gen-month" x="${layout.chipSiteGenValueX}" y="674" text-anchor="end">—</text>
          <text class="site-gen-label" x="${layout.chipSiteGenTitleX}" y="694">YTD</text>
          <text class="site-gen-value" data-site-gen="gen-ytd" x="${layout.chipSiteGenValueX}" y="694" text-anchor="end">—</text>
          <text class="site-gen-label" x="${layout.chipSiteGenTitleX}" y="714">Last 12 months</text>
          <text class="site-gen-value" data-site-gen="gen-year" x="${layout.chipSiteGenValueX}" y="714" text-anchor="end">—</text>
          <text class="site-gen-label" x="${layout.chipSiteGenTitleX}" y="734">All time</text>
          <text class="site-gen-value" data-site-gen="gen-alltime" x="${layout.chipSiteGenValueX}" y="734" text-anchor="end">—</text>
          <text class="site-gen-label" x="${layout.chipSiteGenTitleX}" y="754">Capacity Factor</text>
          <text class="site-gen-value" data-site-gen="capacity" x="${layout.chipSiteGenValueX}" y="754" text-anchor="end">—</text>
          <text class="site-gen-label" x="${layout.chipSiteGenTitleX}" y="774">Power (MW)</text>
          <text class="site-gen-value" data-site-gen="power" x="${layout.chipSiteGenValueX}" y="774" text-anchor="end">—</text>
        </g>

        <!-- Return on investment: at the top of the right column, above Owner
             and Site, in the same box and columns -- finance leads the column.
             Clicking it opens the ledger modal -- this is the only place money
             appears on the card. -->
        <g class="roi-gen" data-roi-panel="group">
          <rect x="${layout.chipSiteGenX}" y="76" width="${layout.chipSiteGenW}" height="216" rx="8"/>
          <text class="site-gen-title" x="${layout.chipSiteGenTitleX}" y="98">Return on investment</text>
          <text class="site-gen-colh" data-colh="label" x="${layout.chipSiteGenTitleX}" y="120">Measure</text>
          <text class="site-gen-colh" data-colh="gen" x="${layout.chipSiteGenValueX}" y="120" text-anchor="end">Value</text>

          <text class="site-gen-label" x="${layout.chipSiteGenTitleX}" y="142">Invested</text>
          <text class="site-gen-value" data-roi-cell="invested" x="${layout.chipSiteGenValueX}" y="142" text-anchor="end">—</text>
          <text class="site-gen-label" x="${layout.chipSiteGenTitleX}" y="162">Payments from Co-op</text>
          <text class="site-gen-value" data-roi-cell="board" x="${layout.chipSiteGenValueX}" y="162" text-anchor="end">—</text>
          <text class="site-gen-label" x="${layout.chipSiteGenTitleX}" y="182">Your estimates</text>
          <text class="site-gen-value" data-roi-cell="self" x="${layout.chipSiteGenValueX}" y="182" text-anchor="end">—</text>
          <text class="site-gen-label" x="${layout.chipSiteGenTitleX}" y="202">Payment periods</text>
          <text class="site-gen-value" data-roi-cell="periods" x="${layout.chipSiteGenValueX}" y="202" text-anchor="end">—</text>
          <!-- The split, as rows like every other figure: capital returned
               shows £ and %, interest is the ROI it grows, Total ROI is the
               two summed against the capital in force. Each reads — until a
               split and capital exist (withheld, never invented). -->
          <text class="site-gen-label" x="${layout.chipSiteGenTitleX}" y="222">Capital returned</text>
          <text class="site-gen-value" data-roi-cell="capital" x="${layout.chipSiteGenValueX}" y="222" text-anchor="end">—</text>
          <text class="site-gen-label" x="${layout.chipSiteGenTitleX}" y="242">Interest ROI</text>
          <text class="site-gen-value" data-roi-cell="interest" x="${layout.chipSiteGenValueX}" y="242" text-anchor="end">—</text>
          <text class="site-gen-label" x="${layout.chipSiteGenTitleX}" y="262">Average interest</text>
          <text class="site-gen-value" data-roi-cell="avgint" x="${layout.chipSiteGenValueX}" y="262" text-anchor="end">—</text>
          <text class="site-gen-label" x="${layout.chipSiteGenTitleX}" y="282">Total ROI</text>
          <text class="site-gen-value" data-roi-cell="roi" x="${layout.chipSiteGenValueX}" y="282" text-anchor="end">—</text>
        </g>
      </g>
    `;
  }

  // ---- live update ------------------------------------------------------

  _update() {
    if (!this.config || !this.shadowRoot) return;
    const root = this.shadowRoot;
    const config = this.config;

    // National grid: owner & site export and to-grid-today.
    const ownerEnergyKwh = this._num(config.owner_grid_energy_entity);
    const siteEnergyKwh = this._num(config.grid_energy_entity);
    const ownerPowerKw = this._num(config.owner_power_entity);
    const sitePowerMw = this._num(config.farm_power_entity);

    // Owner export is reported in kW, but the API often has no value for the
    // tiny owner share. Fall back to scaling the site export by the owner's
    // share of today's generation when owner power is unavailable.
    let ownerExportKw = ownerPowerKw;
    if (
      ownerExportKw === null &&
      sitePowerMw !== null &&
      ownerEnergyKwh !== null &&
      siteEnergyKwh !== null &&
      siteEnergyKwh > 0
    ) {
      ownerExportKw = sitePowerMw * 1000 * (ownerEnergyKwh / siteEnergyKwh);
    }
    // The fallback above derives output from site power and today's energy
    // ratio -- a derived figure, which the colour rule must see.
    const exportDerived = ownerPowerKw === null && ownerExportKw !== null;
    const ownerPowerText = this._powerText(ownerExportKw);
    let sitePowerText =
      sitePowerMw === null ? { value: "—", unit: "" } : { value: this._fmt(sitePowerMw, 2), unit: "MW" };
    this._setText(root, '[data-grid="power"]', sitePowerText.value);
    this._setText(root, '[data-grid="power-unit"]', sitePowerText.unit);

    const siteEnergy = this._scaleKwh(siteEnergyKwh);
    this._setText(root, '[data-grid="energy"]', siteEnergy.value);
    this._setText(root, '[data-grid="energy-unit"]', siteEnergy.unit);

    // Header chips
    const wind = this._num(config.wind_speed_entity);
    this._setText(root, '[data-chip="wind"]', wind === null ? "—" : `${this._fmt(wind)} m/s`);
    const active = this._num(config.active_entity);
    this._setText(root, '[data-chip="active"]', active === null ? "—" : `${this._fmt(active, 0)} Turbines Active`);
    const forecast = this._num(config.wind_forecast_entity);
    this._setText(root, '[data-chip="forecast"]', forecast === null ? "—" : `${this._fmt(forecast)} m/s`);

    // Generation & capacity panel (top right) — timeframe values
    (config.owner_generation_entities || []).forEach((item) => {
      const key = `gen-${item.name.toLowerCase().replace(/\s/g, "")}`;
      const val = this._num(item.entity);
      const scaled = val !== null ? this._scaleKwh(val) : { value: "—", unit: "" };
      this._setText(root, `[data-user-gen="${key}"]`, scaled.value === "—" ? scaled.value : `${scaled.value} ${scaled.unit}`);
      this._setCellTone(root.querySelector(`[data-user-gen="${key}"]`), item.entity);
    });


    const siteCap = this._num(config.capacity_entity);
    // Your share: owner export power is reported in kW; display in watts.
    this._setText(root, '[data-user-gen="share"]', ownerExportKw === null ? "—" : `${this._fmt(ownerExportKw * 1000, 0)} W`);
    this._setCellTone(
      root.querySelector('[data-user-gen="share"]'),
      config.owner_power_entity,
      exportDerived ? "derived" : null,
    );
    // Owner share (per myriad, ‱) as the single source of truth. Prefer the
    // capacity-derived owner_share entity (in %) when set; it is the fixed share
    // of watts bought and does not vary with generation or capacity factor.
    // Fall back to today's observed owner/site generation ratio.
    const ownerSharePct = this._num(config.owner_share_entity);
    const sharePct =
      ownerSharePct !== null
        ? ownerSharePct
        : ownerEnergyKwh !== null && siteEnergyKwh !== null && siteEnergyKwh > 0
          ? (ownerEnergyKwh / siteEnergyKwh) * 100
          : null;
    this._setText(root, '[data-user-gen="sharepct"]', sharePct === null ? "—" : `${this._fmt(sharePct * 100, 2)}‱`);
    // Share (‱) is a derived ratio whichever source feeds it: the
    // capacity-derived entity or today's generation-ratio fallback.
    this._setCellTone(
      root.querySelector('[data-user-gen="sharepct"]'),
      config.owner_share_entity,
      "derived",
    );



    // Site Capacity panel — timeframe values
    (config.site_generation_entities || []).forEach((item) => {
      const key = `gen-${item.name.toLowerCase().replace(/\s/g, "")}`;
      const val = this._num(item.entity);
      const scaled = val !== null ? this._scaleKwh(val) : { value: "—", unit: "" };
      this._setText(root, `[data-site-gen="${key}"]`, scaled.value === "—" ? scaled.value : `${scaled.value} ${scaled.unit}`);
      this._setCellTone(root.querySelector(`[data-site-gen="${key}"]`), item.entity);
    });

    this._setText(root, '[data-site-gen="capacity"]', siteCap === null ? "—" : `${this._fmt(siteCap, 1)}%`);
    this._setCellTone(root.querySelector('[data-site-gen="capacity"]'), config.capacity_entity);
    sitePowerText = sitePowerMw === null ? { value: "—", unit: "" } : { value: this._fmt(sitePowerMw, 2), unit: "MW" };
    this._setText(root, '[data-site-gen="power"]', `${sitePowerText.value} ${sitePowerText.unit}`);
    this._setCellTone(
      root.querySelector('[data-site-gen="power"]'),
      config.farm_power_entity,
    );


    // Return on investment panel — the ledger's headline, drawn like Owner and
    // Site: what went in, then what it produced. The rate and the current
    // period's figure stay in the modal — the rate sits on every row there, and
    // the current period is blank whenever it is undeclared.
    const ledgerId = config.payment_ledger_entity;
    const setRoi = (name, value) => this._setText(root, `[data-roi-cell="${name}"]`, value);
    const gbpOf = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? "—" : `£${this._fmt(Number(v), 2)}`);
    const roiAttrs = ledgerId && this._hass?.states?.[ledgerId] ? this._hass.states[ledgerId].attributes || {} : null;
    if (!roiAttrs) {
      ["invested", "board", "self", "capital", "interest", "avgint", "roi", "periods"].forEach((cell) => setRoi(cell, "—"));
    } else {
      const roiRecords = Array.isArray(roiAttrs.records) ? roiAttrs.records : [];
      const investedSrc = roiAttrs.invested_source ?? null;
      const investedGbp = investedSrc === "user"
        ? roiAttrs.invested_gbp
        : investedSrc === "derived" ? roiAttrs.invested_derived_gbp : null;
      setRoi("invested", investedGbp === null || investedGbp === undefined ? "Not set" : `£${this._fmt(Number(investedGbp), 2)}`);
      setRoi("board", gbpOf(roiAttrs.board_total_gbp));
      setRoi("self", gbpOf(roiAttrs.self_total_gbp));
      // Board-confirmed money on the panel: Payments from Co-op goes green
      // the moment a board total exists -- the same green as a board period's
      // figure in the modal list. Inline style again: .site-gen-value would
      // otherwise paint it the value amber.
      const boardCell = root.querySelector('[data-roi-cell="board"]');
      if (boardCell) {
        const boardTotal = roiAttrs.board_total_gbp;
        boardCell.style.fill =
          boardTotal !== null && boardTotal !== undefined && Number.isFinite(Number(boardTotal))
            ? "var(--success-color, #4caf50)"
            : "";
      }
      const roiPct = roiAttrs.total_roi_pct;
      setRoi("roi", roiPct === null || roiPct === undefined ? "—" : `${this._fmt(Number(roiPct), 2)}%`);
      setRoi("periods", `${roiRecords.length}`);
    }
    // (The panel's All Payments row was dropped: with own estimates excluded
    // from money by rule, it was Co-op plus guesses -- redundant when clean,
    // contaminated when not. The sum still lives in attrs.total_gbp and in
    // the modal's stats and split line.)
    // Green is the member's own figure; amber the derived auto-fill, still
    // provisional until they enter their own or tick that it matches; no fill
    // means "Not set". Return reads amber for the same reason while it
    // measures against derived capital. Inline style, not a fill attribute:
    // the stylesheet's `text { fill: ... }` outranks a presentation
    // attribute, which is exactly why the panel refused to colour in.
    const investedCell = root.querySelector('[data-roi-cell="invested"]');
    if (investedCell) {
      const fillSrc = roiAttrs ? (roiAttrs.invested_source ?? null) : null;
      if (fillSrc === "user") {
        investedCell.style.fill = "var(--success-color, #4caf50)";
      } else if (fillSrc === "derived") {
        investedCell.style.fill = "var(--khscada-warn-color, #ffb300)";
      } else {
        investedCell.style.fill = "";
      }
    }
    const roiCell = root.querySelector('[data-roi-cell="roi"]');
    if (roiCell) {
      // ROI goes green only for confirmed capital over pure board money: any
      // own estimate in the ledger -- or capital still derived -- keeps it
      // amber, because the return then rests on guesses or an unconfirmed
      // figure. Provisional on two counts still reads amber once.
      const roiValue = roiAttrs ? roiAttrs.total_roi_pct : null;
      const selfMoney = roiAttrs
        && roiAttrs.self_total_gbp !== null
        && roiAttrs.self_total_gbp !== undefined;
      const roiSrc = roiAttrs ? (roiAttrs.invested_source ?? null) : null;
      if (roiValue === null || roiValue === undefined) {
        roiCell.style.fill = "";
      } else if (selfMoney || roiSrc === "derived") {
        roiCell.style.fill = "var(--khscada-warn-color, #ffb300)";
      } else if (roiSrc === "user") {
        roiCell.style.fill = "var(--success-color, #4caf50)";
      } else {
        roiCell.style.fill = "";
      }
    }
    // The split as rows: capital returned (payback, shown in £ and %) and
    // interest (the ROI each payment grows). Each withholds to "—" until its
    // own half and the capital in force exist, and colours with Total ROI:
    // green for confirmed capital over pure board money, amber while the
    // capital is derived or own estimates contaminate the ledger.
    const splitSrc = roiAttrs ? (roiAttrs.invested_source ?? null) : null;
    const splitSelf = Boolean(
      roiAttrs
      && roiAttrs.self_total_gbp !== null
      && roiAttrs.self_total_gbp !== undefined
    );
    const splitInForce = splitSrc === "user"
      ? (roiAttrs ? roiAttrs.invested_gbp : null)
      : splitSrc === "derived"
        ? (roiAttrs ? roiAttrs.invested_derived_gbp : null)
        : null;
    const splitCanPct = splitInForce !== null && splitInForce !== undefined && Number(splitInForce) > 0;
    const splitColour = splitSelf || splitSrc === "derived"
      ? "var(--khscada-warn-color, #ffb300)"
      : splitSrc === "user"
        ? "var(--success-color, #4caf50)"
        : "";
    const capitalCell = root.querySelector('[data-roi-cell="capital"]');
    if (capitalCell) {
      const capT = roiAttrs ? roiAttrs.capital_total_gbp : null;
      const capFig = Boolean(splitCanPct && capT !== null && capT !== undefined);
      capitalCell.textContent = capFig
        ? `${this._gbp(Number(capT))} · ${this._fmt(Number(capT) / Number(splitInForce) * 100, 2)}%`
        : "—";
      capitalCell.style.fill = capFig ? splitColour : "";
    }
    const interestCell = root.querySelector('[data-roi-cell="interest"]');
    if (interestCell) {
      const intT = roiAttrs ? roiAttrs.interest_total_gbp : null;
      const intFig = Boolean(splitCanPct && intT !== null && intT !== undefined);
      interestCell.textContent = intFig
        ? `${this._fmt(Number(intT) / Number(splitInForce) * 100, 2)}%`
        : "—";
      interestCell.style.fill = intFig ? splitColour : "";
    }
    // Payment periods: green while every period is board-confirmed, amber the
    // moment an own estimate joins -- the contamination rule, no capital
    // dimension (a count is not an ROI). No periods at all keeps the default
    // colour and its dash.
    const periodsCell = root.querySelector('[data-roi-cell="periods"]');
    if (periodsCell) {
      const hasPeriods = Boolean(
        roiAttrs && Array.isArray(roiAttrs.records) && roiAttrs.records.length
      );
      periodsCell.style.fill = !hasPeriods
        ? ""
        : splitSelf
          ? "var(--khscada-warn-color, #ffb300)"
          : "var(--success-color, #4caf50)";
    }
    // Average interest payment: known interest over the periods that
    // declared a split -- never divide by a period whose interest is unknown.
    // Capital is excluded entirely (the owner's rule), so the figure is pure
    // board money: green while the ledger is clean, amber once an own
    // estimate joins. Derived capital does not touch it: this number never
    // mentions capital.
    const avgCell = root.querySelector('[data-roi-cell="avgint"]');
    if (avgCell) {
      const avg = roiAttrs ? roiAttrs.average_interest_payment_gbp : null;
      avgCell.textContent =
        avg !== null && avg !== undefined && Number.isFinite(Number(avg))
          ? this._gbp(Number(avg))
          : "—";
      avgCell.style.fill =
        avg === null || avg === undefined
          ? ""
          : splitSelf
            ? "var(--khscada-warn-color, #ffb300)"
            : "var(--success-color, #4caf50)";
    }

    // Version pill: Running vs Latest, green up-to-date, amber update available
    const versionPill = root.querySelector('[data-version="indicator"]');
    if (versionPill) {
      const updateEntity = "update.kirk_hill_wind_farm_update";
      const installed = this._attr(updateEntity, "installed_version") || `v${KIRKHILL_WIND_SCADA_VERSION}`;
      const latest = this._attr(updateEntity, "latest_version") || installed;
      const updateAvail = installed !== latest;
      versionPill.classList.toggle("update-available", updateAvail);
      this._setText(root, '[data-version="text"]', `Running: ${installed}  Latest: ${latest}`);
    }

    // Turbine status pill: green all active, amber some offline, red all off
    const alarmIndicator = root.querySelector('[data-alarm="indicator"]');
    if (alarmIndicator) {
      const active = this._num(config.active_entity);
      const total = config.turbines.length;
      const offline = active === null ? total : total - active;
      alarmIndicator.classList.toggle("fault", offline >= total);
      alarmIndicator.classList.toggle("warn", offline > 0 && offline < total);
    }

    // API connectivity pill: green OK, amber rate-limited, red down (flashes)
    const apiIndicator = root.querySelector('[data-api="indicator"]');
    if (apiIndicator) {
      const apiEntity = config.api_status_entity;
      const apiState = apiEntity ? this._str(apiEntity) : "";
      const apiUp = apiState === "on";
      const apiUnavailable = !apiEntity || apiState === "" || apiState === "unavailable" || apiState === "unknown";
      const inDown = !apiUnavailable && !apiUp;
      const rateLimited = apiUp && this._attr(apiEntity, "rate_limited") === true;
      apiIndicator.classList.toggle("api-down", inDown);
      apiIndicator.classList.toggle("api-rate-limited", rateLimited);
      this._setText(
        root,
        '[data-api="text"]',
        apiUp ? (rateLimited ? "API LIMITED" : "API OK") : inDown ? "API DOWN" : "API —"
      );
    }

    // Turbines
    const totalKw = config.turbines.reduce((sum, t) => {
      const p = this._num(t.power_entity);
      return sum + (Number.isFinite(p) ? p : 0);
    }, 0);

    config.turbines.forEach((t, i) => {
      const node = root.querySelector(`[data-turbine="${CSS.escape(t.id || `T${i + 1}`)}"]`);
      if (!node) return;
      const power = this._num(t.power_entity);
      const stateText = this._str(t.state_entity);
      const category = this._attr(t.state_entity, "status_category");
      const status = this._statusFor(stateText, category);
      const today = this._scaleKwh(this._num(t.generation_today_entity));
      const rotor = this._num(t.rotor_entity);
      const wind = this._num(t.wind_speed_entity);
      const opPct = this._num(t.capacity_entity);
      const last = this._fmtTime(this._attr(t.state_entity, "status_started_at"));

      this._setText(node, ".t-power", power === null ? "—" : `${this._fmt(power, 0)} kW`);
      this._setText(node, ".t-status", status.label);
      this._setText(node, ".t-op", opPct === null ? "—" : `${this._fmt(opPct, 1)}%`);
      this._setText(node, ".t-wind", wind === null ? "—" : `${this._fmt(wind)} m/s`);
      this._setText(node, ".t-today", today.value === "—" ? "—" : `${today.value} ${today.unit}`);
      this._setText(node, ".t-detail", rotor === null ? "—" : `${this._fmt(rotor, 1)} rpm`);
      this._setText(node, ".t-last", last);
      const pill = node.querySelector(".status-pill");
      if (pill) {
        pill.setAttribute("class", "status-pill " + status.class);
        pill.removeAttribute("fill");
      }
      const statusText = node.querySelector(".t-status");
      if (statusText) statusText.style.fill = status.color;
      node.querySelectorAll(".node-rect").forEach((r) => r.setAttribute("data-status", status.label));

      // Flow dot speed
      const dot = root.querySelector(`[data-flow="t${i}"]`);
      if (dot) {
        const len = parseFloat(dot.getAttribute("data-len")) || 0;
        const dur = this._dotDur(power, len);
        dot.setAttribute("opacity", dur ? "1" : "0");
        const motion = dot.querySelector("animateMotion");
        if (motion && dur) motion.setAttribute("dur", dur);
      }
    });

    // Bus → grid flow dot
    const busDot = root.querySelector('[data-flow="grid"]');
    if (busDot) {
      const len = parseFloat(busDot.getAttribute("data-len")) || 0;
      const dur = this._dotDur(totalKw, len);
      busDot.setAttribute("opacity", dur ? "1" : "0");
      const motion = busDot.querySelector("animateMotion");
      if (motion && dur) motion.setAttribute("dur", dur);
    }

    // Chip rects are drawn with nominal widths; size them to the real text now
    // that every label has been written.
    this._fitChips();

    // Generation figures are re-laid against the panel edge so a long number
    // can never spill over the labels.
    this._fitValueColumns();

    // An open ROI modal reads the same attributes, so it gets the same refresh
    // -- but only while it shows the list; a half-typed form is never rebuilt.
    this._refreshRoiModal();
  }

  // Size each top-row pill to the text it actually holds, then lay the row out
  // left to right. The pill labels are rewritten at runtime ("Running: x Latest:
  // y", "API LIMITED", "7/8 Active"), so a fixed rect width either clips longer
  // values or leaves a permanently oversized pill. Measuring the rendered text
  // keeps every pill snug regardless of what it is showing.
  _fitChips() {
    const root = this.shadowRoot;
    if (!root) return;
    const svg = root.querySelector("svg");
    if (!svg) return;

    const layout = this._layout();
    const gap = 10 * layout.scaleX;
    const padX = 10 * layout.scaleX;
    let x = layout.chipLeftColX;

    // Measure first: getComputedTextLength forces layout, so batching avoids
    // repeated reflow as each pill is repositioned.
    //
    // Text is measured in viewBox user units, which is the same space the rect
    // x/width attributes live in, so measured widths and laid-out positions can
    // be added together directly. The design-space constants below are
    // multiplied by scaleX to bring them into that same space.
    const items = [];
    const measure = (groupSel, textSel, opts = {}) => {
      const g = root.querySelector(groupSel);
      if (!g) return;
      const text = g.querySelector(textSel);
      const rect = g.querySelector("rect");
      if (!text || !rect) return;
      let w = 0;
      try { w = text.getComputedTextLength(); } catch { w = 0; }
      if (!w) return;
      items.push({ g, text, rect, w, ...opts });
    };

    measure("[data-zoom-reset='btn']", "text", { fixed: 30 });
    measure("[data-version='indicator']", "[data-version='text']");
    measure("[data-api='indicator']", "[data-api='text']");
    measure("[data-alarm='indicator']", "[data-alarm='text']");
    // The wind chip holds several tspans but is a single <text>, so the same
    // measurement applies; it is simply last in the row.
    measure("[data-wind='panel']", "text");

    // Right edge of the chip row, in viewBox units. The Owner panel starts at
    // 930 design units; keep a small margin so the wind pill never touches it.
    const rowRight = 930 * layout.scaleX - 8 * layout.scaleX;

    for (const { text, rect, w, fixed } of items) {
      const contentW = fixed ? fixed * layout.scaleX : w + padX * 2;
      const clampedW = Math.max(0, Math.min(contentW, rowRight - x));
      rect.setAttribute("x", x);
      rect.setAttribute("width", clampedW);
      if (text.getAttribute("text-anchor") === "middle") {
        text.setAttribute("x", x + clampedW / 2);
      } else {
        text.setAttribute("x", x + padX);
      }
      x += clampedW + gap;
    }
  }

  // The columns are drawn at fixed positions, but a long generation figure is
  // wider than the design gap and would spill over the labels. Every update
  // re-lays them from the widest text measured across BOTH panels, so the
  // Owner and Site boxes always share the same geometry, and the boxes widen
  // leftward together (stopping clear of the bus) when the labels need more
  // room than the design panel allows. Money appears nowhere here any more --
  // the Value column belongs to the ROI card -- so generation owns the
  // right-hand edge of both panels.
  _fitValueColumns() {
    const root = this.shadowRoot;
    if (!root) return;
    const layout = this._layout();
    const scaleX = layout.scaleX;

    const widest = (sel) => {
      let w = 0;
      root.querySelectorAll(sel).forEach((el) => {
        let len = 0;
        try { len = el.getComputedTextLength(); } catch { len = 0; }
        if (len > w) w = len;
      });
      return w;
    };

    // Widest text in each column, measured across both panels; the section
    // heading is a full-width title, so it is excluded from label measurement.
    const widestLabel = widest('[data-colh="label"], .user-gen-label, .site-gen-label, .user-gen-title, .site-gen-title');
    const widestGen = widest('[data-colh="gen"], [data-user-gen^="gen-"], [data-user-gen="share"], [data-user-gen="sharepct"], [data-site-gen^="gen-"], [data-site-gen="capacity"], [data-site-gen="power"]');

    const gap = 16 * scaleX;
    const gridRightX = layout.gridRectX + layout.gridRectW;
    const rightX = gridRightX - 16 * scaleX;
    // The Value (£) column is gone -- all money lives on the ROI card -- so
    // generation takes the right-hand edge it used to own instead of leaving a
    // dead gap where the pounds column was.
    const genX = rightX;
    // Label column keeps its design anchor unless the shifted generation column
    // would collide with it; the panel then widens leftward to make room. The
    // box may slide left only until it meets the bus (700→760): never paint
    // over it, so the label floor is bus right edge + pill inset + margin.
    let labelLeft = layout.chipUserGenTitleX;
    const neededLabelLeft = genX - widestGen - gap - widestLabel;
    const busRightEdge = layout.busX + 60 * layout.scaleX;
    if (neededLabelLeft < labelLeft) labelLeft = Math.max(neededLabelLeft, busRightEdge + 12 * layout.scaleX + 8 * layout.scaleX);
    const panelLeft = Math.max(busRightEdge + 8 * layout.scaleX, Math.min(layout.chipUserGenX, labelLeft - 12 * scaleX));

    const setX = (sel, x) => root.querySelectorAll(sel).forEach((el) => el.setAttribute("x", x));
    setX(
      '[data-colh="label"], .user-gen-label, .site-gen-label, .user-gen-title, .site-gen-title, .gen-section-heading',
      labelLeft
    );
    setX(
      '[data-colh="gen"], [data-user-gen^="gen-"], [data-user-gen="share"], [data-user-gen="sharepct"], [data-site-gen^="gen-"], [data-site-gen="capacity"], [data-site-gen="power"], [data-roi-cell]',
      genX
    );

    root.querySelectorAll("[data-user-gen='panel'], [data-site-gen='panel'], [data-roi-panel='group']").forEach((panel) => {
      const rect = panel.querySelector("rect");
      if (rect) {
        rect.setAttribute("x", panelLeft);
        rect.setAttribute("width", gridRightX - panelLeft);
      }
    });
  }

  _setText(root, selector, value) {
    const el = root.querySelector(selector);
    if (el) el.textContent = value;
  }

  // ---- styles -----------------------------------------------------------

  _styles() {
    return `
      :host {
        display: block; width: 100%; height: 100%; -webkit-tap-highlight-color: transparent;
        

        
        
        
        
        --khscada-font-family: var(--primary-font-family, var(--font-family, Roboto, sans-serif));
        --khscada-primary-color: var(--primary-text-color, var(--text-primary-color, #1c2026));
        --khscada-secondary-color: var(--secondary-text-color, #546e7a);
        --khscada-disabled-color: var(--disabled-text-color, var(--secondary-text-color, #9e9e9e));
        --khscada-accent-color: var(--primary-color, #0284c7);
        --khscada-success-color: var(--success-color, #16a34a);
        --khscada-error-color: var(--error-color, #ef4444);
        --khscada-warn-color: var(--warning-color, #f59e0b);
        --khscada-power-color: var(--khscada-warn-color, #ffb300);
        --khscada-wind-color: #4fc3f7;
        --khscada-card-bg: var(--card-background-color, var(--paper-card-background-color, #ffffff));
        --khscada-panel-bg: var(--card-background-color, var(--paper-card-background-color, #ffffff));
        --khscada-bus-bg: color-mix(in srgb, var(--primary-color, #0284c7) 8%, transparent);
        --khscada-grid-bg: color-mix(in srgb, var(--success-color, #16a34a) 8%, transparent);
        --khscada-alarm-ok-bg: color-mix(in srgb, var(--success-color, #4caf50) 10%, transparent);
        --khscada-alarm-warn-bg: color-mix(in srgb, var(--warning-color, #ffb300) 10%, transparent);
        --khscada-alarm-fault-bg: color-mix(in srgb, var(--error-color, #ef5350) 10%, transparent);
        --khscada-divider: var(--divider-color, var(--ha-divider-color, #cbd5e1));
      }
      ha-card { overflow: hidden; height: calc(100vh - 64px); box-sizing: border-box; background: transparent; }
      .shell { padding: 12px; background: var(--khscada-card-bg); border-radius: 12px; height: 100%; box-sizing: border-box; }
      svg { width: 100%; height: 100%; display: block; touch-action: none; user-select: none; -webkit-user-select: none; }

      /* Modal chart timeframe bar */
      .time-range-bar.modal-time-range { margin: 10px 0 6px; padding: 6px 10px; }
      .time-range-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 8px 12px; background: var(--khscada-card-bg); border-radius: 12px; margin-bottom: 8px; }
      .time-range-label { font: 600 var(--ha-font-size-small, 14px) var(--khscada-font-family); color: var(--khscada-secondary-color); margin-right: 4px; text-transform: uppercase; letter-spacing: 0.5px; }
      .time-range-btn { font: 600 var(--ha-font-size-small, 14px) var(--khscada-font-family); color: var(--khscada-secondary-color); background: var(--khscada-divider); border: none; border-radius: 14px; padding: 4px 12px; cursor: pointer; }
      .time-range-btn:hover { color: var(--khscada-primary-color); }
      .time-range-btn.active { background: color-mix(in srgb, var(--khscada-accent-color) 20%, transparent); color: var(--khscada-accent-color); }
      .bg { fill: var(--khscada-card-bg); }
      text { font-family: var(--khscada-font-family); fill: var(--khscada-primary-color); }

      /* Lines */
      .feed-line { stroke: var(--khscada-accent-color); stroke-opacity: 0.35; stroke-width: 3; }
      .flow-dot { fill: var(--khscada-accent-color); }

      /* Turbine nodes */
      .node-rect { fill: var(--khscada-card-bg); stroke: var(--khscada-divider); stroke-width: 1.5; }
      .node-rect[data-status] { opacity: 1; }
      .turbine:hover .node-rect { stroke: var(--khscada-accent-color); }
      .t-id { font: 600 calc(var(--ha-font-size-xlarge, 20px) * var(--khscada-fs, 1)) var(--khscada-font-family); fill: var(--khscada-primary-color); }
      .status-pill { fill: color-mix(in srgb, var(--khscada-success-color) 15%, var(--khscada-card-bg)); }
      .status-pill.status-running { fill: color-mix(in srgb, var(--khscada-success-color) 15%, var(--khscada-card-bg)); }
      .status-pill.status-ready { fill: color-mix(in srgb, var(--khscada-accent-color) 15%, var(--khscada-card-bg)); }
      .status-pill.status-starting { fill: color-mix(in srgb, var(--khscada-warn-color) 15%, var(--khscada-card-bg)); }
      .status-pill.status-curtailed { fill: color-mix(in srgb, var(--khscada-warn-color) 15%, var(--khscada-card-bg)); }
      .status-pill.status-no-wind { fill: color-mix(in srgb, var(--khscada-accent-color) 15%, var(--khscada-card-bg)); }
      .status-pill.status-stopped { fill: color-mix(in srgb, var(--khscada-disabled-color) 15%, var(--khscada-card-bg)); }
      .status-pill.status-fault { fill: color-mix(in srgb, var(--khscada-error-color) 15%, var(--khscada-card-bg)); }
      .status-pill.status-maintenance { fill: color-mix(in srgb, var(--khscada-accent-color) 15%, var(--khscada-card-bg)); }
      .status-pill.status-unavailable { fill: color-mix(in srgb, var(--khscada-disabled-color) 15%, var(--khscada-card-bg)); }
      .status-pill.status-unknown { fill: color-mix(in srgb, var(--khscada-disabled-color) 15%, var(--khscada-card-bg)); }
      .t-status { fill: var(--khscada-primary-color); font: 600 calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)) var(--khscada-font-family); text-anchor: middle; }
      .t-power { font: 600 calc(var(--ha-font-size, 16px) * var(--khscada-fs, 1)) var(--khscada-font-family); fill: var(--khscada-power-color); }
      .t-today { font: 600 calc(var(--ha-font-size, 16px) * var(--khscada-fs, 1)) var(--khscada-font-family); fill: var(--khscada-power-color); }
      .t-label { fill: var(--khscada-secondary-color); font: calc(var(--ha-font-size, 16px) * var(--khscada-fs, 1)) var(--khscada-font-family); }
      .t-op { font: 600 calc(var(--ha-font-size, 16px) * var(--khscada-fs, 1)) var(--khscada-font-family); fill: var(--khscada-primary-color); }
      .t-wind { font: 600 calc(var(--ha-font-size, 16px) * var(--khscada-fs, 1)) var(--khscada-font-family); fill: var(--khscada-wind-color); }
      .t-detail { font: 600 calc(var(--ha-font-size, 16px) * var(--khscada-fs, 1)) var(--khscada-font-family); fill: var(--khscada-secondary-color); }
      .t-last { fill: var(--khscada-secondary-color); font: calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)) var(--khscada-font-family); }

      /* Bus */
      .bus rect { fill: var(--khscada-bus-bg); stroke: var(--khscada-accent-color); stroke-width: 2; }

      /* Transformer label (overlaid down the site collection bus) */
      .xfmr-title { font: 600 calc(var(--ha-font-size-xlarge, 20px) * var(--khscada-fs, 1)) var(--khscada-font-family); fill: var(--khscada-primary-color); }

      /* Grid node */
      .grid-rect { fill: var(--khscada-grid-bg); stroke: var(--khscada-success-color); stroke-width: 2; }
      .grid-title { fill: var(--khscada-primary-color); font: 600 calc(var(--ha-font-size-xxlarge, 24px) * var(--khscada-fs, 1)) var(--khscada-font-family); }
      .grid-label { fill: var(--khscada-secondary-color); font: calc(var(--ha-font-size-large, 18px) * var(--khscada-fs, 1)) var(--khscada-font-family); }
      .grid-power { font: 600 calc(var(--ha-font-size-xxlarge, 24px) * var(--khscada-fs, 1)) var(--khscada-font-family); fill: var(--khscada-power-color); }
      .grid-energy { font: 600 calc(var(--ha-font-size-xxlarge, 24px) * var(--khscada-fs, 1)) var(--khscada-font-family); fill: var(--khscada-power-color); }
      .grid-unit { fill: var(--khscada-disabled-color); font: calc(var(--ha-font-size-large, 18px) * var(--khscada-fs, 1)) var(--khscada-font-family); }
      .grid-divider { stroke: var(--khscada-success-color); stroke-width: 2; }

      /* Chips */
      .chips rect { fill: var(--khscada-card-bg); stroke: var(--khscada-divider); stroke-width: 1.5; }
      .chip-label { fill: var(--khscada-secondary-color); font: calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)) var(--khscada-font-family); }
      .chip-value { font: 600 calc(var(--ha-font-size, 16px) * var(--khscada-fs, 1)) var(--khscada-font-family); fill: var(--khscada-wind-color); }

      /* Generation & capacity panel (top right) */
      .gen-section-heading { fill: var(--khscada-primary-color); font: 600 calc(var(--ha-font-size-large, 18px) * var(--khscada-fs, 1)) var(--khscada-font-family); letter-spacing: 0.4px; }
      .user-gen rect { fill: var(--khscada-card-bg); stroke: var(--khscada-divider); stroke-width: 1.5; cursor: pointer; }
      .user-gen rect:hover { stroke: var(--khscada-primary-color); stroke-width: 2; }
      .user-gen-title { font: 600 calc(var(--ha-font-size-xlarge, 20px) * var(--khscada-fs, 1)) var(--khscada-font-family); fill: var(--khscada-primary-color); }
      .user-gen-label { fill: var(--khscada-secondary-color); font: calc(var(--ha-font-size, 16px) * var(--khscada-fs, 1)) var(--khscada-font-family); }
      .user-gen-colh, .site-gen-colh { fill: var(--khscada-primary-color); font: 600 calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)) var(--khscada-font-family); letter-spacing: 0.6px; }
      .user-gen-value { font: 600 calc(var(--ha-font-size, 16px) * var(--khscada-fs, 1)) var(--khscada-font-family); fill: var(--khscada-power-color); }
      .site-gen-value { fill: var(--khscada-power-color); font: 600 calc(var(--ha-font-size, 16px) * var(--khscada-fs, 1)) var(--khscada-font-family); }
      .user-gen-share { fill: var(--khscada-power-color); font: 600 calc(var(--ha-font-size, 16px) * var(--khscada-fs, 1)) var(--khscada-font-family); }

      /* Site Generation & Capacity panel (below Owner) */
      .site-gen rect { fill: var(--khscada-card-bg); stroke: var(--khscada-divider); stroke-width: 1.5; cursor: pointer; }
      .site-gen rect:hover { stroke: var(--khscada-primary-color); stroke-width: 2; }

      /* Return on investment panel — same box treatment as Owner and Site */
      .roi-gen rect { fill: var(--khscada-card-bg); stroke: var(--khscada-divider); stroke-width: 1.5; cursor: pointer; }
      .roi-gen rect:hover { stroke: var(--khscada-primary-color); stroke-width: 2; }

      /* ...and its modal: the ledger, the capital input and both forms */
      .roi-summary { display: flex; flex-direction: column; gap: 12px; margin-bottom: 14px; }
      .roi-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 8px; }
      .roi-stat { border: 1px solid var(--khscada-divider); border-radius: 8px; padding: 8px 10px; background: var(--khscada-card-bg); }
      .roi-stat span { display: block; font-size: 10px; text-transform: uppercase; letter-spacing: 0.5px; color: var(--khscada-secondary-color); }
      .roi-stat b { display: block; margin-top: 3px; font-weight: 600; color: var(--khscada-primary-color); }
      .roi-capital { display: inline-flex; align-items: center; gap: 8px; align-self: flex-start; border: 1px solid var(--khscada-divider); border-radius: 16px; background: var(--khscada-card-bg); color: var(--khscada-primary-color); padding: 6px 12px; cursor: pointer; font: 600 calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)) var(--khscada-font-family); }
      .roi-capital:hover { border-color: var(--khscada-accent-color); }
      /* Provenance in colour: green = their entry, amber = the derived
         auto-fill awaiting confirmation, none = the normal colour and
         "Not set". Return reads amber while it measures against derived
         capital -- provisional, and said so. */
      .roi-capital-user .roi-capital-value { color: var(--success-color, #4caf50); }
      .roi-input-user { color: var(--success-color, #4caf50); border-color: var(--success-color, #4caf50); }
      .roi-capital-derived .roi-capital-value { color: var(--khscada-warn-color, #ffb300); }
      .roi-input-derived { color: var(--khscada-warn-color, #ffb300); border-color: var(--khscada-warn-color, #ffb300); }
      .roi-derived { color: var(--khscada-warn-color, #ffb300); }
      .roi-derived-note { color: var(--khscada-warn-color, #ffb300); }
      .roi-tick { display: flex; align-items: center; gap: 6px; text-transform: none; letter-spacing: normal; font-weight: 500; color: var(--khscada-primary-color); }
      /* Board-confirmed, the strongest confirmation there is: the period
         form's "Announced by the board" tick goes green while ticked (it
         follows the live checkbox, untick and the colour leaves), and a
         board record's money figure shows green in the list. Your own
         estimates keep the ~ and their tag, uncoloured. */
      .roi-check input:checked { accent-color: var(--success-color, #4caf50); }
      .roi-check input:checked + span { color: var(--success-color, #4caf50); }
      .roi-row--board .roi-row-value { color: var(--success-color, #4caf50); }
      .roi-capital-row { display: flex; gap: 8px; flex-wrap: wrap; }
      .roi-capital-label { color: var(--khscada-secondary-color); text-transform: uppercase; letter-spacing: 0.5px; font-size: 11px; }
      .roi-list { display: flex; flex-direction: column; gap: 6px; }
      .roi-empty { color: var(--khscada-secondary-color); font-size: calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)); padding: 4px 2px; }
      .roi-row { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border: 1px solid var(--khscada-divider); border-radius: 8px; background: var(--khscada-card-bg); }
      .roi-row--self { border-style: dashed; }
      .roi-row-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
      .roi-row-dates { font-weight: 600; color: var(--khscada-primary-color); font-size: calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)); }
      .roi-row-rate { color: var(--khscada-secondary-color); font-size: calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)); overflow-wrap: anywhere; }
      .roi-note { font-style: italic; }
      .roi-tag { display: inline-block; padding: 0 6px; border: 1px solid var(--khscada-warn-color, #ffb300); border-radius: 8px; color: var(--khscada-warn-color, #ffb300); font-size: 11px; font-style: normal; vertical-align: middle; }
      .roi-row-money { display: flex; flex-direction: column; align-items: flex-end; gap: 2px; white-space: nowrap; }
      .roi-row-value { font-weight: 600; color: var(--khscada-primary-color); }
      .roi-row-roi { font-size: calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)); font-weight: 600; color: var(--khscada-success-color); }
      .roi-row-actions { display: flex; gap: 6px; }
      .roi-caption { margin-top: 10px; font-size: calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)); color: var(--khscada-secondary-color); }
      .roi-caption b { color: var(--khscada-primary-color); }
      .roi-split { margin-top: 8px; font-size: calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)); color: var(--khscada-secondary-color); }
      .roi-split b { color: var(--khscada-primary-color); }
      .roi-projection { font-style: italic; }
      .roi-row-split { font-size: calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)); color: var(--khscada-secondary-color); }
      .roi-btn { font: 600 calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)) var(--khscada-font-family); color: var(--khscada-secondary-color); background: var(--khscada-divider); border: none; border-radius: 14px; padding: 6px 14px; cursor: pointer; }
      .roi-btn:hover { color: var(--khscada-primary-color); }
      .roi-btn--primary { background: color-mix(in srgb, var(--khscada-accent-color) 20%, transparent); color: var(--khscada-accent-color); }
      .roi-btn--danger { background: color-mix(in srgb, var(--khscada-error-color) 15%, transparent); color: var(--khscada-error-color); }
      .roi-icon { width: 30px; height: 28px; padding: 0; border-radius: 8px; border: 1px solid var(--khscada-divider); background: var(--khscada-card-bg); }
      .roi-icon--danger:hover { color: var(--khscada-error-color); border-color: var(--khscada-error-color); }
      .roi-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px; }
      .roi-form { display: flex; flex-direction: column; gap: 8px; border-top: 1px solid var(--khscada-divider); padding-top: 12px; margin-top: 12px; }
      .roi-form-title { font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; font-size: 11px; color: var(--khscada-secondary-color); }
      .roi-label { font: 600 calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)) var(--khscada-font-family); color: var(--khscada-secondary-color); text-transform: uppercase; letter-spacing: 0.5px; }
      .roi-input { font: var(--ha-font-size, 16px) var(--khscada-font-family); color: var(--khscada-primary-color); background: var(--khscada-card-bg); border: 1px solid var(--khscada-divider); border-radius: 8px; padding: 8px 10px; width: 100%; box-sizing: border-box; }
      .roi-input:focus { outline: none; border-color: var(--khscada-accent-color); }
      .roi-input[data-error="true"] { border-color: var(--khscada-error-color); }
      .roi-check { display: flex; align-items: center; gap: 8px; font-size: calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)); color: var(--khscada-primary-color); cursor: pointer; }
      .roi-check input { width: 16px; height: 16px; accent-color: var(--khscada-accent-color); cursor: pointer; }
      .roi-hint { font-size: calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)); color: var(--khscada-secondary-color); }
      .roi-error { color: var(--khscada-error-color); }
      .site-gen-title { font: 600 calc(var(--ha-font-size-xlarge, 20px) * var(--khscada-fs, 1)) var(--khscada-font-family); fill: var(--khscada-primary-color); }
      .site-gen-label { fill: var(--khscada-secondary-color); font: calc(var(--ha-font-size, 16px) * var(--khscada-fs, 1)) var(--khscada-font-family); }

      /* Wind & forecast panel (below Site Generation) */
      .wind-panel rect { fill: var(--khscada-card-bg); stroke: var(--khscada-divider); stroke-width: 1.5; }
      .wind-title { font: 600 calc(var(--ha-font-size-large, 18px) * var(--khscada-fs, 1)) var(--khscada-font-family); fill: var(--khscada-primary-color); }
      .wind-label { fill: var(--khscada-secondary-color); font: calc(var(--ha-font-size, 16px) * var(--khscada-fs, 1)) var(--khscada-font-family); }
      .wind-value { font: 600 calc(var(--ha-font-size-xlarge, 20px) * var(--khscada-fs, 1)) var(--khscada-font-family); fill: var(--khscada-wind-color); }

      /* Alarm indicator */
      .alarm rect { fill: var(--khscada-alarm-ok-bg); stroke: var(--khscada-success-color); stroke-width: 2; }
      .alarm-text { fill: var(--khscada-success-color); font: 600 calc(var(--ha-font-size, 16px) * var(--khscada-fs, 1)) var(--khscada-font-family); }
      .alarm.fault rect { fill: var(--khscada-alarm-fault-bg); stroke: var(--khscada-error-color); stroke-width: 2; }
      .alarm.fault .alarm-text { fill: var(--khscada-error-color); }
      .alarm.fault { animation: khscada-alarm-flash 1s steps(1, end) infinite; }
      .alarm.warn rect { fill: var(--khscada-alarm-warn-bg); stroke: var(--khscada-warn-color, #ffb300); stroke-width: 2; }
      .alarm.warn .alarm-text { fill: var(--khscada-warn-color, #ffb300); }
      @keyframes khscada-alarm-flash {
        0%, 100% { opacity: 1; }
        50% { opacity: 0.15; }
      }

      /* API connectivity pill */
      .api-status rect { fill: var(--khscada-alarm-ok-bg); stroke: var(--khscada-success-color); stroke-width: 2; }
      .api-status-text { fill: var(--khscada-success-color); font: 600 calc(var(--ha-font-size, 16px) * var(--khscada-fs, 1)) var(--khscada-font-family); }
      .api-status.api-down rect { fill: var(--khscada-alarm-fault-bg); stroke: var(--khscada-error-color); stroke-width: 2; }
      .api-status.api-down .api-status-text { fill: var(--khscada-error-color); }
      .api-status.api-down { animation: khscada-alarm-flash 1s steps(1, end) infinite; }
      .api-status.api-rate-limited rect { fill: var(--khscada-alarm-warn-bg); stroke: var(--khscada-warn-color, #ffb300); stroke-width: 2; }
      .api-status.api-rate-limited .api-status-text { fill: var(--khscada-warn-color, #ffb300); }

      /* Version badge */
      .version-pill rect { fill: var(--khscada-card-bg); stroke: var(--khscada-divider); stroke-width: 1.5; }
      .version-text { fill: var(--khscada-secondary-color); font: calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)) var(--khscada-font-family); }
      .version-pill.update-available rect { fill: var(--khscada-alarm-warn-bg); stroke: var(--khscada-warn-color, #ffb300); stroke-width: 2; }
      .version-pill.update-available .version-text { fill: var(--khscada-warn-color, #ffb300); }

      /* Price edit chips (Owner p/kWh, Site £/MWh) */

      .ledger-row--self { border-style: dashed; }
      .ledger-check { display: flex; align-items: center; gap: 8px; font: calc(var(--ha-font-size-small, 14px) * var(--khscada-fs, 1)) var(--khscada-font-family); color: var(--khscada-primary-color); cursor: pointer; }
      .ledger-check input { width: 16px; height: 16px; accent-color: var(--khscada-accent-color); cursor: pointer; }
      .ledger-src { display: inline-block; padding: 0 6px; border: 1px solid var(--khscada-warn-color, #ffb300); border-radius: 8px; color: var(--khscada-warn-color, #ffb300); font-size: 11px; font-style: normal; vertical-align: middle; }

      .empty { padding: 24px 16px; color: var(--khscada-secondary-color); }

      /* Turbine detail modal */
      .turbine-detail-modal { position: fixed; inset: 0; z-index: 100; display: flex; align-items: center; justify-content: center; }
      .turbine-detail-modal .modal-backdrop { position: absolute; inset: 0; background: rgba(0,0,0,0.5); }
      .turbine-detail-modal .modal-content {
        position: relative; width: 95%; max-width: 1200px; max-height: 90vh;
        background: var(--khscada-card-bg); border-radius: 12px;
        box-shadow: 0 20px 40px rgba(0,0,0,0.2); display: flex; flex-direction: column;
        overflow: hidden;
      }
      .turbine-detail-modal .modal-header { display: flex; align-items: center; justify-content: space-between;
        padding: 16px 20px; border-bottom: 1px solid var(--khscada-divider); }
      .turbine-detail-modal .modal-header h2 { margin: 0; font: 600 var(--ha-font-size-xlarge, 20px) var(--khscada-font-family); color: var(--khscada-primary-color); }
      .turbine-detail-modal .modal-close { background: none; border: none; font-size: 22px; cursor: pointer; color: var(--khscada-secondary-color); padding: 4px 8px; border-radius: 6px; }
      .turbine-detail-modal .modal-close:hover { background: var(--khscada-divider); }
      .turbine-detail-modal .modal-body { padding: 16px; overflow-y: auto; max-height: calc(90vh - 70px); }

      /* Turbine detail sections */
      .td-section { margin-bottom: 20px; }
      .td-section:last-child { margin-bottom: 0; }
      .td-section h3 { margin: 0 0 10px; font: 600 var(--ha-font-size, 16px) var(--khscada-font-family); color: var(--khscada-primary-color); text-transform: uppercase; letter-spacing: 0.5px; }

      /* Status badge */
      .td-status-badge {
        display: inline-flex; align-items: center; gap: 8px;
        padding: 6px 14px; border-radius: 20px; margin-bottom: 14px;
        font: 600 var(--ha-font-size-small, 14px) var(--khscada-font-family);
        background: color-mix(in srgb, var(--badge-color) 15%, transparent);
        color: var(--badge-color); border: 1px solid color-mix(in srgb, var(--badge-color) 30%, transparent);
      }
      .td-status-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--badge-color); }

      /* KPI grid */
      .td-kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 10px; margin-bottom: 10px; }
      .td-kpi {
        background: var(--khscada-card-bg); border: 1px solid var(--khscada-divider); border-radius: 8px;
        padding: 10px 12px; display: flex; flex-direction: column; gap: 2px;
      }
      .td-kpi-label { font: var(--ha-font-size-small, 14px) var(--khscada-font-family); color: var(--khscada-secondary-color); }
      .td-kpi-value { font: 600 var(--ha-font-size-xlarge, 20px) var(--khscada-font-family); color: var(--khscada-primary-color); }
      .td-kpi-unit { font: var(--ha-font-size-small, 14px) var(--khscada-font-family); color: var(--khscada-secondary-color); }
      .td-state-line { font: var(--ha-font-size-small, 14px) var(--khscada-font-family); color: var(--khscada-secondary-color); padding: 4px 0; }

      /* Turbine status table */
      .ts-table { width: 100%; border-collapse: collapse; font: var(--ha-font-size-small, 14px) var(--khscada-font-family); }
      .ts-table th { text-align: left; padding: 6px 8px; border-bottom: 2px solid var(--khscada-divider); color: var(--khscada-secondary-color); font-weight: 600; }
      .ts-table td { padding: 6px 8px; border-bottom: 1px solid var(--khscada-divider); color: var(--khscada-primary-color); vertical-align: middle; }
      .ts-tid { font-weight: 600; white-space: nowrap; }
      .ts-dot { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin-right: 6px; vertical-align: middle; }
      .ts-since { white-space: nowrap; color: var(--khscada-secondary-color); }
      .ts-state { color: var(--khscada-secondary-color); font-size: 0.9em; }

      /* Turbine history sub-table */
      .ts-history td { padding: 4px 8px; background: color-mix(in srgb, var(--khscada-card-bg) 50%, transparent); }
      .ts-history-content { padding: 4px 0; }
      .ts-hist-table { width: 100%; border-collapse: collapse; font: var(--ha-font-size-small, 11px) var(--khscada-font-family); }
      .ts-hist-table th { text-align: left; padding: 3px 6px; border-bottom: 1px solid var(--khscada-divider); color: var(--khscada-secondary-color); font-weight: 600; font-size: 0.9em; }
      .ts-hist-table td { padding: 3px 6px; border-bottom: 1px solid color-mix(in srgb, var(--khscada-divider) 50%, transparent); color: var(--khscada-primary-color); }
      .ts-hist-detail { color: var(--khscada-secondary-color); font-size: 0.9em; max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .ts-hist-empty { color: var(--khscada-secondary-color); font-style: italic; font-size: 0.9em; }

      /* Spec grid */
      .td-spec-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 8px; }
      .td-spec {
        display: flex; justify-content: space-between; align-items: baseline; gap: 12px;
        padding: 6px 0; border-bottom: 1px solid var(--khscada-divider);
      }
      .td-spec-label { font: var(--ha-font-size-small, 14px) var(--khscada-font-family); color: var(--khscada-secondary-color); white-space: nowrap; }
      .td-spec-value { font: var(--ha-font-size, 16px) var(--khscada-font-family); color: var(--khscada-primary-color); text-align: right; }
      .td-coords-link { color: inherit; text-decoration: none; border-bottom: 1px dotted var(--khscada-primary-color); }
      .td-coords-link:hover { border-bottom-style: solid; }

      /* Charts */
      .chart-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(350px, 1fr)); gap: 16px; }
      .chart-item { background: var(--khscada-card-bg); border: 1px solid var(--khscada-divider); border-radius: 8px; padding: 12px; }
      .chart-item.large { grid-column: span 2; }
      .chart-item h3 { margin: 0 0 10px; font: 600 var(--ha-font-size, 16px) var(--khscada-font-family); color: var(--khscada-primary-color); }
      .apex-chart { position: relative; width: 100%; height: 100%; min-height: 280px; }
      .chart-placeholder {
        position: absolute; inset: 0; z-index: 2; pointer-events: none;
        display: flex; align-items: center; justify-content: center;
        color: var(--khscada-secondary-color);
        font: var(--ha-font-size, 16px) var(--khscada-font-family);
      }
      .apexcharts-tooltip {
        background: var(--khscada-card-bg) !important;
        color: var(--khscada-primary-color) !important;
        border: 1px solid var(--khscada-divider) !important;
        box-shadow: none !important;
      }
      .apexcharts-tooltip-title {
        background: var(--khscada-card-bg) !important;
        color: var(--khscada-primary-color) !important;
        border-bottom: 1px solid var(--khscada-divider) !important;
      }
      @media (max-width: 900px) {
        .chart-item.large { grid-column: span 1; }
        .chart-grid { grid-template-columns: 1fr; }
        .td-kpi-grid { grid-template-columns: repeat(2, 1fr); }
      }

      .zoom-overlay { cursor: pointer; }
      .zoom-overlay rect { fill: var(--khscada-card-bg); stroke: var(--khscada-divider); stroke-width: 1.5; transition: stroke 0.2s; }
      .zoom-overlay rect:hover { stroke: var(--khscada-accent-color); }
      .zoom-overlay text { fill: var(--khscada-primary-color); font-family: var(--khscada-font-family); }
    `;
  }
}

// Bus → grid flow dot is defined inside _buildTransformer().
if (!customElements.get("kirkhill-wind-scada")) {
  customElements.define("kirkhill-wind-scada", KirkHillWindScada);
}
