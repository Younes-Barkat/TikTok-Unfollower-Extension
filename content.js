// TikTok Unfollower Pro - Content Script v1.3.0

// ── Constants ─────────────────────────────────────────────────────────────────
const DAILY_HARD_LIMIT   = 100;            // absolute max per 12-hour window
const WINDOW_MS          = 12 * 60 * 60 * 1000; // 12 hours in ms
const SESSION_BATCH_SIZE = 100;            // max per batch (matches daily limit)
const BREAK_DURATION_MS  = 3 * 60 * 1000; // 3-min break between batches
const DELAY_MIN_MS       = 3500;           // 3.5 s
const DELAY_MAX_MS       = 7000;           // 7.0 s

// ── Runtime state ─────────────────────────────────────────────────────────────
let isRunning          = false;
let isPaused           = false;
let isOnBreak          = false;
let isHardLimited      = false;
let breakTimeRemaining = 0;
let limitResetIn       = 0;       // ms until 12-h window resets
let unfollowCount      = 0;       // this session
let skippedCount       = 0;
let targetCount        = 0;
let currentFilter      = 'all';
let lastDelayMs        = 0;

// ── 12-hour rate-limit helpers (chrome.storage.local) ────────────────────────
// Storage schema: { tuf_window_start: <timestamp>, tuf_window_count: <number> }

async function getRateLimit() {
  return new Promise(resolve => {
    chrome.storage.local.get(['tuf_window_start', 'tuf_window_count'], (data) => {
      const now        = Date.now();
      const start      = data.tuf_window_start || 0;
      const count      = data.tuf_window_count  || 0;
      const windowOpen = (now - start) < WINDOW_MS;
      resolve({
        windowStart : windowOpen ? start : now,
        windowCount : windowOpen ? count : 0,
        windowOpen,
        remaining   : windowOpen ? DAILY_HARD_LIMIT - count : DAILY_HARD_LIMIT,
        resetIn     : windowOpen ? WINDOW_MS - (now - start) : 0
      });
    });
  });
}

async function incrementRateLimit(n = 1) {
  const rl = await getRateLimit();
  return new Promise(resolve => {
    chrome.storage.local.set({
      tuf_window_start : rl.windowStart,
      tuf_window_count : rl.windowCount + n
    }, resolve);
  });
}

// ── Message listener ──────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.action) {
    case 'START_UNFOLLOW':
      startUnfollow(message.options).then(() => sendResponse({ success: true }));
      return true; // async
    case 'PAUSE':
      isPaused = true;
      sendResponse({ success: true });
      break;
    case 'RESUME':
      isPaused = false;
      sendResponse({ success: true });
      break;
    case 'STOP':
      isRunning     = false;
      isPaused      = false;
      isOnBreak     = false;
      isHardLimited = false;
      sendResponse({ success: true });
      break;
    case 'GET_STATUS':
      getRateLimit().then(rl => {
        sendResponse({
          isRunning, isPaused, isOnBreak, isHardLimited,
          breakTimeRemaining, limitResetIn,
          unfollowCount, skippedCount, targetCount, lastDelayMs,
          dailyUsed      : rl.windowCount,
          dailyRemaining : Math.max(0, rl.remaining),
          dailyLimit     : DAILY_HARD_LIMIT
        });
      });
      return true; // async
    case 'GET_FOLLOWING_COUNT':
      getFollowingCount().then(count => sendResponse({ count }));
      return true;
    case 'NAVIGATE_TO_FOLLOWING':
      navigateToFollowing();
      sendResponse({ success: true });
      break;
  }
  return true;
});

// ── Navigation ────────────────────────────────────────────────────────────────
function navigateToFollowing() {
  const usernameEl =
    document.querySelector('[data-e2e="user-title"]') ||
    document.querySelector('[data-e2e="user-subtitle"]') ||
    document.querySelector('h1[data-e2e="user-title"]') ||
    document.querySelector('h2[data-e2e="user-subtitle"]');
  const urlMatch = window.location.pathname.match(/^\/@([^/?#]+)/);
  const username = usernameEl
    ? usernameEl.textContent.trim().replace(/^@/, '')
    : urlMatch ? urlMatch[1] : null;
  window.location.href = username
    ? `https://www.tiktok.com/@${username}`
    : 'https://www.tiktok.com/profile';
}

async function getFollowingCount() {
  const el = document.querySelector('[data-e2e="following-count"]') ||
             document.querySelector('strong[title]');
  return el ? parseInt(el.textContent.trim().replace(/[^0-9]/g, '')) || 0 : 0;
}

// ── Start ─────────────────────────────────────────────────────────────────────
async function startUnfollow(options) {
  if (isRunning) return;

  // --- Hard rate-limit check BEFORE doing anything ---
  const rl = await getRateLimit();
  if (rl.remaining <= 0) {
    isHardLimited = true;
    limitResetIn  = rl.resetIn;
    const hrs = Math.ceil(rl.resetIn / 3600000);
    sendStatusUpdate('limited',
      `Daily limit reached (${DAILY_HARD_LIMIT}/12h). Resets in ~${hrs}h.`);
    return;
  }

  isRunning     = true;
  isPaused      = false;
  isOnBreak     = false;
  isHardLimited = false;
  unfollowCount = 0;
  skippedCount  = 0;
  currentFilter = options.filter || 'all';
  // Cap requested limit both to the batch size AND the remaining daily quota
  targetCount   = Math.min(options.limit || SESSION_BATCH_SIZE, SESSION_BATCH_SIZE, rl.remaining);

  sendStatusUpdate('started',
    `Starting — ${rl.remaining} unfollows left in this 12-hour window.`);

  if (!window.location.href.includes('tiktok.com')) {
    sendStatusUpdate('error', 'Please navigate to TikTok first');
    isRunning = false;
    return;
  }

  await runUnfollowLoop();
}

// ── Main loop ─────────────────────────────────────────────────────────────────
async function runUnfollowLoop() {
  while (isRunning) {

    // Manual pause
    while (isPaused && isRunning) await sleep(500);
    if (!isRunning) break;

    // ── Hard rate-limit check on every iteration ──────────────────────────
    const rl = await getRateLimit();
    if (rl.remaining <= 0) {
      isHardLimited = true;
      isRunning     = false;
      limitResetIn  = rl.resetIn;
      const hrs = Math.ceil(rl.resetIn / 3600000);
      sendStatusUpdate('limited',
        `Daily limit of ${DAILY_HARD_LIMIT} reached. Resets in ~${hrs}h. Stay safe! 🛡`);
      break;
    }

    // Session break every SESSION_BATCH_SIZE unfollows
    if (unfollowCount > 0 && unfollowCount % SESSION_BATCH_SIZE === 0) {
      isOnBreak          = true;
      breakTimeRemaining = BREAK_DURATION_MS;
      sendStatusUpdate('break',
        `Batch of ${SESSION_BATCH_SIZE} done! Taking a 3-min break...`);

      const breakStart = Date.now();
      while (isRunning && (Date.now() - breakStart) < BREAK_DURATION_MS) {
        breakTimeRemaining = BREAK_DURATION_MS - (Date.now() - breakStart);
        sendStatusUpdate('break');
        await sleep(1000);
      }

      isOnBreak          = false;
      breakTimeRemaining = 0;
      if (!isRunning) break;

      if (unfollowCount >= targetCount) {
        sendStatusUpdate('completed', `Done! Unfollowed ${unfollowCount} accounts.`);
        isRunning = false;
        break;
      }
      sendStatusUpdate('running', 'Break over — resuming...');
    }

    // Session target reached
    if (unfollowCount >= targetCount) {
      sendStatusUpdate('completed', `Done! Unfollowed ${unfollowCount} accounts.`);
      isRunning = false;
      break;
    }

    // Find buttons; auto-scroll if none visible
    let buttons = findUnfollowButtons();
    if (buttons.length === 0) {
      const scrolled = await autoScroll();
      if (!scrolled) {
        sendStatusUpdate('completed', `Done! Unfollowed ${unfollowCount} accounts.`);
        isRunning = false;
        break;
      }
      await sleep(1200);
      buttons = findUnfollowButtons();
      if (buttons.length === 0) continue;
    }

    const btn = buttons[0];

    // Filter
    if (currentFilter !== 'all') {
      const shouldSkip = await applyFilter(btn, currentFilter);
      if (shouldSkip) {
        skippedCount++;
        btn.setAttribute('data-tuf-processed', 'skipped');
        sendStatusUpdate('running');
        btn.closest('li,div')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        await sleep(400);
        continue;
      }
    }

    // Unfollow
    const success = await clickUnfollow(btn);
    if (success) {
      unfollowCount++;
      btn.setAttribute('data-tuf-processed', 'done');

      // Persist to storage IMMEDIATELY — this is the hard limit counter
      await incrementRateLimit(1);

      await scrollAfterUnfollow();

      const delay = randomDelay();
      lastDelayMs = Math.round(delay);
      const rlNow = await getRateLimit();
      sendStatusUpdate('running',
        `Waiting ${(delay / 1000).toFixed(1)}s · ${rlNow.remaining} left today`);
      await sleep(delay);
    } else {
      await sleep(1500);
    }
  }

  if (isRunning) {
    sendStatusUpdate('completed', `Finished! Unfollowed ${unfollowCount} accounts.`);
    isRunning = false;
  }
}

// ── Auto-scroll ───────────────────────────────────────────────────────────────
async function autoScroll() {
  const modalList = getModalContainer();
  if (modalList) {
    const before = modalList.scrollHeight;
    modalList.scrollTop = modalList.scrollHeight;
    await sleep(1500);
    return modalList.scrollHeight > before;
  }
  const before = document.body.scrollHeight;
  window.scrollTo(0, document.body.scrollHeight);
  await sleep(1500);
  return document.body.scrollHeight > before;
}

async function scrollAfterUnfollow() {
  const modalList = getModalContainer();
  if (modalList) {
    modalList.scrollBy({ top: 220, behavior: 'smooth' });
    await sleep(600);
    const nearBottom =
      modalList.scrollHeight - modalList.scrollTop - modalList.clientHeight < 400;
    if (nearBottom) { modalList.scrollTop = modalList.scrollHeight; await sleep(1000); }
  } else {
    window.scrollBy({ top: 300, behavior: 'smooth' });
    await sleep(600);
  }
}

function getModalContainer() {
  return (
    document.querySelector('[data-e2e="following-list"]') ||
    document.querySelector('div[class*="DivUserListWrapper"]') ||
    document.querySelector('div[class*="following-list"]') ||
    findScrollableModal()
  );
}

function findScrollableModal() {
  for (const el of document.querySelectorAll('div')) {
    const s = window.getComputedStyle(el);
    if ((s.overflowY === 'scroll' || s.overflowY === 'auto') &&
        el.scrollHeight > 300 && el.clientHeight > 200 && el.querySelector('button')) {
      return el;
    }
  }
  return null;
}

// ── DOM helpers ───────────────────────────────────────────────────────────────
function findUnfollowButtons() {
  const selectors = [
    '[data-e2e="follow-button"]',
    'button[class*="follow"]',
    'button[class*="Following"]',
  ];
  let buttons = [];
  for (const sel of selectors) {
    document.querySelectorAll(sel).forEach(el => {
      const text = el.textContent.trim().toLowerCase();
      if ((text === 'following' || text === 'friends') &&
          !el.getAttribute('data-tuf-processed')) {
        buttons.push(el);
      }
    });
    if (buttons.length > 0) break;
  }
  return buttons;
}

async function clickUnfollow(btn) {
  try {
    btn.scrollIntoView({ block: 'center', behavior: 'smooth' });
    await sleep(300);
    btn.click();
    await sleep(800);
    const confirmBtn = await waitForElement([
      '[data-e2e="unfollow-popup-unfollow-btn"]',
      'button[class*="confirm"]',
      '.tiktok-modal button:last-child',
    ], 2000);
    if (confirmBtn) { confirmBtn.click(); await sleep(500); }
    return true;
  } catch (e) { return false; }
}

async function applyFilter(btn, filter) {
  const container = btn.closest('[data-e2e="following-item"]') ||
                    btn.closest('li') ||
                    btn.closest('div[class*="user"]');
  if (!container) return false;
  if (filter === 'non_followers') {
    const followsYou = container.querySelector('[class*="follow-back"]') ||
                       container.querySelector('[data-e2e="follows-you"]');
    return !!followsYou;
  }
  return false;
}

function waitForElement(selectors, timeout = 3000) {
  return new Promise(resolve => {
    const start = Date.now();
    const id = setInterval(() => {
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el) { clearInterval(id); resolve(el); return; }
      }
      if (Date.now() - start > timeout) { clearInterval(id); resolve(null); }
    }, 100);
  });
}

// ── Utils ─────────────────────────────────────────────────────────────────────
function sendStatusUpdate(status, message = '') {
  chrome.runtime.sendMessage({
    type: 'STATUS_UPDATE',
    data: {
      status, message,
      isRunning, isPaused, isOnBreak, isHardLimited,
      breakTimeRemaining, limitResetIn,
      unfollowCount, skippedCount, targetCount, lastDelayMs
    }
  }).catch(() => {});
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function randomDelay() { return DELAY_MIN_MS + Math.random() * (DELAY_MAX_MS - DELAY_MIN_MS); }

chrome.runtime.sendMessage({ type: 'CONTENT_READY' }).catch(() => {});
