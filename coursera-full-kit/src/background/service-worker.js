/**
 * Coursera Full Kit — Background Service Worker
 * Handles Gemini AI quiz-solving requests and API key validation.
 */

const DEFAULT_MODEL = 'gemini-3-flash-preview';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

function buildQuizPrompt(questionsArray, courseContext) {
  const contextLine = courseContext?.courseSlug
    ? `Course context: "${courseContext.courseSlug}"\n`
    : '';

  return `You are an expert subject-matter assistant helping solve a Coursera assessment.
${contextLine}Evaluate the JSON array of questions below and provide the exact answers.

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
    // Fallback: extract outermost JSON array if extra text slipped in
    const start = cleaned.indexOf('[');
    const end = cleaned.lastIndexOf(']');
    if (start !== -1 && end > start) {
      const sliced = cleaned.slice(start, end + 1);
      const parsed = JSON.parse(sliced);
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

async function getAIResponse(questionsArray, courseContext) {
  const storageData = await chrome.storage.local.get(['userApiKey', 'geminiModel']);
  const apiKey = storageData.userApiKey?.trim();
  const model = storageData.geminiModel?.trim() || DEFAULT_MODEL;

  if (!apiKey) {
    throw new Error('Gemini API key is missing. Add it in the AI Settings tab first.');
  }

  const prompt = buildQuizPrompt(questionsArray, courseContext);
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
    getAIResponse(request.questions || request.text, request.courseContext)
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
});
