// TikTok Unfollower Pro - Popup Script v1.3.0

let isRunning     = false;
let isPaused      = false;
let isOnBreak     = false;
let isHardLimited = false;
let selectedFilter = 'all';
let activeTabId = null;
let isTikTok = false;

// DOM
const mainApp        = document.getElementById('main-app');
const notTiktok      = document.getElementById('not-tiktok');
const statusDot      = document.getElementById('status-dot');
const statusText     = document.getElementById('status-text');
const statUnfollowed = document.getElementById('stat-unfollowed');
const statSkipped    = document.getElementById('stat-skipped');
const statTotal      = document.getElementById('stat-total');
const progressPct    = document.getElementById('progress-pct');
const progressFill   = document.getElementById('progress-fill');
const logBox         = document.getElementById('log-box');
const limitInput     = document.getElementById('limit-input');
const btnStart       = document.getElementById('btn-start');
const btnPause       = document.getElementById('btn-pause');
const btnStop        = document.getElementById('btn-stop');
const btnNavigate    = document.getElementById('btn-navigate');
const openTiktokBtn  = document.getElementById('open-tiktok-btn');
const breakBanner    = document.getElementById('break-banner');
const breakCountdown = document.getElementById('break-countdown');
const dailyBar       = document.getElementById('daily-bar');
const dailyUsedEl    = document.getElementById('daily-used');
const dailyLimitEl   = document.getElementById('daily-limit');
const dailyFill      = document.getElementById('daily-fill');
const limitBanner    = document.getElementById('limit-banner');
const limitResetEl   = document.getElementById('limit-reset');

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab.id;
  isTikTok = tab.url && tab.url.includes('tiktok.com');
  if (!isTikTok) {
    mainApp.style.display  = 'none';
    notTiktok.style.display = 'block';
    return;
  }
  mainApp.style.display  = 'block';
  notTiktok.style.display = 'none';
  pollStatus();
}

async function pollStatus() {
  try {
    const r = await chrome.tabs.sendMessage(activeTabId, { action: 'GET_STATUS' });
    if (r) updateUI(r);
  } catch (e) {}
  if (isTikTok) setTimeout(pollStatus, 1000);
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'STATUS_UPDATE') updateUI(msg.data);
});

function fmtMs(ms) {
  const s = Math.ceil(ms / 1000);
  if (s < 3600) return `${Math.floor(s/60)}m ${s%60}s`;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return `${h}h ${m}m`;
}
function fmtBreak(ms) {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s/60)}:${(s%60).toString().padStart(2,'0')}`;
}

function updateUI(data) {
  isRunning     = data.isRunning;
  isPaused      = data.isPaused;
  isOnBreak     = data.isOnBreak;
  isHardLimited = data.isHardLimited;

  // ── Daily quota bar ──────────────────────────────────────────────────────
  const used  = data.dailyUsed  ?? 0;
  const limit = data.dailyLimit ?? 100;
  const pct   = Math.min((used / limit) * 100, 100);
  dailyUsedEl.textContent  = used;
  dailyLimitEl.textContent = limit;
  dailyFill.style.width    = pct + '%';
  dailyFill.style.background =
    pct >= 100 ? 'var(--danger)' :
    pct >= 80  ? 'var(--warning)' :
    'linear-gradient(90deg, var(--accent), var(--accent2))';

  // ── Hard-limit banner ────────────────────────────────────────────────────
  if (data.isHardLimited || (data.dailyRemaining !== undefined && data.dailyRemaining <= 0)) {
    limitBanner.style.display = 'flex';
    const resetStr = data.limitResetIn > 0 ? fmtMs(data.limitResetIn) : '—';
    limitResetEl.textContent  = resetStr;
    btnStart.disabled = true;
  } else {
    limitBanner.style.display = 'none';
  }

  // ── Break banner ─────────────────────────────────────────────────────────
  if (data.isOnBreak && data.breakTimeRemaining > 0) {
    breakBanner.style.display  = 'flex';
    breakCountdown.textContent = fmtBreak(data.breakTimeRemaining);
  } else {
    breakBanner.style.display = 'none';
  }

  // ── Stats ────────────────────────────────────────────────────────────────
  const sessLimit = parseInt(limitInput.value) || 100;
  const progress  = sessLimit > 0 ? Math.min((data.unfollowCount / sessLimit) * 100, 100) : 0;
  statUnfollowed.textContent = data.unfollowCount || 0;
  statSkipped.textContent    = data.skippedCount  || 0;
  statTotal.textContent      = data.isRunning ? sessLimit : '—';
  progressFill.style.width   = progress + '%';
  progressPct.textContent    = Math.round(progress) + '%';

  // ── Status dot + text ─────────────────────────────────────────────────────
  if (data.isHardLimited) {
    statusDot.className    = 'status-dot error';
    statusText.textContent = 'Daily limit reached';
  } else if (data.isOnBreak && data.breakTimeRemaining > 0) {
    statusDot.className    = 'status-dot paused';
    statusText.textContent = `Break — resumes in ${fmtBreak(data.breakTimeRemaining)}`;
  } else if (data.isRunning && !data.isPaused) {
    statusDot.className    = 'status-dot active';
    statusText.textContent = `Unfollowing... (${data.unfollowCount} done)`;
  } else if (data.isPaused) {
    statusDot.className    = 'status-dot paused';
    statusText.textContent = 'Paused';
  } else {
    statusDot.className    = 'status-dot';
    statusText.textContent = data.unfollowCount > 0
      ? `Done — ${data.unfollowCount} unfollowed`
      : 'Ready';
  }

  // ── Log ───────────────────────────────────────────────────────────────────
  if (data.message) {
    addLog(data.message,
      data.status === 'completed' ? 'success' :
      data.status === 'break'     ? 'warning' :
      data.status === 'limited'   ? 'error'   :
      data.status === 'error'     ? 'error'   : '');
  }

  // ── Buttons ───────────────────────────────────────────────────────────────
  const busy = data.isRunning || data.isOnBreak;
  const atLimit = data.isHardLimited ||
    (data.dailyRemaining !== undefined && data.dailyRemaining <= 0);
  btnStart.disabled = busy || atLimit;
  btnPause.disabled = !data.isRunning || data.isOnBreak;
  btnStop.disabled  = !busy;
  btnPause.textContent = data.isPaused ? '▶ Resume' : '⏸ Pause';
}

function addLog(message, type = '') {
  const entry = document.createElement('div');
  entry.className   = `log-entry ${type}`;
  const t = new Date().toLocaleTimeString('en-US',
    { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  entry.textContent = `[${t}] ${message}`;
  logBox.innerHTML  = '';
  logBox.appendChild(entry);
}

// Filter buttons
document.querySelectorAll('.filter-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    selectedFilter = btn.dataset.filter;
    addLog(`Filter: ${btn.textContent}`);
  });
});

// Start
btnStart.addEventListener('click', async () => {
  const limit = Math.min(parseInt(limitInput.value) || 100, 100);
  limitInput.value = limit;
  try {
    await chrome.tabs.sendMessage(activeTabId, {
      action: 'START_UNFOLLOW',
      options: { filter: selectedFilter, limit }
    });
    addLog(`Started — max ${limit} · delay 3.5–7s · filter: ${selectedFilter}`);
    btnStart.disabled = true;
    btnPause.disabled = false;
    btnStop.disabled  = false;
    statusDot.className    = 'status-dot active';
    statusText.textContent = 'Starting...';
  } catch (e) {
    addLog('Error: Could not reach TikTok page.', 'error');
    statusDot.className = 'status-dot error';
  }
});

// Pause / Resume
btnPause.addEventListener('click', async () => {
  if (isPaused) {
    await chrome.tabs.sendMessage(activeTabId, { action: 'RESUME' });
    addLog('Resumed'); isPaused = false;
    btnPause.textContent = '⏸ Pause';
    statusDot.className  = 'status-dot active';
  } else {
    await chrome.tabs.sendMessage(activeTabId, { action: 'PAUSE' });
    addLog('Paused'); isPaused = true;
    btnPause.textContent = '▶ Resume';
    statusDot.className  = 'status-dot paused';
  }
});

// Stop
btnStop.addEventListener('click', async () => {
  await chrome.tabs.sendMessage(activeTabId, { action: 'STOP' });
  addLog('Stopped by user', 'warning');
  isRunning = false; isPaused = false; isOnBreak = false;
  btnStart.disabled = isHardLimited;
  btnPause.disabled = true;
  btnStop.disabled  = true;
  statusDot.className    = 'status-dot';
  statusText.textContent = 'Stopped';
  breakBanner.style.display = 'none';
});

// Navigate
btnNavigate.addEventListener('click', async () => {
  try {
    await chrome.tabs.sendMessage(activeTabId, { action: 'NAVIGATE_TO_FOLLOWING' });
    addLog('Going to your profile page...');
  } catch (e) {
    chrome.tabs.update(activeTabId, { url: 'https://www.tiktok.com/profile' });
  }
});

openTiktokBtn.addEventListener('click', () => {
  chrome.tabs.create({ url: 'https://www.tiktok.com' }); window.close();
});

init();
