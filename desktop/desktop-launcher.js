import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const GATEWAY_PORT = Number(process.env.PORT || 3080);
const OCCT_PORT = Number(process.env.OCCT_PORT || 3081);
const APP_URL = `http://127.0.0.1:${GATEWAY_PORT}/?desktop=1`;

const OCCT_ENTRY = path.join(ROOT_DIR, 'occt-sidecar', 'occt_server.js');
const GATEWAY_ENTRY = path.join(ROOT_DIR, 'server.js');

const managedChildren = [];
let shuttingDown = false;

function log(tag, message) {
  const ts = new Date().toISOString().slice(11, 23);
  console.log(`[${ts}] [${tag}] ${message}`);
}

function probeHttpJson(port, endpointPath, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path: endpointPath,
        agent: false,
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const ok = (res.statusCode || 500) >= 200 && (res.statusCode || 500) < 300;
          let json = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            // ignore
          }
          resolve({ ok, statusCode: res.statusCode, json });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'timeout' });
    });
    req.on('error', (err) => {
      resolve({ ok: false, error: err.message });
    });
  });
}

async function waitForHealth(label, port, endpointPath, maxWaitMs = 15000, intervalMs = 250) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const res = await probeHttpJson(port, endpointPath, 1000);
    if (res.ok) {
      log(label, `Ready on http://127.0.0.1:${port}${endpointPath}`);
      return res.json || { ok: true };
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  log(label, `Warning: health check did not complete within ${maxWaitMs}ms`);
  return null;
}

function spawnManagedNode(label, scriptPath, extraEnv = {}) {
  const child = spawn(process.execPath, [scriptPath], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  managedChildren.push({ label, proc: child });

  child.stdout.on('data', (buf) => {
    const lines = buf.toString('utf8').trim().split(/\r?\n/);
    for (const line of lines) {
      if (line.trim()) log(label, line);
    }
  });

  child.stderr.on('data', (buf) => {
    const lines = buf.toString('utf8').trim().split(/\r?\n/);
    for (const line of lines) {
      if (line.trim()) log(`${label}:ERR`, line);
    }
  });

  child.on('exit', (code, signal) => {
    if (!shuttingDown) {
      log(label, `Process exited (code=${code}, signal=${signal})`);
    }
  });

  return child;
}

function resolveNativeAppShellBinary() {
  const candidates = [
    {
      kind: 'edge',
      label: 'Microsoft Edge Native App Host',
      exe: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
    },
    {
      kind: 'edge',
      label: 'Microsoft Edge (x64) Native App Host',
      exe: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    },
    {
      kind: 'chrome',
      label: 'Google Chrome App Host',
      exe: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    },
    {
      kind: 'chrome',
      label: 'Google Chrome (x86) App Host',
      exe: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
    }
  ];

  for (const cand of candidates) {
    if (fs.existsSync(cand.exe)) {
      return cand;
    }
  }
  return null;
}

function shutdownAll(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('Supervisor', 'Shutting down StackingAssistant Desktop services...');

  for (const item of managedChildren) {
    const proc = item.proc;
    if (!proc || proc.killed || proc.exitCode !== null) continue;
    try {
      if (process.platform === 'win32' && proc.pid) {
        spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true
        });
      } else {
        proc.kill('SIGTERM');
      }
      log('Supervisor', `Terminated ${item.label} (PID ${proc.pid})`);
    } catch {
      // ignore cleanup error
    }
  }

  process.exitCode = exitCode;
  setTimeout(() => {
    process.exit(exitCode);
  }, 80).unref();
}

process.on('SIGINT', () => shutdownAll(0));
process.on('SIGTERM', () => shutdownAll(0));
process.on('SIGHUP', () => shutdownAll(0));

async function main() {
  const args = new Set(process.argv.slice(2));
  const smokeTestOnly = args.has('--smoke-test') || args.has('--no-window');

  console.log('======================================================================');
  console.log('  StackingAssistant Desktop v3.0 · 本地桌面进程宿主管家');
  console.log('  架构: Native App Window + Node IPC Gateway (3080) + OCCT B-Rep (3081)');
  console.log('======================================================================');

  // 1. Start or attach to OCCT B-Rep Geometry Sidecar (127.0.0.1:3081)
  const existingOcct = await probeHttpJson(OCCT_PORT, '/occt/health', 700);
  if (existingOcct.ok) {
    log('OCCT-Sidecar', `Attached to already running instance on port ${OCCT_PORT}`);
  } else if (fs.existsSync(OCCT_ENTRY)) {
    log('OCCT-Sidecar', `Spawning OpenCASCADE B-Rep sidecar (${OCCT_ENTRY})...`);
    spawnManagedNode('OCCT-Sidecar', OCCT_ENTRY, {
      PORT: String(OCCT_PORT),
      OCCT_PORT: String(OCCT_PORT)
    });
  } else {
    log('OCCT-Sidecar', `Notice: ${OCCT_ENTRY} not found yet; continuing gateway startup`);
  }

  // 2. Start or attach to Node Spatial Gateway (127.0.0.1:3080, STACKING_DESKTOP=1)
  const existingGateway = await probeHttpJson(GATEWAY_PORT, '/api/kernel-status', 700);
  if (existingGateway.ok) {
    log('Gateway', `Attached to already running instance on port ${GATEWAY_PORT}`);
  } else {
    log('Gateway', `Spawning StackingAssistant Node Gateway (${GATEWAY_ENTRY})...`);
    spawnManagedNode('Gateway', GATEWAY_ENTRY, {
      PORT: String(GATEWAY_PORT),
      OCCT_PORT: String(OCCT_PORT),
      STACKING_DESKTOP: '1'
    });
  }

  // 3. Poll health checks concurrently
  if (fs.existsSync(OCCT_ENTRY) && !existingOcct.ok) {
    await waitForHealth('OCCT-Sidecar', OCCT_PORT, '/occt/health', 18000, 250);
  }
  const kernelReady = await waitForHealth('Gateway', GATEWAY_PORT, '/api/kernel-status', 12000, 200);
  if (!kernelReady) {
    log('Supervisor', 'Fatal: Node Gateway failed to respond on port 3080.');
    shutdownAll(1);
    return;
  }

  if (smokeTestOnly) {
    log('Supervisor', 'Smoke test succeeded (Gateway + Kernel status verified). Exiting cleanly.');
    shutdownAll(0);
    return;
  }

  // 4. Launch borderless native Windows Desktop App Shell
  const shellBin = resolveNativeAppShellBinary();
  if (shellBin) {
    const profileDir = path.join(os.tmpdir(), 'StackingAssistantDesktop_v3_Profile');
    fs.mkdirSync(profileDir, { recursive: true });

    const appArgs = [
      `--app=${APP_URL}`,
      '--window-size=1680,960',
      '--new-window',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate,msEdgeSidebarV2'
    ];

    log('DesktopUI', `Launching ${shellBin.label}: ${APP_URL}`);
    const launchTs = Date.now();
    const uiProc = spawn(shellBin.exe, appArgs, {
      cwd: ROOT_DIR,
      stdio: 'ignore',
      windowsHide: false
    });

    uiProc.on('exit', () => {
      const aliveMs = Date.now() - launchTs;
      if (aliveMs < 1500) {
        // Browser delegated window to an existing broker PID; keep sidecars alive until Ctrl+C
        log(
          'DesktopUI',
          'App window delegated to active desktop broker session. Press Ctrl+C in console to stop background services.'
        );
        return;
      }
      log('DesktopUI', 'Desktop window closed by architect.');
      shutdownAll(0);
    });
  } else {
    log('DesktopUI', `Opening default Windows handler for ${APP_URL} (Press Ctrl+C to stop services)`);
    spawn('cmd.exe', ['/c', 'start', '', APP_URL], {
      cwd: ROOT_DIR,
      detached: true,
      stdio: 'ignore'
    }).unref();
  }
}

main().catch((err) => {
  console.error('[Desktop Launcher Fatal]', err);
  shutdownAll(1);
});
