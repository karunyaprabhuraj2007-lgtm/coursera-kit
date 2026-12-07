/**
 * Coursera Full Kit — Background Service Worker
 * Handles Gemini AI quiz-solving requests, API key checks, and Full-Course Auto Mode orchestration.
 */

const DEFAULT_MODEL = 'gemini-2.5-flash';
const DEFAULT_GROQ_MODEL = 'llama-3.3-70b-versatile';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';
const POLLINATIONS_ENDPOINT = 'https://text.pollinations.ai/openai';
const POLLINATIONS_MODELS = ['openai-fast', 'openai'];
const GEMINI_FALLBACK_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-3-flash-preview',
];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchWithTimeout(url, options = {}, timeoutMs = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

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

const CONTENT_SCRIPT_FILES = [
  'src/content/banner.js',
  'src/content/coursera-api.js',
  'src/content/quiz-solver.js',
  'src/content/main.js',
];

async function ensureContentScriptsInjected(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['src/content/intercept.js'],
      world: 'MAIN',
    });
  } catch (_) {
    // Ignore MAIN-world injection failures on non-matching pages
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: CONTENT_SCRIPT_FILES,
  });
}

function rawSendTabMessage(tabId, payload) {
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

async function sendTabMessage(tabId, payload) {
  try {
    return await rawSendTabMessage(tabId, payload);
  } catch (err) {
    if (/receiving end does not exist|could not establish connection/i.test(err?.message)) {
      await ensureContentScriptsInjected(tabId);
      await sleep(200);
      return rawSendTabMessage(tabId, payload);
    }
    throw err;
  }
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

async function runFullCourseMode({
  tabId,
  courseInput,
  autoSubmit = true,
  quizzesOnly = false,
  continueOnBlock = true,
}) {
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
      if (activeTabId) {
        const existingTab = await chrome.tabs.get(activeTabId).catch(() => null);
        if (!existingTab || /^(chrome|chrome-extension|devtools|about):/i.test(existingTab.url || '')) {
          activeTabId = await createTab(welcomeUrl);
          await updateFullCourseState({ tabId: activeTabId });
        }
      } else {
        activeTabId = await createTab(welcomeUrl);
        await updateFullCourseState({ tabId: activeTabId });
      }

      const currentTab = await chrome.tabs.get(activeTabId).catch(() => null);
      const alreadyInCourse =
        currentTab?.url &&
        new RegExp(`coursera\\.org\\/learn\\/${targetSlug.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}(?:\\/|$|\\?|#)`, 'i').test(
          currentTab.url
        );

      let ready = false;
      if (alreadyInCourse) {
        ready = await waitForContentReady(activeTabId, 6000);
      }
      if (!ready) {
        ready = await navigateAndWaitForContent(activeTabId, welcomeUrl);
      }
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
    let preCompletedQuizCount = 0;
    let resolvedSlug = targetSlug;

    if (quizzesOnly) {
      const quizRes = await sendTabMessage(activeTabId, { action: 'getQuizzesList' });
      if (fullCourseState.runId !== runId) return;
      if (!quizRes?.success) {
        throw new Error(quizRes?.error || 'Could not load course assessments.');
      }
      quizzes = quizRes.quizzes || [];
      preCompletedQuizCount = quizRes.alreadyCompletedCount || 0;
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
      preCompletedQuizCount = mediaRes.alreadyCompletedCount || 0;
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
      const doneMsg = preCompletedQuizCount
        ? `All ${preCompletedQuizCount} assessment/lab item(s) are already completed! Media: ${mediaCompleted}/${mediaTotal}.`
        : `Full Course Complete! Completed ${mediaCompleted}/${mediaTotal} videos & readings (no incomplete quizzes found).`;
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

    // Phase 2: Resolve exact live URLs from /home/assignments & skip any green-ticked items, then visit ONLY incomplete items
    if (gradesUrl) {
      await updateFullCourseState({
        phase: 'quizzes',
        message: 'Phase 2/2: Finding incomplete quizzes & live assignment links...',
      });
      const assignmentsReady = await navigateAndWaitForContent(activeTabId, gradesUrl).catch(
        () => false
      );
      if (assignmentsReady) {
        let liveLinks = {};
        const domCompletedSet = new Set();
        const linkDeadline = Date.now() + 8000;
        while (Date.now() < linkDeadline) {
          const linkRes = await sendTabMessage(activeTabId, { action: 'getDomItemLinks' }).catch(
            () => null
          );
          if (linkRes?.completedIds) {
            for (const id of linkRes.completedIds) domCompletedSet.add(id);
          }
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
        const beforeFilter = quizzes.length;
        quizzes = quizzes.filter((q) => !domCompletedSet.has(q.id));
        preCompletedQuizCount += beforeFilter - quizzes.length;
      }
    }

    if (quizzes.length === 0) {
      const doneMsg = `All ${preCompletedQuizCount} assessment/lab item(s) already have green ticks! Media: ${mediaCompleted}/${mediaTotal}.`;
      await updateFullCourseState({
        running: false,
        phase: 'done',
        quizzes: [],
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

    await updateFullCourseState({
      phase: 'quizzes',
      quizzes,
      message: preCompletedQuizCount
        ? `Skipped ${preCompletedQuizCount} completed item(s); starting ${quizzes.length} incomplete item(s)...`
        : `Phase 2/2: Starting ${quizzes.length} incomplete quiz/practical item(s)...`,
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

        const openTabsBefore = await chrome.tabs.query({}).catch(() => []);
        const preTabIds = new Set(openTabsBefore.map((t) => t.id));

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

          if (res?.status === 'solve_external_lab') {
            await updateFullCourseState({
              message: `Phase 2/2: Detecting & solving lab IDE for "${quiz.name}"...`,
            });
            res = await trySolveExternalOrFrameLab({
              mainTabId: activeTabId,
              preTabIds,
              quiz,
              instructions: res.instructions || '',
              autoSubmit: Boolean(autoSubmit),
            });
          }

          if (res?.status === 'verify_reload') {
            await updateFullCourseState({
              message: `Phase 2/2: Checking review / completion for "${quiz.name}"...`,
            });
            const reloaded = await navigateAndWaitForContent(activeTabId, quiz.url);
            if (reloaded) {
              await sleep(2500);
              const checkRes = await sendTabMessage(activeTabId, {
                action: 'checkCurrentItemCompleted',
              }).catch(() => ({ completed: false }));
              res = checkRes?.completed
                ? {
                    status: 'passed',
                    questionsCount: 0,
                    warning: `Completed & verified (${checkRes.source || 'verified'}).`,
                  }
                : {
                    status: 'submitted',
                    questionsCount: 0,
                    warning: 'Submitted & reviewed — moving to next module.',
                  };
            }
          }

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

      // Keep the orchestrated Coursera tab active in case a lab launch opened another tab
      chrome.tabs.update(activeTabId, { active: true }, () => {
        void chrome.runtime.lastError;
      });

      const isConfirmedDone =
        outcome.status === 'passed' ||
        outcome.status === 'submitted' ||
        outcome.status === 'skipped';

      if (!isConfirmedDone) {
        if (continueOnBlock) {
          await updateFullCourseState({
            message: `Skipped blocked item ${i + 1}/${quizzes.length} ("${quiz.name}") — continuing to next...`,
          });
          await sendTabMessage(activeTabId, {
            action: 'showBanner',
            text: `Could not auto-submit "${quiz.name}" — continuing to next item.`,
            type: 'warning',
            autoHideMs: 4500,
          }).catch(() => {});
          await sleep(1600);
          continue;
        }
        const pauseMsg = `Paused at ${i + 1}/${quizzes.length} ("${quiz.name}"): ${
          outcome.reason || 'Assignment not yet passed or submitted.'
        }`;
        await updateFullCourseState({
          running: false,
          phase: 'paused',
          quizIndex: i,
          message: pauseMsg,
        });
        await sendTabMessage(activeTabId, {
          action: 'showBanner',
          text: `${pauseMsg} Complete/submit it, then restart to continue.`,
          type: 'warning',
          autoHideMs: 9000,
        }).catch(() => {});
        return;
      }

      await updateFullCourseState({
        message: `Verified (${
          outcome.status === 'passed' ? 'Green Tick / Passed' : outcome.status
        }): ${quiz.name} — moving to next...`,
      });
      await sleep(1800);
    }

    const solvedCount = fullCourseState.results.filter(
      (r) => r.status === 'passed' || r.status === 'submitted'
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

  const response = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig,
      }),
    },
    25000
  );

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

function parseKeyList(raw) {
  const list = String(raw || '')
    .split(/[\n,;]+/)
    .map((k) => k.trim())
    .filter(Boolean);
  return Array.from(new Set(list));
}

function keyFingerprint(provider, key, model) {
  const tail = String(key || '').slice(-10);
  return `${provider}:${tail}:${model || 'default'}`;
}

function parseCooldownMs(errorMessage) {
  const msg = String(errorMessage || '');
  const hourMatch = msg.match(/(\d+(?:\.\d+)?)\s*h/i);
  const minMatch = msg.match(/(\d+(?:\.\d+)?)\s*m(?!s)/i);
  const secMatch = msg.match(/(\d+(?:\.\d+)?)\s*s/i);
  if (hourMatch || minMatch || secMatch) {
    const h = hourMatch ? parseFloat(hourMatch[1]) * 3600000 : 0;
    const m = minMatch ? parseFloat(minMatch[1]) * 60000 : 0;
    const s = secMatch ? parseFloat(secMatch[1]) * 1000 : 0;
    return Math.max(15000, Math.min(24 * 3600000, Math.round(h + m + s)));
  }
  if (/per\s*day|daily|free_tier_requests/i.test(msg)) {
    return 6 * 3600000;
  }
  return 65000;
}

async function loadKeyCooldowns() {
  const { keyCooldowns = {} } = await chrome.storage.local.get(['keyCooldowns']);
  const now = Date.now();
  const active = {};
  let changed = false;
  for (const [k, until] of Object.entries(keyCooldowns)) {
    if (until > now) active[k] = until;
    else changed = true;
  }
  if (changed) {
    await chrome.storage.local.set({ keyCooldowns: active }).catch(() => {});
  }
  return active;
}

async function markKeyCooldown(provider, key, model, errorMessage) {
  const active = await loadKeyCooldowns();
  active[keyFingerprint(provider, key, model)] = Date.now() + parseCooldownMs(errorMessage);
  await chrome.storage.local.set({ keyCooldowns: active }).catch(() => {});
}

async function nextRoundRobinStart(poolName, length) {
  if (length <= 1) return 0;
  const { keyPointers = {} } = await chrome.storage.local.get(['keyPointers']);
  const idx = (keyPointers[poolName] || 0) % length;
  keyPointers[poolName] = (idx + 1) % length;
  await chrome.storage.local.set({ keyPointers }).catch(() => {});
  return idx;
}

function buildQuestionCacheKey(q) {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const opts = Array.isArray(q.options) ? q.options.map(norm).sort().join('||') : '';
  return `${norm(q.type)}|${norm(q.question)}|${opts}`;
}

async function lookupCachedAnswers(questionsArray) {
  const { aiAnswerCache = {} } = await chrome.storage.local.get(['aiAnswerCache']);
  const cached = [];
  const missing = [];
  for (const q of questionsArray) {
    const key = buildQuestionCacheKey(q);
    const hit = aiAnswerCache[key];
    if (hit && Array.isArray(hit) && hit.length > 0) {
      cached.push({ questionNumber: q.questionNumber, correctOptions: hit });
    } else {
      missing.push(q);
    }
  }
  return { cached, missing };
}

async function storeCachedAnswers(questionsArray, answersArray) {
  if (!Array.isArray(answersArray) || answersArray.length === 0) return;
  const { aiAnswerCache = {} } = await chrome.storage.local.get(['aiAnswerCache']);
  const qByNum = new Map(questionsArray.map((q) => [q.questionNumber, q]));

  for (const ans of answersArray) {
    const q = qByNum.get(ans.questionNumber);
    if (q && Array.isArray(ans.correctOptions) && ans.correctOptions.length > 0) {
      aiAnswerCache[buildQuestionCacheKey(q)] = ans.correctOptions;
    }
  }

  // Keep cache bounded at 400 entries
  const keys = Object.keys(aiAnswerCache);
  if (keys.length > 400) {
    for (const k of keys.slice(0, keys.length - 400)) {
      delete aiAnswerCache[k];
    }
  }
  await chrome.storage.local.set({ aiAnswerCache }).catch(() => {});
}

async function callGeminiWithFallback({
  prompt,
  apiKeys,
  primaryModel,
  autoFallback = true,
  maxOutputTokens,
}) {
  const modelQueue = [primaryModel];
  if (autoFallback) {
    for (const m of GEMINI_FALLBACK_MODELS) {
      if (!modelQueue.includes(m)) modelQueue.push(m);
    }
  }

  const cooldowns = await loadKeyCooldowns();
  const startIdx = await nextRoundRobinStart('gemini', apiKeys.length);
  const rotatedKeys = apiKeys.map((_, i) => apiKeys[(startIdx + i) % apiKeys.length]);

  let lastError = null;
  let skippedAllCooldown = true;

  for (const model of modelQueue) {
    for (const apiKey of rotatedKeys) {
      const fp = keyFingerprint('gemini', apiKey, model);
      if (cooldowns[fp] && cooldowns[fp] > Date.now()) {
        continue;
      }
      skippedAllCooldown = false;
      try {
        return await callGemini({ prompt, apiKey, model, maxOutputTokens });
      } catch (err) {
        lastError = err;
        if (err.isQuota) {
          await markKeyCooldown('gemini', apiKey, model, err.message);
          continue;
        }
        if (err.status === 404 || err.status === 400 || err.status === 403 || err.status === 401) {
          continue;
        }
        throw err;
      }
    }
  }

  if (skippedAllCooldown && !lastError) {
    throw new Error('All Gemini keys/models are currently on quota cooldown.');
  }
  throw lastError || new Error('All Gemini models/keys failed.');
}

async function callGroqWithPool({ apiKeys, model, prompt, maxTokens }) {
  const cooldowns = await loadKeyCooldowns();
  const startIdx = await nextRoundRobinStart('groq', apiKeys.length);
  const rotatedKeys = apiKeys.map((_, i) => apiKeys[(startIdx + i) % apiKeys.length]);

  let lastError = null;
  let skippedAllCooldown = true;

  for (const apiKey of rotatedKeys) {
    const fp = keyFingerprint('groq', apiKey, model);
    if (cooldowns[fp] && cooldowns[fp] > Date.now()) {
      continue;
    }
    skippedAllCooldown = false;
    try {
      return await callOpenAICompatible({
        endpoint: GROQ_ENDPOINT,
        apiKey,
        model,
        prompt,
        maxTokens,
      });
    } catch (err) {
      lastError = err;
      if (isQuotaError(0, err.message) || /429|rate|limit/i.test(err.message)) {
        await markKeyCooldown('groq', apiKey, model, err.message);
        continue;
      }
      if (/401|403|invalid/i.test(err.message)) {
        continue;
      }
      throw err;
    }
  }

  if (skippedAllCooldown && !lastError) {
    throw new Error('All Groq keys are currently on cooldown.');
  }
  throw lastError || new Error('All Groq keys failed.');
}

async function callOpenAICompatible({ endpoint, apiKey, model, prompt, maxTokens, extraBody }) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const body = {
    model,
    temperature: 0.1,
    messages: [{ role: 'user', content: prompt }],
    ...extraBody,
  };
  if (maxTokens) body.max_tokens = maxTokens;

  const response = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    },
    25000
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const msg = data?.error?.message || `AI API HTTP ${response.status}`;
    throw new Error(msg);
  }

  const msgObj = data?.choices?.[0]?.message;
  const text = msgObj?.content || msgObj?.reasoning;
  if (!text) {
    throw new Error('AI API returned an empty response.');
  }

  return { text, modelUsed: model };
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
      const res = await fetchWithTimeout(`${base}/api/tags`, {}, 3000);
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

  const response = await fetchWithTimeout(
    `${discovered.base}/v1/chat/completions`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    30000
  );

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
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await callOpenAICompatible({
          endpoint: POLLINATIONS_ENDPOINT,
          apiKey: '',
          model,
          prompt,
          maxTokens,
          extraBody: { seed: Math.floor(Math.random() * 1000000) },
        });
        return { text: res.text, modelUsed: `Free Cloud AI (${model})` };
      } catch (err) {
        lastErr = err;
        if (attempt === 0) await sleep(1500);
      }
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
    'autoCascadeProviders',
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
  const autoCascade =
    overrides.autoCascade !== undefined
      ? Boolean(overrides.autoCascade)
      : stored.autoCascadeProviders !== false;

  return {
    provider,
    apiKeys: parseKeyList(overrides.apiKey ?? stored.userApiKey),
    geminiModel: (overrides.model ?? stored.geminiModel ?? DEFAULT_MODEL).trim() || DEFAULT_MODEL,
    autoFallback,
    autoCascade,
    groqApiKeys: parseKeyList(
      overrides.groqApiKey ?? (provider === 'groq' ? overrides.apiKey : undefined) ?? stored.groqApiKey
    ),
    groqModel: (overrides.groqModel ?? (provider === 'groq' ? overrides.model : undefined) ?? stored.groqModel ?? DEFAULT_GROQ_MODEL).trim() || DEFAULT_GROQ_MODEL,
    ollamaModel: (overrides.ollamaModel ?? (provider === 'ollama' ? overrides.model : undefined) ?? stored.ollamaModel ?? '').trim(),
    customEndpoint: (overrides.endpoint ?? stored.customEndpoint ?? '').trim(),
    customApiKey: (overrides.customApiKey ?? (provider === 'custom' ? overrides.apiKey : undefined) ?? stored.customApiKey ?? '').trim(),
    customModel: (overrides.customModel ?? (provider === 'custom' ? overrides.model : undefined) ?? stored.customModel ?? '').trim(),
  };
}

function stripCodeFences(rawText) {
  const txt = String(rawText || '').trim();
  const fenced = txt.match(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/);
  if (fenced?.[1]) return fenced[1].trim();
  return txt.replace(/^```[a-zA-Z0-9_-]*\s*/i, '').replace(/```$/i, '').trim();
}

async function runTextPrompt({ cfg, prompt }) {
  const errors = [];
  if (cfg.provider === 'manual') {
    throw new Error('Lab AI requires an automatic provider (Auto, Gemini, Groq, Ollama, or Free Cloud AI).');
  }

  const dispatchPrimary = async () => {
    if (cfg.provider === 'pollinations') {
      const { text, modelUsed } = await callKeylessPublicAI({ prompt });
      return { text, modelUsed };
    }
    if (cfg.provider === 'ollama') {
      const { text, modelUsed } = await callLocalOllama({ prompt, preferredModel: cfg.ollamaModel });
      return { text, modelUsed };
    }
    if (cfg.provider === 'groq') {
      if (!cfg.groqApiKeys?.length) throw new Error('Groq API key is missing.');
      const { text, modelUsed } = await callGroqWithPool({
        apiKeys: cfg.groqApiKeys,
        model: cfg.groqModel,
        prompt,
      });
      return { text, modelUsed };
    }
    if (cfg.provider === 'custom') {
      if (!cfg.customEndpoint || !cfg.customModel) {
        throw new Error('Custom AI endpoint and model are required.');
      }
      const { text, modelUsed } = await callOpenAICompatible({
        endpoint: cfg.customEndpoint,
        apiKey: cfg.customApiKey,
        model: cfg.customModel,
        prompt,
      });
      return { text, modelUsed };
    }
    if (cfg.provider === 'gemini') {
      if (!cfg.apiKeys?.length) throw new Error('Gemini API key is missing.');
      const { text, modelUsed } = await callGeminiWithFallback({
        prompt,
        apiKeys: cfg.apiKeys,
        primaryModel: cfg.geminiModel,
        autoFallback: cfg.autoFallback,
      });
      return { text, modelUsed };
    }
    if (cfg.apiKeys?.length > 0) {
      const { text, modelUsed } = await callGeminiWithFallback({
        prompt,
        apiKeys: cfg.apiKeys,
        primaryModel: cfg.geminiModel,
        autoFallback: cfg.autoFallback,
      });
      return { text, modelUsed };
    }
    throw new Error('No primary key configured.');
  };

  try {
    return await dispatchPrimary();
  } catch (err) {
    errors.push(err.message);
  }

  if (cfg.provider === 'auto' || cfg.autoCascade) {
    const runners = [];
    if (cfg.groqApiKeys?.length > 0 && cfg.provider !== 'groq') {
      runners.push(() =>
        callGroqWithPool({ apiKeys: cfg.groqApiKeys, model: cfg.groqModel, prompt })
      );
    }
    if (cfg.apiKeys?.length > 0 && cfg.provider !== 'gemini') {
      runners.push(() =>
        callGeminiWithFallback({
          prompt,
          apiKeys: cfg.apiKeys,
          primaryModel: cfg.geminiModel,
          autoFallback: cfg.autoFallback,
        })
      );
    }
    runners.push(() => callChromeBuiltinAI(prompt));
    runners.push(() => callLocalOllama({ prompt, preferredModel: cfg.ollamaModel }));
    runners.push(() => callKeylessPublicAI({ prompt }));

    for (const run of runners) {
      try {
        const res = await run();
        if (res?.text) return res;
      } catch (err) {
        errors.push(err.message);
      }
    }
  }

  throw new Error(errors.join(' | ') || 'AI code generation failed.');
}

async function generateLabCodeSolution({ fileName, starterCode, instructions }) {
  const cfg = await resolveAIConfig();
  const prompt = [
    'You are solving a Coursera graded programming lab.',
    fileName ? `Target file: ${fileName}` : '',
    'Instructions:',
    instructions || '(Complete the TODO methods cleanly and accurately.)',
    starterCode ? `\nCurrent file starter/template code:\n${starterCode}` : '',
    '\nReturn ONLY the complete, runnable, corrected source code for this file with no explanation and no markdown prose.',
  ]
    .filter(Boolean)
    .join('\n');

  const { text, modelUsed } = await runTextPrompt({ cfg, prompt });
  const code = stripCodeFences(text);
  if (!code) throw new Error('AI returned empty code.');
  return { code, modelUsed };
}

async function solveLabInTab(tabId, { instructions = '', autoSubmit = true } = {}) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['src/content/lab-helper.js'],
    });
  } catch (_) {
    // Ignore if already injected or cross-origin subframes handle themselves via manifest
  }
  await sleep(600);
  try {
    const res = await rawSendTabMessage(tabId, {
      action: 'solveLabFrame',
      instructions,
      autoSubmit,
    });
    if (res?.handled) return res;
  } catch (_) {
    // No frame with an editable lab editor responded
  }
  return null;
}

async function trySolveExternalOrFrameLab({
  mainTabId,
  preTabIds,
  quiz,
  instructions,
  autoSubmit,
}) {
  // 1. Wait briefly for iframe or newly opened lab tab (labs.coursera.org / vocareum.com) to mount
  await sleep(3200);

  // Check iframes inside main tab first
  const inlineRes = await solveLabInTab(mainTabId, { instructions, autoSubmit });
  if (inlineRes?.handled) {
    if (inlineRes.submitted) {
      await sleep(3500);
      return {
        status: 'submitted',
        questionsCount: 0,
        warning: inlineRes.message || 'Solved inline lab editor & submitted.',
      };
    }
    return {
      status: 'filled',
      questionsCount: 0,
      reason: inlineRes.message || 'Filled lab editor; manual Submit needed.',
    };
  }

  // 2. Check newly opened external lab tabs
  const allTabs = await chrome.tabs.query({}).catch(() => []);
  const newLabTabs = allTabs.filter(
    (t) =>
      !preTabIds.has(t.id) &&
      /labs\.coursera\.org|coursera-labs\.org|vocareum\.com|coursera\.org/i.test(t.url || '')
  );

  for (const labTab of newLabTabs) {
    await sleep(3500);
    const extRes = await solveLabInTab(labTab.id, { instructions, autoSubmit });
    if (extRes?.handled) {
      if (extRes.submitted) {
        await sleep(3500);
        return {
          status: 'submitted',
          questionsCount: 0,
          warning: extRes.message || 'Solved external lab tab & submitted.',
        };
      }
      return {
        status: 'filled',
        questionsCount: 0,
        reason: extRes.message || 'Filled external lab file; review/submit in lab tab.',
      };
    }
  }

  return {
    status: 'skipped',
    questionsCount: 0,
    reason:
      newLabTabs.length > 0
        ? `Opened external lab IDE ("${quiz.name}"); use the floating Lab AI button inside that tab if files require manual navigation.`
        : 'External lab workspace did not expose a single editable file.',
  };
}

async function solveViaBackupCascade({ cfg, prompt, errors }) {
  if (cfg.groqApiKeys?.length > 0 && cfg.provider !== 'groq') {
    try {
      const { text } = await callGroqWithPool({
        apiKeys: cfg.groqApiKeys,
        model: cfg.groqModel,
        prompt,
      });
      return parseJsonArrayFromModel(text);
    } catch (err) {
      errors.push(err.message);
    }
  }

  if (cfg.apiKeys?.length > 0 && cfg.provider !== 'gemini') {
    try {
      const { text } = await callGeminiWithFallback({
        prompt,
        apiKeys: cfg.apiKeys,
        primaryModel: cfg.geminiModel,
        autoFallback: cfg.autoFallback,
      });
      return parseJsonArrayFromModel(text);
    } catch (err) {
      errors.push(err.message);
    }
  }

  try {
    const { text } = await callChromeBuiltinAI(prompt);
    return parseJsonArrayFromModel(text);
  } catch (err) {
    errors.push(err.message);
  }

  try {
    const { text } = await callLocalOllama({ prompt, preferredModel: cfg.ollamaModel });
    return parseJsonArrayFromModel(text);
  } catch (err) {
    errors.push(err.message);
  }

  try {
    const { text } = await callKeylessPublicAI({ prompt });
    return parseJsonArrayFromModel(text);
  } catch (err) {
    errors.push(err.message);
  }

  return null;
}

async function getAIResponse(questionsArray, courseContext, instructionsContext, bypassCache = false) {
  let cached = new Array(questionsArray.length).fill(undefined);
  let missing = questionsArray.map((question, idx) => ({ idx, question }));

  if (!bypassCache) {
    const cacheRes = await lookupCachedAnswers(questionsArray);
    cached = cacheRes.cached;
    missing = cacheRes.missing;
    if (missing.length === 0) {
      return { answers: cached };
    }
  }

  const cfg = await resolveAIConfig();
  const prompt = buildQuizPrompt(missing, courseContext, instructionsContext);
  const fullPrompt =
    cached.length > 0 ? buildQuizPrompt(questionsArray, courseContext, instructionsContext) : prompt;

  const finalize = async (newAnswers) => {
    await storeCachedAnswers(missing, newAnswers);
    const merged = [...cached, ...newAnswers].sort(
      (a, b) => a.questionNumber - b.questionNumber
    );
    return { answers: merged };
  };

  if (cfg.provider === 'manual') {
    return { needManualPaste: true, prompt: fullPrompt, reason: 'No-Key Prompt Bridge selected.' };
  }

  const errors = [];

  if (cfg.provider === 'pollinations') {
    try {
      const { text } = await callKeylessPublicAI({ prompt });
      return finalize(parseJsonArrayFromModel(text));
    } catch (err) {
      errors.push(err.message);
    }
  } else if (cfg.provider === 'ollama') {
    try {
      const { text } = await callLocalOllama({ prompt, preferredModel: cfg.ollamaModel });
      return finalize(parseJsonArrayFromModel(text));
    } catch (err) {
      errors.push(err.message);
    }
  } else if (cfg.provider === 'groq') {
    try {
      if (!cfg.groqApiKeys?.length) throw new Error('Groq API key is missing.');
      const { text } = await callGroqWithPool({
        apiKeys: cfg.groqApiKeys,
        model: cfg.groqModel,
        prompt,
      });
      return finalize(parseJsonArrayFromModel(text));
    } catch (err) {
      errors.push(err.message);
    }
  } else if (cfg.provider === 'custom') {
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
      return finalize(parseJsonArrayFromModel(text));
    } catch (err) {
      errors.push(err.message);
    }
  } else if (cfg.provider === 'gemini') {
    try {
      if (!cfg.apiKeys?.length) throw new Error('Gemini API key is missing.');
      const { text } = await callGeminiWithFallback({
        prompt,
        apiKeys: cfg.apiKeys,
        primaryModel: cfg.geminiModel,
        autoFallback: cfg.autoFallback,
      });
      return finalize(parseJsonArrayFromModel(text));
    } catch (err) {
      errors.push(err.message);
    }
  } else {
    // Provider === 'auto'
    if (cfg.apiKeys?.length > 0) {
      try {
        const { text } = await callGeminiWithFallback({
          prompt,
          apiKeys: cfg.apiKeys,
          primaryModel: cfg.geminiModel,
          autoFallback: cfg.autoFallback,
        });
        return finalize(parseJsonArrayFromModel(text));
      } catch (err) {
        errors.push(err.message);
      }
    }
  }

  if (cfg.provider === 'auto' || cfg.autoCascade) {
    const cascaded = await solveViaBackupCascade({ cfg, prompt, errors });
    if (cascaded) return finalize(cascaded);
  }

  return {
    needManualPaste: true,
    prompt: fullPrompt,
    reason: errors[errors.length - 1] || 'All configured AI keys/backups unavailable — use No-Key Prompt Bridge.',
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
    if (cfg.apiKeys?.length > 0) {
      try {
        const { modelUsed } = await callGeminiWithFallback({
          prompt: 'Reply with OK',
          apiKeys: cfg.apiKeys,
          primaryModel: cfg.geminiModel,
          autoFallback: cfg.autoFallback,
          maxOutputTokens: 8,
        });
        return { ok: true, model: `Gemini (${modelUsed}) · ${cfg.apiKeys.length} key(s)` };
      } catch (_) {}
    }
    if (cfg.groqApiKeys?.length > 0) {
      try {
        const { modelUsed } = await callGroqWithPool({
          apiKeys: cfg.groqApiKeys,
          model: cfg.groqModel,
          prompt: 'Reply with OK',
          maxTokens: 8,
        });
        return { ok: true, model: `Groq (${modelUsed}) · ${cfg.groqApiKeys.length} key(s)` };
      } catch (_) {}
    }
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
    if (!cfg.groqApiKeys?.length) throw new Error('Please enter at least one Groq API key first.');
    const { modelUsed } = await callGroqWithPool({
      apiKeys: cfg.groqApiKeys,
      model: cfg.groqModel,
      prompt: 'Reply with OK',
      maxTokens: 8,
    });
    return { ok: true, model: `Groq (${modelUsed}) · ${cfg.groqApiKeys.length} key(s)` };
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
    throw new Error('Please enter at least one Gemini API key first.');
  }

  const { modelUsed } = await callGeminiWithFallback({
    prompt: 'Reply with OK',
    apiKeys: cfg.apiKeys,
    primaryModel: cfg.geminiModel,
    autoFallback: cfg.autoFallback,
    maxOutputTokens: 8,
  });
  return { ok: true, model: `Gemini (${modelUsed}) · ${cfg.apiKeys.length} key(s)` };
}

async function getPoolStatus() {
  const cfg = await resolveAIConfig();
  const cooldowns = await loadKeyCooldowns();
  const { aiAnswerCache = {} } = await chrome.storage.local.get(['aiAnswerCache']);
  const now = Date.now();

  let geminiCooling = 0;
  for (const key of cfg.apiKeys) {
    const fp = keyFingerprint('gemini', key, cfg.geminiModel);
    if (cooldowns[fp] && cooldowns[fp] > now) geminiCooling += 1;
  }

  let groqCooling = 0;
  for (const key of cfg.groqApiKeys) {
    const fp = keyFingerprint('groq', key, cfg.groqModel);
    if (cooldowns[fp] && cooldowns[fp] > now) groqCooling += 1;
  }

  return {
    geminiTotal: cfg.apiKeys.length,
    geminiCooling,
    groqTotal: cfg.groqApiKeys.length,
    groqCooling,
    cacheCount: Object.keys(aiAnswerCache).length,
  };
}

chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (request.action === 'fetchAIExplanation') {
    getAIResponse(
      request.questions || request.text,
      request.courseContext,
      request.instructionsContext,
      Boolean(request.bypassCache)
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

  if (request.action === 'solveLabCode') {
    generateLabCodeSolution({
      fileName: request.fileName,
      starterCode: request.starterCode,
      instructions: request.instructions,
    })
      .then((res) => sendResponse(res))
      .catch((error) => sendResponse({ error: error.message || 'Failed to generate lab code.' }));
    return true;
  }

  if (request.action === 'solveActiveLabTab' && request.tabId) {
    solveLabInTab(request.tabId, {
      instructions: request.instructions || '',
      autoSubmit: request.autoSubmit !== false,
    })
      .then((res) => {
        if (res?.handled) {
          sendResponse({ ok: true, ...res });
        } else {
          sendResponse({
            ok: false,
            error: 'No editable code editor (Monaco, CodeMirror, Ace, or textarea) found in this tab.',
          });
        }
      })
      .catch((err) => sendResponse({ ok: false, error: err.message }));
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

  if (request.action === 'getPoolStatus') {
    getPoolStatus()
      .then((status) => sendResponse({ ok: true, status }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (request.action === 'resetPoolAndCache') {
    chrome.storage.local.set({ keyCooldowns: {}, keyPointers: {}, aiAnswerCache: {} }, () => {
      sendResponse({ ok: true });
    });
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
      continueOnBlock: request.continueOnBlock !== false,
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

  if (request.action === 'ensureTabInjected' && request.tabId) {
    ensureContentScriptsInjected(request.tabId)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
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
      // Clear any stale running flag left in storage after an extension reload
      updateFullCourseState({
        running: false,
        stopRequested: false,
        phase: fullCourseState.phase === 'idle' ? 'stopped' : fullCourseState.phase,
        message: 'Stopped.',
      }).then(() => sendResponse({ success: true }));
      return true;
    }
    return false;
  }

  if (request.action === 'getFullCourseState') {
    if (fullCourseState.running || fullCourseState.phase !== 'idle') {
      sendResponse({ state: fullCourseState });
      return false;
    }
    chrome.storage.local.get(['fullCourseState'], async (data) => {
      const saved = data.fullCourseState || fullCourseState;
      if (saved.running) {
        // Service worker restarted / extension reloaded: clear stale running state
        const recovered = {
          ...saved,
          running: false,
          stopRequested: false,
          phase: 'stopped',
          message: 'Previous run ended on reload. Ready to start.',
        };
        fullCourseState = recovered;
        await chrome.storage.local.set({ fullCourseState: recovered }).catch(() => {});
        sendResponse({ state: recovered });
        return;
      }
      sendResponse({ state: saved });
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
