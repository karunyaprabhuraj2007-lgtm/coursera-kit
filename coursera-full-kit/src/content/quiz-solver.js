/**
 * Coursera Full Kit — Quiz & Assignment Scraper + DOM Answer Applicator
 */
(function () {
  const root = (window.CourseraFullKit = window.CourseraFullKit || {});

  function normalizeText(str) {
    return String(str || '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function findQuestionBlocks() {
    const primary = Array.from(
      document.querySelectorAll(
        '.css-1erl2aq, .css-12u8wr5, [data-testid="part-Submission_RichTextQuestion"]'
      )
    );
    if (primary.length > 0) return primary;

    // Resilient fallback: walk up from prompt nodes if Coursera renames hashed CSS classes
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
      if (!answerData || !Array.isArray(answerData.correctOptions) || answerData.correctOptions.length === 0) {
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

  function solveCurrentQuiz(courseContext) {
    return new Promise((resolve) => {
      const questions = scrapeAssessment();
      if (!questions || questions.length === 0) {
        root.banner?.show('No quiz questions detected on this page.', 'error', 4500);
        resolve({ success: false, error: 'No questions found. Open an active quiz or assignment attempt.' });
        return;
      }

      root.banner?.show(`Analyzing ${questions.length} question(s) with Gemini AI...`, 'info');

      chrome.runtime.sendMessage(
        { action: 'fetchAIExplanation', questions, courseContext },
        (aiResponse) => {
          if (chrome.runtime.lastError) {
            const msg = chrome.runtime.lastError.message || 'Background worker error.';
            root.banner?.show(msg, 'error', 5000);
            resolve({ success: false, error: msg });
            return;
          }

          if (aiResponse?.error) {
            root.banner?.show(aiResponse.error, 'error', 5500);
            resolve({ success: false, error: aiResponse.error });
            return;
          }

          if (aiResponse?.result) {
            const applied = applyAnswersToDOM(aiResponse.result);
            const msg = `Applied answers for ${questions.length} question(s)!`;
            root.banner?.show(msg, 'success', 4500);
            resolve({ success: true, count: questions.length, applied, answers: aiResponse.result });
            return;
          }

          root.banner?.show('Unexpected empty response from AI.', 'error', 4500);
          resolve({ success: false, error: 'Unexpected empty response from AI.' });
        }
      );
    });
  }

  root.quiz = {
    scrapeAssessment,
    applyAnswersToDOM,
    solveCurrentQuiz,
  };
})();
