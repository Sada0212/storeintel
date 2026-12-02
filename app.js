/* StoreIntel PWA — app.js v64
   Flow (v64):
   SETUP (once):  store name only
   HOME (one page, every month): two cards —
     📊 Sales Report        → sales mapping + sales file
     📋 Opportunity Report  → NP mapping (optional) + NP register
   Upload EITHER card or BOTH. Generate builds whatever was added:
     sales only → sales report · NP only → Opportunity report ·
     both → both + toggle (+ warning if the two periods differ).

   v64 CHANGE FROM v61 (decision DEC-UPLOAD-v1.0, 2026-12-01):
   - Removed the sales gates that blocked an NP-only report:
       startGenerate() returned early without a sales file;
       setup could not be finished without a sales mapping;
       loadFromStorage() returned null without a sales mapping.
   - All four uploads (2 mappings + 2 data files) moved onto one page.
   - Sales and NP pipelines run independently: if one file fails, the
     other report still renders and the failure is shown in the header.
   - "Change store" now also clears both mapping files.

   v61 CHANGE FROM v60:
   The Mapping Review screen's Opportunity tab was hiding itself
   entirely whenever the uploaded Opportunity mapping template parsed
   to 0 fields — with no explanation shown anywhere. Now the tab
   always appears once a file uploads and parses without error; a
   0-field result shows an explanatory warning inside the tab instead
   of vanishing silently. (Styling for .mapping-review-tabs / .mr-tab
   — previously unstyled, causing a full-width "box spill" look — is
   fixed in style.css.)

   v60 CHANGE FROM v58:
   PDF export was still including POS content when printing from the Opp
   view, even though the screen correctly showed Opp beforehand — the
   CSS-only @media print filtering (data-report-view attribute) wasn't
   being honored reliably by the device's print/PDF rendering pass.
   Fixed by forcing the inactive report type's panels hidden via inline
   style('display','none','important') directly in JS right before
   window.print() fires — this is guaranteed to win the CSS cascade
   regardless of print-engine quirks, then restored on 'afterprint'
   (with a timeout fallback).

   v58 CHANGE FROM v57:
   PDF download was printing BOTH POS and Opportunity content together,
   regardless of which view was on screen. Root cause: print CSS forced
   every .tab-panel to display, with no awareness of which report type
   was active. Fix: _applyReportView() now stamps the current view onto
   <body data-report-view="pos|opp">, and style.css print rules use that
   attribute to hide the inactive report type's panels during print.

   v57 CHANGE FROM v56:
   Root cause of "Opportunity Report never appears, toggle button never shows"
   — the Opportunity render block was gated behind:
       const oppContainer = document.getElementById('opp-report-container');
       if (oppContainer) { ...render... }
   This element does not exist anywhere in index.html. renderOppReportPWA()
   (the PWA-native renderer, v1.1) writes directly into .tab-bar and
   .tab-panels — it never needed this container. Because the element was
   always null, the entire render block silently never executed: no error,
   no log, no toast, no toggle button. Confirmed by console output ending
   cleanly right after "[OPP INGESTION] Complete" with zero further
   Opportunity-related log lines.
   FIX: removed the dead container check. Render block now runs directly
   off successful ingestion, matching how renderOppReportPWA() actually
   works.
*/
'use strict';

// ── STATE ─────────────────────────────────────────────────────────
const state = {
  storeName:          '',
  mappingFileBuffer:  null,
  mappingFileName:    '',
  parsedMapping:      null,   // { mapping, filledCount, missingMandatory }
  posFileBuffer:      null,
  posFileName:        '',
  ingestResult:       null,
  deferredInstall:    null,
};

// ── OPPORTUNITY STATE (v55) ───────────────────────────────────────
let _oppFileBuffer = null;   // set when owner selects NP file upfront

// ── STORAGE KEYS ──────────────────────────────────────────────────
const STORE_KEY      = 'si_store_name';
const MAPPING_KEY    = 'si_mapping';
const MAPPING_B64KEY = 'si_mapping_b64'; // raw mapping file as base64 — re-parsed fresh each time

function saveToStorage(storeName, mappingData, mappingB64 = null) {
  try {
    localStorage.setItem(STORE_KEY,   storeName);
    localStorage.setItem(MAPPING_KEY, JSON.stringify(mappingData));
    if (mappingB64) localStorage.setItem(MAPPING_B64KEY, mappingB64);
  } catch(e) { console.warn('Storage save failed', e); }
}


// ══════════════════════════════════════════════════════════════════
// INDEXED DB — Report History (v45)
// Stores last 3 reports per store. Survives tab/browser close.
// ══════════════════════════════════════════════════════════════════
const IDB_NAME    = 'StoreIntelDB';
const IDB_VERSION = 1;
const IDB_STORE   = 'reports';
const MAX_REPORTS = 3;

function openIDB() {
  return new Promise((res, rej) => {
    if (!window.indexedDB) { rej(new Error('IndexedDB not supported')); return; }
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        const store = db.createObjectStore(IDB_STORE, { keyPath: 'id', autoIncrement: true });
        store.createIndex('by_store', 'storeName', { unique: false });
        store.createIndex('by_store_time', ['storeName','savedAt'], { unique: false });
      }
    };
    req.onsuccess = e => res(e.target.result);
    req.onerror   = e => { console.warn('[IDB] open error', e.target.error); rej(e.target.error); };
    req.onblocked = () => { console.warn('[IDB] blocked'); rej(new Error('IDB blocked')); };
  });
}

async function idbGetReports(storeName) {
  try {
    const db  = await openIDB();
    return new Promise((res, rej) => {
      const tx  = db.transaction(IDB_STORE, 'readonly');
      const idx = tx.objectStore(IDB_STORE).index('by_store');
      const req = idx.getAll(storeName);
      req.onsuccess = () => {
        // Sort newest first
        const sorted = (req.result || []).sort((a,b) =>
          new Date(b.savedAt) - new Date(a.savedAt)
        );
        res(sorted.slice(0, MAX_REPORTS));
      };
      req.onerror = () => rej(req.error);
    });
  } catch(e) { console.warn('[IDB] getReports failed', e); return []; }
}

async function idbSaveReport(storeName, fileName, rows) {
  try {
    const db = await openIDB();

    // Compute summary for drawer card display
    const sales = rows.filter(r => r.is_sale !== false);
    const dates = rows.map(r => r.transaction_date_str).filter(Boolean).sort();
    const gross = sales.reduce((s,r) => s + (parseFloat(r.gross_value)||0), 0);
    const bills = new Set(sales.map(r => r.invoice_number).filter(Boolean)).size || sales.length;

    // Serialise rows: convert Date objects to ISO strings so IDB stores cleanly
    const serialisedRows = rows.map(r => ({
      ...r,
      transaction_date: r.transaction_date instanceof Date
        ? r.transaction_date.toISOString()
        : (r.transaction_date || null),
    }));

    const record = {
      storeName,
      fileName,
      savedAt:      new Date().toISOString(),
      periodStart:  dates[0] || '',
      periodEnd:    dates[dates.length - 1] || '',
      txnCount:     sales.length,
      billCount:    bills,
      grossTotal:   gross,
      transactions: serialisedRows,
    };

    // Deduplicate — skip if same filename + same period already saved
    const existing = await idbGetReports(storeName);
    const alreadySaved = existing.some(r =>
      r.fileName === fileName &&
      r.periodStart === record.periodStart &&
      r.periodEnd   === record.periodEnd
    );
    if (alreadySaved) {
      console.log('[IDB] duplicate — skipping save');
      return true; // treat as success, just don't duplicate
    }

    // Enforce MAX_REPORTS per store — delete oldest if at cap
    if (existing.length >= MAX_REPORTS) {
      const toDelete = existing.slice(MAX_REPORTS - 1);
      await Promise.all(toDelete.map(r => idbDeleteReport(r.id)));
    }

    // Write new record
    return new Promise((res, rej) => {
      const tx     = db.transaction(IDB_STORE, 'readwrite');
      const addReq = tx.objectStore(IDB_STORE).add(record);
      addReq.onsuccess = () => { console.log('[IDB] report saved'); res(true); };
      addReq.onerror   = () => { console.warn('[IDB] add failed', addReq.error); rej(addReq.error); };
    });

  } catch(e) {
    console.warn('[IDB] saveReport failed:', e);
    return false;
  }
}

async function idbDeleteReport(id) {
  try {
    const db = await openIDB();
    return new Promise((res, rej) => {
      const tx  = db.transaction(IDB_STORE, 'readwrite');
      const req = tx.objectStore(IDB_STORE).delete(id);
      req.onsuccess = () => res(true);
      req.onerror   = () => rej(req.error);
    });
  } catch(e) { return false; }
}

function loadFromStorage() {
  // v64: store name alone is a valid saved state — the sales mapping is
  // now optional (needed only when a sales file is uploaded). Previously
  // this returned null without a sales mapping, which forced every user
  // through the sales setup before the Opportunity report was reachable.
  try {
    const name    = localStorage.getItem(STORE_KEY);
    if (!name) return null;
    const mapping = localStorage.getItem(MAPPING_KEY);
    const b64     = localStorage.getItem(MAPPING_B64KEY);
    let mappingData = null;
    // Always re-parse mapping from raw file if available — picks up any new field aliases
    if (b64) {
      try {
        const buf = Uint8Array.from(atob(b64), c => c.charCodeAt(0)).buffer;
        mappingData = Ingestion.readMappingFile(buf);
      } catch(e) { /* fall through to saved mapping */ }
    }
    if (!mappingData && mapping) {
      try { mappingData = JSON.parse(mapping); } catch(e) {}
    }
    return { storeName: name, mappingData, mappingB64: b64 };
  } catch(e) {}
  return null;
}

// v64: true only when a sales mapping exists AND has every required field
function hasSalesMapping(mappingData) {
  if (!mappingData || !mappingData.mapping) return false;
  return Ingestion.MANDATORY_FIELDS.every(f => !!mappingData.mapping[f]);
}

function clearStorage() {
  // v64: also clears raw sales mapping + Opportunity mapping, so
  // "Change store" really starts clean (v63 left both behind).
  try {
    localStorage.removeItem(STORE_KEY);
    localStorage.removeItem(MAPPING_KEY);
    localStorage.removeItem(MAPPING_B64KEY);
    localStorage.removeItem('si_opp_mapping_b64');
  } catch(e) {}
}

// ── SCREEN ROUTER ─────────────────────────────────────────────────
function showScreen(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  const el = document.getElementById(id);
  if (el) el.classList.add('active');
  window.scrollTo(0, 0);

  // Hard guard: explicitly hide report-only chrome on every non-report screen
  // This survives any service worker caching issues
  const onReport = (id === 'screen-report');
  const rptHeader = document.querySelector('.rpt-header');
  const tabBar    = document.querySelector('.tab-bar');
  const brandFoot = document.querySelector('.brand-footer');
  const filterMnt = document.getElementById('siFilterBarMount');
  if (rptHeader) rptHeader.style.display = onReport ? '' : 'none';
  if (tabBar)    tabBar.style.display    = onReport ? '' : 'none';
  if (filterMnt) filterMnt.style.display = onReport ? '' : 'none';
  // When leaving report screen, reset to POS view
  if (!onReport) {
    _currentView = 'pos';
    // Show all POS tabs, hide Opp tabs
    document.querySelectorAll('[data-report="opp"]').forEach(el => el.style.display = 'none');
    document.querySelectorAll('.tab-btn:not([data-report])').forEach(b => b.style.display = '');
    document.querySelectorAll('.tab-panel:not([data-report])').forEach(p => p.style.display = '');
  }
  // brand-footer shows on ALL screens — never hidden
}

// ── NETWORK STATUS ────────────────────────────────────────────────
function updateNetworkStatus() {
  const dot   = document.getElementById('status-dot');
  const label = document.getElementById('status-label');
  dot.className     = 'status-dot ' + (navigator.onLine ? 'online' : 'offline');
  label.textContent = navigator.onLine ? 'Online' : 'Offline';
}
window.addEventListener('online',  updateNetworkStatus);
window.addEventListener('offline', updateNetworkStatus);

// ══════════════════════════════════════════════════════════════════
// SETUP SCREEN — store name + mapping file
// ══════════════════════════════════════════════════════════════════
function initSetupScreen() {
  // v64: setup is now ONLY the store name. All file uploads (both
  // mappings, both data files) live together on the home screen.
  const storeInput  = document.getElementById('setup-store-name');
  const continueBtn = document.getElementById('btn-setup-continue');

  storeInput.addEventListener('input', () => {
    state.storeName = storeInput.value.trim();
    continueBtn.disabled = !state.storeName;
  });

  continueBtn.addEventListener('click', () => {
    if (!state.storeName) return;
    try { localStorage.setItem(STORE_KEY, state.storeName); } catch(e) {}
    const saved = loadFromStorage();
    loadHomeScreen(state.storeName, saved ? saved.mappingData : null);
    showScreen('screen-home');
  });
}

// ══════════════════════════════════════════════════════════════════
// MAPPING REVIEW SCREEN
// ══════════════════════════════════════════════════════════════════
function buildMappingReview(storeName, parsed) {
  document.getElementById('review-store-name').textContent = storeName;

  const LABELS    = Ingestion.FIELD_LABELS;
  const MANDATORY = Ingestion.MANDATORY_FIELDS;
  const mapping   = parsed.mapping;

  // Mandatory rows
  const mandatoryEl = document.getElementById('review-mandatory-rows');
  mandatoryEl.innerHTML = MANDATORY.map(field => {
    const col     = mapping[field];
    const found   = !!col;
    const icon    = found ? '✅' : '❌';
    const colClass = found ? '' : 'mandatory-missing';
    const colText  = found ? col : 'NOT FOUND in mapping file';
    return `
      <div class="review-row">
        <span class="review-row-icon">${icon}</span>
        <span class="review-row-field">${LABELS[field] || field}</span>
        <span class="review-row-col ${colClass}">${colText}</span>
      </div>`;
  }).join('');

  // Optional rows — only show ones that ARE mapped
  const optionalEl = document.getElementById('review-optional-rows');
  const optional   = Object.keys(LABELS).filter(f => !MANDATORY.includes(f));
  const mappedOptional = optional.filter(f => mapping[f]);
  const unmappedOptional = optional.filter(f => !mapping[f]);

  optionalEl.innerHTML = [
    ...mappedOptional.map(field => `
      <div class="review-row">
        <span class="review-row-icon">✅</span>
        <span class="review-row-field">${LABELS[field] || field}</span>
        <span class="review-row-col">${mapping[field]}</span>
      </div>`),
    ...unmappedOptional.map(field => `
      <div class="review-row">
        <span class="review-row-icon" style="opacity:0.3">○</span>
        <span class="review-row-field">${LABELS[field] || field}</span>
        <span class="review-row-col not-found">not mapped</span>
      </div>`),
  ].join('');

  // Warning if mandatory fields missing
  const missingMandatory = MANDATORY.filter(f => !mapping[f]);
  const warningEl        = document.getElementById('review-warning');
  const confirmBtn       = document.getElementById('btn-review-confirm');

  if (missingMandatory.length > 0) {
    const missingNames = missingMandatory.map(f => LABELS[f] || f).join(', ');
    document.getElementById('review-warning-text').textContent =
      `Missing required fields: ${missingNames}. Please fill these in your mapping template and upload again.`;
    warningEl.classList.remove('hidden');
    confirmBtn.disabled = true;
  } else {
    warningEl.classList.add('hidden');
    confirmBtn.disabled = false;
  }

  // v55: Show Opportunity mapping tab if Opp mapping was uploaded in setup
  _buildOppMappingReview();
}

function _buildOppMappingReview() {
  const oppTabBtn  = document.getElementById('mr-tab-opp');
  const oppRowsEl  = document.getElementById('review-opp-rows');
  if (!oppTabBtn || !oppRowsEl) return;

  const saved = localStorage.getItem('si_opp_mapping_b64');
  if (!saved) { oppTabBtn.style.display = 'none'; return; }

  // Opp engine may not be loaded yet — retry after short delay
  if (typeof parseOppMappingTemplate !== 'function') {
    setTimeout(_buildOppMappingReview, 300);
    return;
  }

  let tmpl = null;
  try {
    tmpl = parseOppMappingTemplate(saved);
  } catch(e) { oppTabBtn.style.display = 'none'; return; }

  // v61: previously this hid the ENTIRE tab whenever 0 fields were
  // detected, which silently swallowed the failure — no way to see
  // WHY nothing mapped. Now the tab always shows once a file parses
  // without error; a 0-field result surfaces as a visible warning
  // inside the tab instead of disappearing.
  if (!tmpl) { oppTabBtn.style.display = 'none'; return; }

  // Show the tab
  oppTabBtn.style.display = '';

  // Field labels for Opp schema
  const OPP_LABELS = {
    np_date:              'Date',
    np_salesperson:       'Salesperson / RSO',
    np_reason:            'NP Reason',
    np_category:          'Category',
    np_value:             'Value',
    np_customer_name:     'Customer Name',
    np_mobile:            'Mobile',
    np_customer_type:     'New / Old Customer',
    np_occasion:          'Occasion',
    np_gender:            'Gender',
    np_product_shown:     'Product Available',
    np_alternate_offered: 'Endless Aisle',
    np_team:              'Team',
    np_remarks:           'Remarks',
    np_karat:             'Karat',
    np_gold_rate:         'Gold Rate',
    np_weight_g:          'Weight (g)',
    np_cluster:           'Cluster',
    np_amc_pct:           'AMC %',
    np_size:              'Size / Length',
    np_dia_carat:         'Dia Carat',
    np_attended_by:       'Attended By',
    np_design_req:        'Design Request',
    np_quantity:          'Quantity',
  };

  const mapping = tmpl.mapping || {};
  const rows = Object.entries(OPP_LABELS).map(([field, label]) => {
    const col   = mapping[field];
    const found = !!col;
    return `<div class="review-row">
      <span class="review-row-icon">${found ? '✅' : '<span style="opacity:0.3">○</span>'}</span>
      <span class="review-row-field">${label}</span>
      <span class="review-row-col ${found ? '' : 'not-found'}">${col || 'not mapped'}</span>
    </div>`;
  });

  let rowsHtml = rows.join('');
  if (tmpl.filledCount === 0) {
    rowsHtml = `<div class="review-warning" style="margin-bottom:12px">
      <span class="warning-icon">⚠️</span>
      <span>No columns were detected in this mapping file. Check that the header row matches the Opportunity mapping template exactly — or skip this and the report will still auto-detect columns directly from your NP file when you generate it.</span>
    </div>` + rowsHtml;
  }
  oppRowsEl.innerHTML = rowsHtml;
}

function initMappingReviewScreen() {
  document.getElementById('btn-review-back').addEventListener('click', () => showScreen('screen-home'));

  document.getElementById('btn-review-confirm').addEventListener('click', () => {
    const saved = loadFromStorage();
    const isUpdate = !!saved; // already had a mapping before

    const mappingData = {
      mapping:      state.parsedMapping.mapping,
      filledCount:  state.parsedMapping.filledCount,
      savedAt:      new Date().toISOString(),
    };
    // Also save raw mapping file as base64 so it can be re-parsed fresh on every upload
    let mappingB64 = null;
    if (state.mappingFileBuffer) {
      try {
        const bytes = new Uint8Array(state.mappingFileBuffer);
        mappingB64 = btoa(String.fromCharCode(...bytes));
      } catch(e) {}
    }
    saveToStorage(state.storeName, mappingData, mappingB64);
    showToast(isUpdate ? 'Mapping updated ✓' : 'Mapping saved ✓');
    loadHomeScreen(state.storeName, mappingData);
    showScreen('screen-home');
  });
}

// ══════════════════════════════════════════════════════════════════
// HOME SCREEN — every month
// ══════════════════════════════════════════════════════════════════
function loadHomeScreen(storeName, mappingData) {
  document.getElementById('home-store-name').textContent = storeName;

  const LABELS    = Ingestion.FIELD_LABELS;
  const MANDATORY = Ingestion.MANDATORY_FIELDS;
  const mapping   = (mappingData && mappingData.mapping) || {};

  // Sales card — mapping row
  const statusEl  = document.getElementById('home-mapping-status');
  const viewBtn   = document.getElementById('btn-toggle-mapping');
  const changeTxt = document.getElementById('sales-map-change-text');
  if (!mappingData) {
    statusEl.textContent = 'Mapping file needed for sales';
    statusEl.className   = 'rcard-map-text';
    if (viewBtn) viewBtn.style.display = 'none';
    if (changeTxt) changeTxt.textContent = 'Add';
  } else {
    const missing = MANDATORY.filter(f => !mapping[f]);
    statusEl.textContent = missing.length === 0
      ? `✓ Mapping saved · ${mappingData.filledCount} columns`
      : `⚠ Mapping missing ${missing.length} required field${missing.length > 1 ? 's' : ''}`;
    statusEl.className   = 'rcard-map-text ' + (missing.length === 0 ? 'ok' : 'need');
    if (viewBtn) viewBtn.style.display = '';
    if (changeTxt) changeTxt.textContent = 'Change';
  }

  // Mapping summary rows (collapsible)
  const summaryRows = document.getElementById('mapping-summary-rows');
  summaryRows.innerHTML = Object.keys(LABELS).map(field => {
    const col   = mapping[field];
    const found = !!col;
    return `
      <div class="mapping-row">
        <span class="mcheck">${found ? '✓' : '○'}</span>
        <span class="mfield">${LABELS[field] || field}</span>
        <span class="mcol ${found ? '' : 'missing'}">${col || '—'}</span>
      </div>`;
  }).join('');

  updateOppMapRow();
  refreshHomeState();
}

// v64: Opportunity card — mapping row text
function updateOppMapRow() {
  const el  = document.getElementById('opp-mapping-label');
  const txt = document.getElementById('opp-map-change-text');
  if (!el) return;
  let count = 0;
  const saved = localStorage.getItem('si_opp_mapping_b64');
  if (saved && typeof parseOppMappingTemplate === 'function') {
    try { count = parseOppMappingTemplate(saved).filledCount || 0; } catch(e) { count = 0; }
  }
  if (count > 0) {
    el.textContent = `✓ Mapping saved · ${count} fields`;
    el.className   = 'rcard-map-text ok';
    if (txt) txt.textContent = 'Change';
  } else {
    el.textContent = 'No mapping file — columns will be auto-detected';
    el.className   = 'rcard-map-text';
    if (txt) txt.textContent = 'Add';
  }
}

// v64: single source of truth for chips, Generate button label + hint
function refreshHomeState() {
  const saved      = loadFromStorage();
  const salesMapOk = hasSalesMapping(saved && saved.mappingData);
  const posFile    = !!state.posFileBuffer;
  const oppFile    = !!_oppFileBuffer;
  const posReady   = posFile && salesMapOk;

  const setChip = (id, text, cls) => {
    const c = document.getElementById(id);
    if (!c) return;
    c.textContent = text;
    c.className   = 'rcard-chip' + (cls ? ' ' + cls : '');
  };
  if (!posFile)        setChip('sales-chip', 'Not added', '');
  else if (posReady)   setChip('sales-chip', '✓ Ready', 'ready');
  else                 setChip('sales-chip', 'Needs mapping', 'warn');
  setChip('opp-chip', oppFile ? '✓ Ready' : 'Not added', oppFile ? 'ready' : '');

  const genBtn = document.getElementById('btn-generate');
  if (genBtn) {
    genBtn.disabled = !(posReady || oppFile);
    genBtn.textContent =
      posReady && oppFile ? 'Generate Both Reports' :
      posReady            ? 'Generate Sales Report' :
      oppFile             ? 'Generate Opportunity Report' :
                            'Generate Report';
  }

  const hint = document.getElementById('generate-hint');
  if (hint) {
    if (posFile && !salesMapOk) {
      hint.textContent = 'Your sales file needs the sales mapping file first — tap “' +
        (saved && saved.mappingData ? 'Change' : 'Add') + '” on the Sales card.' +
        (oppFile ? ' The Opportunity report will still be generated.' : '');
      hint.classList.remove('hidden');
    } else {
      hint.textContent = '';
      hint.classList.add('hidden');
    }
  }
}

function initHomeScreen() {
  const posZone   = document.getElementById('pos-upload-zone');
  const posInput  = document.getElementById('pos-file-input');
  const posNameEl = document.getElementById('pos-file-name');
  const genBtn    = document.getElementById('btn-generate');

  posZone.addEventListener('dragover',  e => { e.preventDefault(); posZone.classList.add('drag-over'); });
  posZone.addEventListener('dragleave', ()  => posZone.classList.remove('drag-over'));
  posZone.addEventListener('drop', e => {
    e.preventDefault(); posZone.classList.remove('drag-over');
    if (e.dataTransfer.files[0]) handlePosFile(e.dataTransfer.files[0]);
  });
  posInput.addEventListener('change', () => {
    if (posInput.files[0]) handlePosFile(posInput.files[0]);
  });

  function handlePosFile(file) {
    const ext = file.name.split('.').pop().toLowerCase();
    if (!['xlsx','xls','csv'].includes(ext)) { showToast('Pick a .xlsx or .csv file'); return; }
    state.posFileName = file.name;
    posNameEl.textContent = '📄 ' + file.name;
    posNameEl.classList.remove('hidden');
    readFileAsArrayBuffer(file).then(buf => {
      state.posFileBuffer = buf;
      refreshHomeState();
    }).catch(() => showToast('Could not read file'));
  }

  // ── v64: Sales mapping — add/change straight from the Sales card ──
  const mapInput = document.getElementById('mapping-file-input');
  mapInput.addEventListener('change', () => {
    const file = mapInput.files[0];
    mapInput.value = '';
    if (!file) return;
    if (!file.name.match(/\.(xlsx|xls)$/i)) { showToast('Please pick the mapping .xlsx file'); return; }
    readFileAsArrayBuffer(file).then(buf => {
      const saved = loadFromStorage();
      state.storeName         = (saved && saved.storeName) || state.storeName;
      state.mappingFileBuffer = buf;
      state.mappingFileName   = file.name;
      try {
        state.parsedMapping = Ingestion.readMappingFile(buf);
        buildMappingReview(state.storeName, state.parsedMapping);
        showScreen('screen-mapping-review');
      } catch(err) {
        showToast('Could not read that mapping file — is it the StoreIntel Column Mapping Template?');
      }
    }).catch(() => showToast('Could not read that file'));
  });

  // ── v64: Opportunity data file — same upload-zone pattern as sales ──
  const oppZone  = document.getElementById('opp-upload-zone');
  const oppInput = document.getElementById('opp-file-input');
  oppZone.addEventListener('dragover',  e => { e.preventDefault(); oppZone.classList.add('drag-over'); });
  oppZone.addEventListener('dragleave', ()  => oppZone.classList.remove('drag-over'));
  oppZone.addEventListener('drop', e => {
    e.preventDefault(); oppZone.classList.remove('drag-over');
    if (e.dataTransfer.files[0]) _oppStoreFile(e.dataTransfer.files[0]);
  });
  oppInput.addEventListener('change', () => {
    if (oppInput.files[0]) _oppStoreFile(oppInput.files[0]);
  });

  // ── v64: Opportunity mapping — add/change from the Opportunity card ──
  const oppMapInput = document.getElementById('opp-mapping-file-input');
  oppMapInput.addEventListener('change', () => {
    const file = oppMapInput.files[0];
    oppMapInput.value = '';
    if (!file) return;
    if (!file.name.match(/\.(xlsx|xls)$/i)) { showToast('Please pick the Opportunity mapping .xlsx file'); return; }
    const reader = new FileReader();
    reader.onload = e => {
      const base64 = e.target.result.split(',')[1];
      let count = 0;
      try { count = parseOppMappingTemplate(base64).filledCount || 0; } catch(err) { count = 0; }
      if (count > 0) {
        localStorage.setItem('si_opp_mapping_b64', base64);
        showToast('Opportunity mapping saved — ' + count + ' fields ✓');
      } else {
        // Never save a template that reads as 0 fields — it would silently
        // override auto-detection and produce an empty report.
        showToast('⚠ No columns found in that template — auto-detect will be used');
      }
      console.log('[OPP v64] Mapping upload:', file.name, count, 'fields');
      updateOppMapRow();
    };
    reader.readAsDataURL(file);
  });

  genBtn.addEventListener('click', startGenerate);

  // Mapping summary toggle
  document.getElementById('btn-toggle-mapping')?.addEventListener('click', function() {
    const rows = document.getElementById('mapping-summary-rows');
    rows.classList.toggle('hidden');
    this.textContent = rows.classList.contains('hidden') ? 'View' : 'Hide';
  });

  // Reset store → go back to setup (full reset)
  document.getElementById('btn-reset-store').addEventListener('click', () => {
    if (confirm('Change store? This clears the store name and both mapping files.')) {
      clearStorage();
      _clearHomeFiles();
      state.storeName = '';
      const storeInput = document.getElementById('setup-store-name');
      if (storeInput) storeInput.value = '';
      document.getElementById('btn-setup-continue').disabled = true;
      showScreen('screen-setup');
    }
  });

  // New report button on report screen
  document.getElementById('btn-new-report')?.addEventListener('click', () => {
    _clearHomeFiles();

    // Clear old report sections and reset to summary tab
    Renderer.switchTab('tab-summary');
    document.getElementById('kpi-zone').innerHTML = '';
    document.getElementById('report-badge').innerHTML = '';
    document.getElementById('report-store').textContent = '';
    document.getElementById('report-period').textContent = '';
    ['tab-insights','tab-category-content','tab-staff-content',
     'tab-discount-content','tab-customers-content','tab-action-content',
     'tab-trends-content']
      .forEach(id => { const el = document.getElementById(id); if(el) el.innerHTML=''; });

    // Clear filter bar
    const filterMount = document.getElementById('siFilterBarMount');
    if (filterMount) filterMount.innerHTML = '';

    // v48: go to drawer if saved reports exist, else home
    const savedForNew = loadFromStorage();
    if (savedForNew) {
      loadHomeScreen(savedForNew.storeName, savedForNew.mappingData);
      showScreen('screen-home');
      initDrawerScreen(savedForNew.storeName, savedForNew.mappingData);
    } else {
      showScreen('screen-setup');
    }
  });
}

// v64: forget both picked data files (mappings stay saved)
function _clearHomeFiles() {
  state.posFileBuffer = null;
  state.posFileName   = '';
  _oppFileBuffer      = null;
  const posInput  = document.getElementById('pos-file-input');
  const posNameEl = document.getElementById('pos-file-name');
  if (posInput)  posInput.value = '';
  if (posNameEl) { posNameEl.textContent = ''; posNameEl.classList.add('hidden'); }
  _oppResetUI();
  refreshHomeState();
}

// ══════════════════════════════════════════════════════════════════
// OPPORTUNITY REGISTER — data file handlers (v64: card-based)
// ══════════════════════════════════════════════════════════════════

function _oppStoreFile(file) {
  const ext = file.name.split('.').pop().toLowerCase();
  if (!['xlsx','xls','csv'].includes(ext)) {
    showToast('Pick a .xlsx, .xls, or .csv file');
    return;
  }
  readFileAsArrayBuffer(file).then(buf => {
    _oppFileBuffer = buf;
    const nameEl = document.getElementById('opp-file-name');
    if (nameEl) { nameEl.textContent = '📄 ' + file.name; nameEl.classList.remove('hidden'); }
    console.log('[OPP v64] NP file ready:', file.name);
    refreshHomeState();
  }).catch(() => showToast('Could not read the NP file'));
}

function _oppResetUI() {
  const nameEl  = document.getElementById('opp-file-name');
  const fileInp = document.getElementById('opp-file-input');
  if (nameEl)  { nameEl.textContent = ''; nameEl.classList.add('hidden'); }
  if (fileInp) fileInp.value = '';
  // Remove old opp tabs from tab bar and panels; hide toggle
  document.querySelectorAll('[data-report="opp"]').forEach(el => el.remove());
  _oppHideToggleBar();
}

// ── Report view toggle — topbar single button (v56) ──────────────
let _currentView = 'pos';

function toggleReportView() {
  _currentView = (_currentView === 'pos') ? 'opp' : 'pos';
  console.log('[OPP v56] toggleReportView → switching to:', _currentView);
  _applyReportView(_currentView);
}

function _applyReportView(view) {
  // v58: mark current view on <body> so @media print rules can hide
  // whichever report type ISN'T currently active — fixes PDF export
  // pulling in both POS and Opportunity content together.
  document.body.setAttribute('data-report-view', view);

  const filterBar = document.getElementById('siFilterBarMount');
  const toggleBtn = document.getElementById('view-toggle-btn');

  if (view === 'pos') {
    // Show POS tabs, hide Opp tabs, show first POS tab active
    document.querySelectorAll('[data-report="opp"]').forEach(el => {
      el.style.display = 'none';
      if (el.classList.contains('tab-panel')) el.classList.remove('active');
    });
    document.querySelectorAll('.tab-btn:not([data-report])').forEach(b => b.style.display = '');
    document.querySelectorAll('.tab-panel:not([data-report])').forEach(p => p.style.display = '');
    if (filterBar) filterBar.style.display = '';
    if (toggleBtn) {
      toggleBtn.textContent       = '📊 Sales';
      toggleBtn.style.color       = '#c9973a';
      toggleBtn.style.background  = 'rgba(201,151,58,0.15)';
      toggleBtn.style.borderColor = 'rgba(201,151,58,0.4)';
    }
    // Restore active POS tab.
    // v64 FIX (pre-existing since v56): switching Opp → Sales left a blank
    // screen. The Opp branch removes .active from every POS panel, but this
    // branch only re-activated a tab when no POS *button* was active — and
    // the button still was. Now always re-activate the remembered tab.
    const posBtn = document.querySelector('.tab-btn.active:not([data-report])')
                || document.querySelector('.tab-btn:not([data-report])');
    if (posBtn && window.Renderer && typeof Renderer.switchTab === 'function') {
      Renderer.switchTab(posBtn.getAttribute('data-tab'));
    }
  } else {
    // Show Opp tabs, hide POS tabs
    document.querySelectorAll('.tab-btn:not([data-report])').forEach(b => b.style.display = 'none');
    document.querySelectorAll('.tab-panel:not([data-report])').forEach(p => {
      p.style.display = 'none'; p.classList.remove('active');
    });
    document.querySelectorAll('[data-report="opp"]').forEach(el => el.style.display = '');
    // Activate first opp tab
    const firstOppBtn = document.querySelector('.tab-btn[data-report="opp"]');
    const firstOppPanel = document.querySelector('.tab-panel[data-report="opp"]');
    if (firstOppBtn && firstOppPanel) {
      document.querySelectorAll('.tab-btn[data-report="opp"]').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel[data-report="opp"]').forEach(p => p.classList.remove('active'));
      firstOppBtn.classList.add('active');
      firstOppPanel.classList.add('active');
    }
    if (filterBar) filterBar.style.display = 'none';
    if (toggleBtn) {
      toggleBtn.textContent       = '📋 Opportunity';
      toggleBtn.style.color       = '#4ABFBF';
      toggleBtn.style.background  = 'rgba(26,122,122,0.2)';
      toggleBtn.style.borderColor = 'rgba(74,191,191,0.5)';
    }
    window.scrollTo(0, 0);
  }
}

// ── Mapping review tab switcher (v55) ────────────────────────────
function switchMappingTab(tab) {
  const posView  = document.getElementById('mr-view-pos');
  const oppView  = document.getElementById('mr-view-opp');
  const posBtn   = document.getElementById('mr-tab-pos');
  const oppBtn   = document.getElementById('mr-tab-opp');
  if (!posView || !oppView) return;
  if (tab === 'pos') {
    posView.style.display = '';
    oppView.style.display = 'none';
    if (posBtn) posBtn.classList.add('active');
    if (oppBtn) oppBtn.classList.remove('active');
  } else {
    posView.style.display = 'none';
    oppView.style.display = '';
    if (posBtn) posBtn.classList.remove('active');
    if (oppBtn) oppBtn.classList.add('active');
  }
}

// switchReportView replaced by toggleReportView (v56)


// Show the toggle bar (called after Opp report renders successfully)
function _oppShowToggleBar() {
  // Show the topbar toggle button (v56 — single button in top bar)
  const btn = document.getElementById('view-toggle-btn');
  if (btn) btn.style.display = '';
  _currentView = 'pos'; // default to Sales view when Opp first loads
  _applyReportView('pos');
}

// Hide the toggle bar (called on New Report reset)
function _oppHideToggleBar() {
  const btn = document.getElementById('view-toggle-btn');
  if (btn) btn.style.display = 'none';
  _currentView = 'pos';
  // Remove opp tabs, show pos tabs
  document.querySelectorAll('[data-report="opp"]').forEach(el => el.remove());
  document.querySelectorAll('.tab-btn:not([data-report])').forEach(b => b.style.display = '');
  document.querySelectorAll('.tab-panel:not([data-report])').forEach(p => p.style.display = '');
}

// ══════════════════════════════════════════════════════════════════
// GENERATE REPORT
// ══════════════════════════════════════════════════════════════════
async function startGenerate() {
  // v64: EITHER file (or both) can generate. Previously this returned
  // immediately without a sales file, so the Opportunity report could
  // never be produced on its own.
  const saved = loadFromStorage();
  if (!saved) { showError('Please enter your store name first.'); return; }

  const wantPos = !!state.posFileBuffer && hasSalesMapping(saved.mappingData);
  const wantOpp = !!_oppFileBuffer;
  if (!wantPos && !wantOpp) return;

  showScreen('screen-processing');
  document.getElementById('processing-store').textContent = saved.storeName;

  // Clear any previous Opportunity tabs + toggle before building fresh
  document.querySelectorAll('[data-report="opp"]').forEach(el => el.remove());
  _oppHideToggleBar();

  let pos = null;      // { result, analysisResults, period, range }
  let opp = null;      // { oppResults, validation, range }
  const problems = [];

  // ── Phase 1a: Sales (POS) ─────────────────────────────────────
  if (wantPos) {
    try {
      setStep('Reading sales file…', 15);
      await delay(150);
      setStep('Applying column mapping…', 30);
      const result = Ingestion.ingest(
        state.posFileBuffer,
        saved.storeName,
        Ingestion.JEWELLERY_CONFIG,
        saved.mappingData.mapping
      );
      setStep(`${result.rawRowCount} sales rows found — calculating…`, 45);
      await delay(150);
      const analysisResults = Analysis.runAll(result.rows, Ingestion.JEWELLERY_CONFIG, saved.mappingData.mapping);
      const allDates = result.rows.map(r => r.transaction_date_str).filter(Boolean).sort();
      const period   = allDates.length
        ? fmtDate(allDates[0]) + ' – ' + fmtDate(allDates[allDates.length - 1])
        : 'Unknown period';
      pos = { result, analysisResults, period,
              range: allDates.length ? [allDates[0], allDates[allDates.length - 1]] : null };
    } catch(err) {
      console.error('[POS v64]', err);
      problems.push('Sales file: ' + (err.message || 'could not be read'));
    }
  }

  // ── Phase 1b: Opportunity (NP register) ───────────────────────
  if (wantOpp) {
    try {
      setStep('Reading NP register…', wantPos ? 65 : 30);
      await delay(100);
      if (typeof ingestOpportunity !== 'function' || typeof runAll !== 'function') {
        throw new Error('Opportunity engine not loaded — refresh the app and try again');
      }
      const sector = 'jewellery';
      const { cleanRows, validation } = ingestOpportunity(_oppFileBuffer, sector);
      if (!cleanRows || cleanRows.length === 0) {
        throw new Error('no readable records found. Check the NP file has Date, Salesperson, Reason, Category and Value columns');
      }
      setStep(`${cleanRows.length} NP visits found — analysing…`, wantPos ? 80 : 65);
      await delay(100);
      const oppResults = runAll(cleanRows, validation, sector);
      opp = { oppResults, validation,
              range: validation.date_min ? [validation.date_min, validation.date_max] : null };
    } catch(err) {
      console.error('[OPP v64]', err);
      problems.push('NP register: ' + (err.message || 'could not be read'));
    }
  }

  // Nothing worked → error screen with every reason
  if (!pos && !opp) {
    showError(problems.join('\n\n') || 'Could not process your files.');
    return;
  }

  // ── Phase 2: render ───────────────────────────────────────────
  setStep('Building report…', 92);
  await delay(100);
  setStep('Done ✓', 100);
  await delay(80);
  showScreen('screen-report');   // show FIRST so DOM is active, then render
  await delay(50);

  const filterMount = document.getElementById('siFilterBarMount');

  if (pos) {
    Renderer.render(pos.analysisResults, saved.storeName, pos.period, pos.result.confidence);
    DateFilter.init(pos.result.rows, saved);
    idbSaveReport(saved.storeName, state.posFileName, pos.result.rows)
      .then(ok => { if (!ok) showToast('⚠ Report not saved (storage full?)'); })
      .catch(e => { showToast('⚠ Save failed: ' + (e && e.message || e)); });
  } else {
    // Opportunity only: header comes from the NP data, no sales filter bar
    if (filterMount) filterMount.innerHTML = '';
    document.getElementById('report-store').textContent  = saved.storeName;
    document.getElementById('report-period').textContent = opp.validation.period_label || '';
    document.getElementById('report-badge').innerHTML =
      `<span style="color:#4ABFBF;font-size:11px">📋 Opportunity Report · ${opp.validation.total_records} visits</span>`;
  }

  if (opp) {
    if (typeof oppInjectCSS === 'function') oppInjectCSS();
    renderOppReportPWA(opp.oppResults, saved.storeName);
    console.log('[OPP v64] Rendered:', opp.oppResults.overview.total_footfalls, 'records');
  }

  // View mode
  const toggleBtn = document.getElementById('view-toggle-btn');
  if (pos && opp) {
    _oppShowToggleBar();                       // both → toggle, opens on Sales
    showToast('Both reports ready — tap 📊 Sales at the top to switch');
  } else if (opp) {
    if (toggleBtn) toggleBtn.style.display = 'none';
    _currentView = 'opp';
    _applyReportView('opp');                   // Opportunity only
  } else {
    if (toggleBtn) toggleBtn.style.display = 'none';
    _currentView = 'pos';
    _applyReportView('pos');                   // Sales only
  }

  // Period check — only when both reports exist
  const badge = document.getElementById('report-badge');
  if (pos && opp && pos.range && opp.range) {
    const ym = d => d.slice(0, 7);
    const same = ym(pos.range[0]) === ym(opp.range[0]) && ym(pos.range[1]) === ym(opp.range[1]);
    if (!same && badge) {
      const fmtR = r => fmtDate(r[0]) + ' – ' + fmtDate(r[1]);
      badge.insertAdjacentHTML('beforeend',
        `<div class="rpt-note">⚠ Different periods — Sales: ${fmtR(pos.range)} · Opportunity: ${fmtR(opp.range)}</div>`);
    }
  }

  // One file failed but the other worked → say so, don't hide it
  if (problems.length) {
    if (badge) badge.insertAdjacentHTML('beforeend',
      `<div class="rpt-note">⚠ ${problems.join(' · ')}</div>`);
    showToast('⚠ ' + problems[0]);
  }
}

// ── BUILD REPORT DATA FROM INGESTED ROWS ──────────────────────────
function buildReport(result, storeName) {
  const rows  = result.rows;
  const sales = rows.filter(r => r.is_sale !== false);

  const dates  = sales.map(r => r.transaction_date_str).filter(Boolean).sort();
  const period = dates.length
    ? fmtDate(dates[0]) + ' – ' + fmtDate(dates[dates.length - 1])
    : 'Unknown period';

  const gross   = sum(sales, 'gross_value');
  const disc    = sum(sales, 'discount_amount');
  const txns    = sales.length;
  const returns = rows.filter(r => r.is_sale === false).length;
  const custs   = new Set(sales.map(r => r.customer_name).filter(n => n && n !== 'Unknown')).size;
  const avg     = txns > 0 ? gross / txns : 0;
  const discPct = gross > 0 ? disc / gross * 100 : 0;

  return {
    storeName, period,
    rowCount:     rows.length,
    returnCount:  returns,
    confidence:   result.confidence,
    summary: {
      gross_ucp:    gross,
      net_ucp:      gross - disc,
      cm_txns:      txns,
      unique_cust:  custs,
      avg_txn:      avg,
      disc_pct:     discPct,
    },
  };
}

// ── RENDER REPORT ─────────────────────────────────────────────────
function renderReport(r) {
  document.getElementById('report-store').textContent  = r.storeName;
  document.getElementById('report-period').textContent = r.period;

  const badge = r.confidence === 'exact'
    ? `<span style="color:var(--green);font-size:11px">✓ POS auto-detected</span>`
    : `<span style="color:var(--amber);font-size:11px">✓ ${r.rowCount} rows · ${r.returnCount} returns</span>`;
  document.getElementById('report-badge').innerHTML = badge;

  const s = r.summary;
  document.getElementById('kpi-zone').innerHTML = [
    { value: fmtINR(s.gross_ucp),            label: 'Gross Sales' },
    { value: fmtINR(s.net_ucp),              label: 'Net of Returns' },
    { value: s.cm_txns.toLocaleString(),     label: 'Transactions' },
    { value: s.unique_cust > 0 ? s.unique_cust.toLocaleString() : '—', label: 'Customers' },
    { value: fmtINR(s.avg_txn),              label: 'Avg Ticket' },
    { value: s.disc_pct.toFixed(1) + '%',   label: 'Discount Rate' },
  ].map(({ value, label }) => `
    <div class="kpi-card">
      <div class="kpi-value">${value}</div>
      <div class="kpi-label">${label}</div>
    </div>`).join('');
}

// ── ERROR SCREEN ──────────────────────────────────────────────────
function showError(msg) {
  document.getElementById('error-message').textContent = msg;
  showScreen('screen-error');
}

// ── PWA INSTALL ───────────────────────────────────────────────────
function initInstallPrompt() {
  // Already installed as standalone — hide everything install-related
  if (window.matchMedia('(display-mode: standalone)').matches) {
    document.querySelectorAll('.install-banner, #btn-install-home').forEach(el => {
      el?.classList.add('hidden');
    });
    return;
  }

  const banners = document.querySelectorAll('.install-banner');

  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    state.deferredInstall = e;
    // Show all install banners
    banners.forEach(b => b.classList.remove('hidden'));
    // Also show home screen install button if it exists
    document.getElementById('btn-install-home')?.classList.remove('hidden');
    console.log('[PWA] Install prompt ready');
  });

  // All install buttons trigger the same prompt
  document.querySelectorAll('.btn-install-trigger').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!state.deferredInstall) {
        showToast('Open in Chrome on Android to install');
        return;
      }
      state.deferredInstall.prompt();
      const { outcome } = await state.deferredInstall.userChoice;
      state.deferredInstall = null;
      banners.forEach(b => b.classList.add('hidden'));
      document.getElementById('btn-install-home')?.classList.add('hidden');
      if (outcome === 'accepted') showToast('StoreIntel installed ✓');
      else showToast('You can install later from the menu');
    });
  });

  // Dismiss buttons
  document.querySelectorAll('.btn-dismiss-install').forEach(btn => {
    btn.addEventListener('click', () => {
      banners.forEach(b => b.classList.add('hidden'));
    });
  });

  // Confirm installed via appinstalled event
  window.addEventListener('appinstalled', () => {
    banners.forEach(b => b.classList.add('hidden'));
    document.getElementById('btn-install-home')?.classList.add('hidden');
    showToast('StoreIntel added to home screen ✓');
  });
}

// ── SERVICE WORKER ────────────────────────────────────────────────
function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('/storeintel/sw.js', { scope: '/storeintel/' })
    .then(reg => {
      const checkWorker = w => {
        w?.addEventListener('statechange', () => {
          if (w.state === 'installed' && navigator.serviceWorker.controller) {
            showToast('Update ready — refreshing…');
            setTimeout(() => { w.postMessage('SKIP_WAITING'); location.reload(); }, 1500);
          }
        });
      };
      if (reg.waiting) checkWorker(reg.waiting);
      reg.addEventListener('updatefound', () => checkWorker(reg.installing));
    }).catch(e => console.warn('[SW]', e));
}

// ── HELPERS ───────────────────────────────────────────────────────
function sum(rows, field) {
  return rows.reduce((s, r) => s + (parseFloat(r[field]) || 0), 0);
}

function fmtINR(val) {
  if (!val || isNaN(val)) return '—';
  if (val >= 10000000) return `₹${(val/10000000).toFixed(2)}Cr`;
  if (val >= 100000)   return `₹${(val/100000).toFixed(2)}L`;
  if (val >= 1000)     return `₹${(val/1000).toFixed(1)}K`;
  return `₹${Math.round(val).toLocaleString('en-IN')}`;
}

function fmtDate(s) {
  if (!s) return '';
  const [y, m, d] = s.split('-');
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return `${parseInt(d)} ${months[parseInt(m)-1]} ${y}`;
}

function readFileAsArrayBuffer(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload  = e => res(e.target.result);
    r.onerror = () => rej(new Error('Could not read file'));
    r.readAsArrayBuffer(file);
  });
}

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

function setStep(text, pct) {
  const s = document.getElementById('processing-step');
  const p = document.getElementById('progress-fill');
  if (s) s.textContent  = text;
  if (p) p.style.width  = pct + '%';
}

function showToast(msg) {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg;
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 2800);
}

// Tab switching handled by Renderer.initTabs() in renderer.js

// ── INIT ──────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  registerSW();
  updateNetworkStatus();
  initInstallPrompt();
  Renderer.initTabs();
  initSetupScreen();
  initMappingReviewScreen();
  initHomeScreen();

  // Wire up topbar view toggle button (v56)
  const _toggleBtn = document.getElementById('view-toggle-btn');
  if (_toggleBtn) {
    _toggleBtn.addEventListener('click', function() {
      console.log('[OPP v56] toggle btn clicked, _currentView=', _currentView);
      toggleReportView();
    });
  }

  // Error screen buttons
  // Drawer screen buttons
  document.getElementById('btn-drawer-upload')?.addEventListener('click', () => {
    showScreen('screen-home');
  });
  document.getElementById('btn-drawer-change-store')?.addEventListener('click', () => {
    clearStorage();
    _clearHomeFiles();
    state.storeName = '';
    const storeInput = document.getElementById('setup-store-name');
    if (storeInput) storeInput.value = '';
    showScreen('screen-setup');
  });

  document.getElementById('btn-retry')?.addEventListener('click', () => {
    const saved = loadFromStorage();
    showScreen(saved ? 'screen-home' : 'screen-setup');
  });
  // PDF download
  // v60: CSS-only filtering (@media print + data-report-view attribute)
  // wasn't reliably honored by the device's print/PDF rendering pass —
  // screen showed Opp correctly, but the exported file still contained
  // POS content. Fix: force-hide the inactive report type's panels
  // directly via inline style with 'important' priority right before
  // print() fires. Inline !important always wins over stylesheet
  // !important in the CSS cascade, so this is deterministic regardless
  // of how the print engine re-evaluates conditional selectors.
  document.getElementById('btn-download-pdf')?.addEventListener('click', () => {
    showToast('Opening print dialog…');

    const hideOpp = (_currentView !== 'opp'); // true when POS is the active view
    const panelsToHide = hideOpp
      ? document.querySelectorAll('.tab-panel[data-report="opp"]')
      : document.querySelectorAll('.tab-panel:not([data-report])');

    const restoreList = [];
    panelsToHide.forEach(p => {
      restoreList.push([p, p.style.getPropertyValue('display'), p.style.getPropertyPriority('display')]);
      p.style.setProperty('display', 'none', 'important');
    });

    const restorePanels = () => {
      restoreList.forEach(([p, val, priority]) => {
        if (val) p.style.setProperty('display', val, priority);
        else p.style.removeProperty('display');
      });
      window.removeEventListener('afterprint', restorePanels);
    };
    window.addEventListener('afterprint', restorePanels);
    // Fallback in case 'afterprint' doesn't fire reliably in this
    // browser's print/PDF flow (seen on some Android WebView contexts)
    setTimeout(restorePanels, 4000);

    setTimeout(() => window.print(), 400);
  });

  document.getElementById('btn-back-home')?.addEventListener('click', () => {
    const saved = loadFromStorage();
    showScreen(saved ? 'screen-home' : 'screen-setup');
  });

  // v64: drop a saved Opportunity mapping that reads as 0 fields
  if (typeof _oppValidateSavedMapping === 'function') _oppValidateSavedMapping();

  // Decide first screen
  const saved = loadFromStorage();
  if (saved) {
    state.storeName = saved.storeName;
    loadHomeScreen(saved.storeName, saved.mappingData);
    showScreen('screen-home'); // show immediately — drawer will replace if records exist
    initDrawerScreen(saved.storeName, saved.mappingData); // async — switches to drawer if found
  } else {
    showScreen('screen-setup');
  }
});

// ══════════════════════════════════════════════════════════════════
// DRAWER SCREEN — Recent reports (v45)
// ══════════════════════════════════════════════════════════════════
function fmtPeriod(start, end) {
  if (!start) return 'Unknown period';
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  function fmt(s) {
    if (!s) return '';
    const [y,m,d] = s.split('-');
    return `${parseInt(d)} ${months[parseInt(m)-1]} ${y}`;
  }
  return fmt(start) + (end && end !== start ? ' – ' + fmt(end) : '');
}

function fmtGross(val) {
  if (!val) return '—';
  if (val >= 10000000) return `₹${(val/10000000).toFixed(2)}Cr`;
  if (val >= 100000)   return `₹${(val/100000).toFixed(2)}L`;
  if (val >= 1000)     return `₹${(val/1000).toFixed(1)}K`;
  return `₹${Math.round(val).toLocaleString('en-IN')}`;
}

function fmtSavedAt(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return `Saved ${d.getDate()} ${months[d.getMonth()]}`;
}

async function initDrawerScreen(storeName, mappingData) {
  let reports = [];
  try {
    reports = await idbGetReports(storeName);
  } catch(e) {
    showToast('⚠ Could not load history: ' + (e && e.message || e));
    showScreen('screen-home');
    return;
  }

  if (!reports.length) {
    // No saved reports — stay on home screen (already shown)
    return;
  }

  // Render drawer cards
  const list = document.getElementById('drawer-report-list');
  list.innerHTML = reports.map(r => `
    <div class="drawer-card" data-id="${r.id}">
      <div class="drawer-card-body">
        <div class="drawer-card-period">${fmtPeriod(r.periodStart, r.periodEnd)}</div>
        <div class="drawer-card-meta">
          ${r.billCount || r.txnCount} bills · ${fmtGross(r.grossTotal)}
          <span class="drawer-card-saved">${fmtSavedAt(r.savedAt)}</span>
        </div>
        <div class="drawer-card-file">${r.fileName || ''}</div>
      </div>
      <div class="drawer-card-actions">
        <button class="drawer-card-open" onclick="loadSavedReport(${r.id})">Open</button>
        <button class="drawer-card-delete" onclick="confirmDeleteReport(${r.id})" title="Delete">✕</button>
      </div>
    </div>
  `).join('');

  document.getElementById('drawer-store-name').textContent = storeName;

  // Clear any stale report screen content so nothing bleeds through
  document.getElementById('kpi-zone').innerHTML         = '';
  document.getElementById('report-badge').innerHTML     = '';
  document.getElementById('report-store').textContent   = '';
  document.getElementById('report-period').textContent  = '';
  const fm = document.getElementById('siFilterBarMount');
  if (fm) fm.innerHTML = '';
  ['tab-insights','tab-category-content','tab-staff-content',
   'tab-discount-content','tab-customers-content','tab-action-content',
   'tab-trends-content'].forEach(id => {
     const el = document.getElementById(id); if(el) el.innerHTML='';
  });

  loadHomeScreen(storeName, mappingData);
  showScreen('screen-drawer');
}

async function loadSavedReport(id) {
  const saved = loadFromStorage();
  if (!saved) return;
  if (!hasSalesMapping(saved.mappingData)) {
    showToast('Add your sales mapping file to reopen saved sales reports');
    showScreen('screen-home');
    return;
  }

  // Find the report in IDB
  const reports = await idbGetReports(saved.storeName);
  const report  = reports.find(r => r.id === id);
  if (!report) { showToast('Report not found — please upload again'); showScreen('screen-home'); return; }

  showScreen('screen-processing');
  setStep('Loading saved report…', 30);
  document.getElementById('processing-store').textContent = saved.storeName;

  try {
    await delay(100);
    setStep('Running analysis…', 60);

    // Restore Date objects (IDB serialises them as strings)
    const rows = report.transactions.map(r => ({
      ...r,
      transaction_date: r.transaction_date ? new Date(r.transaction_date) : null,
    }));

    const analysisResults = Analysis.runAll(rows, Ingestion.JEWELLERY_CONFIG, saved.mappingData.mapping);

    setStep('Building report…', 85);
    await delay(100);

    const period = fmtPeriod(report.periodStart, report.periodEnd);

    setStep('Done ✓', 100);
    await delay(80);
    showScreen('screen-report');
    await delay(50);

    Renderer.render(analysisResults, saved.storeName, period, 'mapped');
    DateFilter.init(rows, saved);

  } catch(err) {
    console.error(err);
    showError('Could not load saved report. Try uploading the file again.\n\n' + err.message);
  }
}

async function confirmDeleteReport(id) {
  if (!confirm('Delete this saved report?')) return;
  await idbDeleteReport(id);
  const saved = loadFromStorage();
  if (saved) {
    const remaining = await idbGetReports(saved.storeName);
    if (remaining.length === 0) {
      // No reports left — go to home
      loadHomeScreen(saved.storeName, saved.mappingData);
      showScreen('screen-home');
    } else {
      initDrawerScreen(saved.storeName, saved.mappingData);
    }
  }
}

async function deleteDrawerReport(id) {
  await idbDeleteReport(id);
  const saved = loadFromStorage();
  if (saved) initDrawerScreen(saved.storeName, saved.mappingData);
}
