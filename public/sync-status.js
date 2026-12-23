// Selection-scoped synchronization feedback. This never controls task execution,
// composer availability, focus, scrolling, or network retries by itself.
const STATES = new Set(['idle', 'syncing', 'synced', 'error', 'timeout', 'offline']);
const TEXT = {
  idle: '', syncing: '正在同步最新对话…', synced: '已同步',
  error: '同步失败，本地内容仍可阅读', timeout: '同步较慢，本地内容仍可阅读',
  offline: '当前离线，正在显示本地内容',
};
const FAILURES = new Set(['error', 'timeout', 'offline']);

// The task glyph is the two-frame pixel cat from the second Make design.
// Keep its phase across sidebar rebuilds without scheduling per-row timers.
export function runningCat(document) {
  const cat = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  cat.setAttribute('class', 'running-cat task-cat');
  cat.setAttribute('viewBox', '-0.5 -0.5 17 10');
  cat.setAttribute('role', 'img');
  cat.setAttribute('aria-label', '运行中');
  cat.setAttribute('focusable', 'false');
  cat.setAttribute('shape-rendering', 'crispEdges');
  cat.style.setProperty('--cat-delay', `-${Math.floor(performance.now() % 400)}ms`);
  cat.innerHTML = `<g class="cat-body" fill="#1d1a17">
    <path d="M11 0h1v1h3V0h1v4h-5zM1 4h14v2H2V5H1zM2 6h12v1H2z"/>
    <path fill="#e2b04a" d="M12 2h1v1h-1zM14 2h1v1h-1z"/>
    <path class="cat-step" d="M0 1h1v2H0zM1 3h1v1H1zM2 7h1v1H2zM4 7h1v1H4zM11 7h1v1h-1zM13 7h1v1h-1zM1 8h1v1H1zM5 8h1v1H5zM10 8h1v1h-1zM14 8h1v1h-1z"/>
    <path class="cat-step cat-step-b" d="M1 0h1v1H1zM0 1h1v2H0zM1 3h1v1H1zM3 7h2v2H3zM12 7h2v2h-2z"/>
  </g>`;
  return cat;
}

function syncCat(document) {
  const picture = document.createElement('picture');
  picture.className = 'running-cat'; picture.setAttribute('aria-hidden', 'true');
  const still = document.createElement('source');
  still.media = '(prefers-reduced-motion: reduce)';
  still.srcset = '/black-cat-running-still.gif'; still.type = 'image/gif';
  const image = document.createElement('img');
  image.src = '/black-cat-running-64.gif'; image.alt = '';
  image.width = 64; image.height = 64; image.draggable = false;
  picture.append(still, image);
  return picture;
}

export function createSyncStatus(container, { onRetry = () => {}, timeoutMs = 8000, onTimeout = () => {} } = {}) {
  const document = container.ownerDocument;
  const root = document.createElement('div'); root.className = 'conversation-sync-status'; root.hidden = true;
  const cat = syncCat(document);
  const text = document.createElement('span'); text.className = 'sync-status-text';
  text.setAttribute('role', 'status'); text.setAttribute('aria-live', 'polite'); text.setAttribute('aria-atomic', 'true');
  const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'sync-retry-button';
  retry.textContent = '重试同步'; retry.hidden = true;
  root.append(cat, text, retry); container.append(root);
  let conversationId = null, generation = 0, state = 'idle', timer = null, disposed = false;
  const clear = () => { if (timer !== null) clearTimeout(timer); timer = null; };
  function paint(next, message) {
    state = next; root.dataset.state = next; root.dataset.running = String(next === 'syncing');
    root.hidden = !conversationId || next === 'idle'; cat.style.display = next === 'syncing' ? '' : 'none';
    text.textContent = typeof message === 'string' && message ? message.slice(0, 512) : TEXT[next];
    retry.hidden = !FAILURES.has(next);
    root.setAttribute('aria-busy', String(next === 'syncing'));
  }
  function startDeadline() {
    const expectedConversation = conversationId, expectedGeneration = generation;
    const timeout = Math.max(1, Number(timeoutMs) || 8000);
    timer = setTimeout(() => {
      timer = null;
      if (disposed || conversationId !== expectedConversation || generation !== expectedGeneration || state !== 'syncing') return;
      paint('timeout'); onTimeout(expectedConversation);
    }, timeout);
  }
  retry.addEventListener('click', () => {
    if (disposed || !conversationId || !FAILURES.has(state)) return;
    // A retry is an explicit callback. Animation resumes only when a new sync
    // has actually been started and reported by the controller.
    onRetry(conversationId);
  });
  paint('idle');
  return {
    element: root,
    select(id, { viewGeneration } = {}) {
      if (disposed) return null;
      clear(); conversationId = id || null; generation = viewGeneration ?? generation + 1; paint('idle');
      return { conversationId, viewGeneration: generation };
    },
    update(update) {
      if (disposed || !conversationId || update?.conversationId !== conversationId ||
          (update.viewGeneration !== undefined && update.viewGeneration !== generation) || !STATES.has(update.state)) return false;
      const wasSyncing = state === 'syncing';
      if (update.state !== 'syncing') clear();
      paint(update.state, update.message);
      if (update.state === 'syncing' && !wasSyncing) startDeadline();
      return true;
    },
    get state() { return state; },
    dispose() { clear(); disposed = true; root.remove(); },
  };
}
