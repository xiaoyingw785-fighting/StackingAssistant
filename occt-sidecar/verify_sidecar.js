// occt-sidecar/verify_sidecar.js
// End-to-End Engineering Verification Suite for StackingAssistant OCCT Sidecar
// Validates ISO-10303-21 STEP generation, OpenCASCADE WASM parsing, Khronos Binary glTF 2.0 (.glb) encoding,
// and 0.001 mm (1-micron) analytical + MeshBVH Tier-2 clearance & Save-to-Reload loop.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_BREP_DIR, STANDARD_PART_CATALOG, getAnalyticalSubSolids } from './step_generator.js';
import { startOcctServer } from './occt_server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TMP_OUT_DIR = path.join(__dirname, '.verify_tmp');

async function httpJson(baseUrl, method, route, body = null) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json();
  assert.equal(res.status, 200, `HTTP ${method} ${route} failed (${res.status}): ${JSON.stringify(data)}`);
  return data;
}

function inspectGlbBinary(glbBuf) {
  assert.ok(glbBuf.length > 28, 'GLB buffer too short');
  const magic = glbBuf.readUInt32LE(0);
  const version = glbBuf.readUInt32LE(4);
  const totalLen = glbBuf.readUInt32LE(8);
  assert.equal(magic, 0x46546c67, 'Invalid GLB magic');
  assert.equal(version, 2, 'Invalid GLB version');
  assert.equal(totalLen, glbBuf.length, 'GLB header length mismatch');

  const jsonLen = glbBuf.readUInt32LE(12);
  const jsonType = glbBuf.readUInt32LE(16);
  assert.equal(jsonLen % 4, 0, 'JSON chunk not 4-byte aligned');
  assert.equal(jsonType, 0x4e4f534a, 'Invalid JSON chunk type');
  const gltf = JSON.parse(glbBuf.subarray(20, 20 + jsonLen).toString('utf8'));

  const binHeaderOffset = 20 + jsonLen;
  const binLen = glbBuf.readUInt32LE(binHeaderOffset);
  const binType = glbBuf.readUInt32LE(binHeaderOffset + 4);
  assert.equal(binLen % 4, 0, 'BIN chunk not 4-byte aligned');
  assert.equal(binType, 0x004e4942, 'Invalid BIN chunk type');
  const binData = glbBuf.subarray(binHeaderOffset + 8, binHeaderOffset + 8 + binLen);

  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  let checkedTris = 0;

  for (const mesh of gltf.meshes) {
    for (const prim of mesh.primitives) {
      assert.ok(typeof prim.material === 'number', 'Primitive missing material index');
      const mat = gltf.materials[prim.material];
      assert.equal(mat.pbrMetallicRoughness.baseColorFactor.length, 4, 'Invalid baseColorFactor');

      const posAcc = gltf.accessors[prim.attributes.POSITION];
      const normAcc = gltf.accessors[prim.attributes.NORMAL];
      const idxAcc = gltf.accessors[prim.indices];

      const posBv = gltf.bufferViews[posAcc.bufferView];
      const normBv = gltf.bufferViews[normAcc.bufferView];
      const idxBv = gltf.bufferViews[idxAcc.bufferView];

      const posArr = new Float32Array(
        binData.buffer,
        binData.byteOffset + posBv.byteOffset + (posAcc.byteOffset || 0),
        posAcc.count * 3
      );
      const normArr = new Float32Array(
        binData.buffer,
        binData.byteOffset + normBv.byteOffset + (normAcc.byteOffset || 0),
        normAcc.count * 3
      );
      const idxArr = new Uint32Array(
        binData.buffer,
        binData.byteOffset + idxBv.byteOffset + (idxAcc.byteOffset || 0),
        idxAcc.count
      );

      for (let i = 0; i < posArr.length; i += 3) {
        if (posArr[i] < minX) minX = posArr[i];
        if (posArr[i] > maxX) maxX = posArr[i];
        if (posArr[i + 1] < minY) minY = posArr[i + 1];
        if (posArr[i + 1] > maxY) maxY = posArr[i + 1];
        if (posArr[i + 2] < minZ) minZ = posArr[i + 2];
        if (posArr[i + 2] > maxZ) maxZ = posArr[i + 2];
      }

      // Verify CCW outward triangle winding agrees with mapped vertex normal!
      for (let t = 0; t < idxArr.length; t += 3) {
        const i0 = idxArr[t] * 3, i1 = idxArr[t + 1] * 3, i2 = idxArr[t + 2] * 3;
        const abx = posArr[i1] - posArr[i0], aby = posArr[i1 + 1] - posArr[i0 + 1], abz = posArr[i1 + 2] - posArr[i0 + 2];
        const acx = posArr[i2] - posArr[i0], acy = posArr[i2 + 1] - posArr[i0 + 1], acz = posArr[i2 + 2] - posArr[i0 + 2];
        const fnx = aby * acz - abz * acy;
        const fny = abz * acx - abx * acz;
        const fnz = abx * acy - aby * acx;
        const area2 = Math.hypot(fnx, fny, fnz);
        if (area2 > 1e-6) {
          const dotN = fnx * normArr[i0] + fny * normArr[i0 + 1] + fnz * normArr[i0 + 2];
          assert.ok(dotN > 0, `Inverted triangle winding detected (dot=${dotN})`);
          checkedTris++;
        }
      }
    }
  }

  return { gltf, bounds: { minX, maxX, minY, maxY, minZ, maxZ }, checkedTris };
}

async function runVerification() {
  await fsp.mkdir(TMP_OUT_DIR, { recursive: true });
  const { server, occt, port } = await startOcctServer({
    port: 3081,
    host: '127.0.0.1',
    forceRegenerateBrep: true
  });
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    console.log('\n[1/5] Verifying all 11 ISO-10303-21 STEP B-Rep files via occt.ReadStepFile...');
    for (const tpl of STANDARD_PART_CATALOG) {
      const stepPath = path.join(DEFAULT_BREP_DIR, `${tpl.code}.step`);
      assert.ok(fs.existsSync(stepPath), `Missing STEP file: ${stepPath}`);
      const buf = new Uint8Array(fs.readFileSync(stepPath));
      const parsed = occt.ReadStepFile(buf, null);
      const expectedSolids = getAnalyticalSubSolids(tpl).length;
      assert.equal(parsed.success, true, `occt.ReadStepFile failed for ${tpl.code}.step`);
      assert.equal(parsed.meshes.length, expectedSolids, `Solid count mismatch for ${tpl.code}.step`);
    }
    console.log('  -> PASS: All 11 .step files parsed with result.success === true and exact multi-solid topology.');

    console.log('[2/5] Verifying GET /occt/health...');
    const health = await httpJson(baseUrl, 'GET', '/occt/health');
    assert.equal(health.ok, true);
    assert.equal(health.precision_mm, 0.001);
    assert.ok(health.cachedShapes >= 11, `Expected >= 11 cached shapes, got ${health.cachedShapes}`);
    console.log(`  -> PASS: cachedShapes=${health.cachedShapes}, kernel="${health.kernel}"`);

    console.log('[3/5] Verifying POST /occt/convert-step & Binary glTF 2.0 (.glb) Coordinate/Winding Spec...');
    const testSteps = [
      {
        stepPath: path.join(DEFAULT_BREP_DIR, 'MIDFRAME_BOSS_BRACKET.step'),
        glbPath: path.join(TMP_OUT_DIR, 'MIDFRAME_BOSS_BRACKET.glb'),
        shapeKey: 'MIDFRAME_BOSS_BRACKET.step'
      },
      {
        stepPath: path.resolve(__dirname, '..', 'node_modules', 'occt-import-js', 'test', 'testfiles', 'rounded-cube', 'rounded-cube.step'),
        glbPath: path.join(TMP_OUT_DIR, 'rounded_cube_test.glb'),
        shapeKey: 'rounded_cube_test.step'
      }
    ];

    for (const item of testSteps) {
      const conv = await httpJson(baseUrl, 'POST', '/occt/convert-step', {
        stepPath: item.stepPath,
        outputGlbPath: item.glbPath,
        shapeKey: item.shapeKey,
        linearDeflection: 0.01
      });
      assert.equal(conv.ok, true);
      assert.ok(conv.triangles > 0);
      const glbBuf = fs.readFileSync(item.glbPath);
      const info = inspectGlbBinary(glbBuf);

      const centerX = (info.bounds.minX + info.bounds.maxX) * 0.5;
      const centerZ = (info.bounds.minZ + info.bounds.maxZ) * 0.5;
      assert.ok(Math.abs(centerX) < 1e-4, `GLB X not centered: ${centerX}`);
      assert.ok(Math.abs(centerZ) < 1e-4, `GLB Z not centered: ${centerZ}`);
      assert.ok(Math.abs(info.bounds.minY) < 1e-5, `GLB bottom Y not aligned to 0: ${info.bounds.minY}`);
      assert.ok(Math.abs(info.bounds.maxY - conv.size_mm.h) < 1e-3, `GLB height mismatch: ${info.bounds.maxY} vs ${conv.size_mm.h}`);
      console.log(
        `  -> PASS: ${path.basename(item.glbPath)} (${glbBuf.length} bytes, ${conv.triangles} tris, ` +
          `size=${JSON.stringify(conv.size_mm)}, ${info.checkedTris} outward normals verified)`
      );
    }

    console.log('[4/5] Verifying POST /occt/tier2-clearance 0.001 mm Micron-Precision Test Cases...');
    // Shifting LI_ION_BAT cy from 26.2 -> 29.688 moves its side FPC tab y_max from 47.200 -> 50.688,
    // yielding an exact analytical gap of 51.100 - 50.688 = 0.412 mm to MLB_LOGIC_PCB!
    // Corner fillet test: inner fillet center at (11.5, 11.5) with R_in = 11.5 - 1.8 = 9.700 mm.
    // Place a 4x4 box so its top-left corner sits at radial distance d = 9.383 mm along 45 deg diagonal -> exact clearance = 9.700 - 9.383 = 0.317 mm!
    const diagOffset = 9.383 / Math.SQRT2;
    const cornerTestX = 11.5 - diagOffset;
    const cornerTestY = 11.5 - diagOffset;

    const clearancePayload = {
      phoneSpec: {
        length: 151.0,
        width: 75.6,
        thickness: 8.3,
        wallThickness: 1.8,
        cornerRadius: 11.5,
        backCoverThickness: 0.7
      },
      pairs: [
        // Case A: Non-convex compound battery FPC tab vs MLB trunk PCB -> exact 0.412 mm
        {
          pairId: 'bat_fpc__mlb_trunk',
          tier1Estimate_mm: 0.40,
          a: { id: 'inst_bat', code: 'LI_ION_BAT', type: 'battery', stepFile: 'LI_ION_BAT.step', cx: 82.8, cy: 29.688, z0: 0.90, rotZ: 0, l: 90.5, w: 42.0, h: 5.35 },
          b: { id: 'inst_mlb', code: 'MLB_LOGIC_PCB', type: 'mlb_pcb', stepFile: 'MLB_LOGIC_PCB.step', cx: 69.5, cy: 61.2, z0: 1.15, rotZ: 0, l: 65.0, w: 20.2, h: 3.85 }
        },
        // Case B: Vertical Z-stacking EMI_COWLING above MLB_LOGIC_PCB -> exact 0.150 mm
        {
          pairId: 'cowling__mlb_zstack',
          tier1Estimate_mm: 0.15,
          a: { id: 'inst_cowling', code: 'EMI_COWLING', type: 'emi_cowling', cx: 69.5, cy: 61.2, z0: 5.15, rotZ: 0, l: 26.0, w: 15.0, h: 0.75 },
          b: { id: 'inst_mlb', code: 'MLB_LOGIC_PCB', type: 'mlb_pcb', cx: 69.5, cy: 61.2, z0: 1.15, rotZ: 0, l: 65.0, w: 20.2, h: 3.85 }
        },
        // Case C: Analytical CNC Midframe inner circular fillet (R_in = 9.700 mm) -> exact 0.317 mm (zero chord error!)
        {
          pairId: 'sensor_box__cnc_fillet',
          tier1Estimate_mm: 0.30,
          a: { id: 'inst_sensor', code: 'KEEP_OUT_PROBE', type: 'keepout', cx: cornerTestX + 2.0, cy: cornerTestY + 2.0, z0: 1.5, rotZ: 0, l: 4.0, w: 4.0, h: 2.0 },
          b: { id: 'cnc_midframe', code: 'CNC_MIDFRAME', isMidframe: true }
        },
        // Case D: OCCT 0.002 mm MeshBVH external STEP (MIDFRAME_BOSS_BRACKET.step, l=22, w=16, h=3.6) vs another bracket separated by 0.184 mm along X
        {
          pairId: 'bracket_a__bracket_b_gap',
          tier1Estimate_mm: 0.18,
          a: { id: 'brk_a', code: 'MIDFRAME_BOSS_BRACKET', stepFile: 'MIDFRAME_BOSS_BRACKET.step', cx: 50.0, cy: 35.0, z0: 1.0, rotZ: 0, l: 22.0, w: 16.0, h: 3.6 },
          b: { id: 'brk_b', code: 'MIDFRAME_BOSS_BRACKET', stepFile: 'MIDFRAME_BOSS_BRACKET.step', cx: 72.184, cy: 35.0, z0: 1.0, rotZ: 0, l: 22.0, w: 16.0, h: 3.6 }
        },
        // Case E: OCCT 0.002 mm MeshBVH intersection & penetration depth (-0.625 mm overlap along X on base plate)
        {
          pairId: 'bracket_a__bracket_c_pen',
          tier1Estimate_mm: -0.60,
          a: { id: 'brk_a', code: 'MIDFRAME_BOSS_BRACKET', stepFile: 'MIDFRAME_BOSS_BRACKET.step', cx: 50.0, cy: 35.0, z0: 1.0, rotZ: 0, l: 22.0, w: 16.0, h: 3.6 },
          b: { id: 'brk_c', code: 'MIDFRAME_BOSS_BRACKET', stepFile: 'MIDFRAME_BOSS_BRACKET.step', cx: 71.375, cy: 35.0, z0: 1.0, rotZ: 0, l: 22.0, w: 16.0, h: 3.6 }
        },
        // Case F: Curved CYLINDRICAL_SURFACE B-Rep (rounded-cube.step, R=5.000mm fillet) vs probe block at 45° diagonal -> exact 0.273 mm!
        {
          pairId: 'curved_cyl_brep__probe',
          tier1Estimate_mm: 0.27,
          a: { id: 'rcube', code: 'ROUNDED_CUBE_BREP', shapeKey: 'rounded_cube_test.step', forceBrepMesh: true, cx: 50.0, cy: 40.0, z0: 0.0, rotZ: 0, l: 10.0, w: 10.0, h: 10.0 },
          b: {
            id: 'probe_diag',
            code: 'KEEP_OUT_DIAG',
            type: 'keepout',
            cx: 50.0 + (5.273 / Math.SQRT2) + 2.0,
            cy: 40.0,
            z0: 5.0 + (5.273 / Math.SQRT2),
            rotZ: 0,
            l: 4.0,
            w: 6.0,
            h: 2.0
          }
        },
        // Case G: Arbitrary SE(3) rotation (rotZ = 37.5 deg) OBB-to-OBB -> exact 0.339 mm!
        {
          pairId: 'rotated_se3_37deg',
          tier1Estimate_mm: 0.34,
          a: { id: 'rot_a', code: 'ROT_BLOCK_A', type: 'keepout', cx: 50.0, cy: 40.0, z0: 1.0, rotZ: 37.5, l: 10.0, w: 6.0, h: 3.0 },
          b: {
            id: 'rot_b',
            code: 'ROT_BLOCK_B',
            type: 'keepout',
            cx: 50.0 + 10.339 * Math.cos((37.5 * Math.PI) / 180),
            cy: 40.0 + 10.339 * Math.sin((37.5 * Math.PI) / 180),
            z0: 1.0,
            rotZ: 37.5,
            l: 10.0,
            w: 6.0,
            h: 3.0
          }
        }
      ]
    };

    const tier2 = await httpJson(baseUrl, 'POST', '/occt/tier2-clearance', clearancePayload);
    assert.equal(tier2.ok, true);
    assert.equal(tier2.results.length, 7);

    const byId = new Map(tier2.results.map((r) => [r.pairId, r]));

    // Assert Case A: 0.412 mm
    const resA = byId.get('bat_fpc__mlb_trunk');
    assert.equal(resA.exactClearance_mm, 0.412, `Expected 0.412 mm, got ${resA.exactClearance_mm}`);
    assert.equal(resA.intersecting, false);
    const distWitnessA = Math.hypot(
      resA.witnessA.x - resA.witnessB.x,
      resA.witnessA.y - resA.witnessB.y,
      resA.witnessA.z - resA.witnessB.z
    );
    assert.ok(Math.abs(distWitnessA - 0.412) <= 0.001, `Witness distance mismatch: ${distWitnessA}`);

    // Assert Case B: 0.150 mm
    const resB = byId.get('cowling__mlb_zstack');
    assert.equal(resB.exactClearance_mm, 0.15, `Expected 0.150 mm, got ${resB.exactClearance_mm}`);

    // Assert Case C: 0.317 mm analytical fillet
    const resC = byId.get('sensor_box__cnc_fillet');
    assert.equal(resC.exactClearance_mm, 0.317, `Expected 0.317 mm on R9.7 fillet, got ${resC.exactClearance_mm}`);
    const filletRadiusCheck = Math.hypot(resC.witnessB.x - 11.5, resC.witnessB.y - 11.5);
    assert.ok(Math.abs(filletRadiusCheck - 9.7) <= 0.002, `Fillet witness point not on R=9.7 arc: ${filletRadiusCheck}`);

    // Assert Case D: 0.184 mm OCCT MeshBVH
    const resD = byId.get('bracket_a__bracket_b_gap');
    assert.equal(resD.exactClearance_mm, 0.184, `Expected 0.184 mm MeshBVH gap, got ${resD.exactClearance_mm}`);
    assert.equal(resD.intersecting, false);

    // Assert Case E: Intersecting OCCT MeshBVH (< 0 mm)
    const resE = byId.get('bracket_a__bracket_c_pen');
    assert.equal(resE.intersecting, true, 'Expected MeshBVH intersection to be true');
    assert.ok(resE.exactClearance_mm <= -0.62 && resE.exactClearance_mm >= -0.63, `Expected ~-0.625 mm penetration, got ${resE.exactClearance_mm}`);

    // Assert Case F: Curved CYLINDRICAL_SURFACE B-Rep at 0.002 mm deflection -> 0.273 mm (within 0.001 mm!)
    const resF = byId.get('curved_cyl_brep__probe');
    assert.ok(Math.abs(resF.exactClearance_mm - 0.273) <= 0.001, `Expected 0.273 mm on curved CYLINDRICAL_SURFACE, got ${resF.exactClearance_mm}`);

    // Assert Case G: Rotated SE(3) 37.5 deg -> exact 0.339 mm
    const resG = byId.get('rotated_se3_37deg');
    assert.equal(resG.exactClearance_mm, 0.339, `Expected 0.339 mm on rotated SE(3) pair, got ${resG.exactClearance_mm}`);

    console.log(
      `  -> PASS: All 7 Tier-2 clearance benchmarks exact to 0.001 mm in ${tier2.elapsedMs} ms ` +
        `(0.412 mm, 0.150 mm, 0.317 mm R9.7 fillet, 0.184 mm MeshBVH, ${resE.exactClearance_mm} mm penetration, ` +
        `${resF.exactClearance_mm} mm curved cylinder B-Rep, ${resG.exactClearance_mm} mm 37.5° SE(3))`
    );

    console.log('[5/5] Verifying POST /occt/modify-step Save-to-Reload Loop & Clean Baseline Reset...');
    // Before modification: CAM_DUAL_ASSY top is z0(0.75) + h(6.45) = 7.200 mm. Put cover plate at z0 = 7.850 mm -> 0.650 mm clearance.
    const camPairReq = {
      pairs: [
        {
          pairId: 'cam__deco_glass',
          a: { id: 'inst_cam', code: 'CAM_DUAL_ASSY', type: 'cam_dual', stepFile: 'CAM_DUAL_ASSY.step', cx: 20.2, cy: 14.5, z0: 0.75, rotZ: 0, l: 27.5, w: 15.6, h: 6.45 },
          b: { id: 'inst_glass', code: 'DECO_GLASS_CAP', type: 'keepout', cx: 14.15, cy: 12.6, z0: 7.85, rotZ: 0, l: 10.0, w: 10.0, h: 0.5 }
        }
      ]
    };

    const beforeMod = await httpJson(baseUrl, 'POST', '/occt/tier2-clearance', camPairReq);
    assert.equal(beforeMod.results[0].exactClearance_mm, 0.65);

    // Modify CAM_DUAL_ASSY.step by +0.425 mm height
    const modRes = await httpJson(baseUrl, 'POST', '/occt/modify-step', {
      code: 'CAM_DUAL_ASSY',
      deltaH: 0.425
    });
    assert.equal(modRes.ok, true);
    assert.equal(modRes.size_mm.h, 6.875, `Expected modified height 6.875 mm, got ${modRes.size_mm.h}`);

    // Re-evaluate clearance -> must drop by 0.425 mm to 0.225 mm!
    const afterMod = await httpJson(baseUrl, 'POST', '/occt/tier2-clearance', camPairReq);
    assert.equal(afterMod.results[0].exactClearance_mm, 0.225, `Expected 0.225 mm after +0.425 deltaH, got ${afterMod.results[0].exactClearance_mm}`);

    // Also test 3D boolean relief cutout modification
    const cutRes = await httpJson(baseUrl, 'POST', '/occt/modify-step', {
      code: 'CAM_DUAL_ASSY',
      operation: 'relief_cutout'
    });
    assert.equal(cutRes.ok, true);
    assert.ok(cutRes.solidCount > 5, `Expected boolean cutout to split solids (>5), got ${cutRes.solidCount}`);

    // Reset CAM_DUAL_ASSY.step cleanly back to catalog baseline (h = 6.450 mm)
    const resetRes = await httpJson(baseUrl, 'POST', '/occt/modify-step', {
      code: 'CAM_DUAL_ASSY',
      reset: true
    });
    assert.equal(resetRes.ok, true);
    assert.equal(resetRes.size_mm.h, 6.45);

    console.log(
      `  -> PASS: /occt/modify-step regenerated CAM_DUAL_ASSY.step (6.450 -> 6.875 mm, clearance 0.650 -> 0.225 mm), ` +
        `tested boolean relief cutout (${cutRes.solidCount} manifold solids), and restored baseline 6.450 mm.`
    );

    console.log('\nALL OCCT SIDECAR VERIFICATION CHECKS PASSED (100% GREEN)!\n');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(TMP_OUT_DIR, { recursive: true, force: true });
  }
}

runVerification().catch((err) => {
  console.error('\n[VERIFICATION FAILED]', err);
  process.exit(1);
});
