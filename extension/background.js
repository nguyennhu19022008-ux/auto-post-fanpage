/**
 * LAPTOP VƯƠNG GIA // EXTENSION BACKGROUND SERVICE WORKER (MV3 v1.6.0)
 * - Bypass Zalo Web CSP for API pushes
 * - Auto-Schedule Personal Profile Alarm Runner
 * - Strict Sequential Group Share Engine: Worker Window (focused: false), 1 tab at a time,
 *   verified post completion, guaranteed tab close, mandatory delay countdown (default 10s),
 *   account spam-block protection & detailed per-group execution logs.
 */

const DEFAULT_BACKEND_URL = 'https://auto-post-fanpage-coral.vercel.app';
const DEFAULT_FANPAGE_URL = 'https://www.facebook.com/profile.php?id=61590327190720';
const ALARM_PERSONAL = 'vgAutoPersonalCheck';
const ALARM_GROUP = 'vgGroupShareTick';
const ALARM_GROUP_WATCHDOG = 'vgGroupWatchdog';
const MIN_AUTO_POST_GAP_MS = 15 * 1000;
const MAX_AUTO_RETRIES_PER_GROUP = 1; // Thất bại -> tự thử lại tối đa 1 lần, vẫn lỗi thì bỏ qua
const MAX_KEPT_FAILED_TABS = 5;       // Giữ lại tối đa 5 tab lỗi cuối cùng để kiểm tra nguyên nhân
const NON_RETRYABLE_STATUSES = new Set([
  'skipped_not_member',
  'failed_buy_sell_form',
  'failed_group_requires_input',
  'blocked_by_facebook',
  'cancelled',
  'cancelled_by_user'
]);

let isTickRunning = false;
const closingManagedTabIds = new Set();

function markTabClosingByBot(tabId) {
  if (!tabId) return;
  closingManagedTabIds.add(tabId);
  setTimeout(() => closingManagedTabIds.delete(tabId), 8000);
}

function ensureFanpageLink(rawContent) {
  const text = String(rawContent || '').trim();
  if (!text) return `🌐 Fanpage chính thức Laptop Vương Gia: ${DEFAULT_FANPAGE_URL}`;
  if (text.includes('61590327190720')) return text;
  const lines = text.split('\n');
  const lastLine = lines[lines.length - 1] || '';
  const linkLine = `🌐 Fanpage chính thức: ${DEFAULT_FANPAGE_URL}`;
  if (lastLine.trim().startsWith('#')) {
    lines.splice(lines.length - 1, 0, linkLine);
    return lines.join('\n');
  }
  return `${text}\n${linkLine}`;
}

function ensureAlarmsConfigured() {
  if (!chrome.alarms) return;
  chrome.alarms.get(ALARM_PERSONAL, (a) => {
    if (!a) chrome.alarms.create(ALARM_PERSONAL, { periodInMinutes: 5 });
  });
}

function runOneTimeV160Migration() {
  if (!chrome.storage || !chrome.storage.sync) return;
  chrome.storage.sync.get(['vg_migrated_v160', 'groupDelaySeconds'], (res) => {
    if (res && res.vg_migrated_v160) return;
    const updates = { vg_migrated_v160: true };
    if (typeof res?.groupDelaySeconds !== 'number' || res.groupDelaySeconds === 0) {
      updates.groupDelaySeconds = 10;
    }
    chrome.storage.sync.set(updates, () => {
      console.log('[VG Extension v1.6.0] Đã áp dụng mặc định chờ 10 giây giữa các nhóm.');
    });
  });
}

function isHomeOrProfileUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (!u.hostname.endsWith('facebook.com')) return false;
    return u.pathname === '/' || u.pathname.startsWith('/profile') || u.pathname.startsWith('/me');
  } catch (e) {
    return false;
  }
}

function normalizeGroupUrls(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const s = String(raw || '').trim();
    if (!s) continue;
    const m = s.match(/facebook\.com\/groups\/([^/?#\s]+)/i);
    if (m) {
      const normalized = `https://www.facebook.com/groups/${m[1]}/`;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    }
  }
  return out;
}

function storageGet(area, keys) {
  return new Promise((resolve) => {
    chrome.storage[area].get(keys, (res) => resolve(res || {}));
  });
}

function storageSet(area, obj) {
  return new Promise((resolve) => {
    chrome.storage[area].set(obj, resolve);
  });
}

function storageRemove(area, keys) {
  return new Promise((resolve) => {
    chrome.storage[area].remove(keys, resolve);
  });
}

async function getExtensionConfig() {
  const res = await storageGet('sync', [
    'backendUrl',
    'autoPersonalEnabled',
    'autoPersonalIncludeFanpage',
    'autoGroupShareEnabled',
    'shareAllGroups',
    'targetGroupUrls',
    'groupsPerPost',
    'groupDelaySeconds'
  ]);
  const parsedPerPost = parseInt(res.groupsPerPost, 10);
  const parsedDelay = parseInt(res.groupDelaySeconds, 10);
  return {
    backendUrl: (res.backendUrl || DEFAULT_BACKEND_URL).trim().replace(/\/$/, ''),
    autoPersonalEnabled: res.autoPersonalEnabled !== false,
    autoPersonalIncludeFanpage: res.autoPersonalIncludeFanpage !== false,
    autoGroupShareEnabled: res.autoGroupShareEnabled !== false,
    shareAllGroups: res.shareAllGroups === true,
    targetGroupUrls: normalizeGroupUrls(res.targetGroupUrls || []),
    groupsPerPost: Number.isFinite(parsedPerPost) && parsedPerPost > 0 ? Math.min(parsedPerPost, 50) : 3,
    groupDelaySeconds: Number.isFinite(parsedDelay) && parsedDelay >= 0 ? Math.min(parsedDelay, 600) : 10
  };
}

async function trackManagedTabId(tabId) {
  if (!tabId) return;
  const st = await storageGet('local', ['vg_auto_opened_tab_ids']);
  const ids = Array.isArray(st.vg_auto_opened_tab_ids) ? st.vg_auto_opened_tab_ids : [];
  if (!ids.includes(tabId)) {
    ids.push(tabId);
    await storageSet('local', { vg_auto_opened_tab_ids: ids.slice(-30) });
  }
}

async function closeTabAndConfirm(tabId) {
  if (!tabId) return;
  markTabClosingByBot(tabId);
  const st = await storageGet('local', ['vg_auto_opened_tab_ids']);
  const ids = Array.isArray(st.vg_auto_opened_tab_ids) ? st.vg_auto_opened_tab_ids : [];
  const nextIds = ids.filter((id) => id !== tabId);
  await storageSet('local', { vg_auto_opened_tab_ids: nextIds });

  await new Promise((resolve) => {
    chrome.tabs.remove(tabId, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

async function openTabInWorkerWindow(targetUrl) {
  // Mở trực tiếp tab mới trong cửa sổ Chrome hiện tại (có focus thật để Lexical Editor nhận text & ảnh ổn định 100%)
  const tab = await new Promise((resolve) => {
    chrome.tabs.create({ url: targetUrl, active: true }, (newTab) => {
      if (chrome.runtime.lastError || !newTab) return resolve(null);
      resolve(newTab);
    });
  });

  if (tab && tab.id) {
    await trackManagedTabId(tab.id);
    return { tabId: tab.id, windowId: tab.windowId || null };
  }
  return { tabId: null, windowId: null };
}

async function closeWorkerWindowIfIdle() {
  // Không còn tạo cửa sổ nền riêng; chỉ dọn khóa cũ nếu còn sót
  const st = await storageGet('local', ['vg_worker_window_id']);
  if (st.vg_worker_window_id) {
    await storageRemove('local', ['vg_worker_window_id']);
  }
}

async function appendGroupLog(entry) {
  const st = await storageGet('local', ['vg_group_share_logs']);
  const logs = Array.isArray(st.vg_group_share_logs) ? st.vg_group_share_logs : [];
  logs.unshift({
    id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp: Date.now(),
    ...entry
  });
  await storageSet('local', { vg_group_share_logs: logs.slice(0, 60) });
}

async function scheduleNextGroupCheck(delayMs) {
  const safeMs = Math.max(0, Number(delayMs) || 0);
  if (!chrome.alarms) return;

  const clearAlarm = (name) => new Promise((resolve) => {
    chrome.alarms.clear(name, () => resolve());
  });

  const state = await storageGet('local', ['vg_group_share_queue']);
  const queue = Array.isArray(state.vg_group_share_queue) ? state.vg_group_share_queue : [];

  await clearAlarm(ALARM_GROUP);

  if (queue.length === 0) return;

  chrome.alarms.create(ALARM_GROUP, {
    delayInMinutes: Math.max(0.5, safeMs / 60000)
  });
}

async function handleGroupWatchdog() {
  const state = await storageGet('local', ['vg_active_group_job', 'vg_group_share_queue']);
  const activeJob = state.vg_active_group_job;
  if (!activeJob) {
    if (chrome.alarms) chrome.alarms.clear(ALARM_GROUP_WATCHDOG);
    return { skipped: true, reason: 'no_active_group_job' };
  }

  const targetJobId = activeJob.id || `${activeJob.postId}_${activeJob.groupUrl}`;
  const elapsedMs = Date.now() - (Number(activeJob.startedAt) || Date.now());
  if (elapsedMs <= 5 * 60 * 1000) {
    chrome.alarms?.create(ALARM_GROUP_WATCHDOG, {
      when: Date.now() + (5 * 60 * 1000 - elapsedMs) + 1000
    });
    return { skipped: true, reason: 'watchdog_not_expired' };
  }

  if (chrome.alarms) chrome.alarms.clear(ALARM_GROUP_WATCHDOG);

  const retryCount = Number(activeJob.retryCount) || 0;

  if (activeJob.tabId) {
    markTabClosingByBot(activeJob.tabId);
    await closeTabAndConfirm(activeJob.tabId);
  }

  const currentState = await storageGet('local', ['vg_active_group_job', 'vg_group_share_queue']);
  const currentJob = currentState.vg_active_group_job;
  const currentJobId = currentJob && (currentJob.id || `${currentJob.postId}_${currentJob.groupUrl}`);
  if (!currentJob || currentJobId !== targetJobId || currentJob.startedAt !== activeJob.startedAt || currentJob.groupUrl !== activeJob.groupUrl) {
    return { skipped: true, reason: 'group_job_changed' };
  }

  const queue = Array.isArray(currentState.vg_group_share_queue) ? [...currentState.vg_group_share_queue] : [];
  const finalRetryCount = Number(currentJob.retryCount) || 0;

  await appendGroupLog({
    postId: currentJob.postId,
    machineCode: currentJob.machineCode,
    groupUrl: currentJob.groupUrl,
    content: currentJob.content,
    mediaUrls: currentJob.mediaUrls,
    status: 'failed_timeout',
    success: false,
    reason: 'Job đăng nhóm quá 5 phút không hoàn tất; watchdog đã giải phóng khóa.'
  });

  if (finalRetryCount < MAX_AUTO_RETRIES_PER_GROUP) {
    queue.unshift({
      id: `grp_watchdog_retry_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      postId: currentJob.postId,
      machineCode: currentJob.machineCode,
      content: currentJob.content,
      mediaUrls: currentJob.mediaUrls || [],
      groupUrl: currentJob.groupUrl,
      retryCount: finalRetryCount + 1
    });
  }

  await storageSet('local', {
    vg_active_group_job: null,
    vg_group_share_queue: queue
  });

  if (queue.length > 0) {
    await scheduleNextGroupCheck(15000);
  }
  return { recovered: true, requeued: retryCount < MAX_AUTO_RETRIES_PER_GROUP };
}

async function dispatchToFacebookTab(rawPayload, callback) {
  const payload = {
    ...rawPayload,
    content: ensureFanpageLink(rawPayload.content || '')
  };

  if (payload.isGroupPost && payload.groupUrl) {
    await storageSet('local', { vg_pending_personal_post: payload });
    const opened = await openTabInWorkerWindow(payload.groupUrl);
    if (callback) callback({ success: true, status: 'group_tab_opened', ...opened });
    return;
  }

  await storageSet('local', { vg_pending_personal_post: payload });
  if (payload.autoTriggered) {
    // Mở trong cửa sổ phụ chạy nền để không chiếm màn hình chính
    const opened = await openTabInWorkerWindow('https://www.facebook.com/');
    if (callback) callback({ success: true, status: 'worker_tab_opened', ...opened });
    return;
  }

  chrome.tabs.query({ url: '*://*.facebook.com/*' }, (tabs) => {
    const suitableTab = (tabs || []).find(t => t.url && isHomeOrProfileUrl(t.url));
    if (suitableTab) {
      chrome.tabs.update(suitableTab.id, { active: true }, () => {
        chrome.tabs.sendMessage(suitableTab.id, { action: 'executePersonalPost', payload }, () => {
          if (chrome.runtime.lastError) {
            chrome.tabs.update(suitableTab.id, { url: 'https://www.facebook.com/' }, () => {
              if (callback) callback({ success: true, status: 'reloaded_tab', tabId: suitableTab.id });
            });
          } else {
            chrome.storage.local.remove(['vg_pending_personal_post']);
            if (callback) callback({ success: true, status: 'existing_tab_dispatched', tabId: suitableTab.id });
          }
        });
      });
    } else {
      chrome.tabs.create({ url: 'https://www.facebook.com/', active: true }, async (newTab) => {
        if (newTab && newTab.id) await trackManagedTabId(newTab.id);
        if (callback) callback({ success: true, status: 'new_tab_opened', tabId: newTab?.id });
      });
    }
  });
}

async function enqueueGroupSharesForPost(postPayload, overrideGroups = null) {
  const config = await getExtensionConfig();
  const groupPool = Array.isArray(overrideGroups) && overrideGroups.length > 0
    ? normalizeGroupUrls(overrideGroups)
    : config.targetGroupUrls;

  if ((!config.autoGroupShareEnabled && !overrideGroups) || groupPool.length === 0) {
    return { enqueued: 0, reason: groupPool.length === 0 ? 'no_groups' : 'disabled' };
  }

  const localState = await storageGet('local', ['vg_group_share_queue', 'vg_group_rotation_idx', 'vg_active_group_job']);
  const queue = Array.isArray(localState.vg_group_share_queue) ? localState.vg_group_share_queue : [];
  let rotIdx = Number.isInteger(localState.vg_group_rotation_idx) ? localState.vg_group_rotation_idx : 0;

  let chosenGroups = [];
  if (Array.isArray(overrideGroups) && overrideGroups.length > 0) {
    chosenGroups = groupPool;
  } else if (config.shareAllGroups) {
    chosenGroups = [...groupPool];
    rotIdx = 0;
  } else {
    const countToTake = Math.min(config.groupsPerPost, groupPool.length);
    for (let i = 0; i < countToTake; i++) {
      const idx = (rotIdx + i) % groupPool.length;
      chosenGroups.push(groupPool[idx]);
    }
    rotIdx = (rotIdx + countToTake) % groupPool.length;
  }

  const cleanContent = ensureFanpageLink(postPayload.content || '');
  const pId = postPayload.postId || `manual_${Date.now()}`;
  let added = 0;

  for (const gUrl of chosenGroups) {
    const inQueue = queue.some(q => q.groupUrl === gUrl && q.postId === pId);
    const inActive = localState.vg_active_group_job &&
      localState.vg_active_group_job.groupUrl === gUrl &&
      localState.vg_active_group_job.postId === pId;

    if (!inQueue && !inActive) {
      queue.push({
        id: `grp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        postId: pId,
        machineCode: postPayload.machineCode || 'MÁY',
        content: cleanContent,
        mediaUrls: postPayload.mediaUrls || [],
        groupUrl: gUrl,
        retryCount: 0,
        enqueuedAt: Date.now()
      });
      added++;
    }
  }

  await storageSet('local', {
    vg_group_share_queue: queue,
    vg_group_rotation_idx: rotIdx,
    vg_group_queue_paused: false,
    vg_group_pause_reason: ''
  });

  console.log(`[VG Group Share] 📢 Đã xếp hàng chia sẻ sang ${added} Hội Nhóm (Tổng chờ: ${queue.length}).`);
  return { enqueued: added, queueLength: queue.length };
}

async function processNextGroupShare(forceImmediate = false) {
  if (isTickRunning) {
    return { skipped: true, reason: 'tick_mutex_busy' };
  }
  isTickRunning = true;

  try {
    const config = await getExtensionConfig();
    const localState = await storageGet('local', [
      'vg_group_share_queue',
      'vg_active_group_job',
      'vg_next_group_at',
      'vg_group_queue_paused',
      'vg_group_pause_reason'
    ]);

    if (localState.vg_group_queue_paused) {
      return { skipped: true, reason: 'paused', pauseReason: localState.vg_group_pause_reason };
    }

    const activeJob = localState.vg_active_group_job || null;
    const now = Date.now();

    // 1. Khóa tuần tự nghiêm ngặt: KHÔNG ép đóng tab theo đồng hồ cứng — chỉ nhả khóa nếu tab thực sự đã không còn tồn tại
    if (activeJob) {
      const elapsedMs = now - (activeJob.startedAt || now);
      let tabStillExists = true;
      if (activeJob.tabId && chrome.tabs && typeof chrome.tabs.get === 'function') {
        tabStillExists = await new Promise((resolve) => {
          chrome.tabs.get(activeJob.tabId, (t) => {
            if (chrome.runtime.lastError || !t) return resolve(false);
            resolve(true);
          });
        });
      } else if (!activeJob.tabId && elapsedMs > 20000) {
        tabStillExists = false;
      }

      if (tabStillExists) {
        return {
          skipped: true,
          reason: 'active_job_running',
          activeJob,
          elapsedSeconds: Math.round(elapsedMs / 1000)
        };
      }

      // Chỉ khi tab đã bị crash / biến mất hẳn khỏi Chrome mới nhả khóa an toàn
      const delayMs = config.groupDelaySeconds * 1000;
      await storageSet('local', {
        vg_active_group_job: null,
        vg_next_group_at: now + delayMs
      });
      await appendGroupLog({
        postId: activeJob.postId,
        machineCode: activeJob.machineCode,
        groupUrl: activeJob.groupUrl,
        content: activeJob.content,
        mediaUrls: activeJob.mediaUrls,
        status: 'failed_tab_lost',
        success: false,
        reason: 'Tab nhóm không còn tồn tại trước khi hoàn tất đăng bài.'
      });

      const qAfter = (await storageGet('local', ['vg_group_share_queue'])).vg_group_share_queue || [];
      if (qAfter.length > 0) {
        scheduleNextGroupCheck(delayMs);
      } else {
        await closeWorkerWindowIfIdle();
      }
      return { recoveredLostTab: true, waitingSeconds: config.groupDelaySeconds };
    }

    const queue = Array.isArray(localState.vg_group_share_queue) ? localState.vg_group_share_queue : [];
    if (queue.length === 0) {
      await closeWorkerWindowIfIdle();
      return { empty: true };
    }

    if (!config.autoGroupShareEnabled && !forceImmediate) {
      return { skipped: true, reason: 'disabled' };
    }

    // 2. Bắt buộc tôn trọng thời gian chờ sau khi đóng tab trước (mặc định 10s)
    const nextGroupAt = Number(localState.vg_next_group_at) || 0;
    if (nextGroupAt > now) {
      const remainingMs = nextGroupAt - now;
      scheduleNextGroupCheck(remainingMs);
      return {
        skipped: true,
        reason: 'waiting_delay',
        waitRemainingSeconds: Math.ceil(remainingMs / 1000)
      };
    }

    // 3. Rút 1 nhóm tiếp theo và thiết lập khóa vg_active_group_job NGAY LẬP TỨC
    const nextTask = queue.shift();
    const newJob = {
      jobId: nextTask.id,
      postId: nextTask.postId,
      machineCode: nextTask.machineCode,
      groupUrl: nextTask.groupUrl,
      content: nextTask.content,
      mediaUrls: nextTask.mediaUrls,
      retryCount: Number(nextTask.retryCount) || 0,
      startedAt: now,
      tabId: null,
      status: 'running'
    };

    await storageSet('local', {
      vg_group_share_queue: queue,
      vg_active_group_job: newJob,
      vg_next_group_at: 0
    });

    console.log(`[VG Group Share] 🚀 Mở tuần tự 1 tab Hội Nhóm: ${nextTask.groupUrl} (Lần ${newJob.retryCount + 1}, còn lại: ${queue.length})`);
    await dispatchToFacebookTab(
      {
        postId: nextTask.postId,
        machineCode: nextTask.machineCode,
        content: nextTask.content,
        mediaUrls: nextTask.mediaUrls,
        groupUrl: nextTask.groupUrl,
        retryCount: newJob.retryCount,
        isGroupPost: true,
        autoTriggered: true
      },
      async (dispatchRes) => {
        if (dispatchRes && dispatchRes.tabId) {
          const cur = await storageGet('local', ['vg_active_group_job']);
          if (cur.vg_active_group_job && cur.vg_active_group_job.jobId === newJob.jobId) {
            cur.vg_active_group_job.tabId = dispatchRes.tabId;
            await storageSet('local', { vg_active_group_job: cur.vg_active_group_job });
          }
        }
      }
    );

    if (chrome.alarms) {
      chrome.alarms.create(ALARM_GROUP_WATCHDOG, { delayInMinutes: 5 });
    }

    return { dispatched: true, groupUrl: nextTask.groupUrl, remaining: queue.length };
  } finally {
    isTickRunning = false;
  }
}

async function checkAndRunDuePersonalPosts(forceManual = false) {
  const lockOwner = `personal_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const lockState = await storageGet('local', ['vg_personal_check_lock']);
  const existingLock = lockState.vg_personal_check_lock;
  if (existingLock && existingLock.startedAt && Date.now() - Number(existingLock.startedAt) < 45 * 1000) {
    return { skipped: true, reason: 'personal_check_locked' };
  }

  await storageSet('local', { vg_personal_check_lock: { owner: lockOwner, startedAt: Date.now() } });

  try {
    const config = await getExtensionConfig();
    if (!config.autoPersonalEnabled && !forceManual) {
      return { skipped: true, reason: 'disabled' };
    }

    const includeKey = config.autoPersonalIncludeFanpage ? '1' : '0';
    const etagStorageKey = `vg_due_personal_etag_${includeKey}`;
    const snapshotKey = `vg_due_personal_snapshot_${includeKey}`;
    const localState = await storageGet('local', ['vg_dispatched_personal_ids', 'vg_last_auto_personal_at', etagStorageKey, snapshotKey]);
    const dispatchedMap = localState.vg_dispatched_personal_ids || {};
    const lastAutoAt = localState.vg_last_auto_personal_at || 0;
    const now = Date.now();

    if (!forceManual && now - lastAutoAt < MIN_AUTO_POST_GAP_MS) {
      return { skipped: true, reason: 'cooldown_gap' };
    }

    const url = `${config.backendUrl}/api/extension/due-personal-posts?includeFanpage=${includeKey}`;
    const headers = {};
    if (!forceManual && localState[etagStorageKey] && Array.isArray(localState[snapshotKey])) {
      headers['If-None-Match'] = localState[etagStorageKey];
    }
    let res = await fetch(url, { headers });
    if (res.status === 304 && !Array.isArray(localState[snapshotKey])) {
      await storageRemove('local', [etagStorageKey]);
      res = await fetch(url, { cache: 'reload' });
    }
    if (res.status === 402) {
      await storageSet('local', {
        vg_personal_quota_warning: {
          status: 402,
          detectedAt: new Date().toISOString(),
          message: 'Backend/Supabase đã vượt hạn mức Egress (HTTP 402).'
        },
        vg_last_alarm_check: new Date().toISOString()
      });
      return { checked: false, quotaExceeded: true, status: 402 };
    }
    if (!res.ok && res.status !== 304) throw new Error(`HTTP ${res.status}`);
    const posts = (res.status === 304 ? localState[snapshotKey] : (await res.json()).posts) || [];
    if (res.status === 200) {
      const toSave = { [snapshotKey]: posts };
      const etag = res.headers.get('ETag');
      if (etag) toSave[etagStorageKey] = etag;
      else await storageRemove('local', [etagStorageKey]);
      await storageSet('local', toSave);
    }

    const dueList = posts.filter(p => !dispatchedMap[p.id]);
    await storageSet('local', {
      vg_last_alarm_check: new Date().toISOString(),
      vg_last_due_count: dueList.length
    });

    if (dueList.length === 0) {
      return { checked: true, dueCount: 0 };
    }

    const nextPost = dueList[0];
    dispatchedMap[nextPost.id] = now;

    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    for (const [k, ts] of Object.entries(dispatchedMap)) {
      if (now - ts > sevenDaysMs) delete dispatchedMap[k];
    }

    await storageSet('local', {
      vg_dispatched_personal_ids: dispatchedMap,
      vg_last_auto_personal_at: now,
      vg_personal_quota_warning: null
    });

    console.log(`[VG Auto-Personal] 🤖 Đang tự động kích hoạt đăng bài #${nextPost.machineCode} (${nextPost.id}) lên Trang Cá Nhân...`);

    return await new Promise((resolve) => {
      dispatchToFacebookTab({
        postId: nextPost.id,
        machineCode: nextPost.machineCode || 'MÁY',
        content: ensureFanpageLink(nextPost.content),
        mediaUrls: nextPost.mediaUrls || [],
        autoTriggered: true
      }, (dispatchResp) => {
        resolve({ checked: true, dispatched: true, postId: nextPost.id, remainingDue: dueList.length - 1, dispatchResp });
      });
    });
  } catch (err) {
    console.warn('[VG Auto-Personal] Lỗi kiểm tra lịch:', err.message);
    return { error: err.message };
  } finally {
    const currentLockState = await storageGet('local', ['vg_personal_check_lock']);
    if (currentLockState.vg_personal_check_lock?.owner === lockOwner) {
      await storageRemove('local', ['vg_personal_check_lock']);
    }
  }
}

function scanJoinedFacebookGroups() {
  return new Promise((resolve) => {
    chrome.tabs.create({ url: 'https://www.facebook.com/groups/joins/', active: false }, (tab) => {
      if (!tab || !tab.id) return resolve({ success: false, error: 'Không mở được tab danh sách nhóm.' });
      const targetTabId = tab.id;
      let settled = false;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        chrome.tabs.onUpdated.removeListener(onUpdated);
        setTimeout(() => {
          chrome.tabs.remove(targetTabId, () => { void chrome.runtime.lastError; });
        }, 400);
        resolve(result);
      };

      const onUpdated = (tabId, changeInfo) => {
        if (tabId !== targetTabId || changeInfo.status !== 'complete') return;
        setTimeout(() => {
          chrome.tabs.sendMessage(targetTabId, { action: 'scanJoinedLaptopGroups' }, async (resp) => {
            if (chrome.runtime.lastError || !resp || !resp.success) {
              return finish({ success: false, error: 'Hãy chắc chắn bạn đã đăng nhập Facebook trên trình duyệt.' });
            }
            const foundGroups = resp.groups || [];
            const config = await getExtensionConfig();
            const merged = normalizeGroupUrls([
              ...config.targetGroupUrls,
              ...foundGroups.map(g => g.url)
            ]);
            chrome.storage.sync.set({ targetGroupUrls: merged }, () => {
              finish({
                success: true,
                foundCount: foundGroups.length,
                totalSaved: merged.length,
                groups: foundGroups,
                targetGroupUrls: merged
              });
            });
          });
        }, 1200);
      };

      chrome.tabs.onUpdated.addListener(onUpdated);
      setTimeout(() => finish({ success: false, error: 'Quá thời gian chờ tải danh sách nhóm Facebook.' }), 16000);
    });
  });
}

// Theo dõi nếu người dùng đóng thủ công tab đang chạy của Robot -> nhả khóa an toàn
// (Bỏ qua nếu chính Extension đang đóng tab qua closingManagedTabIds để tránh ghi đúp log!)
chrome.tabs.onRemoved.addListener(async (closedTabId) => {
  const isClosedByBot = closingManagedTabIds.has(closedTabId);
  const st = await storageGet('local', ['vg_active_group_job', 'vg_auto_opened_tab_ids', 'vg_group_share_queue', 'vg_worker_window_id']);
  const ids = Array.isArray(st.vg_auto_opened_tab_ids) ? st.vg_auto_opened_tab_ids : [];
  if (ids.includes(closedTabId)) {
    await storageSet('local', { vg_auto_opened_tab_ids: ids.filter(id => id !== closedTabId) });
  }

  if (isClosedByBot) {
    return;
  }

  if (st.vg_active_group_job && st.vg_active_group_job.tabId === closedTabId) {
    const job = st.vg_active_group_job;
    const config = await getExtensionConfig();
    const delayMs = config.groupDelaySeconds * 1000;
    await storageSet('local', {
      vg_active_group_job: null,
      vg_next_group_at: Date.now() + delayMs
    });
    await appendGroupLog({
      postId: job.postId,
      machineCode: job.machineCode,
      groupUrl: job.groupUrl,
      content: job.content,
      mediaUrls: job.mediaUrls,
      status: 'cancelled_by_user',
      success: false,
      reason: 'Tab nhóm đã bị đóng trước khi xác nhận đăng xong.'
    });
    const remaining = Array.isArray(st.vg_group_share_queue) ? st.vg_group_share_queue : [];
    if (remaining.length > 0) {
      scheduleNextGroupCheck(delayMs);
    }
  }
});

chrome.windows.onRemoved.addListener(async (closedWindowId) => {
  const st = await storageGet('local', ['vg_worker_window_id']);
  if (st.vg_worker_window_id === closedWindowId) {
    await storageRemove('local', ['vg_worker_window_id']);
  }
});

chrome.runtime.onInstalled.addListener(() => {
  console.log('[VG Zalo Extension v1.6.0] Background service worker đã khởi động!');
  ensureAlarmsConfigured();
  runOneTimeV160Migration();
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarmsConfigured();
  runOneTimeV160Migration();
  setTimeout(() => checkAndRunDuePersonalPosts(false), 5000);
});

if (chrome.alarms) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_PERSONAL) {
      checkAndRunDuePersonalPosts(false);
    }
    if (alarm.name === ALARM_GROUP_WATCHDOG) {
      handleGroupWatchdog();
    }
    if (alarm.name === ALARM_GROUP) {
      processNextGroupShare(false);
    }
  });
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'pushPost') {
    const serverUrl = request.serverUrl || DEFAULT_BACKEND_URL;
    const endpoint = `${serverUrl}/api/extension/push-post`;

    fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request.payload)
    })
      .then(async (res) => {
        const json = await res.json().catch(() => ({ success: false, error: 'Phản hồi không phải JSON hợp lệ' }));
        sendResponse({ success: res.ok && json.success, data: json });
      })
      .catch((err) => {
        console.warn('[VG Extension SW] Lỗi fetch:', err);
        sendResponse({ success: false, error: err.message });
      });

    return true;
  }

  if (request.action === 'fetchAppPostsSummary') {
    const serverUrl = request.serverUrl || DEFAULT_BACKEND_URL;
    fetch(`${serverUrl}/api/posts`)
      .then(async (res) => {
        const raw = await res.json().catch(() => []);
        const list = Array.isArray(raw) ? raw : (raw.posts || []);
        const summary = list.map((p) => ({
          id: p.id,
          machineCode: String(p.machineCode || '').toUpperCase().trim(),
          machineName: p.machineName || '',
          status: p.status || '',
          mediaCount: Array.isArray(p.mediaFiles) ? p.mediaFiles.length : 0,
          scheduledTime: p.scheduledTime || ''
        }));
        sendResponse({ success: res.ok, posts: summary });
      })
      .catch((err) => {
        sendResponse({ success: false, error: err.message, posts: [] });
      });
    return true;
  }

  if (request.action === 'attachMediaToPost') {
    (async () => {
      try {
        const serverUrl = request.serverUrl || DEFAULT_BACKEND_URL;
        const postId = request.postId;
        const code = request.code || 'LAPTOP';
        const dataUrls = Array.isArray(request.dataUrls) ? request.dataUrls : [];
        if (!postId || dataUrls.length === 0) {
          return sendResponse({ success: false, error: 'Thiếu postId hoặc danh sách ảnh.' });
        }

        let lastPost = null;
        for (let i = 0; i < dataUrls.length; i += 3) {
          const chunk = dataUrls.slice(i, i + 3);
          const fd = new FormData();
          let added = 0;
          for (let j = 0; j < chunk.length; j++) {
            const src = chunk[j];
            if (!src) continue;
            try {
              const r = await fetch(src);
              const blob = await r.blob();
              if (blob && blob.size > 1000) {
                fd.append('files', blob, `zalo_${code}_${i + j + 1}.jpg`);
                added++;
              }
            } catch (e) {}
          }
          if (added === 0) continue;
          const upRes = await fetch(`${serverUrl}/api/posts/${encodeURIComponent(postId)}/attach-media`, {
            method: 'POST',
            body: fd
          });
          const upJson = await upRes.json().catch(() => ({}));
          if (!upRes.ok || !upJson.success) {
            return sendResponse({ success: false, error: upJson.error || `HTTP ${upRes.status}` });
          }
          lastPost = upJson.post;
        }
        sendResponse({ success: true, post: lastPost });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (request.action === 'deleteAppPost') {
    const serverUrl = request.serverUrl || DEFAULT_BACKEND_URL;
    const postId = request.postId;
    fetch(`${serverUrl}/api/posts/${encodeURIComponent(postId)}`, { method: 'DELETE' })
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        sendResponse({ success: res.ok && json.success !== false, data: json });
      })
      .catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }

  if (request.action === 'triggerPersonalRobot') {
    dispatchToFacebookTab(request.payload || {}, sendResponse);
    return true;
  }

  if (request.action === 'personalPostCompleted') {
    (async () => {
      const config = await getExtensionConfig();
      if (request.postId) {
        try {
          await fetch(`${config.backendUrl}/api/extension/personal-posted`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              postId: request.postId,
              success: !!request.success,
              errorMessage: request.error || ''
            })
          });
        } catch (e) {
          console.warn('[VG Auto-Personal] Lỗi đồng bộ trạng thái:', e.message);
        }
      }

      if (request.autoTriggered && sender && sender.tab && sender.tab.id) {
        const st = await storageGet('local', ['vg_auto_opened_tab_ids']);
        const ids = Array.isArray(st.vg_auto_opened_tab_ids) ? st.vg_auto_opened_tab_ids : [];
        if (ids.includes(sender.tab.id)) {
          await new Promise(r => setTimeout(r, 1000));
          await closeTabAndConfirm(sender.tab.id);
        }
      }

      if (request.success && request.content) {
        await storageSet('local', {
          vg_last_personal_post_payload: {
            postId: request.postId || `p_${Date.now()}`,
            machineCode: request.machineCode || 'MÁY',
            content: ensureFanpageLink(request.content),
            mediaUrls: request.mediaUrls || []
          }
        });

        const enqueueRes = await enqueueGroupSharesForPost(request);
        if (enqueueRes.enqueued > 0) {
          const delayMs = config.groupDelaySeconds * 1000;
          await storageSet('local', { vg_next_group_at: Date.now() + delayMs });
          scheduleNextGroupCheck(delayMs);
        } else {
          await closeWorkerWindowIfIdle();
        }
      } else {
        await closeWorkerWindowIfIdle();
      }

      sendResponse({ ok: true });
    })();
    return true;
  }

  if (request.action === 'groupShareCompleted') {
    (async () => {
      const config = await getExtensionConfig();
      const st = await storageGet('local', ['vg_active_group_job', 'vg_group_share_queue', 'vg_auto_opened_tab_ids', 'vg_kept_failed_tab_ids']);
      const activeJob = st.vg_active_group_job || null;
      const tabIdToClose = (sender && sender.tab && sender.tab.id) || (activeJob ? activeJob.tabId : null);

      // Chống xử lý trùng nếu tab đó đã vừa được đóng/hoàn tất bởi Robot
      if (!activeJob && tabIdToClose && closingManagedTabIds.has(tabIdToClose)) {
        return sendResponse({ ok: true, deduplicated: true });
      }

      const isSuccess = !!request.success;
      const finalStatus = request.status || (isSuccess ? 'posted' : 'failed_submit');
      const finalReason = request.reason || request.error || (isSuccess ? 'Đã xác nhận xuất bản thành công.' : 'Không đăng được bài.');
      const delayMs = config.groupDelaySeconds * 1000;
      const retryCount = Number(activeJob?.retryCount ?? request.retryCount ?? 0);
      const targetGroupUrl = request.groupUrl || activeJob?.groupUrl || '';
      const queue = Array.isArray(st.vg_group_share_queue) ? [...st.vg_group_share_queue] : [];

      const shouldAutoRetry =
        !isSuccess &&
        retryCount < MAX_AUTO_RETRIES_PER_GROUP &&
        !NON_RETRYABLE_STATUSES.has(finalStatus) &&
        Boolean(targetGroupUrl);

      const isBlocked = finalStatus === 'blocked_by_facebook';

      // Giải phóng khóa vg_active_group_job TRƯỚC mọi thao tác đóng/chuyển tab để tabs.onRemoved không bao giờ ghi đúp log lỗi!
      const preUpdates = { vg_active_group_job: null };
      if (isBlocked) {
        preUpdates.vg_group_queue_paused = true;
        preUpdates.vg_group_pause_reason = finalReason || 'Facebook tạm giới hạn tính năng đăng nhóm — hệ thống đã tự tạm dừng để bảo vệ tài khoản.';
        preUpdates.vg_next_group_at = 0;
      } else {
        preUpdates.vg_next_group_at = Date.now() + delayMs + 2000;
      }

      if (shouldAutoRetry) {
        // Thất bại lần 1 -> Tự động xếp lại đầu hàng đợi để thử lại tối đa 1 lần (attempt 2/2)
        if (tabIdToClose) markTabClosingByBot(tabIdToClose);
        queue.unshift({
          id: `grp_retry_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          postId: request.postId || activeJob?.postId || null,
          machineCode: request.machineCode || activeJob?.machineCode || 'MÁY',
          content: request.content || activeJob?.content || '',
          mediaUrls: request.mediaUrls || activeJob?.mediaUrls || [],
          groupUrl: targetGroupUrl,
          retryCount: retryCount + 1,
          enqueuedAt: Date.now()
        });
        preUpdates.vg_group_share_queue = queue;
        await storageSet('local', preUpdates);

        await appendGroupLog({
          postId: request.postId || activeJob?.postId || null,
          machineCode: request.machineCode || activeJob?.machineCode || 'MÁY',
          groupUrl: targetGroupUrl,
          content: request.content || activeJob?.content || '',
          mediaUrls: request.mediaUrls || activeJob?.mediaUrls || [],
          status: 'retrying_once',
          success: false,
          reason: `Lần 1 thất bại (${finalReason}) — đang tự động thử lại lần 2/2.`
        });

        // Đóng tab lỗi lần 1 để mở lại tab sạch cho lần thử lại
        if (tabIdToClose) {
          await new Promise(r => setTimeout(r, 450));
          await closeTabAndConfirm(tabIdToClose);
        }

        const retryDelayMs = Math.max(3000, Math.min(delayMs, 5000));
        await storageSet('local', { vg_next_group_at: Date.now() + retryDelayMs });
        scheduleNextGroupCheck(retryDelayMs);
        return sendResponse({ ok: true, retrying: true, attempt: retryCount + 2, remaining: queue.length });
      }

      // Trường hợp Thành công HOẶC Thất bại cuối cùng (đã hết 1 lần thử lại -> bỏ qua)
      if (isSuccess && tabIdToClose) {
        markTabClosingByBot(tabIdToClose);
      }
      await storageSet('local', preUpdates);

      const displayReason = (!isSuccess && retryCount >= MAX_AUTO_RETRIES_PER_GROUP)
        ? `[Đã thử ${retryCount + 1} lần — Bỏ qua] ${finalReason}`
        : finalReason;

      await appendGroupLog({
        postId: request.postId || activeJob?.postId || null,
        machineCode: request.machineCode || activeJob?.machineCode || 'MÁY',
        groupUrl: targetGroupUrl,
        content: request.content || activeJob?.content || '',
        mediaUrls: request.mediaUrls || activeJob?.mediaUrls || [],
        status: finalStatus,
        success: isSuccess,
        reason: displayReason
      });

      if (isSuccess) {
        // CHỈ đóng tab khi ĐĂNG THÀNH CÔNG
        if (tabIdToClose) {
          await new Promise(r => setTimeout(r, 450));
          await closeTabAndConfirm(tabIdToClose);
        }
      } else if (tabIdToClose) {
        // Thất bại sau khi đã thử lại -> GIỮ NGUYÊN tab lỗi để người dùng kiểm tra (giới hạn giữ tối đa 5 tab để tránh nặng RAM)
        const managedIds = Array.isArray(st.vg_auto_opened_tab_ids) ? st.vg_auto_opened_tab_ids.filter(id => id !== tabIdToClose) : [];
        const keptFailed = Array.isArray(st.vg_kept_failed_tab_ids) ? [...st.vg_kept_failed_tab_ids] : [];
        if (!keptFailed.includes(tabIdToClose)) keptFailed.push(tabIdToClose);
        while (keptFailed.length > MAX_KEPT_FAILED_TABS) {
          const oldestTabId = keptFailed.shift();
          await closeTabAndConfirm(oldestTabId);
        }
        await storageSet('local', {
          vg_auto_opened_tab_ids: managedIds,
          vg_kept_failed_tab_ids: keptFailed
        });
      }

      if (isBlocked) {
        await closeWorkerWindowIfIdle();
        return sendResponse({ ok: true, paused: true, reason: preUpdates.vg_group_pause_reason });
      }

      if (queue.length > 0 && config.autoGroupShareEnabled) {
        await storageSet('local', { vg_next_group_at: Date.now() + delayMs });
        scheduleNextGroupCheck(delayMs);
      } else {
        await storageSet('local', { vg_next_group_at: 0 });
        await closeWorkerWindowIfIdle();
      }

      sendResponse({ ok: true, remaining: queue.length, tabKeptForInspection: !isSuccess && Boolean(tabIdToClose) });
    })();
    return true;
  }

  if (request.action === 'runAutoPersonalCheckNow') {
    checkAndRunDuePersonalPosts(true).then(sendResponse);
    return true;
  }

  if (request.action === 'scanJoinedGroupsNow') {
    scanJoinedFacebookGroups().then(sendResponse);
    return true;
  }

  if (request.action === 'shareLatestToGroupsNow' || request.action === 'shareSpecificPostToGroups') {
    (async () => {
      let postPayload = request.payload && request.payload.content ? {
        postId: request.payload.postId || request.payload.id || `p_${Date.now()}`,
        machineCode: request.payload.machineCode || 'MÁY',
        content: ensureFanpageLink(request.payload.content),
        mediaUrls: request.payload.mediaUrls || []
      } : null;

      if (!postPayload) {
        const localState = await storageGet('local', ['vg_last_personal_post_payload']);
        postPayload = localState.vg_last_personal_post_payload;
      }

      if (!postPayload) {
        const config = await getExtensionConfig();
        try {
          const listRes = await fetch(`${config.backendUrl}/api/posts?status=posted&limit=10&paged=1`);
          if (!listRes.ok) throw new Error(`HTTP ${listRes.status}`);
          const raw = await listRes.json();
          const posts = Array.isArray(raw) ? raw : (raw.items || raw.posts || []);
          const candidates = posts.filter(p => p && p.id).slice(0, 3);

          for (const candidate of candidates) {
            if (Number(candidate.mediaCount) === 0) continue;
            const detailRes = await fetch(`${config.backendUrl}/api/posts/${encodeURIComponent(candidate.id)}`);
            if (!detailRes.ok) continue;
            const detailRaw = await detailRes.json();
            const detail = detailRaw.post || detailRaw.item || detailRaw;
            const mediaFiles = Array.isArray(detail.mediaFiles) ? detail.mediaFiles : [];
            const mediaUrls = mediaFiles.map(m => typeof m === 'string' ? m : (m.url || m.path || '')).filter(u => u.startsWith('http'));
            if (mediaUrls.length === 0) continue;

            postPayload = {
              postId: detail.id || candidate.id,
              machineCode: detail.machineCode || candidate.machineCode || 'MÁY',
              content: ensureFanpageLink(detail.content || candidate.content || ''),
              mediaUrls
            };
            break;
          }
        } catch (e) {}
      }

      if (!postPayload) {
        return sendResponse({ success: false, error: 'Chưa có bài viết sẵn sàng để chia sẻ lên Hội Nhóm.' });
      }
      await storageSet('local', { vg_last_personal_post_payload: postPayload });
      const enqueueRes = await enqueueGroupSharesForPost(postPayload);
      if (enqueueRes.enqueued === 0 && !((await storageGet('local', ['vg_active_group_job'])).vg_active_group_job)) {
        const cfg = await getExtensionConfig();
        if (cfg.targetGroupUrls.length === 0) {
          return sendResponse({ success: false, error: 'Chưa có link Group Facebook nào. Hãy bấm Quét Nhóm hoặc dán link Group trước.' });
        }
        return sendResponse({ success: false, error: 'Tất cả nhóm đã được xếp hàng cho bài viết này rồi.' });
      }
      await storageSet('local', { vg_next_group_at: 0, vg_group_queue_paused: false, vg_group_pause_reason: '' });
      const runRes = await processNextGroupShare(true);
      sendResponse({ success: true, enqueueRes, runRes });
    })();
    return true;
  }

  if (request.action === 'stopGroupShareQueue') {
    (async () => {
      const st = await storageGet('local', ['vg_active_group_job', 'vg_auto_opened_tab_ids', 'vg_worker_window_id']);
      await storageSet('local', {
        vg_group_share_queue: [],
        vg_active_group_job: null,
        vg_kept_failed_tab_ids: [],
        vg_next_group_at: 0,
        vg_group_queue_paused: true,
        vg_group_pause_reason: 'Người dùng đã bấm Dừng hàng đợi thủ công.'
      });
      const ids = Array.isArray(st.vg_auto_opened_tab_ids) ? [...st.vg_auto_opened_tab_ids] : [];
      if (st.vg_active_group_job && st.vg_active_group_job.tabId && !ids.includes(st.vg_active_group_job.tabId)) {
        ids.push(st.vg_active_group_job.tabId);
      }
      for (const id of ids) {
        await closeTabAndConfirm(id);
      }
      await closeWorkerWindowIfIdle();
      sendResponse({ success: true, clearedTabs: ids.length });
    })();
    return true;
  }

  if (request.action === 'retryFailedGroupLogs') {
    (async () => {
      const st = await storageGet('local', ['vg_group_share_logs', 'vg_last_personal_post_payload']);
      const logs = Array.isArray(st.vg_group_share_logs) ? st.vg_group_share_logs : [];
      const failedLogs = logs.filter(l => !l.success && l.groupUrl);
      if (failedLogs.length === 0) {
        return sendResponse({ success: false, error: 'Không có nhóm lỗi nào cần thử lại.' });
      }

      const targetLog = request.logId ? failedLogs.find(l => l.id === request.logId) : null;
      const toRetry = targetLog ? [targetLog] : failedLogs;
      const seenUrls = new Set();
      let enqueuedCount = 0;

      for (const item of toRetry) {
        if (seenUrls.has(item.groupUrl)) continue;
        seenUrls.add(item.groupUrl);
        const payload = item.content ? item : (st.vg_last_personal_post_payload || null);
        if (!payload || !payload.content) continue;
        const r = await enqueueGroupSharesForPost({
          postId: `${payload.postId || 'retry'}_retry_${Date.now()}`,
          machineCode: payload.machineCode || 'MÁY',
          content: payload.content,
          mediaUrls: payload.mediaUrls || []
        }, [item.groupUrl]);
        enqueuedCount += r.enqueued;
      }

      const retriedIds = new Set(toRetry.map(l => l.id));
      await storageSet('local', {
        vg_group_share_logs: logs.filter(l => !retriedIds.has(l.id)),
        vg_next_group_at: 0,
        vg_group_queue_paused: false,
        vg_group_pause_reason: ''
      });

      const runRes = await processNextGroupShare(true);
      sendResponse({ success: true, retriedCount: enqueuedCount, runRes });
    })();
    return true;
  }

  if (request.action === 'removeGroupUrlFromList') {
    (async () => {
      const urlToRemove = String(request.groupUrl || '').trim();
      const config = await getExtensionConfig();
      const updatedUrls = config.targetGroupUrls.filter(u => u !== urlToRemove);
      await storageSet('sync', { targetGroupUrls: updatedUrls });

      const st = await storageGet('local', ['vg_group_share_queue', 'vg_group_share_logs']);
      const q = (Array.isArray(st.vg_group_share_queue) ? st.vg_group_share_queue : []).filter(item => item.groupUrl !== urlToRemove);
      const logs = (Array.isArray(st.vg_group_share_logs) ? st.vg_group_share_logs : []).filter(l => l.groupUrl !== urlToRemove);
      await storageSet('local', { vg_group_share_queue: q, vg_group_share_logs: logs });

      sendResponse({ success: true, targetGroupUrls: updatedUrls });
    })();
    return true;
  }

  if (request.action === 'clearGroupShareLogs') {
    storageSet('local', { vg_group_share_logs: [] }).then(() => sendResponse({ success: true }));
    return true;
  }

  if (request.action === 'getAutoPersonalStatus' || request.action === 'getFullExtensionState') {
    (async () => {
      const config = await getExtensionConfig();
      const st = await storageGet('local', [
        'vg_last_alarm_check',
        'vg_last_due_count',
        'vg_last_auto_personal_at',
        'vg_group_share_queue',
        'vg_active_group_job',
        'vg_next_group_at',
        'vg_group_queue_paused',
        'vg_group_pause_reason',
        'vg_group_share_logs',
        'vg_last_personal_post_payload'
      ]);
      sendResponse({
        success: true,
        version: chrome.runtime.getManifest().version,
        config,
        vg_last_alarm_check: st.vg_last_alarm_check || null,
        vg_last_due_count: typeof st.vg_last_due_count === 'number' ? st.vg_last_due_count : 0,
        lastAlarmCheck: st.vg_last_alarm_check || null,
        dueCount: typeof st.vg_last_due_count === 'number' ? st.vg_last_due_count : 0,
        groupQueueCount: Array.isArray(st.vg_group_share_queue) ? st.vg_group_share_queue.length : 0,
        activeGroupJob: st.vg_active_group_job || null,
        nextGroupAt: Number(st.vg_next_group_at) || 0,
        queuePaused: !!st.vg_group_queue_paused,
        pauseReason: st.vg_group_pause_reason || '',
        groupLogs: Array.isArray(st.vg_group_share_logs) ? st.vg_group_share_logs : [],
        lastPersonalPost: st.vg_last_personal_post_payload || null
      });
    })();
    return true;
  }

  if (request.action === 'saveExtensionConfig') {
    const incoming = request.config || {};
    const parsedPerPost = parseInt(incoming.groupsPerPost, 10);
    const parsedDelay = parseInt(incoming.groupDelaySeconds, 10);
    const toSave = { vg_migrated_v160: true };
    if (typeof incoming.autoPersonalEnabled === 'boolean') toSave.autoPersonalEnabled = incoming.autoPersonalEnabled;
    if (typeof incoming.autoPersonalIncludeFanpage === 'boolean') toSave.autoPersonalIncludeFanpage = incoming.autoPersonalIncludeFanpage;
    if (typeof incoming.autoGroupShareEnabled === 'boolean') toSave.autoGroupShareEnabled = incoming.autoGroupShareEnabled;
    if (typeof incoming.shareAllGroups === 'boolean') toSave.shareAllGroups = incoming.shareAllGroups;
    if (Array.isArray(incoming.targetGroupUrls)) toSave.targetGroupUrls = normalizeGroupUrls(incoming.targetGroupUrls);
    if (Number.isFinite(parsedPerPost) && parsedPerPost > 0) toSave.groupsPerPost = Math.min(parsedPerPost, 50);
    if (Number.isFinite(parsedDelay) && parsedDelay >= 0) toSave.groupDelaySeconds = Math.min(parsedDelay, 600);

    chrome.storage.sync.set(toSave, async () => {
      const updated = await getExtensionConfig();
      sendResponse({ success: true, config: updated });
    });
    return true;
  }
});
