/**
 * Coursera Full Kit — Lab & Programming Assignment IDE Helper
 * Supports inline Coursera editors, iframes, Jupyter, Vocareum, CodeMirror, Ace, and Monaco/VS Code Web.
 */
(function () {
  if (window.__courseraFullKitLabHelperAttached) return;
  window.__courseraFullKitLabHelperAttached = true;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const PILL_ID = 'cfk-lab-assistant-pill';

  function norm(str) {
    return String(str || '').replace(/\s+/g, ' ').trim();
  }

  function isShown(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function clickEl(el) {
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
      try {
        el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
      } catch (_) {}
    }
    el.click();
  }

  function detectEditor() {
    // 1. CodeMirror v5
    const cm5List = Array.from(document.querySelectorAll('.CodeMirror')).filter(isShown);
    if (cm5List.length > 0) {
      const target = cm5List[cm5List.length - 1];
      return {
        kind: 'codemirror5',
        node: target,
        read: () => {
          if (target.CodeMirror?.getValue) return target.CodeMirror.getValue();
          return Array.from(target.querySelectorAll('.CodeMirror-line'))
            .map((l) => l.innerText)
            .join('\n');
        },
        write: async (code) => {
          if (target.CodeMirror?.setValue) {
            target.CodeMirror.setValue(code);
            return true;
          }
          const ta = target.querySelector('textarea');
          return replaceViaInputArea(ta, code);
        },
      };
    }

    // 2. CodeMirror v6 / JupyterLab
    const cm6List = Array.from(document.querySelectorAll('.cm-editor .cm-content')).filter(isShown);
    if (cm6List.length > 0) {
      const target = cm6List[cm6List.length - 1];
      return {
        kind: 'codemirror6',
        node: target,
        read: () => target.innerText || target.textContent || '',
        write: async (code) => replaceContentEditableCode(target, code),
      };
    }

    // 3. Monaco Editor / VS Code Web
    const monacoList = Array.from(document.querySelectorAll('.monaco-editor')).filter(isShown);
    if (monacoList.length > 0) {
      const target = monacoList[monacoList.length - 1];
      const inputArea = target.querySelector('textarea.inputarea');
      return {
        kind: 'monaco',
        node: target,
        read: () => {
          const lines = Array.from(target.querySelectorAll('.view-line'));
          return lines.map((l) => l.innerText.replace(/\u00a0/g, ' ')).join('\n');
        },
        write: async (code) => replaceViaInputArea(inputArea, code, target),
      };
    }

    // 4. Ace Editor (Vocareum / classic labs)
    const aceList = Array.from(document.querySelectorAll('.ace_editor')).filter(isShown);
    if (aceList.length > 0) {
      const target = aceList[aceList.length - 1];
      const ta = target.querySelector('textarea.ace_text-input');
      return {
        kind: 'ace',
        node: target,
        read: () => {
          const lines = Array.from(target.querySelectorAll('.ace_line'));
          return lines.map((l) => l.innerText).join('\n');
        },
        write: async (code) => replaceViaInputArea(ta, code, target),
      };
    }

    // 5. Large visible code textarea (outside extension overlays / search bars)
    const textareas = Array.from(document.querySelectorAll('textarea')).filter((ta) => {
      if (!isShown(ta) || ta.disabled || ta.readOnly) return false;
      if (ta.closest('#cfk-nokey-overlay, #cfk-lab-assistant-pill, header, nav')) return false;
      const rect = ta.getBoundingClientRect();
      return rect.height >= 90 && rect.width >= 200;
    });
    if (textareas.length > 0) {
      const ta = textareas[0];
      return {
        kind: 'textarea',
        node: ta,
        read: () => ta.value || '',
        write: async (code) => {
          const setter = Object.getOwnPropertyDescriptor(
            window.HTMLTextAreaElement.prototype,
            'value'
          )?.set;
          ta.focus();
          if (setter) setter.call(ta, code);
          else ta.value = code;
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          ta.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        },
      };
    }

    return null;
  }

  async function replaceContentEditableCode(el, code) {
    if (!el) return false;
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    await sleep(60);
    const ok = document.execCommand?.('insertText', false, code);
    if (!ok) {
      el.textContent = code;
    }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: code, inputType: 'insertText' }));
    return true;
  }

  async function replaceViaInputArea(inputArea, code, editorSurface) {
    if (!inputArea) return false;
    (editorSurface || inputArea).click?.();
    inputArea.focus();
    await sleep(80);

    // Select all inside editor input
    for (const meta of [true, false]) {
      inputArea.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'a',
          code: 'KeyA',
          ctrlKey: !meta,
          metaKey: meta,
          bubbles: true,
          cancelable: true,
        })
      );
    }
    document.execCommand?.('selectAll');
    await sleep(80);

    let pasted = false;
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', code);
      pasted = inputArea.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
      );
    } catch (_) {
      pasted = false;
    }

    const inserted = document.execCommand?.('insertText', false, code);
    if (!inserted && !pasted) {
      inputArea.value = code;
      inputArea.dispatchEvent(new InputEvent('input', { bubbles: true, data: code }));
    }
    inputArea.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  function extractActiveFileName() {
    const tabSelectors = [
      '.tab.active .label-name',
      '.tabs-container .tab.active',
      '[role="tab"][aria-selected="true"]',
      '.jp-mod-current .lm-TabBar-tabLabel',
      '.ace_tabs .active',
    ];
    for (const sel of tabSelectors) {
      const el = document.querySelector(sel);
      if (el && isShown(el)) {
        const txt = norm(el.innerText);
        if (txt && txt.length < 80) return txt;
      }
    }
    return '';
  }

  function extractLabInstructions() {
    const selectors = [
      '[data-testid="assignment-instructions"]',
      '[data-testid="cml-viewer"]',
      '.jp-MarkdownOutput',
      '.instructions',
      '.problem-description',
      '#instructions',
      'main',
    ];
    const parts = [];
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isShown(el)) continue;
        const txt = (el.innerText || '').trim();
        if (txt && txt.length > 40) parts.push(txt);
      }
      if (parts.join('\n').length > 2500) break;
    }
    const combined = parts.join('\n\n') || document.body?.innerText || '';
    return combined.slice(0, 4500);
  }

  function findLabSubmitButton() {
    const candidates = Array.from(
      document.querySelectorAll('button, input[type="submit"], a[role="button"], [role="button"]')
    );
    const patterns = [
      /^submit(\s*(assignment|lab|code|work|for\s*grading))?$/i,
      /^save\s*(&|and)\s*submit/i,
      /^turn\s*in/i,
      /^run\s*&?\s*submit/i,
      /^grade(\s*assignment)?$/i,
    ];
    return (
      candidates.find((btn) => {
        if (!isShown(btn) || btn.disabled || btn.getAttribute('aria-disabled') === 'true') {
          return false;
        }
        if (btn.closest('#cfk-lab-assistant-pill, #cfk-nokey-overlay, header, nav')) {
          return false;
        }
        const txt = norm(btn.innerText || btn.value || btn.getAttribute('aria-label'));
        if (/feedback|bug|issue|report|cancel|close/i.test(txt)) return false;
        return patterns.some((re) => re.test(txt));
      }) || null
    );
  }

  function requestLabCodeFromBackground(payload) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ action: 'solveLabCode', ...payload }, (res) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message || 'Lab AI worker error.'));
          return;
        }
        if (res?.error) {
          reject(new Error(res.error));
          return;
        }
        if (!res?.code) {
          reject(new Error('AI returned empty code.'));
          return;
        }
        resolve(res);
      });
    });
  }

  async function solveActiveLabFrame({ instructions = '', autoSubmit = true } = {}) {
    const editor = detectEditor();
    if (!editor) {
      return { handled: false, reason: 'No active code editor detected in this frame.' };
    }

    const fileName = extractActiveFileName();
    const starterCode = editor.read();
    const combinedInstructions = [instructions, extractLabInstructions()].filter(Boolean).join('\n\n');

    setPillStatus('Generating solution with AI...');
    const aiRes = await requestLabCodeFromBackground({
      fileName,
      starterCode: String(starterCode || '').slice(0, 6000),
      instructions: combinedInstructions.slice(0, 5000),
    });

    setPillStatus(`Writing code into ${editor.kind}...`);
    const wrote = await editor.write(aiRes.code);
    if (!wrote) {
      setPillStatus('Could not write into editor.');
      return { handled: true, submitted: false, reason: 'Editor input rejected programmatic write.' };
    }

    await sleep(600);

    // Save shortcut (Ctrl+S / Cmd+S) in browser IDEs like VS Code Web / Vocareum
    try {
      editor.node.dispatchEvent(
        new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true })
      );
    } catch (_) {}

    let submitted = false;
    if (autoSubmit) {
      const submitBtn = findLabSubmitButton();
      if (submitBtn) {
        setPillStatus('Submitting lab...');
        clickEl(submitBtn);
        await sleep(1200);
        const modalConfirm = findLabSubmitButton();
        if (modalConfirm && modalConfirm !== submitBtn) {
          clickEl(modalConfirm);
          await sleep(1200);
        }
        submitted = true;
      }
    }

    const msg = submitted
      ? `Solved (${aiRes.modelUsed}) & clicked Submit!`
      : `Applied code (${aiRes.modelUsed}) — click Submit in the lab when ready.`;
    setPillStatus(msg);
    return {
      handled: true,
      submitted,
      fileName,
      modelUsed: aiRes.modelUsed,
      message: msg,
    };
  }

  function setPillStatus(text) {
    const el = document.getElementById(`${PILL_ID}-status`);
    if (el) el.textContent = text;
  }

  function isExternalLabHost() {
    return /labs\.coursera\.org|coursera-labs\.org|vocareum\.com/i.test(window.location.hostname);
  }

  function maybeMountLabAssistantPill() {
    if (document.getElementById(PILL_ID)) return;
    if (!isExternalLabHost() && !detectEditor()) return;

    const pill = document.createElement('div');
    pill.id = PILL_ID;
    pill.style.cssText =
      'position:fixed;bottom:16px;right:16px;z-index:2147483646;background:rgba(15,23,42,0.94);color:#f8fafc;border:1px solid rgba(99,102,241,0.55);border-radius:12px;padding:10px 12px;font-family:ui-sans-serif,system-ui,sans-serif;font-size:12px;box-shadow:0 12px 30px rgba(0,0,0,0.4);max-width:290px;display:flex;flex-direction:column;gap:8px;';

    pill.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
        <strong style="color:#a5b4fc;font-size:12px;">Coursera Full Kit · Lab AI</strong>
        <button id="${PILL_ID}-close" style="background:none;border:none;color:#94a3b8;cursor:pointer;font-size:14px;line-height:1;">&times;</button>
      </div>
      <div id="${PILL_ID}-status" style="color:#cbd5e1;font-size:11px;line-height:1.35;">Open the file to edit, then run AI Solve.</div>
      <div style="display:flex;gap:6px;">
        <button id="${PILL_ID}-solve" style="flex:1;padding:6px 8px;border:none;border-radius:7px;background:#4f46e5;color:#fff;font-weight:600;font-size:11px;cursor:pointer;">AI Solve File</button>
        <button id="${PILL_ID}-submit" style="flex:1;padding:6px 8px;border:none;border-radius:7px;background:#059669;color:#fff;font-weight:600;font-size:11px;cursor:pointer;">Solve &amp; Submit</button>
      </div>
    `;

    document.body?.appendChild(pill);

    pill.querySelector(`#${PILL_ID}-close`).addEventListener('click', () => pill.remove());
    pill.querySelector(`#${PILL_ID}-solve`).addEventListener('click', () => {
      solveActiveLabFrame({ autoSubmit: false }).catch((err) => setPillStatus(err.message));
    });
    pill.querySelector(`#${PILL_ID}-submit`).addEventListener('click', () => {
      solveActiveLabFrame({ autoSubmit: true }).catch((err) => setPillStatus(err.message));
    });
  }

  // Wait briefly for lazy-mounted editors before showing the Lab Assistant pill
  setTimeout(maybeMountLabAssistantPill, 1800);
  setTimeout(maybeMountLabAssistantPill, 4500);

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.action === 'pingLabHelper') {
      if (!detectEditor()) return false;
      sendResponse({ ok: true, fileName: extractActiveFileName(), host: window.location.hostname });
      return false;
    }

    if (message.action === 'solveLabFrame') {
      if (!detectEditor()) {
        // Leave other frames/main page free to answer if this frame has no editor
        return false;
      }
      solveActiveLabFrame({
        instructions: message.instructions || '',
        autoSubmit: message.autoSubmit !== false,
      })
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ handled: true, submitted: false, reason: err.message }));
      return true;
    }

    return false;
  });

  window.CourseraFullKitLab = {
    hasEditor: () => Boolean(detectEditor()),
    solveActiveLabFrame,
    extractLabInstructions,
  };
})();
