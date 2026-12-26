/* Azzurro Hotel Ops Console — Zero-build client (SSE + Manual Override API) */
/* Strict XSS hygiene: NO innerHTML anywhere; DOM nodes built with createElement/textContent. */
(function () {
  'use strict';

  const FLOORS_DESC = [4, 3, 2, 1];
  const ROOM_UNITS = [1, 2, 3, 4, 5];
  const HOTEL_DAY_START_MIN = 6 * 60;
  const HOTEL_DAY_END_MIN = 22 * 60;
  const ARRIVAL_WAIT_LIMIT_MIN = 30;
  const CLEAN_DURATION_MIN = 30;
  const CLEAN_SLA_MIN = 240;
  const REPAIR_SLA_MIN = 120;

  const MESSAGE_TOPICS = [
    'room_problem',
    'noise',
    'late_arrival',
    'early_checkin',
    'refund',
    'lost_property',
    'safety',
    'question',
  ];

  const ACTIVE_NOTICE_STATUSES = new Set([
    'pending_plan',
    'awaiting_approval',
    'executing',
    'failed',
  ]);

  /** @type {any} */
  let latestSnapshot = null;
  /** @type {string | null} */
  let renderedRunId = null;
  /** @type {number} */
  let renderedStateRevision = -Infinity;
  /** @type {number} */
  let renderedUpdatedAtMs = -Infinity;
  /** @type {number} */
  let renderedLastEventId = -Infinity;
  /** @type {number} */
  let streamGeneration = 0;
  /** @type {number | null} */
  let selectedRoom = null;
  let bookingFilter = 'active';
  let msgFilter = 'all';
  let logCategoryFilter = 'all';
  /** @type {EventSource | null} */
  let eventSource = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let actionInFlight = false;
  /** @type {Map<number, { btn: HTMLButtonElement, typeBadge: HTMLElement, statusPill: HTMLElement, occupant: HTMLElement, note1: HTMLElement, note2: HTMLElement }>} */
  const roomTiles = new Map();
  /** @type {Map<number, HTMLElement>} */
  const floorLabels = new Map();
  /** @type {Map<string, HTMLInputElement>} */
  const topicCheckboxes = new Map();

  // Element cache
  const $ = (id) => document.getElementById(id);

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'className') {
          node.className = String(v);
        } else if (k === 'textContent') {
          node.textContent = String(v);
        } else if (k.startsWith('on') && typeof v === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else {
          node.setAttribute(k, v === true ? '' : String(v));
        }
      }
    }
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      if (typeof child === 'string' || typeof child === 'number') {
        node.appendChild(document.createTextNode(String(child)));
      } else {
        node.appendChild(child);
      }
    }
    return node;
  }

  function roomTypeShort(room) {
    const unit = room % 10;
    if (unit === 1 || unit === 2) return 'S';
    if (unit === 3 || unit === 4) return 'D';
    return 'F';
  }

  function roomTypeCode(type) {
    if (type === 'double') return 'D';
    if (type === 'family') return 'F';
    return 'S';
  }

  function formatDuration(min) {
    if (typeof min !== 'number' || !Number.isFinite(min)) return '—';
    const abs = Math.abs(Math.round(min));
    const sign = min < 0 ? '-' : '';
    if (abs < 60) return `${sign}${abs}m`;
    const h = Math.floor(abs / 60);
    const m = abs % 60;
    return m === 0 ? `${sign}${h}h` : `${sign}${h}h${String(m).padStart(2, '0')}m`;
  }

  function formatTokens(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '0t';
    if (n >= 1000) return `${(n / 1000).toFixed(1)}kt`;
    return `${Math.round(n)}t`;
  }

  function classifyRoomStatus(room, blockedFloorsSet, heldRoomsSet) {
    const isBlocked = Boolean(
      room.blockedByNotice ||
        blockedFloorsSet.has(room.floor) ||
        heldRoomsSet.has(room.room),
    );
    if (isBlocked) {
      return {
        key: 'blocked',
        label: 'BLOCKED',
        tileClass: 'room-blocked',
        pillClass: 'pill-blocked',
      };
    }
    if (room.repairActive) {
      return {
        key: 'repair',
        label: 'REPAIR',
        tileClass: 'room-repair-active',
        pillClass: 'pill-repair-active',
      };
    }
    if (room.cleanerInside) {
      return {
        key: 'cleaning',
        label: 'CLEANING',
        tileClass: 'room-cleaning',
        pillClass: 'pill-cleaning',
      };
    }
    if (room.repairPending) {
      return {
        key: 'repair',
        label: room.repairUrgent ? 'RPR URG' : 'RPR PEND',
        tileClass: 'room-repair-pending',
        pillClass: 'pill-repair-pending',
      };
    }
    if (room.occupiedBy) {
      return {
        key: 'occupied',
        label: 'OCCUPIED',
        tileClass: 'room-occupied',
        pillClass: 'pill-occupied',
      };
    }
    if (!room.clean) {
      return {
        key: 'dirty',
        label: 'DIRTY',
        tileClass: 'room-dirty',
        pillClass: 'pill-dirty',
      };
    }
    return {
      key: 'clean',
      label: 'CLEAN',
      tileClass: 'room-clean',
      pillClass: 'pill-clean',
    };
  }

  // --------------------------------------------------------------------------
  // Toast & Feedback
  // --------------------------------------------------------------------------

  function showToast(message, ok) {
    const container = $('toast-container');
    if (!container) return;
    const toast = el(
      'div',
      { className: `toast ${ok ? 'toast-ok' : 'toast-err'}`, role: ok ? 'status' : 'alert' },
      el('span', { textContent: message }),
      el('button', {
        type: 'button',
        className: 'btn btn-sm btn-ghost',
        'aria-label': 'Dismiss notification',
        textContent: '×',
        onClick: () => toast.remove(),
      }),
    );
    container.appendChild(toast);
    while (container.children.length > 4) {
      container.firstElementChild?.remove();
    }
    setTimeout(() => {
      toast.remove();
    }, ok ? 4200 : 7000);
  }

  function setOverrideFeedback(message, ok) {
    const box = $('override-feedback');
    if (!box) return;
    box.hidden = false;
    box.className = `override-feedback ${ok ? 'ok' : 'err'}`;
    box.textContent = message;
  }

  // --------------------------------------------------------------------------
  // Manual Override API
  // --------------------------------------------------------------------------

  function getOpsToken() {
    const meta = document.querySelector('meta[name="ops-token"]');
    return meta ? meta.getAttribute('content') || '' : '';
  }

  async function sendManualAction(payload, opts) {
    if (actionInFlight) return null;
    actionInFlight = true;
    const showInline = !opts || opts.inline !== false;

    try {
      const headers = { 'Content-Type': 'application/json' };
      const opsToken = getOpsToken();
      if (opsToken) {
        headers['X-Ops-Token'] = opsToken;
      }

      const response = await fetch('/api/override', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });

      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }

      if (response.ok && data && data.ok) {
        const msg = data.message || `${payload.action} confirmed`;
        showToast(msg, true);
        if (showInline) setOverrideFeedback(msg, true);
        // Refresh state immediately to reflect confirmed server truth (SSE will also update).
        void fetchStateOnce();
        return data;
      }

      let errMsg = `${payload.action} failed (HTTP ${response.status})`;
      if (data && typeof data.message === 'string' && data.message) {
        errMsg = data.message;
      } else if (data && typeof data.error === 'string' && data.error) {
        errMsg = data.error;
        if (Array.isArray(data.issues) && data.issues.length > 0) {
          const first = data.issues[0];
          if (first && first.message) {
            errMsg += `: ${first.path ? `${first.path} — ` : ''}${first.message}`;
          }
        }
      }
      showToast(errMsg, false);
      if (showInline) setOverrideFeedback(errMsg, false);
      return data;
    } catch (err) {
      const msg = `Network error: ${err instanceof Error ? err.message : 'request failed'}`;
      showToast(msg, false);
      if (showInline) setOverrideFeedback(msg, false);
      return null;
    } finally {
      actionInFlight = false;
    }
  }

  // --------------------------------------------------------------------------
  // Static Skeleton Initialization (ZERO CLS)
  // --------------------------------------------------------------------------

  function initRoomMatrixSkeleton() {
    const matrix = $('room-matrix');
    const roomSelect = $('ov-room-number');
    matrix.replaceChildren();

    for (const floor of FLOORS_DESC) {
      const row = el('div', { className: 'floor-row', role: 'row' });

      const labelChildren = [el('span', { className: 'floor-num mono', textContent: `Floor ${floor}` })];
      if (floor === 1) {
        labelChildren.push(el('span', { className: 'badge badge-stepfree', textContent: 'STEP-FREE' }));
      }
      const blockedBadge = el('span', { className: 'badge badge-crit', textContent: 'BLOCKED', hidden: true });
      labelChildren.push(blockedBadge);

      const labelCell = el('div', { className: 'floor-label', role: 'rowheader' }, ...labelChildren);
      labelCell.dataset.blockedBadge = '';
      floorLabels.set(floor, labelCell);
      row.appendChild(labelCell);

      for (const unit of ROOM_UNITS) {
        const roomNum = floor * 100 + unit;
        const typeBadge = el('span', { className: 'room-type-badge mono', textContent: roomTypeShort(roomNum) });
        const statusPill = el('span', { className: 'room-status-pill pill-clean', textContent: '—' });
        const occupant = el('div', { className: 'room-occupant vacant', textContent: '—' });
        const note1 = el('div', { className: 'room-note mono', textContent: '' });
        const note2 = el('div', { className: 'room-note mono', textContent: '' });

        const btn = el(
          'button',
          {
            type: 'button',
            className: 'room-tile',
            role: 'gridcell',
            'aria-pressed': 'false',
            'aria-label': `Room ${roomNum}`,
            onClick: () => selectRoomAndFocusDrawer(roomNum),
          },
          el(
            'div',
            { className: 'room-head' },
            el(
              'div',
              { className: 'room-num-group' },
              el('span', { className: 'room-num mono tabular', textContent: String(roomNum) }),
              typeBadge,
            ),
            statusPill,
          ),
          occupant,
          el('div', { className: 'room-meta' }, note1, note2),
        );

        roomTiles.set(roomNum, { btn, typeBadge, statusPill, occupant, note1, note2 });
        row.appendChild(btn);

        roomSelect.appendChild(el('option', { value: String(roomNum), textContent: `${roomNum} (F${floor} · ${roomTypeShort(roomNum)})` }));
      }

      matrix.appendChild(row);
    }
  }

  function initTopicsGrid() {
    const grid = $('ov-topics-grid');
    grid.replaceChildren();
    for (const topic of MESSAGE_TOPICS) {
      const cb = el('input', { type: 'checkbox', value: topic });
      if (topic === 'question') cb.checked = true;
      topicCheckboxes.set(topic, cb);
      grid.appendChild(el('label', { className: 'topic-check' }, cb, el('span', { textContent: topic })));
    }
  }

  function switchOverrideTab(tabName) {
    const tabs = document.querySelectorAll('[data-override-tab]');
    for (const btn of tabs) {
      const isMatch = btn.getAttribute('data-override-tab') === tabName;
      btn.classList.toggle('active', isMatch);
      btn.setAttribute('aria-selected', String(isMatch));
    }
    const panes = ['room', 'floor', 'reply'];
    for (const p of panes) {
      const pane = $(`pane-${p}`);
      if (pane) pane.hidden = p !== tabName;
    }
  }

  function selectRoomAndFocusDrawer(roomNum) {
    selectedRoom = roomNum;
    const roomSelect = $('ov-room-number');
    if (roomSelect) roomSelect.value = String(roomNum);
    const floorSelect = $('ov-floor-number');
    if (floorSelect) floorSelect.value = String(Math.floor(roomNum / 100));

    switchOverrideTab('room');
    updateRoomSelectionVisuals();
    renderSelectedRoomDetail();

    const drawer = $('override-drawer');
    if (drawer && typeof drawer.scrollIntoView === 'function') {
      drawer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    if (roomSelect) {
      roomSelect.focus({ preventScroll: true });
    }
  }

  function updateRoomSelectionVisuals() {
    for (const [roomNum, refs] of roomTiles.entries()) {
      const isSelected = roomNum === selectedRoom;
      refs.btn.classList.toggle('selected', isSelected);
      refs.btn.setAttribute('aria-pressed', String(isSelected));
    }
    const pill = $('selected-room-pill');
    if (pill) {
      pill.textContent = selectedRoom ? `Room ${selectedRoom}` : 'No room';
    }
  }

  // --------------------------------------------------------------------------
  // Render Functions
  // --------------------------------------------------------------------------

  function getSnapshotMeta(snap) {
    const runId = typeof snap.runId === 'string' ? snap.runId : '';
    const stateRevision =
      typeof snap.stateRevision === 'number' && Number.isFinite(snap.stateRevision)
        ? snap.stateRevision
        : null;
    const lastEventId =
      typeof snap.lastEventId === 'number' && Number.isFinite(snap.lastEventId)
        ? snap.lastEventId
        : null;
    const parsedTime = typeof snap.updatedAt === 'string' ? Date.parse(snap.updatedAt) : NaN;
    const updatedAtMs = Number.isFinite(parsedTime) ? parsedTime : null;
    return { runId, stateRevision, lastEventId, updatedAtMs };
  }

  function isStaleSnapshot(snap, requestStreamGen) {
    if (!snap || typeof snap !== 'object') return true;
    const fromHttpFetch = typeof requestStreamGen === 'number';
    if (fromHttpFetch && requestStreamGen !== streamGeneration) {
      // Discard any /api/state response initiated before the current SSE stream generation
      // (including deferred prior-run responses with a different runId).
      return true;
    }
    if (renderedRunId === null) return false;
    const { runId, stateRevision, lastEventId, updatedAtMs } = getSnapshotMeta(snap);
    // Different runId replaces and resets cleanly when it belongs to the current SSE generation.
    if (runId !== renderedRunId) return false;

    if (stateRevision !== null && renderedStateRevision !== -Infinity) {
      return fromHttpFetch
        ? stateRevision <= renderedStateRevision
        : stateRevision < renderedStateRevision;
    }

    if (lastEventId !== null && renderedLastEventId !== -Infinity) {
      if (lastEventId < renderedLastEventId) return true;
      if (lastEventId > renderedLastEventId) return false;
    }
    if (updatedAtMs !== null && renderedUpdatedAtMs !== -Infinity) {
      if (updatedAtMs < renderedUpdatedAtMs) return true;
    }
    return false;
  }

  function renderSnapshot(snap) {
    const { runId, stateRevision, lastEventId, updatedAtMs } = getSnapshotMeta(snap);
    if (runId !== renderedRunId) {
      renderedRunId = runId;
      renderedStateRevision = stateRevision !== null ? stateRevision : -Infinity;
      renderedLastEventId = lastEventId !== null ? lastEventId : -Infinity;
      renderedUpdatedAtMs = updatedAtMs !== null ? updatedAtMs : -Infinity;
    } else {
      if (stateRevision !== null && stateRevision > renderedStateRevision) {
        renderedStateRevision = stateRevision;
      }
      if (lastEventId !== null && lastEventId > renderedLastEventId) {
        renderedLastEventId = lastEventId;
        renderedUpdatedAtMs = updatedAtMs !== null ? updatedAtMs : -Infinity;
      } else {
        if (lastEventId !== null && renderedLastEventId === -Infinity) {
          renderedLastEventId = lastEventId;
        }
        if (updatedAtMs !== null && updatedAtMs > renderedUpdatedAtMs) {
          renderedUpdatedAtMs = updatedAtMs;
        }
      }
    }
    latestSnapshot = snap;
    renderTopBar(snap);
    renderNoticeBanner(snap);
    renderAlertsStrip(snap);
    renderRoomMatrix(snap);
    renderSelectedRoomDetail();
    renderBookings(snap);
    renderQueues(snap);
    renderMessages(snap);
    renderLogs(snap);
    updateDatalists(snap);
  }

  function renderTopBar(snap) {
    $('run-id-badge').textContent = snap.runId ? `RUN ${snap.runId.slice(0, 12)}` : 'RUN —';

    const stateBadge = $('run-state-badge');
    if (snap.finished) {
      stateBadge.textContent = 'FINISHED';
      stateBadge.className = 'state-chip state-chip-done';
    } else if (snap.running) {
      stateBadge.textContent = 'RUNNING';
      stateBadge.className = 'state-chip state-chip-live';
    } else {
      stateBadge.textContent = 'IDLE';
      stateBadge.className = 'state-chip state-chip-muted';
    }

    $('hotel-clock').textContent = snap.hotelTime || '--:--';
    const speed = snap.hotelMinPerRealSec;
    $('sim-speed').textContent =
      typeof speed === 'number' && Number.isFinite(speed) ? `${speed.toFixed(1)} min/s` : '— min/s';

    const pct = Math.max(
      0,
      Math.min(100, ((snap.hotelTimeMin - HOTEL_DAY_START_MIN) / (HOTEL_DAY_END_MIN - HOTEL_DAY_START_MIN)) * 100),
    );
    $('day-progress-fill').style.width = `${pct.toFixed(1)}%`;

    const modeBtn = $('auto-mode-toggle');
    modeBtn.disabled = false;
    modeBtn.setAttribute('aria-pressed', String(Boolean(snap.autoMode)));
    modeBtn.className = `mode-toggle ${snap.autoMode ? 'mode-auto' : 'mode-paused'}`;
    $('auto-mode-label').textContent = snap.autoMode ? 'Auto' : 'Paused';

    const rl = snap.rateLimiter || {};
    const avail = typeof rl.availableTokens === 'number' ? rl.availableTokens.toFixed(1) : '—';
    const max = typeof rl.maxPerSec === 'number' ? rl.maxPerSec.toFixed(1) : '—';
    $('rate-tokens').textContent = `${avail}/${max}`;
    $('rate-queued').textContent = `Q:${rl.queuedCount ?? 0}`;
    const b429 = $('rate-429');
    if (rl.last429At) {
      b429.textContent = '429!';
      b429.className = 'badge-429 badge-429-hit mono';
      b429.title = `Last 429 at ${rl.last429At}`;
    } else {
      b429.textContent = '429:0';
      b429.className = 'badge-429 badge-429-ok mono';
      b429.title = `Executed: ${rl.totalExecuted ?? 0}, Retries: ${rl.totalRetries ?? 0}`;
    }

    const llm = snap.llm || {};
    $('llm-model').textContent = llm.enabled ? llm.model || 'deepseek' : 'offline';
    const circuitEl = $('llm-circuit');
    const cState = llm.enabled ? llm.circuitState || 'closed' : 'open';
    circuitEl.textContent = llm.enabled ? cState.replace('_', '-') : 'off';
    circuitEl.className = `circuit-chip circuit-${cState}`;
    $('llm-tokens').textContent = formatTokens((llm.promptTokens || 0) + (llm.completionTokens || 0));
    $('llm-fallbacks').textContent = `FB:${llm.fallbackCount ?? 0}`;
    $('llm-pill').title = llm.enabled
      ? `Calls: ${llm.callsSucceeded}/${llm.callsTotal} ok (${llm.callsFailed} failed), avg ${Math.round(llm.avgLatencyMs || 0)}ms`
      : 'LLM disabled (deterministic fallback mode)';

    const alerts = Array.isArray(snap.alerts) ? snap.alerts : [];
    const hasCrit = alerts.some((a) => a.severity === 'critical');
    const hasWarn = alerts.some((a) => a.severity === 'warning');
    $('alerts-count').textContent = String(alerts.length);
    const alertsPill = $('alerts-counter-pill');
    alertsPill.className = `alerts-pill ${
      hasCrit ? 'alerts-pill-crit' : hasWarn ? 'alerts-pill-warn' : 'alerts-pill-ok'
    }`;
  }

  function renderNoticeBanner(snap) {
    const banner = $('notice-banner');
    const notices = Array.isArray(snap.notices) ? snap.notices : [];
    const activeNotices = notices.filter((n) => ACTIVE_NOTICE_STATUSES.has(n.status));

    if (activeNotices.length === 0) {
      banner.hidden = true;
      return;
    }

    // Show the most recent active notice.
    const notice = activeNotices[activeNotices.length - 1];
    banner.hidden = false;

    const isCritical =
      notice.status === 'failed' ||
      Boolean(notice.plan && (notice.plan.evacuateFloors?.length > 0 || notice.plan.evacuateRooms?.length > 0));
    banner.classList.toggle('notice-critical', isCritical);

    const statusBadge = $('notice-status-badge');
    statusBadge.textContent = String(notice.status).replace(/_/g, ' ').toUpperCase();
    statusBadge.className = `badge ${isCritical ? 'badge-crit' : 'badge-warn'}`;

    $('notice-received-at').textContent = `recv ${notice.receivedAt}`;
    $('notice-raw-text').textContent = notice.text;

    const deadlineChip = $('notice-deadline-chip');
    if (notice.plan && notice.plan.deadlineHotelTime) {
      const rem =
        typeof notice.plan.deadlineMin === 'number'
          ? notice.plan.deadlineMin - snap.hotelTimeMin
          : null;
      deadlineChip.hidden = false;
      deadlineChip.textContent =
        rem !== null
          ? `Deadline ${notice.plan.deadlineHotelTime} (${formatDuration(rem)})`
          : `Deadline ${notice.plan.deadlineHotelTime}`;
    } else {
      deadlineChip.hidden = true;
    }

    const execBtn = $('notice-execute-btn');
    const cancelBtn = $('notice-cancel-btn');
    execBtn.disabled = notice.status === 'pending_plan' || notice.status === 'executing';
    execBtn.onclick = () => {
      void sendManualAction({ action: 'approve_notice', noticeId: notice.noticeId }, { inline: false });
    };
    cancelBtn.disabled = notice.status === 'executed' || notice.status === 'cancelled';
    cancelBtn.onclick = () => {
      void sendManualAction({ action: 'cancel_notice', noticeId: notice.noticeId }, { inline: false });
    };

    const quickEvac = $('notice-quick-evac');
    quickEvac.replaceChildren();
    const mentionedFloors = new Set();
    if (notice.plan) {
      for (const f of notice.plan.evacuateFloors || []) mentionedFloors.add(f);
      for (const f of notice.plan.blockFloors || []) mentionedFloors.add(f);
    }
    const sortedFloors = Array.from(mentionedFloors).sort((a, b) => a - b);
    for (const floor of sortedFloors) {
      quickEvac.appendChild(
        el('button', {
          type: 'button',
          className: 'btn btn-danger btn-sm',
          textContent: `Evacuate F${floor}`,
          onClick: () => {
            void sendManualAction(
              { action: 'evacuate_floor', floor, reason: `Notice ${notice.noticeId}` },
              { inline: false },
            );
          },
        }),
      );
    }

    const planBody = $('notice-plan-body');
    planBody.replaceChildren();
    let reasoningText = '';
    if (!notice.plan) {
      planBody.appendChild(
        el(
          'div',
          { className: 'plan-chip plan-chip-wide' },
          el('span', { className: 'plan-chip-label', textContent: 'Plan' }),
          el('span', { className: 'plan-chip-val muted', textContent: 'Parsing notice and building operational plan…' }),
        ),
      );
    } else {
      const p = notice.plan;
      reasoningText = typeof p.reasoning === 'string' ? p.reasoning.trim() : '';
      planBody.appendChild(
        el(
          'div',
          { className: 'plan-chip plan-chip-wide' },
          el('span', {
            className: 'plan-chip-label',
            textContent: `${p.source} · ${Math.round((p.confidence || 0) * 100)}%`,
          }),
          el('span', { className: 'plan-chip-val', textContent: p.summary }),
        ),
      );

      if (p.blockFloors?.length || p.blockRooms?.length || p.holdRooms?.length) {
        const parts = [];
        if (p.blockFloors?.length) parts.push(p.blockFloors.map((f) => `F${f}`).join(', '));
        if (p.blockRooms?.length) parts.push(`R:${p.blockRooms.join(', ')}`);
        if (p.holdRooms?.length) parts.push(`Hold:${p.holdRooms.join(', ')}`);
        planBody.appendChild(
          el(
            'div',
            { className: 'plan-chip' },
            el('span', { className: 'plan-chip-label', textContent: 'Blocked' }),
            el('span', { className: 'plan-chip-val mono', textContent: parts.join(' · ') }),
          ),
        );
      }

      if (p.evacuateFloors?.length || p.evacuateRooms?.length) {
        const parts = [];
        if (p.evacuateFloors?.length) parts.push(p.evacuateFloors.map((f) => `F${f}`).join(', '));
        if (p.evacuateRooms?.length) parts.push(`R:${p.evacuateRooms.join(', ')}`);
        planBody.appendChild(
          el(
            'div',
            { className: 'plan-chip' },
            el('span', { className: 'plan-chip-label', textContent: 'Evac' }),
            el('span', { className: 'plan-chip-val mono', textContent: parts.join(' · ') }),
          ),
        );
      }

      if ((p.maxCleanersOverride !== null && p.maxCleanersOverride !== undefined) ||
          (p.maxRepairsOverride !== null && p.maxRepairsOverride !== undefined)) {
        const parts = [];
        if (p.maxCleanersOverride !== null && p.maxCleanersOverride !== undefined) {
          parts.push(`C=${p.maxCleanersOverride}`);
        }
        if (p.maxRepairsOverride !== null && p.maxRepairsOverride !== undefined) {
          parts.push(`R=${p.maxRepairsOverride}`);
        }
        planBody.appendChild(
          el(
            'div',
            { className: 'plan-chip' },
            el('span', { className: 'plan-chip-label', textContent: 'Staff' }),
            el('span', { className: 'plan-chip-val mono', textContent: parts.join(' · ') }),
          ),
        );
      }

      if (p.priorityCleanRooms?.length) {
        planBody.appendChild(
          el(
            'div',
            { className: 'plan-chip' },
            el('span', { className: 'plan-chip-label', textContent: 'Clean' }),
            el('span', { className: 'plan-chip-val mono', textContent: p.priorityCleanRooms.join(', ') }),
          ),
        );
      }

      if (p.priorityRepairRooms?.length) {
        planBody.appendChild(
          el(
            'div',
            { className: 'plan-chip' },
            el('span', { className: 'plan-chip-label', textContent: 'Repair' }),
            el('span', { className: 'plan-chip-val mono', textContent: p.priorityRepairRooms.join(', ') }),
          ),
        );
      }
    }

    const detailsEl = $('notice-details');
    const reasoningWrap = $('notice-reasoning-wrap');
    const reasoningEl = $('notice-reasoning');
    if (reasoningWrap && reasoningEl) {
      if (reasoningText) {
        reasoningWrap.hidden = false;
        reasoningEl.textContent = reasoningText;
      } else {
        reasoningWrap.hidden = true;
        reasoningEl.textContent = '';
      }
    }

    const logWrap = $('notice-exec-log-wrap');
    const logUl = $('notice-exec-log');
    const hasLog = Array.isArray(notice.executionLog) && notice.executionLog.length > 0;
    if (hasLog) {
      logWrap.hidden = false;
      logUl.replaceChildren(
        ...notice.executionLog.map((line) => el('li', { textContent: line })),
      );
    } else {
      logWrap.hidden = true;
      logUl.replaceChildren();
    }
    if (detailsEl) {
      detailsEl.hidden = !reasoningText && !hasLog;
    }
  }

  function renderAlertsStrip(snap) {
    const list = $('alerts-list');
    const summary = $('alerts-strip-summary');
    const alerts = Array.isArray(snap.alerts) ? snap.alerts : [];

    if (alerts.length === 0) {
      summary.textContent = 'All SLAs nominal';
      list.replaceChildren(el('div', { className: 'alerts-empty', textContent: 'No active SLA warnings or critical alerts.' }));
      return;
    }

    const critCount = alerts.filter((a) => a.severity === 'critical').length;
    const warnCount = alerts.filter((a) => a.severity === 'warning').length;
    summary.textContent = `${critCount} critical · ${warnCount} warning · ${alerts.length} total`;

    const order = { critical: 0, warning: 1, info: 2 };
    const sorted = alerts.slice().sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9));

    list.replaceChildren(
      ...sorted.map((alert) => {
        const remText =
          typeof alert.remainingMin === 'number' ? ` · ${formatDuration(alert.remainingMin)}` : '';
        const deadlineText = alert.deadlineHotelTime ? ` (due ${alert.deadlineHotelTime})` : '';
        return el(
          'div',
          { className: `alert-chip alert-${alert.severity}`, role: 'listitem' },
          el('span', { className: 'alert-kind mono', textContent: alert.kind }),
          el('span', { textContent: alert.message }),
          remText || deadlineText
            ? el('span', { className: 'mono tabular', textContent: `${deadlineText}${remText}`.trim() })
            : null,
        );
      }),
    );
  }

  function renderRoomMatrix(snap) {
    const blockedFloorsSet = new Set(snap.blockedFloors || []);
    const heldRoomsSet = new Set(snap.heldRooms || []);
    const counts = { clean: 0, occupied: 0, dirty: 0, cleaning: 0, repair: 0, blocked: 0 };

    for (const floor of FLOORS_DESC) {
      const labelCell = floorLabels.get(floor);
      if (labelCell) {
        const isBlocked = blockedFloorsSet.has(floor);
        labelCell.classList.toggle('floor-label-blocked', isBlocked);
        const badge = labelCell.querySelector('.badge-crit');
        if (badge) badge.hidden = !isBlocked;
      }
    }

    for (const room of snap.rooms || []) {
      const refs = roomTiles.get(room.room);
      if (!refs) continue;

      const status = classifyRoomStatus(room, blockedFloorsSet, heldRoomsSet);
      counts[status.key] = (counts[status.key] || 0) + 1;

      const isSelected = room.room === selectedRoom;
      refs.btn.className = `room-tile ${status.tileClass}${isSelected ? ' selected' : ''}`;
      refs.typeBadge.textContent = roomTypeCode(room.type);
      refs.statusPill.className = `room-status-pill ${status.pillClass}`;
      refs.statusPill.textContent = status.label;

      if (room.occupiedBy) {
        refs.occupant.className = 'room-occupant';
        refs.occupant.textContent = room.occupiedBy;
      } else if (room.assignedBookingId) {
        refs.occupant.className = 'room-occupant vacant';
        refs.occupant.textContent = `Held: ${room.assignedBookingId}`;
      } else {
        refs.occupant.className = 'room-occupant vacant';
        refs.occupant.textContent = 'Vacant';
      }

      const notes = [];
      if (status.key === 'blocked') {
        notes.push({
          text: room.blockReason || (blockedFloorsSet.has(room.floor) ? 'Floor blocked' : 'Held by notice'),
          cls: 'room-note-crit',
        });
      }
      if (room.repairActive || room.repairPending) {
        const age =
          typeof room.repairReportedAtMin === 'number'
            ? ` ${formatDuration(snap.hotelTimeMin - room.repairReportedAtMin)}`
            : '';
        notes.push({
          text: `${room.repairUrgent ? 'URG ' : ''}${room.repairReason || 'Repair needed'}${age}`,
          cls: room.repairUrgent ? 'room-note-crit' : 'room-note-warn',
        });
      }
      if (room.cleanerInside) {
        const elapsed =
          typeof room.cleaningStartedAtMin === 'number'
            ? Math.max(0, snap.hotelTimeMin - room.cleaningStartedAtMin)
            : null;
        notes.push({
          text: elapsed !== null ? `Cleaning ${Math.round(elapsed)}/${CLEAN_DURATION_MIN}m` : 'Cleaning in progress',
          cls: '',
        });
      } else if (!room.clean && !room.occupiedBy) {
        const dirtyAge =
          typeof room.dirtySinceMin === 'number'
            ? Math.max(0, snap.hotelTimeMin - room.dirtySinceMin)
            : null;
        notes.push({
          text: dirtyAge !== null ? `Dirty ${formatDuration(dirtyAge)}` : 'Needs cleaning',
          cls: dirtyAge !== null && dirtyAge >= CLEAN_SLA_MIN - 60 ? 'room-note-crit' : 'room-note-warn',
        });
      }

      refs.note1.textContent = notes[0] ? notes[0].text : '';
      refs.note1.className = `room-note mono${notes[0] && notes[0].cls ? ` ${notes[0].cls}` : ''}`;
      refs.note2.textContent = notes[1] ? notes[1].text : '';
      refs.note2.className = `room-note mono${notes[1] && notes[1].cls ? ` ${notes[1].cls}` : ''}`;

      const tooltipParts = [
        `Room ${room.room} (F${room.floor}, ${room.type}) — ${status.label}`,
        room.occupiedBy ? `Occupant: ${room.occupiedBy}` : room.assignedBookingId ? `Held: ${room.assignedBookingId}` : 'Vacant',
        ...notes.map((n) => n.text),
      ];
      refs.btn.title = tooltipParts.join(' · ');

      refs.btn.setAttribute(
        'aria-label',
        `Room ${room.room}, Floor ${room.floor}, ${room.type}, ${status.label}${room.occupiedBy ? `, occupied by ${room.occupiedBy}` : ''}`,
      );
    }

    $('cnt-clean').textContent = String(counts.clean);
    $('cnt-occupied').textContent = String(counts.occupied);
    $('cnt-dirty').textContent = String(counts.dirty);
    $('cnt-cleaning').textContent = String(counts.cleaning);
    $('cnt-repair').textContent = String(counts.repair);
    $('cnt-blocked').textContent = String(counts.blocked);
  }

  function renderSelectedRoomDetail() {
    const box = $('selected-room-detail');
    if (!box) return;
    if (!selectedRoom || !latestSnapshot) {
      box.hidden = true;
      return;
    }
    const room = (latestSnapshot.rooms || []).find((r) => r.room === selectedRoom);
    if (!room) {
      box.hidden = true;
      return;
    }
    const blockedFloorsSet = new Set(latestSnapshot.blockedFloors || []);
    const heldRoomsSet = new Set(latestSnapshot.heldRooms || []);
    const status = classifyRoomStatus(room, blockedFloorsSet, heldRoomsSet);

    const lines = [
      el(
        'div',
        { className: 'msg-head' },
        el('strong', { className: 'mono', textContent: `Room ${room.room} · ${room.type.toUpperCase()} · F${room.floor}` }),
        el('span', { className: `room-status-pill ${status.pillClass}`, textContent: status.label }),
      ),
      el('div', { textContent: `Occupant: ${room.occupiedBy || 'Vacant'}${room.assignedBookingId ? ` (Booking ${room.assignedBookingId})` : ''}` }),
    ];

    if (room.floor === 1) {
      lines.push(el('div', { className: 'muted', textContent: 'Accessibility: Step-free floor' }));
    }
    if (!room.clean && typeof room.dirtySinceMin === 'number') {
      lines.push(el('div', { textContent: `Dirty age: ${formatDuration(latestSnapshot.hotelTimeMin - room.dirtySinceMin)} (SLA ${CLEAN_SLA_MIN}m)` }));
    }
    if (room.repairReason) {
      lines.push(el('div', { textContent: `Repair: ${room.repairReason}${room.repairUrgent ? ' [URGENT]' : ''}` }));
    }
    if (room.blockReason) {
      lines.push(el('div', { textContent: `Block: ${room.blockReason}` }));
    }

    box.replaceChildren(...lines);
    box.hidden = false;
  }

  function buildConstraintChips(constraints) {
    if (!constraints) return [];
    const chips = [];
    if (constraints.requiresStepFree) chips.push({ text: 'step-free', warn: true });
    if (constraints.requiredFloor) chips.push({ text: `F${constraints.requiredFloor} req` });
    if (constraints.minFloor) chips.push({ text: `>=F${constraints.minFloor}` });
    if (constraints.maxFloor) chips.push({ text: `<=F${constraints.maxFloor}` });
    if (constraints.forbiddenFloors?.length) {
      chips.push({ text: `no ${constraints.forbiddenFloors.map((f) => `F${f}`).join(',')}`, warn: true });
    }
    if (constraints.preferredRoom) chips.push({ text: `pref ${constraints.preferredRoom}` });
    if (constraints.forbiddenRooms?.length) {
      chips.push({ text: `avoid ${constraints.forbiddenRooms.join(',')}`, warn: true });
    }
    if (constraints.requiredMinTier) chips.push({ text: `>=${constraints.requiredMinTier}` });
    if (constraints.quiet) chips.push({ text: 'quiet' });
    if (constraints.awayFromElevator) chips.push({ text: 'away-elev' });
    if (constraints.nearElevator) chips.push({ text: 'near-elev' });
    if (constraints.adjacentToGuest) chips.push({ text: `adj:${constraints.adjacentToGuest}` });
    if (constraints.sameFloorAsGuest) chips.push({ text: `sameF:${constraints.sameFloorAsGuest}` });
    if (constraints.earlyCheckin) chips.push({ text: 'early' });
    if (constraints.lateArrival) chips.push({ text: 'late' });
    return chips;
  }

  function renderBookings(snap) {
    const tbody = $('bookings-tbody');
    const all = Array.isArray(snap.bookings) ? snap.bookings : [];

    const filtered = all.filter((b) => {
      if (bookingFilter === 'active') {
        return b.status === 'arrived' || b.status === 'upcoming' || b.status === 'staying';
      }
      if (bookingFilter === 'closed') {
        return b.status === 'checked_out' || b.status === 'cancelled' || b.status === 'left_unserved';
      }
      return true;
    });

    const rank = { arrived: 0, upcoming: 1, staying: 2, unknown: 3, left_unserved: 4, checked_out: 5, cancelled: 6 };
    filtered.sort((a, b) => {
      const ra = rank[a.status] ?? 9;
      const rb = rank[b.status] ?? 9;
      if (ra !== rb) return ra - rb;
      if (a.status === 'arrived') {
        const wa = a.arrivedAtMin ?? a.arrivalTimeMin ?? 0;
        const wb = b.arrivedAtMin ?? b.arrivalTimeMin ?? 0;
        return wa - wb;
      }
      return (a.arrivalTimeMin ?? 9999) - (b.arrivalTimeMin ?? 9999);
    });

    if (filtered.length === 0) {
      tbody.replaceChildren(
        el('tr', null, el('td', { colSpan: 5, className: 'table-empty', textContent: 'No bookings match this filter.' })),
      );
      return;
    }

    tbody.replaceChildren(
      ...filtered.map((b) => {
        const statusClass =
          b.status === 'arrived'
            ? 'badge-warn'
            : b.status === 'staying'
              ? 'badge-info'
              : b.status === 'left_unserved'
                ? 'badge-crit'
                : 'badge-neutral';

        let waitEl = el('div', { className: 'mono muted', textContent: b.arrivalTime || '—' });
        if (b.status === 'arrived') {
          const base = b.arrivedAtMin ?? b.arrivalTimeMin ?? snap.hotelTimeMin;
          const rem = base + ARRIVAL_WAIT_LIMIT_MIN - snap.hotelTimeMin;
          waitEl = el(
            'div',
            null,
            el('div', { className: 'mono muted', textContent: b.arrivalTime || 'arrived' }),
            el('span', {
              className: `badge mono tabular ${rem <= 10 ? 'badge-crit' : 'badge-warn'}`,
              textContent: `${formatDuration(rem)} left`,
            }),
          );
        }

        const specBadges = [
          el('span', { className: 'badge badge-neutral mono', textContent: roomTypeCode(b.roomType) }),
        ];
        if (b.stepFree) specBadges.push(el('span', { className: 'badge badge-stepfree', textContent: 'STEP-FREE' }));
        if (b.children > 0) specBadges.push(el('span', { className: 'badge badge-neutral mono', textContent: `${b.children}ch` }));

        const chips = buildConstraintChips(b.constraints);

        return el(
          'tr',
          {
            className: `booking-row${b.status === 'arrived' ? ' booking-row-arrived' : ''}`,
            onClick: () => {
              $('ov-booking-id').value = b.bookingId;
              if (b.room) {
                selectRoomAndFocusDrawer(b.room);
              } else {
                switchOverrideTab('room');
                $('ov-booking-id').focus();
              }
            },
          },
          el(
            'td',
            null,
            el('div', { className: 'guest-name', textContent: b.guest }),
            el('div', { className: 'mono muted', textContent: b.bookingId }),
          ),
          el('td', null, el('span', { className: `badge ${statusClass}`, textContent: b.status.replace('_', ' ') })),
          el('td', null, waitEl),
          el(
            'td',
            null,
            el('div', { className: 'mono', textContent: b.room ? `Room ${b.room}` : 'Unassigned' }),
            el('div', { className: 'chip-row' }, ...specBadges),
          ),
          el(
            'td',
            null,
            b.comment ? el('div', { className: 'comment-text', textContent: b.comment }) : el('span', { className: 'muted', textContent: '—' }),
            chips.length > 0
              ? el(
                  'div',
                  { className: 'chip-row' },
                  ...chips.map((c) =>
                    el('span', { className: `chip${c.warn ? ' chip-warn' : ''}`, textContent: c.text }),
                  ),
                )
              : null,
          ),
        );
      }),
    );
  }

  function renderQueues(snap) {
    $('staff-capacity-label').textContent = `Cleaners: ${snap.effectiveMaxCleaners ?? 2} · Repair: ${snap.effectiveMaxRepairs ?? 1}`;

    const slotsContainer = $('staff-slots');
    const slotCards = [];
    const activeClean = snap.activeCleanRooms || [];
    const maxClean = snap.effectiveMaxCleaners ?? 2;
    const roomsByNum = new Map((snap.rooms || []).map((r) => [r.room, r]));

    for (let i = 0; i < 2; i++) {
      const disabled = i >= maxClean;
      const roomNum = activeClean[i] ?? null;
      if (disabled) {
        slotCards.push(
          el(
            'div',
            { className: 'slot-card slot-card-disabled' },
            el('span', { className: 'slot-role', textContent: `Cleaner ${i + 1}` }),
            el('span', { className: 'slot-room mono', textContent: 'OFF' }),
            el('span', { className: 'slot-meta', textContent: 'Overridden' }),
          ),
        );
      } else if (roomNum !== null) {
        const room = roomsByNum.get(roomNum);
        const elapsed =
          room && typeof room.cleaningStartedAtMin === 'number'
            ? Math.max(0, snap.hotelTimeMin - room.cleaningStartedAtMin)
            : 0;
        const pct = Math.min(100, (elapsed / CLEAN_DURATION_MIN) * 100);
        const fill = el('div', { className: 'slot-bar-fill' });
        fill.style.width = `${pct.toFixed(0)}%`;
        slotCards.push(
          el(
            'div',
            { className: 'slot-card slot-card-active-clean' },
            el('span', { className: 'slot-role', textContent: `Cleaner ${i + 1}` }),
            el('span', { className: 'slot-room mono tabular', textContent: `Room ${roomNum}` }),
            el('span', { className: 'slot-meta mono tabular', textContent: `${Math.round(elapsed)}/${CLEAN_DURATION_MIN}m` }),
            el('div', { className: 'slot-bar' }, fill),
          ),
        );
      } else {
        slotCards.push(
          el(
            'div',
            { className: 'slot-card' },
            el('span', { className: 'slot-role', textContent: `Cleaner ${i + 1}` }),
            el('span', { className: 'slot-room muted', textContent: 'Idle' }),
            el('span', { className: 'slot-meta muted', textContent: 'Ready' }),
          ),
        );
      }
    }

    const repairDisabled = (snap.effectiveMaxRepairs ?? 1) < 1;
    const repairRoomNum = snap.activeRepairRoom ?? null;
    if (repairDisabled) {
      slotCards.push(
        el(
          'div',
          { className: 'slot-card slot-card-disabled' },
          el('span', { className: 'slot-role', textContent: 'Repair 1' }),
          el('span', { className: 'slot-room mono', textContent: 'OFF' }),
          el('span', { className: 'slot-meta', textContent: 'Overridden' }),
        ),
      );
    } else if (repairRoomNum !== null) {
      const room = roomsByNum.get(repairRoomNum);
      slotCards.push(
        el(
          'div',
          { className: 'slot-card slot-card-active-repair' },
          el('span', { className: 'slot-role', textContent: 'Repair 1' }),
          el('span', { className: 'slot-room mono tabular', textContent: `Room ${repairRoomNum}` }),
          el('span', { className: 'slot-meta', textContent: (room && room.repairReason) || 'In progress' }),
        ),
      );
    } else {
      slotCards.push(
        el(
          'div',
          { className: 'slot-card' },
          el('span', { className: 'slot-role', textContent: 'Repair 1' }),
          el('span', { className: 'slot-room muted', textContent: 'Idle' }),
          el('span', { className: 'slot-meta muted', textContent: 'Ready' }),
        ),
      );
    }
    slotsContainer.replaceChildren(...slotCards);

    // Cleaning Queue
    const cleanQ = Array.isArray(snap.cleaningQueue) ? snap.cleaningQueue : [];
    $('clean-queue-count').textContent = String(cleanQ.length);
    const cleanList = $('clean-queue-list');
    if (cleanQ.length === 0) {
      cleanList.replaceChildren(el('li', { className: 'panel-empty', textContent: 'No queued cleans' }));
    } else {
      cleanList.replaceChildren(
        ...cleanQ.map((task) => {
          const rem = task.slaDeadlineMin - snap.hotelTimeMin;
          return el(
            'li',
            { className: 'queue-item' },
            el(
              'div',
              { className: 'queue-item-left' },
              el('strong', { className: 'mono tabular', textContent: `Room ${task.room}` }),
              el('span', { className: 'queue-reason', textContent: task.reason || 'Dirty room' }),
            ),
            el('span', {
              className: `badge mono tabular ${rem <= 30 ? 'badge-crit' : 'badge-neutral'}`,
              textContent: formatDuration(rem),
            }),
          );
        }),
      );
    }

    // Repair Queue
    const repairQ = Array.isArray(snap.repairQueue) ? snap.repairQueue : [];
    $('repair-queue-count').textContent = String(repairQ.length);
    const repairList = $('repair-queue-list');
    if (repairQ.length === 0) {
      repairList.replaceChildren(el('li', { className: 'panel-empty', textContent: 'No queued repairs' }));
    } else {
      repairList.replaceChildren(
        ...repairQ.map((task) => {
          const rem = task.slaDeadlineMin - snap.hotelTimeMin;
          return el(
            'li',
            { className: 'queue-item' },
            el(
              'div',
              { className: 'queue-item-left' },
              el(
                'div',
                { className: 'msg-meta' },
                el('strong', { className: 'mono tabular', textContent: `Room ${task.room}` }),
                task.urgent ? el('span', { className: 'badge badge-crit', textContent: 'URGENT' }) : null,
                task.occupied ? el('span', { className: 'badge badge-info', textContent: 'OCC' }) : null,
              ),
              el('span', { className: 'queue-reason', textContent: task.reason || `SLA ${REPAIR_SLA_MIN}m` }),
            ),
            el('span', {
              className: `badge mono tabular ${rem <= 30 ? 'badge-crit' : 'badge-warn'}`,
              textContent: formatDuration(rem),
            }),
          );
        }),
      );
    }
  }

  function renderMessages(snap) {
    const all = Array.isArray(snap.messages) ? snap.messages : [];
    const pendingCount = all.filter((m) => m.status === 'pending' || m.status === 'triaging').length;
    $('messages-summary').textContent = `${all.length} total · ${pendingCount} pending`;

    const filtered = all.filter((m) => {
      if (msgFilter === 'pending') return m.status !== 'replied';
      if (msgFilter === 'escalated') return Boolean(m.triage?.escalate || m.safetySuspected || m.triage?.safetyUrgent);
      return true;
    });

    filtered.sort((a, b) => {
      const aPend = a.status !== 'replied' ? 0 : 1;
      const bPend = b.status !== 'replied' ? 0 : 1;
      if (aPend !== bPend) return aPend - bPend;
      return b.receivedAtMin - a.receivedAtMin;
    });

    const list = $('messages-list');
    if (filtered.length === 0) {
      list.replaceChildren(el('div', { className: 'panel-empty', textContent: 'No messages match this filter.' }));
      return;
    }

    list.replaceChildren(
      ...filtered.map((msg) => {
        const isSafety = Boolean(msg.safetySuspected || msg.triage?.safetyUrgent);
        const isEscalate = Boolean(msg.triage?.escalate);
        const rem = msg.slaDeadlineMin - snap.hotelTimeMin;

        const badges = [
          el('span', {
            className: `badge ${msg.status === 'replied' ? 'badge-ok' : msg.status === 'failed' ? 'badge-crit' : 'badge-warn'}`,
            textContent: msg.status,
          }),
        ];
        if (isSafety) badges.push(el('span', { className: 'badge badge-crit', textContent: 'SAFETY' }));
        if (isEscalate) badges.push(el('span', { className: 'badge badge-warn', textContent: 'ESCALATE' }));

        if (msg.triage) {
          const isLlm = msg.triage.source === 'llm' || msg.triage.source === 'hybrid';
          badges.push(
            el('span', {
              className: `badge ${isLlm ? 'badge-llm' : 'badge-det'}`,
              textContent: msg.triage.source.toUpperCase(),
            }),
          );
        }

        const topics = msg.triage?.topics || [];

        return el(
          'article',
          { className: `msg-card${isSafety ? ' msg-card-safety' : isEscalate ? ' msg-card-escalate' : ''}` },
          el(
            'div',
            { className: 'msg-head' },
            el(
              'div',
              { className: 'msg-meta' },
              el('strong', { textContent: msg.guest || msg.messageId }),
              msg.room ? el('span', { className: 'mono muted', textContent: `R${msg.room}` }) : null,
              el('span', { className: 'mono muted', textContent: msg.receivedAt }),
            ),
            el('span', {
              className: `badge mono tabular ${msg.status === 'replied' ? 'badge-neutral' : rem <= 15 ? 'badge-crit' : 'badge-info'}`,
              textContent: msg.status === 'replied' ? `replied ${msg.repliedAt || ''}` : `${formatDuration(rem)} SLA`,
            }),
          ),
          el('p', { className: 'msg-text', textContent: msg.text }),
          msg.triage?.replyText
            ? el('div', { className: 'msg-reply', textContent: msg.triage.replyText })
            : null,
          msg.lastError
            ? el('div', { className: 'room-note-crit mono', textContent: `Error: ${msg.lastError}` })
            : null,
          el(
            'div',
            { className: 'msg-foot' },
            el(
              'div',
              { className: 'chip-row' },
              ...badges,
              ...topics.map((t) => el('span', { className: 'chip chip-topic', textContent: t })),
            ),
            el('button', {
              type: 'button',
              className: 'btn btn-sm btn-ghost',
              textContent: 'Override Reply',
              onClick: () => {
                $('ov-message-id').value = msg.messageId;
                $('ov-reply-text').value = msg.triage?.replyText || '';
                $('ov-reply-escalate').checked = Boolean(msg.triage?.escalate);
                const topicSet = new Set(msg.triage?.topics || ['question']);
                for (const [topic, cb] of topicCheckboxes.entries()) {
                  cb.checked = topicSet.has(topic);
                }
                switchOverrideTab('reply');
                const drawer = $('override-drawer');
                if (drawer && typeof drawer.scrollIntoView === 'function') {
                  drawer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                }
                $('ov-reply-text').focus({ preventScroll: true });
              },
            }),
          ),
        );
      }),
    );
  }

  function renderLogs(snap) {
    const all = Array.isArray(snap.logs) ? snap.logs : [];
    const filtered = all
      .filter((entry) => logCategoryFilter === 'all' || entry.category === logCategoryFilter)
      .slice()
      .reverse();

    $('log-count').textContent = `${filtered.length} ${filtered.length === 1 ? 'entry' : 'entries'}`;
    const list = $('log-list');
    if (filtered.length === 0) {
      list.replaceChildren(el('div', { className: 'panel-empty', textContent: 'No log entries for this filter.' }));
      return;
    }

    const slice = filtered.slice(0, 200);
    list.replaceChildren(
      ...slice.map((entry) =>
        el(
          'div',
          { className: `log-row log-level-${entry.level}` },
          el('span', { className: 'log-time tabular', textContent: entry.hotelTime || '--:--' }),
          el('span', { className: 'log-cat', textContent: entry.category }),
          el('span', { className: 'log-msg', textContent: entry.message }),
        ),
      ),
    );
  }

  function updateDatalists(snap) {
    const bList = $('bookings-datalist');
    bList.replaceChildren(
      ...(snap.bookings || []).map((b) =>
        el('option', { value: b.bookingId, textContent: `${b.guest} (${b.status})` }),
      ),
    );
    const mList = $('messages-datalist');
    mList.replaceChildren(
      ...(snap.messages || []).map((m) =>
        el('option', { value: m.messageId, textContent: `${m.guest || 'Guest'} (${m.status})` }),
      ),
    );
  }

  // --------------------------------------------------------------------------
  // SSE Stream & Connection Management
  // --------------------------------------------------------------------------

  function setConnectionStatus(state, text) {
    const pill = $('connection-pill');
    const label = $('connection-label');
    const banner = $('connection-banner');
    const bannerText = $('connection-banner-text');

    pill.className = `status-pill status-${state}`;
    label.textContent = text;

    if (state === 'disconnected') {
      banner.hidden = false;
      bannerText.textContent = text;
    } else {
      banner.hidden = true;
    }
  }

  async function fetchStateOnce() {
    const requestGen = streamGeneration;
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      if (!res.ok) return;
      const snap = await res.json();
      if (isStaleSnapshot(snap, requestGen)) return;
      renderSnapshot(snap);
    } catch {
      // SSE reconnect loop handles offline state.
    }
  }

  function connectStream() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }

    setConnectionStatus('connecting', reconnectAttempt > 0 ? `Retrying (${reconnectAttempt})…` : 'Connecting');

    const es = new EventSource('/api/stream');
    eventSource = es;

    es.onopen = () => {
      if (es !== eventSource) return;
      streamGeneration += 1;
      reconnectAttempt = 0;
      setConnectionStatus('connected', 'Connected');
    };

    es.onmessage = (evt) => {
      if (es !== eventSource) return;
      try {
        const snapshot = JSON.parse(evt.data);
        if (isStaleSnapshot(snapshot)) return;
        renderSnapshot(snapshot);
      } catch {
        // Ignore malformed frame.
      }
    };

    es.onerror = () => {
      if (es !== eventSource) return;
      es.close();
      if (eventSource === es) eventSource = null;
      reconnectAttempt += 1;
      const delayMs = Math.min(8000, 1000 * Math.pow(1.4, Math.min(reconnectAttempt, 6)));
      setConnectionStatus(
        'disconnected',
        `Disconnected — retrying in ${(delayMs / 1000).toFixed(1)}s`,
      );
      reconnectTimer = setTimeout(connectStream, delayMs);
    };
  }

  // --------------------------------------------------------------------------
  // Wire UI Event Handlers
  // --------------------------------------------------------------------------

  function wireControls() {
    $('auto-mode-toggle').addEventListener('click', () => {
      if (!latestSnapshot) return;
      const action = latestSnapshot.autoMode ? 'pause_auto' : 'resume_auto';
      void sendManualAction({ action }, { inline: false });
    });

    $('retry-connect-btn').addEventListener('click', () => {
      reconnectAttempt = 0;
      connectStream();
    });

    // Override tabs with keyboard arrow navigation
    const tabBtns = Array.from(document.querySelectorAll('[data-override-tab]'));
    for (let i = 0; i < tabBtns.length; i++) {
      const btn = tabBtns[i];
      btn.addEventListener('click', () => {
        switchOverrideTab(btn.getAttribute('data-override-tab'));
      });
      btn.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          const dir = e.key === 'ArrowRight' ? 1 : -1;
          const next = tabBtns[(i + dir + tabBtns.length) % tabBtns.length];
          switchOverrideTab(next.getAttribute('data-override-tab'));
          next.focus();
        }
      });
    }

    // Filter toggles
    for (const btn of document.querySelectorAll('[data-booking-filter]')) {
      btn.addEventListener('click', () => {
        bookingFilter = btn.getAttribute('data-booking-filter');
        for (const b of document.querySelectorAll('[data-booking-filter]')) {
          const active = b === btn;
          b.classList.toggle('active', active);
          b.setAttribute('aria-selected', String(active));
        }
        if (latestSnapshot) renderBookings(latestSnapshot);
      });
    }

    for (const btn of document.querySelectorAll('[data-msg-filter]')) {
      btn.addEventListener('click', () => {
        msgFilter = btn.getAttribute('data-msg-filter');
        for (const b of document.querySelectorAll('[data-msg-filter]')) {
          const active = b === btn;
          b.classList.toggle('active', active);
          b.setAttribute('aria-selected', String(active));
        }
        if (latestSnapshot) renderMessages(latestSnapshot);
      });
    }

    $('log-category-filter').addEventListener('change', (e) => {
      logCategoryFilter = e.target.value;
      if (latestSnapshot) renderLogs(latestSnapshot);
    });

    // Room dropdown sync
    $('ov-room-number').addEventListener('change', (e) => {
      const val = Number(e.target.value);
      selectedRoom = Number.isInteger(val) && val > 0 ? val : null;
      updateRoomSelectionVisuals();
      renderSelectedRoomDetail();
    });

    const getSelectedRoomOrWarn = () => {
      const val = Number($('ov-room-number').value);
      if (!Number.isInteger(val) || val < 101) {
        setOverrideFeedback('Select a room first.', false);
        return null;
      }
      return val;
    };

    $('btn-ov-clean').addEventListener('click', () => {
      const room = getSelectedRoomOrWarn();
      if (room !== null) void sendManualAction({ action: 'clean', room });
    });

    $('btn-ov-repair').addEventListener('click', () => {
      const room = getSelectedRoomOrWarn();
      if (room !== null) void sendManualAction({ action: 'repair', room });
    });

    $('btn-ov-block-room').addEventListener('click', () => {
      const room = getSelectedRoomOrWarn();
      if (room === null) return;
      const reason = $('ov-room-reason').value.trim();
      void sendManualAction({
        action: 'block_room',
        room,
        ...(reason ? { reason } : {}),
      });
    });

    $('btn-ov-unblock-room').addEventListener('click', () => {
      const room = getSelectedRoomOrWarn();
      if (room !== null) void sendManualAction({ action: 'unblock_room', room });
    });

    $('form-assign').addEventListener('submit', (e) => {
      e.preventDefault();
      const room = getSelectedRoomOrWarn();
      if (room === null) return;
      const bookingId = $('ov-booking-id').value.trim();
      if (!bookingId) {
        setOverrideFeedback('Enter a Booking ID.', false);
        return;
      }
      const allowMove = $('ov-allow-move').checked;
      const reason = $('ov-room-reason').value.trim();
      void sendManualAction({
        action: 'assign',
        bookingId,
        room,
        allowMove,
        ...(reason ? { reason } : {}),
      });
    });

    // Floor buttons
    const getFloor = () => Number($('ov-floor-number').value);
    const getFloorReason = () => $('ov-floor-reason').value.trim();

    $('btn-ov-block-floor').addEventListener('click', () => {
      const floor = getFloor();
      const reason = getFloorReason();
      void sendManualAction({
        action: 'block_floor',
        floor,
        ...(reason ? { reason } : {}),
      });
    });

    $('btn-ov-unblock-floor').addEventListener('click', () => {
      void sendManualAction({ action: 'unblock_floor', floor: getFloor() });
    });

    $('btn-ov-evacuate-floor').addEventListener('click', () => {
      const floor = getFloor();
      const reason = getFloorReason();
      void sendManualAction({
        action: 'evacuate_floor',
        floor,
        ...(reason ? { reason } : {}),
      });
    });

    // Reply form
    $('form-reply').addEventListener('submit', (e) => {
      e.preventDefault();
      const messageId = $('ov-message-id').value.trim();
      const text = $('ov-reply-text').value.trim();
      const topics = [];
      for (const [topic, cb] of topicCheckboxes.entries()) {
        if (cb.checked) topics.push(topic);
      }
      if (!messageId || !text || topics.length === 0) {
        setOverrideFeedback('Message ID, reply text, and at least one topic are required.', false);
        return;
      }
      void sendManualAction({
        action: 'reply',
        messageId,
        text,
        topics,
        escalate: $('ov-reply-escalate').checked,
      });
    });
  }

  // Boot
  initRoomMatrixSkeleton();
  initTopicsGrid();
  wireControls();
  connectStream();
})();
