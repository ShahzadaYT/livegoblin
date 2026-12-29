const chatFeed = document.getElementById('chatFeed');
    const miniList = document.getElementById('miniList');
    let aiPaused = false, aiAutoBanter = false, micRunning = false, obsConnected = false, obsStreaming = false, obsHasOverlaySource = false, previewOn = true, previewTimer = null, previewAbort = null, volDebounce = null, bestEncoder = 'h264_nvenc';
    let confirmGoLive = true, dualOutput = false, gameMode = false, studioMode = false, engineMode = 'obs', verticalScene = 'Vertical Live (9:16)', mobileLayout = 'compact';
    let lastWizardData = null;
    const msgStore = new Map();

    function showToast(msg, type = 'ok') {
      const wrap = document.getElementById('toastWrap');
      if (!wrap || !msg) return;
      const t = document.createElement('div');
      t.className = `toast ${type}`;
      t.textContent = msg;
      wrap.appendChild(t);
      setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 250); }, 3600);
    }

    function formatDuration(sec) {
      const s = Math.max(0, Number(sec || 0));
      const h = String(Math.floor(s / 3600)).padStart(2, '0');
      const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
      const r = String(s % 60).padStart(2, '0');
      return `${h}:${m}:${r}`;
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeSettings(); closeWizard(); closeSourcePicker(); closeScenePrompt();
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
      document.getElementById('settingsModal').classList.add('open');
      loadHealthAndDisplay();
      loadMicDevices();
      loadSetupStatus();
      if (obsConnected) loadObsSettings();
    }
    function closeSettings() { document.getElementById('settingsModal').classList.remove('open'); }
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
      const f2 = document.getElementById('previewFrame2');
      const ov9 = document.getElementById('stageOv9');
      if (f2 && ov9 && f2.clientWidth > 0) {
        ov9.style.transform = `scale(${f2.clientWidth / 1080})`;
      }
    }
    window.addEventListener('resize', scaleStageOverlays);
    setTimeout(scaleStageOverlays, 50);

    function syncStageOverlayVisibility() {
      const obsNative = obsConnected && obsHasOverlaySource && previewOn;
      const showLocal = stageOverlayOn && !obsNative;
      document.getElementById('stageOv16').style.display = showLocal ? 'block' : 'none';
      document.getElementById('stageOv9').style.display = showLocal ? 'block' : 'none';
      document.getElementById('overlayToggleBtn').textContent = obsNative ? 'Overlay: OBS' : (stageOverlayOn ? 'Overlay: ON' : 'Overlay: OFF');
      const hasImg1 = document.getElementById('previewImg1').style.display === 'block';
      document.getElementById('previewPlaceholder').style.display = (!showLocal && !hasImg1) ? 'block' : 'none';
      scaleStageOverlays();
    }

    function togglePreview() {
      previewOn = !previewOn;
      document.getElementById('previewToggleBtn').textContent = previewOn ? 'Preview: ON' : 'Preview: OFF';
      if (previewOn) pollPreview();
      else {
        document.getElementById('previewImg1').style.display = 'none';
        document.getElementById('previewImg2').style.display = 'none';
      }
      syncStageOverlayVisibility();
    }

    function toggleStageOverlay() {
      stageOverlayOn = !stageOverlayOn;
      syncStageOverlayVisibility();
    }
    function popOutOverlay() {
      window.open(`/overlay?layout=${dualOutput ? '9x16' : '16x9'}`, 'LiveGoblinHUD', 'width=480,height=640');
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
      document.getElementById('previewFrame2').style.display = dualOutput ? 'grid' : 'none';
      document.getElementById('dualControls').style.display = dualOutput ? 'flex' : 'none';
      setTimeout(scaleStageOverlays, 30);
      const pill = document.getElementById('stageEnginePill');
      const phTitle = document.getElementById('phTitle');
      const phBody = document.getElementById('phBody');
      if (engineMode === 'standalone') {
        if (pill) pill.textContent = 'Standalone GPU: Ready';
        if (phTitle) phTitle.textContent = 'Built-In GPU Engine Ready';
        if (phBody) phBody.innerHTML = 'DXGI Desktop Duplication + NVENC is active. Add destinations in <strong>Multistream</strong> and click <strong>Go Live</strong>.';
        document.getElementById('obsDot').className = 'dot ok';
        document.getElementById('obsStatusText').textContent = 'Standalone GPU Ready';
      } else {
        if (pill) pill.textContent = obsConnected ? 'Pro Engine: Ready' : 'Pro Engine: Standby (Click Settings)';
        if (phTitle) phTitle.textContent = obsConnected ? 'Pro Scene Engine Ready' : 'Pro Scene Engine Standby';
        if (phBody) phBody.innerHTML = 'Open OBS Studio or switch to <strong>Built-In Standalone (GPU)</strong> in Settings.';
        document.getElementById('obsDot').className = 'dot' + (obsConnected ? ' ok' : '');
        document.getElementById('obsStatusText').textContent = obsConnected ? 'Pro Engine Ready' : 'OBS Standby (Use Standalone or Open OBS)';
      }
    }

    async function setEngineMode(mode) {
      renderPrefs(await post('/api/hub/preferences', { engineMode: mode }));
    }

    function openWizard() {
      document.getElementById('wizardModal').classList.add('open');
      runWizardScan();
    }
    function closeWizard() { document.getElementById('wizardModal').classList.remove('open'); }
    async function runWizardScan() {
      document.getElementById('wizLoading').style.display = 'block';
      document.getElementById('wizResults').style.display = 'none';
      const data = await (await fetch('/api/wizard/auto-optimize')).json();
      lastWizardData = data;
      const hw = data.hardware, rec = data.recommendation;
      document.getElementById('wizHw').textContent = `${hw.cpuModel} (${hw.cpuCores} threads) · ${hw.ramGb} GB RAM · ${hw.display} · NVENC: ${hw.nvenc ? 'Yes' : 'No'} · OBS: ${hw.obsAvailable ? 'Ready' : 'Not installed'}`;
      document.getElementById('wizNet').textContent = data.network.tested ? `${data.network.uploadMbps} Mbps measured` : 'Offline / blocked (using safe 12 Mbps baseline)';
      document.getElementById('wizRec').textContent = `${rec.resolution} @ ${rec.fps} FPS · ${rec.bitrateKbps} kbps (${rec.encoder}) · Up to ${rec.maxPlatforms} platforms · Engine: ${rec.engineMode === 'obs' ? 'OBS Pro' : 'Standalone GPU'}`;
      document.getElementById('wizLoading').style.display = 'none';
      document.getElementById('wizResults').style.display = 'flex';
    }
    async function applyWizard() {
      if (!lastWizardData) return;
      const rec = lastWizardData.recommendation;
      const res = await post('/api/wizard/apply', rec);
      if (res.preferences) renderPrefs(res.preferences);
      if (document.getElementById('stRes')) document.getElementById('stRes').value = rec.resolution;
      if (document.getElementById('stFps')) document.getElementById('stFps').value = String(rec.fps);
      closeWizard();
      document.getElementById('aiStatus').textContent = `Applied ${rec.resolution}@${rec.fps} (${rec.bitrateKbps} kbps)!`;
    }

    async function toggleGameMode() {
      const res = await post('/api/hub/preferences', { gameMode: !gameMode });
      renderPrefs(res);
      schedulePreviewPoll();
    }

    async function toggleDualOutput() {
      const res = await post('/api/hub/preferences', { dualOutput: !dualOutput });
      renderPrefs(res);
    }

    async function toggleStudioMode() {
      if (!obsConnected) return showToast('Connect OBS first.', 'warn');
      renderObs(await post('/api/obs/studio-mode', { enabled: !studioMode }));
    }

    async function setupDualScene() {
      if (!obsConnected) return showToast('Connect OBS first.', 'warn');
      const res = await post('/api/obs/dual/setup');
      if (res.preferences) renderPrefs(res.preferences);
      if (res.obs) renderObs(res.obs);
      pollPreview();
    }

    async function saveDualPrefs() {
      const res = await post('/api/hub/preferences', {
        verticalScene: document.getElementById('verticalSceneSelect').value,
        mobileLayout: document.getElementById('mobileLayoutSelect').value
      });
      renderPrefs(res);
      pollPreview();
    }

    function schedulePreviewPoll() {
      if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }
      if (!obsConnected || !previewOn || document.hidden) return;
      const delay = gameMode ? 3500 : 900;
      previewTimer = setTimeout(async () => {
        await pollPreview();
        schedulePreviewPoll();
      }, delay);
    }

    async function pollPreview() {
      const studioActive = document.getElementById('view-studio')?.classList.contains('active');
      if (!obsConnected || !previewOn || document.hidden || !studioActive) return;
      if (previewAbort) previewAbort.abort();
      previewAbort = new AbortController();
      const timer = setTimeout(() => previewAbort?.abort(), 3000);
      try {
        const data1 = await (await fetch('/api/obs/preview', { signal: previewAbort.signal })).json();
        const img1 = document.getElementById('previewImg1');
        const ph = document.getElementById('previewPlaceholder');
        if (data1.imageData) { img1.src = data1.imageData; img1.style.display = 'block'; ph.style.display = 'none'; }
        if (dualOutput) {
          const vScene = verticalScene || '';
          const data2 = await (await fetch(`/api/obs/preview?scene=${encodeURIComponent(vScene)}`, { signal: previewAbort.signal })).json();
          const img2 = document.getElementById('previewImg2');
          const dph = document.getElementById('dualPlaceholder');
          if (data2.imageData) { img2.src = data2.imageData; img2.style.display = 'block'; dph.style.display = 'none'; }
          else { img2.style.display = 'none'; dph.style.display = 'block'; }
        }
      } catch {} finally { clearTimeout(timer); }
    }

    function escapeHtml(s) {
      return String(s).replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
    }

    function playChime() {
      if (!document.getElementById('chimeToggle').checked) return;
      try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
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

    function appendMessage(m) {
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
          <button class="mini-btn" onclick="pinMsg('${m.id}')">Pin</button>
        </div>
        <div>${escapeHtml(m.text)}</div>
      `;
      chatFeed.appendChild(div);
      while (chatFeed.children.length > 100) chatFeed.removeChild(chatFeed.firstChild);
      requestAnimationFrame(() => { chatFeed.scrollTop = chatFeed.scrollHeight; });

      if (m.isAI) { playChime(); speakAi(m); }
    }

    let alertCount = 0;
    function appendAlert(a) {
      if (!a) return;
      if (miniList.firstElementChild?.textContent.startsWith('Waiting for')) miniList.innerHTML = '';
      const mini = document.createElement('div');
      mini.className = 'mini-item';
      const tag = String(a.type || 'alert').toUpperCase();
      const bClass = a.type === 'featured' ? 'b-ai' : `b-${a.platform || 'twitch'}`;
      mini.innerHTML = `<span class="badge ${bClass}">${escapeHtml(tag)}</span><strong>${escapeHtml(a.user || 'Viewer')}</strong> ${escapeHtml(a.detail || '')}`;
      miniList.prepend(mini);
      while (miniList.children.length > 20) miniList.removeChild(miniList.lastChild);
      alertCount += 1;
      document.getElementById('miniCount').textContent = `${alertCount} alerts`;
    }

    function renderObs(obs) {
      obsConnected = Boolean(obs.connected);
      obsStreaming = Boolean(obs.streaming);
      obsHasOverlaySource = (obs.sources || []).some((s) => /overlay/i.test(s.sourceName || ''));
      studioMode = Boolean(obs.studioMode);
      syncStageOverlayVisibility();
      document.getElementById('studioSwitch').classList.toggle('on', studioMode);
      document.getElementById('studioTransBtn').style.display = studioMode ? 'inline-block' : 'none';
      const vsSel = document.getElementById('verticalSceneSelect');
      if (vsSel) {
        if (obs.scenes?.length) {
          vsSel.style.display = 'inline-block';
          vsSel.innerHTML = '';
          obs.scenes.forEach((s) => {
            const opt = document.createElement('option');
            opt.value = s; opt.textContent = `9:16: ${s}`;
            if (s === verticalScene) opt.selected = true;
            vsSel.appendChild(opt);
          });
        } else {
          vsSel.style.display = 'none';
        }
      }
      applyDualUi();
      document.getElementById('statFps').textContent = obs.fps || 0;
      document.getElementById('statFrameMs').textContent = `${obs.frameTimeMs || 0} ms`;
      document.getElementById('statCpu').textContent = `${obs.cpuUsage || 0}%`;
      document.getElementById('statSkip').textContent = obs.skippedFrames || 0;

      const btnStream = document.getElementById('btnStream');
      btnStream.textContent = obs.streaming ? 'End Stream' : 'Go Live';
      btnStream.className = (obs.streaming ? 'btn-red' : 'btn-teal') + ' go-live';
      document.getElementById('btnRecord').textContent = obs.recording ? 'Stop REC' : 'REC';
      document.getElementById('btnRecord').className = obs.recording ? 'btn-red' : '';
      document.getElementById('btnVcam').textContent = obs.virtualCam ? 'Stop Virtual Cam' : 'Virtual Cam (TikTok)';

      if (obs.connected && !previewTimer) {
        pollPreview().then(schedulePreviewPoll);
      } else if (!obs.connected && previewTimer) {
        clearTimeout(previewTimer); previewTimer = null;
        document.getElementById('previewImg1').style.display = 'none';
        document.getElementById('previewPlaceholder').style.display = 'block';
      }

      const tSel = document.getElementById('transitionSelect');
      if (tSel && obs.transitions?.length) {
        tSel.innerHTML = '';
        obs.transitions.forEach((t) => {
          const opt = document.createElement('option');
          opt.value = t; opt.textContent = t;
          if (t === obs.currentTransition) opt.selected = true;
          tSel.appendChild(opt);
        });
      }

      const scenesBox = document.getElementById('scenesBox');
      if (obs.scenes?.length) {
        scenesBox.innerHTML = '';
        (obs.scenes || []).forEach((s) => {
          const row = document.createElement('div');
          row.className = 'item-row' + (s === obs.currentScene ? ' active' : '');
          row.textContent = s;
          row.onclick = () => post('/api/obs/scene', { sceneName: s });
          scenesBox.appendChild(row);
        });
      } else {
        const needsAuth = /auth/i.test(obs.lastError || '');
        scenesBox.innerHTML = `
          <div style="display:flex;flex-direction:column;gap:6px">
            <span style="color:var(--muted);font-size:11px">Built-in OBS engine is on standby.</span>
            ${obs.lastError ? `<span style="color:#f87171;font-size:11px">${escapeHtml(String(obs.lastError).slice(0, 120))}</span>` : ''}
            ${needsAuth ? `<div class="row" style="gap:6px"><input id="inlineObsPass" type="password" placeholder="OBS WebSocket Password" style="flex:1;padding:4px 6px;font-size:11px" /><button class="btn-teal" style="padding:4px 8px;font-size:11px" onclick="connectObsInline()">Connect</button></div>` : ''}
            <div class="row" style="gap:6px">
              <button class="btn-teal" style="padding:4px 8px;font-size:11px" onclick="launchObs()">Start Built-In Engine</button>
              <button class="mini-btn" onclick="connectObs()">Reconnect</button>
            </div>
          </div>
        `;
      }

      const sourcesBox = document.getElementById('sourcesBox');
      if (obs.sources?.length) {
        sourcesBox.innerHTML = '';
        (obs.sources || []).forEach((src) => {
          const row = document.createElement('div');
          const isSel = selectedSource && selectedSource.sceneItemId === src.sceneItemId;
          row.className = 'item-row' + (isSel ? ' active' : '');
          row.innerHTML = `
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(src.sourceName)}</span>
            <div class="row" style="gap:4px;flex-shrink:0">
              <button class="mini-btn" title="Lock/Unlock">${src.locked ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>' : '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>'}</button>
              <button class="mini-btn" title="Show/Hide">${src.enabled ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>' : '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>'}</button>
            </div>
          `;
          row.onclick = () => selectSource(obs.currentScene, src);
          const btns = row.querySelectorAll('button');
          btns[0].onclick = (e) => { e.stopPropagation(); post('/api/obs/source-lock', { sceneName: obs.currentScene, sceneItemId: src.sceneItemId, locked: !src.locked }); };
          btns[1].onclick = (e) => { e.stopPropagation(); post('/api/obs/source-toggle', { sceneName: obs.currentScene, sceneItemId: src.sceneItemId, enabled: !src.enabled }); };
          sourcesBox.appendChild(row);
        });
        if (selectedSource) {
          const updated = (obs.sources || []).find((s) => s.sceneItemId === selectedSource.sceneItemId);
          if (updated) selectSource(obs.currentScene, updated, true);
          else clearSelectedSource();
        }
      } else {
        clearSelectedSource();
        renderDetectedSources();
      }

      const btnRep = document.getElementById('btnReplay');
      if (btnRep) {
        btnRep.textContent = obs.replayActive ? 'Replay: ON' : 'Replay';
        btnRep.className = obs.replayActive ? 'btn-teal' : '';
      }

      const mixerBox = document.getElementById('mixerBox');
      if (obs.audioInputs?.length) {
        mixerBox.innerHTML = '';
        (obs.audioInputs || []).forEach((a) => {
          const row = document.createElement('div');
          row.className = 'mixer-row';
          const pct = Math.round(a.volumeMul * 100);
          row.innerHTML = `
            <div class="mixer-top">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(a.name)} <span style="color:var(--muted)">(${a.volumeDb} dB)</span></span>
              <div class="row" style="gap:4px;flex-shrink:0">
                <button class="mini-btn" title="Apply RNNoise Noise Suppression" onclick="applyAudioFilter('${escapeHtml(a.name).replace(/'/g, "\\'")}', 'rnnoise')">RNNoise</button>
                <button class="mini-btn" title="Apply Audio Limiter" onclick="applyAudioFilter('${escapeHtml(a.name).replace(/'/g, "\\'")}', 'limiter')">Limiter</button>
                <button class="mini-btn mute-btn">${a.muted ? 'Muted' : `${pct}%`}</button>
              </div>
            </div>
            <input type="range" min="0" max="100" value="${pct}" />
            <div class="vu-bar"><div class="vu-fill" data-vu="${escapeHtml(a.name)}" style="width:0%"></div></div>
          `;
          row.querySelector('.mute-btn').onclick = () => post('/api/obs/audio/mute', { inputName: a.name });
          row.querySelector('input').oninput = (e) => {
            clearTimeout(volDebounce);
            const val = Number(e.target.value) / 100;
            volDebounce = setTimeout(() => post('/api/obs/audio/volume', { inputName: a.name, volumeMul: val }), 120);
          };
          mixerBox.appendChild(row);
        });
      } else {
        renderDetectedMixer();
      }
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
        renderDetectedSources();
        renderDetectedMixer();
      } catch {}
    }
    loadDetectedDevices();

    function renderAi(ai) {
      aiPaused = Boolean(ai.paused);
      aiAutoBanter = Boolean(ai.autoBanter);
      document.getElementById('pauseBtn').textContent = aiPaused ? 'Resume AI' : 'Pause AI';
      document.getElementById('aiProvider').value = ai.provider;
      document.getElementById('aiEndpoint').value = ai.endpoint || '';
      document.getElementById('aiModel').value = ai.model || '';
      document.getElementById('aiKey').value = ai.apiKeyMasked || '';
      document.getElementById('aiCooldown').value = ai.cooldownSec || 20;
      document.getElementById('aiAutoBanter').checked = aiAutoBanter;
      document.getElementById('aiQuietSec').value = ai.quietSec || 35;
      updateMicHeardBar();
    }

    let lastMicState = { running: false, status: 'stopped', lastTranscript: '' };
    function updateMicHeardBar() {
      const bar = document.getElementById('micHeardBar');
      const micLabel = lastMicState.running ? `${lastMicState.status}${lastMicState.lastTranscript ? `: "${lastMicState.lastTranscript}"` : ''}` : 'Stopped';
      bar.textContent = `Mic: ${micLabel} · Auto-Banter: ${aiAutoBanter ? 'ON' : 'OFF'}`;
    }

    function renderMic(mic) {
      lastMicState = mic || lastMicState;
      micRunning = Boolean(lastMicState.running);
      document.getElementById('micQuickBtn').textContent = micRunning ? 'Stop Mic' : 'Start Mic';
      document.getElementById('micTabBtn').textContent = micRunning ? 'Stop Mic Listener' : 'Start Mic Listener';
      document.getElementById('micStatusText').textContent = `Status: ${lastMicState.status}${lastMicState.lastError ? ` (${lastMicState.lastError})` : ''}`;
      document.getElementById('micLastHeard').textContent = `Last heard: ${lastMicState.lastTranscript || '—'}`;
      updateMicHeardBar();
    }

    const KEY_DASHBOARDS = {
      twitch: 'https://dashboard.twitch.tv/settings/stream',
      youtube: 'https://studio.youtube.com/channel/UC/livestreaming',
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
      tiktok: 'rtmp://push.tiktok.com/live/',
      custom: ''
    };
    function fillDestServer() {
      const p = document.getElementById('destPlatform').value;
      document.getElementById('destServer').value = RTMP_SERVERS[p] || '';
      if (!document.getElementById('destName').value) document.getElementById('destName').value = p.toUpperCase();
    }
    function renderDestinations(list) {
      const box = document.getElementById('destList');
      if (!box) return;
      box.innerHTML = (list || []).length ? '' : '<div style="color:var(--muted);font-size:12px">No destinations added yet.</div>';
      let enabledCount = 0;
      (list || []).forEach((d) => {
        if (d.enabled) enabledCount += 1;
        const row = document.createElement('div');
        row.className = 'item-row';
        row.innerHTML = `
          <span><span class="badge b-${d.platform}">${escapeHtml(d.platform)}</span><strong>${escapeHtml(d.name)}</strong> <span style="color:var(--muted);font-size:11px">${escapeHtml(d.keyMasked)}</span></span>
          <div class="row" style="gap:4px">
            <button class="mini-btn">${d.enabled ? 'ON' : 'OFF'}</button>
            <button class="mini-btn" style="color:var(--red)">Del</button>
          </div>
        `;
        const btns = row.querySelectorAll('button');
        btns[0].onclick = async () => renderDestinations((await post('/api/multistream/destinations/toggle', { id: d.id })).destinations);
        btns[1].onclick = async () => renderDestinations((await post('/api/multistream/destinations/delete', { id: d.id })).destinations);
        box.appendChild(row);
      });
      document.getElementById('bwEstimate').textContent = `${enabledCount} enabled (~${enabledCount * 6} Mbps est. upload @ 6 Mbps each)`;
    }
    function renderMultistream(ms) {
      if (!ms) return;
      const el = document.getElementById('multiStatusPill');
      if (el) el.textContent = ms.active ? `LIVE (${ms.mode}, ${ms.targetsCount} targets)` : `Idle${ms.lastError ? ` · ${ms.lastError}` : ''}`;
    }
    function renderStandalone(st) {
      if (!st) return;
      const el = document.getElementById('multiStatusPill');
      if (el && st.active) el.textContent = `STANDALONE LIVE (${st.resolution}@${st.fps}, ${st.targetsCount} targets)`;
      else if (el && !st.active && st.lastError) el.textContent = `Idle · ${st.lastError}`;
    }
    async function addDestination() {
      const res = await post('/api/multistream/destinations', {
        platform: document.getElementById('destPlatform').value,
        name: document.getElementById('destName').value || document.getElementById('destPlatform').value.toUpperCase(),
        server: document.getElementById('destServer').value,
        key: document.getElementById('destKey').value
      });
      if (res.error) return showToast(res.error, 'err');
      document.getElementById('destKey').value = '';
      renderDestinations(res.destinations);
    }
    async function startMultistream() {
      const mode = document.getElementById('multiEngineMode')?.value || 'obs';
      if (mode === 'standalone') {
        const res = await post('/api/standalone/start', {
          resolution: document.getElementById('stRes').value,
          fps: Number(document.getElementById('stFps').value),
          encoder: 'h264_nvenc',
          audioDevice: document.getElementById('stAudio').value
        });
        if (res.error) return showToast(res.error, 'err');
        renderStandalone(res);
      } else {
        const res = await post('/api/multistream/start');
        if (res.error) return showToast(res.error, 'err');
        renderMultistream(res);
      }
    }
    async function installPortableObs() {
      const rt = await post('/api/runtime/install-obs');
      document.getElementById('runtimeStatusBox').textContent = `${rt.status}: ${rt.message}`;
    }
    async function loadStandaloneAudio() {
      try {
        const res = await (await fetch('/api/standalone/audio-devices')).json();
        const sel = document.getElementById('stAudio');
        sel.innerHTML = '<option value="">Silent Fallback</option>';
        (res.devices || []).forEach((name) => {
          const opt = document.createElement('option');
          opt.value = name; opt.textContent = name;
          sel.appendChild(opt);
        });
      } catch {}
    }
    loadStandaloneAudio();
    async function stopMultistream() {
      renderStandalone(await post('/api/standalone/stop'));
      renderMultistream(await post('/api/multistream/stop'));
    }
    async function loadObsPlugins() {
      try {
        const p = await (await fetch('/api/obs/plugins')).json();
        document.getElementById('obsPluginsInfo').textContent =
          `OBS Plugins: obs-multi-rtmp (${p.obsMultiRtmp ? 'Installed' : 'Not installed'}) · Aitum Multistream (${p.aitumMultistream ? 'Installed' : 'Not installed'}) · Aitum Vertical (${p.aitumVertical ? 'Installed' : 'Not installed'})`;
      } catch {}
    }
    loadObsPlugins();

    function renderSsn(ssn) {
      if (!ssn) return;
      if (ssn.url) document.getElementById('ssnWsUrl').value = ssn.url;
      document.getElementById('ssnStatusText').textContent = ssn.connected ? `SSN: Connected (${ssn.url})` : `SSN: Disconnected${ssn.lastError ? ` — ${ssn.lastError}` : ''}`;
    }

    function renderChatBridge(cb) {
      if (!cb) return;
      const inp = document.getElementById('twitchChannelInput');
      if (inp && cb.twitchChannel && !inp.value) inp.value = cb.twitchChannel;
      const el = document.getElementById('twitchBridgeStatus');
      if (el) {
        el.textContent = cb.twitchConnected
          ? `Twitch Chat: Connected (#${cb.twitchChannel})`
          : `Twitch Chat: Disconnected${cb.lastError ? ` — ${cb.lastError}` : ''}`;
        el.style.color = cb.twitchConnected ? 'var(--teal)' : 'var(--muted)';
      }
      const kInp = document.getElementById('kickChannelInput');
      if (kInp && cb.kickChannel && !kInp.value) kInp.value = cb.kickChannel;
      const kEl = document.getElementById('kickBridgeStatus');
      if (kEl) {
        kEl.textContent = cb.kickConnected ? `Kick Chat: Connected (${cb.kickChannel})` : 'Kick Chat: Disconnected';
        kEl.style.color = cb.kickConnected ? 'var(--teal)' : 'var(--muted)';
      }
      const yInp = document.getElementById('ytVideoInput');
      if (yInp && cb.youtubeVideoId && !yInp.value) yInp.value = cb.youtubeVideoId;
      const yEl = document.getElementById('ytBridgeStatus');
      if (yEl) {
        yEl.textContent = cb.youtubeConnected ? `YouTube Chat: Connected (${cb.youtubeVideoId})` : 'YouTube Chat: Disconnected';
        yEl.style.color = cb.youtubeConnected ? 'var(--teal)' : 'var(--muted)';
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
      const r = await post('/api/obs/replay/save');
      if (r.error) showToast(r.error, 'warn');
      else showToast('Saved 30s Replay Clip!');
    }

    async function connectKickChat() {
      const r = await post('/api/chat/kick/connect', { channel: document.getElementById('kickChannelInput').value });
      if (r.error) showToast(r.error, 'err');
      else renderChatBridge(r);
    }
    async function disconnectKickChat() { renderChatBridge(await post('/api/chat/kick/disconnect')); }
    async function connectYtChat() {
      const r = await post('/api/chat/youtube/connect', { videoId: document.getElementById('ytVideoInput').value });
      if (r.error) showToast(r.error, 'err');
      else renderChatBridge(r);
    }
    async function disconnectYtChat() { renderChatBridge(await post('/api/chat/youtube/disconnect')); }

    let selectedSource = null;
    function selectSource(sceneName, src, silent = false) {
      selectedSource = { sceneName, ...src };
      document.getElementById('sourceInspectorBar')?.classList.add('open');
      const nm = document.getElementById('inspectorName');
      if (nm) nm.textContent = `Layer: ${src.sourceName}`;
      const box = document.getElementById('canvasSelectBox');
      const f1 = document.getElementById('previewFrame1');
      if (box && f1 && src.transform && f1.clientWidth > 0) {
        const sx = f1.clientWidth / 1920;
        const sy = f1.clientHeight / 1080;
        const t = src.transform;
        const w = Math.max(24, (t.width || (t.sourceWidth || 320) * (t.scaleX || 1)) * sx);
        const h = Math.max(24, (t.height || (t.sourceHeight || 180) * (t.scaleY || 1)) * sy);
        box.style.left = `${(t.positionX || 0) * sx}px`;
        box.style.top = `${(t.positionY || 0) * sy}px`;
        box.style.width = `${w}px`;
        box.style.height = `${h}px`;
        box.style.display = 'block';
      }
      if (!silent) {
        document.querySelectorAll('#sourcesBox .item-row').forEach((r) => {
          r.classList.toggle('active', r.textContent.includes(src.sourceName));
        });
      }
    }
    function clearSelectedSource() {
      selectedSource = null;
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
      if (!selectedSource) return;
      const r = await post('/api/obs/source-remove', { sceneName: selectedSource.sceneName, sceneItemId: selectedSource.sceneItemId });
      clearSelectedSource();
      if (r.error) showToast(r.error, 'err');
    }

    (function initCanvasDrag() {
      const box = document.getElementById('canvasSelectBox');
      const handle = document.getElementById('canvasResizeHandle');
      const f1 = document.getElementById('previewFrame1');
      if (!box || !handle || !f1) return;
      let mode = null, startX = 0, startY = 0, origL = 0, origT = 0, origW = 0, origH = 0;
      box.addEventListener('pointerdown', (e) => {
        if (!selectedSource) return;
        mode = e.target === handle ? 'resize' : 'move';
        startX = e.clientX; startY = e.clientY;
        origL = parseFloat(box.style.left || 0); origT = parseFloat(box.style.top || 0);
        origW = box.offsetWidth; origH = box.offsetHeight;
        box.setPointerCapture(e.pointerId);
      });
      box.addEventListener('pointermove', (e) => {
        if (!mode) return;
        const dx = e.clientX - startX, dy = e.clientY - startY;
        if (mode === 'move') { box.style.left = `${origL + dx}px`; box.style.top = `${origT + dy}px`; }
        else { box.style.width = `${Math.max(24, origW + dx)}px`; box.style.height = `${Math.max(24, origH + dy)}px`; }
      });
      box.addEventListener('pointerup', async () => {
        if (!mode || !selectedSource || !f1.clientWidth) { mode = null; return; }
        const sx = 1920 / f1.clientWidth, sy = 1080 / f1.clientHeight;
        if (mode === 'move') {
          await transformSelectedSource({ positionX: Math.round(parseFloat(box.style.left) * sx), positionY: Math.round(parseFloat(box.style.top) * sy) });
        } else {
          const t = selectedSource.transform || {};
          const sw = t.sourceWidth || 1920, sh = t.sourceHeight || 1080;
          await transformSelectedSource({ scaleX: (parseFloat(box.style.width) * sx) / sw, scaleY: (parseFloat(box.style.height) * sy) / sh });
        }
        mode = null;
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
        const firstMute = document.querySelector('#mixerBox .mute-btn');
        if (firstMute) firstMute.click();
      }
    });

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
      confirmGoLive = p.confirmGoLive !== false;
      dualOutput = Boolean(p.dualOutput);
      gameMode = Boolean(p.gameMode);
      if (p.engineMode) engineMode = p.engineMode;
      if (p.verticalScene) verticalScene = p.verticalScene;
      if (p.mobileLayout) mobileLayout = p.mobileLayout;
      document.getElementById('prefConfirmLive').checked = confirmGoLive;
      document.getElementById('prefAutoRecord').checked = Boolean(p.autoRecordOnLive);
      document.getElementById('mobileLayoutSelect').value = mobileLayout;
      applyDualUi();
    }

    function renderObsStats(s) {
      if (!s) return;
      obsStreaming = Boolean(s.streaming);
      document.getElementById('statFps').textContent = s.fps || 0;
      const fmEl = document.getElementById('statFrameMs');
      const fm = Number(s.frameTimeMs || 0);
      fmEl.textContent = `${fm} ms`;
      fmEl.className = 'mono ' + (fm <= 5 ? 't-ok' : fm <= 12 ? 't-warn' : 't-bad');
      drawSparkline(fm);
      document.getElementById('statCpu').textContent = `${s.cpuUsage || 0}%`;
      document.getElementById('statSkip').textContent = s.skippedFrames || 0;
      if (s.ramMb) document.getElementById('statRam').textContent = `${s.ramMb} MB`;
      const pill = document.getElementById('onAirPill');
      const lbl = document.getElementById('onAirLabel');
      const tmr = document.getElementById('streamTimer');
      if (pill && lbl && tmr) {
        pill.classList.toggle('live', obsStreaming);
        lbl.textContent = obsStreaming ? 'ON AIR' : 'STANDBY';
        tmr.textContent = formatDuration(s.streamDurationSec || 0);
      }
      const btnStream = document.getElementById('btnStream');
      btnStream.textContent = s.streaming ? 'End Stream' : 'Go Live';
      btnStream.className = (s.streaming ? 'btn-red' : 'btn-teal') + ' go-live';
      document.getElementById('btnRecord').textContent = s.recording ? 'Stop REC' : 'REC';
      document.getElementById('btnRecord').className = s.recording ? 'btn-red' : '';
    }

    async function post(url, body) {
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
      return r.json();
    }

    function launchObs() { post('/api/obs/launch'); }
    function connectObs() { post('/api/obs/connect', { url: document.getElementById('obsUrl').value, password: document.getElementById('obsPass').value }); }
    function obsAction(action) { post('/api/obs/action', { action }); }
    async function handleGoLive() {
      if (engineMode === 'standalone') {
        if (confirmGoLive && !confirm('Start Standalone GPU stream to all enabled destinations?')) return;
        const res = await post('/api/standalone/start', {
          resolution: document.getElementById('stRes')?.value || '1920x1080',
          fps: Number(document.getElementById('stFps')?.value || 60),
          encoder: bestEncoder || 'h264_nvenc',
          audioDevice: document.getElementById('stAudio')?.value || ''
        });
        if (res.error) showToast(res.error, 'err');
        else { renderStandalone(res); showToast('Standalone stream started!'); }
        return;
      }
      if (!obsConnected) return showToast('Built-in OBS engine is on standby. Click Start Built-In Engine in Scenes.', 'warn');
      if (confirmGoLive && !obsStreaming && !confirm('Start streaming live to your configured OBS destinations?')) return;
      obsAction('toggleStream');
    }
    function promptAddScene() {
      document.getElementById('scenePromptModal').classList.add('open');
      document.getElementById('newSceneNameInput').focus();
    }
    function closeScenePrompt() { document.getElementById('scenePromptModal').classList.remove('open'); }
    async function confirmAddScene() {
      const name = document.getElementById('newSceneNameInput').value.trim();
      if (!name) return showToast('Enter a scene name.', 'warn');
      closeScenePrompt();
      const res = await post('/api/obs/scene/create', { sceneName: name });
      if (res.error) showToast(res.error, 'err');
      else showToast(`Scene "${name}" created`);
    }
    function openSourcePicker() {
      document.getElementById('sourcePickerModal').classList.add('open');
      renderSourcePickerList();
    }
    function closeSourcePicker() { document.getElementById('sourcePickerModal').classList.remove('open'); }
    async function refreshSourcePicker() { await loadDetectedDevices(true); renderSourcePickerList(); }
    function renderSourcePickerList() {
      const list = document.getElementById('sourcePickerList');
      if (!list) return;
      list.innerHTML = '';
      const addItem = (tag, label, kind, name, settings = {}) => {
        const btn = document.createElement('button');
        btn.className = 'item-row';
        btn.style.width = '100%';
        btn.innerHTML = `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><span class="badge b-tiktok">${tag}</span>${escapeHtml(label)}</span><span style="color:var(--teal);font-size:11px">+ Add</span>`;
        btn.onclick = async () => {
          const r = await post('/api/obs/source/add', { kind, sourceName: name, settings });
          if (r.error) showToast(r.error, 'err');
          else { showToast(`Added "${name}"`); closeSourcePicker(); }
        };
        list.appendChild(btn);
      };
      (detectedDevices.videoDevices || []).forEach((v) => addItem('WEBCAM', v, 'webcam', `Cam: ${v}`, { video_device_id: v }));
      (detectedDevices.monitors || []).forEach((m, i) => addItem('SCREEN', `Monitor ${i + 1} (${m.width}x${m.height})`, 'display', `Display ${i + 1}`, { monitor: i }));
      (detectedDevices.windows || []).slice(0, 8).forEach((w) => addItem('WINDOW', `${w.process} — ${w.title}`, 'window', `${w.process}`, {}));
      (detectedDevices.audioDevices || []).forEach((a) => addItem('MIC', a, 'mic', `Mic: ${a}`, {}));
      if (!list.children.length) list.innerHTML = '<span style="color:var(--muted)">No devices scanned yet—click Refresh Devices.</span>';
    }
    function createStarterScenes() { post('/api/obs/scene/starter'); showToast('Starter 1080p60 scenes synced'); }
    async function addSelectedSource() {
      const kind = document.getElementById('addSourceKind').value;
      const names = { game: 'Game Capture', window: 'Window Capture', display: 'Display Capture', webcam: 'Webcam', mic: 'Mic Audio', desktop: 'Desktop Audio', browser: 'LiveGoblin Overlay', text: 'Label' };
      const r = await post('/api/obs/source/add', { kind, sourceName: names[kind] || kind });
      if (r.error) showToast(r.error, 'err');
      else showToast(`Added ${names[kind] || kind}`);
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
          `Portable OBS: ${rt.portableObsInstalled ? 'Installed' : 'Not installed'} · System OBS: ${rt.systemObsInstalled ? 'Installed' : 'Not installed'}${rt.message ? ` · ${rt.message}` : ''}`;
        document.getElementById('displayDetectedInfo').textContent = `Detected Primary Monitor: ${d.width}x${d.height}`;
        const baseOpt = `${d.width}x${d.height}`;
        const sel = document.getElementById('vidBase');
        if ([...sel.options].some((o) => o.value === baseOpt)) sel.value = baseOpt;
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

    function setRtmpPreset(url) { document.getElementById('rtmpServer').value = url; }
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
        chatPos: document.getElementById('ovChatPos').value,
        scale: Number(document.getElementById('ovScale').value)
      }));
    }
    async function testAllWidgets() {
      await post('/api/overlay/test-widgets');
      document.getElementById('aiStatus').textContent = 'Test Widgets fired to overlay!';
    }
    async function applyCustomScaling() {
      const [bw, bh] = document.getElementById('vidBase').value.split('x').map(Number);
      const [ow, oh] = document.getElementById('vidOutput').value.split('x').map(Number);
      const fps = Number(document.getElementById('vidFps').value);
      const res = await post('/api/obs/settings/video', { baseWidth: bw, baseHeight: bh, outputWidth: ow, outputHeight: oh, fps });
      document.getElementById('settingsMsg').textContent = res.error || `Applied ${bw}x${bh} → ${ow}x${oh} @ ${fps} FPS (Rec. Bitrate: ${res.recommendedBitrateKbps} kbps)`;
      if (!res.error) loadObsSettings();
    }

    async function loadObsSettings() {
      const s = await (await fetch('/api/obs/settings')).json();
      if (s.connected) {
        document.getElementById('currentVideoInfo').textContent = `OBS Active: Canvas ${s.video.baseWidth}x${s.video.baseHeight} → Output ${s.video.outputWidth}x${s.video.outputHeight} @ ${s.video.fps} FPS`;
        document.getElementById('rtmpServer').value = s.stream.server || '';
      }
    }
    async function savePrefs() {
      const res = await post('/api/hub/preferences', {
        confirmGoLive: document.getElementById('prefConfirmLive').checked,
        autoRecordOnLive: document.getElementById('prefAutoRecord').checked
      });
      renderPrefs(res);
      document.getElementById('settingsMsg').textContent = 'Preferences saved.';
    }
    async function saveStreamSettings() {
      const res = await post('/api/obs/settings/stream', {
        server: document.getElementById('rtmpServer').value,
        key: document.getElementById('rtmpKey').value
      });
      document.getElementById('settingsMsg').textContent = res.error || 'Stream server & key saved into OBS!';
    }
    async function applyVideoPreset(preset) {
      const res = await post('/api/obs/settings/video', { preset });
      document.getElementById('settingsMsg').textContent = res.error || `Applied ${preset} (Rec. Bitrate: ${res.recommendedBitrateKbps} kbps)`;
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
      document.getElementById('aiStatus').textContent = res.skipped ? res.reason : 'AI Crew posted!';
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
      if (res.error) {
        const el = document.getElementById('twitchBridgeStatus');
        if (el) { el.textContent = `Twitch Chat: ${res.error}`; el.style.color = '#f87171'; }
        return;
      }
      renderChatBridge(res);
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
      document.getElementById('aiStatus').textContent = 'AI settings saved locally.';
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

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) pollPreview();
    });

    let ws = null;
    function connectWs() {
      ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
      ws.onclose = () => { setTimeout(connectWs, 1500); };
      ws.onmessage = (ev) => {
        const { event, payload } = JSON.parse(ev.data);
        if (event === 'init') {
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
          renderPrefs(payload.preferences || {});
          renderOverlayTheme(payload.overlayTheme);
          document.getElementById('clearPinBtn').style.display = payload.pinnedMessage ? 'inline-block' : 'none';
          chatFeed.innerHTML = '';
          miniList.innerHTML = '<div class="mini-item">Waiting for follows, subs, likes, or featured alerts...</div>';
          alertCount = 0;
          document.getElementById('miniCount').textContent = '0 alerts';
          payload.messages.forEach(appendMessage);
          (payload.alerts || []).forEach(appendAlert);
        } else if (event === 'obs_state') renderObs(payload);
        else if (event === 'obs_stats') renderObsStats(payload);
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
