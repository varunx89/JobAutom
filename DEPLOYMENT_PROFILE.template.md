# JobAutom Deployment Profile Template

> **Status:** UNSET / TBD (To Be Determined)  
> **Notice:** This deployment profile defines the host environment, operating system, process supervisor, runtime paths, service endpoints, and resource budgets for JobAutom. All values in this template are intentionally set to `TBD`. This profile must be completed and validated only after the deployment target machine and infrastructure have been selected by the system owner.

---

## 1. Host Target & Infrastructure Identity

| Parameter | Configuration Key | Configured Value | Description / Options |
| :--- | :--- | :--- | :--- |
| **Hosting Location** | `HOST_ENVIRONMENT_TYPE` | `TBD` | `bare_metal` \| `cloud_vm` \| `local_workstation` \| `container` |
| **Hardware / Instance Type** | `HOST_MACHINE_MODEL` | `TBD` | e.g. Virtual machine instance type or physical hardware model |
| **Operating System** | `HOST_OS_FLAVOR` | `TBD` | e.g. Linux (Debian, Ubuntu, Alpine, RHEL), macOS, etc. |
| **OS Kernel / Version** | `HOST_KERNEL_VERSION` | `TBD` | Target kernel release (e.g. Linux 6.x) |
| **CPU Architecture** | `HOST_CPU_ARCH` | `TBD` | `x86_64` \| `arm64` \| `aarch64` |
| **Total Physical RAM** | `HOST_TOTAL_RAM_MB` | `TBD` | Total installed memory in megabytes |
| **Total Available Storage** | `HOST_TOTAL_DISK_MB` | `TBD` | Usable filesystem capacity on application volume |
| **Power & Thermal Sensors** | `HOST_SENSORS_SUPPORTED`| `TBD` | `true` (if hardware exposes thermal/battery sysfs) \| `false` |

---

## 2. Storage Roots & Configurable Filesystem Layout

All application paths in JobAutom are resolved relative to these environment variables:

| Path Parameter | Environment Variable | Default Logical Relative Path | Deployment Concrete Path |
| :--- | :--- | :--- | :--- |
| **Application Base Root** | `JOBAUTOM_ROOT` | `.` | `TBD` |
| **Durable State & Queue DB** | `JOBAUTOM_DATA_DIR` | `${JOBAUTOM_ROOT}/data` | `TBD` |
| **Ephemeral Workspaces Root** | `JOBAUTOM_WORKSPACE_ROOT` | `${JOBAUTOM_ROOT}/workspaces` | `TBD` |
| **Final Applied Archives** | `JOBAUTOM_ARCHIVE_DIR` | `${JOBAUTOM_ROOT}/appliedData` | `TBD` |
| **Master Resume Store** | `JOBAUTOM_RESUMES_DIR` | `${JOBAUTOM_ROOT}/master_resumes` | `TBD` |
| **System Configurations** | `JOBAUTOM_CONFIG_DIR` | `${JOBAUTOM_ROOT}/config` | `TBD` |

---

## 3. Process Supervision & Worker Lifecycle

JobAutom requires a long-running supervisor to manage worker process restarts, health pings, and crash recovery. The core architecture is supervisor-agnostic.

| Supervisor Parameter | Configuration Key | Configured Value | Example Adapters |
| :--- | :--- | :--- | :--- |
| **Supervisor Engine** | `PROCESS_SUPERVISOR_TYPE` | `TBD` | `systemd` \| `pm2` \| `docker_compose` \| `supervisord` \| `manual_cli` |
| **Service / Unit Name** | `WORKER_SERVICE_NAME` | `TBD` | e.g. `jobautom-worker` |
| **User Identity** | `WORKER_EXEC_USER` | `TBD` | Dedicated unprivileged operating system user |
| **Process Tree Isolation** | `ISOLATION_ADAPTER_TYPE` | `TBD` | `posix_pgid` \| `linux_cgroups` \| `container_ns` |
| **Restart Policy** | `WORKER_RESTART_POLICY` | `TBD` | `on-failure` \| `always` (max 5 retries / min) |

---

## 4. `antigravity-cli` (`agy-cli`) Runtime Binding

| Parameter | Configuration Key | Configured Value | Description |
| :--- | :--- | :--- | :--- |
| **CLI Executable Path** | `ANTIGRAVITY_CLI_PATH` | `TBD` | Absolute path to `agy` or container invocation command |
| **CLI Launch Adapter** | `AGY_LAUNCH_ADAPTER` | `TBD` | `subprocess_stdio` \| `ipc_pipe` \| `mcp_daemon` |
| **Default Model Tier** | `AGY_DEFAULT_MODEL` | `TBD` | Model reasoning tier configured for the agent session |
| **Invocation Arguments** | `AGY_EXTRA_FLAGS` | `TBD` | Additional deployment-specific CLI flags |
| **Session Hard Timeout** | `AGY_SESSION_TIMEOUT_SEC` | `TBD` | Default 600s (configurable per host budget) |

---

## 5. Local Agentic Skills & Endpoint Bindings

All three named agentic skills are connected via configurable network/IPC endpoints:

### 5.1 `browser-daemon` (Headless Chromium via CDP)
* **Connection Protocol**: Chrome DevTools Protocol (`CDP`) over WebSocket.
* **CDP Endpoint URL**: `BROWSER_CDP_ENDPOINT=TBD` (e.g. `http://127.0.0.1:9222` or `ws://127.0.0.1:9222/devtools/browser/...`)
* **Browser Mode**: Shared managed headless Chromium instance with target tab isolation.
* **Viewport Dimensions**: `BROWSER_VIEWPORT_WIDTH=1920`, `BROWSER_VIEWPORT_HEIGHT=1080`.
* **Tab Idle Timeout**: `BROWSER_TAB_TIMEOUT_SEC=TBD`.

### 5.2 `agenticleaf` (LaTeX Engine & Resume Editor)
* **Connection Protocol**: Native Model Context Protocol (`MCP`) / REST API.
* **Service Endpoint**: `AGENTICLEAF_ENDPOINT=TBD` (e.g. `http://127.0.0.1:3013` or local MCP pipe).
* **Compiler Binary**: `TECTONIC_BIN_PATH=TBD` (e.g. `tectonic` in system `$PATH`).
* **Max Repair Cycles**: `LATEX_MAX_REPAIR_CYCLES=2`.

### 5.3 `google-forms`
* **Connection Protocol**: Invoked as a specialized CDP automation layer on top of `browser-daemon`.
* **Sanitization Level**: `GFORMS_INJECTION_DEFENSE_LEVEL=strict`.

---

## 6. Telemetry & Resource Budgets

| Parameter | Configuration Key | Configured Value | Graceful Behavior if Unavailable |
| :--- | :--- | :--- | :--- |
| **Telemetry Provider** | `RESOURCE_TELEMETRY_PROVIDER` | `TBD` | `procfs_linux` \| `os_module_node` \| `http_daemon` \| `disabled` |
| **Telemetry Endpoint** | `TELEMETRY_ENDPOINT_URL` | `TBD` | If `http_daemon`, URL (optional; disabled by default) |
| **Memory Floor (Free RAM)** | `MIN_FREE_RAM_MB` | `TBD` | If unmeasurable, logged as `unknown`; bypassed |
| **Worker RSS Ceiling** | `MAX_WORKER_RSS_MB` | `TBD` | Enforced via OS process polling if supported |
| **Thermal Ceiling (SoC Temp)** | `MAX_SOC_TEMP_CELSIUS` | `TBD` | Ignored if thermal sensors unsupported on host |
| **Thermal Check Interval** | `THERMAL_POLL_INTERVAL_SEC` | `TBD` | Periodic hardware check cadence |

---

## 7. External Messaging & Solver Governance

| Parameter | Configuration Key | Configured Value | Description |
| :--- | :--- | :--- | :--- |
| **Ingestion Bot Token** | `TELEGRAM_INGESTION_BOT_TOKEN` | `TBD` | Secret token acquired from `@BotFather` |
| **Solver Bot Token** | `TELEGRAM_SOLVER_BOT_TOKEN` | `TBD` | Dedicated secret token for Solver Group |
| **Primary Job Group ID** | `TELEGRAM_PRIMARY_CHAT_ID` | `TBD` | Telegram Chat ID of monitored job channel |
| **Solver Admin Group ID** | `TELEGRAM_SOLVER_CHAT_ID` | `TBD` | Private Admin Group ID for human verification |
| **Admin Whitelist IDs** | `ADMIN_USER_IDS` | `TBD` | JSON array of authorized Telegram User IDs |

---

## 8. Data Privacy & Model Provider Egress

| Data Destination | Transmission Protocol | Payload Content | Privacy & Encryption Guarantees |
| :--- | :--- | :--- | :--- |
| **LLM Model Provider** | HTTPS API (`TBD Provider`) | Normalized JD text, candidate resume text | Dependent on configured provider privacy policy; review before deploy. |
| **Telegram API** | HTTPS / MTProto API | Status updates, verification screenshots | In-transit client-to-server encryption; sensitive PII masked in public group. |
| **Employer Target Form** | HTTPS (via browser-daemon) | Form fields, tailored PDF resume | End-to-end encrypted in transit to employer web server. |
| **Archive Sharing** | `TBD_SHARING_PROVIDER` | Final `.zip` application bundles | Optional (e.g. local ephemeral link or SCP); disabled by default. |

---

## 9. Deployment Validation Checklist

Before marking the deployment profile as `ACTIVE`, the deploying engineer must execute:

- [ ] Host OS, architecture, and storage mount points validated.
- [ ] Dedicated unprivileged execution user created and directory permissions verified (`0700` for workspaces and credentials).
- [ ] Process supervisor service unit installed and enabled.
- [ ] `antigravity-cli` installed, authenticated, and executable by worker user.
- [ ] Shared browser daemon running and CDP endpoint verified via `GET /json/version`.
- [ ] `agenticleaf` service or MCP connector verified with working LaTeX compiler.
- [ ] Telegram Bot tokens populated in secure environment store (never committed to repository).
- [ ] Database backup and retention schedule defined for `${JOBAUTOM_DATA_DIR}` and `${JOBAUTOM_ARCHIVE_DIR}`.
