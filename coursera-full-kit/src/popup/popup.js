/**
 * Coursera Full Kit — Unified Popup Controller
 */

const TYPE_LABELS = {
  lecture: 'Lecture (Video)',
  supplement: 'Supplement (Reading)',
  quiz: 'Quiz',
  exam: 'Graded Exam',
  programming: 'Programming',
  'assignment-submission': 'Assignment',
  peer: 'Peer Review',
  'course-home': 'Course Home',
};

const PRESET_MODELS = new Set([
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-3-flash-preview',
  'gemini-2.5-pro',
]);

let activeContext = null;
let lastExtractedJson = '';

// ===== UI HELPERS =====

function showAlert(type, message) {
  const el = document.getElementById('alert-box');
  el.className = `alert ${type}`;
  el.textContent = message;
}

function hideAlert() {
  const el = document.getElementById('alert-box');
  el.className = 'alert';
  el.textContent = '';
}

function setLoading(btnId, loading, labelText) {
  const btn = document.getElementById(btnId);
  if (!btn) return;
  btn.classList.toggle('loading', loading);
  btn.disabled = loading;
  const label = btn.querySelector('.btn-label');
  if (label && labelText) {
    label.textContent = labelText;
  }
}

function switchTab(tabName) {
  document.querySelectorAll('.tab').forEach((tab) => {
    const isActive = tab.dataset.tab === tabName;
    tab.classList.toggle('active', isActive);
    tab.setAttribute('aria-selected', String(isActive));
  });

  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `panel-${tabName}`);
  });

  const contextCard = document.getElementById('context-card');
  const notCourseraCard = document.getElementById('not-coursera-card');

  if (tabName === 'settings' || tabName === 'complete') {
    contextCard.classList.toggle('hidden', !activeContext || tabName === 'settings');
    notCourseraCard.classList.add('hidden');
  } else if (activeContext) {
    contextCard.classList.remove('hidden');
    notCourseraCard.classList.add('hidden');
  } else {
    contextCard.classList.add('hidden');
    notCourseraCard.classList.remove('hidden');
  }
}

function updateBulkProgressUI(state) {
  const progBox = document.getElementById('bulk-progress');
  const progMsg = document.getElementById('bulk-msg');
  const progPct = document.getElementById('bulk-pct');
  const progBar = document.getElementById('bulk-bar');
  const stopBtn = document.getElementById('btn-stop-bulk');

  if (!state || (!state.running && !state.total && !state.message)) {
    progBox.classList.add('hidden');
    return;
  }

  progBox.classList.remove('hidden');
  progMsg.textContent = state.message || 'Working...';

  const pct =
    state.total > 0 ? Math.min(100, Math.round((state.current / state.total) * 100)) : 0;
  progBar.style.width = `${pct}%`;
  progPct.textContent = `${pct}%`;

  stopBtn.classList.toggle('hidden', !state.running);
  setLoading(
    'btn-skip-all',
    Boolean(state.running),
    state.running ? 'Completing...' : 'Videos & Readings Only'
  );
}

function updateFullCourseUI(state) {
  const box = document.getElementById('full-course-progress');
  const msg = document.getElementById('fc-msg');
  const pctEl = document.getElementById('fc-pct');
  const bar = document.getElementById('fc-bar');
  const stopBtn = document.getElementById('btn-stop-full-course');
  const resultsBox = document.getElementById('fc-results');

  if (!state || state.phase === 'idle') {
    box.classList.add('hidden');
    return;
  }

  box.classList.remove('hidden');
  msg.textContent = state.message || 'Working...';

  let pct = 0;
  if (state.phase === 'done') {
    pct = 100;
  } else if (state.phase === 'media') {
    const mediaRatio = state.mediaTotal > 0 ? state.mediaCurrent / state.mediaTotal : 0;
    pct = Math.round(mediaRatio * 50);
  } else if (state.phase === 'quizzes') {
    const quizTotal = state.quizzes?.length || 1;
    const quizDone = state.results?.length || 0;
    pct = Math.min(99, 50 + Math.round((quizDone / quizTotal) * 50));
  }

  bar.style.width = `${pct}%`;
  pctEl.textContent = `${pct}%`;

  stopBtn.classList.toggle('hidden', !state.running);
  setLoading(
    'btn-full-course',
    Boolean(state.running),
    state.running ? 'Full Course Mode Running...' : 'Complete Entire Course (All-in-One)'
  );

  const results = state.results || [];
  resultsBox.innerHTML = '';
  if (results.length > 0) {
    resultsBox.classList.remove('hidden');
    for (const r of results) {
      const row = document.createElement('div');
      row.className = 'fc-result-item';
      row.style.flexDirection = 'column';
      row.style.alignItems = 'stretch';
      row.style.gap = '2px';

      const top = document.createElement('div');
      top.style.display = 'flex';
      top.style.justifyContent = 'space-between';
      top.style.alignItems = 'center';
      top.style.gap = '8px';

      const name = document.createElement('span');
      name.className = 'fc-result-name';
      name.textContent = r.name || r.id;
      name.title = r.reason || r.name || '';

      const right = document.createElement('div');
      right.style.display = 'flex';
      right.style.alignItems = 'center';
      right.style.gap = '6px';

      const badge = document.createElement('span');
      badge.className = `fc-badge ${r.status || 'error'}`;
      badge.textContent = r.status || 'error';
      right.appendChild(badge);

      if ((r.status === 'skipped' || r.status === 'error' || r.status === 'failed' || r.status === 'filled') && r.url) {
        const openBtn = document.createElement('button');
        openBtn.className = 'btn btn-outline btn-sm';
        openBtn.style.height = '20px';
        openBtn.style.padding = '0 6px';
        openBtn.style.fontSize = '10px';
        openBtn.textContent = 'Open';
        openBtn.addEventListener('click', () => chrome.tabs.create({ url: r.url }));
        right.appendChild(openBtn);
      }

      top.appendChild(name);
      top.appendChild(right);
      row.appendChild(top);

      if (r.reason && (r.status === 'skipped' || r.status === 'error' || r.status === 'failed' || r.status === 'filled')) {
        const reasonEl = document.createElement('div');
        reasonEl.style.fontSize = '10px';
        reasonEl.style.color = '#94a3b8';
        reasonEl.style.lineHeight = '1.3';
        reasonEl.textContent = r.reason;
        row.appendChild(reasonEl);
      }

      resultsBox.appendChild(row);
    }
  } else {
    resultsBox.classList.add('hidden');
  }

  const certActions = document.getElementById('fc-cert-actions');
  const gradesBtn = document.getElementById('btn-open-grades');
  const certBtn = document.getElementById('btn-open-cert');
  if (!state.running && state.phase === 'done') {
    certActions.classList.remove('hidden');
    gradesBtn.onclick = () => {
      const url =
        state.gradesUrl ||
        (activeContext?.courseSlug
          ? `https://www.coursera.org/learn/${activeContext.courseSlug}/home/assignments`
          : 'https://www.coursera.org/');
      chrome.tabs.create({ url });
    };
    certBtn.onclick = () => {
      chrome.tabs.create({ url: state.certificateUrl || 'https://www.coursera.org/accomplishments' });
    };
  } else {
    certActions.classList.add('hidden');
  }
}

// ===== TAB & CONTEXT LOADING =====

async function getActiveCourseraTab() {
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab?.url && /^https:\/\/([^/]+\.)?coursera\.org\/learn\//.test(activeTab.url)) {
    return activeTab;
  }
  const tabs = await chrome.tabs.query({ currentWindow: true });
  const courseTabs = tabs.filter(
    (t) => t.url && /^https:\/\/([^/]+\.)?coursera\.org\/learn\//.test(t.url)
  );
  if (courseTabs.length === 0) return null;
  courseTabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return courseTabs[0];
}

async function sendToActiveTab(payload) {
  const tab = await getActiveCourseraTab();
  if (!tab) throw new Error('Open a Coursera course page (/learn/...) first.');
  try {
    return { tab, response: await chrome.tabs.sendMessage(tab.id, payload) };
  } catch (err) {
    if (/receiving end does not exist|could not establish connection/i.test(err?.message)) {
      await new Promise((resolve) => {
        chrome.runtime.sendMessage({ action: 'ensureTabInjected', tabId: tab.id }, () => {
          void chrome.runtime.lastError;
          resolve();
        });
      });
      await new Promise((r) => setTimeout(r, 200));
      return { tab, response: await chrome.tabs.sendMessage(tab.id, payload) };
    }
    throw err;
  }
}

async function loadFullCourseState() {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ action: 'getFullCourseState' }, (res) => {
      if (chrome.runtime.lastError) {
        resolve(null);
        return;
      }
      if (res?.state) {
        updateFullCourseUI(res.state);
      }
      resolve(res?.state || null);
    });
  });
}

async function loadContext() {
  const fcState = await loadFullCourseState();

  try {
    const { response } = await sendToActiveTab({ action: 'getContext' });
    if (!response || response.error) {
      throw new Error(response?.error || 'Context unavailable.');
    }

    activeContext = response;

    document.getElementById('context-card').classList.remove('hidden');
    document.getElementById('not-coursera-card').classList.add('hidden');
    document.getElementById('complete-actions').classList.remove('hidden');
    document.getElementById('quiz-actions').classList.remove('hidden');
    document.getElementById('syllabus-actions').classList.remove('hidden');

    document.getElementById('lbl-course').textContent = response.courseSlug || '--';
    document.getElementById('lbl-type').textContent =
      TYPE_LABELS[response.itemType] || response.itemType || '--';
    document.getElementById('lbl-item').textContent =
      response.itemId || (response.questionsCount ? `${response.questionsCount} Qs` : 'Overview');
    document.getElementById('lbl-q-count').textContent = String(response.questionsCount || 0);

    const canSkipSingle =
      response.itemType === 'lecture' || response.itemType === 'supplement';
    document.getElementById('btn-skip-current').disabled = !canSkipSingle;

    if (!fcState?.running) {
      updateBulkProgressUI(response.bulkState);
    }

    if (response.questionsCount > 0 && !response.bulkState?.running && !fcState?.running) {
      switchTab('quiz');
    }
  } catch (_) {
    activeContext = null;
    document.getElementById('context-card').classList.add('hidden');
    document.getElementById('complete-actions').classList.add('hidden');
    document.getElementById('quiz-actions').classList.add('hidden');
    document.getElementById('syllabus-actions').classList.add('hidden');

    const activeTab = document.querySelector('.tab.active')?.dataset.tab;
    if (activeTab !== 'settings' && activeTab !== 'complete') {
      document.getElementById('not-coursera-card').classList.remove('hidden');
    }
  }
}

// ===== FULL COURSE MODE (1-CLICK) =====

async function startOrchestrator({ quizzesOnly = false } = {}) {
  hideAlert();
  const autoSubmit = document.getElementById('chk-auto-submit').checked;
  const continueOnBlock = document.getElementById('chk-continue-on-block').checked;
  const courseInput = document.getElementById('input-course-url').value.trim();

  const triggerBtnId = quizzesOnly ? 'btn-quizzes-only' : 'btn-full-course';
  const defaultLabel = quizzesOnly
    ? 'All Quizzes & Practical Assignments Only'
    : 'Complete Entire Course (All-in-One)';

  try {
    const courseraTab = await getActiveCourseraTab();
    const [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!courseInput && !courseraTab) {
      throw new Error('Paste a Coursera course link above, or open a /learn/... course page first.');
    }

    const targetTabId = courseInput ? currentTab?.id || null : courseraTab.id;

    setLoading(triggerBtnId, true, 'Starting...');
    chrome.runtime.sendMessage(
      {
        action: 'startFullCourseMode',
        tabId: targetTabId,
        courseInput,
        autoSubmit,
        quizzesOnly,
        continueOnBlock,
      },
      (res) => {
        if (quizzesOnly) setLoading(triggerBtnId, false, defaultLabel);
        if (chrome.runtime.lastError || !res?.success) {
          setLoading('btn-full-course', false, 'Complete Entire Course (All-in-One)');
          showAlert(
            'error',
            chrome.runtime.lastError?.message || res?.error || 'Could not start.'
          );
          return;
        }
        updateFullCourseUI({
          running: true,
          phase: quizzesOnly ? 'quizzes' : 'media',
          mediaCurrent: 0,
          mediaTotal: 0,
          quizzes: [],
          results: [],
          message: quizzesOnly
            ? 'Loading all course quizzes & practical assignments...'
            : courseInput
            ? 'Opening course & starting Phase 1...'
            : 'Phase 1/2: Completing all videos & readings...',
        });
      }
    );
  } catch (err) {
    setLoading(triggerBtnId, false, defaultLabel);
    showAlert('error', err.message);
  }
}

document.getElementById('btn-full-course').addEventListener('click', () => {
  startOrchestrator({ quizzesOnly: false });
});

document.getElementById('btn-quizzes-only').addEventListener('click', () => {
  startOrchestrator({ quizzesOnly: true });
});

document.getElementById('btn-stop-full-course').addEventListener('click', () => {
  chrome.runtime.sendMessage({ action: 'stopFullCourseMode' }, (res) => {
    if (chrome.runtime.lastError) return;
    if (res?.success) {
      document.getElementById('fc-msg').textContent = 'Stopping after current step...';
    }
  });
});

// ===== GRANULAR MEDIA ACTIONS =====

document.getElementById('btn-skip-current').addEventListener('click', async () => {
  hideAlert();
  setLoading('btn-skip-current', true, 'Completing...');
  try {
    const { tab, response } = await sendToActiveTab({ action: 'markCompleted' });
    if (response?.success) {
      showAlert('success', response.message || 'Item completed! Reloading...');
      setTimeout(() => chrome.tabs.reload(tab.id), 1400);
    } else {
      showAlert('error', response?.error || 'Could not mark item complete.');
    }
  } catch (err) {
    showAlert('error', err.message);
  } finally {
    setLoading('btn-skip-current', false, 'Current Item');
  }
});

document.getElementById('btn-skip-all').addEventListener('click', async () => {
  hideAlert();
  setLoading('btn-skip-all', true, 'Starting...');
  updateBulkProgressUI({
    running: true,
    current: 0,
    total: 0,
    message: 'Starting media completion...',
  });

  try {
    const { response } = await sendToActiveTab({ action: 'markAllCompleted' });
    if (!response?.success) {
      throw new Error(response?.error || 'Failed to start bulk completion.');
    }
  } catch (err) {
    showAlert('error', err.message);
    setLoading('btn-skip-all', false, 'Videos & Readings Only');
    document.getElementById('bulk-progress').classList.add('hidden');
  }
});

document.getElementById('btn-stop-bulk').addEventListener('click', async () => {
  try {
    await sendToActiveTab({ action: 'stopBulkCompleted' });
    document.getElementById('bulk-msg').textContent = 'Stopping after current batch...';
  } catch (err) {
    showAlert('error', err.message);
  }
});

document.getElementById('btn-solve-lab').addEventListener('click', async () => {
  hideAlert();
  setLoading('btn-solve-lab', true, 'Solving Lab IDE...');
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('No active browser tab found.');
    const autoSubmit = document.getElementById('chk-auto-submit').checked;
    chrome.runtime.sendMessage(
      { action: 'solveActiveLabTab', tabId: tab.id, autoSubmit },
      (res) => {
        setLoading('btn-solve-lab', false, 'AI Solve & Submit Open Lab IDE');
        if (chrome.runtime.lastError || !res?.ok) {
          showAlert(
            'error',
            chrome.runtime.lastError?.message || res?.error || 'Could not solve lab in this tab.'
          );
          return;
        }
        showAlert('success', res.message || 'Solved lab editor!');
      }
    );
  } catch (err) {
    setLoading('btn-solve-lab', false, 'AI Solve & Submit Open Lab IDE');
    showAlert('error', err.message);
  }
});

// ===== QUIZ AI ACTIONS =====

document.getElementById('btn-solve-quiz').addEventListener('click', async () => {
  hideAlert();
  setLoading('btn-solve-quiz', true, 'Contacting AI...');
  const autoSubmit = document.getElementById('chk-quiz-auto-submit').checked;
  try {
    await sendToActiveTab({ action: 'solveQuizDirectly', autoSubmit });
    showAlert('info', 'AI solver started! Watch the status banner at the bottom of the Coursera page.');
  } catch (err) {
    showAlert('error', err.message);
  } finally {
    setLoading('btn-solve-quiz', false, 'Complete Current Quiz / Assignment');
  }
});

document.getElementById('btn-extract-questions').addEventListener('click', async () => {
  hideAlert();
  setLoading('btn-extract-questions', true, 'Extracting...');
  try {
    const { response } = await sendToActiveTab({ action: 'getSelection' });
    const data = response?.data || [];
    if (data.length === 0) {
      showAlert('error', 'No quiz questions found on this page.');
      document.getElementById('extracted-box').classList.add('hidden');
    } else {
      lastExtractedJson = JSON.stringify(data, null, 2);
      document.getElementById('extracted-pre').textContent = lastExtractedJson;
      document.getElementById('extracted-box').classList.remove('hidden');
    }
  } catch (err) {
    showAlert('error', err.message);
  } finally {
    setLoading('btn-extract-questions', false, 'Extract Questions (JSON)');
  }
});

document.getElementById('btn-copy-json').addEventListener('click', async (e) => {
  if (!lastExtractedJson) return;
  await navigator.clipboard.writeText(lastExtractedJson);
  e.target.textContent = 'Copied!';
  setTimeout(() => {
    e.target.textContent = 'Copy';
  }, 1500);
});

// ===== SYLLABUS NAVIGATOR =====

function renderSyllabus(syllabus) {
  document.getElementById('stat-lectures').textContent = String(syllabus.counts.lectures);
  document.getElementById('stat-readings').textContent = String(syllabus.counts.supplements);
  document.getElementById('stat-quizzes').textContent = String(syllabus.counts.assessments);
  document.getElementById('syllabus-summary').classList.remove('hidden');

  const list = document.getElementById('syllabus-list');
  list.innerHTML = '';

  const assessments = syllabus.items.filter((item) => item.category === 'assessment');
  const displayItems = assessments.length > 0 ? assessments : syllabus.items.slice(0, 25);

  if (displayItems.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = 'No course items found.';
    list.appendChild(empty);
  } else {
    for (const item of displayItems) {
      const row = document.createElement('div');
      row.className = 'syllabus-item';

      const info = document.createElement('div');
      info.className = 'syllabus-item-info';

      const title = document.createElement('span');
      title.className = 'syllabus-item-title';
      title.textContent = item.name;
      title.title = item.name;

      const meta = document.createElement('span');
      meta.className = 'syllabus-item-meta';
      meta.textContent = `${item.typeName}${item.isLocked ? ' · Locked' : ''}`;

      info.appendChild(title);
      info.appendChild(meta);

      const openBtn = document.createElement('button');
      openBtn.className = 'btn btn-outline btn-sm';
      openBtn.textContent = 'Open';
      openBtn.addEventListener('click', async () => {
        const tab = await getActiveCourseraTab();
        if (tab) {
          chrome.tabs.update(tab.id, { url: item.url });
        } else {
          chrome.tabs.create({ url: item.url });
        }
      });

      row.appendChild(info);
      row.appendChild(openBtn);
      list.appendChild(row);
    }
  }

  list.classList.remove('hidden');
}

document.getElementById('btn-load-syllabus').addEventListener('click', async () => {
  hideAlert();
  setLoading('btn-load-syllabus', true, 'Loading Syllabus...');
  try {
    const { response } = await sendToActiveTab({ action: 'getSyllabus' });
    if (!response?.success) {
      throw new Error(response?.error || 'Could not load syllabus.');
    }
    renderSyllabus(response.syllabus);
  } catch (err) {
    showAlert('error', err.message);
  } finally {
    setLoading('btn-load-syllabus', false, 'Refresh Course Syllabus');
  }
});

document.getElementById('btn-apply-pasted-json').addEventListener('click', async () => {
  hideAlert();
  const rawJson = document.getElementById('input-paste-json').value.trim();
  if (!rawJson) {
    showAlert('error', 'Paste a JSON array of answers first.');
    return;
  }
  const autoSubmit = document.getElementById('chk-quiz-auto-submit').checked;
  setLoading('btn-apply-pasted-json', true, 'Applying...');
  try {
    const { response } = await sendToActiveTab({
      action: 'applyRawJsonAnswers',
      rawJson,
      autoSubmit,
    });
    if (response?.success) {
      showAlert(
        'success',
        response.submitted
          ? `Applied ${response.applied} answer(s) & submitted!`
          : `Applied ${response.applied} answer(s)!`
      );
    } else {
      showAlert('error', response?.error || 'Could not apply pasted JSON.');
    }
  } catch (err) {
    showAlert('error', err.message);
  } finally {
    setLoading('btn-apply-pasted-json', false, 'Apply Pasted JSON Answers');
  }
});

// ===== SETTINGS =====

function countKeys(raw) {
  return Array.from(
    new Set(
      String(raw || '')
        .split(/[\n,;]+/)
        .map((k) => k.trim())
        .filter(Boolean)
    )
  ).length;
}

function updateKeyCountBadges() {
  const gCount = countKeys(document.getElementById('input-api-key').value);
  const qCount = countKeys(document.getElementById('input-groq-key').value);
  document.getElementById('lbl-gemini-key-count').textContent = `(${gCount} key${gCount === 1 ? '' : 's'} · 1 per line)`;
  document.getElementById('lbl-groq-key-count').textContent = `(${qCount} key${qCount === 1 ? '' : 's'} · 1 per line)`;
}

function refreshPoolStatus() {
  chrome.runtime.sendMessage({ action: 'getPoolStatus' }, (res) => {
    if (chrome.runtime.lastError || !res?.ok || !res?.status) return;
    const s = res.status;
    const gActive = Math.max(0, s.geminiTotal - s.geminiCooling);
    const qActive = Math.max(0, s.groqTotal - s.groqCooling);
    document.getElementById('lbl-pool-status').textContent =
      `Gemini ${gActive}/${s.geminiTotal} · Groq ${qActive}/${s.groqTotal} · Cached ${s.cacheCount}`;
  });
}

function toggleProviderPanels(provider) {
  document.getElementById('settings-auto').classList.toggle('hidden', provider !== 'auto');
  document.getElementById('settings-ollama').classList.toggle('hidden', provider !== 'ollama');
  document.getElementById('settings-manual').classList.toggle('hidden', provider !== 'manual');
  document
    .getElementById('settings-gemini')
    .classList.toggle('hidden', provider !== 'gemini' && provider !== 'auto');
  document
    .getElementById('settings-groq')
    .classList.toggle('hidden', provider !== 'groq' && provider !== 'auto');
  document.getElementById('settings-custom').classList.toggle('hidden', provider !== 'custom');
}

function getSelectedModel() {
  const select = document.getElementById('select-model');
  if (select.value === 'custom') {
    return document.getElementById('input-custom-model').value.trim() || 'gemini-2.5-flash';
  }
  return select.value;
}

function updateActiveModelLabel({ provider, geminiModel, groqModel, ollamaModel, customModel }) {
  const label =
    provider === 'auto'
      ? 'Auto (Multi-Key + No-Key)'
      : provider === 'pollinations'
      ? 'Free Keyless Cloud AI'
      : provider === 'ollama'
      ? `Ollama: ${ollamaModel || 'auto-detect'}`
      : provider === 'manual'
      ? 'No-Key Prompt Bridge'
      : provider === 'groq'
      ? `Groq: ${groqModel || 'llama-3.3-70b-versatile'}`
      : provider === 'custom'
      ? `Custom: ${customModel || '--'}`
      : geminiModel || 'gemini-2.5-flash';
  document.getElementById('lbl-active-model').textContent = label;
}

function loadSettings() {
  chrome.storage.local.get(
    [
      'aiProvider',
      'userApiKey',
      'geminiModel',
      'autoFallbackGemini',
      'autoCascadeProviders',
      'groqApiKey',
      'groqModel',
      'ollamaModel',
      'customEndpoint',
      'customApiKey',
      'customModel',
    ],
    (data) => {
      const provider = data.aiProvider || 'auto';
      document.getElementById('select-provider').value = provider;
      toggleProviderPanels(provider);

      if (data.userApiKey) {
        document.getElementById('input-api-key').value = data.userApiKey;
      }

      const model = (data.geminiModel || 'gemini-2.5-flash').trim();
      const select = document.getElementById('select-model');
      const customInput = document.getElementById('input-custom-model');

      if (PRESET_MODELS.has(model)) {
        select.value = model;
        customInput.classList.add('hidden');
      } else {
        select.value = 'custom';
        customInput.value = model;
        customInput.classList.remove('hidden');
      }

      document.getElementById('chk-auto-fallback').checked = data.autoFallbackGemini !== false;
      document.getElementById('chk-auto-cascade').checked = data.autoCascadeProviders !== false;
      if (data.groqApiKey) document.getElementById('input-groq-key').value = data.groqApiKey;
      if (data.groqModel) document.getElementById('input-groq-model').value = data.groqModel;
      if (data.ollamaModel) document.getElementById('input-ollama-model').value = data.ollamaModel;
      if (data.customEndpoint) document.getElementById('input-custom-endpoint').value = data.customEndpoint;
      if (data.customApiKey) document.getElementById('input-custom-api-key').value = data.customApiKey;
      if (data.customModel) document.getElementById('input-custom-provider-model').value = data.customModel;

      updateKeyCountBadges();
      refreshPoolStatus();
      updateActiveModelLabel({
        provider,
        geminiModel: model,
        groqModel: data.groqModel,
        ollamaModel: data.ollamaModel,
        customModel: data.customModel,
      });
    }
  );
}

document.getElementById('input-api-key').addEventListener('input', updateKeyCountBadges);
document.getElementById('input-groq-key').addEventListener('input', updateKeyCountBadges);

document.getElementById('select-provider').addEventListener('change', (e) => {
  toggleProviderPanels(e.target.value);
});

document.getElementById('select-model').addEventListener('change', (e) => {
  const customInput = document.getElementById('input-custom-model');
  customInput.classList.toggle('hidden', e.target.value !== 'custom');
});

document.getElementById('btn-toggle-key').addEventListener('click', (e) => {
  const geminiBox = document.getElementById('input-api-key');
  const groqBox = document.getElementById('input-groq-key');
  const isMasked = geminiBox.classList.toggle('masked');
  groqBox.classList.toggle('masked', isMasked);
  e.target.textContent = isMasked ? 'Show Keys' : 'Hide Keys';
});

document.getElementById('btn-reset-pool').addEventListener('click', () => {
  chrome.runtime.sendMessage({ action: 'resetPoolAndCache' }, () => {
    if (chrome.runtime.lastError) return;
    refreshPoolStatus();
    showAlert('success', 'Reset all key cooldowns and answer cache.');
  });
});

document.getElementById('btn-save-settings').addEventListener('click', () => {
  const aiProvider = document.getElementById('select-provider').value;
  const userApiKey = document.getElementById('input-api-key').value.trim();
  const geminiModel = getSelectedModel();
  const autoFallbackGemini = document.getElementById('chk-auto-fallback').checked;
  const autoCascadeProviders = document.getElementById('chk-auto-cascade').checked;
  const groqApiKey = document.getElementById('input-groq-key').value.trim();
  const groqModel = document.getElementById('input-groq-model').value.trim() || 'llama-3.3-70b-versatile';
  const ollamaModel = document.getElementById('input-ollama-model').value.trim();
  const customEndpoint = document.getElementById('input-custom-endpoint').value.trim();
  const customApiKey = document.getElementById('input-custom-api-key').value.trim();
  const customModel = document.getElementById('input-custom-provider-model').value.trim();

  chrome.storage.local.set(
    {
      aiProvider,
      userApiKey,
      geminiModel,
      autoFallbackGemini,
      autoCascadeProviders,
      groqApiKey,
      groqModel,
      ollamaModel,
      customEndpoint,
      customApiKey,
      customModel,
    },
    () => {
      updateKeyCountBadges();
      refreshPoolStatus();
      updateActiveModelLabel({
        provider: aiProvider,
        geminiModel,
        groqModel,
        ollamaModel,
        customModel,
      });
      const status = document.getElementById('settings-status');
      status.textContent = 'Saved!';
      setTimeout(() => {
        status.textContent = '';
      }, 2000);
    }
  );
});

document.getElementById('btn-test-key').addEventListener('click', () => {
  hideAlert();
  setLoading('btn-test-key', true, 'Testing...');
  const provider = document.getElementById('select-provider').value;

  let payload;
  if (provider === 'ollama') {
    payload = {
      action: 'testGeminiKey',
      provider,
      model: document.getElementById('input-ollama-model').value.trim(),
    };
  } else if (provider === 'manual' || provider === 'pollinations') {
    payload = {
      action: 'testGeminiKey',
      provider,
    };
  } else if (provider === 'auto') {
    payload = {
      action: 'testGeminiKey',
      provider: 'auto',
      apiKey: document.getElementById('input-api-key').value.trim(),
      groqApiKey: document.getElementById('input-groq-key').value.trim(),
      model: getSelectedModel(),
      groqModel: document.getElementById('input-groq-model').value.trim() || 'llama-3.3-70b-versatile',
      autoFallback: document.getElementById('chk-auto-fallback').checked,
    };
  } else if (provider === 'groq') {
    payload = {
      action: 'testGeminiKey',
      provider,
      apiKey: document.getElementById('input-groq-key').value.trim(),
      model: document.getElementById('input-groq-model').value.trim() || 'llama-3.3-70b-versatile',
    };
  } else if (provider === 'custom') {
    payload = {
      action: 'testGeminiKey',
      provider,
      endpoint: document.getElementById('input-custom-endpoint').value.trim(),
      apiKey: document.getElementById('input-custom-api-key').value.trim(),
      model: document.getElementById('input-custom-provider-model').value.trim(),
    };
  } else {
    payload = {
      action: 'testGeminiKey',
      provider: 'gemini',
      apiKey: document.getElementById('input-api-key').value.trim(),
      model: getSelectedModel(),
      autoFallback: document.getElementById('chk-auto-fallback').checked,
    };
  }

  chrome.runtime.sendMessage(payload, (res) => {
    setLoading('btn-test-key', false, 'Test Pool');
    refreshPoolStatus();
    if (chrome.runtime.lastError) {
      showAlert('error', chrome.runtime.lastError.message);
      return;
    }
    if (res?.ok) {
      showAlert('success', `Connected to ${res.model} successfully!`);
    } else {
      showAlert('error', res?.error || 'Connection test failed.');
    }
  });
});

// ===== NAVIGATION & RUNTIME UPDATES =====

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    hideAlert();
    switchTab(tab.dataset.tab);
  });
});

document.getElementById('btn-refresh').addEventListener('click', () => {
  hideAlert();
  loadContext();
});

document.getElementById('btn-open-coursera').addEventListener('click', () => {
  chrome.tabs.create({ url: 'https://www.coursera.org/' });
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.action === 'fullCourseStateUpdate' && message.state) {
    updateFullCourseUI(message.state);
    if (message.state.phase === 'done') {
      showAlert('success', message.state.message);
    } else if (message.state.phase === 'paused') {
      showAlert('warning', message.state.message);
    } else if (message.state.phase === 'stopped') {
      showAlert('info', message.state.message);
    } else if (message.state.phase === 'error') {
      showAlert('error', message.state.message);
    }
    return;
  }

  if (message.action === 'progressUpdate') {
    const fcBox = document.getElementById('full-course-progress');
    if (!fcBox.classList.contains('hidden')) return;

    updateBulkProgressUI(message);
    if (message.status === 'done') {
      showAlert('success', message.message || 'Course media completed!');
      setTimeout(async () => {
        const tab = await getActiveCourseraTab();
        if (tab) chrome.tabs.reload(tab.id);
      }, 2000);
    } else if (message.status === 'stopped') {
      showAlert('info', message.message || 'Bulk run stopped.');
    } else if (message.status === 'error') {
      showAlert('error', message.message || 'Bulk run failed.');
    }
  }
});

// Initialize
loadSettings();
loadContext();
