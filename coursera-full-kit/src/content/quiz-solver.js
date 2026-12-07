/**
 * Coursera Full Kit — Quiz & Practical Assignment Scraper, DOM Applicator, and Auto-Submitter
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

  function isElementShown(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isVisible(el) {
    if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    return isElementShown(el);
  }

  function getMainScope() {
    return document.querySelector('main, [role="main"]') || document.body;
  }

  function extractPageInstructions() {
    const scope = getMainScope();
    if (!scope) return '';
    const viewerNodes = Array.from(
      scope.querySelectorAll('[data-testid="assignment-instructions"], [data-testid="cml-viewer"]')
    );
    const combined = viewerNodes
      .map((n) => n.innerText?.trim())
      .filter(Boolean)
      .join('\n\n');
    const raw = combined || scope.innerText || '';
    return raw.replace(/\s+\n/g, '\n').trim().slice(0, 3500);
  }

  async function ensureSubmissionTabOpen() {
    const scope = getMainScope();
    if (!scope) return false;

    const tabs = Array.from(scope.querySelectorAll('[role="tab"], button, a'));
    const mySubTab = tabs.find((el) => {
      if (!isVisible(el)) return false;
      const txt = normalizeText(el.innerText);
      return txt === 'my submission' || txt === 'create submission' || txt === 'submission';
    });

    if (mySubTab && mySubTab.getAttribute('aria-selected') !== 'true') {
      mySubTab.click();
      await sleep(900);
      return true;
    }
    return false;
  }

  function findOptionNodes(block) {
    const rc = Array.from(block.querySelectorAll('.rc-Option'));
    if (rc.length > 0) return rc;

    return Array.from(block.querySelectorAll('label, [role="radio"], [role="checkbox"]')).filter(
      (el) =>
        Boolean(el.querySelector('input[type="radio"], input[type="checkbox"]')) ||
        el.hasAttribute('aria-checked')
    );
  }

  function inferFieldPrompt(field, block) {
    if (block) {
      const promptNode =
        block.querySelector('[id^="prompt-"] [data-testid="cml-viewer"]') ||
        block.querySelector('[id^="prompt-"]') ||
        block.querySelector('legend, label, [data-testid="cml-viewer"], h2, h3, h4, p');
      if (promptNode?.innerText?.trim()) return promptNode.innerText.trim();
    }

    if (field.id) {
      const explicitLabel = document.querySelector(`label[for="${CSS.escape(field.id)}"]`);
      if (explicitLabel?.innerText?.trim()) return explicitLabel.innerText.trim();
    }

    const parentLabel = field.closest('label');
    if (parentLabel?.innerText?.trim()) return parentLabel.innerText.trim();

    const aria = field.getAttribute('aria-label') || field.getAttribute('placeholder');
    if (aria?.trim()) return aria.trim();

    // Walk backward up to parent container to locate nearest prompt heading/paragraph
    let cursor = field.parentElement;
    for (let depth = 0; depth < 4 && cursor && cursor !== document.body; depth += 1) {
      const heading = cursor.querySelector(
        '[data-testid="cml-viewer"], legend, label, h2, h3, h4, p'
      );
      if (heading?.innerText?.trim()) return heading.innerText.trim();
      cursor = cursor.parentElement;
    }

    return field.type === 'url'
      ? 'Submission URL or link'
      : 'Practical assignment response';
  }

  function clickElement(el) {
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
      try {
        el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      } catch (_) {}
    }
    el.click();
  }

  function findStrictQuestionEntries() {
    const scope = getMainScope() || document;

    // Tier 1: Standard Coursera question containers (must contain an option, prompt, or non-helper input)
    const primaryBlocks = Array.from(
      document.querySelectorAll(
        '.css-1erl2aq, .css-12u8wr5, [data-testid^="part-Submission_"]'
      )
    ).filter((block) => {
      if (isIgnoredHelperInput(block)) return false;
      const hasQuizContent = Boolean(
        block.querySelector(
          '.rc-Option, [id^="prompt-"], [role="radiogroup"], [data-slate-editor="true"]'
        )
      );
      if (hasQuizContent) return true;
      // Only treat CSS-class block without prompt/options if it explicitly has part-Submission_
      return Boolean(block.matches('[data-testid^="part-Submission_"]'));
    });
    if (primaryBlocks.length > 0) {
      return primaryBlocks.map((block) => ({ block, directField: null }));
    }

    // Tier 2: Structural prompt/radiogroup containers (exclude sidebar/nav/coach)
    const seen = new Set();
    const tier2 = [];
    const anchors = scope.querySelectorAll('[id^="prompt-"], [role="radiogroup"]');
    for (const anchor of anchors) {
      if (isIgnoredHelperInput(anchor)) continue;
      const container =
        anchor.closest('[data-testid^="part-"]') ||
        anchor.closest('[role="group"]') ||
        anchor.closest('fieldset') ||
        anchor.parentElement?.parentElement;
      if (container && !seen.has(container) && !isIgnoredHelperInput(container)) {
        seen.add(container);
        tier2.push({ block: container, directField: null });
      }
    }
    if (tier2.length > 0) return tier2;

    // Tier 2b: Group visible radio inputs by `name` (handles CDS quizzes without .css-* or [id^="prompt-"])
    const radios = Array.from(scope.querySelectorAll('input[type="radio"]')).filter(
      (r) => !isIgnoredHelperInput(r) && !r.closest('[role="dialog"]')
    );
    if (radios.length > 0) {
      const byName = new Map();
      for (const r of radios) {
        const key = r.name || 'default';
        if (!byName.has(key)) byName.set(key, []);
        byName.get(key).push(r);
      }
      for (const group of byName.values()) {
        const first = group[0];
        const container =
          first.closest('[data-testid^="part-"], fieldset, [role="group"], [role="radiogroup"]') ||
          first.closest('div')?.parentElement?.parentElement;
        if (container && !seen.has(container)) {
          seen.add(container);
          tier2.push({ block: container, directField: null });
        }
      }
    }
    return tier2;
  }

  function isIgnoredHelperInput(el) {
    if (!el) return true;
    if (
      el.closest(
        'header, nav, aside, [role="search"], [role="banner"], [role="complementary"], [role="navigation"], #cfk-nokey-overlay'
      )
    ) {
      return true;
    }
    if (
      el.closest(
        '[data-testid*="coach" i], [class*="coach" i], [data-testid*="goal" i], [data-testid*="feedback" i], [data-testid*="chat" i], [data-testid*="sidebar" i]'
      )
    ) {
      return true;
    }
    const hint = normalizeText(
      el.getAttribute('aria-label') || el.getAttribute('placeholder') || ''
    );
    if (
      el.getAttribute('role') === 'searchbox' ||
      el.type === 'search' ||
      /search|ask\s*coach|help\s*me|message\s*coach|today.?s\s*goal/.test(hint)
    ) {
      return true;
    }
    return false;
  }

  function findQuestionEntries({ allowTier3 = true } = {}) {
    const strict = findStrictQuestionEntries();
    if (strict.length > 0) return strict;

    if (!allowTier3) return [];

    // Never fall back to generic form scraping while still on a Start/Cover/Lab screen
    if (findStartButton() || findMarkCompleteButton()) return [];

    const scope = getMainScope();
    if (!scope) return [];

    // Only use Tier 3 when an actual Submit / Preview button is visible on the page
    const hasSubmitControl = Boolean(findSubmitButton(document, { allowPreview: true }));
    if (!hasSubmitControl) return [];

    // Tier 3: Practical assignment / peer submission form fallback
    const rawFields = Array.from(
      scope.querySelectorAll(
        '[data-slate-editor="true"], [contenteditable="true"], textarea, input[type="text"], input[type="url"], input[type="number"], input:not([type])'
      )
    ).filter((el) => {
      if (!isVisible(el)) return false;
      if (isIgnoredHelperInput(el)) return false;
      if (el.parentElement?.closest('[contenteditable="true"]')) return false;
      return true;
    });

    const entries = [];
    const usedContainers = new Set();

    for (const field of rawFields) {
      const container =
        field.closest('[data-testid^="part-"], fieldset, [role="group"]') || field.parentElement;
      if (container && usedContainers.has(container)) continue;
      if (container) usedContainers.add(container);
      entries.push({ block: container || field, directField: field });
    }

    // Also include standalone fieldsets with radio/checkbox options
    const optionGroups = Array.from(scope.querySelectorAll('fieldset')).filter((fs) => {
      if (usedContainers.has(fs)) return false;
      return findOptionNodes(fs).length > 0;
    });
    for (const fs of optionGroups) {
      usedContainers.add(fs);
      entries.push({ block: fs, directField: null });
    }

    return entries;
  }

  function scrapeAssessment(options = {}) {
    const entries = findQuestionEntries(options);
    const scraped = [];

    entries.forEach(({ block, directField }, index) => {
      const optionNodes = findOptionNodes(block);
      const options = [];
      let questionType = 'unknown';

      if (optionNodes.length > 0) {
        optionNodes.forEach((opt) => {
          const textNode =
            opt.querySelector('[data-testid="cml-viewer"]') || opt.querySelector('label') || opt;
          const inputNode = opt.querySelector('input');
          const role = opt.getAttribute('role');

          if (textNode && (inputNode || role === 'radio' || role === 'checkbox')) {
            options.push(textNode.innerText.trim());
            if (questionType === 'unknown') {
              const isRadio = inputNode ? inputNode.type === 'radio' : role === 'radio';
              questionType = isRadio ? 'single_answer' : 'multiple_answer';
            }
          }
        });
      } else {
        const target =
          directField ||
          block.querySelector(
            '[data-slate-editor="true"], [contenteditable="true"], textarea, input[type="text"], input[type="url"], input[type="number"], input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]):not([type="file"])'
          );

        if (target) {
          if (target.hasAttribute('contenteditable') || target.tagName === 'TEXTAREA') {
            questionType = 'essay';
          } else {
            questionType = 'text_input';
          }
        }
      }

      if (questionType === 'unknown') return;

      const questionText = inferFieldPrompt(directField || block, block);
      if (!questionText) return;

      scraped.push({
        questionNumber: scraped.length + 1,
        entryIndex: index,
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

  async function fillContentEditable(el, textToType) {
    el.focus();
    await sleep(80);

    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (_) {
      document.execCommand('selectAll', false, null);
    }

    const inserted = document.execCommand('insertText', false, textToType);
    await sleep(80);

    if (!inserted || !el.innerText.includes(textToType.slice(0, 12))) {
      try {
        el.dispatchEvent(
          new InputEvent('beforeinput', {
            inputType: 'insertText',
            data: textToType,
            bubbles: true,
            cancelable: true,
          })
        );
      } catch (_) {
        // Ignore if InputEvent constructor differs
      }
      await sleep(60);
    }

    if (!el.innerText.includes(textToType.slice(0, 12))) {
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', textToType);
        el.dispatchEvent(
          new ClipboardEvent('paste', {
            clipboardData: dt,
            bubbles: true,
            cancelable: true,
          })
        );
      } catch (_) {
        el.textContent = textToType;
      }
    }

    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function cleanOptionForCompare(str) {
    return normalizeText(str)
      .replace(/[’‘]/g, "'")
      .replace(/[“”]/g, '"')
      .replace(/[–—]/g, '-')
      .replace(/^(?:[a-f0-9][\.\)\:]\s+|\-\s+)/i, '')
      .trim();
  }

  function tokenOverlapScore(a, b) {
    const tokensA = new Set(cleanOptionForCompare(a).split(/[^a-z0-9]+/).filter(Boolean));
    const tokensB = new Set(cleanOptionForCompare(b).split(/[^a-z0-9]+/).filter(Boolean));
    if (tokensA.size === 0 || tokensB.size === 0) return 0;
    let common = 0;
    for (const t of tokensA) {
      if (tokensB.has(t)) common += 1;
    }
    return common / Math.max(tokensA.size, tokensB.size);
  }

  async function applyAnswersToDOM(correctAnswers, scrapedMeta) {
    if (!Array.isArray(correctAnswers)) return 0;

    const entries = findQuestionEntries();
    let appliedCount = 0;

    for (const answerData of correctAnswers) {
      if (
        !answerData ||
        !Array.isArray(answerData.correctOptions) ||
        answerData.correctOptions.length === 0
      ) {
        continue;
      }

      const meta = scrapedMeta?.find((q) => q.questionNumber === answerData.questionNumber);
      const entryIdx = meta ? meta.entryIndex : answerData.questionNumber - 1;
      const entry = entries[entryIdx];
      if (!entry) continue;

      const { block, directField } = entry;
      const optionNodes = findOptionNodes(block);

      if (optionNodes.length > 0) {
        const exactTargets = new Set(answerData.correctOptions.map((s) => String(s).trim()));
        const normalizedTargets = new Set(answerData.correctOptions.map(normalizeText));
        const cleanedTargets = new Set(answerData.correctOptions.map(cleanOptionForCompare));

        let matchedAnyExact = false;
        let matchedAnyNorm = false;
        optionNodes.forEach((opt) => {
          const textNode =
            opt.querySelector('[data-testid="cml-viewer"]') || opt.querySelector('label') || opt;
          if (!textNode) return;
          const raw = textNode.innerText.trim();
          if (exactTargets.has(raw)) matchedAnyExact = true;
          if (normalizedTargets.has(normalizeText(raw)) || cleanedTargets.has(cleanOptionForCompare(raw))) {
            matchedAnyNorm = true;
          }
        });

        let selectedInBlock = 0;
        const selectOptionNode = (opt) => {
          const inputNode = opt.querySelector('input');
          const role = opt.getAttribute('role');
          if (!inputNode && role !== 'radio' && role !== 'checkbox') return false;
          const isChecked = inputNode
            ? inputNode.checked
            : opt.getAttribute('aria-checked') === 'true';
          if (isChecked) return false;
          const labelTarget = opt.querySelector('label');
          const primaryTarget =
            inputNode && isElementShown(inputNode) ? inputNode : labelTarget || opt;
          clickElement(primaryTarget);
          const nowChecked = inputNode
            ? inputNode.checked
            : opt.getAttribute('aria-checked') === 'true';
          if (!nowChecked && labelTarget && primaryTarget !== labelTarget) {
            labelTarget.click();
          }
          return true;
        };

        optionNodes.forEach((opt) => {
          const textNode =
            opt.querySelector('[data-testid="cml-viewer"]') || opt.querySelector('label') || opt;
          const inputNode = opt.querySelector('input');
          const role = opt.getAttribute('role');
          if (!textNode || (!inputNode && role !== 'radio' && role !== 'checkbox')) return;

          const optionText = textNode.innerText.trim();
          const shouldSelect = matchedAnyExact
            ? exactTargets.has(optionText)
            : matchedAnyNorm
            ? normalizedTargets.has(normalizeText(optionText)) ||
              cleanedTargets.has(cleanOptionForCompare(optionText))
            : false;

          const isChecked = inputNode
            ? inputNode.checked
            : opt.getAttribute('aria-checked') === 'true';
          const isCheckbox = inputNode ? inputNode.type === 'checkbox' : role === 'checkbox';

          if (shouldSelect) {
            selectedInBlock += 1;
            if (!isChecked && selectOptionNode(opt)) {
              appliedCount += 1;
            }
          } else if (isChecked && isCheckbox) {
            const clickTarget = inputNode || opt;
            clickElement(clickTarget);
          }
        });

        // Fuzzy token-overlap fallback if AI slightly reformatted an option string
        if (selectedInBlock === 0) {
          for (const targetAns of answerData.correctOptions) {
            let bestOpt = null;
            let bestScore = 0;
            for (const opt of optionNodes) {
              const textNode =
                opt.querySelector('[data-testid="cml-viewer"]') || opt.querySelector('label') || opt;
              if (!textNode) continue;
              const optClean = cleanOptionForCompare(textNode.innerText);
              const targetClean = cleanOptionForCompare(targetAns);
              if (optClean && targetClean && (optClean.includes(targetClean) || targetClean.includes(optClean))) {
                bestOpt = opt;
                bestScore = 1;
                break;
              }
              const score = tokenOverlapScore(textNode.innerText, targetAns);
              if (score > bestScore) {
                bestScore = score;
                bestOpt = opt;
              }
            }
            if (bestOpt && bestScore >= 0.4) {
              if (selectOptionNode(bestOpt)) {
                appliedCount += 1;
              }
            }
          }
        }
      } else {
        const textInputNode =
          directField ||
          block.querySelector(
            '[data-slate-editor="true"], [contenteditable="true"], textarea, input[type="text"], input[type="url"], input[type="number"], input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]):not([type="file"])'
          );
        if (!textInputNode) continue;

        const textToType = String(answerData.correctOptions[0]);
        if (textInputNode.hasAttribute('contenteditable')) {
          await fillContentEditable(textInputNode, textToType);
          appliedCount += 1;
        } else {
          setNativeInputValue(textInputNode, textToType);
          appliedCount += 1;
        }
      }
    }

    return appliedCount;
  }

  function findStartButton() {
    const scope = getMainScope() || document;

    const testIdBtn = document.querySelector(
      '[data-testid="start-attempt-button"], [data-testid="resume-attempt-button"], [data-testid="retry-attempt-button"], [data-testid="create-submission-button"]'
    );
    if (isVisible(testIdBtn)) return testIdBtn;

    // Include <a> links too: Coursera renders many "Start assignment" CTAs as styled <a> links without role="button"
    const candidates = Array.from(scope.querySelectorAll('button, a, [role="button"]'));
    const startPatterns = [
      /^start(\s*(the|this|practice|graded)?\s*(assignment|quiz|exam|assessment|practice|test))?$/i,
      /^resume(\s*(the|this|practice|graded)?\s*(assignment|quiz|exam|submission|assessment))?$/i,
      /^try\s*again$/i,
      /^retake(\s*(assignment|quiz|exam|assessment))?$/i,
      /^create\s*submission$/i,
      /^edit\s*submission$/i,
      /^go\s*to\s*(assignment|assessment|quiz)$/i,
      /^open\s*(assignment|assessment)$/i,
      /^begin(\s*(assignment|quiz|exam|assessment))?$/i,
      /^attempt(\s*(assignment|quiz|exam))?$/i,
      /^continue(\s*(assignment|submission))?$/i,
    ];

    return (
      candidates.find((btn) => {
        if (!isVisible(btn)) return false;
        if (
          btn.closest(
            'header, nav, aside, [role="navigation"], [role="search"], #cfk-nokey-overlay'
          )
        ) {
          return false;
        }
        const txt = normalizeText(btn.innerText || btn.getAttribute('aria-label'));
        if (!txt || txt.length > 48) return false;
        return startPatterns.some((re) => re.test(txt));
      }) || null
    );
  }

  function findMarkCompleteButton() {
    const buttons = Array.from(document.querySelectorAll('button, a, [role="button"]'));
    const matchBtn = buttons.find((btn) => {
      if (!isVisible(btn)) return false;
      if (
        btn.closest(
          'header, nav, aside, [role="navigation"], [role="search"], #cfk-nokey-overlay'
        )
      ) {
        return false;
      }
      const txt = normalizeText(btn.innerText || btn.getAttribute('aria-label'));
      return (
        /^mark\s*(as\s*)?complete(d)?$/i.test(txt) ||
        /^complete(\s*(item|lab|activity|lesson))?$/i.test(txt) ||
        /^i(\s*have)?\s*completed/i.test(txt)
      );
    });
    if (matchBtn) return matchBtn;

    const checkboxes = Array.from(document.querySelectorAll('input[type="checkbox"]'));
    return (
      checkboxes.find((cb) => {
        if (cb.checked || cb.closest('.rc-Option')) return false;
        if (cb.closest('header, nav, aside, [role="navigation"]')) return false;
        const txt = normalizeText(
          cb.closest('label')?.innerText || cb.parentElement?.innerText || cb.getAttribute('aria-label')
        );
        return /mark\s*(as\s*)?complete/.test(txt);
      }) || null
    );
  }

  function isPageAlreadyCompleted() {
    const scope = getMainScope();
    if (!scope) return false;
    if (
      scope.querySelector(
        '[data-testid="completed-badge"], [data-testid="completed-icon"], [data-testid="passed-badge"]'
      )
    ) {
      return true;
    }

    const btns = Array.from(scope.querySelectorAll('button, [role="button"]'));
    const hasCompletedBtn = btns.some((b) => {
      if (!isElementShown(b)) return false;
      if (b.closest('header, nav, aside, [role="navigation"], #cfk-nokey-overlay')) return false;
      const txt = normalizeText(b.innerText || b.getAttribute('aria-label'));
      return (
        /^completed$/i.test(txt) ||
        (b.getAttribute('aria-pressed') === 'true' && /complete/i.test(txt))
      );
    });
    if (hasCompletedBtn) return true;

    const checkedBoxes = Array.from(scope.querySelectorAll('input[type="checkbox"]'));
    return checkedBoxes.some((cb) => {
      if (!cb.checked || cb.closest('.rc-Option')) return false;
      const txt = normalizeText(
        cb.closest('label')?.innerText || cb.parentElement?.innerText || cb.getAttribute('aria-label')
      );
      return /mark\s*(as\s*)?complete/i.test(txt);
    });
  }

  function detectExternalLabOrUpload() {
    const scope = getMainScope();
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

    const launchBtn = Array.from(scope.querySelectorAll('button, a, [role="button"]')).find((el) => {
      if (!isVisible(el) || isIgnoredHelperInput(el)) return false;
      const txt = normalizeText(el.innerText);
      return /^(launch|open)\s*(lab|app|tool|workspace|notebook)$/i.test(txt);
    });
    if (launchBtn) {
      return `Cloud lab ("${launchBtn.innerText.trim()}") requires launching the lab workspace manually.`;
    }

    return null;
  }

  function getOpenDialog() {
    const dialogs = Array.from(
      document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')
    ).filter(
      (d) =>
        !d.closest('#cfk-nokey-overlay, #cfk-lab-assistant-pill') &&
        d.id !== 'cfk-nokey-overlay' &&
        isElementShown(d)
    );
    // Prefer the topmost/last portal dialog that actually contains visible buttons
    for (let idx = dialogs.length - 1; idx >= 0; idx -= 1) {
      const d = dialogs[idx];
      if (d.querySelector('button, a[role="button"]')) {
        return d;
      }
    }
    return dialogs[dialogs.length - 1] || null;
  }

  function findModalConfirmSubmitButton() {
    const confirmRe = /^(yes,?\s*submit|submit(\s*(assignment|quiz|exam|answers|for\s*grading))?|confirm(\s*submit)?|agree|continue)$/i;

    // 1. Check newest/topmost visible dialog/portal first
    const portals = Array.from(
      document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="presentation"]')
    ).filter(
      (d) =>
        !d.closest('#cfk-nokey-overlay, #cfk-lab-assistant-pill') &&
        d.id !== 'cfk-nokey-overlay' &&
        isElementShown(d)
    );
    for (let idx = portals.length - 1; idx >= 0; idx -= 1) {
      const portal = portals[idx];
      const btn =
        findSubmitButton(portal) ||
        Array.from(portal.querySelectorAll('button, a[role="button"]')).find(
          (b) => isVisible(b) && confirmRe.test(normalizeText(b.innerText || b.getAttribute('aria-label')))
        );
      if (btn && !btn.disabled) return btn;
    }

    // 2. Fallback: find a Submit/Confirm button sitting next to a Cancel button (e.g. "Ready to submit?" [Submit] [Cancel])
    const allButtons = Array.from(document.querySelectorAll('button, a[role="button"]')).filter(
      (b) => isVisible(b) && !b.disabled && !b.closest('#cfk-nokey-overlay, #cfk-lab-assistant-pill, header, nav')
    );
    for (let i = allButtons.length - 1; i >= 0; i -= 1) {
      const btn = allButtons[i];
      const txt = normalizeText(btn.innerText || btn.getAttribute('aria-label'));
      if (!confirmRe.test(txt)) continue;
      let container = btn.parentElement;
      for (let d = 0; d < 4 && container && container !== document.body; d += 1) {
        const containerText = normalizeText(container.innerText);
        const hasCancel = Array.from(container.querySelectorAll('button, a[role="button"]')).some(
          (other) => other !== btn && isVisible(other) && /^cancel$/i.test(normalizeText(other.innerText))
        );
        if (hasCancel || /ready to submit/i.test(containerText)) {
          return btn;
        }
        container = container.parentElement;
      }
    }

    return null;
  }

  async function handlePreStartDialog() {
    const dialog = getOpenDialog();
    if (!dialog) return false;
    checkHonorCodeBoxes();
    await sleep(250);
    const confirmBtn = Array.from(dialog.querySelectorAll('button, a[role="button"]')).find(
      (btn) => {
        if (!isVisible(btn)) return false;
        const txt = normalizeText(btn.innerText);
        return /^(start|continue|agree|begin|open|confirm|resume|ok|proceed)/i.test(txt);
      }
    );
    if (confirmBtn) {
      clickElement(confirmBtn);
      await sleep(1200);
      return true;
    }
    return false;
  }

  function getCheckboxContextText(el) {
    const parts = [
      el.getAttribute('aria-label'),
      el.closest('label')?.innerText,
      el.closest('[data-testid*="honor" i], [data-testid*="agreement" i], [data-testid*="checkbox" i]')?.innerText,
    ];
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      for (const id of labelledBy.split(/\s+/)) {
        const ref = document.getElementById(id);
        if (ref?.innerText) parts.push(ref.innerText);
      }
    }
    let cur = el.parentElement;
    for (let depth = 0; depth < 4 && cur && cur !== document.body; depth += 1) {
      if (/^(main|form)$/i.test(cur.tagName)) break;
      if (cur.innerText && cur.innerText.length < 450) {
        parts.push(cur.innerText);
      }
      cur = cur.parentElement;
    }
    return normalizeText(parts.filter(Boolean).join(' '));
  }

  function checkHonorCodeBoxes() {
    let checkedAny = false;

    const inputs = Array.from(document.querySelectorAll('input[type="checkbox"]'));
    for (const cb of inputs) {
      if (cb.closest('.rc-Option') || cb.closest('#cfk-nokey-overlay')) continue;
      if (cb.checked || cb.getAttribute('aria-checked') === 'true') continue;

      const labelText = getCheckboxContextText(cb);
      if (
        /honor|agree|understand|own work|acknowledge|terms|attest|academic|integrity|i,\s*.*,?\s*understand/.test(
          labelText
        ) ||
        cb.closest('[data-testid*="honor"], [data-testid*="agreement"]')
      ) {
        const label = cb.closest('label');
        const target = isElementShown(cb) ? cb : label || cb;
        target.scrollIntoView({ block: 'center', behavior: 'instant' });
        // Click a single element once so controlled React checkboxes never double-toggle off
        target.click();
        checkedAny = true;
      }
    }

    const roleBoxes = Array.from(document.querySelectorAll('[role="checkbox"]'));
    for (const rb of roleBoxes) {
      if (rb.closest('.rc-Option') || rb.closest('#cfk-nokey-overlay')) continue;
      if (rb.getAttribute('aria-checked') === 'true') continue;
      const labelText = getCheckboxContextText(rb);
      if (/honor|agree|understand|own work|acknowledge|terms|attest|academic|integrity/.test(labelText)) {
        rb.scrollIntoView({ block: 'center', behavior: 'instant' });
        rb.click();
        checkedAny = true;
      }
    }

    return checkedAny;
  }

  function findSubmitButton(scope = document, { allowPreview = false } = {}) {
    const nonSubmitWords = /\b(search|filter|cancel|close|feedback|issue|bug|report|comment|reply|reset)\b/i;

    const testIdMatches = Array.from(
      scope.querySelectorAll(
        'button[data-testid*="submit" i], input[data-testid*="submit" i], a[data-testid*="submit" i], [role="button"][data-testid*="submit" i], button[type="submit"], input[type="submit"]'
      )
    );
    const validTestId = testIdMatches.find((el) => {
      if (!isVisible(el) || isIgnoredHelperInput(el)) return false;
      if (el.closest('header, nav, [role="search"], #cfk-nokey-overlay')) return false;
      const txt = normalizeText(el.innerText || el.value || el.getAttribute('aria-label'));
      return !nonSubmitWords.test(txt);
    });
    if (validTestId) return validTestId;

    const buttons = Array.from(
      scope.querySelectorAll('button, input[type="submit"], a[role="button"]')
    );
    const submitPatterns = [
      /^submit$/i,
      /^submit\s*(assignment|quiz|exam|answers|work|for\s*grading|for\s*review|attempt)$/i,
      /^save\s*(&|and)\s*submit$/i,
      /^turn\s*in$/i,
      /^review\s*and\s*submit$/i,
      /^yes,\s*submit$/i,
      /^confirm(\s*submit)?$/i,
      /^finish(\s*(attempt|quiz|assignment))?$/i,
      /^mark\s*(as\s*)?complete(d)?$/i,
    ];
    if (allowPreview) {
      submitPatterns.push(/^preview$/i);
    }

    return (
      buttons.find((btn) => {
        if (!isVisible(btn) || isIgnoredHelperInput(btn)) return false;
        if (btn.closest('header, nav, [role="search"], #cfk-nokey-overlay')) return false;
        const txt = normalizeText(
          btn.innerText || btn.value || btn.getAttribute('aria-label')
        );
        if (nonSubmitWords.test(txt)) return false;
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
      // 1. Check strict Coursera quiz/question blocks first
      const strictScraped = scrapeAssessment({ allowTier3: false });
      if (strictScraped.length > 0) {
        return { state: 'questions', count: strictScraped.length };
      }

      // 2. Check Mark as complete / Start assignment buttons BEFORE generic Tier 3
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

      // 3. Only check Tier 3 practical form fields when no Start/MarkComplete button is present
      const tier3Scraped = scrapeAssessment({ allowTier3: true });
      if (tier3Scraped.length > 0) {
        return { state: 'questions', count: tier3Scraped.length };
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

  function parseAnswersJson(rawText) {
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
    throw new Error('Could not find a valid JSON array in the pasted response.');
  }

  function showNoKeyOverlay({ prompt, reason, questionCount }) {
    const existing = document.getElementById('cfk-nokey-overlay');
    if (existing) existing.remove();

    return new Promise((resolve) => {
      const panel = document.createElement('div');
      panel.id = 'cfk-nokey-overlay';
      Object.assign(panel.style, {
        position: 'fixed',
        top: '16px',
        right: '16px',
        width: '360px',
        maxWidth: '92vw',
        zIndex: '2147483647',
        background: '#0f172a',
        color: '#f8fafc',
        border: '1px solid rgba(99,102,241,0.45)',
        borderRadius: '14px',
        padding: '14px',
        boxShadow: '0 16px 40px rgba(0,0,0,0.55)',
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        fontSize: '12px',
        display: 'flex',
        flexDirection: 'column',
        gap: '9px',
      });

      const header = document.createElement('div');
      header.style.display = 'flex';
      header.style.justifyContent = 'space-between';
      header.style.alignItems = 'center';

      const title = document.createElement('strong');
      title.textContent = `No-Key Quiz Helper (${questionCount} Qs)`;
      title.style.fontSize = '13px';
      title.style.color = '#38bdf8';

      const closeBtn = document.createElement('button');
      closeBtn.textContent = '✕';
      Object.assign(closeBtn.style, {
        background: 'transparent',
        border: 'none',
        color: '#94a3b8',
        cursor: 'pointer',
        fontSize: '14px',
      });
      closeBtn.addEventListener('click', () => {
        panel.remove();
        resolve({ skipped: true, reason: 'Closed by user.' });
      });

      header.appendChild(title);
      header.appendChild(closeBtn);
      panel.appendChild(header);

      const info = document.createElement('div');
      info.style.color = '#cbd5e1';
      info.style.fontSize = '11px';
      info.style.lineHeight = '1.4';
      info.textContent =
        '1) Copy prompt  2) Paste in ChatGPT or Gemini Web (no API key needed)  3) Paste JSON reply below & click Apply.';
      panel.appendChild(info);

      if (reason) {
        const note = document.createElement('div');
        note.style.color = '#fbbf24';
        note.style.fontSize = '10.5px';
        note.textContent = reason;
        panel.appendChild(note);
      }

      const topRow = document.createElement('div');
      topRow.style.display = 'flex';
      topRow.style.gap = '6px';

      const makeBtn = (label, bg, onClick) => {
        const b = document.createElement('button');
        b.textContent = label;
        Object.assign(b.style, {
          flex: '1',
          padding: '7px 8px',
          borderRadius: '8px',
          border: 'none',
          background: bg,
          color: '#fff',
          fontWeight: '600',
          fontSize: '11px',
          cursor: 'pointer',
        });
        b.addEventListener('click', onClick);
        return b;
      };

      const copyBtn = makeBtn('Copy Prompt', '#4f46e5', async () => {
        await navigator.clipboard.writeText(prompt);
        copyBtn.textContent = 'Copied!';
        setTimeout(() => {
          copyBtn.textContent = 'Copy Prompt';
        }, 1600);
      });
      const geminiBtn = makeBtn('Gemini Web', '#1e293b', () => {
        window.open('https://gemini.google.com/app', '_blank', 'noopener');
      });
      const chatgptBtn = makeBtn('ChatGPT', '#1e293b', () => {
        window.open('https://chatgpt.com/', '_blank', 'noopener');
      });

      topRow.appendChild(copyBtn);
      topRow.appendChild(geminiBtn);
      topRow.appendChild(chatgptBtn);
      panel.appendChild(topRow);

      const textarea = document.createElement('textarea');
      textarea.placeholder = 'Paste the JSON array reply here...';
      Object.assign(textarea.style, {
        width: '100%',
        height: '92px',
        borderRadius: '8px',
        border: '1px solid rgba(255,255,255,0.12)',
        background: '#020617',
        color: '#f8fafc',
        padding: '8px',
        fontSize: '11px',
        fontFamily: 'ui-monospace, monospace',
        resize: 'vertical',
      });
      panel.appendChild(textarea);

      const errLine = document.createElement('div');
      errLine.style.color = '#fca5a5';
      errLine.style.fontSize = '11px';
      errLine.style.display = 'none';
      panel.appendChild(errLine);

      const actionRow = document.createElement('div');
      actionRow.style.display = 'flex';
      actionRow.style.gap = '6px';

      const applyBtn = makeBtn('Apply & Submit', '#059669', () => {
        try {
          const answers = parseAnswersJson(textarea.value);
          panel.remove();
          resolve({ answers });
        } catch (err) {
          errLine.textContent = err.message;
          errLine.style.display = 'block';
        }
      });

      const skipBtn = makeBtn('Skip Quiz', '#475569', () => {
        panel.remove();
        resolve({ skipped: true, reason: 'Skipped in No-Key Quiz Helper.' });
      });

      actionRow.appendChild(applyBtn);
      actionRow.appendChild(skipBtn);
      panel.appendChild(actionRow);

      document.body.appendChild(panel);
      navigator.clipboard.writeText(prompt).then(
        () => {
          copyBtn.textContent = 'Prompt Copied!';
        },
        () => {}
      );
    });
  }

  function requestAI(questions, courseContext, instructionsContext, bypassCache = false) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        {
          action: 'fetchAIExplanation',
          questions,
          courseContext,
          instructionsContext,
          bypassCache: Boolean(bypassCache),
        },
        (aiResponse) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message || 'Background worker error.'));
            return;
          }
          if (aiResponse?.needManualPaste) {
            resolve({
              needManualPaste: true,
              prompt: aiResponse.prompt,
              reason: aiResponse.reason,
            });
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
          resolve({ answers: aiResponse.result });
        }
      );
    });
  }

  function findRetryButton(scope = getMainScope() || document) {
    const candidates = Array.from(scope.querySelectorAll('button, a, [role="button"]'));
    return (
      candidates.find((btn) => {
        if (!isVisible(btn)) return false;
        if (btn.closest('header, nav, aside, [role="navigation"], [role="search"], #cfk-nokey-overlay')) {
          return false;
        }
        if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
        const txt = normalizeText(btn.innerText || btn.getAttribute('aria-label'));
        return /^(try\s*again|retake(\s*(assignment|quiz|exam|assessment))?|retry)$/i.test(txt);
      }) || null
    );
  }

  function parseGradeAndPassMark(scopeText) {
    const passMatch =
      scopeText.match(/to\s*pass[^0-9]{0,16}(\d{1,3})\s*%/i) ||
      scopeText.match(/(\d{1,3})\s*%\s*(?:or\s*(?:higher|above|more))?\s*to\s*pass/i) ||
      scopeText.match(/pass(?:ing)?\s*(?:grade|score|mark|threshold)\s*:?\s*(\d{1,3})\s*%/i);
    const passThreshold = passMatch ? Math.min(100, Math.max(1, Number(passMatch[1]))) : 80;

    const gradeMatch = scopeText.match(
      /(?:your\s*grade|grade\s*(?:received)?|final\s*grade|highest\s*grade|score|you\s*received|received)\s*:?\s*(\d{1,3})\s*%/i
    );
    if (gradeMatch) {
      return { actualGrade: Number(gradeMatch[1]), passThreshold };
    }

    const ptsMatch = scopeText.match(/\b(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*points?\b/i);
    if (ptsMatch && Number(ptsMatch[2]) > 0) {
      return {
        actualGrade: Math.round((Number(ptsMatch[1]) / Number(ptsMatch[2])) * 100),
        passThreshold,
      };
    }

    return { actualGrade: null, passThreshold };
  }

  function checkSubmissionOutcome(initialUrl) {
    const scope = getMainScope() || document.body;
    const scopeText = normalizeText(scope?.innerText || '');
    const href = window.location.href;
    const dialog = getOpenDialog();
    const activeSubmit = findSubmitButton(scope) || findSubmitButton(document);
    const activeSubmitDisabled = Boolean(
      activeSubmit && (activeSubmit.disabled || activeSubmit.getAttribute('aria-disabled') === 'true')
    );
    const retryBtn = findRetryButton(scope);

    // 1. Validation warning blocking submission
    const validationMatch = scopeText.match(
      /(please answer all|answer all required|you must agree|check the honor code|select at least one|required question)/i
    );

    const startBtn = findStartButton();
    const { actualGrade, passThreshold } = parseGradeAndPassMark(scopeText);
    const belowPassMark = actualGrade !== null && actualGrade < passThreshold;
    const metPassMark = actualGrade !== null && actualGrade >= passThreshold;

    // 2. Explicit failure / did not pass pass-mark check (when no active unanswered form submit remains)
    const failedMatch = scopeText.match(
      /(you didn['’]?t pass|did not pass|not passed|try again to pass|keep trying)/i
    );
    if ((failedMatch || belowPassMark) && !activeSubmit && !dialog && !startBtn) {
      return {
        settled: true,
        confirmed: false,
        passed: false,
        failed: true,
        canRetry: Boolean(retryBtn),
        retryBtn,
        message:
          actualGrade !== null
            ? `Score ${actualGrade}% is below ${passThreshold}% pass mark.`
            : 'Assignment graded below passing threshold.',
      };
    }

    // 3. Explicit pass mark met or completed badge
    const passedBadge = Boolean(
      scope?.querySelector(
        '[data-testid="completed-badge"], [data-testid="passed-badge"], [data-testid="pass-badge"]'
      )
    );
    const passedMatch = scopeText.match(
      /\b(you passed|congratulations!?\s*you passed|assignment passed|quiz passed|passed)\b/i
    );
    const isActuallyPassedHeading =
      passedMatch &&
      !/\b(not|didn['’]?t|did not|once you|when you|have not)\s+passed\b/i.test(scopeText);

    if (
      (isPageAlreadyCompleted() || passedBadge || isActuallyPassedHeading || metPassMark) &&
      !activeSubmit &&
      !dialog &&
      (!startBtn || isPageAlreadyCompleted())
    ) {
      return {
        settled: true,
        confirmed: true,
        passed: true,
        status: 'passed',
        message:
          actualGrade !== null
            ? `Passed (${actualGrade}% >= ${passThreshold}% pass mark)!`
            : 'Passed & confirmed!',
      };
    }

    // 4. Explicit submission received / feedback view without remaining active submit
    const urlChangedToResult =
      href !== initialUrl &&
      /\/(view-feedback|feedback|submission|attempt-result|grades)(\/|\?|$)/i.test(href);
    const submittedTextMatch = scopeText.match(
      /\b(submission received|your submission has been received|assignment submitted|successfully submitted|thank you for submitting|waiting for grade|your grade is pending|being graded)\b/i
    );
    const hasNextItemCta = Array.from(scope?.querySelectorAll('button, a, [role="button"]') || []).some(
      (el) => isVisible(el) && /^(go to next item|next item|continue)$/i.test(normalizeText(el.innerText))
    );

    if (
      !activeSubmit &&
      !dialog &&
      !startBtn &&
      (urlChangedToResult ||
        (submittedTextMatch && (hasNextItemCta || !findStrictQuestionEntries().length)))
    ) {
      return {
        settled: true,
        confirmed: true,
        passed: false,
        status: 'submitted',
        message: 'Submission confirmed by Coursera.',
      };
    }

    return {
      settled: false,
      hasDialog: Boolean(dialog),
      hasActiveSubmit: Boolean(activeSubmit),
      activeSubmitDisabled,
      validationError: validationMatch ? validationMatch[1] : null,
      busy:
        activeSubmitDisabled ||
        /\b(submitting|grading|saving|loading)\b/i.test(
          normalizeText(activeSubmit?.innerText || '')
        ),
    };
  }

  function isGreenRgbColor(colorStr) {
    const match = String(colorStr || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (!match) return false;
    const r = Number(match[1]);
    const g = Number(match[2]);
    const b = Number(match[3]);
    return g >= 80 && g > r + 20 && g >= b + 12;
  }

  function rowHasGreenTick(row) {
    if (!row) return false;

    const exactBadges = Array.from(
      row.querySelectorAll(
        '[data-testid="completed-badge"], [data-testid="completed-icon"], [data-testid="passed-badge"], [aria-label]'
      )
    );
    for (const el of exactBadges) {
      if (!isElementShown(el)) continue;
      const tid = (el.getAttribute('data-testid') || '').toLowerCase();
      if (tid === 'completed-badge' || tid === 'completed-icon' || tid === 'passed-badge') {
        return true;
      }
      const aria = normalizeText(el.getAttribute('aria-label') || '');
      if (
        aria &&
        !/\b(not|un|in)complete|not\s*passed|failed|incomplete\b/i.test(aria) &&
        /^\s*(completed|passed|item completed|item passed)\b/i.test(aria)
      ) {
        return true;
      }
    }

    const svgs = Array.from(row.querySelectorAll('svg'));
    for (const svg of svgs) {
      if (!isElementShown(svg)) continue;
      const aria = normalizeText(
        svg.getAttribute('aria-label') || svg.querySelector('title')?.textContent || ''
      );
      if (
        aria &&
        !/\b(not|un|in)complete|not\s*passed|incomplete\b/i.test(aria) &&
        /^\s*(completed|passed|done)\b/i.test(aria)
      ) {
        return true;
      }

      const targets = [
        svg,
        svg.parentElement,
        ...Array.from(svg.querySelectorAll('path, circle, polygon, polyline')),
      ].filter(Boolean);
      for (const node of targets) {
        const style = window.getComputedStyle(node);
        if (
          isGreenRgbColor(style.color) ||
          isGreenRgbColor(style.fill) ||
          isGreenRgbColor(style.stroke)
        ) {
          return true;
        }
      }
    }

    return false;
  }

  function findTightItemRow(link) {
    if (!link) return null;
    const itemHrefRe = /\/learn\/[^/]+\/(?!home(?:\/|$|\?|#))[^/]+\/([^/?#]+)/;
    const countDistinctItems = (el) => {
      const ids = new Set();
      for (const a of el.querySelectorAll('a[href*="/learn/"]')) {
        const m = (a.getAttribute('href') || '').match(itemHrefRe);
        if (m?.[1]) ids.add(m[1]);
        if (ids.size > 1) return ids.size;
      }
      return ids.size;
    };

    let best = link;
    let cur = link.parentElement;
    for (let depth = 0; depth < 4 && cur && cur !== document.body; depth += 1) {
      if (countDistinctItems(cur) > 1) break;
      best = cur;
      if (cur.matches('li, tr, [role="listitem"], [role="row"]')) break;
      cur = cur.parentElement;
    }
    return best;
  }

  function getCompletedIdsFromDom() {
    const completed = new Set();
    const links = document.querySelectorAll('a[href*="/learn/"]');
    for (const link of links) {
      const href = link.getAttribute('href') || '';
      const match = href.match(/\/learn\/[^/]+\/(?!home(?:\/|$|\?|#))[^/]+\/([^/?#]+)/);
      if (!match?.[1]) continue;
      const itemId = match[1];
      const row = findTightItemRow(link);
      if (rowHasGreenTick(link) || rowHasGreenTick(row)) {
        completed.add(itemId);
      }
    }
    return Array.from(completed);
  }

  function hasSidebarGreenTickForItem(itemId) {
    const navRoots = Array.from(
      document.querySelectorAll(
        'nav, aside, [role="navigation"], [data-testid*="outline" i], [data-testid*="syllabus" i]'
      )
    );
    if (navRoots.length === 0) return false;

    const links = [];
    for (const nav of navRoots) {
      if (itemId) {
        const segRe = new RegExp(`/${itemId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[/?#]|$)`);
        for (const a of nav.querySelectorAll('a[href]')) {
          if (segRe.test(a.getAttribute('href') || '')) {
            links.push(a);
          }
        }
      }
      if (links.length === 0) {
        const current = nav.querySelector('a[aria-current="page"], [aria-current="page"] a');
        if (current) links.push(current);
      }
    }

    for (const link of links) {
      const row = findTightItemRow(link);
      if (rowHasGreenTick(link) || rowHasGreenTick(row)) {
        return true;
      }
    }
    return false;
  }

  async function isItemConfirmedCompletedOrPassed(courseContext) {
    const itemId = courseContext?.itemId;
    const courseSlug = courseContext?.courseSlug;
    if (isPageAlreadyCompleted()) {
      return { completed: true, passed: true, source: 'page_badge' };
    }
    if (hasSidebarGreenTickForItem(itemId)) {
      return { completed: true, passed: true, source: 'sidebar_green_tick' };
    }
    if (root.api?.isItemCompletedViaApi && courseSlug && itemId) {
      const apiRes = await root.api.isItemCompletedViaApi(courseSlug, itemId);
      if (apiRes?.completed || apiRes?.passed) {
        return {
          completed: true,
          passed: Boolean(apiRes.passed || apiRes.completed),
          source: apiRes.source || 'api',
        };
      }
    }
    return { completed: false, passed: false };
  }

  async function waitForSubmissionOrPass({
    initialUrl,
    courseContext,
    timeoutMs = 30000,
  } = {}) {
    const start = Date.now();
    let lastConfirmTapAt = 0;
    let confirmTapCount = 0;
    let extraTapCount = 0;
    let lastTapAt = start;
    let lastApiCheckAt = 0;
    let firstSubmittedAt = 0;
    let firstSubmittedMsg = '';

    root.banner?.show('Confirming & submitting assignment...', 'info');

    while (Date.now() - start < timeoutMs) {
      await sleep(600);

      // Handle any confirmation modal ("Ready to submit?") or Honor Code dialog that opened after Submit
      const modalConfirmBtn = findModalConfirmSubmitButton();
      const dialog = getOpenDialog() || (modalConfirmBtn ? modalConfirmBtn.closest('div') : null);
      if (dialog || modalConfirmBtn) {
        checkHonorCodeBoxes();
        await sleep(250);
        const confirmBtn = findModalConfirmSubmitButton();
        if (
          confirmBtn &&
          !confirmBtn.disabled &&
          confirmTapCount < 4 &&
          Date.now() - lastConfirmTapAt > 1200
        ) {
          lastConfirmTapAt = Date.now();
          confirmTapCount += 1;
          root.banner?.show('Confirming submission ("Ready to submit?")...', 'info');
          clickElement(confirmBtn);
          await sleep(1200);
          continue;
        }
      }

      // Check green tick in sidebar or completed badge ONLY once no confirmation dialog is pending
      if (!dialog && (hasSidebarGreenTickForItem(courseContext?.itemId) || isPageAlreadyCompleted())) {
        await sleep(3000);
        return {
          settled: true,
          confirmed: true,
          passed: true,
          status: 'passed',
          message: 'Submitted & review ready — moving to next!',
        };
      }

      const outcome = checkSubmissionOutcome(initialUrl);
      if (outcome.settled) {
        if (outcome.failed) {
          return outcome;
        }
        if (outcome.passed) {
          await sleep(3500);
          return outcome;
        }

        // Wait ~4s (or up to 10s if Coursera is still actively grading) to verify pass mark, then proceed
        if (!firstSubmittedAt) {
          firstSubmittedAt = Date.now();
          firstSubmittedMsg = outcome.message;
          root.banner?.show('Submitted! Checking pass mark & review...', 'info');
        }

        if (Date.now() - lastApiCheckAt > 1800 && root.api?.isItemCompletedViaApi) {
          lastApiCheckAt = Date.now();
          const apiState = await root.api.isItemCompletedViaApi(
            courseContext?.courseSlug,
            courseContext?.itemId
          );
          if (apiState.completed || apiState.passed) {
            await sleep(2200);
            return {
              settled: true,
              confirmed: true,
              passed: true,
              status: 'passed',
              message: apiState.passed
                ? 'Pass mark verified — moving to next!'
                : 'Submitted & verified — moving to next!',
            };
          }
        }

        const scopeTxt = normalizeText((getMainScope() || document.body)?.innerText || '');
        const isStillGrading = /\b(grading your|calculating|loading.*grade|evaluating)\b/i.test(
          scopeTxt
        );
        const waitTargetMs = isStillGrading ? 10000 : 4000;
        if (Date.now() - firstSubmittedAt >= waitTargetMs) {
          return {
            settled: true,
            confirmed: true,
            passed: false,
            status: 'submitted',
            message: firstSubmittedMsg || 'Submitted & reviewed — moving to next iteration.',
          };
        }
        continue;
      }

      // Periodically verify via Coursera progress API even if DOM hasn't updated
      if (
        !outcome.hasActiveSubmit &&
        Date.now() - start > 3000 &&
        Date.now() - lastApiCheckAt > 2500 &&
        root.api?.isItemCompletedViaApi
      ) {
        lastApiCheckAt = Date.now();
        const apiState = await root.api.isItemCompletedViaApi(
          courseContext?.courseSlug,
          courseContext?.itemId
        );
        if (apiState.completed || apiState.passed) {
          return {
            settled: true,
            confirmed: true,
            passed: true,
            status: 'passed',
            message: 'Completed & verified via Coursera progress API!',
          };
        }
      }

      // If Submit button is still enabled on page, re-check Honor Code and tap Submit again (up to 2 extra taps)
      if (
        extraTapCount < 2 &&
        Date.now() - lastTapAt > 2000 &&
        outcome.hasActiveSubmit &&
        !outcome.activeSubmitDisabled &&
        !outcome.busy &&
        !outcome.validationError
      ) {
        extraTapCount += 1;
        lastTapAt = Date.now();
        checkHonorCodeBoxes();
        await sleep(250);
        const btn = findSubmitButton(getMainScope()) || findSubmitButton(document);
        if (btn && !btn.disabled) {
          clickElement(btn);
          await sleep(800);
        }
      }
    }

    if (hasSidebarGreenTickForItem(courseContext?.itemId) || isPageAlreadyCompleted()) {
      return {
        settled: true,
        confirmed: true,
        passed: true,
        status: 'passed',
        message: 'Completed & green tick verified!',
      };
    }

    const finalApi = root.api?.isItemCompletedViaApi
      ? await root.api.isItemCompletedViaApi(courseContext?.courseSlug, courseContext?.itemId)
      : { completed: false, passed: false };
    if (finalApi.completed || finalApi.passed) {
      return {
        settled: true,
        confirmed: true,
        passed: true,
        status: 'passed',
        message: 'Completed & verified via API!',
      };
    }

    const finalState = checkSubmissionOutcome(initialUrl);
    if (finalState.settled) return finalState;

    return {
      settled: false,
      confirmed: false,
      passed: false,
      reason:
        finalState.validationError ||
        (finalState.hasActiveSubmit
          ? 'Submit button is still pending (required field or Honor Code unchecked).'
          : 'Timed out waiting for green tick / submission confirmation.'),
    };
  }

  async function waitForMarkCompleteConfirmation(courseContext, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    let lastApiCheckAt = 0;
    let clickedDialog = false;
    while (Date.now() < deadline) {
      await sleep(600);

      const dialog = getOpenDialog();
      if (dialog) {
        checkHonorCodeBoxes();
        await sleep(200);
        const confirmBtn = Array.from(dialog.querySelectorAll('button, a[role="button"]')).find(
          (b) =>
            isVisible(b) &&
            /^(mark\s*(as\s*)?complete|complete|confirm|yes|agree|continue|ok)$/i.test(
              normalizeText(b.innerText)
            )
        );
        if (confirmBtn && !confirmBtn.disabled && !clickedDialog) {
          clickedDialog = true;
          clickElement(confirmBtn);
          await sleep(1000);
          continue;
        }
      }

      if (hasSidebarGreenTickForItem(courseContext?.itemId) || isPageAlreadyCompleted()) {
        return true;
      }
      if (Date.now() - lastApiCheckAt > 2000 && root.api?.isItemCompletedViaApi) {
        lastApiCheckAt = Date.now();
        const apiState = await root.api.isItemCompletedViaApi(
          courseContext?.courseSlug,
          courseContext?.itemId
        );
        if (apiState.completed || apiState.passed) return true;
      }
    }
    const finalStatus = await isItemConfirmedCompletedOrPassed(courseContext);
    return Boolean(finalStatus.completed || finalStatus.passed);
  }

  async function submitQuizAttempt(courseContext) {
    const initialUrl = window.location.href;
    let submitBtn = null;
    const deadline = Date.now() + 4500;

    while (Date.now() < deadline) {
      checkHonorCodeBoxes();
      await sleep(300);

      submitBtn =
        findSubmitButton(getMainScope(), { allowPreview: true }) ||
        findSubmitButton(document, { allowPreview: true });
      if (submitBtn) break;
    }

    if (!submitBtn) {
      return { submitted: false, reason: 'Submit button not found on page.' };
    }

    // Tap 1: Scroll cleanly, ensure Honor Code boxes are checked, and click Submit
    checkHonorCodeBoxes();
    await sleep(200);
    clickElement(submitBtn);
    await sleep(850);

    // Tap 2: Wait briefly for "Ready to submit?" confirmation modal / Honor Code checkbox, then click modal Submit
    let secondBtn = null;
    const tap2Deadline = Date.now() + 2600;
    while (Date.now() < tap2Deadline) {
      checkHonorCodeBoxes();
      await sleep(300);
      secondBtn = findModalConfirmSubmitButton();
      if (secondBtn && !secondBtn.disabled) break;
      const activeDialog = getOpenDialog();
      if (!activeDialog && Date.now() > tap2Deadline - 1200) {
        secondBtn = findSubmitButton(getMainScope()) || findSubmitButton(document);
        if (secondBtn && !secondBtn.disabled) break;
      }
    }

    if (secondBtn && !secondBtn.disabled) {
      clickElement(secondBtn);
      await sleep(900);
    }

    const verification = await waitForSubmissionOrPass({
      initialUrl,
      courseContext: courseContext || root.api?.getCourseContext(),
      timeoutMs: 30000,
    });
    if (verification.confirmed) {
      return {
        submitted: true,
        passed: Boolean(verification.passed),
        status: verification.status || 'submitted',
        detail: verification.message,
      };
    }

    return {
      submitted: false,
      failed: Boolean(verification.failed),
      canRetry: Boolean(verification.canRetry),
      retryBtn: verification.retryBtn || null,
      reason: verification.reason || verification.message || 'Submission not confirmed.',
    };
  }

  async function solveCurrentQuiz(
    courseContext,
    {
      autoSubmit = false,
      instructionsContext = '',
      openCoverIfNeeded = true,
      bypassCache = false,
    } = {}
  ) {
    const preInstructions = instructionsContext || extractPageInstructions();
    await ensureSubmissionTabOpen();

    if (openCoverIfNeeded) {
      const ready = await waitForQuestionsOrCover(4500);
      if (ready.state === 'mark_complete' && ready.btn) {
        ready.btn.click();
        await sleep(1200);
        root.banner?.show('Marked practical item complete!', 'success', 4000);
        return { success: true, submitted: true, count: 0, applied: 0 };
      }
      if (ready.state === 'cover' && ready.startBtn) {
        root.banner?.show('Opening assessment attempt...', 'info');
        checkHonorCodeBoxes();
        const prevHref = window.location.href;
        const targetHref =
          ready.startBtn.tagName === 'A' && ready.startBtn.href ? ready.startBtn.href : null;
        clickElement(ready.startBtn);
        await sleep(1400);
        await handlePreStartDialog();
        if (targetHref && window.location.href === prevHref && !findStrictQuestionEntries().length) {
          window.location.assign(targetHref);
          await sleep(1800);
        }
        await ensureSubmissionTabOpen();
        await waitForQuestionsOrCover(10000);
      }
    }

    const fullInstructions = preInstructions || extractPageInstructions();

    const questions = scrapeAssessment();
    if (!questions || questions.length === 0) {
      root.banner?.show('No quiz or assignment fields detected on this page.', 'error', 4500);
      return {
        success: false,
        error: 'No questions or input fields found. Open an active quiz or submission tab.',
      };
    }

    root.banner?.show(`Analyzing ${questions.length} item(s) with AI...`, 'info');

    try {
      const apiQuestions = questions.map(({ entryIndex, ...rest }) => rest);
      const aiRes = await requestAI(apiQuestions, courseContext, fullInstructions, bypassCache);

      let answers = aiRes.answers;
      if (aiRes.needManualPaste) {
        root.banner?.show('No-Key Helper opened on page — paste AI JSON to apply.', 'warning', 5000);
        const manualRes = await showNoKeyOverlay({
          prompt: aiRes.prompt,
          reason: aiRes.reason,
          questionCount: questions.length,
        });
        if (manualRes.skipped) {
          return { success: false, skipped: true, error: manualRes.reason };
        }
        answers = manualRes.answers;
      }

      const applied = await applyAnswersToDOM(answers, questions);
      await sleep(500);

      if (autoSubmit) {
        root.banner?.show(`Submitting ${questions.length} answered item(s)...`, 'info');
        const submitRes = await submitQuizAttempt(courseContext);
        if (submitRes.submitted) {
          root.banner?.show(
            submitRes.detail || `Solved & confirmed ${questions.length} item(s)!`,
            'success',
            4500
          );
          return {
            success: true,
            submitted: true,
            passed: Boolean(submitRes.passed),
            status: submitRes.status || 'submitted',
            detail: submitRes.detail,
            count: questions.length,
            applied,
            answers,
          };
        }
        root.banner?.show(
          `Not confirmed (${submitRes.reason})`,
          submitRes.failed ? 'error' : 'warning',
          5000
        );
        return {
          success: true,
          submitted: false,
          failed: Boolean(submitRes.failed),
          canRetry: Boolean(submitRes.canRetry),
          retryBtn: submitRes.retryBtn || null,
          warning: submitRes.reason,
          count: questions.length,
          applied,
          answers,
        };
      }

      root.banner?.show(`Applied answers for ${questions.length} item(s)!`, 'success', 4500);
      return { success: true, submitted: false, count: questions.length, applied, answers };
    } catch (err) {
      root.banner?.show(err.message, 'error', 5500);
      return { success: false, error: err.message };
    }
  }

  async function completeMarkCompleteFlow(markBtn, resolvedCtx) {
    root.banner?.show('Full Course Mode: Marking practical/lab item complete...', 'info');
    checkHonorCodeBoxes();
    await sleep(200);
    clickElement(markBtn);

    let confirmed = await waitForMarkCompleteConfirmation(resolvedCtx, 5500);
    if (confirmed) {
      await sleep(2000);
      return { status: 'passed', questionsCount: 0, warning: 'Marked complete & verified.' };
    }

    // Some ungraded labs require clicking "Launch lab" before "Mark as complete" commits
    const launchBtn = Array.from((getMainScope() || document).querySelectorAll('button, a, [role="button"]')).find(
      (el) =>
        isVisible(el) &&
        !isIgnoredHelperInput(el) &&
        /^(launch|open)\s*(lab|app|tool|workspace|notebook)$/i.test(normalizeText(el.innerText))
    );
    if (launchBtn) {
      root.banner?.show('Full Course Mode: Launching lab & re-marking complete...', 'info');
      clickElement(launchBtn);
      await sleep(2200);
      const retryMarkBtn = findMarkCompleteButton();
      if (retryMarkBtn) {
        clickElement(retryMarkBtn);
      }
      confirmed = await waitForMarkCompleteConfirmation(resolvedCtx, 5000);
      if (confirmed) {
        await sleep(1500);
        return { status: 'passed', questionsCount: 0, warning: 'Launched & verified.' };
      }
    }

    const apiRes = await root.api.markCurrentItemCompleted({ forceWidget: true });
    if (apiRes?.success) {
      confirmed = await waitForMarkCompleteConfirmation(resolvedCtx, 4000);
      if (confirmed) {
        await sleep(1500);
        return { status: 'passed', questionsCount: 0, warning: 'Marked complete & verified.' };
      }
      return {
        status: 'submitted',
        questionsCount: 0,
        warning: 'Submitted / marked complete (green tick may update in next module).',
      };
    }

    // Even if green tick hasn't rendered in sidebar yet, wait briefly for review and move on if mark button cleared
    await sleep(3000);
    if (!findMarkCompleteButton() || isPageAlreadyCompleted()) {
      return {
        status: 'submitted',
        questionsCount: 0,
        warning: 'Marked complete & reviewed — moving to next module.',
      };
    }

    return {
      status: 'submitted',
      questionsCount: 0,
      warning: 'Clicked Mark as complete — moving to next module (green tick pending).',
    };
  }

  async function processQuizForFullCourse({ autoSubmit = true, courseContext } = {}) {
    root.banner?.show('Full Course Mode: Loading assessment / practical item...', 'info');
    const instructionsBeforeTab = extractPageInstructions();
    const resolvedCtx = courseContext || root.api?.getCourseContext();

    const preDone = await isItemConfirmedCompletedOrPassed(resolvedCtx);
    if (preDone.completed || preDone.passed) {
      return {
        status: 'passed',
        questionsCount: 0,
        warning: 'Already completed (green tick verified).',
      };
    }

    await ensureSubmissionTabOpen();
    let ready = await waitForQuestionsOrCover(12000);

    if (ready.state === 'mark_complete' && ready.btn) {
      return completeMarkCompleteFlow(ready.btn, resolvedCtx);
    }

    if (ready.state === 'cover' && ready.startBtn) {
      root.banner?.show('Full Course Mode: Opening assessment attempt...', 'info');
      checkHonorCodeBoxes();
      const prevHref = window.location.href;
      const targetHref =
        ready.startBtn.tagName === 'A' && ready.startBtn.href ? ready.startBtn.href : null;
      clickElement(ready.startBtn);
      await sleep(1400);
      await handlePreStartDialog();
      if (targetHref && window.location.href === prevHref && !findStrictQuestionEntries().length) {
        window.location.assign(targetHref);
        await sleep(1800);
      }
      await ensureSubmissionTabOpen();
      ready = await waitForQuestionsOrCover(12000);
    }

    if (ready.state === 'mark_complete' && ready.btn) {
      return completeMarkCompleteFlow(ready.btn, resolvedCtx);
    }

    if (ready.state === 'manual_lab' || ready.state === 'none') {
      // Check if an inline code editor (Monaco / CodeMirror / Ace / textarea) is already mounted here
      if (window.CourseraFullKitLab?.hasEditor()) {
        const inlineLab = await window.CourseraFullKitLab.solveActiveLabFrame({
          instructions: instructionsBeforeTab,
          autoSubmit,
        });
        if (inlineLab?.handled) {
          if (inlineLab.submitted) {
            await sleep(3000);
            return {
              status: 'submitted',
              questionsCount: 0,
              warning: inlineLab.message || 'Solved inline coding lab & submitted!',
            };
          }
          return {
            status: 'filled',
            questionsCount: 0,
            reason: inlineLab.reason || inlineLab.message || 'Filled lab code; submit manually.',
          };
        }
      }

      // Scroll main content down once in case "Mark as complete" is below instructions
      window.scrollTo(0, document.body.scrollHeight);
      await sleep(700);
      const scrolledMarkBtn = findMarkCompleteButton();
      if (scrolledMarkBtn) {
        return completeMarkCompleteFlow(scrolledMarkBtn, resolvedCtx);
      }

      const doneCheck = await isItemConfirmedCompletedOrPassed(resolvedCtx);
      if (doneCheck.completed || doneCheck.passed) {
        return { status: 'passed', questionsCount: 0, warning: 'Already completed (green tick verified).' };
      }

      const ctx = resolvedCtx || root.api?.getCourseContext();
      if (ctx?.itemType && /lab|widget|plugin|discussion|supplement|programming/i.test(ctx.itemType)) {
        // On ungradedLab / programming / plugin pages, click Launch lab / Open tool and inspect frames or new lab tabs
        const launchBtn = Array.from((getMainScope() || document).querySelectorAll('button, a, [role="button"]')).find(
          (el) => {
            if (!isVisible(el) || isIgnoredHelperInput(el)) return false;
            return /^(launch|open)\s*(lab|app|tool|workspace|notebook)$/i.test(
              normalizeText(el.innerText)
            );
          }
        );

        let clickedLaunch = false;
        if (launchBtn) {
          clickedLaunch = true;
          root.banner?.show('Full Course Mode: Launching lab & checking workspace...', 'info');
          clickElement(launchBtn);
          await sleep(1600);
          await handlePreStartDialog();
          checkHonorCodeBoxes();

          const postLaunchDeadline = Date.now() + 5000;
          while (Date.now() < postLaunchDeadline) {
            if (window.CourseraFullKitLab?.hasEditor()) {
              const inlineRes = await window.CourseraFullKitLab.solveActiveLabFrame({
                instructions: instructionsBeforeTab,
                autoSubmit,
              });
              if (inlineRes?.handled) {
                return inlineRes.submitted
                  ? { status: 'submitted', questionsCount: 0, warning: inlineRes.message }
                  : { status: 'filled', questionsCount: 0, reason: inlineRes.reason || inlineRes.message };
              }
            }
            const postMarkBtn = findMarkCompleteButton();
            if (postMarkBtn) {
              return completeMarkCompleteFlow(postMarkBtn, ctx);
            }
            const quickDone = await isItemConfirmedCompletedOrPassed(ctx);
            if (quickDone.completed || quickDone.passed) {
              return { status: 'passed', questionsCount: 0, warning: 'Lab completed on launch.' };
            }
            if (scrapeAssessment().length > 0) {
              ready = { state: 'questions', count: scrapeAssessment().length };
              break;
            }
            await sleep(600);
          }
        }

        if (ready.state !== 'questions') {
          if (/programming/i.test(ctx.itemType) || clickedLaunch || document.querySelector('iframe')) {
            return {
              status: 'solve_external_lab',
              instructions: instructionsBeforeTab,
              questionsCount: 0,
            };
          }
          const apiRes = await root.api.markCurrentItemCompleted({ forceWidget: true });
          if (apiRes?.success) {
            if (await waitForMarkCompleteConfirmation(ctx, 6000)) {
              return { status: 'passed', questionsCount: 0, warning: 'Lab/widget marked complete & verified.' };
            }
            return {
              status: 'verify_reload',
              questionsCount: 0,
              warning: 'Verifying lab completion after refresh...',
            };
          }
        }
      }
      if (ready.state === 'questions') {
        // Continue below into quiz solver
      } else if (ready.state === 'manual_lab') {
        return { status: 'skipped', reason: ready.reason };
      } else {
        return {
          status: 'skipped',
          reason: 'No solvable fields found (locked, already passed, or external lab).',
        };
      }
    }

    if (ready.state !== 'questions') {
      return {
        status: 'skipped',
        reason: 'No solvable fields found (locked, already passed, or external lab).',
      };
    }

    let res = await solveCurrentQuiz(courseContext, {
      autoSubmit,
      instructionsContext: instructionsBeforeTab,
      openCoverIfNeeded: false,
      bypassCache: false,
    });

    // If graded below pass and a Retry / Try again button is available, clear wrong cache via bypassCache for 1 retake
    if (res.success && !res.submitted && res.failed && res.canRetry && res.retryBtn && autoSubmit) {
      root.banner?.show('Assessment did not pass — retrying once with fresh AI answers...', 'warning');
      clickElement(res.retryBtn);
      await sleep(1500);
      await handlePreStartDialog();
      await ensureSubmissionTabOpen();
      const retryReady = await waitForQuestionsOrCover(12000);
      if (retryReady.state === 'questions') {
        res = await solveCurrentQuiz(courseContext, {
          autoSubmit,
          instructionsContext: instructionsBeforeTab,
          openCoverIfNeeded: false,
          bypassCache: true,
        });
      }
    }

    if (!res.success) {
      if (res.skipped) {
        return { status: 'skipped', reason: res.error || 'Skipped.' };
      }
      return { status: 'error', reason: res.error || 'Failed to solve assessment.' };
    }

    if (res.submitted) {
      return {
        status: res.passed ? 'passed' : 'submitted',
        questionsCount: res.count,
        warning: res.detail || res.warning || null,
      };
    }

    return {
      status: res.failed ? 'failed' : 'filled',
      questionsCount: res.count,
      warning: res.warning || 'Assignment was not confirmed passed or submitted.',
    };
  }

  async function applyRawJsonAnswers(rawJsonText, { autoSubmit = false } = {}) {
    await ensureSubmissionTabOpen();
    const questions = scrapeAssessment();
    if (!questions || questions.length === 0) {
      return { success: false, error: 'No questions or input fields detected on this page.' };
    }
    const answers = parseAnswersJson(rawJsonText);
    const applied = await applyAnswersToDOM(answers, questions);
    await sleep(400);

    if (autoSubmit) {
      const submitRes = await submitQuizAttempt(root.api?.getCourseContext());
      root.banner?.show(
        submitRes.submitted ? 'Applied & submitted answers!' : `Applied (${submitRes.reason})`,
        submitRes.submitted ? 'success' : 'warning',
        4500
      );
      return { success: true, submitted: submitRes.submitted, applied };
    }

    root.banner?.show(`Applied ${applied} answer(s) from pasted JSON!`, 'success', 4000);
    return { success: true, submitted: false, applied };
  }

  root.quiz = {
    scrapeAssessment,
    applyAnswersToDOM,
    applyRawJsonAnswers,
    solveCurrentQuiz,
    processQuizForFullCourse,
    getCompletedIdsFromDom,
    isItemConfirmedCompletedOrPassed,
  };
})();
