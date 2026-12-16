// midframeBuilder.js - 布局完成后的结构中框生成器 (MIDFRAME_CHASSIS.prt)
// 遵循真实手机 MD 流程：先基于 Top_Skeleton (ID外观曲面 + Deco样条) 摆放主要器件，再按器件布局与 Deco 曲线贴合生成镂空结构中框。
import * as THREE from 'three';

function createRoundedRectPath(length, width, radius, cx = 0, cy = 0, isHole = false) {
  const path = isHole ? new THREE.Path() : new THREE.Shape();
  const x = cx - length / 2;
  const y = cy - width / 2;
  const r = Math.max(0.2, Math.min(radius, length / 2 - 0.1, width / 2 - 0.1));

  if (!isHole) {
    path.moveTo(x + r, y);
    path.lineTo(x + length - r, y);
    path.quadraticCurveTo(x + length, y, x + length, y + r);
    path.lineTo(x + length, y + width - r);
    path.quadraticCurveTo(x + length, y + width, x + length - r, y + width);
    path.lineTo(x + r, y + width);
    path.quadraticCurveTo(x, y + width, x, y + width - r);
    path.lineTo(x, y + r);
    path.quadraticCurveTo(x, y, x + r, y);
  } else {
    // 顺时针挖孔路径
    path.moveTo(x + r, y);
    path.quadraticCurveTo(x, y, x, y + r);
    path.lineTo(x, y + width - r);
    path.quadraticCurveTo(x, y + width, x + r, y + width);
    path.lineTo(x + length - r, y + width);
    path.quadraticCurveTo(x + length, y + width, x + length, y + width - r);
    path.lineTo(x + length, y + r);
    path.quadraticCurveTo(x + length, y, x + length - r, y);
    path.lineTo(x + r, y);
  }
  return path;
}

function extrudeCadShape(shape, height, yBottom = 0, bevel = 0.08, curveSegments = 20) {
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: Math.max(0.1, height - (bevel > 0 ? bevel * 2 : 0)),
    bevelEnabled: bevel > 0,
    bevelSegments: 2,
    steps: 1,
    bevelSize: bevel,
    bevelThickness: bevel,
    curveSegments
  });
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, yBottom + (bevel > 0 ? bevel : 0), 0);
  return geo;
}

// 计算当前布局中适合挖空的无重叠器件槽位 (避免嵌套自交导致 ExtrudeGeometry 三角化异常)
function collectNonOverlappingPockets(components, phoneSpec, clearance = 0.35) {
  const L = phoneSpec.length;
  const W = phoneSpec.width;
  const wall = phoneSpec.wallThickness || 1.6;
  const minX = -L / 2 + wall + 0.5;
  const maxX = L / 2 - wall - 0.5;
  const minY = -W / 2 + wall + 0.5;
  const maxY = W / 2 - wall - 0.5;

  const candidates = [];
  for (const c of components || []) {
    if (c.visible === false || c.type === 'emi_cowling') continue;
    const rad = ((Number(c.rotZ) || 0) * Math.PI) / 180;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    const spanX = c.l * cos + c.w * sin + clearance * 2;
    const spanY = c.l * sin + c.w * cos + clearance * 2;

    const sx = c.cx - L / 2;
    const sy = -(c.cy - W / 2); // Shape Y 对应 -SceneZ

    const x0 = Math.max(minX, sx - spanX / 2);
    const x1 = Math.min(maxX, sx + spanX / 2);
    const y0 = Math.max(minY, sy - spanY / 2);
    const y1 = Math.min(maxY, sy + spanY / 2);
    if (x1 - x0 < 4 || y1 - y0 < 4) continue;

    candidates.push({
      code: c.code,
      x0, x1, y0, y1,
      cx: (x0 + x1) / 2,
      cy: (y0 + y1) / 2,
      dl: x1 - x0,
      dw: y1 - y0,
      area: (x1 - x0) * (y1 - y0)
    });
  }

  // 按面积从大到小排序，跳过相互交叉的矩形以保证稳定洁净的加强筋分割
  candidates.sort((a, b) => b.area - a.area);
  const accepted = [];
  for (const cand of candidates) {
    const overlaps = accepted.some((acc) => {
      const gapX = Math.max(cand.x0 - acc.x1, acc.x0 - cand.x1);
      const gapY = Math.max(cand.y0 - acc.y1, acc.y0 - cand.y1);
      return gapX < 0.8 && gapY < 0.8; // 保证至少留出 0.8mm 结构筋壁
    });
    if (!overlaps) accepted.push(cand);
  }
  return accepted;
}

/**
 * 基于当前已摆放器件与 ID/Deco 轮廓生成完整 Mid-Housing 中框总成 (MID_HOUSING.prt)
 * 包含：① 贴合 ID 轮廓且带天线注塑分段的外圈金属中框；② 贴靠前屏侧 (Z=screenT) 的内部 Housing 承载框架（含器件避让槽、横梁加强筋、Deco 围骨与螺钉柱）。
 */
export function buildGeneratedMidframeGroup(phoneSpec, components = [], idConstraint = null, keepouts = [], clippingPlanes = []) {
  const group = new THREE.Group();
  group.name = 'GENERATED_MID_HOUSING';

  const L = phoneSpec.length;
  const W = phoneSpec.width;
  const T = phoneSpec.thickness;
  const wall = phoneSpec.wallThickness || 1.6;
  const R = phoneSpec.cornerRadius || 11.5;
  const screenT = phoneSpec.screenStackThickness || 1.1;
  const midplateT = 0.65;

  // 1. 阳极金属外圈中框 (Outer Metal Frame，贴合 ID 侧面轮廓)
  const outerShape = createRoundedRectPath(L, W, R);
  const innerHole = createRoundedRectPath(L - wall * 2, W - wall * 2, Math.max(2.0, R - wall), 0, 0, true);
  outerShape.holes.push(innerHole);

  const frameGeo = extrudeCadShape(outerShape, T - 0.2, 0.1, 0.18, 24);
  const frameMat = new THREE.MeshStandardMaterial({
    color: 0x334155,
    metalness: 0.78,
    roughness: 0.26,
    transparent: true,
    opacity: 0.90,
    clippingPlanes,
    clipShadows: true
  });
  group.add(new THREE.Mesh(frameGeo, frameMat));

  // 1b. 外圈中框塑胶天线注塑断点分段 (优先读取 ID 骨架 antenna_break 样条，否则按 ±0.36L 布设)
  const antSplines = (idConstraint?.keySplines || []).filter((s) => s.kind === 'antenna_break');
  const antXs = antSplines.length > 0
    ? antSplines.map((s) => Number(s.x) - L / 2)
    : [-L * 0.36, L * 0.36];
  const antBandMat = new THREE.MeshStandardMaterial({
    color: 0xe2e8f0,
    metalness: 0.12,
    roughness: 0.58,
    clippingPlanes
  });
  for (const ax of antXs) {
    for (const sideSign of [-1, 1]) {
      const band = new THREE.BoxGeometry(1.5, T - 0.15, wall + 0.35);
      band.translate(ax, T * 0.5, sideSign * (W / 2 - wall * 0.45));
      group.add(new THREE.Mesh(band, antBandMat));
    }
  }

  // 1c. 侧边音量/电源键凸起与底部 USB-C 接口槽特征
  const btnMat = new THREE.MeshStandardMaterial({ color: 0x475569, metalness: 0.85, roughness: 0.22, clippingPlanes });
  const volBtn = new THREE.BoxGeometry(19.0, 2.2, 0.75);
  volBtn.translate(-L * 0.14, T * 0.52, -W / 2 - 0.25);
  const pwrBtn = new THREE.BoxGeometry(10.5, 2.2, 0.75);
  pwrBtn.translate(L * 0.02, T * 0.52, -W / 2 - 0.25);
  const usbCutMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, metalness: 0.4, roughness: 0.7, clippingPlanes });
  const usbPort = new THREE.BoxGeometry(wall + 0.5, 3.0, 9.2);
  usbPort.translate(L / 2 - wall * 0.45, T * 0.48, 0);
  group.add(new THREE.Mesh(volBtn, btnMat), new THREE.Mesh(pwrBtn, btnMat), new THREE.Mesh(usbPort, usbCutMat));

  // 2. 内部 Housing 承载框架 (贴靠 Z=screenT 前屏内侧，围绕已摆器件掏出电池仓/主板区/相机沉孔避让槽!)
  const plateShape = createRoundedRectPath(L - wall * 1.7, W - wall * 1.7, Math.max(1.8, R - wall * 0.85));
  const pockets = collectNonOverlappingPockets(components, phoneSpec, 0.35);
  for (const pk of pockets) {
    plateShape.holes.push(createRoundedRectPath(pk.dl, pk.dw, 1.2, pk.cx, pk.cy, true));
  }

  const plateGeo = extrudeCadShape(plateShape, midplateT, screenT, 0.04, 16);
  const plateMat = new THREE.MeshStandardMaterial({
    color: 0x94a3b8,
    metalness: 0.82,
    roughness: 0.26,
    clippingPlanes,
    clipShadows: true
  });
  const plateMesh = new THREE.Mesh(plateGeo, plateMat);
  plateMesh.receiveShadow = true;
  group.add(plateMesh);

  // 2b. 内部 Housing 主板区/电池仓横向加强横梁 (参照拆机图压铸中框的中间横梁筋骨)
  const ribMat = new THREE.MeshStandardMaterial({ color: 0x64748b, metalness: 0.84, roughness: 0.25, clippingPlanes });
  const crossRibGeo = new THREE.BoxGeometry(2.2, 1.35, W - wall * 2.2);
  crossRibGeo.translate(-L * 0.06, screenT + midplateT + 0.65, 0);
  group.add(new THREE.Mesh(crossRibGeo, ribMat));

  // 3. 沿着 ID Deco 曲线轮廓生成的中框相机围坝/承托环 (如果存在 Deco 样条约束)
  const decoSpec = idConstraint?.decoSpec;
  if (decoSpec) {
    const dcx = decoSpec.cx - L / 2;
    const dcy = -(decoSpec.cy - W / 2);
    const outerR = Math.max(8, (decoSpec.outerRadius || 24) - 1.2);
    const ringThick = 2.4;

    const ringShape = new THREE.Shape();
    ringShape.absarc(dcx, dcy, outerR, 0, Math.PI * 2, false);
    const ringHole = new THREE.Path();
    ringHole.absarc(dcx, dcy, Math.max(4, outerR - ringThick), 0, Math.PI * 2, true);
    ringShape.holes.push(ringHole);

    const ringH = Math.min(3.2, T * 0.40);
    const ringGeo = extrudeCadShape(ringShape, ringH, screenT + midplateT * 0.5, 0.08, 36);
    const ringMat = new THREE.MeshStandardMaterial({
      color: 0xcbd5e1,
      metalness: 0.86,
      roughness: 0.22,
      clippingPlanes
    });
    group.add(new THREE.Mesh(ringGeo, ringMat));
  }

  // 4. 在加强筋与内框交汇处自动布设 M1.2 CNC 螺纹定位柱
  const bossGeo = new THREE.CylinderGeometry(1.05, 1.2, 1.35, 12);
  const bossMat = new THREE.MeshStandardMaterial({ color: 0xdbeafe, metalness: 0.85, roughness: 0.22, clippingPlanes });
  const bossCoords = [
    [-L * 0.44, -W * 0.40], [-L * 0.14, -W * 0.44], [L * 0.16, -W * 0.44], [L * 0.44, -W * 0.40],
    [-L * 0.44,  W * 0.40], [-L * 0.14,  W * 0.44], [L * 0.16,  W * 0.44], [L * 0.44,  W * 0.40]
  ];
  for (const [bx, bz] of bossCoords) {
    const bm = new THREE.Mesh(bossGeo, bossMat);
    bm.position.set(bx, screenT + midplateT + 0.55, bz);
    group.add(bm);
  }

  group.traverse((c) => {
    c.raycast = () => {};
  });

  return {
    group,
    meta: {
      generated: true,
      generatedAt: new Date().toISOString(),
      pocketCount: pockets.length,
      antennaBreakCount: antXs.length * 2,
      hasDecoContour: Boolean(decoSpec),
      clearanceMm: 0.35,
      midplateThickness: midplateT,
      wallThickness: wall
    }
  };
}
