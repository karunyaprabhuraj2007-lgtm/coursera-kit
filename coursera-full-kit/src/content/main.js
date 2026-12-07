/**
 * Coursera Full Kit — Content Script Coordinator
 * Bridges MAIN-world interceptor captures, popup commands, API automation, and quiz solver.
 */
(function () {
  if (window.__courseraFullKitMainAttached) return;
  window.__courseraFullKitMainAttached = true;

  const root = (window.CourseraFullKit = window.CourseraFullKit || {});

  const bulkState = {
    running: false,
    stopRequested: false,
    current: 0,
    total: 0,
    failed: 0,
    message: '',
  };

  function broadcastProgress(payload) {
    try {
      Promise.resolve(
        chrome.runtime.sendMessage({ action: 'progressUpdate', ...payload })
      ).catch(() => {});
    } catch (_) {
      // Popup may be closed; in-page banner still displays live progress
    }
  }

  // Listen to passive captures from MAIN-world intercept.js
  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      !event.data ||
      event.data.source !== 'coursera-full-kit-interceptor'
    ) {
      return;
    }

    const { response, request } = event.data;
    let userId = null;
    let courseSlug = null;
    let authToken = null;

    if (response?.context?.dispatcher?.stores?.ApplicationStore?.userData?.id) {
      userId = response.context.dispatcher.stores.ApplicationStore.userData.id;
    }

    if (!userId && request?.url) {
      const userMatch = request.url.match(/user\/(\d+)/) || request.url.match(/userId=(\d+)/);
      if (userMatch) userId = userMatch[1];
    }

    if (request?.headers) {
      const pairs = Array.isArray(request.headers)
        ? request.headers
        : Object.entries(request.headers);
      for (const [name, value] of pairs) {
        if (String(name).toLowerCase() === 'x-csrf3-token' && value) {
          authToken = value;
          break;
        }
      }
    }

    if (request?.url && (request.url.includes('api/onDemandCourses.v1') || request.url.includes('slug='))) {
      try {
        const params = new URL(request.url, window.location.origin).searchParams;
        if (params.has('slug')) courseSlug = params.get('slug');
      } catch (_) {
        // Ignore malformed URLs
      }
    }

    root.api?.updateCapture({ userId, courseSlug, authToken });
  });

  async function runBulkCompletion({ suppressDoneBanner = false } = {}) {
    if (bulkState.running) {
      return { success: false, error: 'Bulk completion is already running.' };
    }

    bulkState.running = true;
    bulkState.stopRequested = false;
    bulkState.current = 0;
    bulkState.total = 0;
    bulkState.failed = 0;
    bulkState.message = 'Initializing...';

    root.banner?.show('Completing course videos & readings...', 'info');
    broadcastProgress({ ...bulkState, status: 'running' });

    try {
      const summary = await root.api.markAllItemsCompleted({
        shouldStop: () => bulkState.stopRequested,
        onProgress: ({ current, total, failed, message }) => {
          bulkState.current = current;
          bulkState.total = total;
          bulkState.failed = failed || 0;
          bulkState.message = message;

          root.banner?.show(message, 'info');
          broadcastProgress({ ...bulkState, status: 'running' });
          try {
            Promise.resolve(
              chrome.runtime.sendMessage({
                action: 'fullCourseMediaProgress',
                current,
                total,
                failed: failed || 0,
                message,
              })
            ).catch(() => {});
          } catch (_) {
            // Ignore when background listener isn't tracking full-course mode
          }
        },
      });

      bulkState.running = false;
      const doneMsg = summary.stopped
        ? `Stopped after ${summary.completed} / ${summary.total} items.`
        : summary.total === 0
        ? 'No videos or readings found in this course.'
        : `Completed ${summary.completed} / ${summary.total} items!`;

      bulkState.message = doneMsg;
      if (!suppressDoneBanner || summary.stopped) {
        root.banner?.show(doneMsg, summary.stopped ? 'warning' : 'success', 6000);
      }
      broadcastProgress({
        ...bulkState,
        status: summary.stopped ? 'stopped' : 'done',
        summary,
      });

      return { success: true, summary };
    } catch (err) {
      bulkState.running = false;
      bulkState.message = err.message || 'Bulk completion failed.';
      root.banner?.show(bulkState.message, 'error', 5500);
      broadcastProgress({ ...bulkState, status: 'error' });
      return { success: false, error: bulkState.message };
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.action === 'pingContent') {
      sendResponse({ ok: true });
      return false;
    }

    if (message.action === 'showBanner') {
      root.banner?.show(message.text, message.type || 'info', message.autoHideMs || 0);
      sendResponse({ ok: true });
      return false;
    }

    if (message.action === 'getContext') {
      const context = root.api?.getCourseContext();
      if (!context) {
        sendResponse({ error: 'Not on a Coursera course page.' });
        return false;
      }

      const questionsCount = root.quiz?.scrapeAssessment()?.length || 0;
      sendResponse({
        ...context,
        questionsCount,
        bulkState: { ...bulkState },
      });
      return false;
    }

    if (message.action === 'getSyllabus') {
      const context = root.api?.getCourseContext();
      if (!context) {
        sendResponse({ success: false, error: 'Open a Coursera course page first.' });
        return false;
      }

      root.api
        .getCourseSyllabus(context.courseSlug)
        .then((syllabus) => sendResponse({ success: true, syllabus }))
        .catch((err) => sendResponse({ success: false, error: err.message }));
      return true;
    }

    if (message.action === 'markCompleted') {
      root.banner?.show('Marking current item as completed...', 'info');
      root.api
        .markCurrentItemCompleted()
        .then((res) => {
          root.banner?.show(res.message || res.error, res.success ? 'success' : 'error', 4000);
          sendResponse(res);
        })
        .catch((err) => {
          root.banner?.show(err.message, 'error', 4500);
          sendResponse({ success: false, error: err.message });
        });
      return true;
    }

    if (message.action === 'markAllCompleted') {
      if (bulkState.running) {
        sendResponse({ success: false, error: 'Bulk completion is already running.' });
        return false;
      }
      runBulkCompletion();
      sendResponse({ success: true, message: 'Bulk completion started.' });
      return false;
    }

    if (message.action === 'getQuizzesList') {
      const context = root.api?.getCourseContext();
      if (!context) {
        sendResponse({ success: false, error: 'Open a Coursera course page first.' });
        return false;
      }

      (async () => {
        try {
          const [syllabus, completedIds] = await Promise.all([
            root.api.getCourseSyllabus(context.courseSlug),
            root.api.getCompletedItemIds(context.courseSlug),
          ]);
          const allQuizzes = syllabus.items.filter(
            (item) => item.category === 'assessment' || item.category === 'widget'
          );
          const quizzes = allQuizzes.filter((item) => !completedIds.has(item.id));
          sendResponse({
            success: true,
            courseSlug: context.courseSlug,
            quizzes,
            alreadyCompletedCount: allQuizzes.length - quizzes.length,
          });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    if (message.action === 'runMediaAndGetQuizzes') {
      const context = root.api?.getCourseContext();
      if (!context) {
        sendResponse({ success: false, error: 'Open a Coursera course page first.' });
        return false;
      }

      (async () => {
        try {
          const syllabus = await root.api.getCourseSyllabus(context.courseSlug);
          const mediaResult = await runBulkCompletion({ suppressDoneBanner: true });
          const completedIds = await root.api.getCompletedItemIds(context.courseSlug);
          const allQuizzes = syllabus.items.filter(
            (item) => item.category === 'assessment' || item.category === 'widget'
          );
          const quizzes = allQuizzes.filter((item) => !completedIds.has(item.id));
          sendResponse({
            success: mediaResult.success,
            error: mediaResult.error,
            summary: mediaResult.summary,
            courseSlug: context.courseSlug,
            quizzes,
            alreadyCompletedCount: allQuizzes.length - quizzes.length,
          });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    if (message.action === 'stopBulkCompleted') {
      if (bulkState.running) {
        bulkState.stopRequested = true;
        bulkState.message = 'Stopping after current batch...';
        sendResponse({ success: true });
      } else {
        sendResponse({ success: false, error: 'No active bulk run.' });
      }
      return false;
    }

    if (message.action === 'solveQuizDirectly') {
      const context = root.api?.getCourseContext();
      sendResponse({ status: 'started' });
      root.quiz?.solveCurrentQuiz(context, { autoSubmit: Boolean(message.autoSubmit) });
      return false;
    }

    if (message.action === 'processQuizPageForAutoMode') {
      const context = root.api?.getCourseContext();
      root.quiz
        .processQuizForFullCourse({
          autoSubmit: message.autoSubmit !== false,
          courseContext: context,
        })
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ status: 'error', reason: err.message }));
      return true;
    }

    if (message.action === 'checkCurrentItemCompleted') {
      const context = root.api?.getCourseContext();
      root.quiz
        ?.isItemConfirmedCompletedOrPassed(context)
        .then((res) => sendResponse({ completed: Boolean(res?.completed || res?.passed), source: res?.source }))
        .catch(() => sendResponse({ completed: false }));
      return true;
    }

    if (message.action === 'applyRawJsonAnswers') {
      root.quiz
        .applyRawJsonAnswers(message.rawJson, { autoSubmit: Boolean(message.autoSubmit) })
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ success: false, error: err.message }));
      return true;
    }

    if (message.action === 'getDomItemLinks') {
      sendResponse({
        links: root.api?.getDomLinkObject() || {},
        completedIds: root.quiz?.getCompletedIdsFromDom?.() || [],
      });
      return false;
    }

    if (message.action === 'getSelection') {
      const raw = root.quiz?.scrapeAssessment() || [];
      const data = raw.map(({ entryIndex, ...rest }) => rest);
      sendResponse({ data });
      return false;
    }

    return false;
  });
})();
