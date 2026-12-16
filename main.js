import 'maplibre-gl/dist/maplibre-gl.css';
import * as maplibregl from 'maplibre-gl';
import '@scritto/core/ssr.css';
import '@scritto/core';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
// MRT/LRT lines + stations from cheeaun/sgraildata, compiled to rail.json by
// scripts/build-rail-data.mjs (delta-encoded int coords at 1e-5 deg). Imported
// so Vite bundles it under a content hash like the rest of the assets.
import railRaw from './rail.json';
import { registerSW } from 'virtual:pwa-register';
import SINGAPORE_AREAS from './areas-idx.json';
// Pre-computed pixel→planning-area index for the 70 km radar, built by
// scripts/build-rain-data.mjs from the planning-area source. Flat array of
// delta-encoded [pixelDelta, areaIdx] pairs; each areaIdx indexes SINGAPORE_AREAS.
import SG_RAIN_PIXELS from './rain-pixels.json';
// MSS condition art + forecast text/code mappings (see forecast-assets/).
import FORECAST_MAP from './forecast-assets/mappings.json';
const forecastIconFiles = import.meta.glob('./forecast-assets/icons/*.png', {
  eager: true,
  query: '?url',
  import: 'default',
});

maplibregl.setWorkerUrl(workerUrl);
const API_BASE = '/api';
const apiURL = (path, params = {}) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null) q.set(k, v);
  const s = q.toString();
  return `${API_BASE}${path}${s ? `?${s}` : ''}`;
};
const SG_CENTER = [103.85, 1.29];
const SG_LAND_BOUNDS = [
  [103.60535, 1.21013],
  [104.04367, 1.47085],
];
// Same box as a radar-style corner object (up-left / lower-right lat-lng).
const SG_LAND_BOX = {
  upperLeft: { longitude: SG_LAND_BOUNDS[0][0], latitude: SG_LAND_BOUNDS[1][1] },
  lowerRight: { longitude: SG_LAND_BOUNDS[1][0], latitude: SG_LAND_BOUNDS[0][1] },
};
const POLL_INTERVAL = 30 * 1000;
const PAST_HOURS = 1;
const RANGES = [480, 240, 70];
const SLOT_MS = 5 * 60 * 1000;
const FETCH_PAD_MS = SLOT_MS * 3;
const WINDOW_MS = PAST_HOURS * 60 * 60 * 1000 + FETCH_PAD_MS;
const TICK_RANGES = [70, 240, 480];
const LIGHTNING_MAX_AGE = 10 * 60 * 1000;
const FLOOD_LOOKBACK_MS = 6 * 60 * 60 * 1000;
// Soft end when PUB never sends a Cancel (instruction text says avoid ~1 hour).
const FLOOD_AUTO_END_MS = 60 * 60 * 1000;

const THEME_STORAGE_KEY = 'sgwr-theme';
const OPACITY_STORAGE_KEY = 'sgwr-radar-opacity';
const CLIP_STORAGE_KEY = 'sgwr-radar-clip';
const LIGHTNING_STORAGE_KEY = 'sgwr-lightning';
const FLOOD_STORAGE_KEY = 'sgwr-floods';
const WIND_STORAGE_KEY = 'sgwr-wind';
const NOWCAST_STORAGE_KEY = 'sgwr-nowcast';
const AQI_STORAGE_KEY = 'sgwr-aqi';
const PSI_STORAGE_KEY = 'sgwr-psi';
const TEMP_STORAGE_KEY = 'sgwr-temp';
const SMOOTH_STORAGE_KEY = 'sgwr-smooth';
const TRAFFIC_STORAGE_KEY = 'sgwr-traffic';
const FORECAST_STORAGE_KEY = 'sgwr-forecast';
const LEGENDS_STORAGE_KEY = 'sgwr-legends';
const API_CACHE_PREFIX = 'sgwr-api:';
const API_CACHE_TTL = 60 * 1000;
const FETCH_RETRIES = 2;
const FETCH_RETRY_DELAY = 1000;
const FETCH_TIMEOUT = 10 * 1000;
// Per-tab budget inside a rolling 10s window (upstream resets every 10s, per key:
// prod 30, dev 12). Default is the shared prod key's limit; dev keeps headroom under 12.
const RATE_WINDOW_MS = 10 * 1000;
const RATE_MAX = import.meta.env.DEV ? 10 : 25;
const RATE_BLOCK_MS = RATE_WINDOW_MS + 500;
const RADAR_BOUNDS = {
  480: {
    upperLeft: { longitude: 99.638609, latitude: 5.657912 },
    lowerRight: { longitude: 108.290871, latitude: -2.967382 },
  },
  240: {
    upperLeft: { longitude: 101.810507, latitude: 3.506012 },
    lowerRight: { longitude: 106.130495, latitude: -0.809711 },
  },
  70: {
    upperLeft: { longitude: 103.342685, latitude: 1.97854 },
    lowerRight: { longitude: 104.602315, latitude: 0.719515 },
  },
};
const apiCacheStore = sessionStorage;
const STYLE_LIGHT = 'https://tiles.openfreemap.org/styles/positron';
const STYLE_DARK = 'https://tiles.openfreemap.org/styles/dark';

let map,
  styleReady = false,
  currentIndex = 0;
let pinnedSlot = null;
let refreshTimer = null;
let playbackTimer = null;
let nextFetchAt = Date.now() + SLOT_MS;
let pollRanges = [];
let pollSlotMs = 0;
let boundaryBoxes = {};
let framesByRange = {};
let framesMap = {};
let allTimestamps = [];
let lastRadarSignature = null;
let themePreference = localStorage.getItem(THEME_STORAGE_KEY) || 'system';
let appliedStyle = null;
// A diff-based swap can lose the race (MapLibre nulls its own AbortController in the
// catch), leaving the old style live and no style.load to rebuild the overlays on.
const STYLE_SWAP_TIMEOUT_MS = 10 * 1000;
let styleSwapPending = false;
let styleSwapAt = 0;
let styleSwapTries = 0;
const darkModeQuery = matchMedia('(prefers-color-scheme: dark)');

let radarOpacity = clamp(parseFloat(localStorage.getItem(OPACITY_STORAGE_KEY)), 0.1, 1) || 0.75;
let clipBoundaries = localStorage.getItem(CLIP_STORAGE_KEY) !== 'off';
let showLightning = localStorage.getItem(LIGHTNING_STORAGE_KEY) === 'on';
let showFloods = localStorage.getItem(FLOOD_STORAGE_KEY) === 'on';
let showWind = localStorage.getItem(WIND_STORAGE_KEY) === 'on';
let showNowcast = localStorage.getItem(NOWCAST_STORAGE_KEY) === 'on';
let showAqi = import.meta.env.VITE_AQI_UI === '1' && localStorage.getItem(AQI_STORAGE_KEY) === 'on';
let showPsi = localStorage.getItem(PSI_STORAGE_KEY) === 'on';
let showTemp = localStorage.getItem(TEMP_STORAGE_KEY) === 'on';
let smoothRadar = localStorage.getItem(SMOOTH_STORAGE_KEY) === 'on';
// One toggle drives both traffic layers; legacy per-layer keys migrate once,
// then are removed so only sgwr-traffic remains in localStorage.
let showTraffic =
  localStorage.getItem(TRAFFIC_STORAGE_KEY) === 'on' ||
  (localStorage.getItem(TRAFFIC_STORAGE_KEY) == null &&
    (localStorage.getItem('sgwr-cams') === 'on' ||
      localStorage.getItem('sgwr-incidents') === 'on'));
localStorage.removeItem('sgwr-cams');
localStorage.removeItem('sgwr-incidents');
let showForecast = localStorage.getItem(FORECAST_STORAGE_KEY) === 'on';
const AQI_ATTRIBUTION = 'AQI © <a href="https://waqi.info" target="_blank" rel="noopener">WAQI</a>';
const HOTSPOT_ATTRIBUTION =
  'Hotspots © <a href="https://asmc.asean.org" target="_blank" rel="noopener">ASMC</a>';
const WIND_ATTRIBUTION =
  'METARs © <a href="https://mesonet.agron.iastate.edu/" target="_blank" rel="noopener">IEM</a>';
const BASE_ATTRIBUTION =
  'Weather data © <a href="https://data.gov.sg/open-data-licence" target="_blank" rel="noopener">NEA, data.gov.sg</a>';
let attributionControl = null;
let lightningStrikes = [];
let lightningLoading = null;
let floodAlerts = [];
let floodLoading = null;
let aqiStations = [];
let aqiLoading = null;
let airRegions = [];
let airTimes = { psi: null, pm25: null };
let airLoading = null;
let airFetchedAt = 0;
// PSI/PM2.5 publish hourly; a 10-min memory stamp is enough to catch each issue
// without riding every 5-min radar slot. sessionStorage prunes at 60s, so this
// throttle has to live here like the hotspot one.
const AIR_REFRESH_MS = 10 * 60 * 1000;
let hotspots = [];
let hotspotLoading = null;
let hotspotsFetchedAt = 0;
let tempStations = [];
let tempLoading = null;
let tempWbgtStations = [];
// Failed radar image URLs by attempt time; a transient CDN failure must not
// hide a frame for the rest of the session, so entries stop blocking (and are
// dropped) after FAILED_IMAGE_TTL. Identity stays the exact URL: a re-signed
// URL for the same timestamp is always a fresh attempt.
const failedImages = new Map();
const FAILED_IMAGE_TTL = 60 * 1000;
// S3 presigns every frame URL for 20 min (X-Amz-Expires=1200). Frames kept from an
// older fetch can't load any more, so their signature age decides whether the poll
// must re-sign them before the map tries again.
const FRAME_URL_TTL = 18 * 60 * 1000;
function frameSignatureFresh(frame) {
  if (!frame || frame.nowcast) return true;
  return Date.now() - (frame.signedAt ?? 0) < FRAME_URL_TTL;
}
function failedImageActive(url) {
  const attemptedAt = failedImages.get(url);
  if (attemptedAt == null) return false;
  if (Date.now() - attemptedAt >= FAILED_IMAGE_TTL) {
    failedImages.delete(url);
    return false;
  }
  return true;
}
function markFailedImage(url) {
  failedImages.set(url, Date.now());
}
const nowcastCanvases = new Map();
let nowcastGeneration = 0;
let nowcastControlButton = null;
// Rain-near-me: live only while geolocation tracking is active.
let rainNearTracking = false;
let rainNearLng = null;
let rainNearLat = null;
let rainNearShown = false;
// Nearest-rain connector endpoints when the local line is in rain mode.
let rainNearHit = null;

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function slotOf(iso) {
  return Math.floor(new Date(iso).getTime() / SLOT_MS) * SLOT_MS;
}

const TICK_RING_CY = { 70: 20, 240: 12, 480: 4 };

// Combined tick icon: stacked range dots (70 at the bottom), filled where the
// range has a frame at this slot, outline-only otherwise (the button glyphs
// follow the same solid-vs-outline rule).
function tickShapeSVG(present) {
  let circles = '';
  for (const range of TICK_RANGES) {
    const fill = present.includes(range) ? 'currentColor' : 'none';
    circles += `<circle cx="6" cy="${TICK_RING_CY[range]}" r="2.5" fill="${fill}" stroke="currentColor" stroke-width="1.2" />`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 24" aria-hidden="true">${circles}</svg>`;
}

function showError(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show', 'error');
  clearTimeout(el._hideTimer);
  el._hideTimer = setTimeout(() => el.classList.remove('show', 'error'), 8000);
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  el.classList.remove('error');
  clearTimeout(el._hideTimer);
  el._hideTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

const BUSY_SHOW_DELAY = 150;
let busyCount = 0;
let busyShowTimer = null;

// The donut is the global busy indicator: metadata fetches, radar image loads and
// wind data all hold it. The delay keeps instant cache hits from flashing the spinner.
function setBusy(on) {
  busyCount = Math.max(0, busyCount + (on ? 1 : -1));
  const el = document.getElementById('refresh-donut');
  if (busyCount > 0) {
    if (!busyShowTimer && !el.classList.contains('loading')) {
      busyShowTimer = setTimeout(() => {
        busyShowTimer = null;
        if (busyCount > 0) {
          el.querySelector('.donut-progress').style.animationDuration = '0.8s';
          setRoll(document.getElementById('donut-roll'), '…', ROLL_DONUT);
          el.setAttribute('title', 'Loading…');
          el.setAttribute('aria-label', 'Loading…');
          el.classList.add('loading');
        }
      }, BUSY_SHOW_DELAY);
    }
  } else if (busyShowTimer || el.classList.contains('loading')) {
    clearTimeout(busyShowTimer);
    busyShowTimer = null;
    el.classList.remove('loading');
    restartCountdown();
    tickCountdown();
  }
}

// Constructed once: building formatters with a timeZone is far too costly per scrub event.
const timeFormatter = new Intl.DateTimeFormat('en-US', {
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
  timeZone: 'Asia/Singapore',
});
const dateFormatter = new Intl.DateTimeFormat('en-SG', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  timeZone: 'Asia/Singapore',
});

function formatTime(iso) {
  const parts = timeFormatter.formatToParts(new Date(iso));
  const hour = parts.find((p) => p.type === 'hour').value;
  const minute = parts.find((p) => p.type === 'minute').value;
  const dayPeriod = parts.find((p) => p.type === 'dayPeriod').value.toLowerCase();
  // nbsp keeps scritto from wrapping "3.45 pm" when a label is edge-aligned.
  return `${hour}.${minute} ${dayPeriod}`;
}

function formatDate(iso) {
  return dateFormatter.format(new Date(iso)).replace(/ /g, ' ');
}

// First write is silent so the page doesn't animate empty hosts in; later
// writes roll. Timeline duration stays under the 1s playback step so ghosts
// don't stack. The summary text never rolls; it changes at once.
const ROLL_TIMELINE = { transition: { duration: 400 }, bounce: true };
// Donut ticks every 1s; keep the roll shorter than that gap.
const ROLL_DONUT = { transition: { duration: 350 }, bounce: false };

function setRoll(el, next, options = ROLL_TIMELINE) {
  if (!el) return;
  const text = next ?? '';
  if (typeof el.update !== 'function') {
    el.textContent = text;
    return;
  }
  if (el._scrittoReady !== true) {
    el.setOptions(options);
    el.value = text;
    el._scrittoReady = true;
    return;
  }
  el.update(text);
}

const SUMMARY_HEIGHT_MS = 350;

function naturalSummaryHeight(host, show) {
  if (!show) return 0;
  const flow = host.querySelector('.rain-summary-flow');
  if (!flow) return 0;
  // Measure the flow only. Toggling host height to `auto` mid-update makes the
  // box flash to full content height before the animation starts.
  return Math.ceil(flow.getBoundingClientRect().height + 0.25);
}

function measureSummaryHeight(host, rollEl, show) {
  return new Promise((resolve) => {
    const run = () => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => resolve(naturalSummaryHeight(host, show)));
      });
    };
    if (!rollEl || typeof rollEl.update !== 'function') {
      run();
      return;
    }
    let settled = false;
    const onAfter = (event) => {
      if (event.detail?.phase !== 'after') return;
      settled = true;
      rollEl.removeEventListener('scrittochange', onAfter);
      run();
    };
    rollEl.addEventListener('scrittochange', onAfter);
    setTimeout(() => {
      if (settled) return;
      rollEl.removeEventListener('scrittochange', onAfter);
      run();
    }, 60);
  });
}

// Outer div owns height; scritto-flow inside is free to reflow without fighting the box.
function applyRainSummary(host, rollEl, text) {
  if (!host || !rollEl) return;
  const show = Boolean(text);
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const startH = host.getBoundingClientRect().height;
  host._heightAnim?.cancel();
  host._heightAnim = null;
  host._heightToken = (host._heightToken || 0) + 1;
  const token = host._heightToken;

  // Pin before the text change so the host can't flash to the new content height.
  host.style.height = `${startH}px`;
  // Summary text changes at once. Do not roll it.
  if (typeof rollEl.update === 'function') {
    rollEl.value = text || '';
    rollEl._scrittoReady = true;
  } else {
    rollEl.textContent = text || '';
  }
  host.classList.toggle('show', show);

  measureSummaryHeight(host, rollEl, show).then((endH) => {
    if (host._heightToken !== token) return;

    if (reduce || Math.abs(endH - startH) < 0.5) {
      host.style.height = show ? 'auto' : '0px';
      return;
    }

    const anim = host.animate([{ height: `${startH}px` }, { height: `${endH}px` }], {
      duration: SUMMARY_HEIGHT_MS,
      easing: 'cubic-bezier(0.32, 0.72, 0, 1)',
      fill: 'forwards',
    });
    host._heightAnim = anim;
    anim.finished
      .then(() => {
        if (host._heightAnim !== anim || host._heightToken !== token) return;
        host._heightAnim = null;
        host.style.height = show ? 'auto' : '0px';
        anim.cancel();
      })
      .catch(() => {});
  });
}

function sgtNow() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Singapore' }));
}

function sgtToday() {
  const n = sgtNow();
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
}

function sgtDayOffset(days) {
  const n = new Date(sgtNow().getTime() - days * 24 * 60 * 60 * 1000);
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
}

function panelControl(selector) {
  return {
    onAdd() {
      return document.querySelector(selector);
    },
    onRemove() {},
  };
}

const RANGE_TOGGLE_STATES = ['sg', 70, 240, 480];
const RANGE_TOGGLE_LABELS = { sg: 'Singapore', 70: '70 km', 240: '240 km', 480: '480 km' };

// Viewport of the last 'sg' camera fit — the 'sg' chart range is selected when
// the viewport fits inside it (the padded fit view, not just the land box).
let sgSelBox = null;
let sgSelCapturePending = false;
function sgSelCapture() {
  try {
    const b = map.getBounds();
    const e = 1e-5; // diagonal epsilon so covers() survives float rounding
    sgSelBox = {
      upperLeft: { longitude: b.getWest() - e, latitude: b.getNorth() + e },
      lowerRight: { longitude: b.getEast() + e, latitude: b.getSouth() - e },
    };
  } catch {}
  sgSelCapturePending = false;
}
function fitToBounds(state, duration = 1000) {
  let bounds;
  if (state === 'sg') {
    bounds = SG_LAND_BOUNDS;
    sgSelCapturePending = true;
  } else {
    const bb = boundaryBoxes[state];
    if (!bb) return;
    bounds = [
      [bb.upperLeft.longitude, bb.lowerRight.latitude],
      [bb.lowerRight.longitude, bb.upperLeft.latitude],
    ];
  }
  const d = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : duration;
  map.fitBounds(bounds, { padding: 48, maxZoom: 12, duration: d });
  if (state === 'sg') {
    // duration 0 = jumpTo fires moveend synchronously, before the capture
    // listener in initMap exists — read the bounds right away instead.
    if (d === 0) sgSelCapture();
    else sgSelCapturePending = true;
  }
}

class RangeToggleControl {
  constructor() {
    this._index = 0;
  }
  onAdd(map) {
    this._map = map;
    const container = document.createElement('div');
    container.className = 'maplibregl-ctrl maplibregl-ctrl-group range-toggle-ctrl';
    const button = document.createElement('button');
    button.type = 'button';
    button.addEventListener('click', () => {
      this._index = (this._index + 1) % RANGE_TOGGLE_STATES.length;
      this._updateButton();
      this._fitBounds();
    });
    this._button = button;
    container.appendChild(button);
    const clipBtn = document.createElement('button');
    clipBtn.type = 'button';
    clipBtn.className = 'toggle-btn';
    clipBtn.dataset.tip = 'Clip radar';
    clipBtn.setAttribute('aria-label', 'Clip intersecting radar at range boundaries');
    clipBtn.setAttribute('aria-pressed', String(clipBoundaries));
    clipBtn.classList.toggle('toggle-active', clipBoundaries);
    clipBtn.innerHTML =
      '<svg class="toggle-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 22a2 2 0 0 1-2-2"/><path d="M16 22h-2"/><path d="M16 4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h3a1 1 0 0 0 1-1v-5a2 2 0 0 1 2-2h5a1 1 0 0 0 1-1z"/><path d="M20 8a2 2 0 0 1 2 2"/><path d="M22 14v2"/><path d="M22 20a2 2 0 0 1-2 2"/></svg>';
    clipBtn.addEventListener('click', () => {
      clipBoundaries = !clipBoundaries;
      localStorage.setItem(CLIP_STORAGE_KEY, clipBoundaries ? 'on' : 'off');
      clipBtn.classList.toggle('toggle-active', clipBoundaries);
      clipBtn.setAttribute('aria-pressed', String(clipBoundaries));
      showFrame(currentIndex);
      showToast(
        clipBoundaries ? 'Clipping radar at range boundaries' : 'Showing intersecting radar',
      );
    });
    container.appendChild(clipBtn);
    this._container = container;
    this._updateButton();
    return container;
  }
  onRemove() {
    if (this._container) this._container.remove();
    this._container = undefined;
    this._map = undefined;
  }
  _updateButton() {
    const state = RANGE_TOGGLE_STATES[this._index];
    // Clicking advances to the next state, so the tip names the next fit.
    const nextLabel =
      RANGE_TOGGLE_LABELS[RANGE_TOGGLE_STATES[(this._index + 1) % RANGE_TOGGLE_STATES.length]];
    this._button.dataset.tip = `Fit ${nextLabel}`;
    this._button.setAttribute('aria-label', `Fit map to ${nextLabel}`);
    this._button.innerHTML = `<svg${state === 'sg' ? ' class="sg-icon"' : ''} viewBox="${state === 'sg' ? '0 0 12 12' : '0 0 12 24'}" fill="currentColor" aria-hidden="true"><use href="#range-shape-${state}"/></svg>`;
  }
  _fitBounds() {
    fitToBounds(RANGE_TOGGLE_STATES[this._index]);
  }
}

class OverlayToggleControl {
  onAdd(map) {
    this._map = map;
    const container = document.createElement('div');
    container.className = 'maplibregl-ctrl maplibregl-ctrl-group';
    const floodBtn = document.createElement('button');
    floodBtn.type = 'button';
    floodBtn.className = 'toggle-btn';
    floodBtn.dataset.tip = 'Floods';
    floodBtn.setAttribute('aria-label', 'Show flood alerts');
    floodBtn.setAttribute('aria-pressed', String(showFloods));
    floodBtn.classList.toggle('toggle-active', showFloods);
    floodBtn.innerHTML =
      '<svg class="toggle-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 7c2-2 4-2 6 0s4 2 6 0 4-2 6 0"/><path d="M2 12c2-2 4-2 6 0s4 2 6 0 4-2 6 0"/><path d="M2 17c2-2 4-2 6 0s4 2 6 0 4-2 6 0"/></svg>';
    floodBtn.addEventListener('click', () => {
      showFloods = !showFloods;
      localStorage.setItem(FLOOD_STORAGE_KEY, showFloods ? 'on' : 'off');
      floodBtn.classList.toggle('toggle-active', showFloods);
      floodBtn.setAttribute('aria-pressed', String(showFloods));
      renderFloods();
      refreshFloods();
      showToast(showFloods ? 'Showing flood alerts' : 'Hiding flood alerts');
    });
    container.appendChild(floodBtn);
    const lightningBtn = document.createElement('button');
    lightningBtn.type = 'button';
    lightningBtn.className = 'toggle-btn';
    lightningBtn.dataset.tip = 'Lightning';
    lightningBtn.setAttribute('aria-label', 'Show cloud-to-ground lightning');
    lightningBtn.setAttribute('aria-pressed', String(showLightning));
    lightningBtn.classList.toggle('toggle-active', showLightning);
    lightningBtn.innerHTML =
      '<svg class="toggle-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>';
    lightningBtn.addEventListener('click', () => {
      showLightning = !showLightning;
      localStorage.setItem(LIGHTNING_STORAGE_KEY, showLightning ? 'on' : 'off');
      lightningBtn.classList.toggle('toggle-active', showLightning);
      lightningBtn.setAttribute('aria-pressed', String(showLightning));
      renderLightning();
      refreshLightning();
      showToast(
        showLightning ? 'Showing cloud-to-ground lightning' : 'Hiding cloud-to-ground lightning',
      );
    });
    container.appendChild(lightningBtn);
    cloudButton = document.createElement('button');
    cloudButton.type = 'button';
    cloudButton.className = 'toggle-btn';
    cloudButton.dataset.tip = 'Clouds';
    cloudButton.setAttribute('aria-label', 'Clouds');
    cloudButton.innerHTML =
      '<svg class="toggle-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M6 19a5 5 0 0 1-1-9.9 7 7 0 0 1 13.6 1.9A4 4 0 0 1 18 19Z"/></svg>';
    cloudStatus.prepend(cloudButton.firstElementChild.cloneNode(true));
    updateCloudLabel(showClouds ? 'Clouds · loading' : 'Clouds');
    cloudButton.addEventListener('click', () => {
      showClouds = !showClouds;
      localStorage.setItem('sgwr-clouds', showClouds ? 'on' : 'off');
      updateCloudLabel(showClouds ? 'Clouds · loading' : 'Clouds');
      refreshAttribution();
      refreshClouds();
      if (!showClouds) {
        removeCloudLayer();
        cloudFrames.clear();
        clearTimeout(cloudSeek);
        for (const tile of cloudTiles.values()) disposeCloudTile(tile);
        cloudComposites.clear();
        cloudHostFailures.clear();
        cloudTiles.clear();
      }
      showToast(showClouds ? 'Showing satellite clouds' : 'Hiding satellite clouds');
    });
    container.appendChild(cloudButton);

    const windBtn = document.createElement('button');
    windBtn.type = 'button';
    windBtn.className = 'toggle-btn';
    windBtn.dataset.tip = 'Wind';
    windBtn.setAttribute('aria-label', 'Show wind flow');
    windBtn.setAttribute('aria-pressed', String(showWind));
    windBtn.classList.toggle('toggle-active', showWind);
    windBtn.innerHTML =
      '<svg class="toggle-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.6 4.6A2 2 0 1 1 11 8H2"/><path d="M17.7 7.7a2.5 2.5 0 1 1 1.8 4.3H2"/><path d="M12.6 19.4A2 2 0 1 0 14 16H2"/></svg>';
    windBtn.addEventListener('click', () => {
      showWind = !showWind;
      localStorage.setItem(WIND_STORAGE_KEY, showWind ? 'on' : 'off');
      windBtn.classList.toggle('toggle-active', showWind);
      windBtn.setAttribute('aria-pressed', String(showWind));
      setWindOverlay(showWind);
      showToast(showWind ? 'Showing wind flow' : 'Hiding wind flow');
    });
    container.appendChild(windBtn);
    const tempBtn = document.createElement('button');
    tempBtn.type = 'button';
    tempBtn.className = 'toggle-btn';
    tempBtn.dataset.tip = 'Temp';
    tempBtn.setAttribute('aria-label', 'Show temperature and feels-like');
    tempBtn.setAttribute('aria-pressed', String(showTemp));
    tempBtn.classList.toggle('toggle-active', showTemp);
    tempBtn.innerHTML =
      '<svg class="toggle-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4v10.54a4 4 0 1 1-4 0V4a2 2 0 0 1 4 0Z"/></svg>';
    tempBtn.addEventListener('click', () => {
      showTemp = !showTemp;
      localStorage.setItem(TEMP_STORAGE_KEY, showTemp ? 'on' : 'off');
      tempBtn.classList.toggle('toggle-active', showTemp);
      tempBtn.setAttribute('aria-pressed', String(showTemp));
      setTempOverlay(showTemp);
      showToast(showTemp ? 'Showing temperature' : 'Hiding temperature');
    });
    container.appendChild(tempBtn);
    this._container = container;
    return container;
  }
  onRemove() {
    if (this._container) this._container.remove();
    this._container = undefined;
    this._map = undefined;
  }
}

class NowcastForecastToggleControl {
  onAdd(map) {
    this._map = map;
    const container = document.createElement('div');
    container.className = 'maplibregl-ctrl maplibregl-ctrl-group';
    const forecastBtn = document.createElement('button');
    forecastBtn.type = 'button';
    forecastBtn.className = 'toggle-btn';
    forecastBtn.innerHTML =
      '<svg class="toggle-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><g transform="translate(-0.5 3.75) scale(0.6)"><path d="M3.5 18.5 9 13l3.5 3.5L20 9"/><path d="M15.5 9H20v4.5"/></g><g transform="translate(10.45 3.75) scale(0.6)"><path d="M3.5 18.5 9 13l3.5 3.5L20 9"/><path d="M15.5 9H20v4.5"/></g></svg>';
    forecastBtn.addEventListener('click', () => {
      showForecast = !showForecast;
      localStorage.setItem(FORECAST_STORAGE_KEY, showForecast ? 'on' : 'off');
      forecastBtn.classList.toggle('toggle-active', showForecast);
      forecastBtn.setAttribute('aria-pressed', String(showForecast));
      setForecastOverlay(showForecast);
      showToast(showForecast ? 'Showing 2-hour + 24-hour forecast' : 'Hiding forecast');
    });
    forecastControlButton = forecastBtn;
    container.appendChild(forecastBtn);
    const nowcastBtn = document.createElement('button');
    nowcastBtn.type = 'button';
    nowcastBtn.className = 'toggle-btn';
    nowcastBtn.innerHTML =
      '<svg class="toggle-icon nowcast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 18.5 9 13l3.5 3.5L20 9"/><path d="M15.5 9H20v4.5"/></svg>';
    nowcastBtn.addEventListener('click', () => {
      showNowcast = !showNowcast;
      localStorage.setItem(NOWCAST_STORAGE_KEY, showNowcast ? 'on' : 'off');
      this._updateNowcastButton();
      if (showNowcast) {
        loadWind({ forNowcast: true }).finally(() => {
          if (showNowcast) recomputeNowcast();
        });
      } else {
        recomputeNowcast();
      }
      showToast(showNowcast ? 'Showing 15-minute nowcast' : 'Hiding 15-minute nowcast');
    });
    this._nowcastButton = nowcastBtn;
    nowcastControlButton = nowcastBtn;
    container.appendChild(nowcastBtn);
    this._container = container;
    updateForecastButton();
    this._updateNowcastButton();
    return container;
  }
  _updateNowcastButton() {
    const fit = modelFitPercent();
    const fitText = fit == null ? 'model fit pending' : `model fit ${fit.model}% (rolling 1 h)`;
    const label = 'Show 15-minute nowcast (70 km)';
    this._nowcastButton.dataset.tip = 'Nowcast (15m)';
    this._nowcastButton.setAttribute('aria-label', `${label}, ${fitText}`);
    this._nowcastButton.setAttribute('aria-pressed', String(showNowcast));
    this._nowcastButton.classList.toggle('toggle-active', showNowcast);
  }
  onRemove() {
    if (this._container) this._container.remove();
    this._container = undefined;
    this._map = undefined;
    nowcastControlButton = null;
    forecastControlButton = null;
  }
}

class AirQualityToggleControl {
  onAdd(map) {
    this._map = map;
    const container = document.createElement('div');
    container.className = 'maplibregl-ctrl maplibregl-ctrl-group';
    if (import.meta.env.VITE_AQI_UI === '1') {
      const aqiButton = document.createElement('button');
      aqiButton.type = 'button';
      aqiButton.className = 'toggle-btn';
      aqiButton.dataset.tip = 'AQI';
      aqiButton.setAttribute('aria-label', 'Show air quality');
      aqiButton.setAttribute('aria-pressed', String(showAqi));
      aqiButton.classList.toggle('toggle-active', showAqi);
      aqiButton.innerHTML =
        '<svg class="toggle-icon aqi-text-icon" viewBox="0 0 32 24" aria-hidden="true"><text x="50%" y="50%" dy="0.36em" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="700" fill="currentColor">AQI</text></svg>';
      aqiButton.addEventListener('click', () => {
        showAqi = !showAqi;
        localStorage.setItem(AQI_STORAGE_KEY, showAqi ? 'on' : 'off');
        aqiButton.classList.toggle('toggle-active', showAqi);
        aqiButton.setAttribute('aria-pressed', String(showAqi));
        setAqiOverlay(showAqi);
        showToast(showAqi ? 'Showing air quality' : 'Hiding air quality');
      });
      container.appendChild(aqiButton);
    }
    const psiButton = document.createElement('button');
    psiButton.type = 'button';
    psiButton.className = 'toggle-btn';
    psiButton.dataset.tip = 'PSI · PM2.5';
    psiButton.setAttribute('aria-label', 'Show PSI and PM2.5');
    psiButton.setAttribute('aria-pressed', String(showPsi));
    psiButton.classList.toggle('toggle-active', showPsi);
    psiButton.innerHTML =
      '<svg class="toggle-icon aqi-text-icon" viewBox="0 0 32 24" aria-hidden="true"><text x="50%" y="50%" dy="0.36em" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="10.5" font-weight="700" fill="currentColor">PSI</text></svg>';
    psiButton.addEventListener('click', () => {
      showPsi = !showPsi;
      localStorage.setItem(PSI_STORAGE_KEY, showPsi ? 'on' : 'off');
      psiButton.classList.toggle('toggle-active', showPsi);
      psiButton.setAttribute('aria-pressed', String(showPsi));
      setAirOverlay(showPsi);
      showToast(showPsi ? 'Showing PSI & PM2.5' : 'Hiding PSI & PM2.5');
    });
    container.appendChild(psiButton);
    this._container = container;
    return container;
  }
  onRemove() {
    if (this._container) this._container.remove();
    this._container = undefined;
    this._map = undefined;
  }
}

class TrafficToggleControl {
  onAdd(map) {
    this._map = map;
    const container = document.createElement('div');
    container.className = 'maplibregl-ctrl maplibregl-ctrl-group';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'toggle-btn';
    button.dataset.tip = 'Traffic';
    button.setAttribute('aria-label', 'Show live traffic');
    button.setAttribute('aria-pressed', String(showTraffic));
    button.classList.toggle('toggle-active', showTraffic);
    button.innerHTML =
      '<svg class="toggle-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="1.5" width="13" height="21" rx="3"/><circle cx="12" cy="6" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="12" cy="18" r="1.7"/></svg>';
    button.addEventListener('click', () => {
      showTraffic = !showTraffic;
      localStorage.setItem(TRAFFIC_STORAGE_KEY, showTraffic ? 'on' : 'off');
      button.classList.toggle('toggle-active', showTraffic);
      button.setAttribute('aria-pressed', String(showTraffic));
      setTrafficOverlay(showTraffic);
      showToast(showTraffic ? 'Showing live traffic' : 'Hiding live traffic');
    });
    container.appendChild(button);
    this._container = container;
    return container;
  }
  onRemove() {
    if (this._container) this._container.remove();
    this._container = undefined;
    this._map = undefined;
  }
}

function resolvedTheme() {
  if (themePreference === 'system') return darkModeQuery.matches ? 'dark' : 'light';
  return themePreference;
}

function mapStyleForTheme(theme) {
  return theme === 'dark' ? STYLE_DARK : STYLE_LIGHT;
}

function updateThemeButtons() {
  document.querySelectorAll('.theme-btn').forEach((btn) => {
    const active = btn.dataset.theme === themePreference;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
}

function applyTheme() {
  const theme = resolvedTheme();
  const root = document.documentElement;
  if (themePreference === 'system') delete root.dataset.theme;
  else root.dataset.theme = theme;
  const style = mapStyleForTheme(theme);
  if (map && appliedStyle !== style) {
    appliedStyle = style;
    styleSwapPending = true;
    styleSwapAt = Date.now();
    styleSwapTries = 0;
    map.setStyle(style);
  }
  updateThemeButtons();
  if (showWind && windMotionQuery.matches) renderWindStatic();
  if (showAqi) renderAqi();
  if (showPsi) renderAirQuality();
}

// A swap that never lands leaves no style.load, so nothing rebuilds the overlay stack.
function retryPendingStyleSwap() {
  if (!styleSwapPending || !map) return;
  if (Date.now() - styleSwapAt < STYLE_SWAP_TIMEOUT_MS) return;
  // The style JSON itself may be unreachable; give up rather than loop on it.
  if (styleSwapTries >= 2) {
    styleSwapPending = false;
    return;
  }
  styleSwapTries++;
  styleSwapAt = Date.now();
  map.setStyle(appliedStyle);
}

function setThemePreference(pref) {
  if (!['system', 'light', 'dark'].includes(pref)) return;
  themePreference = pref;
  localStorage.setItem(THEME_STORAGE_KEY, pref);
  applyTheme();
}

// ExpTech lists start with a Unix timestamp followed by deltas, all in seconds.
let showClouds = localStorage.getItem('sgwr-clouds') === 'on';
let cloudOpacity = clamp(Number(localStorage.getItem('sgwr-cloud-opacity') ?? 0.7), 0.1, 1);
let cloudButton, cloudPoll, cloudRefresh, cloudTemplate;
let cloudFaded = false;
function displayedCloudOpacity() {
  return cloudOpacity * (cloudFaded ? 0.8 : 1);
}
let cloudSeek,
  cloudRetry = false;
const cloudFrames = new Map();
const cloudTiles = new Map();
const cloudComposites = new Map();
const cloudHostFailures = new Map();
const CLOUD_SLOT_MS = 10 * 60 * 1000;
const CLOUD_RETRY_MS = 90_000;
const CLOUD_HOSTS = ['tnn1', 'tyo1'];
const cloudSlider = document.getElementById('cloud-opacity');
cloudSlider.value = cloudOpacity;
cloudSlider.addEventListener('input', () => {
  cloudOpacity = Number(cloudSlider.value);
  localStorage.setItem('sgwr-cloud-opacity', cloudSlider.value);
  if (map.getLayer('clouds'))
    map.setPaintProperty('clouds', 'raster-opacity', displayedCloudOpacity());
  updateCloudLabel();
});

const cloudStatus = document.getElementById('cloud-status');
function updateCloudLabel(label = cloudStatus.textContent) {
  if (cloudButton) {
    cloudButton.setAttribute('aria-pressed', String(showClouds));
    cloudButton.classList.toggle('toggle-active', showClouds);
  }
  cloudStatus.hidden = !showClouds;
  cloudStatus.querySelector('span').textContent = label;
  document.getElementById('cloud-label').textContent = label;
  document.getElementById('cloud-value').textContent = Math.round(cloudOpacity * 100) + '%';
}

async function cloudList(node, channel, signal) {
  const response = await fetch(
    `https://api.core-${node}.exptech.dev/api/v2/tiles/satellite/${channel}/list`,
    { signal },
  );
  if (!response.ok) throw new Error('Satellite list unavailable');
  let time = 0;
  return (await response.json()).map((delta) => (time += delta));
}

function cloudDaylight(seconds) {
  const hour = (seconds / 3600 + SG_CENTER[0] / 15) % 24;
  return cloudRamp(Math.min(hour - 6, 18 - hour));
}

function cloudPollDelay(latest, now) {
  // Full-disk scans take ten minutes, plus publication time.
  const next = latest * 1000 + CLOUD_SLOT_MS + 12 * 60 * 1000;
  return clamp(next - now, CLOUD_RETRY_MS, CLOUD_SLOT_MS);
}

async function refreshClouds() {
  clearTimeout(cloudPoll);
  if (!showClouds || document.hidden) {
    cloudRefresh?.abort();
    cloudRefresh = null;
    return;
  }
  if (cloudRefresh) return;
  const controller = (cloudRefresh = new AbortController());
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
  const now = Date.now() / 1000;
  // Include dusk scans still reachable on the one-hour radar timeline.
  const visibleNeeded = cloudDaylight(now) || cloudDaylight(now - 75 * 60);
  let latest = 0;
  let firstRender;
  await Promise.allSettled(
    CLOUD_HOSTS.map(async (node) => {
      const [ir, visible] = await Promise.allSettled([
        cloudList(node, 13, signal),
        visibleNeeded ? cloudList(node, 3, signal) : [],
      ]);
      if (controller.signal.aborted || !ir.value?.length) return;
      latest = Math.max(latest, ir.value.at(-1));
      cloudFrames.set(node, {
        times: ir.value,
        visible: new Set(visible.value ?? cloudFrames.get(node)?.visible),
      });
      // Give the other host a brief chance to advertise a newer scan without blocking startup.
      if (!cloudTemplate && !firstRender) {
        firstRender = setTimeout(() => {
          if (!controller.signal.aborted) renderClouds();
        }, 250);
      }
    }),
  );
  clearTimeout(firstRender);
  if (controller.signal.aborted) return;
  cloudRefresh = null;
  if (cloudRetry) cloudTemplate = null;
  renderClouds();
  const missingVisible =
    cloudDaylight(latest) && ![...cloudFrames.values()].some((feed) => feed.visible.has(latest));
  cloudPoll = setTimeout(
    refreshClouds,
    missingVisible ? CLOUD_RETRY_MS : cloudPollDelay(latest, Date.now()),
  );
}

function removeCloudLayer() {
  if (map.getLayer('clouds')) map.removeLayer('clouds');
  if (map.getSource('clouds')) map.removeSource('clouds');
  cloudTemplate = null;
}

function cloudObservation(time) {
  let ir;
  for (const [host, feed] of cloudFrames) {
    if (!feed.times.includes(time)) continue;
    if (cloudDaylight(time) && feed.visible.has(time)) return host + ':' + time + ':1';
    ir ??= host + ':' + time + ':0';
  }
  return ir;
}

function cloudScans(target, now) {
  if (!Number.isFinite(target) || target > now) return [];
  const exact = cloudObservation(target);
  if (exact) return [exact];
  const half = SLOT_MS / 1000;
  if (target + half > now) return [];
  const before = cloudObservation(target - half);
  const after = cloudObservation(target + half);
  return before && after ? [before, after] : [];
}

function renderClouds() {
  if (!showClouds || !styleReady || styleSwapPending || document.hidden) return;
  const slot = Date.parse(allTimestamps[currentIndex]);
  const now = Date.now() / 1000;
  let latest = 0;
  for (const feed of cloudFrames.values()) {
    latest = Math.max(latest, feed.times.findLast((t) => t <= now) ?? 0);
  }
  const faded = slot > latest * 1000;
  const time = faded ? latest * 1000 : slot;
  const scans = latest ? cloudScans(time / 1000, now) : [];
  if (!scans.length) {
    removeCloudLayer();
    updateCloudLabel(
      !cloudFrames.size && cloudRefresh ? 'Clouds · loading' : 'Clouds · unavailable',
    );
    return;
  }
  const template = `sgcloud://tiles/${scans.join('+')}/${resolvedTheme()}/{z}/{x}/{y}`;
  const source = map.getSource('clouds');
  if (template !== cloudTemplate) cloudRetry = false;
  if (!cloudRetry)
    updateCloudLabel(`Clouds · ${formatTime(time)}${scans.length === 2 ? ' (estimated)' : ''}`);
  if (cloudFaded !== faded) {
    cloudFaded = faded;
    if (source) map.setPaintProperty('clouds', 'raster-opacity', displayedCloudOpacity());
  }
  if (source && template === cloudTemplate) return;
  cloudTemplate = template;
  if (source) {
    source.setTiles([template]);
    return;
  }
  const { upperLeft: nw, lowerRight: se } = RADAR_BOUNDS[480];
  map.addSource('clouds', {
    type: 'raster',
    tiles: [template],
    tileSize: 256,
    maxzoom: 9,
    bounds: [nw.longitude, se.latitude, se.longitude, nw.latitude],
  });
  map.addLayer(
    {
      id: 'clouds',
      type: 'raster',
      source: 'clouds',
      paint: {
        'raster-opacity': displayedCloudOpacity(),
        'raster-fade-duration': 0,
      },
    },
    'radar-480',
  );
}

async function downloadCloudTile(host, channel, time, path, signal) {
  const nodes = [host, ...CLOUD_HOSTS.filter((node) => node !== host)];
  if (cloudHostFailures.get(host) > Date.now()) nodes.reverse();
  for (const node of nodes) {
    const feed = cloudFrames.get(node);
    if (node !== host && !(channel === 13 ? feed?.times.includes(time) : feed?.visible.has(time)))
      continue;
    signal.throwIfAborted();
    try {
      const response = await fetch(
        `https://static.core-${node}.exptech.dev/api/v2/tiles/satellite/${path}.webp`,
        {
          signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
        },
      );
      if (!response.ok) throw new Error('Satellite tile unavailable');
      const bitmap = await createImageBitmap(await response.blob());
      if (signal.aborted) {
        bitmap.close();
        return null;
      }
      cloudHostFailures.delete(node);
      return bitmap;
    } catch {
      if (signal.aborted) return null;
      cloudHostFailures.set(node, Date.now() + CLOUD_RETRY_MS);
    }
  }
  return null;
}

function disposeCloudTile(tile) {
  tile.controller.abort();
  tile.bitmap?.close();
}

// Each child holds its shared IR parent until drawing finishes or MapLibre cancels it.
function cloudTile(host, channel, time, z, x, y, signal) {
  const key = `${channel}/normal/${time}/${z}/${x}/${y}`;
  let tile = cloudTiles.get(key);
  if (!tile) {
    const controller = new AbortController();
    tile = { controller, users: 0 };
    tile.image = downloadCloudTile(host, channel, time, key, controller.signal).then((bitmap) => {
      tile.bitmap = bitmap;
      if (controller.signal.aborted) bitmap?.close();
      return bitmap;
    });
  }
  cloudTiles.delete(key);
  cloudTiles.set(key, tile);
  tile.users++;
  signal.addEventListener(
    'abort',
    () => {
      if (--tile.users || cloudTiles.get(key) !== tile) return;
      if (!tile.bitmap) {
        cloudTiles.delete(key);
        disposeCloudTile(tile);
      }
      for (const [id, entry] of cloudTiles) {
        if (cloudTiles.size <= 16) break;
        if (entry.users) continue;
        cloudTiles.delete(id);
        disposeCloudTile(entry);
      }
    },
    { once: true },
  );
  return tile.image;
}

function cloudRamp(x) {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
}

// Serialize pixel work and yield between batches. Fetches and bitmap decoding stay parallel.
let cloudWork = Promise.resolve();
let cloudWorkMs = 0;
function scheduleCloudWork(signal, run) {
  const job = cloudWork.then(async () => {
    signal.throwIfAborted();
    if (cloudWorkMs >= 5) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      cloudWorkMs = 0;
      signal.throwIfAborted();
    }
    if (!showClouds) throw new DOMException('Clouds disabled', 'AbortError');
    const start = performance.now();
    const result = run();
    cloudWorkMs += performance.now() - start;
    return result;
  });
  cloudWork = job.catch(() => {});
  return job;
}

// 192 one-byte opacity fields occupy 12 MiB, independent of the map theme.
function cachedCloud(key) {
  const image = cloudComposites.get(key);
  if (image) {
    cloudComposites.delete(key);
    cloudComposites.set(key, image);
  }
  return image;
}

function cacheCloud(key, image) {
  cloudComposites.set(key, image);
  if (cloudComposites.size > 192) cloudComposites.delete(cloudComposites.keys().next().value);
}

async function observedCloudTile(scan, key, z, x, y, signal, incomplete) {
  const cached = cachedCloud(key);
  if (cached) return cached;
  const [host, stamp, visible] = scan.split(':');
  const irZoom = Math.min(z, 7);
  const scale = 2 ** (z - irZoom);
  const time = Number(stamp);
  const blend = visible === '1' ? cloudDaylight(time) : 0;
  const lease = new AbortController();
  const consumer = AbortSignal.any([signal, lease.signal]);
  try {
    const [ir, vis] = await Promise.all([
      cloudTile(host, 13, time, irZoom, Math.floor(x / scale), Math.floor(y / scale), consumer),
      blend && cloudTile(host, 3, time, z, x, y, consumer),
    ]);
    signal.throwIfAborted();
    if (!showClouds) throw new DOMException('Clouds disabled', 'AbortError');
    if (!ir || (blend && !vis)) incomplete();
    if (!ir) throw new Error('Cloud imagery unavailable');
    const image = await scheduleCloudWork(signal, () =>
      composeCloudTile(ir, vis, blend, z, x, y, scale),
    );
    if (!blend || vis) cacheCloud(key, image);
    return image;
  } finally {
    lease.abort();
  }
}

maplibregl.addProtocol('sgcloud', async ({ url }, { signal }) => {
  signal.throwIfAborted();
  if (!showClouds) throw new DOMException('Clouds disabled', 'AbortError');
  const [, , , pair, theme, ...coords] = url.split('/');
  const [z, x, y] = coords.map(Number);
  const scans = pair.split('+');
  const keys = scans.map((scan) => scan.slice(scan.indexOf(':') + 1) + '/' + coords.join('/'));
  const key = keys.join('+');
  let image = cachedCloud(key);
  if (!image) {
    let complete = true;
    function incomplete() {
      complete = false;
      if (!cloudTemplate?.startsWith(`sgcloud://tiles/${pair}/`) || cloudRetry) return;
      cloudRetry = true;
      updateCloudLabel('Clouds · incomplete');
      clearTimeout(cloudPoll);
      cloudPoll = setTimeout(refreshClouds, CLOUD_RETRY_MS);
    }
    const [before, after] = await Promise.all(
      scans.map((scan, i) => observedCloudTile(scan, keys[i], z, x, y, signal, incomplete)),
    );
    image = before;
    if (after) {
      image = await scheduleCloudWork(signal, () => interpolateClouds(before, after, z));
      if (complete) cacheCloud(key, image);
    }
  }
  const rgba = await scheduleCloudWork(signal, () => colorCloudTile(image, theme));
  const data = await createImageBitmap(rgba);
  if (signal.aborted) data.close();
  signal.throwIfAborted();
  return { data };
});

// Match blocks symmetrically about the midpoint on quarter-resolution opacity fields.
const cloudMotionScratch = {
  a: new Uint8Array(64 * 64),
  b: new Uint8Array(64 * 64),
  flow: new Float32Array(9 * 9 * 2),
  smooth: new Float32Array(9 * 9 * 2),
};
function cloudMotion(before, after, z) {
  const { a, b, flow, smooth } = cloudMotionScratch;
  for (let y = 0; y < 64; y++)
    for (let x = 0; x < 64; x++) {
      let sumA = 0,
        sumB = 0;
      for (let row = 0; row < 4; row++) {
        const i = (y * 4 + row) * 256 + x * 4;
        sumA += before[i] + before[i + 1] + before[i + 2] + before[i + 3];
        sumB += after[i] + after[i + 1] + after[i + 2] + after[i + 3];
      }
      a[y * 64 + x] = sumA >> 4;
      b[y * 64 + x] = sumB >> 4;
    }
  // Zero motion on shared tile boundaries keeps neighbouring tiles continuous.
  const radius = Math.max(1, Math.round(4 * 2 ** (z - 9)));
  for (let gy = 1; gy < 8; gy++)
    for (let gx = 1; gx < 8; gx++) {
      const center = gy * 8 * 64 + gx * 8;
      let best = Infinity;
      const index = (gy * 9 + gx) * 2;
      for (let dy = -radius; dy <= radius; dy++)
        for (let dx = -radius; dx <= radius; dx++) {
          const offset = dy * 64 + dx;
          let error = (dx * dx + dy * dy) * 64;
          for (let j = -4; j < 4 && error < best; j++) {
            const start = center + j * 64;
            for (let k = start - 4; k < start + 4; k++)
              error += Math.abs(a[k - offset] - b[k + offset]);
          }
          if (error < best) {
            best = error;
            flow[index] = dx * 4;
            flow[index + 1] = dy * 4;
          }
        }
    }
  // Suppress isolated vectors where clouds grew or dissipated between scans.
  for (let row = 1; row < 8; row++) {
    for (let i = row * 18 + 2; i < row * 18 + 16; i++) {
      smooth[i] = (4 * flow[i] + flow[i - 2] + flow[i + 2] + flow[i - 18] + flow[i + 18]) / 8;
    }
  }
  return smooth;
}

function sampleCloudAlpha(pixels, x, y) {
  const ix = x | 0,
    iy = y | 0;
  const i = iy * 256 + ix;
  const fx = x - ix,
    fy = y - iy;
  const top = pixels[i] + fx * (pixels[i + 1] - pixels[i]);
  const bottom = pixels[i + 256] + fx * (pixels[i + 257] - pixels[i + 256]);
  return top + fy * (bottom - top);
}

function interpolateClouds(a, b, z) {
  const flow = cloudMotion(a, b, z);
  const image = new Uint8ClampedArray(256 * 256);
  for (let y = 0; y < 256; y++) {
    const fy = (y % 32) / 32;
    for (let x = 0; x < 256; x++) {
      const i = y * 256 + x;
      const j = ((y >> 5) * 9 + (x >> 5)) * 2;
      const fx = (x % 32) / 32;
      const left = (1 - fx) * (1 - fy),
        right = fx * (1 - fy),
        bottom = (1 - fx) * fy,
        corner = fx * fy;
      const dx =
        flow[j] * left + flow[j + 2] * right + flow[j + 18] * bottom + flow[j + 20] * corner;
      const dy =
        flow[j + 1] * left + flow[j + 3] * right + flow[j + 19] * bottom + flow[j + 21] * corner;
      const opacity =
        (!dx && !dy) || x >= 254 || y >= 254
          ? (a[i] + b[i]) / 2
          : (sampleCloudAlpha(a, x - dx, y - dy) + sampleCloudAlpha(b, x + dx, y + dy)) / 2;
      image[i] = opacity;
    }
  }
  return image;
}

// Cache the light-mode opacity curve for precision in faint clouds. Apply colour only at upload.
const cloudOpacityCurve = Uint8ClampedArray.from(
  { length: 4097 },
  (_, i) => 255 * (i / 4096) ** 0.68,
);
function cloudPalette(dark) {
  const colors = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const alpha = (i / 255) ** (1 / 0.68);
    colors[i * 4] = dark ? 145 + 49 * alpha : 65 - 30 * alpha;
    colors[i * 4 + 1] = dark ? 153 + 47 * alpha : 71 - 31 * alpha;
    colors[i * 4 + 2] = dark ? 231 + 24 * alpha : 133 - 43 * alpha;
    colors[i * 4 + 3] = dark ? 255 * alpha ** 0.8 : i;
  }
  return new Uint32Array(colors.buffer);
}
const cloudPalettes = { light: cloudPalette(false), dark: cloudPalette(true) };
function colorCloudTile(alpha, theme) {
  const image = new ImageData(256, 256);
  const pixels = new Uint32Array(image.data.buffer);
  const palette = cloudPalettes[theme];
  for (let i = 0; i < alpha.length; i++) pixels[i] = palette[alpha[i]];
  return image;
}

let cloudContext;
function composeCloudTile(ir, vis, blend, z, x, y, scale) {
  if (!cloudContext) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    cloudContext = canvas.getContext('2d', { willReadFrequently: true });
  }
  const ctx = cloudContext;
  ctx.clearRect(0, 0, 256, 256);
  ctx.drawImage(ir, -(x % scale) * 256, -(y % scale) * 256, 256 * scale, 256 * scale);
  const irPixels = ctx.getImageData(0, 0, 256, 256).data;
  const pixels = new Uint8ClampedArray(256 * 256);
  let light;
  if (vis) {
    ctx.clearRect(0, 0, 256, 256);
    ctx.drawImage(vis, 0, 0);
    light = ctx.getImageData(0, 0, 256, 256).data;
  }
  for (let i = 3; i < irPixels.length; i += 4) {
    const cold = irPixels[i] / 255;
    let alpha = cold;
    if (light) {
      // Suppress reflected sunlight from land and sea before lifting thin clouds.
      const bright = cloudRamp((light[i] / 255 - 0.4) / 0.45);
      const fused = Math.max(cold * 0.75, bright * (0.4 + 0.6 * cloudRamp(cold / 0.25)));
      alpha += (fused - cold) * blend;
    }
    // Lift thin clouds without turning clear pixels opaque or flattening dense cores.
    pixels[i >> 2] = cloudOpacityCurve[Math.round(alpha * 4096)];
  }
  // Raster bounds select intersecting tiles. Clip their outer edges to the radar extent.
  const { upperLeft: nw, lowerRight: se } = RADAR_BOUNDS[480];
  const a = maplibregl.MercatorCoordinate.fromLngLat([nw.longitude, nw.latitude]);
  const b = maplibregl.MercatorCoordinate.fromLngLat([se.longitude, se.latitude]);
  const size = 256 * 2 ** z;
  const left = clamp(Math.floor(a.x * size) - x * 256, 0, 256);
  const right = clamp(Math.ceil(b.x * size) - x * 256, 0, 256);
  const top = clamp(Math.floor(a.y * size) - y * 256, 0, 256);
  const bottom = clamp(Math.ceil(b.y * size) - y * 256, 0, 256);
  pixels.fill(0, 0, top * 256);
  pixels.fill(0, bottom * 256);
  if (left || right < 256) {
    for (let row = top; row < bottom; row++) {
      const offset = row * 256;
      pixels.fill(0, offset, offset + left);
      pixels.fill(0, offset + right, offset + 256);
    }
  }
  return pixels;
}

function applyOpacity(value) {
  const v = clamp(value, 0.1, 1);
  radarOpacity = v;
  if (map) {
    for (const range of RANGES) {
      if (map.getLayer(`radar-${range}`)) {
        map.setPaintProperty(`radar-${range}`, 'raster-opacity', v);
      }
    }
    // Custom smooth layers read radarOpacity as a uniform; repaint to apply.
    if (smoothRadar) map.triggerRepaint();
  }
  document.getElementById('opacity-value').textContent = `${Math.round(v * 100)}%`;
  document.getElementById('opacity-reset').classList.toggle('visible', v !== 0.75);
}

const opacitySlider = document.getElementById('opacity-slider');
opacitySlider.addEventListener('input', (e) => {
  applyOpacity(parseFloat(e.target.value));
  localStorage.setItem(OPACITY_STORAGE_KEY, String(radarOpacity));
});
document.getElementById('opacity-reset').addEventListener('click', () => {
  opacitySlider.value = '0.75';
  applyOpacity(0.75);
  localStorage.setItem(OPACITY_STORAGE_KEY, '0.75');
});
applyOpacity(radarOpacity);

function radarResampling() {
  return smoothRadar ? 'linear' : 'nearest';
}

function setSmoothRadar(on) {
  smoothRadar = on;
  localStorage.setItem(SMOOTH_STORAGE_KEY, on ? 'on' : 'off');
  const checkbox = document.getElementById('smooth-checkbox');
  if (checkbox) checkbox.checked = on;
  if (map) {
    for (const range of RANGES) {
      if (map.getLayer(`radar-${range}`)) {
        map.setPaintProperty(`radar-${range}`, 'resampling', radarResampling());
        // Hide the outgoing stack now so the old frame can't flash under the new one.
        map.setLayoutProperty(`radar-${range}`, 'visibility', on ? 'none' : 'visible');
      }
      setSmoothRangeVisible(range, on);
    }
  }
  if (allTimestamps.length) showFrame(currentIndex);
  showToast(on ? 'Smooth radar on' : 'Smooth radar off');
}

const smoothCheckbox = document.getElementById('smooth-checkbox');
if (smoothCheckbox) {
  smoothCheckbox.checked = smoothRadar;
  smoothCheckbox.addEventListener('change', (e) => setSmoothRadar(e.target.checked));
}

darkModeQuery.addEventListener('change', () => {
  if (themePreference === 'system') applyTheme();
});

document.querySelectorAll('.theme-btn').forEach((btn) => {
  btn.addEventListener('click', () => setThemePreference(btn.dataset.theme));
});

const settingsSheet = document.getElementById('settings-sheet');
const sheetBackdrop = document.getElementById('sheet-backdrop');
const sheetClose = document.getElementById('sheet-close');
const settingsBtn = document.getElementById('settings-btn');

function openSettingsSheet() {
  settingsSheet.classList.add('open');
  sheetBackdrop.classList.add('open');
  settingsSheet.setAttribute('aria-hidden', 'false');
  document.body.classList.add('sheet-open');
  sheetClose.focus();
}

function closeSettingsSheet() {
  settingsSheet.classList.remove('open');
  sheetBackdrop.classList.remove('open');
  settingsSheet.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('sheet-open');
  settingsBtn.focus();
}

settingsBtn.querySelector('.settings-gear').addEventListener('click', openSettingsSheet);
sheetClose.addEventListener('click', closeSettingsSheet);
sheetBackdrop.addEventListener('click', closeSettingsSheet);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && settingsSheet.classList.contains('open')) closeSettingsSheet();
});

const mastheadEl = document.getElementById('masthead');
const legendToggle = document.getElementById('legend-toggle');

function setLegendsCollapsed(collapsed, persist = true) {
  mastheadEl.classList.toggle('legends-collapsed', collapsed);
  legendToggle.setAttribute('aria-expanded', String(!collapsed));
  const label = collapsed ? 'Show legends' : 'Hide legends';
  legendToggle.setAttribute('aria-label', label);
  legendToggle.title = label;
  if (persist) localStorage.setItem(LEGENDS_STORAGE_KEY, collapsed ? 'off' : 'on');
}

setLegendsCollapsed(localStorage.getItem(LEGENDS_STORAGE_KEY) === 'off', false);
// Enable the collapse transition after first paint so a stored state doesn't animate in.
setTimeout(() => mastheadEl.classList.add('legends-animate'), 0);
let legendHoverTimer = null;
function toggleLegends() {
  setLegendsCollapsed(!mastheadEl.classList.contains('legends-collapsed'));
}
legendToggle.addEventListener('click', () => {
  clearTimeout(legendHoverTimer);
  toggleLegends();
});

// Turning on a layer that owns a legend reopens the stack — a new legend hidden
// inside a collapsed panel would otherwise go unnoticed.
function revealLegendsOnLayer() {
  if (mastheadEl.classList.contains('legends-collapsed')) setLegendsCollapsed(false);
}

// The toggle only earns its place once at least one overlay legend is shown.
const mastheadFoot = document.getElementById('masthead-foot');
const legendSections = ['aqi-legend', 'psi-legend', 'temp-legend', 'forecast-legend']
  .map((id) => document.getElementById(id))
  .filter(Boolean);

function syncLegendToggle() {
  mastheadFoot.hidden = !legendSections.some((el) => !el.hidden);
}

const legendObserver = new MutationObserver(syncLegendToggle);
for (const el of legendSections) {
  legendObserver.observe(el, { attributes: true, attributeFilter: ['hidden'] });
}
syncLegendToggle();

// Hovering the tab toggles it after a short intent delay; leaving cancels.
mastheadFoot.addEventListener('mouseenter', () => {
  clearTimeout(legendHoverTimer);
  legendHoverTimer = setTimeout(toggleLegends, 260);
});
mastheadFoot.addEventListener('mouseleave', () => clearTimeout(legendHoverTimer));

function registerServiceWorker() {
  if (import.meta.env.DEV) return;
  // Update prompt (deploy: rebuild ships a new SW; toast appears in-session,
  // no reload needed). Plugin holds the new SW in "waiting", not activated.
  let toastShown = false;
  const updateSW = registerSW({
    onNeedRefresh: () =>
      setTimeout(() => {
        if (toastShown) return;
        toastShown = true;
        const el = document.getElementById('toast');
        el.textContent = 'Update ready — tap to reload';
        el.classList.add('show', 'update');
        el.onclick = updateSW;
      }, 2000),
    // Users never reload a radar tab, so update checks must come to them:
    // hourly plus on each refocus. Cheap HEAD-ish re-download of /sw.js.
    onRegisteredSW: (url, reg) => {
      if (!reg) return;
      const check = () => reg.update().catch(() => {});
      setInterval(check, 60 * 60 * 1000);
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) check();
      });
      window.addEventListener('focus', check);
    },
  });
}

function initMap() {
  appliedStyle = mapStyleForTheme(resolvedTheme());
  map = new maplibregl.Map({
    container: 'map',
    style: appliedStyle,
    center: SG_CENTER,
    zoom: 8,
    attributionControl: false,
  });
  attributionControl = new maplibregl.AttributionControl({
    compact: true,
    customAttribution: BASE_ATTRIBUTION,
  });
  map.addControl(attributionControl);
  refreshAttribution();
  updateAqiLegend(showAqi);
  updateAirLegend(showPsi);
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
  const geolocateControl = new maplibregl.GeolocateControl({
    positionOptions: { enableHighAccuracy: true },
    trackUserLocation: true,
    showUserHeading: true,
  });
  geolocateControl.on('geolocate', (e) => {
    rainNearTracking = true;
    rainNearLng = e.coords.longitude;
    rainNearLat = e.coords.latitude;
    updateRainNearCircle();
    updateRainNearLink();
    updateRainSummary({ force: true });
  });
  geolocateControl.on('trackuserlocationend', () => {
    // Panning drops to BACKGROUND and keeps the watch; only an explicit stop is OFF.
    if (
      document
        .querySelector('.maplibregl-ctrl-geolocate')
        ?.classList.contains('maplibregl-ctrl-geolocate-background')
    )
      return;
    rainNearTracking = false;
    rainNearLng = null;
    rainNearLat = null;
    rainNearShown = false;
    rainNearHit = null;
    updateRainNearCircle();
    updateRainNearLink();
    updateRainSummary({ force: true });
  });
  map.addControl(geolocateControl, 'bottom-right');
  map.addControl(new RangeToggleControl(), 'bottom-right');
  map.addControl(new OverlayToggleControl(), 'bottom-right');
  map.addControl(new TrafficToggleControl(), 'bottom-right');
  map.addControl(new AirQualityToggleControl(), 'bottom-right');
  map.addControl(new NowcastForecastToggleControl(), 'bottom-right');
  map.addControl(panelControl('.masthead'), 'top-left');
  map.addControl(panelControl('.console'), 'bottom-left');
  map.addControl(panelControl('.settings-btn'), 'top-right');
  fitToBounds('sg', 0);
  loadRailData();
  // Radar data fetch starts immediately at module init; only wind needs the loaded map.
  map.once('load', () => {
    if (showWind) setWindOverlay(true);
    if (showAqi) {
      refreshAqi();
      refreshHotspots();
    }
    if (showPsi) refreshAirQuality();
    if (showTemp) refreshTemp();
    if (showTraffic) {
      refreshCameras();
      refreshIncidents();
    }
    if (showForecast) {
      refreshForecast();
      startForecastPoll();
    }
  });
  map.on('move', windInvalidateScreen);
  // Panning or zooming tucks the legends away so the map stays readable.
  const collapseLegendsOnMapMove = (e) => {
    if (!e.originalEvent || mastheadFoot.hidden) return;
    if (!mastheadEl.classList.contains('legends-collapsed')) setLegendsCollapsed(true);
  };
  for (const type of ['dragstart', 'zoomstart', 'wheel']) map.on(type, collapseLegendsOnMapMove);
  map.on('moveend', () => {
    if (!showWind) return;
    if (windMotionQuery.matches) renderWindStatic();
    else respawnAllWind();
  });
  map.on('style.load', () => {
    styleReady = true;
    styleSwapPending = false;
    styleSwapTries = 0;
    addRadarLayers();
    renderClouds();
    addLandOutline();
    addAqiLayers();
    renderAirQuality();
    renderTemp();
    updateTempFeelsVisibility();
    updateTempLegend(showTemp);
    addRailLayers();
    addWindLayer();
    addBoundaryLayers();
    addHotspotLayer();
    addLightningLayer();
    addFloodLayers();
    addRainNearCircleLayer();
    addRainNearLinkLayer();
    raisePlaceLabels();
  });
  // A lost context frees every GPU object while the JS bookkeeping survives, and
  // MapLibre reloads the style (without custom layers) on restore, so drop the epoch
  // to force a re-upload. That reload also fires style.load, which re-adds everything.
  map.on('webglcontextlost', () => {
    radarEpoch++;
  });
  map.on('webglcontextrestored', () => {
    radarEpoch++;
  });
  map.on('moveend', updateRainNearLinkLabelVisibility);
  map.on('moveend', queueTickRainRange);
  map.on('moveend', () => {
    if (sgSelCapturePending) sgSelCapture();
  });
  // Viewport resize changes bounds without a move; re-evaluate the range too.
  map.on('resize', queueTickRainRange);
  map.on('zoom', () => {
    updateCamThumbScale();
    updateCamAgeVisibility();
  });
  window.addEventListener('resize', () => {
    updateCamThumbScale();
    updateCamAgeVisibility();
  });
  map.on('move', layoutCamMarkers);
  map.on('zoomend', () => {
    updateAqiAgeVisibility();
    updateAirTimeVisibility();
    updateTempFeelsVisibility();
  });
  applyTheme();
}

function apiCacheKey(url) {
  return API_CACHE_PREFIX + url;
}

let lastPruneAt = 0;

function pruneApiCache(now = Date.now()) {
  try {
    const doomed = [];
    for (let i = 0; i < apiCacheStore.length; i++) {
      const key = apiCacheStore.key(i);
      if (!key || !key.startsWith(API_CACHE_PREFIX)) continue;
      let expired = true;
      try {
        const entry = JSON.parse(apiCacheStore.getItem(key));
        expired =
          !entry || !Number.isFinite(entry.cachedAt) || now - entry.cachedAt >= API_CACHE_TTL;
      } catch (e) {}
      if (expired) doomed.push(key);
    }
    for (const key of doomed) apiCacheStore.removeItem(key);
    lastPruneAt = now;
  } catch (e) {}
}

// maxAgeMs defaults to the TTL: beyond it the signed image URLs in the envelope are
// already dead, so a cache hit would paint ticks that immediately fail to load.
function readApiCache(url, maxAgeMs = API_CACHE_TTL) {
  try {
    const raw = apiCacheStore.getItem(apiCacheKey(url));
    if (!raw) return null;
    const entry = JSON.parse(raw);
    if (entry && typeof entry.data === 'object') {
      if (!Number.isFinite(entry.cachedAt) || Date.now() - entry.cachedAt >= maxAgeMs) return null;
      return entry;
    }
  } catch (e) {}
  return null;
}

function writeApiCache(url, data) {
  try {
    apiCacheStore.setItem(apiCacheKey(url), JSON.stringify({ cachedAt: Date.now(), data }));
    // Pruning JSON.parses every cached response; don't do that per write.
    if (Date.now() - lastPruneAt >= API_CACHE_TTL) pruneApiCache();
  } catch (e) {
    try {
      apiCacheStore.removeItem(apiCacheKey(url));
    } catch (_) {}
    pruneApiCache();
  }
}

const inflightFetches = new Map();
// A request can wedge without ever settling (a frozen tab keeps the promise pending,
// a network change mid-sleep drops the reply). Dedupe entries expire instead of
// serving that dead promise to every later refresh for the rest of the day.
const INFLIGHT_MAX_MS = FETCH_TIMEOUT * (FETCH_RETRIES + 1) + 5 * 1000;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A hard deadline that does not depend on the request honouring its abort signal.
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const rateStamps = [];
let rateBlockedUntil = 0;

// Rolling-window gate for all API reads: caps bursts at RATE_MAX per 10s and
// holds the tab for RATE_BLOCK_MS after any upstream 429.
async function acquireRateSlot() {
  for (;;) {
    const now = Date.now();
    // A device clock correction can leave stamps "in the future"; never wait on those.
    while (rateStamps.length && rateStamps[0] - now > RATE_WINDOW_MS) rateStamps.shift();
    while (rateStamps.length && now - rateStamps[0] >= RATE_WINDOW_MS) rateStamps.shift();
    if (now < rateBlockedUntil) {
      // A backwards clock correction can park the block hours away; only wait out a
      // plausible one, never hold every API read hostage to a stale stamp.
      if (rateBlockedUntil - now > RATE_BLOCK_MS) rateBlockedUntil = 0;
      else {
        await delay(rateBlockedUntil - now + 5);
        continue;
      }
    }
    if (rateStamps.length < RATE_MAX) {
      rateStamps.push(now);
      return;
    }
    await delay(Math.min(rateStamps[0] + RATE_WINDOW_MS - now, RATE_WINDOW_MS) + 5);
  }
}

function assertApiOk(json, url) {
  if (!json || json.code !== 0) {
    throw new Error(`${json ? json.errorMsg || `code ${json.code}` : 'empty response'} [${url}]`);
  }
}

async function httpErrorMessage(res, url) {
  let msg = `API ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
  try {
    const body = await res.text();
    if (body) {
      try {
        const json = JSON.parse(body);
        msg += `: ${json.errorMsg || json.error || (json.code != null ? `code ${json.code}` : body.slice(0, 120))}`;
      } catch {
        msg += `: ${body.slice(0, 120)}`;
      }
    }
  } catch {}
  return `${msg} [${url}]`;
}

// Returns { data, fresh }; fresh means the data came from upstream, so callers must
// never cache it into a fresh-looking entry when it was actually a stale-cache fallback.
async function fetchWithRetry(url, cached, retries = FETCH_RETRIES) {
  for (let attempt = 1; ; attempt++) {
    let res;
    // A 429 exhausts the upstream 10s window: block the tab and wait it out —
    // a 1s retry would only land in the same window.
    let waitMs = FETCH_RETRY_DELAY;
    try {
      await acquireRateSlot();
      res = await withTimeout(
        fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT) }),
        FETCH_TIMEOUT,
        'API request',
      );
      if (res.ok) {
        return { data: await withTimeout(res.json(), FETCH_TIMEOUT, 'API body'), fresh: true };
      }
      if (res.status === 409 && cached) return { data: cached.data, fresh: false };
      if (res.status === 429) {
        rateBlockedUntil = Date.now() + RATE_BLOCK_MS;
        waitMs = RATE_BLOCK_MS;
      }
    } catch (e) {
      if (cached) return { data: cached.data, fresh: false };
      if (attempt > retries) throw new Error(`${e.message || 'fetch failed'} [${url}]`);
      await delay(FETCH_RETRY_DELAY);
      continue;
    }
    if (cached) return { data: cached.data, fresh: false };
    if (attempt <= retries) {
      await delay(waitMs);
      continue;
    }
    throw new Error(await httpErrorMessage(res, url));
  }
}

function isCacheable(json) {
  // Only envelopes the app itself accepts via assertApiOk may enter the cache.
  return !!json && json.code === 0;
}

// Single fetch reader for all API consumers. maxAgeMs is an age budget: within it, cached
// data short-circuits without touching the network; beyond it the network answers, falling
// back to a still-valid cache entry on failure (never re-stamped as fresh). Entries past
// the cache TTL are invisible to readApiCache — their signed image URLs are dead.
async function apiFetch(url, { maxAgeMs = 0, retries = FETCH_RETRIES } = {}) {
  const inflight = inflightFetches.get(url);
  if (inflight && Date.now() - inflight.at < INFLIGHT_MAX_MS) return inflight.promise;
  const cached = readApiCache(url);
  if (cached && Date.now() - cached.cachedAt < maxAgeMs) return cached.data;

  const entry = { at: Date.now(), promise: null };
  entry.promise = (async () => {
    const { data, fresh } = await fetchWithRetry(url, cached, retries);
    if (fresh && isCacheable(data)) writeApiCache(url, data);
    return data;
  })();
  inflightFetches.set(url, entry);
  try {
    return await entry.promise;
  } finally {
    // A newer attempt may have replaced this entry meanwhile.
    if (inflightFetches.get(url) === entry) inflightFetches.delete(url);
  }
}

async function fetchDayForRange(range, dateStr, paginationToken, fetchFn) {
  const url = apiURL(`/weather-radar-images/${range}km`, { date: dateStr, paginationToken });
  // fetchFn is injected rather than defaulted: the cache-only first paint pass in
  // doFetchRadar substitutes a synchronous reader for the network path.
  const json = await fetchFn(url);
  assertApiOk(json, url);
  return json;
}

async function fetchLightningDay(dateStr, paginationToken, fetchFn) {
  const url = apiURL('/weather', { api: 'lightning', date: dateStr, paginationToken });
  const json = await fetchFn(url);
  assertApiOk(json, url);
  return json;
}

async function loadLightningData(fetchFn) {
  const now = sgtNow();
  const cutoff = new Date(now.getTime() - PAST_HOURS * 60 * 60 * 1000);
  const today = sgtToday();
  const dateStrs = [today];
  if (cutoff < new Date(`${today}T00:00:00`)) dateStrs.unshift(sgtDayOffset(1));
  const strikes = [];

  for (const dateStr of dateStrs) {
    let token = null;
    let keepPaginating = true;

    while (keepPaginating) {
      const json = await fetchLightningDay(dateStr, token, fetchFn);
      const data = json.data;
      const recs = data.records || [];
      for (const rec of recs) {
        for (const reading of rec.item.readings || []) {
          if (reading.type !== 'G') continue;
          const t = new Date(reading.datetime).getTime();
          if (t < cutoff.getTime()) continue;
          strikes.push({
            lat: parseFloat(reading.location.latitude),
            lng: parseFloat(reading.location.longitude),
            t,
          });
        }
      }
      token = data.paginationToken;
      const oldest = recs.length ? new Date(recs[recs.length - 1].datetime).getTime() : 0;
      if (!token || !recs.length || oldest < cutoff.getTime()) keepPaginating = false;
    }
  }

  return strikes.sort((a, b) => a.t - b.t);
}

async function refreshLightning() {
  if (!showLightning) return null;
  if (lightningLoading) return lightningLoading;
  lightningLoading = loadLightningData((url) => apiFetch(url, { maxAgeMs: API_CACHE_TTL }))
    .then((strikes) => {
      lightningStrikes = strikes;
      renderLightning();
    })
    .catch((e) => {
      console.error('Lightning fetch error:', e);
    })
    .finally(() => {
      lightningLoading = null;
    });
  return lightningLoading;
}

async function fetchFloodDay(dateStr, paginationToken, fetchFn) {
  const url = apiURL('/weather/flood-alerts', { date: dateStr, paginationToken });
  const json = await fetchFn(url);
  assertApiOk(json, url);
  return json;
}

function ingestFloodRecords(records) {
  const alerts = new Map();
  const cancels = [];
  for (const rec of records) {
    const item = rec.item || {};
    const readings = item.readings || [];
    if (!readings.length) continue;
    const t = new Date(rec.datetime).getTime();
    const msgType = item.msgType || 'Alert';
    const id = item.identifier || `${rec.datetime}`;
    if (msgType === 'Cancel') {
      // references: sender,identifier,sentTime — ends the matching Alert
      const refId = (item.references || '').split(',').map((s) => s.trim())[1];
      if (refId) cancels.push({ refId, t });
      continue;
    }
    // Map only Alert (and the rare missing-msgType case); Cancel never draws.
    if (msgType !== 'Alert') continue;
    readings.forEach((reading, i) => {
      const circle = reading.area?.circle || [];
      if (circle.length < 3) return;
      const lat = parseFloat(circle[0]);
      const lng = parseFloat(circle[1]);
      const radiusKm = parseFloat(circle[2]);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(radiusKm)) return;
      alerts.set(`${id}#${i}`, {
        id: `${id}#${i}`,
        lat,
        lng,
        radiusKm,
        headline: reading.headline || 'Flood alert',
        description: (reading.description || '').replace(/\s+/g, ' ').trim(),
        areaDesc: reading.area?.areaDesc || '',
        severity: reading.severity || '',
        startsAt: t,
        endsAt: null,
      });
    });
  }
  for (const { refId, t } of cancels) {
    for (const alert of alerts.values()) {
      if (alert.id.startsWith(`${refId}#`) && (alert.endsAt == null || t < alert.endsAt)) {
        alert.endsAt = t;
      }
    }
  }
  for (const alert of alerts.values()) {
    if (alert.endsAt == null) alert.endsAt = alert.startsAt + FLOOD_AUTO_END_MS;
  }
  return [...alerts.values()].sort((a, b) => a.startsAt - b.startsAt);
}

async function loadFloodData(fetchFn) {
  const now = sgtNow();
  const cutoff = now.getTime() - FLOOD_LOOKBACK_MS;
  const today = sgtToday();
  const dateStrs = [today];
  if (cutoff < new Date(`${today}T00:00:00`).getTime()) dateStrs.unshift(sgtDayOffset(1));
  const records = [];

  for (const dateStr of dateStrs) {
    let token = null;
    let keepPaginating = true;
    while (keepPaginating) {
      const json = await fetchFloodDay(dateStr, token, fetchFn);
      const data = json.data;
      const recs = data.records || [];
      records.push(...recs);
      token = data.paginationToken;
      const oldest = recs.length ? new Date(recs[recs.length - 1].datetime).getTime() : 0;
      if (!token || !recs.length || oldest < cutoff) keepPaginating = false;
    }
  }

  return ingestFloodRecords(records.filter((r) => new Date(r.datetime).getTime() >= cutoff));
}

async function refreshFloods() {
  if (!showFloods) return null;
  if (floodLoading) return floodLoading;
  floodLoading = loadFloodData((url) => apiFetch(url, { maxAgeMs: API_CACHE_TTL }))
    .then((alerts) => {
      floodAlerts = alerts;
      renderFloods();
    })
    .catch((e) => {
      console.error('Flood fetch error:', e);
    })
    .finally(() => {
      floodLoading = null;
    });
  return floodLoading;
}

async function loadAqiStations(fetchFn) {
  const json = await fetchFn(apiURL('/aqi-stations'));
  assertApiOk(json, apiURL('/aqi-stations'));
  return json.data.stations || [];
}

async function refreshAqi() {
  if (!showAqi) return null;
  if (aqiLoading) return aqiLoading;
  aqiLoading = loadAqiStations((url) => apiFetch(url, { maxAgeMs: 15 * 60 * 1000 }))
    .then((stations) => {
      aqiStations = stations;
      renderAqi();
    })
    .catch((e) => {
      console.error('AQI fetch error:', e);
      if (showAqi) showToast('AQI data unavailable — set WAQI_TOKEN');
    })
    .finally(() => {
      aqiLoading = null;
    });
  return aqiLoading;
}

async function loadAirQuality(fetchFn) {
  const psiUrl = apiURL('/psi');
  const pm25Url = apiURL('/pm25');
  const [psiJson, pm25Json] = await Promise.all([
    fetchFn(psiUrl),
    fetchFn(pm25Url).catch(() => null),
  ]);
  assertApiOk(psiJson, psiUrl);
  if (pm25Json) assertApiOk(pm25Json, pm25Url);
  const item = psiJson.data?.items?.[0];
  const pm25Item = pm25Json?.data?.items?.[0];
  const readings = item?.readings || {};
  const oneHour = pm25Item?.readings?.pm25_one_hourly || {};
  const previous = new Map(airRegions.map((r) => [r.name, r]));
  const regions = [];
  for (const meta of psiJson.data?.regionMetadata || []) {
    const name = meta?.name;
    const psi = readings.psi_twenty_four_hourly?.[name];
    const lat = meta?.labelLocation?.latitude;
    const lng = meta?.labelLocation?.longitude;
    if (!name || !Number.isFinite(psi) || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    // A failed /pm25 must not blank the layer: keep the previous 1-hr reading.
    const pm25 = Number.isFinite(oneHour[name])
      ? oneHour[name]
      : (previous.get(name)?.pm25 ?? null);
    const pm25Day = readings.pm25_twenty_four_hourly?.[name];
    regions.push({
      name,
      lat,
      lng,
      psi,
      pm25,
      pm25_24h: Number.isFinite(pm25Day) ? pm25Day : null,
    });
  }
  return {
    regions,
    psiTime: item?.timestamp || item?.updatedTimestamp || null,
    pm25Time: pm25Item?.timestamp || pm25Item?.updatedTimestamp || null,
  };
}

async function refreshAirQuality() {
  if (!showPsi) return null;
  if (airLoading) return airLoading;
  if (airFetchedAt && Date.now() - airFetchedAt < AIR_REFRESH_MS) {
    // Skipping the fetch must still repaint: toggling off clears the markers.
    renderAirQuality();
    return null;
  }
  airLoading = loadAirQuality((url) => apiFetch(url, { maxAgeMs: 15 * 60 * 1000 }))
    .then(({ regions, psiTime, pm25Time }) => {
      if (!regions.length) throw new Error('empty PSI response');
      airRegions = regions;
      // A failed feed keeps its last-known values, so keep its old reading time too.
      airTimes = { psi: psiTime || airTimes.psi, pm25: pm25Time || airTimes.pm25 };
      airFetchedAt = Date.now();
      renderAirQuality();
    })
    .catch((e) => {
      console.error('PSI/PM2.5 fetch error:', e);
      // Keep the last-known regions; only complain when there is nothing on screen.
      if (showPsi && !airRegions.length) showToast('PSI/PM2.5 data unavailable');
    })
    .finally(() => {
      airLoading = null;
    });
  return airLoading;
}

async function loadHotspots(fetchFn) {
  const json = await fetchFn(apiURL('/hotspots'));
  assertApiOk(json, apiURL('/hotspots'));
  return json.data.hotspots || [];
}

// ASMC re-issues each product about twice a day, so an hourly check is plenty.
// This has to be held in memory: sessionStorage entries are pruned at 60 s
// (API_CACHE_TTL), so an `maxAgeMs` budget there can never pace the 5-min slot
// refresh. A failed fetch leaves the stamp untouched, so the next slot retries.
const HOTSPOT_REFRESH_MS = 60 * 60 * 1000;

async function refreshHotspots() {
  if (!showAqi) return null;
  if (hotspotLoading) return hotspotLoading;
  if (hotspotsFetchedAt && Date.now() - hotspotsFetchedAt < HOTSPOT_REFRESH_MS) {
    // Skipping the fetch must still repaint: toggling AQI off clears the layer,
    // so turning it back on has to restore the fires already in memory.
    renderHotspots();
    return null;
  }
  hotspotLoading = loadHotspots((url) => apiFetch(url, { maxAgeMs: API_CACHE_TTL }))
    .then((list) => {
      hotspots = list;
      hotspotsFetchedAt = Date.now();
      renderHotspots();
    })
    .catch((e) => {
      console.error('Hotspot fetch error:', e);
    })
    .finally(() => {
      hotspotLoading = null;
    });
  return hotspotLoading;
}

// Feels-like (°C). Steadman/BOM AT (10 m wind) blended with NWS heat index, then
// the excess over T is scaled down: raw HI/AT both overshoot in deep tropical
// humidity (32°C/78% → +11°). Solar isn't in data.gov.sg; WBGT floors this later.
function feelsLikeC(tC, rh, windMs = 0) {
  if (!Number.isFinite(tC) || !Number.isFinite(rh)) return tC;
  const e = (rh / 100) * 6.105 * Math.exp((17.27 * tC) / (237.7 + tC));
  // Light-air floor: anemometer-calm / missing 10 m wind understates AT cooling.
  const v = Number.isFinite(windMs) ? Math.max(1.5, windMs) : 1.5;
  const at = tC + 0.33 * e - 0.7 * v - 4;
  let raw = at;
  if (tC >= 27 && rh >= 40) {
    const hi =
      -8.78469475556 +
      1.61139411 * tC +
      2.33854883889 * rh -
      0.14611605 * tC * rh -
      0.012308094 * tC * tC -
      0.0164248277778 * rh * rh +
      0.002211732 * tC * tC * rh +
      0.00072546 * tC * rh * rh -
      0.000003582 * tC * tC * rh * rh;
    raw = 0.55 * hi + 0.45 * at;
  }
  // ~half the raw excess ≈ what consumer apps show for SG muggy afternoons.
  return tC + 0.5 * (raw - tC);
}

function windMsAt(lng, lat) {
  sampleWind(lng, lat);
  return Math.hypot(windSample.u, windSample.v);
}

// IDW from stations that have a numeric field so chips without a co-located sensor still get one.
function idwFrom(lng, lat, stations, pick) {
  let wSum = 0;
  let vSum = 0;
  for (const s of stations) {
    const v = pick(s);
    if (v == null || !Number.isFinite(v)) continue;
    const d = Math.hypot((s.lng - lng) * Math.cos((lat * Math.PI) / 180), s.lat - lat) + 0.02;
    const w = 1 / (d * d);
    wSum += w;
    vSum += w * v;
  }
  return wSum ? vSum / wSum : null;
}

function rhFromNeighbors(lng, lat, stations) {
  return idwFrom(lng, lat, stations, (s) => s.rh);
}

function nearestWbgt(lng, lat, wbgtStations) {
  let best = null;
  for (const w of wbgtStations) {
    const d = Math.hypot((w.lng - lng) * Math.cos((lat * Math.PI) / 180), w.lat - lat);
    if (!best || d < best.d) best = { d, wbgt: w.wbgt, stress: w.stress };
  }
  // ~3 km; farther and the urban/sun reading is not the same microclimate.
  return best && best.d < 0.03 ? best : null;
}

function feelsForStation(s, stations, wbgtStations) {
  const rh = s.rh ?? rhFromNeighbors(s.lng, s.lat, stations);
  const base = rh != null ? feelsLikeC(s.tC, rh, windMsAt(s.lng, s.lat)) : s.tC;
  // WBGT folds in sun + wind + humidity (NEA). Use it as a floor so we never
  // undersell heat load on sunny spots the shade-only formula would miss.
  const w = nearestWbgt(s.lng, s.lat, wbgtStations);
  s.wbgt = w?.wbgt ?? null;
  s.heatStress = w?.stress ?? null;
  s.feels = w ? Math.max(base, w.wbgt) : base;
}

function recomputeTempFeels() {
  for (const s of tempStations) feelsForStation(s, tempStations, tempWbgtStations);
  if (showTemp) renderTemp();
}

async function loadTempStations(fetchFn) {
  const tempUrl = apiURL('/air-temperature');
  const rhUrl = apiURL('/relative-humidity');
  const wbgtUrl = apiURL('/weather', { api: 'wbgt' });
  const [tempJson, rhJson, wbgtJson] = await Promise.all([
    fetchFn(tempUrl),
    fetchFn(rhUrl),
    fetchFn(wbgtUrl).catch(() => null),
  ]);
  assertApiOk(tempJson, tempUrl);
  assertApiOk(rhJson, rhUrl);
  const tByStation = new Map();
  for (const r of tempJson.data.readings?.[0]?.data || []) tByStation.set(r.stationId, r.value);
  const rhByStation = new Map();
  for (const r of rhJson.data.readings?.[0]?.data || []) rhByStation.set(r.stationId, r.value);
  const wbgtStations = [];
  if (wbgtJson?.code === 0) {
    for (const r of wbgtJson.data.records?.[0]?.item?.readings || []) {
      const lat = Number(r.location?.latitude);
      const lng = Number(r.location?.longitude);
      const wbgt = Number(r.wbgt);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(wbgt)) continue;
      wbgtStations.push({
        id: r.station?.id,
        name: r.station?.name || '',
        lng,
        lat,
        wbgt,
        stress: r.heatStress || '',
      });
    }
  }
  tempWbgtStations = wbgtStations;
  // Only the air-temp network draws markers. WBGT is a feels-like input (sun/wind/humidity),
  // not a second chip type — overlapping lookalikes confuse the map.
  const stations = [];
  for (const s of tempJson.data.stations || []) {
    const tC = tByStation.get(s.id);
    if (!s.location || tC == null || !Number.isFinite(tC)) continue;
    const rh = rhByStation.get(s.id);
    const hasRh = rh != null && Number.isFinite(rh);
    stations.push({
      id: s.id,
      name: s.name || '',
      lng: s.location.longitude,
      lat: s.location.latitude,
      tC,
      rh: hasRh ? rh : null,
    });
  }
  for (const s of stations) feelsForStation(s, stations, wbgtStations);
  // WBGT-only gap chips only when heat stress is actually elevated (Moderate/High).
  // Low days would just paint lower numbers than air temp and confuse the map.
  for (const w of wbgtStations) {
    if (!w.stress || w.stress.toLowerCase() === 'low') continue;
    const near = stations.some(
      (s) => Math.hypot((s.lng - w.lng) * Math.cos((w.lat * Math.PI) / 180), s.lat - w.lat) < 0.02,
    );
    if (near) continue;
    stations.push({
      id: w.id,
      name: w.name,
      lng: w.lng,
      lat: w.lat,
      tC: w.wbgt,
      rh: null,
      feels: w.wbgt,
      wbgt: w.wbgt,
      heatStress: w.stress,
      wbgtOnly: true,
    });
  }
  return stations;
}

async function refreshTemp() {
  if (!showTemp) return null;
  if (tempLoading) return tempLoading;
  tempLoading = (async () => {
    // Wind first so the AT wind term is already in the field when chips are built.
    await loadWind({ forTemp: true }).catch(() => {});
    tempStations = await loadTempStations((url) => apiFetch(url, { maxAgeMs: 4 * 60 * 1000 }));
    renderTemp();
  })()
    .catch((e) => {
      console.error('Temperature fetch error:', e);
      if (showTemp) showToast('Temperature data unavailable');
    })
    .finally(() => {
      tempLoading = null;
    });
  return tempLoading;
}

async function loadRadarData(fetchFn, ranges = RANGES) {
  const now = sgtNow();
  const cutoff = new Date(now.getTime() - WINDOW_MS);
  const today = sgtToday();
  const dateStrs = [today];
  if (cutoff < new Date(`${today}T00:00:00`)) dateStrs.unshift(sgtDayOffset(1));
  const rangeResults = {};

  const results = await Promise.allSettled(
    ranges.map(async (range) => {
      try {
        let allRecords = [];
        let bb = null;

        for (const dateStr of dateStrs) {
          let token = null;
          let keepPaginating = true;

          while (keepPaginating) {
            const json = await fetchDayForRange(range, dateStr, token, fetchFn);
            const data = json.data;
            if (data.boundaryBox) bb = data.boundaryBox;
            const recs = data.records || [];
            allRecords = allRecords.concat(recs);
            token = data.paginationToken;
            if (!token || !recs.length || new Date(recs[recs.length - 1].timestamp) < cutoff) {
              keepPaginating = false;
            }
          }
        }

        const usable = allRecords.filter((r) => r.image && r.image.url);
        let frames = [];
        if (usable.length) {
          // A lagging feed must still show its newest frames: anchor the window on
          // the latest published frame instead of dropping everything as "expired".
          let cutoffMs = cutoff.getTime();
          const newest = Math.max(...usable.map((r) => new Date(r.timestamp).getTime()));
          if (newest - WINDOW_MS < cutoffMs) cutoffMs = newest - WINDOW_MS;
          frames = usable
            .filter((r) => new Date(r.timestamp).getTime() >= cutoffMs)
            .map((r) => ({ url: r.image.url, timestamp: r.timestamp, signedAt: Date.now() }))
            .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
        }

        return { range, bb, frames };
      } catch (e) {
        throw new Error(`Range ${range}km: ${e.message}`);
      }
    }),
  );

  for (const result of results) {
    if (result.status === 'fulfilled') {
      const { range, bb, frames } = result.value;
      rangeResults[range] = { bb: bb || RADAR_BOUNDS[range], frames };
    } else {
      console.error(result.reason);
    }
  }

  if (!ranges.some((range) => rangeResults[range])) {
    throw new Error(
      results
        .map((r) => r.reason?.message)
        .filter(Boolean)
        .join('; '),
    );
  }

  if (ranges.length === RANGES.length) {
    for (const range of RANGES) {
      if (!rangeResults[range]) {
        rangeResults[range] = { bb: RADAR_BOUNDS[range], frames: [] };
      }
    }
  }

  return rangeResults;
}

function radarSignature() {
  return RANGES.map((range) => {
    const map = framesMap[range] || new Map();
    const slots = [...map.entries()].sort((a, b) => a[0] - b[0]);
    return `${range}:${slots.map(([t, f]) => `${t}:${f.url}`).join(',')}`;
  }).join('|');
}

function flashNewData() {
  const scanTime = document.getElementById('scan-time');
  scanTime.classList.remove('flash');
  void scanTime.offsetWidth;
  scanTime.classList.add('flash');
  clearTimeout(scanTime._flashTimer);
  scanTime._flashTimer = setTimeout(() => scanTime.classList.remove('flash'), 1300);
}

function rebuildTimeline() {
  const prevSlots = new Set();
  for (const t of allTimestamps) prevSlots.add(new Date(t).getTime());
  let oldestSlot = Infinity,
    maxSlot = -Infinity;
  for (const range of RANGES) {
    const map = framesMap[range];
    if (!map) continue;
    for (const t of map.keys()) {
      if (t < oldestSlot) oldestSlot = t;
      if (t > maxSlot) maxSlot = t;
    }
  }
  allTimestamps = [];
  if (oldestSlot <= maxSlot) {
    const minSlot = Math.max(oldestSlot, maxSlot - PAST_HOURS * 60 * 60 * 1000);
    for (let t = minSlot; t <= maxSlot; t += SLOT_MS) {
      allTimestamps.push(new Date(t).toISOString());
    }
  }
  const newSlots = new Set();
  for (const t of allTimestamps) {
    const slotMs = new Date(t).getTime();
    if (!prevSlots.has(slotMs)) newSlots.add(slotMs);
  }
  currentIndex = allTimestamps.length - 1;
  if (pinnedSlot !== null) {
    const idx = allTimestamps.findIndex((t) => new Date(t).getTime() === pinnedSlot);
    if (idx !== -1) currentIndex = idx;
    else pinnedSlot = null;
  }
  return newSlots;
}

// Slot map keyed by slotOf(); ties keep the frame whose timestamp sits closest
// to the slot centre. The only place frames are slot-deduped.
function slotFrames(frames) {
  const slots = new Map();
  for (const f of frames) {
    const slot = slotOf(f.timestamp);
    const existing = slots.get(slot);
    if (
      !existing ||
      Math.abs(new Date(f.timestamp) - slot) < Math.abs(new Date(existing.timestamp) - slot)
    ) {
      slots.set(slot, f);
    }
  }
  return slots;
}

// A kept frame is only worth keeping inside the window we fetch: past it its
// presigned URL is long dead, and keeping the slot would freeze the timeline in
// the past (hours-old scan time) instead of letting the app report the outage.
function retainableFrame(frame, nowSlot) {
  if (!frame || frame.nowcast) return false;
  return slotOf(frame.timestamp) >= nowSlot - WINDOW_MS;
}

// Fresh frames win per slot; last-known slots the fresh set lacks (a lagging
// upstream page, a publish the poll transiently missed) stay on the timeline so
// the newest scan can't vanish for a whole poll cycle. Retained slots bounded
// by the fresh span's oldest edge (no window creep), by now + 1 slot, and by the
// fetch window: the 70km feed publishes the next slot ~47s early, so a frame
// keying above nowSlot is legit and must survive a merge inside that window,
// while sentinels beyond it are excluded anyway (frame.nowcast) and pruned slots
// stay pruned.
function mergeFrameSlots(prevSlots, freshFrames) {
  const slots = slotFrames(freshFrames);
  if (!prevSlots || !slots.size) return slots;
  let oldest = Infinity;
  for (const slot of slots.keys()) {
    if (slot < oldest) oldest = slot;
  }
  const nowSlot = Math.floor(Date.now() / SLOT_MS) * SLOT_MS;
  for (const [slot, frame] of prevSlots) {
    if (slots.has(slot) || slot < oldest || slot > nowSlot + SLOT_MS) continue;
    if (!retainableFrame(frame, nowSlot)) continue;
    slots.set(slot, frame);
  }
  return slots;
}

function compiledRangeFrames(prevRange, result) {
  const prevSlots = prevRange?.length ? slotFrames(prevRange) : null;
  const slots = mergeFrameSlots(prevSlots, result.frames);
  return {
    bb: result.bb,
    slots,
    frames: [...slots.entries()].sort((a, b) => a[0] - b[0]).map(([, f]) => f),
  };
}

function applyRadarData(rangeResults, strikes, floods) {
  const prevBoxes = boundaryBoxes;
  const prevFrames = framesByRange;
  const nowSlot = Math.floor(Date.now() / SLOT_MS) * SLOT_MS;
  boundaryBoxes = {};
  framesByRange = {};
  framesMap = {};
  failedImages.clear();
  for (const range of RANGES) {
    let result = rangeResults[range];
    // A full refresh that comes back empty for one range (pruned/missed cache read,
    // transient upstream gap) must not erase the frames already on screen — but only
    // while they are still inside the window we fetch, never as an archive.
    if ((!result || !result.frames.length) && prevFrames[range]?.length) {
      result = {
        bb: prevBoxes[range],
        frames: prevFrames[range].filter((frame) => retainableFrame(frame, nowSlot)),
      };
    }
    if (!result) continue;
    const compiled = compiledRangeFrames(prevFrames[range], result);
    boundaryBoxes[range] = compiled.bb;
    framesByRange[range] = compiled.frames;
    framesMap[range] = compiled.slots;
  }
  if (strikes) lightningStrikes = strikes;
  if (floods) floodAlerts = floods;

  addBoundaryLayers();
  // A slow or wedged forecast pass must not hold the new scan off the timeline;
  // recomputeNowcast falls back to a live redraw if it hasn't drawn in time.
  if (showNowcast) recomputeNowcast();
  else redrawLive();

  const sig = radarSignature();
  if (lastRadarSignature !== null && sig !== lastRadarSignature) flashNewData();
  lastRadarSignature = sig;
}

function mergeRangeResults(rangeResults) {
  for (const range of RANGES) {
    const result = rangeResults[range];
    if (!result) continue;
    // Same rule as applyRadarData: an empty poll result keeps the existing frames.
    if (!result.frames.length && framesByRange[range]?.length) continue;
    // Union with last-known frames so a token transient loss in the fresh set
    // (page lag upstream) can't drop a slot mid-slot-window.
    const merged = compiledRangeFrames(framesByRange[range], result);
    boundaryBoxes[range] = merged.bb;
    framesByRange[range] = merged.frames;
    framesMap[range] = merged.slots;
  }
  addBoundaryLayers();
  if (showNowcast) recomputeNowcast();
  else redrawLive();
}

// The live timeline is the source of truth: it is rebuilt here without waiting for
// the forecast pass, so a wedged nowcast can never freeze the scan time again.
function redrawLive() {
  if (showNowcast) clearNowcastFrames();
  const newSlots = rebuildTimeline();
  updateSlider(newSlots);
  showFrame(currentIndex);
}

let fetchRadarBusy = false;
let lastFetchStart = 0;

async function fetchRadar() {
  if (fetchRadarBusy) return;
  fetchRadarBusy = true;
  lastFetchStart = Date.now();
  try {
    await doFetchRadar();
  } finally {
    fetchRadarBusy = false;
  }
}

async function doFetchRadar() {
  setBusy(true);
  let rendered = false;
  // Best-effort pass from the session cache so the map paints before the network answers.
  // Cache miss reads as empty records, so the pass itself never errors out on a cold start.
  // readApiCache enforces the TTL — a wake after sleep must not paint expired S3 URLs.
  const cacheMiss = { code: 0, data: { records: [] } };
  const cacheReader = (url) => readApiCache(url)?.data ?? cacheMiss;

  try {
    const [rangeResults, strikes, floods] = await Promise.all([
      loadRadarData(cacheReader),
      showLightning ? loadLightningData(cacheReader).catch(() => null) : null,
      showFloods ? loadFloodData(cacheReader).catch(() => null) : null,
    ]);
    if (RANGES.some((range) => rangeResults[range]?.frames.length)) {
      applyRadarData(rangeResults, strikes, floods);
      rendered = true;
    }
  } catch (e) {}

  // Network pass is strictly fresher than the cache pass, so its result is always applied;
  // last-known-frame guards in applyRadarData absorb any transient upstream gaps.
  try {
    const [rangeResults, strikes, floods] = await Promise.all([
      loadRadarData(apiFetch),
      showLightning
        ? loadLightningData(apiFetch).catch((e) => {
            console.error('Lightning fetch error:', e);
          })
        : null,
      showFloods
        ? loadFloodData(apiFetch).catch((e) => {
            console.error('Flood fetch error:', e);
          })
        : null,
    ]);
    applyRadarData(rangeResults, strikes, floods);
  } catch (e) {
    if (!rendered) {
      console.error('Fetch error:', e);
      showError(`Failed to load radar data: ${e.message}`);
    }
  } finally {
    setBusy(false);
  }
}

function missingRangesFor(slotMs) {
  return RANGES.filter((range) => {
    const frame = framesMap[range]?.get(slotMs);
    // An image that failed its load still blocks display; poll that range so the
    // re-signed fetch lands inside the slot instead of waiting for the next one.
    if (frame && failedImageActive(frame.url)) return true;
    // Same for a signature past the presign window: nothing on screen can reload it.
    if (frame && !frameSignatureFresh(frame) && shownKey(range) !== displayImageKey(range, frame))
      return true;
    return !frame;
  });
}

// fetchAtSlot snapshots pollRanges before the image loads settle, so a failure that
// lands later never reaches the missingRangesFor re-sign poll and the hatched map
// waits for the slot boundary; re-arm it for the current slot only, never scrubbed.
function noteFailedFrameImage(url, slotMs) {
  if (failedImageActive(url)) return;
  markFailedImage(url);
  renderTicks();
  if (!pollSlotMs || slotMs !== pollSlotMs || pollRanges.length) return;
  pollRanges = missingRangesFor(pollSlotMs);
  if (pollRanges.length) scheduleNextRefresh();
}

async function fetchAtSlot() {
  if (fetchRadarBusy) {
    scheduleNextRefresh();
    return;
  }
  pollRanges = [];
  await fetchRadar();
  // Slot of the data just fetched, not of the start: a fetch starting just
  // before a boundary should poll for the newer slot's records, and the
  // 30s poll countdown should not count a slot it never fetched.
  pollSlotMs = slotOf(new Date());
  pollRanges = missingRangesFor(pollSlotMs);
  if (showWind || showNowcast || showTemp) loadWind({ forNowcast: showNowcast });
  if (showFloods) refreshFloods();
  if (showAqi) {
    refreshAqi();
    refreshHotspots();
  }
  if (showPsi) refreshAirQuality();
  if (showTemp) refreshTemp();
  if (showTraffic) {
    refreshCameras();
    refreshIncidents();
  }
  scheduleNextRefresh();
}

async function pollOnce() {
  if (Date.now() >= pollSlotMs + SLOT_MS) {
    await fetchAtSlot();
    return;
  }
  if (fetchRadarBusy || document.visibilityState === 'hidden' || !pollRanges.length) {
    scheduleNextRefresh();
    return;
  }
  const ranges = pollRanges;
  const slot = pollSlotMs;
  fetchRadarBusy = true;
  lastFetchStart = Date.now();
  setBusy(true);
  try {
    const rangeResults = await loadRadarData(apiFetch, ranges);
    mergeRangeResults(rangeResults);
  } catch (e) {
    console.error('Poll fetch error:', e);
  } finally {
    fetchRadarBusy = false;
    setBusy(false);
  }
  pollRanges = missingRangesFor(slot);
  if (!pollRanges.length) flashNewData();
  scheduleNextRefresh();
}

function scheduleNextRefresh() {
  clearTimeout(refreshTimer);
  const nextSlot = Math.floor(Date.now() / SLOT_MS) * SLOT_MS + SLOT_MS;
  let delay;
  if (pollRanges.length) {
    delay = Math.min(POLL_INTERVAL, nextSlot - Date.now());
  } else {
    delay = nextSlot - Date.now();
  }
  if (delay <= 0) {
    nextFetchAt = nextSlot;
    refreshTimer = setTimeout(fetchAtSlot, 0);
  } else {
    nextFetchAt = Date.now() + delay;
    refreshTimer = setTimeout(pollRanges.length ? pollOnce : fetchAtSlot, delay);
  }
  restartCountdown();
}

// Missing one slot is normal inside a slot (the 70km feed publishes ~47s early, the
// others a minute in); a whole slot behind means the refresh loop lost track.
function radarDataStale() {
  const nowSlot = Math.floor(Date.now() / SLOT_MS) * SLOT_MS;
  let newest = -Infinity;
  for (const range of RANGES) newest = Math.max(newest, newestLiveSlot(range));
  return !Number.isFinite(newest) || nowSlot - newest >= SLOT_MS;
}

// The refresh chain is one setTimeout, and a hidden/frozen tab can suspend a fetch or
// an image load past any timeout. Nothing else re-arms the chain, so watch for exactly
// those states: post-throttle timers, a wedged lock, and a frame no path will re-apply.
const RADAR_PENDING_MAX_MS = 45 * 1000;

// A matching shown key means "this frame was uploaded", not "this frame is on screen":
// a swap or a context reset can drop the pixels and leave the bookkeeping behind, and
// every path then trusts the key and never re-uploads. Probe the map itself.
function radarFrameLost(range, frame) {
  const key = frame && displayImageKey(range, frame);
  if (!key || shownKey(range) !== key) return false;
  const layerId = `radar-${range}`;
  if (!map || !map.getLayer(layerId)) return true;
  if (smoothRadar) {
    const L = smoothLayers[range];
    return !L || !L.field;
  }
  if (map.getLayoutProperty(layerId, 'visibility') === 'none') return true;
  // A rebuilt source falls back to the 1x1 blank; real frames are 480x480.
  const image = map.getSource(layerId)?.image;
  return Boolean(image && image.width <= 2);
}

function lostRangesFor(index) {
  if (!allTimestamps.length) return [];
  const slotMs = new Date(allTimestamps[index]).getTime();
  return RANGES.filter((range) => radarFrameLost(range, framesMap[range]?.get(slotMs)));
}

// showFrame is a no-op for a range whose shown key still matches, so a lost frame has
// to be forgotten first or the self-heal paths "re-render" nothing at all.
function forgetLostFrames(event) {
  const lost = lostRangesFor(currentIndex);
  if (!lost.length) return false;
  noteRadarDiag({ event, ranges: lost, slot: allTimestamps[currentIndex], smooth: smoothRadar });
  for (const range of lost) radarShownKey.delete(range);
  return true;
}

function radarStalledFrame() {
  if (!allTimestamps.length) return null;
  const slotMs = new Date(allTimestamps[currentIndex]).getTime();
  for (const range of RANGES) {
    const frame = framesMap[range]?.get(slotMs);
    if (!frame || failedImageActive(frame.url) || !frameSignatureFresh(frame)) continue;
    const key = displayImageKey(range, frame);
    if (shownKey(range) === key) continue;
    if (
      radarPendingKey.get(range) === key &&
      Date.now() - (radarPendingAt.get(range) || 0) < RADAR_PENDING_MAX_MS
    )
      continue;
    return { range, frame, key };
  }
  return null;
}

function radarWatchdog() {
  if (document.visibilityState === 'hidden') return;
  retryPendingStyleSwap();
  // Display self-heal first: a lost frame needs no network, so the fetch-chain
  // branches below must not starve it.
  if (forgetLostFrames('watchdog')) {
    showFrame(currentIndex);
    return;
  }
  if (fetchRadarBusy) {
    // A fetch suspended mid-flight must not block every later attempt, and clearing
    // the lock alone is not enough: the dedupe map still holds the wedged promise and
    // would hand it to every later refresh for the rest of the day.
    if (Date.now() - lastFetchStart <= 60 * 1000) return;
    fetchRadarBusy = false;
    inflightFetches.clear();
    fetchAtSlot();
    return;
  }
  // nextFetchAt is the only thing that re-arms refreshes; overdue means the chain died.
  if (Date.now() > nextFetchAt + POLL_INTERVAL) {
    fetchAtSlot();
    return;
  }
  if (pollRanges.length) return;
  const stalled = radarStalledFrame();
  if (!stalled) return;
  const { range, frame, key } = stalled;
  clearRadarPending(range);
  frameImageCache.delete(frameImageKey(range, frame, clipBoundaries));
  smoothDataCache.delete(key);
  showFrame(currentIndex);
}

let tickMidpoints = [];

function computeTickMidpoints() {
  const container = document.getElementById('slider-ticks');
  const cols = container.children;
  const rects = [];
  for (let i = 0; i < cols.length; i++) rects.push(cols[i].getBoundingClientRect());
  tickMidpoints = [];
  for (let i = 1; i < rects.length; i++) {
    tickMidpoints.push(
      (rects[i - 1].left + rects[i - 1].width / 2 + rects[i].left + rects[i].width / 2) / 2,
    );
  }
  if (rects.length > 1) {
    const first = rects[0].left + rects[0].width / 2;
    const last = rects[rects.length - 1].left + rects[rects.length - 1].width / 2;
    // Bars run centre-to-centre; that step is a flex outcome CSS can't see, so measure it.
    container.style.setProperty('--tick-step', `${(last - first) / (rects.length - 1)}px`);
  }
}

function positionEndpointLabels() {
  const ticks = document.getElementById('slider-ticks').children;
  const footer = document.querySelector('.scan-foot');
  if (!ticks.length || !footer) return;
  const footerRect = footer.getBoundingClientRect();
  const positions = [];
  for (let i = 0; i < ticks.length; i++) {
    const rect = ticks[i].getBoundingClientRect();
    positions.push(rect.left + rect.width / 2 - footerRect.left);
  }
  const liveSlot = newestLiveSlot(70);
  const liveIndex = allTimestamps.findIndex(
    (timestamp) => new Date(timestamp).getTime() === liveSlot,
  );
  const forecastSlot =
    showNowcast && nowcastCanvases.size ? Math.max(...nowcastCanvases.keys()) : null;
  const setPosition = (id, index, edge) => {
    const element = document.getElementById(id);
    if (!element || index < 0 || index >= positions.length) return;
    element.style.left = `${positions[index]}px`;
    element.dataset.edge = edge;
  };
  setPosition('time-oldest', 0, 'start');
  setPosition(
    'time-live',
    liveIndex >= 0 ? liveIndex : positions.length - 1,
    forecastSlot ? 'middle' : 'end',
  );
  setPosition('time-forecast', positions.length - 1, 'end');
}

function renderTicks(newSlots) {
  const container = document.getElementById('slider-ticks');
  container.replaceChildren();
  const n = allTimestamps.length;
  const liveSlot70 = newestLiveSlot(70);
  for (let i = 0; i < n; i++) {
    const col = document.createElement('div');
    col.className = 'tick-col';
    const slotMs = new Date(allTimestamps[i]).getTime();
    // The bar leads into the next slot, so it turns forecast-blue at the live →
    // nowcast boundary, not one tick later.
    const nextMs = i + 1 < n ? new Date(allTimestamps[i + 1]).getTime() : slotMs;
    col.style.setProperty('--seg', nextMs > Date.now() ? 'var(--forecast)' : 'var(--live-data)');
    const present = TICK_RANGES.filter((range) => framesMap[range]?.get(slotMs));
    const future70 = slotMs > liveSlot70;
    const shape = document.createElement('span');
    shape.className = 'tick-shape';
    shape.innerHTML = tickShapeSVG(present);
    // Tick = a scan exists at this slot. Image failures hide the map layer only;
    // otherwise a burst of dead signed URLs blanks the whole timeline one by one.
    if (present.length) shape.classList.add('on');
    if (present.includes(70) && future70) {
      shape.classList.add('nowcast');
      if (nowcastCanvases.get(slotMs) && hasForecastRain(nowcastCanvases.get(slotMs)))
        shape.classList.add('rain');
    }
    col.appendChild(shape);
    if (newSlots && newSlots.has(slotMs)) col.classList.add('new');
    container.appendChild(col);
  }
  computeTickMidpoints();
  positionEndpointLabels();
  requestTickRain();
  // Rebuilds start without `.active`, and an async image failure repaints the ticks
  // after updateSliderUI already ran — without this the selection silently vanishes.
  container.children[currentIndex]?.classList.add('active');
}

// Pixel rain chart behind the console: an SVG stacked-area wash from the radar
// frame in view — granularity follows the range controls' four states: 'sg'
// counts only the Singapore land box (out of the 70 km frame, activating on the
// sg camera fit and inside it), then 70/240/480 km by their frame visibility,
// flat when panned outside every box — lightest band on top and heaviest at the
// bottom. Heights are a ratio of the active range's box area (full height =
// rain over the whole box) with a floor: when the tallest stack would render
// under 16 px the scale compresses so it still reaches 16 px. Catmull-Rom
// smoothing, plus a slow ripple that
// runs stronger through low-rain slots. Unlike the text summary (SG planning areas only), the chart
// covers sea and Johor too, so approaching weather outside Singapore still
// registers.
let tickRainReq = 0;
let tickRainHists = null;
let tickRainChart = null;
let tickRainObserved = false;
let tickRainLayoutQueued = false;
let tickRainGeom = null;
let tickRainRaf = 0;
let tickRainMorph = null;
// The ripple runs at 30 fps: a 5 s wave is identical at half rate, and it
// halves the string churn, style invalidation, and repaints (plus battery).
const TICK_RAIN_FRAME_MS = 33;
let tickRainLastPaint = 0;
// 70 km ratio with a floor: the tallest stack never renders below 16 px
// (the scale compresses to pin the peak at 16 px).
const TICK_RAIN_FRAME_PX = 480 * 480;
const TICK_RAIN_MIN_HEIGHT = 16;
// Pixel sub-rect of a source canvas for the chart, null = whole frame. 'sg'
// reads only the SG land box out of the 70 km frame.
function tickRainPixelRect(range, W, H) {
  if (range !== 'sg') return null;
  const bb = SG_LAND_BOX;
  const r = RADAR_BOUNDS[70];
  const x = (v) =>
    ((v - r.upperLeft.longitude) / (r.lowerRight.longitude - r.upperLeft.longitude)) * W;
  const y = (v) =>
    ((r.upperLeft.latitude - v) / (r.upperLeft.latitude - r.lowerRight.latitude)) * H;
  return {
    x0: Math.max(0, Math.floor(x(bb.upperLeft.longitude))),
    x1: Math.min(W, Math.ceil(x(bb.lowerRight.longitude))),
    y0: Math.max(0, Math.floor(y(bb.upperLeft.latitude))),
    y1: Math.min(H, Math.ceil(y(bb.lowerRight.latitude))),
  };
}
// Full-height denominator (in source-canvas pixels): the whole frame for the
// radar ranges, the SG land sub-rect for 'sg' — so "full height" always means
// "everything in the range's box is raining".
function tickRainFramePx(range) {
  if (range !== 'sg') return TICK_RAIN_FRAME_PX;
  const r = RADAR_BOUNDS[70];
  const fx =
    (SG_LAND_BOX.lowerRight.longitude - SG_LAND_BOX.upperLeft.longitude) /
    (r.lowerRight.longitude - r.upperLeft.longitude);
  const fy =
    (SG_LAND_BOX.upperLeft.latitude - SG_LAND_BOX.lowerRight.latitude) /
    (r.upperLeft.latitude - r.lowerRight.latitude);
  return Math.round(fx * fy * TICK_RAIN_FRAME_PX);
}
function tickRainScalePeak(peak, H, range = tickRainRange) {
  if (!(peak > 0)) return 1;
  const framePx = tickRainFramePx(range);
  const scaled = (peak / framePx) * H;
  return scaled < TICK_RAIN_MIN_HEIGHT ? (peak * H) / TICK_RAIN_MIN_HEIGHT : framePx;
}
// Active radar range for the chart ('sg' = Singapore land only, numbers = the
// radar ranges; null = viewport outside all boxes → flat chart). Switch up
// once ≥3 sides of a larger range's (selection) box are in view — so panning
// a sliver of 240 km or 70 km into frame doesn't switch away; switch back down
// only once the viewport fits fully inside the smaller box. The 'sg' switch
// box is the viewport of the last sg camera fit (not the tiny land box), so
// the SG-range button's view lands on it; zooming in keeps it, zooming out
// until 3 sides of the 70 km box are visible goes back to 70.
let tickRainRange = 70;
let tickRainRangeTimer = 0;
// Chart ranges smallest → largest. Numeric because range comparisons are
// order-index based ('sg' < 70 despite string ordering).
const TICK_RAIN_ORDER = ['sg', 70, 240, 480];
// 'sg' histograms read from these radar ranges' frames.
const TICK_RAIN_SRC = { sg: 70 };
// Switch up once this many of the larger range's four sides are in view, so a
// mostly-visible 240 km box counts even panned with one edge off-screen.
const TICK_RAIN_SIDES = 3;
function tickRainBox(range) {
  if (range === 'sg') return sgSelBox || SG_LAND_BOX;
  return boundaryBoxes[range] || RADAR_BOUNDS[range];
}
function tickRainBoxCovers(bb, w, e, s, n) {
  return (
    w >= bb.upperLeft.longitude &&
    e <= bb.lowerRight.longitude &&
    s >= bb.lowerRight.latitude &&
    n <= bb.upperLeft.latitude
  );
}
function tickRainBoxIntersects(bb, w, e, s, n) {
  return (
    w <= bb.lowerRight.longitude &&
    e >= bb.upperLeft.longitude &&
    s <= bb.upperLeft.latitude &&
    n >= bb.lowerRight.latitude
  );
}
// How many of the box's four sides are inside the viewport.
function tickRainBoxSides(bb, w, e, s, n) {
  let sides = 0;
  if (bb.upperLeft.longitude >= w && bb.upperLeft.longitude <= e) sides++;
  if (bb.lowerRight.longitude >= w && bb.lowerRight.longitude <= e) sides++;
  if (bb.upperLeft.latitude >= s && bb.upperLeft.latitude <= n) sides++;
  if (bb.lowerRight.latitude >= s && bb.lowerRight.latitude <= n) sides++;
  return sides;
}
function tickRainRangeForView() {
  try {
    if (!map) return 70;
    const b = map.getBounds();
    const w = b.getWest();
    const e = b.getEast();
    const s = b.getSouth();
    const n = b.getNorth();
    const boxes = TICK_RAIN_ORDER.map((range) => [range, tickRainBox(range)]);
    if (!boxes.some(([, bb]) => bb && tickRainBoxIntersects(bb, w, e, s, n))) return null;
    // Switch up to the largest range with ≥3 sides in view.
    let up = null;
    for (const [range, bb] of boxes) {
      if (!bb) continue;
      if (tickRainBoxSides(bb, w, e, s, n) >= TICK_RAIN_SIDES) up = range;
    }
    if (up !== null && TICK_RAIN_ORDER.indexOf(up) > TICK_RAIN_ORDER.indexOf(tickRainRange))
      return up;
    // Panned clean off the current range (or no range yet): reseed from the
    // viewport center, falling back to the smallest intersecting box.
    const order = TICK_RAIN_ORDER;
    const curBox = tickRainRange === null ? null : tickRainBox(tickRainRange);
    if (!curBox || !tickRainBoxIntersects(curBox, w, e, s, n)) {
      const cx = (w + e) / 2;
      const cy = (s + n) / 2;
      for (const [range, bb] of boxes) {
        if (
          bb &&
          cx >= bb.upperLeft.longitude &&
          cx <= bb.lowerRight.longitude &&
          cy >= bb.lowerRight.latitude &&
          cy <= bb.upperLeft.latitude
        )
          return range;
      }
      for (const [range, bb] of boxes) {
        if (bb && tickRainBoxIntersects(bb, w, e, s, n)) return range;
      }
      return tickRainRange;
    }
    // Otherwise cascade down while the viewport fits fully inside a smaller box.
    let i = order.indexOf(tickRainRange);
    while (i > 0) {
      const bb = tickRainBox(order[i - 1]);
      if (bb && tickRainBoxCovers(bb, w, e, s, n)) i--;
      else break;
    }
    return order[i];
  } catch {
    return tickRainRange;
  }
}
// Console diagnostic (like nowcastScores()): active chart range, map zoom,
// slot coverage. Useful when tuning the range thresholds above.
window.tickRainStatus = () => {
  return {
    range: tickRainRange,
    zoom: map ? Math.round(map.getZoom() * 10) / 10 : null,
    slots: allTimestamps.length,
    layers: tickRainChart?.isConnected
      ? document.querySelectorAll('.tick-rain-chart path').length
      : 0,
  };
};
function queueTickRainRange() {
  clearTimeout(tickRainRangeTimer);
  tickRainRangeTimer = setTimeout(() => {
    if (tickRainRangeForView() !== tickRainRange) requestTickRain();
  }, 300);
}
// Unclipped canvases: the display cache clears the inner range's box for
// 240/480 km (boundary clipping), which would punch a hole in the histogram.
const tickRainCanvasCache = new Map();
const TICK_RAIN_CANVAS_MAX = 24;
function tickRainCanvas(range, frame) {
  if (frame.nowcast) return buildRadarCanvas(range, frame, false);
  const key = `${range}:${frame.timestamp}`;
  let promise = tickRainCanvasCache.get(key);
  if (!promise) {
    promise = buildRadarCanvas(range, frame, false).catch((e) => {
      tickRainCanvasCache.delete(key);
      throw e;
    });
    tickRainCanvasCache.set(key, promise);
    while (tickRainCanvasCache.size > TICK_RAIN_CANVAS_MAX) {
      tickRainCanvasCache.delete(tickRainCanvasCache.keys().next().value);
    }
  }
  tickRainCanvasCache.delete(key);
  tickRainCanvasCache.set(key, promise);
  return promise;
}
// Band opacity lives in CSS (.tick-rain-chart path) so it can differ by theme.
const tickRainMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) startTickRainLoop();
});
tickRainMotionQuery.addEventListener('change', () => {
  if (tickRainMotionQuery.matches) {
    stopTickRainLoop();
    if (tickRainGeom) renderTickRainWaves(0.8);
  } else startTickRainLoop();
});
let rainPaletteCache = null;
const rainStopCache = new Map();
function rainPalette() {
  if (rainPaletteCache) return rainPaletteCache;
  const colors = [];
  for (const [, rgb] of radarScaleStops()) {
    const last = colors[colors.length - 1];
    if (!last || last.rgb[0] !== rgb[0] || last.rgb[1] !== rgb[1] || last.rgb[2] !== rgb[2])
      colors.push({ rgb, css: `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})` });
  }
  rainPaletteCache = colors;
  return colors;
}
function rainStopForColor(r, g, b) {
  const key = (r << 16) | (g << 8) | b;
  const hit = rainStopCache.get(key);
  if (hit !== undefined) return hit;
  let s = -1;
  // Same saturation gate as rainLevelForColor: background stays out.
  if (Math.max(r, g, b) - Math.min(r, g, b) >= 40) {
    const pal = rainPalette();
    let best = Infinity;
    for (let i = 0; i < pal.length; i++) {
      const c = pal[i].rgb;
      const d = (r - c[0]) ** 2 + (g - c[1]) ** 2 + (b - c[2]) ** 2;
      if (d < best) {
        best = d;
        s = i;
      }
    }
  }
  if (rainStopCache.size > 8192) rainStopCache.clear();
  rainStopCache.set(key, s);
  return s;
}
function requestTickRain() {
  tickRainRange = tickRainRangeForView();
  ensureTickRainChart();
  // The old wash keeps rippling until the recompute lands and morphs over.
  paintTickRain(++tickRainReq).catch(() => {});
}
function ensureTickRainChart() {
  if (tickRainChart?.isConnected) return tickRainChart;
  const panel = document.querySelector('.panel.console');
  if (!panel) return null;
  tickRainChart = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  tickRainChart.setAttribute('class', 'tick-rain-chart');
  tickRainChart.setAttribute('aria-hidden', 'true');
  tickRainChart.setAttribute('preserveAspectRatio', 'none');
  panel.prepend(tickRainChart);
  if (!tickRainObserved) {
    tickRainObserved = true;
    new ResizeObserver(queueTickRainLayout).observe(panel);
  }
  return tickRainChart;
}
function queueTickRainLayout() {
  if (tickRainLayoutQueued) return;
  tickRainLayoutQueued = true;
  requestAnimationFrame(() => {
    tickRainLayoutQueued = false;
    layoutTickRain();
  });
}
const tickRainPt = (v) => Math.round(v * 10) / 10;
// Catmull-Rom spline through points as an open SVG path (no leading M).
function tickRainSegs(pts) {
  let d = '';
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    d += `C${tickRainPt(p1[0] + (p2[0] - p0[0]) / 6)},${tickRainPt(p1[1] + (p2[1] - p0[1]) / 6)} ${tickRainPt(p2[0] - (p3[0] - p1[0]) / 6)},${tickRainPt(p2[1] - (p3[1] - p1[1]) / 6)} ${tickRainPt(p2[0])},${tickRainPt(p2[1])}`;
  }
  return d;
}
function startTickRainLoop() {
  if (tickRainMotionQuery.matches || tickRainRaf || !tickRainGeom) return;
  tickRainRaf = requestAnimationFrame(tickRainFrame);
}
function stopTickRainLoop() {
  if (tickRainRaf) cancelAnimationFrame(tickRainRaf);
  tickRainRaf = 0;
}
function tickRainFrame(now) {
  tickRainRaf = 0;
  const g = tickRainGeom;
  if (document.hidden || tickRainMotionQuery.matches || !g) {
    tickRainMorph = null;
    return;
  }
  if (now - tickRainLastPaint < TICK_RAIN_FRAME_MS) {
    tickRainRaf = requestAnimationFrame(tickRainFrame);
    return;
  }
  tickRainLastPaint = now;
  const M = tickRainMorph;
  if (M) {
    const e = easeInOutCubic(Math.min(1, (now - M.start) / M.dur));
    M.targets.forEach((T, li) => {
      const L = g.layers[li];
      for (let i = 0; i < L.tops.length; i++) {
        L.tops[i] = M.fromTops[li][i] + (T.tops[i] - M.fromTops[li][i]) * e;
        L.bots[i] = M.fromBots[li][i] + (T.bots[i] - M.fromBots[li][i]) * e;
      }
    });
    for (let i = 0; i < g.amps.length; i++)
      g.amps[i] = M.fromAmps[i] + (M.toAmps[i] - M.fromAmps[i]) * e;
    if (e >= 1) {
      M.targets.forEach((T, li) => {
        g.layers[li].tops = T.tops.slice();
        g.layers[li].bots = T.bots.slice();
      });
      g.amps = M.toAmps.slice();
      tickRainMorph = null;
    }
  }
  renderTickRainWaves(now / 1000);
  tickRainRaf = requestAnimationFrame(tickRainFrame);
}
const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
// Cumulative band edges for one palette stop across slots; heavier stops
// pile below. peak <= 0 maps everything flat to the panel bottom.
function stackBand(hists, peak, s, m, H) {
  const n = hists.length;
  const tops = new Array(n);
  const bots = new Array(n);
  const p = peak || 1;
  for (let i = 0; i < n; i++) {
    const counts = hists[i];
    let heavier = 0;
    if (counts) for (let t = s + 1; t < m; t++) heavier += counts[t];
    const withThis = heavier + (counts ? counts[s] : 0);
    bots[i] = H - (heavier / p) * H;
    tops[i] = H - (withThis / p) * H;
  }
  return { tops, bots };
}
// Morph stacks to new histograms instead of swapping: bands grow/shrink in
// place over ~700 ms while the ripple keeps running. Layers always cover all
// stops (empty bands are zero-height and invisible), so any old wash is a
// valid morph source, including mid-morph restarts when zooming fast.
function morphTickRainTo(newHists) {
  tickRainHists = newHists;
  const g = tickRainGeom;
  const chart = tickRainChart?.isConnected ? tickRainChart : null;
  const n = allTimestamps.length;
  const m = rainPalette().length;
  if (!g || !chart || g.n !== n || !g.layers.length || tickRainMotionQuery.matches) {
    layoutTickRain();
    return;
  }
  const H = g.H;
  let newPeak = 0;
  const newTotals = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const counts = newHists[i];
    if (!counts) continue;
    let total = 0;
    for (let s = 0; s < m; s++) total += counts[s];
    newTotals[i] = total;
    if (total > newPeak) newPeak = total;
  }
  const p1 = tickRainScalePeak(newPeak, H);
  const ext = (arr) => [arr[0], ...arr, arr[arr.length - 1]];
  const targets = g.layers.map((L) => {
    const { tops, bots } = stackBand(newHists, p1, L.s, m, H);
    return { tops: ext(tops), bots: ext(bots) };
  });
  const newAmps = newTotals.map((total) => (newPeak > 0 ? 1.2 + 2.6 * (1 - total / newPeak) : 0));
  const toAmps = g.xs.map((_, i) => newAmps[Math.min(n - 1, Math.max(0, i - 1))] ?? 0);
  tickRainMorph = {
    fromTops: g.layers.map((L) => L.tops.slice()),
    fromBots: g.layers.map((L) => L.bots.slice()),
    fromAmps: g.amps.slice(),
    targets,
    toAmps,
    start: performance.now(),
    dur: 700,
  };
  startTickRainLoop();
}
// One ripple every ~110 px, 5 s period; each band drifts slightly out of phase.
function renderTickRainWaves(t) {
  const g = tickRainGeom;
  const chart = tickRainChart?.isConnected ? tickRainChart : null;
  if (!g || !chart || !g.xs.length) return;
  const k = (Math.PI * 2) / 110;
  const w = (Math.PI * 2) / 5;
  g.layers.forEach((L, li) => {
    const tp = [];
    const bp = [];
    for (let i = 0; i < g.xs.length; i++) {
      const y = g.amps[i] * Math.sin(g.xs[i] * k + t * w + li * 0.35);
      tp.push([g.xs[i], Math.min(g.H, Math.max(0, L.tops[i] + y))]);
      bp.push([g.xs[i], Math.min(g.H, Math.max(0, L.bots[i] + y))]);
    }
    bp.reverse();
    L.el.setAttribute(
      'd',
      `M${tickRainPt(tp[0][0])},${tickRainPt(tp[0][1])}${tickRainSegs(tp)}L${tickRainPt(bp[0][0])},${tickRainPt(bp[0][1])}${tickRainSegs(bp)}Z`,
    );
  });
}
function layoutTickRain() {
  const chart = tickRainChart?.isConnected ? tickRainChart : ensureTickRainChart();
  if (!chart || !tickRainHists) return;
  tickRainMorph = null;
  const cols = document.getElementById('slider-ticks').children;
  const n = allTimestamps.length;
  if (cols.length !== n || tickRainHists.length !== n) return;
  const panel = document.querySelector('.panel.console');
  if (!panel) return;
  // Geometry from the overlay's own box (padding box = rendered pixels), so
  // the viewBox maps 1:1 with no letterbox gaps at the panel edges.
  const box = chart.getBoundingClientRect();
  const W = box.width;
  const H = box.height;
  if (!(W > 0 && H > 0)) {
    chart.replaceChildren();
    return;
  }
  chart.setAttribute('viewBox', `0 0 ${tickRainPt(W)} ${tickRainPt(H)}`);
  const palette = rainPalette();
  const m = palette.length;
  const totals = new Array(n).fill(0);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const counts = tickRainHists[i];
    if (!counts) continue;
    let total = 0;
    for (let s = 0; s < m; s++) total += counts[s];
    totals[i] = total;
    if (total > peak) peak = total;
  }
  // Slot centers across the panel; curves bleed to both edges.
  const cx = [];
  for (let i = 0; i < n; i++) {
    const colRect = cols[i].getBoundingClientRect();
    cx.push(colRect.left + colRect.width / 2 - box.left);
  }
  const xs = n ? [0, ...cx, W] : [];
  // Ripple runs stronger through low-rain slots.
  const amps = totals.map((total) => (peak > 0 ? 1.2 + 2.6 * (1 - total / peak) : 0));
  // Heaviest band at the bottom. Every stop gets a layer (empty bands are
  // zero-height and invisible) so any wash can morph into any other.
  const scalePeak = tickRainScalePeak(peak, H);
  const layers = [];
  for (let s = m - 1; s >= 0; s--) {
    const { tops, bots } = stackBand(tickRainHists, scalePeak, s, m, H);
    layers.push({
      s,
      color: palette[s].css,
      tops: n ? [tops[0], ...tops, tops[n - 1]] : [],
      bots: n ? [bots[0], ...bots, bots[n - 1]] : [],
    });
  }
  const ampEdge = (i) => amps[Math.min(n - 1, Math.max(0, i - 1))] ?? 0;
  tickRainGeom = {
    n,
    W,
    H,
    xs,
    amps: xs.map((_, i) => ampEdge(i)),
    layers,
  };
  chart.replaceChildren();
  for (const L of layers) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    el.setAttribute('fill', L.color);
    L.el = el;
    chart.appendChild(el);
  }
  if (tickRainMotionQuery.matches) renderTickRainWaves(0.8);
  else {
    renderTickRainWaves(performance.now() / 1000);
    startTickRainLoop();
  }
}
async function paintTickRain(req) {
  const container = document.getElementById('slider-ticks');
  const cols = container.children;
  const n = allTimestamps.length;
  if (!cols.length || cols.length !== n) return;
  const palette = rainPalette();
  const m = palette.length;
  if (!m) return;
  const hists = new Array(n);
  const range = tickRainRange;
  if (!range) {
    if (req !== tickRainReq) return;
    if (document.getElementById('slider-ticks').children.length !== n) return;
    // Outside every range box: morph down to flat.
    morphTickRainTo(new Array(n));
    return;
  }
  let okSlots = 0;
  const src = TICK_RAIN_SRC[range] ?? range;
  for (let i = 0; i < n; i++) {
    if (req !== tickRainReq) return;
    const slotMs = new Date(allTimestamps[i]).getTime();
    const frame = framesMap[src]?.get(slotMs);
    if (!frame || failedImageActive(frame.url)) continue;
    let canvas = null;
    try {
      canvas = await tickRainCanvas(src, frame);
    } catch {
      continue;
    }
    if (req !== tickRainReq) return;
    let data = null;
    try {
      data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    } catch {
      continue;
    }
    okSlots++;
    const rect = tickRainPixelRect(range, canvas.width, canvas.height);
    const counts = new Uint32Array(m);
    let total = 0;
    if (rect) {
      for (let y = rect.y0; y < rect.y1; y++) {
        for (
          let o = (y * canvas.width + rect.x0) * 4;
          o < (y * canvas.width + rect.x1) * 4;
          o += 4
        ) {
          const s = rainStopForColor(data[o], data[o + 1], data[o + 2]);
          if (s >= 0) {
            counts[s]++;
            total++;
          }
        }
      }
    } else {
      for (let o = 0; o < data.length; o += 4) {
        const s = rainStopForColor(data[o], data[o + 1], data[o + 2]);
        if (s >= 0) {
          counts[s]++;
          total++;
        }
      }
    }
    if (total) hists[i] = counts;
    if (i % 3 === 2) await yieldToUI();
  }
  if (req !== tickRainReq) return;
  if (document.getElementById('slider-ticks').children.length !== n) return;
  // Total read failure keeps the old wash; a clean read (even all-clear)
  // morphs to its result.
  if (okSlots === 0) return;
  morphTickRainTo(hists);
}

function updateSlider(newSlots) {
  const slider = document.getElementById('time-slider');
  slider.max = Math.max(0, allTimestamps.length - 1);
  const liveSlot = newestLiveSlot(70);
  const forecastSlot =
    showNowcast && Number.isFinite(liveSlot) && nowcastCanvases.size
      ? Math.max(...nowcastCanvases.keys())
      : null;
  const hasForecast = Boolean(forecastSlot);
  const oldestTime = allTimestamps.length ? formatTime(allTimestamps[0]) : '--:--';
  const liveTime = Number.isFinite(liveSlot)
    ? formatTime(new Date(liveSlot).toISOString())
    : oldestTime;
  setRoll(document.getElementById('time-oldest'), oldestTime);
  setRoll(document.getElementById('time-live'), liveTime);
  const forecastEl = document.getElementById('time-forecast');
  const forecastTime = forecastSlot ? formatTime(new Date(forecastSlot).toISOString()) : '';
  setRoll(forecastEl, forecastTime);
  if (forecastEl) forecastEl.hidden = !forecastTime;
  document.querySelector('.scan-foot').classList.toggle('has-forecast', hasForecast);
  renderTicks(newSlots);
  updateSliderUI(currentIndex);
}

function updateSliderUI(index) {
  const slider = document.getElementById('time-slider');
  const max = Number(slider.max) || 0;
  slider.value = clamp(Number(index) || 0, 0, max);
  const ts = allTimestamps[index];

  const tickCols = document.getElementById('slider-ticks').children;
  for (let i = 0; i < tickCols.length; i++) tickCols[i].classList.toggle('active', i === index);

  setRoll(document.getElementById('scan-time'), ts ? formatTime(ts) : '--:--');
  setRoll(document.getElementById('scan-date'), ts ? formatDate(ts) : '--');
  updateScanForecast();
}

function updateScanForecast() {
  const slider = document.getElementById('time-slider');
  const ts = allTimestamps[Number(slider.value) || 0];
  const forecast = Boolean(ts && new Date(ts).getTime() > Date.now());
  document.getElementById('scan-time').classList.toggle('forecast', forecast);
}

const RADAR_BLANK_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=';
const CLIP_SOURCE = { 480: 240, 240: 70 };
const frameImageCache = new Map();
// Display-only contour GeoJSON derived from the sharp cache; analysis and
// nowcast keep reading the sharp originals so the toggle never changes science.
const smoothDataCache = new Map();
// One canvas per range per slot across the whole visible window (+pad), so replay/scrub
// never evicts a frame it will immediately revisit.
const FRAME_CACHE_MAX = RANGES.length * Math.ceil((PAST_HOURS * 60 * 60 * 1000) / SLOT_MS + 2);
const radarShownKey = new Map();
// A shown key only means something for the style/context that uploaded it: a swap or a
// lost context drops the pixels but keeps this bookkeeping, so each upload is stamped
// with a generation a swap bumps — a stale entry can never short-circuit the re-upload.
let radarEpoch = 0;
function shownKey(range) {
  const entry = radarShownKey.get(range);
  return entry && entry.epoch === radarEpoch ? entry.key : undefined;
}
function markShown(range, key) {
  radarShownKey.set(range, { key, epoch: radarEpoch });
}
// A stuck shown key is invisible from the outside; keep the last few losses so a report
// can say which path fired.
const RADAR_DIAG_KEY = 'sgwr-radar-diag';
const RADAR_DIAG_MAX = 20;
function noteRadarDiag(entry) {
  console.warn('Radar frame lost:', entry);
  try {
    const log = JSON.parse(localStorage.getItem(RADAR_DIAG_KEY) || '[]');
    log.push({ at: new Date().toISOString(), ...entry });
    while (log.length > RADAR_DIAG_MAX) log.shift();
    localStorage.setItem(RADAR_DIAG_KEY, JSON.stringify(log));
  } catch {}
}
const radarPendingKey = new Map();
// When the pending load started: a load frozen mid-flight never settles, so the
// watchdog needs an age to declare it abandoned and try a fresh one.
const radarPendingAt = new Map();
function setRadarPending(range, key) {
  radarPendingKey.set(range, key);
  radarPendingAt.set(range, Date.now());
}
function clearRadarPending(range) {
  radarPendingKey.delete(range);
  radarPendingAt.delete(range);
}
// Ranges whose pending frame has been loading longer than RADAR_STRIPE_DELAY_MS.
// Until then the previous image stays up without the "no radar" hatch, so
// scrubbing over cached frames doesn't flash stripes for a frame or two
// (the stripe GeoJSON goes through a worker and can paint before the swap).
const radarSlowPending = new Set();
const radarSlowTimers = new Map();
const RADAR_STRIPE_DELAY_MS = 250;
// True while showFrame applies all ranges; availability is recomputed once after.
let radarAvailabilityDeferred = false;

function bbCoordinatesOf(bb) {
  return [
    [bb.upperLeft.longitude, bb.upperLeft.latitude],
    [bb.lowerRight.longitude, bb.upperLeft.latitude],
    [bb.lowerRight.longitude, bb.lowerRight.latitude],
    [bb.upperLeft.longitude, bb.lowerRight.latitude],
  ];
}

function boxRing(bb) {
  return [
    [bb.upperLeft.longitude, bb.upperLeft.latitude],
    [bb.lowerRight.longitude, bb.upperLeft.latitude],
    [bb.lowerRight.longitude, bb.lowerRight.latitude],
    [bb.upperLeft.longitude, bb.lowerRight.latitude],
    [bb.upperLeft.longitude, bb.upperLeft.latitude],
  ];
}

function addRadarLayers() {
  if (!map || !styleReady) return;
  radarEpoch++;
  for (const range of RANGES) {
    if (map.getSource(`radar-${range}`)) continue;
    map.addSource(`radar-${range}`, {
      type: 'image',
      url: RADAR_BLANK_PNG,
      coordinates: bbCoordinatesOf(boundaryBoxes[range] || RADAR_BOUNDS[range]),
    });
    map.addLayer({
      id: `radar-${range}`,
      type: 'raster',
      source: `radar-${range}`,
      paint: {
        'raster-opacity': radarOpacity,
        resampling: radarResampling(),
        'raster-fade-duration': 0,
      },
    });
  }
  addSmoothLayers();
  if (allTimestamps.length) showFrame(currentIndex);
}

// Custom shader layers replace the raster layers when smooth is on. Like the wind
// layer they survive a diff-based setStyle but not their stack position: the new
// style's own layers are appended above them and bury the radar for good, so they
// are always removed and re-added (which also rebuilds their GL state).
function addSmoothLayers() {
  if (!map || !styleReady) return;
  for (const range of RANGES) {
    const id = `smooth-${range}`;
    if (map.getLayer(id)) map.removeLayer(id);
    try {
      map.addLayer(makeSmoothLayer(range));
    } catch (e) {
      console.error('Smooth layer failed:', e);
      showError(`Smooth layer failed: ${e.message || e}`);
      return;
    }
    map.setLayoutProperty(id, 'visibility', smoothRadar ? 'visible' : 'none');
  }
}

function setSmoothRangeVisible(range, on) {
  if (!map) return;
  const id = `smooth-${range}`;
  if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
}

// Coastline traced above the radar so rain stays readable against the land it falls on.
// Inland water edges only join at close zooms, where their detail stops being noise.
function addLandOutline() {
  if (!map || !styleReady) return;
  if (!map.getSource('openmaptiles')) return;
  const specs = [
    { id: LAND_OUTLINE_LAYER_ID, filter: ['==', ['get', 'class'], 'ocean'] },
    {
      id: LAND_OUTLINE_INLAND_LAYER_ID,
      minzoom: 12,
      filter: ['in', ['get', 'class'], ['literal', ['lake', 'pond', 'river', 'canal']]],
    },
  ];
  for (const { id, filter, minzoom } of specs) {
    if (map.getLayer(id)) map.removeLayer(id);
    map.addLayer({
      id,
      type: 'line',
      source: 'openmaptiles',
      'source-layer': 'water',
      ...(minzoom ? { minzoom } : {}),
      filter,
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': landOutlineColor(),
        'line-width': ['interpolate', ['linear'], ['zoom'], 5, 0.8, 12, 1.6],
      },
    });
  }
}

// WAQI scale — chips interpolate a **continuous** gradient across the EPA stops
// like aqicn.org's map markers (their cards/marker pins blend through red into
// plum; the maroon→black tail is only their calendar heatmap). No band snapping.
const AQI_STOPS = [
  [0, '#009966'],
  [50, '#ffde33'],
  [100, '#ff9933'],
  [150, '#cc0033'],
  [200, '#660099'],
  [300, '#7e0023'],
];

function hexToRgb(hex) {
  const n = hex.replace('#', '');
  return [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16));
}

function aqiStyle(aqi) {
  const n = Number(aqi);
  const stops = AQI_STOPS;
  let fill;
  if (n <= stops[0][0]) {
    fill = stops[0][1];
  } else if (n >= stops[stops.length - 1][0]) {
    fill = stops[stops.length - 1][1];
  } else {
    let i = 1;
    while (stops[i][0] < n) i += 1;
    const [lo, loHex] = stops[i - 1];
    const [hi, hiHex] = stops[i];
    const a = hexToRgb(loHex);
    const b = hexToRgb(hiHex);
    const t = (n - lo) / (hi - lo);
    fill = `#${a
      .map((c, j) =>
        Math.round(c + (b[j] - c) * t)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')}`;
  }
  // White text over dark fills, black over light ones (luminance).
  const rgb = hexToRgb(fill);
  const lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
  return { fill, text: lum > 0.55 ? '#000000' : '#ffffff' };
}

// Shared stack for AQI + temp chips: good AQI < cool temp < moderate AQI < warm temp < unhealthy+.
function aqiZIndex(aqi) {
  const n = Number(aqi) || 0;
  if (n < 50) return 10 + clamp(n / 50, 0, 1) * 9;
  if (n <= 100) return 50 + clamp((n - 50) / 50, 0, 1) * 9;
  return 90 + clamp((n - 100) / 200, 0, 1) * 30;
}

function tempZIndex(tC) {
  const n = Number(tC) || 0;
  if (n < 29) return 30 + clamp((n - 22) / 8, 0, 1) * 9;
  return 70 + clamp((n - 29) / 5, 0, 1) * 9;
}

function inRadar480(lng, lat) {
  const bb = RADAR_BOUNDS[480];
  return (
    lng >= bb.upperLeft.longitude &&
    lng <= bb.lowerRight.longitude &&
    lat <= bb.upperLeft.latitude &&
    lat >= bb.lowerRight.latitude
  );
}

function mixHex(base, tint, tintAmt) {
  const parse = (h) => {
    const n = h.replace('#', '');
    return [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16));
  };
  const a = parse(base);
  const b = parse(tint);
  const out = a.map((c, i) => Math.round(c + (b[i] - c) * tintAmt));
  return `#${out.map((c) => c.toString(16).padStart(2, '0')).join('')}`;
}

// Near-black/white for max legibility; a little band hue keeps it tied to AQI.
function ageTextStyle(fill) {
  const darkMap = resolvedTheme() === 'dark';
  return {
    text: darkMap ? mixHex('#0c0c0c', fill, 0.32) : mixHex('#ffffff', fill, 0.32),
    halo: darkMap ? 'rgba(255,255,255,0.98)' : 'rgba(0,0,0,0.98)',
  };
}

// DOM chips (not canvas sprites): crisp type, easy styling, fine at ~300 stations.
const aqiMarkers = [];
const aqiAgeEls = [];
const AQI_AGE_ZOOM = 11;
const TEMP_FEELS_ZOOM = 10;
let aqiAgeTimer = null;

function clearAqiMarkers() {
  for (const m of aqiMarkers) m.remove();
  aqiMarkers.length = 0;
  aqiAgeEls.length = 0;
}

function formatAqiAge(timeIso) {
  const t = Date.parse(timeIso);
  if (!Number.isFinite(t)) return '';
  const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function updateAqiAges() {
  for (const { el, time } of aqiAgeEls) el.textContent = formatAqiAge(time);
}

function updateAqiAgeVisibility() {
  if (!map) return;
  map.getContainer().classList.toggle('aqi-ages-on', showAqi && map.getZoom() >= AQI_AGE_ZOOM);
}

function updateTempFeelsVisibility() {
  if (!map) return;
  map
    .getContainer()
    .classList.toggle('temp-feels-on', showTemp && map.getZoom() >= TEMP_FEELS_ZOOM);
}

function updateTempLegend(on) {
  const el = document.getElementById('temp-legend');
  if (el) el.hidden = !on;
}

function aqiChipEl(aqi, name, time) {
  const { fill, text: textColor } = aqiStyle(aqi);
  const wrap = document.createElement('div');
  wrap.className = 'aqi-marker';
  wrap.title = name ? `${name} · AQI ${aqi}` : `AQI ${aqi}`;
  // Unhealthy chips stack above healthier ones; hover temporarily wins (CSS).
  wrap.style.setProperty('--aqi-z', String(Math.round(aqiZIndex(aqi))));
  const chip = document.createElement('div');
  chip.className = 'aqi-chip';
  chip.textContent = String(aqi);
  // Slight transparency on the plate only — text stays fully opaque.
  chip.style.backgroundColor = `color-mix(in srgb, ${fill} 88%, transparent)`;
  chip.style.color = textColor;
  wrap.appendChild(chip);
  if (time) {
    const age = document.createElement('div');
    age.className = 'aqi-age';
    age.textContent = formatAqiAge(time);
    const { text: ageColor, halo } = ageTextStyle(fill);
    age.style.color = ageColor;
    age.style.setProperty('--aqi-age-halo', halo);
    wrap.appendChild(age);
    aqiAgeEls.push({ el: age, time });
  }
  return wrap;
}

// Chips span the whole ASMC hotspot extent (Sumatra/Kalimantan) — a superset of
// the 480 km radar square — so AQI shows near the fire hotspots.
function addAqiLayers() {
  renderAqi();
  updateAqiAgeVisibility();
}

function refreshAttribution() {
  if (!attributionControl) return;
  // Fires ride along with the AQI layer, so their credit does too.
  attributionControl.options.customAttribution = [
    BASE_ATTRIBUTION,
    showAqi && AQI_ATTRIBUTION,
    showAqi && HOTSPOT_ATTRIBUTION,
    showWind && WIND_ATTRIBUTION,
    showClouds &&
      'JMA Himawari-9 via NOAA Open Data, <a href="https://exptech.dev" target="_blank" rel="noopener">ExpTech Studio</a>',
  ]
    .filter(Boolean)
    .join(' · ');
  attributionControl._updateAttributions();
}

function updateAqiLegend(on) {
  const el = document.getElementById('aqi-legend');
  if (el) el.hidden = !on;
}

function setAqiOverlay(on) {
  if (on) {
    revealLegendsOnLayer();
    refreshAqi();
    refreshHotspots();
  } else {
    renderAqi();
    renderHotspots();
  }
  updateAqiAgeVisibility();
  refreshAttribution();
  updateAqiLegend(on);
}

function renderAqi() {
  clearAqiMarkers();
  clearInterval(aqiAgeTimer);
  aqiAgeTimer = null;
  if (!map || !showAqi) return;
  for (const s of aqiStations) {
    const el = aqiChipEl(s.aqi, s.name, s.time);
    aqiMarkers.push(
      new maplibregl.Marker({ element: el, anchor: 'center' }).setLngLat([s.lng, s.lat]).addTo(map),
    );
  }
  if (aqiAgeEls.length) aqiAgeTimer = setInterval(updateAqiAges, 60 * 1000);
}

// NEA PSI (24-hr) and 1-hr PM2.5 bands. Discrete, not blended: the descriptors
// are defined per band, so the chips snap to the band colour instead of ramping.
// Palette from haze.gov.sg: the 24-hr PSI legend merges Good + Moderate into
// one green band, and the 1-hr PM2.5 advisory's third band is a softer orange.
const PSI_BANDS = [
  { max: 100, label: 'Good to moderate', fill: '#479b02' },
  { max: 200, label: 'Unhealthy', fill: '#ffce03' },
  { max: 300, label: 'Very unhealthy', fill: '#ffa800' },
  { max: Infinity, label: 'Hazardous', fill: '#d60000' },
];
const PM25_BANDS = [
  { max: 55, label: 'Normal', fill: '#479b02' },
  { max: 150, label: 'Elevated', fill: '#ffce03' },
  { max: 250, label: 'High', fill: '#e87d32' },
  { max: Infinity, label: 'Very High', fill: '#d60000' },
];
const AIR_TIME_ZOOM = 11;

const airMarkers = [];

function clearAirMarkers() {
  for (const m of airMarkers) m.remove();
  airMarkers.length = 0;
}

function airBandStyle(value, bands) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const band = bands.find((b) => n <= b.max) || bands[bands.length - 1];
  const rgb = hexToRgb(band.fill);
  const lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
  return { ...band, text: lum > 0.55 ? '#000000' : '#ffffff' };
}

function airRowEl(label, value, band) {
  const row = document.createElement('div');
  row.className = 'air-row';
  if (band) {
    row.style.backgroundColor = `color-mix(in srgb, ${band.fill} 88%, transparent)`;
    row.style.color = band.text;
  } else {
    row.classList.add('air-row-empty');
  }
  const name = document.createElement('span');
  name.className = 'air-row-label';
  name.textContent = label;
  const num = document.createElement('span');
  num.className = 'air-row-value';
  const n = value == null ? NaN : Number(value);
  num.textContent = Number.isFinite(n) ? String(Math.round(n)) : '–';
  row.append(name, num);
  return row;
}

function airRegionName(name) {
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : '';
}

function airChipEl(region) {
  const psiBand = airBandStyle(region.psi, PSI_BANDS);
  const pmBand = airBandStyle(region.pm25, PM25_BANDS);
  const wrap = document.createElement('div');
  wrap.className = 'air-marker';
  const parts = [
    `${airRegionName(region.name)} · PSI ${Math.round(region.psi)} (${psiBand.label})`,
  ];
  parts.push(
    pmBand
      ? `PM2.5 1-hr ${Math.round(region.pm25)} µg/m³ (${pmBand.label})`
      : 'PM2.5 1-hr unavailable',
  );
  if (region.pm25_24h != null) parts.push(`24-hr PM2.5 ${Math.round(region.pm25_24h)} µg/m³`);
  wrap.title = parts.join(' · ');
  wrap.setAttribute('role', 'img');
  wrap.setAttribute('aria-label', parts.join(', '));
  const psiTime = readingTimeLabel(airTimes.psi);
  const pmTime = readingTimeLabel(airTimes.pm25);
  const chip = document.createElement('div');
  chip.className = 'air-chip';
  chip.append(airRowEl('PSI', region.psi, psiBand), airRowEl('PM2.5', region.pm25, pmBand));
  if (psiTime) wrap.appendChild(airTimeEl('air-time-psi', psiTime, psiBand.fill));
  wrap.appendChild(chip);
  if (pmTime) wrap.appendChild(airTimeEl('air-time-pm', pmTime, pmBand?.fill || '#6b7a80'));
  return wrap;
}

function airTimeEl(cls, text, fill) {
  const el = document.createElement('div');
  el.className = `air-time ${cls}`;
  el.textContent = text;
  const { text: color, halo } = ageTextStyle(fill);
  el.style.color = color;
  el.style.setProperty('--air-time-halo', halo);
  return el;
}

function updateAirTimeVisibility() {
  if (!map) return;
  map.getContainer().classList.toggle('air-times-on', showPsi && map.getZoom() >= AIR_TIME_ZOOM);
}

function readingTimeLabel(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const parts = timeFormatter.formatToParts(new Date(t));
  const hour = parts.find((p) => p.type === 'hour')?.value;
  const minute = parts.find((p) => p.type === 'minute')?.value;
  const dayPeriod = parts.find((p) => p.type === 'dayPeriod')?.value.toLowerCase() || '';
  if (!hour) return '';
  return minute === '00' ? `${hour}${dayPeriod}` : `${hour}.${minute}${dayPeriod}`;
}

function updateAirLegend(on) {
  const el = document.getElementById('psi-legend');
  if (el) el.hidden = !on;
}

function setAirOverlay(on) {
  if (on) {
    revealLegendsOnLayer();
    refreshAirQuality();
  } else renderAirQuality();
  updateAirTimeVisibility();
  updateAirLegend(on);
}

function renderAirQuality() {
  clearAirMarkers();
  if (!map || !showPsi) return;
  for (const region of airRegions) {
    airMarkers.push(
      new maplibregl.Marker({ element: airChipEl(region), anchor: 'center' })
        .setLngLat([region.lng, region.lat])
        .addTo(map),
    );
  }
}

// OKLCH cool → warm red; L/C/H free-run on the short hue arc (220→25 via purple).
// Clamped outside 25–32.
function tempStyle(tC) {
  const t = clamp((Number(tC) - 25) / 7, 0, 1);
  const L = 0.58 - 0.04 * t;
  const c = 0.16 + 0.1 * t;
  const h = 220 + 165 * t;
  return {
    outline: `oklch(${L.toFixed(3)} ${c.toFixed(3)} ${h.toFixed(1)})`,
  };
}

// 30.0 → "30", 30.1 → "30.1"
function fmtDeg(v) {
  const x = Math.round(v * 10) / 10;
  return x === 0 ? '0' : String(x);
}

function feelsDeltaLabel(delta) {
  const x = Math.round(delta * 10) / 10;
  if (x === 0) return '+0';
  return (x > 0 ? '+' : '-') + fmtDeg(Math.abs(x));
}

// Integer bold; decimal + degree stay regular so the reading feels lighter.
function degHTML(text) {
  const i = text.indexOf('.');
  const intPart = i === -1 ? text : text.slice(0, i);
  const fracPart = i === -1 ? '' : text.slice(i);
  return (
    `<span class="deg-int">${intPart}</span>` +
    (fracPart ? `<span class="deg-soft">${fracPart}</span>` : '') +
    `<span class="deg-soft">°</span>`
  );
}

const tempMarkers = [];

function clearTempMarkers() {
  for (const m of tempMarkers) m.remove();
  tempMarkers.length = 0;
}

function tempChipEl(station) {
  const shown = fmtDeg(station.tC);
  const { outline } = tempStyle(station.tC);
  const wrap = document.createElement('div');
  wrap.className = 'temp-marker';
  if (station.wbgtOnly) {
    wrap.title = station.name
      ? `${station.name} · WBGT ${fmtDeg(station.wbgt)}°C${station.heatStress ? ` (${station.heatStress})` : ''}`
      : `WBGT ${fmtDeg(station.wbgt)}°C`;
  } else {
    let title = station.name
      ? `${station.name} · ${fmtDeg(station.tC)}°C · feels like ${fmtDeg(station.feels)}°C`
      : `feels like ${fmtDeg(station.feels)}°C`;
    if (station.wbgt != null) {
      title += ` · WBGT ${fmtDeg(station.wbgt)}°C${station.heatStress ? ` (${station.heatStress})` : ''}`;
    }
    wrap.title = title;
  }
  if (station.heatStress && station.heatStress.toLowerCase() !== 'low')
    wrap.classList.add('temp-stress');
  wrap.style.setProperty('--temp-z', String(Math.round(tempZIndex(station.tC))));
  const chip = document.createElement('div');
  chip.className = 'temp-chip';
  chip.style.setProperty('--temp-outline', outline);
  const main = document.createElement('div');
  main.className = 'temp-main';
  main.innerHTML = degHTML(shown);
  chip.appendChild(main);
  // Two-line = air temp + feels delta. One-line = WBGT reading (already a feel index).
  if (!station.wbgtOnly) {
    const feels = document.createElement('div');
    feels.className = 'temp-feels';
    feels.innerHTML = degHTML(feelsDeltaLabel(station.feels - station.tC));
    feels.style.setProperty(
      '--temp-outline',
      tempStyle(Number.isFinite(station.feels) ? station.feels : station.tC).outline,
    );
    chip.appendChild(feels);
  }
  wrap.appendChild(chip);
  return wrap;
}

function setTempOverlay(on) {
  if (on) {
    revealLegendsOnLayer();
    refreshTemp();
  } else renderTemp();
  updateTempFeelsVisibility();
  updateTempLegend(on);
}

function renderTemp() {
  clearTempMarkers();
  if (!map || !showTemp) return;
  for (const s of tempStations) {
    if (!inRadar480(s.lng, s.lat)) continue;
    tempMarkers.push(
      new maplibregl.Marker({ element: tempChipEl(s), anchor: 'center' })
        .setLngLat([s.lng, s.lat])
        .addTo(map),
    );
  }
}

// 2-hour + 24-hour forecast (data.gov.sg, one toggle): one icon per 2-hr area
// plus one horizontal all-periods strip per 24-hr region. Display-only.
const forecastIconByFile = {};
for (const [path, url] of Object.entries(forecastIconFiles)) {
  forecastIconByFile[path.split('/').pop()] = url;
}
function forecastIconUrl(rel) {
  return forecastIconByFile[(rel || '').split('/').pop()] || forecastIconByFile['cloudy.png'];
}
function forecastIconForText(text) {
  return forecastIconUrl(FORECAST_MAP.twoHrText[text] || FORECAST_MAP.fallback);
}
function forecastIconForCode(code) {
  return forecastIconUrl(FORECAST_MAP.codes[code] || FORECAST_MAP.fallback);
}
// 24-hr regions are coarse; anchors are MSS's own icon positions on their
// 24-hr page map (detected on rain-lighting_map_988.jpg, georeferenced via
// the town-boundary overlay) — not planning-area centers.
const FORECAST_REGION_ANCHORS = {
  north: [103.816, 1.44],
  south: [103.816, 1.282],
  east: [103.965, 1.353],
  west: [103.678, 1.352],
  central: [103.816, 1.352],
};
const FORECAST_CACHE_MS = 30 * 60 * 1000;
let twoHrData = null;
let twentyFourHrData = null;
let forecastLoading = null;
let forecastControlButton = null;
const forecastMarkers = [];

function shortHour(iso) {
  const parts = timeFormatter.formatToParts(new Date(iso));
  const hour = parts.find((p) => p.type === 'hour').value;
  const dp = parts.find((p) => p.type === 'dayPeriod');
  return `${hour}${dp ? dp.value[0].toLowerCase() : ''}`;
}

// Midday reads cleaner without the p: 6a-12, 12-6p, 6p-6a.
function shortRangeLabel(startIso, endIso) {
  const trim = (iso) => shortHour(iso).replace('12p', '12');
  return `${trim(startIso)}-${trim(endIso)}`;
}

function updateForecastButton() {
  if (!forecastControlButton) return;
  const bits = [];
  const valid2 = twoHrData?.items?.[0]?.valid_period?.text;
  if (valid2) bits.push(`2-hr valid ${valid2}`);
  const valid24 = twentyFourHrData?.records?.[0]?.general?.validPeriod?.text;
  if (valid24) bits.push(`24-hr valid ${valid24}`);
  const label = 'Show 2-hour + 24-hour forecast';
  forecastControlButton.dataset.tip = 'Forecast (2h, 24h)';
  forecastControlButton.setAttribute(
    'aria-label',
    bits.length ? `${label}, ${bits.join(', ')}` : label,
  );
  forecastControlButton.setAttribute('aria-pressed', String(showForecast));
  forecastControlButton.classList.toggle('toggle-active', showForecast);
}

function clearForecastMarkers() {
  for (const m of forecastMarkers) m.remove();
  forecastMarkers.length = 0;
}

function forecastAreaEl(name, text, validSuffix) {
  const wrap = document.createElement('div');
  wrap.className = 'forecast-area';
  wrap.title = text ? `${name}: ${text}${validSuffix}` : name;
  const img = document.createElement('img');
  img.src = forecastIconForText(text);
  img.alt = text || name;
  img.draggable = false;
  wrap.appendChild(img);
  return wrap;
}

function forecastStripEl(regionName, periods, regionKey) {
  const wrap = document.createElement('div');
  wrap.className = 'forecast-strip';
  wrap.title = `${regionName} 24-hour outlook`;
  const plate = document.createElement('div');
  plate.className = 'forecast-plate';
  const cells = document.createElement('div');
  cells.className = 'forecast-cells';
  const connector = () => {
    const conn = document.createElement('i');
    conn.className = 'forecast-connector';
    conn.setAttribute('aria-hidden', 'true');
    return conn;
  };
  const addCell = (iconUrl, label, title) => {
    const cell = document.createElement('div');
    cell.className = 'forecast-cell';
    cell.title = title;
    const img = document.createElement('img');
    img.src = iconUrl;
    img.alt = title;
    img.draggable = false;
    const row = document.createElement('div');
    row.className = 'forecast-label-row';
    const lab = document.createElement('span');
    lab.textContent = label;
    row.appendChild(lab);
    row.appendChild(connector());
    cell.appendChild(img);
    cell.appendChild(row);
    cells.appendChild(cell);
  };
  const present = [];
  for (const p of periods) {
    const r = p.regions?.[regionKey];
    if (r) present.push({ p, r });
  }
  // Connected slots share a boundary (6a-12, 12-6p), so only the last cell
  // repeats it: earlier cells show just their start.
  present.forEach(({ p, r }, i) => {
    const label =
      i < present.length - 1
        ? shortHour(p.timePeriod.start).replace('12p', '12')
        : shortRangeLabel(p.timePeriod.start, p.timePeriod.end);
    addCell(forecastIconForCode(r.code), label, `${regionName} ${p.timePeriod.text}: ${r.text}`);
  });
  plate.appendChild(cells);
  wrap.appendChild(plate);
  return wrap;
}

async function loadForecastData(fetchFn) {
  const twoHrUrl = apiURL('/two-hr-forecast');
  const twentyFourHrUrl = apiURL('/twenty-four-hr-forecast');
  const [twoHrJson, twentyFourHrJson] = await Promise.all([
    fetchFn(twoHrUrl),
    fetchFn(twentyFourHrUrl),
  ]);
  assertApiOk(twoHrJson, twoHrUrl);
  assertApiOk(twentyFourHrJson, twentyFourHrUrl);
  return { twoHr: twoHrJson.data, twentyFourHr: twentyFourHrJson.data };
}

async function refreshForecast({ force = false } = {}) {
  if (!showForecast) return null;
  if (forecastLoading) return forecastLoading;
  forecastLoading = loadForecastData((url) =>
    apiFetch(url, { maxAgeMs: force ? 0 : FORECAST_CACHE_MS }),
  )
    .then(({ twoHr, twentyFourHr }) => {
      twoHrData = twoHr;
      twentyFourHrData = twentyFourHr;
      renderForecast();
    })
    .catch((e) => {
      console.error('Forecast fetch error:', e);
      if (showForecast) showToast('Forecast data unavailable');
    })
    .finally(() => {
      forecastLoading = null;
    });
  return forecastLoading;
}

function setForecastOverlay(on) {
  if (on) {
    revealLegendsOnLayer();
    refreshForecast();
    startForecastPoll();
  } else {
    stopForecastPoll();
    renderForecast();
  }
}

// 2-hr issues land on the hour (:30 timestamps) and the 24-hr 3x daily; a
// 30-min cadence catches each new issue within ~30 min without hammering the
// feed. Paused while the tab is hidden (same as radar polling).
const FORECAST_POLL_MS = 30 * 60 * 1000;
let forecastPollTimer = null;
function startForecastPoll() {
  stopForecastPoll();
  forecastPollTimer = setInterval(() => {
    if (document.hidden) return;
    refreshForecast({ force: true });
  }, FORECAST_POLL_MS);
}
function stopForecastPoll() {
  if (forecastPollTimer) clearInterval(forecastPollTimer);
  forecastPollTimer = null;
}

// Canonical MSS condition order (fair → clouds → rain → storms → haze/wind);
// unknown labels sort last, alphabetically.
const FORECAST_COND_ORDER = [
  'Fair (Day)',
  'Fair (Night)',
  'Fair & Warm',
  'Partly Cloudy (Day)',
  'Partly Cloudy (Night)',
  'Cloudy',
  'Mist',
  'Slightly Hazy',
  'Hazy',
  'Light Showers',
  'Passing Showers',
  'Showers',
  'Light Rain',
  'Moderate Rain',
  'Heavy Showers',
  'Heavy Rain',
  'Thundery Showers',
  'Heavy Thundery Showers',
  'Heavy Thundery Showers with Gusty Winds',
  'Windy',
];
function forecastCondRank(label) {
  const i = FORECAST_COND_ORDER.indexOf(label);
  return i === -1 ? FORECAST_COND_ORDER.length : i;
}

// Legend mirrors the AQI/temp pattern but is dynamic: it lists only the
// distinct conditions currently rendered (2-hr areas + 24-hr strips), deduped.
function updateForecastLegend() {
  const el = document.getElementById('forecast-legend');
  if (!el) return;
  const conds = new Map(); // label -> iconUrl
  if (showForecast) {
    for (const fc of twoHrData?.items?.[0]?.forecasts || []) {
      if (fc.forecast) conds.set(fc.forecast, forecastIconForText(fc.forecast));
    }
    for (const p of twentyFourHrData?.records?.[0]?.periods || []) {
      for (const r of Object.values(p.regions || {})) {
        if (r?.text) conds.set(r.text, forecastIconForCode(r.code));
      }
    }
  }
  el.replaceChildren();
  if (!conds.size) {
    el.hidden = true;
    return;
  }
  const title = document.createElement('div');
  title.className = 'aqi-title';
  title.textContent = 'Forecast';
  el.appendChild(title);
  const vp = twoHrData?.items?.[0]?.valid_period;
  if (vp?.start && vp?.end) {
    const when = document.createElement('div');
    when.className = 'forecast-when';
    when.textContent = `2h: ${formatTime(vp.start)} to ${formatTime(vp.end)}`;
    el.appendChild(when);
  }
  const grid = document.createElement('div');
  grid.className = 'forecast-grid';
  const labels = [...conds.keys()].sort(
    (a, b) => forecastCondRank(a) - forecastCondRank(b) || a.localeCompare(b),
  );
  for (const label of labels) {
    const row = document.createElement('div');
    row.className = 'forecast-row';
    const img = document.createElement('img');
    img.src = conds.get(label);
    img.alt = '';
    img.draggable = false;
    const span = document.createElement('span');
    span.textContent = label;
    row.appendChild(img);
    row.appendChild(span);
    grid.appendChild(row);
  }
  el.appendChild(grid);
  el.hidden = false;
}

function renderForecast() {
  clearForecastMarkers();
  updateForecastButton();
  updateForecastLegend();
  if (!map || !showForecast) return;
  const item = twoHrData?.items?.[0];
  if (item) {
    const byArea = new Map((item.forecasts || []).map((fc) => [fc.area, fc.forecast]));
    const valid = item.valid_period?.text ? ` · valid ${item.valid_period.text}` : '';
    for (const area of twoHrData.area_metadata || []) {
      const loc = area.label_location;
      if (!loc) continue;
      const text = byArea.get(area.name) || '';
      forecastMarkers.push(
        new maplibregl.Marker({ element: forecastAreaEl(area.name, text, valid), anchor: 'center' })
          .setLngLat([loc.longitude, loc.latitude])
          .addTo(map),
      );
    }
  }
  const rec = twentyFourHrData?.records?.[0];
  if (rec) {
    const periods = rec.periods || [];
    for (const [key, anchor] of Object.entries(FORECAST_REGION_ANCHORS)) {
      forecastMarkers.push(
        new maplibregl.Marker({
          element: forecastStripEl(key[0].toUpperCase() + key.slice(1), periods, key),
          anchor: 'center',
        })
          .setLngLat(anchor)
          .addTo(map),
      );
    }
  }
}

// LTA traffic cameras (data.gov.sg, proxied + normalized by the Worker): dot
// markers everywhere once toggled on; clicking one opens a bottom sheet with
// the live snapshot, auto-refreshed while open.
const camMarkers = [];
let camData = [];
let camLoading = null;
let openCamId = null;
let camSheetTimer = null;
const CAM_SHEET_REFRESH_MS = 60 * 1000;
// Thumbnails are always shown and scale with zoom: 48px at the default SG fit
// (zoom 10), doubling by zoom 12, capped at 640px. The scale is a CSS var on the
// map container so one write on 'zoom' resizes every marker.
const CAM_THUMB_BASE_PX = 48;
const CAM_THUMB_MAX_PX = 640;
// Frame age ("3m ago") sits under each thumbnail when zoomed in past this.
const CAM_AGE_ZOOM = 12;
const INCIDENT_TYPE_ZOOM = 12;
let camAgeEls = [];
let camAgeTimer = null;

function updateCamThumbScale() {
  if (!map) return;
  const viewportLimitPx = Math.max(CAM_THUMB_BASE_PX, window.innerWidth * 0.9);
  const maxScale = Math.min(
    CAM_THUMB_MAX_PX / CAM_THUMB_BASE_PX,
    viewportLimitPx / CAM_THUMB_BASE_PX,
  );
  const scale = Math.min(maxScale, Math.max(1, 2 ** ((map.getZoom() - 10) / 2)));
  map.getContainer().style.setProperty('--cam-thumb-base', `${CAM_THUMB_BASE_PX}px`);
  map.getContainer().style.setProperty('--cam-zoom-scale', scale.toFixed(3));
}

function updateCamAgeVisibility() {
  if (!map) return;
  const zoom = map.getZoom();
  const container = map.getContainer();
  container.classList.toggle('cam-ages-on', showTraffic && zoom >= CAM_AGE_ZOOM);
  container.classList.toggle('incident-types-on', showTraffic && zoom >= INCIDENT_TYPE_ZOOM);
}

async function loadCameras(fetchFn) {
  const json = await fetchFn(apiURL('/traffic-images'));
  assertApiOk(json, apiURL('/traffic-images'));
  return json.data.cameras || [];
}

function refreshCameras() {
  if (!showTraffic) return null;
  if (camLoading) return camLoading;
  camLoading = loadCameras((url) => apiFetch(url, { maxAgeMs: API_CACHE_TTL }))
    .then((cams) => {
      camData = cams;
      renderCameras();
      updateOpenCamSheet();
    })
    .catch((e) => {
      console.error('Camera fetch error:', e);
    })
    .finally(() => {
      camLoading = null;
    });
  return camLoading;
}

function clearCamMarkers() {
  for (const m of camMarkers) m.remove();
  camMarkers.length = 0;
}

function camDotEl(cam) {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'cam-marker';
  el.setAttribute('aria-label', `Open traffic camera ${cam.id ?? ''}`.trim());
  // Inner wrapper carries the spread offset so MapLibre's own transform on the
  // button (its marker positioning) is never touched.
  const offset = document.createElement('span');
  offset.className = 'cam-offset';
  // loading=lazy keeps offscreen/idle thumbnails off the network.
  const thumb = document.createElement('img');
  thumb.className = 'cam-thumb';
  thumb.loading = 'lazy';
  thumb.alt = '';
  offset.appendChild(thumb);
  if (cam.time) {
    const age = document.createElement('div');
    age.className = 'cam-age';
    age.textContent = formatAqiAge(cam.time);
    offset.appendChild(age);
    camAgeEls.push({ el: age, time: cam.time });
  }
  el.appendChild(offset);
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    openCamId = cam.id;
    openCameraSheet(cam);
  });
  el._thumb = thumb;
  el._ageEl = offset.querySelector('.cam-age');
  return el;
}

// Diff-based render: existing markers are reused (thumbnail src only swapped
// after the new frame has decoded) so feed refreshes never blank the map.
function renderCameras() {
  clearInterval(camAgeTimer);
  camAgeTimer = null;
  camAgeEls = [];
  if (!map || !showTraffic) {
    clearCamMarkers();
    return;
  }
  const byId = new Map(camMarkers.map((m) => [String(m._cam?.id), m]));
  const kept = [];
  for (const cam of camData) {
    if (!inRadar480(cam.lng, cam.lat)) continue;
    let marker = byId.get(String(cam.id));
    if (marker) {
      byId.delete(String(cam.id));
      const el = marker.getElement();
      if (el._camImage !== cam.image) {
        // Predecode off-DOM, then swap — no disappear/reappear flash.
        const fresh = new Image();
        fresh.onload = () => {
          el._thumb.src = cam.image;
          el._camImage = cam.image;
        };
        fresh.src = cam.image;
      }
      if (el._ageEl) {
        el._ageEl.textContent = formatAqiAge(cam.time);
        camAgeEls.push({ el: el._ageEl, time: cam.time });
      }
      marker.setLngLat([cam.lng, cam.lat]);
      marker._cam = cam;
    } else {
      const el = camDotEl(cam);
      el._camImage = cam.image;
      el._thumb.src = cam.image;
      marker = new maplibregl.Marker({ element: el, anchor: 'center' })
        .setLngLat([cam.lng, cam.lat])
        .addTo(map);
      marker._cam = cam;
    }
    kept.push(marker);
  }
  for (const stale of byId.values()) stale.remove();
  camMarkers.length = 0;
  camMarkers.push(...kept);
  updateCamThumbScale();
  updateCamAgeVisibility();
  if (camAgeEls.length) {
    camAgeTimer = setInterval(
      () => camAgeEls.forEach(({ el, time }) => (el.textContent = formatAqiAge(time))),
      60 * 1000,
    );
  }
  layoutCamMarkers();
}

// Overlapping thumbnails must never touch: every 'move', colliding pairs are
// pushed apart along their least-overlapped axis by exactly the overlap amount,
// relaxed until settled. Because the displacement is continuous in the input
// geometry, markers glide smoothly as zoom converges their true positions —
// no discrete slots to hop between. Side-by-side emerges naturally: same-row
// markers overlap more on Y, so they separate on X.
const CAM_SPREAD_GAP = 4;

function layoutCamMarkers() {
  if (!map || !showTraffic || !camMarkers.length) return;
  const zoom = map.getZoom();
  const scale = Math.min(CAM_THUMB_MAX_PX / CAM_THUMB_BASE_PX, Math.max(1, 2 ** ((zoom - 10) / 2)));
  const w = CAM_THUMB_BASE_PX * scale;
  const h = (w * 9) / 16;
  const els = camMarkers.map((m) => m.getElement().querySelector('.cam-offset'));
  const pts = camMarkers.map((m, i) => {
    const p = map.project(m.getLngLat());
    return { el: els[i], x: p.x, y: p.y, dx: 0, dy: 0 };
  });
  for (let iter = 0; iter < 60; iter++) {
    let moved = 0;
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        const a = pts[i];
        const b = pts[j];
        const dx = b.x + b.dx - (a.x + a.dx);
        const dy = b.y + b.dy - (a.y + a.dy);
        const overlapX = w + CAM_SPREAD_GAP - Math.abs(dx);
        const overlapY = h + CAM_SPREAD_GAP - Math.abs(dy);
        if (overlapX <= 0 || overlapY <= 0) continue;
        if (overlapX <= overlapY) {
          const push = (overlapX / 2) * Math.sign(dx || 1);
          a.dx -= push;
          b.dx += push;
        } else {
          const push = (overlapY / 2) * Math.sign(dy || 1);
          a.dy -= push;
          b.dy += push;
        }
        moved += overlapX + overlapY;
      }
    }
    if (!moved) break;
  }
  for (const b of pts) {
    const el = b.el;
    const now = performance.now();
    const delta = Math.hypot(b.dx - (el._tx ?? 0), b.dy - (el._ty ?? 0));
    if (delta > 14) {
      // Discrete snap (slot reassignment / big geometry change): animate it,
      // then go quiet briefly so per-frame updates don't restart the easing.
      el.style.transition = 'transform 0.25s cubic-bezier(0.32, 0.72, 0, 1)';
      el.style.transform = `translate(${b.dx.toFixed(1)}px, ${b.dy.toFixed(1)}px)`;
      el._tx = b.dx;
      el._ty = b.dy;
      el._snapUntil = now + 280;
    } else if (now >= (el._snapUntil ?? 0)) {
      // Continuous tracking: apply instantly (a transition here would chase
      // a target that moves every frame and read as wobble).
      el.style.transition = 'none';
      el.style.transform = `translate(${b.dx.toFixed(1)}px, ${b.dy.toFixed(1)}px)`;
      el._tx = b.dx;
      el._ty = b.dy;
    }
  }
}

function setTrafficOverlay(on) {
  if (on) {
    refreshCameras();
    refreshIncidents();
  } else {
    renderCameras();
    renderIncidents();
    if (openCamId != null) closeCameraSheet();
    if (openIncident) closeIncidentSheet();
  }
}

const cameraSheet = document.getElementById('camera-sheet');
const cameraImg = document.getElementById('camera-img');
const cameraFilmstrip = document.getElementById('camera-filmstrip');
let camSheetReq = 0; // token: stale history responses are dropped
let camSheetView = 'live'; // 'live' or index into camSheetHistory
let camSheetHistory = []; // [{ url, time, label }]
let camSheetHistoryLoading = false;
let camSheetEntries = [];
let camSheetReturnFocus = null;
let cameraScrubPointerId = null;
const CAM_HISTORY_COUNT = 5;

// No transition: the new frame is fully predecoded off-DOM first, then painted
// in one shot — a fade here only ever reads as flicker.
let camSheetShownUrl = null;
function showCameraFrame(url) {
  if (!url || url === camSheetShownUrl) return;
  const paint = () => {
    camSheetShownUrl = url;
    cameraImg.src = url;
  };
  if (cameraImg.src.endsWith(url.split('/').pop())) {
    camSheetShownUrl = url;
    return;
  }
  const fresh = new Image();
  fresh.onload = paint;
  fresh.onerror = () => {};
  fresh.src = url;
}

function formatCamClock(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  return new Date(t).toLocaleTimeString('en-SG', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Singapore',
  });
}

// Filmstrip tiles use tiny canvas thumbs (240px) instead of the full 1920px
// frame — no large-image decode/paint pop when the sheet opens, tiny memory.
const camThumbCache = new Map();
function cameraThumb(url) {
  const cached = camThumbCache.get(url);
  if (cached) return Promise.resolve(cached);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const cv = document.createElement('canvas');
      cv.width = 240;
      cv.height = 135;
      cv.getContext('2d').drawImage(img, 0, 0, 240, 135);
      let durl;
      try {
        durl = cv.toDataURL('image/jpeg', 0.7);
      } catch {
        durl = url; // tainted canvas (e.g. HMR edge) — fall back to full frame
      }
      if (camThumbCache.size > 40) camThumbCache.delete(camThumbCache.keys().next().value);
      camThumbCache.set(url, durl);
      resolve(durl);
    };
    img.onerror = () => resolve(url);
    img.src = apiURL('/traffic-image', { url });
  });
}

function renderCameraFilmstrip() {
  cameraFilmstrip.textContent = '';
  const liveCam = camData.find((c) => c.id === openCamId);
  // Skeletons hold all 6 slots while history loads, so the live tile never
  // stretches full-width for a frame (the giant black flash).
  const skels =
    camSheetHistoryLoading && camSheetHistory.length === 0
      ? Array.from({ length: CAM_HISTORY_COUNT }, (_, i) => ({ key: `skel-${i}`, skeleton: true }))
      : [];
  // Chronological, latest on the right: past frames first, live last.
  const entries = [
    ...camSheetHistory.map((f, i) => ({ ...f, key: i })),
    ...skels,
    {
      key: 'live',
      url: liveCam?.image ?? '',
      time: liveCam?.time,
      label: formatCamClock(liveCam?.time) || 'now',
    },
  ];
  camSheetEntries = entries.filter((entry) => !entry.skeleton);
  let selectedIndex = entries.findIndex((entry) => entry.key === camSheetView);
  if (selectedIndex < 0) {
    selectedIndex = entries.length - 1;
    camSheetView = entries[selectedIndex].key;
  }
  for (const entry of entries) {
    if (entry.skeleton) {
      const skel = document.createElement('div');
      skel.className = 'camera-tile is-loading';
      skel.setAttribute('aria-hidden', 'true');
      const ph = document.createElement('div');
      ph.className = 'tile-ph';
      skel.appendChild(ph);
      const cap = document.createElement('span');
      cap.textContent = ' ';
      skel.appendChild(cap);
      cameraFilmstrip.appendChild(skel);
      continue;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.frameKey = String(entry.key);
    const isSelected = entry.key === camSheetView;
    btn.className = `camera-tile${isSelected ? ' active' : ''}`;
    btn.setAttribute(
      'aria-label',
      `Show frame ${entry.label}${entry.key === 'live' ? ', live' : ''}`,
    );
    btn.setAttribute('aria-pressed', String(isSelected));
    if (entry.url) {
      const cached = camThumbCache.get(entry.url);
      if (cached) {
        const img = document.createElement('img');
        img.alt = '';
        img.src = cached;
        btn.appendChild(img);
      } else {
        const ph = document.createElement('div');
        ph.className = 'tile-ph';
        ph.setAttribute('aria-hidden', 'true');
        btn.appendChild(ph);
        cameraThumb(entry.url).then((durl) => {
          if (!ph.isConnected) return;
          const img = document.createElement('img');
          img.alt = '';
          img.src = durl;
          ph.replaceWith(img);
        });
      }
    } else {
      const ph = document.createElement('div');
      ph.className = 'tile-ph';
      ph.setAttribute('aria-hidden', 'true');
      btn.appendChild(ph);
    }
    const cap = document.createElement('span');
    cap.textContent = entry.label;
    btn.appendChild(cap);
    btn.addEventListener('click', () => selectCameraFrame(entry.key));
    btn.addEventListener('pointerenter', (event) => {
      if (event.pointerType !== 'touch') selectCameraFrame(entry.key);
    });
    cameraFilmstrip.appendChild(btn);
  }
}

function selectCameraFrame(key) {
  const entry = camSheetEntries.find((item) => String(item.key) === String(key));
  if (!entry) return;
  camSheetView = entry.key;
  showCameraFrame(entry.url);
  const selectedKey = String(entry.key);
  for (const button of cameraFilmstrip.querySelectorAll('.camera-tile')) {
    const isSelected = button.dataset.frameKey === selectedKey;
    button.classList.toggle('active', isSelected);
    button.setAttribute('aria-pressed', String(isSelected));
  }
}

cameraFilmstrip.addEventListener('pointerdown', (event) => {
  if (event.pointerType !== 'touch') return;
  const tile = event.target.closest('.camera-tile');
  if (!tile) return;
  cameraScrubPointerId = event.pointerId;
  cameraFilmstrip.setPointerCapture(event.pointerId);
  selectCameraFrame(tile.dataset.frameKey);
});
cameraFilmstrip.addEventListener('pointermove', (event) => {
  if (event.pointerId !== cameraScrubPointerId) return;
  const tile = document.elementFromPoint(event.clientX, event.clientY)?.closest('.camera-tile');
  if (tile && cameraFilmstrip.contains(tile)) selectCameraFrame(tile.dataset.frameKey);
});
function endCameraScrub(event) {
  if (event.pointerId === cameraScrubPointerId) cameraScrubPointerId = null;
}
cameraFilmstrip.addEventListener('pointerup', endCameraScrub);
cameraFilmstrip.addEventListener('pointercancel', endCameraScrub);
cameraFilmstrip.addEventListener('lostpointercapture', endCameraScrub);

function moveCameraFrame(direction) {
  const selectedIndex = camSheetEntries.findIndex((entry) => entry.key === camSheetView);
  const nextEntry = camSheetEntries[selectedIndex + direction];
  if (nextEntry) selectCameraFrame(nextEntry.key);
}

// Fetch the past 5 slot-aligned frames (5 min apart) for the open camera.
async function loadCameraHistory(cam) {
  const req = ++camSheetReq;
  const jobs = [];
  for (let k = 1; k <= CAM_HISTORY_COUNT; k++) {
    const t = new Date(Math.floor((Date.now() - k * SLOT_MS) / 60000) * 60000);
    // date_time is SGT: shift by +8h and trim the ISO string
    const dt = new Date(t.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 19);
    jobs.push(
      apiFetch(apiURL('/traffic-images', { date_time: dt }), { maxAgeMs: 10 * 60 * 1000 })
        .then((json) => {
          assertApiOk(json, apiURL('/traffic-images'));
          const frame = (json.data.cameras || []).find((c) => c.id === cam.id);
          if (frame) {
            return {
              url: frame.image,
              time: frame.time,
              label: formatCamClock(frame.time) || dt.slice(11, 16),
            };
          }
          return null;
        })
        .catch(() => null),
    );
  }
  const frames = (await Promise.all(jobs))
    .filter(Boolean)
    .sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  if (req !== camSheetReq || openCamId == null) return;
  camSheetHistoryLoading = false;
  // Opened just after a slot boundary, the newest history fetch can return the
  // frame the live tile already shows — drop it and any republished dupes.
  const liveTime = Date.parse(camData.find((c) => c.id === openCamId)?.time ?? cam.time);
  const seen = new Set();
  const unique = frames.filter((f) => {
    const t = Date.parse(f.time);
    if (seen.has(t) || t >= liveTime) return false;
    seen.add(t);
    return true;
  });
  if (unique.length === 0) {
    renderCameraFilmstrip();
    return;
  }
  camSheetHistory = unique;
  renderCameraFilmstrip();
}

function openCameraSheet(cam) {
  camSheetReturnFocus = document.activeElement;
  cameraSheet.classList.add('open');
  sheetBackdrop.classList.add('open');
  cameraSheet.setAttribute('aria-hidden', 'false');
  document.body.classList.add('sheet-open');
  camSheetReq++;
  camSheetView = 'live';
  camSheetHistory = [];
  camSheetHistoryLoading = true;
  showCameraFrame(cam.image);
  renderCameraFilmstrip();
  document.getElementById('camera-close').focus({ preventScroll: true });
  loadCameraHistory(cam);
  clearInterval(camSheetTimer);
  camSheetTimer = setInterval(() => refreshCameras(), CAM_SHEET_REFRESH_MS);
  refreshCameras();
}

// Called after every feed refresh while the sheet is open; swaps the live
// snapshot only when the feed carries a newer frame and the user is on Live.
function updateOpenCamSheet() {
  if (openCamId == null || !cameraSheet.classList.contains('open')) return;
  const cam = camData.find((c) => c.id === openCamId);
  if (!cam) return;
  renderCameraFilmstrip();
  if (camSheetView !== 'live') return;
  showCameraFrame(cam.image);
}

function closeCameraSheet() {
  cameraSheet.classList.remove('open');
  sheetBackdrop.classList.remove('open');
  cameraSheet.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('sheet-open');
  openCamId = null;
  camSheetReq++;
  camSheetView = 'live';
  camSheetHistory = [];
  camSheetHistoryLoading = false;
  camSheetShownUrl = null;
  cameraImg.src = '';
  cameraFilmstrip.textContent = '';
  camSheetEntries = [];
  clearInterval(camSheetTimer);
  camSheetTimer = null;
  if (camSheetReturnFocus?.isConnected) camSheetReturnFocus.focus({ preventScroll: true });
  camSheetReturnFocus = null;
}

function cameraImageContainsPoint(x, y) {
  const { naturalWidth, naturalHeight } = cameraImg;
  const rect = cameraImg.getBoundingClientRect();
  if (!naturalWidth || !naturalHeight || !rect.width || !rect.height) return false;
  const scale = Math.min(rect.width / naturalWidth, rect.height / naturalHeight);
  const width = naturalWidth * scale;
  const height = naturalHeight * scale;
  const left = rect.left + (rect.width - width) / 2;
  const top = rect.top + (rect.height - height) / 2;
  return x >= left && x <= left + width && y >= top && y <= top + height;
}

cameraSheet.addEventListener('click', (event) => {
  if (event.target.closest('button')) return;
  if (event.target === cameraImg && cameraImageContainsPoint(event.clientX, event.clientY)) return;
  closeCameraSheet();
});
document.getElementById('camera-close').addEventListener('click', closeCameraSheet);

const camEnhanceBtn = document.getElementById('camera-enhance');
let camEnhanceOn = localStorage.getItem('sgwr-cam-enhance') !== '0';
function applyCamEnhance() {
  cameraImg.classList.toggle('cam-enhance', camEnhanceOn);
  document.body.classList.toggle('cam-enhance-on', camEnhanceOn);
  camEnhanceBtn.setAttribute('aria-pressed', String(camEnhanceOn));
}
camEnhanceBtn.addEventListener('click', () => {
  camEnhanceOn = !camEnhanceOn;
  localStorage.setItem('sgwr-cam-enhance', camEnhanceOn ? '1' : '0');
  applyCamEnhance();
});
applyCamEnhance();
sheetBackdrop.addEventListener('click', closeCameraSheet);
document.addEventListener('keydown', (e) => {
  if (!cameraSheet.classList.contains('open')) return;
  if (e.key === 'Escape') {
    closeCameraSheet();
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    moveCameraFrame(-1);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    moveCameraFrame(1);
  } else if (e.key === 'Tab') {
    const focusable = [...cameraSheet.querySelectorAll('button:not(:disabled)')];
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
});

// LTA traffic incidents (DataMall via the Worker; needs LTA_DATAMALL_KEY):
// bare yellow warning triangles; clicking one opens a sheet with the message.
const incidentMarkers = [];
let incidentData = [];
let incidentLoading = null;
let openIncident = null;

async function loadIncidents(fetchFn) {
  const json = await fetchFn(apiURL('/traffic-incidents'));
  assertApiOk(json, apiURL('/traffic-incidents'));
  return json.data.incidents || [];
}

function refreshIncidents() {
  if (!showTraffic) return null;
  if (incidentLoading) return incidentLoading;
  incidentLoading = loadIncidents((url) => apiFetch(url, { maxAgeMs: API_CACHE_TTL }))
    .then((incidents) => {
      incidentData = incidents;
      renderIncidents();
      updateOpenIncidentSheet();
    })
    .catch((e) => {
      console.error('Incident fetch error:', e);
      if (String(e.message).includes('LTA_DATAMALL_KEY')) {
        showToast('Traffic incidents unavailable — set LTA_DATAMALL_KEY');
      }
    })
    .finally(() => {
      incidentLoading = null;
    });
  return incidentLoading;
}

function clearIncidentMarkers() {
  for (const m of incidentMarkers) m.remove();
  incidentMarkers.length = 0;
}

function incidentChipEl(incident) {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'incident-marker';
  el.title = incident.message;
  el.setAttribute('aria-label', `Traffic incident: ${incident.type}`);
  el.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';
  const typeLabel = document.createElement('span');
  typeLabel.className = 'incident-type';
  typeLabel.textContent = incident.type || 'Traffic incident';
  el.append(typeLabel);
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    openIncident = incident;
    openIncidentSheet(incident);
  });
  return el;
}

function renderIncidents() {
  clearIncidentMarkers();
  if (!map || !showTraffic) return;
  for (const incident of incidentData) {
    if (!inRadar480(incident.lng, incident.lat)) continue;
    incidentMarkers.push(
      new maplibregl.Marker({ element: incidentChipEl(incident), anchor: 'center' })
        .setLngLat([incident.lng, incident.lat])
        .addTo(map),
    );
  }
}

const incidentSheet = document.getElementById('incident-sheet');
const incidentTitle = document.getElementById('incident-title');
const incidentMessage = document.getElementById('incident-message');

function openIncidentSheet(incident) {
  incidentSheet.classList.add('open');
  sheetBackdrop.classList.add('open');
  incidentSheet.setAttribute('aria-hidden', 'false');
  document.body.classList.add('sheet-open');
  incidentTitle.textContent = incident.type || 'Traffic incident';
  incidentMessage.textContent = incident.message;
  cameraSheet.classList.remove('open');
}

function updateOpenIncidentSheet() {
  if (!openIncident || !incidentSheet.classList.contains('open')) return;
  const fresh = incidentData.find(
    (i) =>
      i.lat === openIncident.lat &&
      i.lng === openIncident.lng &&
      i.message === openIncident.message,
  );
  if (!fresh) {
    closeIncidentSheet();
    return;
  }
  incidentTitle.textContent = fresh.type || 'Traffic incident';
  incidentMessage.textContent = fresh.message;
}

function closeIncidentSheet() {
  incidentSheet.classList.remove('open');
  sheetBackdrop.classList.remove('open');
  incidentSheet.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('sheet-open');
  openIncident = null;
}

document.getElementById('incident-close').addEventListener('click', closeIncidentSheet);
sheetBackdrop.addEventListener('click', closeIncidentSheet);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && incidentSheet.classList.contains('open')) closeIncidentSheet();
});

// Base-style place labels sit under the overlays; raise them so names stay readable over rain.
function raisePlaceLabels() {
  if (!map || !styleReady) return;
  for (const layer of map.getStyle().layers) {
    if (layer.type === 'symbol' && layer['source-layer'] === 'place') map.moveLayer(layer.id);
  }
}

let railData = null;

function decodeRail(raw) {
  const s = raw.scale;
  const lineFeatures = raw.lines.map(([name, color, segs]) => ({
    type: 'Feature',
    properties: { name, color },
    geometry: {
      type: 'MultiLineString',
      coordinates: segs.map((seg) => {
        const ring = [];
        let x = 0;
        let y = 0;
        for (let i = 0; i < seg.length; i += 2) {
          x += seg[i];
          y += seg[i + 1];
          ring.push([x / s, y / s]);
        }
        return ring;
      }),
    },
  }));
  // Stations are one delta chain: accumulate from the first absolute pair.
  let sx = 0;
  let sy = 0;
  const stationFeatures = raw.stations.map(([name, x, y, p]) => {
    sx += x;
    sy += y;
    return {
      type: 'Feature',
      properties: { name, p },
      geometry: { type: 'Point', coordinates: [sx / s, sy / s] },
    };
  });
  // Interchanges (higher p) draw on top of single-line stops.
  stationFeatures.sort((a, b) => a.properties.p - b.properties.p);
  return {
    lines: { type: 'FeatureCollection', features: lineFeatures },
    stations: { type: 'FeatureCollection', features: stationFeatures },
  };
}

async function loadRailData() {
  if (railData) return;
  try {
    railData = decodeRail(railRaw);
    addRailLayers();
  } catch (e) {}
}

function addRailLayers() {
  if (!map || !styleReady || !railData || map.getSource('rail-lines')) return;
  map.addSource('rail-lines', { type: 'geojson', data: railData.lines });
  map.addSource('rail-stations', { type: 'geojson', data: railData.stations });
  map.addLayer({
    id: 'rail-line-outline',
    type: 'line',
    source: 'rail-lines',
    minzoom: 10,
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': boundaryTextHalo(),
      'line-width': ['interpolate', ['linear'], ['zoom'], 10, 2.5, 14, 4],
      'line-opacity': 0.8,
    },
  });
  map.addLayer({
    id: 'rail-line',
    type: 'line',
    source: 'rail-lines',
    minzoom: 10,
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': ['get', 'color'],
      'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1, 14, 2.5],
      'line-opacity': 0.85,
    },
  });
  map.addLayer({
    id: 'rail-station-circle',
    type: 'circle',
    source: 'rail-stations',
    minzoom: 12,
    layout: { 'circle-sort-key': ['get', 'p'] },
    paint: {
      'circle-pitch-alignment': 'map',
      'circle-radius': ['case', ['>=', ['get', 'p'], 3], 4.5, ['==', ['get', 'p'], 2], 4, 3],
      'circle-color': boundaryTextColor(),
      'circle-stroke-color': boundaryTextHalo(),
      'circle-stroke-width': 1,
    },
  });
  // Interchange names appear first; plain stations only once zoomed further in.
  map.addLayer({
    id: 'rail-station-label-interchange',
    type: 'symbol',
    source: 'rail-stations',
    minzoom: 13,
    filter: ['>=', ['get', 'p'], 2],
    layout: {
      'text-field': ['get', 'name'],
      'text-font': ['Noto Sans Bold'],
      'text-size': 10,
      'text-anchor': 'top',
      'text-offset': [0, 1],
      'symbol-sort-key': ['get', 'p'],
    },
    paint: {
      'text-color': boundaryTextColor(),
      'text-halo-color': boundaryTextHalo(),
      'text-halo-width': 2,
    },
  });
  map.addLayer({
    id: 'rail-station-label',
    type: 'symbol',
    source: 'rail-stations',
    minzoom: 14,
    filter: ['<', ['get', 'p'], 2],
    layout: {
      'text-field': ['get', 'name'],
      'text-font': ['Noto Sans Regular'],
      'text-size': 10,
      'text-anchor': 'top',
      'text-offset': [0, 1],
    },
    paint: {
      'text-color': boundaryTextColor(),
      'text-halo-color': boundaryTextHalo(),
      'text-halo-width': 2,
    },
  });
  // Rail is usually fetched after style.load, so place labels need re-raising above it.
  raisePlaceLabels();
}

async function fetchRadarImage(url) {
  for (let attempt = 1; ; attempt++) {
    // Presigned URLs expire (20 min): a 403/404 never heals by retrying the
    // same signature, so only retry the transient-looking failures.
    let fatal = false;
    try {
      const res = await withTimeout(
        fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT) }),
        FETCH_TIMEOUT,
        'Radar image',
      );
      if (res.ok) return await withTimeout(res.blob(), FETCH_TIMEOUT, 'Radar image body');
      if (res.status === 403 || res.status === 404) fatal = true;
    } catch (e) {}
    if (fatal || attempt >= FETCH_RETRIES) throw new Error(`Radar image failed [${url}]`);
    await delay(FETCH_RETRY_DELAY);
  }
}

// MapLibre projects the image source from its geographic corner coordinates.
// Texel box of this range's frame covered by the inner range (for clipping
// outer ranges where inner ones draw, so stacked translucent layers can't
// double-darken the same storm).
function innerCutBox(range, W, H) {
  const innerRange = CLIP_SOURCE[range];
  if (!innerRange) return null;
  const bb = boundaryBoxes[range] || RADAR_BOUNDS[range];
  const inner = boundaryBoxes[innerRange] || RADAR_BOUNDS[innerRange];
  const lonSpan = bb.lowerRight.longitude - bb.upperLeft.longitude;
  const west = inner.upperLeft.longitude;
  const east = inner.lowerRight.longitude;
  const latSpan = bb.upperLeft.latitude - bb.lowerRight.latitude;
  const north = inner.upperLeft.latitude;
  const south = inner.lowerRight.latitude;
  let x0 = W,
    x1 = -1;
  for (let x = 0; x < W; x++) {
    const left = bb.upperLeft.longitude + (x / W) * lonSpan;
    const right = bb.upperLeft.longitude + ((x + 1) / W) * lonSpan;
    if (left >= west && right <= east) {
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
    }
  }
  let y0 = H,
    y1 = -1;
  for (let y = 0; y < H; y++) {
    const lat = bb.upperLeft.latitude - ((y + 0.5) / H) * latSpan;
    if (lat <= north && lat >= south) {
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < x0 || y1 < y0) return null;
  return { x0, y0, x1, y1 };
}

function buildRadarCanvas(range, frame, clip) {
  if (frame.nowcast) {
    const entry = nowcastCanvases.get(new Date(frame.timestamp).getTime());
    if (!entry) return Promise.reject(new Error('Nowcast frame unavailable'));
    // Look-back field; summaries use the same levels (summaryLevels).
    return Promise.resolve(entry.display);
  }
  return fetchRadarImage(frame.url).then((blob) =>
    createImageBitmap(blob).then((bitmap) => {
      try {
        const bb = boundaryBoxes[range] || RADAR_BOUNDS[range];
        const W = bitmap.width;
        const H = bitmap.height;
        const canvas = document.createElement('canvas');
        canvas.width = W;
        canvas.height = H;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(bitmap, 0, 0);
        const cut = clip ? innerCutBox(range, W, H) : null;
        if (cut) ctx.clearRect(cut.x0, cut.y0, cut.x1 - cut.x0 + 1, cut.y1 - cut.y0 + 1);
        return canvas;
      } finally {
        bitmap.close();
      }
    }),
  );
}

// S3 re-signs the image URL on every API fetch even for a timestamp already rendered, so
// identity must be range+timestamp, not the (ever-changing) signed URL, or already-shown
// frames get treated as new/not-yet-available on every refresh.
function frameImageKey(range, frame, clip) {
  return `${range}:${frame.timestamp}${frame.nowcast ? `:${frame.url}` : ''}${clip ? '#clip' : ''}`;
}

function prepareFrameImage(range, frame) {
  // Nowcast canvases live in nowcastCanvases; caching them here keyed by
  // nowcast:slot:seed re-serves a stale bitmap after recompute when the seed
  // (median deltas) is unchanged.
  if (frame.nowcast) return buildRadarCanvas(range, frame, clipBoundaries);
  const key = frameImageKey(range, frame, clipBoundaries);
  let promise = frameImageCache.get(key);
  if (!promise) {
    promise = buildRadarCanvas(range, frame, clipBoundaries).catch((e) => {
      frameImageCache.delete(key);
      throw e;
    });
    frameImageCache.set(key, promise);
    while (frameImageCache.size > FRAME_CACHE_MAX) {
      frameImageCache.delete(frameImageCache.keys().next().value);
    }
  }
  frameImageCache.delete(key);
  frameImageCache.set(key, promise);
  return promise;
}

function displayImageKey(range, frame) {
  return `${frameImageKey(range, frame, clipBoundaries)}${smoothRadar ? `#smoothv${SMOOTH_SHADER_VERSION}` : ''}`;
}

// Contour-style smoothing: blur the palette position, not RGB, then colorize
// along the continuous ramp so fills shade smoothly with no band steps.
const smoothPosCache = new Map();
function smoothPositionForColor(r, g, b) {
  const key = (r << 16) | (g << 8) | b;
  let t = smoothPosCache.get(key);
  if (t === undefined) {
    t = rainPositionForColor(r, g, b);
    if (smoothPosCache.size > 4096) smoothPosCache.clear();
    smoothPosCache.set(key, t);
  }
  return t;
}

// Smooth radar as a custom WebGL layer: the intensity field goes up as a data
// texture and the fragment shader smooths + colorizes it. Calibrated (color
// tracks the palette), continuous (no points, no dots), correct at every zoom
// (kernel lives in data space, quad is projective).
const SMOOTH_CACHE_MAX = 24;
const SMOOTH_RAMP_STEPS = 256;
// Bump when SMOOTH_FRAG or the ramp changes: the GL program persists across
// Vite hot swaps, so render() recompiles on mismatch instead of drawing stale
// pixels.
const SMOOTH_SHADER_VERSION = 36;

// Scratch for the field pre-blur, sized once per canvas resolution.
const smoothScratch = { n: 0, pos: null, ra: null, ta: null, tmp: null };
function smoothScratchFor(n) {
  if (smoothScratch.n !== n) {
    smoothScratch.n = n;
    smoothScratch.pos = new Uint8Array(n);
    smoothScratch.ra = new Float32Array(n);
    smoothScratch.ta = new Float32Array(n);
    smoothScratch.tmp = new Float32Array(n);
  }
  return smoothScratch;
}

// One [1,2,1] lap per axis, edge-clamped; result lands back in src.
function blur121(src, dst, W, H) {
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      const xl = row + (x > 0 ? x - 1 : 0);
      const xr = row + (x < W - 1 ? x + 1 : W - 1);
      dst[row + x] = (src[xl] + 2 * src[row + x] + src[xr]) * 0.25;
    }
  }
  for (let y = 0; y < H; y++) {
    const row = y * W;
    const yu = (y > 0 ? y - 1 : 0) * W;
    const yd = (y < H - 1 ? y + 1 : H - 1) * W;
    for (let x = 0; x < W; x++) {
      src[row + x] = (dst[yu + x] + 2 * dst[row + x] + dst[yd + x]) * 0.25;
    }
  }
}

// Intensity field packed for the GPU: R = blurred palette position (colors
// melt, so dither hues blend), A = blurred coverage (kept for the R
// normalization only). The shader reads alpha from a separate exact binary
// mask instead, so shape never passes through bilinear filtering.
function buildSmoothField(sharp, range) {
  const W = sharp.width;
  const H = sharp.height;
  const n = W * H;
  const d = sharp.getContext('2d').getImageData(0, 0, W, H).data;
  const { pos, ra, ta, tmp } = smoothScratchFor(n);
  const od = new Uint8ClampedArray(n * 4);
  const mask = new Uint8Array(n);
  let count = 0;
  for (let k = 0; k < n; k++) {
    const pi = k * 4;
    let p = 0;
    if (d[pi + 3] >= 16) {
      const r = d[pi];
      const g = d[pi + 1];
      const b = d[pi + 2];
      if (Math.max(r, g, b) - Math.min(r, g, b) >= 40) {
        p = Math.round(smoothPositionForColor(r, g, b) * 255);
        od[pi + 3] = 255;
        mask[k] = 255;
        count++;
      }
    }
    pos[k] = p;
  }
  for (let k = 0; k < n; k++) ra[k] = pos[k];
  blur121(ra, tmp, W, H);
  for (let k = 0; k < n; k++) ta[k] = od[k * 4 + 3] ? 1 : 0;
  blur121(ta, tmp, W, H);
  for (let k = 0; k < n; k++) {
    const cov = ta[k];
    const pi = k * 4;
    // R is exact on rainy texels so band steps reach the bilateral crisp;
    // off rain it carries the blurred average as extension, or bilinear
    // sampling of zero-R holes drags fringe hues toward band 0 (teal rings).
    od[pi] = mask[k] ? pos[k] : ta[k] > 0.004 ? Math.round(ra[k] / ta[k]) : 0;
    od[pi + 3] = Math.round(cov * 255);
  }
  // Smooth layers always draw exclusive coverage (unlike the raster, whose
  // opaque stacking is invisible): outer ranges clear where the inner range
  // draws, whatever the clip toggle says, or translucent fringes stack into
  // dark bands.
  const cut = range ? innerCutBox(range, W, H) : null;
  if (cut) {
    for (let y = cut.y0; y <= cut.y1; y++) {
      for (let x = cut.x0; x <= cut.x1; x++) {
        const k = y * W + x;
        const pi = k * 4;
        mask[k] = 0;
        od[pi] = 0;
        od[pi + 3] = 0;
      }
    }
  }
  // Raw bytes, not a canvas: canvas uploads premultiply, and the palette
  // position in R collapses to garbage wherever coverage alpha is small —
  // the field must reach the GPU un-premultiplied.
  return { data: od, mask, width: W, height: H };
}

const SMOOTH_VERT = `
attribute vec2 a_pos;
attribute vec2 a_uv;
varying vec2 v_uv;
void main() {
  v_uv = a_uv;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;
const smoothGL = {
  program: null,
  gl: null,
  version: 0,
  aPos: 0,
  aUv: 0,
  uData: null,
  uMask: null,
  uRamp: null,
  uTexel: null,
  uOpacity: null,
  rampTex: null,
};
const smoothLayers = {};

function initSmoothGL(gl) {
  // The program belongs to one context: a lost/restored context leaves it dead but
  // non-null, so the version check alone would keep drawing with orphaned objects.
  const sameContext = smoothGL.gl === gl;
  if (smoothGL.program && sameContext && smoothGL.version === SMOOTH_SHADER_VERSION) return;
  if (smoothGL.program && sameContext) {
    gl.deleteProgram(smoothGL.program);
  }
  smoothGL.program = null;
  const compile = (type, src) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      console.error('Smooth radar shader error:', gl.getShaderInfoLog(shader));
    }
    return shader;
  };
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl.VERTEX_SHADER, SMOOTH_VERT));
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, SMOOTH_FRAG));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.error('Smooth radar link error:', gl.getProgramInfoLog(program));
  }
  smoothGL.program = program;
  smoothGL.aPos = gl.getAttribLocation(program, 'a_pos');
  smoothGL.aUv = gl.getAttribLocation(program, 'a_uv');
  smoothGL.uData = gl.getUniformLocation(program, 'u_data');
  smoothGL.uMask = gl.getUniformLocation(program, 'u_mask');
  smoothGL.uRamp = gl.getUniformLocation(program, 'u_ramp');
  smoothGL.uTexel = gl.getUniformLocation(program, 'u_texel');
  smoothGL.uOpacity = gl.getUniformLocation(program, 'u_opacity');
  const ramp = document.createElement('canvas');
  ramp.width = SMOOTH_RAMP_STEPS;
  ramp.height = 1;
  const rctx = ramp.getContext('2d');
  const img = rctx.createImageData(SMOOTH_RAMP_STEPS, 1);
  // Dedupe the hard-stop pairs first: lerping raw stops keeps 33 flat bands,
  // lerping the unique palette gives a truly continuous dissolve.
  const stops = radarScaleStops();
  const pal = [];
  for (const [, rgb] of stops) {
    const last = pal[pal.length - 1];
    if (!last || last[0] !== rgb[0] || last[1] !== rgb[1] || last[2] !== rgb[2]) pal.push(rgb);
  }
  for (let i = 0; i < SMOOTH_RAMP_STEPS; i++) {
    // Texel centers encode stop-space: stored intensities are band-left
    // positions k/33, so u = k/33 must land on palette color k, not drift
    // half a band light.
    const f = Math.min(pal.length - 1, ((i + 0.5) / SMOOTH_RAMP_STEPS) * pal.length);
    const i0 = Math.min(pal.length - 2, Math.floor(f));
    const u = f - i0;
    img.data[i * 4] = Math.round(pal[i0][0] + (pal[i0 + 1][0] - pal[i0][0]) * u);
    img.data[i * 4 + 1] = Math.round(pal[i0][1] + (pal[i0 + 1][1] - pal[i0][1]) * u);
    img.data[i * 4 + 2] = Math.round(pal[i0][2] + (pal[i0 + 1][2] - pal[i0][2]) * u);
    img.data[i * 4 + 3] = 255;
  }
  rctx.putImageData(img, 0, 0);
  smoothGL.rampTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, smoothGL.rampTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, ramp);
  smoothGL.gl = gl;
  smoothGL.version = SMOOTH_SHADER_VERSION;
}

// Alpha is an analytic rounded-box SDF over the exact binary rain mask: each
// rainy texel stamps a squircle (half 0.5, corner radius 0.3), unions take a
// polynomial smooth-min so joints merge cleanly. Shape never passes through
// the sampling grid, so grid-scale dots can't pinch into diamonds, size stays
// near a lone cell, and nothing flickers while panning. Color taps snap to
// texel centers (exact palette positions) weighted by continuous tents and a
// soft similarity gate (k=4) against a continuous tent-average reference:
// interiors stay flat while band joints blend directly between the two band
// colors in RGB space (not through the ramp's intermediate hues).
const SMOOTH_FRAG = `
// highp: texels are 1/480th of UV space, far below mediump precision;
// mediump quantizes tap positions into a visible lattice.
precision highp float;
uniform sampler2D u_data;
uniform sampler2D u_mask;
uniform sampler2D u_ramp;
uniform vec2 u_texel;
uniform float u_opacity;
varying vec2 v_uv;
float sdRoundBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;
}
float sminPoly(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}
void main() {
  // Snap to the current texel center so the 3x3 taps below land exactly on
  // texel centers under NEAREST filtering, whatever the sub-texel position.
  vec2 g = v_uv / u_texel;
  vec2 base = (floor(g) + 0.5) * u_texel;
  vec2 p = fract(g) - 0.5;
  // Pass 1: continuous ungated tent average of nearby palette positions —
  // the gate reference. Tents enter and leave at zero weight across texel
  // boundaries, so ref never prints the grid; the bilinear center tap does
  // oscillate per texel and referencing it re-printed dither as mosaic.
  float rsum = 0.0;
  float rwsum = 0.0;
  for (int j = -1; j <= 1; j++) {
    float fj = float(j);
    for (int i = -1; i <= 1; i++) {
      float fi = float(i);
      vec2 tuv = base + vec2(fi, fj) * u_texel;
      vec2 off = (v_uv - tuv) / u_texel;
      float cw = max(0.0, 1.0 - abs(off.x)) * max(0.0, 1.0 - abs(off.y));
      float m = texture2D(u_mask, tuv).r;
      rsum += cw * m * texture2D(u_data, tuv).r;
      rwsum += cw * m;
    }
  }
  float ref = rwsum > 0.0 ? rsum / rwsum : 0.0;
  float d = 1000.0;
  vec3 csum = vec3(0.0);
  float wsum = 0.0;
  vec3 bestCol = vec3(0.0);
  float bestW = -1.0;
  for (int j = -1; j <= 1; j++) {
    float fj = float(j);
    for (int i = -1; i <= 1; i++) {
      float fi = float(i);
      vec2 tuv = base + vec2(fi, fj) * u_texel;
      float m = texture2D(u_mask, tuv).r;
      vec2 off = (v_uv - tuv) / u_texel;
      float cw = max(0.0, 1.0 - abs(off.x)) * max(0.0, 1.0 - abs(off.y));
      float sd = sdRoundBox(p - vec2(fi, fj), vec2(0.5), 0.3);
      // Polynomial smooth-min: rounds the union joints so combined pixels
      // merge with no waist notches or beading; lone texels keep their exact
      // squircle (a single tap passes through unchanged whatever k is).
      d = sminPoly(d, mix(1000.0, sd, step(0.5, m)), 0.5);
      // Soft similarity gate vs the continuous reference, k=4 so adjacent
      // bands genuinely blend across the joint (~50% cross-weight at 8
      // bands apart) while texel interiors stay flat. Referencing the
      // oscillating bilinear center tap instead re-printed dither mosaic.
      float snap = texture2D(u_data, tuv).r;
      float dt = (snap - ref) * 4.0;
      float w = cw * m * exp(-dt * dt);
      // Blend band colors directly in RGB space: routing the position
      // average through the ramp instead printed a full yellow band between
      // red and green (the palette's intermediate hues) where a plain mix
      // of the two colors belongs.
      vec3 col = texture2D(u_ramp, vec2(snap, 0.5)).rgb;
      csum += w * col;
      wsum += w;
      if (cw * m > bestW) {
        bestW = cw * m;
        bestCol = col;
      }
    }
  }
  // Softer outer edge on request: the silhouette gradient spans 0.4 texel.
  float a = 1.0 - smoothstep(-0.1, 0.3, d);
  if (a * u_opacity < 0.004) discard;
  // Underflow fallback takes the nearest rainy tap's exact color: the
  // blurred extension average would bleed heavy-core hues onto the dry
  // fringe outside the silhouette. No max() floor on wsum itself — flooring
  // only the denominator invented cyan at starved junctions.
  vec3 col = wsum > 0.001 ? csum / wsum : bestCol;
  gl_FragColor = vec4(col * a * u_opacity, a * u_opacity);
}
`;

function smoothQuadOf(map, range) {
  // Screen-space quad via map.project (same math that places every DOM
  // marker), so no projection-matrix convention can misplace it.
  const bb = boundaryBoxes[range] || RADAR_BOUNDS[range];
  const canvas = map.getCanvas();
  const w = canvas.clientWidth || 1;
  const h = canvas.clientHeight || 1;
  const toClip = ([lng, lat]) => {
    const p = map.project([lng, lat]);
    return [(p.x / w) * 2 - 1, 1 - (p.y / h) * 2];
  };
  const nw = toClip([bb.upperLeft.longitude, bb.upperLeft.latitude]);
  const ne = toClip([bb.lowerRight.longitude, bb.upperLeft.latitude]);
  const sw = toClip([bb.upperLeft.longitude, bb.lowerRight.latitude]);
  const se = toClip([bb.lowerRight.longitude, bb.lowerRight.latitude]);
  return {
    pos: new Float32Array([nw[0], nw[1], ne[0], ne[1], sw[0], sw[1], se[0], se[1]]),
    uv: new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]),
  };
}

function makeSmoothLayer(range) {
  return {
    id: `smooth-${range}`,
    type: 'custom',
    renderingMode: '2d',
    onAdd(map, gl) {
      initSmoothGL(gl);
      this._range = range;
      this._map = map;
      this._tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this._tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      // Exact binary rain mask: NEAREST so taps land on true texel values.
      this._maskTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this._maskTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this._posBuf = gl.createBuffer();
      this._uvBuf = gl.createBuffer();
      this._uvDone = false;
      this.field = null;
      this.dirty = false;
      smoothLayers[range] = this;
    },
    onRemove(map, gl) {
      if (smoothLayers[range] === this) delete smoothLayers[range];
      this.field = null;
      this.dirty = false;
      // A lost context has already freed these; deleting then would only warn.
      if (!gl || gl.isContextLost()) return;
      gl.deleteTexture(this._tex);
      gl.deleteTexture(this._maskTex);
      gl.deleteBuffer(this._posBuf);
      gl.deleteBuffer(this._uvBuf);
    },
    render(gl) {
      if (!smoothRadar || !this.field) return;
      // Recompile on shader-version mismatch so hot-swapped code can't
      // keep drawing the previous build's pixels.
      initSmoothGL(gl);
      this._draws = (this._draws || 0) + 1;
      // Custom layers inherit a stale tile viewport; reset to full canvas like wind.
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
      // Screen-space quad recomputed every frame: immune to projection-matrix
      // conventions, and tracks pan/zoom/rotate exactly like DOM markers do.
      const quad = smoothQuadOf(this._map, this._range);
      gl.bindBuffer(gl.ARRAY_BUFFER, this._posBuf);
      gl.bufferData(gl.ARRAY_BUFFER, quad.pos, gl.STREAM_DRAW);
      if (!this._uvDone) {
        this._uvDone = true;
        gl.bindBuffer(gl.ARRAY_BUFFER, this._uvBuf);
        gl.bufferData(gl.ARRAY_BUFFER, quad.uv, gl.STATIC_DRAW);
      }
      if (this.dirty) {
        this.dirty = false;
        gl.bindTexture(gl.TEXTURE_2D, this._tex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        // Raw bytes: canvas uploads premultiply, which wrecks the low-coverage
        // texels where the palette position must stay exact.
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          this.field.width,
          this.field.height,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          this.field.data,
        );
        gl.bindTexture(gl.TEXTURE_2D, this._maskTex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.R8,
          this.field.width,
          this.field.height,
          0,
          gl.RED,
          gl.UNSIGNED_BYTE,
          this.field.mask,
        );
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      }
      const prevBlend = gl.isEnabled(gl.BLEND);
      const prevDepth = gl.isEnabled(gl.DEPTH_TEST);
      const prevCull = gl.isEnabled(gl.CULL_FACE);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(smoothGL.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this._tex);
      gl.uniform1i(smoothGL.uData, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, smoothGL.rampTex);
      gl.uniform1i(smoothGL.uRamp, 1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this._maskTex);
      gl.uniform1i(smoothGL.uMask, 2);
      gl.uniform2f(smoothGL.uTexel, 1 / this.field.width, 1 / this.field.height);
      gl.uniform1f(smoothGL.uOpacity, radarOpacity);
      gl.bindBuffer(gl.ARRAY_BUFFER, this._posBuf);
      gl.enableVertexAttribArray(smoothGL.aPos);
      gl.vertexAttribPointer(smoothGL.aPos, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this._uvBuf);
      gl.enableVertexAttribArray(smoothGL.aUv);
      gl.vertexAttribPointer(smoothGL.aUv, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.disableVertexAttribArray(smoothGL.aPos);
      gl.disableVertexAttribArray(smoothGL.aUv);
      if (prevDepth) gl.enable(gl.DEPTH_TEST);
      if (prevCull) gl.enable(gl.CULL_FACE);
      if (!prevBlend) gl.disable(gl.BLEND);
    },
  };
}

function prepareDisplayData(range, frame) {
  if (frame.nowcast)
    return prepareFrameImage(range, frame).then((sharp) => buildSmoothField(sharp, range));
  const key = displayImageKey(range, frame);
  let promise = smoothDataCache.get(key);
  if (!promise) {
    promise = prepareFrameImage(range, frame).then((sharp) => buildSmoothField(sharp, range));
    promise = promise.catch((e) => {
      console.error('Smooth field failed:', e);
      smoothDataCache.delete(key);
      throw e;
    });
    smoothDataCache.set(key, promise);
    while (smoothDataCache.size > SMOOTH_CACHE_MAX) {
      smoothDataCache.delete(smoothDataCache.keys().next().value);
    }
  }
  smoothDataCache.delete(key);
  smoothDataCache.set(key, promise);
  return promise;
}

function applyRadarFrame(range, frame, slotMs) {
  const source = map && styleReady && map.getSource(`radar-${range}`);
  if (!source) return;
  const layerId = `radar-${range}`;
  const clearSlow = () => {
    clearTimeout(radarSlowTimers.get(range));
    radarSlowTimers.delete(range);
    radarSlowPending.delete(range);
  };
  const hide = () => {
    clearSlow();
    radarShownKey.delete(range);
    clearRadarPending(range);
    if (map.getLayer(layerId)) map.setLayoutProperty(layerId, 'visibility', 'none');
    setSmoothRangeVisible(range, false);
    updateBoundaryAvailability();
  };
  const key = frame && displayImageKey(range, frame);
  // Only the exact signed URL is failed; a re-signed URL for the same timestamp is retried,
  // else stale cached API data (expired S3 URLs) poisons a whole range until the next refresh.
  if (!frame || failedImageActive(frame.url)) {
    hide();
    return;
  }
  // A signature past the presign window can only 403 on first load. Keep a frame that is
  // already drawn, but never start a download the poll is about to re-sign anyway.
  if (!frameSignatureFresh(frame) && shownKey(range) !== key) {
    hide();
    return;
  }
  if (smoothRadar) {
    if (map.getLayer(layerId)) map.setLayoutProperty(layerId, 'visibility', 'none');
    setSmoothRangeVisible(range, true);
    if (shownKey(range) === key) {
      clearSlow();
      clearRadarPending(range);
      return;
    }
    setRadarPending(range, key);
    clearSlow();
    radarSlowTimers.set(
      range,
      setTimeout(() => {
        radarSlowTimers.delete(range);
        if (radarPendingKey.get(range) !== key) return;
        radarSlowPending.add(range);
        updateBoundaryAvailability();
      }, RADAR_STRIPE_DELAY_MS),
    );
    setBusy(true);
    prepareDisplayData(range, frame)
      .then((field) => {
        const L = smoothLayers[range];
        if (!L || radarPendingKey.get(range) !== key) return;
        L.field = field;
        L.dirty = true;
        if (map) map.triggerRepaint();
        markShown(range, key);
        clearRadarPending(range);
        clearSlow();
        updateBoundaryAvailability();
      })
      .catch(() => {
        noteFailedFrameImage(frame.url, slotMs);
        if (radarPendingKey.get(range) === key) hide();
      })
      .finally(() => setBusy(false));
    return;
  }
  setSmoothRangeVisible(range, false);
  map.setLayoutProperty(layerId, 'visibility', 'visible');
  source.setCoordinates(bbCoordinatesOf(boundaryBoxes[range] || RADAR_BOUNDS[range]));
  if (shownKey(range) === key) {
    clearSlow();
    clearRadarPending(range);
    if (map.getLayer(layerId)) map.setLayoutProperty(layerId, 'visibility', 'visible');
    return;
  }
  setRadarPending(range, key);
  clearSlow();
  radarSlowTimers.set(
    range,
    setTimeout(() => {
      radarSlowTimers.delete(range);
      if (radarPendingKey.get(range) !== key) return;
      radarSlowPending.add(range);
      updateBoundaryAvailability();
    }, RADAR_STRIPE_DELAY_MS),
  );
  setBusy(true);
  prepareFrameImage(range, frame)
    .then((canvas) => {
      const src = styleReady && map.getSource(`radar-${range}`);
      if (!src || radarPendingKey.get(range) !== key) return;
      src.updateImage({ image: canvas });
      markShown(range, key);
      clearRadarPending(range);
      clearSlow();
      updateBoundaryAvailability();
    })
    .catch(() => {
      noteFailedFrameImage(frame.url, slotMs);
      if (radarPendingKey.get(range) === key) hide();
    })
    .finally(() => setBusy(false));
}

function boundaryOutlineColor() {
  return (
    getComputedStyle(document.documentElement).getPropertyValue('--radar-outline').trim() ||
    'rgba(0, 0, 0, 0.4)'
  );
}

function landOutlineColor() {
  return (
    getComputedStyle(document.documentElement).getPropertyValue('--land-outline').trim() ||
    'rgba(52, 66, 74, 0.6)'
  );
}

function boundaryTextColor() {
  return (
    getComputedStyle(document.documentElement).getPropertyValue('--ink-strong').trim() || '#0a161c'
  );
}

function boundaryTextHalo() {
  return (
    getComputedStyle(document.documentElement).getPropertyValue('--shape-halo').trim() ||
    'rgba(253, 252, 248, 0.95)'
  );
}

const SHAPE_DESIGN_W = 12;
const SHAPE_DESIGN_H = 24;
// Logical width the stacked-dot icon renders at inside the map label; the 12×24
// design space below is scaled to fit it.
const SHAPE_SIZE = 9;
const SHAPE_SCALE = 2;
const SHAPE_VARIANTS = {
  light: { ink: '#0a161c', halo: 'rgba(253, 252, 248, 0.95)' },
  dark: { ink: '#eef4f6', halo: 'rgba(5, 9, 11, 0.95)' },
};

// Stacked range dots matching the button glyphs (480 top → 70 bottom); dots for
// ranges within the box fill solid, the rest stay outline-only.
function traceShape(ctx, range, width) {
  const solid = { 70: 1, 240: 2, 480: 3 }[range];
  ctx.lineWidth = width;
  [20, 12, 4].forEach((cy, i) => {
    ctx.beginPath();
    ctx.arc(6, cy, 2.5, 0, Math.PI * 2);
    if (i < solid) {
      ctx.fillStyle = ctx.strokeStyle;
      ctx.fill();
    }
    ctx.stroke();
  });
}

function renderShapeImage(range, variant) {
  const { ink, halo } = SHAPE_VARIANTS[variant];
  const fit = (SHAPE_SIZE / SHAPE_DESIGN_W) * SHAPE_SCALE;
  const canvas = document.createElement('canvas');
  canvas.width = SHAPE_SIZE * SHAPE_SCALE;
  canvas.height = SHAPE_DESIGN_H * (SHAPE_SIZE / SHAPE_DESIGN_W) * SHAPE_SCALE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.scale(fit, fit);

  ctx.save();
  ctx.strokeStyle = halo;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.shadowColor = halo;
  ctx.shadowBlur = 2;
  traceShape(ctx, range, 2.5);
  ctx.restore();

  ctx.strokeStyle = ink;
  traceShape(ctx, range, 1.2);

  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

const shapeImagePromises = new Map();

function ensureRangeShapes() {
  for (const variant of Object.keys(SHAPE_VARIANTS)) {
    for (const range of RANGES) {
      const name = `radar-shape-${variant}-${range}`;
      if (map.hasImage(name)) continue;
      const p = Promise.resolve().then(() => {
        const imageData = renderShapeImage(range, variant);
        if (imageData && !map.hasImage(name)) {
          try {
            map.addImage(name, imageData, { pixelRatio: SHAPE_SCALE });
          } catch (e) {}
        }
      });
      shapeImagePromises.set(name, p);
    }
  }
  return Promise.all([...shapeImagePromises.values()]);
}

// Diagonal hatched fill for radar areas that are not (yet) rendered. Tiled at 45°,
// white in light mode / black in dark mode, matching the requested placeholder look.
const STRIPE_PATTERN_SIZE = 8;
const STRIPE_WIDTH = 0.5;
const STRIPE_COLORS = { light: '#ffffff', dark: '#000000' };

function buildStripeImageData(color) {
  const N = STRIPE_PATTERN_SIZE;
  // Supersample so sub-pixel stripe widths antialias (a plain fillRect below 1px just
  // snaps back to hard 1px lines); downscale keeps the 45° pattern seamless.
  const S = 4;
  const tmp = document.createElement('canvas');
  tmp.width = N * S;
  tmp.height = N * S;
  const tctx = tmp.getContext('2d');
  tctx.fillStyle = color;
  for (let y = 0; y < N * S; y++) {
    for (let x = 0; x < N * S; x++) {
      // (x+y) mod period tiles seamlessly in both axes at 45°.
      if ((x + y) % (N * S) < STRIPE_WIDTH * S) tctx.fillRect(x, y, 1, 1);
    }
  }
  const canvas = document.createElement('canvas');
  canvas.width = N;
  canvas.height = N;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(tmp, 0, 0, N * S, N * S, 0, 0, N, N);
  return ctx.getImageData(0, 0, N, N);
}

const stripeImagePromises = new Map();

function ensureStripeImages() {
  for (const variant of Object.keys(STRIPE_COLORS)) {
    const name = `radar-stripe-${variant}`;
    if (map.hasImage(name)) continue;
    const p = Promise.resolve().then(() => {
      const imageData = buildStripeImageData(STRIPE_COLORS[variant]);
      if (imageData && !map.hasImage(name)) {
        try {
          map.addImage(name, imageData);
        } catch (e) {}
      }
    });
    stripeImagePromises.set(name, p);
  }
  return Promise.all([...stripeImagePromises.values()]);
}

function circlePolygon(lon, lat, radiusKm, steps = 180) {
  const coords = [];
  const rad = Math.PI / 180;
  const d = radiusKm / 6371;
  for (let i = 0; i <= steps; i++) {
    const brg = (i / steps) * 2 * Math.PI;
    const la = Math.asin(
      Math.sin(lat * rad) * Math.cos(d) + Math.cos(lat * rad) * Math.sin(d) * Math.cos(brg),
    );
    const lo =
      lon +
      Math.atan2(
        Math.sin(brg) * Math.sin(d) * Math.cos(lat * rad),
        Math.cos(d) - Math.sin(lat * rad) * Math.sin(la),
      ) /
        rad;
    coords.push([lo, la / rad]);
  }
  return { type: 'Polygon', coordinates: [coords] };
}

function addBoundaryLayers() {
  // map.addSource/addImage throw before the style exists; style.load re-invokes this.
  if (!map || !styleReady) return;
  const features = [];
  const labelFeatures = [];
  const circleFeatures = [];
  for (const range of RANGES) {
    const bb = boundaryBoxes[range];
    if (!bb) continue;
    features.push({
      type: 'Feature',
      id: range,
      properties: { range },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [bb.upperLeft.longitude, bb.upperLeft.latitude],
            [bb.lowerRight.longitude, bb.upperLeft.latitude],
            [bb.lowerRight.longitude, bb.lowerRight.latitude],
            [bb.upperLeft.longitude, bb.lowerRight.latitude],
            [bb.upperLeft.longitude, bb.upperLeft.latitude],
          ],
        ],
      },
    });
    labelFeatures.push({
      type: 'Feature',
      id: range,
      properties: { range: String(range), label: `${range}km` },
      geometry: {
        type: 'Point',
        coordinates: [
          (bb.upperLeft.longitude + bb.lowerRight.longitude) / 2,
          bb.upperLeft.latitude,
        ],
      },
    });
    circleFeatures.push({
      type: 'Feature',
      id: range,
      properties: { range },
      geometry: circlePolygon(
        (bb.upperLeft.longitude + bb.lowerRight.longitude) / 2,
        (bb.upperLeft.latitude + bb.lowerRight.latitude) / 2,
        range,
      ),
    });
  }
  if (!features.length) return;
  if (map.getSource('radar-boundaries')) {
    map.getSource('radar-boundaries').setData({ type: 'FeatureCollection', features });
    map
      .getSource('radar-boundary-labels')
      .setData({ type: 'FeatureCollection', features: labelFeatures });
    map
      .getSource('radar-boundary-circles')
      .setData({ type: 'FeatureCollection', features: circleFeatures });
    updateBoundaryAvailability();
    return;
  }
  ensureRangeShapes()
    .then(() => ensureStripeImages())
    .then(() => {
      if (!map || map.getSource('radar-boundaries')) return;
      map.addSource('radar-boundaries', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features },
      });
      map.addSource('radar-stripe', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: stripeFeatures(computeAvailability()) },
      });
      map.addLayer(
        {
          id: 'radar-boundary-stripe',
          type: 'fill',
          source: 'radar-stripe',
          paint: {
            'fill-pattern': `radar-stripe-${resolvedTheme()}`,
            'fill-opacity': 1,
          },
        },
        map.getLayer('wind-layer') ? 'wind-layer' : undefined,
      );
      const BOUNDARY_DASHES = { 70: [1, 2], 240: [2, 3], 480: [4, 5] };
      for (const range of RANGES) {
        map.addLayer({
          id: `radar-boundary-line-${range}`,
          type: 'line',
          source: 'radar-boundaries',
          filter: ['==', ['get', 'range'], range],
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': boundaryOutlineColor(),
            'line-width': 1.5,
            'line-dasharray': BOUNDARY_DASHES[range],
            'line-opacity': ['case', ['boolean', ['feature-state', 'available'], true], 1, 0.25],
          },
        });
      }
      map.addSource('radar-boundary-circles', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: circleFeatures },
      });
      for (const range of RANGES) {
        map.addLayer({
          id: `radar-boundary-circle-${range}`,
          type: 'line',
          source: 'radar-boundary-circles',
          filter: ['==', ['get', 'range'], range],
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': boundaryOutlineColor(),
            'line-width': 1.5,
            'line-dasharray': BOUNDARY_DASHES[range],
            'line-opacity': ['case', ['boolean', ['feature-state', 'available'], true], 0.5, 0.125],
          },
        });
      }
      map.addSource('radar-boundary-labels', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: labelFeatures },
      });
      map.addLayer({
        id: 'radar-boundary-label',
        type: 'symbol',
        source: 'radar-boundary-labels',
        layout: {
          'text-field': [
            'format',
            ['image', ['concat', `radar-shape-${resolvedTheme()}-`, ['get', 'range']]],
            {},
            ' ',
            {},
            ['get', 'label'],
            {},
          ],
          'text-font': ['Noto Sans Bold'],
          'text-size': 11,
          'text-anchor': 'center',
          'text-offset': [0, 0.9],
          'text-allow-overlap': true,
        },
        paint: {
          'text-color': boundaryTextColor(),
          'text-halo-color': boundaryTextHalo(),
          'text-halo-width': 2.5,
          'text-opacity': ['case', ['boolean', ['feature-state', 'available'], true], 1, 0.25],
        },
      });
      updateBoundaryAvailability();
    });
}

function computeAvailability() {
  const slotMs = allTimestamps.length ? new Date(allTimestamps[currentIndex]).getTime() : null;
  const available = {};
  for (const range of RANGES) {
    const frame = slotMs !== null ? framesMap[range]?.get(slotMs) : null;
    const key = frame && displayImageKey(range, frame);
    // Available once the frame's image is rendered. While it is still loading,
    // the previous image stays up and counts as available for a short grace
    // period (RADAR_STRIPE_DELAY_MS); only slow loads, or a range with nothing
    // shown yet, get the striped placeholder.
    const shown = shownKey(range) === key;
    const briefLoad =
      radarPendingKey.get(range) === key &&
      radarShownKey.has(range) &&
      !radarSlowPending.has(range);
    available[range] = Boolean(frame && !failedImageActive(frame.url) && (shown || briefLoad));
  }
  return available;
}

// Stripe polygons get a punch-hole for each loaded inner range, mirroring the raster clip:
// a range's placeholder must never paint hatch over a smaller range whose frame is rendered,
// so the loaded rain stays visible (e.g. 70km shown while 240/480 are still loading).
function stripeFeatures(available) {
  const features = [];
  for (const range of RANGES) {
    if (available[range]) continue;
    const bb = boundaryBoxes[range] || RADAR_BOUNDS[range];
    const availInners = RANGES.filter((r) => r < range && available[r]);
    // Nested holes are invalid in GeoJSON; since the ranges nest, only the outermost
    // available inner box(es) are needed — smaller ones are already inside them.
    const holes = availInners
      .filter((r) => !availInners.some((bigger) => bigger > r))
      .map((r) => boxRing(boundaryBoxes[r] || RADAR_BOUNDS[r]));
    features.push({
      type: 'Feature',
      id: range,
      properties: { range },
      geometry: { type: 'Polygon', coordinates: [boxRing(bb), ...holes] },
    });
  }
  return features;
}

function updateBoundaryAvailability() {
  if (radarAvailabilityDeferred) return;
  if (!map || !map.getSource('radar-boundaries') || !map.getSource('radar-boundary-labels')) return;
  const available = computeAvailability();
  for (const range of RANGES) {
    map.setFeatureState({ source: 'radar-boundaries', id: range }, { available: available[range] });
    map.setFeatureState(
      { source: 'radar-boundary-labels', id: range },
      { available: available[range] },
    );
    if (map.getSource('radar-boundary-circles'))
      map.setFeatureState(
        { source: 'radar-boundary-circles', id: range },
        { available: available[range] },
      );
  }
  const stripeSource = map.getSource('radar-stripe');
  if (stripeSource)
    stripeSource.setData({ type: 'FeatureCollection', features: stripeFeatures(available) });
}

const LIGHTNING_BOLT_PATH = 'M13 2 3 14h7l-2 8 11-13h-7l1-7Z';

function strikesInWindow() {
  if (!allTimestamps.length || !lightningStrikes.length) return [];
  const ts = new Date(allTimestamps[currentIndex]).getTime();
  const prev =
    currentIndex > 0 ? new Date(allTimestamps[currentIndex - 1]).getTime() : ts - 5 * 60 * 1000;
  const lo = currentIndex > 0 ? prev : ts - LIGHTNING_MAX_AGE;
  const out = [];
  for (const s of lightningStrikes) {
    if (s.t > ts || s.t <= lo) continue;
    out.push(s);
  }
  return out;
}

function ensureLightningImage() {
  if (map.hasImage('lightning-bolt')) return;
  const canvas = document.createElement('canvas');
  canvas.width = 24 * SHAPE_SCALE;
  canvas.height = 24 * SHAPE_SCALE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.scale(SHAPE_SCALE, SHAPE_SCALE);
  const path = new Path2D(LIGHTNING_BOLT_PATH);
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.9)';
  ctx.lineWidth = 2.5;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke(path);
  ctx.fillStyle = '#fff';
  ctx.fill(path);
  map.addImage('lightning-bolt', ctx.getImageData(0, 0, canvas.width, canvas.height), {
    pixelRatio: SHAPE_SCALE,
  });
}

// Small flame, dark halo first so it reads on both themes without per-theme art.
function ensureHotspotImage() {
  if (map.hasImage('hotspot-mark')) return;
  const canvas = document.createElement('canvas');
  canvas.width = 14 * SHAPE_SCALE;
  canvas.height = 14 * SHAPE_SCALE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.scale(SHAPE_SCALE, SHAPE_SCALE);
  const flame = new Path2D(
    'M7 1c.5 2.2 1.9 3.1 2.9 4.5 1 1.4 1.6 2.6 1.6 3.9 0 2.5-2 4.2-4.5 4.2s-4.5-1.7-4.5-4.2c0-1.7.9-3.2 2.1-4.3.7-.6 1.3-1.2 1.7-1.9.4-.7.6-1.4.7-2.2z',
  );
  const core = new Path2D(
    'M7 5.2c.3 1.2 1.2 1.8 1.6 2.6.5.8.4 1.8-.4 2.4a1.9 1.9 0 0 1-2.4 0c-.7-.6-.9-1.4-.5-2.2.4-.7.9-1 1.2-1.5.3-.4.4-.9.5-1.3z',
  );
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.9)';
  ctx.lineWidth = 2;
  ctx.stroke(flame);
  ctx.fillStyle = '#e0301e';
  ctx.fill(flame);
  ctx.fillStyle = '#ffcf4d';
  ctx.fill(core);
  map.addImage('hotspot-mark', ctx.getImageData(0, 0, canvas.width, canvas.height), {
    pixelRatio: SHAPE_SCALE,
  });
}

// Reprocessed (previous day) below, today's NRT above — same stack order as the
// data, so where the two ever still overlap an NRT flame is the one that reads.
const HOTSPOT_LAYERS = ['hotspot-layer-late', 'hotspot-layer-nrt'];

function addHotspotLayer() {
  if (!map || map.getSource('hotspots')) return;
  ensureHotspotImage();
  map.addSource('hotspots', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] },
  });
  const base = {
    type: 'symbol',
    source: 'hotspots',
    layout: {
      'icon-image': 'hotspot-mark',
      'icon-anchor': 'center',
      // Dense clusters should read as a solid burn area, like ASMC's own map.
      'icon-allow-overlap': true,
      'symbol-z-order': 'source',
    },
  };
  map.addLayer({
    ...base,
    id: HOTSPOT_LAYERS[0],
    filter: ['==', ['get', 'src'], 'late'],
    paint: { 'icon-opacity': 0.5 },
  });
  map.addLayer({ ...base, id: HOTSPOT_LAYERS[1], filter: ['==', ['get', 'src'], 'nrt'] });
  renderHotspots();
}

// Gated on the AQI toggle: turning air quality off clears the fires with it.
function renderHotspots() {
  if (!map || !map.getSource('hotspots')) return;
  const features = showAqi
    ? hotspots.map((h) => ({
        type: 'Feature',
        // Anything not explicitly reprocessed draws as NRT, so a cached payload
        // predating the `src` field still renders instead of filtering to nothing.
        properties: { src: h.src === 'late' ? 'late' : 'nrt' },
        geometry: { type: 'Point', coordinates: [h.lng, h.lat] },
      }))
    : [];
  map.getSource('hotspots').setData({ type: 'FeatureCollection', features });
  const visibility = features.length ? 'visible' : 'none';
  for (const id of HOTSPOT_LAYERS) {
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visibility);
  }
}

function addLightningLayer() {
  if (!map || map.getSource('lightning')) return;
  ensureLightningImage();
  map.addSource('lightning', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] },
  });
  map.addLayer({
    id: 'lightning-layer',
    type: 'symbol',
    source: 'lightning',
    layout: {
      'icon-image': 'lightning-bolt',
      'icon-anchor': 'center',
      'icon-allow-overlap': true,
      'symbol-z-order': 'source',
      'icon-size': ['interpolate', ['linear'], ['get', 'age'], 0, 1, 300, 0.5],
    },
    paint: {
      'icon-opacity': ['interpolate', ['linear'], ['get', 'age'], 0, 1, 300, 0.5],
    },
  });
  renderLightning();
}

function renderLightning() {
  if (!map || !map.getSource('lightning')) return;
  const strikes = showLightning ? strikesInWindow() : [];
  const ts = allTimestamps.length ? new Date(allTimestamps[currentIndex]).getTime() : Date.now();
  const features = strikes.map((s) => ({
    type: 'Feature',
    properties: { age: Math.max(0, ts - s.t) / 1000 },
    geometry: { type: 'Point', coordinates: [s.lng, s.lat] },
  }));
  map.getSource('lightning').setData({ type: 'FeatureCollection', features });
  map.setLayoutProperty(
    'lightning-layer',
    'visibility',
    showLightning && strikes.length ? 'visible' : 'none',
  );
}

function ensureFloodImage() {
  if (map.hasImage('flood-mark')) return;
  const canvas = document.createElement('canvas');
  canvas.width = 24 * SHAPE_SCALE;
  canvas.height = 24 * SHAPE_SCALE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.scale(SHAPE_SCALE, SHAPE_SCALE);
  // Open wave strokes: black halo first, then white — same read as the lightning bolt.
  const waves = new Path2D(
    'M3 8c2.2-2 4.3-2 6.5 0s4.3 2 6.5 0 4.3-2 5 0M3 13c2.2-2 4.3-2 6.5 0s4.3 2 6.5 0 4.3-2 5 0M3 18c2.2-2 4.3-2 6.5 0s4.3 2 6.5 0 4.3-2 5 0',
  );
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.9)';
  ctx.lineWidth = 3.5;
  ctx.stroke(waves);
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 1.8;
  ctx.stroke(waves);
  map.addImage('flood-mark', ctx.getImageData(0, 0, canvas.width, canvas.height), {
    pixelRatio: SHAPE_SCALE,
  });
}

function addFloodLayers() {
  if (!map || map.getSource('flood-circles')) return;
  ensureFloodImage();
  map.addSource('flood-circles', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] },
  });
  map.addSource('flood-icons', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] },
  });
  map.addLayer({
    id: 'flood-circle-fill',
    type: 'fill',
    source: 'flood-circles',
    layout: { visibility: 'none' },
    paint: {
      'fill-color': '#fff',
      'fill-opacity': 0.2,
    },
  });
  map.addLayer({
    id: 'flood-circle-line',
    type: 'line',
    source: 'flood-circles',
    layout: { visibility: 'none', 'line-cap': 'butt', 'line-join': 'round' },
    paint: {
      'line-color': 'rgba(0, 0, 0, 0.9)',
      'line-width': 1.5,
      'line-dasharray': [2, 2],
      'line-opacity': 0.9,
    },
  });
  map.addLayer({
    id: 'flood-icon',
    type: 'symbol',
    source: 'flood-icons',
    layout: {
      'icon-image': 'flood-mark',
      'icon-anchor': 'center',
      'icon-allow-overlap': true,
      'icon-size': [
        'match',
        ['get', 'severity'],
        'Extreme',
        1.35,
        'Severe',
        1.15,
        'Moderate',
        1,
        'Minor',
        0.85,
        1,
      ],
      'text-field': ['get', 'areaDesc'],
      'text-font': ['Noto Sans Regular'],
      'text-size': 11,
      // Alternate sides so stacked nearby alerts don't print on top of each other.
      'text-anchor': [
        'match',
        ['get', 'labelSide'],
        'below',
        'top',
        'above',
        'bottom',
        'right',
        'left',
        'top',
      ],
      'text-offset': [
        'match',
        ['get', 'labelSide'],
        'below',
        ['literal', [0, 1.1]],
        'above',
        ['literal', [0, -1.1]],
        'right',
        ['literal', [1.1, 0]],
        'left',
        ['literal', [-1.1, 0]],
        ['literal', [0, 1.1]],
      ],
      'text-max-width': 14,
      'text-optional': true,
      'text-allow-overlap': false,
      'symbol-z-order': 'auto',
      // More severe alerts claim their label first in the collision pass.
      'symbol-sort-key': [
        'match',
        ['get', 'severity'],
        'Extreme',
        0,
        'Severe',
        1,
        'Moderate',
        2,
        'Minor',
        3,
        4,
      ],
    },
    paint: {
      'text-color': boundaryTextColor(),
      'text-halo-color': boundaryTextHalo(),
      'text-halo-width': 2,
    },
  });
  renderFloods();
}

function floodsAtTime(ts) {
  return floodAlerts.filter((a) => a.startsAt <= ts && (a.endsAt == null || a.endsAt > ts));
}

// Trim boilerplate so long street ranges stay readable and collide less.
function floodLabelText(areaDesc) {
  return (areaDesc || '')
    .replace(/^At\s+/i, '')
    .replace(/,\s*Singapore\s*$/i, '')
    .trim();
}

const FLOOD_LABEL_SIDES = ['below', 'above', 'right', 'left'];

function renderFloods() {
  if (!map || !map.getSource('flood-circles') || !map.getLayer('flood-icon')) return;
  const ts = allTimestamps.length ? new Date(allTimestamps[currentIndex]).getTime() : Date.now();
  const active = showFloods ? floodsAtTime(ts) : [];
  const circleFeatures = [];
  const iconFeatures = [];
  active.forEach((a, i) => {
    circleFeatures.push({
      type: 'Feature',
      properties: { id: a.id, severity: a.severity },
      geometry: circlePolygon(a.lng, a.lat, a.radiusKm),
    });
    iconFeatures.push({
      type: 'Feature',
      properties: {
        id: a.id,
        severity: a.severity,
        areaDesc: floodLabelText(a.areaDesc),
        labelSide: FLOOD_LABEL_SIDES[i % FLOOD_LABEL_SIDES.length],
      },
      geometry: { type: 'Point', coordinates: [a.lng, a.lat] },
    });
  });
  map.getSource('flood-circles').setData({ type: 'FeatureCollection', features: circleFeatures });
  map.getSource('flood-icons').setData({ type: 'FeatureCollection', features: iconFeatures });
  const visible = active.length ? 'visible' : 'none';
  map.setLayoutProperty('flood-circle-fill', 'visibility', visible);
  map.setLayoutProperty('flood-circle-line', 'visibility', visible);
  map.setLayoutProperty('flood-icon', 'visibility', visible);
}

// Particles draw with the 2D API onto an offscreen canvas (trails persist via destination-in
// fades); a custom layer uploads it as a texture so wind lives inside the map's layer stack.
const windCanvas = document.createElement('canvas');
const windCtx = windCanvas.getContext('2d');
const WIND_LAYER_ID = 'wind-layer';
const LAND_OUTLINE_LAYER_ID = 'land-outline';
const LAND_OUTLINE_INLAND_LAYER_ID = 'land-outline-inland';
let windProgram = null;
// The program belongs to one context; a restored context needs a fresh one.
let windGLContext = null;
let windTexture = null;
let windQuadBuffer = null;
let windAPos = 0;
let windUTex = 0;
let windNeedsUpload = false;
// CSS-pixel viewport size, cached for the per-frame loop (canvas is fixed at 100% × 100%).
let windViewW = 0;
let windViewH = 0;
const windMotionQuery = matchMedia('(prefers-reduced-motion: reduce)');
const WIND_KNOTS_TO_MS = 0.514444;
const WIND_SPEEDUP = 500;
const WIND_FADE = 0.93;
const WIND_MAX_PARTICLES = 3200;
const WIND_COLOR_BUCKETS = 14;
const windSample = { u: 0, v: 0, m: 0 };
const windPx = new Float32Array(WIND_MAX_PARTICLES);
const windPy = new Float32Array(WIND_MAX_PARTICLES);
const windSx = new Float32Array(WIND_MAX_PARTICLES);
const windSy = new Float32Array(WIND_MAX_PARTICLES);
const windAge = new Float32Array(WIND_MAX_PARTICLES);
const windLife = new Float32Array(WIND_MAX_PARTICLES);
const windBucketXY = Array.from(
  { length: WIND_COLOR_BUCKETS },
  () => new Float32Array(WIND_MAX_PARTICLES * 4),
);
const windBucketN = new Int32Array(WIND_COLOR_BUCKETS);
let windField = null;
let windStations = [];
let windSpawn = null;
let windLastT = 0;
let windClearNext = false;
let windParticleCount = 0;
let windDataAt = 0;
let windLoading = null;
let windPaletteTheme = null;
let windPalette = [];

function windBucketStyles() {
  const theme = resolvedTheme();
  if (windPaletteTheme === theme) return windPalette;
  windPaletteTheme = theme;
  // Achromatic ink ramp: monochrome streaks never collide with the radar's rainbow scale.
  const stops =
    theme === 'dark'
      ? ['#8a99a3', '#c2ced5', '#eef4f6', '#eef4f6']
      : ['#5b6e76', '#2f4149', '#0f2129', '#0a161c'];
  windPalette = [];
  for (let b = 0; b < WIND_COLOR_BUCKETS; b++) {
    const t = (b / (WIND_COLOR_BUCKETS - 1)) * (stops.length - 1);
    const i = Math.min(stops.length - 2, Math.floor(t));
    const f = t - i;
    const ca = parseInt(stops[i].slice(1), 16);
    const cb = parseInt(stops[i + 1].slice(1), 16);
    const mix = (shift) =>
      Math.round(((ca >> shift) & 255) + (((cb >> shift) & 255) - ((ca >> shift) & 255)) * f);
    windPalette.push(`rgb(${mix(16)}, ${mix(8)}, ${mix(0)})`);
  }
  return windPalette;
}

// `regional` widens the field to the whole 480 km radar square so ring-airport
// METARs cover the seas around Singapore; the default is the NEA-only island field.
function buildWindField(stations, { regional = false } = {}) {
  // IDW (p=3) over stations; mask is full within R0, zero past R1.
  const PAD = 0.25;
  let minLng = Infinity,
    maxLng = -Infinity,
    minLat = Infinity,
    maxLat = -Infinity;
  for (const s of stations) {
    if (s.lng < minLng) minLng = s.lng;
    if (s.lng > maxLng) maxLng = s.lng;
    if (s.lat < minLat) minLat = s.lat;
    if (s.lat > maxLat) maxLat = s.lat;
  }
  let R0, R1;
  if (regional) {
    // Ring airports sit ~150–500 km out: fade across the gaps so interpolation
    // fills them, and cover the full box (the hull alone stops at the outermost
    // airports, leaving the west/south corners empty).
    const bb = RADAR_BOUNDS[480];
    minLng = bb.upperLeft.longitude;
    maxLng = bb.lowerRight.longitude;
    minLat = bb.lowerRight.latitude;
    maxLat = bb.upperLeft.latitude;
    R0 = 0.5;
    R1 = 4.5;
  } else {
    minLng -= PAD;
    maxLng += PAD;
    minLat -= PAD;
    maxLat += PAD;
    R0 = 0.08;
    R1 = 0.22;
  }
  const nx = clamp(Math.round((maxLng - minLng) / 0.004), 48, 300);
  const ny = clamp(Math.round((maxLat - minLat) / 0.004), 48, 300);
  const dLng = (maxLng - minLng) / (nx - 1);
  const dLat = (maxLat - minLat) / (ny - 1);
  const u = new Float32Array(nx * ny);
  const v = new Float32Array(nx * ny);
  const m = new Float32Array(nx * ny);
  for (let j = 0; j < ny; j++) {
    const lat = minLat + j * dLat;
    for (let i = 0; i < nx; i++) {
      const lng = minLng + i * dLng;
      let wSum = 0,
        uSum = 0,
        vSum = 0,
        dMin = Infinity;
      for (let k = 0; k < stations.length; k++) {
        const s = stations[k];
        const dx = lng - s.lng;
        const dy = lat - s.lat;
        const d2 = dx * dx + dy * dy;
        if (d2 < dMin) dMin = d2;
        const w = 1 / (d2 * Math.sqrt(d2) + 1e-9);
        wSum += w;
        uSum += w * s.u;
        vSum += w * s.v;
      }
      const d = Math.sqrt(dMin);
      let mask = 1;
      if (d > R0) {
        const t = clamp((d - R0) / (R1 - R0), 0, 1);
        mask = 1 - t * t * (3 - 2 * t);
      }
      const idx = j * nx + i;
      u[idx] = (uSum / wSum) * mask;
      v[idx] = (vSum / wSum) * mask;
      m[idx] = mask;
    }
  }
  return { minLng, minLat, maxLng, maxLat, dLng, dLat, nx, ny, u, v, m };
}

function sampleWind(lng, lat) {
  const f = windField;
  if (!f) {
    windSample.u = windSample.v = windSample.m = 0;
    return windSample;
  }
  const gx = clamp((lng - f.minLng) / f.dLng, 0, f.nx - 1.0001);
  const gy = clamp((lat - f.minLat) / f.dLat, 0, f.ny - 1.0001);
  const x0 = gx | 0;
  const y0 = gy | 0;
  const fx = gx - x0;
  const fy = gy - y0;
  const i00 = y0 * f.nx + x0;
  const i10 = i00 + 1;
  const i01 = i00 + f.nx;
  const i11 = i01 + 1;
  const w00 = (1 - fx) * (1 - fy),
    w10 = fx * (1 - fy),
    w01 = (1 - fx) * fy,
    w11 = fx * fy;
  windSample.u = f.u[i00] * w00 + f.u[i10] * w10 + f.u[i01] * w01 + f.u[i11] * w11;
  windSample.v = f.v[i00] * w00 + f.v[i10] * w10 + f.v[i01] * w01 + f.v[i11] * w11;
  windSample.m = f.m[i00] * w00 + f.m[i10] * w10 + f.m[i01] * w01 + f.m[i11] * w11;
  return windSample;
}

function updateWindSpawn() {
  windSpawn = null;
  if (!map || !windField) return;
  const f = windField;
  const b = map.getBounds();
  const minLng = Math.max(b.getWest() - 0.05, f.minLng);
  const maxLng = Math.min(b.getEast() + 0.05, f.maxLng);
  const minLat = Math.max(b.getSouth() - 0.05, f.minLat);
  const maxLat = Math.min(b.getNorth() + 0.05, f.maxLat);
  if (maxLng > minLng && maxLat > minLat) windSpawn = { minLng, minLat, maxLng, maxLat };
  // Count follows the field's on-screen size (capped by viewport) so zooming out thins the cloud.
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (const corner of [
    [f.minLng, f.maxLat],
    [f.maxLng, f.maxLat],
    [f.maxLng, f.minLat],
    [f.minLng, f.minLat],
  ]) {
    const p = map.project(corner);
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const fieldPx = Math.max(0, maxX - minX) * Math.max(0, maxY - minY);
  const viewPx = window.innerWidth * window.innerHeight;
  const area = Math.min(viewPx, fieldPx);
  // Constant per-pixel density; below ~35k px of field on screen the count decays with it, so far zoom-outs fade to a speck instead of balling up.
  windParticleCount = clamp(
    Math.round(Math.max(area / 650, Math.min(350, area / 50))),
    25,
    WIND_MAX_PARTICLES,
  );
}

function respawnAllWind() {
  if (!windField) return;
  for (let i = 0; i < windParticleCount; i++) windRespawn(i);
}

function windRespawn(i) {
  const f = windField;
  if (!f) return;
  // Respawn inside the visible slice of the field so on-screen density stays zoom-independent.
  const box = windSpawn || f;
  let bestLng = box.minLng,
    bestLat = box.minLat,
    bestM = -1;
  for (let tries = 0; tries < 10; tries++) {
    const lng = box.minLng + Math.random() * (box.maxLng - box.minLng);
    const lat = box.minLat + Math.random() * (box.maxLat - box.minLat);
    const m = sampleWind(lng, lat).m;
    if (m > bestM) {
      bestM = m;
      bestLng = lng;
      bestLat = lat;
    }
    if (m > 0.06) break;
  }
  windPx[i] = bestLng;
  windPy[i] = bestLat;
  windAge[i] = -Math.random() * 1500;
  windLife[i] = 5000 + Math.random() * 4000;
  windSx[i] = NaN;
}

function windZoomBoost() {
  // Screen-speed compensation: geographic steps shrink with zoom, so at far zoom-outs
  // trails collapse into static-looking dots that read as map marks. Below the default
  // SG fit (zoom 10), double the exact 2^(10-zoom) compensation and lengthen the fade
  // tail so far zoom-outs show flowing streaks instead of dashes.
  const zoom = map.getZoom();
  return zoom >= 10 ? 1 : Math.min(2 ** (10 - zoom) * 2, 32);
}

function stepWind(now) {
  let dt = now - windLastT;
  windLastT = now;
  dt = clamp(dt, 4, 50);
  const w = windViewW;
  const h = windViewH;
  const zoomBoost = windZoomBoost();
  if (windClearNext) {
    windCtx.clearRect(0, 0, w, h);
    windClearNext = false;
  } else {
    windCtx.globalCompositeOperation = 'destination-in';
    windCtx.fillStyle = `rgba(0, 0, 0, ${zoomBoost > 1 ? 0.95 : WIND_FADE})`;
    windCtx.fillRect(0, 0, w, h);
    windCtx.globalCompositeOperation = 'source-over';
  }
  windBucketN.fill(0);
  const step = (dt / 1000) * WIND_SPEEDUP * zoomBoost;
  for (let i = 0; i < windParticleCount; i++) {
    windAge[i] += dt;
    if (windAge[i] > windLife[i]) {
      windRespawn(i);
      continue;
    }
    const lng = windPx[i];
    const lat = windPy[i];
    sampleWind(lng, lat);
    if (windSample.m < 0.03) {
      windRespawn(i);
      continue;
    }
    const u = windSample.u;
    const v = windSample.v;
    const nLng = lng + (u * step) / (111320 * Math.cos((lat * Math.PI) / 180));
    const nLat = lat + (v * step) / 110540;
    windPx[i] = nLng;
    windPy[i] = nLat;
    const p = map.project([nLng, nLat]);
    const x0 = windSx[i];
    if (x0 === x0) {
      let b = Math.round(Math.sqrt(u * u + v * v) / WIND_KNOTS_TO_MS / 1.6);
      if (b >= WIND_COLOR_BUCKETS) b = WIND_COLOR_BUCKETS - 1;
      else if (b < 0) b = 0;
      const n = windBucketN[b];
      const seg = windBucketXY[b];
      const o = n * 4;
      seg[o] = x0;
      seg[o + 1] = windSy[i];
      seg[o + 2] = p.x;
      seg[o + 3] = p.y;
      windBucketN[b] = n + 1;
    }
    if (p.x < -80 || p.y < -80 || p.x > w + 80 || p.y > h + 80) {
      windAge[i] += 400;
      windSx[i] = NaN;
    } else {
      windSx[i] = p.x;
      windSy[i] = p.y;
    }
  }
  const palette = windBucketStyles();
  windCtx.globalAlpha = 0.8;
  windCtx.lineWidth = 2.4;
  windCtx.lineCap = 'round';
  for (let b = 0; b < WIND_COLOR_BUCKETS; b++) {
    const n = windBucketN[b];
    if (!n) continue;
    const seg = windBucketXY[b];
    windCtx.strokeStyle = palette[b];
    windCtx.beginPath();
    for (let k = 0; k < n; k++) {
      const o = k * 4;
      windCtx.moveTo(seg[o], seg[o + 1]);
      windCtx.lineTo(seg[o + 2], seg[o + 3]);
    }
    windCtx.stroke();
  }
  windCtx.globalAlpha = 1;
}

// Stationary km/h readouts: outline-only text, rotated to the local flow direction.
// Each reads its own station observation — never the interpolated field — so the
// number and angle are exactly what that station reported, like the NEA ones.
const WIND_MS_TO_KMH = 3.6;
const windLabels = [];
let windLabelRaf = 0;
let windLabelSignature = '';

function clearWindLabels() {
  if (windLabelRaf) {
    cancelAnimationFrame(windLabelRaf);
    windLabelRaf = 0;
  }
  for (const L of windLabels) L.marker.remove();
  windLabels.length = 0;
  windLabelSignature = '';
}

function windLabelEl() {
  const wrap = document.createElement('div');
  wrap.className = 'wind-label';
  return { wrap, text: wrap };
}

function tickWindLabelRots() {
  windLabelRaf = 0;
  let moving = false;
  for (const L of windLabels) {
    const d = L.rotTarget - L.rot;
    if (Math.abs(d) < 0.15) {
      L.rot = L.rotTarget;
    } else {
      L.rot += d * 0.12;
      moving = true;
    }
    L.marker.setRotation(L.rot);
  }
  if (moving) windLabelRaf = requestAnimationFrame(tickWindLabelRots);
}

function updateWindLabelReadout(L) {
  // The station's own u/v: station observations are not interpolated or smoothed.
  const u = L.station.u;
  const v = L.station.v;
  const kmh = Math.round(Math.hypot(u, v) * WIND_MS_TO_KMH);
  const label = `${kmh}km/h`;
  L.text.textContent = label;
  L.text.dataset.text = label;
  L.marker.getElement().title = `${kmh} km/h`;
  // 10 km/h → 3s sweep; pace scales with strength (floor 1.5s, ceiling 8s).
  // Only touch duration when speed changes — otherwise the animation restarts.
  if (kmh !== L.speedKmh) {
    L.speedKmh = kmh;
    const shimmerSec = clamp(30 / Math.max(kmh, 1), 1.5, 8);
    L.text.style.setProperty('--wind-shimmer-sec', `${shimmerSec.toFixed(2)}s`);
  }
  // Align to travel direction, then flip 180° if that would leave the text upside-down.
  // When flipped, reverse the shimmer so the glint still travels with the wind.
  // Calm has no direction to show, so it stays upright instead of pointing at noise.
  let rot = u === 0 && v === 0 ? 0 : (-Math.atan2(v, u) * 180) / Math.PI;
  let flip = false;
  while (rot > 90) {
    rot -= 180;
    flip = !flip;
  }
  while (rot < -90) {
    rot += 180;
    flip = !flip;
  }
  L.text.classList.toggle('wind-label-rev', flip);
  // Ease along the shortest arc so a field refresh does not snap the angle.
  if (L.rot == null) {
    L.rot = rot;
    L.rotTarget = rot;
    L.marker.setRotation(rot);
    return;
  }
  let d = rot - L.rot;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  L.rotTarget = L.rot + d;
  if (!windLabelRaf && !windMotionQuery.matches) {
    windLabelRaf = requestAnimationFrame(tickWindLabelRots);
  } else if (windMotionQuery.matches) {
    L.rot = L.rotTarget;
    L.marker.setRotation(L.rot);
  }
}

function addWindLabel(station) {
  const { wrap, text } = windLabelEl();
  // setLngLat before addTo — Marker._update reads _lngLat on insert.
  const marker = new maplibregl.Marker({
    element: wrap,
    anchor: 'center',
    rotationAlignment: 'map',
    pitchAlignment: 'map',
  })
    .setLngLat([station.lng, station.lat])
    .addTo(map);
  const L = { marker, text, station, speedKmh: -1, rot: null, rotTarget: null };
  updateWindLabelReadout(L);
  windLabels.push(L);
}

// Identity, not count: a swap of stations at equal count must still rebuild.
function windStationSignature() {
  return windStations.map((s) => s.id ?? `${s.lng},${s.lat}`).join('|');
}

function ensureWindLabels() {
  if (!showWind || !map || !windField || !windStations.length) {
    clearWindLabels();
    return;
  }
  // One label per station (NEA island network plus the regional ring airports).
  const signature = windStationSignature();
  if (signature === windLabelSignature) {
    for (let i = 0; i < windLabels.length; i++) {
      windLabels[i].station = windStations[i];
      updateWindLabelReadout(windLabels[i]);
    }
    return;
  }
  clearWindLabels();
  windLabelSignature = signature;
  for (const s of windStations) addWindLabel(s);
}

function renderWindLabelsStatic() {
  ensureWindLabels();
}

function renderWindStatic() {
  sizeWindCanvas();
  const w = windViewW;
  const h = windViewH;
  windCtx.clearRect(0, 0, w, h);
  renderWindLabelsStatic();
  if (!windField || !map) return;
  const palette = windBucketStyles();
  windCtx.globalAlpha = 0.5;
  windCtx.lineWidth = 2;
  windCtx.lineCap = 'round';
  // Fixed segment budget so big viewports don't block for hundreds of ms in one task;
  // streamline extent stays constant, only sampling gets coarser.
  const steps = clamp(Math.round(32000 / windParticleCount), 15, 110);
  // Same screen-speed compensation as stepWind so static streamlines stay readable zoomed out.
  const step = (0.04 * WIND_SPEEDUP * 110 * windZoomBoost()) / steps;
  for (let i = 0; i < windParticleCount; i++) {
    windRespawn(i);
    let lng = windPx[i];
    let lat = windPy[i];
    sampleWind(lng, lat);
    if (windSample.m < 0.03) continue;
    let b = Math.round(
      Math.sqrt(windSample.u * windSample.u + windSample.v * windSample.v) / WIND_KNOTS_TO_MS / 1.6,
    );
    b = clamp(b, 0, WIND_COLOR_BUCKETS - 1);
    windCtx.strokeStyle = palette[b];
    windCtx.beginPath();
    let p = map.project([lng, lat]);
    windCtx.moveTo(p.x, p.y);
    for (let s = 0; s < steps; s++) {
      sampleWind(lng, lat);
      if (windSample.m < 0.03) break;
      lng += (windSample.u * step) / (111320 * Math.cos((lat * Math.PI) / 180));
      lat += (windSample.v * step) / 110540;
      p = map.project([lng, lat]);
      windCtx.lineTo(p.x, p.y);
    }
    windCtx.stroke();
  }
  windCtx.globalAlpha = 1;
  windNeedsUpload = true;
  // The map may be idle (no camera motion), so nudge one repaint to show the static render.
  if (map && map.getLayer(WIND_LAYER_ID)) map.triggerRepaint();
}

function sizeWindCanvas() {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = window.innerWidth;
  const h = window.innerHeight;
  windViewW = w;
  windViewH = h;
  const bw = Math.round(w * dpr);
  const bh = Math.round(h * dpr);
  if (windCanvas.width !== bw || windCanvas.height !== bh) {
    windCanvas.width = bw;
    windCanvas.height = bh;
  }
  windCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  windParticleCount = clamp(Math.round((w * h) / 650), 500, WIND_MAX_PARTICLES);
}

const WIND_VERT = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;
const WIND_FRAG = `
precision mediump float;
uniform sampler2D u_tex;
varying vec2 v_uv;
void main() {
  vec4 c = texture2D(u_tex, v_uv);
  gl_FragColor = vec4(c.rgb * c.a, c.a);
}
`;

function initWindGL(gl) {
  if (windProgram && windGLContext === gl) return;
  const compile = (type, src) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    return shader;
  };
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl.VERTEX_SHADER, WIND_VERT));
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, WIND_FRAG));
  gl.linkProgram(program);
  windProgram = program;
  windAPos = gl.getAttribLocation(program, 'a_pos');
  windUTex = gl.getUniformLocation(program, 'u_tex');
  windQuadBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, windQuadBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  windTexture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, windTexture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  windGLContext = gl;
}

function compositeWind(gl) {
  const mapCanvas = map.getCanvas();
  if (!mapCanvas.width || !mapCanvas.height) return;
  const prevViewport = gl.getParameter(gl.VIEWPORT);
  const prevDepth = gl.isEnabled(gl.DEPTH_TEST);
  const prevBlend = gl.isEnabled(gl.BLEND);
  gl.viewport(0, 0, mapCanvas.width, mapCanvas.height);
  gl.disable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
  // Canvas2D strokes are straight alpha; premultiply here so blending matches source-over.
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.useProgram(windProgram);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, windTexture);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, windCanvas);
  gl.uniform1i(windUTex, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, windQuadBuffer);
  gl.enableVertexAttribArray(windAPos);
  gl.vertexAttribPointer(windAPos, 2, gl.FLOAT, false, 0, 0);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  gl.disableVertexAttribArray(windAPos);
  gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
  if (prevDepth) gl.enable(gl.DEPTH_TEST);
  if (!prevBlend) gl.disable(gl.BLEND);
}

const windCustomLayer = {
  id: WIND_LAYER_ID,
  type: 'custom',
  renderingMode: '2d',
  onAdd(map, gl) {
    initWindGL(gl);
  },
  render(gl) {
    if (!showWind || !windField || !windProgram) return;
    if (windMotionQuery.matches) {
      // Frames repaint from scratch, so keep compositing; only re-upload when redrawn.
      windNeedsUpload = false;
    } else {
      stepWind(performance.now());
      map.triggerRepaint();
    }
    compositeWind(gl);
  },
};

function addWindLayer() {
  if (!map || !styleReady) return;
  // setStyle() preserves custom layers but re-inserts them mid-stack; re-add above the rasters.
  if (map.getLayer(WIND_LAYER_ID)) map.removeLayer(WIND_LAYER_ID);
  map.addLayer(windCustomLayer);
  map.setLayoutProperty(WIND_LAYER_ID, 'visibility', showWind ? 'visible' : 'none');
}

function startWindLoop() {
  if (!showWind || !map || !map.getLayer(WIND_LAYER_ID)) return;
  if (windMotionQuery.matches) {
    renderWindStatic();
    return;
  }
  ensureWindLabels();
  windLastT = performance.now();
  map.triggerRepaint();
}

function setWindOverlay(on) {
  const hasLayer = !!map?.getLayer(WIND_LAYER_ID);
  refreshAttribution();
  if (on) {
    sizeWindCanvas();
    for (let i = 0; i < WIND_MAX_PARTICLES; i++) windSx[i] = NaN;
    if (hasLayer) {
      map.setLayoutProperty(WIND_LAYER_ID, 'visibility', 'visible');
      startWindLoop();
    }
    loadWind();
    if (windField) ensureWindLabels();
  } else {
    if (hasLayer) map.setLayoutProperty(WIND_LAYER_ID, 'visibility', 'none');
    windCtx.clearRect(0, 0, windCanvas.width, windCanvas.height);
    windNeedsUpload = false;
    clearWindLabels();
  }
}

function windInvalidateScreen() {
  if (!showWind) return;
  updateWindSpawn();
  if (windMotionQuery.matches) {
    windCtx.clearRect(0, 0, windViewW, windViewH);
    return;
  }
  windClearNext = true;
  for (let i = 0; i < windParticleCount; i++) windSx[i] = NaN;
}

async function loadWind({ forNowcast = false, forTemp = false } = {}) {
  // Display, nowcast, and feels-like each need the field; only the overlay renders.
  if (
    (!showWind && !forNowcast && !forTemp && !showTemp) ||
    (windField && Date.now() - windDataAt < 4 * 60 * 1000)
  ) {
    // Fresh cache or hidden tab: the map's animation chain may have stalled, so nudge a frame.
    if (showWind && !windMotionQuery.matches && map?.getLayer(WIND_LAYER_ID)) map.triggerRepaint();
    return;
  }
  if (windLoading) return windLoading;
  const run = (async () => {
    setBusy(true);
    try {
      const speedUrl = apiURL('/wind-speed');
      const dirUrl = apiURL('/wind-direction');
      const agedFetch = (url) => apiFetch(url, { maxAgeMs: API_CACHE_TTL });
      const regionalUrl = apiURL('/wind-regional');
      const [speedJson, dirJson, regionalJson] = await Promise.all([
        agedFetch(speedUrl),
        agedFetch(dirUrl),
        // Optional regional ring: no retries, so an outage can't stall the wind load.
        apiFetch(regionalUrl, { maxAgeMs: API_CACHE_TTL, retries: 0 }).catch(() => null),
      ]);
      assertApiOk(speedJson, speedUrl);
      assertApiOk(dirJson, dirUrl);
      const speedByStation = new Map();
      for (const r of speedJson.data.readings?.[0]?.data || [])
        speedByStation.set(r.stationId, r.value);
      const dirByStation = new Map();
      for (const r of dirJson.data.readings?.[0]?.data || [])
        dirByStation.set(r.stationId, r.value);
      const neaStations = [];
      for (const s of speedJson.data.stations || []) {
        const knots = speedByStation.get(s.id);
        const dir = dirByStation.get(s.id);
        if (!s.location || knots == null || dir == null) continue;
        const speedMs = knots * WIND_KNOTS_TO_MS;
        // Readings report meteorological "from" direction; particles flow the opposite way.
        const toRad = ((dir + 180) * Math.PI) / 180;
        neaStations.push({
          id: s.id,
          lng: s.location.longitude,
          lat: s.location.latitude,
          // A calm reading has no direction; keep it an exact zero vector.
          u: speedMs === 0 ? 0 : speedMs * Math.sin(toRad),
          v: speedMs === 0 ? 0 : speedMs * Math.cos(toRad),
        });
      }
      if (neaStations.length < 3) throw new Error('Insufficient wind stations');
      const regional = [];
      for (const s of regionalJson?.code === 0 ? regionalJson.data.stations || [] : []) {
        if (!Number.isFinite(s.lat) || !Number.isFinite(s.lng) || !Number.isFinite(s.spd)) continue;
        // A speed with no direction is unplaceable; never invent one.
        if (s.spd > 0 && (s.dir == null || !Number.isFinite(Number(s.dir)))) continue;
        const speedMs = s.spd * WIND_KNOTS_TO_MS;
        const toRad = ((Number(s.dir ?? 0) + 180) * Math.PI) / 180;
        regional.push({
          id: s.id,
          lng: s.lng,
          lat: s.lat,
          u: speedMs === 0 ? 0 : speedMs * Math.sin(toRad),
          v: speedMs === 0 ? 0 : speedMs * Math.cos(toRad),
        });
      }
      windStations = regional.length ? neaStations.concat(regional) : neaStations;
      // One field for everything: the nowcast samples it across the whole 70 km
      // frame, so ring METARs must reach the frame edges, not just Singapore.
      windField = buildWindField(windStations, { regional: regional.length > 0 });
      windDataAt = Date.now();
      if (showTemp) recomputeTempFeels();
      if (showWind) {
        updateWindSpawn();
        if (windMotionQuery.matches) renderWindStatic();
        else {
          ensureWindLabels();
          if (map?.getLayer(WIND_LAYER_ID)) map.triggerRepaint();
        }
      }
    } finally {
      setBusy(false);
    }
  })();
  windLoading = run;
  try {
    await run;
  } catch (e) {
    console.error('Wind fetch error:', e);
    if (showWind) showToast('Wind data unavailable');
  } finally {
    windLoading = null;
  }
}

window.addEventListener('resize', () => {
  computeTickMidpoints();
  positionEndpointLabels();
  updateScanForecast();
  if (!showWind) return;
  sizeWindCanvas();
  if (windMotionQuery.matches) renderWindStatic();
  else {
    windClearNext = true;
    clearWindLabels();
    ensureWindLabels();
  }
});
windMotionQuery.addEventListener('change', () => {
  if (showWind) startWindLoop();
});

// Warm frames around the current slot so timeline scrubbing doesn't wait on the network.
function prefetchFrames(index) {
  const lo = Math.max(0, index - 3);
  const hi = Math.min(allTimestamps.length - 1, index + 3);
  for (let i = lo; i <= hi; i++) {
    const slotMs = new Date(allTimestamps[i]).getTime();
    for (const range of RANGES) {
      const frame = framesMap[range]?.get(slotMs);
      if (!frame || failedImageActive(frame.url)) continue;
      (smoothRadar ? prepareDisplayData(range, frame) : prepareFrameImage(range, frame)).catch(
        () => {},
      );
    }
  }
}

function showFrame(index) {
  if (!allTimestamps.length) return;
  currentIndex = index;
  const slotMs = new Date(allTimestamps[index]).getTime();
  if (showClouds) {
    clearTimeout(cloudSeek);
    cloudSeek = setTimeout(renderClouds, 90);
  }
  // A frame the map has lost while its key still matches would short-circuit the
  // re-apply below, so drop it here rather than waiting for the watchdog.
  forgetLostFrames('frame');

  // Apply every range before recomputing the hatch. RANGES runs 480 → 240 →
  // 70; at a forecast slot 480/240 have no frame and hide() immediately,
  // which used to recompute availability while 70 still held the previous
  // slot's key — so 70 briefly counted as "no radar" and got hatched.
  radarAvailabilityDeferred = true;
  try {
    for (const range of RANGES) {
      applyRadarFrame(range, framesMap[range]?.get(slotMs), slotMs);
    }
  } finally {
    radarAvailabilityDeferred = false;
  }
  renderLightning();
  renderFloods();
  updateBoundaryAvailability();
  prefetchFrames(index);

  updateSliderUI(index);
  updateRainSummary();
}

// One-line "where is it raining" summary sampled from the 70km radar canvas.
// Areas are URA Master Plan 2025 planning areas, so many hits collapse to
// region terms.
const REGION_LABELS = {
  north: 'north',
  'north-east': 'north-east',
  east: 'east',
  west: 'west',
  central: 'central',
};
const MIN_COMPONENT_PIXELS = 4;
const LEVEL_WORDS = { 1: 'Light', 2: 'Moderate', 3: 'Heavy' };
const NOWCAST_SIZE = 480;
const NOWCAST_FRAMES = 5;
const NOWCAST_DECAY = 0.92;
const NOWCAST_GROWTH_MAX = 0.3;
const NOWCAST_MATCH_DISTANCE = 40;
const NOWCAST_MATCH_OVERLAP = 0.3;
const NOWCAST_SHEET_PIXELS = 4000;
const NOWCAST_SHEET_SIGMA = 8;
const NOWCAST_FIT_MAX_AGE = 60 * 60 * 1000;
const NOWCAST_FIT_MAX_SAMPLES = 120;
// Live timeline fallback: the pass yields to the UI, so a stalled one must not own it.
const NOWCAST_REDRAW_DEADLINE_MS = 4000;
// ~290 m/px on the 70km canvas, so 4 px ≈ 1.2 km. Keep this below a typical
// 5-min displacement (~8 px at 30 km/h) or no-motion persistence scores as
// well as advection and the metric can't tell members apart.
const NOWCAST_FIT_POOL = 4;
const NOWCAST_FIT_MIN_PIXELS = 50;
const NOWCAST_SCORES_KEY = 'sgwr-nowcast-scores';
// ~6 h of scored frames: up to 3 records (+5/+10/+15) per 5-min frame.
const NOWCAST_SCORES_MAX = 6 * 12 * 3;
// Bump when the forecast logic changes so nowcastScores() doesn't average
// old and new behaviour. v1 = pre edge/dense/decay changes (no `v` field).
const NOWCAST_SCORE_VERSION = 3;
// Rolling fit samples: {slot, model, persistence}, one per live 70km slot.
const nowcastFitSamples = [];
// Forecasts awaiting verification, keyed `${targetSlot}:${lead}`.
const nowcastPending = new Map();

// The scale bar in the masthead is the palette the radar images are quantized to;
// map a pixel back to its position on that ramp to classify intensity.
let radarScaleStopsCache = null;
function radarScaleStops() {
  if (radarScaleStopsCache) return radarScaleStopsCache;
  const bg = getComputedStyle(document.querySelector('.scale-gradient')).backgroundImage;
  const stops = [];
  const re = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)[^)]*\)\s+([\d.]+)%/g;
  let m;
  while ((m = re.exec(bg))) {
    stops.push([parseFloat(m[4]) / 100, [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3])]]);
  }
  radarScaleStopsCache = stops;
  return stops;
}

const rainLevelCache = new Map();
function rainLevelForColor(r, g, b) {
  const key = (r << 16) | (g << 8) | b;
  if (rainLevelCache.has(key)) return rainLevelCache.get(key);
  let level = 0;
  // Rain palette colors are fully saturated; background/land pixels are near-grey.
  const sat = Math.max(r, g, b) - Math.min(r, g, b);
  if (sat >= 40) {
    let best = Infinity;
    let t = 0;
    for (const [stop, [sr, sg, sb]] of radarScaleStops()) {
      const dr = r - sr;
      const dg = g - sg;
      const db = b - sb;
      const d = dr * dr + dg * dg + db * db;
      if (d < best) {
        best = d;
        t = stop;
      }
    }
    // Cyan/green = light, yellow = moderate, orange/red/magenta = heavy.
    if (t >= 0.667) level = 3;
    else if (t >= 0.485) level = 2;
    else level = 1;
  }
  rainLevelCache.set(key, level);
  return level;
}

// Attribute every rainy pixel to its planning area via a pre-computed pixel map.
// SG_RAIN_PIXELS (rain-pixels.json) is a flat array of delta-encoded
// [pixelDelta, areaIdx] pairs for the 70 km radar canvas. Decode it once into
// packed pixel and area IDs; each frame then does direct lookups with no
// per-pixel lat/lng conversion, boundary check, or distance calculation.
const SG_RAIN_PIXEL_DATA = (() => {
  const src = SG_RAIN_PIXELS;
  const pixels = new Uint32Array(src.length / 2);
  let key = 0;
  for (let i = 0; i < src.length; i += 2) {
    key += src[i];
    pixels[i / 2] = src[i + 1] * 262144 + key;
  }
  return pixels;
})();
const RAIN_PIXEL_KEY_MASK = (1 << 18) - 1;
const SG_RAIN_PIXEL_AREAS = (() => {
  const areas = new Uint8Array(480 * 480);
  for (const packed of SG_RAIN_PIXEL_DATA) {
    areas[packed & RAIN_PIXEL_KEY_MASK] = (packed >>> 18) + 1;
  }
  return areas;
})();
const RAIN_PIXEL_COUNT = SG_RAIN_PIXEL_DATA.length;
const rainState = new Uint8Array(480 * 480);
const rainMembers = new Uint32Array(480 * 480);
function analyzeRainCells(canvas, fullFrame = false) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  const data = ctx.getImageData(0, 0, W, H).data;
  const cells = [];
  // State 1-3 is unvisited rain by level, 4-6 is visited noise, and 7-9 is
  // accepted component rain by level.
  const state = rainState;
  state.fill(0);
  if (fullFrame) {
    for (let k = 0; k < 480 * 480; k++) {
      const pi = k * 4;
      const lvl = rainLevelForColor(data[pi], data[pi + 1], data[pi + 2]);
      if (lvl) state[k] = lvl;
    }
  } else {
    for (let i = 0; i < SG_RAIN_PIXEL_DATA.length; i++) {
      const packed = SG_RAIN_PIXEL_DATA[i];
      const k = packed & RAIN_PIXEL_KEY_MASK;
      const pi = k * 4;
      const lvl = rainLevelForColor(data[pi], data[pi + 1], data[pi + 2]);
      if (lvl) state[k] = lvl;
    }
  }
  // Pass 2: 4-connected flood fill. A component is accepted when it covers
  // at least four orthogonally adjacent pixels; anything smaller is noise.
  const members = rainMembers;
  const seedCount = fullFrame ? 480 * 480 : RAIN_PIXEL_COUNT;
  for (let si = 0; si < seedCount; si++) {
    const seed = fullFrame ? si : SG_RAIN_PIXEL_DATA[si] & RAIN_PIXEL_KEY_MASK;
    if (state[seed] < 1 || state[seed] > 3) continue;
    let memberCount = 1;
    members[0] = seed;
    state[seed] += 3;
    let head = 0;
    while (head < memberCount) {
      const k = members[head++];
      const x = k % W;
      const y = (k - x) / W;
      const left = x > 0 ? k - 1 : -1;
      const right = x + 1 < W ? k + 1 : -1;
      const above = y > 0 ? k - W : -1;
      const below = y + 1 < H ? k + W : -1;
      const area = fullFrame ? 1 : SG_RAIN_PIXEL_AREAS[seed];
      if (
        left >= 0 &&
        state[left] >= 1 &&
        state[left] <= 3 &&
        (fullFrame || SG_RAIN_PIXEL_AREAS[left] === area)
      ) {
        state[left] += 3;
        members[memberCount++] = left;
      }
      if (
        right >= 0 &&
        state[right] >= 1 &&
        state[right] <= 3 &&
        (fullFrame || SG_RAIN_PIXEL_AREAS[right] === area)
      ) {
        state[right] += 3;
        members[memberCount++] = right;
      }
      if (
        above >= 0 &&
        state[above] >= 1 &&
        state[above] <= 3 &&
        (fullFrame || SG_RAIN_PIXEL_AREAS[above] === area)
      ) {
        state[above] += 3;
        members[memberCount++] = above;
      }
      if (
        below >= 0 &&
        state[below] >= 1 &&
        state[below] <= 3 &&
        (fullFrame || SG_RAIN_PIXEL_AREAS[below] === area)
      ) {
        state[below] += 3;
        members[memberCount++] = below;
      }
    }
    if (memberCount >= MIN_COMPONENT_PIXELS) {
      const pixels = new Uint32Array(memberCount);
      const levels = new Uint8Array(memberCount);
      let sumX = 0;
      let sumY = 0;
      let totalLevel = 0;
      let edge = false;
      for (let m = 0; m < memberCount; m++) {
        const pixel = members[m];
        const level = state[pixel] - 3;
        const x = pixel % W;
        const y = (pixel - x) / W;
        if (x <= 1 || y <= 1 || x >= W - 2 || y >= H - 2) edge = true;
        pixels[m] = pixel;
        levels[m] = level;
        sumX += x;
        sumY += y;
        totalLevel += level;
        state[pixel] += 3;
      }
      cells.push({
        pixels,
        levels,
        area: fullFrame ? -1 : SG_RAIN_PIXEL_AREAS[seed] - 1,
        centroidX: sumX / memberCount,
        centroidY: sumY / memberCount,
        totalLevel,
        mass: totalLevel,
        // Cut by the radar frame: its centroid shifts as more of it enters or
        // leaves view, so its centroid motion and mass trend are fake.
        edge,
      });
    }
  }
  return cells;
}

function analyzeRadar(canvas) {
  const areas = SINGAPORE_AREAS.map(([name, region]) => ({
    name,
    region,
    counts: [0, 0, 0, 0],
  }));
  for (const cell of analyzeRainCells(canvas)) {
    const counts = areas[cell.area].counts;
    for (const level of cell.levels) counts[level]++;
  }
  const rainyAreas = [];
  for (const a of areas) {
    const total = a.counts[1] + a.counts[2] + a.counts[3];
    if (!total) continue;
    const hit = { name: a.name, region: a.region, counts: a.counts, area: total };
    rainyAreas.push(hit);
  }
  return rainyAreas;
}

function cellOverlap(source, targetPixels, targetCount, dx, dy) {
  let overlap = 0;
  for (const pixel of source.pixels) {
    const x = pixel % NOWCAST_SIZE;
    const y = (pixel - x) / NOWCAST_SIZE;
    const tx = x + Math.round(dx);
    const ty = y + Math.round(dy);
    if (tx >= 0 && tx < NOWCAST_SIZE && ty >= 0 && ty < NOWCAST_SIZE) {
      if (targetPixels.has(ty * NOWCAST_SIZE + tx)) overlap++;
    }
  }
  return overlap / Math.min(source.pixels.length, targetCount);
}

function pairCells(source, target) {
  const targetSets = target.map((cell) => new Set(cell.pixels));
  const candidates = [];
  for (let si = 0; si < source.length; si++) {
    for (let ti = 0; ti < target.length; ti++) {
      const a = source[si];
      const b = target[ti];
      const dx = b.centroidX - a.centroidX;
      const dy = b.centroidY - a.centroidY;
      const distance = Math.hypot(dx, dy);
      if (distance > NOWCAST_MATCH_DISTANCE) continue;
      const overlap = cellOverlap(a, targetSets[ti], b.pixels.length, dx, dy);
      if (overlap < NOWCAST_MATCH_OVERLAP && distance > 12) continue;
      candidates.push({ si, ti, dx, dy, distance, overlap, edge: a.edge || b.edge });
    }
  }
  candidates.sort((a, b) => b.overlap - a.overlap || a.distance - b.distance);
  const usedSource = new Set();
  const usedTarget = new Set();
  const pairs = [];
  for (const candidate of candidates) {
    if (usedSource.has(candidate.si) || usedTarget.has(candidate.ti)) continue;
    usedSource.add(candidate.si);
    usedTarget.add(candidate.ti);
    pairs.push(candidate);
  }
  return pairs;
}

// Links cells backwards through frame pairs so each current cell gets a
// lineage of per-step displacements and masses. Displacement stats come from
// the median of up to NOWCAST_FRAMES - 1 deltas instead of a single pair, and
// growth is a clamped exponential rate over the lineage's mass history.
function trackCells(lineageCells) {
  const frameCount = lineageCells.length;
  const pairs = [];
  for (let f = 1; f < frameCount; f++) pairs.push(pairCells(lineageCells[f - 1], lineageCells[f]));
  // lineage[ci] holds {cellIndex, frameIndex} entries ordered oldest -> newest.
  const lineages = [];
  const tracks = new Map();
  for (let ci = 0; ci < lineageCells[frameCount - 1].length; ci++) {
    const lineage = [{ cellIndex: ci, frameIndex: frameCount - 1 }];
    let cursor = ci;
    for (let f = pairs.length - 1; f >= 0; f--) {
      const pair = pairs[f].find((p) => p.ti === cursor);
      if (!pair) break;
      cursor = pair.si;
      lineage.push({ cellIndex: cursor, frameIndex: f });
    }
    lineage.reverse();
    lineages.push(lineage);
    const deltas = [];
    const masses = [
      {
        mass: lineageCells[lineage[0].frameIndex][lineage[0].cellIndex].mass,
        frameIndex: lineage[0].frameIndex,
      },
    ];
    for (let e = 1; e < lineage.length; e++) {
      const frameIndex = lineage[e].frameIndex;
      const pair = pairs[frameIndex - 1].find((p) => p.ti === lineage[e].cellIndex);
      if (pair && !pair.edge) deltas.push({ dx: pair.dx, dy: pair.dy });
      masses.push({
        mass: lineageCells[frameIndex][lineage[e].cellIndex].mass,
        frameIndex,
      });
    }
    const dxs = deltas.map((d) => d.dx).sort((a, b) => a - b);
    const dys = deltas.map((d) => d.dy).sort((a, b) => a - b);
    const mid = dxs.length >> 1;
    const medianDx = dxs.length
      ? dxs.length % 2
        ? dxs[mid]
        : (dxs[mid - 1] + dxs[mid]) / 2
      : null;
    const medianDy = dys.length
      ? dys.length % 2
        ? dys[mid]
        : (dys[mid - 1] + dys[mid]) / 2
      : null;
    const median = medianDx == null ? null : { dx: medianDx, dy: medianDy };
    let sigma = 0;
    if (median) {
      for (const d of deltas)
        sigma = Math.max(sigma, Math.hypot(d.dx - median.dx, d.dy - median.dy));
    }
    // Growth: exponential mass rate per 5-min step over the lineage, clamped.
    const first = masses[0];
    const last = masses[masses.length - 1];
    let growth = 0;
    const touchesEdge = lineage.some((e) => lineageCells[e.frameIndex][e.cellIndex].edge);
    if (
      !touchesEdge &&
      first &&
      last.mass > 0 &&
      first.mass > 0 &&
      last.frameIndex > first.frameIndex
    ) {
      growth = Math.log(last.mass / first.mass) / (last.frameIndex - first.frameIndex);
      growth = clamp(growth, -NOWCAST_GROWTH_MAX, NOWCAST_GROWTH_MAX);
    }
    tracks.set(ci, {
      median,
      sigma,
      growth,
      matchedPrevious: deltas.length > 0,
    });
  }
  return { tracks, pairs };
}

function pixelLngLat(pixel) {
  const x = pixel % NOWCAST_SIZE;
  const y = (pixel - x) / NOWCAST_SIZE;
  const bb = RADAR_BOUNDS[70];
  return {
    lng:
      bb.upperLeft.longitude +
      ((x + 0.5) / NOWCAST_SIZE) * (bb.lowerRight.longitude - bb.upperLeft.longitude),
    lat:
      bb.upperLeft.latitude -
      ((y + 0.5) / NOWCAST_SIZE) * (bb.upperLeft.latitude - bb.lowerRight.latitude),
  };
}

function windDisplacement(pixel, steps) {
  const { lng, lat } = pixelLngLat(pixel);
  // Callers iterate 70 km frame pixels only, so the regional field is sampled
  // exactly where the nowcast runs — never beyond the frame.
  const w = sampleWind(lng, lat);
  return {
    // Station-coverage mask (0 away from every station); u/v are already scaled by it.
    m: w.m,
    dx:
      (w.u * steps * 5 * 60) /
      (111320 * Math.cos((lat * Math.PI) / 180)) /
      ((RADAR_BOUNDS[70].lowerRight.longitude - RADAR_BOUNDS[70].upperLeft.longitude) /
        NOWCAST_SIZE),
    dy:
      -(w.v * steps * 5 * 60) /
      110540 /
      ((RADAR_BOUNDS[70].upperLeft.latitude - RADAR_BOUNDS[70].lowerRight.latitude) / NOWCAST_SIZE),
  };
}

function createField(cells, tracks, member, steps, dense = null) {
  const dx = new Float32Array(NOWCAST_SIZE * NOWCAST_SIZE);
  const dy = new Float32Array(NOWCAST_SIZE * NOWCAST_SIZE);
  for (let ci = 0; ci < cells.length; ci++) {
    const track = tracks.get(ci);
    let velocity = track?.[member];
    const sheet =
      member === 'median' &&
      (cells[ci].pixels.length > NOWCAST_SHEET_PIXELS ||
        track?.sigma > NOWCAST_SHEET_SIGMA ||
        !track?.matchedPrevious);
    if (sheet && dense) velocity = null;
    for (const pixel of cells[ci].pixels) {
      const displacement = velocity
        ? { dx: velocity.dx * steps, dy: velocity.dy * steps }
        : dense && sheet
          ? { dx: dense.dx[pixel] * steps, dy: dense.dy[pixel] * steps }
          : windDisplacement(pixel, steps);
      dx[pixel] = displacement.dx;
      dy[pixel] = displacement.dy;
    }
  }
  return { dx, dy };
}

function fieldForWind(cells, steps) {
  const dx = new Float32Array(NOWCAST_SIZE * NOWCAST_SIZE);
  const dy = new Float32Array(NOWCAST_SIZE * NOWCAST_SIZE);
  for (const cell of cells) {
    for (const pixel of cell.pixels) {
      const displacement = windDisplacement(pixel, steps);
      dx[pixel] = displacement.dx;
      dy[pixel] = displacement.dy;
    }
  }
  return { dx, dy };
}

// Display-only field: small cells follow their median track; sheets follow the
// smooth wind IDW so they shear. Wind u/v are pre-multiplied by the station
// mask, so far from stations (Strait, Johor) the wind fades to ~0 and a squall
// would stall; top up with low-pass dense by (1 - mask). Missing wind
// (API 429) → mask 0 → pure low-pass dense — never raw dense, which re-tears.
function createDisplayField(cells, tracks, steps, dense = null) {
  const dx = new Float32Array(NOWCAST_SIZE * NOWCAST_SIZE);
  const dy = new Float32Array(NOWCAST_SIZE * NOWCAST_SIZE);
  for (let ci = 0; ci < cells.length; ci++) {
    const track = tracks.get(ci);
    const velocity = track?.median;
    const sheet =
      cells[ci].pixels.length > NOWCAST_SHEET_PIXELS ||
      track?.sigma > NOWCAST_SHEET_SIGMA ||
      !track?.matchedPrevious;
    for (const pixel of cells[ci].pixels) {
      if (sheet || !velocity) {
        const w = windDisplacement(pixel, steps);
        const rest = dense ? 1 - clamp(w.m, 0, 1) : 0;
        dx[pixel] = w.dx + (rest ? dense.dx[pixel] * steps * rest : 0);
        dy[pixel] = w.dy + (rest ? dense.dy[pixel] * steps * rest : 0);
      } else {
        dx[pixel] = velocity.dx * steps;
        dy[pixel] = velocity.dy * steps;
      }
    }
  }
  return { dx, dy };
}

function advectForward(canvas, cells, field, step, tracks) {
  const src = canvas.getContext('2d').getImageData(0, 0, NOWCAST_SIZE, NOWCAST_SIZE).data;
  const output = new Uint8ClampedArray(src.length);
  const outputLevel = new Uint8Array(NOWCAST_SIZE * NOWCAST_SIZE);
  for (let ci = 0; ci < cells.length; ci++) {
    const cell = cells[ci];
    const track = tracks?.get(ci);
    // Per-cell fade: neutral decay, boosted or cancelled by the lineage's
    // clamped mass-growth rate, so intensifying cells stop fading out.
    const growth = track?.growth || 0;
    const fade = clamp(NOWCAST_DECAY * Math.exp(growth), 0.3, 1.2) ** step;
    const shift = growth > 0.25 ? 1 : growth < -0.25 ? -1 : 0;
    for (let m = 0; m < cell.pixels.length; m++) {
      const pixel = cell.pixels[m];
      const x = pixel % NOWCAST_SIZE;
      const y = (pixel - x) / NOWCAST_SIZE;
      const fx = x + field.dx[pixel];
      const fy = y + field.dy[pixel];
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const u = fx - x0;
      const v = fy - y0;
      const level = clamp(cell.levels[m] + shift, 1, 3);
      const so = pixel * 4;
      const r = src[so];
      const g = src[so + 1];
      const b = src[so + 2];
      const a = Math.round(src[so + 3] * fade);
      // Dominant bilinear corner at full alpha (no footprint expansion).
      // Extra corners only when weight is strong (≥0.4) so shear still
      // bridges without every pixel becoming a 2×2 stamp.
      let bestW = 0;
      let bestOx = 0;
      let bestOy = 0;
      const ws = [0, 0, 0, 0];
      let wi = 0;
      for (let oy = 0; oy <= 1; oy++) {
        for (let ox = 0; ox <= 1; ox++) {
          const w = (ox ? u : 1 - u) * (oy ? v : 1 - v);
          ws[wi++] = w;
          if (w > bestW) {
            bestW = w;
            bestOx = ox;
            bestOy = oy;
          }
        }
      }
      wi = 0;
      for (let oy = 0; oy <= 1; oy++) {
        for (let ox = 0; ox <= 1; ox++) {
          const w = ws[wi++];
          const dominant = ox === bestOx && oy === bestOy;
          if (!dominant && w < 0.4) continue;
          if (w <= 0) continue;
          const tx = x0 + ox;
          const ty = y0 + oy;
          if (tx < 0 || tx >= NOWCAST_SIZE || ty < 0 || ty >= NOWCAST_SIZE) continue;
          const dest = ty * NOWCAST_SIZE + tx;
          if (level < outputLevel[dest]) continue;
          const o = dest * 4;
          output[o] = r;
          output[o + 1] = g;
          output[o + 2] = b;
          output[o + 3] = a;
          outputLevel[dest] = level;
        }
      }
    }
  }
  const out = document.createElement('canvas');
  out.width = NOWCAST_SIZE;
  out.height = NOWCAST_SIZE;
  out.getContext('2d').putImageData(new ImageData(output, NOWCAST_SIZE, NOWCAST_SIZE), 0, 0);
  return { canvas: out, levels: outputLevel };
}

// Rain-preserving 3×3 coherence: only delete isolated speckles, fill holes when
// neighbors dominate, snap color to the neighborhood's majority rain level.
// Never turns a connected rain pixel empty — a plain mode filter eats interiors.
function spatialCoherence(canvas, levels) {
  const W = NOWCAST_SIZE;
  const src = canvas.getContext('2d').getImageData(0, 0, W, W);
  const px = src.data;
  let curLevels = levels;
  let curPx = new Uint8ClampedArray(px);
  for (let pass = 0; pass < 2; pass++) {
    const outLevels = curLevels.slice();
    const outPx = curPx.slice();
    for (let y = 1; y < W - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const p = y * W + x;
        let n4 = 0;
        let n8 = 0;
        let maxL = 0;
        let maxP = -1;
        let maxA = -1;
        const counts = [0, 0, 0, 0];
        for (let oy = -1; oy <= 1; oy++) {
          for (let ox = -1; ox <= 1; ox++) {
            const q = (y + oy) * W + (x + ox);
            const l = curLevels[q];
            counts[l]++;
            if (!l) continue;
            if (ox === 0 && oy === 0) continue;
            n8++;
            if (ox === 0 || oy === 0) n4++;
            const a = curPx[q * 4 + 3];
            if (l > maxL || (l === maxL && a > maxA)) {
              maxL = l;
              maxP = q;
              maxA = a;
            }
          }
        }
        const self = curLevels[p];
        if (self) {
          if (n4 === 0) {
            outLevels[p] = 0;
            outPx[p * 4] = outPx[p * 4 + 1] = outPx[p * 4 + 2] = outPx[p * 4 + 3] = 0;
            continue;
          }
          let modeL = 0;
          let modeC = 0;
          for (let l = 3; l >= 1; l--) {
            if (counts[l] > modeC || (counts[l] === modeC && l > modeL)) {
              modeC = counts[l];
              modeL = l;
            }
          }
          if (modeL && modeL !== self) {
            let srcP = -1;
            for (let oy = -1; oy <= 1 && srcP < 0; oy++) {
              for (let ox = -1; ox <= 1; ox++) {
                const q = (y + oy) * W + (x + ox);
                if (curLevels[q] === modeL) {
                  srcP = q;
                  break;
                }
              }
            }
            if (srcP >= 0) {
              outLevels[p] = modeL;
              outPx[p * 4] = curPx[srcP * 4];
              outPx[p * 4 + 1] = curPx[srcP * 4 + 1];
              outPx[p * 4 + 2] = curPx[srcP * 4 + 2];
              outPx[p * 4 + 3] = Math.max(curPx[p * 4 + 3], curPx[srcP * 4 + 3]);
            }
          }
        } else if ((n8 >= 5 && maxL >= 2) || (n4 >= 2 && n8 >= 4 && maxL >= 2)) {
          outLevels[p] = maxL;
          if (maxP >= 0) {
            outPx[p * 4] = curPx[maxP * 4];
            outPx[p * 4 + 1] = curPx[maxP * 4 + 1];
            outPx[p * 4 + 2] = curPx[maxP * 4 + 2];
            outPx[p * 4 + 3] = curPx[maxP * 4 + 3];
          }
        }
      }
    }
    curLevels = outLevels;
    curPx = outPx;
  }
  const out = document.createElement('canvas');
  out.width = W;
  out.height = W;
  out.getContext('2d').putImageData(new ImageData(curPx, W, W), 0, 0);
  return { canvas: out, levels: curLevels };
}

// Binary morphological close seals multi-pixel holes that 3×3 fills miss
// after sheared advection. Dilate-then-erode restores outer shape.
function fillHoles(canvas, levels, radius = 2) {
  const W = NOWCAST_SIZE;
  const px = canvas.getContext('2d').getImageData(0, 0, W, W).data;
  const mask = new Uint8Array(W * W);
  for (let i = 0; i < mask.length; i++) mask[i] = levels[i] ? 1 : 0;
  const dil = new Uint8Array(W * W);
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      let m = 0;
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(W - 1, y + radius);
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(W - 1, x + radius);
      outer: for (let yy = y0; yy <= y1; yy++) {
        for (let xx = x0; xx <= x1; xx++) {
          if (mask[yy * W + xx]) {
            m = 1;
            break outer;
          }
        }
      }
      dil[y * W + x] = m;
    }
  }
  const closed = new Uint8Array(W * W);
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      let m = 1;
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(W - 1, y + radius);
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(W - 1, x + radius);
      outer: for (let yy = y0; yy <= y1; yy++) {
        for (let xx = x0; xx <= x1; xx++) {
          if (!dil[yy * W + xx]) {
            m = 0;
            break outer;
          }
        }
      }
      closed[y * W + x] = m;
    }
  }
  const outLevels = levels.slice();
  const outPx = new Uint8ClampedArray(px);
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      const p = y * W + x;
      if (levels[p] || !closed[p]) continue;
      // Inverse-distance weighted colors so filled gaps blend with the rim
      // instead of stamping one neighbor's color as a flat rectangle.
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let lAcc = 0;
      let wSum = 0;
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(W - 1, y + radius);
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(W - 1, x + radius);
      for (let yy = y0; yy <= y1; yy++) {
        for (let xx = x0; xx <= x1; xx++) {
          const q = yy * W + xx;
          if (!levels[q]) continue;
          const dy = yy - y;
          const dx = xx - x;
          const w = 1 / (dy * dy + dx * dx + 0.25);
          r += px[q * 4] * w;
          g += px[q * 4 + 1] * w;
          b += px[q * 4 + 2] * w;
          a += px[q * 4 + 3] * w;
          lAcc += levels[q] * w;
          wSum += w;
        }
      }
      if (wSum <= 0) continue;
      outLevels[p] = clamp(Math.round(lAcc / wSum), 1, 3);
      outPx[p * 4] = r / wSum;
      outPx[p * 4 + 1] = g / wSum;
      outPx[p * 4 + 2] = b / wSum;
      outPx[p * 4 + 3] = a / wSum;
    }
  }
  const out = document.createElement('canvas');
  out.width = W;
  out.height = W;
  out.getContext('2d').putImageData(new ImageData(outPx, W, W), 0, 0);
  return { canvas: out, levels: outLevels };
}

// Flood empty space from the image border; anything empty still unvisited is
// an enclosed hole (including large axis-aligned voids). Fills those with
// IDW rim colors without touching open exterior.
function fillEnclosedHoles(canvas, levels) {
  const W = NOWCAST_SIZE;
  const px = canvas.getContext('2d').getImageData(0, 0, W, W).data;
  const emptyOpen = new Uint8Array(W * W);
  const queue = new Int32Array(W * W);
  let qn = 0;
  const seed = (p) => {
    if (levels[p] || emptyOpen[p]) return;
    emptyOpen[p] = 1;
    queue[qn++] = p;
  };
  for (let x = 0; x < W; x++) {
    seed(x);
    seed((W - 1) * W + x);
  }
  for (let y = 0; y < W; y++) {
    seed(y * W);
    seed(y * W + (W - 1));
  }
  let head = 0;
  while (head < qn) {
    const p = queue[head++];
    const x = p % W;
    const y = (p - x) / W;
    if (x > 0) seed(p - 1);
    if (x + 1 < W) seed(p + 1);
    if (y > 0) seed(p - W);
    if (y + 1 < W) seed(p + W);
  }
  let curLevels = levels.slice();
  let curPx = new Uint8ClampedArray(px);
  // Grow inward so deep interior pixels pick up already-filled rim colors.
  for (let pass = 0; pass < 48; pass++) {
    const outLevels = curLevels.slice();
    const outPx = curPx.slice();
    let filled = 0;
    for (let y = 1; y < W - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const p = y * W + x;
        if (curLevels[p] || emptyOpen[p]) continue;
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        let lAcc = 0;
        let wSum = 0;
        for (let oy = -1; oy <= 1; oy++) {
          for (let ox = -1; ox <= 1; ox++) {
            const q = (y + oy) * W + (x + ox);
            const l = curLevels[q];
            if (!l) continue;
            const w = 1 / (ox * ox + oy * oy + 0.25);
            r += curPx[q * 4] * w;
            g += curPx[q * 4 + 1] * w;
            b += curPx[q * 4 + 2] * w;
            a += curPx[q * 4 + 3] * w;
            lAcc += l * w;
            wSum += w;
          }
        }
        if (wSum <= 0) continue;
        outLevels[p] = clamp(Math.round(lAcc / wSum), 1, 3);
        outPx[p * 4] = r / wSum;
        outPx[p * 4 + 1] = g / wSum;
        outPx[p * 4 + 2] = b / wSum;
        outPx[p * 4 + 3] = a / wSum;
        filled++;
      }
    }
    curLevels = outLevels;
    curPx = outPx;
    if (!filled) break;
  }
  const out = document.createElement('canvas');
  out.width = W;
  out.height = W;
  out.getContext('2d').putImageData(new ImageData(curPx, W, W), 0, 0);
  return { canvas: out, levels: curLevels };
}

// Max-pools a level field over a square neighborhood so a near-miss forecast
// still scores: pixel-exact Jaccard zeroes out on small advection errors.
function neighborhoodMax(levels, radius) {
  const tmp = new Uint8Array(levels.length);
  const out = new Uint8Array(levels.length);
  for (let y = 0; y < NOWCAST_SIZE; y++) {
    const row = y * NOWCAST_SIZE;
    for (let x = 0; x < NOWCAST_SIZE; x++) {
      let m = 0;
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(NOWCAST_SIZE - 1, x + radius);
      for (let xx = x0; xx <= x1; xx++) {
        const v = levels[row + xx];
        if (v > m) m = v;
      }
      tmp[row + x] = m;
    }
  }
  for (let x = 0; x < NOWCAST_SIZE; x++) {
    for (let y = 0; y < NOWCAST_SIZE; y++) {
      let m = 0;
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(NOWCAST_SIZE - 1, y + radius);
      for (let yy = y0; yy <= y1; yy++) {
        const v = tmp[yy * NOWCAST_SIZE + x];
        if (v > m) m = v;
      }
      out[y * NOWCAST_SIZE + x] = m;
    }
  }
  return out;
}

function pooledScore(aPool, bPool) {
  let intersection = 0;
  let union = 0;
  for (let pixel = 0; pixel < aPool.length; pixel++) {
    const ar = aPool[pixel] > 0;
    const br = bPool[pixel] > 0;
    if (ar && br) intersection++;
    if (ar || br) union++;
  }
  return union ? intersection / union : null;
}

function rainPixelCount(levels) {
  let n = 0;
  for (let pixel = 0; pixel < levels.length; pixel++) if (levels[pixel]) n++;
  return n;
}

// b is always the actual-rain side. Skipped (null) only when BOTH sides are
// near-dry: "no rain anywhere" pairs would score a free 1.0, but a forecast
// that paints rain onto a dry frame is a real false alarm and must score 0.
function jaccardRain(a, b, actualPool = null) {
  if (
    rainPixelCount(b.levels) < NOWCAST_FIT_MIN_PIXELS &&
    rainPixelCount(a.levels) < NOWCAST_FIT_MIN_PIXELS
  )
    return null;
  return pooledScore(
    neighborhoodMax(a.levels, NOWCAST_FIT_POOL),
    actualPool || neighborhoodMax(b.levels, NOWCAST_FIT_POOL),
  );
}

// Breaks up the nowcast's synchronous CPU work so paint stays responsive.
const yieldToUI = () => new Promise((resolve) => setTimeout(resolve, 0));

// Search offsets smallest-magnitude first: texture-less blocks score 0 at
// every offset, and without this ordering they'd match the first tried
// offset (-12, -12) — phantom max motion that shreds uniform cells.
const DENSE_OFFSETS = (() => {
  const list = [];
  for (let oy = -12; oy <= 12; oy++)
    for (let ox = -12; ox <= 12; ox++) list.push([ox, oy, ox * ox + oy * oy]);
  return list.sort((p, q) => p[2] - q[2]).map(([ox, oy]) => [ox, oy]);
})();

// Block matching over the last up-to-2 frame pairs (averaged). Blocks with no
// texture — all dry, or one uniform level (aperture problem) — match equally
// well at every offset and used to report zero motion, dragging the flow to 0
// around and inside rain areas. They are now unknown and filled from nearby
// textured blocks (normalized convolution), else the global mean.
const DENSE_FILL_RADIUS = 3; // blocks (~24 km)
async function estimateDenseFlow(canvases, generation) {
  const downsample = (canvas) => {
    const data = canvas.getContext('2d').getImageData(0, 0, NOWCAST_SIZE, NOWCAST_SIZE).data;
    const field = new Uint8Array(240 * 240);
    for (let y = 0; y < 240; y++) {
      for (let x = 0; x < 240; x++) {
        let level = 0;
        for (let oy = 0; oy < 2; oy++) {
          for (let ox = 0; ox < 2; ox++) {
            const p = ((y * 2 + oy) * NOWCAST_SIZE + x * 2 + ox) * 4;
            level = Math.max(level, rainLevelForColor(data[p], data[p + 1], data[p + 2]));
          }
        }
        field[y * 240 + x] = level;
      }
    }
    return field;
  };
  const fields = canvases.slice(-3).map(downsample);
  const bw = 40;
  const bh = 40;
  const sumX = new Float32Array(bw * bh);
  const sumY = new Float32Array(bw * bh);
  const count = new Float32Array(bw * bh);
  for (let f = 1; f < fields.length; f++) {
    const a = fields[f - 1];
    const b = fields[f];
    for (let by = 0; by < bh; by++) {
      if (by % 8 === 0) {
        await yieldToUI();
        if (generation !== nowcastGeneration) return null;
      }
      for (let bx = 0; bx < bw; bx++) {
        const x0 = bx * 6;
        const y0 = by * 6;
        let lo = 3;
        let hi = 0;
        for (let y = 0; y < 6; y++) {
          for (let x = 0; x < 6; x++) {
            const v = a[(y0 + y) * 240 + x0 + x];
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          }
        }
        if (lo === hi) continue; // no texture: motion unknowable here
        let best = Infinity;
        let bestX = 0;
        let bestY = 0;
        for (const [ox, oy] of DENSE_OFFSETS) {
          if (x0 + ox < 0 || y0 + oy < 0 || x0 + ox + 5 >= 240 || y0 + oy + 5 >= 240) continue;
          let score = 0;
          for (let y = 0; y < 6 && score < best; y++) {
            for (let x = 0; x < 6; x++)
              score += Math.abs(a[(y0 + y) * 240 + x0 + x] - b[(y0 + oy + y) * 240 + x0 + ox]);
          }
          if (score < best) {
            best = score;
            bestX = ox;
            bestY = oy;
            if (!best) break;
          }
        }
        const i = by * bw + bx;
        sumX[i] += bestX;
        sumY[i] += bestY;
        count[i]++;
      }
    }
  }
  let gx = 0;
  let gy = 0;
  let gn = 0;
  for (let i = 0; i < count.length; i++) {
    gx += sumX[i];
    gy += sumY[i];
    gn += count[i];
  }
  const meanX = gn ? gx / gn : 0;
  const meanY = gn ? gy / gn : 0;
  const bx2 = boxBlurGrid(sumX, bw, DENSE_FILL_RADIUS);
  const by2 = boxBlurGrid(sumY, bw, DENSE_FILL_RADIUS);
  const bn2 = boxBlurGrid(count, bw, DENSE_FILL_RADIUS);
  const flowX = new Float32Array(bw * bh);
  const flowY = new Float32Array(bw * bh);
  for (let i = 0; i < count.length; i++) {
    if (count[i]) {
      flowX[i] = sumX[i] / count[i];
      flowY[i] = sumY[i] / count[i];
    } else if (bn2[i] > 0) {
      flowX[i] = bx2[i] / bn2[i];
      flowY[i] = by2[i] / bn2[i];
    } else {
      flowX[i] = meanX;
      flowY[i] = meanY;
    }
  }
  const dx = new Float32Array(NOWCAST_SIZE * NOWCAST_SIZE);
  const dy = new Float32Array(NOWCAST_SIZE * NOWCAST_SIZE);
  // Block centres sit at 12·b + 6 px; sample relative to them.
  for (let y = 0; y < NOWCAST_SIZE; y++) {
    const gy = clamp((y - 6) / 12, 0, bh - 1);
    const y0 = Math.min(bh - 1, gy | 0);
    const y1 = Math.min(bh - 1, y0 + 1);
    const fy = gy - y0;
    for (let x = 0; x < NOWCAST_SIZE; x++) {
      const gx = clamp((x - 6) / 12, 0, bw - 1);
      const x0 = Math.min(bw - 1, gx | 0);
      const x1 = Math.min(bw - 1, x0 + 1);
      const fx = gx - x0;
      const i00 = y0 * bw + x0;
      const i10 = y0 * bw + x1;
      const i01 = y1 * bw + x0;
      const i11 = y1 * bw + x1;
      dx[y * NOWCAST_SIZE + x] =
        ((flowX[i00] * (1 - fx) + flowX[i10] * fx) * (1 - fy) +
          (flowX[i01] * (1 - fx) + flowX[i11] * fx) * fy) *
        2;
      dy[y * NOWCAST_SIZE + x] =
        ((flowY[i00] * (1 - fx) + flowY[i10] * fx) * (1 - fy) +
          (flowY[i01] * (1 - fx) + flowY[i11] * fx) * fy) *
        2;
    }
  }
  // Low-pass the flow: 4× box average then bilinear upsample. A few 3×3
  // Gaussians leave 12-px block-grid tears; this removes block structure
  // while keeping large-scale shear so cells deform instead of sliding.
  const lw = NOWCAST_SIZE / 4;
  const lx = new Float32Array(lw * lw);
  const ly = new Float32Array(lw * lw);
  for (let y = 0; y < lw; y++) {
    for (let x = 0; x < lw; x++) {
      let sx = 0;
      let sy = 0;
      for (let oy = 0; oy < 4; oy++) {
        for (let ox = 0; ox < 4; ox++) {
          const p = (y * 4 + oy) * NOWCAST_SIZE + (x * 4 + ox);
          sx += dx[p];
          sy += dy[p];
        }
      }
      lx[y * lw + x] = sx / 16;
      ly[y * lw + x] = sy / 16;
    }
  }
  const outX = new Float32Array(NOWCAST_SIZE * NOWCAST_SIZE);
  const outY = new Float32Array(NOWCAST_SIZE * NOWCAST_SIZE);
  for (let y = 0; y < NOWCAST_SIZE; y++) {
    const gy = y / 4;
    const y0 = Math.min(lw - 1, gy | 0);
    const y1 = Math.min(lw - 1, y0 + 1);
    const fy = gy - y0;
    for (let x = 0; x < NOWCAST_SIZE; x++) {
      const gx = x / 4;
      const x0 = Math.min(lw - 1, gx | 0);
      const x1 = Math.min(lw - 1, x0 + 1);
      const fx = gx - x0;
      const i00 = y0 * lw + x0;
      const i10 = y0 * lw + x1;
      const i01 = y1 * lw + x0;
      const i11 = y1 * lw + x1;
      const p = y * NOWCAST_SIZE + x;
      outX[p] =
        (lx[i00] * (1 - fx) + lx[i10] * fx) * (1 - fy) + (lx[i01] * (1 - fx) + lx[i11] * fx) * fy;
      outY[p] =
        (ly[i00] * (1 - fx) + ly[i10] * fx) * (1 - fy) + (ly[i01] * (1 - fx) + ly[i11] * fx) * fy;
    }
  }
  return { dx: outX, dy: outY };
}

// ---- Look-back (semi-Lagrangian) member --------------------------------
// One smooth motion field + backward sampling: every output pixel traces back
// along the field and copies the source pixel it came from. No forward splat,
// so no holes to patch and no invented rain in real dry gaps. This is the
// map field. The old forward-splat output is still computed and scored as
// `display` until it's deleted.
const LOOKBACK_GRID = 8; // coarse field cell size (px)
const LOOKBACK_N = NOWCAST_SIZE / LOOKBACK_GRID; // 60
const LOOKBACK_BLUR = 3; // box radius in coarse cells (~7 km), 2 passes

function boxBlurGrid(src, n, radius) {
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      let s = 0;
      for (let xx = Math.max(0, x - radius); xx <= Math.min(n - 1, x + radius); xx++)
        s += src[y * n + xx];
      tmp[y * n + x] = s;
    }
  }
  for (let x = 0; x < n; x++) {
    for (let y = 0; y < n; y++) {
      let s = 0;
      for (let yy = Math.max(0, y - radius); yy <= Math.min(n - 1, y + radius); yy++)
        s += tmp[yy * n + x];
      out[y * n + x] = s;
    }
  }
  return out;
}

// Per-5-min motion (px) on a coarse grid, by normalized convolution of sparse
// evidence: trusted cell median tracks (w 1/px), low-pass dense at rain pixels
// (w 0.5/px), station wind × coverage mask (w 0.2/px), and a weak global-mean
// prior so empty regions still drift with the overall flow.
function buildLookbackField(cells, tracks, dense) {
  const n = LOOKBACK_N;
  const G = LOOKBACK_GRID;
  const sx = new Float32Array(n * n);
  const sy = new Float32Array(n * n);
  const sw = new Float32Array(n * n);
  let gx = 0;
  let gy = 0;
  let gw = 0;
  const add = (pixel, vx, vy, w) => {
    const x = pixel % NOWCAST_SIZE;
    const c = (((pixel - x) / NOWCAST_SIZE / G) | 0) * n + ((x / G) | 0);
    sx[c] += vx * w;
    sy[c] += vy * w;
    sw[c] += w;
    gx += vx * w;
    gy += vy * w;
    gw += w;
  };
  for (let ci = 0; ci < cells.length; ci++) {
    const cell = cells[ci];
    const track = tracks.get(ci);
    const trusted = track?.median && track.matchedPrevious && track.sigma <= NOWCAST_SHEET_SIGMA;
    // Big sheets' centroids are less reliable than small cells'.
    const wTrack = trusted ? (cell.pixels.length > NOWCAST_SHEET_PIXELS ? 0.5 : 1) : 0;
    for (const pixel of cell.pixels) {
      if (wTrack) add(pixel, track.median.dx, track.median.dy, wTrack);
      add(pixel, dense.dx[pixel], dense.dy[pixel], 0.5);
    }
  }
  if (windField) {
    for (let cy = 0; cy < n; cy++) {
      for (let cx = 0; cx < n; cx++) {
        const pixel = (cy * G + (G >> 1)) * NOWCAST_SIZE + cx * G + (G >> 1);
        const w = windDisplacement(pixel, 1);
        const weight = 0.2 * clamp(w.m, 0, 1) * G * G;
        if (!weight) continue;
        const c = cy * n + cx;
        sx[c] += w.dx * weight;
        sy[c] += w.dy * weight;
        sw[c] += weight;
      }
    }
  }
  const meanX = gw ? gx / gw : 0;
  const meanY = gw ? gy / gw : 0;
  let bx = sx;
  let by = sy;
  let bw = sw;
  for (let pass = 0; pass < 2; pass++) {
    bx = boxBlurGrid(bx, n, LOOKBACK_BLUR);
    by = boxBlurGrid(by, n, LOOKBACK_BLUR);
    bw = boxBlurGrid(bw, n, LOOKBACK_BLUR);
  }
  const prior = 4; // ≈ 4 px of evidence per coarse cell
  const fx = new Float32Array(n * n);
  const fy = new Float32Array(n * n);
  for (let c = 0; c < n * n; c++) {
    fx[c] = (bx[c] + meanX * prior) / (bw[c] + prior);
    fy[c] = (by[c] + meanY * prior) / (bw[c] + prior);
  }
  return { fx, fy };
}

function sampleLookbackField(field, x, y) {
  const n = LOOKBACK_N;
  const gx = clamp((x - LOOKBACK_GRID / 2) / LOOKBACK_GRID, 0, n - 1.0001);
  const gy = clamp((y - LOOKBACK_GRID / 2) / LOOKBACK_GRID, 0, n - 1.0001);
  const x0 = gx | 0;
  const y0 = gy | 0;
  const tx = gx - x0;
  const ty = gy - y0;
  const i = y0 * n + x0;
  const lerp = (a) =>
    (a[i] * (1 - tx) + a[i + 1] * tx) * (1 - ty) + (a[i + n] * (1 - tx) + a[i + n + 1] * tx) * ty;
  return [lerp(field.fx), lerp(field.fy)];
}

// Min cell size (px) kept at lead step 0..3; smaller cells are dropped.
const LOOKBACK_MIN_CELL_PIXELS = [0, 6, 12, 24];
// Palette bands per level, matching rainLevelForColor's thresholds.
const LEVEL_BANDS = [null, [0, 0.485], [0.485, 0.667], [0.667, 1]];

function rainPositionForColor(r, g, b) {
  let best = Infinity;
  let t = 0;
  for (const [stop, [sr, sg, sb]] of radarScaleStops()) {
    const d = (r - sr) ** 2 + (g - sg) ** 2 + (b - sb) ** 2;
    if (d < best) {
      best = d;
      t = stop;
    }
  }
  return t;
}

function colorAtPosition(t) {
  const stops = radarScaleStops();
  if (t <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i][0]) {
      const [t0, c0] = stops[i - 1];
      const [t1, c1] = stops[i];
      const u = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
      return [0, 1, 2].map((k) => Math.round(c0[k] + (c1[k] - c0[k]) * u));
    }
  }
  return stops[stops.length - 1][1];
}

// Moves a palette color into another level's band, keeping its relative
// position inside the band so cell texture survives a level change.
const recolorCache = new Map();
function recolorToLevel(r, g, b, fromLevel, toLevel) {
  const key = ((r << 16) | (g << 8) | b) * 4 + toLevel;
  let rgb = recolorCache.get(key);
  if (!rgb) {
    const [lo, hi] = LEVEL_BANDS[fromLevel];
    const [nlo, nhi] = LEVEL_BANDS[toLevel];
    const frac = clamp((rainPositionForColor(r, g, b) - lo) / (hi - lo), 0, 1);
    // Stay off the band edges so the new color classifies as toLevel.
    rgb = colorAtPosition(nlo + (0.1 + 0.8 * frac) * (nhi - nlo));
    if (rainLevelForColor(rgb[0], rgb[1], rgb[2]) !== toLevel)
      rgb = colorAtPosition((nlo + nhi) / 2);
    recolorCache.set(key, rgb);
  }
  return rgb;
}

// State for incremental tracing: pos arrays hold, per output pixel, where it
// came from after `step` back-steps. Call once per step, in order 1, 2, 3.
// decay=false: same motion, no level decay / small-cell drop (scored as
// `lookbackNoDecay` to separate motion error from decay error).
function createLookback(canvas, cells, tracks, field, { decay = true } = {}) {
  const size = NOWCAST_SIZE * NOWCAST_SIZE;
  const src = canvas.getContext('2d').getImageData(0, 0, NOWCAST_SIZE, NOWCAST_SIZE).data;
  const srcLevel = new Uint8Array(size);
  const srcCell = new Int32Array(size).fill(-1);
  for (let ci = 0; ci < cells.length; ci++) {
    const cell = cells[ci];
    for (let m = 0; m < cell.pixels.length; m++) {
      srcLevel[cell.pixels[m]] = cell.levels[m];
      srcCell[cell.pixels[m]] = ci;
    }
  }
  const posX = new Float32Array(size);
  const posY = new Float32Array(size);
  for (let p = 0; p < size; p++) {
    posX[p] = p % NOWCAST_SIZE;
    posY[p] = (p / NOWCAST_SIZE) | 0;
  }
  let step = 0;
  return () => {
    step++;
    const output = new Uint8ClampedArray(size * 4);
    const outputLevel = new Uint8Array(size);
    const shifts = new Map();
    const minCell = LOOKBACK_MIN_CELL_PIXELS[Math.min(step, LOOKBACK_MIN_CELL_PIXELS.length - 1)];
    for (let p = 0; p < size; p++) {
      if (Number.isNaN(posX[p])) continue;
      const [vx, vy] = sampleLookbackField(field, posX[p], posY[p]);
      const nx = posX[p] - vx;
      const ny = posY[p] - vy;
      const sxp = Math.round(nx);
      const syp = Math.round(ny);
      // Traced outside the radar: whatever arrives from there is unknown.
      if (sxp < 0 || syp < 0 || sxp >= NOWCAST_SIZE || syp >= NOWCAST_SIZE) {
        posX[p] = NaN;
        continue;
      }
      posX[p] = nx;
      posY[p] = ny;
      const s = syp * NOWCAST_SIZE + sxp;
      const baseLevel = srcLevel[s];
      if (!baseLevel) continue;
      // Decay in the forecast itself, not just alpha: cumulative log mass
      // change (neutral decay + lineage growth) × lead, one level per halving
      // / doubling. A dying cell loses levels and its light fringe drops out,
      // so summaries at +15 stop reporting it as heavy. Tiny cells (short
      // lifetimes, mostly noise) are dropped at longer leads.
      const ci = srcCell[s];
      let shift = shifts.get(ci);
      if (shift === undefined) {
        if (!decay) shift = 0;
        else if (cells[ci].pixels.length < minCell) shift = -9;
        else {
          const growth = tracks.get(ci)?.growth || 0;
          const logMass = step * (Math.log(NOWCAST_DECAY) + growth);
          // Never upgrade: lineage growth is inflated by merges (a squall
          // absorbing neighbours "doubles" in mass), which turned whole sheets
          // one level heavier. Growth only cancels decay.
          shift = clamp(Math.round(logMass / Math.LN2), -3, 0);
        }
        shifts.set(ci, shift);
      }
      const level = baseLevel + shift;
      if (level <= 0) continue;
      const so = s * 4;
      const o = p * 4;
      const outLevel = Math.min(3, level);
      if (outLevel === baseLevel) {
        output[o] = src[so];
        output[o + 1] = src[so + 1];
        output[o + 2] = src[so + 2];
      } else {
        const [r, g, b] = recolorToLevel(src[so], src[so + 1], src[so + 2], baseLevel, outLevel);
        output[o] = r;
        output[o + 1] = g;
        output[o + 2] = b;
      }
      output[o + 3] = src[so + 3];
      outputLevel[p] = outLevel;
    }
    const out = document.createElement('canvas');
    out.width = NOWCAST_SIZE;
    out.height = NOWCAST_SIZE;
    out.getContext('2d').putImageData(new ImageData(output, NOWCAST_SIZE, NOWCAST_SIZE), 0, 0);
    return { canvas: out, levels: outputLevel };
  };
}

function staticMember(canvas, cells) {
  const levels = new Uint8Array(NOWCAST_SIZE * NOWCAST_SIZE);
  for (const cell of cells) {
    for (let i = 0; i < cell.pixels.length; i++) levels[cell.pixels[i]] = cell.levels[i];
  }
  return { canvas, levels };
}

function denseFieldForCells(cells, dense, steps) {
  const dx = new Float32Array(NOWCAST_SIZE * NOWCAST_SIZE);
  const dy = new Float32Array(NOWCAST_SIZE * NOWCAST_SIZE);
  for (const cell of cells) {
    for (const pixel of cell.pixels) {
      dx[pixel] = dense.dx[pixel] * steps;
      dy[pixel] = dense.dy[pixel] * steps;
    }
  }
  return { dx, dy };
}

function shortHash(values) {
  let hash = 2166136261;
  for (const value of values) {
    const text = String(Math.round(value * 10) / 10);
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
  }
  return (hash >>> 0).toString(36).slice(0, 8);
}

function newestLiveSlot(range) {
  let latest = -Infinity;
  for (const [slot, frame] of framesMap[range] || [])
    if (!frame.nowcast && slot > latest) latest = slot;
  return latest;
}

function forecastAreaHits(entry) {
  const areas = SINGAPORE_AREAS.map(([name, region]) => ({
    name,
    region,
    counts: [0, 0, 0, 0],
  }));
  for (const packed of SG_RAIN_PIXEL_DATA) {
    const pixel = packed & RAIN_PIXEL_KEY_MASK;
    const level = entry.summaryLevels[pixel];
    if (level) areas[packed >>> 18].counts[level]++;
  }
  return areas
    .map((area) => ({
      ...area,
      area: area.counts[1] + area.counts[2] + area.counts[3],
    }))
    .filter((area) => area.area);
}

function hasForecastRain(entry) {
  for (const packed of SG_RAIN_PIXEL_DATA) {
    if (entry.summaryLevels[packed & RAIN_PIXEL_KEY_MASK]) return true;
  }
  return false;
}

function loadNowcastScores() {
  try {
    const parsed = JSON.parse(localStorage.getItem(NOWCAST_SCORES_KEY) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveNowcastScore(record) {
  try {
    const scores = loadNowcastScores().filter(
      (r) => !(r.slot === record.slot && r.lead === record.lead),
    );
    scores.push(record);
    while (scores.length > NOWCAST_SCORES_MAX) scores.shift();
    localStorage.setItem(NOWCAST_SCORES_KEY, JSON.stringify(scores));
  } catch {}
}

// Pending forecasts and fit samples survive reloads (dev HMR, tab restore),
// otherwise +10/+15 scores need 15 unbroken minutes. Levels are run-length
// encoded (value, count ≤ 65535) as base64 Uint16 pairs: a 230 KB field with a
// few rain areas shrinks to a few KB.
const NOWCAST_PENDING_KEY = 'sgwr-nowcast-pending';
const NOWCAST_FIT_KEY = 'sgwr-nowcast-fit';

function encodeLevels(levels) {
  const runs = [];
  let i = 0;
  while (i < levels.length) {
    const v = levels[i];
    let j = i + 1;
    while (j < levels.length && levels[j] === v && j - i < 65535) j++;
    runs.push(v, j - i);
    i = j;
  }
  const bytes = new Uint8Array(new Uint16Array(runs).buffer);
  let bin = '';
  for (let k = 0; k < bytes.length; k += 0x8000)
    bin += String.fromCharCode.apply(null, bytes.subarray(k, k + 0x8000));
  return btoa(bin);
}

function decodeLevels(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
  const runs = new Uint16Array(bytes.buffer);
  const levels = new Uint8Array(NOWCAST_SIZE * NOWCAST_SIZE);
  let p = 0;
  for (let k = 0; k < runs.length; k += 2) {
    levels.fill(runs[k], p, p + runs[k + 1]);
    p += runs[k + 1];
  }
  return levels;
}

function savePendingNowcasts() {
  try {
    if (!nowcastPending.size) {
      localStorage.removeItem(NOWCAST_PENDING_KEY);
      return;
    }
    const out = {};
    const shared = new Map(); // same array (persistence) encoded once
    for (const [key, pending] of nowcastPending) {
      const members = {};
      for (const [name, levels] of Object.entries(pending.members)) {
        if (!shared.has(levels)) shared.set(levels, encodeLevels(levels));
        members[name] = shared.get(levels);
      }
      out[key] = { slot: pending.slot, lead: pending.lead, v: pending.v, members };
    }
    localStorage.setItem(NOWCAST_PENDING_KEY, JSON.stringify(out));
  } catch {
    // Quota: scoring still works in-memory for this page lifetime.
  }
}

function loadPersistedNowcastState() {
  const cutoff = Date.now() - 30 * 60 * 1000;
  try {
    const raw = JSON.parse(localStorage.getItem(NOWCAST_PENDING_KEY) || '{}');
    for (const [key, pending] of Object.entries(raw)) {
      if (!(pending?.slot > cutoff)) continue;
      const members = {};
      for (const [name, b64] of Object.entries(pending.members)) members[name] = decodeLevels(b64);
      nowcastPending.set(key, { slot: pending.slot, lead: pending.lead, v: pending.v, members });
    }
  } catch {}
  try {
    const fit = JSON.parse(localStorage.getItem(NOWCAST_FIT_KEY) || '[]');
    const fitCutoff = Date.now() - NOWCAST_FIT_MAX_AGE;
    for (const s of fit)
      if (s?.slot > fitCutoff && s.pool === NOWCAST_FIT_POOL) nowcastFitSamples.push(s);
  } catch {}
}
if (showNowcast) loadPersistedNowcastState();

// Scores every stored forecast whose target slot just went live (+5/+10/+15
// from earlier runs) against the actual frame, persists the result, and drops
// anything that targeted this slot or earlier. `persistence` (no motion) is
// the baseline: a member is only useful if it beats it.
function verifyPendingNowcasts(liveSlot, actual) {
  let actualPool = null;
  let changed = false;
  for (const [key, pending] of nowcastPending) {
    if (pending.slot > liveSlot) continue;
    nowcastPending.delete(key);
    changed = true;
    if (pending.slot !== liveSlot) continue;
    actualPool ||= neighborhoodMax(actual.levels, NOWCAST_FIT_POOL);
    const s = {};
    for (const [name, levels] of Object.entries(pending.members)) {
      const j = jaccardRain({ levels }, actual, actualPool);
      if (j != null) s[name] = Math.round(j * 1000) / 1000;
    }
    if (!Object.keys(s).length) continue;
    saveNowcastScore({
      slot: pending.slot,
      lead: pending.lead,
      pool: NOWCAST_FIT_POOL,
      v: pending.v || 1,
      s,
    });
    const parts = Object.entries(s).map(([name, j]) => `${name}=${Math.round(j * 100)}%`);
    console.log(`nowcast members @+${pending.lead}min: ${parts.join(' ')}`);
  }
  if (changed) savePendingNowcasts();
}

// Console helper: mean pooled score per member and lead over the persisted
// history, plus skill vs the no-motion baseline. Usage: nowcastScores()
window.nowcastScores = ({ pool = NOWCAST_FIT_POOL, v = NOWCAST_SCORE_VERSION } = {}) => {
  const byLead = {};
  for (const r of loadNowcastScores()) {
    if (r.pool !== pool || (r.v || 1) !== v) continue;
    const lead = (byLead[r.lead] ||= {});
    for (const [name, j] of Object.entries(r.s)) {
      const agg = (lead[name] ||= { sum: 0, skill: 0, n: 0 });
      agg.sum += j;
      agg.n++;
      if (r.s.persistence != null) agg.skill += j - r.s.persistence;
    }
  }
  const rows = {};
  for (const lead of Object.keys(byLead).sort((a, b) => a - b)) {
    for (const [name, agg] of Object.entries(byLead[lead])) {
      rows[`+${lead} ${name}`] = {
        mean: `${Math.round((agg.sum / agg.n) * 100)}%`,
        vsPersistence: `${agg.skill >= 0 ? '+' : ''}${Math.round((agg.skill / agg.n) * 100)} pts`,
        n: agg.n,
      };
    }
  }
  console.table(rows);
  return rows;
};

function recordFitSample(sample) {
  const existing = nowcastFitSamples.findIndex((s) => s.slot === sample.slot);
  sample.pool = NOWCAST_FIT_POOL;
  if (existing >= 0) nowcastFitSamples[existing] = sample;
  else nowcastFitSamples.push(sample);
  while (nowcastFitSamples.length > NOWCAST_FIT_MAX_SAMPLES) nowcastFitSamples.shift();
  try {
    localStorage.setItem(NOWCAST_FIT_KEY, JSON.stringify(nowcastFitSamples));
  } catch {}
}

function modelFitPercent() {
  const cutoff = Date.now() - NOWCAST_FIT_MAX_AGE;
  while (nowcastFitSamples.length && nowcastFitSamples[0].slot < cutoff) nowcastFitSamples.shift();
  if (!nowcastFitSamples.length) return null;
  const mean = (key) =>
    Math.round(
      (nowcastFitSamples.reduce((sum, sample) => sum + sample[key], 0) / nowcastFitSamples.length) *
        100,
    );
  return { model: mean('model'), persistence: mean('persistence'), n: nowcastFitSamples.length };
}

// Forecast sentinels are derived state: drop them before any timeline rebuild that
// is about to re-derive them (or has the overlay off), including the live redraw.
function clearNowcastFrames() {
  nowcastCanvases.clear();
  if (framesMap[70]) {
    for (const [slot, frame] of framesMap[70]) if (frame.nowcast) framesMap[70].delete(slot);
  }
  if (framesByRange[70]) framesByRange[70] = framesByRange[70].filter((frame) => !frame.nowcast);
  summaryShownKey = null;
}

function recomputeNowcast() {
  const generation = ++nowcastGeneration;
  const redraw = () => {
    const newSlots = rebuildTimeline();
    updateSlider(newSlots);
    if (allTimestamps.length) showFrame(currentIndex);
  };
  clearNowcastFrames();
  const latest70 = newestLiveSlot(70);
  const latestGlobal = Math.max(...RANGES.map((range) => newestLiveSlot(range)));
  if (!showNowcast && nowcastPending.size) {
    nowcastPending.clear();
    savePendingNowcasts();
  }
  if (
    !showNowcast ||
    !Number.isFinite(latest70) ||
    Date.now() - latest70 > 10 * 60 * 1000 ||
    latest70 !== latestGlobal
  ) {
    redraw();
    return Promise.resolve();
  }
  // Only the newest run of consecutive 5-min slots. Every per-pair delta,
  // growth rate and dense-flow offset is treated as "per 5 min", so a missing
  // frame would silently double the velocity for that pair.
  const liveEntries = [...(framesMap[70] || [])]
    .filter(([, frame]) => !frame.nowcast)
    .sort((a, b) => a[0] - b[0]);
  const liveFrames = [];
  for (let i = liveEntries.length - 1; i >= 0 && liveFrames.length < NOWCAST_FRAMES; i--) {
    if (liveFrames.length && liveEntries[i + 1][0] - liveEntries[i][0] !== SLOT_MS) break;
    liveFrames.unshift(liveEntries[i][1]);
  }
  if (liveFrames.length < 3) {
    redraw();
    return Promise.resolve();
  }
  const frames = liveFrames;
  // The pass yields to the UI and can take a while; if it hasn't drawn the new
  // timeline by NOWCAST_REDRAW_DEADLINE_MS, paint the live one and let the forecast
  // slots land when (if) they arrive.
  const deadline = setTimeout(() => {
    if (generation === nowcastGeneration) redrawLive();
  }, NOWCAST_REDRAW_DEADLINE_MS);
  const run = Promise.all(frames.map((frame) => prepareFrameImage(70, frame)))
    .then(async (canvases) => {
      if (generation !== nowcastGeneration) return;
      const canvasC = canvases[canvases.length - 1];
      const canvasB = canvases[canvases.length - 2];
      // Cells over the whole 70 km frame (sea and Johor included) so the
      // forecast tracks weather approaching from outside Singapore.
      const lineageCells = canvases.map((canvas) => analyzeRainCells(canvas, true));
      const cellsC = lineageCells[lineageCells.length - 1];
      const { tracks, pairs } = trackCells(lineageCells);
      const dense = await estimateDenseFlow(canvases, generation);
      if (generation !== nowcastGeneration) return;
      // No dense member means no forecast this run — but the live scan still has to
      // reach the timeline, so never leave without a redraw.
      if (!dense) {
        redraw();
        return;
      }
      const hashValues = [];
      for (const track of tracks.values()) {
        if (track.median) hashValues.push(track.median.dx, track.median.dy);
      }
      const seed = shortHash(hashValues);
      const actualC = staticMember(canvasC, cellsC);
      verifyPendingNowcasts(latest70, actualC);
      // One-step validation: advect the second-to-last frame by the velocity
      // that brought its cells in, then pooled-score against the actual frame.
      // Frame B unmoved is the no-motion baseline the fit is compared against.
      const cellsB = lineageCells[lineageCells.length - 2];
      const velocityPair = pairs[pairs.length - 2] || pairs[pairs.length - 1];
      const validationTracks = new Map();
      for (const pair of velocityPair)
        if (!pair.edge) validationTracks.set(pair.ti, { d1: { dx: pair.dx, dy: pair.dy } });
      const validation = advectForward(
        canvasB,
        cellsB,
        createField(cellsB, validationTracks, 'd1', 1),
        1,
        null,
      );
      const fitPool = neighborhoodMax(actualC.levels, NOWCAST_FIT_POOL);
      const j = jaccardRain(validation, actualC, fitPool);
      const jPersist = jaccardRain(staticMember(canvasB, cellsB), actualC, fitPool);
      // Keyed by slot: recompute also runs on repeat polls / wind loads /
      // toggles for the same frame, which must not add duplicate samples.
      if (j != null && jPersist != null)
        recordFitSample({ slot: latest70, model: j, persistence: jPersist });
      const persistence = actualC.levels;
      const lookbackField = buildLookbackField(cellsC, tracks, dense);
      const lookbackStep = createLookback(canvasC, cellsC, tracks, lookbackField);
      const lookbackNoDecayStep = createLookback(canvasC, cellsC, tracks, lookbackField, {
        decay: false,
      });
      for (let step = 1; step <= 3; step++) {
        if (step > 1) {
          await yieldToUI();
          if (generation !== nowcastGeneration) return;
        }
        const m0 = advectForward(
          canvasC,
          cellsC,
          createField(cellsC, tracks, 'median', step, dense),
          step,
          tracks,
        );
        const displaySource = advectForward(
          canvasC,
          cellsC,
          createDisplayField(cellsC, tracks, step, dense),
          step,
          tracks,
        );
        const m3 = advectForward(canvasC, cellsC, fieldForWind(cellsC, step), step, tracks);
        const m4 = advectForward(
          canvasC,
          cellsC,
          denseFieldForCells(cellsC, dense, step),
          step,
          tracks,
        );
        const coherent = spatialCoherence(displaySource.canvas, displaySource.levels);
        // Seal tiny gaps first so large voids count as enclosed, then fill them.
        const smallGaps = fillHoles(coherent.canvas, coherent.levels);
        const display = fillEnclosedHoles(smallGaps.canvas, smallGaps.levels);
        const lookback = lookbackStep();
        const lookbackNoDecay = lookbackNoDecayStep();
        // Map + summary use the no-decay field: decay dropped every light
        // pixel of a weakening cell at once and removed small cells outright,
        // so rain visibly vanished at +10/+15 — with no score evidence that
        // decay helps. `lookback` (with decay) stays scored as an experiment.
        const entry = {
          display: lookbackNoDecay.canvas,
          // Ticks + text summary follow what the map shows.
          summaryLevels: lookbackNoDecay.levels,
        };
        const slot = latest70 + step * SLOT_MS;
        nowcastCanvases.set(slot, entry);
        // Scored when `slot` goes live. lookbackNoDecay = what the map and
        // summary show; lookback = same motion + decay (experiment);
        // display = old forward-splat output; persistence = no motion.
        nowcastPending.set(`${slot}:${step * 5}`, {
          slot,
          lead: step * 5,
          v: NOWCAST_SCORE_VERSION,
          members: {
            median: m0.levels,
            wind: m3.levels,
            dense: m4.levels,
            display: display.levels,
            lookback: lookback.levels,
            lookbackNoDecay: lookbackNoDecay.levels,
            persistence,
          },
        });
        framesMap[70].set(slot, {
          url: `nowcast:${slot}:${seed}`,
          timestamp: new Date(slot).toISOString(),
          nowcast: true,
        });
      }
      savePendingNowcasts();
      framesByRange[70] = [...framesMap[70].values()].sort(
        (a, b) => new Date(a.timestamp) - new Date(b.timestamp),
      );
      redraw();
      if (nowcastControlButton) {
        const fit = modelFitPercent();
        const fitText =
          fit == null
            ? 'model fit pending'
            : `model fit ${fit.model}% vs ${fit.persistence}% no-motion (${fit.n} frame${fit.n === 1 ? '' : 's'}, rolling 1 h)`;
        nowcastControlButton.dataset.tip = 'Nowcast (15m)';
        nowcastControlButton.setAttribute(
          'aria-label',
          `Show 15-minute nowcast (70 km), ${fitText}`,
        );
      }
    })
    .catch((error) => {
      if (generation === nowcastGeneration) {
        console.error('Nowcast error:', error);
        redraw();
      }
    })
    .finally(() => clearTimeout(deadline));
  return run;
}

function joinList(items) {
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} & ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} & ${items[items.length - 1]}`;
}

// Report the heaviest rain that still covers a real share of the rain area, so a
// heavy core isn't diluted to moderate by its own light fringe (a plain average does that).
function dominantLevel(areas) {
  const totals = [0, 0, 0, 0];
  let total = 0;
  for (const h of areas)
    for (let l = 1; l <= 3; l++) {
      totals[l] += h.counts[l];
      total += h.counts[l];
    }
  let cum = 0;
  for (let l = 3; l >= 1; l--) {
    cum += totals[l];
    if (total && cum >= total / 3) return l;
  }
  return 1;
}

function summarizeRain(hits) {
  if (!hits.length) return null;
  const topArea = Math.max(...hits.map((h) => h.area));
  const areas = hits.filter((h) => h.area >= topArea * 0.34);
  const word = LEVEL_WORDS[dominantLevel(areas)];
  const regionCount = {};
  for (const a of areas) regionCount[a.region] = (regionCount[a.region] || 0) + 1;
  const allRegions = Object.keys(regionCount);
  if (areas.length >= Math.ceil(SINGAPORE_AREAS.length / 2) || allRegions.length > 3) {
    return `${word} rain across Singapore.`;
  }
  const groupedRegions = allRegions.filter((r) => regionCount[r] >= (areas.length > 3 ? 2 : 3));
  const named = areas.filter((a) => !groupedRegions.includes(a.region)).map((a) => a.name);
  const parts = [];
  const regionLabels = groupedRegions.map((r) => REGION_LABELS[r]);
  if (groupedRegions.length && named.length) {
    // A mixed phrase is shorter and clearer than separate region/area clauses.
    const suffix = groupedRegions.length === 1 ? 'region' : 'regions';
    parts.push(`around ${joinList(named.slice(0, 2).concat(regionLabels))} ${suffix}`);
  } else if (groupedRegions.length) {
    const prefix = groupedRegions.length === 1 ? 'in' : 'across';
    const suffix = groupedRegions.length === 1 ? 'region' : 'regions';
    parts.push(`${prefix} ${joinList(regionLabels)} ${suffix}`);
  } else if (named.length) {
    const names =
      named.length > 3 ? named.slice(0, 2).concat([`${named.length - 2} others`]) : named;
    parts.push(`around ${joinList(names)}`);
  }
  return `${word} rain ${parts.join(' & ')}.`;
}

function summarizeForecast(entry, minutes) {
  const hits = forecastAreaHits(entry);
  if (!hits.length) return null;
  return `In ${minutes} min — ${summarizeRain(hits)}`;
}

let summaryRequest = 0;
let summaryShownKey = null;

// ~5 km/h walk; 15 min ≈ 1.25 km ≈ 4–5 radar pixels (~290 m/px).
const WALK_M_PER_MIN = 83.3;
const RAIN_NEAR_ENTER_MIN = 15;
const RAIN_NEAR_EXIT_MIN = 18;
const RAIN_NEAR_M_PER_PX =
  110540 *
  ((RADAR_BOUNDS[70].upperLeft.latitude - RADAR_BOUNDS[70].lowerRight.latitude) / NOWCAST_SIZE);
const RAIN_NEAR_ARROWS = ['↑', '↗', '→', '↘', '↓', '↙', '←', '↖'];

function lngLatToRadarPixel(lng, lat) {
  const bb = RADAR_BOUNDS[70];
  return {
    x: Math.floor(
      ((lng - bb.upperLeft.longitude) / (bb.lowerRight.longitude - bb.upperLeft.longitude)) *
        NOWCAST_SIZE,
    ),
    y: Math.floor(
      ((bb.upperLeft.latitude - lat) / (bb.upperLeft.latitude - bb.lowerRight.latitude)) *
        NOWCAST_SIZE,
    ),
  };
}

function rainNearWalkMinutes(px) {
  return Math.max(1, Math.round((px * RAIN_NEAR_M_PER_PX) / WALK_M_PER_MIN));
}

function bearingArrow(fromX, fromY, toX, toY) {
  const dx = toX - fromX;
  const dy = toY - fromY;
  if (dx === 0 && dy === 0) return '↑';
  const bearing = Math.atan2(dx, -dy);
  const octant = ((Math.round(bearing / (Math.PI / 4)) % 8) + 8) % 8;
  return RAIN_NEAR_ARROWS[octant];
}

function scanLocalRain(canvas, ux, uy, radiusPx) {
  const W = canvas.width;
  const H = canvas.height;
  if (ux < 0 || uy < 0 || ux >= W || uy >= H) return null;
  const x0 = Math.max(0, ux - radiusPx);
  const y0 = Math.max(0, uy - radiusPx);
  const x1 = Math.min(W - 1, ux + radiusPx);
  const y1 = Math.min(H - 1, uy + radiusPx);
  const bw = x1 - x0 + 1;
  const data = canvas.getContext('2d').getImageData(x0, y0, bw, y1 - y0 + 1).data;
  const levelAt = (x, y) => {
    const i = ((y - y0) * bw + (x - x0)) * 4;
    return rainLevelForColor(data[i], data[i + 1], data[i + 2]);
  };
  const onUser = levelAt(ux, uy) > 0;
  let bestRain = null;
  let bestDry = null;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dist = Math.hypot(x - ux, y - uy);
      if (dist > radiusPx) continue;
      const level = levelAt(x, y);
      if (level > 0) {
        if (
          !bestRain ||
          dist < bestRain.dist ||
          (dist === bestRain.dist && level > bestRain.level)
        ) {
          bestRain = { dist, x, y, level };
        }
      } else if (dist > 0 && (!bestDry || dist < bestDry.dist)) {
        bestDry = { dist, x, y };
      }
    }
  }
  return { onUser, bestRain, bestDry };
}

function rainNearRadiusKm() {
  return (RAIN_NEAR_ENTER_MIN * WALK_M_PER_MIN) / 1000;
}

function addRainNearCircleLayer() {
  if (!map || !styleReady) return;
  if (map.getSource('rain-near-circle')) {
    updateRainNearCircle();
    return;
  }
  map.addSource('rain-near-circle', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] },
  });
  map.addLayer({
    id: 'rain-near-circle',
    type: 'line',
    source: 'rain-near-circle',
    layout: { visibility: 'none', 'line-cap': 'butt', 'line-join': 'round' },
    paint: {
      // Same blue as MapLibre's user-location puck.
      'line-color': '#1da1f2',
      'line-width': 1.5,
      'line-dasharray': [2, 2],
      'line-opacity': 0.85,
    },
  });
  updateRainNearCircle();
}

function updateRainNearCircle() {
  if (
    !map ||
    !styleReady ||
    !map.getSource('rain-near-circle') ||
    !map.getLayer('rain-near-circle')
  )
    return;
  const visible = rainNearTracking && rainNearLng != null && rainNearLat != null;
  map.setLayoutProperty('rain-near-circle', 'visibility', visible ? 'visible' : 'none');
  const ring = visible
    ? circlePolygon(rainNearLng, rainNearLat, rainNearRadiusKm()).coordinates[0]
    : null;
  map.getSource('rain-near-circle').setData({
    type: 'FeatureCollection',
    features: ring
      ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: ring } }]
      : [],
  });
}

// Returns a local awareness line, or null to leave the island-wide summary alone.
function rainNearLine(canvas) {
  rainNearHit = null;
  if (!rainNearTracking || rainNearLng == null || rainNearLat == null) {
    rainNearShown = false;
    updateRainNearLink();
    return null;
  }
  const { x: ux, y: uy } = lngLatToRadarPixel(rainNearLng, rainNearLat);
  const enterPx = (RAIN_NEAR_ENTER_MIN * WALK_M_PER_MIN) / RAIN_NEAR_M_PER_PX;
  const exitPx = (RAIN_NEAR_EXIT_MIN * WALK_M_PER_MIN) / RAIN_NEAR_M_PER_PX;
  const limit = rainNearShown ? exitPx : enterPx;
  const result = scanLocalRain(canvas, ux, uy, Math.ceil(limit));
  if (!result) {
    rainNearShown = false;
    updateRainNearLink();
    return null;
  }
  let line = null;
  if (!result.onUser) {
    const hit = result.bestRain;
    if (hit && hit.dist <= limit) {
      const arrow = bearingArrow(ux, uy, hit.x, hit.y);
      const word = LEVEL_WORDS[hit.level].toLowerCase();
      line = `Rain ~${rainNearWalkMinutes(hit.dist)} min ${arrow} · ${word}.`;
      const to = pixelLngLat(hit.y * NOWCAST_SIZE + hit.x);
      rainNearHit = {
        fromLng: rainNearLng,
        fromLat: rainNearLat,
        toLng: to.lng,
        toLat: to.lat,
        minutes: rainNearWalkMinutes(hit.dist),
      };
    }
  } else if (result.bestDry && result.bestDry.dist <= limit) {
    const arrow = bearingArrow(ux, uy, result.bestDry.x, result.bestDry.y);
    line = `Clear ~${rainNearWalkMinutes(result.bestDry.dist)} min ${arrow}.`;
  }
  rainNearShown = Boolean(line);
  updateRainNearLink();
  return line;
}

function addRainNearLinkLayer() {
  if (!map || !styleReady) return;
  if (map.getSource('rain-near-link')) {
    updateRainNearLink();
    return;
  }
  map.addSource('rain-near-link', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] },
  });
  map.addLayer({
    id: 'rain-near-link',
    type: 'line',
    source: 'rain-near-link',
    layout: { visibility: 'none', 'line-cap': 'butt' },
    paint: {
      'line-color': '#0b6ea8',
      'line-width': 1.75,
      'line-dasharray': [4, 3],
      'line-opacity': 0.9,
    },
  });
  map.addLayer({
    id: 'rain-near-link-label',
    type: 'symbol',
    source: 'rain-near-link',
    filter: ['==', ['geometry-type'], 'Point'],
    layout: {
      visibility: 'none',
      'text-field': ['get', 'minutes'],
      'text-font': ['Noto Sans Bold'],
      'text-size': 11,
      'text-allow-overlap': false,
      'text-ignore-placement': false,
    },
    paint: {
      'text-color': '#0b6ea8',
      'text-halo-color': boundaryTextHalo(),
      'text-halo-width': 2,
    },
  });
  updateRainNearLink();
}

function updateRainNearLink() {
  if (!map || !styleReady || !map.getSource('rain-near-link') || !map.getLayer('rain-near-link'))
    return;
  const visible = Boolean(rainNearHit);
  map.setLayoutProperty('rain-near-link', 'visibility', visible ? 'visible' : 'none');
  map.getSource('rain-near-link').setData({
    type: 'FeatureCollection',
    features: visible
      ? [
          {
            type: 'Feature',
            properties: { minutes: `${rainNearHit.minutes} min` },
            geometry: {
              type: 'LineString',
              coordinates: [
                [rainNearHit.fromLng, rainNearHit.fromLat],
                [rainNearHit.toLng, rainNearHit.toLat],
              ],
            },
          },
          {
            type: 'Feature',
            properties: { minutes: `${rainNearHit.minutes} min` },
            geometry: {
              type: 'Point',
              coordinates: [
                (rainNearHit.fromLng + rainNearHit.toLng) / 2,
                (rainNearHit.fromLat + rainNearHit.toLat) / 2,
              ],
            },
          },
        ]
      : [],
  });
  updateRainNearLinkLabelVisibility();
}

function updateRainNearLinkLabelVisibility() {
  if (!map || !styleReady || !map.getLayer('rain-near-link-label')) return;
  if (!rainNearHit) {
    map.setLayoutProperty('rain-near-link-label', 'visibility', 'none');
    return;
  }
  const a = map.project([rainNearHit.fromLng, rainNearHit.fromLat]);
  const b = map.project([rainNearHit.toLng, rainNearHit.toLat]);
  const screenLen = Math.hypot(a.x - b.x, a.y - b.y);
  map.setLayoutProperty('rain-near-link-label', 'visibility', screenLen < 48 ? 'none' : 'visible');
}

function updateRainSummary({ force = false } = {}) {
  const host = document.getElementById('rain-summary');
  const rollEl = document.getElementById('rain-summary-text');
  const ts = allTimestamps[currentIndex] ? new Date(allTimestamps[currentIndex]).getTime() : null;
  const frame = ts != null ? framesMap[70]?.get(ts) : null;
  const key =
    frame && !failedImageActive(frame.url) ? frameImageKey(70, frame, clipBoundaries) : null;
  const liveSlot = newestLiveSlot(70);
  const isLive = !frame?.nowcast && ts != null && ts === liveSlot;
  const posSig = rainNearTracking && rainNearLng != null ? `${rainNearLng},${rainNearLat}` : '';
  const cacheKey =
    key == null ? null : isLive ? `${key}|${posSig}|${rainNearShown ? 1 : 0}` : `${key}||0`;
  if (!force && cacheKey === summaryShownKey) return;
  const req = ++summaryRequest;
  if (!key) {
    summaryShownKey = null;
    rainNearShown = false;
    applyRainSummary(host, rollEl, '');
    return;
  }
  if (frame.nowcast) {
    const entry = nowcastCanvases.get(ts);
    const minutes = Math.max(5, Math.round((ts - newestLiveSlot(70)) / 60000));
    summaryShownKey = cacheKey;
    const text = entry ? summarizeForecast(entry, minutes) : null;
    applyRainSummary(host, rollEl, text || '');
    return;
  }
  const promise = frameImageCache.get(key) || prepareFrameImage(70, frame);
  promise
    .then((canvas) => {
      if (req !== summaryRequest) return;
      if (isLive) {
        const local = rainNearLine(canvas);
        if (local) {
          summaryShownKey = `${key}|${posSig}|1`;
          applyRainSummary(host, rollEl, local);
          return;
        }
      }
      const rainyAreas = analyzeRadar(canvas);
      const text = rainyAreas.length ? summarizeRain(rainyAreas) : null;
      summaryShownKey = isLive ? `${key}|${posSig}|0` : `${key}||0`;
      applyRainSummary(host, rollEl, text || '');
    })
    .catch(() => {});
}

const timeSlider = document.getElementById('time-slider');
function commitIndex(index) {
  showFrame(index);
  const slotMs = allTimestamps[index] ? new Date(allTimestamps[index]).getTime() : null;
  pinnedSlot = index === allTimestamps.length - 1 ? null : slotMs;
}
// Pointermove fires faster than the frame rate; commit at most one scrub step per frame.
let pendingCommitIndex = -1;
let commitRafId = 0;
function scheduleCommit(index) {
  pendingCommitIndex = index;
  if (commitRafId) return;
  commitRafId = requestAnimationFrame(() => {
    commitRafId = 0;
    const i = pendingCommitIndex;
    pendingCommitIndex = -1;
    if (i >= 0 && i !== currentIndex) commitIndex(i);
  });
}
function commitIndexNow(index) {
  pendingCommitIndex = -1;
  if (commitRafId) {
    cancelAnimationFrame(commitRafId);
    commitRafId = 0;
  }
  commitIndex(index);
}
function tickIndexFromX(clientX) {
  if (tickMidpoints.length !== document.getElementById('slider-ticks').children.length - 1) {
    computeTickMidpoints();
  }
  for (let i = 0; i < tickMidpoints.length; i++) {
    if (clientX < tickMidpoints[i]) return i;
  }
  return tickMidpoints.length;
}
const sliderTicks = document.getElementById('slider-ticks');
const scanFoot = document.querySelector('.scan-foot');
// The time labels sit under the ticks; scrub them too so a tap never dead-ends.
function scrubMove(e) {
  if (allTimestamps.length < 2) return;
  if (playbackTimer) setPlayback(false);
  scheduleCommit(tickIndexFromX(e.clientX));
}
function scrubDown(e) {
  if (allTimestamps.length < 2) return;
  setPlayback(false);
  commitIndexNow(tickIndexFromX(e.clientX));
}
for (const el of [sliderTicks, scanFoot]) {
  el.addEventListener('pointermove', scrubMove);
  el.addEventListener('pointerdown', scrubDown);
}
timeSlider.addEventListener('input', (e) => {
  setPlayback(false);
  scheduleCommit(parseInt(e.target.value));
});
timeSlider.addEventListener('change', (e) => {
  setPlayback(false);
  commitIndexNow(parseInt(e.target.value));
});
timeSlider.addEventListener('keyup', () => {
  setPlayback(false);
  commitIndexNow(parseInt(timeSlider.value));
});

const playbackButton = document.getElementById('playback-btn');
function setPlayback(on) {
  clearInterval(playbackTimer);
  playbackTimer = on
    ? setInterval(() => {
        if (allTimestamps.length < 2) return;
        commitIndex((currentIndex + 1) % allTimestamps.length);
      }, 1000)
    : null;
  playbackButton.setAttribute('aria-pressed', String(on));
  playbackButton.setAttribute('aria-label', on ? 'Stop radar timeline' : 'Play radar timeline');
  playbackButton.title = on ? 'Stop radar timeline' : 'Play radar timeline';
}
playbackButton.addEventListener('click', () => {
  if (allTimestamps.length < 2) return;
  setPlayback(!playbackTimer);
});

function restartCountdown() {
  // Busy mode owns the donut; countdown resumes when setBusy clears.
  if (busyCount > 0) return;
  const el = document.getElementById('refresh-donut');
  const duration = Math.max(1, Math.round((nextFetchAt - Date.now()) / 1000));
  el.querySelector('.donut-progress').style.animationDuration = `${duration}s`;
  el.classList.remove('anim');
  void el.offsetWidth;
  el.classList.add('anim');
}

function tickCountdown() {
  const el = document.getElementById('refresh-donut');
  if (el.classList.contains('loading')) return;
  const remaining = Math.max(0, Math.ceil((nextFetchAt - Date.now()) / 1000));
  const label = `Next update in ${remaining}s`;
  setRoll(document.getElementById('donut-roll'), String(remaining), ROLL_DONUT);
  el.setAttribute('title', label);
  el.setAttribute('aria-label', label);
  if (showNowcast && nowcastCanvases.size) updateScanForecast();
}

pruneApiCache();
registerServiceWorker();
initMap();
document.addEventListener('visibilitychange', refreshClouds);
window.addEventListener('online', refreshClouds);
refreshClouds();
fetchAtSlot();
restartCountdown();
function refreshAfterWake() {
  pruneApiCache();
  retryPendingStyleSwap();
  // A fetch that hung across sleep must not block every later attempt.
  inflightFetches.clear();
  if (Date.now() - lastFetchStart > 60 * 1000) fetchRadarBusy = false;
  if (showWind || showNowcast || showTemp) loadWind({ forNowcast: showNowcast });
  if (showTemp) refreshTemp();
  if (showPsi) refreshAirQuality();
  if (showForecast) refreshForecast();
  // pollRanges was snapshotted before the last image loads settled, so re-read it:
  // a wake inside the hatched window must poll now, not wait for the slot boundary.
  if (pollSlotMs) pollRanges = missingRangesFor(pollSlotMs);
  if (pollRanges.length) {
    pollOnce();
    return;
  }
  // Judge freshness by the data, not by the last attempt: a fetch that failed while
  // throttled/offline still stamped lastFetchStart, and its frames' URLs then age out.
  if (radarDataStale() || Date.now() - lastFetchStart > SLOT_MS) {
    fetchAtSlot();
    return;
  }
  // Same frames, but a frozen/style-reloaded map can have lost its radar textures; the
  // shown keys still match then, so forget the lost ranges before re-applying.
  if (allTimestamps.length) {
    forgetLostFrames('wake');
    showFrame(currentIndex);
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  refreshAfterWake();
});
// bfcache restore skips module init; treat it like a wake so we don't sit on dead URLs.
window.addEventListener('pageshow', (e) => {
  if (e.persisted) refreshAfterWake();
});
// A frozen (not just hidden) page resumes with every timer it missed; treat it the same.
document.addEventListener('resume', refreshAfterWake);
window.addEventListener('online', () => {
  retryPendingStyleSwap();
  if (radarDataStale()) fetchAtSlot();
});
setInterval(tickCountdown, 1000);
setInterval(radarWatchdog, POLL_INTERVAL);
