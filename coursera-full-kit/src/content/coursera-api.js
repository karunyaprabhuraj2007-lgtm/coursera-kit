/**
 * Coursera Full Kit — Coursera API & Completion Engine
 * Combines reliable cookie/API CSRF auth, video progress reporting,
 * supplement completion, syllabus extraction, and rate-limited batch execution.
 */
(function () {
  const root = (window.CourseraFullKit = window.CourseraFullKit || {});
  const BASE = 'https://www.coursera.org';
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const sessionCapture = {
    userId: null,
    courseSlug: null,
    authToken: null,
  };

  function updateCapture({ userId, courseSlug, authToken }) {
    if (userId) sessionCapture.userId = String(userId);
    if (courseSlug) sessionCapture.courseSlug = String(courseSlug);
    if (authToken) sessionCapture.authToken = String(authToken);
  }

  function getCsrfToken() {
    const match = document.cookie.match(/(^|;\s*)csrf3-token=([^;]+)/);
    if (match && match[2]) return match[2];
    return sessionCapture.authToken || '';
  }

  async function courseraFetch(url, options = {}) {
    const headers = {
      'X-Requested-With': 'XMLHttpRequest',
      'X-Coursera-Application': 'nautilus',
      'X-Coursera-Version': 'ondemand',
      ...options.headers,
    };

    const method = (options.method || 'GET').toUpperCase();
    if (method === 'GET') {
      delete headers['Content-Type'];
    } else if (!headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }

    const csrf = getCsrfToken();
    if (csrf) {
      headers['X-CSRF3-Token'] = csrf;
      headers['X-CSRFToken'] = csrf;
    }

    return fetch(url, {
      ...options,
      credentials: 'include',
      headers,
    });
  }

  function getCourseContext() {
    const url = window.location.href;
    const itemMatch = url.match(
      /\/learn\/([^/?#]+)\/(?!home(?:\/|$|\?|#))([^/?#]+)\/([^/?#]+)/
    );
    if (itemMatch) {
      return {
        courseSlug: itemMatch[1],
        itemType: itemMatch[2],
        itemId: itemMatch[3],
        isLessonPage: true,
        url,
      };
    }

    const courseMatch = url.match(/\/learn\/([^/?#]+)/);
    if (courseMatch) {
      return {
        courseSlug: courseMatch[1],
        itemType: 'course-home',
        itemId: null,
        isLessonPage: false,
        url,
      };
    }

    return null;
  }

  async function getCourseId(courseSlug) {
    try {
      const res = await courseraFetch(
        `${BASE}/api/onDemandCourses.v1?q=slug&slug=${encodeURIComponent(courseSlug)}&fields=id,name`
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return data?.elements?.[0]?.id ?? null;
    } catch (e) {
      console.warn('[CourseraFullKit] getCourseId error:', e.message);
      return null;
    }
  }

  async function getUserId() {
    if (sessionCapture.userId) return sessionCapture.userId;

    // 1. Inspect inline <script> payloads (dispatcher / Apollo state)
    try {
      const scripts = document.getElementsByTagName('script');
      for (const script of scripts) {
        const text = script.textContent;
        if (!text) continue;

        if (text.includes('"email_address"') && text.includes('"id"')) {
          const match = text.match(/"id"\s*:\s*(\d+)/);
          if (match?.[1]) {
            sessionCapture.userId = match[1];
            return match[1];
          }
        }

        if (text.includes('ROOT_QUERY') && text.includes('userId')) {
          const match2 = text.match(/"userId"\s*:\s*(\d+)/);
          if (match2?.[1]) {
            sessionCapture.userId = match2[1];
            return match2[1];
          }
        }
      }
    } catch (e) {
      console.warn('[CourseraFullKit] DOM userId parse error:', e.message);
    }

    // 2. Fallback to Coursera API
    try {
      const res = await courseraFetch(`${BASE}/api/users.v1?q=me&fields=id`);
      if (res.ok) {
        const data = await res.json();
        const userId = data?.elements?.[0]?.id ?? null;
        if (userId) {
          sessionCapture.userId = String(userId);
          return String(userId);
        }
      }
    } catch (e) {
      console.warn('[CourseraFullKit] users.v1 error:', e.message);
    }

    return null;
  }

  function extractVideoFromLecturePayload(data) {
    const linkedVideos = data?.linked?.['onDemandVideos.v1'];
    if (Array.isArray(linkedVideos) && linkedVideos.length > 0) {
      return linkedVideos[0];
    }
    if (data?.elements?.[0]?.video) {
      return data.elements[0].video;
    }
    return null;
  }

  async function getVideoMeta(courseId, itemId) {
    const fields = [
      'onDemandVideos.v1(id%2Cduration%2Cname%2Csources%2Csubtitles%2CsubtitlesVtt%2CsubtitlesTxt)',
      'disableSkippingForward',
      'startMs',
      'endMs',
    ].join('%2C');

    const url = `${BASE}/api/onDemandLectureVideos.v1/${courseId}~${itemId}/?includes=video&fields=${fields}`;

    try {
      const res = await courseraFetch(url);
      if (res.ok) {
        const data = await res.json();
        const video = extractVideoFromLecturePayload(data);
        if (video) {
          let durationMs = video.duration;
          if (!durationMs) {
            const videoEl = document.querySelector('video');
            if (videoEl?.duration && isFinite(videoEl.duration)) {
              durationMs = Math.round(videoEl.duration * 1000);
            }
          }
          return { videoId: video.id, duration: durationMs };
        }
      }
    } catch (e) {
      console.warn('[CourseraFullKit] getVideoMeta error:', e.message);
    }

    try {
      const videoEl = document.querySelector('video');
      if (videoEl?.duration && isFinite(videoEl.duration)) {
        return { videoId: itemId, duration: Math.round(videoEl.duration * 1000) };
      }
    } catch (_) {
      // Ignore DOM video fallback errors
    }

    return null;
  }

  async function reportVideoProgress(userId, courseId, videoId, duration) {
    const progressId = `${userId}~${courseId}~${videoId}`;
    const validDuration =
      typeof duration === 'number' && isFinite(duration) && duration > 0 ? duration : 9999999;
    const viewedUpTo = Math.max(0, validDuration - 1000);

    for (const method of ['POST', 'PUT']) {
      try {
        const res = await courseraFetch(`${BASE}/api/onDemandVideoProgresses.v1/${progressId}`, {
          method,
          body: JSON.stringify({ viewedUpTo, videoProgressId: progressId }),
        });
        if (res.ok || res.status === 204) return true;
      } catch (e) {
        console.warn(`[CourseraFullKit] reportProgress (${method}) error:`, e.message);
      }
    }
    return false;
  }

  async function markLectureCompleted(userId, courseId, courseSlug, itemId, isBulk = false) {
    const completeUrl = `${BASE}/api/opencourse.v1/user/${userId}/course/${courseSlug}/item/${itemId}/lecture/videoEvents/ended?autoEnroll=false`;

    // Step 1: Immediate completion request
    try {
      const res1 = await courseraFetch(completeUrl, {
        method: 'POST',
        body: JSON.stringify({ contentRequestBody: {} }),
      });
      if (res1.ok) return { success: true, step: 1 };
      if (res1.status === 403 || res1.status === 401) {
        return {
          success: false,
          error: `Error ${res1.status}: Permission denied. Ensure you are enrolled in this course.`,
        };
      }
    } catch (e) {
      console.warn('[CourseraFullKit] B1 videoEvents/ended error:', e.message);
    }

    // Step 2: Fetch video metadata or fallback to PUT progressState
    const meta = await getVideoMeta(courseId, itemId);
    if (!meta) {
      const putVariants = [
        `${BASE}/api/opencourse.v1/user/${userId}/course/${courseId}/item/${itemId}/progressState`,
        `${BASE}/api/opencourse.v1/user/${userId}/course/${courseSlug}/item/${itemId}/progressState`,
      ];
      for (const url of putVariants) {
        try {
          const fbRes = await courseraFetch(url, {
            method: 'PUT',
            body: JSON.stringify({ progressState: 'COMPLETED' }),
          });
          if (fbRes.ok) return { success: true, step: 'fallback-PUT' };
          if (fbRes.status === 403 || fbRes.status === 401) {
            return {
              success: false,
              error: `Error ${fbRes.status}: Permission denied (not enrolled).`,
            };
          }
        } catch (_) {
          // Try next variant
        }
      }
      return {
        success: false,
        error: 'Could not retrieve video metadata or update progressState. Reload the page and retry.',
      };
    }

    // Step 3: Report near-end watched progress
    const progressOk = await reportVideoProgress(userId, courseId, meta.videoId, meta.duration);

    // Step 4: Retry videoEvents/ended until backend commits progress
    const MAX_WAIT_MS = isBulk ? 20000 : 90000;
    const INTERVAL_MS = 3000;
    const startTime = Date.now();

    while (Date.now() - startTime < MAX_WAIT_MS) {
      await sleep(INTERVAL_MS);
      try {
        const retryRes = await courseraFetch(completeUrl, {
          method: 'POST',
          body: JSON.stringify({ contentRequestBody: {} }),
        });
        if (retryRes.ok) {
          return { success: true, step: 4, videoId: meta.videoId };
        }
        if (retryRes.status === 403 || retryRes.status === 401) {
          return {
            success: false,
            error: `Error ${retryRes.status}: Permission denied.`,
          };
        }
      } catch (e) {
        console.warn('[CourseraFullKit] B4 retry error:', e.message);
      }
    }

    if (progressOk) {
      return {
        success: true,
        step: 3,
        videoId: meta.videoId,
        message: 'Progress saved; Coursera may take a moment to update the UI.',
      };
    }

    return { success: false, error: 'Video completion timed out.' };
  }

  async function markSupplementCompleted(userId, courseId, itemId) {
    try {
      const res = await courseraFetch(`${BASE}/api/onDemandSupplementCompletions.v1`, {
        method: 'POST',
        body: JSON.stringify({
          courseId,
          itemId,
          userId: Number(userId) || userId,
        }),
      });

      if (res.ok) return { success: true };
      if (res.status === 403 || res.status === 401) {
        return {
          success: false,
          error: `Error ${res.status}: Permission denied. Ensure you are enrolled.`,
        };
      }
      return { success: false, error: `Reading completion returned HTTP ${res.status}.` };
    } catch (e) {
      return { success: false, error: `Reading completion failed: ${e.message}` };
    }
  }

  async function markWidgetCompleted(userId, courseId, courseSlug, itemId) {
    let anyOk = false;
    const putVariants = [
      `${BASE}/api/opencourse.v1/user/${userId}/course/${courseId}/item/${itemId}/progressState`,
      `${BASE}/api/opencourse.v1/user/${userId}/course/${courseSlug}/item/${itemId}/progressState`,
    ];
    for (const url of putVariants) {
      try {
        const res = await courseraFetch(url, {
          method: 'PUT',
          body: JSON.stringify({ progressState: 'COMPLETED' }),
        });
        if (res.ok) {
          anyOk = true;
          break;
        }
      } catch (_) {
        // Try fallback
      }
    }
    const suppRes = await markSupplementCompleted(userId, courseId, itemId);
    if (anyOk || suppRes?.success) {
      return { success: true };
    }
    return suppRes;
  }

  async function fetchCourseMaterials(courseSlug) {
    const includes =
      'modules,lessons,passableItemGroups,passableItemGroupChoices,passableLessonElements,items,tracks,gradePolicy,gradingParameters,embeddedContentMapping';
    const fields =
      'moduleIds,onDemandCourseMaterialModules.v1(name,slug,description,timeCommitment,lessonIds,optional,learningObjectives),onDemandCourseMaterialLessons.v1(name,slug,timeCommitment,elementIds,itemIds,optional,trackId),onDemandCourseMaterialPassableItemGroups.v1(requiredPassedCount,passableItemGroupChoiceIds,trackId),onDemandCourseMaterialPassableItemGroupChoices.v1(name,description,itemIds),onDemandCourseMaterialPassableLessonElements.v1(gradingWeight,isRequiredForPassing),onDemandCourseMaterialItems.v2(name,originalName,slug,timeCommitment,contentSummary,isLocked,lockableByItem,itemLockedReasonCode,trackId,lockedStatus,itemLockSummary),onDemandCourseMaterialTracks.v1(passablesCount),onDemandGradingParameters.v1(gradedAssignmentGroups),contentAtomRelations.v1(embeddedContentSourceCourseId,subContainerId)';
    const url = `${BASE}/api/onDemandCourseMaterials.v2/?q=slug&slug=${encodeURIComponent(
      courseSlug
    )}&includes=${includes}&fields=${fields}&showLockedItems=true`;

    const res = await courseraFetch(url);
    if (!res.ok) {
      throw new Error(`Failed to fetch course syllabus (HTTP ${res.status}).`);
    }
    return res.json();
  }

  function classifyItemType(item) {
    const rawType = item?.contentSummary?.typeName || item?.itemClass || 'unknown';
    const lower = String(rawType).toLowerCase();

    if (lower.includes('lecture')) return { typeName: rawType, category: 'lecture', route: 'lecture' };
    if (lower.includes('supplement')) {
      return { typeName: rawType, category: 'supplement', route: 'supplement' };
    }

    const widgetTypes = [
      'ungradedwidget',
      'discussionprompt',
      'ungradedlti',
      'ungradedplugin',
      'notebook',
    ];
    if (widgetTypes.some((t) => lower.includes(t))) {
      const route = lower.includes('discussion')
        ? 'discussionPrompt'
        : lower.includes('plugin')
        ? 'ungradedPlugin'
        : lower.includes('lti') || lower.includes('lab')
        ? 'ungradedLab'
        : 'supplement';
      return { typeName: rawType, category: 'widget', route };
    }

    const assessmentTypes = [
      'quiz',
      'exam',
      'gradedquiz',
      'practicequiz',
      'summativequiz',
      'staffgraded',
      'ungradedassignment',
      'assignment',
      'phasedpeer',
      'peer',
      'splitpeer',
      'teammatereview',
      'programming',
      'gradedlti',
      'lti',
      'gradedplugin',
      'plugin',
      'project',
      'lab',
      'wiseflow',
      'assessment',
      'challenge',
    ];
    const itemNameLower = String(item?.name || item?.originalName || '').toLowerCase();
    const nameLooksLikeAssessment =
      /quiz|exam|assignment|practical|practice|lab|project|peer|challenge|assessment|test/.test(
        itemNameLower
      );

    if (assessmentTypes.some((t) => lower.includes(t)) || nameLooksLikeAssessment) {
      const route = lower.includes('exam')
        ? 'exam'
        : lower.includes('programming')
        ? 'programming'
        : lower.includes('teammatereview')
        ? 'teammate-review'
        : lower.includes('peer')
        ? 'peer'
        : lower.includes('staffgraded') ||
          lower.includes('ungradedassignment') ||
          lower.includes('assignment')
        ? 'assignment-submission'
        : lower.includes('plugin')
        ? 'ungradedPlugin'
        : lower.includes('lti') || lower.includes('lab')
        ? 'ungradedLab'
        : 'quiz';
      return { typeName: rawType, category: 'assessment', route };
    }

    // Never silently drop unknown item types: try widget API first, and visit in Phase 2 if needed
    return { typeName: rawType, category: 'widget', route: 'assignment-submission' };
  }

  function buildDomLinkMap() {
    const map = new Map();
    const links = document.querySelectorAll('a[href*="/learn/"]');
    for (const a of links) {
      const href = a.getAttribute('href') || '';
      const match = href.match(/\/learn\/[^/]+\/(?!home(?:\/|$|\?|#))[^/]+\/([^/?#]+)/);
      if (match?.[1]) {
        map.set(match[1], href.startsWith('http') ? href : `${BASE}${href}`);
      }
    }
    return map;
  }

  function getDomLinkObject() {
    const obj = {};
    for (const [id, url] of buildDomLinkMap().entries()) {
      obj[id] = url;
    }
    return obj;
  }

  async function getCourseSyllabus(courseSlug) {
    const material = await fetchCourseMaterials(courseSlug);
    const courseId = material?.elements?.[0]?.id || null;
    const rawItems = material?.linked?.['onDemandCourseMaterialItems.v2'] || [];
    const rawModules = material?.linked?.['onDemandCourseMaterialModules.v1'] || [];
    const rawLessons = material?.linked?.['onDemandCourseMaterialLessons.v1'] || [];

    const domLinks = buildDomLinkMap();

    const itemById = new Map();
    const counts = { lectures: 0, supplements: 0, assessments: 0, other: 0, total: 0 };
    const normalizedItems = [];

    for (const item of rawItems) {
      if (!item?.id) continue;
      const { typeName, category, route } = classifyItemType(item);
      const itemUrl =
        domLinks.get(item.id) ||
        `${BASE}/learn/${courseSlug}/${route}/${item.id}${item.slug ? `/${item.slug}` : ''}`;

      const entry = {
        id: item.id,
        name: item.name || item.originalName || item.id,
        slug: item.slug || '',
        typeName,
        category,
        isLocked: Boolean(item.isLocked),
        url: itemUrl,
      };

      itemById.set(item.id, entry);
      normalizedItems.push(entry);

      counts.total += 1;
      if (category === 'lecture') counts.lectures += 1;
      else if (category === 'supplement') counts.supplements += 1;
      else if (category === 'assessment') counts.assessments += 1;
      else counts.other += 1;
    }

    // Group into modules if metadata is available
    const lessonById = new Map(rawLessons.map((l) => [l.id, l]));
    const moduleList = [];
    const moduleIds = material?.elements?.[0]?.moduleIds || rawModules.map((m) => m.id);
    const moduleById = new Map(rawModules.map((m) => [m.id, m]));

    for (const modId of moduleIds) {
      const mod = moduleById.get(modId);
      if (!mod) continue;
      const modItems = [];
      for (const lessonId of mod.lessonIds || []) {
        const lesson = lessonById.get(lessonId);
        if (!lesson) continue;
        const ids = lesson.itemIds || lesson.elementIds || [];
        for (const id of ids) {
          const item = itemById.get(id);
          if (item) modItems.push(item);
        }
      }
      moduleList.push({
        id: mod.id,
        name: mod.name || 'Module',
        items: modItems,
      });
    }

    return {
      courseId,
      courseSlug,
      counts,
      items: normalizedItems,
      modules: moduleList,
    };
  }

  async function markCurrentItemCompleted({ forceWidget = false } = {}) {
    const context = getCourseContext();
    if (!context || !context.isLessonPage) {
      return {
        success: false,
        error: 'Open a Coursera lecture or reading page first.',
      };
    }

    const { courseSlug, itemType, itemId } = context;

    if (
      !forceWidget &&
      itemType !== 'lecture' &&
      itemType !== 'supplement' &&
      !/lab|widget|plugin|discussion/i.test(itemType)
    ) {
      return {
        success: false,
        error: `Current item type "${itemType}" is an assessment/quiz page — use the Quiz AI tab.`,
      };
    }

    const courseId = await getCourseId(courseSlug);
    if (!courseId) {
      return { success: false, error: 'Could not fetch courseId from Coursera API.' };
    }

    const userId = await getUserId();
    if (!userId) {
      return { success: false, error: 'Could not detect userId. Ensure you are logged in to Coursera.' };
    }

    if (itemType === 'lecture') {
      const result = await markLectureCompleted(userId, courseId, courseSlug, itemId, false);
      const msg = result.message || (result.success ? 'Video marked as completed!' : result.error);
      return { ...result, message: msg, itemType, courseId, userId, itemId };
    }

    if (itemType === 'supplement') {
      const result = await markSupplementCompleted(userId, courseId, itemId);
      const msg = result.success ? 'Reading marked as completed!' : result.error;
      return { ...result, message: msg, itemType, courseId, userId, itemId };
    }

    const result = await markWidgetCompleted(userId, courseId, courseSlug, itemId);
    const msg = result.success ? 'Lab / practical item marked as completed!' : result.error;
    return { ...result, message: msg, itemType, courseId, userId, itemId };
  }

  async function markAllItemsCompleted({ onProgress, shouldStop } = {}) {
    const context = getCourseContext();
    if (!context) {
      throw new Error('Open a Coursera course page (/learn/...) first.');
    }

    const { courseSlug } = context;
    onProgress?.({ current: 0, total: 0, message: 'Loading course syllabus...' });

    const syllabus = await getCourseSyllabus(courseSlug);
    const courseId = syllabus.courseId || (await getCourseId(courseSlug));
    if (!courseId) {
      throw new Error('Could not resolve internal courseId.');
    }

    const userId = await getUserId();
    if (!userId) {
      throw new Error('Could not detect userId. Make sure you are signed in to Coursera.');
    }

    const mediaItems = syllabus.items.filter(
      (item) =>
        item.category === 'lecture' ||
        item.category === 'supplement' ||
        item.category === 'widget'
    );

    const alreadyDoneIds = await getCompletedItemIds(courseSlug, { userId, courseId });
    const pendingMediaItems = mediaItems.filter((item) => !alreadyDoneIds.has(item.id));
    const alreadyDoneCount = mediaItems.length - pendingMediaItems.length;

    const total = pendingMediaItems.length;
    if (total === 0) {
      return {
        completed: alreadyDoneCount,
        failed: 0,
        total: alreadyDoneCount,
        skippedAlreadyDone: alreadyDoneCount,
        stopped: false,
        failedWidgetIds: [],
      };
    }

    const BATCH_SIZE = 5;
    let completed = 0;
    let failed = 0;
    let stopped = false;
    const failedWidgetIds = [];

    onProgress?.({
      current: 0,
      total,
      message: alreadyDoneCount
        ? `Skipping ${alreadyDoneCount} completed; processing ${total} incomplete item(s)...`
        : `Processing 0 / ${total} items...`,
    });

    for (let i = 0; i < total; i += BATCH_SIZE) {
      if (shouldStop?.()) {
        stopped = true;
        break;
      }

      const batch = pendingMediaItems.slice(i, i + BATCH_SIZE);
      await Promise.all(
        batch.map(async (item) => {
          try {
            let res;
            if (item.category === 'lecture') {
              res = await markLectureCompleted(userId, courseId, courseSlug, item.id, true);
            } else if (item.category === 'supplement') {
              res = await markSupplementCompleted(userId, courseId, item.id);
            } else {
              res = await markWidgetCompleted(userId, courseId, courseSlug, item.id);
              if (!res.success) failedWidgetIds.push(item.id);
            }

            if (!res.success) failed += 1;
          } catch (e) {
            failed += 1;
            if (item.category === 'widget') failedWidgetIds.push(item.id);
            console.warn('[CourseraFullKit] Bulk item error:', item.id, e.message);
          }
        })
      );

      completed += batch.length;
      onProgress?.({
        current: Math.min(completed, total),
        total,
        failed,
        message: `Processing: ${Math.min(completed, total)} / ${total} items...`,
      });

      if (i + BATCH_SIZE < total && !shouldStop?.()) {
        await sleep(1600);
      }
    }

    return { completed, failed, total, stopped, failedWidgetIds };
  }

  async function getCompletedItemIds(courseSlug, { userId: knownUserId, courseId: knownCourseId } = {}) {
    const completedIds = new Set();
    try {
      const domIds = root.quiz?.getCompletedIdsFromDom?.() || [];
      for (const id of domIds) completedIds.add(id);
    } catch (_) {
      // Ignore DOM scan failures
    }

    if (!courseSlug) return completedIds;

    const [userId, courseId] = await Promise.all([
      knownUserId || getUserId(),
      knownCourseId || getCourseId(courseSlug),
    ]);
    if (!userId || !courseId) return completedIds;

    try {
      const progressId = `${userId}~${courseId}`;
      const res = await courseraFetch(
        `${BASE}/api/guidedCourseProgress.v1/${encodeURIComponent(progressId)}?fields=courseProgressState,itemProgress`
      );
      if (res.ok) {
        const data = await res.json().catch(() => null);
        const itemMap =
          data?.elements?.[0]?.itemProgress ||
          data?.elements?.[0]?.courseProgressState?.itemProgress ||
          {};
        for (const [id, info] of Object.entries(itemMap)) {
          const stateStr = String(info?.progressState || '').toUpperCase();
          const passStr = String(info?.passingState || '').toUpperCase();
          if (stateStr === 'COMPLETED' || passStr === 'PASSED' || info?.isPassed === true || info?.passed === true) {
            completedIds.add(id);
          }
        }
      }
    } catch (_) {
      // Non-fatal fallback
    }

    return completedIds;
  }

  async function isItemCompletedViaApi(courseSlug, itemId) {
    if (!courseSlug || !itemId) return { completed: false, passed: false };

    const [userId, courseId] = await Promise.all([getUserId(), getCourseId(courseSlug)]);
    if (!userId || !courseId) return { completed: false, passed: false };

    // 1. Check guidedCourseProgress.v1 for both completion and pass state
    try {
      const progressId = `${userId}~${courseId}`;
      const res = await courseraFetch(
        `${BASE}/api/guidedCourseProgress.v1/${encodeURIComponent(progressId)}?fields=courseProgressState,itemProgress`
      );
      if (res.ok) {
        const data = await res.json().catch(() => null);
        const itemProg =
          data?.elements?.[0]?.itemProgress?.[itemId] ||
          data?.elements?.[0]?.courseProgressState?.itemProgress?.[itemId];
        if (itemProg) {
          const stateStr = String(itemProg.progressState || '').toUpperCase();
          const passStr = String(itemProg.passingState || '').toUpperCase();
          const passed =
            passStr === 'PASSED' ||
            itemProg.isPassed === true ||
            itemProg.passed === true;
          const completed = stateStr === 'COMPLETED' || passed;
          if (completed || passed) {
            return { completed: true, passed, source: 'guidedCourseProgress' };
          }
        }
      }
    } catch (_) {
      // Fall through to item-level endpoint
    }

    // 2. Fallback: Check opencourse.v1 item progressState directly
    const itemUrls = [
      `${BASE}/api/opencourse.v1/user/${userId}/course/${courseId}/item/${itemId}/progressState`,
      `${BASE}/api/opencourse.v1/user/${userId}/course/${courseSlug}/item/${itemId}/progressState`,
    ];
    for (const url of itemUrls) {
      try {
        const res = await courseraFetch(url);
        if (!res.ok) continue;
        const data = await res.json().catch(() => null);
        const stateStr = String(
          data?.progressState || data?.elements?.[0]?.progressState || ''
        ).toUpperCase();
        if (stateStr === 'COMPLETED') {
          return { completed: true, passed: false, source: 'progressState' };
        }
      } catch (_) {
        // Ignore single-endpoint failures
      }
    }

    return { completed: false, passed: false };
  }

  root.api = {
    updateCapture,
    getCourseContext,
    getCourseId,
    getUserId,
    getCourseSyllabus,
    getDomLinkObject,
    getCompletedItemIds,
    isItemCompletedViaApi,
    markWidgetCompleted,
    markCurrentItemCompleted,
    markAllItemsCompleted,
  };
})();
