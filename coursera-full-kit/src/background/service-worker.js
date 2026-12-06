/**
 * Coursera Full Kit — Background Service Worker
 * Handles Gemini AI quiz-solving requests, API key checks, and Full-Course Auto Mode orchestration.
 */

const DEFAULT_MODEL = 'gemini-2.5-flash';
const DEFAULT_GROQ_MODEL = 'llama-3.3-70b-versatile';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';
const POLLINATIONS_ENDPOINT = 'https://text.pollinations.ai/openai';
const POLLINATIONS_MODELS = ['openai', 'mistral', 'deepseek'];
const GEMINI_FALLBACK_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-3-flash-preview',
];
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
    Promise.resolve(
      chrome.runtime.sendMessage({ action: 'fullCourseStateUpdate', state: fullCourseState })
    ).catch(() => {});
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

async function waitForContentReady(tabId, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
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

async function navigateAndWaitForContent(tabId, url) {
  await waitForTabLoad(tabId, url);
  return waitForContentReady(tabId, 10000);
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

async function runFullCourseMode({ tabId, courseInput, autoSubmit = true, quizzesOnly = false }) {
  if (fullCourseState.running) {
    throw new Error('Full Course Mode is already running.');
  }

  const keepAliveTimer = setInterval(() => {
    try {
      chrome.runtime.getPlatformInfo(() => {});
    } catch (_) {}
  }, 15000);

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
    phase: quizzesOnly ? 'quizzes' : 'media',
    message: targetSlug
      ? `Opening course "${targetSlug}"...`
      : quizzesOnly
      ? 'Phase 2/2: Loading all course quizzes & practical assignments...'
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

    // Phase 1: Complete lectures/readings (unless quizzesOnly) and gather assessment list
    let quizzes = [];
    let mediaTotal = 0;
    let mediaCompleted = 0;
    let resolvedSlug = targetSlug;

    if (quizzesOnly) {
      const quizRes = await sendTabMessage(activeTabId, { action: 'getQuizzesList' });
      if (fullCourseState.runId !== runId) return;
      if (!quizRes?.success) {
        throw new Error(quizRes?.error || 'Could not load course assessments.');
      }
      quizzes = quizRes.quizzes || [];
      resolvedSlug = quizRes.courseSlug || targetSlug;
    } else {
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

      quizzes = mediaRes.quizzes || [];
      mediaTotal = mediaRes.summary?.total || 0;
      mediaCompleted = mediaRes.summary?.completed || 0;
      resolvedSlug = mediaRes.courseSlug || targetSlug;
    }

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
        let liveLinks = {};
        const linkDeadline = Date.now() + 8000;
        while (Date.now() < linkDeadline) {
          const linkRes = await sendTabMessage(activeTabId, { action: 'getDomItemLinks' }).catch(
            () => null
          );
          if (linkRes?.links && Object.keys(linkRes.links).length > 0) {
            liveLinks = linkRes.links;
            break;
          }
          await sleep(500);
        }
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
          let res = await sendTabMessage(activeTabId, {
            action: 'processQuizPageForAutoMode',
            autoSubmit: Boolean(autoSubmit),
          }).catch(async (err) => {
            // If clicking "Start assignment" triggered a full-page reload to /attempt, wait for the new page and retry
            if (/port closed|receiving end does not exist|back\/forward cache/i.test(err?.message)) {
              await sleep(1000);
              const reloadedReady = await waitForContentReady(activeTabId, 12000);
              if (reloadedReady) {
                return sendTabMessage(activeTabId, {
                  action: 'processQuizPageForAutoMode',
                  autoSubmit: Boolean(autoSubmit),
                });
              }
            }
            throw err;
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
  } finally {
    clearInterval(keepAliveTimer);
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

function isQuotaError(status, message) {
  return (
    status === 429 ||
    /quota|rate.?limit|resource_exhausted|too many requests/i.test(String(message || ''))
  );
}

async function callGemini({ prompt, apiKey, model, maxOutputTokens }) {
  const resolvedModel = (model && model.trim()) || DEFAULT_MODEL;
  const endpoint = `${GEMINI_API_BASE}/${encodeURIComponent(resolvedModel)}:generateContent`;

  const generationConfig = { temperature: 0.1 };
  if (maxOutputTokens) {
    generationConfig.maxOutputTokens = maxOutputTokens;
  } else {
    generationConfig.responseMimeType = 'application/json';
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig,
    }),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const msg = data?.error?.message || `Gemini API HTTP ${response.status}`;
    const err = new Error(msg);
    err.status = response.status;
    err.isQuota = isQuotaError(response.status, msg);
    throw err;
  }

  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    throw new Error('Gemini API returned an empty response.');
  }

  return { text, modelUsed: resolvedModel };
}

async function callGeminiWithFallback({ prompt, apiKeys, primaryModel, autoFallback = true, maxOutputTokens }) {
  const modelQueue = [primaryModel];
  if (autoFallback) {
    for (const m of GEMINI_FALLBACK_MODELS) {
      if (!modelQueue.includes(m)) modelQueue.push(m);
    }
  }

  let lastError = null;
  for (const apiKey of apiKeys) {
    for (const model of modelQueue) {
      try {
        return await callGemini({ prompt, apiKey, model, maxOutputTokens });
      } catch (err) {
        lastError = err;
        if (!err.isQuota && err.status !== 404) {
          throw err;
        }
      }
    }
  }

  throw lastError || new Error('All Gemini models/keys failed.');
}

async function callOpenAICompatible({ endpoint, apiKey, model, prompt, maxTokens }) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const body = {
    model,
    temperature: 0.1,
    messages: [{ role: 'user', content: prompt }],
  };
  if (maxTokens) body.max_tokens = maxTokens;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const msg = data?.error?.message || `AI API HTTP ${response.status}`;
    throw new Error(msg);
  }

  const text = data?.choices?.[0]?.message?.content;
  if (!text) {
    throw new Error('AI API returned an empty response.');
  }

  return { text, modelUsed: model };
}

function parseKeyList(raw) {
  return String(raw || '')
    .split(/[\n,]+/)
    .map((k) => k.trim())
    .filter(Boolean);
}

async function callChromeBuiltinAI(prompt) {
  const api = self.LanguageModel || self.ai?.languageModel;
  if (!api) {
    throw new Error('Chrome Built-in AI is not available in this browser.');
  }
  const availability = api.availability ? await api.availability() : (await api.capabilities?.())?.available;
  if (availability === 'unavailable' || availability === 'no') {
    throw new Error('Chrome Built-in AI model is not downloaded.');
  }
  const session = await api.create({ temperature: 0.1 });
  try {
    const text = await session.prompt(prompt);
    return { text, modelUsed: 'Chrome Built-in AI' };
  } finally {
    session.destroy?.();
  }
}

async function discoverOllamaBaseAndModels() {
  const bases = ['http://127.0.0.1:11434', 'http://localhost:11434'];
  for (const base of bases) {
    try {
      const res = await fetch(`${base}/api/tags`);
      if (!res.ok) continue;
      const data = await res.json().catch(() => ({}));
      const models = (data.models || []).map((m) => m.name).filter(Boolean);
      return { base, models };
    } catch (_) {
      // Try next base
    }
  }
  return null;
}

async function callLocalOllama({ prompt, preferredModel, maxTokens }) {
  const discovered = await discoverOllamaBaseAndModels();
  if (!discovered || discovered.models.length === 0) {
    throw new Error('Local Ollama server is not running or has no models.');
  }

  const model =
    (preferredModel && discovered.models.find((m) => m === preferredModel || m.startsWith(preferredModel))) ||
    discovered.models.find((m) => /llama3|qwen|mistral|gemma/i.test(m)) ||
    discovered.models[0];

  const body = {
    model,
    temperature: 0.1,
    messages: [{ role: 'user', content: prompt }],
  };
  if (maxTokens) body.max_tokens = maxTokens;

  const response = await fetch(`${discovered.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (response.status === 403) {
    throw new Error('Ollama blocked extension origin (run with OLLAMA_ORIGINS="*").');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data?.error?.message || `Ollama HTTP ${response.status}`);
  }
  const text = data?.choices?.[0]?.message?.content;
  if (!text) throw new Error('Ollama returned an empty response.');
  return { text, modelUsed: `Ollama (${model})` };
}

async function callKeylessPublicAI({ prompt, maxTokens }) {
  let lastErr = null;
  for (const model of POLLINATIONS_MODELS) {
    try {
      const res = await callOpenAICompatible({
        endpoint: POLLINATIONS_ENDPOINT,
        apiKey: '',
        model,
        prompt,
        maxTokens,
      });
      return { text: res.text, modelUsed: `Free Cloud AI (${model})` };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Free keyless AI endpoint unavailable.');
}

async function resolveAIConfig(overrides = {}) {
  const stored = await chrome.storage.local.get([
    'aiProvider',
    'userApiKey',
    'geminiModel',
    'autoFallbackGemini',
    'groqApiKey',
    'groqModel',
    'ollamaModel',
    'customEndpoint',
    'customApiKey',
    'customModel',
  ]);

  const provider = overrides.provider || stored.aiProvider || 'auto';
  const autoFallback =
    overrides.autoFallback !== undefined
      ? Boolean(overrides.autoFallback)
      : stored.autoFallbackGemini !== false;

  return {
    provider,
    apiKeys: parseKeyList(overrides.apiKey ?? stored.userApiKey),
    geminiModel: (overrides.model ?? stored.geminiModel ?? DEFAULT_MODEL).trim() || DEFAULT_MODEL,
    autoFallback,
    groqApiKey: (overrides.groqApiKey ?? (provider === 'groq' ? overrides.apiKey : undefined) ?? stored.groqApiKey ?? '').trim(),
    groqModel: (overrides.groqModel ?? (provider === 'groq' ? overrides.model : undefined) ?? stored.groqModel ?? DEFAULT_GROQ_MODEL).trim() || DEFAULT_GROQ_MODEL,
    ollamaModel: (overrides.ollamaModel ?? (provider === 'ollama' ? overrides.model : undefined) ?? stored.ollamaModel ?? '').trim(),
    customEndpoint: (overrides.endpoint ?? stored.customEndpoint ?? '').trim(),
    customApiKey: (overrides.customApiKey ?? (provider === 'custom' ? overrides.apiKey : undefined) ?? stored.customApiKey ?? '').trim(),
    customModel: (overrides.customModel ?? (provider === 'custom' ? overrides.model : undefined) ?? stored.customModel ?? '').trim(),
  };
}

async function getAIResponse(questionsArray, courseContext, instructionsContext) {
  const cfg = await resolveAIConfig();
  const prompt = buildQuizPrompt(questionsArray, courseContext, instructionsContext);

  if (cfg.provider === 'manual') {
    return { needManualPaste: true, prompt, reason: 'No-Key Prompt Bridge selected.' };
  }

  if (cfg.provider === 'pollinations') {
    try {
      const { text } = await callKeylessPublicAI({ prompt });
      return { answers: parseJsonArrayFromModel(text) };
    } catch (err) {
      return { needManualPaste: true, prompt, reason: err.message };
    }
  }

  if (cfg.provider === 'ollama') {
    try {
      const { text } = await callLocalOllama({ prompt, preferredModel: cfg.ollamaModel });
      return { answers: parseJsonArrayFromModel(text) };
    } catch (err) {
      return { needManualPaste: true, prompt, reason: err.message };
    }
  }

  if (cfg.provider === 'groq') {
    try {
      if (!cfg.groqApiKey) throw new Error('Groq API key is missing.');
      const { text } = await callOpenAICompatible({
        endpoint: GROQ_ENDPOINT,
        apiKey: cfg.groqApiKey,
        model: cfg.groqModel,
        prompt,
      });
      return { answers: parseJsonArrayFromModel(text) };
    } catch (err) {
      return { needManualPaste: true, prompt, reason: err.message };
    }
  }

  if (cfg.provider === 'custom') {
    try {
      if (!cfg.customEndpoint || !cfg.customModel) {
        throw new Error('Custom AI endpoint and model are required.');
      }
      const { text } = await callOpenAICompatible({
        endpoint: cfg.customEndpoint,
        apiKey: cfg.customApiKey,
        model: cfg.customModel,
        prompt,
      });
      return { answers: parseJsonArrayFromModel(text) };
    } catch (err) {
      return { needManualPaste: true, prompt, reason: err.message };
    }
  }

  if (cfg.provider === 'gemini') {
    try {
      if (!cfg.apiKeys || cfg.apiKeys.length === 0) {
        throw new Error('Gemini API key is missing.');
      }
      const { text } = await callGeminiWithFallback({
        prompt,
        apiKeys: cfg.apiKeys,
        primaryModel: cfg.geminiModel,
        autoFallback: cfg.autoFallback,
      });
      return { answers: parseJsonArrayFromModel(text) };
    } catch (err) {
      return { needManualPaste: true, prompt, reason: err.message };
    }
  }

  // Provider === 'auto' (No API Key required): optional saved key -> Chrome Built-in AI -> Local Ollama -> Manual Prompt Bridge
  const errors = [];
  if (cfg.apiKeys?.length > 0) {
    try {
      const { text } = await callGeminiWithFallback({
        prompt,
        apiKeys: cfg.apiKeys,
        primaryModel: cfg.geminiModel,
        autoFallback: cfg.autoFallback,
      });
      return { answers: parseJsonArrayFromModel(text) };
    } catch (err) {
      errors.push(err.message);
    }
  }

  if (cfg.groqApiKey) {
    try {
      const { text } = await callOpenAICompatible({
        endpoint: GROQ_ENDPOINT,
        apiKey: cfg.groqApiKey,
        model: cfg.groqModel,
        prompt,
      });
      return { answers: parseJsonArrayFromModel(text) };
    } catch (err) {
      errors.push(err.message);
    }
  }

  try {
    const { text } = await callChromeBuiltinAI(prompt);
    return { answers: parseJsonArrayFromModel(text) };
  } catch (err) {
    errors.push(err.message);
  }

  try {
    const { text } = await callLocalOllama({ prompt, preferredModel: cfg.ollamaModel });
    return { answers: parseJsonArrayFromModel(text) };
  } catch (err) {
    errors.push(err.message);
  }

  try {
    const { text } = await callKeylessPublicAI({ prompt });
    return { answers: parseJsonArrayFromModel(text) };
  } catch (err) {
    errors.push(err.message);
  }

  return {
    needManualPaste: true,
    prompt,
    reason: errors[errors.length - 1] || 'No automatic local/cloud AI active — use No-Key Prompt Bridge.',
  };
}

async function testApiConnection(overrides = {}) {
  const cfg = await resolveAIConfig(overrides);

  if (cfg.provider === 'manual') {
    return { ok: true, model: 'No-Key Prompt Bridge (Always Ready)' };
  }

  if (cfg.provider === 'ollama') {
    const { modelUsed } = await callLocalOllama({
      prompt: 'Reply with OK',
      preferredModel: cfg.ollamaModel,
      maxTokens: 8,
    });
    return { ok: true, model: modelUsed };
  }

  if (cfg.provider === 'pollinations') {
    const { modelUsed } = await callKeylessPublicAI({ prompt: 'Reply with OK', maxTokens: 8 });
    return { ok: true, model: modelUsed };
  }

  if (cfg.provider === 'auto') {
    try {
      const { modelUsed } = await callChromeBuiltinAI('Reply with OK');
      return { ok: true, model: modelUsed };
    } catch (_) {}
    try {
      const { modelUsed } = await callLocalOllama({
        prompt: 'Reply with OK',
        preferredModel: cfg.ollamaModel,
        maxTokens: 8,
      });
      return { ok: true, model: modelUsed };
    } catch (_) {}
    if (cfg.apiKeys?.length > 0) {
      try {
        const { modelUsed } = await callGeminiWithFallback({
          prompt: 'Reply with OK',
          apiKeys: cfg.apiKeys,
          primaryModel: cfg.geminiModel,
          autoFallback: cfg.autoFallback,
          maxOutputTokens: 8,
        });
        return { ok: true, model: `Gemini (${modelUsed})` };
      } catch (_) {}
    }
    try {
      const { modelUsed } = await callKeylessPublicAI({ prompt: 'Reply with OK', maxTokens: 8 });
      return { ok: true, model: modelUsed };
    } catch (_) {}
    return {
      ok: true,
      model: 'No-Key Prompt Bridge Ready',
    };
  }

  if (cfg.provider === 'groq') {
    if (!cfg.groqApiKey) throw new Error('Please enter a Groq API key first.');
    const { modelUsed } = await callOpenAICompatible({
      endpoint: GROQ_ENDPOINT,
      apiKey: cfg.groqApiKey,
      model: cfg.groqModel,
      prompt: 'Reply with OK',
      maxTokens: 8,
    });
    return { ok: true, model: `Groq (${modelUsed})` };
  }

  if (cfg.provider === 'custom') {
    if (!cfg.customEndpoint || !cfg.customModel) {
      throw new Error('Enter both custom endpoint URL and model name first.');
    }
    const { modelUsed } = await callOpenAICompatible({
      endpoint: cfg.customEndpoint,
      apiKey: cfg.customApiKey,
      model: cfg.customModel,
      prompt: 'Reply with OK',
      maxTokens: 8,
    });
    return { ok: true, model: `Custom (${modelUsed})` };
  }

  if (!cfg.apiKeys || cfg.apiKeys.length === 0) {
    throw new Error('Please enter a Gemini API key first.');
  }

  const { modelUsed } = await callGeminiWithFallback({
    prompt: 'Reply with OK',
    apiKeys: cfg.apiKeys,
    primaryModel: cfg.geminiModel,
    autoFallback: cfg.autoFallback,
    maxOutputTokens: 8,
  });
  return { ok: true, model: `Gemini (${modelUsed})` };
}

chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (request.action === 'fetchAIExplanation') {
    getAIResponse(
      request.questions || request.text,
      request.courseContext,
      request.instructionsContext
    )
      .then((res) => {
        if (res?.needManualPaste) {
          sendResponse({ needManualPaste: true, prompt: res.prompt, reason: res.reason });
        } else {
          sendResponse({ result: res.answers || res });
        }
      })
      .catch((error) => sendResponse({ error: error.message || 'Failed to fetch AI response.' }));
    return true;
  }

  if (request.action === 'testGeminiKey') {
    testApiConnection({
      provider: request.provider,
      apiKey: request.apiKey,
      model: request.model,
      endpoint: request.endpoint,
      autoFallback: request.autoFallback,
    })
      .then((res) => sendResponse(res))
      .catch((error) => sendResponse({ ok: false, error: error.message || 'Connection test failed.' }));
    return true;
  }

  if (request.action === 'startFullCourseMode') {
    if (fullCourseState.running) {
      sendResponse({ success: false, error: 'Full Course Mode is already running.' });
      return false;
    }
    runFullCourseMode({
      tabId: request.tabId,
      courseInput: request.courseInput,
      autoSubmit: request.autoSubmit !== false,
      quizzesOnly: Boolean(request.quizzesOnly),
    }).catch((err) => {
      updateFullCourseState({
        running: false,
        phase: 'error',
        message: err?.message || 'Full Course Mode failed.',
      });
    });
    sendResponse({ success: true });
    return false;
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
