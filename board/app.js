(() => {
  const SAFE_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
  const rawSearch =
    (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
    location.search ||
    '';
  const params = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch : rawSearch ? `?${rawSearch}` : '');
  const TOKEN_STORE_KEY = 'agent_collab_board_token';
  let boardToken = params.get('t') || '';
  try {
    if (boardToken) {
      // sessionStorage is strictly isolated by scheme + host + PORT (no cross-port leak) and survives F5 refresh
      sessionStorage.setItem(TOKEN_STORE_KEY, boardToken);
    } else {
      boardToken = sessionStorage.getItem(TOKEN_STORE_KEY) || '';
    }
  } catch {}

  // Scrub token from address bar right after persisting to port-isolated sessionStorage
  if (params.get('t') && typeof history?.replaceState === 'function' && location.search.includes('t=')) {
    try {
      const cleanParams = new URLSearchParams(location.search);
      cleanParams.delete('t');
      const qs = cleanParams.toString();
      history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}${location.hash || ''}`);
    } catch {}
  }

  const state = {
    etag: '',
    roomId: params.get('roomId') || '',
    filterSeat: 'all',
    tab: 'feed',
    preset: 'promo',
    exportTheme: 'dark',
    expanded: new Set(),
    decisionsExpanded: false,
    data: null,
    lastLen: 0,
    lastRoomId: '',
  };

  const currentConv = () => window.sidecar?.conversationId || params.get('conversationId') || '';
  const $ = (id) => document.getElementById(id);

  function cleanColor(hex, fallback = '#60a5fa') {
    const s = String(hex || '').trim();
    return SAFE_COLOR_RE.test(s) ? s : fallback;
  }

  function apiFetch(urlPath, init = {}) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const headers = { ...(init.headers || {}) };
    if (boardToken) headers['X-Board-Token'] = boardToken;
    return f(urlPath, { ...init, headers });
  }

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtDur(ms) {
    const sec = Math.max(0, Math.round(Number(ms || 0) / 1000));
    return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m${sec % 60}s`;
  }

  function fmtTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  }

  function renderInline(line) {
    return esc(line)
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  }

  function renderMarkdown(raw) {
    const text = String(raw || '').replace(/\r\n/g, '\n').trim();
    if (!text) return '';
    const blocks = [];
    const lines = text.split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (/^```/.test(line.trim())) {
        const code = [];
        i += 1;
        while (i < lines.length && !/^```/.test(lines[i].trim())) {
          code.push(lines[i]);
          i += 1;
        }
        i += 1;
        blocks.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
        continue;
      }
      if (!line.trim()) {
        i += 1;
        continue;
      }
      if (/^#{1,4}\s+/.test(line)) {
        blocks.push(`<h3>${renderInline(line.replace(/^#{1,4}\s+/, ''))}</h3>`);
        i += 1;
        continue;
      }
      if (/^\s*[-*]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
          items.push(`<li>${renderInline(lines[i].replace(/^\s*[-*]\s+/, ''))}</li>`);
          i += 1;
        }
        blocks.push(`<ul>${items.join('')}</ul>`);
        continue;
      }
      if (/^\s*\d+\.\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(`<li>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
          i += 1;
        }
        blocks.push(`<ol>${items.join('')}</ol>`);
        continue;
      }
      const para = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^```/.test(lines[i].trim()) &&
        !/^#{1,4}\s+/.test(lines[i]) &&
        !/^\s*[-*]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i])
      ) {
        para.push(renderInline(lines[i]));
        i += 1;
      }
      blocks.push(`<p>${para.join('<br>')}</p>`);
    }
    return blocks.join('');
  }

  function syncTheme() {
    const qTheme = params.get('theme');
    if (qTheme === 'light' || qTheme === 'dark') {
      document.documentElement.dataset.theme = qTheme;
      return;
    }
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #0e1014)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    document.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
  }

  let toastTimer;
  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function renderSeats(data) {
    const seats = data.detail?.seats || [];
    const avatars = data.avatars || {};
    $('seats').innerHTML = seats
      .map((s) => {
        const isActive = state.filterSeat === s.id;
        const isDimmed = state.filterSeat !== 'all' && !isActive;
        const status = s.status === 'running' ? 'running' : 'idle';
        const sub = status === 'running' ? `· ${fmtDur(s.durationMs)}` : s.roleTitle ? `· ${s.roleTitle}` : '';
        const cls = `seat-pill${isActive ? ' active' : ''}${status === 'running' ? ' running' : ''}${isDimmed ? ' dimmed' : ''}`;
        return `<button type="button" class="${cls}" style="--seat-color:${cleanColor(s.color)}" data-seat="${esc(s.id)}" title="${esc(s.reason || s.name)}">
          <span class="seat-av-wrap">
            <img class="seat-av" src="${avatars[s.id] || avatars.user || ''}" alt="${esc(s.name)}">
            <span class="seat-dot ${status}"></span>
          </span>
          <span>${esc(s.name)}</span>
          ${sub ? `<span class="seat-sub">${esc(sub)}</span>` : ''}
        </button>`;
      })
      .join('');
  }

  function renderFeed(data, shouldScroll) {
    const detail = data.detail;
    const avatars = data.avatars || {};
    if (!detail) {
      $('notice-box').classList.add('hidden');
      $('decisions-box').classList.add('hidden');
      $('running-box').classList.add('hidden');
      $('count-feed').textContent = '0';
      $('timeline-box').innerHTML = '<div class="empty">暂无群聊协作记录。<br>运行 <code>agent-collab init</code> 配好班底并派发第一条任务后，这里会以对称群聊气泡实时呈现。</div>';
      return;
    }

    if (detail.singleModelNotice) {
      $('notice-box').classList.remove('hidden');
      $('notice-box').textContent = detail.singleModelNotice;
    } else {
      $('notice-box').classList.add('hidden');
    }

    const decs = detail.decisions || [];
    if (decs.length) {
      $('decisions-box').classList.remove('hidden');
      const showAll = state.decisionsExpanded || decs.length <= 1;
      const visible = showAll ? decs : decs.slice(-1);
      const toggleBtn = decs.length > 1
        ? `<button type="button" class="dec-toggle" id="btn-dec-toggle">${showAll ? '收起' : `展开全部 (${decs.length})`}</button>`
        : '';
      $('decisions-box').innerHTML = `<div class="dec-head"><span>已拍板 (${decs.length})</span>${toggleBtn}</div>${visible
        .map((d) => `<div class="dec-row">• ${esc(d.text)}</div>`)
        .join('')}`;
    } else {
      $('decisions-box').classList.add('hidden');
    }

    const seatMap = new Map((detail.seats || []).map((s) => [s.id, s]));
    const items = (detail.timeline || [])
      .filter((it) => it.kind !== 'host_dispatch')
      .filter((it) => state.filterSeat === 'all' || it.seatId === state.filterSeat);
    $('count-feed').textContent = String(items.length);

    if (!items.length) {
      $('timeline-box').innerHTML = '<div class="empty">当前筛选下暂无对话记录。</div>';
    } else {
      $('timeline-box').innerHTML = items
        .map((it) => {
          const isUser = it.seatId === 'user' || it.kind === 'user_message' || it.kind === 'decision';
          const seat = seatMap.get(it.seatId) || {};
          const color = isUser ? '#64748b' : cleanColor(it.seatColor || seat.color);
          const avSrc = isUser ? avatars.user || '' : avatars[it.seatId] || avatars.user || '';
          const name = it.seatName || seat.name || (isUser ? data.hostUserName || '我' : it.seatId || 'AI');
          const body = String(it.reply || it.text || it.error || '').trim();
          const long = body.length > 420;
          const open = state.expanded.has(it.id);

          const badges = [];
          if (it.seatRole || seat.roleTitle) badges.push(`<span class="tag-pill">${esc(it.seatRole || seat.roleTitle)}</span>`);
          if (it.kind === 'decision') badges.push('<span class="tag-pill warn">拍板</span>');
          if (it.blind) badges.push('<span class="tag-pill">双盲</span>');
          if (it.fallbackFrom) badges.push('<span class="tag-pill warn">已降级</span>');
          if (it.status === 'error' || it.status === 'timeout') badges.push('<span class="tag-pill err">异常</span>');

          const metaParts = [it.model, it.durationMs > 0 ? fmtDur(it.durationMs) : '', fmtTime(it.ts)].filter(Boolean);
          const filesHtml = it.changedFiles?.length
            ? `<div class="files-line">改动文件 (${it.changedFiles.length}): ${esc(it.changedFiles.slice(0, 4).join(', '))}${it.changedFiles.length > 4 ? '…' : ''}</div>`
            : '';

          return `<article class="msg-row${isUser ? ' is-user' : ''}" style="--seat-color:${color}">
            <img class="msg-av" src="${avSrc}" alt="${esc(name)}">
            <div class="msg-col">
              <div class="msg-head">
                <div class="msg-who-wrap">
                  <span class="msg-name">${esc(name)}</span>
                  ${badges.join('')}
                </div>
                ${metaParts.length ? `<span class="msg-meta">${esc(metaParts.join(' · '))}</span>` : ''}
              </div>
              <div class="bubble${isUser ? ' is-user' : ''}${it.status === 'error' ? ' is-err' : ''}">
                ${it.replyToPreview ? `<div class="reply-quote">${esc(it.replyToPreview)}</div>` : ''}
                ${it.title && it.kind === 'host_post' ? `<div class="bubble-title">${esc(it.title)}</div>` : ''}
                <div class="md${long && !open ? ' collapsed' : ''}">${renderMarkdown(body)}</div>
                ${long ? `<button type="button" class="more-btn" data-toggle="${esc(it.id)}">${open ? '收起' : '展开全文'}</button>` : ''}
                ${filesHtml}
              </div>
            </div>
          </article>`;
        })
        .join('');
    }

    const running = (detail.runningCards || []).filter((c) => state.filterSeat === 'all' || c.seatId === state.filterSeat);
    if (running.length) {
      $('running-box').classList.remove('hidden');
      $('running-box').innerHTML = running
        .map((c) => {
          const seat = seatMap.get(c.seatId) || {};
          const color = cleanColor(c.seatColor || seat.color);
          const name = c.seatName || seat.name || c.seatId;
          return `<article class="msg-row" style="--seat-color:${color}">
            <img class="msg-av" src="${avatars[c.seatId] || avatars.user || ''}" alt="${esc(name)}">
            <div class="msg-col">
              <div class="msg-head">
                <div class="msg-who-wrap">
                  <span class="msg-name">${esc(name)}</span>
                  <span class="tag-pill warn">运行中</span>
                </div>
                <span class="msg-meta">${esc([c.model, fmtDur(c.durationMs)].filter(Boolean).join(' · '))}</span>
              </div>
              <div class="bubble is-running"><div class="md">${renderMarkdown(c.lastProgress || '正在思考并处理任务…')}</div></div>
            </div>
          </article>`;
        })
        .join('');
    } else {
      $('running-box').classList.add('hidden');
    }

    if (shouldScroll) {
      const canvas = $('chat-canvas');
      requestAnimationFrame(() => {
        canvas.scrollTop = canvas.scrollHeight;
      });
    }
  }

  function renderSwarm(data) {
    const sw = data.swarm || { available: false, active: false };
    $('tabs-wrap').classList.toggle('hidden', !sw.available);
    $('badge-swarm').classList.toggle('hidden', !sw.active);
    if (!sw.available) return;
    $('swarm-box').innerHTML = (sw.messages || []).length
      ? sw.messages
          .slice(-60)
          .map((m) => `<article class="msg-row" style="--seat-color:#8ab4f0">
            <img class="msg-av" src="${data.avatars?.user || ''}" alt="${esc(m.agent || 'worker')}">
            <div class="msg-col">
              <div class="msg-head">
                <div class="msg-who-wrap"><span class="msg-name">${esc(m.agent || 'worker')}</span></div>
                ${m.time ? `<span class="msg-meta">${fmtTime(m.time)}</span>` : ''}
              </div>
              <div class="bubble"><div class="md">${renderMarkdown(m.text || '')}</div></div>
            </div>
          </article>`)
          .join('')
      : '<div class="empty">当前对话尚未开启 /swarm。</div>';
  }

  function renderAll(data) {
    const prevLen = state.lastLen;
    const prevRoom = state.lastRoomId;
    state.data = data;
    state.roomId = data.selectedRoomId || state.roomId;

    $('room-title').textContent = data.detail?.title || 'Agent Collab';
    const sel = $('room-select');
    const rooms = data.rooms || [];
    sel.innerHTML = rooms.length
      ? rooms.map((r) => `<option value="${esc(r.roomId)}"${r.roomId === state.roomId ? ' selected' : ''}>${esc(r.title)}</option>`).join('')
      : '<option value="">暂无房间</option>';

    renderSeats(data);
    const tlLen = data.detail?.timeline?.length || 0;
    renderFeed(data, tlLen > prevLen || state.roomId !== prevRoom);
    renderSwarm(data);
    state.lastLen = tlLen;
    state.lastRoomId = state.roomId;
  }

  async function poll(force = false) {
    try {
      const qs = new URLSearchParams();
      if (state.roomId) qs.set('roomId', state.roomId);
      const conv = currentConv();
      if (conv) qs.set('conversationId', conv);
      if (!force && state.etag) qs.set('etag', state.etag);
      const res = await apiFetch(`/api/board?${qs.toString()}`);
      if (!res.ok) return;
      const json = await res.json();
      if (json.unchanged) return;
      state.etag = json.etag || '';
      renderAll(json);
    } catch {}
  }

  $('room-select').addEventListener('change', (e) => {
    state.roomId = e.target.value;
    state.filterSeat = 'all';
    state.etag = '';
    poll(true);
  });

  $('seats').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-seat]');
    if (!btn || !state.data) return;
    const id = btn.dataset.seat;
    state.filterSeat = state.filterSeat === id ? 'all' : id;
    renderSeats(state.data);
    renderFeed(state.data, false);
  });

  $('chat-canvas').addEventListener('click', (e) => {
    const toggleDec = e.target.closest('#btn-dec-toggle');
    if (toggleDec && state.data) {
      state.decisionsExpanded = !state.decisionsExpanded;
      renderFeed(state.data, false);
      return;
    }
    const more = e.target.closest('[data-toggle]');
    if (more && state.data) {
      const id = more.dataset.toggle;
      if (state.expanded.has(id)) state.expanded.delete(id);
      else state.expanded.add(id);
      renderFeed(state.data, false);
    }
  });

  $('tabs-wrap').addEventListener('click', (e) => {
    const tab = e.target.closest('[data-tab]');
    if (!tab) return;
    state.tab = tab.dataset.tab;
    for (const el of $('tabs-wrap').querySelectorAll('.tab')) {
      el.classList.toggle('active', el.dataset.tab === state.tab);
    }
    const isFeed = state.tab === 'feed';
    $('timeline-box').classList.toggle('hidden', !isFeed);
    $('running-box').classList.toggle('hidden', !isFeed || !(state.data?.detail?.runningCards?.length));
    $('swarm-box').classList.toggle('hidden', isFeed);
  });

  $('btn-export').addEventListener('click', () => $('export-pop').classList.toggle('hidden'));
  $('seg-preset').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-val]');
    if (!b) return;
    state.preset = b.dataset.val;
    for (const el of $('seg-preset').querySelectorAll('button')) el.classList.toggle('active', el === b);
  });
  $('seg-theme').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-val]');
    if (!b) return;
    state.exportTheme = b.dataset.val;
    for (const el of $('seg-theme').querySelectorAll('button')) el.classList.toggle('active', el === b);
  });
  $('btn-do-export').addEventListener('click', async () => {
    $('export-pop').classList.add('hidden');
    showToast('正在生成 2× 高清长图…');
    try {
      const res = await apiFetch('/api/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomId: state.roomId || '',
          conversationId: currentConv(),
          preset: state.preset,
          theme: state.exportTheme,
          filterSeat: state.filterSeat,
        }),
      });
      const json = await res.json();
      showToast(json.ok ? `已导出长图：${json.filePath}` : `导出失败：${json.error || '未知错误'}`);
    } catch (err) {
      showToast(`导出失败：${err?.message || err}`);
    }
  });

  syncTheme();
  poll(true);
  setInterval(() => poll(false), 2500);
})();
