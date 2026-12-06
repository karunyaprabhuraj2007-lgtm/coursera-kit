/**
 * Coursera Full Kit — Background Service Worker
 * Handles Gemini AI quiz-solving requests, API key checks, and Full-Course Auto Mode orchestration.
 */

const DEFAULT_MODEL = 'gemini-3-flash-preview';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let fullCourseState = {
  runId: null,
  running: false,
  stopRequested: false,
  tabId: null,
  courseSlug: null,
  autoSubmit: true,
  phase: 'idle',
  message: '',
  mediaCurrent: 0,
  mediaTotal: 0,
  quizzes: [],
  quizIndex: 0,
  results: [],
};

async function persistFullCourseState() {
  try {
    await chrome.storage.local.set({ fullCourseState });
  } catch (_) {
    // Ignore storage quota errors
  }
  try {
    chrome.runtime.sendMessage({ action: 'fullCourseStateUpdate', state: fullCourseState });
  } catch (_) {
    // Popup may be closed
  }
}

async function updateFullCourseState(patch) {
  fullCourseState = { ...fullCourseState, ...patch };
  await persistFullCourseState();
}

function sendTabMessage(tabId, payload) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, payload, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(response);
    });
  });
}

function waitForTabLoad(tabId, url, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve(); // Proceed to content ping even if SPA kept loading subresources
    }, timeoutMs);

    function onUpdated(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    }

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.update(tabId, { url }, () => {
      if (chrome.runtime.lastError && !settled) {
        settled = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        reject(new Error(chrome.runtime.lastError.message));
      }
    });
  });
}

async function navigateAndWaitForContent(tabId, url) {
  await waitForTabLoad(tabId, url);
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      const pong = await sendTabMessage(tabId, { action: 'pingContent' });
      if (pong?.ok) {
        await sleep(600);
        return true;
      }
    } catch (_) {
      // Content script not ready yet
    }
    await sleep(400);
  }
  return false;
}

function extractCourseSlug(input) {
  const trimmed = String(input || '').trim();
  if (!trimmed) return null;

  const learnMatch = trimmed.match(/coursera\.org\/learn\/([^/?#]+)/i);
  if (learnMatch?.[1]) return learnMatch[1];

  // Allow bare slug (e.g. "machine-learning")
  if (/^[a-z0-9-]+$/i.test(trimmed)) return trimmed;
  return null;
}

function createTab(url) {
  return new Promise((resolve, reject) => {
    chrome.tabs.create({ url, active: true }, (tab) => {
      if (chrome.runtime.lastError || !tab?.id) {
        reject(new Error(chrome.runtime.lastError?.message || 'Failed to open course tab.'));
        return;
      }
      resolve(tab.id);
    });
  });
}

async function runFullCourseMode({ tabId, courseInput, autoSubmit = true }) {
  if (fullCourseState.running) {
    throw new Error('Full Course Mode is already running.');
  }

  const { userApiKey } = await chrome.storage.local.get(['userApiKey']);
  if (!userApiKey || !userApiKey.trim()) {
    throw new Error(
      'Gemini API key is required for Full Course Mode to solve quizzes. Add your key in Settings first.'
    );
  }

  const targetSlug = extractCourseSlug(courseInput);
  if (courseInput && courseInput.trim() && !targetSlug) {
    throw new Error('Invalid Coursera course URL or slug. Use https://www.coursera.org/learn/<course-slug>.');
  }

  let activeTabId = tabId;
  const runId = Date.now();
  await updateFullCourseState({
    runId,
    running: true,
    stopRequested: false,
    tabId: activeTabId || null,
    courseSlug: targetSlug,
    gradesUrl: targetSlug ? `https://www.coursera.org/learn/${targetSlug}/home/assignments` : null,
    certificateUrl: 'https://www.coursera.org/accomplishments',
    autoSubmit: Boolean(autoSubmit),
    phase: 'media',
    message: targetSlug
      ? `Opening course "${targetSlug}"...`
      : 'Phase 1/2: Completing all videos & readings...',
    mediaCurrent: 0,
    mediaTotal: 0,
    quizzes: [],
    quizIndex: 0,
    results: [],
  });

  try {
    if (targetSlug) {
      const welcomeUrl = `https://www.coursera.org/learn/${targetSlug}/home/welcome`;
      if (!activeTabId) {
        activeTabId = await createTab(welcomeUrl);
        await updateFullCourseState({ tabId: activeTabId });
      }
      const ready = await navigateAndWaitForContent(activeTabId, welcomeUrl);
      if (!ready) {
        throw new Error('Course page did not load Coursera content script in time. Ensure you are signed in.');
      }
      await updateFullCourseState({
        message: 'Phase 1/2: Completing all videos & readings...',
      });
    }

    if (!activeTabId) {
      throw new Error('Open a Coursera course page or paste a Coursera course link first.');
    }

    // Phase 1: Complete all lectures, readings & completable widgets and gather assessments
    const mediaRes = await sendTabMessage(activeTabId, { action: 'runMediaAndGetQuizzes' });

    if (fullCourseState.runId !== runId) return;

    if (!mediaRes?.success) {
      throw new Error(mediaRes?.error || 'Failed during Phase 1 (videos & readings).');
    }

    if (fullCourseState.stopRequested || mediaRes.summary?.stopped) {
      await updateFullCourseState({
        running: false,
        phase: 'stopped',
        message: 'Full Course Mode stopped during media completion.',
      });
      return;
    }

    const quizzes = mediaRes.quizzes || [];
    const mediaTotal = mediaRes.summary?.total || 0;
    const mediaCompleted = mediaRes.summary?.completed || 0;

    const resolvedSlug = mediaRes.courseSlug || targetSlug;
    const gradesUrl = resolvedSlug
      ? `https://www.coursera.org/learn/${resolvedSlug}/home/assignments`
      : null;

    await updateFullCourseState({
      courseSlug: resolvedSlug,
      gradesUrl,
      certificateUrl: 'https://www.coursera.org/accomplishments',
      mediaCurrent: mediaCompleted,
      mediaTotal,
      quizzes,
      quizIndex: 0,
    });

    if (quizzes.length === 0) {
      const doneMsg = `Full Course Complete! Completed ${mediaCompleted}/${mediaTotal} videos & readings (no quizzes found).`;
      if (gradesUrl) {
        await navigateAndWaitForContent(activeTabId, gradesUrl).catch(() => {});
      }
      await updateFullCourseState({
        running: false,
        phase: 'done',
        message: doneMsg,
      });
      await sendTabMessage(activeTabId, {
        action: 'showBanner',
        text: doneMsg,
        type: 'success',
        autoHideMs: 6500,
      }).catch(() => {});
      return;
    }

    // Phase 2: Resolve exact live URLs from /home/assignments, then visit each assessment/lab
    if (gradesUrl) {
      await updateFullCourseState({
        phase: 'quizzes',
        message: 'Phase 2/2: Resolving live quiz & practical assignment links...',
      });
      const assignmentsReady = await navigateAndWaitForContent(activeTabId, gradesUrl).catch(
        () => false
      );
      if (assignmentsReady) {
        await sleep(1200);
        const linkRes = await sendTabMessage(activeTabId, { action: 'getDomItemLinks' }).catch(
          () => null
        );
        const liveLinks = linkRes?.links || {};
        for (const q of quizzes) {
          if (liveLinks[q.id]) {
            q.url = liveLinks[q.id];
          }
        }
      }
    }

    await updateFullCourseState({
      phase: 'quizzes',
      quizzes,
      message: `Phase 2/2: Starting ${quizzes.length} quiz/practical item(s)...`,
    });

    for (let i = 0; i < quizzes.length; i += 1) {
      if (fullCourseState.runId !== runId || fullCourseState.stopRequested) {
        await updateFullCourseState({
          running: false,
          phase: 'stopped',
          message: `Stopped after ${i} / ${quizzes.length} quizzes.`,
        });
        await sendTabMessage(activeTabId, {
          action: 'showBanner',
          text: fullCourseState.message,
          type: 'warning',
          autoHideMs: 5000,
        }).catch(() => {});
        return;
      }

      const quiz = quizzes[i];
      await updateFullCourseState({
        quizIndex: i,
        message: `Phase 2/2: Item ${i + 1}/${quizzes.length} — ${quiz.name}`,
      });

      const ready = await navigateAndWaitForContent(activeTabId, quiz.url);
      if (fullCourseState.runId !== runId || fullCourseState.stopRequested) {
        await updateFullCourseState({
          running: false,
          phase: 'stopped',
          message: `Stopped at item ${i + 1} / ${quizzes.length}.`,
        });
        return;
      }

      let outcome;
      if (!ready) {
        outcome = {
          id: quiz.id,
          name: quiz.name,
          url: quiz.url,
          status: 'error',
          reason: 'Page content script did not respond in time.',
        };
      } else {
        await sendTabMessage(activeTabId, {
          action: 'showBanner',
          text: `Full Course Mode (${i + 1}/${quizzes.length}): ${quiz.name}`,
          type: 'info',
        }).catch(() => {});

        try {
          const res = await sendTabMessage(activeTabId, {
            action: 'processQuizPageForAutoMode',
            autoSubmit: Boolean(autoSubmit),
          });
          outcome = {
            id: quiz.id,
            name: quiz.name,
            url: quiz.url,
            status: res?.status || 'error',
            reason: res?.reason || res?.warning || '',
            questionsCount: res?.questionsCount || 0,
          };
        } catch (err) {
          outcome = {
            id: quiz.id,
            name: quiz.name,
            url: quiz.url,
            status: 'error',
            reason: err.message,
          };
        }
      }

      await updateFullCourseState({
        results: [...fullCourseState.results, outcome],
      });

      await sleep(1400);
    }

    const solvedCount = fullCourseState.results.filter(
      (r) => r.status === 'submitted' || r.status === 'filled'
    ).length;
    const skippedCount = fullCourseState.results.filter((r) => r.status === 'skipped').length;
    const finalMsg = `Full Course Complete! Media: ${mediaCompleted}/${mediaTotal} · Assessments/Labs: ${solvedCount}/${quizzes.length}${
      skippedCount ? ` (${skippedCount} manual/skipped)` : ''
    }`;

    if (gradesUrl) {
      await updateFullCourseState({ message: 'Opening Grades & Certificate status...' });
      await navigateAndWaitForContent(activeTabId, gradesUrl).catch(() => {});
    }

    await updateFullCourseState({
      running: false,
      phase: 'done',
      quizIndex: quizzes.length,
      message: finalMsg,
    });

    await sendTabMessage(activeTabId, {
      action: 'showBanner',
      text: finalMsg,
      type: 'success',
      autoHideMs: 8500,
    }).catch(() => {});
  } catch (err) {
    await updateFullCourseState({
      running: false,
      phase: 'error',
      message: err.message || 'Full Course Mode encountered an error.',
    });
    if (activeTabId) {
      await sendTabMessage(activeTabId, {
        action: 'showBanner',
        text: fullCourseState.message,
        type: 'error',
        autoHideMs: 6000,
      }).catch(() => {});
    }
  }
}

// ===== GEMINI AI HELPERS =====

function buildQuizPrompt(questionsArray, courseContext, instructionsContext) {
  const contextLine = courseContext?.courseSlug
    ? `Course context: "${courseContext.courseSlug}"\n`
    : '';
  const instructionsBlock = instructionsContext
    ? `\nASSIGNMENT / PAGE CONTEXT:\n${String(instructionsContext).slice(0, 3000)}\n`
    : '';

  return `You are an expert subject-matter assistant helping solve a Coursera quiz or practical assignment.
${contextLine}${instructionsBlock}Evaluate the JSON array of questions/fields below and provide accurate, complete answers.

INPUT QUESTIONS:
${JSON.stringify(questionsArray, null, 2)}

STRICT OUTPUT RULES:
1. Respond ONLY with a valid JSON array. Do not include markdown fences, commentary, or extra keys.
2. Each object in the array must have exactly:
   - "questionNumber": integer matching the input
   - "correctOptions": array of strings
3. For "single_answer" and "multiple_answer":
   - Every string in "correctOptions" MUST be an exact character-for-character match from the input "options" array.
   - Include only 1 option for "single_answer", and all correct options for "multiple_answer".
4. For "text_input":
   - Provide a concise, exact, direct answer as a single string inside "correctOptions".
5. For "essay":
   - Provide a clear, thorough, well-structured response (3-5 sentences or meeting prompt requirements) as a single string inside "correctOptions".

EXAMPLE OUTPUT:
[
  { "questionNumber": 1, "correctOptions": ["Exact matching option text"] },
  { "questionNumber": 2, "correctOptions": ["Concise direct answer"] }
]`;
}

function parseJsonArrayFromModel(rawText) {
  const cleaned = String(rawText || '')
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();

  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) return parsed;
  } catch (_) {
    const start = cleaned.indexOf('[');
    const end = cleaned.lastIndexOf(']');
    if (start !== -1 && end > start) {
      const parsed = JSON.parse(cleaned.slice(start, end + 1));
      if (Array.isArray(parsed)) return parsed;
    }
  }
  throw new Error('Model returned an invalid JSON array.');
}

async function callGemini({ prompt, apiKey, model }) {
  const resolvedModel = (model && model.trim()) || DEFAULT_MODEL;
  const endpoint = `${GEMINI_API_BASE}/${encodeURIComponent(resolvedModel)}:generateContent`;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
      },
    }),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const msg = data?.error?.message || `Gemini API HTTP ${response.status}`;
    throw new Error(msg);
  }

  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    throw new Error('Gemini API returned an empty response.');
  }

  return text;
}

async function getAIResponse(questionsArray, courseContext, instructionsContext) {
  const storageData = await chrome.storage.local.get(['userApiKey', 'geminiModel']);
  const apiKey = storageData.userApiKey?.trim();
  const model = storageData.geminiModel?.trim() || DEFAULT_MODEL;

  if (!apiKey) {
    throw new Error('Gemini API key is missing. Add it in the Settings tab first.');
  }

  const prompt = buildQuizPrompt(questionsArray, courseContext, instructionsContext);
  const rawText = await callGemini({ prompt, apiKey, model });
  return parseJsonArrayFromModel(rawText);
}

async function testApiConnection(providedKey, providedModel) {
  const storageData = await chrome.storage.local.get(['userApiKey', 'geminiModel']);
  const apiKey = (providedKey ?? storageData.userApiKey ?? '').trim();
  const model = (providedModel ?? storageData.geminiModel ?? DEFAULT_MODEL).trim() || DEFAULT_MODEL;

  if (!apiKey) {
    throw new Error('Please enter a Gemini API key first.');
  }

  const endpoint = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: 'Reply with OK' }] }],
      generationConfig: { maxOutputTokens: 8, temperature: 0 },
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data?.error?.message || `HTTP ${response.status}`);
  }

  return { ok: true, model };
}

chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (request.action === 'fetchAIExplanation') {
    getAIResponse(
      request.questions || request.text,
      request.courseContext,
      request.instructionsContext
    )
      .then((result) => sendResponse({ result }))
      .catch((error) => sendResponse({ error: error.message || 'Failed to fetch AI response.' }));
    return true;
  }

  if (request.action === 'testGeminiKey') {
    testApiConnection(request.apiKey, request.model)
      .then((res) => sendResponse(res))
      .catch((error) => sendResponse({ ok: false, error: error.message || 'Connection test failed.' }));
    return true;
  }

  if (request.action === 'startFullCourseMode') {
    if (fullCourseState.running) {
      sendResponse({ success: false, error: 'Full Course Mode is already running.' });
      return false;
    }
    chrome.storage.local.get(['userApiKey'], (data) => {
      if (!data.userApiKey || !data.userApiKey.trim()) {
        sendResponse({
          success: false,
          error: 'Gemini API key is missing. Add it in the Settings tab before starting Full Course Mode.',
        });
        return;
      }
      runFullCourseMode({
        tabId: request.tabId,
        courseInput: request.courseInput,
        autoSubmit: request.autoSubmit !== false,
      });
      sendResponse({ success: true });
    });
    return true;
  }

  if (request.action === 'stopFullCourseMode') {
    if (fullCourseState.running) {
      updateFullCourseState({
        stopRequested: true,
        message: 'Stopping Full Course Mode after current step...',
      });
      if (fullCourseState.tabId) {
        sendTabMessage(fullCourseState.tabId, { action: 'stopBulkCompleted' }).catch(() => {});
      }
      sendResponse({ success: true });
    } else {
      sendResponse({ success: false, error: 'Full Course Mode is not running.' });
    }
    return false;
  }

  if (request.action === 'getFullCourseState') {
    if (fullCourseState.running || fullCourseState.phase !== 'idle') {
      sendResponse({ state: fullCourseState });
      return false;
    }
    chrome.storage.local.get(['fullCourseState'], (data) => {
      sendResponse({ state: data.fullCourseState || fullCourseState });
    });
    return true;
  }

  if (request.action === 'fullCourseMediaProgress') {
    if (fullCourseState.running && fullCourseState.phase === 'media') {
      updateFullCourseState({
        mediaCurrent: request.current || 0,
        mediaTotal: request.total || 0,
        message: `Phase 1/2: ${request.message || 'Completing videos & readings...'}`,
      });
    }
    return false;
  }

  return false;
});
