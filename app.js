/*
  Application logic for the BSL/PP Logger PWA.
*/

(function () {
  const DB_NAME = 'bslpp-db';
  const DB_VERSION = 1;
  let db;                 // IndexedDB instance
  let currentUser = null; // { id, name, email, pinHash }
  let readingsCache = []; // in-memory cache for current user
  let chart;              // Chart.js instance

  /* ----------------------------- Helpers ----------------------------- */

  function showToast(message, type) {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    const remove = () => toast.remove();
    toast.addEventListener('animationend', remove);
    toast.addEventListener('click', remove);
    container.appendChild(toast);
  }

  // SHA-256 with safe fallback so local dev still works if secure context isn’t available
  async function hashString(input) {
    try {
      if (window.crypto?.subtle && window.isSecureContext) {
        const enc = new TextEncoder();
        const buf = await crypto.subtle.digest('SHA-256', enc.encode(input));
        return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
      }
    } catch (e) {
      console.warn('WebCrypto digest failed, falling back:', e);
    }
    return String(input);
  }

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = event => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains('users')) {
          const userStore = db.createObjectStore('users', { keyPath: 'id', autoIncrement: true });
          userStore.createIndex('email', 'email', { unique: true });
        }
        if (!db.objectStoreNames.contains('readings')) {
          const readingsStore = db.createObjectStore('readings', { keyPath: 'id', autoIncrement: true });
          readingsStore.createIndex('userId', 'userId');
          readingsStore.createIndex('date', 'dateISO');
        }
        if (!db.objectStoreNames.contains('images')) {
          db.createObjectStore('images', { keyPath: 'id', autoIncrement: true });
        }
      };
      request.onsuccess = e => { db = e.target.result; resolve(db); };
      request.onerror = e => reject(e.target.error);
    });
  }

  function tx(mode, storeName) {
    return db.transaction(storeName, mode).objectStore(storeName);
  }

  function getAllFromStore(storeName, indexName, query) {
    return new Promise((resolve, reject) => {
      const store = tx('readonly', storeName);
      const req = indexName ? store.index(indexName).getAll(query) : store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  function putInStore(storeName, record) {
    return new Promise((resolve, reject) => {
      const req = tx('readwrite', storeName).put(record);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function deleteFromStore(storeName, key) {
    return new Promise((resolve, reject) => {
      const req = tx('readwrite', storeName).delete(key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  function getFromStore(storeName, key) {
    return new Promise((resolve, reject) => {
      const req = tx('readonly', storeName).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  // ---- OCR overlay spinner ----
  function showOcrOverlay(on) {
    const overlay = document.getElementById('ocr-loading');
    if (!overlay) return;
    if (on) {
      overlay.classList.remove('hidden');
      overlay.classList.add('active');
      overlay.setAttribute('aria-hidden', 'false');
    } else {
      overlay.classList.remove('active');
      overlay.classList.add('hidden');
      overlay.setAttribute('aria-hidden', 'true');
    }
  }

  // Try to create a Tesseract worker with different corePath options
  async function createOcrWorkerWithFallback() {
    const coreCandidates = [
      './lib/tesseract/tesseract-core.wasm.js',
      './lib/tesseract/tesseract-core-simd.wasm.js',
      null // let Tesseract try to auto-find
    ];
    let lastError;
    for (const corePath of coreCandidates) {
      try {
        const opts = {
          workerPath: './lib/tesseract/worker.min.js',
          langPath: './lib/tesseract',
          logger: () => {}
        };
        if (corePath) opts.corePath = corePath;
        const worker = await Tesseract.createWorker(opts);
        await worker.loadLanguage('eng');
        await worker.initialize('eng', Tesseract.OEM.LSTM_ONLY);
        await worker.setParameters({
          tessedit_char_whitelist: '0123456789.,',
          preserve_interword_spaces: '1',
          user_defined_dpi: '300',
          tessedit_pageseg_mode: '6'
        });
        console.log('[OCR] Using corePath:', corePath ?? '(auto)');
        return worker;
      } catch (e) {
        console.warn('[OCR] Worker init failed for corePath =', corePath, e);
        lastError = e;
      }
    }
    throw lastError || new Error('Failed to init Tesseract worker');
  }

  function readImageFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const dataURL = reader.result;
        const byteString = atob(dataURL.split(',')[1]);
        const mimeString = dataURL.split(',')[0].split(':')[1].split(';')[0];
        const ab = new ArrayBuffer(byteString.length);
        const ia = new Uint8Array(ab);
        for (let i = 0; i < byteString.length; i++) ia[i] = byteString.charCodeAt(i);
        resolve({ blob: new Blob([ab], { type: mimeString }), dataURL });
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  /**
   * Extract a numeric reading from an image Blob.
   * Tesseract (with timeout & corePath fallbacks) -> OCRAD processed -> OCRAD original
   */
  // async function extractNumberFromImage(blob) {
  //   const pickBestNumber = (raw) => {
  //     if (!raw) return null;
  //     const matches = raw.match(/\b\d{1,3}(?:,\d{3})*(?:\.\d+)?|\b\d+(?:\.\d+)?/g);
  //     if (!matches) return null;
  //     const nums = matches
  //       .map(t => parseFloat(String(t).replace(/,/g, '')))
  //       .filter(n => Number.isFinite(n));
  //     if (!nums.length) return null;
  //     const plausible = nums.filter(n => n >= 40 && n <= 500);
  //     if (plausible.length) {
  //       plausible.sort((a, b) => a - b);
  //       return plausible[Math.floor(plausible.length / 2)];
  //     }
  //     return Math.max(...nums);
  //   };

  //   const imageToProcessedCanvas = async (blob) => {
  //     const img = await new Promise((res, rej) => {
  //       const i = new Image();
  //       i.onload = () => res(i);
  //       i.onerror = rej;
  //       i.src = URL.createObjectURL(blob);
  //     });
  //     const maxSide = 1000;
  //     let { width, height } = img;
  //     const scale = Math.min(1, maxSide / Math.max(width, height));
  //     width = Math.round(width * scale);
  //     height = Math.round(height * scale);

  //     const c = document.createElement('canvas');
  //     c.width = width; c.height = height;
  //     const g = c.getContext('2d');
  //     g.drawImage(img, 0, 0, width, height);

  //     // grayscale + soft threshold
  //     const id = g.getImageData(0, 0, width, height);
  //     const d = id.data;
  //     for (let p = 0; p < d.length; p += 4) {
  //       const y = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
  //       const v = y > 140 ? 255 : (y < 110 ? 0 : y);
  //       d[p] = d[p + 1] = d[p + 2] = v;
  //     }
  //     g.putImageData(id, 0, 0);
  //     URL.revokeObjectURL(img.src);
  //     return c;
  //   };

  //   const processedCanvas = await imageToProcessedCanvas(blob);

  //   // ---------- Tesseract (with timeout) ----------
  //   try {
  //     const worker = await createOcrWorkerWithFallback();
  //     const preBlob = await new Promise(r => processedCanvas.toBlob(r, 'image/png', 1));

  //     const TIMEOUT_MS = 12000;
  //     const result = await Promise.race([
  //       worker.recognize(preBlob),
  //       new Promise((_, rej) => setTimeout(() => rej(new Error('tesseract-timeout')), TIMEOUT_MS))
  //     ]);

  //     await worker.terminate();

  //     if (result && result.data && result.data.text != null) {
  //       console.log('[OCR] Tesseract raw:', result.data.text);
  //       const n = pickBestNumber(result.data.text);
  //       if (n != null) return n;
  //     }
  //   } catch (e) {
  //     if (String(e.message).includes('tesseract-timeout')) {
  //       console.warn('[OCR] Tesseract timed out; falling back to OCRAD.');
  //     } else {
  //       console.warn('[OCR] Tesseract failed; falling back to OCRAD.', e);
  //     }
  //   }

  //   // ---------- OCRAD on processed canvas ----------
  //   try {
  //     const text = OCRAD(processedCanvas);
  //     console.log('[OCR] OCRAD processed raw:', text);
  //     const n = pickBestNumber(text);
  //     if (n != null) return n;
  //   } catch (e) {
  //     console.warn('[OCR] OCRAD(processed) failed:', e);
  //   }

  //   // ---------- OCRAD on original (sometimes threshold hurts) ----------
  //   try {
  //     const img2 = await new Promise((res, rej) => {
  //       const i = document.createElement('img');
  //       i.onload = () => res(i);
  //       i.onerror = rej;
  //       i.src = URL.createObjectURL(blob);
  //     });
  //     const c2 = document.createElement('canvas');
  //     c2.width = img2.width; c2.height = img2.height;
  //     c2.getContext('2d').drawImage(img2, 0, 0);
  //     const text2 = OCRAD(c2);
  //     console.log('[OCR] OCRAD original raw:', text2);
  //     URL.revokeObjectURL(img2.src);
  //     const n2 = pickBestNumber(text2);
  //     if (n2 != null) return n2;
  //   } catch (e) {
  //     console.warn('[OCR] OCRAD(original) failed:', e);
  //   }

  //   return null;
  // }

  /* --------------------------- Date helpers --------------------------- */

  function tsLocal(dateISO, timeISO) {
    // Parse "YYYY-MM-DD" + "HH:MM" as a local timestamp (ms since epoch)
    const [y, m, d] = dateISO.split('-').map(Number);
    const [hh, mm] = (timeISO || '00:00').split(':').map(Number);
    return new Date(y, (m || 1) - 1, d || 1, hh || 0, mm || 0, 0).getTime();
  }
  function startOfDayLocal(d) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
  }
  function endOfDayLocal(d) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime();
  }

  /* --------------------------- Chart rendering --------------------------- */

  function isGraphVisible() {
    const pane = document.getElementById('tab-graph');
    return pane && pane.classList.contains('active') && pane.offsetParent !== null;
  }

  function renderOrResizeChart() {
    const range = document.getElementById('graph-range').value || 'all';
    renderChart(readingsCache, range);
    if (chart) {
      requestAnimationFrame(() => {
        chart.resize();
        chart.update('none');
      });
    }
  }

  function renderChart(readings, range) {
    let filtered = Array.isArray(readings) ? readings.slice() : [];

    // BOUNDED range: from start of (today - (days-1)) through end of today
    if (range !== 'all') {
      const days = parseInt(range, 10);
      if (!isNaN(days)) {
        const now = new Date();
        const start = startOfDayLocal(new Date(
          now.getFullYear(), now.getMonth(), now.getDate() - (days - 1)
        ));
        const end = endOfDayLocal(now);
        filtered = filtered.filter(r => {
          const ts = tsLocal(r.dateISO, r.timeISO);
          return ts >= start && ts <= end;
        });
      }
    }

    // Sort oldest -> newest
    filtered.sort((a, b) => tsLocal(a.dateISO, a.timeISO) - tsLocal(b.dateISO, b.timeISO));

    const labels = filtered.map(r => `${r.dateISO} ${r.timeISO}`);
    const bslData = filtered.map(r => r.readingType === 'bsl' ? Number(r.bsl) : null);
    const ppData = filtered.map(r => r.readingType === 'pp' ? Number(r.bsl) : null);

    const canvas = document.getElementById('chartCanvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');

    // Recreate chart each time to ensure scales fully recompute
    if (chart) {
      chart.destroy();
      chart = null;
    }

    chart = new Chart(ctx, {
      type: 'line',
      data: {
        labels,
        datasets: [
          { label: 'BSL', data: bslData, borderWidth: 2, tension: 0.1, spanGaps: true },
          { label: 'PP', data: ppData, borderWidth: 2, tension: 0.1, spanGaps: true }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        parsing: true,
        interaction: { mode: 'nearest', intersect: false },
        elements: { point: { radius: 3, hitRadius: 8 } },
        scales: {
          x: { display: true, title: { display: true, text: 'Date & Time' } },
          y: { display: true, title: { display: true, text: 'Reading (mg/dL)' } }
        }
      }
    });
  }

  /* --------------------------- History / Data --------------------------- */

  async function renderHistory() {
    const list = document.getElementById('history-list');
    list.innerHTML = '';
    const sorted = readingsCache.slice().sort((a, b) =>
      new Date(b.dateISO + 'T' + b.timeISO) - new Date(a.dateISO + 'T' + a.timeISO)
    );
    for (const entry of sorted) {
      const li = document.createElement('li');

      const detailsDiv = document.createElement('div');
      detailsDiv.className = 'history-details';
      const typeLabel = entry.readingType === 'bsl' ? 'BSL' : 'PP';
      detailsDiv.textContent = `${entry.dateISO} ${entry.timeISO} | ${typeLabel}: ${entry.bsl}`;
      li.appendChild(detailsDiv);

      if (entry.imageId != null) {
        const thumb = document.createElement('img');
        thumb.className = 'history-thumb';
        thumb.alt = 'View photo';
        getFromStore('images', entry.imageId).then(record => {
          if (record?.blob) {
            const thumbURL = URL.createObjectURL(record.blob);
            thumb.src = thumbURL;
            thumb.addEventListener('click', async () => {
              const rec = await getFromStore('images', entry.imageId);
              if (rec?.blob) openImageModalFromBlob(rec.blob);
            });
            window.addEventListener('beforeunload', () => URL.revokeObjectURL(thumbURL), { once: true });
          }
        });
        li.appendChild(thumb);
      }

      const delBtn = document.createElement('button');
      delBtn.className = 'delete-entry';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async () => {
        await deleteFromStore('readings', entry.id);
        if (entry.imageId != null) await deleteFromStore('images', entry.imageId);
        showToast('Entry deleted', 'success');
        loadReadings();
      });
      li.appendChild(delBtn);

      if (entry.imageId != null) {
        const removeImgBtn = document.createElement('button');
        removeImgBtn.className = 'delete-entry';
        removeImgBtn.textContent = 'Remove Photo';
        removeImgBtn.addEventListener('click', async () => {
          await deleteFromStore('images', entry.imageId);
          entry.imageId = null;
          await putInStore('readings', entry);
          showToast('Photo removed', 'success');
          loadReadings();
        });
        li.appendChild(removeImgBtn);
      }

      list.appendChild(li);
    }
  }

  async function loadReadings() {
    if (!currentUser) return;
    const all = await getAllFromStore('readings', 'userId', currentUser.id);
    readingsCache = all;
    renderHistory();
    if (isGraphVisible()) {
      renderOrResizeChart();
    }
  }

  async function saveReading(data) {
    if (data.imageBlob) {
      const imageRecord = { blob: data.imageBlob, mime: data.imageBlob.type };
      data.imageId = await putInStore('images', imageRecord);
      delete data.imageBlob;
    }
    await putInStore('readings', data);
  }

  function exportCSV() {
    if (!currentUser || readingsCache.length === 0) {
      showToast('No data to export', 'error');
      return;
    }
    const header = ['userId', 'readingType', 'bsl', 'date', 'time', 'imageId'];
    const lines = [header.join(',')];
    readingsCache.forEach(r => {
      lines.push([r.userId, r.readingType, r.bsl, r.dateISO, r.timeISO, r.imageId ?? ''].join(','));
    });
    const csv = lines.join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `bslpp-${new Date().toISOString().split('T')[0]}.csv`;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  async function importCSV(file) {
    const text = await file.text();
    const lines = text.trim().split(/\r?\n/);
    if (lines.length < 2) { showToast('Import failed: empty file', 'error'); return; }
    const header = lines[0].split(',');
    const expected = ['userId', 'readingType', 'bsl', 'date', 'time', 'imageId'];
    if (header.map(h => h.trim()).join(',') !== expected.join(',')) {
      showToast('Import failed: Invalid CSV header', 'error'); return;
    }
    let importedCount = 0;
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(',');
      if (cols.length < 5) continue;
      const rowUserId = parseInt(cols[0], 10);
      if (isNaN(rowUserId) || rowUserId !== currentUser.id) continue;
      const type = cols[1].trim();
      const bsl = parseFloat(cols[2]);
      const dateISO = cols[3].trim();
      const timeISO = cols[4].trim();
      const imageIdStr = cols[5] ? cols[5].trim() : '';
      if (!type || isNaN(bsl) || !dateISO || !timeISO) continue;
      const reading = {
        userId: currentUser.id,
        readingType: type,
        bsl,
        dateISO,
        timeISO,
        imageId: imageIdStr ? parseInt(imageIdStr, 10) : null
      };
      await putInStore('readings', reading);
      importedCount++;
    }
    await loadReadings();
    showToast(`Data imported successfully (${importedCount} entries)`, 'success');
  }

  async function resetApp() {
    if (!confirm('Are you sure you want to delete all data? This cannot be undone.')) return;
    db.close();
    const del = indexedDB.deleteDatabase(DB_NAME);
    del.onsuccess = () => {
      currentUser = null; readingsCache = []; chart = null;
      openDatabase().then(() => { showAuthScreen('signup'); });
      showToast('App reset', 'success');
    };
    del.onerror = () => showToast('Failed to reset app', 'error');
  }

  function showAuthScreen(mode) {
    const auth = document.getElementById('auth-screen');
    const app = document.getElementById('app-screen');
    auth.classList.add('active'); auth.classList.remove('hidden');
    app.classList.remove('active'); app.classList.add('hidden');
    const signup = document.getElementById('signup-form');
    const login = document.getElementById('login-form');
    if (mode === 'signup') { signup.classList.remove('hidden'); login.classList.add('hidden'); }
    else { login.classList.remove('hidden'); signup.classList.add('hidden'); }
  }

  function showAppScreen() {
    const auth = document.getElementById('auth-screen');
    const app = document.getElementById('app-screen');
    app.classList.add('active'); app.classList.remove('hidden');
    auth.classList.remove('active'); auth.classList.add('hidden');
  }

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    const base = location.pathname.endsWith('/') ? location.pathname : location.pathname + '/'; // e.g. /bslpwa/
    navigator.serviceWorker
      .register(base + 'sw.js', { scope: base })
      .catch(console.warn);
  });
}


  let modalObjectURL = null;

  function openImageModalFromBlob(blob) {
    const modal = document.getElementById('image-modal');
    const imgEl = document.getElementById('image-modal-img');
    if (modalObjectURL) {
      URL.revokeObjectURL(modalObjectURL);
      modalObjectURL = null;
    }
    modalObjectURL = URL.createObjectURL(blob);
    imgEl.src = modalObjectURL;
    modal.classList.remove('hidden');
    modal.classList.add('active');
    modal.setAttribute('aria-hidden', 'false');
  }

  function closeImageModal() {
    const modal = document.getElementById('image-modal');
    const imgEl = document.getElementById('image-modal-img');
    modal.classList.remove('active');
    modal.classList.add('hidden');
    modal.setAttribute('aria-hidden', 'true');
    imgEl.src = '';
    if (modalObjectURL) {
      URL.revokeObjectURL(modalObjectURL);
      modalObjectURL = null;
    }
  }

  /* -------------------- PIN migration helper -------------------- */
  async function migratePinIfNeeded(user, typedPin) {
    if (!window.crypto?.subtle || !window.isSecureContext) return user;
    if (user.pinHash === typedPin) {
      const newHash = await hashString(typedPin);
      const updated = { ...user, pinHash: newHash };
      await putInStore('users', updated);
      localStorage.setItem('bslpp_user_backup', JSON.stringify({
        name: updated.name, email: updated.email, pinHash: updated.pinHash
      }));
      return updated;
    }
    return user;
  }

// Local "today" in YYYY-MM-DD regardless of timezone
function todayISO() {
  // en-CA gives YYYY-MM-DD in local time
  return new Date().toLocaleDateString('en-CA');
}

// Returns true if a reading (same user + type) already exists on the given date
async function hasReadingForDate(userId, readingType, dateISO) {
  const all = await getAllFromStore('readings', 'userId', userId);
  return all.some(r => r.readingType === readingType && r.dateISO === dateISO);
}



  /* --------------------------- Event wiring --------------------------- */

  function initEventListeners() {
    document.getElementById('go-login').addEventListener('click', (e) => {
      e.preventDefault(); showAuthScreen('login');
    });
    document.getElementById('go-signup').addEventListener('click', (e) => {
      e.preventDefault(); showAuthScreen('signup');
    });

    // Sign up
    document.getElementById('signup-button').addEventListener('click', async () => {
      const name = document.getElementById('signup-name').value.trim();
      const email = document.getElementById('signup-email').value.trim();
      const pin = document.getElementById('signup-pin').value.trim();
      const pinConfirm = document.getElementById('signup-pin-confirm').value.trim();
      if (!name || !email || !pin || !pinConfirm) { showToast('Please fill all fields', 'error'); return; }
      if (pin !== pinConfirm) { showToast('PINs do not match', 'error'); return; }
      const users = await getAllFromStore('users');
      if (users.length > 0) { showToast('A user already exists. Please log in.', 'error'); showAuthScreen('login'); return; }
      const pinHash = await hashString(pin);
      const newUser = { name, email, pinHash };
      const id = await putInStore('users', newUser);
      localStorage.setItem('bslpp_user_backup', JSON.stringify(newUser)); // backup
      currentUser = { id, ...newUser };
      showToast('Profile created. Please log in.', 'success');
      showAuthScreen('login');
    });

    // Login (accept hash or plain; auto-migrate plain -> hash)
    document.getElementById('login-button').addEventListener('click', async () => {
      const pin = document.getElementById('login-pin').value.trim();
      if (!pin) { showToast('Please enter your PIN', 'error'); return; }

      let users = await getAllFromStore('users');
      if (users.length === 0) {
        showToast('No user found. Please sign up.', 'error');
        showAuthScreen('signup');
        return;
      }

      let user = users[0];
      const hashed = await hashString(pin);

      if (user.pinHash === hashed || user.pinHash === pin) {
        user = await migratePinIfNeeded(user, pin);

        currentUser = user;
        showToast('Login successful', 'success');

        // default to Add tab
        showAppScreen();
        document.querySelectorAll('#tabs .tab').forEach(b => b.classList.remove('active'));
        document.querySelector('[data-tab="add"]')?.classList.add('active');
        document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
        document.getElementById('tab-add')?.classList.add('active');

        const now = new Date();
        document.getElementById('reading-date').value = now.toISOString().split('T')[0];
        document.getElementById('reading-time').value = now.toTimeString().split(':').slice(0, 2).join(':');

        await loadReadings();

        if (document.getElementById('tab-graph')?.classList.contains('active')) {
          renderOrResizeChart();
        }
      } else {
        showToast('Invalid PIN. Please try again', 'error');
      }
    });

    // Save reading
    document.getElementById('add-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!currentUser) return;
      const readingType = document.getElementById('reading-type').value;
      const dateISO = document.getElementById('reading-date').value;
      const timeISO = document.getElementById('reading-time').value;

      // ---- New rule: allow max 1 BSL + 1 PP per *current* day ----
  const isToday = dateISO === todayISO();
  if (isToday && await hasReadingForDate(currentUser.id, readingType, dateISO)) {
    const label = readingType.toUpperCase();
    showToast(`You've already added a ${label} reading for today (${dateISO}).`, 'error');
    return;
  }







      let bslValue = parseFloat(document.getElementById('reading-value').value);
      const photoInput = document.getElementById('reading-photo');
      const hasPhoto = photoInput.files && photoInput.files.length > 0;
      let imageBlob = null;
      if (hasPhoto) {
        const { blob } = await readImageFile(photoInput.files[0]);
        imageBlob = blob;
        if (isNaN(bslValue) || !bslValue) {
          const extracted = await extractNumberFromImage(blob);
          if (extracted == null) { showToast('Please reupload image or add it manually', 'error'); return; }
          bslValue = extracted;
          document.getElementById('reading-value').value = bslValue;
        }
      }
      if (!dateISO || !timeISO || isNaN(bslValue)) { showToast('Please complete all required fields', 'error'); return; }
      await saveReading({ userId: currentUser.id, readingType, bsl: Number(bslValue), dateISO, timeISO, imageBlob });
      showToast('Reading saved', 'success');
      document.getElementById('reading-value').value = '';
      document.getElementById('reading-photo').value = '';
      loadReadings();
    });

    // OCR on change (auto-fill value)
    const photoInput = document.getElementById('reading-photo');
    // if (photoInput) {
    //   photoInput.addEventListener('change', async () => {
    //     const file = photoInput.files?.[0];
    //     if (!file) return;

    //     showOcrOverlay(true);
    //     try {
    //       const { blob } = await readImageFile(file);
    //       const extracted = await extractNumberFromImage(blob);

    //       if (extracted == null || Number.isNaN(extracted)) {
    //         showToast('Please reupload image or add it manually', 'error');
    //       } else {
    //         document.getElementById('reading-value').value = extracted;
    //         showToast(`Value auto-filled: ${extracted}`, 'success');
    //       }
    //     } catch (err) {
    //       console.error('[OCR] Unexpected error:', err);
    //       showToast('Please reupload image or add it manually', 'error');
    //     } finally {
    //       showOcrOverlay(false);
    //     }
    //   });
    // }

    // Range change — redraw + resize
    const rangeEl = document.getElementById('graph-range');
    if (rangeEl) {
      ['change', 'input'].forEach(evt =>
        rangeEl.addEventListener(evt, () => {
          renderChart(readingsCache, rangeEl.value);
          requestAnimationFrame(() => chart && chart.resize());
        })
      );
    }

    // Tabs
    const tabs = document.querySelectorAll('nav#tabs button');
    tabs.forEach(btn => {
      btn.addEventListener('click', () => {
        tabs.forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        const target = btn.getAttribute('data-tab');
        document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
        document.getElementById(`tab-${target}`).classList.add('active');

        if (target === 'graph') {
          renderOrResizeChart();
        }
      });
    });

    // Image modal events
    const modal = document.getElementById('image-modal');
    const modalClose = document.getElementById('image-modal-close');
    if (modal && modalClose) {
      modalClose.addEventListener('click', closeImageModal);
      modal.addEventListener('click', (e) => {
        if (e.target === modal) closeImageModal();
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeImageModal();
      });
    }

    // Export / Import / Logout / Reset
    document.getElementById('export-csv').addEventListener('click', exportCSV);
    document.getElementById('import-csv').addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (file) { importCSV(file); e.target.value = ''; }
    });
    document.getElementById('logout-button').addEventListener('click', () => {
      currentUser = null; readingsCache = []; chart = null; showAuthScreen('login');
    });
    document.getElementById('reset-button').addEventListener('click', resetApp);
  }

  /* ----------------------------- Bootstrap ----------------------------- */

  async function init() {
    db = await openDatabase();
    registerServiceWorker();
    initEventListeners();

    // Ask the browser to persist storage if possible (helps Android)
    if (navigator.storage?.persist) { try { await navigator.storage.persist(); } catch {} }

    // Restore from backup if IndexedDB is empty
    let users = await getAllFromStore('users');
    if (users.length === 0) {
      const backup = localStorage.getItem('bslpp_user_backup');
      if (backup) {
        try {
          const restored = JSON.parse(backup);
          if (restored?.pinHash) {
            const id = await putInStore('users', restored);
            users = [{ id, ...restored }];
            console.log('Restored profile from localStorage backup for origin:', location.origin);
            showToast('Profile restored', 'success');
          }
        } catch {}
      }
    }

    if (users.length === 0) showAuthScreen('signup');
    else showAuthScreen('login');
  }

  document.addEventListener('DOMContentLoaded', init);
})();
