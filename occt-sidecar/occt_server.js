// occt-sidecar/occt_server.js
// Persistent OpenCASCADE (WASM + Float64 Analytical B-Rep) HTTP Geometry Kernel Sidecar
// Default Endpoint: http://127.0.0.1:3081

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  DEFAULT_BREP_DIR,
  STANDARD_PART_CATALOG,
  getCatalogTemplate,
  getAnalyticalSubSolids,
  subtractCutoutFromSubBoxes,
  writeCompoundStepFile,
  ensureDefaultStepLibrary,
  computeSubBoxesEnvelope
} from './step_generator.js';
import { writeOcctToGlbFile } from './glb_encoder.js';
import { OcctTier2Kernel, TIER2_DEFLECTION_MM } from './analytical_solver.js';
import { extractStepCurvesAndAnchors, generateSampleMate60IdStep } from './id_surface_parser.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const DEFAULT_HOST = process.env.OCCT_HOST || '127.0.0.1';
const DEFAULT_PORT = Number(process.env.OCCT_PORT || 3081);
const DEFAULT_MODELS_DIR = path.resolve(__dirname, '..', 'data', 'models');

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('JSON request payload exceeds 25 MB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function round3(n) {
  const v = Math.round(Number(n) * 1000) / 1000;
  return Object.is(v, -0) ? 0 : v;
}

export async function startOcctServer(options = {}) {
  const host = options.host || DEFAULT_HOST;
  const port = Number(options.port || DEFAULT_PORT);
  const brepDir = options.brepDir || DEFAULT_BREP_DIR;
  const startedAt = Date.now();

  // 1. Initialize OpenCASCADE C++ WebAssembly module
  const initT0 = performance.now();
  const occtFactory = require('occt-import-js');
  const occt = await occtFactory();

  // 2. Ensure all 11 standard & structural .step B-Rep files exist in data/brep/
  await ensureDefaultStepLibrary(brepDir, { force: Boolean(options.forceRegenerateBrep) });

  // 2b. Ensure sample Mate60 ID shell .step exists in data/brep/
  const mate60IdPath = path.join(brepDir, 'MATE60_ID_SHELL.step');
  if (options.forceRegenerateBrep || !fs.existsSync(mate60IdPath)) {
    await generateSampleMate60IdStep(mate60IdPath);
  }

  // 3. Preload all .step B-Rep shapes into persistent RAM MeshBVH cache (0.002 mm deflection)
  const kernel = new OcctTier2Kernel(occt, brepDir);
  const preloadedFiles = kernel.preloadDirectory(brepDir);
  const bootElapsedMs = Number((performance.now() - initT0).toFixed(1));

  // Track live parametric state for /occt/modify-step incremental modifications
  const livePartDims = new Map();
  for (const tpl of STANDARD_PART_CATALOG) {
    livePartDims.set(tpl.code, { l: tpl.l, w: tpl.w, h: tpl.h, type: tpl.type, color: tpl.color });
  }

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      });
      res.end();
      return;
    }

    try {
      const urlObj = new URL(req.url, `http://${req.headers.host || `${host}:${port}`}`);
      const pathname = decodeURIComponent(urlObj.pathname);

      // ----------------------------------------------------------------------
      // 1. GET /occt/health
      // ----------------------------------------------------------------------
      if (req.method === 'GET' && (pathname === '/occt/health' || pathname === '/health')) {
        const brepFiles = kernel.getUniqueCachedFiles();
        sendJson(res, 200, {
          ok: true,
          kernel: 'OpenCASCADE C++ WASM + Float64 Analytical B-Rep',
          cachedShapes: brepFiles.length,
          brepFiles,
          precision_mm: 0.001,
          bvhDeflection_mm: TIER2_DEFLECTION_MM,
          uptimeSec: Number(((Date.now() - startedAt) / 1000).toFixed(1))
        });
        return;
      }

      // ----------------------------------------------------------------------
      // 2. POST /occt/tier2-clearance
      // ----------------------------------------------------------------------
      if (req.method === 'POST' && pathname === '/occt/tier2-clearance') {
        const body = await readJsonBody(req);
        const result = kernel.evaluateBatch(body);
        sendJson(res, 200, result);
        return;
      }

      // ----------------------------------------------------------------------
      // 3. POST /occt/convert-step
      // ----------------------------------------------------------------------
      if (req.method === 'POST' && pathname === '/occt/convert-step') {
        const t0 = performance.now();
        const body = await readJsonBody(req);
        const rawStepInput = body.stepPath || body.filePath || body.stepFile || body.filename;
        if (!rawStepInput) {
          sendJson(res, 400, { ok: false, error: 'Missing required parameter: stepPath' });
          return;
        }

        const stepPath = path.isAbsolute(rawStepInput)
          ? rawStepInput
          : path.resolve(brepDir, path.basename(rawStepInput));

        if (!fs.existsSync(stepPath)) {
          sendJson(res, 404, { ok: false, error: `STEP/CAD file not found: ${stepPath}` });
          return;
        }

        const baseName = path.basename(stepPath);
        const stem = baseName.replace(/\.[^.]+$/, '');
        const shapeKey = body.shapeKey || baseName;
        const outputGlbPath = body.outputGlbPath || body.glbPath || path.join(DEFAULT_MODELS_DIR, `${stem}.glb`);
        const visualDeflection = Number(body.linearDeflection) > 0 ? Number(body.linearDeflection) : 0.015;

        // Always load & cache high-precision 0.002 mm MeshBVH in RAM for Tier-2 clearance
        const { record, occtRes: highResOcct } = kernel.loadAndCacheCadFile(stepPath, {
          shapeKey,
          linearDeflection: TIER2_DEFLECTION_MM,
          isCustomOrModifiedBrep: body.markAsDefaultAnalytical ? false : true
        });

        // Use visualDeflection for lightweight GLB mesh if meaningfully coarser than 0.002 mm
        let glbOcctRes = highResOcct;
        if (Math.abs(visualDeflection - TIER2_DEFLECTION_MM) > 0.002) {
          const rawBuf = fs.readFileSync(stepPath);
          const candidateRes = kernel.readCadBufferWithOcct(rawBuf, path.extname(stepPath), visualDeflection);
          if (candidateRes && candidateRes.success) {
            glbOcctRes = candidateRes;
          }
        }

        const glbInfo = await writeOcctToGlbFile(glbOcctRes, outputGlbPath, {
          sceneName: stem
        });

        const elapsedMs = Number((performance.now() - t0).toFixed(2));
        sendJson(res, 200, {
          ok: true,
          stepPath,
          glbPath: glbInfo.glbPath,
          shapeKey,
          size_mm: glbInfo.size_mm,
          meshes: glbInfo.meshCount,
          triangles: glbInfo.triangles,
          bvhTriangles: record.triangles,
          elapsedMs
        });
        return;
      }

      // ----------------------------------------------------------------------
      // 3b. POST /occt/parse-id-step
      //     Parses an ID surface .step/.stp file: exports .glb + extracts optical hole anchors & Deco key splines
      // ----------------------------------------------------------------------
      if (req.method === 'POST' && pathname === '/occt/parse-id-step') {
        const t0 = performance.now();
        const body = await readJsonBody(req);
        const rawStepInput = body.stepPath || body.filePath || body.stepFile || body.filename;
        if (!rawStepInput) {
          sendJson(res, 400, { ok: false, error: 'Missing required parameter: stepPath' });
          return;
        }

        const stepPath = path.isAbsolute(rawStepInput)
          ? rawStepInput
          : path.resolve(brepDir, path.basename(rawStepInput));

        if (!fs.existsSync(stepPath)) {
          sendJson(res, 404, { ok: false, error: `ID STEP file not found: ${stepPath}` });
          return;
        }

        const baseName = path.basename(stepPath);
        const stem = baseName.replace(/\.[^.]+$/, '');
        const outputGlbPath = body.outputGlbPath || body.glbPath || path.join(DEFAULT_MODELS_DIR, `${stem}.glb`);
        const linearDeflection = Number(body.linearDeflection) > 0 ? Number(body.linearDeflection) : 0.025;

        const rawBuf = fs.readFileSync(stepPath);
        const occtRes = kernel.readCadBufferWithOcct(rawBuf, path.extname(stepPath), linearDeflection);
        if (!occtRes || !occtRes.success) {
          sendJson(res, 422, { ok: false, error: `OpenCASCADE failed to triangulate ID STEP file: ${stepPath}` });
          return;
        }

        const glbInfo = await writeOcctToGlbFile(occtRes, outputGlbPath, {
          sceneName: stem
        });

        const stepText = rawBuf.toString('utf8');
        const { opticalAnchors, keySplines } = extractStepCurvesAndAnchors(stepText);

        const elapsedMs = Number((performance.now() - t0).toFixed(2));
        sendJson(res, 200, {
          ok: true,
          stepPath,
          size_mm: glbInfo.size_mm,
          triangles: glbInfo.triangles,
          meshes: glbInfo.meshCount,
          glbPath: glbInfo.glbPath,
          opticalAnchors,
          keySplines,
          elapsedMs
        });
        return;
      }

      // ----------------------------------------------------------------------
      // 4. POST /occt/modify-step
      //    Programmatically modifies/regenerates a real ISO-10303-21 .step file in data/brep/
      //    (supports deltaL/deltaW/deltaH, explicit l/w/h, 3D relief cutout subtraction, boss addition, or reset)
      // ----------------------------------------------------------------------
      if (req.method === 'POST' && pathname === '/occt/modify-step') {
        const t0 = performance.now();
        const body = await readJsonBody(req);

        const rawTarget = body.code || body.stepFilename || body.stepFile || body.filename || 'CAM_DUAL_ASSY';
        const cleanStem = path.basename(String(rawTarget)).replace(/\.(step|stp)$/i, '');
        const tpl = getCatalogTemplate(cleanStem);
        const partCode = tpl ? tpl.code : cleanStem;
        const stepFilename = /\.(step|stp)$/i.test(String(rawTarget))
          ? path.basename(String(rawTarget))
          : `${partCode}.step`;
        const stepPath = body.stepPath && path.isAbsolute(body.stepPath)
          ? body.stepPath
          : path.join(brepDir, stepFilename);

        const prevDims = livePartDims.get(partCode) || (tpl
          ? { l: tpl.l, w: tpl.w, h: tpl.h, type: tpl.type, color: tpl.color }
          : { l: 20.0, w: 15.0, h: 3.5, type: 'custom', color: '#94a3b8' });

        const previousSize_mm = { l: round3(prevDims.l), w: round3(prevDims.w), h: round3(prevDims.h) };

        let targetDims;
        if (body.reset === true && tpl) {
          targetDims = { l: tpl.l, w: tpl.w, h: tpl.h, type: tpl.type, color: tpl.color };
        } else {
          const baseL = Number.isFinite(Number(body.baseL)) ? Number(body.baseL) : prevDims.l;
          const baseW = Number.isFinite(Number(body.baseW)) ? Number(body.baseW) : prevDims.w;
          const baseH = Number.isFinite(Number(body.baseH)) ? Number(body.baseH) : prevDims.h;

          const newL = Number.isFinite(Number(body.l)) ? Number(body.l) : baseL + (Number(body.deltaL) || 0);
          const newW = Number.isFinite(Number(body.w)) ? Number(body.w) : baseW + (Number(body.deltaW) || 0);
          const newH = Number.isFinite(Number(body.h)) ? Number(body.h) : baseH + (Number(body.deltaH) || 0);

          targetDims = {
            l: Math.max(0.5, round3(newL)),
            w: Math.max(0.5, round3(newW)),
            h: Math.max(0.2, round3(newH)),
            type: body.type || prevDims.type,
            color: body.color || prevDims.color
          };
        }

        let subBoxes;
        let appliedFeature = body.reset ? 'reset_to_baseline' : 'parametric_resize';

        if (Array.isArray(body.subBoxes) && body.subBoxes.length > 0) {
          subBoxes = body.subBoxes;
          appliedFeature = 'custom_compound_subboxes';
        } else {
          subBoxes = getAnalyticalSubSolids({
            code: partCode,
            type: targetDims.type,
            l: targetDims.l,
            w: targetDims.w,
            h: targetDims.h,
            color: targetDims.color
          });

          // Optional 3D B-Rep relief cutout subtraction (e.g. Creo relief notch / keep-out groove!)
          if (body.cutout && typeof body.cutout === 'object') {
            subBoxes = subtractCutoutFromSubBoxes(subBoxes, {
              dx: Number(body.cutout.dx ?? 0),
              dy: Number(body.cutout.dy ?? 0),
              zRel: Number(body.cutout.zRel ?? 0),
              dl: Math.max(0.5, Number(body.cutout.dl ?? targetDims.l * 0.35)),
              dw: Math.max(0.5, Number(body.cutout.dw ?? targetDims.w * 0.35)),
              dh: Math.max(0.2, Number(body.cutout.dh ?? targetDims.h * 0.45))
            });
            appliedFeature = 'boolean_relief_cutout';
          } else if (body.reliefCutout === true || body.operation === 'relief_cutout' || body.operation === 'cutout') {
            subBoxes = subtractCutoutFromSubBoxes(subBoxes, {
              dx: targetDims.l * 0.18,
              dy: targetDims.w * 0.16,
              zRel: 0,
              dl: targetDims.l * 0.38,
              dw: targetDims.w * 0.42,
              dh: Math.max(0.4, targetDims.h * 0.48)
            });
            appliedFeature = 'boolean_relief_cutout';
          }

          // Optional CNC mounting boss feature addition
          if (body.addBoss) {
            const bossCfg = typeof body.addBoss === 'object' ? body.addBoss : {};
            const bDl = Number(bossCfg.dl ?? 2.8);
            const bDw = Number(bossCfg.dw ?? 2.8);
            const bDh = Number(bossCfg.dh ?? 0.95);
            subBoxes.push({
              tag: 'CNC新增定位凸台',
              stepTag: 'CREO_ADDED_STANDOFF_BOSS',
              dx: Number(bossCfg.dx ?? 0),
              dy: Number(bossCfg.dy ?? 0),
              zRel: Number(bossCfg.zRel ?? targetDims.h),
              dl: bDl,
              dw: bDw,
              dh: bDh,
              color: bossCfg.color || '#38bdf8'
            });
            appliedFeature = 'added_cnc_boss';
          }
        }

        const env = computeSubBoxesEnvelope(subBoxes);
        livePartDims.set(partCode, {
          ...targetDims,
          h: Math.max(targetDims.h, env.h)
        });

        // Write real ISO-10303-21 STEP AP214 B-Rep file on disk (triggers fs.watch in server.js!)
        const writeInfo = await writeCompoundStepFile(stepPath, partCode, subBoxes);

        // Immediately refresh sidecar's persistent 0.002 mm OCCT MeshBVH cache
        const isBaselineReset = Boolean(body.reset === true && tpl && tpl.isStandardAnalytical);
        const { record, occtRes } = kernel.loadAndCacheCadFile(stepPath, {
          shapeKey: stepFilename,
          isCustomOrModifiedBrep: !isBaselineReset,
          modifiedSubSolids: isBaselineReset ? null : subBoxes
        });

        let glbPath = null;
        if (body.outputGlbPath || body.convertGlb === true) {
          const destGlb = body.outputGlbPath || path.join(DEFAULT_MODELS_DIR, `${partCode}.glb`);
          const glbRes = await writeOcctToGlbFile(occtRes, destGlb, { sceneName: partCode });
          glbPath = glbRes.glbPath;
        }

        const elapsedMs = Number((performance.now() - t0).toFixed(2));
        sendJson(res, 200, {
          ok: true,
          code: partCode,
          stepFilename,
          stepPath,
          appliedFeature,
          previousSize_mm,
          size_mm: record.size_mm,
          parametricEnvelope_mm: { l: targetDims.l, w: targetDims.w, h: Math.max(targetDims.h, env.h) },
          solidCount: writeInfo.solidCount,
          byteLength: writeInfo.byteLength,
          triangles: record.triangles,
          glbPath,
          elapsedMs
        });
        return;
      }

      sendJson(res, 404, {
        ok: false,
        error: `Unknown OCCT endpoint: ${req.method} ${pathname}`,
        endpoints: [
          'GET /occt/health',
          'POST /occt/tier2-clearance',
          'POST /occt/convert-step',
          'POST /occt/parse-id-step',
          'POST /occt/modify-step'
        ]
      });
    } catch (err) {
      console.error('[OCCT Sidecar Error]', err);
      sendJson(res, 500, {
        ok: false,
        error: err.message || 'Internal OCCT Geometry Kernel Error'
      });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  console.log(
    `[OCCT Sidecar] OpenCASCADE C++ WASM + Float64 Analytical B-Rep listening on http://${host}:${port} ` +
      `(${preloadedFiles.length} B-Rep shapes cached in ${bootElapsedMs} ms, precision=0.001 mm)`
  );

  return { server, kernel, occt, host, port, brepDir };
}

// Auto-start when invoked directly via `node occt-sidecar/occt_server.js`
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  startOcctServer().then(({ server }) => {
    const shutdown = () => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 500).unref();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }).catch((err) => {
    console.error('[OCCT Sidecar Fatal Startup Error]', err);
    process.exit(1);
  });
}
