import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectLocalCreo, prepareJumpToCreo, mm3 } from './creo-bridge/creo_bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3080);
const OCCT_HOST = process.env.OCCT_HOST || '127.0.0.1';
const OCCT_PORT = Number(process.env.OCCT_PORT || 3081);

const DATA_DIR = path.join(__dirname, 'data');
const SCHEMES_DIR = path.join(DATA_DIR, 'schemes');
const SUBSYSTEMS_DIR = path.join(DATA_DIR, 'subsystems');
const MODELS_DIR = path.join(DATA_DIR, 'models');
const BREP_DIR = path.join(DATA_DIR, 'brep');
const CONTRACTS_DIR = path.join(DATA_DIR, 'contracts');
const PUBLIC_DIR = path.join(__dirname, 'public');
const NODE_MODULES_DIR = path.join(__dirname, 'node_modules');

for (const dir of [
  DATA_DIR,
  SCHEMES_DIR,
  SUBSYSTEMS_DIR,
  MODELS_DIR,
  BREP_DIR,
  CONTRACTS_DIR,
  PUBLIC_DIR
]) {
  fs.mkdirSync(dir, { recursive: true });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.stl': 'model/stl',
  '.step': 'application/step',
  '.stp': 'application/step',
  '.iges': 'model/iges',
  '.igs': 'model/iges',
  '.brep': 'application/octet-stream',
  '.csv': 'text/csv; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};

// Active SSE clients for live file-watcher hot reload
const sseClients = new Set();
let ignoreSubsystemWatchUntil = 0;
const suppressedModelFiles = new Map();
const suppressedBrepFiles = new Map();

function broadcastSSE(event, payload) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(msg);
    } catch {
      sseClients.delete(res);
    }
  }
}

/**
 * Direct low-latency HTTP JSON client to OpenCASCADE Geometry Sidecar (127.0.0.1:3081).
 * Uses node:http directly to bypass system HTTP_PROXY interference on localhost IPC.
 */
function callOcctSidecar(method, endpointPath, bodyObj = null, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const payloadBuf = bodyObj !== null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const headers = {
      Accept: 'application/json'
    };
    if (payloadBuf) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = payloadBuf.length;
    }

    const req = http.request(
      {
        hostname: OCCT_HOST,
        port: OCCT_PORT,
        path: endpointPath,
        method,
        headers
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data = {};
          try {
            data = raw ? JSON.parse(raw) : {};
          } catch {
            data = { ok: false, raw };
          }
          resolve({ statusCode: res.statusCode || 200, data });
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`OCCT sidecar request timed out after ${timeoutMs}ms (${endpointPath})`));
    });

    req.on('error', (err) => reject(err));

    if (payloadBuf) {
      req.write(payloadBuf);
    }
    req.end();
  });
}

// Watch subsystems, models, and B-Rep STEP folders for external CAD/editor file updates
const watchDebounce = new Map();

function setupWatcher(dir, kind) {
  try {
    fs.watch(dir, (eventType, filename) => {
      if (!filename) return;
      const lowerName = filename.toLowerCase();

      if (kind === 'subsystem') {
        if (Date.now() < ignoreSubsystemWatchUntil) return;
        if (!lowerName.endsWith('.json')) return;
      } else if (kind === 'model') {
        if (!/\.(stl|glb|gltf)$/i.test(filename)) return;
        const suppressUntil = suppressedModelFiles.get(lowerName) || 0;
        if (Date.now() < suppressUntil) return;
      } else if (kind === 'brep') {
        if (!/\.(step|stp|iges|igs|brep)$/i.test(filename)) return;
        const suppressUntil = suppressedBrepFiles.get(lowerName) || 0;
        if (Date.now() < suppressUntil) return;
      }

      const debounceMs = kind === 'brep' ? 220 : 180;
      const key = `${kind}:${lowerName}`;
      if (watchDebounce.has(key)) clearTimeout(watchDebounce.get(key));

      watchDebounce.set(
        key,
        setTimeout(async () => {
          watchDebounce.delete(key);
          const fullPath = path.join(dir, filename);
          if (!fs.existsSync(fullPath)) return;

          if (kind === 'subsystem') {
            try {
              const raw = await fsp.readFile(fullPath, 'utf8');
              const data = JSON.parse(raw);
              broadcastSSE('subsystem_update', {
                filename,
                data,
                timestamp: new Date().toISOString()
              });
            } catch (err) {
              console.error('[Watcher] JSON parse skipped:', filename, err.message);
            }
          } else if (kind === 'model') {
            const suppressUntil = suppressedModelFiles.get(lowerName) || 0;
            if (Date.now() < suppressUntil) return;
            broadcastSSE('model_added', {
              filename,
              url: `/models/${encodeURIComponent(filename)}`,
              timestamp: new Date().toISOString()
            });
          } else if (kind === 'brep') {
            try {
              let stat = await fsp.stat(fullPath);
              if (stat.size === 0) {
                // Allow atomic flush completion on Windows two-phase writes
                await new Promise((r) => setTimeout(r, 120));
                if (!fs.existsSync(fullPath)) return;
                stat = await fsp.stat(fullPath);
                if (stat.size === 0) return;
              }

              const ext = path.extname(filename);
              const baseName = path.basename(filename, ext);
              const glbFilename = `${baseName}.glb`;
              const outputGlbPath = path.join(MODELS_DIR, glbFilename);

              // Suppress raw model_added so client receives the authoritative brep_hot_reload event
              suppressedModelFiles.set(glbFilename.toLowerCase(), Date.now() + 2500);

              const { statusCode, data: conv } = await callOcctSidecar(
                'POST',
                '/occt/convert-step',
                {
                  stepPath: fullPath,
                  outputGlbPath,
                  shapeKey: filename,
                  linearDeflection: 0.015
                },
                30000
              );

              if (statusCode >= 200 && statusCode < 300 && conv.ok !== false) {
                const payload = {
                  stepFilename: filename,
                  code: baseName.toUpperCase(),
                  glbFilename,
                  glbUrl: `/models/${encodeURIComponent(baseName + '.glb')}?t=${Date.now()}`,
                  size_mm: conv.size_mm || null,
                  triangles: conv.triangles ?? null,
                  elapsedMs: conv.elapsedMs ?? null,
                  timestamp: new Date().toISOString()
                };
                console.log(
                  `[B-Rep Save-to-Reload] Regenerated ${glbFilename} from ${filename} (${payload.triangles ?? '?'} tris)`
                );
                broadcastSSE('brep_hot_reload', payload);
              } else {
                console.warn('[B-Rep Watcher] OCCT convert-step returned non-OK:', conv);
              }
            } catch (err) {
              console.error('[B-Rep Watcher] Save-to-Reload conversion failed:', filename, err.message);
            }
          }
        }, debounceMs)
      );
    });
  } catch (err) {
    console.warn(`[Watcher] Failed watching ${dir}:`, err.message);
  }
}

setupWatcher(SUBSYSTEMS_DIR, 'subsystem');
setupWatcher(MODELS_DIR, 'model');
setupWatcher(BREP_DIR, 'brep');

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(obj, null, 2));
}

function readBodyBuffer(req, maxBytes = 80 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readBodyJson(req) {
  const buf = await readBodyBuffer(req);
  return JSON.parse(buf.toString('utf8') || '{}');
}

function safeId(str) {
  return (
    String(str || '')
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '-')
      .replace(/-+/g, '-')
      .slice(0, 64) || `scheme-${Date.now()}`
  );
}

function build4x4Matrix(cx, cy, z0, rotZDeg) {
  const rad = ((Number(rotZDeg) || 0) * Math.PI) / 180;
  const c = Number(Math.cos(rad).toFixed(6));
  const s = Number(Math.sin(rad).toFixed(6));
  return [
    [c, -s, 0, mm3(cx)],
    [s,  c, 0, mm3(cy)],
    [0,  0, 1, mm3(z0)],
    [0,  0, 0, 1]
  ];
}

function formatKeepoutContractItem(k, idx) {
  const rawCode = String(k.code || k.id || `KEEPOUT_${idx + 1}`)
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_');
  const csys = k.csys || `CSYS_${rawCode}`;
  const cx = mm3(k.cx ?? k.pose?.cx_mm, 0);
  const cy = mm3(k.cy ?? k.pose?.cy_mm, 0);
  const z0 = mm3(k.z0 ?? k.pose?.z0_mm, 0);
  const rotZ = mm3(k.rotZ ?? k.pose?.rotZ_deg, 0);
  const l = mm3(k.l ?? k.length ?? k.cutoutEnvelope_mm?.length, 8.0);
  const w = mm3(k.w ?? k.width ?? k.cutoutEnvelope_mm?.width, 6.0);
  const h = mm3(k.h ?? k.height ?? k.depth ?? k.cutoutEnvelope_mm?.height, 0.5);
  const margin = mm3(k.margin ?? k.tolerance ?? 0.05, 0.05);

  return {
    id: k.id || `keepout_${idx + 1}`,
    code: rawCode,
    name: k.name || k.label || `中框预留/避让槽 #${idx + 1}`,
    kind: k.kind || k.type || 'midframe_cutout',
    targetHost: k.targetHost || 'MIDFRAME_SKELETON.prt',
    csys,
    skeletonTarget: `Top_Skeleton.prt::${csys}`,
    pose: {
      cx_mm: cx,
      cy_mm: cy,
      z0_mm: z0,
      rotZ_deg: rotZ
    },
    transformMatrix4x4: build4x4Matrix(cx, cy, z0, rotZ),
    cutoutEnvelope_mm: {
      length: l,
      width: w,
      height: h,
      tolerance_mm: margin
    },
    note: k.note || ''
  };
}

async function serveStaticFile(res, baseDir, relPath) {
  const safeRel = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
  let targetPath = path.join(baseDir, safeRel);
  if (!targetPath.startsWith(baseDir)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const stat = await fsp.stat(targetPath);
    if (stat.isDirectory()) {
      targetPath = path.join(targetPath, 'index.html');
    }
    const ext = path.extname(targetPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const content = await fsp.readFile(targetPath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': baseDir === NODE_MODULES_DIR ? 'public, max-age=3600' : 'no-cache'
    });
    res.end(content);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(urlObj.pathname);

    // 1. SSE Live Hot-Reload Stream
    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      res.write(
        `event: connected\ndata: ${JSON.stringify({
          status: 'watching',
          desktopMode: process.env.STACKING_DESKTOP === '1',
          dataDir: DATA_DIR,
          brepDir: BREP_DIR
        })}\n\n`
      );
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // 2. GET /api/kernel-status (Node Gateway + OCCT B-Rep Sidecar + Local Creo Bridge)
    if (req.method === 'GET' && pathname === '/api/kernel-status') {
      let occtSidecar;
      try {
        const { statusCode, data } = await callOcctSidecar('GET', '/occt/health', null, 1500);
        occtSidecar =
          statusCode >= 200 && statusCode < 300
            ? { online: true, ...data }
            : { ok: false, online: false, statusCode, ...data };
      } catch (err) {
        occtSidecar = {
          ok: false,
          online: false,
          status: 'offline',
          endpoint: `http://${OCCT_HOST}:${OCCT_PORT}/occt/health`,
          error: err.message
        };
      }

      const creoInfo = detectLocalCreo();
      sendJson(res, 200, {
        ok: true,
        nodeGateway: true,
        desktopMode: process.env.STACKING_DESKTOP === '1',
        occtSidecar,
        creoBridge: creoInfo
      });
      return;
    }

    // 3. GET /api/catalog (Standard templates + local 3D mesh files + B-Rep STEP library)
    if (req.method === 'GET' && pathname === '/api/catalog') {
      const catalogRaw = await fsp.readFile(path.join(DATA_DIR, 'catalog.json'), 'utf8');
      const catalog = JSON.parse(catalogRaw);
      const modelFiles = (await fsp.readdir(MODELS_DIR))
        .filter((f) => /\.(stl|glb|gltf)$/i.test(f))
        .map((f) => ({
          filename: f,
          ext: path.extname(f).toLowerCase().slice(1),
          url: `/models/${encodeURIComponent(f)}`
        }));

      const brepModels = (await fsp.readdir(BREP_DIR))
        .filter((f) => /\.(step|stp|iges|igs|brep)$/i.test(f))
        .map((f) => {
          const ext = path.extname(f);
          const baseName = path.basename(f, ext);
          const glbName = `${baseName}.glb`;
          const hasGlb = fs.existsSync(path.join(MODELS_DIR, glbName));
          return {
            filename: f,
            code: baseName.toUpperCase(),
            ext: ext.toLowerCase().slice(1),
            url: `/brep/${encodeURIComponent(f)}`,
            glbFilename: hasGlb ? glbName : null,
            glbUrl: hasGlb ? `/models/${encodeURIComponent(glbName)}` : null
          };
        });

      let bomTemplates = { defaultTemplateId: 'flagship-bar-10', templates: [] };
      const bomPath = path.join(DATA_DIR, 'bom_templates.json');
      if (fs.existsSync(bomPath)) {
        try {
          bomTemplates = JSON.parse(await fsp.readFile(bomPath, 'utf8'));
        } catch {
          // ignore malformed bom_templates.json
        }
      }

      sendJson(res, 200, {
        ...catalog,
        bomTemplates,
        localModels: modelFiles,
        brepModels,
        isDesktopHost: process.env.STACKING_DESKTOP === '1',
        dataDir: DATA_DIR,
        brepDir: BREP_DIR
      });
      return;
    }

    // 3b. GET & POST /api/bom-templates (Read or save custom Stacking BOM Completeness Templates)
    if (pathname === '/api/bom-templates' && (req.method === 'GET' || req.method === 'POST')) {
      const bomPath = path.join(DATA_DIR, 'bom_templates.json');
      let store = { defaultTemplateId: 'flagship-bar-10', templates: [] };
      if (fs.existsSync(bomPath)) {
        try {
          store = JSON.parse(await fsp.readFile(bomPath, 'utf8'));
        } catch {
          // fallback
        }
      }
      if (req.method === 'GET') {
        sendJson(res, 200, store);
        return;
      }
      const body = await readBodyJson(req);
      const tplId = safeId(body.id || `bom-tpl-${Date.now().toString(36)}`);
      const newTpl = {
        id: tplId,
        name: String(body.name || `自定义堆叠清单 (${new Date().toLocaleDateString()})`),
        description: String(body.description || '由当前装配方案提取保存的自定义模组齐套核查模板'),
        items: Array.isArray(body.items) ? body.items : []
      };
      const idx = store.templates.findIndex((t) => t.id === tplId);
      if (idx >= 0) store.templates[idx] = newTpl;
      else store.templates.push(newTpl);
      await fsp.writeFile(bomPath, JSON.stringify(store, null, 2), 'utf8');
      sendJson(res, 200, { ok: true, template: newTpl, store });
      return;
    }

    // 3c. GET & POST /api/projects (Manage Projects -> each Project owns multiple Schemes)
    if (pathname === '/api/projects' && (req.method === 'GET' || req.method === 'POST')) {
      const projectsPath = path.join(DATA_DIR, 'projects.json');
      let store = {
        defaultProjectId: 'proj_flagship_2026',
        projects: [
          {
            id: 'proj_flagship_2026',
            name: 'Project-Slim 旗舰机项目',
            description: '默认旗舰直板机 & Mate60 星环四曲方案集',
            phoneSpec: {
              length: 151.0,
              width: 75.6,
              thickness: 8.3,
              wallThickness: 1.8,
              cornerRadius: 11.5,
              backCoverThickness: 0.7,
              screenStackThickness: 1.1
            },
            defaultBomTemplateId: 'flagship-bar-10',
            createdAt: new Date().toISOString()
          }
        ]
      };
      if (fs.existsSync(projectsPath)) {
        try {
          store = JSON.parse(await fsp.readFile(projectsPath, 'utf8'));
        } catch {
          // fallback
        }
      }

      if (req.method === 'GET') {
        sendJson(res, 200, store);
        return;
      }

      const body = await readBodyJson(req);
      const projId = safeId(body.id || `proj_${Date.now().toString(36)}`);
      const spec = body.phoneSpec || {};
      const phoneSpec = {
        length: Number(spec.length) || 160.0,
        width: Number(spec.width) || 76.0,
        thickness: Number(spec.thickness) || 8.2,
        wallThickness: Number(spec.wallThickness) || 1.6,
        cornerRadius: Number(spec.cornerRadius) || 10.5,
        backCoverThickness: Number(spec.backCoverThickness) || 0.7,
        screenStackThickness: Number(spec.screenStackThickness) || 1.1
      };

      const resolvedIdConstraint = body.idConstraint || body.initialIdConstraint || body.topSkeleton?.idConstraint || null;
      const newProject = {
        id: projId,
        name: String(body.name || `新手机项目 ${store.projects.length + 1}`).trim(),
        description: String(body.description || '').trim(),
        phoneSpec,
        topSkeleton: body.topSkeleton || {
          sourceType: resolvedIdConstraint ? 'imported_or_preset' : 'parametric',
          sourceFile: resolvedIdConstraint?.stepFile || null,
          label: resolvedIdConstraint?.label || '项目 Top Skeleton',
          idConstraint: resolvedIdConstraint
        },
        defaultBomTemplateId: body.defaultBomTemplateId || 'flagship-bar-10',
        createdAt: new Date().toISOString()
      };

      const existingIdx = store.projects.findIndex((p) => p.id === projId);
      if (existingIdx >= 0) store.projects[existingIdx] = newProject;
      else store.projects.push(newProject);
      await fsp.writeFile(projectsPath, JSON.stringify(store, null, 2), 'utf8');

      // Automatically create the project's initial scheme inheriting the project's Top Skeleton & ID constraints
      const initialSchemeId = safeId(`${projId}_s1_${Date.now().toString(36)}`);
      const initialComponents = Array.isArray(body.initialComponents) ? body.initialComponents : [];
      const initialScheme = {
        id: initialSchemeId,
        projectId: projId,
        name: String(body.initialSchemeName || '方案1：初始基线架构').trim(),
        baselineVersion: 'v1.0',
        updatedAt: new Date().toISOString(),
        phoneSpec,
        ...(resolvedIdConstraint ? { idConstraint: resolvedIdConstraint } : {}),
        keepouts: Array.isArray(body.initialKeepouts) ? body.initialKeepouts : [],
        midframe: null, // 中框需等主要器件摆放完成之后再生成
        components: initialComponents
      };
      await fsp.writeFile(
        path.join(SCHEMES_DIR, `${initialSchemeId}.json`),
        JSON.stringify(initialScheme, null, 2),
        'utf8'
      );

      sendJson(res, 200, {
        ok: true,
        project: newProject,
        initialScheme,
        store
      });
      return;
    }

    // 3d. POST /api/projects/update-skeleton (Update active project's Top Skeleton from imported STEP/JSON)
    if (req.method === 'POST' && pathname === '/api/projects/update-skeleton') {
      const body = await readBodyJson(req);
      const projId = safeId(body.projectId || 'proj_flagship_2026');
      const projectsPath = path.join(DATA_DIR, 'projects.json');
      if (!fs.existsSync(projectsPath)) {
        sendJson(res, 404, { ok: false, error: 'projects.json 不存在' });
        return;
      }
      const store = JSON.parse(await fsp.readFile(projectsPath, 'utf8'));
      const proj = (store.projects || []).find((p) => p.id === projId);
      if (!proj) {
        sendJson(res, 404, { ok: false, error: `项目 ${projId} 不存在` });
        return;
      }
      if (body.phoneSpec) proj.phoneSpec = body.phoneSpec;
      proj.topSkeleton = {
        sourceType: body.sourceType || 'imported',
        sourceFile: body.sourceFile || null,
        label: body.label || '已导入 Top Skeleton',
        idConstraint: body.idConstraint || null,
        updatedAt: new Date().toISOString()
      };
      await fsp.writeFile(projectsPath, JSON.stringify(store, null, 2), 'utf8');
      sendJson(res, 200, { ok: true, project: proj, store });
      return;
    }

    // 4. GET /api/schemes (List all local stacking schemes, optionally filtered by ?projectId=...)
    if (req.method === 'GET' && pathname === '/api/schemes') {
      const filterProjectId = urlObj.searchParams.get('projectId') || '';
      const files = (await fsp.readdir(SCHEMES_DIR)).filter((f) => f.endsWith('.json'));
      const list = [];
      for (const file of files) {
        try {
          const raw = await fsp.readFile(path.join(SCHEMES_DIR, file), 'utf8');
          const s = JSON.parse(raw);
          const pid = s.projectId || 'proj_flagship_2026';
          if (filterProjectId && pid !== filterProjectId) continue;
          list.push({
            id: s.id || path.basename(file, '.json'),
            projectId: pid,
            name: s.name || file,
            baselineVersion: s.baselineVersion || 'v1.0',
            updatedAt: s.updatedAt || null,
            componentCount: Array.isArray(s.components) ? s.components.length : 0,
            keepoutCount: Array.isArray(s.keepouts) ? s.keepouts.length : 0
          });
        } catch {
          // ignore invalid json
        }
      }
      list.sort((a, b) => a.id.localeCompare(b.id));
      sendJson(res, 200, { schemes: list });
      return;
    }

    // 5. GET /api/schemes/:id
    if (req.method === 'GET' && pathname.startsWith('/api/schemes/')) {
      const id = safeId(pathname.slice('/api/schemes/'.length));
      const filePath = path.join(SCHEMES_DIR, `${id}.json`);
      if (!fs.existsSync(filePath)) {
        sendJson(res, 404, { error: '方案不存在' });
        return;
      }
      const raw = await fsp.readFile(filePath, 'utf8');
      sendJson(res, 200, JSON.parse(raw));
      return;
    }

    // 6. POST /api/schemes & PUT /api/schemes/:id (Save or branch scheme to local disk, preserving keepouts)
    if (
      (req.method === 'POST' && pathname === '/api/schemes') ||
      (req.method === 'PUT' && pathname.startsWith('/api/schemes/'))
    ) {
      const body = await readBodyJson(req);
      const pathId = req.method === 'PUT' ? pathname.slice('/api/schemes/'.length) : '';
      const id = safeId(pathId || body.id || `scheme-${Date.now()}`);
      const payload = {
        ...body,
        id,
        updatedAt: new Date().toISOString()
      };
      const filePath = path.join(SCHEMES_DIR, `${id}.json`);
      await fsp.writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8');
      sendJson(res, 200, { ok: true, id, savedPath: filePath, scheme: payload });
      return;
    }

    // 6b. GET & POST /api/keepouts (Optional convenience endpoint for scheme keepouts)
    if (pathname === '/api/keepouts' && (req.method === 'GET' || req.method === 'POST')) {
      if (req.method === 'GET') {
        const schemeId = safeId(urlObj.searchParams.get('schemeId') || 'flagship-left-deco');
        const filePath = path.join(SCHEMES_DIR, `${schemeId}.json`);
        if (!fs.existsSync(filePath)) {
          sendJson(res, 200, { ok: true, schemeId, keepouts: [] });
          return;
        }
        const scheme = JSON.parse(await fsp.readFile(filePath, 'utf8'));
        sendJson(res, 200, {
          ok: true,
          schemeId,
          keepouts: Array.isArray(scheme.keepouts) ? scheme.keepouts : []
        });
        return;
      }

      const body = await readBodyJson(req);
      const schemeId = safeId(body.schemeId || 'flagship-left-deco');
      const filePath = path.join(SCHEMES_DIR, `${schemeId}.json`);
      let scheme = { id: schemeId, keepouts: [] };
      if (fs.existsSync(filePath)) {
        scheme = JSON.parse(await fsp.readFile(filePath, 'utf8'));
      }
      scheme.keepouts = Array.isArray(body.keepouts) ? body.keepouts : [];
      scheme.updatedAt = new Date().toISOString();
      await fsp.writeFile(filePath, JSON.stringify(scheme, null, 2), 'utf8');
      sendJson(res, 200, { ok: true, schemeId, keepouts: scheme.keepouts });
      return;
    }

    // 7. POST /api/tier2-clearance (Proxy pruned high-risk pairs to OCCT B-Rep Sidecar)
    if (req.method === 'POST' && pathname === '/api/tier2-clearance') {
      const body = await readBodyJson(req);
      try {
        const { statusCode, data } = await callOcctSidecar(
          'POST',
          '/occt/tier2-clearance',
          body,
          20000
        );
        sendJson(res, statusCode, data);
      } catch (err) {
        sendJson(res, 503, {
          ok: false,
          error: 'OCCT B-Rep 几何侧车未在线 (127.0.0.1:3081)',
          detail: err.message
        });
      }
      return;
    }

    // 8. POST /api/models/upload (Save local .stl / .glb lightweight mesh to data/models/)
    if (req.method === 'POST' && pathname === '/api/models/upload') {
      const rawFilename = urlObj.searchParams.get('filename') || `model-${Date.now()}.stl`;
      const cleanName = path.basename(rawFilename).replace(/[^a-zA-Z0-9._-]/g, '_');
      if (!/\.(stl|glb|gltf)$/i.test(cleanName)) {
        sendJson(res, 400, { error: '仅支持 .stl / .glb / .gltf 轻量化三维模型' });
        return;
      }
      const buf = await readBodyBuffer(req);
      const destPath = path.join(MODELS_DIR, cleanName);
      suppressedModelFiles.set(cleanName.toLowerCase(), Date.now() + 800);
      await fsp.writeFile(destPath, buf);
      sendJson(res, 200, {
        ok: true,
        filename: cleanName,
        url: `/models/${encodeURIComponent(cleanName)}`,
        savedPath: destPath
      });
      return;
    }

    // 9. POST /api/step/upload (binary upload) & POST /api/step/import (convert existing data/brep/*.step)
    if (req.method === 'POST' && (pathname === '/api/step/upload' || pathname === '/api/step/import')) {
      const isJsonImport =
        pathname === '/api/step/import' &&
        String(req.headers['content-type'] || '').toLowerCase().includes('application/json');

      let cleanName;
      let rawBuf = null;

      if (isJsonImport) {
        const body = await readBodyJson(req);
        const targetFile = body.filename || body.stepFile || body.stepFilename || '';
        cleanName = path.basename(String(targetFile)).replace(/[^a-zA-Z0-9._-]/g, '_');
      } else {
        const rawFilename = urlObj.searchParams.get('filename') || `part-${Date.now()}.step`;
        cleanName = path.basename(rawFilename).replace(/[^a-zA-Z0-9._-]/g, '_');
        rawBuf = await readBodyBuffer(req);
      }

      if (!cleanName || !/\.(step|stp|iges|igs|brep)$/i.test(cleanName)) {
        sendJson(res, 400, {
          ok: false,
          error: '仅支持 .step / .stp / .iges / .brep 精确 B-Rep 几何文件'
        });
        return;
      }

      const ext = path.extname(cleanName);
      const baseName = path.basename(cleanName, ext);
      const glbFilename = `${baseName}.glb`;
      const stepPath = path.join(BREP_DIR, cleanName);
      const outputGlbPath = path.join(MODELS_DIR, glbFilename);

      if (isJsonImport) {
        if (!fs.existsSync(stepPath)) {
          sendJson(res, 404, { ok: false, error: `B-Rep 文件不存在: ${cleanName}` });
          return;
        }
        suppressedModelFiles.set(glbFilename.toLowerCase(), Date.now() + 2500);
      } else {
        // Suppress BREP_DIR & MODELS_DIR watchers briefly for direct self-upload
        suppressedBrepFiles.set(cleanName.toLowerCase(), Date.now() + 1500);
        suppressedModelFiles.set(glbFilename.toLowerCase(), Date.now() + 2500);
        await fsp.writeFile(stepPath, rawBuf);
      }

      try {
        const { statusCode, data: conv } = await callOcctSidecar(
          'POST',
          '/occt/convert-step',
          {
            stepPath,
            outputGlbPath,
            shapeKey: cleanName,
            linearDeflection: 0.015
          },
          45000
        );

        if (statusCode < 200 || statusCode >= 300 || conv.ok === false) {
          sendJson(res, statusCode >= 400 ? statusCode : 500, {
            ok: false,
            stepFilename: cleanName,
            error: conv.error || 'OCCT STEP 离散转换失败',
            detail: conv
          });
          return;
        }

        const glbUrl = `/models/${encodeURIComponent(glbFilename)}`;
        sendJson(res, 200, {
          ok: true,
          code: baseName.toUpperCase(),
          stepFilename: cleanName,
          stepFile: cleanName,
          stepUrl: `/brep/${encodeURIComponent(cleanName)}`,
          glbFilename,
          url: glbUrl,
          glbUrl,
          size_mm: conv.size_mm || null,
          triangles: conv.triangles ?? null,
          elapsedMs: conv.elapsedMs ?? null
        });
      } catch (err) {
        sendJson(res, 503, {
          ok: false,
          stepFilename: cleanName,
          error: 'OCCT 几何侧车转换不可用 (127.0.0.1:3081)',
          detail: err.message
        });
      }
      return;
    }

    // 9b. POST /api/id-constraint/upload & POST /api/id-constraint/import
    if (
      req.method === 'POST' &&
      (pathname === '/api/id-constraint/upload' || pathname === '/api/id-constraint/import')
    ) {
      const isJsonImport =
        pathname === '/api/id-constraint/import' &&
        !String(req.headers['content-type'] || '').toLowerCase().includes('application/octet-stream');

      let cleanName;
      let rawBuf = null;

      if (isJsonImport) {
        const body = await readBodyJson(req);
        const targetFile = body.filename || body.stepFile || body.stepFilename || '';
        cleanName = path.basename(String(targetFile)).replace(/[^a-zA-Z0-9._-]/g, '_');
      } else {
        const rawFilename = urlObj.searchParams.get('filename') || `id-shell-${Date.now()}.step`;
        cleanName = path.basename(rawFilename).replace(/[^a-zA-Z0-9._-]/g, '_');
        rawBuf = await readBodyBuffer(req);
      }

      if (!cleanName || !/\.(step|stp|iges|igs|brep)$/i.test(cleanName)) {
        sendJson(res, 400, {
          ok: false,
          error: '仅支持 .step / .stp / .iges / .igs / .brep 精确 B-Rep 几何文件'
        });
        return;
      }

      const ext = path.extname(cleanName);
      const baseName = path.basename(cleanName, ext);
      const glbFilename = `${baseName}.glb`;
      const stepPath = path.join(BREP_DIR, cleanName);
      const outputGlbPath = path.join(MODELS_DIR, glbFilename);

      if (isJsonImport) {
        if (!fs.existsSync(stepPath)) {
          sendJson(res, 404, { ok: false, error: `ID 曲面 B-Rep 文件不存在: ${cleanName}` });
          return;
        }
        suppressedModelFiles.set(glbFilename.toLowerCase(), Date.now() + 2500);
      } else {
        // Suppress BREP_DIR & MODELS_DIR watchers briefly for direct self-upload
        suppressedBrepFiles.set(cleanName.toLowerCase(), Date.now() + 1500);
        suppressedModelFiles.set(glbFilename.toLowerCase(), Date.now() + 2500);
        await fsp.writeFile(stepPath, rawBuf);
      }

      const occtPayload = {
        stepPath,
        outputGlbPath,
        shapeKey: cleanName,
        linearDeflection: 0.015
      };

      try {
        let { statusCode, data: conv } = await callOcctSidecar(
          'POST',
          '/occt/parse-id-step',
          occtPayload,
          45000
        );

        // Fallback to /occt/convert-step if /occt/parse-id-step is unavailable or returned non-OK
        if (statusCode < 200 || statusCode >= 300 || conv.ok === false) {
          const fallback = await callOcctSidecar(
            'POST',
            '/occt/convert-step',
            occtPayload,
            45000
          );
          statusCode = fallback.statusCode;
          conv = fallback.data;
        }

        if (statusCode < 200 || statusCode >= 300 || conv.ok === false) {
          sendJson(res, statusCode >= 400 ? statusCode : 500, {
            ok: false,
            stepFilename: cleanName,
            error: conv.error || 'OCCT ID 曲面 STEP 解析与转换失败',
            detail: conv
          });
          return;
        }

        const glbUrl = conv.glbUrl || `/models/${encodeURIComponent(glbFilename)}`;
        sendJson(res, 200, {
          ok: true,
          stepFilename: cleanName,
          glbUrl,
          size_mm: conv.size_mm || null,
          triangles: conv.triangles ?? null,
          opticalAnchors: Array.isArray(conv.opticalAnchors) ? conv.opticalAnchors : [],
          keySplines: Array.isArray(conv.keySplines)
            ? conv.keySplines
            : Array.isArray(conv.splines)
              ? conv.splines
              : [],
          elapsedMs: conv.elapsedMs ?? null
        });
      } catch (err) {
        sendJson(res, 503, {
          ok: false,
          stepFilename: cleanName,
          error: 'OCCT 几何侧车解析不可用 (127.0.0.1:3081)',
          detail: err.message
        });
      }
      return;
    }

    // 10. POST /api/creo/jump (Prepare 0.001 mm Jump-to-Creo contract + PTC Trail session)
    if (req.method === 'POST' && pathname === '/api/creo/jump') {
      const body = await readBodyJson(req);
      const receipt = await prepareJumpToCreo({
        scheme: body.scheme || {},
        targetItem:
          body.targetItem ||
          body.target ||
          body.selectedComponent ||
          body.selectedKeepout ||
          null,
        keepouts: body.keepouts || body.scheme?.keepouts || [],
        cameraState: body.cameraState || body.camera || null,
        contractsDir: CONTRACTS_DIR,
        brepDir: BREP_DIR,
        launchIfDetected: body.launchIfDetected !== false
      });
      sendJson(res, 200, receipt);
      return;
    }

    // 11. POST /api/creo/simulate-step-save (Modify STEP on disk -> genuinely fires fs.watch(BREP_DIR) -> GLB -> SSE!)
    if (req.method === 'POST' && pathname === '/api/creo/simulate-step-save') {
      const body = await readBodyJson(req);
      const code = String(body.code || 'CAM_DUAL_ASSY').toUpperCase();
      const stepFilename =
        body.stepFilename ||
        (code.toLowerCase().endsWith('.step') ? code : `${code}.step`);

      // Intentionally DO NOT suppress BREP_DIR fs.watch; ensure any prior suppression is cleared!
      suppressedBrepFiles.delete(stepFilename.toLowerCase());

      try {
        const { statusCode, data } = await callOcctSidecar(
          'POST',
          '/occt/modify-step',
          {
            ...body,
            code,
            stepFilename,
            deltaH: body.deltaH,
            l: body.l,
            w: body.w,
            h: body.h
          },
          30000
        );
        sendJson(res, statusCode, {
          ...data,
          stepFilename,
          code,
          watcherLoopActive: true
        });
      } catch (err) {
        sendJson(res, 503, {
          ok: false,
          error: 'OCCT 几何侧车未就绪，无法模拟 Creo STEP 保存',
          detail: err.message
        });
      }
      return;
    }

    // 12. POST /api/contracts/publish (Generate Top_Skeleton JSON + Keep-Out contracts + Creo CSYS CSV)
    if (req.method === 'POST' && pathname === '/api/contracts/publish') {
      const body = await readBodyJson(req);
      const scheme = body.scheme || {};
      const audit = body.audit || {};
      const tier2Audit = body.tier2Audit || body.tier2 || audit.tier2 || null;
      const rawKeepouts = Array.isArray(body.keepouts)
        ? body.keepouts
        : Array.isArray(scheme.keepouts)
          ? scheme.keepouts
          : [];

      const schemeId = safeId(scheme.id || 'default');
      const curVer = scheme.baselineVersion || 'v1.0';
      const match = curVer.match(/^v(\d+)\.(\d+)$/i);
      const nextVer = match ? `v${match[1]}.${Number(match[2]) + 1}` : 'v1.1';

      scheme.baselineVersion = nextVer;
      scheme.keepouts = rawKeepouts;
      scheme.updatedAt = new Date().toISOString();
      await fsp.writeFile(
        path.join(SCHEMES_DIR, `${schemeId}.json`),
        JSON.stringify(scheme, null, 2),
        'utf8'
      );

      const components = Array.isArray(scheme.components) ? scheme.components : [];
      const contractItems = components.map((c) => ({
        id: c.id,
        code: c.code,
        name: c.name,
        category: c.category,
        subsystem: c.subsystem,
        skeletonTarget: `Top_Skeleton.prt::${c.csys || 'CSYS_' + c.code}`,
        stepFile: c.stepFile || `${c.code}.step`,
        pose: {
          cx_mm: mm3(c.cx),
          cy_mm: mm3(c.cy),
          z0_mm: mm3(c.z0),
          rotZ_deg: Number((Number(c.rotZ) || 0).toFixed(2))
        },
        transformMatrix4x4: build4x4Matrix(c.cx, c.cy, c.z0, c.rotZ || 0),
        envelope_mm: {
          length: mm3(c.l),
          width: mm3(c.w),
          height: mm3(c.h),
          safetyMargin: mm3(c.margin ?? 0.15)
        },
        externalMesh: c.modelUrl || null
      }));

      const keepoutItems = rawKeepouts.map((k, idx) => formatKeepoutContractItem(k, idx));

      let idConstraintContract = null;
      let anchorCsvRows = [];
      if (scheme.idConstraint && typeof scheme.idConstraint === 'object') {
        const idc = scheme.idConstraint;
        const zw = idc.zoneWalls || {};
        const zoneWalls = {
          backCover: mm3(zw.backCover, 0.7),
          decoDome: mm3(zw.decoDome, 0.45),
          sideFrame: mm3(zw.sideFrame, 1.6),
          frontScreen: mm3(zw.frontScreen, 1.1)
        };
        const rawAnchors = Array.isArray(idc.opticalAnchors) ? idc.opticalAnchors : [];
        const opticalAnchors = rawAnchors.map((a, idx) => {
          const rawAnchorKey = String(a.id || `ANC_${idx + 1}`)
            .toUpperCase()
            .replace(/[^A-Z0-9_]/g, '_');
          const csys =
            a.csys && String(a.csys).toUpperCase().startsWith('ANCHOR_')
              ? String(a.csys).toUpperCase()
              : `ANCHOR_${rawAnchorKey}`;
          const xMm = mm3(a.x ?? a.cx, 0);
          const yMm = mm3(a.y ?? a.cy, 0);
          const zMm = mm3(a.z ?? a.z0 ?? 0, 0);
          const radiusMm = mm3(a.radius ?? a.r, 0);
          const boundCode = a.boundCode || null;
          return {
            id: a.id || `anchor_${idx + 1}`,
            csys,
            role: a.role || null,
            label: a.label || a.name || a.id || '',
            x_mm: xMm,
            y_mm: yMm,
            z_mm: zMm,
            radius_mm: radiusMm,
            boundCode,
            locked: Boolean(boundCode)
          };
        });
        const keySplines = Array.isArray(idc.keySplines)
          ? idc.keySplines
          : Array.isArray(idc.splines)
            ? idc.splines
            : [];

        idConstraintContract = {
          mode: idc.mode || null,
          label: idc.label || null,
          surfaceUrl: idc.surfaceUrl || null,
          stepFile: idc.stepFile || null,
          zoneWalls,
          ...(idc.decoSpec ? { decoSpec: idc.decoSpec } : {}),
          ...(idc.backCurveSpec ? { backCurveSpec: idc.backCurveSpec } : {}),
          opticalAnchors,
          keySplines
        };

        anchorCsvRows = opticalAnchors.map((anc) =>
          [
            anc.csys,
            anc.boundCode || 'UNBOUND',
            'id_design_team',
            `id_anchor_${anc.role || 'optical'}`,
            anc.x_mm.toFixed(3),
            anc.y_mm.toFixed(3),
            anc.z_mm.toFixed(3),
            '0.00',
            (anc.radius_mm * 2).toFixed(3),
            (anc.radius_mm * 2).toFixed(3),
            zoneWalls.decoDome.toFixed(3),
            '0.000'
          ].join(',')
        );
      }

      const contractObj = {
        contractType: 'CREO_TOP_SKELETON_SPATIAL_CONTRACT',
        precision_mm: 0.001,
        schemeId,
        schemeName: scheme.name,
        baselineVersion: nextVer,
        publishedAt: scheme.updatedAt,
        phoneBoundary_mm: scheme.phoneSpec,
        spatialAudit: audit,
        tier2Audit,
        ...(idConstraintContract ? { idConstraint: idConstraintContract } : {}),
        skeletonBindings: contractItems,
        keepouts: keepoutItems
      };

      const contractFilename = `Top_Skeleton_${schemeId}_${nextVer}.json`;
      const contractPath = path.join(CONTRACTS_DIR, contractFilename);
      await fsp.writeFile(contractPath, JSON.stringify(contractObj, null, 2), 'utf8');

      // Generate CSV ready for Creo Toolkit / J-Link coordinate & Keep-Out table import
      const csvHeader =
        'CSYS_Name,Component_Code,Subsystem,Category,CX_mm,CY_mm,Z0_mm,RotZ_deg,Env_L_mm,Env_W_mm,Env_H_mm,Margin_mm';
      const componentCsvRows = components.map((c) =>
        [
          c.csys || `CSYS_${c.code}`,
          c.code,
          c.subsystem,
          c.category,
          mm3(c.cx).toFixed(3),
          mm3(c.cy).toFixed(3),
          mm3(c.z0).toFixed(3),
          (Number(c.rotZ) || 0).toFixed(2),
          mm3(c.l).toFixed(3),
          mm3(c.w).toFixed(3),
          mm3(c.h).toFixed(3),
          mm3(c.margin ?? 0.15).toFixed(3)
        ].join(',')
      );

      const keepoutCsvRows = keepoutItems.map((ko) =>
        [
          ko.csys,
          ko.code,
          'md_struct_team',
          `keepout_${ko.kind}`,
          ko.pose.cx_mm.toFixed(3),
          ko.pose.cy_mm.toFixed(3),
          ko.pose.z0_mm.toFixed(3),
          ko.pose.rotZ_deg.toFixed(2),
          ko.cutoutEnvelope_mm.length.toFixed(3),
          ko.cutoutEnvelope_mm.width.toFixed(3),
          ko.cutoutEnvelope_mm.height.toFixed(3),
          ko.cutoutEnvelope_mm.tolerance_mm.toFixed(3)
        ].join(',')
      );

      const csvPath = path.join(CONTRACTS_DIR, `creo_csys_${schemeId}_${nextVer}.csv`);
      await fsp.writeFile(
        csvPath,
        '\uFEFF' + [csvHeader, ...componentCsvRows, ...keepoutCsvRows, ...anchorCsvRows].join('\r\n'),
        'utf8'
      );

      // Dispatch per-subsystem baseline snapshots without triggering watcher loop
      const bySubsystem = new Map();
      for (const c of components) {
        const sub = c.subsystem || 'general_team';
        if (!bySubsystem.has(sub)) {
          bySubsystem.set(sub, {
            subsystem: sub,
            subsystemLabel: c.subsystemLabel || sub,
            baselineVersion: nextVer,
            updatedAt: scheme.updatedAt,
            note: '可直接编辑此文件中的 l/w/h 尺寸并保存，模拟子系统细化后回传热更新',
            deliverables: []
          });
        }
        bySubsystem.get(sub).deliverables.push({
          code: c.code,
          name: c.name,
          version: c.version || '1.0',
          l: mm3(c.l),
          w: mm3(c.w),
          h: mm3(c.h)
        });
      }
      ignoreSubsystemWatchUntil = Date.now() + 500;
      for (const [sub, pkg] of bySubsystem.entries()) {
        await fsp.writeFile(
          path.join(SUBSYSTEMS_DIR, `${sub}.json`),
          JSON.stringify(pkg, null, 2),
          'utf8'
        );
      }

      sendJson(res, 200, {
        ok: true,
        baselineVersion: nextVer,
        contractPath,
        csvPath,
        keepoutCount: keepoutItems.length,
        dispatchedSubsystems: Array.from(bySubsystem.keys())
      });
      return;
    }

    // 13. POST /api/subsystems/simulate-deliver (Simulate subsystem saving JSON changes -> triggers fs.watch SSE)
    if (req.method === 'POST' && pathname === '/api/subsystems/simulate-deliver') {
      const body = await readBodyJson(req);
      const team = safeId(body.subsystem || 'camera_team');
      const filePath = path.join(SUBSYSTEMS_DIR, `${team}.json`);
      let pkg = {
        subsystem: team,
        subsystemLabel: body.subsystemLabel || '影像子系统团队',
        updatedAt: new Date().toISOString(),
        deliverables: []
      };
      if (fs.existsSync(filePath)) {
        try {
          pkg = JSON.parse(await fsp.readFile(filePath, 'utf8'));
        } catch {
          // fallback
        }
      }
      pkg.updatedAt = new Date().toISOString();
      if (Array.isArray(body.deliverables)) {
        pkg.deliverables = body.deliverables;
      }
      // Intentionally DO NOT suppress watcher so the real fs.watch -> SSE pipeline fires!
      await fsp.writeFile(filePath, JSON.stringify(pkg, null, 2), 'utf8');
      sendJson(res, 200, { ok: true, filePath, pkg });
      return;
    }

    // 14. POST /api/desktop/open-path (Safely open whitelisted workspace folder in Windows Explorer)
    if (req.method === 'POST' && pathname === '/api/desktop/open-path') {
      const body = await readBodyJson(req);
      const rawKey = String(body.target || body.folder || body.path || 'data')
        .trim()
        .toLowerCase();

      const allowedDirs = {
        data: DATA_DIR,
        contracts: CONTRACTS_DIR,
        brep: BREP_DIR,
        models: MODELS_DIR,
        schemes: SCHEMES_DIR,
        subsystems: SUBSYSTEMS_DIR
      };

      const targetDir = allowedDirs[rawKey];
      if (!targetDir) {
        sendJson(res, 400, {
          ok: false,
          error: `不允许打开未授权目录标识: ${rawKey}`,
          allowed: Object.keys(allowedDirs)
        });
        return;
      }

      await fsp.mkdir(targetDir, { recursive: true });
      if (process.platform === 'win32') {
        const child = spawn('explorer.exe', [targetDir], {
          detached: true,
          stdio: 'ignore'
        });
        child.unref();
      }

      sendJson(res, 200, {
        ok: true,
        target: rawKey,
        openedPath: targetDir
      });
      return;
    }

    // 15. Static Asset Routing
    if (pathname.startsWith('/vendor/three/')) {
      const rel = pathname.slice('/vendor/three/'.length);
      await serveStaticFile(res, path.join(NODE_MODULES_DIR, 'three'), rel);
      return;
    }
    if (pathname.startsWith('/vendor/three-mesh-bvh/')) {
      const rel = pathname.slice('/vendor/three-mesh-bvh/'.length);
      await serveStaticFile(res, path.join(NODE_MODULES_DIR, 'three-mesh-bvh'), rel);
      return;
    }
    if (pathname.startsWith('/models/')) {
      const rel = pathname.slice('/models/'.length);
      await serveStaticFile(res, MODELS_DIR, rel);
      return;
    }
    if (pathname.startsWith('/brep/')) {
      const rel = pathname.slice('/brep/'.length);
      await serveStaticFile(res, BREP_DIR, rel);
      return;
    }
    if (pathname.startsWith('/contracts/')) {
      const rel = pathname.slice('/contracts/'.length);
      await serveStaticFile(res, CONTRACTS_DIR, rel);
      return;
    }

    const publicRel = pathname === '/' ? 'index.html' : pathname.slice(1);
    await serveStaticFile(res, PUBLIC_DIR, publicRel);
  } catch (err) {
    console.error('[Server Error]', err);
    sendJson(res, 500, { error: err.message || 'Internal Server Error' });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n================================================================`);
  console.log(`  StackingAssistant Desktop v3.0 · 顶层堆叠与 B-Rep 协同网关已启动`);
  console.log(`  网关地址  : http://127.0.0.1:${PORT}${process.env.STACKING_DESKTOP === '1' ? '/?desktop=1' : ''}`);
  console.log(`  OCCT 侧车 : http://${OCCT_HOST}:${OCCT_PORT}/occt/health`);
  console.log(`  B-Rep 热更: ${BREP_DIR}`);
  console.log(`  契约目录  : ${CONTRACTS_DIR}`);
  console.log(`================================================================\n`);
});

function gracefulShutdown() {
  for (const client of sseClients) {
    try {
      client.end();
    } catch {
      // ignore
    }
  }
  sseClients.clear();
  server.close(() => {
    process.exitCode = 0;
  });
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
