/**
 * Coursera Full Kit — Quiz & Assignment Scraper, DOM Applicator, and Auto-Submitter
 */
(function () {
  const root = (window.CourseraFullKit = window.CourseraFullKit || {});
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function normalizeText(str) {
    return String(str || '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function isVisible(el) {
    if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function findQuestionBlocks() {
    const primary = Array.from(
      document.querySelectorAll(
        '.css-1erl2aq, .css-12u8wr5, [data-testid="part-Submission_RichTextQuestion"]'
      )
    );
    if (primary.length > 0) return primary;

    // Resilient fallback: walk up from prompt nodes if Coursera renames CSS classes
    const prompts = document.querySelectorAll('[id^="prompt-"]');
    const seen = new Set();
    const fallbackBlocks = [];

    for (const prompt of prompts) {
      const container =
        prompt.closest('[data-testid^="part-"]') ||
        prompt.closest('[role="group"]') ||
        prompt.parentElement?.parentElement;
      if (container && !seen.has(container)) {
        seen.add(container);
        fallbackBlocks.push(container);
      }
    }
    return fallbackBlocks;
  }

  function scrapeAssessment() {
    const scraped = [];
    const questionBlocks = findQuestionBlocks();

    questionBlocks.forEach((block, index) => {
      const promptNode =
        block.querySelector('[id^="prompt-"] [data-testid="cml-viewer"]') ||
        block.querySelector('[id^="prompt-"]');
      if (!promptNode) return;

      const questionText = promptNode.innerText.trim();
      if (!questionText) return;

      const options = [];
      let questionType = 'unknown';

      const optionNodes = block.querySelectorAll('.rc-Option');
      if (optionNodes.length > 0) {
        optionNodes.forEach((opt) => {
          const textNode = opt.querySelector('[data-testid="cml-viewer"]') || opt.querySelector('label');
          const inputNode = opt.querySelector('input');

          if (textNode && inputNode) {
            options.push(textNode.innerText.trim());
            if (questionType === 'unknown') {
              questionType = inputNode.type === 'radio' ? 'single_answer' : 'multiple_answer';
            }
          }
        });
      } else {
        const slateEditor = block.querySelector('[data-slate-editor="true"]');
        const standardInput = block.querySelector(
          'input[type="text"], input:not([type="radio"]):not([type="checkbox"]), textarea'
        );

        if (slateEditor) {
          questionType = 'essay';
        } else if (standardInput) {
          questionType = 'text_input';
        }
      }

      scraped.push({
        questionNumber: index + 1,
        type: questionType,
        question: questionText,
        options,
      });
    });

    return scraped;
  }

  function setNativeInputValue(element, value) {
    const proto =
      element.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) {
      descriptor.set.call(element, value);
    } else {
      element.value = value;
    }
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function applyAnswersToDOM(correctAnswers) {
    if (!Array.isArray(correctAnswers)) return 0;

    const questionBlocks = findQuestionBlocks();
    let appliedCount = 0;

    questionBlocks.forEach((block, index) => {
      const currentNumber = index + 1;
      const answerData = correctAnswers.find((q) => q.questionNumber === currentNumber);
      if (
        !answerData ||
        !Array.isArray(answerData.correctOptions) ||
        answerData.correctOptions.length === 0
      ) {
        return;
      }

      const optionNodes = block.querySelectorAll('.rc-Option');
      if (optionNodes.length > 0) {
        const exactTargets = new Set(answerData.correctOptions.map((s) => String(s).trim()));
        const normalizedTargets = new Set(answerData.correctOptions.map(normalizeText));

        let matchedAnyExact = false;
        optionNodes.forEach((opt) => {
          const textNode = opt.querySelector('[data-testid="cml-viewer"]') || opt.querySelector('label');
          if (textNode && exactTargets.has(textNode.innerText.trim())) {
            matchedAnyExact = true;
          }
        });

        optionNodes.forEach((opt) => {
          const textNode = opt.querySelector('[data-testid="cml-viewer"]') || opt.querySelector('label');
          const inputNode = opt.querySelector('input');
          if (!textNode || !inputNode) return;

          const optionText = textNode.innerText.trim();
          const shouldSelect = matchedAnyExact
            ? exactTargets.has(optionText)
            : normalizedTargets.has(normalizeText(optionText));

          if (shouldSelect && !inputNode.checked) {
            inputNode.click();
            appliedCount += 1;
          } else if (!shouldSelect && inputNode.checked && inputNode.type === 'checkbox') {
            inputNode.click();
          }
        });
      } else {
        const textInputNode = block.querySelector(
          'input[type="text"], input:not([type="radio"]):not([type="checkbox"]), textarea, [data-slate-editor="true"]'
        );
        if (!textInputNode) return;

        const textToType = String(answerData.correctOptions[0]);
        if (textInputNode.hasAttribute('contenteditable')) {
          textInputNode.focus();
          setTimeout(() => {
            document.execCommand('selectAll', false, null);
            document.execCommand('insertText', false, textToType);
          }, 50);
          appliedCount += 1;
        } else {
          setNativeInputValue(textInputNode, textToType);
          appliedCount += 1;
        }
      }
    });

    return appliedCount;
  }

  function findStartButton() {
    const scope = document.querySelector('main, [role="main"]') || document.body;
    if (!scope) return null;

    const testIdBtn = scope.querySelector(
      '[data-testid="start-attempt-button"], [data-testid="resume-attempt-button"], [data-testid="retry-attempt-button"]'
    );
    if (isVisible(testIdBtn)) return testIdBtn;

    const candidates = Array.from(scope.querySelectorAll('button, a[role="button"]'));
    const startPatterns = [
      /^start\s*(assignment|quiz|exam|assessment)?$/i,
      /^resume(\s*(assignment|quiz|exam))?$/i,
      /^try\s*again$/i,
      /^retake(\s*(assignment|quiz|exam))?$/i,
      /^open\s*assessment$/i,
      /^continue$/i,
    ];

    return (
      candidates.find((btn) => {
        if (!isVisible(btn)) return false;
        const txt = normalizeText(btn.innerText);
        return startPatterns.some((re) => re.test(txt));
      }) || null
    );
  }

  function checkHonorCodeBoxes() {
    const checkboxes = Array.from(document.querySelectorAll('input[type="checkbox"]'));
    let checkedAny = false;

    for (const cb of checkboxes) {
      if (cb.closest('.rc-Option')) continue; // Never touch quiz answer checkboxes
      if (cb.checked) continue;

      const labelText = normalizeText(
        cb.closest('label')?.innerText || cb.parentElement?.innerText || cb.getAttribute('aria-label')
      );
      if (
        /honor|agree|understand|own work|acknowledge|terms|attest/.test(labelText) ||
        cb.closest('[data-testid*="honor"], [data-testid*="agreement"]')
      ) {
        cb.click();
        checkedAny = true;
      }
    }
    return checkedAny;
  }

  function findMarkCompleteButton() {
    const scope = document.querySelector('main, [role="main"]') || document.body;
    if (!scope) return null;

    const testIdBtn = scope.querySelector('[data-testid="mark-complete-button"]');
    if (isVisible(testIdBtn)) return testIdBtn;

    const buttons = Array.from(scope.querySelectorAll('button'));
    return (
      buttons.find((btn) => {
        if (!isVisible(btn)) return false;
        const txt = normalizeText(btn.innerText);
        return /^mark\s*(as\s*)?complete(d)?$/i.test(txt);
      }) || null
    );
  }

  function detectExternalLabOrUpload() {
    const scope = document.querySelector('main, [role="main"]') || document.body;
    if (!scope) return null;

    if (scope.querySelector('input[type="file"]')) {
      return 'File upload assignment requires manual file submission.';
    }

    const labFrame = scope.querySelector(
      'iframe[src*="vocareum"], iframe[src*="jupyter"], iframe[src*="coursera-labs"], iframe[title*="Lab" i], [data-testid*="lti-launch"]'
    );
    if (labFrame) {
      return 'External cloud/coding lab runs in an external sandbox and requires manual completion.';
    }

    return null;
  }

  function findSubmitButton(scope = document) {
    const testIdMatch = scope.querySelector(
      '[data-testid="submit-button"], [data-testid="assignment-submit-button"]'
    );
    if (isVisible(testIdMatch)) return testIdMatch;

    const buttons = Array.from(scope.querySelectorAll('button'));
    const submitPatterns = [
      /^submit$/i,
      /^submit\s*(assignment|quiz|exam|answers)$/i,
      /^yes,\s*submit$/i,
      /^confirm(\s*submit)?$/i,
    ];

    return (
      buttons.find((btn) => {
        if (!isVisible(btn)) return false;
        const txt = normalizeText(btn.innerText);
        return submitPatterns.some((re) => re.test(txt));
      }) || null
    );
  }

  async function waitForQuestionsOrCover(timeoutMs = 12000) {
    const start = Date.now();
    let seenStartCount = 0;
    let seenCompleteCount = 0;
    let seenLabCount = 0;

    while (Date.now() - start < timeoutMs) {
      const blocks = findQuestionBlocks();
      if (blocks.length > 0) {
        return { state: 'questions', count: blocks.length };
      }

      const markBtn = findMarkCompleteButton();
      if (markBtn) {
        seenCompleteCount += 1;
        if (seenCompleteCount >= 2) {
          return { state: 'mark_complete', btn: markBtn };
        }
      } else {
        seenCompleteCount = 0;
      }

      const startBtn = findStartButton();
      if (startBtn) {
        seenStartCount += 1;
        if (seenStartCount >= 2) {
          return { state: 'cover', startBtn };
        }
      } else {
        seenStartCount = 0;
      }

      const manualReason = detectExternalLabOrUpload();
      if (manualReason) {
        seenLabCount += 1;
        if (seenLabCount >= 4) {
          return { state: 'manual_lab', reason: manualReason };
        }
      } else {
        seenLabCount = 0;
      }

      await sleep(450);
    }

    return { state: 'none' };
  }

  function requestAI(questions, courseContext) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        { action: 'fetchAIExplanation', questions, courseContext },
        (aiResponse) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message || 'Background worker error.'));
            return;
          }
          if (aiResponse?.error) {
            reject(new Error(aiResponse.error));
            return;
          }
          if (!aiResponse?.result) {
            reject(new Error('Unexpected empty response from AI.'));
            return;
          }
          resolve(aiResponse.result);
        }
      );
    });
  }

  async function submitQuizAttempt() {
    checkHonorCodeBoxes();
    await sleep(300);

    const submitBtn = findSubmitButton(document.querySelector('main, [role="main"]') || document);
    if (!submitBtn) {
      return { submitted: false, reason: 'Submit button not found on page.' };
    }

    submitBtn.click();
    await sleep(750);

    // Handle Coursera's confirmation dialog if one appears
    const dialog = document.querySelector('[role="dialog"]');
    if (dialog) {
      checkHonorCodeBoxes();
      await sleep(200);
      const confirmBtn = findSubmitButton(dialog);
      if (confirmBtn) {
        confirmBtn.click();
        await sleep(1800);
      }
    } else {
      await sleep(1500);
    }

    return { submitted: true };
  }

  async function solveCurrentQuiz(courseContext, { autoSubmit = false } = {}) {
    const questions = scrapeAssessment();
    if (!questions || questions.length === 0) {
      root.banner?.show('No quiz questions detected on this page.', 'error', 4500);
      return {
        success: false,
        error: 'No questions found. Open an active quiz or assignment attempt.',
      };
    }

    root.banner?.show(`Analyzing ${questions.length} question(s) with Gemini AI...`, 'info');

    try {
      const answers = await requestAI(questions, courseContext);
      const applied = applyAnswersToDOM(answers);
      await sleep(500);

      if (autoSubmit) {
        root.banner?.show(`Submitting ${questions.length} answered question(s)...`, 'info');
        const submitRes = await submitQuizAttempt();
        if (submitRes.submitted) {
          root.banner?.show(`Solved & submitted ${questions.length} question(s)!`, 'success', 4500);
          return { success: true, submitted: true, count: questions.length, applied, answers };
        }
        root.banner?.show(
          `Filled ${questions.length} question(s) (${submitRes.reason})`,
          'warning',
          5000
        );
        return {
          success: true,
          submitted: false,
          warning: submitRes.reason,
          count: questions.length,
          applied,
          answers,
        };
      }

      root.banner?.show(`Applied answers for ${questions.length} question(s)!`, 'success', 4500);
      return { success: true, submitted: false, count: questions.length, applied, answers };
    } catch (err) {
      root.banner?.show(err.message, 'error', 5500);
      return { success: false, error: err.message };
    }
  }

  async function processQuizForFullCourse({ autoSubmit = true, courseContext } = {}) {
    root.banner?.show('Full Course Mode: Waiting for assessment to load...', 'info');
    let ready = await waitForQuestionsOrCover(12000);

    if (ready.state === 'mark_complete' && ready.btn) {
      root.banner?.show('Full Course Mode: Marking practical item complete...', 'info');
      ready.btn.click();
      await sleep(1200);
      return { status: 'submitted', questionsCount: 0, warning: 'Marked complete via button.' };
    }

    if (ready.state === 'manual_lab') {
      return { status: 'skipped', reason: ready.reason };
    }

    if (ready.state === 'cover' && ready.startBtn) {
      root.banner?.show('Full Course Mode: Opening assessment attempt...', 'info');
      checkHonorCodeBoxes();
      ready.startBtn.click();
      await sleep(1200);
      ready = await waitForQuestionsOrCover(10000);
    }

    if (ready.state === 'mark_complete' && ready.btn) {
      ready.btn.click();
      await sleep(1200);
      return { status: 'submitted', questionsCount: 0 };
    }

    if (ready.state === 'manual_lab') {
      return { status: 'skipped', reason: ready.reason };
    }

    if (ready.state !== 'questions') {
      return {
        status: 'skipped',
        reason: 'No solvable quiz questions found (locked, peer/programming, or already graded).',
      };
    }

    const res = await solveCurrentQuiz(courseContext, { autoSubmit });
    if (!res.success) {
      return { status: 'error', reason: res.error || 'Failed to solve quiz.' };
    }

    return {
      status: res.submitted ? 'submitted' : 'filled',
      questionsCount: res.count,
      warning: res.warning || null,
    };
  }

  root.quiz = {
    scrapeAssessment,
    applyAnswersToDOM,
    solveCurrentQuiz,
    processQuizForFullCourse,
  };
})();
