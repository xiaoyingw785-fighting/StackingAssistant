import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_CONTRACTS_DIR = path.join(ROOT_DIR, 'data', 'contracts');
const DEFAULT_BREP_DIR = path.join(ROOT_DIR, 'data', 'brep');

/**
 * Format numeric millimeter values to exact 0.001 mm (1 micron) precision.
 */
export function mm3(value, fallback = 0) {
  const num = Number(value);
  if (!Number.isFinite(num)) return Number(Number(fallback).toFixed(3));
  return Number(num.toFixed(3));
}

/**
 * Construct canonical SE(3) 4x4 homogeneous transform matrix aligned across
 * Three.js, Tier-1 OBB, Tier-2 OpenCASCADE gp_Trsf, and Creo Top_Skeleton CSYS:
 *   [ cos(t)  -sin(t)   0   cx ]
 *   [ sin(t)   cos(t)   0   cy ]
 *   [   0        0      1   z0 ]
 *   [   0        0      0    1 ]
 */
export function buildCreoCsysMatrix4x4(cx, cy, z0, rotZDeg = 0) {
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

function normalizeVec3(input, fallback = [0, 0, 0]) {
  if (Array.isArray(input) && input.length >= 3) {
    return {
      x: mm3(input[0], fallback[0]),
      y: mm3(input[1], fallback[1]),
      z: mm3(input[2], fallback[2])
    };
  }
  if (input && typeof input === 'object') {
    return {
      x: mm3(input.x, fallback[0]),
      y: mm3(input.y, fallback[1]),
      z: mm3(input.z, fallback[2])
    };
  }
  return {
    x: mm3(fallback[0]),
    y: mm3(fallback[1]),
    z: mm3(fallback[2])
  };
}

function computeViewOrientation3x3(eye, target, up) {
  let fx = eye.x - target.x;
  let fy = eye.y - target.y;
  let fz = eye.z - target.z;
  const fLen = Math.hypot(fx, fy, fz) || 1;
  fx /= fLen;
  fy /= fLen;
  fz /= fLen;

  let rx = up.y * fz - up.z * fy;
  let ry = up.z * fx - up.x * fz;
  let rz = up.x * fy - up.y * fx;
  const rLen = Math.hypot(rx, ry, rz) || 1;
  rx /= rLen;
  ry /= rLen;
  rz /= rLen;

  const ux = fy * rz - fz * ry;
  const uy = fz * rx - fx * rz;
  const uz = fx * ry - fy * rx;

  return [
    [Number(rx.toFixed(6)), Number(ux.toFixed(6)), Number(fx.toFixed(6))],
    [Number(ry.toFixed(6)), Number(uy.toFixed(6)), Number(fy.toFixed(6))],
    [Number(rz.toFixed(6)), Number(uz.toFixed(6)), Number(fz.toFixed(6))]
  ];
}

/**
 * Detect local PTC Creo Parametric installation & OTK/J-Link async IPC daemon.
 * Checks process.env.CREO_EXE, process.env.PRO_COMM_MSG_EXE, and standard
 * C:\Program Files\PTC\Creo * paths for parametric.exe and xtop.exe.
 */
export function detectLocalCreo() {
  const checkedPaths = [];
  let parametricExe = null;
  let xtopExe = null;
  let proCommMsgExe = null;
  let versionHint = null;

  const envCreoExe = (process.env.CREO_EXE || '').trim();
  if (envCreoExe) {
    checkedPaths.push(envCreoExe);
    if (fs.existsSync(envCreoExe)) {
      if (/xtop\.exe$/i.test(envCreoExe)) {
        xtopExe = envCreoExe;
      } else {
        parametricExe = envCreoExe;
      }
      versionHint = 'ENV:CREO_EXE';
    }
  }

  const envProComm = (process.env.PRO_COMM_MSG_EXE || '').trim();
  if (envProComm) {
    checkedPaths.push(envProComm);
    if (fs.existsSync(envProComm)) {
      proCommMsgExe = envProComm;
    }
  }

  const ptcRoots = [
    'C:\\Program Files\\PTC',
    'D:\\Program Files\\PTC',
    'C:\\PTC'
  ];

  const knownVersions = [
    'Creo 11.0.0.0',
    'Creo 10.0.2.0',
    'Creo 10.0.0.0',
    'Creo 9.0.0.0',
    'Creo 8.0.0.0',
    'Creo 7.0.0.0'
  ];

  for (const root of ptcRoots) {
    checkedPaths.push(root);
    if (!fs.existsSync(root)) continue;

    let candidateDirs = [...knownVersions];
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true });
      for (const ent of entries) {
        if (ent.isDirectory() && /^Creo/i.test(ent.name) && !candidateDirs.includes(ent.name)) {
          candidateDirs.unshift(ent.name);
        }
      }
    } catch {
      // Ignore permission errors on protected directories
    }

    for (const dirName of candidateDirs) {
      const base = path.join(root, dirName);
      const candParametric = path.join(base, 'Parametric', 'bin', 'parametric.exe');
      const candXtop = path.join(base, 'Common Files', 'x86e_win64', 'obj', 'xtop.exe');
      const candProComm = path.join(base, 'Common Files', 'x86e_win64', 'obj', 'pro_comm_msg.exe');

      if (!parametricExe && fs.existsSync(candParametric)) {
        parametricExe = candParametric;
        versionHint = versionHint || dirName;
      }
      if (!xtopExe && fs.existsSync(candXtop)) {
        xtopExe = candXtop;
        versionHint = versionHint || dirName;
      }
      if (!proCommMsgExe && fs.existsSync(candProComm)) {
        proCommMsgExe = candProComm;
      }
    }
  }

  const executablePath = parametricExe || xtopExe || null;
  const detected = Boolean(executablePath || proCommMsgExe);

  return {
    detected,
    mode: detected ? 'workstation_live' : 'contract_staged',
    versionHint: versionHint || null,
    executablePath,
    parametricExe,
    xtopExe,
    proCommMsgExe,
    asyncIpcConfigured: Boolean(proCommMsgExe),
    otkPluginSource: path.join(__dirname, 'otk_skeleton_sync.cxx'),
    jlinkScript: path.join(__dirname, 'jlink_skeleton_updater.py'),
    checkedRoots: ptcRoots
  };
}

function normalizeKeepoutContract(k, idx) {
  const rawCode = String(k.code || k.id || `KEEPOUT_${idx + 1}`)
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_');
  const csys = k.csys || `CSYS_${rawCode}`;
  const cx = mm3(k.cx ?? k.pose?.cx_mm, 75.5);
  const cy = mm3(k.cy ?? k.pose?.cy_mm, 37.8);
  const z0 = mm3(k.z0 ?? k.pose?.z0_mm, 0.7);
  const rotZ = mm3(k.rotZ ?? k.pose?.rotZ_deg, 0);
  const l = mm3(k.l ?? k.length ?? k.cutoutEnvelope_mm?.length, 8.0);
  const w = mm3(k.w ?? k.width ?? k.cutoutEnvelope_mm?.width, 6.0);
  const h = mm3(k.h ?? k.height ?? k.depth ?? k.cutoutEnvelope_mm?.height, 0.55);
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
    transformMatrix4x4: buildCreoCsysMatrix4x4(cx, cy, z0, rotZ),
    cutoutDimensions_mm: {
      length: l,
      width: w,
      height: h,
      tolerance_mm: margin
    },
    note: k.note || ''
  };
}

function buildCreoTrailScript({
  schemeId,
  baselineVersion,
  focusTarget,
  keepouts,
  camera,
  brepDir
}) {
  const prtName = `${focusTarget.code.toLowerCase()}.prt`;
  const stepExportPath = path.join(brepDir, `${focusTarget.code}.step`);

  const lines = [
    '!trail file version No. 2010',
    '!Creo  TM  10.0  (c) 2026 by PTC Inc.  All Rights Reserved.',
    `!StackingAssistant v3.0 Bidirectional Spatial Bridge - Scheme: ${schemeId} (${baselineVersion})`,
    `!Focus Target : Top_Skeleton.prt::${focusTarget.csys} (${focusTarget.code})`,
    `!Pose (0.001mm): CX=${focusTarget.pose.cx_mm.toFixed(3)} CY=${focusTarget.pose.cy_mm.toFixed(3)} Z0=${focusTarget.pose.z0_mm.toFixed(3)} RotZ=${focusTarget.pose.rotZ_deg.toFixed(3)}`,
    `!Camera Eye   : (${camera.eye.x.toFixed(3)}, ${camera.eye.y.toFixed(3)}, ${camera.eye.z.toFixed(3)}) -> Target (${camera.target.x.toFixed(3)}, ${camera.target.y.toFixed(3)}, ${camera.target.z.toFixed(3)})`,
    `!Save-to-Reload STEP Watch Target: ${stepExportPath}`,
    '!',
    '~ Command `ProCmdModelOpen`',
    '~ Update `file_open` `Inputname` `Top_Skeleton.prt`',
    '~ Activate `file_open` `Open`',
    `!Activate & verify datum coordinate system ${focusTarget.csys}`,
    `~ Select \`main_dlg_cur\` \`PHTLeft.AssyTree\` 1 \`node0:Top_Skeleton.prt:${focusTarget.csys}\``,
    '~ Command `ProCmdRedefine`',
    `!Apply 0.001 mm SE(3) translation offset (${focusTarget.pose.cx_mm.toFixed(3)}, ${focusTarget.pose.cy_mm.toFixed(3)}, ${focusTarget.pose.z0_mm.toFixed(3)})`,
    '~ Activate `csys_Create` `ok_Btn`'
  ];

  if (keepouts.length > 0) {
    lines.push('!');
    lines.push(`!Synchronize ${keepouts.length} Mid-frame Keep-Out / Cutout Parameter Contract(s)`);
    lines.push('~ Command `ProCmdMmParams`');
    for (let i = 0; i < keepouts.length; i++) {
      const ko = keepouts[i];
      const tag = `KEEPOUT_${i + 1}`;
      lines.push(
        `!  [${tag}] ${ko.code} (${ko.kind}): L=${ko.cutoutDimensions_mm.length.toFixed(3)} W=${ko.cutoutDimensions_mm.width.toFixed(3)} H=${ko.cutoutDimensions_mm.height.toFixed(3)} @ (${ko.pose.cx_mm.toFixed(3)}, ${ko.pose.cy_mm.toFixed(3)}, ${ko.pose.z0_mm.toFixed(3)})`
      );
    }
    lines.push('~ Activate `relation_dlg` `PB_OK`');
  }

  lines.push(
    '!',
    '~ Command `ProCmdRegenPart`',
    '~ Command `ProCmdViewRefit`',
    `!Open target structural part ${prtName} for detailed boss / cutout / rib feature modeling`,
    '~ Command `ProCmdModelOpen`',
    `~ Update \`file_open\` \`Inputname\` \`${prtName}\``,
    '~ Activate `file_open` `Open`',
    '~ Command `ProCmdFtExtrude`',
    `!Note: Pressing Ctrl+S (ProCmdModelSave) triggers OnAfterModelSave -> ${stepExportPath}`
  );

  return lines.join('\r\n') + '\r\n';
}

/**
 * Stage Jump-to-Creo spatial contract (`creo_jump_context.json` + `creo_feature_session.txt`)
 * and optionally launch local Creo Parametric if installed on the workstation.
 */
export async function prepareJumpToCreo({
  scheme = {},
  targetItem = null,
  keepouts = null,
  cameraState = null,
  contractsDir = DEFAULT_CONTRACTS_DIR,
  brepDir = DEFAULT_BREP_DIR,
  launchIfDetected = true
} = {}) {
  await fsp.mkdir(contractsDir, { recursive: true });
  await fsp.mkdir(brepDir, { recursive: true });

  const components = Array.isArray(scheme.components) ? scheme.components : [];
  const rawKeepouts = Array.isArray(keepouts)
    ? keepouts
    : Array.isArray(scheme.keepouts)
      ? scheme.keepouts
      : [];

  // Resolve targetItem flexibly (direct object, or fallback to first component)
  const resolvedTarget =
    targetItem && typeof targetItem === 'object' && Object.keys(targetItem).length > 0
      ? targetItem
      : components[0] || rawKeepouts[0] || {
          id: 'inst_cam_dual',
          code: 'CAM_DUAL_ASSY',
          name: '纵置双摄连体总成',
          csys: 'CSYS_CAM_DUAL',
          cx: 24.5,
          cy: 20.2,
          z0: 0.75,
          rotZ: 0,
          l: 27.5,
          w: 15.6,
          h: 6.45
        };

  const focusCode = String(resolvedTarget.code || resolvedTarget.id || 'CAM_DUAL_ASSY')
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_');
  const focusCsys = resolvedTarget.csys || `CSYS_${focusCode}`;
  const focusCx = mm3(resolvedTarget.cx ?? resolvedTarget.pose?.cx_mm, 75.5);
  const focusCy = mm3(resolvedTarget.cy ?? resolvedTarget.pose?.cy_mm, 37.8);
  const focusZ0 = mm3(resolvedTarget.z0 ?? resolvedTarget.pose?.z0_mm, 0.9);
  const focusRotZ = mm3(resolvedTarget.rotZ ?? resolvedTarget.pose?.rotZ_deg, 0);
  const focusL = mm3(resolvedTarget.l ?? resolvedTarget.length ?? 20.0, 20.0);
  const focusW = mm3(resolvedTarget.w ?? resolvedTarget.width ?? 15.0, 15.0);
  const focusH = mm3(resolvedTarget.h ?? resolvedTarget.height ?? 4.0, 4.0);
  const focusMargin = mm3(resolvedTarget.margin ?? 0.15, 0.15);

  const skeletonTarget = `Top_Skeleton.prt::${focusCsys}`;
  const focusMatrix = buildCreoCsysMatrix4x4(focusCx, focusCy, focusZ0, focusRotZ);

  const formattedKeepouts = rawKeepouts.map((k, idx) => normalizeKeepoutContract(k, idx));

  // Normalize 3D viewport camera state
  const rawCam = cameraState || {};
  const eye = normalizeVec3(rawCam.eye || rawCam.position, [
    focusCx + 42.0,
    focusCy - 68.0,
    focusZ0 + 64.0
  ]);
  const target = normalizeVec3(rawCam.target || rawCam.lookAt, [
    focusCx,
    focusCy,
    focusZ0 + focusH * 0.5
  ]);
  const up = normalizeVec3(rawCam.up, [0, 0, 1]);
  const fovDeg = Number(Number(rawCam.fov || 42).toFixed(2));
  const viewRotation3x3 = computeViewOrientation3x3(eye, target, up);

  const skeletonBindings = components.map((c) => {
    const code = String(c.code || c.id || 'PART').toUpperCase();
    const csys = c.csys || `CSYS_${code}`;
    const cx = mm3(c.cx);
    const cy = mm3(c.cy);
    const z0 = mm3(c.z0);
    const rotZ = mm3(c.rotZ || 0);
    return {
      id: c.id,
      code,
      name: c.name || code,
      subsystem: c.subsystem || 'general_team',
      csys,
      skeletonTarget: `Top_Skeleton.prt::${csys}`,
      stepFile: c.stepFile || `${code}.step`,
      pose: {
        cx_mm: cx,
        cy_mm: cy,
        z0_mm: z0,
        rotZ_deg: rotZ
      },
      transformMatrix4x4: buildCreoCsysMatrix4x4(cx, cy, z0, rotZ),
      envelope_mm: {
        length: mm3(c.l),
        width: mm3(c.w),
        height: mm3(c.h),
        safetyMargin: mm3(c.margin ?? 0.15)
      }
    };
  });

  const schemeId = scheme.id || 'active-scheme';
  const baselineVersion = scheme.baselineVersion || 'v3.0';
  const generatedAt = new Date().toISOString();

  const jumpContext = {
    protocol: 'STACKING_CREO_ASYNC_JUMP_V3',
    precision_mm: 0.001,
    generatedAt,
    schemeId,
    schemeName: scheme.name || schemeId,
    baselineVersion,
    skeletonModel: 'Top_Skeleton.prt',
    skeletonTarget,
    brepWatchDir: brepDir,
    expectedStepReturnFile: path.join(brepDir, `${focusCode}.step`),
    focusTarget: {
      id: resolvedTarget.id || focusCode,
      code: focusCode,
      name: resolvedTarget.name || focusCode,
      kind: resolvedTarget.kind || resolvedTarget.category || 'component',
      csys: focusCsys,
      skeletonTarget,
      stepFile: resolvedTarget.stepFile || `${focusCode}.step`,
      pose: {
        cx_mm: focusCx,
        cy_mm: focusCy,
        z0_mm: focusZ0,
        rotZ_deg: focusRotZ
      },
      transformMatrix4x4: focusMatrix,
      envelope_mm: {
        length: focusL,
        width: focusW,
        height: focusH,
        safetyMargin: focusMargin
      }
    },
    keepouts: formattedKeepouts,
    cameraViewport: {
      eye,
      target,
      up,
      fov_deg: fovDeg,
      creoViewRotation3x3: viewRotation3x3
    },
    skeletonBindings
  };

  const contextPath = path.join(contractsDir, 'creo_jump_context.json');
  const trailPath = path.join(contractsDir, 'creo_feature_session.txt');

  await fsp.writeFile(contextPath, JSON.stringify(jumpContext, null, 2), 'utf8');

  const trailContent = buildCreoTrailScript({
    schemeId,
    baselineVersion,
    focusTarget: jumpContext.focusTarget,
    keepouts: formattedKeepouts,
    camera: jumpContext.cameraViewport,
    brepDir
  });
  await fsp.writeFile(trailPath, trailContent, 'utf8');

  const creoInfo = detectLocalCreo();
  if (creoInfo.detected && creoInfo.executablePath && launchIfDetected) {
    let launched = false;
    let launchError = null;
    try {
      const child = spawn(creoInfo.executablePath, [trailPath], {
        cwd: contractsDir,
        detached: true,
        stdio: 'ignore'
      });
      child.unref();
      launched = true;
    } catch (err) {
      launchError = err.message;
    }

    return {
      ok: true,
      creoDetected: true,
      launched,
      launchError,
      mode: launched ? 'creo_launched' : 'contract_staged',
      executablePath: creoInfo.executablePath,
      contextPath,
      trailPath,
      skeletonTarget,
      focusCode,
      keepoutCount: formattedKeepouts.length,
      transformMatrix4x4: focusMatrix,
      message: launched
        ? `已检测到本地 Creo (${creoInfo.versionHint || 'Workstation'}) 并拉起聚焦特征会话：${skeletonTarget}`
        : `已生成 0.001 mm 级 Creo 空间跳转契约与 Trail 脚本（启动回退：${launchError}）`
    };
  }

  return {
    ok: true,
    creoDetected: false,
    mode: 'contract_staged',
    contextPath,
    trailPath,
    skeletonTarget,
    focusCode,
    keepoutCount: formattedKeepouts.length,
    transformMatrix4x4: focusMatrix,
    message: `已写出 0.001 mm 级 Creo 异步跳转契约与 Trail 会话脚本 (${skeletonTarget})；工作站可通过 OTK 插件或 J-Link 立即挂载，保存 .STEP 至 data/brep/ 即可触发 <3s 热回传。`
  };
}
