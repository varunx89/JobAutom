export function renderStatusDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>JobAutom Status</title>
  <style>
    :root {
      --bg: #0b0d10;
      --surface: #11141a;
      --surface-2: #161a22;
      --border: #232834;
      --border-strong: #2f3646;
      --text: #e7ebf3;
      --muted: #8b95a7;
      --dim: #5e6778;
      --emerald: #34d399;
      --emerald-bg: rgba(52, 211, 153, 0.11);
      --amber: #fbbf24;
      --amber-bg: rgba(251, 191, 36, 0.12);
      --blue: #60a5fa;
      --blue-bg: rgba(96, 165, 250, 0.12);
      --rose: #f87171;
      --rose-bg: rgba(248, 113, 113, 0.12);
      --slate: #94a3b8;
      --slate-bg: rgba(148, 163, 184, 0.1);
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
    }

    * { box-sizing: border-box; }

    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 14px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    .container {
      max-width: 1180px;
      margin: 0 auto;
      padding: 24px 20px 48px;
    }

    /* Header */
    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 18px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 20px;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
    }

    .brand-title {
      font-size: 16px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }

    .host-meta {
      color: var(--muted);
      font-size: 12px;
      font-family: var(--mono);
    }

    .controls {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .btn {
      background: var(--surface);
      border: 1px solid var(--border);
      color: var(--text);
      font-family: var(--sans);
      font-size: 12px;
      font-weight: 500;
      padding: 6px 11px;
      border-radius: 6px;
      cursor: pointer;
      transition: border-color 0.15s ease, background 0.15s ease;
    }

    .btn:hover {
      border-color: var(--border-strong);
      background: var(--surface-2);
    }

    .btn.active {
      border-color: var(--border-strong);
      background: var(--surface-2);
    }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.02em;
      font-family: var(--mono);
      border: 1px solid transparent;
      white-space: nowrap;
    }

    .dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: currentColor;
    }

    .tone-ok { color: var(--emerald); background: var(--emerald-bg); border-color: rgba(52, 211, 153, 0.22); }
    .tone-warn { color: var(--amber); background: var(--amber-bg); border-color: rgba(251, 191, 36, 0.24); }
    .tone-run { color: var(--blue); background: var(--blue-bg); border-color: rgba(96, 165, 250, 0.24); }
    .tone-err { color: var(--rose); background: var(--rose-bg); border-color: rgba(248, 113, 113, 0.24); }
    .tone-idle { color: var(--slate); background: var(--slate-bg); border-color: rgba(148, 163, 184, 0.2); }

    /* KPI Strip */
    .grid-4 {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 12px;
      margin-bottom: 18px;
    }

    @media (max-width: 920px) {
      .grid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    @media (max-width: 520px) {
      .grid-4 { grid-template-columns: 1fr; }
    }

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px 16px;
    }

    .metric-label {
      font-size: 11px;
      font-weight: 500;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      margin-bottom: 6px;
    }

    .metric-value {
      font-size: 20px;
      font-weight: 600;
      letter-spacing: -0.02em;
      font-variant-numeric: tabular-nums;
      margin-bottom: 4px;
    }

    .metric-sub {
      font-size: 12px;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }

    .bar-track {
      height: 4px;
      background: var(--surface-2);
      border-radius: 999px;
      overflow: hidden;
      margin-top: 8px;
    }

    .bar-fill {
      height: 100%;
      background: var(--blue);
      border-radius: 999px;
      transition: width 0.25s ease;
    }

    /* Active Banner */
    .active-card {
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: 8px;
      padding: 16px;
      margin-bottom: 18px;
    }

    .active-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 10px;
    }

    .active-title {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      font-size: 15px;
      font-weight: 600;
    }

    .active-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 10px 16px;
      padding-top: 10px;
      border-top: 1px solid var(--border);
      font-size: 12px;
    }

    @media (max-width: 800px) {
      .active-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }

    .kv-label {
      color: var(--dim);
      font-size: 11px;
      margin-bottom: 2px;
    }

    .kv-val {
      color: var(--text);
      font-family: var(--mono);
      font-size: 12px;
      word-break: break-word;
    }

    .active-note {
      margin-top: 12px;
      padding: 10px 12px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 6px;
      font-size: 12px;
      color: var(--text);
      white-space: pre-wrap;
      word-break: break-word;
    }

    /* Main Split */
    .section-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 10px;
    }

    .section-title {
      font-size: 13px;
      font-weight: 600;
      color: var(--text);
    }

    .tabs {
      display: flex;
      gap: 4px;
      flex-wrap: wrap;
    }

    .tab {
      background: transparent;
      border: 1px solid transparent;
      color: var(--muted);
      font-size: 12px;
      font-weight: 500;
      padding: 4px 10px;
      border-radius: 6px;
      cursor: pointer;
    }

    .tab:hover {
      color: var(--text);
      background: var(--surface);
    }

    .tab.active {
      color: var(--text);
      background: var(--surface-2);
      border-color: var(--border);
    }

    .table-wrap {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow-x: auto;
      margin-bottom: 18px;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      text-align: left;
      font-size: 13px;
    }

    th {
      font-size: 11px;
      font-weight: 500;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
      padding: 10px 14px;
      border-bottom: 1px solid var(--border);
      white-space: nowrap;
    }

    td {
      padding: 10px 14px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }

    tr:last-child td {
      border-bottom: none;
    }

    tbody tr {
      cursor: pointer;
      transition: background 0.12s ease;
    }

    tbody tr:hover {
      background: var(--surface-2);
    }

    tbody tr.selected {
      background: var(--surface-2);
    }

    .code-badge {
      display: inline-block;
      font-family: var(--mono);
      font-size: 12px;
      font-weight: 600;
      padding: 2px 6px;
      border-radius: 4px;
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      color: var(--text);
      margin-right: 6px;
    }

    .mono-dim {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--dim);
    }

    .ellipsis-cell {
      max-width: 300px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--muted);
      font-size: 12px;
    }

    /* Drawer / Timeline */
    .detail-panel {
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: 8px;
      padding: 16px;
      margin-bottom: 18px;
    }

    .timeline {
      margin-top: 10px;
      border-top: 1px solid var(--border);
      padding-top: 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .event-row {
      display: grid;
      grid-template-columns: 140px 210px 1fr;
      gap: 10px;
      font-size: 12px;
      padding: 6px 8px;
      border-radius: 6px;
      background: var(--surface-2);
    }

    @media (max-width: 720px) {
      .event-row { grid-template-columns: 1fr; gap: 4px; }
    }

    .bottom-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 12px;
    }

    @media (max-width: 820px) {
      .bottom-grid { grid-template-columns: 1fr; }
    }

    .list-clean {
      margin: 8px 0 0;
      padding: 0;
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .list-clean li {
      font-size: 12px;
      color: var(--muted);
      padding: 6px 10px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 6px;
      word-break: break-word;
    }

    .cmd-inline {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--text);
      background: var(--surface-2);
      border: 1px solid var(--border);
      padding: 1px 5px;
      border-radius: 4px;
    }

    .muted { color: var(--muted); }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div class="container">
    <header class="topbar">
      <div class="brand">
        <span class="brand-title">JobAutom</span>
        <span id="engine-pill" class="pill tone-idle"><span class="dot"></span>LOADING</span>
        <span id="host-meta" class="host-meta">—</span>
      </div>
      <div class="controls">
        <span id="last-updated" class="host-meta">—</span>
        <button id="toggle-poll" class="btn active" type="button">Live 5s</button>
        <button id="refresh-btn" class="btn" type="button">Refresh</button>
      </div>
    </header>

    <section class="grid-4">
      <div class="card">
        <div class="metric-label">Queue &amp; Throughput</div>
        <div id="kpi-queue" class="metric-value">—</div>
        <div id="kpi-queue-sub" class="metric-sub">—</div>
      </div>
      <div class="card">
        <div class="metric-label">Memory &amp; Swap</div>
        <div id="kpi-mem" class="metric-value">—</div>
        <div id="kpi-mem-sub" class="metric-sub">—</div>
        <div class="bar-track"><div id="mem-bar" class="bar-fill" style="width: 0%"></div></div>
      </div>
      <div class="card">
        <div class="metric-label">CPU &amp; Storage</div>
        <div id="kpi-sys" class="metric-value">—</div>
        <div id="kpi-sys-sub" class="metric-sub">—</div>
      </div>
      <div class="card">
        <div class="metric-label">Candidate &amp; Agent</div>
        <div id="kpi-agent" class="metric-value">—</div>
        <div id="kpi-agent-sub" class="metric-sub">—</div>
      </div>
    </section>

    <section id="active-section" class="active-card hidden">
      <div class="active-head">
        <div class="active-title">
          <span id="active-code" class="code-badge">#00</span>
          <span id="active-target">—</span>
          <span id="active-status-pill" class="pill tone-run">—</span>
        </div>
        <div id="active-hint" class="host-meta">—</div>
      </div>
      <div class="active-grid">
        <div><div class="kv-label">Channel</div><div id="active-channel" class="kv-val">—</div></div>
        <div><div class="kv-label">Retries</div><div id="active-retries" class="kv-val">—</div></div>
        <div><div class="kv-label">Lease Expires</div><div id="active-lease" class="kv-val">—</div></div>
        <div><div class="kv-label">Worker / Checkpoint</div><div id="active-worker" class="kv-val">—</div></div>
      </div>
      <div id="active-note" class="active-note hidden"></div>
    </section>

    <section>
      <div class="section-head">
        <div class="section-title">Jobs</div>
        <div class="tabs" id="filter-tabs">
          <button class="tab active" data-filter="all" type="button">All</button>
          <button class="tab" data-filter="attention" type="button">Needs Action / Active</button>
          <button class="tab" data-filter="done" type="button">Submitted</button>
          <button class="tab" data-filter="failed" type="button">Aborted / Rejected</button>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Job ID</th>
              <th>Company &amp; Role</th>
              <th>Channel</th>
              <th>Status</th>
              <th>Retries</th>
              <th>Updated</th>
              <th>Context / Outcome</th>
            </tr>
          </thead>
          <tbody id="jobs-tbody">
            <tr><td colspan="7" class="muted">Loading jobs…</td></tr>
          </tbody>
        </table>
      </div>
    </section>

    <section id="detail-panel" class="detail-panel hidden">
      <div class="active-head">
        <div class="active-title">
          <span id="detail-code" class="code-badge">#00</span>
          <span id="detail-title">—</span>
          <span id="detail-status" class="pill tone-idle">—</span>
        </div>
        <button id="close-detail" class="btn" type="button">Close</button>
      </div>
      <div class="active-grid">
        <div><div class="kv-label">UUID</div><div id="detail-uuid" class="kv-val">—</div></div>
        <div><div class="kv-label">Target URL</div><div id="detail-url" class="kv-val">—</div></div>
        <div><div class="kv-label">Created</div><div id="detail-created" class="kv-val">—</div></div>
        <div><div class="kv-label">Archive / Checkpoint</div><div id="detail-archive" class="kv-val">—</div></div>
      </div>
      <div id="detail-guidance" class="active-note hidden"></div>
      <div id="detail-timeline" class="timeline"></div>
    </section>

    <section class="bottom-grid">
      <div class="card">
        <div class="section-title">Saved Learned Answers</div>
        <ul id="learned-list" class="list-clean">
          <li>None saved yet.</li>
        </ul>
      </div>
      <div class="card">
        <div class="section-title">Solver Quick Reference</div>
        <ul class="list-clean">
          <li><span class="cmd-inline">Reply to card</span> — direct plain-text reply sends <span class="cmd-inline">/resolve</span> guidance without typing a command or ID.</li>
          <li><span class="cmd-inline">/done 01</span> · <span class="cmd-inline">/resolve 01 &lt;text&gt;</span> · <span class="cmd-inline">/rejected 01</span> · <span class="cmd-inline">/inspect 01</span></li>
          <li><span class="cmd-inline">/list</span> · <span class="cmd-inline">/status</span> · <span class="cmd-inline">/reset_ids</span> · <span class="cmd-inline">/remember &lt;fact&gt;</span> · <span class="cmd-inline">/learned</span></li>
        </ul>
      </div>
    </section>
  </div>

  <script>
    const state = {
      data: null,
      filter: 'all',
      polling: true,
      selectedId: null,
      timer: null,
    };

    const ATTENTION_STATES = new Set([
      'PREPARING', 'RUNNING', 'PAUSED_WAITING_VERIFICATION', 'AWAITING_INPUT',
      'SUBMITTING', 'COMPLETING', 'SUBMISSION_UNCERTAIN', 'QUEUED', 'FAILED_RETRYABLE'
    ]);

    function escapeHtml(val) {
      return String(val == null ? '' : val)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function statusTone(st) {
      if (st === 'DONE') return 'tone-ok';
      if (st === 'PAUSED_WAITING_VERIFICATION' || st === 'AWAITING_INPUT' || st === 'QUEUED') return 'tone-warn';
      if (st === 'RUNNING' || st === 'PREPARING' || st === 'SUBMITTING' || st === 'COMPLETING') return 'tone-run';
      if (st === 'ABORTED' || st === 'REJECTED' || st === 'SUBMISSION_UNCERTAIN' || st === 'FAILED_RETRYABLE') return 'tone-err';
      return 'tone-idle';
    }

    function formatUtcAsLocal(ts) {
      if (!ts) return '—';
      const iso = ts.includes('T') ? ts : ts.replace(' ', 'T') + 'Z';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return ts;
      return d.toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }

    function formatRelative(ts) {
      if (!ts) return '—';
      const iso = ts.includes('T') ? ts : ts.replace(' ', 'T') + 'Z';
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return ts;
      const diff = Math.max(0, Math.round((Date.now() - ms) / 1000));
      if (diff < 60) return diff + 's ago';
      if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
      if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
      return Math.floor(diff / 86400) + 'd ago';
    }

    function formatDuration(sec) {
      if (!Number.isFinite(sec)) return '—';
      const h = Math.floor(sec / 3600);
      const m = Math.floor((sec % 3600) / 60);
      const s = sec % 60;
      if (h > 0) return h + 'h ' + m + 'm';
      if (m > 0) return m + 'm ' + s + 's';
      return s + 's';
    }

    function render(data) {
      state.data = data;
      const { engine, telemetry, candidate, counts, activeJob, jobs, learnedAnswers } = data;

      const pill = document.getElementById('engine-pill');
      const engineLabel = engine.status === 'PAUSED'
        ? 'PAUSED'
        : engine.queueLocked
          ? 'LOCKED'
          : 'ACTIVE';
      pill.className = 'pill ' + (engine.status === 'PAUSED' ? 'tone-warn' : engine.queueLocked ? 'tone-run' : 'tone-ok');
      pill.innerHTML = '<span class="dot"></span>' + escapeHtml(engineLabel);

      document.getElementById('host-meta').textContent =
        engine.host + ' · ' + engine.model + ' · concurrency=' + engine.concurrency + ' · up ' + formatDuration(engine.uptimeSec);
      document.getElementById('last-updated').textContent = 'Updated ' + formatRelative(data.serverTime);

      document.getElementById('kpi-queue').textContent = engine.queueLocked ? 'Locked' : 'Idle';
      document.getElementById('kpi-queue-sub').textContent =
        counts.queued + ' queued · ' + counts.done + ' done · ' + (counts.aborted + counts.rejected) + ' aborted/rej';

      const usedRam = Math.max(0, telemetry.totalRamMb - telemetry.freeRamMb);
      const memPct = telemetry.totalRamMb > 0 ? Math.min(100, Math.round((usedRam / telemetry.totalRamMb) * 100)) : 0;
      document.getElementById('kpi-mem').textContent = telemetry.freeRamMb + ' / ' + telemetry.totalRamMb + ' MB avail';
      const swapText = telemetry.freeSwapMb != null
        ? 'Swap ' + telemetry.freeSwapMb + '/' + telemetry.totalSwapMb + ' MB · '
        : '';
      document.getElementById('kpi-mem-sub').textContent =
        swapText + 'Cap ' + telemetry.maxWorkerRssMb + ' MB (' + telemetry.rssWatchdogGraceSec + 's)';
      document.getElementById('mem-bar').style.width = memPct + '%';

      document.getElementById('kpi-sys').textContent = 'Load ' + telemetry.cpuLoadAvg1m.toFixed(2);
      const diskText = telemetry.diskFreeMb >= 0
        ? (telemetry.diskFreeMb / 1024).toFixed(1) + ' / ' + (telemetry.diskTotalMb / 1024).toFixed(1) + ' GB disk'
        : 'Disk N/A';
      document.getElementById('kpi-sys-sub').textContent = diskText + ' · Bot RSS ' + telemetry.workerRssMb + ' MB';

      document.getElementById('kpi-agent').textContent = candidate.loaded ? candidate.fullName : 'Profile Missing';
      document.getElementById('kpi-agent-sub').textContent =
        (candidate.maskedEmail || '—') + ' · ' + learnedAnswers.length + ' learned';

      // Active job card
      const activeSection = document.getElementById('active-section');
      if (activeJob) {
        activeSection.classList.remove('hidden');
        document.getElementById('active-code').textContent = activeJob.shortCode ? '#' + activeJob.shortCode : '#' + activeJob.shortUuid;
        document.getElementById('active-target').textContent = activeJob.companyName + ' — ' + activeJob.roleTitle;
        const activePill = document.getElementById('active-status-pill');
        activePill.className = 'pill ' + statusTone(activeJob.status);
        activePill.innerHTML = '<span class="dot"></span>' + escapeHtml(activeJob.status);

        const ref = activeJob.shortCode || activeJob.shortUuid;
        const hintMap = {
          AWAITING_INPUT: 'Reply directly to INPUT REQUIRED card or send /resolve ' + ref + ' <text>',
          PAUSED_WAITING_VERIFICATION: 'Send /done ' + ref + ', /rejected ' + ref + ', or reply with changes',
          SUBMISSION_UNCERTAIN: 'Send /confirm_submitted ' + ref + ' or /confirm_not_submitted ' + ref,
        };
        document.getElementById('active-hint').textContent = hintMap[activeJob.status] || ('Running · #JOB-' + activeJob.shortUuid);
        document.getElementById('active-channel').textContent = activeJob.channelType;
        document.getElementById('active-retries').textContent = activeJob.retryCount + ' / ' + activeJob.maxRetries;
        document.getElementById('active-lease').textContent = activeJob.leaseExpiresAt ? formatUtcAsLocal(activeJob.leaseExpiresAt) : '—';
        document.getElementById('active-worker').textContent =
          (activeJob.checkpointId || activeJob.leasedByWorker || '—');

        const noteEl = document.getElementById('active-note');
        const noteText = activeJob.statusNote || activeJob.lastError || '';
        if (noteText) {
          noteEl.textContent = noteText;
          noteEl.classList.remove('hidden');
        } else {
          noteEl.classList.add('hidden');
        }
      } else {
        activeSection.classList.add('hidden');
      }

      // Jobs table
      const filtered = jobs.filter((j) => {
        if (state.filter === 'attention') return ATTENTION_STATES.has(j.status);
        if (state.filter === 'done') return j.status === 'DONE';
        if (state.filter === 'failed') return j.status === 'ABORTED' || j.status === 'REJECTED';
        return true;
      });

      const tbody = document.getElementById('jobs-tbody');
      if (filtered.length === 0) {
        tbody.innerHTML = '<tr><td colspan="7" class="muted">No matching jobs.</td></tr>';
      } else {
        tbody.innerHTML = filtered.map((j) => {
          const codeHtml = j.shortCode
            ? '<span class="code-badge">#' + escapeHtml(j.shortCode) + '</span>'
            : '';
          const summary = j.lastError || j.statusNote || j.archiveFilename || '—';
          const selectedCls = state.selectedId === j.jobUuid ? ' class="selected"' : '';
          return '<tr data-uuid="' + escapeHtml(j.jobUuid) + '"' + selectedCls + '>'
            + '<td>' + codeHtml + '<span class="mono-dim">#JOB-' + escapeHtml(j.shortUuid) + '</span></td>'
            + '<td><div><strong>' + escapeHtml(j.companyName) + '</strong></div><div class="muted" style="font-size:12px">' + escapeHtml(j.roleTitle) + '</div></td>'
            + '<td><span class="mono-dim">' + escapeHtml(j.channelType) + '</span></td>'
            + '<td><span class="pill ' + statusTone(j.status) + '">' + escapeHtml(j.status) + '</span></td>'
            + '<td class="mono-dim">' + escapeHtml(j.retryCount + '/' + j.maxRetries) + '</td>'
            + '<td class="mono-dim" title="' + escapeHtml(formatUtcAsLocal(j.updatedAt)) + '">' + escapeHtml(formatRelative(j.updatedAt)) + '</td>'
            + '<td class="ellipsis-cell" title="' + escapeHtml(summary) + '">' + escapeHtml(summary) + '</td>'
            + '</tr>';
        }).join('');
      }

      // Learned answers
      const learnedEl = document.getElementById('learned-list');
      if (!learnedAnswers || learnedAnswers.length === 0) {
        learnedEl.innerHTML = '<li class="muted">No saved reusable answers yet. Tap 💾 after /resolve or use /remember.</li>';
      } else {
        learnedEl.innerHTML = learnedAnswers.map((item, idx) =>
          '<li><strong>' + (idx + 1) + '.</strong> ' + escapeHtml(item.note)
          + (item.company ? ' <span class="mono-dim">(' + escapeHtml(item.company) + ')</span>' : '')
          + '</li>'
        ).join('');
      }
    }

    async function loadDetail(uuid) {
      state.selectedId = uuid;
      const res = await fetch('/api/jobs/' + encodeURIComponent(uuid), { cache: 'no-store' });
      if (!res.ok) return;
      const detail = await res.json();
      const job = detail.job;

      document.getElementById('detail-code').textContent = job.shortCode ? '#' + job.shortCode : '#' + job.shortUuid;
      document.getElementById('detail-title').textContent = job.companyName + ' — ' + job.roleTitle;
      const stEl = document.getElementById('detail-status');
      stEl.className = 'pill ' + statusTone(job.status);
      stEl.textContent = job.status;
      document.getElementById('detail-uuid').textContent = job.jobUuid;
      document.getElementById('detail-url').textContent = job.applicationUrl || '—';
      document.getElementById('detail-created').textContent = formatUtcAsLocal(job.createdAt);
      document.getElementById('detail-archive').textContent = job.archiveFilename || job.checkpointId || '—';

      const guidanceEl = document.getElementById('detail-guidance');
      if (detail.priorResolveGuidance && detail.priorResolveGuidance.length > 0) {
        guidanceEl.textContent = 'Prior /resolve guidance:\\n• ' + detail.priorResolveGuidance.join('\\n• ');
        guidanceEl.classList.remove('hidden');
      } else if (job.lastError) {
        guidanceEl.textContent = 'Last reason: ' + job.lastError;
        guidanceEl.classList.remove('hidden');
      } else {
        guidanceEl.classList.add('hidden');
      }

      const timelineEl = document.getElementById('detail-timeline');
      timelineEl.innerHTML = detail.events.map((ev) =>
        '<div class="event-row">'
        + '<span class="mono-dim">' + escapeHtml(formatUtcAsLocal(ev.occurredAt)) + '</span>'
        + '<span><strong>' + escapeHtml((ev.fromState || 'NEW') + ' → ' + ev.toState) + '</strong> <span class="mono-dim">(' + escapeHtml(ev.triggeredBy) + ')</span></span>'
        + '<span class="muted">' + escapeHtml(ev.summary || '') + '</span>'
        + '</div>'
      ).join('');

      document.getElementById('detail-panel').classList.remove('hidden');
    }

    async function refreshStatus() {
      try {
        const res = await fetch('/api/status', { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        render(data);
        if (state.selectedId) {
          await loadDetail(state.selectedId);
        }
      } catch {
        // retry next tick
      }
    }

    document.getElementById('refresh-btn').addEventListener('click', refreshStatus);
    document.getElementById('toggle-poll').addEventListener('click', (e) => {
      state.polling = !state.polling;
      e.currentTarget.classList.toggle('active', state.polling);
      e.currentTarget.textContent = state.polling ? 'Live 5s' : 'Paused';
    });

    document.getElementById('filter-tabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.tab');
      if (!btn) return;
      state.filter = btn.dataset.filter || 'all';
      for (const t of document.querySelectorAll('.tab')) {
        t.classList.toggle('active', t === btn);
      }
      if (state.data) render(state.data);
    });

    document.getElementById('jobs-tbody').addEventListener('click', (e) => {
      const row = e.target.closest('tr[data-uuid]');
      if (!row) return;
      loadDetail(row.dataset.uuid);
    });

    document.getElementById('close-detail').addEventListener('click', () => {
      state.selectedId = null;
      document.getElementById('detail-panel').classList.add('hidden');
      if (state.data) render(state.data);
    });

    refreshStatus();
    state.timer = setInterval(() => {
      if (state.polling) refreshStatus();
    }, 5000);
  </script>
</body>
</html>
`;
}
