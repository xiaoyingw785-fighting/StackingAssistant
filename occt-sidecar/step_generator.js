// occt-sidecar/step_generator.js
// ISO-10303-21 STEP AP214 Multi-Solid B-Rep Generator & Programmatic Feature Modifier
// Produces watertight MANIFOLD_SOLID_BREP / CLOSED_SHELL / ADVANCED_FACE B-Rep models
// compatible with OpenCASCADE (occt-import-js), PTC Creo Parametric, Siemens NX, and FreeCAD.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_BREP_DIR = path.resolve(__dirname, '..', 'data', 'brep');

// Standard 10 smartphone assemblies (matching catalog.json & partSpecs.js) + 1 standalone CNC structural part
export const STANDARD_PART_CATALOG = [
  { code: 'CAM_DUAL_ASSY', type: 'cam_dual', l: 27.5, w: 15.6, h: 6.45, color: '#475569', isStandardAnalytical: true },
  { code: 'TRUEDEPTH_ASSY', type: 'truedepth', l: 12.5, w: 31.0, h: 4.35, color: '#94a3b8', isStandardAnalytical: true },
  { code: 'EARPIECE_BOX', type: 'earpiece_box', l: 14.8, w: 17.5, h: 4.20, color: '#334155', isStandardAnalytical: true },
  { code: 'MLB_LOGIC_PCB', type: 'mlb_pcb', l: 65.0, w: 20.2, h: 3.85, color: '#1e293b', isStandardAnalytical: true },
  { code: 'EMI_COWLING', type: 'emi_cowling', l: 26.0, w: 15.0, h: 0.75, color: '#cbd5e1', isStandardAnalytical: true },
  { code: 'LI_ION_BAT', type: 'battery', l: 91.5, w: 42.5, h: 5.35, color: '#1e293b', isStandardAnalytical: true },
  { code: 'SIM_READER_ASSY', type: 'sim_reader', l: 16.2, w: 17.5, h: 2.45, color: '#94a3b8', isStandardAnalytical: true },
  { code: 'TAPTIC_ENGINE', type: 'taptic_engine', l: 11.2, w: 29.5, h: 4.25, color: '#1f2937', isStandardAnalytical: true },
  { code: 'TAIL_PLUG_FLEX', type: 'charging_flex', l: 19.5, w: 31.0, h: 3.45, color: '#334155', isStandardAnalytical: true },
  { code: 'SPK_BTM_LBOX', type: 'btm_speaker', l: 17.5, w: 20.5, h: 4.50, color: '#27272a', isStandardAnalytical: true },
  { code: 'MIDFRAME_BOSS_BRACKET', type: 'midframe_boss_bracket', l: 22.0, w: 16.0, h: 3.60, color: '#94a3b8', isStandardAnalytical: false }
];

const CODE_TO_TEMPLATE = new Map(STANDARD_PART_CATALOG.map((item) => [item.code, item]));
const TYPE_TO_TEMPLATE = new Map(STANDARD_PART_CATALOG.map((item) => [item.type, item]));

export function getCatalogTemplate(codeOrType) {
  if (!codeOrType) return null;
  const key = String(codeOrType).trim().replace(/\.step$|\.stp$/i, '');
  return CODE_TO_TEMPLATE.get(key) || CODE_TO_TEMPLATE.get(key.toUpperCase()) || TYPE_TO_TEMPLATE.get(key.toLowerCase()) || null;
}

function makeOctagonPolygon(cx, cy, radius) {
  const pts = [];
  for (let i = 0; i < 8; i++) {
    const angle = (i * Math.PI) / 4 + Math.PI / 8;
    pts.push([cx + radius * Math.cos(angle), cy + radius * Math.sin(angle)]);
  }
  return pts;
}

/**
 * Exact Float64 compound sub-solid specification matching public/js/partSpecs.js 1:1,
 * plus custom CNC structural bracket MIDFRAME_BOSS_BRACKET.
 */
export function getAnalyticalSubSolids(comp) {
  const L = Number(comp.l);
  const W = Number(comp.w);
  const H = Number(comp.h);

  switch (comp.type) {
    case 'cam_dual': {
      const bodyW = W * 0.76;
      const bodyDy = -W * 0.12;
      return [
        { tag: '主摄金属腔体', stepTag: 'MAIN_CAM_CAVITY', dx: -L * 0.22, dy: bodyDy, zRel: 0, dl: L * 0.48, dw: bodyW, dh: H * 0.68, color: '#334155' },
        { tag: '主摄光学镜筒', stepTag: 'MAIN_OPTICAL_BARREL', dx: -L * 0.22, dy: bodyDy, zRel: H * 0.68, dl: L * 0.38, dw: bodyW * 0.82, dh: H * 0.32, color: '#1e293b' },
        { tag: '副摄金属腔体', stepTag: 'SUB_CAM_CAVITY', dx: L * 0.23, dy: bodyDy - W * 0.03, zRel: 0, dl: L * 0.44, dw: bodyW * 0.90, dh: H * 0.64, color: '#475569' },
        { tag: '副摄光学镜筒', stepTag: 'SUB_OPTICAL_BARREL', dx: L * 0.23, dy: bodyDy - W * 0.03, zRel: H * 0.64, dl: L * 0.34, dw: bodyW * 0.74, dh: H * 0.30, color: '#1e293b' },
        { tag: '双排FPC折弯排线', stepTag: 'DUAL_FPC_FLEX', dx: L * 0.10, dy: W * 0.34, zRel: 0.15, dl: L * 0.64, dw: W * 0.30, dh: 0.75, color: '#18181b' }
      ];
    }

    case 'truedepth': {
      return [
        { tag: '原深感银色CNC支架', stepTag: 'TRUEDEPTH_CNC_BRACKET', dx: -L * 0.22, dy: 0, zRel: 0.7, dl: L * 0.52, dw: W * 0.94, dh: Math.max(0.2, H - 0.7), color: '#cbd5e1' },
        { tag: '点阵与前摄FPC排线组', stepTag: 'DOT_PROJECTOR_FPC', dx: L * 0.24, dy: W * 0.08, zRel: 0.05, dl: L * 0.48, dw: W * 0.62, dh: 0.80, color: '#18181b' }
      ];
    }

    case 'earpiece_box': {
      return [
        { tag: '主发声音腔', stepTag: 'EARPIECE_MAIN_CHAMBER', dx: -L * 0.06, dy: -W * 0.08, zRel: 0, dl: L * 0.76, dw: W * 0.72, dh: H, color: '#27272a' },
        { tag: '侧出导音腔与安装耳', stepTag: 'ACOUSTIC_DUCT_LUG', dx: L * 0.18, dy: W * 0.32, zRel: 0, dl: L * 0.50, dw: W * 0.32, dh: H * 0.72, color: '#3f3f46' }
      ];
    }

    case 'mlb_pcb': {
      const pcbT = Math.min(1.05, H * 0.28);
      const shieldH = Math.max(0.6, H - pcbT);
      return [
        { tag: '主板前段异形窄颈PCB', stepTag: 'MLB_NARROW_NECK_PCB', dx: -L * 0.31, dy: W * 0.12, zRel: 0, dl: L * 0.38, dw: W * 0.76, dh: pcbT, color: '#18181b' },
        { tag: '主板主躯干高密PCB', stepTag: 'MLB_MAIN_TRUNK_PCB', dx: L * 0.19, dy: 0, zRel: 0, dl: L * 0.62, dw: W, dh: pcbT, color: '#18181b' },
        { tag: '上层异形金属屏蔽罩', stepTag: 'UPPER_EMI_SHIELD_CAN', dx: -L * 0.27, dy: W * 0.15, zRel: pcbT, dl: L * 0.30, dw: W * 0.62, dh: shieldH * 0.92, color: '#cbd5e1' },
        { tag: '核心SoC处理器封装', stepTag: 'AP_SOC_PACKAGE', dx: L * 0.05, dy: W * 0.08, zRel: pcbT, dl: L * 0.24, dw: W * 0.56, dh: shieldH * 0.78, color: '#27272a' },
        { tag: '射频功放金属屏蔽罩', stepTag: 'RF_PA_SHIELD_CAN', dx: L * 0.33, dy: W * 0.05, zRel: pcbT, dl: L * 0.26, dw: W * 0.68, dh: shieldH, color: '#94a3b8' },
        { tag: '镀金B2B连接器阵列', stepTag: 'GOLD_B2B_HEADER_ARRAY', dx: -L * 0.04, dy: -W * 0.34, zRel: pcbT, dl: L * 0.48, dw: W * 0.24, dh: Math.min(1.4, shieldH * 0.55), color: '#eab308' }
      ];
    }

    case 'emi_cowling': {
      return [
        { tag: '不锈钢压片主梁', stepTag: 'COWLING_SPINE_PLATE', dx: 0, dy: W * 0.22, zRel: 0, dl: L, dw: W * 0.54, dh: H, color: '#e2e8f0' },
        { tag: '压片左折弯扣耳', stepTag: 'COWLING_CLIP_LEFT', dx: -L * 0.32, dy: -W * 0.22, zRel: 0, dl: L * 0.34, dw: W * 0.44, dh: H, color: '#cbd5e1' },
        { tag: '压片右折弯扣耳', stepTag: 'COWLING_CLIP_RIGHT', dx: L * 0.34, dy: -W * 0.20, zRel: 0, dl: L * 0.30, dw: W * 0.46, dh: H, color: '#cbd5e1' }
      ];
    }

    case 'battery': {
      const mainW = W * 0.91;
      const mainDy = -W * 0.045;
      return [
        { tag: '黑皮高密锂电芯主体', stepTag: 'POUCH_CELL_CORE', dx: 0, dy: mainDy, zRel: 0, dl: L * 0.97, dw: mainW, dh: H, color: '#18181b' },
        { tag: '顶部保护板封口台阶', stepTag: 'BMS_PROTECTION_LEDGE', dx: -L * 0.47, dy: mainDy, zRel: 0, dl: L * 0.06, dw: mainW * 0.90, dh: H * 0.58, color: '#27272a' },
        { tag: '侧出电源FPC排线', stepTag: 'POWER_B2B_FPC_TAB', dx: L * 0.15, dy: W * 0.44, zRel: 0.65, dl: Math.min(14, L * 0.16), dw: W * 0.12, dh: 0.90, color: '#09090b' }
      ];
    }

    case 'taptic_engine': {
      return [
        { tag: '线性马达振子腔体', stepTag: 'LRA_ACTUATOR_HOUSING', dx: 0, dy: 0, zRel: 0, dl: L * 0.88, dw: W * 0.80, dh: H, color: '#1f2937' },
        { tag: '左CNC螺丝固定耳', stepTag: 'LEFT_MOUNT_FLANGE', dx: -L * 0.12, dy: -W * 0.45, zRel: 0, dl: L * 0.42, dw: W * 0.12, dh: 1.0, color: '#94a3b8' },
        { tag: '右CNC螺丝固定耳', stepTag: 'RIGHT_MOUNT_FLANGE', dx: L * 0.15, dy: W * 0.45, zRel: 0, dl: L * 0.42, dw: W * 0.12, dh: 1.0, color: '#94a3b8' }
      ];
    }

    case 'charging_flex': {
      return [
        { tag: '尾插CNC金属接口座', stepTag: 'USBC_RECEPTACLE_SHELL', dx: L * 0.24, dy: -W * 0.12, zRel: 0, dl: L * 0.50, dw: W * 0.32, dh: H, color: '#cbd5e1' },
        { tag: '底部双硅麦与气压计封套', stepTag: 'MEMS_MIC_BARO_BOOT', dx: L * 0.30, dy: -W * 0.36, zRel: 0, dl: L * 0.32, dw: W * 0.22, dh: H * 0.72, color: '#27272a' },
        { tag: '尾插横向汇流排线', stepTag: 'TAIL_BUS_FPC_BRIDGE', dx: L * 0.12, dy: W * 0.14, zRel: 0.1, dl: L * 0.34, dw: W * 0.48, dh: 0.65, color: '#18181b' },
        { tag: '上行主板连接FPC长臂', stepTag: 'UPSTREAM_MLB_FPC_ARM', dx: -L * 0.20, dy: W * 0.34, zRel: 0.2, dl: L * 0.58, dw: W * 0.24, dh: 0.75, color: '#18181b' }
      ];
    }

    case 'sim_reader': {
      return [
        { tag: '不锈钢6孔SIM读卡笼', stepTag: 'SIM_READER_SHIELD_CAGE', dx: 0, dy: -W * 0.10, zRel: 0, dl: L * 0.90, dw: W * 0.74, dh: H, color: '#cbd5e1' },
        { tag: '镂空Nano-SIM金属卡托', stepTag: 'NANO_SIM_EJECT_TRAY', dx: 0, dy: W * 0.34, zRel: 0.35, dl: L * 0.82, dw: W * 0.28, dh: 1.35, color: '#334155' }
      ];
    }

    case 'btm_speaker': {
      return [
        { tag: '外放音腔主腔体', stepTag: 'BTM_SPK_MAIN_BOX', dx: L * 0.14, dy: 0, zRel: 0, dl: L * 0.70, dw: W * 0.94, dh: H, color: '#18181b' },
        { tag: '音腔侧翼延伸腔', stepTag: 'BTM_SPK_SIDE_WING', dx: -L * 0.26, dy: W * 0.18, zRel: 0, dl: L * 0.38, dw: W * 0.58, dh: H * 0.86, color: '#27272a' }
      ];
    }

    case 'midframe_boss_bracket': {
      const baseH = Math.min(1.15, H * 0.32);
      const ribH = Math.max(0.5, H * 0.34);
      const bossH = Math.max(0.6, H - baseH);
      const bossR = Math.min(1.75, Math.min(L, W) * 0.11);
      return [
        { tag: 'CNC中框L型主基板', stepTag: 'CNC_BRACKET_MAIN_PLATE', dx: 0, dy: -W * 0.24, zRel: 0, dl: L, dw: W * 0.52, dh: baseH, color: '#94a3b8' },
        { tag: 'CNC侧翼连接耳板', stepTag: 'CNC_BRACKET_SIDE_ARM', dx: -L * 0.27, dy: W * 0.24, zRel: 0, dl: L * 0.46, dw: W * 0.52, dh: baseH, color: '#94a3b8' },
        { tag: '加强筋横梁台阶', stepTag: 'CNC_STIFFENER_RIB', dx: 0.05 * L, dy: -W * 0.22, zRel: baseH, dl: L * 0.62, dw: W * 0.22, dh: ribH, color: '#475569' },
        {
          tag: '左M1.2八角定位螺柱',
          stepTag: 'LEFT_M12_STANDOFF_BOSS',
          dx: -L * 0.32,
          dy: W * 0.28,
          zRel: baseH,
          dl: bossR * 2,
          dw: bossR * 2,
          dh: bossH,
          polygon: makeOctagonPolygon(-L * 0.32, W * 0.28, bossR),
          color: '#cbd5e1'
        },
        {
          tag: '右M1.2八角定位螺柱',
          stepTag: 'RIGHT_M12_STANDOFF_BOSS',
          dx: L * 0.36,
          dy: -W * 0.24,
          zRel: baseH,
          dl: bossR * 2,
          dw: bossR * 2,
          dh: bossH,
          polygon: makeOctagonPolygon(L * 0.36, -W * 0.24, bossR),
          color: '#cbd5e1'
        },
        { tag: '镀金接地弹片触点', stepTag: 'EMI_GROUND_SPRING_PAD', dx: -L * 0.27, dy: -W * 0.06, zRel: baseH, dl: L * 0.20, dw: W * 0.16, dh: Math.min(0.65, ribH), color: '#eab308' }
      ];
    }

    default:
      return [
        {
          tag: comp.name || comp.code || 'SOLID_BODY',
          stepTag: sanitizeStepString(comp.code || comp.name || 'SOLID_BODY'),
          dx: 0,
          dy: 0,
          zRel: 0,
          dl: Math.max(0.2, L || 10),
          dw: Math.max(0.2, W || 10),
          dh: Math.max(0.1, H || 2),
          color: comp.color || '#3b82f6'
        }
      ];
  }
}

function sanitizeStepString(str) {
  const s = String(str || 'PART')
    .replace(/'/g, '')
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  return s || 'SOLID_FEATURE';
}

function fmtStepReal(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || Math.abs(n) < 1e-12) return '0.';
  // Format with up to 6 decimal digits (sub-nanometer fidelity) and ensure trailing decimal point per STEP real syntax
  const fixed = Number(n.toFixed(6)).toString();
  if (fixed.includes('.') || fixed.includes('e') || fixed.includes('E')) {
    return fixed;
  }
  return `${fixed}.`;
}

function parseHexToRgb01(hex) {
  const clean = String(hex || '#94a3b8').trim().replace(/^#/, '');
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [r, g, b];
    }
  }
  return [0.58, 0.64, 0.72];
}

function ensureCCWPolygon(points) {
  let area2 = 0;
  const n = points.length;
  for (let i = 0; i < n; i++) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % n];
    area2 += x1 * y2 - x2 * y1;
  }
  return area2 >= 0 ? points.slice() : points.slice().reverse();
}

/**
 * Boolean 3D box subtraction on axis-aligned sub-boxes:
 * Splits any sub-box intersecting `cutBox` ({ dx, dy, zRel, dl, dw, dh }) into up to 6 non-overlapping manifold sub-boxes.
 * Enables real B-Rep relief cutout features for `/occt/modify-step` Creo Save-to-Reload!
 */
export function subtractCutoutFromSubBoxes(subBoxes, cutBox) {
  const cx0 = cutBox.dx - cutBox.dl / 2;
  const cx1 = cutBox.dx + cutBox.dl / 2;
  const cy0 = cutBox.dy - cutBox.dw / 2;
  const cy1 = cutBox.dy + cutBox.dw / 2;
  const cz0 = cutBox.zRel;
  const cz1 = cutBox.zRel + cutBox.dh;
  const EPS = 1e-4;

  const result = [];
  for (const box of subBoxes) {
    if (Array.isArray(box.polygon) && box.polygon.length !== 4) {
      result.push(box);
      continue;
    }
    const bx0 = box.dx - box.dl / 2;
    const bx1 = box.dx + box.dl / 2;
    const by0 = box.dy - box.dw / 2;
    const by1 = box.dy + box.dw / 2;
    const bz0 = box.zRel;
    const bz1 = box.zRel + box.dh;

    const ix0 = Math.max(bx0, cx0);
    const ix1 = Math.min(bx1, cx1);
    const iy0 = Math.max(by0, cy0);
    const iy1 = Math.min(by1, cy1);
    const iz0 = Math.max(bz0, cz0);
    const iz1 = Math.min(bz1, cz1);

    if (ix1 - ix0 <= EPS || iy1 - iy0 <= EPS || iz1 - iz0 <= EPS) {
      result.push(box);
      continue;
    }

    const pushPiece = (x0, x1, y0, y1, z0, z1, suffix) => {
      if (x1 - x0 <= EPS || y1 - y0 <= EPS || z1 - z0 <= EPS) return;
      result.push({
        ...box,
        polygon: undefined,
        tag: `${box.tag || 'SOLID'}_${suffix}`,
        stepTag: `${sanitizeStepString(box.stepTag || box.tag)}_${suffix}`,
        dx: (x0 + x1) * 0.5,
        dy: (y0 + y1) * 0.5,
        zRel: z0,
        dl: x1 - x0,
        dw: y1 - y0,
        dh: z1 - z0
      });
    };

    // 1. Left (-X) & Right (+X) full-Y, full-Z slabs
    pushPiece(bx0, ix0, by0, by1, bz0, bz1, 'XM');
    pushPiece(ix1, bx1, by0, by1, bz0, bz1, 'XP');
    // 2. Front (-Y) & Back (+Y) clamped-X, full-Z slabs
    pushPiece(ix0, ix1, by0, iy0, bz0, bz1, 'YM');
    pushPiece(ix0, ix1, iy1, by1, bz0, bz1, 'YP');
    // 3. Bottom (-Z) & Top (+Z) clamped-X, clamped-Y slabs
    pushPiece(ix0, ix1, iy0, iy1, bz0, iz0, 'ZM');
    pushPiece(ix0, ix1, iy0, iy1, iz1, bz1, 'ZP');
  }

  return result;
}

/**
 * Generates an ISO-10303-21 STEP AP214 string containing one or more watertight MANIFOLD_SOLID_BREP solids
 * with per-solid COLOUR_RGB presentation styling and millimeter length units.
 */
export function buildCompoundStepString(partName, subBoxes) {
  if (!Array.isArray(subBoxes) || subBoxes.length === 0) {
    throw new Error(`buildCompoundStepString requires at least 1 sub-solid for ${partName}`);
  }

  const cleanPart = sanitizeStepString(partName);
  const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const dataLines = [];
  let nextId = 1;

  const add = (expr) => {
    const ref = `#${nextId++}`;
    dataLines.push(`${ref} = ${expr};`);
    return ref;
  };

  const addPoint = (x, y, z) =>
    add(`CARTESIAN_POINT('',(${fmtStepReal(x)},${fmtStepReal(y)},${fmtStepReal(z)}))`);

  const addDir = (x, y, z) =>
    add(`DIRECTION('',(${fmtStepReal(x)},${fmtStepReal(y)},${fmtStepReal(z)}))`);

  // 1. Product & Application Context
  const appCtx = add("APPLICATION_CONTEXT('core data for automotive mechanical design processes')");
  add(`APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,${appCtx})`);
  const prodCtx = add(`PRODUCT_CONTEXT('',${appCtx},'mechanical')`);
  const prod = add(`PRODUCT('${cleanPart}','${cleanPart}','',(${prodCtx}))`);
  add(`PRODUCT_RELATED_PRODUCT_CATEGORY('part',$,(${prod}))`);
  const pdf = add(`PRODUCT_DEFINITION_FORMATION('','',${prod})`);
  const pdc = add(`PRODUCT_DEFINITION_CONTEXT('part definition',${appCtx},'design')`);
  const pd = add(`PRODUCT_DEFINITION('design','',${pdf},${pdc})`);
  const pds = add(`PRODUCT_DEFINITION_SHAPE('','',${pd})`);

  // 2. Units (Millimeter, Radian, Steradian) & 0.000001 mm Geometric Uncertainty Context
  const lenUnit = add('( LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.) )');
  const angUnit = add('( NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.) )');
  const solUnit = add('( NAMED_UNIT(*) SI_UNIT($,.STERADIAN.) SOLID_ANGLE_UNIT() )');
  const uncert = add(
    `UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-06),${lenUnit},'distance_accuracy_value','confusion accuracy')`
  );
  const geomCtx = add(
    `( GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((${uncert})) GLOBAL_UNIT_ASSIGNED_CONTEXT((${lenUnit},${angUnit},${solUnit})) REPRESENTATION_CONTEXT('Context #1','3D Context with UNIT and UNCERTAINTY') )`
  );

  // 3. Shared Canonical Directions & Root Placement
  const originPt = addPoint(0, 0, 0);
  const dirPosZ = addDir(0, 0, 1);
  const dirNegZ = addDir(0, 0, -1);
  const dirPosX = addDir(1, 0, 0);
  const rootAxis = add(`AXIS2_PLACEMENT_3D('',${originPt},${dirPosZ},${dirPosX})`);
  const vecPosZ = add(`VECTOR('',${dirPosZ},1.)`);

  const solidRefs = [];
  const styledItemRefs = [];

  for (let idx = 0; idx < subBoxes.length; idx++) {
    const s = subBoxes[idx];
    const solidLabel = sanitizeStepString(s.stepTag || s.tag || `${cleanPart}_SOLID_${idx + 1}`);
    const z0 = Number(s.zRel ?? 0);
    const dh = Math.max(1e-3, Number(s.dh ?? 1));
    const z1 = z0 + dh;

    let poly2d;
    if (Array.isArray(s.polygon) && s.polygon.length >= 3) {
      poly2d = ensureCCWPolygon(s.polygon.map(([px, py]) => [Number(px), Number(py)]));
    } else {
      const dx = Number(s.dx ?? 0);
      const dy = Number(s.dy ?? 0);
      const dl = Math.max(1e-3, Number(s.dl ?? 1));
      const dw = Math.max(1e-3, Number(s.dw ?? 1));
      const x0 = dx - dl * 0.5;
      const x1 = dx + dl * 0.5;
      const y0 = dy - dw * 0.5;
      const y1 = dy + dw * 0.5;
      poly2d = [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1]
      ];
    }

    const n = poly2d.length;
    const bPts = new Array(n);
    const tPts = new Array(n);
    const bVerts = new Array(n);
    const tVerts = new Array(n);

    for (let i = 0; i < n; i++) {
      const [px, py] = poly2d[i];
      bPts[i] = addPoint(px, py, z0);
      tPts[i] = addPoint(px, py, z1);
      bVerts[i] = add(`VERTEX_POINT('',${bPts[i]})`);
      tVerts[i] = add(`VERTEX_POINT('',${tPts[i]})`);
    }

    const edgeBottom = new Array(n);
    const edgeTop = new Array(n);
    const edgeVert = new Array(n);
    const sideTangents = new Array(n);
    const sideOutNormals = new Array(n);

    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      const [xA, yA] = poly2d[i];
      const [xB, yB] = poly2d[next];
      const ex = xB - xA;
      const ey = yB - yA;
      const eLen = Math.hypot(ex, ey) || 1;
      const ux = ex / eLen;
      const uy = ey / eLen;

      const tanDir = addDir(ux, uy, 0);
      // Outward normal for CCW loop: tangent x (+Z) = (uy, -ux, 0)
      const outDir = addDir(uy, -ux, 0);
      sideTangents[i] = tanDir;
      sideOutNormals[i] = outDir;

      const edgeVec = add(`VECTOR('',${tanDir},1.)`);
      const lineB = add(`LINE('',${bPts[i]},${edgeVec})`);
      const lineT = add(`LINE('',${tPts[i]},${edgeVec})`);
      const lineV = add(`LINE('',${bPts[i]},${vecPosZ})`);

      edgeBottom[i] = add(`EDGE_CURVE('',${bVerts[i]},${bVerts[next]},${lineB},.T.)`);
      edgeTop[i] = add(`EDGE_CURVE('',${tVerts[i]},${tVerts[next]},${lineT},.T.)`);
      edgeVert[i] = add(`EDGE_CURVE('',${bVerts[i]},${tVerts[i]},${lineV},.T.)`);
    }

    const faceRefs = [];

    // Bottom face (outward normal = -Z): reverse bottom edges so loop is CCW around -Z
    const bottomOriented = [];
    for (let i = n - 1; i >= 0; i--) {
      bottomOriented.push(add(`ORIENTED_EDGE('',*,*,${edgeBottom[i]},.F.)`));
    }
    const bottomLoop = add(`EDGE_LOOP('',(${bottomOriented.join(',')}))`);
    const bottomBound = add(`FACE_OUTER_BOUND('',${bottomLoop},.T.)`);
    const bottomAxis = add(`AXIS2_PLACEMENT_3D('',${bPts[0]},${dirNegZ},${dirPosX})`);
    const bottomPlane = add(`PLANE('',${bottomAxis})`);
    faceRefs.push(add(`ADVANCED_FACE('',(${bottomBound}),${bottomPlane},.T.)`));

    // Top face (outward normal = +Z): forward top edges so loop is CCW around +Z
    const topOriented = [];
    for (let i = 0; i < n; i++) {
      topOriented.push(add(`ORIENTED_EDGE('',*,*,${edgeTop[i]},.T.)`));
    }
    const topLoop = add(`EDGE_LOOP('',(${topOriented.join(',')}))`);
    const topBound = add(`FACE_OUTER_BOUND('',${topLoop},.T.)`);
    const topAxis = add(`AXIS2_PLACEMENT_3D('',${tPts[0]},${dirPosZ},${dirPosX})`);
    const topPlane = add(`PLANE('',${topAxis})`);
    faceRefs.push(add(`ADVANCED_FACE('',(${topBound}),${topPlane},.T.)`));

    // N Lateral faces
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      const oe0 = add(`ORIENTED_EDGE('',*,*,${edgeBottom[i]},.T.)`);
      const oe1 = add(`ORIENTED_EDGE('',*,*,${edgeVert[next]},.T.)`);
      const oe2 = add(`ORIENTED_EDGE('',*,*,${edgeTop[i]},.F.)`);
      const oe3 = add(`ORIENTED_EDGE('',*,*,${edgeVert[i]},.F.)`);
      const sideLoop = add(`EDGE_LOOP('',(${oe0},${oe1},${oe2},${oe3}))`);
      const sideBound = add(`FACE_OUTER_BOUND('',${sideLoop},.T.)`);
      const sideAxis = add(`AXIS2_PLACEMENT_3D('',${bPts[i]},${sideOutNormals[i]},${sideTangents[i]})`);
      const sidePlane = add(`PLANE('',${sideAxis})`);
      faceRefs.push(add(`ADVANCED_FACE('',(${sideBound}),${sidePlane},.T.)`));
    }

    const shell = add(`CLOSED_SHELL('',(${faceRefs.join(',')}))`);
    const solid = add(`MANIFOLD_SOLID_BREP('${solidLabel}',${shell})`);
    solidRefs.push(solid);

    // Per-solid RGB color assignment
    const [r, g, b] = parseHexToRgb01(s.color);
    const col = add(`COLOUR_RGB('',${fmtStepReal(r)},${fmtStepReal(g)},${fmtStepReal(b)})`);
    const fillCol = add(`FILL_AREA_STYLE_COLOUR('',${col})`);
    const fillStyle = add(`FILL_AREA_STYLE('',(${fillCol}))`);
    const surfFill = add(`SURFACE_STYLE_FILL_AREA(${fillStyle})`);
    const sideStyle = add(`SURFACE_SIDE_STYLE('',(${surfFill}))`);
    const styleUsage = add(`SURFACE_STYLE_USAGE(.BOTH.,${sideStyle})`);
    const styleAssign = add(`PRESENTATION_STYLE_ASSIGNMENT((${styleUsage}))`);
    const styledItem = add(`STYLED_ITEM('${solidLabel}_COLOR',(${styleAssign}),${solid})`);
    styledItemRefs.push(styledItem);
  }

  const absr = add(
    `ADVANCED_BREP_SHAPE_REPRESENTATION('${cleanPart}',(${rootAxis},${solidRefs.join(',')}),${geomCtx})`
  );
  add(`SHAPE_DEFINITION_REPRESENTATION(${pds},${absr})`);
  add(`MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION('',(${styledItemRefs.join(',')}),${geomCtx})`);

  return [
    'ISO-10303-21;',
    'HEADER;',
    "FILE_DESCRIPTION(('StackingAssistant OpenCASCADE Multi-Solid B-Rep Assembly'),'2;1');",
    `FILE_NAME('${cleanPart}.step','${timestamp}',('StackingAssistant OCCT Kernel'),('Smartphone MD Architecture'),'StackingAssistant STEP AP214 Generator v3.0','OpenCASCADE / PTC Creo Bridge','');`,
    "FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));",
    'ENDSEC;',
    'DATA;',
    ...dataLines,
    'ENDSEC;',
    'END-ISO-10303-21;',
    ''
  ].join('\n');
}

/**
 * Writes a multi-solid compound ISO-10303-21 `.step` B-Rep file to disk.
 * Exported as required for programmatic STEP generation and `/occt/modify-step` Save-to-Reload.
 */
export async function writeCompoundStepFile(filePath, partName, subBoxes) {
  const stepContent = buildCompoundStepString(partName, subBoxes);
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, stepContent, 'utf8');
  return {
    filePath,
    partName,
    solidCount: subBoxes.length,
    byteLength: Buffer.byteLength(stepContent, 'utf8')
  };
}

/**
 * Ensures all 10 smartphone assembly `.step` files plus `MIDFRAME_BOSS_BRACKET.step` exist in `brepDir`.
 */
export async function ensureDefaultStepLibrary(brepDir = DEFAULT_BREP_DIR, { force = false } = {}) {
  await fsp.mkdir(brepDir, { recursive: true });
  const generated = [];

  for (const tpl of STANDARD_PART_CATALOG) {
    const filePath = path.join(brepDir, `${tpl.code}.step`);
    if (force || !fs.existsSync(filePath)) {
      const subBoxes = getAnalyticalSubSolids(tpl);
      const info = await writeCompoundStepFile(filePath, tpl.code, subBoxes);
      generated.push({ ...info, created: true, template: tpl });
    } else {
      generated.push({
        filePath,
        partName: tpl.code,
        solidCount: getAnalyticalSubSolids(tpl).length,
        created: false,
        template: tpl
      });
    }
  }

  return generated;
}

/**
 * Computes bounding envelope `{ l, w, h }` of an array of subBoxes/polygon solids.
 */
export function computeSubBoxesEnvelope(subBoxes) {
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;

  for (const s of subBoxes) {
    const z0 = Number(s.zRel ?? 0);
    const z1 = z0 + Math.max(0, Number(s.dh ?? 0));
    if (z0 < minZ) minZ = z0;
    if (z1 > maxZ) maxZ = z1;

    if (Array.isArray(s.polygon) && s.polygon.length >= 3) {
      for (const [px, py] of s.polygon) {
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
    } else {
      const x0 = Number(s.dx ?? 0) - Number(s.dl ?? 0) * 0.5;
      const x1 = Number(s.dx ?? 0) + Number(s.dl ?? 0) * 0.5;
      const y0 = Number(s.dy ?? 0) - Number(s.dw ?? 0) * 0.5;
      const y1 = Number(s.dy ?? 0) + Number(s.dw ?? 0) * 0.5;
      if (x0 < minX) minX = x0;
      if (x1 > maxX) maxX = x1;
      if (y0 < minY) minY = y0;
      if (y1 > maxY) maxY = y1;
    }
  }

  if (!Number.isFinite(minX)) {
    return { l: 0, w: 0, h: 0 };
  }

  return {
    l: Number((maxX - minX).toFixed(3)),
    w: Number((maxY - minY).toFixed(3)),
    h: Number((maxZ - minZ).toFixed(3)),
    bounds: { minX, maxX, minY, maxY, minZ, maxZ }
  };
}
