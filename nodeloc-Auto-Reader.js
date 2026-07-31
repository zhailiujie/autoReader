// ==UserScript==
// @name         NodeLoc Auto Reader
// @namespace    https://www.nodeloc.com/
// @version      1.1.0
// @description  自动浏览 NodeLoc 最新帖子，支持每轮数量、随机停留、随机滚动、数据看板、主题、折叠和拖拽。
// @match        https://www.nodeloc.com/*
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const CONFIG = {
    // 默认从 /latest 扫描最新主题；需要其他列表时可修改 listPaths。
    listPaths: ['/new'],
    defaultReviewWaitMs: 5000,
    defaultBatchLimit: 10,
    minBatchLimit: 1,
    maxBatchLimit: 999,
    minReviewWaitMs: 1000,
    maxReviewWaitMs: 60000,
    minScrollStepPx: 220,
    maxScrollStepPx: 420,
    minScrollIntervalMs: 1400,
    maxScrollIntervalMs: 2600,
    minScrollPasses: 7,
    maxScrollPasses: 11,
    minFinalPauseMs: 2500,
    maxFinalPauseMs: 5500,
    pageReadyTimeoutMs: 15000,
    listLoadMoreWaitMs: 2200,
    maxListLoadAttempts: 8,
    uiZIndex: 2147483647,
    maxVisited: 250,
    panelId: 'nodeloc-auto-reader-panel',
    panelViewportGapPx: 8,
  };

  const KEY_STATE = 'nodeloc-auto-reader-state';
  const KEY_VISITED = 'nodeloc-auto-reader-visited';
  const storage = createStorage();

  const state = loadJson(KEY_STATE, createDefaultState());
  const visited = new Set(loadJson(KEY_VISITED, []));

  let busy = false;
  let panel;
  let statusEl;
  let totalEl;
  let visitedEl;
  let waitInputEl;
  let waitHintEl;
  let batchInputEl;
  let batchHintEl;
  let themeToggleEl;
  let collapseToggleEl;
  let panelBodyEl;

  bootstrap();

  function createDefaultState() {
    return {
      running: false,
      listUrl: '',
      pendingTopicId: '',
      lastCountedTopicId: '',
      totalViewed: 0,
      reviewWaitMs: CONFIG.defaultReviewWaitMs,
      batchLimit: CONFIG.defaultBatchLimit,
      batchViewed: 0,
      theme: 'dark',
      collapsed: false,
      panelPosition: null,
    };
  }

  function bootstrap() {
    normalizeState();
    panel = createPanel();
    cacheUiRefs();
    bindUiEvents();
    applyTheme();
    applyPanelCollapsed();
    applyPanelPosition();
    syncUi();
    window.addEventListener('resize', keepPanelInViewport);

    if (state.running) {
      setTimeout(() => {
        void run();
      }, 800);
    }
  }

  function normalizeState() {
    if (typeof state.running !== 'boolean') state.running = false;
    if (typeof state.listUrl !== 'string') state.listUrl = '';
    if (typeof state.pendingTopicId !== 'string') state.pendingTopicId = '';
    if (typeof state.lastCountedTopicId !== 'string') state.lastCountedTopicId = '';
    if (typeof state.totalViewed !== 'number' || Number.isNaN(state.totalViewed)) state.totalViewed = 0;
    if (typeof state.reviewWaitMs !== 'number' || Number.isNaN(state.reviewWaitMs)) {
      state.reviewWaitMs = CONFIG.defaultReviewWaitMs;
    }
    state.reviewWaitMs = clamp(state.reviewWaitMs, CONFIG.minReviewWaitMs, CONFIG.maxReviewWaitMs);
    if (typeof state.batchLimit !== 'number' || Number.isNaN(state.batchLimit)) {
      state.batchLimit = CONFIG.defaultBatchLimit;
    }
    state.batchLimit = clamp(Math.round(state.batchLimit), CONFIG.minBatchLimit, CONFIG.maxBatchLimit);
    if (typeof state.batchViewed !== 'number' || Number.isNaN(state.batchViewed)) {
      state.batchViewed = 0;
    }
    state.batchViewed = Math.max(0, Math.round(state.batchViewed));
    if (!['dark', 'light'].includes(state.theme)) state.theme = 'dark';
    if (typeof state.collapsed !== 'boolean') state.collapsed = false;
    if (!isValidPanelPosition(state.panelPosition)) {
      state.panelPosition = null;
    } else {
      state.panelPosition = {
        left: Math.round(state.panelPosition.left),
        top: Math.round(state.panelPosition.top),
      };
    }
    saveState();
  }

  async function run() {
    if (busy || !state.running) return;
    busy = true;
    try {
      if (isTopicPage()) {
        await inspectCurrentTopic();
        if (!state.running) return;
        await goToList();
        return;
      }

      if (!isListPage()) {
        updateStatus('当前不在列表页，准备跳转');
        await goToList();
        return;
      }

      await openNextTopic();
    } catch (error) {
      updateStatus(`发生错误：${error.message}`);
      stop();
    } finally {
      busy = false;
      syncUi();
    }
  }

  async function openNextTopic() {
    const ready = await waitFor(() => queryTopicLinks().length > 0, CONFIG.pageReadyTimeoutMs);
    if (!ready) {
      updateStatus('没有找到帖子列表');
      stop();
      return;
    }

    let nextLink = findNextUnvisitedTopicLink();

    if (!nextLink) {
      updateStatus('当前已加载帖子已浏览，正在加载更多');
      nextLink = await loadMoreTopicsAndFindNext();
    }

    if (!nextLink) {
      updateStatus('已经没有可继续浏览的新帖子');
      stop();
      return;
    }

    const topicId = getTopicId(nextLink.href);
    if (!topicId) {
      updateStatus('帖子链接无效');
      stop();
      return;
    }

    rememberVisited(topicId);
    state.pendingTopicId = topicId;
    state.listUrl = location.href;
    saveState();
    syncUi();
    updateStatus(`准备打开帖子 ${topicId}`);
    location.href = nextLink.href;
  }

  function findNextUnvisitedTopicLink() {
    return collectTopicLinks().find((link) => {
      const id = getTopicId(link.href);
      return id && !visited.has(id);
    }) || null;
  }

  async function loadMoreTopicsAndFindNext() {
    let previousCount = queryTopicLinks().length;
    let unchangedAttempts = 0;

    for (let attempt = 1; attempt <= CONFIG.maxListLoadAttempts && state.running; attempt += 1) {
      updateStatus(`正在加载更多帖子（${attempt}/${CONFIG.maxListLoadAttempts}）`);

      window.scrollTo({
        top: document.documentElement.scrollHeight,
        behavior: 'smooth',
      });

      await wait(CONFIG.listLoadMoreWaitMs);

      const currentCount = queryTopicLinks().length;
      const nextLink = findNextUnvisitedTopicLink();
      if (nextLink) return nextLink;

      if (currentCount > previousCount) {
        previousCount = currentCount;
        unchangedAttempts = 0;
      } else {
        unchangedAttempts += 1;
      }

      if (unchangedAttempts >= 2) {
        break;
      }
    }

    return null;
  }

  async function inspectCurrentTopic() {
    const topicId = getTopicId(location.href);
    if (state.pendingTopicId && topicId && state.pendingTopicId !== topicId) {
      updateStatus('帖子发生变化，重新同步状态');
    }

    if (topicId && state.pendingTopicId === topicId && state.lastCountedTopicId !== topicId) {
      state.totalViewed += 1;
      state.batchViewed += 1;
      state.lastCountedTopicId = topicId;
      saveState();
      syncUi();
    }

    window.scrollTo({ top: 0, behavior: 'auto' });
    await wait(450);

    const passes = randomInt(CONFIG.minScrollPasses, CONFIG.maxScrollPasses);
    for (let i = 0; i < passes && state.running; i += 1) {
      const stepPx = randomInt(CONFIG.minScrollStepPx, CONFIG.maxScrollStepPx);
      const intervalMs = randomInt(CONFIG.minScrollIntervalMs, CONFIG.maxScrollIntervalMs);
      const nextTop = Math.min(
        document.documentElement.scrollHeight,
        window.scrollY + stepPx,
      );

      window.scrollTo({ top: nextTop, behavior: 'smooth' });
      await wait(intervalMs);

      if (nextTop >= document.documentElement.scrollHeight - window.innerHeight - 20) {
        break;
      }
    }

    const reviewWaitMs = randomAround(state.reviewWaitMs, 0.25, CONFIG.minReviewWaitMs, CONFIG.maxReviewWaitMs);
    updateStatus(`随机停留 ${formatWaitMs(reviewWaitMs)} | 本轮 ${state.batchViewed}/${state.batchLimit}`);
    await wait(reviewWaitMs);

    if (state.running) {
      const finalPauseMs = randomInt(CONFIG.minFinalPauseMs, CONFIG.maxFinalPauseMs);
      updateStatus(`最后停留 ${formatWaitMs(finalPauseMs)} | 本轮 ${state.batchViewed}/${state.batchLimit}`);
      await wait(finalPauseMs);
    }

    if (state.batchViewed >= state.batchLimit) {
      stop(`本轮已完成 ${state.batchViewed} 篇，已自动停止`);
    }
  }

  async function goToList() {
    const target = state.listUrl || pickListUrl();
    if (!target) {
      updateStatus('缺少列表地址');
      stop();
      return;
    }

    state.pendingTopicId = '';
    saveState();
    location.href = target;
  }

  function pickListUrl() {
    const path = CONFIG.listPaths[0] || '/new';
    return new URL(path, location.origin).href;
  }

  function isListPage() {
    return CONFIG.listPaths.some((path) => location.pathname === path || location.pathname.startsWith(`${path}/`));
  }

  function isTopicPage() {
    return Boolean(getTopicId(location.href));
  }

  function collectTopicLinks() {
    return queryTopicLinks().filter((link) => {
      const id = getTopicId(link.href);
      return id && !visited.has(id);
    });
  }

  function queryTopicLinks() {
    const selectors = [
      '#topic-list a.title[href*="/t/"]',
      '.topic-list a.title[href*="/t/"]',
      'tr.topic-list-item a.title[href*="/t/"]',
      'a.title.raw-link[href*="/t/"]',
      '.topic-list-item a[href*="/t/"]',
      'a[data-topic-id][href*="/t/"]',
    ];

    const unique = new Map();
    for (const selector of selectors) {
      for (const link of document.querySelectorAll(selector)) {
        if (!isVisible(link)) continue;
        const id = getTopicId(link.href);
        if (!id || unique.has(id)) continue;
        unique.set(id, link);
      }
      if (unique.size > 0) break;
    }

    return [...unique.values()];
  }

  function getTopicId(url) {
    try {
      const parsed = new URL(url, location.origin);
      const match = parsed.pathname.match(/^\/t\/[^/]+\/(\d+)(?:\/|$)/);
      return match ? match[1] : '';
    } catch {
      return '';
    }
  }

  function isVisible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  }

  function rememberVisited(topicId) {
    visited.add(topicId);
    const ids = [...visited];
    while (ids.length > CONFIG.maxVisited) ids.shift();
    saveJson(KEY_VISITED, ids);
    visited.clear();
    for (const id of ids) visited.add(id);
  }

  function stop(message = '') {
    state.running = false;
    state.pendingTopicId = '';
    saveState();
    syncUi();
    if (message) updateStatus(message);
  }

  function start() {
    state.running = true;
    state.batchViewed = 0;
    if (!state.listUrl) state.listUrl = pickListUrl();
    saveState();
    syncUi();
    void run();
  }

  function resetCache() {
    visited.clear();
    state.pendingTopicId = '';
    state.listUrl = '';
    state.lastCountedTopicId = '';
    state.totalViewed = 0;
    state.batchViewed = 0;
    saveJson(KEY_VISITED, []);
    saveState();
    syncUi();
    updateStatus('已清空浏览记录和统计');
  }

  function setReviewWaitMs(rawValue) {
    const parsedSeconds = Number.parseInt(String(rawValue), 10);
    const nextValue = Number.isFinite(parsedSeconds)
      ? clamp(parsedSeconds * 1000, CONFIG.minReviewWaitMs, CONFIG.maxReviewWaitMs)
      : state.reviewWaitMs;
    state.reviewWaitMs = nextValue;
    saveState();
    syncUi();
    updateStatus(`停留时间已设置为 ${formatWaitMs(nextValue)}`);
  }

  function setBatchLimit(rawValue) {
    const parsed = Number.parseInt(String(rawValue), 10);
    state.batchLimit = Number.isFinite(parsed)
      ? clamp(parsed, CONFIG.minBatchLimit, CONFIG.maxBatchLimit)
      : state.batchLimit;
    saveState();
    syncUi();
    updateStatus(`每轮浏览数量已设置为 ${state.batchLimit} 篇`);
  }

  function toggleTheme() {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    saveState();
    applyTheme();
    syncUi();
  }

  function syncUi() {
    if (!panel) return;

    const toggleBtn = panel.querySelector('[data-role="toggle"]');
    if (toggleBtn) toggleBtn.textContent = state.running ? '停止' : '开始';
    if (totalEl) totalEl.textContent = String(state.totalViewed);
    if (visitedEl) visitedEl.textContent = String(visited.size);
    if (waitInputEl) waitInputEl.value = String(Math.round(state.reviewWaitMs / 1000));
    if (waitHintEl) waitHintEl.textContent = `基础停留 ${formatWaitMs(state.reviewWaitMs)}，实际会随机浮动约 ±25%`;
    if (batchInputEl) batchInputEl.value = String(state.batchLimit);
    if (batchHintEl) batchHintEl.textContent = `本轮进度 ${state.batchViewed}/${state.batchLimit} 篇`;
    if (themeToggleEl) themeToggleEl.textContent = state.theme === 'dark' ? '切到浅色' : '切到深色';
    if (collapseToggleEl) {
      collapseToggleEl.textContent = state.collapsed ? '展开' : '折叠';
      collapseToggleEl.setAttribute('aria-expanded', String(!state.collapsed));
    }

    updateStatus(
      state.running
        ? `运行中 | 本轮 ${state.batchViewed}/${state.batchLimit} 篇 | 累计 ${state.totalViewed} 篇`
        : `已暂停 | 每轮 ${state.batchLimit} 篇 | 累计 ${state.totalViewed} 篇`,
    );
  }

  function updateStatus(text) {
    if (statusEl) statusEl.textContent = text;
  }

  function createPanel() {
    const wrap = document.createElement('div');
    wrap.id = CONFIG.panelId;
    wrap.setAttribute('data-theme', state.theme);
    wrap.innerHTML = `
      <style>
        #${CONFIG.panelId} {
          --panel-bg: rgba(17, 24, 39, 0.96);
          --panel-bg-soft: rgba(30, 41, 59, 0.82);
          --panel-text: #e5eef9;
          --panel-muted: #95a3b8;
          --panel-border: rgba(148, 163, 184, 0.2);
          --panel-accent: #7dd3fc;
          --panel-accent-strong: #38bdf8;
          --panel-button-text: #08111f;
          --panel-input-bg: rgba(15, 23, 42, 0.72);
          --panel-shadow: 0 20px 45px rgba(2, 8, 23, 0.38);
          position: fixed;
          right: 16px;
          bottom: 16px;
          z-index: ${CONFIG.uiZIndex};
          width: min(320px, calc(100vw - 24px));
          max-width: calc(100vw - ${CONFIG.panelViewportGapPx * 2}px);
          color: var(--panel-text);
          background:
            linear-gradient(180deg, rgba(255, 255, 255, 0.04), rgba(255, 255, 255, 0)),
            var(--panel-bg);
          border: 1px solid var(--panel-border);
          border-radius: 8px;
          box-shadow: var(--panel-shadow);
          overflow: hidden;
          font: 13px/1.5 "Segoe UI", "Microsoft YaHei", sans-serif;
          backdrop-filter: blur(16px);
          max-height: calc(100vh - ${CONFIG.panelViewportGapPx * 2}px);
        }
        #${CONFIG.panelId}[data-dragging="true"] {
          cursor: grabbing;
        }
        #${CONFIG.panelId}[data-collapsed="true"] {
          width: min(260px, calc(100vw - 24px));
        }
        #${CONFIG.panelId}[data-theme="light"] {
          --panel-bg: rgba(248, 250, 252, 0.96);
          --panel-bg-soft: rgba(226, 232, 240, 0.9);
          --panel-text: #102033;
          --panel-muted: #4b5e77;
          --panel-border: rgba(15, 23, 42, 0.1);
          --panel-accent: #0f766e;
          --panel-accent-strong: #0d9488;
          --panel-button-text: #f8fafc;
          --panel-input-bg: rgba(255, 255, 255, 0.88);
          --panel-shadow: 0 18px 38px rgba(15, 23, 42, 0.12);
        }
        #${CONFIG.panelId} * {
          box-sizing: border-box;
        }
        #${CONFIG.panelId} .header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          padding: 14px 14px 10px;
          cursor: grab;
          touch-action: none;
          user-select: none;
        }
        #${CONFIG.panelId} .header-actions {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-shrink: 0;
        }
        #${CONFIG.panelId} .title {
          display: flex;
          flex-direction: column;
          gap: 2px;
          min-width: 0;
        }
        #${CONFIG.panelId} .title strong {
          font-size: 14px;
          font-weight: 700;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        #${CONFIG.panelId} .title span {
          color: var(--panel-muted);
          font-size: 11px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        #${CONFIG.panelId} .theme-btn,
        #${CONFIG.panelId} .collapse-btn {
          border: 1px solid var(--panel-border);
          background: var(--panel-bg-soft);
          color: var(--panel-text);
          border-radius: 6px;
          padding: 6px 10px;
          cursor: pointer;
          white-space: nowrap;
          line-height: 1.2;
        }
        #${CONFIG.panelId}[data-collapsed="true"] .header {
          padding: 10px 12px;
        }
        #${CONFIG.panelId}[data-collapsed="true"] .title span {
          display: none;
        }
        #${CONFIG.panelId} .body {
          display: block;
          max-height: calc(100vh - 72px);
          overflow: auto;
          overscroll-behavior: contain;
        }
        #${CONFIG.panelId}[data-collapsed="true"] .body {
          display: none;
        }
        #${CONFIG.panelId} .grid {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 10px;
          padding: 0 14px 12px;
        }
        #${CONFIG.panelId} .metric {
          background: var(--panel-bg-soft);
          border: 1px solid var(--panel-border);
          border-radius: 6px;
          padding: 10px 12px;
          min-height: 78px;
        }
        #${CONFIG.panelId} .metric-label {
          font-size: 11px;
          color: var(--panel-muted);
        }
        #${CONFIG.panelId} .metric-value {
          margin-top: 8px;
          font-size: 24px;
          font-weight: 700;
          color: var(--panel-accent);
        }
        #${CONFIG.panelId} .section {
          padding: 0 14px 12px;
        }
        #${CONFIG.panelId} .section-card {
          background: var(--panel-bg-soft);
          border: 1px solid var(--panel-border);
          border-radius: 6px;
          padding: 12px;
        }
        #${CONFIG.panelId} .section-title {
          font-size: 11px;
          color: var(--panel-muted);
          margin-bottom: 8px;
        }
        #${CONFIG.panelId} .status {
          min-height: 40px;
          word-break: break-word;
        }
        #${CONFIG.panelId} .field-row {
          display: grid;
          grid-template-columns: 1fr auto;
          gap: 10px;
          align-items: center;
        }
        #${CONFIG.panelId} label {
          font-size: 12px;
          color: var(--panel-text);
        }
        #${CONFIG.panelId} input[type="number"] {
          width: 84px;
          border: 1px solid var(--panel-border);
          border-radius: 6px;
          background: var(--panel-input-bg);
          color: var(--panel-text);
          padding: 8px 10px;
          outline: none;
        }
        #${CONFIG.panelId} input[type="number"]:focus {
          border-color: var(--panel-accent-strong);
          box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.14);
        }
        #${CONFIG.panelId}[data-theme="light"] input[type="number"]:focus {
          box-shadow: 0 0 0 2px rgba(13, 148, 136, 0.14);
        }
        #${CONFIG.panelId} .hint {
          margin-top: 8px;
          font-size: 11px;
          color: var(--panel-muted);
        }
        #${CONFIG.panelId} .actions {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 10px;
          padding: 0 14px 14px;
        }
        #${CONFIG.panelId} .action-btn {
          border: 0;
          border-radius: 6px;
          padding: 10px 12px;
          cursor: pointer;
          font-weight: 700;
        }
        #${CONFIG.panelId} .action-btn.primary {
          background: linear-gradient(135deg, var(--panel-accent), var(--panel-accent-strong));
          color: var(--panel-button-text);
        }
        #${CONFIG.panelId} .action-btn.secondary {
          background: var(--panel-bg-soft);
          color: var(--panel-text);
          border: 1px solid var(--panel-border);
        }
      </style>
      <div class="header">
        <div class="title">
          <strong>NodeLoc 浏览看板</strong>
          <span>自动打开最新未浏览帖子并停留</span>
        </div>
        <div class="header-actions">
          <button class="collapse-btn" data-role="collapse" type="button" aria-expanded="true">折叠</button>
          <button class="theme-btn" data-role="theme" type="button">切换主题</button>
        </div>
      </div>
      <div class="body" data-role="panel-body">
        <div class="grid">
          <div class="metric">
            <div class="metric-label">累计浏览</div>
            <div class="metric-value" data-role="total-viewed">0</div>
          </div>
          <div class="metric">
            <div class="metric-label">已记录帖子</div>
            <div class="metric-value" data-role="visited-count">0</div>
          </div>
        </div>
        <div class="section">
          <div class="section-card">
            <div class="section-title">运行状态</div>
            <div class="status" data-role="status">空闲</div>
          </div>
        </div>
        <div class="section">
          <div class="section-card">
            <div class="section-title">停留时间设置</div>
            <div class="field-row">
              <label for="nodeloc-auto-reader-wait">每篇停留秒数</label>
              <input id="nodeloc-auto-reader-wait" data-role="wait-input" type="number" min="${CONFIG.minReviewWaitMs / 1000}" max="${CONFIG.maxReviewWaitMs / 1000}" step="1" />
            </div>
            <div class="hint" data-role="wait-hint"></div>
          </div>
        </div>
        <div class="section">
          <div class="section-card">
            <div class="section-title">每轮浏览数量</div>
            <div class="field-row">
              <label for="nodeloc-auto-reader-batch">每次开始浏览篇数</label>
              <input id="nodeloc-auto-reader-batch" data-role="batch-input" type="number" min="${CONFIG.minBatchLimit}" max="${CONFIG.maxBatchLimit}" step="1" />
            </div>
            <div class="hint" data-role="batch-hint"></div>
          </div>
        </div>
        <div class="actions">
          <button class="action-btn primary" data-role="toggle" type="button">开始</button>
          <button class="action-btn secondary" data-role="reset" type="button">重置</button>
        </div>
      </div>
    `;

    document.documentElement.appendChild(wrap);
    return wrap;
  }

  function cacheUiRefs() {
    statusEl = panel.querySelector('[data-role="status"]');
    totalEl = panel.querySelector('[data-role="total-viewed"]');
    visitedEl = panel.querySelector('[data-role="visited-count"]');
    waitInputEl = panel.querySelector('[data-role="wait-input"]');
    waitHintEl = panel.querySelector('[data-role="wait-hint"]');
    batchInputEl = panel.querySelector('[data-role="batch-input"]');
    batchHintEl = panel.querySelector('[data-role="batch-hint"]');
    themeToggleEl = panel.querySelector('[data-role="theme"]');
    collapseToggleEl = panel.querySelector('[data-role="collapse"]');
    panelBodyEl = panel.querySelector('[data-role="panel-body"]');
  }

  function bindUiEvents() {
    panel.querySelector('[data-role="toggle"]').addEventListener('click', () => {
      if (state.running) {
        stop();
      } else {
        start();
      }
    });

    panel.querySelector('[data-role="reset"]').addEventListener('click', () => {
      resetCache();
    });

    themeToggleEl.addEventListener('click', () => {
      toggleTheme();
    });

    collapseToggleEl.addEventListener('click', () => {
      togglePanelCollapsed();
    });

    waitInputEl.addEventListener('change', () => {
      setReviewWaitMs(waitInputEl.value);
    });

    waitInputEl.addEventListener('blur', () => {
      setReviewWaitMs(waitInputEl.value);
    });

    batchInputEl.addEventListener('change', () => {
      setBatchLimit(batchInputEl.value);
    });

    batchInputEl.addEventListener('blur', () => {
      setBatchLimit(batchInputEl.value);
    });

    bindPanelDrag();
  }

  function applyTheme() {
    if (!panel) return;
    panel.setAttribute('data-theme', state.theme);
  }

  function togglePanelCollapsed() {
    state.collapsed = !state.collapsed;
    saveState();
    applyPanelCollapsed();
    syncUi();
    requestAnimationFrame(keepPanelInViewport);
  }

  function applyPanelCollapsed() {
    if (!panel) return;
    panel.setAttribute('data-collapsed', String(state.collapsed));
    if (panelBodyEl) panelBodyEl.hidden = state.collapsed;
  }

  function bindPanelDrag() {
    const handle = panel.querySelector('.header');
    if (!handle) return;

    let drag = null;

    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || shouldIgnoreDragTarget(event.target)) return;

      const rect = panel.getBoundingClientRect();
      drag = {
        pointerId: event.pointerId,
        offsetX: event.clientX - rect.left,
        offsetY: event.clientY - rect.top,
      };

      panel.setAttribute('data-dragging', 'true');
      setPanelFixedPosition(rect.left, rect.top);
      if (handle.setPointerCapture) handle.setPointerCapture(event.pointerId);
      event.preventDefault();
    });

    const movePanel = (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const next = constrainPanelPosition(event.clientX - drag.offsetX, event.clientY - drag.offsetY);
      setPanelFixedPosition(next.left, next.top);
      event.preventDefault();
    };

    const finishDrag = (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;

      const rect = panel.getBoundingClientRect();
      state.panelPosition = constrainPanelPosition(rect.left, rect.top);
      saveState();
      setPanelFixedPosition(state.panelPosition.left, state.panelPosition.top);

      panel.removeAttribute('data-dragging');
      if (handle.releasePointerCapture) handle.releasePointerCapture(event.pointerId);
      drag = null;
    };

    handle.addEventListener('pointermove', movePanel);
    handle.addEventListener('pointerup', finishDrag);
    handle.addEventListener('pointercancel', finishDrag);
    window.addEventListener('pointermove', movePanel);
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);
  }

  function shouldIgnoreDragTarget(target) {
    return Boolean(target && target.closest && target.closest('button, input, textarea, select, a, label'));
  }

  function applyPanelPosition() {
    if (!panel || !isValidPanelPosition(state.panelPosition)) {
      setDefaultPanelPosition();
      return;
    }
    const next = constrainPanelPosition(state.panelPosition.left, state.panelPosition.top);
    state.panelPosition = next;
    setPanelFixedPosition(next.left, next.top);
    saveState();
  }

  function keepPanelInViewport() {
    if (!panel || !isValidPanelPosition(state.panelPosition)) return;
    const rect = panel.getBoundingClientRect();
    const next = constrainPanelPosition(rect.left, rect.top);
    setPanelFixedPosition(next.left, next.top);
    state.panelPosition = next;
    saveState();
  }

  function setPanelFixedPosition(left, top) {
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }

  function setDefaultPanelPosition() {
    if (!panel) return;
    panel.style.right = '16px';
    panel.style.bottom = '16px';
    panel.style.left = 'auto';
    panel.style.top = 'auto';
  }

  function constrainPanelPosition(left, top) {
    const gap = CONFIG.panelViewportGapPx;
    const rect = panel.getBoundingClientRect();
    const maxLeft = Math.max(gap, window.innerWidth - rect.width - gap);
    const maxTop = Math.max(gap, window.innerHeight - rect.height - gap);

    return {
      left: Math.round(clamp(left, gap, maxLeft)),
      top: Math.round(clamp(top, gap, maxTop)),
    };
  }

  function isValidPanelPosition(position) {
    return Boolean(
      position
        && typeof position.left === 'number'
        && typeof position.top === 'number'
        && Number.isFinite(position.left)
        && Number.isFinite(position.top),
    );
  }

  function formatWaitMs(ms) {
    return `${Math.round(ms / 1000)} 秒`;
  }

  function randomInt(min, max) {
    const lower = Math.ceil(Math.min(min, max));
    const upper = Math.floor(Math.max(min, max));
    return Math.floor(Math.random() * (upper - lower + 1)) + lower;
  }

  function randomAround(base, ratio, min, max) {
    const safeBase = Number.isFinite(base) ? base : min;
    const delta = Math.max(0, safeBase * ratio);
    return Math.round(clamp(safeBase - delta + Math.random() * delta * 2, min, max));
  }

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  function saveState() {
    saveJson(KEY_STATE, state);
  }

  function loadJson(key, fallback) {
    try {
      const raw = storage.getItem(key);
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  function saveJson(key, value) {
    storage.setItem(key, JSON.stringify(value));
  }

  function createStorage() {
    const candidates = [window.localStorage, window.sessionStorage];
    for (const candidate of candidates) {
      try {
        const probe = '__nodeloc_auto_reader_probe__';
        candidate.setItem(probe, '1');
        candidate.removeItem(probe);
        return candidate;
      } catch {
        continue;
      }
    }

    const memory = new Map();
    return {
      getItem(key) {
        return memory.has(key) ? memory.get(key) : null;
      },
      setItem(key, value) {
        memory.set(key, String(value));
      },
      removeItem(key) {
        memory.delete(key);
      },
    };
  }

  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function waitFor(predicate, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await wait(250);
    }
    return false;
  }
})();