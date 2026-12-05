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
      max-width: 1220px;
      margin: 0 auto;
      padding: 22px 20px 44px;
    }

    @media (max-width: 640px) {
      .container { padding: 14px 12px 32px; }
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

    .btn:disabled {
      opacity: 0.4;
      cursor: default;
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
    @media (max-width: 380px) {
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

    @media (max-width: 900px) {
      th, td { padding: 9px 10px; }
    }
    @media (max-width: 640px) {
      .topbar { gap: 10px; padding-bottom: 14px; margin-bottom: 14px; }
      .controls { width: 100%; justify-content: space-between; }
      .metric-value { font-size: 17px; }
      .card { padding: 12px; }
      th:nth-child(3), td:nth-child(3),
      th:nth-child(5), td:nth-child(5),
      th:nth-child(7), td:nth-child(7) {
        display: none;
      }
      .btn, .tab, .nav-tab { min-height: 32px; }
    }
    .muted { color: var(--muted); }
    .hidden { display: none !important; }

    /* Top View Switcher */
    .nav-tabs {
      display: inline-flex;
      gap: 4px;
      padding: 2px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 7px;
      margin-left: 4px;
    }

    .nav-tab {
      background: transparent;
      border: none;
      color: var(--muted);
      font-family: var(--sans);
      font-size: 12px;
      font-weight: 500;
      padding: 4px 10px;
      border-radius: 5px;
      cursor: pointer;
    }

    .nav-tab:hover { color: var(--text); }
    .nav-tab.active {
      background: var(--surface-2);
      color: var(--text);
      box-shadow: inset 0 0 0 1px var(--border-strong);
    }

    /* Archives View */
    .archive-controls {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }

    .tab-group {
      display: inline-flex;
      gap: 3px;
      padding: 2px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 7px;
    }

    .archive-layout {
      display: grid;
      grid-template-columns: minmax(290px, 340px) minmax(0, 1fr);
      gap: 14px;
      align-items: start;
    }

    .archive-sidebar {
      position: sticky;
      top: 14px;
      max-height: calc(100vh - 28px);
      overflow-y: auto;
    }

    .archive-drawer-head,
    .archive-backdrop,
    .mobile-viewer-nav {
      display: none;
    }

    .archive-job-list {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .mobile-job-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 12px;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
    }

    .mobile-drawer-btn {
      flex: 1;
      min-width: 0;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      color: var(--text);
      font-family: var(--sans);
      font-size: 12px;
      font-weight: 500;
      padding: 6px 10px;
      border-radius: 6px;
      cursor: pointer;
      text-align: left;
      min-height: 34px;
    }

    .mobile-drawer-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .mobile-step-btns {
      display: inline-flex;
      gap: 4px;
      flex-shrink: 0;
    }

    .mobile-file-strip {
      display: flex;
      align-items: center;
      gap: 6px;
      overflow-x: auto;
      padding: 8px 12px;
      border-bottom: 1px solid var(--border);
      background: rgba(11, 13, 16, 0.55);
      -webkit-overflow-scrolling: touch;
      scrollbar-width: thin;
    }

    .strip-pill {
      flex: 0 0 auto;
      background: var(--surface);
      border: 1px solid var(--border);
      color: var(--muted);
      font-family: var(--mono);
      font-size: 11px;
      padding: 5px 10px;
      border-radius: 999px;
      cursor: pointer;
      white-space: nowrap;
    }

    .strip-pill.active {
      color: var(--text);
      background: var(--surface-2);
      border-color: var(--blue);
    }

    @media (max-width: 959px) {
      .archive-layout {
        display: block;
      }

      .mobile-viewer-nav {
        display: block;
      }

      .archive-backdrop.open {
        display: block;
        position: fixed;
        inset: 0;
        z-index: 50;
        background: rgba(0, 0, 0, 0.62);
      }

      .archive-sidebar {
        position: fixed;
        top: 0;
        bottom: 0;
        left: 0;
        width: min(88vw, 370px);
        max-height: none;
        z-index: 60;
        background: var(--bg);
        border-right: 1px solid var(--border-strong);
        display: flex;
        flex-direction: column;
        transform: translateX(-104%);
        transition: transform 0.2s ease;
        overflow: hidden;
      }

      .archive-sidebar.open {
        transform: translateX(0);
      }

      .archive-drawer-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 12px 14px;
        border-bottom: 1px solid var(--border);
        background: var(--surface);
        flex-shrink: 0;
      }

      .archive-job-list {
        padding: 12px;
        overflow-y: auto;
        flex: 1;
        -webkit-overflow-scrolling: touch;
      }

      .archive-entry-btn {
        padding: 9px 10px;
      }
    }

    .archive-job-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow: hidden;
    }

    .archive-job-card.selected {
      border-color: var(--border-strong);
    }

    .archive-job-head {
      width: 100%;
      background: transparent;
      border: none;
      color: inherit;
      text-align: left;
      padding: 12px 14px;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 6px;
      font-family: var(--sans);
    }

    .archive-job-head:hover {
      background: var(--surface-2);
    }

    .archive-job-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .archive-job-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
    }

    .archive-entries {
      border-top: 1px solid var(--border);
      padding: 8px;
      display: flex;
      flex-direction: column;
      gap: 2px;
      background: rgba(11, 13, 16, 0.35);
    }

    .archive-group-label {
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--dim);
      padding: 6px 8px 3px;
    }

    .archive-entry-btn {
      width: 100%;
      background: transparent;
      border: 1px solid transparent;
      border-radius: 5px;
      color: var(--muted);
      font-family: var(--mono);
      font-size: 12px;
      padding: 6px 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      cursor: pointer;
      text-align: left;
    }

    .archive-entry-btn:hover {
      background: var(--surface-2);
      color: var(--text);
    }

    .archive-entry-btn.active {
      background: var(--surface-2);
      border-color: var(--border-strong);
      color: var(--text);
    }

    .archive-entry-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .peek-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow: hidden;
      min-height: 460px;
      display: flex;
      flex-direction: column;
    }

    @media (min-width: 960px) {
      .peek-card {
        position: sticky;
        top: 14px;
      }
    }

    @media (max-width: 959px) {
      .peek-card { min-height: 360px; }
    }

    .peek-head {
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      background: var(--surface-2);
    }

    .peek-title {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 13px;
      font-weight: 600;
    }

    .peek-tools {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .peek-search {
      background: var(--bg);
      border: 1px solid var(--border);
      color: var(--text);
      font-family: var(--mono);
      font-size: 12px;
      padding: 4px 9px;
      border-radius: 5px;
      width: 180px;
    }

    .peek-search:focus {
      outline: none;
      border-color: var(--border-strong);
    }

    .peek-body {
      padding: 16px;
      flex: 1;
      overflow: auto;
    }

    .peek-pre {
      margin: 0;
      font-family: var(--mono);
      font-size: 12px;
      line-height: 1.55;
      color: var(--text);
      white-space: pre-wrap;
      word-break: break-word;
    }

    .peek-img-wrap {
      display: flex;
      justify-content: center;
      background: #07090c;
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px;
    }

    .peek-img {
      max-width: 100%;
      max-height: clamp(280px, 65dvh, 760px);
      height: auto;
      border-radius: 4px;
      cursor: zoom-in;
    }

    .peek-img.zoomed {
      max-height: none;
      cursor: zoom-out;
    }

    .peek-pdf {
      width: 100%;
      height: clamp(420px, 70dvh, 800px);
      border: 1px solid var(--border);
      border-radius: 6px;
      background: #0d1015;
    }

    @media (max-width: 600px) {
      .peek-head { padding: 10px 12px; }
      .peek-body { padding: 10px 12px; }
      .peek-tools { width: 100%; justify-content: space-between; }
      .peek-search { flex: 1; width: auto; min-width: 0; }
    }

    .peek-notice {
      margin-bottom: 10px;
      padding: 8px 10px;
      border-radius: 6px;
      font-size: 12px;
      color: var(--amber);
      background: var(--amber-bg);
      border: 1px solid rgba(251, 191, 36, 0.24);
    }
  </style>
</head>
<body>
  <div class="container">
    <header class="topbar">
      <div class="brand">
        <span class="brand-title">JobAutom</span>
        <span id="engine-pill" class="pill tone-idle"><span class="dot"></span>LOADING</span>
        <div class="nav-tabs" id="view-tabs">
          <button class="nav-tab active" data-view="overview" type="button">Overview</button>
          <button class="nav-tab" data-view="archives" type="button">Archives</button>
        </div>
        <span id="host-meta" class="host-meta">—</span>
      </div>
      <div class="controls">
        <span id="last-updated" class="host-meta">—</span>
        <button id="toggle-poll" class="btn active" type="button">Live 5s</button>
        <button id="refresh-btn" class="btn" type="button">Refresh</button>
      </div>
    </header>

    <div id="overview-view">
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
        <div class="controls">
          <button id="detail-peek-archive" class="btn hidden" type="button">Peek Archive</button>
          <button id="close-detail" class="btn" type="button">Close</button>
        </div>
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

    <div id="archives-view" class="hidden">
      <div class="section-head">
        <div>
          <div class="section-title">Archived Files</div>
          <div id="archive-summary" class="host-meta">Select a job archive to peek inside ZIP entries inline.</div>
        </div>
        <div class="archive-controls">
          <div class="tab-group" id="archive-scope-tabs" aria-label="Archive status filter">
            <button class="tab active" data-scope="done" type="button">Done</button>
            <button class="tab" data-scope="aborted" type="button">Aborted</button>
            <button class="tab" data-scope="all" type="button">All</button>
          </div>
          <div class="tab-group" id="archive-window-tabs" aria-label="Archive time window">
            <button class="tab active" data-window="24h" type="button">24h</button>
            <button class="tab" data-window="5d" type="button">5d</button>
          </div>
        </div>
      </div>

      <div class="archive-layout">
        <div id="archive-backdrop" class="archive-backdrop"></div>
        <aside id="archive-sidebar" class="archive-sidebar" aria-label="Archived jobs and files">
          <div class="archive-drawer-head">
            <span class="section-title">Jobs &amp; Files</span>
            <button id="close-archive-drawer" class="btn" type="button">Close</button>
          </div>
          <div id="archive-job-list" class="archive-job-list">
            <div class="card muted">Loading recent archives…</div>
          </div>
        </aside>

        <div class="peek-card">
          <div class="mobile-viewer-nav">
            <div class="mobile-job-bar">
              <button id="open-archive-drawer" class="mobile-drawer-btn" type="button">
                <span>☰</span>
                <span id="mobile-drawer-label" class="mobile-drawer-label">Jobs &amp; Files</span>
              </button>
              <div class="mobile-step-btns">
                <button id="peek-prev-btn" class="btn" type="button" aria-label="Previous file">‹</button>
                <button id="peek-next-btn" class="btn" type="button" aria-label="Next file">›</button>
              </div>
            </div>
            <div id="mobile-file-strip" class="mobile-file-strip" aria-label="Archive files"></div>
          </div>
          <div class="peek-head">
            <div class="peek-title">
              <span id="peek-job-badge" class="code-badge hidden">#00</span>
              <span id="peek-entry-title" class="muted">Select a file from a job archive</span>
            </div>
            <div class="peek-tools">
              <input id="peek-filter-input" class="peek-search hidden" type="search" placeholder="Filter lines…" />
              <span id="peek-entry-meta" class="mono-dim">—</span>
            </div>
          </div>
          <div id="peek-body" class="peek-body">
            <div class="muted">Choose a job and click any file on the left to inspect JD, screenshots, PDF resume, JSON metadata, or scrubbed logs directly from the ZIP.</div>
          </div>
        </div>
      </div>
    </div>
  </div>

  <script>
    const state = {
      view: 'overview',
      data: null,
      filter: 'all',
      polling: true,
      selectedId: null,
      timer: null,
      archiveScope: 'done',
      archiveWindow: '24h',
      archivesData: null,
      selectedArchiveJobUuid: null,
      selectedArchiveEntryPath: null,
      peekRawText: null,
      peekEntryKind: null,
      peekTruncated: false,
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

    function formatBytes(bytes) {
      if (!Number.isFinite(bytes) || bytes < 0) return '—';
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
      return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
    }

    function pickPreferredEntry(entries) {
      if (!entries || entries.length === 0) return null;
      const preferred = [
        'screenshots/02_post_submission_receipt.png',
        'screenshots/01_pre_submission_fullpage.png',
        'JD.md',
        'abort_reason.json',
        'resume.pdf',
      ];
      for (const target of preferred) {
        const match = entries.find((e) => e.displayPath === target);
        if (match) return match;
      }
      return entries[0];
    }

    function setActiveView(view, options = {}) {
      state.view = view === 'archives' ? 'archives' : 'overview';
      document.getElementById('overview-view').classList.toggle('hidden', state.view !== 'overview');
      document.getElementById('archives-view').classList.toggle('hidden', state.view !== 'archives');
      for (const btn of document.querySelectorAll('#view-tabs .nav-tab')) {
        btn.classList.toggle('active', btn.dataset.view === state.view);
      }
      if (options.updateHash !== false) {
        const nextHash = state.view === 'archives' ? '#archives' : '#overview';
        if (window.location.hash !== nextHash) {
          history.replaceState(null, '', nextHash);
        }
      }
      if (state.view === 'archives') {
        refreshArchives({ preserveSelection: Boolean(options.preserveSelection) });
      } else {
        setArchiveDrawerOpen(false);
      }
    }

    function setArchiveDrawerOpen(open) {
      const sidebar = document.getElementById('archive-sidebar');
      const backdrop = document.getElementById('archive-backdrop');
      if (!sidebar || !backdrop) return;
      sidebar.classList.toggle('open', Boolean(open));
      backdrop.classList.toggle('open', Boolean(open));
    }

    function stepArchiveEntry(delta) {
      if (!state.archivesData || !state.archivesData.jobs) return;
      const job = state.archivesData.jobs.find((j) => j.jobUuid === state.selectedArchiveJobUuid);
      if (!job || !job.entries || job.entries.length === 0) return;
      const idx = job.entries.findIndex((e) => e.path === state.selectedArchiveEntryPath);
      const nextIdx = idx === -1 ? 0 : idx + delta;
      if (nextIdx < 0 || nextIdx >= job.entries.length) return;
      loadArchiveEntryPeek(job.jobUuid, job.entries[nextIdx].path);
    }

    function renderMobileViewerBar(jobs) {
      const drawerLabel = document.getElementById('mobile-drawer-label');
      const stripEl = document.getElementById('mobile-file-strip');
      const prevBtn = document.getElementById('peek-prev-btn');
      const nextBtn = document.getElementById('peek-next-btn');
      if (!drawerLabel || !stripEl || !prevBtn || !nextBtn) return;

      const selectedJob = (jobs || []).find((j) => j.jobUuid === state.selectedArchiveJobUuid) || null;
      if (!selectedJob) {
        drawerLabel.textContent = 'Jobs (' + (jobs ? jobs.length : 0) + ')';
        stripEl.innerHTML = '';
        prevBtn.disabled = true;
        nextBtn.disabled = true;
        return;
      }

      const codeText = selectedJob.shortCode ? '#' + selectedJob.shortCode : '#' + selectedJob.shortUuid;
      const entries = selectedJob.entries || [];
      drawerLabel.textContent = codeText + ' ' + selectedJob.companyName + ' (' + jobs.length + ' jobs · ' + entries.length + ' files)';

      const curIdx = entries.findIndex((e) => e.path === state.selectedArchiveEntryPath);
      prevBtn.disabled = curIdx <= 0;
      nextBtn.disabled = curIdx === -1 || curIdx >= entries.length - 1;

      stripEl.innerHTML = entries.map((entry) => {
        const activeCls = entry.path === state.selectedArchiveEntryPath ? ' active' : '';
        return '<button class="strip-pill' + activeCls + '" data-job-uuid="' + escapeHtml(selectedJob.jobUuid) + '" data-entry-path="' + escapeHtml(entry.path) + '" title="' + escapeHtml(entry.displayPath) + '" type="button">'
          + escapeHtml(entry.name)
          + '</button>';
      }).join('');

      const activePill = stripEl.querySelector('.strip-pill.active');
      if (activePill && typeof activePill.scrollIntoView === 'function') {
        try {
          activePill.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
        } catch {
          // ignore smooth scroll fallback
        }
      }
    }

    function renderArchiveList() {
      const listEl = document.getElementById('archive-job-list');
      const summaryEl = document.getElementById('archive-summary');
      const data = state.archivesData;

      if (!data) {
        listEl.innerHTML = '<div class="card muted">Loading recent archives…</div>';
        renderMobileViewerBar([]);
        return;
      }

      const jobs = data.jobs || [];
      const totalFiles = jobs.reduce((acc, j) => acc + (j.entryCount || 0), 0);
      const totalBytes = jobs.reduce((acc, j) => acc + (j.archiveSizeBytes || 0), 0);
      summaryEl.textContent =
        jobs.length + ' job' + (jobs.length === 1 ? '' : 's')
        + ' · ' + totalFiles + ' entries · ' + formatBytes(totalBytes)
        + ' (' + data.scope.toUpperCase() + ', last ' + data.window + ')';

      if (jobs.length === 0) {
        listEl.innerHTML = '<div class="card muted">No ' + escapeHtml(data.scope) + ' archives in the last ' + escapeHtml(data.window) + '.</div>';
        renderMobileViewerBar([]);
        renderEmptyPeek('No matching archived jobs in this filter.');
        return;
      }

      listEl.innerHTML = jobs.map((job) => {
        const isSelected = job.jobUuid === state.selectedArchiveJobUuid;
        const badgeText = job.shortCode ? '#' + job.shortCode : '#' + job.shortUuid;
        let entriesHtml = '';

        if (isSelected) {
          let lastGroup = '';
          const rows = (job.entries || []).map((entry) => {
            let groupHeader = '';
            if (entry.group !== lastGroup) {
              lastGroup = entry.group;
              groupHeader = '<div class="archive-group-label">' + escapeHtml(entry.group) + '</div>';
            }
            const activeCls = entry.path === state.selectedArchiveEntryPath ? ' active' : '';
            return groupHeader
              + '<button class="archive-entry-btn' + activeCls + '" data-job-uuid="' + escapeHtml(job.jobUuid) + '" data-entry-path="' + escapeHtml(entry.path) + '" type="button">'
              + '<span class="archive-entry-name" title="' + escapeHtml(entry.displayPath) + '">' + escapeHtml(entry.displayPath) + '</span>'
              + '<span class="mono-dim">' + escapeHtml(formatBytes(entry.uncompressedSize)) + '</span>'
              + '</button>';
          }).join('');
          entriesHtml = '<div class="archive-entries">' + rows + '</div>';
        }

        return '<div class="archive-job-card' + (isSelected ? ' selected' : '') + '">'
          + '<button class="archive-job-head" data-select-job="' + escapeHtml(job.jobUuid) + '" type="button">'
          + '<div class="archive-job-top">'
          + '<span><span class="code-badge">' + escapeHtml(badgeText) + '</span><strong>' + escapeHtml(job.companyName) + '</strong></span>'
          + '<span class="pill ' + statusTone(job.status) + '">' + escapeHtml(job.status) + '</span>'
          + '</div>'
          + '<div class="muted" style="font-size:12px">' + escapeHtml(job.roleTitle) + '</div>'
          + '<div class="archive-job-meta">'
          + '<span>' + escapeHtml(formatRelative(job.archivedAt)) + '</span>'
          + '<span>' + escapeHtml(job.entryCount + ' files · ' + formatBytes(job.archiveSizeBytes)) + '</span>'
          + '</div>'
          + '</button>'
          + entriesHtml
          + '</div>';
      }).join('');

      renderMobileViewerBar(jobs);
    }

    function renderEmptyPeek(message) {
      state.peekRawText = null;
      state.peekEntryKind = null;
      document.getElementById('peek-job-badge').classList.add('hidden');
      document.getElementById('peek-filter-input').classList.add('hidden');
      document.getElementById('peek-entry-title').textContent = 'Archive Peek';
      document.getElementById('peek-entry-meta').textContent = '—';
      document.getElementById('peek-body').innerHTML = '<div class="muted">' + escapeHtml(message) + '</div>';
    }

    function renderFilteredTextPeek() {
      const bodyEl = document.getElementById('peek-body');
      const query = (document.getElementById('peek-filter-input').value || '').trim().toLowerCase();
      let text = state.peekRawText || '';

      if (state.peekEntryKind === 'json') {
        try {
          text = JSON.stringify(JSON.parse(text), null, 2);
        } catch {
          // keep raw text if invalid JSON
        }
      }

      if (query) {
        const lines = text.split(/\\r?\\n/).filter((line) => line.toLowerCase().includes(query));
        text = lines.length > 0 ? lines.join('\\n') : '(No lines matching "' + query + '")';
      }

      const notice = state.peekTruncated
        ? '<div class="peek-notice">Large entry truncated to preserve memory while peeking inline.</div>'
        : '';
      bodyEl.innerHTML = notice + '<pre class="peek-pre">' + escapeHtml(text) + '</pre>';
    }

    async function loadArchiveEntryPeek(jobUuid, entryPath) {
      if (!state.archivesData || !state.archivesData.jobs) return;
      const job = state.archivesData.jobs.find((j) => j.jobUuid === jobUuid);
      if (!job) return;
      const entry = (job.entries || []).find((e) => e.path === entryPath);
      if (!entry) return;

      state.selectedArchiveJobUuid = jobUuid;
      state.selectedArchiveEntryPath = entryPath;
      renderArchiveList();

      const badgeEl = document.getElementById('peek-job-badge');
      badgeEl.textContent = job.shortCode ? '#' + job.shortCode : '#' + job.shortUuid;
      badgeEl.classList.remove('hidden');

      document.getElementById('peek-entry-title').textContent = job.companyName + ' / ' + entry.displayPath;
      document.getElementById('peek-entry-meta').textContent =
        entry.kind.toUpperCase() + ' · ' + formatBytes(entry.uncompressedSize) + ' inline';

      const filterEl = document.getElementById('peek-filter-input');
      const entryUrl = '/api/archives/' + encodeURIComponent(job.jobUuid) + '/entry?path=' + encodeURIComponent(entry.path);
      const bodyEl = document.getElementById('peek-body');

      if (entry.kind === 'image') {
        state.peekRawText = null;
        state.peekEntryKind = 'image';
        filterEl.classList.add('hidden');
        bodyEl.innerHTML = '<div class="peek-img-wrap"><img class="peek-img" src="' + escapeHtml(entryUrl) + '" alt="' + escapeHtml(entry.displayPath) + '" /></div>';
        const img = bodyEl.querySelector('.peek-img');
        if (img) {
          img.addEventListener('click', () => img.classList.toggle('zoomed'));
        }
        return;
      }

      if (entry.kind === 'pdf') {
        state.peekRawText = null;
        state.peekEntryKind = 'pdf';
        filterEl.classList.add('hidden');
        bodyEl.innerHTML = '<iframe class="peek-pdf" src="' + escapeHtml(entryUrl) + '" title="' + escapeHtml(entry.displayPath) + '"></iframe>';
        return;
      }

      if (entry.kind === 'binary') {
        state.peekRawText = null;
        state.peekEntryKind = 'binary';
        filterEl.classList.add('hidden');
        bodyEl.innerHTML = '<div class="muted">Binary file (' + escapeHtml(entry.displayPath) + ', ' + escapeHtml(formatBytes(entry.uncompressedSize)) + ') — inline preview not supported.</div>';
        return;
      }

      bodyEl.innerHTML = '<div class="muted">Reading compressed entry…</div>';
      try {
        const res = await fetch(entryUrl, { cache: 'no-store' });
        if (!res.ok) {
          renderEmptyPeek('Failed to read archive entry (' + res.status + ').');
          return;
        }
        const text = await res.text();
        state.peekRawText = text;
        state.peekEntryKind = entry.kind;
        state.peekTruncated = res.headers.get('x-archive-entry-truncated') === '1';
        filterEl.value = '';
        filterEl.classList.remove('hidden');
        renderFilteredTextPeek();
      } catch {
        renderEmptyPeek('Network error loading archive entry.');
      }
    }

    async function refreshArchives(options = {}) {
      try {
        const url = '/api/archives?window=' + encodeURIComponent(state.archiveWindow)
          + '&scope=' + encodeURIComponent(state.archiveScope);
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        state.archivesData = data;

        const jobs = data.jobs || [];
        const existingJob = options.preserveSelection
          ? jobs.find((j) => j.jobUuid === state.selectedArchiveJobUuid)
          : null;

        if (existingJob) {
          const existingEntry = (existingJob.entries || []).find((e) => e.path === state.selectedArchiveEntryPath)
            || pickPreferredEntry(existingJob.entries);
          renderArchiveList();
          if (existingEntry && (!options.skipReloadEntry || existingEntry.path !== state.selectedArchiveEntryPath)) {
            await loadArchiveEntryPeek(existingJob.jobUuid, existingEntry.path);
          }
        } else if (jobs.length > 0) {
          const firstJob = jobs[0];
          const preferred = pickPreferredEntry(firstJob.entries);
          state.selectedArchiveJobUuid = firstJob.jobUuid;
          state.selectedArchiveEntryPath = preferred ? preferred.path : null;
          renderArchiveList();
          if (preferred) {
            await loadArchiveEntryPeek(firstJob.jobUuid, preferred.path);
          } else {
            renderEmptyPeek('Archive contains no previewable entries.');
          }
        } else {
          state.selectedArchiveJobUuid = null;
          state.selectedArchiveEntryPath = null;
          renderArchiveList();
        }
      } catch {
        // retry on manual refresh or next switch
      }
    }

    async function openArchiveForJob(jobUuid) {
      const targetJob = state.data && state.data.jobs ? state.data.jobs.find((j) => j.jobUuid === jobUuid) : null;
      if (targetJob) {
        if (targetJob.status === 'ABORTED') {
          state.archiveScope = 'aborted';
        } else if (targetJob.status === 'DONE') {
          state.archiveScope = 'done';
        }
        state.archiveWindow = '5d';
        syncArchiveFilterControls();
      }
      state.selectedArchiveJobUuid = jobUuid;
      state.selectedArchiveEntryPath = null;
      setActiveView('archives', { preserveSelection: true });
    }

    function syncArchiveFilterControls() {
      for (const btn of document.querySelectorAll('#archive-scope-tabs .tab')) {
        btn.classList.toggle('active', btn.dataset.scope === state.archiveScope);
      }
      for (const btn of document.querySelectorAll('#archive-window-tabs .tab')) {
        btn.classList.toggle('active', btn.dataset.window === state.archiveWindow);
      }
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
      const peekBtn = document.getElementById('detail-peek-archive');
      const canPeekArchive = Boolean(job.archiveFilename) || job.status === 'DONE' || job.status === 'ABORTED';
      peekBtn.classList.toggle('hidden', !canPeekArchive);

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
        if (state.view === 'archives') {
          await refreshArchives({ preserveSelection: true, skipReloadEntry: true });
        }
      } catch {
        // retry next tick
      }
    }

    document.getElementById('view-tabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.nav-tab[data-view]');
      if (!btn) return;
      setActiveView(btn.dataset.view);
    });

    document.getElementById('archive-scope-tabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.tab[data-scope]');
      if (!btn) return;
      state.archiveScope = btn.dataset.scope || 'done';
      syncArchiveFilterControls();
      refreshArchives({ preserveSelection: false });
    });

    document.getElementById('archive-window-tabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.tab[data-window]');
      if (!btn) return;
      state.archiveWindow = btn.dataset.window || '24h';
      syncArchiveFilterControls();
      refreshArchives({ preserveSelection: false });
    });

    document.getElementById('open-archive-drawer').addEventListener('click', () => {
      setArchiveDrawerOpen(true);
    });

    document.getElementById('close-archive-drawer').addEventListener('click', () => {
      setArchiveDrawerOpen(false);
    });

    document.getElementById('archive-backdrop').addEventListener('click', () => {
      setArchiveDrawerOpen(false);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        setArchiveDrawerOpen(false);
      }
    });

    document.getElementById('peek-prev-btn').addEventListener('click', () => stepArchiveEntry(-1));
    document.getElementById('peek-next-btn').addEventListener('click', () => stepArchiveEntry(1));

    document.getElementById('mobile-file-strip').addEventListener('click', (e) => {
      const pill = e.target.closest('.strip-pill[data-entry-path]');
      if (!pill) return;
      loadArchiveEntryPeek(pill.dataset.jobUuid, pill.dataset.entryPath);
    });

    document.getElementById('archive-job-list').addEventListener('click', (e) => {
      const entryBtn = e.target.closest('.archive-entry-btn[data-entry-path]');
      if (entryBtn) {
        setArchiveDrawerOpen(false);
        loadArchiveEntryPeek(entryBtn.dataset.jobUuid, entryBtn.dataset.entryPath);
        return;
      }
      const jobBtn = e.target.closest('.archive-job-head[data-select-job]');
      if (jobBtn && state.archivesData && state.archivesData.jobs) {
        const jobUuid = jobBtn.dataset.selectJob;
        const job = state.archivesData.jobs.find((j) => j.jobUuid === jobUuid);
        if (!job) return;
        state.selectedArchiveJobUuid = jobUuid;
        const preferred = pickPreferredEntry(job.entries);
        state.selectedArchiveEntryPath = preferred ? preferred.path : null;
        renderArchiveList();
        if (preferred) {
          loadArchiveEntryPeek(jobUuid, preferred.path);
        } else {
          renderEmptyPeek('Archive contains no previewable entries.');
        }
      }
    });

    document.getElementById('peek-filter-input').addEventListener('input', () => {
      if (state.peekRawText !== null) {
        renderFilteredTextPeek();
      }
    });

    document.getElementById('detail-peek-archive').addEventListener('click', () => {
      if (state.selectedId) {
        openArchiveForJob(state.selectedId);
      }
    });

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
      for (const t of document.querySelectorAll('#filter-tabs .tab')) {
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

    if (window.location.hash === '#archives') {
      setActiveView('archives', { updateHash: false });
    }

    refreshStatus();
    state.timer = setInterval(() => {
      if (state.polling) refreshStatus();
    }, 5000);
  </script>
</body>
</html>
`;
}
