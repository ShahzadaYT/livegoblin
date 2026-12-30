const chatFeed = document.getElementById('chatFeed');
    const miniList = document.getElementById('miniList');
    let aiPaused = false, aiAutoBanter = false, micRunning = false, obsConnected = false, obsStreaming = false, obsHasOverlaySource = false, previewOn = true;
    let canvasW = 1920, canvasH = 1080, outputKbps = 6000, destinations = [], goingLive = false, lastObsError = null;
    let cancelling = false, engineStarting = false, obsStartedAt = 0, standalone = { active: false }, multiError = null;
    let confirmGoLive = true, dualOutput = false, gameMode = false, studioMode = false, engineMode = 'obs', phoneParts = [], obsScenes = [];
    let lastWizardData = null;
    const msgStore = new Map();

    function showToast(msg, type = 'ok') {
      const wrap = document.getElementById('toastWrap');
      if (!wrap || !msg) return;
      if ([...wrap.children].some((x) => x.textContent === msg)) return; // same message is already on screen
      const t = document.createElement('div');
      t.className = `toast ${type}`;
      t.textContent = msg;
      wrap.appendChild(t);
      setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 250); }, type === 'ok' ? 3600 : 7000);
    }

    function formatDuration(sec) {
      const s = Math.max(0, Number(sec || 0));
      const h = String(Math.floor(s / 3600)).padStart(2, '0');
      const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
      const r = String(s % 60).padStart(2, '0');
      return `${h}:${m}:${r}`;
    }

    let focusBefore = null;
    function openModal(id) {
      focusBefore = document.activeElement;
      const m = document.getElementById(id);
      m.classList.add('open');
      document.querySelector('.app').inert = true; // Tab stays inside the dialog
      m.querySelector('.modal-head button')?.focus();
    }
    function closeModal(id) {
      const m = document.getElementById(id);
      if (!m.classList.contains('open')) return;
      m.classList.remove('open');
      document.querySelector('.app').inert = Boolean(document.querySelector('.modal-bg.open'));
      focusBefore?.focus?.();
    }

    // Runs `fn` only when the data for that part of the screen changed, so lists do not flicker or lose clicks.
    const drawn = {};
    function ifChanged(part, data, fn) {
      const sig = JSON.stringify(data);
      if (drawn[part] === sig) return;
      drawn[part] = sig;
      fn();
    }

    document.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('div.item-row[tabindex]')) { e.preventDefault(); e.target.click(); }
      else if (e.key === 'Enter' && e.target.id === 'newSceneNameInput') { e.preventDefault(); confirmScene(); }
      else if (e.key === 'Escape') {
        closeSettings(); closeWizard(); closeSourcePicker(); closeScenePrompt(); closeModal('sourceEditModal');
      } else if (e.ctrlKey && ['1', '2', '3', '4'].includes(e.key)) {
        const tabs = ['studio', 'widgets', 'multi', 'ai'];
        const btns = document.querySelectorAll('.tab-btn');
        const idx = Number(e.key) - 1;
        if (btns[idx]) { e.preventDefault(); switchView(tabs[idx], btns[idx]); }
      }
    });

    function switchView(name, btn) {
      document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.getElementById(`view-${name}`).classList.add('active');
      btn.classList.add('active');
      if (name === 'studio') {
        pollPreview();
        setTimeout(scaleStageOverlays, 30);
      }
    }

    function openSettings() {
      openModal('settingsModal');
      loadHealthAndDisplay();
      loadMicDevices();
      loadSetupStatus();
      if (obsConnected) loadObsSettings();
    }
    function closeSettings() { closeModal('settingsModal'); }
    function switchSetPane(name, btn) {
      document.querySelectorAll('.set-pane').forEach((p) => p.classList.remove('active'));
      document.querySelectorAll('.modal-nav button').forEach((b) => b.classList.remove('active'));
      document.getElementById(`pane-${name}`).classList.add('active');
      btn.classList.add('active');
    }

    let stageOverlayOn = true;
    function scaleStageOverlays() {
      const f1 = document.getElementById('previewFrame1');
      const ov16 = document.getElementById('stageOv16');
      if (f1 && ov16 && f1.clientWidth > 0) {
        ov16.style.transform = `scale(${f1.clientWidth / 1920})`;
      }
    }
    window.addEventListener('resize', scaleStageOverlays);
    setTimeout(scaleStageOverlays, 50);

    function syncStageOverlayVisibility() {
      const obsNative = obsConnected && obsHasOverlaySource && previewOn;
      const showLocal = stageOverlayOn && !obsNative;
      document.getElementById('stageOv16').style.display = showLocal ? 'block' : 'none';
      document.getElementById('overlayToggleBtn').textContent = obsNative ? 'Overlay: on stream' : !stageOverlayOn ? 'Overlay: OFF' : obsConnected ? 'Overlay: only here' : 'Overlay: ON';
      document.getElementById('overlayToggleBtn').title = !obsNative && obsConnected ? 'Viewers do not see the overlay in this scene. Add it with Sources > Overlay.' : '';
      const hasImg1 = document.getElementById('previewImg1').style.display === 'block';
      document.getElementById('previewPlaceholder').style.display = (!showLocal && !hasImg1) ? 'block' : 'none';
      document.querySelector('.cam-pip-guide').style.display = hasImg1 ? 'none' : ''; // only a hint for an empty stage
      scaleStageOverlays();
    }

    function togglePreview() {
      previewOn = !previewOn;
      document.getElementById('previewToggleBtn').textContent = previewOn ? 'Preview: ON' : 'Preview: OFF';
      if (!previewOn) hidePreview();
      syncStageOverlayVisibility();
    }

    function toggleStageOverlay() {
      stageOverlayOn = !stageOverlayOn;
      syncStageOverlayVisibility();
    }
    function popOutOverlay() {
      window.open('/overlay?layout=16x9', 'LiveGoblinHUD', 'width=480,height=640');
    }
    function toggleSimForm() {
      const f = document.getElementById('simForm');
      f.style.display = f.style.display === 'none' ? 'flex' : 'none';
    }

    function applyDualUi() {
      document.getElementById('dualSwitch').classList.toggle('on', dualOutput);
      document.getElementById('gameSwitch').classList.toggle('on', gameMode);
      document.getElementById('engStandaloneBtn').classList.toggle('active', engineMode === 'standalone');
      document.getElementById('engObsBtn').classList.toggle('active', engineMode === 'obs');
      const engSel = document.getElementById('multiEngineMode');
      if (engSel) engSel.value = engineMode;
      document.getElementById('directRow').style.display = engineMode === 'standalone' ? '' : 'none';
      document.getElementById('previewFrame2').style.display = dualOutput ? 'grid' : 'none';
      document.getElementById('dualControls').style.display = dualOutput ? 'flex' : 'none';
      setTimeout(scaleStageOverlays, 30);
      const pill = document.getElementById('stageEnginePill');
      const phTitle = document.getElementById('phTitle');
      const phBody = document.getElementById('phBody');
      const ready = engineMode === 'standalone' || obsConnected;
      const label = engineMode === 'standalone' ? 'Direct GPU: Ready' : obsConnected ? 'Engine: Ready' : engineStarting ? 'Engine: Starting...' : 'Engine: Stopped';
      pill.textContent = label;
      document.getElementById('obsDot').className = 'dot' + (ready ? ' ok' : '');
      document.getElementById('obsStatusText').textContent = label;
      if (engineMode === 'standalone') {
        phTitle.textContent = 'Direct GPU streaming';
        phBody.textContent = 'Streams your main monitor as it is, without scenes, camera or overlays. Add a platform in Multistream, then press Go Live.';
      } else {
        phTitle.textContent = obsConnected ? 'Preview is off or loading' : engineStarting ? 'Starting the built-in engine...' : 'The built-in engine is not running';
        phBody.textContent = obsConnected ? '' : lastObsError || (engineStarting ? 'This takes a few seconds.' : 'Press Start Built-In Engine under Scenes.');
      }
    }

    async function setEngineMode(mode) {
      renderPrefs(await post('/api/hub/preferences', { engineMode: mode }));
    }

    function openWizard() {
      openModal('wizardModal');
      runWizardScan();
    }
    function closeWizard() {
      if (document.getElementById('wizardModal').classList.contains('open')) post('/api/hub/preferences', { wizardCompleted: true }); // offered once; it stays in Settings
      closeModal('wizardModal');
    }
    async function runWizardScan() {
      document.getElementById('wizLoading').style.display = 'block';
      document.getElementById('wizResults').style.display = 'none';
      const data = await get('/api/wizard/auto-optimize');
      if (data.error) return closeWizard();
      lastWizardData = data;
      const hw = data.hardware, rec = data.recommendation;
      document.getElementById('wizHw').textContent = `${hw.cpuModel} (${hw.cpuCores} threads) · ${hw.ramGb} GB RAM · ${hw.display} · NVIDIA encoder: ${hw.nvenc ? 'Yes' : 'No'} · OBS engine: ${hw.obsAvailable ? 'Ready' : 'Not installed'}`;
      document.getElementById('wizNet').textContent = data.network.tested ? `${data.network.uploadMbps} Mbps measured` : 'Offline / blocked (using safe 12 Mbps baseline)';
      document.getElementById('wizRec').textContent = `${rec.resolution} @ ${rec.fps} FPS · ${rec.bitrateKbps} kbps (${rec.encoder}) · Up to ${rec.maxPlatforms} platforms · Engine: ${rec.engineMode === 'obs' ? 'Studio' : 'Direct GPU'}`;
      document.getElementById('wizLoading').style.display = 'none';
      document.getElementById('wizResults').style.display = 'flex';
    }
    async function applyWizard() {
      if (!lastWizardData) return;
      const rec = lastWizardData.recommendation;
      const res = await post('/api/wizard/apply', rec);
      if (res.error) return;
      setOutputKbps(rec.bitrateKbps);
      if (res.preferences) renderPrefs(res.preferences);
      if (document.getElementById('stRes')) document.getElementById('stRes').value = rec.resolution;
      if (document.getElementById('stFps')) document.getElementById('stFps').value = String(rec.fps);
      closeWizard();
      showToast(`Applied ${rec.resolution} at ${rec.fps} FPS, ${rec.bitrateKbps} kbps`);
      if (obsConnected && obsScenes.length < 2 && !currentSources.length) createStarterScenes();
    }

    async function toggleGameMode() {
      const res = await post('/api/hub/preferences', { gameMode: !gameMode });
      renderPrefs(res);
    }

    async function toggleDualOutput() {
      const res = await post('/api/hub/preferences', { dualOutput: !dualOutput });
      renderPrefs(res);
    }

    async function toggleStudioMode() {
      if (!obsConnected) return showToast('Connect OBS first.', 'warn');
      renderObs(await post('/api/obs/studio-mode', { enabled: !studioMode }));
    }

    async function savePhoneLayout() {
      renderPrefs(await post('/api/hub/preferences', { phoneLayout: document.getElementById('phoneLayoutSelect').value }));
    }
    // Draws the same cut-outs the server gives to FFmpeg, so this is the picture phone viewers get.
    function drawPhone() {
      const img = document.getElementById('previewImg1'), c = document.getElementById('phonePreview'), ctx = c.getContext('2d');
      if (!dualOutput) return;
      ctx.clearRect(0, 0, c.width, c.height);
      if (img.style.display !== 'block' || !img.naturalWidth) return;
      for (const p of phoneParts) {
        ctx.filter = p.blur ? 'blur(14px)' : 'none';
        ctx.drawImage(img, p.sx * img.naturalWidth, p.sy * img.naturalHeight, p.sw * img.naturalWidth, p.sh * img.naturalHeight, p.dx * c.width, p.dy * c.height, p.dw * c.width, p.dh * c.height);
      }
    }
    document.getElementById('previewImg1').addEventListener('load', drawPhone);

    function hidePreview() {
      document.getElementById('previewImg1').style.display = 'none';
      drawPhone();
    }
    async function loadPreview(img, url) {
      const { imageData } = await (await fetch(url, { signal: AbortSignal.timeout(3000) })).json();
      if (!imageData || !previewOn || !obsConnected) return false;
      img.src = imageData;
      if (img.style.display !== 'block') { img.style.display = 'block'; syncStageOverlayVisibility(); }
      return true;
    }
    let previewBusy = false;
    async function pollPreview() {
      const studioActive = document.getElementById('view-studio').classList.contains('active');
      if (previewBusy || !obsConnected || !previewOn || document.hidden || !studioActive) return;
      previewBusy = true;
      try {
        await loadPreview(document.getElementById('previewImg1'), '/api/obs/preview');
      } catch {} finally { previewBusy = false; }
    }
    // Slower while live or gaming, so the preview never takes power from the stream.
    (async function previewLoop() {
      await pollPreview();
      setTimeout(previewLoop, gameMode ? 3500 : obsStreaming ? 1000 : 350);
    })();

    function escapeHtml(s) {
      return String(s).replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
    }

    let audioCtx = null;
    function playChime() {
      if (!document.getElementById('chimeToggle').checked) return;
      try {
        const ctx = (audioCtx ??= new AudioContext());
        const osc = ctx.createOscillator(), gain = ctx.createGain();
        osc.type = 'sine'; osc.frequency.setValueAtTime(660, ctx.currentTime);
        gain.gain.setValueAtTime(0.05, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
        osc.connect(gain); gain.connect(ctx.destination);
        osc.start(); osc.stop(ctx.currentTime + 0.18);
      } catch {}
    }

    function speakAi(m) {
      if (!document.getElementById('ttsToggle')?.checked || !('speechSynthesis' in window)) return;
      try {
        const u = new SpeechSynthesisUtterance(m.text);
        const voices = window.speechSynthesis.getVoices();
        if (voices.length > 1) u.voice = m.persona?.id === 'rift' ? voices[1] : voices[0];
        u.rate = 1.05;
        window.speechSynthesis.speak(u);
      } catch {}
    }

    function appendMessage(m, isNew = true) {
      msgStore.set(m.id, m);
      while (msgStore.size > 100) msgStore.delete(msgStore.keys().next().value);
      const div = document.createElement('div');
      div.className = 'msg' + (m.isAI ? ' ai' : '');
      if (m.persona?.color) div.style.borderLeftColor = m.persona.color;
      const bClass = m.isAI ? 'b-ai' : `b-${m.platform}`;
      const label = m.isAI ? 'AI' : m.platform;
      div.innerHTML = `
        <div class="msg-top">
          <span><span class="badge ${bClass}">${escapeHtml(label)}</span><strong>${escapeHtml(m.user)}</strong></span>
          <button class="mini-btn" onclick="pinMsg('${escapeHtml(m.id)}')">Pin</button>
        </div>
        <div>${escapeHtml(m.text)}</div>
      `;
      const atEnd = chatFeed.scrollHeight - chatFeed.scrollTop - chatFeed.clientHeight < 60; // reading older messages? then do not jump
      chatFeed.appendChild(div);
      while (chatFeed.children.length > 100) chatFeed.removeChild(chatFeed.firstChild);
      if (atEnd) requestAnimationFrame(() => { chatFeed.scrollTop = chatFeed.scrollHeight; });

      if (m.isAI && isNew) { playChime(); speakAi(m); }
    }

    let alertCount = 0;
    function appendAlert(a) {
      if (!a) return;
      if (miniList.firstElementChild?.textContent.startsWith('Waiting for')) miniList.innerHTML = '';
      const mini = document.createElement('div');
      mini.className = 'mini-item';
      const tag = String(a.type || 'alert').toUpperCase();
      const bClass = a.type === 'featured' ? 'b-ai' : `b-${a.platform || 'twitch'}`;
      mini.innerHTML = `<span class="badge ${escapeHtml(bClass)}">${escapeHtml(tag)}</span><strong>${escapeHtml(a.user || 'Viewer')}</strong> ${escapeHtml(a.detail || '')}`;
      miniList.prepend(mini);
      while (miniList.children.length > 20) miniList.removeChild(miniList.lastChild);
      alertCount += 1;
      document.getElementById('miniCount').textContent = `${alertCount} alerts`;
    }

    // One place decides what the ON AIR sign, the timer and the main button show.
    function renderLive() {
      const live = obsStreaming || standalone.active;
      const btn = document.getElementById('btnStream');
      btn.textContent = cancelling ? 'Cancelling...' : goingLive ? 'Cancel' : live ? 'End Stream' : 'Go Live';
      btn.disabled = cancelling;
      btn.className = (live ? 'btn-red' : 'btn-teal') + ' go-live';
      document.getElementById('onAirPill').classList.toggle('live', live);
      document.getElementById('onAirLabel').textContent = live ? 'ON AIR' : goingLive ? 'CONNECTING' : 'STANDBY';
      const start = obsStreaming ? obsStartedAt : standalone.startedAt;
      document.getElementById('streamTimer').textContent = formatDuration(live && start ? Math.floor((Date.now() - start) / 1000) : 0);
      const pill = document.getElementById('multiStatusPill');
      const err = standalone.lastError || multiError;
      pill.textContent = standalone.active ? `LIVE direct GPU (${standalone.resolution} at ${standalone.fps}, ${standalone.targetsCount} platforms)` : obsStreaming ? 'LIVE' : err ? `Stopped: ${err}` : 'Idle';
      pill.style.color = !live && err ? '#f87171' : 'var(--teal)';
    }
    setInterval(renderLive, 1000);

    function fillSelect(sel, values, current, label = (v) => v) {
      sel.innerHTML = '';
      values.forEach((v) => {
        const opt = document.createElement('option');
        opt.value = v; opt.textContent = label(v); opt.selected = v === current;
        sel.appendChild(opt);
      });
    }

    function renderObs(obs) {
      if (!obs || !Array.isArray(obs.scenes)) return;
      obsConnected = Boolean(obs.connected);
      engineStarting = obs.engineStatus === 'starting';
      lastObsError = obs.lastError;
      obsStreaming = Boolean(obs.streaming);
      obsStartedAt = obs.streamStartedAt || 0;
      document.getElementById('previewFrame1').style.aspectRatio = `${obs.canvasWidth || 1920} / ${obs.canvasHeight || 1080}`;
      canvasW = obs.canvasWidth || 1920;
      canvasH = obs.canvasHeight || 1080;
      obsHasOverlaySource = (obs.sources || []).some((s) => s.enabled && /overlay/i.test(s.sourceName || ''));
      studioMode = Boolean(obs.studioMode);
      if (!obsConnected) hidePreview();
      syncStageOverlayVisibility();
      document.getElementById('studioSwitch').classList.toggle('on', studioMode);
      document.getElementById('studioTransBtn').style.display = studioMode ? 'inline-block' : 'none';
      if (obs.phone) phoneParts = obs.phone;
      obsScenes = obs.scenes;
      applyDualUi();
      document.getElementById('btnVcam').textContent = obs.virtualCam ? 'Stop Virtual Cam' : 'Virtual Cam';
      renderObsStats(obs);

      ifChanged('transitions', [obs.transitions, obs.currentTransition], () => fillSelect(document.getElementById('transitionSelect'), obs.transitions || [], obs.currentTransition));

      const scenesBox = document.getElementById('scenesBox');
      ifChanged('scenes', [obs.connected, obs.engineStatus, obs.scenes, obs.currentScene, obs.nextScene, obs.lastError], () => {
        scenesBox.innerHTML = '';
        if (obs.scenes.length) {
          obs.scenes.forEach((s) => {
            const row = document.createElement('div');
            row.className = 'item-row' + (s === obs.currentScene ? ' active' : '');
            row.tabIndex = 0; row.setAttribute('role', 'button');
            row.innerHTML = `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(s)}">${s === obs.nextScene && s !== obs.currentScene ? '<span class="badge b-ai">Next</span>' : ''}${escapeHtml(s)}</span>
              <div class="row" style="gap:4px;flex-shrink:0;flex-wrap:nowrap">
                <button class="mini-btn" title="Rename" aria-label="Rename ${escapeHtml(s)}">${ICONS.edit}</button>
                <button class="mini-btn" title="Delete" aria-label="Delete ${escapeHtml(s)}">${ICONS.trash}</button>
              </div>`;
            row.onclick = () => post('/api/obs/scene', { sceneName: s });
            const [ren, del] = row.querySelectorAll('button');
            ren.onclick = (e) => { e.stopPropagation(); promptScene(s); };
            del.onclick = async (e) => { e.stopPropagation(); if (confirm(`Delete the scene "${s}"?`)) post('/api/obs/scene/remove', { sceneName: s }); };
            scenesBox.appendChild(row);
          });
          return;
        }
        const needsAuth = /auth/i.test(obs.lastError || '');
        scenesBox.innerHTML = `
          <div style="display:flex;flex-direction:column;gap:6px">
            <span style="color:var(--muted);font-size:11px">${engineStarting ? 'Starting the built-in engine...' : 'The built-in engine is not running.'}</span>
            ${obs.lastError && !engineStarting ? `<span style="color:#f87171;font-size:11px">${escapeHtml(String(obs.lastError).slice(0, 160))}</span>` : ''}
            ${needsAuth ? `<div class="row" style="gap:6px"><input id="inlineObsPass" type="password" placeholder="OBS WebSocket Password" style="flex:1;padding:4px 6px;font-size:11px" /><button class="btn-teal" style="padding:4px 8px;font-size:11px" onclick="connectObsInline()">Connect</button></div>` : ''}
            ${engineStarting ? '' : '<div class="row" style="gap:6px"><button class="btn-teal" style="padding:4px 8px;font-size:11px" onclick="launchObs()">Start Built-In Engine</button></div>'}
          </div>
        `;
      });

      renderSources(obs);

      const btnRep = document.getElementById('btnReplay');
      btnRep.textContent = obs.replayActive ? 'Replay: ON' : 'Replay';
      btnRep.className = obs.replayActive ? 'btn-teal' : '';
      renderMixer(obs.audioInputs || []);
    }

    const ICON = (body) => `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">${body}</svg>`;
    const ICONS = {
      edit: ICON('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
      trash: ICON('<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/>'),
      locked: ICON('<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>'),
      unlocked: ICON('<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>'),
      shown: ICON('<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>'),
      hidden: ICON('<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/>')
    };
    let currentSources = [], currentSceneName = null;
    function renderSources(obs) {
      currentSources = obs.sources || [];
      currentSceneName = obs.currentScene;
      const box = document.getElementById('sourcesBox');
      if (!currentSources.length) {
        clearSelectedSource();
        drawn.sources = null;
        if (obsConnected) box.innerHTML = '<span style="color:var(--muted)">This scene is empty. Press + Add.</span>';
        else renderDetectedSources();
        return;
      }
      if (selectedSource) {
        const updated = selectedSource.sceneName === currentSceneName && currentSources.find((x) => x.sceneItemId === selectedSource.sceneItemId);
        if (updated) selectSource(currentSceneName, updated); else clearSelectedSource();
      }
      ifChanged('sources', [currentSceneName, currentSources.map((x) => [x.sceneItemId, x.sourceName, x.enabled, x.locked])], () => {
        box.innerHTML = '';
        currentSources.forEach((src) => {
          const row = document.createElement('div');
          row.className = 'item-row' + (selectedSource?.sceneItemId === src.sceneItemId ? ' active' : '');
          row.dataset.id = src.sceneItemId;
          row.tabIndex = 0; row.setAttribute('role', 'button');
          row.innerHTML = `
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(src.sourceName)}</span>
            <div class="row" style="gap:4px;flex-shrink:0">
              <button class="mini-btn" title="${src.locked ? 'Unlock' : 'Lock'}" aria-label="${src.locked ? 'Unlock' : 'Lock'}">${src.locked ? ICONS.locked : ICONS.unlocked}</button>
              <button class="mini-btn" title="${src.enabled ? 'Hide' : 'Show'}" aria-label="${src.enabled ? 'Hide' : 'Show'}">${src.enabled ? ICONS.shown : ICONS.hidden}</button>
            </div>
          `;
          const at = { sceneName: currentSceneName, sceneItemId: src.sceneItemId };
          row.onclick = () => { const now = currentSources.find((x) => x.sceneItemId === src.sceneItemId); if (now) selectSource(currentSceneName, now); };
          const [lock, eye] = row.querySelectorAll('button');
          lock.onclick = (e) => { e.stopPropagation(); post('/api/obs/source-lock', { ...at, locked: !src.locked }); };
          eye.onclick = (e) => { e.stopPropagation(); post('/api/obs/source-toggle', { ...at, enabled: !src.enabled }); };
          box.appendChild(row);
        });
      });
    }

    const volTimers = {};
    function renderMixer(inputs) {
      const box = document.getElementById('mixerBox');
      if (!inputs.length) {
        drawn.mixer = null;
        if (obsConnected) box.innerHTML = '<span style="color:var(--muted)">No sound in this scene yet. Press + Add and pick your mic or Desktop Audio.</span>';
        else renderDetectedMixer();
        return;
      }
      ifChanged('mixer', inputs.map((a) => a.name), () => {
        box.innerHTML = '';
        inputs.forEach((a) => {
          const row = document.createElement('div');
          row.className = 'mixer-row';
          row.innerHTML = `
            <div class="mixer-top">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(a.name)} <span class="mix-db" style="color:var(--muted)"></span></span>
              <div class="row" style="gap:4px;flex-shrink:0">
                <button class="mini-btn" title="Remove background noise">Denoise</button>
                <button class="mini-btn" title="Stop loud peaks (Limiter)">Limiter</button>
                <button class="mini-btn mute-btn" title="Mute or unmute"></button>
              </div>
            </div>
            <input type="range" min="0" max="100" aria-label="Volume of ${escapeHtml(a.name)}" />
            <div class="vu-bar"><div class="vu-fill" data-vu="${escapeHtml(a.name)}" style="width:0%"></div></div>
          `;
          const [rn, lim, mute] = row.querySelectorAll('button');
          rn.onclick = () => applyAudioFilter(a.name, 'rnnoise');
          lim.onclick = () => applyAudioFilter(a.name, 'limiter');
          mute.onclick = () => post('/api/obs/audio/mute', { inputName: a.name });
          const slider = row.querySelector('input');
          slider.oninput = () => {
            clearTimeout(volTimers[a.name]);
            volTimers[a.name] = setTimeout(() => { delete volTimers[a.name]; post('/api/obs/audio/volume', { inputName: a.name, volumeMul: Number(slider.value) / 100 }); }, 120);
          };
          slider.onpointerdown = () => { slider.dataset.drag = '1'; };
          slider.onpointerup = slider.onpointercancel = () => { delete slider.dataset.drag; };
          box.appendChild(row);
        });
      });
      // Update the numbers in place, so a slider is never replaced while you drag it.
      inputs.forEach((a, i) => {
        const row = box.children[i];
        const pct = Math.round(a.volumeMul * 100);
        row.dataset.kind = a.kind || '';
        row.style.opacity = a.heard ? '' : '0.55';
        row.querySelector('.mix-db').textContent = a.heard ? `(${a.volumeDb} dB)` : '(not in this scene)';
        row.querySelector('.mute-btn').textContent = a.muted ? 'Muted' : `${pct}%`;
        const slider = row.querySelector('input');
        if (!slider.dataset.drag && !volTimers[a.name]) slider.value = pct;
      });
    }

    async function connectObsInline() {
      const pw = document.getElementById('inlineObsPass')?.value || '';
      renderObs(await post('/api/obs/connect', { password: pw }));
    }

    let detectedDevices = { monitors: [], videoDevices: [], audioDevices: [], windows: [] };
    function renderDetectedSources() {
      const box = document.getElementById('sourcesBox');
      if (!box || obsConnected) return;
      const items = [
        ...(detectedDevices.monitors || []).map((m, i) => ({ tag: 'SCREEN', label: `${m.width}x${m.height}${m.primary ? ' (Primary)' : ` #${i + 1}`}` })),
        ...(detectedDevices.videoDevices || []).map((v) => ({ tag: 'CAM', label: v })),
        ...(detectedDevices.windows || []).slice(0, 6).map((w) => ({ tag: 'APP', label: `${w.process}: ${w.title}` }))
      ];
      box.innerHTML = items.length ? '' : '<span style="color:var(--muted)">Click Detect to scan hardware</span>';
      items.forEach((it) => {
        const row = document.createElement('div');
        row.className = 'item-row';
        row.innerHTML = `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><span class="badge b-tiktok">${it.tag}</span>${escapeHtml(it.label)}</span>`;
        box.appendChild(row);
      });
    }
    function renderDetectedMixer() {
      const box = document.getElementById('mixerBox');
      if (!box || obsConnected) return;
      const devs = detectedDevices.audioDevices || [];
      box.innerHTML = devs.length ? '' : '<span style="color:var(--muted)">No audio inputs detected</span>';
      devs.forEach((name) => {
        const row = document.createElement('div');
        row.className = 'item-row';
        row.innerHTML = `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><span class="badge b-ai">MIC</span>${escapeHtml(name)}</span>`;
        box.appendChild(row);
      });
    }
    async function loadDetectedDevices(force = false) {
      try {
        const res = await fetch(`/api/devices/detect${force ? '?refresh=1' : ''}`);
        detectedDevices = await res.json();
        const st = document.getElementById('stAudio'), had = st.value;
        fillSelect(st, ['', ...(detectedDevices.audioDevices || [])], had, (v) => v || 'No sound');
        renderDetectedSources();
        renderDetectedMixer();
      } catch {}
    }
    loadDetectedDevices();

    function renderAi(ai) {
      if (!ai || ai.error) return;
      aiPaused = Boolean(ai.paused);
      aiAutoBanter = Boolean(ai.autoBanter);
      document.getElementById('pauseBtn').textContent = aiPaused ? 'Resume AI' : 'Pause AI';
      updateMicHeardBar();
      // Pausing the AI must not wipe what you are typing in the settings.
      const { paused, lastError, ...fields } = ai;
      ifChanged('ai', fields, () => {
      document.getElementById('aiProvider').value = ai.provider;
      document.getElementById('aiEndpoint').value = ai.endpoint || '';
      document.getElementById('aiModel').value = ai.model || '';
      document.getElementById('aiKey').value = ai.apiKeyMasked || '';
      document.getElementById('aiCooldown').value = ai.cooldownSec || 20;
      document.getElementById('aiAutoBanter').checked = aiAutoBanter;
      document.getElementById('aiQuietSec').value = ai.quietSec || 35;
      });
    }

    let lastMicState = { running: false, status: 'stopped', lastTranscript: '' };
    function updateMicHeardBar() {
      const bar = document.getElementById('micHeardBar');
      const micLabel = lastMicState.running ? `${lastMicState.status}${lastMicState.lastTranscript ? `: "${lastMicState.lastTranscript}"` : ''}` : 'Stopped';
      bar.textContent = `Mic: ${micLabel} · Auto-Banter: ${aiAutoBanter ? 'ON' : 'OFF'}`;
    }

    function renderMic(mic) {
      if (mic && !mic.error) lastMicState = mic;
      micRunning = Boolean(lastMicState.running);
      document.getElementById('micQuickBtn').textContent = micRunning ? 'Stop Mic' : 'Start Mic';
      document.getElementById('micTabBtn').textContent = micRunning ? 'Stop Mic Listener' : 'Start Mic Listener';
      document.getElementById('micStatusText').textContent = `Status: ${lastMicState.status}${lastMicState.lastError ? ` (${lastMicState.lastError})` : ''}`;
      document.getElementById('micLastHeard').textContent = `Last heard: ${lastMicState.lastTranscript || '—'}`;
      updateMicHeardBar();
    }

    const KEY_DASHBOARDS = {
      twitch: 'https://dashboard.twitch.tv/settings/stream',
      youtube: 'https://www.youtube.com/live_dashboard',
      kick: 'https://kick.com/dashboard/settings/stream',
      facebook: 'https://www.facebook.com/live/producer',
      tiktok: 'https://livecenter.tiktok.com/'
    };
    function openPlatformKeyPage() {
      const p = document.getElementById('destPlatform')?.value || 'twitch';
      const u = KEY_DASHBOARDS[p];
      if (u) window.open(u, '_blank', 'noopener');
    }
    async function testMultistreamConnections() {
      const box = document.getElementById('multiTestBox');
      if (box) { box.style.color = 'var(--muted)'; box.textContent = 'Testing RTMP reachability...'; }
      const res = await post('/api/multistream/test', {});
      if (res.error) {
        if (box) { box.style.color = '#f87171'; box.textContent = res.error; }
        return;
      }
      const summary = (res.results || []).map((r) => `${r.name}: ${r.reachable ? `OK (${r.latencyMs} ms)` : r.error}`).join(' · ');
      if (box) {
        box.style.color = res.allReachable ? 'var(--teal)' : '#f87171';
        box.textContent = `${summary} · FFmpeg: ${res.ffmpegAvailable ? 'OK' : 'Missing'}`;
      }
    }

    const RTMP_SERVERS = {
      twitch: 'rtmp://live.twitch.tv/app',
      youtube: 'rtmp://a.rtmp.youtube.com/live2',
      kick: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app',
      facebook: 'rtmps://live-api-s.facebook.com:443/rtmp/',
      tiktok: '', // TikTok gives every creator their own server address next to the key
      custom: ''
    };
    function fillDestServer() {
      const p = document.getElementById('destPlatform').value;
      document.getElementById('destServer').value = RTMP_SERVERS[p] || '';
      document.getElementById('destFormat').value = p === 'tiktok' ? 'phone' : 'wide';
      document.getElementById('destServer').placeholder = p === 'tiktok' ? 'Copy the server address from TikTok LIVE Center' : 'rtmp://...';
      const name = document.getElementById('destName');
      if (!name.value || Object.hasOwn(RTMP_SERVERS, name.value.toLowerCase())) name.value = p.toUpperCase();
    }
    function renderDestinations(list) {
      const box = document.getElementById('destList');
      if (!box || !Array.isArray(list)) return;
      destinations = list;
      box.innerHTML = (list || []).length ? '' : '<div style="color:var(--muted);font-size:12px">No destinations added yet.</div>';
      let enabledCount = 0;
      (list || []).forEach((d) => {
        if (d.enabled) enabledCount += 1;
        const row = document.createElement('div');
        row.className = 'item-row';
        row.innerHTML = `
          <span><span class="badge b-${escapeHtml(d.platform)}">${escapeHtml(d.platform)}</span><strong>${escapeHtml(d.name)}</strong> <span style="color:var(--muted);font-size:11px">${d.keyUnreadable ? 'Key cannot be read on this PC. Delete and add it again.' : escapeHtml(d.keyMasked)}</span></span>
          <div class="row" style="gap:4px">
            <span class="dest-status" data-id="${escapeHtml(d.id)}"></span>
            <button class="mini-btn" title="Change the picture format">${d.vertical ? 'Phone 9:16' : 'Wide 16:9'}</button>
            <button class="mini-btn" aria-pressed="${d.enabled}" title="${d.enabled ? 'Included when you go live. Click to leave it out.' : 'Left out. Click to include it.'}">${d.enabled ? 'ON' : 'OFF'}</button>
            <button class="mini-btn" style="color:#f87171" aria-label="Delete ${escapeHtml(d.name)}">Delete</button>
          </div>
        `;
        const btns = row.querySelectorAll('button');
        const later = (r) => { renderDestinations(r.destinations); if (liveIds.length) showToast('This changes your next stream, not the one that is live now.', 'warn'); };
        btns[0].onclick = async () => later(await post('/api/multistream/destinations/toggle', { id: d.id, vertical: !d.vertical }));
        btns[1].onclick = async () => later(await post('/api/multistream/destinations/toggle', { id: d.id }));
        btns[2].onclick = async () => confirm(`Delete ${d.name} and its stream key?`) && later(await post('/api/multistream/destinations/delete', { id: d.id }));
        box.appendChild(row);
      });
      const kbps = destinations.filter((d) => d.enabled).reduce((sum, d) => sum + (d.vertical ? 4000 : outputKbps) + 160, 0);
      document.getElementById('bwEstimate').textContent = `${enabledCount} enabled (needs about ${(kbps / 1000).toFixed(1)} Mbps upload)`;
      renderDestStatus();
    }
    let liveIds = [], trouble = {};
    function renderDestStatus() {
      document.querySelectorAll('.dest-status').forEach((el) => {
        const on = liveIds.includes(el.dataset.id), bad = on && el.dataset.id in trouble;
        el.textContent = bad ? 'Reconnecting' : on ? 'Live' : '';
        el.className = `dest-status ${bad ? 't-warn' : 't-ok'}`;
      });
    }
    function setOutputKbps(kbps) { if (kbps) { outputKbps = kbps; renderDestinations(destinations); } }
    function renderMultistream(ms) {
      if (!ms || ms.error) return;
      multiError = ms.lastError;
      liveIds = ms.live || [];
      trouble = ms.trouble || {};
      renderDestStatus();
      renderLive();
    }
    function renderStandalone(st) {
      if (!st || st.error) return;
      standalone = st;
      renderLive();
    }
    async function addDestination() {
      const res = await post('/api/multistream/destinations', {
        platform: document.getElementById('destPlatform').value,
        name: document.getElementById('destName').value || document.getElementById('destPlatform').value.toUpperCase(),
        vertical: document.getElementById('destFormat').value === 'phone',
        server: document.getElementById('destServer').value,
        key: document.getElementById('destKey').value
      });
      if (res.error) return showToast(res.error, 'err');
      document.getElementById('destKey').value = '';
      renderDestinations(res.destinations);
    }
    async function installPortableObs() {
      const rt = await post('/api/runtime/install-obs');
      document.getElementById('runtimeStatusBox').textContent = `${rt.status}: ${rt.message}`;
    }
    async function stopLive() {
      if (cancelling) return;
      if (!goingLive && !obsStreaming && !standalone.active) return showToast('You are not live.', 'warn');
      if (!goingLive && confirmGoLive && !confirm('End the stream for all platforms?')) return;
      if (goingLive) { cancelling = true; renderLive(); showToast('Cancelling. This can take up to 30 seconds when the platform does not answer.', 'warn'); }
      if (standalone.active || (goingLive && engineMode === 'standalone')) renderStandalone(await post('/api/standalone/stop'));
      else renderMultistream(await post('/api/multistream/stop'));
      cancelling = false;
      renderLive();
    }

    function renderSsn(ssn) {
      if (!ssn) return;
      if (ssn.url) document.getElementById('ssnWsUrl').value = ssn.url;
      document.getElementById('ssnStatusText').textContent = ssn.connected ? `SSN: Connected (${ssn.url})` : `SSN: Disconnected${ssn.lastError ? ` — ${ssn.lastError}` : ''}`;
    }

    function renderChatBridge(cb, connecting = '') {
      if (!cb || cb.error) return;
      for (const [name, label, input, status, value] of [
        ['twitch', 'Twitch', 'twitchChannelInput', 'twitchBridgeStatus', cb.twitchChannel],
        ['kick', 'Kick', 'kickChannelInput', 'kickBridgeStatus', cb.kickChannel],
        ['youtube', 'YouTube', 'ytVideoInput', 'ytBridgeStatus', cb.youtubeVideoId]
      ]) {
        const inp = document.getElementById(input), el = document.getElementById(status);
        if (value && !inp.value) inp.value = value;
        const on = cb[`${name}Connected`], err = cb[`${name}Error`];
        el.textContent = `${label} Chat: ${on ? `Connected (${value})` : err ? `Not connected. ${err}` : connecting === name ? 'Connecting...' : 'Disconnected'}`;
        el.style.color = on ? 'var(--teal)' : err ? '#f87171' : 'var(--muted)';
      }
    }

    function renderViewers(v) {
      const el = document.getElementById('viewerPill');
      if (el && v) el.textContent = `${Number(v.total || 0)} Viewers`;
    }

    function renderAudioMeters(levels) {
      if (!levels) return;
      document.querySelectorAll('.vu-fill[data-vu]').forEach((bar) => {
        const val = levels[bar.dataset.vu];
        if (val !== undefined) bar.style.width = `${Math.max(0, Math.min(100, val))}%`;
      });
    }

    async function applyAudioFilter(inputName, preset) {
      const r = await post('/api/obs/audio/filter', { inputName, preset });
      if (r.error) showToast(r.error, 'err');
      else showToast(`Applied ${r.filter} to ${inputName}`);
    }

    async function toggleReplayBuffer() {
      const r = await post('/api/obs/replay/toggle');
      if (r.error) showToast(r.error, 'err');
      else showToast(r.replayActive ? 'Replay Buffer Started' : 'Replay Buffer Stopped');
    }

    async function saveReplayClip() {
      await post('/api/obs/replay/save'); // OBS reports the file name when the clip is really on disk
    }

    async function connectKickChat() {
      const r = await post('/api/chat/kick/connect', { channel: document.getElementById('kickChannelInput').value });
      renderChatBridge(r, 'kick');
    }
    async function disconnectKickChat() { renderChatBridge(await post('/api/chat/kick/disconnect')); }
    async function connectYtChat() {
      const r = await post('/api/chat/youtube/connect', { videoId: document.getElementById('ytVideoInput').value });
      renderChatBridge(r, 'youtube');
    }
    async function disconnectYtChat() { renderChatBridge(await post('/api/chat/youtube/disconnect')); }

    let selectedSource = null;
    let dragMode = null;
    // Where the OBS canvas sits inside the preview frame, also when the canvas is not 16:9.
    function canvasMap() {
      const f1 = document.getElementById('previewFrame1');
      const s = Math.min(f1.clientWidth / canvasW, f1.clientHeight / canvasH) || 0;
      return { s, x: (f1.clientWidth - canvasW * s) / 2, y: (f1.clientHeight - canvasH * s) / 2 };
    }
    function placeSelectBox() {
      const box = document.getElementById('canvasSelectBox');
      const t = selectedSource?.transform, m = canvasMap();
      if (!t || !m.s || dragMode) return;
      box.style.left = `${m.x + t.positionX * m.s}px`;
      box.style.top = `${m.y + t.positionY * m.s}px`;
      box.style.width = `${Math.max(24, t.width * m.s)}px`;
      box.style.height = `${Math.max(24, t.height * m.s)}px`;
      box.style.display = 'block';
      box.style.cursor = selectedSource.locked ? 'not-allowed' : 'move';
    }
    window.addEventListener('resize', placeSelectBox);
    function selectSource(sceneName, src) {
      selectedSource = { sceneName, ...src };
      document.getElementById('sourceInspectorBar').classList.add('open');
      document.getElementById('inspectorName').textContent = `Layer: ${src.sourceName}${src.locked ? ' (locked)' : ''}`;
      placeSelectBox();
      document.querySelectorAll('#sourcesBox .item-row').forEach((r) => r.classList.toggle('active', r.dataset.id === String(src.sceneItemId)));
    }
    function clearSelectedSource() {
      if (!selectedSource) return;
      selectedSource = null;
      document.querySelectorAll('#sourcesBox .item-row').forEach((r) => r.classList.remove('active'));
      document.getElementById('sourceInspectorBar')?.classList.remove('open');
      const box = document.getElementById('canvasSelectBox');
      if (box) box.style.display = 'none';
    }
    async function transformSelectedSource(opts) {
      if (!selectedSource) return;
      const r = await post('/api/obs/source/transform', { sceneName: selectedSource.sceneName, sceneItemId: selectedSource.sceneItemId, ...opts });
      if (r.error) showToast(r.error, 'err');
    }
    async function reorderSelectedSource(delta) {
      if (!selectedSource) return;
      const nextIdx = Math.max(0, Number(selectedSource.sceneItemIndex || 0) + delta);
      const r = await post('/api/obs/source/reorder', { sceneName: selectedSource.sceneName, sceneItemId: selectedSource.sceneItemId, sceneItemIndex: nextIdx });
      if (r.error) showToast(r.error, 'err');
    }
    async function removeSelectedSource() {
      const name = currentSources.find((x) => x.sceneItemId === selectedSource?.sceneItemId)?.sourceName;
      if (!selectedSource || !confirm(`Remove "${name}" from this scene?`)) return;
      const r = await post('/api/obs/source-remove', { sceneName: selectedSource.sceneName, sceneItemId: selectedSource.sceneItemId });
      clearSelectedSource();
      if (r.error) showToast(r.error, 'err');
    }

    (function initCanvasDrag() {
      const box = document.getElementById('canvasSelectBox');
      const handle = document.getElementById('canvasResizeHandle');
      let startX = 0, startY = 0, origL = 0, origT = 0, origW = 0, origH = 0;
      box.addEventListener('pointerdown', (e) => {
        if (!selectedSource) return;
        if (selectedSource.locked) return showToast('This layer is locked. Unlock it under Sources to move it.', 'warn');
        e.preventDefault(); // otherwise the browser drags selected text or the picture and cancels ours
        dragMode = e.target === handle ? 'resize' : 'move';
        startX = e.clientX; startY = e.clientY;
        origL = parseFloat(box.style.left || 0); origT = parseFloat(box.style.top || 0);
        origW = box.offsetWidth; origH = box.offsetHeight;
        box.setPointerCapture(e.pointerId);
      });
      box.addEventListener('pointermove', (e) => {
        if (!dragMode) return;
        const dx = e.clientX - startX, dy = e.clientY - startY;
        if (dragMode === 'move') { box.style.left = `${origL + dx}px`; box.style.top = `${origT + dy}px`; }
        else { // keeps the shape; hold Shift to stretch
          const w = Math.max(24, origW + dx);
          box.style.width = `${w}px`; box.style.height = `${e.shiftKey ? Math.max(24, origH + dy) : (w * origH) / origW}px`;
        }
      });
      box.addEventListener('pointercancel', () => { dragMode = null; placeSelectBox(); });
      box.addEventListener('pointerup', async () => {
        const mode = dragMode, m = canvasMap(), t = selectedSource?.transform;
        dragMode = null;
        const moved = Math.abs(parseFloat(box.style.left) - origL) + Math.abs(parseFloat(box.style.top) - origT) + Math.abs(box.offsetWidth - origW) + Math.abs(box.offsetHeight - origH) > 2;
        if (!mode || !t || !m.s || !moved) return;
        if (mode === 'move') await transformSelectedSource({ positionX: Math.round((parseFloat(box.style.left) - m.x) / m.s), positionY: Math.round((parseFloat(box.style.top) - m.y) / m.s) });
        else await transformSelectedSource({ scaleX: parseFloat(box.style.width) / m.s / (t.sourceWidth || canvasW), scaleY: parseFloat(box.style.height) / m.s / (t.sourceHeight || canvasH) });
      });
    })();

    const sparkHistory = [];
    function drawSparkline(ms) {
      const c = document.getElementById('healthSparkline');
      if (!c) return;
      sparkHistory.push(Math.max(0, Number(ms || 0)));
      if (sparkHistory.length > 36) sparkHistory.shift();
      const ctx = c.getContext('2d');
      ctx.clearRect(0, 0, c.width, c.height);
      const maxVal = Math.max(10, ...sparkHistory);
      ctx.strokeStyle = ms <= 5 ? '#2dd4bf' : ms <= 12 ? '#f59e0b' : '#ef4444';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      sparkHistory.forEach((v, i) => {
        const x = (i / Math.max(1, sparkHistory.length - 1)) * (c.width - 2) + 1;
        const y = c.height - 2 - (v / maxVal) * (c.height - 4);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'F9') { e.preventDefault(); saveReplayClip(); }
      else if (e.key === 'F10') {
        e.preventDefault();
        toggleMicMute();
      }
    });

    function toggleMicMute() {
      const btn = document.querySelector('#mixerBox .mixer-row[data-kind="wasapi_input_capture"] .mute-btn');
      if (btn) btn.click(); else showToast('There is no microphone in this scene.', 'warn');
    }

    function renderSetupState(st) {
      if (!st) return;
      const msg = document.getElementById('micInstallMsg');
      if (msg && st.message) msg.textContent = st.message;
      if (st.status === 'ready') loadSetupStatus();
    }

    async function loadSetupStatus() {
      try {
        const res = await fetch('/api/setup/status');
        const d = await res.json();
        const el = document.getElementById('micEngineStatus');
        const btn = document.getElementById('installMicBtn');
        if (el) {
          el.textContent = d.micDepsReady ? 'Ready (Installed)' : (d.installingMic ? 'Installing...' : 'Not Installed');
          el.style.color = d.micDepsReady ? 'var(--teal)' : 'var(--warn)';
        }
        if (btn) btn.disabled = Boolean(d.installingMic);
      } catch {}
    }

    async function installMicEngine() {
      const msg = document.getElementById('micInstallMsg');
      if (msg) msg.textContent = 'Starting pip install...';
      renderSetupState(await post('/api/setup/install-mic'));
    }

    function renderPrefs(p) {
      if (!p || p.error) return;
      confirmGoLive = p.confirmGoLive !== false;
      dualOutput = Boolean(p.dualOutput);
      gameMode = Boolean(p.gameMode);
      if (p.engineMode) engineMode = p.engineMode;
      document.getElementById('prefConfirmLive').checked = confirmGoLive;
      document.getElementById('prefAutoRecord').checked = Boolean(p.autoRecordOnLive);
      if (p.phoneLayout) document.getElementById('phoneLayoutSelect').value = p.phoneLayout;
      applyDualUi();
    }

    function renderObsStats(s) {
      if (!s) return;
      obsStreaming = Boolean(s.streaming);
      obsStartedAt = s.streamStartedAt || 0;
      document.getElementById('statFps').textContent = s.fps || 0;
      const fmEl = document.getElementById('statFrameMs');
      const fm = Number(s.frameTimeMs || 0);
      fmEl.textContent = `${fm} ms`;
      fmEl.className = 'mono ' + (fm <= 5 ? 't-ok' : fm <= 12 ? 't-warn' : 't-bad');
      drawSparkline(fm);
      document.getElementById('statCpu').textContent = `${s.cpuUsage || 0}%`;
      document.getElementById('statSkip').textContent = `${s.skippedFrames || 0}${obsStreaming ? ` · lost on network ${s.droppedPct || 0}%` : ''}${s.reconnecting ? ' · RECONNECTING' : ''}`;
      if (s.ramMb) document.getElementById('statRam').textContent = `${s.ramMb} MB`;
      renderLive();
      document.getElementById('btnRecord').textContent = s.recording ? 'Stop REC' : 'REC';
      document.getElementById('btnRecord').className = s.recording ? 'btn-red' : '';
    }

    // Every failed action shows its reason here, so nothing fails silently.
    async function request(url, opts) {
      let res;
      try { res = await (await fetch(url, opts)).json(); } catch { res = { error: 'LiveGoblin is not answering. It may be restarting.' }; }
      if (res?.error) showToast(res.error, 'err');
      return res || {};
    }
    function get(url) { return request(url); }
    const sending = new Map(); // a double click is one request, not two
    function post(url, body) {
      const data = JSON.stringify(body || {}), id = url + data;
      if (!sending.has(id)) sending.set(id, request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: data }).finally(() => sending.delete(id)));
      return sending.get(id);
    }

    async function launchObs() { renderObs((await post('/api/obs/launch')).obs); }
    async function connectObs() {
      const r = await post('/api/obs/connect', { url: document.getElementById('obsUrl').value.trim(), password: document.getElementById('obsPass').value });
      if (!r.error) showToast('Connected to OBS');
      renderObs(r);
    }
    function obsAction(action) { return post('/api/obs/action', { action }); }
    async function handleGoLive() {
      if (goingLive || obsStreaming || standalone.active) return stopLive();
      const targets = destinations.filter((d) => d.enabled && d.hasKey);
      const direct = engineMode === 'standalone';
      if (!direct && !obsConnected) return showToast('The built-in engine is not running yet. Press Start Built-In Engine under Scenes.', 'warn');
      const savedKey = !direct && !targets.length && (await get('/api/obs/settings')).stream?.hasKey;
      if (!targets.length && !savedKey) {
        switchView('multi', document.querySelectorAll('.tab-btn')[2]);
        return showToast('Add a platform and its stream key first.', 'warn');
      }
      if (confirmGoLive && !confirm(`Go live now on ${targets.map((d) => d.name).join(', ') || 'your saved OBS stream key'}?`)) return;
      goingLive = true;
      renderLive();
      const res = direct
        ? await post('/api/standalone/start', { resolution: document.getElementById('stRes').value, fps: Number(document.getElementById('stFps').value), audioDevice: document.getElementById('stAudio').value })
        : targets.length ? await post('/api/multistream/start') : await obsAction('toggleStream');
      goingLive = false;
      if (!res.error) showToast('You are live!');
      if (direct) renderStandalone(res);
      renderLive();
    }
    let sceneToRename = null;
    function promptScene(rename = null) {
      sceneToRename = rename;
      document.getElementById('sceneModalTitle').textContent = rename ? 'Rename Scene' : 'Create New Scene';
      document.getElementById('sceneModalOk').textContent = rename ? 'Rename' : 'Create Scene';
      openModal('scenePromptModal');
      const input = document.getElementById('newSceneNameInput');
      input.value = rename || '';
      input.focus();
      input.select();
    }
    function closeScenePrompt() { closeModal('scenePromptModal'); }
    async function confirmScene() {
      const name = document.getElementById('newSceneNameInput').value.trim();
      if (!name) return showToast('Enter a scene name.', 'warn');
      const old = sceneToRename;
      const res = await (old ? post('/api/obs/scene/rename', { sceneName: old, newName: name }) : post('/api/obs/scene/create', { sceneName: name }));
      if (res.error) return;
      closeScenePrompt();
      showToast(old ? `Renamed to "${name}"` : `Scene "${name}" created`);
    }
    function openSourcePicker() {
      if (!obsConnected) return showToast('The built-in engine is not running yet. Press Start Built-In Engine under Scenes.', 'warn');
      openModal('sourcePickerModal');
      renderSourcePickerList();
      loadDetectedDevices().then(renderSourcePickerList);
    }
    function closeSourcePicker() { closeModal('sourcePickerModal'); }
    async function refreshSourcePicker() { await loadDetectedDevices(true); renderSourcePickerList(); }
    async function addSource(body) {
      const r = await post('/api/obs/source/add', body);
      if (r.error) return;
      closeSourcePicker();
      showToast(`Added "${r.added}"`);
      if (['text', 'web'].includes(body.kind)) openSourceEdit(r.added);
    }
    async function addMediaFile(input) {
      const file = input.files[0];
      input.value = '';
      if (!file) return;
      showToast(`Copying ${file.name}...`);
      const r = await request(`/api/obs/source/file?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file });
      if (!r.error) { closeSourcePicker(); showToast(`Added "${r.added}"`); }
    }
    function renderSourcePickerList() {
      const list = document.getElementById('sourcePickerList');
      const at = list.scrollTop;
      list.innerHTML = '';
      const group = (title) => { const h = document.createElement('div'); h.className = 'pick-head'; h.textContent = title; list.appendChild(h); };
      const item = (tag, label, onclick) => {
        const btn = document.createElement('button');
        btn.className = 'item-row pick';
        btn.innerHTML = `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><span class="badge b-tiktok">${tag}</span>${escapeHtml(label)}</span><span style="color:var(--teal);font-size:11px;flex-shrink:0">+ Add</span>`;
        btn.onclick = onclick;
        list.appendChild(btn);
      };
      const d = detectedDevices;
      group('Picture');
      (d.monitors || []).forEach((m, i) => item('Screen', `Monitor ${i + 1} (${m.width}x${m.height})${m.primary ? ', main' : ''}`, () => addSource({ kind: 'display', sourceName: `Monitor ${i + 1}`, deviceHint: m.name })));
      item('Game', 'Any game that runs full screen', () => addSource({ kind: 'game', sourceName: 'Game' }));
      (d.videoDevices || []).forEach((v) => item('Camera', v, () => addSource({ kind: 'webcam', sourceName: v, deviceHint: v })));
      if (!(d.videoDevices || []).length) item('Camera', 'First camera Windows finds', () => addSource({ kind: 'webcam', sourceName: 'Camera' }));
      group('Sound');
      item('Sound', 'Everything you hear on this PC', () => addSource({ kind: 'desktop', sourceName: 'PC Sound' }));
      item('Mic', 'Your default microphone', () => addSource({ kind: 'mic', sourceName: 'Microphone' }));
      (d.audioDevices || []).forEach((a) => item('Mic', a, () => addSource({ kind: 'mic', sourceName: a, deviceHint: a })));
      group('Extras');
      item('Overlay', 'Chat, alerts, goal and poll from LiveGoblin', () => addSource({ kind: 'browser', sourceName: 'LiveGoblin Overlay' }));
      item('Text', 'Your own words', () => addSource({ kind: 'text', sourceName: 'Text' }));
      item('File', 'Picture, video or music file...', () => document.getElementById('mediaFile').click());
      item('Web', 'A web page or alert box address', () => addSource({ kind: 'web', sourceName: 'Web page' }));
      if ((d.windows || []).length) group('One window');
      (d.windows || []).forEach((w) => item('Window', `${w.title} (${w.process})`, () => addSource({ kind: 'window', sourceName: w.process, deviceHint: { title: w.title, process: w.process } })));
      list.scrollTop = at;
    }
    let editing = null;
    async function openSourceEdit(name = currentSources.find((x) => x.sceneItemId === selectedSource?.sceneItemId)?.sourceName) {
      if (!name) return;
      const f = await get(`/api/obs/source/fields?name=${encodeURIComponent(name)}`);
      if (f.error) return;
      editing = name;
      document.querySelectorAll('#sourceEditModal [data-field]').forEach((l) => { l.style.display = l.dataset.field in f ? '' : 'none'; });
      document.getElementById('srcName').value = name;
      document.getElementById('srcText').value = f.text ?? '';
      document.getElementById('srcUrl').value = f.url === 'about:blank' ? '' : f.url ?? '';
      document.getElementById('srcColor').value = f.color ?? '#ffffff';
      document.getElementById('srcLoop').checked = Boolean(f.looping);
      openModal('sourceEditModal');
      const first = document.getElementById('text' in f ? 'srcText' : 'url' in f ? 'srcUrl' : 'srcName');
      first.focus();
      first.select();
    }
    async function saveSourceEdit() {
      const v = (id) => document.getElementById(id).value, url = v('srcUrl').trim();
      const r = await post('/api/obs/source/edit', { sourceName: editing, newName: v('srcName'), text: v('srcText'), color: v('srcColor'), looping: document.getElementById('srcLoop').checked, ...(url ? { url } : {}) });
      if (!r.error) closeModal('sourceEditModal');
    }
    async function createStarterScenes() {
      const r = await post('/api/obs/scene/starter');
      if (r.error) return;
      showToast('Your scenes are ready. Live Scene shows your main screen, with PC sound and microphone.');
      if (r.skipped?.length) showToast(`Not found on this PC: ${r.skipped.join(', ')}. Add it later with + Add.`, 'warn');
    }
    async function saveRecFolder() {
      const r = await post('/api/obs/recordings', { folder: document.getElementById('recFolder').value });
      if (!r.error) showToast(`Recordings go to ${r.folder}`);
    }
    async function loadHealthAndDisplay() {
      try {
        const [h, d, rt] = await Promise.all([
          (await fetch('/api/health')).json(),
          (await fetch('/api/system/display')).json(),
          (await fetch('/api/runtime/status')).json()
        ]);
        document.getElementById('healthBox').textContent =
          `Backend OK · RAM: ${h.memoryMb} MB · Engine: ${h.standaloneEngine} · OBS: ${h.obsConnected ? 'Connected' : 'Disconnected'} · Mic: ${h.micStatus} · AI: ${h.aiProvider}`;
        document.getElementById('runtimeStatusBox').textContent =
          `Built-in OBS engine: ${rt.portableObsInstalled ? 'Ready, nothing to install' : `Not installed${rt.message ? ` · ${rt.message}` : ''}`}`;
        document.getElementById('installObsBtn').style.display = rt.portableObsInstalled ? 'none' : '';
        document.getElementById('displayDetectedInfo').textContent = `Detected Primary Monitor: ${d.width}x${d.height}`;
      } catch {}
    }

    async function loadMicDevices() {
      try {
        const res = await (await fetch('/api/mic/devices')).json();
        const sel = document.getElementById('micDeviceSelect');
        sel.innerHTML = '<option value="">System Default Mic</option>';
        (res.devices || []).forEach((dev) => {
          const opt = document.createElement('option');
          opt.value = dev.id; opt.textContent = dev.name;
          sel.appendChild(opt);
        });
      } catch {}
    }

    function setObsTransition() {
      const t = document.getElementById('transitionSelect').value;
      if (t) post('/api/obs/transition', { transitionName: t, durationMs: 300 });
    }
    function setOvPreview(layout) {
      document.getElementById('ovPrev16').classList.toggle('active', layout === '16x9');
      document.getElementById('ovPrev9').classList.toggle('active', layout === '9x16');
      document.getElementById('overlayPreviewFrame').src = `/overlay?layout=${layout}`;
    }
    function pickThemeCard(theme) {
      document.getElementById('ovTheme').value = theme;
      saveOverlayTheme();
    }
    function renderOverlayTheme(t) {
      if (!t) return;
      const th = t.theme || 'glass';
      document.getElementById('ovTheme').value = th;
      document.querySelectorAll('.theme-card').forEach((c) => c.classList.toggle('active', c.dataset.theme === th));
      document.getElementById('ovAccent').value = t.accent || '#31c4a8';
      document.getElementById('ovFontSize').value = t.fontSize || 'md';
      document.getElementById('ovOpacity').value = t.opacity ?? 86;
      document.getElementById('ovOpacityVal').textContent = t.opacity ?? 86;
      document.getElementById('ovShowChat').checked = t.showChat !== false;
      document.getElementById('ovShowLive').checked = Boolean(t.showLiveBadge);
      document.getElementById('ovSound').checked = t.alertSound !== false;
      document.getElementById('ovChatPos').value = t.chatPos || 'bottom-left';
      document.getElementById('ovScale').value = t.scale ?? 100;
      document.getElementById('ovScaleVal').textContent = t.scale ?? 100;
    }
    async function saveOverlayTheme() {
      renderOverlayTheme(await post('/api/overlay/theme', {
        theme: document.getElementById('ovTheme').value,
        accent: document.getElementById('ovAccent').value,
        fontSize: document.getElementById('ovFontSize').value,
        opacity: Number(document.getElementById('ovOpacity').value),
        showChat: document.getElementById('ovShowChat').checked,
        showLiveBadge: document.getElementById('ovShowLive').checked,
        alertSound: document.getElementById('ovSound').checked,
        chatPos: document.getElementById('ovChatPos').value,
        scale: Number(document.getElementById('ovScale').value)
      }));
    }
    async function testAllWidgets() {
      await post('/api/overlay/test-widgets');
      showToast('Examples are on the overlay for 8 seconds');
    }
    async function applyCustomScaling() {
      const [bw, bh] = document.getElementById('vidBase').value.split('x').map(Number);
      const [ow, oh] = document.getElementById('vidOutput').value.split('x').map(Number);
      const fps = Number(document.getElementById('vidFps').value);
      const res = await post('/api/obs/settings/video', { baseWidth: bw, baseHeight: bh, outputWidth: ow, outputHeight: oh, fps });
      document.getElementById('settingsMsg').textContent = res.error || `Applied ${bw}x${bh} → ${ow}x${oh} @ ${fps} FPS (bitrate ${res.recommendedBitrateKbps} kbps)`;
      if (!res.error) loadObsSettings();
    }

    async function loadObsSettings() {
      const s = await (await fetch('/api/obs/settings')).json();
      if (s.connected) {
        document.getElementById('currentVideoInfo').textContent = `OBS Active: Canvas ${s.video.baseWidth}x${s.video.baseHeight} → Output ${s.video.outputWidth}x${s.video.outputHeight} @ ${s.video.fps} FPS`;
        for (const [id, v] of [['vidBase', `${s.video.baseWidth}x${s.video.baseHeight}`], ['vidOutput', `${s.video.outputWidth}x${s.video.outputHeight}`], ['vidFps', String(s.video.fps)]]) {
          const sel = document.getElementById(id);
          if (![...sel.options].some((o) => o.value === v)) sel.add(new Option(v, v));
          sel.value = v;
        }
        setOutputKbps(s.output?.bitrateKbps);
        document.getElementById('recFolder').value = (await get('/api/obs/recordings')).folder || '';
      }
    }
    async function savePrefs() {
      const res = await post('/api/hub/preferences', {
        confirmGoLive: document.getElementById('prefConfirmLive').checked,
        autoRecordOnLive: document.getElementById('prefAutoRecord').checked
      });
      renderPrefs(res);
      document.getElementById('settingsMsg').textContent = res.error || 'Preferences saved.';
    }
    async function applyVideoPreset(preset) {
      const res = await post('/api/obs/settings/video', { preset });
      document.getElementById('settingsMsg').textContent = res.error || `Applied ${preset} (bitrate ${res.recommendedBitrateKbps} kbps)`;
      if (!res.error) loadObsSettings();
    }
    async function saveGoal() {
      await post('/api/overlay/goal', {
        enabled: document.getElementById('goalEnabled').checked,
        title: document.getElementById('goalTitle').value,
        current: Number(document.getElementById('goalCurrent').value),
        target: Number(document.getElementById('goalTarget').value)
      });
    }
    async function savePoll(reset) {
      await post('/api/overlay/poll', {
        enabled: document.getElementById('pollEnabled').checked,
        question: document.getElementById('pollQ').value,
        opt1: document.getElementById('pollOpt1').value,
        opt2: document.getElementById('pollOpt2').value,
        reset
      });
    }
    function pinMsg(id) { post('/api/overlay/pin', id ? msgStore.get(id) : {}); }
    async function triggerAi() {
      const res = await post('/api/ai/trigger', { force: true });
      document.getElementById('aiStatus').textContent = res.error || (res.skipped ? res.reason : res.warning ? `${res.warning}. The built-in reactor answered.` : 'AI Crew posted');
    }
    async function togglePause() { renderAi(await post('/api/ai/config', { paused: !aiPaused })); }
    async function toggleMic() {
      if (micRunning) renderMic(await post('/api/mic/stop'));
      else {
        const dev = document.getElementById('micDeviceSelect')?.value || '';
        renderMic(await post('/api/mic/start', { model: document.getElementById('micModel').value, device: dev }));
      }
    }
    async function connectSsn() { renderSsn(await post('/api/ssn/connect', { url: document.getElementById('ssnWsUrl').value })); }
    async function disconnectSsn() { renderSsn(await post('/api/ssn/disconnect')); }
    async function connectTwitchChat() {
      const res = await post('/api/chat/twitch/connect', { channel: document.getElementById('twitchChannelInput').value });
      renderChatBridge(res, 'twitch');
    }
    async function disconnectTwitchChat() { renderChatBridge(await post('/api/chat/twitch/disconnect')); }
    async function applyAiPreset(name) {
      if (name === 'demo') {
        document.getElementById('aiProvider').value = 'demo';
        document.getElementById('aiModel').value = 'smart-reactor';
      } else if (name === 'cpu') {
        document.getElementById('aiProvider').value = 'ollama';
        document.getElementById('aiEndpoint').value = 'http://127.0.0.1:11434';
        document.getElementById('aiModel').value = 'qwen2.5:1.5b';
      } else if (name === 'groq') {
        document.getElementById('aiProvider').value = 'openai-compat';
        document.getElementById('aiEndpoint').value = 'https://api.groq.com/openai/v1';
        document.getElementById('aiModel').value = 'llama-3.1-8b-instant';
      }
      await saveAiConfig();
    }
    async function triggerAiPersona(personaId) {
      await post('/api/ai/trigger', { force: true, personaId });
    }
    function popOutAiOverlay() {
      window.open('/overlay/ai', 'LiveGoblinAICrew', 'width=460,height=260');
    }
    async function testMicBotReply() {
      await post('/api/ai/speech', { text: 'We just clutched that boss fight with 1 HP left!' });
      await post('/api/ai/trigger', { force: true, personaId: 'nova' });
    }
    async function saveAiConfig() {
      const res = await post('/api/ai/config', {
        provider: document.getElementById('aiProvider').value,
        endpoint: document.getElementById('aiEndpoint').value,
        model: document.getElementById('aiModel').value,
        apiKey: document.getElementById('aiKey').value,
        cooldownSec: Number(document.getElementById('aiCooldown').value),
        autoBanter: document.getElementById('aiAutoBanter').checked,
        quietSec: Number(document.getElementById('aiQuietSec').value)
      });
      renderAi(res);
      if (!res.error) showToast('AI settings saved');
    }
    function copyUrl(suffix) {
      const url = `${location.origin}${suffix}`;
      navigator.clipboard?.writeText(url);
      document.getElementById('aiStatus').textContent = `Copied: ${url}`;
      showToast(`Copied ${suffix}`);
    }

    document.getElementById('simForm').onsubmit = async (e) => {
      e.preventDefault();
      const text = document.getElementById('simText').value.trim();
      if (!text) return;
      await post('/api/chat', {
        platform: document.getElementById('simPlatform').value,
        user: document.getElementById('simUser').value || 'Viewer',
        text
      });
      document.getElementById('simText').value = '';
    };

    let wizardOffered = false;
    function renderForms(goal, poll) {
      if (goal) {
        document.getElementById('goalEnabled').checked = Boolean(goal.enabled);
        document.getElementById('goalTitle').value = goal.title;
        document.getElementById('goalCurrent').value = goal.current;
        document.getElementById('goalTarget').value = goal.target;
      }
      if (poll) {
        document.getElementById('pollEnabled').checked = Boolean(poll.enabled);
        document.getElementById('pollQ').value = poll.question;
        document.getElementById('pollOpt1').value = poll.opt1;
        document.getElementById('pollOpt2').value = poll.opt2;
      }
    }

    let ws = null;
    function connectWs() {
      ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
      ws.onclose = () => {
        setTimeout(connectWs, 1500);
        obsConnected = obsStreaming = false;
        standalone = { ...standalone, active: false };
        liveIds = [];
        renderDestStatus();
        renderLive();
        document.getElementById('onAirLabel').textContent = 'NO CONNECTION';
        document.getElementById('obsStatusText').textContent = 'LiveGoblin stopped answering. Trying again...';
        document.getElementById('obsDot').className = 'dot bad';
        for (const k in drawn) delete drawn[k]; // draw everything again when it is back
      };
      ws.onmessage = (ev) => {
        const { event, payload } = JSON.parse(ev.data);
        if (event === 'init') {
          outputKbps = payload.output?.bitrateKbps || outputKbps;
          renderPrefs(payload.preferences || {});
          renderObs(payload.obs);
          renderAi(payload.ai);
          renderMic(payload.mic);
          renderSsn(payload.ssn);
          renderChatBridge(payload.chatBridge);
          renderViewers(payload.viewers);
          renderSetupState(payload.setup);
          renderDestinations(payload.destinations);
          renderMultistream(payload.multistream);
          renderStandalone(payload.standalone);
          renderOverlayTheme(payload.overlayTheme);
          renderForms(payload.goal, payload.poll);
          document.getElementById('clearPinBtn').style.display = payload.pinnedMessage ? 'inline-block' : 'none';
          chatFeed.innerHTML = '';
          miniList.innerHTML = '<div class="mini-item">Waiting for follows, subs, likes, or featured alerts...</div>';
          alertCount = 0;
          document.getElementById('miniCount').textContent = '0 alerts';
          payload.messages.forEach((m) => appendMessage(m, false));
          (payload.alerts || []).forEach(appendAlert);
          if (payload.preferences?.wizardCompleted === false && !wizardOffered) { wizardOffered = true; openWizard(); }
        } else if (event === 'notice') showToast(payload.text, payload.level);
        else if (event === 'obs_state') renderObs(payload);
        else if (event === 'obs_stats') renderObsStats(payload);
        else if (event === 'goal_state') { if (!document.activeElement?.id.startsWith('goal')) renderForms(payload); }
        else if (event === 'ai_config') renderAi(payload);
        else if (event === 'overlay_theme') renderOverlayTheme(payload);
        else if (event === 'destinations') renderDestinations(payload);
        else if (event === 'multistream_state') renderMultistream(payload);
        else if (event === 'standalone_state') renderStandalone(payload);
        else if (event === 'runtime_state') {
          const el = document.getElementById('runtimeStatusBox');
          if (el) el.textContent = `${payload.status}: ${payload.message}`;
        }
        else if (event === 'mic_state') renderMic(payload);
        else if (event === 'ssn_state') renderSsn(payload);
        else if (event === 'chat_bridge') renderChatBridge(payload);
        else if (event === 'viewers_state') renderViewers(payload);
        else if (event === 'audio_meters') renderAudioMeters(payload);
        else if (event === 'setup_state') renderSetupState(payload);
        else if (event === 'preferences') renderPrefs(payload);
        else if (event === 'chat_message') appendMessage(payload);
        else if (event === 'stream_alert') appendAlert(payload);
        else if (event === 'pinned_message') {
          document.getElementById('clearPinBtn').style.display = payload ? 'inline-block' : 'none';
          if (payload) {
            appendAlert({ type: 'featured', platform: payload.platform || 'ai', user: payload.user, detail: payload.text });
          }
        }
      };
    }
    connectWs();
