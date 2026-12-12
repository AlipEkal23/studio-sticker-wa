(() => {
    const MAX_STICKER_SEC = 20;

    const state = {
        file: null,
        mediaKind: null, // 'video' | 'image' | 'audio'
        objectUrl: null,
        natW: 0,
        natH: 0,
        duration: 0,
        fitMode: 'crop', // 'crop' | 'fit'
        statusRatio: 'original', // 'original' | '9:16' | '4:3' | '16:9' | 'auto'
        autoBox: null, // { x, y, w, h } in natural video pixels when auto-stripped
        zoom: 1,
        panX: 0,
        panY: 0,
        startSec: 0,
        endSec: 10,
        mode: 'sound_sticker',
        waState: 'close',
        pinRequired: false,
        appPin: localStorage.getItem('studio_app_pin') || '',
        lastErrorReport: '',
        busy: false
    };

    // Elements
    const htmlEl = document.documentElement;
    const openFullScreenLink = document.getElementById('openFullScreenLink');
    const themeToggleBtn = document.getElementById('themeToggleBtn');
    const themeToggleText = document.getElementById('themeToggleText');
    const waToggleBtn = document.getElementById('waToggleBtn');
    const waDot = document.getElementById('waDot');
    const waStatusLabel = document.getElementById('waStatusLabel');
    const waDrawer = document.getElementById('waDrawer');
    const closeWaDrawerBtn = document.getElementById('closeWaDrawerBtn');
    const waAccountSummary = document.getElementById('waAccountSummary');
    const phoneInput = document.getElementById('phoneInput');
    const pairBtn = document.getElementById('pairBtn');
    const pairingCodeBox = document.getElementById('pairingCodeBox');
    const pairingCodeValue = document.getElementById('pairingCodeValue');
    const copyPairCodeBtn = document.getElementById('copyPairCodeBtn');
    const qrContainer = document.getElementById('qrContainer');
    const reconnectWaBtn = document.getElementById('reconnectWaBtn');
    const logoutWaBtn = document.getElementById('logoutWaBtn');

    const pinBanner = document.getElementById('pinBanner');
    const pinInput = document.getElementById('pinInput');
    const savePinBtn = document.getElementById('savePinBtn');
    const pinSavedHint = document.getElementById('pinSavedHint');

    const fileInput = document.getElementById('fileInput');
    const dropZone = document.getElementById('dropZone');
    const editorArea = document.getElementById('editorArea');
    const fileNameBadge = document.getElementById('fileNameBadge');
    const fileDimBadge = document.getElementById('fileDimBadge');
    const cropStageWrap = document.getElementById('cropStageWrap');
    const cropViewport = document.getElementById('cropViewport');
    const previewVideo = document.getElementById('previewVideo');
    const previewImage = document.getElementById('previewImage');
    const cropHintText = document.getElementById('cropHintText');
    const audioOnlyNotice = document.getElementById('audioOnlyNotice');

    const cropControlsGroup = document.getElementById('cropControlsGroup');
    const fitModeRow = document.getElementById('fitModeRow');
    const statusRatioRow = document.getElementById('statusRatioRow');
    const autoCropBar = document.getElementById('autoCropBar');
    const autoStripBlackBtn = document.getElementById('autoStripBlackBtn');
    const ratioButtons = Array.from(document.querySelectorAll('.ratio-btn'));
    const modeCropBtn = document.getElementById('modeCropBtn');
    const modeFitBtn = document.getElementById('modeFitBtn');
    const zoomRow = document.getElementById('zoomRow');
    const zoomRange = document.getElementById('zoomRange');
    const zoomValueText = document.getElementById('zoomValueText');
    const resetCropBtn = document.getElementById('resetCropBtn');

    const trimControlsGroup = document.getElementById('trimControlsGroup');
    const durationBadge = document.getElementById('durationBadge');
    const playPauseBtn = document.getElementById('playPauseBtn');
    const muteToggleBtn = document.getElementById('muteToggleBtn');
    const startRange = document.getElementById('startRange');
    const endRange = document.getElementById('endRange');
    const startValText = document.getElementById('startValText');
    const endValText = document.getElementById('endValText');
    const trimLimitHint = document.getElementById('trimLimitHint');

    const modeCards = Array.from(document.querySelectorAll('.mode-card'));
    const stickerAuthorGroup = document.getElementById('stickerAuthorGroup');
    const stickerAuthorInput = document.getElementById('stickerAuthorInput');
    const clearAuthorBtn = document.getElementById('clearAuthorBtn');
    const mp3WaOptionRow = document.getElementById('mp3WaOptionRow');
    const mp3SendWaCheck = document.getElementById('mp3SendWaCheck');
    const processBtn = document.getElementById('processBtn');
    const loadingBox = document.getElementById('loadingBox');
    const loadingTitle = document.getElementById('loadingTitle');
    const loadingTimer = document.getElementById('loadingTimer');

    const resultPanel = document.getElementById('resultPanel');
    const resultSummary = document.getElementById('resultSummary');
    const resultMediaPreview = document.getElementById('resultMediaPreview');
    const downloadResultLink = document.getElementById('downloadResultLink');

    const errorPanel = document.getElementById('errorPanel');
    const errorCodeBadge = document.getElementById('errorCodeBadge');
    const errorUserMessage = document.getElementById('errorUserMessage');
    const errorDetailsPre = document.getElementById('errorDetailsPre');
    const copyErrorBtn = document.getElementById('copyErrorBtn');

    // Theme Initialization
    function applyTheme(theme) {
        const clean = theme === 'light' ? 'light' : 'dark';
        htmlEl.setAttribute('data-theme', clean);
        themeToggleText.textContent = clean === 'dark' ? 'Cerah' : 'Gelap';
        localStorage.setItem('studio_theme', clean);
    }
    applyTheme(localStorage.getItem('studio_theme') || 'dark');
    themeToggleBtn.addEventListener('click', () => {
        applyTheme(htmlEl.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
    });

    // Jika dibuka di dalam bingkai iframe Hugging Face, tunjuk pautan skrin penuh terus supaya mudah pasang ikon aplikasi di telefon
    try {
        if (openFullScreenLink && window.self !== window.top) {
            openFullScreenLink.href = window.location.href;
            openFullScreenLink.hidden = false;
        }
    } catch {
        if (openFullScreenLink) {
            openFullScreenLink.href = window.location.href;
            openFullScreenLink.hidden = false;
        }
    }

    // PIN Management
    if (state.appPin) {
        pinInput.value = state.appPin;
    }
    savePinBtn.addEventListener('click', () => {
        state.appPin = pinInput.value.trim();
        localStorage.setItem('studio_app_pin', state.appPin);
        pinSavedHint.textContent = 'PIN disimpan pada pelayar ini.';
        pollStatus();
        setTimeout(() => { pinSavedHint.textContent = ''; }, 3000);
    });

    function apiHeaders(extra = {}) {
        const headers = { ...extra };
        const activePin = pinInput.value.trim() || state.appPin;
        if (activePin) {
            headers['x-app-pin'] = activePin;
        }
        return headers;
    }

    // Error Panel & Copy Error with HTTP fallback
    function showErrorPanel(errObj) {
        const code = errObj?.code || 'ERR-CLIENT-UNKNOWN';
        const message = errObj?.message || 'Ralat tidak dijangka berlaku.';
        const timestamp = errObj?.timestamp || new Date().toISOString();
        const metaStr = errObj?.meta ? JSON.stringify(errObj.meta) : (state.file ? `${state.file.name} (${state.file.size} bytes)` : 'tiada fail');
        const details = errObj?.details || '';

        const report = [
            `[KOD RALAT]: ${code}`,
            `[MASA]: ${timestamp}`,
            `[MESEJ]: ${message}`,
            `[FAIL / META]: ${metaStr}`,
            `[BUTIRAN TEKNIKAL]:`,
            details || '(tiada butiran tambahan)'
        ].join('\n');

        state.lastErrorReport = report;
        errorCodeBadge.textContent = code;
        errorUserMessage.textContent = message;
        errorDetailsPre.textContent = report;
        copyErrorBtn.textContent = 'Salin Ralat (Copy Error)';
        errorPanel.hidden = false;
        errorPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    function hideErrorPanel() {
        errorPanel.hidden = true;
    }

    async function copyTextSafe(text) {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            try {
                await navigator.clipboard.writeText(text);
                return true;
            } catch {}
        }
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', 'readonly');
        ta.style.position = 'fixed';
        ta.style.top = '-9999px';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        let ok = false;
        try {
            ok = document.execCommand('copy');
        } catch {}
        document.body.removeChild(ta);
        return ok;
    }

    copyErrorBtn.addEventListener('click', async () => {
        if (!state.lastErrorReport) return;
        const copied = await copyTextSafe(state.lastErrorReport);
        copyErrorBtn.textContent = copied
            ? 'Berjaya Disalin! Tampal di Chat'
            : 'Gagal Salin Automatik (Sila pilih teks di bawah)';
    });

    let userManuallyClosedWaDrawer = false;
    const savedPhone = localStorage.getItem('studio_wa_phone') || '';
    if (savedPhone && phoneInput) {
        phoneInput.value = savedPhone;
    }

    // WhatsApp Drawer & Live Status Polling
    function toggleWaDrawer(forceOpen) {
        const willOpen = typeof forceOpen === 'boolean' ? forceOpen : waDrawer.hidden;
        waDrawer.hidden = !willOpen;
        waToggleBtn.setAttribute('aria-expanded', String(willOpen));
    }

    waToggleBtn.addEventListener('click', () => {
        const nextOpen = waDrawer.hidden;
        if (!nextOpen) userManuallyClosedWaDrawer = true;
        toggleWaDrawer(nextOpen);
    });
    closeWaDrawerBtn.addEventListener('click', () => {
        userManuallyClosedWaDrawer = true;
        toggleWaDrawer(false);
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !waDrawer.hidden) {
            userManuallyClosedWaDrawer = true;
            toggleWaDrawer(false);
            waToggleBtn.focus();
        }
    });

    if (copyPairCodeBtn) {
        copyPairCodeBtn.addEventListener('click', async () => {
            const raw = (pairingCodeValue.textContent || '').replace(/[^A-Z0-9]/gi, '');
            if (!raw) return;
            const ok = await copyTextSafe(raw);
            copyPairCodeBtn.textContent = ok ? 'Kod Disalin!' : 'Salin Manual';
            setTimeout(() => { copyPairCodeBtn.textContent = 'Salin Kod'; }, 2500);
        });
    }

    function renderWaStatus(data) {
        state.pinRequired = Boolean(data.pinRequired);
        pinBanner.hidden = !state.pinRequired;

        const wa = data.wa || {};
        const prevWaState = state.waState;
        state.waState = wa.state || 'close';
        waDot.className = 'status-dot';

        if (wa.state === 'open') {
            waDot.classList.add('is-online');
            const shortNum = (wa.botJid || '').split('@')[0];
            waStatusLabel.textContent = `WhatsApp Aktif (${wa.botName || shortNum || 'Tersambung'})`;
            const vaultNote = wa.vaultEnabled
                ? ' Simpanan Sesi Kekal (Vault) aktif: sesi kekal walaupun pelayar ditutup.'
                : '';
            waAccountSummary.textContent = `Tersambung sebagai ${wa.botName || 'Pemilik'} (${shortNum}). Semua sticker akan masuk ke ruang Message Yourself anda.${vaultNote}`;
            qrContainer.innerHTML = '<p class="muted-copy">WhatsApp sudah aktif tersambung. Tiada QR diperlukan.</p>';
            pairingCodeBox.hidden = true;
            logoutWaBtn.textContent = 'Log Keluar Akaun';
            userManuallyClosedWaDrawer = false;
            if (prevWaState !== 'open' && !waDrawer.hidden) {
                toggleWaDrawer(false);
            }
        } else if (wa.state === 'qr') {
            waDot.classList.add('is-qr');
            waStatusLabel.textContent = 'Sedia Disambung (Imbas QR / Kod 8-Digit)';
            waAccountSummary.textContent = 'Pilih salah satu cara di bawah: masukkan nombor telefon untuk Kod 8-Digit, atau terus imbas Kod QR.';
            logoutWaBtn.textContent = 'Jana QR Baharu';
            if (wa.qrSvg) {
                qrContainer.innerHTML = wa.qrSvg;
            } else if (state.pinRequired && data.authenticated === false) {
                qrContainer.innerHTML = '<p class="muted-copy">Masukkan dan simpan APP_PIN yang betul dahulu untuk melihat kod QR atau status sesi.</p>';
            }
            if (!userManuallyClosedWaDrawer && waDrawer.hidden) {
                toggleWaDrawer(true);
            }
        } else if (wa.state === 'connecting') {
            waDot.classList.add('is-qr');
            waStatusLabel.textContent = 'Menyambung ke WhatsApp...';
            logoutWaBtn.textContent = 'Reset & Jana QR Baharu';
        } else {
            waDot.classList.add('is-offline');
            waStatusLabel.textContent = 'WhatsApp Terputus (Menyambung...)';
            logoutWaBtn.textContent = 'Jana QR Baharu';
            qrContainer.innerHTML = '<p class="muted-copy">Sedang membuka semula kod QR secara automatik...</p>';
            if (!userManuallyClosedWaDrawer && waDrawer.hidden) {
                toggleWaDrawer(true);
            }
        }

        if (wa.pairingCode) {
            pairingCodeValue.textContent = wa.pairingCode;
            pairingCodeBox.hidden = false;
        }
    }

    async function pollStatus() {
        try {
            const res = await fetch('/api/status', {
                cache: 'no-store',
                headers: apiHeaders()
            });
            if (!res.ok) return;
            const body = await res.json();
            if (body && body.ok) {
                renderWaStatus(body);
            }
        } catch {}
    }

    pollStatus();
    setInterval(pollStatus, 2500);

    pairBtn.addEventListener('click', async () => {
        hideErrorPanel();
        const phone = phoneInput.value.trim();
        if (phone) {
            localStorage.setItem('studio_wa_phone', phone);
        }
        pairBtn.disabled = true;
        pairBtn.textContent = 'Menjana Kod (2-4s)...';
        try {
            const res = await fetch('/api/wa/pair', {
                method: 'POST',
                headers: apiHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ phone })
            });
            const body = await res.json();
            if (!res.ok || !body.ok) {
                showErrorPanel(body);
                return;
            }
            pairingCodeValue.textContent = body.code;
            pairingCodeBox.hidden = false;
        } catch (err) {
            showErrorPanel({ code: 'ERR-NET-PAIR', message: 'Gagal menghubungi pelayan untuk kod pairing.', details: err.message });
        } finally {
            pairBtn.disabled = false;
            pairBtn.textContent = 'Dapatkan Kod';
        }
    });

    reconnectWaBtn.addEventListener('click', async () => {
        hideErrorPanel();
        reconnectWaBtn.disabled = true;
        try {
            const res = await fetch('/api/wa/reconnect', { method: 'POST', headers: apiHeaders() });
            const body = await res.json();
            if (!res.ok || !body.ok) showErrorPanel(body);
            await pollStatus();
        } catch (err) {
            showErrorPanel({ code: 'ERR-NET-RECONN', message: 'Gagal menyambung semula.', details: err.message });
        } finally {
            reconnectWaBtn.disabled = false;
        }
    });

    logoutWaBtn.addEventListener('click', async () => {
        if (state.waState === 'open') {
            if (!window.confirm('Adakah anda pasti mahu log keluar sesi WhatsApp yang sedang aktif ini?')) return;
        }
        hideErrorPanel();
        logoutWaBtn.disabled = true;
        pairingCodeBox.hidden = true;
        qrContainer.innerHTML = '<p class="muted-copy">Menjana Kod QR baharu...</p>';
        try {
            const res = await fetch('/api/wa/logout', { method: 'POST', headers: apiHeaders() });
            const body = await res.json();
            if (!res.ok || !body.ok) showErrorPanel(body);
            await pollStatus();
        } catch (err) {
            showErrorPanel({ code: 'ERR-NET-LOGOUT', message: 'Gagal menjana semula sesi.', details: err.message });
        } finally {
            logoutWaBtn.disabled = false;
        }
    });

    // Visual Crop / Status HD Layout & Coordinate Math (Supports 1:1, 9:16, 16:9 & Original)
    function getActiveStageElement() {
        if (state.mediaKind === 'video') return previewVideo;
        if (state.mediaKind === 'image') return previewImage;
        return null;
    }

    function applyViewportAspect() {
        if (state.mode === 'status_hd' && state.mediaKind === 'video') {
            if (state.statusRatio === '9:16') {
                cropViewport.style.aspectRatio = '9 / 16';
                cropViewport.style.maxWidth = '15.5rem';
            } else if (state.statusRatio === '4:3') {
                cropViewport.style.aspectRatio = '4 / 3';
                cropViewport.style.maxWidth = '100%';
            } else if (state.statusRatio === '16:9') {
                cropViewport.style.aspectRatio = '16 / 9';
                cropViewport.style.maxWidth = '100%';
            } else if (state.statusRatio === 'auto' && state.autoBox) {
                cropViewport.style.aspectRatio = `${state.autoBox.w} / ${state.autoBox.h}`;
                cropViewport.style.maxWidth = state.autoBox.h > state.autoBox.w ? '16rem' : '100%';
            } else {
                const w = state.natW || 9;
                const h = state.natH || 16;
                cropViewport.style.aspectRatio = `${w} / ${h}`;
                cropViewport.style.maxWidth = h > w ? '16rem' : '100%';
            }
        } else {
            cropViewport.style.aspectRatio = '1 / 1';
            cropViewport.style.maxWidth = '';
        }
    }

    function updateDimBadge() {
        if (!state.natW || !state.natH) return;
        if (state.mediaKind !== 'video') {
            fileDimBadge.textContent = `${state.natW} x ${state.natH} px`;
            return;
        }
        const base = `${state.natW} x ${state.natH} px (${state.duration}s)`;
        if (state.mode !== 'status_hd' || state.statusRatio === 'original') {
            fileDimBadge.textContent = base;
            return;
        }
        let outW = state.natW;
        let outH = state.natH;
        if (state.statusRatio === '16:9') {
            outW = state.natW >= 1280 ? 1920 : 1280;
            outH = state.natW >= 1280 ? 1080 : 720;
        } else if (state.statusRatio === '9:16') {
            outW = state.natW >= 900 ? 1080 : 720;
            outH = state.natW >= 900 ? 1920 : 1280;
        } else if (state.statusRatio === '4:3') {
            outW = state.natW >= 1000 ? 1440 : 1280;
            outH = state.natW >= 1000 ? 1080 : 960;
        } else if (state.statusRatio === 'auto' && state.autoBox) {
            const { w, h } = state.autoBox;
            const longSide = Math.max(1280, Math.min(1920, Math.max(w, h)));
            const factor = longSide / Math.max(w, h);
            outW = Math.max(2, Math.round((w * factor) / 2) * 2);
            outH = Math.max(2, Math.round((h * factor) / 2) * 2);
        }
        fileDimBadge.textContent = `Asal ${state.natW}x${state.natH} -> Hasil HD ${outW}x${outH} px (${state.duration}s)`;
    }

    function setZoomValue(nextZoom) {
        state.zoom = Math.max(1, Math.min(3, Number(nextZoom.toFixed(3))));
        zoomRange.value = String(state.zoom);
        zoomValueText.textContent = `${state.zoom.toFixed(2)}x`;
    }

    function updateStageTransform() {
        const el = getActiveStageElement();
        if (!el || !state.natW || !state.natH) return;

        applyViewportAspect();

        const stageW = cropViewport.clientWidth || 320;
        const stageH = cropViewport.clientHeight || stageW;
        const useFit = state.mode !== 'status_hd' && state.fitMode === 'fit';

        if (useFit) {
            cropViewport.classList.add('is-fit-mode');
            const scale = Math.min(stageW / state.natW, stageH / state.natH);
            const dispW = state.natW * scale;
            const dispH = state.natH * scale;
            const left = (stageW - dispW) / 2;
            const top = (stageH - dispH) / 2;
            el.style.width = `${dispW}px`;
            el.style.height = `${dispH}px`;
            el.style.transform = `translate(${left}px, ${top}px)`;
            return;
        }

        cropViewport.classList.remove('is-fit-mode');
        const baseScale = Math.max(stageW / state.natW, stageH / state.natH);
        const effectiveScale = baseScale * state.zoom;
        const dispW = state.natW * effectiveScale;
        const dispH = state.natH * effectiveScale;

        const maxPanX = Math.max(0, (dispW - stageW) / 2);
        const maxPanY = Math.max(0, (dispH - stageH) / 2);
        state.panX = Math.max(-maxPanX, Math.min(maxPanX, state.panX));
        state.panY = Math.max(-maxPanY, Math.min(maxPanY, state.panY));

        const left = (stageW - dispW) / 2 + state.panX;
        const top = (stageH - dispH) / 2 + state.panY;

        el.style.width = `${dispW}px`;
        el.style.height = `${dispH}px`;
        el.style.transform = `translate(${left}px, ${top}px)`;
    }

    function computeCropCoordinates() {
        if (!state.natW || !state.natH) {
            return { fitMode: 'fit', isCropped: false, cropX: 0, cropY: 0, cropSize: 0, cropW: 0, cropH: 0 };
        }

        if (state.mode === 'status_hd') {
            if (state.statusRatio === 'original' && state.zoom <= 1.01) {
                return { fitMode: 'crop', isCropped: false, cropX: 0, cropY: 0, cropSize: 0, cropW: 0, cropH: 0 };
            }
            const stageW = cropViewport.clientWidth || 320;
            const stageH = cropViewport.clientHeight || stageW;
            const baseScale = Math.max(stageW / state.natW, stageH / state.natH);
            const effectiveScale = baseScale * state.zoom;
            const dispW = state.natW * effectiveScale;
            const dispH = state.natH * effectiveScale;
            const visLeft = (dispW - stageW) / 2 - state.panX;
            const visTop = (dispH - stageH) / 2 - state.panY;

            const cropW = Math.max(2, Math.round(stageW / effectiveScale));
            const cropH = Math.max(2, Math.round(stageH / effectiveScale));
            const cropX = Math.max(0, Math.round(visLeft / effectiveScale));
            const cropY = Math.max(0, Math.round(visTop / effectiveScale));
            return { fitMode: 'crop', isCropped: true, cropX, cropY, cropSize: 0, cropW, cropH };
        }

        if (state.fitMode === 'fit') {
            return { fitMode: 'fit', isCropped: false, cropX: 0, cropY: 0, cropSize: 0, cropW: 0, cropH: 0 };
        }

        const stagePx = cropViewport.clientWidth || 320;
        const baseScale = Math.max(stagePx / state.natW, stagePx / state.natH);
        const effectiveScale = baseScale * state.zoom;
        const dispW = state.natW * effectiveScale;
        const dispH = state.natH * effectiveScale;

        const visLeft = (dispW - stagePx) / 2 - state.panX;
        const visTop = (dispH - stagePx) / 2 - state.panY;

        const cropSize = Math.max(2, Math.round(stagePx / effectiveScale));
        const cropX = Math.max(0, Math.round(visLeft / effectiveScale));
        const cropY = Math.max(0, Math.round(visTop / effectiveScale));
        return { fitMode: 'crop', isCropped: true, cropX, cropY, cropSize, cropW: cropSize, cropH: cropSize };
    }

    window.addEventListener('resize', () => updateStageTransform());

    // 1-Finger Drag + 2-Finger Pinch-to-Zoom (Gallery style) + Mouse Wheel Zoom
    const activePointers = new Map();
    let dragStartX = 0;
    let dragStartY = 0;
    let startPanX = 0;
    let startPanY = 0;
    let pinchStartDist = 0;
    let pinchStartZoom = 1;
    let pinchStartMidX = 0;
    let pinchStartMidY = 0;
    let pinchStartPanX = 0;
    let pinchStartPanY = 0;

    function isInteractiveStageEnabled() {
        if (!state.file) return false;
        if (state.mode === 'status_hd') return true;
        return state.fitMode !== 'fit';
    }

    function beginPinchFromActivePointers() {
        const pts = Array.from(activePointers.values());
        if (pts.length < 2) return;
        const [a, b] = pts;
        pinchStartDist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
        pinchStartZoom = state.zoom;
        pinchStartMidX = (a.x + b.x) / 2;
        pinchStartMidY = (a.y + b.y) / 2;
        pinchStartPanX = state.panX;
        pinchStartPanY = state.panY;
    }

    cropViewport.addEventListener('pointerdown', (e) => {
        if (!isInteractiveStageEnabled()) return;
        activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        cropViewport.setPointerCapture(e.pointerId);
        cropViewport.classList.add('is-dragging');

        if (activePointers.size === 1) {
            dragStartX = e.clientX;
            dragStartY = e.clientY;
            startPanX = state.panX;
            startPanY = state.panY;
        } else if (activePointers.size === 2) {
            beginPinchFromActivePointers();
        }
    });

    cropViewport.addEventListener('pointermove', (e) => {
        if (!activePointers.has(e.pointerId)) return;
        activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (activePointers.size === 1) {
            state.panX = startPanX + (e.clientX - dragStartX);
            state.panY = startPanY + (e.clientY - dragStartY);
            updateStageTransform();
        } else if (activePointers.size >= 2) {
            const pts = Array.from(activePointers.values());
            const [a, b] = pts;
            const curDist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
            const curMidX = (a.x + b.x) / 2;
            const curMidY = (a.y + b.y) / 2;
            const scaleFactor = curDist / Math.max(10, pinchStartDist);
            const nextZoom = Math.max(1, Math.min(3, pinchStartZoom * scaleFactor));
            const appliedRatio = nextZoom / Math.max(0.01, pinchStartZoom);

            const rect = cropViewport.getBoundingClientRect();
            const relMidX = pinchStartMidX - (rect.left + rect.width / 2);
            const relMidY = pinchStartMidY - (rect.top + rect.height / 2);

            setZoomValue(nextZoom);
            state.panX = pinchStartPanX * appliedRatio + (curMidX - pinchStartMidX) - relMidX * (appliedRatio - 1);
            state.panY = pinchStartPanY * appliedRatio + (curMidY - pinchStartMidY) - relMidY * (appliedRatio - 1);
            updateStageTransform();
        }
    });

    function endDrag(e) {
        if (e && activePointers.has(e.pointerId)) {
            activePointers.delete(e.pointerId);
        }
        if (activePointers.size === 1) {
            const [remaining] = activePointers.values();
            dragStartX = remaining.x;
            dragStartY = remaining.y;
            startPanX = state.panX;
            startPanY = state.panY;
        } else if (activePointers.size === 0) {
            cropViewport.classList.remove('is-dragging');
        }
    }
    cropViewport.addEventListener('pointerup', endDrag);
    cropViewport.addEventListener('pointercancel', endDrag);

    cropViewport.addEventListener('wheel', (e) => {
        if (!isInteractiveStageEnabled()) return;
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.12 : -0.12;
        setZoomValue(state.zoom + delta);
        updateStageTransform();
    }, { passive: false });

    // Keyboard Pan & Zoom Accessibility on Crop Viewport
    cropViewport.addEventListener('keydown', (e) => {
        if (state.fitMode === 'fit' || !state.file) return;
        const step = e.shiftKey ? 28 : 12;
        if (e.key === 'ArrowLeft') { e.preventDefault(); state.panX -= step; updateStageTransform(); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); state.panX += step; updateStageTransform(); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); state.panY -= step; updateStageTransform(); }
        else if (e.key === 'ArrowDown') { e.preventDefault(); state.panY += step; updateStageTransform(); }
        else if (e.key === '+' || e.key === '=') {
            e.preventDefault();
            state.zoom = Math.min(3, Number((state.zoom + 0.1).toFixed(2)));
            zoomRange.value = String(state.zoom);
            zoomValueText.textContent = `${state.zoom.toFixed(2)}x`;
            updateStageTransform();
        } else if (e.key === '-') {
            e.preventDefault();
            state.zoom = Math.max(1, Number((state.zoom - 0.1).toFixed(2)));
            zoomRange.value = String(state.zoom);
            zoomValueText.textContent = `${state.zoom.toFixed(2)}x`;
            updateStageTransform();
        }
    });

    function setStatusRatio(ratio) {
        state.statusRatio = ratio;
        if (ratio !== 'auto') {
            state.autoBox = null;
        }
        for (const btn of ratioButtons) {
            const active = btn.dataset.ratio === ratio;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-checked', String(active));
        }
        state.panX = 0;
        state.panY = 0;
        setZoomValue(1);
        updateStageTransform();
        updateDimBadge();
    }

    for (const btn of ratioButtons) {
        btn.addEventListener('click', () => setStatusRatio(btn.dataset.ratio));
    }

    function detectAndStripBlackBars() {
        if (!state.file || state.mediaKind !== 'video' || !state.natW || !state.natH) return;
        if (previewVideo.readyState < 2) {
            cropHintText.textContent = 'Tunggu video selesai dimuatkan dahulu, kemudian tekan Buang Kotak Hitam.';
            return;
        }
        try {
            const sampleW = 160;
            const sampleH = Math.max(20, Math.round((sampleW * state.natH) / state.natW));
            const canvas = document.createElement('canvas');
            canvas.width = sampleW;
            canvas.height = sampleH;
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(previewVideo, 0, 0, sampleW, sampleH);
            const data = ctx.getImageData(0, 0, sampleW, sampleH).data;

            // Imbas baris atas-bawah menggunakan bahagian kiri-tengah (elak watermark TikTok di kanan bawah)
            const xStart = Math.floor(sampleW * 0.08);
            const xEnd = Math.floor(sampleW * 0.68);
            let topRow = -1;
            let botRow = -1;
            for (let y = 0; y < sampleH; y++) {
                let sum = 0;
                let count = 0;
                for (let x = xStart; x < xEnd; x++) {
                    const idx = (y * sampleW + x) * 4;
                    sum += 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
                    count++;
                }
                if (count > 0 && (sum / count) > 16) {
                    if (topRow === -1) topRow = y;
                    botRow = y;
                }
            }

            if (topRow === -1 || botRow - topRow < sampleH * 0.18) {
                cropHintText.textContent = 'Bingkai ini terlalu gelap (fade-in). Mainkan video 1 hingga 2 saat ke bahagian terang, kemudian tekan sekali lagi.';
                return;
            }

            // Imbas lajur kiri-kanan dalam julat baris kandungan
            let leftCol = -1;
            let rightCol = -1;
            for (let x = 0; x < sampleW; x++) {
                let sum = 0;
                let count = 0;
                for (let y = topRow; y <= botRow; y++) {
                    const idx = (y * sampleW + x) * 4;
                    sum += 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
                    count++;
                }
                if (count > 0 && (sum / count) > 16) {
                    if (leftCol === -1) leftCol = x;
                    rightCol = x;
                }
            }

            if (leftCol === -1 || rightCol - leftCol < sampleW * 0.25) {
                leftCol = 0;
                rightCol = sampleW - 1;
            }

            const trimPx = 2;
            const natX = Math.max(0, Math.round((leftCol / sampleW) * state.natW) + (leftCol > 1 ? trimPx : 0));
            const natY = Math.max(0, Math.round((topRow / sampleH) * state.natH) + (topRow > 1 ? trimPx : 0));
            const natRight = Math.min(state.natW, Math.round(((rightCol + 1) / sampleW) * state.natW) - (rightCol < sampleW - 2 ? trimPx : 0));
            const natBot = Math.min(state.natH, Math.round(((botRow + 1) / sampleH) * state.natH) - (botRow < sampleH - 2 ? trimPx : 0));
            const boxW = Math.max(16, natRight - natX);
            const boxH = Math.max(16, natBot - natY);

            if (boxW >= state.natW * 0.96 && boxH >= state.natH * 0.96) {
                cropHintText.textContent = 'Video ini sudah penuh dan tiada kotak hitam dikesan pada bingkai ini.';
                return;
            }

            state.autoBox = { x: natX, y: natY, w: boxW, h: boxH };
            state.statusRatio = 'auto';
            for (const btn of ratioButtons) {
                btn.classList.remove('is-active');
                btn.setAttribute('aria-checked', 'false');
            }

            applyViewportAspect();
            const stageW = cropViewport.clientWidth || 320;
            const stageH = cropViewport.clientHeight || stageW;
            const baseScale = Math.max(stageW / state.natW, stageH / state.natH);
            const targetScale = stageW / boxW;
            const nextZoom = Math.max(1, Math.min(3, targetScale / baseScale));
            setZoomValue(nextZoom);

            const effectiveScale = baseScale * state.zoom;
            const boxCenterX = natX + boxW / 2;
            const boxCenterY = natY + boxH / 2;
            state.panX = (state.natW / 2 - boxCenterX) * effectiveScale;
            state.panY = (state.natH / 2 - boxCenterY) * effectiveScale;

            updateStageTransform();
            updateDimBadge();
            cropHintText.textContent = `Kotak hitam dibuang automatik! Kawasan sebenar: ${boxW} x ${boxH} px (akan dinaikkan ke HD bersih tanpa bar hitam).`;
        } catch (err) {
            cropHintText.textContent = 'Tidak dapat mengimbas bingkai video ini. Sila pilih 4:3 atau 16:9 dan cubit untuk zum manual.';
        }
    }

    if (autoStripBlackBtn) {
        autoStripBlackBtn.addEventListener('click', detectAndStripBlackBars);
    }

    function setFitMode(fitMode) {
        state.fitMode = fitMode === 'fit' ? 'fit' : 'crop';
        const isCrop = state.fitMode === 'crop';
        modeCropBtn.classList.toggle('is-active', isCrop);
        modeCropBtn.setAttribute('aria-checked', String(isCrop));
        modeFitBtn.classList.toggle('is-active', !isCrop);
        modeFitBtn.setAttribute('aria-checked', String(!isCrop));
        zoomRow.hidden = state.mode !== 'status_hd' && !isCrop;
        cropHintText.textContent = (state.mode === 'status_hd' || isCrop)
            ? 'Geser dengan 1 jari atau cubit 2 jari (pinch) untuk zum masuk dan keluar seperti galeri telefon.'
            : 'Keseluruhan gambar atau video dimuatkan penuh tanpa dipotong.';
        updateStageTransform();
    }

    modeCropBtn.addEventListener('click', () => setFitMode('crop'));
    modeFitBtn.addEventListener('click', () => setFitMode('fit'));

    zoomRange.addEventListener('input', () => {
        state.zoom = Number(zoomRange.value) || 1;
        zoomValueText.textContent = `${state.zoom.toFixed(2)}x`;
        updateStageTransform();
    });

    resetCropBtn.addEventListener('click', () => {
        state.zoom = 1;
        state.panX = 0;
        state.panY = 0;
        zoomRange.value = '1';
        zoomValueText.textContent = '1.00x';
        updateStageTransform();
    });

    // Video Trim Controls & Loop Preview
    function syncTrimUi(changedControl) {
        const total = Math.max(0.5, state.duration || 1);
        let s = Number(startRange.value) || 0;
        let e = Number(endRange.value) || total;

        if (changedControl === 'start' && s >= e - 0.3) {
            e = Math.min(total, Number((s + 0.5).toFixed(1)));
        } else if (changedControl === 'end' && e <= s + 0.3) {
            s = Math.max(0, Number((e - 0.5).toFixed(1)));
        }

        if (state.mode === 'sound_sticker' && e - s > MAX_STICKER_SEC) {
            if (changedControl === 'start') {
                e = Math.min(total, Number((s + MAX_STICKER_SEC).toFixed(1)));
            } else {
                e = Number((s + MAX_STICKER_SEC).toFixed(1));
            }
        }

        state.startSec = Number(s.toFixed(1));
        state.endSec = Number(e.toFixed(1));
        startRange.value = String(state.startSec);
        endRange.value = String(state.endSec);
        startValText.textContent = `${state.startSec.toFixed(1)}s`;
        endValText.textContent = `${state.endSec.toFixed(1)}s`;
        const chosenDur = Math.max(0.1, state.endSec - state.startSec);
        durationBadge.textContent = `Durasi dipilih: ${chosenDur.toFixed(1)}s`;

        if (state.mediaKind === 'video' && changedControl) {
            previewVideo.currentTime = state.startSec;
        }
    }

    startRange.addEventListener('input', () => syncTrimUi('start'));
    endRange.addEventListener('input', () => syncTrimUi('end'));

    previewVideo.addEventListener('timeupdate', () => {
        if (state.mediaKind === 'video' && state.endSec > state.startSec) {
            if (previewVideo.currentTime >= state.endSec || previewVideo.currentTime < state.startSec - 0.25) {
                previewVideo.currentTime = state.startSec;
            }
        }
    });

    playPauseBtn.addEventListener('click', () => {
        if (previewVideo.paused) {
            previewVideo.play().catch(() => {});
            playPauseBtn.textContent = 'Jeda Video';
        } else {
            previewVideo.pause();
            playPauseBtn.textContent = 'Mainkan Video';
        }
    });

    muteToggleBtn.addEventListener('click', () => {
        previewVideo.muted = !previewVideo.muted;
        muteToggleBtn.textContent = previewVideo.muted ? 'Hidupkan Bunyi' : 'Bisukan Bunyi';
    });

    // Output Mode Selection & Submit Button Label
    function updateActionState() {
        const modeLabels = {
            sound_sticker: 'Jadikan Sound Sticker & Hantar ke WhatsApp',
            image_sticker: 'Jadikan Sticker Gambar & Hantar ke WhatsApp',
            status_hd: 'Hantar Video Status HD ke WhatsApp',
            mp3: mp3SendWaCheck.checked ? 'Tukar ke MP3 & Hantar ke WhatsApp' : 'Tukar & Muat Turun Audio MP3',
            hd_image: 'Tukar & Muat Turun Gambar HD 1024px'
        };

        const isStickerMode = state.mode === 'sound_sticker' || state.mode === 'image_sticker';
        const isStatusHd = state.mode === 'status_hd';
        if (stickerAuthorGroup) {
            stickerAuthorGroup.hidden = !isStickerMode;
        }
        if (state.mediaKind === 'video') {
            cropControlsGroup.hidden = state.mode === 'mp3';
        }
        if (fitModeRow && statusRatioRow) {
            fitModeRow.hidden = isStatusHd;
            statusRatioRow.hidden = !isStatusHd;
        }
        if (autoCropBar) {
            autoCropBar.hidden = !(isStatusHd && state.mediaKind === 'video');
        }
        if (isStatusHd) {
            zoomRow.hidden = false;
            cropHintText.textContent = 'Pilih Asal, 9:16, 4:3, 16:9 atau tekan Buang Kotak Hitam Automatik. Boleh cubit 2 jari (pinch) untuk zum.';
        } else {
            zoomRow.hidden = state.fitMode === 'fit';
        }
        updateDimBadge();
        mp3WaOptionRow.hidden = state.mode !== 'mp3';
        if (state.mode === 'sound_sticker') {
            trimLimitHint.textContent = 'Had maksimum Sound Sticker WhatsApp ialah 20 saat (lebihan masa dipotong automatik).';
        } else if (state.mode === 'status_hd') {
            trimLimitHint.textContent = 'Status WhatsApp menyokong sehingga 60 saat. Biarkan nisbah Asal tanpa zum untuk salinan HD 100% tanpa mampatan.';
        } else {
            trimLimitHint.textContent = 'Mod MP3 menyokong durasi penuh video atau lagu tanpa had 20 saat.';
        }

        if (!state.file) {
            processBtn.disabled = true;
            processBtn.textContent = 'Sila Pilih Video atau Gambar Dahulu';
            return;
        }

        processBtn.disabled = state.busy;
        processBtn.textContent = modeLabels[state.mode] || 'Proses Media Sekarang';
    }

    function selectMode(mode) {
        state.mode = mode;
        for (const card of modeCards) {
            const active = card.dataset.mode === mode;
            card.classList.toggle('is-selected', active);
            card.setAttribute('aria-checked', String(active));
        }
        if (state.mediaKind === 'video' || state.mediaKind === 'audio') {
            if ((mode === 'mp3' || mode === 'status_hd') && state.duration > MAX_STICKER_SEC && state.endSec === MAX_STICKER_SEC && state.startSec === 0) {
                endRange.value = String(Number(state.duration.toFixed(1)));
            }
            state.panX = 0;
            state.panY = 0;
            setZoomValue(1);
            syncTrimUi();
        }
        updateActionState();
        updateStageTransform();
    }

    for (const card of modeCards) {
        card.addEventListener('click', () => {
            if (card.disabled) return;
            selectMode(card.dataset.mode);
        });
    }
    if (clearAuthorBtn && stickerAuthorInput) {
        clearAuthorBtn.addEventListener('click', () => {
            stickerAuthorInput.value = '';
            stickerAuthorInput.focus();
        });
    }
    mp3SendWaCheck.addEventListener('change', () => updateActionState());

    function configureAllowedModesForMedia(kind) {
        const allowed = {
            video: ['sound_sticker', 'status_hd', 'mp3'],
            image: ['image_sticker', 'hd_image'],
            audio: ['mp3']
        }[kind] || ['sound_sticker', 'image_sticker', 'status_hd', 'mp3', 'hd_image'];

        for (const card of modeCards) {
            const m = card.dataset.mode;
            const ok = allowed.includes(m);
            card.disabled = !ok;
            card.setAttribute('aria-disabled', String(!ok));
        }

        if (!allowed.includes(state.mode)) {
            selectMode(allowed[0]);
        } else {
            selectMode(state.mode);
        }
    }

    // Loading Uploaded File into Visual Stage
    function detectMediaKind(file) {
        const type = (file.type || '').toLowerCase();
        const name = (file.name || '').toLowerCase();
        if (type.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif|bmp)$/.test(name)) return 'image';
        if (type.startsWith('audio/') || /\.(mp3|ogg|opus|wav|m4a|aac|flac)$/.test(name)) return 'audio';
        return 'video';
    }

    function handleSelectedFile(file) {
        if (!file) return;
        hideErrorPanel();
        resultPanel.hidden = true;

        if (state.objectUrl) {
            URL.revokeObjectURL(state.objectUrl);
            state.objectUrl = null;
        }

        state.file = file;
        state.mediaKind = detectMediaKind(file);
        state.autoBox = null;
        if (state.statusRatio === 'auto') {
            state.statusRatio = 'original';
        }
        state.zoom = 1;
        state.panX = 0;
        state.panY = 0;
        zoomRange.value = '1';
        zoomValueText.textContent = '1.00x';

        const sizeMb = (file.size / (1024 * 1024)).toFixed(2);
        fileNameBadge.textContent = `${file.name} (${sizeMb} MB)`;

        dropZone.hidden = true;
        editorArea.hidden = false;
        previewVideo.pause();
        previewVideo.hidden = true;
        previewImage.hidden = true;
        audioOnlyNotice.hidden = true;

        const url = URL.createObjectURL(file);
        state.objectUrl = url;

        configureAllowedModesForMedia(state.mediaKind);

        if (state.mediaKind === 'image') {
            cropStageWrap.hidden = false;
            cropControlsGroup.hidden = false;
            trimControlsGroup.hidden = true;
            previewImage.onload = () => {
                state.natW = previewImage.naturalWidth || 512;
                state.natH = previewImage.naturalHeight || 512;
                fileDimBadge.textContent = `${state.natW} x ${state.natH} px`;
                previewImage.hidden = false;
                updateStageTransform();
            };
            previewImage.onerror = () => {
                // Contoh: fail WebP animasi tertentu yang tidak dapat dipratonton secara natif, masih boleh diproses di pelayan
                state.natW = 512;
                state.natH = 512;
                fileDimBadge.textContent = 'Fail Gambar / Sticker';
                setFitMode('fit');
            };
            previewImage.src = url;
        } else if (state.mediaKind === 'audio') {
            cropStageWrap.hidden = true;
            cropControlsGroup.hidden = true;
            audioOnlyNotice.hidden = false;
            trimControlsGroup.hidden = true;
            fileDimBadge.textContent = 'Fail Audio';
        } else {
            cropStageWrap.hidden = false;
            cropControlsGroup.hidden = false;
            trimControlsGroup.hidden = false;
            previewVideo.muted = true;
            muteToggleBtn.textContent = 'Hidupkan Bunyi';
            playPauseBtn.textContent = 'Jeda Video';

            previewVideo.onloadedmetadata = () => {
                state.natW = previewVideo.videoWidth || 512;
                state.natH = previewVideo.videoHeight || 512;
                const rawDur = Number.isFinite(previewVideo.duration) && previewVideo.duration > 0 ? previewVideo.duration : 10;
                state.duration = Number(rawDur.toFixed(1));
                updateDimBadge();

                startRange.max = String(Math.max(0.5, state.duration - 0.3));
                endRange.max = String(state.duration);
                startRange.value = '0';
                endRange.value = String(state.mode === 'sound_sticker' ? Math.min(MAX_STICKER_SEC, state.duration) : state.duration);

                // Sedikit bias ke atas untuk video menegak supaya wajah berada cantik di tengah petak
                previewVideo.hidden = false;
                if (state.natH > state.natW * 1.15) {
                    const stagePx = cropViewport.clientWidth || 320;
                    const baseScale = Math.max(stagePx / state.natW, stagePx / state.natH);
                    const maxPanY = Math.max(0, (state.natH * baseScale - stagePx) / 2);
                    state.panY = Math.round(maxPanY * 0.32);
                }
                updateStageTransform();
                syncTrimUi();
                previewVideo.play().catch(() => {
                    playPauseBtn.textContent = 'Mainkan Video';
                });
            };

            previewVideo.onerror = () => {
                fileDimBadge.textContent = 'Codec khas (akan diproses oleh FFmpeg pelayan)';
                trimControlsGroup.hidden = true;
                setFitMode('fit');
            };
            previewVideo.src = url;
        }

        updateActionState();
    }

    // File Input, Drag & Drop, and Paste Listeners
    fileInput.addEventListener('change', () => {
        if (fileInput.files && fileInput.files[0]) {
            handleSelectedFile(fileInput.files[0]);
        }
    });

    dropZone.addEventListener('click', () => fileInput.click());
    dropZone.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            fileInput.click();
        }
    });

    for (const evtName of ['dragenter', 'dragover']) {
        window.addEventListener(evtName, (e) => {
            e.preventDefault();
            dropZone.classList.add('is-dragover');
        });
    }
    window.addEventListener('dragleave', () => dropZone.classList.remove('is-dragover'));
    window.addEventListener('drop', (e) => {
        e.preventDefault();
        dropZone.classList.remove('is-dragover');
        const dtFiles = e.dataTransfer?.files;
        if (dtFiles && dtFiles[0]) {
            handleSelectedFile(dtFiles[0]);
        }
    });

    window.addEventListener('paste', (e) => {
        const items = e.clipboardData?.items;
        if (!items) return;
        for (const item of items) {
            if (item.kind === 'file') {
                const pasted = item.getAsFile();
                if (pasted) {
                    handleSelectedFile(pasted);
                    break;
                }
            }
        }
    });

    // Submit & Process Media
    processBtn.addEventListener('click', async () => {
        if (!state.file || state.busy) return;
        hideErrorPanel();
        resultPanel.hidden = true;

        state.busy = true;
        updateActionState();
        loadingBox.hidden = false;
        loadingTitle.textContent = state.mode === 'sound_sticker'
            ? 'Menukar video ke Sound Sticker 512x512 & menghantar ke WhatsApp...'
            : state.mode === 'status_hd'
                ? 'Menyediakan Video Status HD & memuat naik terus ke WhatsApp anda...'
                : 'Memproses media anda...';

        const startedAt = Date.now();
        const timerId = setInterval(() => {
            const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
            loadingTimer.textContent = `Masa berlalu: ${elapsed} saat`;
        }, 200);

        try {
            const crop = computeCropCoordinates();
            const fd = new FormData();
            fd.set('file', state.file, state.file.name);
            fd.set('mode', state.mode);
            fd.set('fitMode', crop.fitMode);
            if (stickerAuthorInput) {
                fd.set('stickerAuthor', stickerAuthorInput.value.trim());
            }
            if (state.mode === 'status_hd') {
                fd.set('targetRatio', state.statusRatio);
                if (crop.isCropped && crop.cropW > 0 && crop.cropH > 0) {
                    fd.set('cropX', String(crop.cropX));
                    fd.set('cropY', String(crop.cropY));
                    fd.set('cropW', String(crop.cropW));
                    fd.set('cropH', String(crop.cropH));
                }
            } else if (crop.fitMode === 'crop' && crop.cropSize > 0) {
                fd.set('cropX', String(crop.cropX));
                fd.set('cropY', String(crop.cropY));
                fd.set('cropSize', String(crop.cropSize));
            }
            if (state.mediaKind === 'video' && state.duration > 0) {
                fd.set('startSec', String(state.startSec));
                fd.set('endSec', String(state.endSec));
            }
            if (state.mode === 'mp3' && mp3SendWaCheck.checked) {
                fd.set('sendToWa', 'true');
            }

            const res = await fetch('/api/process', {
                method: 'POST',
                headers: apiHeaders(),
                body: fd
            });

            let body = null;
            const rawText = await res.text();
            try {
                body = JSON.parse(rawText);
            } catch {
                body = {
                    ok: false,
                    code: `ERR-HTTP-${res.status}`,
                    message: 'Pelayan memulangkan respons bukan JSON.',
                    details: rawText.slice(0, 800),
                    timestamp: new Date().toISOString()
                };
            }

            if (!res.ok || !body.ok) {
                if (body.code === 'ERR-WA-DISCONNECTED') {
                    toggleWaDrawer(true);
                }
                showErrorPanel(body);
                return;
            }

            // Render Success Result
            resultMediaPreview.innerHTML = '';
            const sizeKb = body.stats?.sizeBytes ? (body.stats.sizeBytes / 1024).toFixed(0) : '?';

            const authorUsed = body.stats?.author || 'Alif Ekal';
            if (body.mode === 'sound_sticker') {
                const audioNote = body.stats?.hasAudio ? 'dengan butang bunyi' : 'tanpa bunyi (video asal bisu)';
                resultSummary.textContent = `Sound Sticker (${sizeKb} KB, ${body.stats?.frames || '?'} frame, ${audioNote}, Nama: ${authorUsed}) telah dihantar terus ke ruang Message Yourself WhatsApp anda!`;
                if (body.previewDataUrl) {
                    const img = document.createElement('img');
                    img.src = body.previewDataUrl;
                    img.alt = 'Pratonton Sound Sticker WebP';
                    resultMediaPreview.appendChild(img);
                }
                downloadResultLink.hidden = true;
            } else if (body.mode === 'image_sticker') {
                resultSummary.textContent = `Sticker Gambar (${sizeKb} KB, Nama: ${authorUsed}) telah dihantar terus ke ruang Message Yourself WhatsApp anda!`;
                if (body.previewDataUrl) {
                    const img = document.createElement('img');
                    img.src = body.previewDataUrl;
                    img.alt = 'Pratonton Sticker Gambar';
                    resultMediaPreview.appendChild(img);
                }
                downloadResultLink.hidden = true;
            } else if (body.mode === 'status_hd') {
                const sizeMb = body.stats?.sizeBytes ? (body.stats.sizeBytes / (1024 * 1024)).toFixed(2) : '?';
                const qualityNote = body.stats?.streamCopied ? 'salinan asal 100% tanpa mampatan' : 'HD H.264 1080p';
                resultSummary.textContent = `Video Status HD (${body.stats?.width || '?'}x${body.stats?.height || '?'}, ${sizeMb} MB, ${qualityNote}) telah dihantar ke ruang Message Yourself anda! Buka WhatsApp dan tekan Forward -> My Status.`;
                downloadResultLink.hidden = true;
            } else if (body.mode === 'mp3') {
                const extraWa = body.sentToWa ? ' dan dihantar ke WhatsApp anda' : '';
                resultSummary.textContent = `Audio MP3 (${sizeKb} KB, ${body.stats?.durationSec || '?'}s) siap sedia${extraWa}.`;
                if (body.downloadDataUrl) {
                    const aud = document.createElement('audio');
                    aud.controls = true;
                    aud.src = body.downloadDataUrl;
                    resultMediaPreview.appendChild(aud);
                    downloadResultLink.href = body.downloadDataUrl;
                    downloadResultLink.download = body.downloadFileName || 'Audio.mp3';
                    downloadResultLink.textContent = 'Muat Turun Fail MP3';
                    downloadResultLink.hidden = false;
                }
            } else if (body.mode === 'hd_image') {
                resultSummary.textContent = `Gambar HD 1024x1024 (${sizeKb} KB) siap sedia untuk dimuat turun.`;
                if (body.previewDataUrl) {
                    const img = document.createElement('img');
                    img.src = body.previewDataUrl;
                    img.alt = 'Hasil Gambar HD';
                    resultMediaPreview.appendChild(img);
                    downloadResultLink.href = body.downloadDataUrl;
                    downloadResultLink.download = body.downloadFileName || 'Gambar_HD.jpg';
                    downloadResultLink.textContent = 'Muat Turun Gambar HD (.jpg)';
                    downloadResultLink.hidden = false;
                }
            }

            resultPanel.hidden = false;
            resultPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } catch (netErr) {
            showErrorPanel({
                code: 'ERR-NETWORK-FETCH',
                message: 'Sambungan ke pelayan Web Studio terputus semasa memuat naik fail.',
                details: netErr?.stack || netErr?.message || String(netErr),
                timestamp: new Date().toISOString()
            });
        } finally {
            clearInterval(timerId);
            loadingBox.hidden = true;
            state.busy = false;
            updateActionState();
        }
    });
})();
