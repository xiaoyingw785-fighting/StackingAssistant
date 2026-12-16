// meshFactory.js - 贴近真机拆解图的高仿真异形手机总成三维网格与程序化丝印纹理工厂
import * as THREE from 'three';
import { getComponentSubSolids } from './partSpecs.js';

// ==================== 1. 程序化高清 Canvas 丝印/电路纹理生成器 (缓存复用) ====================
const textureCache = new Map();

function getBatterySilkscreenTexture() {
  if (textureCache.has('battery_tex')) return textureCache.get('battery_tex');

  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');

  // 哑光深黑铝塑膜底色与细微拉丝噪点
  ctx.fillStyle = '#141619';
  ctx.fillRect(0, 0, 512, 256);

  ctx.strokeStyle = 'rgba(255,255,255,0.03)';
  for (let i = 0; i < 512; i += 3) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i, 256);
    ctx.stroke();
  }

  // 旋转文字使其沿电池纵向排版 (还原参考图黑皮电池银灰丝印)
  ctx.save();
  ctx.translate(256, 128);
  ctx.fillStyle = 'rgba(210, 218, 228, 0.72)';
  ctx.textAlign = 'center';

  ctx.font = 'bold 18px sans-serif';
  ctx.fillText('Rechargeable Li-ion Battery', -20, -68);

  ctx.font = '13px monospace';
  ctx.fillText('3.83V === 15.04Wh   APN: 616-00644', -20, -44);

  // 警告三角符号
  ctx.strokeStyle = 'rgba(210, 218, 228, 0.75)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(-135, -10);
  ctx.lineTo(-122, -30);
  ctx.lineTo(-109, -10);
  ctx.closePath();
  ctx.stroke();
  ctx.font = 'bold 13px sans-serif';
  ctx.fillText('!', -122, -13);

  ctx.font = '11px sans-serif';
  ctx.fillText('WARNING / AVERTISSEMENT: Authorized Service Provider Only', 18, -16);
  ctx.fillText('Potential for fire or burning. Do not disassemble, puncture, crush, or heat.', 0, 2);

  // 认证与循环环保框线标识
  ctx.font = 'bold 16px monospace';
  ctx.fillText('CE    UL-LISTED    TIS    ♻ Li-ion', -10, 42);
  ctx.strokeRect(-140, 24, 34, 24);
  ctx.strokeRect(85, 24, 68, 24);

  ctx.font = '11px monospace';
  ctx.fillStyle = 'rgba(180, 190, 200, 0.52)';
  ctx.fillText('Assembled in China · High-Silicon Pouch Cell', -10, 76);
  ctx.restore();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  textureCache.set('battery_tex', tex);
  return tex;
}

function getTapticSilkscreenTexture() {
  if (textureCache.has('taptic_tex')) return textureCache.get('taptic_tex');
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 320;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#1b1f26';
  ctx.fillRect(0, 0, 128, 320);
  ctx.strokeStyle = 'rgba(255,255,255,0.12)';
  ctx.lineWidth = 3;
  ctx.strokeRect(8, 8, 112, 304);

  ctx.save();
  ctx.translate(64, 160);
  ctx.rotate(-Math.PI / 2);
  ctx.fillStyle = 'rgba(226, 232, 240, 0.80)';
  ctx.font = 'bold 20px tracking-wider sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('TAPTIC ENGINE', 0, 6);
  ctx.restore();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  textureCache.set('taptic_tex', tex);
  return tex;
}

function getPcbCircuitTexture() {
  if (textureCache.has('pcb_tex')) return textureCache.get('pcb_tex');
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 192;
  const ctx = canvas.getContext('2d');

  // 高密黑金盲埋孔 PCB 底板
  ctx.fillStyle = '#121518';
  ctx.fillRect(0, 0, 512, 192);

  // 细密微带走线
  ctx.strokeStyle = 'rgba(212, 175, 55, 0.18)';
  ctx.lineWidth = 1.2;
  for (let y = 14; y < 180; y += 9) {
    ctx.beginPath();
    ctx.moveTo(16, y);
    ctx.lineTo(220, y);
    ctx.lineTo(240, y + 6);
    ctx.lineTo(490, y + 6);
    ctx.stroke();
  }

  // 镀金测试点阵列 & 微型阻容贴片阵列
  for (let x = 22; x < 492; x += 22) {
    for (let y = 18; y < 176; y += 26) {
      if ((x + y) % 3 === 0) {
        ctx.fillStyle = '#eab308';
        ctx.beginPath();
        ctx.arc(x, y, 3.2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillStyle = '#78716c';
        ctx.fillRect(x - 3, y - 2, 6, 4);
        ctx.fillStyle = '#d6d3d1';
        ctx.fillRect(x - 4, y - 2, 1.5, 4);
        ctx.fillRect(x + 2.5, y - 2, 1.5, 4);
      }
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  textureCache.set('pcb_tex', tex);
  return tex;
}

// ==================== 2. 几何造型基础工具函数 ====================
function createRoundedRectShape(length, width, radius, cx = 0, cy = 0) {
  const shape = new THREE.Shape();
  const x = cx - length / 2;
  const y = cy - width / 2;
  const r = Math.max(0.05, Math.min(radius, length / 2 - 0.05, width / 2 - 0.05));

  shape.moveTo(x + r, y);
  shape.lineTo(x + length - r, y);
  shape.quadraticCurveTo(x + length, y, x + length, y + r);
  shape.lineTo(x + length, y + width - r);
  shape.quadraticCurveTo(x + length, y + width, x + length - r, y + width);
  shape.lineTo(x + r, y + width);
  shape.quadraticCurveTo(x, y + width, x, y + width - r);
  shape.lineTo(x, y + r);
  shape.quadraticCurveTo(x, y, x + r, y);
  return shape;
}

function createPolygonShape(points2D) {
  const shape = new THREE.Shape();
  points2D.forEach(([px, py], idx) => {
    if (idx === 0) shape.moveTo(px, py);
    else shape.lineTo(px, py);
  });
  shape.closePath();
  return shape;
}

function addCircularHole(shape, hx, hy, radius) {
  const path = new THREE.Path();
  path.absarc(hx, hy, radius, 0, Math.PI * 2, true);
  shape.holes.push(path);
}

// 将 2D Shape (X=局部长度, Y_shape=-局部宽度Z) 挤压为沿 +Y(高度) 向上的三维实体
// 注意: rotateX(-PI/2) 会把 shape 的 (sx, sy) 映射为 Three.js 的 (x=sx, y=extrudeZ, z=-sy)
// 因此传入 shape 的纵坐标取 -dy 即可精确对应 CAD 局部 +Y (即 Three.js +Z)!
function extrudeCadShape(shape, height, yBottom = 0, bevel = 0.08, curveSegments = 18) {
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

// 快捷生成带孔 CNC 金属螺丝固定耳
function createScrewEarMesh(dx, dy, yBottom, radius, thickness, matMetal) {
  const shape = new THREE.Shape();
  shape.absarc(dx, -dy, radius, 0, Math.PI * 2, false);
  addCircularHole(shape, dx, -dy, radius * 0.44);
  return new THREE.Mesh(extrudeCadShape(shape, thickness, yBottom, 0.03, 14), matMetal);
}

// 快捷生成镀金 B2B 板对板连接器插头/母座
function createGoldB2BConnector(dx, dy, yBottom, dl, dw, dh, clippingPlanes) {
  const grp = new THREE.Group();
  const goldMat = new THREE.MeshStandardMaterial({
    color: 0xfacc15,
    metalness: 0.88,
    roughness: 0.22,
    clippingPlanes
  });
  const coreMat = new THREE.MeshStandardMaterial({
    color: 0x18181b,
    metalness: 0.2,
    roughness: 0.7,
    clippingPlanes
  });

  const rimGeo = new THREE.BoxGeometry(dl, dh, dw);
  rimGeo.translate(dx, yBottom + dh / 2, dy);
  const innerGeo = new THREE.BoxGeometry(dl * 0.74, dh + 0.06, dw * 0.56);
  innerGeo.translate(dx, yBottom + dh / 2 + 0.02, dy);

  grp.add(new THREE.Mesh(rimGeo, goldMat), new THREE.Mesh(innerGeo, coreMat));
  return grp;
}

function disableRaycastRecursive(obj) {
  obj.traverse((child) => {
    child.raycast = () => {};
  });
}

// ==================== 3. 真机级 CNC 金属中框底盘 + 无线充电线圈 + 可掀起前屏总成 ====================
export function createPhoneShellGroup(phoneSpec, clippingPlanes = []) {
  const group = new THREE.Group();
  group.name = 'PHONE_ID_SHELL';

  const L = phoneSpec.length;
  const W = phoneSpec.width;
  const T = phoneSpec.thickness;
  const R = phoneSpec.cornerRadius || 11.5;
  const screenT = phoneSpec.screenStackThickness || 1.1;

  // 1. 纯外观 ID 外壳包络 (ID_EXTERIOR_SHELL.surf —— 仅定义外观边界与天线断点基准，不含内部中框机械结构)
  const idEnvGroup = new THREE.Group();
  idEnvGroup.name = 'ID_EXTERIOR_ENVELOPE';

  // 侧面一圈半透明外观轮廓面 (薄壳，仅作外观边界参考)
  const outerShape = createRoundedRectShape(L, W, R);
  const innerSkin = createRoundedRectShape(L - 0.5, W - 0.5, Math.max(2.0, R - 0.25));
  outerShape.holes.push(innerSkin);

  const sideSkinGeo = extrudeCadShape(outerShape, T, 0, 0.08, 24);
  const sideSkinMat = new THREE.MeshPhysicalMaterial({
    color: 0x38bdf8,
    metalness: 0.15,
    roughness: 0.2,
    transparent: true,
    opacity: 0.14,
    side: THREE.DoubleSide,
    depthWrite: false,
    clippingPlanes
  });
  const sideSkinMesh = new THREE.Mesh(sideSkinGeo, sideSkinMat);
  sideSkinMesh.renderOrder = 2;
  idEnvGroup.add(sideSkinMesh);

  // 整机外观边线轮廓 (清晰勾勒正面 Z=0、背面 Z=T 外框边界)
  const rimEdgeMat = new THREE.LineBasicMaterial({
    color: 0x0284c7,
    transparent: true,
    opacity: 0.52,
    clippingPlanes
  });
  const sideEdges = new THREE.LineSegments(new THREE.EdgesGeometry(sideSkinGeo, 28), rimEdgeMat);
  sideEdges.renderOrder = 3;
  idEnvGroup.add(sideEdges);

  // 侧面 ID 天线断点基准线 (标示外圈中框未来分段的基准位置)
  const antDatumMat = new THREE.MeshBasicMaterial({
    color: 0xf43f5e,
    transparent: true,
    opacity: 0.7,
    clippingPlanes
  });
  for (const ax of [-L * 0.36, L * 0.36]) {
    for (const sideSign of [-1, 1]) {
      const band = new THREE.BoxGeometry(1.1, T * 0.88, 0.35);
      band.translate(ax, T * 0.5, sideSign * (W / 2 + 0.05));
      idEnvGroup.add(new THREE.Mesh(band, antDatumMat));
    }
  }
  group.add(idEnvGroup);

  // 2. 前屏显示总成 (DISPLAY_PANEL_ASSY.prt —— 位于 Z=0 正面底侧，与背面 +Z 星环 Deco 严格分居两面!)
  // 参考真机拆机图最右侧：正面盖板玻璃+OLED，背面贴大面积铜箔散热层 + 屏下指纹开窗 + 显示 FPC 排线
  const displayGroup = new THREE.Group();
  displayGroup.name = 'SCREEN_GLASS_REF';

  const glassOuter = createRoundedRectShape(L - 0.8, W - 0.8, Math.max(2.0, R - 0.4));
  const glassGeo = extrudeCadShape(glassOuter, Math.min(0.75, screenT * 0.7), 0, 0.08, 24);
  const glassMat = new THREE.MeshPhysicalMaterial({
    color: 0x0f172a,
    metalness: 0.15,
    roughness: 0.12,
    clearcoat: 1.0,
    transparent: true,
    opacity: 0.78,
    clippingPlanes
  });
  const glassMesh = new THREE.Mesh(glassGeo, glassMat);
  glassMesh.name = 'DISPLAY_GLASS_MESH';
  displayGroup.add(glassMesh);

  // 屏幕内侧（朝向 +Z 中框侧）大面积铜箔/VC 散热贴片 (还原拆机图最右侧整面铜箔!)
  const copperShape = createRoundedRectShape(L - 5.0, W - 5.0, Math.max(2.0, R - 2.5));
  const fpHole = createRoundedRectShape(9.5, 9.5, 1.5, L * 0.24, 0);
  copperShape.holes.push(fpHole);
  const copperGeo = extrudeCadShape(copperShape, 0.16, Math.min(0.75, screenT * 0.7), 0, 18);
  const copperMat = new THREE.MeshStandardMaterial({
    color: 0xd48b63,
    metalness: 0.72,
    roughness: 0.34,
    clippingPlanes
  });
  displayGroup.add(new THREE.Mesh(copperGeo, copperMat));

  // 屏下光学指纹开窗标识框
  const fpFrameGeo = new THREE.BoxGeometry(9.2, 0.12, 9.2);
  fpFrameGeo.translate(L * 0.24, Math.min(0.75, screenT * 0.7) + 0.06, 0);
  displayGroup.add(
    new THREE.Mesh(
      fpFrameGeo,
      new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.4, roughness: 0.5, clippingPlanes })
    )
  );

  // 屏幕内侧弯折 Display FPC 排线 + B2B 连接器
  const dispFpcMat = new THREE.MeshStandardMaterial({ color: 0x141619, metalness: 0.25, roughness: 0.55, clippingPlanes });
  const fpcGeo = new THREE.BoxGeometry(22, 0.22, 7.5);
  fpcGeo.translate(L * 0.14, Math.min(0.75, screenT * 0.7) + 0.18, W * 0.22);
  displayGroup.add(
    new THREE.Mesh(fpcGeo, dispFpcMat),
    createGoldB2BConnector(L * 0.14 + 10, W * 0.22, Math.min(0.75, screenT * 0.7) + 0.3, 4.5, 6.2, 0.4, clippingPlanes)
  );

  // 屏幕外框轮廓线
  const rimLine = new THREE.LineSegments(
    new THREE.EdgesGeometry(glassGeo, 25),
    new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.45, clippingPlanes })
  );
  displayGroup.add(rimLine);

  // 严格定位在正面 Z=0 底侧（与背面 Z=T 的后盖/星环 Deco 相反）
  displayGroup.position.y = 0;
  displayGroup.visible = true; // 位于最底部 Z=0，不会遮挡从 +Z 背面俯视摆放内部器件
  group.add(displayGroup);

  disableRaycastRecursive(group);
  return group;
}

// 创建微型 CSYS 基准轴
function createCsysTriad(size = 4.8) {
  const group = new THREE.Group();
  group.name = 'CSYS_TRIAD';
  const makeAxis = (dir, color) => {
    const pts = [new THREE.Vector3(0, 0.15, 0), dir.clone().multiplyScalar(size).add(new THREE.Vector3(0, 0.15, 0))];
    const line = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(pts),
      new THREE.LineBasicMaterial({ color, depthTest: false })
    );
    line.renderOrder = 10;
    line.raycast = () => {};
    return line;
  };
  group.add(
    makeAxis(new THREE.Vector3(1, 0, 0), 0xef4444),
    makeAxis(new THREE.Vector3(0, 0, 1), 0x22c55e),
    makeAxis(new THREE.Vector3(0, 1, 0), 0x3b82f6)
  );
  return group;
}

// ==================== 4. 十大真机异形总成器件三维建模工厂 ====================
export function createComponentNode(comp, options = {}) {
  const {
    clippingPlanes = [],
    showEnvelope = true,
    showFov = false,
    externalGeometry = null
  } = options;

  const root = new THREE.Group();
  root.userData.compId = comp.id;

  const bodyGroup = new THREE.Group();
  bodyGroup.name = 'BODY_MESHES';
  root.add(bodyGroup);

  const L = comp.l;
  const W = comp.w;
  const H = comp.h;

  const matDarkMetal = new THREE.MeshStandardMaterial({ color: 0x222730, metalness: 0.72, roughness: 0.30, clippingPlanes });
  const matSilverCNC = new THREE.MeshStandardMaterial({ color: 0xcbd5e1, metalness: 0.86, roughness: 0.22, clippingPlanes });
  const matBrushedSteel = new THREE.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.82, roughness: 0.28, clippingPlanes });
  const matBlackPlastic = new THREE.MeshStandardMaterial({ color: 0x1a1d22, metalness: 0.15, roughness: 0.68, clippingPlanes });
  const matBlackFpc = new THREE.MeshStandardMaterial({ color: 0x121417, metalness: 0.28, roughness: 0.48, clippingPlanes });
  const matCopper = new THREE.MeshStandardMaterial({ color: 0xd97706, metalness: 0.85, roughness: 0.25, clippingPlanes });
  const matLensGlass = new THREE.MeshPhysicalMaterial({
    color: 0x0c2d48,
    metalness: 0.1,
    roughness: 0.05,
    clearcoat: 1.0,
    reflectivity: 1.0,
    clippingPlanes
  });

  // 辅助构建单颗多层光学摄像头镜筒
  const buildOpticalLensUnit = (dx, dy, baseH, totalH, outerR) => {
    const unit = new THREE.Group();
    const ringH = totalH - baseH;
    // 外层倒角不锈钢镜圈
    const outerCyl = new THREE.CylinderGeometry(outerR * 0.96, outerR, ringH, 28);
    outerCyl.translate(dx, baseH + ringH / 2, dy);
    unit.add(new THREE.Mesh(outerCyl, matSilverCNC));

    // 内层消光黑遮光筒
    const baffleCyl = new THREE.CylinderGeometry(outerR * 0.80, outerR * 0.80, ringH + 0.06, 24);
    baffleCyl.translate(dx, baseH + ringH / 2 + 0.02, dy);
    unit.add(new THREE.Mesh(baffleCyl, matBlackPlastic));

    // 深蓝紫镀膜球面光学玻璃镜片
    const lensSphere = new THREE.CylinderGeometry(outerR * 0.60, outerR * 0.64, 0.25, 24);
    lensSphere.translate(dx, totalH - 0.06, dy);
    unit.add(new THREE.Mesh(lensSphere, matLensGlass));
    return unit;
  };

  if (externalGeometry) {
    const hasVertexColors = Boolean(externalGeometry.attributes?.color);
    const mesh = new THREE.Mesh(
      externalGeometry,
      new THREE.MeshStandardMaterial({
        color: hasVertexColors ? 0xffffff : new THREE.Color(comp.color || '#38bdf8'),
        vertexColors: hasVertexColors,
        metalness: 0.62,
        roughness: 0.28,
        clippingPlanes
      })
    );
    externalGeometry.computeBoundingBox();
    const bb = externalGeometry.boundingBox;
    if (bb) {
      const gx = Math.max(0.1, bb.max.x - bb.min.x);
      const gy = Math.max(0.05, bb.max.y - bb.min.y);
      const gz = Math.max(0.1, bb.max.z - bb.min.z);
      if (Math.abs(L - gx) > 0.02 || Math.abs(H - gy) > 0.02 || Math.abs(W - gz) > 0.02) {
        mesh.scale.set(L / gx, H / gy, W / gz);
      }
    }
    const cadEdges = new THREE.LineSegments(
      new THREE.EdgesGeometry(externalGeometry, 28),
      new THREE.LineBasicMaterial({
        color: 0xe0f2fe,
        transparent: true,
        opacity: 0.45,
        clippingPlanes
      })
    );
    cadEdges.scale.copy(mesh.scale);
    cadEdges.raycast = () => {};
    bodyGroup.add(mesh, cadEdges);
  } else if (comp.type === 'cam_single') {
    const baseH = H * 0.62;
    const dx = Number(comp.opticalOffset?.dx ?? 0);
    const dy = Number(comp.opticalOffset?.dy ?? 0);
    const baseShape = createRoundedRectShape(L, W, 1.8);
    bodyGroup.add(new THREE.Mesh(extrudeCadShape(baseShape, baseH, 0, 0.10), matDarkMetal));

    // 顶部银色金属防抖屏蔽环框
    const rimShape = createRoundedRectShape(L - 0.6, W - 0.6, 1.5);
    const rimHole = createRoundedRectShape(L - 2.0, W - 2.0, 1.0);
    rimShape.holes.push(rimHole);
    bodyGroup.add(new THREE.Mesh(extrudeCadShape(rimShape, 0.25, baseH, 0.04), matSilverCNC));

    const rSingle = Math.min(L * 0.36, W * 0.36, 5.6);
    bodyGroup.add(buildOpticalLensUnit(dx, dy, baseH, H, rSingle));

    // 侧出黑色短 FPC 排线 + 金手指 B2B 连接器
    const fpcLen = Math.max(3.6, L * 0.28);
    const fpcWid = Math.min(W * 0.46, 5.8);
    const fpcGeo = new THREE.BoxGeometry(fpcLen, 0.32, fpcWid);
    fpcGeo.translate(L / 2 + fpcLen * 0.35, 0.25, 0);
    bodyGroup.add(
      new THREE.Mesh(fpcGeo, matBlackFpc),
      createGoldB2BConnector(L / 2 + fpcLen * 0.72, 0, 0.42, 2.0, fpcWid * 0.82, 0.42, clippingPlanes)
    );

    const fovGeo = new THREE.CylinderGeometry(rSingle * 1.65, rSingle * 0.75, 4.4, 24, 1, true);
    fovGeo.translate(dx, H + 2.2, dy);
    const fovMesh = new THREE.Mesh(
      fovGeo,
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.16, side: THREE.DoubleSide, depthWrite: false })
    );
    fovMesh.name = 'FOV_CONE';
    fovMesh.visible = showFov;
    fovMesh.raycast = () => {};
    root.add(fovMesh);
  } else if (comp.type === 'cam_main') {
    const baseH = H * 0.62;
    const dx = Number(comp.opticalOffset?.dx ?? -L * 0.08);
    const dy = Number(comp.opticalOffset?.dy ?? 0);
    const baseShape = createRoundedRectShape(L, W, 2.2);
    bodyGroup.add(new THREE.Mesh(extrudeCadShape(baseShape, baseH, 0, 0.12), matDarkMetal));

    const rMain = Math.min(L * 0.34, W * 0.38, 6.2);
    bodyGroup.add(buildOpticalLensUnit(dx, dy, baseH, H, rMain));
    bodyGroup.add(createGoldB2BConnector(L * 0.44, W * 0.25, 0.25, 2.2, 4.6, 0.42, clippingPlanes));

    const fovGeo = new THREE.CylinderGeometry(rMain * 1.7, rMain * 0.75, 4.5, 24, 1, true);
    fovGeo.translate(dx, H + 2.25, dy);
    const fovMesh = new THREE.Mesh(
      fovGeo,
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.16, side: THREE.DoubleSide, depthWrite: false })
    );
    fovMesh.name = 'FOV_CONE';
    fovMesh.visible = showFov;
    fovMesh.raycast = () => {};
    root.add(fovMesh);
  } else if (comp.type === 'cam_tele') {
    const baseH = H * 0.74;
    const dx = Number(comp.opticalOffset?.dx ?? -L * 0.23);
    const dy = Number(comp.opticalOffset?.dy ?? 0);
    const bodyShape = createRoundedRectShape(L, W, 1.8);
    bodyGroup.add(new THREE.Mesh(extrudeCadShape(bodyShape, baseH, 0, 0.12), matDarkMetal));

    // 端头潜望棱镜光学入光筒 + 尾端长焦 CMOS 金属屏蔽盖
    const rTele = Math.min(W * 0.42, 5.5);
    bodyGroup.add(buildOpticalLensUnit(dx, dy, baseH, H, rTele));
    const sensorCap = new THREE.BoxGeometry(L * 0.28, baseH * 0.22, W * 0.86);
    sensorCap.translate(L * 0.32, baseH + baseH * 0.11, 0);
    bodyGroup.add(new THREE.Mesh(sensorCap, matSilverCNC));
    bodyGroup.add(createGoldB2BConnector(L * 0.45, 0, 0.25, 2.0, 5.2, 0.42, clippingPlanes));

    const fovGeo = new THREE.CylinderGeometry(rTele * 1.4, rTele * 0.72, 4.5, 24, 1, true);
    fovGeo.translate(dx, H + 2.25, dy);
    const fovMesh = new THREE.Mesh(
      fovGeo,
      new THREE.MeshBasicMaterial({ color: 0xa855f7, transparent: true, opacity: 0.16, side: THREE.DoubleSide, depthWrite: false })
    );
    fovMesh.name = 'FOV_CONE';
    fovMesh.visible = showFov;
    fovMesh.raycast = () => {};
    root.add(fovMesh);
  } else if (comp.type === 'cam_ultra') {
    const baseH = H * 0.64;
    const dx = Number(comp.opticalOffset?.dx ?? 0);
    const dy = Number(comp.opticalOffset?.dy ?? 0);
    const baseShape = createRoundedRectShape(L, W, 1.8);
    bodyGroup.add(new THREE.Mesh(extrudeCadShape(baseShape, baseH, 0, 0.10), matDarkMetal));

    const rUltra = Math.min(L * 0.36, W * 0.36, 5.0);
    bodyGroup.add(buildOpticalLensUnit(dx, dy, baseH, H, rUltra));
    bodyGroup.add(createGoldB2BConnector(0, W * 0.44, 0.25, 4.4, 2.0, 0.40, clippingPlanes));

    const fovGeo = new THREE.CylinderGeometry(rUltra * 2.1, rUltra * 0.75, 4.2, 24, 1, true);
    fovGeo.translate(dx, H + 2.1, dy);
    const fovMesh = new THREE.Mesh(
      fovGeo,
      new THREE.MeshBasicMaterial({ color: 0x06b6d4, transparent: true, opacity: 0.16, side: THREE.DoubleSide, depthWrite: false })
    );
    fovMesh.name = 'FOV_CONE';
    fovMesh.visible = showFov;
    fovMesh.raycast = () => {};
    root.add(fovMesh);
  } else if (comp.type === 'cam_dual') {
    // 1. 纵置双摄连体 CNC 模组 + 安装螺丝耳 + 双排折弯黑色 FPC 排线 + B2B金手指 (1:1 还原参考图顶部双摄!)
    const bodyW = W * 0.74;
    const bodyDy = -W * 0.13;
    const baseH = H * 0.64;

    // 不对称阶梯八角形连体金属底座
    const camShape = createPolygonShape([
      [-L * 0.48, -(bodyDy - bodyW * 0.36)],
      [-L * 0.38, -(bodyDy - bodyW * 0.50)],
      [ L * 0.02, -(bodyDy - bodyW * 0.50)],
      [ L * 0.08, -(bodyDy - bodyW * 0.43)],
      [ L * 0.46, -(bodyDy - bodyW * 0.43)],
      [ L * 0.46, -(bodyDy + bodyW * 0.43)],
      [-L * 0.38, -(bodyDy + bodyW * 0.48)],
      [-L * 0.48, -(bodyDy + bodyW * 0.34)]
    ]);
    bodyGroup.add(new THREE.Mesh(extrudeCadShape(camShape, baseH, 0, 0.14, 12), matDarkMetal));

    // 主摄镜筒 (八角金属护肩 + 光学镜组) & 副摄镜筒
    const r1 = Math.min(L * 0.21, bodyW * 0.44);
    const r2 = Math.min(L * 0.185, bodyW * 0.39);
    bodyGroup.add(
      buildOpticalLensUnit(-L * 0.22, bodyDy, baseH, H, r1),
      buildOpticalLensUnit(L * 0.22, bodyDy - W * 0.02, baseH * 0.95, H * 0.94, r2)
    );

    // 3 颗周边 CNC 固定螺丝耳
    bodyGroup.add(
      createScrewEarMesh(-L * 0.47, bodyDy, 0, 1.35, 0.85, matSilverCNC),
      createScrewEarMesh(L * 0.47, bodyDy - bodyW * 0.25, 0, 1.25, 0.85, matSilverCNC),
      createScrewEarMesh(0, bodyDy - bodyW * 0.54, 0, 1.25, 0.85, matSilverCNC)
    );

    // 两条平行折弯引出的黑色 FPC 排线 + 末端镀金 B2B 扣头
    const fpc1 = createPolygonShape([
      [-L * 0.18, -(bodyDy + bodyW * 0.35)],
      [-L * 0.04, -(bodyDy + bodyW * 0.35)],
      [ L * 0.14, -(W * 0.46)],
      [ L * 0.42, -(W * 0.46)],
      [ L * 0.42, -(W * 0.28)],
      [ L * 0.10, -(W * 0.28)]
    ]);
    const fpc2 = createPolygonShape([
      [ L * 0.12, -(bodyDy + bodyW * 0.35)],
      [ L * 0.26, -(bodyDy + bodyW * 0.35)],
      [ L * 0.46, -(W * 0.24)],
      [ L * 0.46, -(W * 0.08)],
      [ L * 0.22, -(W * 0.08)]
    ]);
    bodyGroup.add(
      new THREE.Mesh(extrudeCadShape(fpc1, 0.32, 0.2, 0), matBlackFpc),
      new THREE.Mesh(extrudeCadShape(fpc2, 0.32, 0.48, 0), matBlackFpc),
      createGoldB2BConnector(L * 0.35, W * 0.37, 0.52, 4.2, 1.9, 0.42, clippingPlanes),
      createGoldB2BConnector(L * 0.38, W * 0.16, 0.80, 4.0, 1.9, 0.42, clippingPlanes)
    );

    // FOV 视场锥
    const fovGeo = new THREE.CylinderGeometry(r1 * 1.75, r1 * 0.75, 4.5, 24, 1, true);
    fovGeo.translate(-L * 0.22, H + 2.25, bodyDy);
    const fovMesh = new THREE.Mesh(
      fovGeo,
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.16, side: THREE.DoubleSide, depthWrite: false })
    );
    fovMesh.name = 'FOV_CONE';
    fovMesh.visible = showFov;
    fovMesh.raycast = () => {};
    root.add(fovMesh);
  } else if (comp.type === 'truedepth') {
    // 2. 原深感前摄与面容识别银色异形支架 + 3光学窗口 + Z字形多分支黑排线 (1:1 还原参考图左上组件!)
    const barL = L * 0.46;
    const barDx = -L * 0.24;
    const bracketShape = createPolygonShape([
      [barDx - barL * 0.5,  W * 0.46],
      [barDx + barL * 0.5,  W * 0.46],
      [barDx + barL * 0.5,  W * 0.14],
      [barDx + barL * 0.32, W * 0.08],
      [barDx + barL * 0.32, -W * 0.12],
      [barDx + barL * 0.52, -W * 0.18],
      [barDx + barL * 0.52, -W * 0.46],
      [barDx - barL * 0.5,  -W * 0.46]
    ]);
    bodyGroup.add(new THREE.Mesh(extrudeCadShape(bracketShape, H - 0.8, 0.8, 0.08), matSilverCNC));

    // 红外镜头、前摄镜头与方形晶格点阵投射器
    bodyGroup.add(
      buildOpticalLensUnit(barDx, -W * 0.32, H - 0.8, H + 0.15, 2.3),
      buildOpticalLensUnit(barDx, W * 0.16, H - 0.8, H + 0.2, 2.6)
    );
    const dotProj = new THREE.BoxGeometry(3.6, 0.6, 3.8);
    dotProj.translate(barDx, H - 0.1, W * 0.35);
    bodyGroup.add(new THREE.Mesh(dotProj, matLensGlass));

    // Z字多股折叠黑色 FPC 排线树
    const zRibbon1 = createPolygonShape([
      [barDx + 1.0,  W * 0.32],
      [L * 0.18,     W * 0.32],
      [L * 0.18,     W * 0.02],
      [L * 0.48,     W * 0.02],
      [L * 0.48,    -W * 0.16],
      [L * 0.04,    -W * 0.16],
      [L * 0.04,     W * 0.16],
      [barDx + 1.0,  W * 0.16]
    ]);
    const zRibbon2 = createPolygonShape([
      [barDx + 1.0, -W * 0.22],
      [L * 0.38,    -W * 0.22],
      [L * 0.38,    -W * 0.40],
      [barDx + 1.0, -W * 0.40]
    ]);
    bodyGroup.add(
      new THREE.Mesh(extrudeCadShape(zRibbon1, 0.28, 0.25, 0), matBlackFpc),
      new THREE.Mesh(extrudeCadShape(zRibbon2, 0.28, 0.50, 0), matBlackFpc),
      createGoldB2BConnector(L * 0.36, W * 0.08, 0.55, 2.0, 4.2, 0.38, clippingPlanes),
      createGoldB2BConnector(L * 0.28, -W * 0.31, 0.80, 2.0, 3.8, 0.38, clippingPlanes)
    );
  } else if (comp.type === 'earpiece_box') {
    // 3. 顶部异形多瓣听筒音腔模组 + 银色金属振膜方盖 + 3斜角螺丝耳 (1:1 还原参考图中左黑色音腔!)
    const cavityShape = createPolygonShape([
      [-L * 0.44,  W * 0.36],
      [ L * 0.22,  W * 0.36],
      [ L * 0.22,  W * 0.10],
      [ L * 0.46,  W * 0.10],
      [ L * 0.46, -W * 0.44],
      [-L * 0.10, -W * 0.44],
      [-L * 0.18, -W * 0.24],
      [-L * 0.44, -W * 0.24]
    ]);
    bodyGroup.add(new THREE.Mesh(extrudeCadShape(cavityShape, H * 0.92, 0, 0.12), matBlackPlastic));

    // 中央拉丝银色方形金属声学盖板
    const capGeo = new THREE.BoxGeometry(L * 0.42, 0.25, W * 0.44);
    capGeo.translate(-L * 0.04, H * 0.94, -W * 0.05);
    bodyGroup.add(new THREE.Mesh(capGeo, matSilverCNC));

    // 斜向伸出的安装螺丝耳与镀金弹片触点
    bodyGroup.add(
      createScrewEarMesh(-L * 0.44, -W * 0.32, 0, 1.4, 1.0, matDarkMetal),
      createScrewEarMesh(L * 0.36, -W * 0.44, 0, 1.4, 1.0, matDarkMetal),
      createGoldB2BConnector(L * 0.28, W * 0.24, H * 0.92, 2.4, 1.8, 0.25, clippingPlanes)
    );
  } else if (comp.type === 'mlb_pcb') {
    // 4. 狭长异形高密度黑金双层主板 (L型阶梯切角 + 镀金接地孔 + 异形银色屏蔽罩 + A系列黑胶芯片 + 6组B2B金手指母座!)
    const pcbT = Math.min(1.05, H * 0.28);
    const shieldH = Math.max(0.6, H - pcbT);

    // L型阶梯缺口异形 PCB 轮廓 (左侧缩窄避让听筒/镜头，侧边带小缺口)
    const pcbShape = createPolygonShape([
      [-L * 0.50, -W * 0.48],
      [ L * 0.50, -W * 0.48],
      [ L * 0.50,  W * 0.48],
      [-L * 0.12,  W * 0.48],
      [-L * 0.16,  W * 0.26],
      [-L * 0.50,  W * 0.26]
    ]);
    const pcbGeo = extrudeCadShape(pcbShape, pcbT, 0, 0.03);
    const pcbMat = new THREE.MeshStandardMaterial({
      map: getPcbCircuitTexture(),
      metalness: 0.25,
      roughness: 0.55,
      clippingPlanes
    });
    bodyGroup.add(new THREE.Mesh(pcbGeo, pcbMat));

    // 5 颗标志性金黄色铜环螺丝过孔 (还原参考图主板上醒目的金色圆环孔!)
    const goldRingMat = new THREE.MeshStandardMaterial({ color: 0xfbbf24, metalness: 0.9, roughness: 0.2, clippingPlanes });
    const ringCoords = [
      [-L * 0.46, W * 0.34], [-L * 0.46, -W * 0.14],
      [-L * 0.08, -W * 0.36], [L * 0.45, -W * 0.38], [L * 0.45, W * 0.38]
    ];
    for (const [rx, ry] of ringCoords) {
      bodyGroup.add(createScrewEarMesh(rx, ry, pcbT - 0.05, 1.35, 0.18, goldRingMat));
    }

    // 上段异形冲压不锈钢屏蔽罩 (带缺角)
    const sh1Shape = createPolygonShape([
      [-L * 0.41, -W * 0.42],
      [-L * 0.13, -W * 0.42],
      [-L * 0.13,  W * 0.16],
      [-L * 0.22,  W * 0.16],
      [-L * 0.25,  W * 0.04],
      [-L * 0.41,  W * 0.04]
    ]);
    bodyGroup.add(new THREE.Mesh(extrudeCadShape(sh1Shape, shieldH * 0.92, pcbT, 0.06), matSilverCNC));

    // 中段核心 A-Series SoC 黑色环氧封装大芯片
    const socGeo = new THREE.BoxGeometry(L * 0.24, shieldH * 0.80, W * 0.56);
    socGeo.translate(L * 0.06, pcbT + (shieldH * 0.80) / 2, W * 0.10);
    const socMat = new THREE.MeshStandardMaterial({ color: 0x1f2328, metalness: 0.2, roughness: 0.35, clippingPlanes });
    bodyGroup.add(new THREE.Mesh(socGeo, socMat));

    // 下段阶梯射频屏蔽罩
    const sh2Shape = createPolygonShape([
      [L * 0.21, -W * 0.42],
      [L * 0.43, -W * 0.42],
      [L * 0.43,  W * 0.34],
      [L * 0.26,  W * 0.34],
      [L * 0.21,  W * 0.18]
    ]);
    bodyGroup.add(new THREE.Mesh(extrudeCadShape(sh2Shape, shieldH, pcbT, 0.06), matBrushedSteel));

    // 内侧一字排开的 6 组精密镀金 B2B 母座阵列 (对接相机、屏幕、电池与尾插排线!)
    const b2bOffsets = [-L * 0.34, -L * 0.22, -L * 0.07, L * 0.04, L * 0.15, L * 0.30];
    for (const bx of b2bOffsets) {
      const by = bx < -L * 0.14 ? -W * 0.14 : -W * 0.35;
      bodyGroup.add(createGoldB2BConnector(bx, by, pcbT, 5.2, 2.1, Math.min(0.95, shieldH * 0.42), clippingPlanes));
    }
  } else if (comp.type === 'emi_cowling') {
    // 5. 异形 C 字镂空冲压不锈钢 B2B 压片支架 (1:1 还原参考图中央银色金属薄压片!)
    const cowlShape = createPolygonShape([
      [-L * 0.48, -W * 0.48],
      [ L * 0.48, -W * 0.48],
      [ L * 0.48,  W * 0.44],
      [ L * 0.18,  W * 0.44],
      [ L * 0.18, -W * 0.02],
      [-L * 0.15, -W * 0.02],
      [-L * 0.15,  W * 0.48],
      [-L * 0.48,  W * 0.48]
    ]);
    addCircularHole(cowlShape, -L * 0.40, 0, 0.85);
    addCircularHole(cowlShape, L * 0.40, 0, 0.85);
    addCircularHole(cowlShape, 0, W * 0.24, 0.85);
    bodyGroup.add(new THREE.Mesh(extrudeCadShape(cowlShape, H, 0, 0.04), matSilverCNC));
  } else if (comp.type === 'battery') {
    // 6. 哑光黑铝塑膜锂离子电芯 + 高清警告与参数丝印贴图 + 上下封口折边 + 侧出折弯电源FPC排线!
    const mainW = W * 0.90;
    const mainDy = -W * 0.05;
    const cellL = L * 0.94;
    const tabL = L * 0.06;

    // 圆润倒角电芯主体
    const cellShape = createRoundedRectShape(cellL, mainW, 1.8, tabL * 0.4, -mainDy);
    const cellGeo = extrudeCadShape(cellShape, H - 0.12, 0, 0.22, 14);
    bodyGroup.add(new THREE.Mesh(cellGeo, matBlackPlastic));

    // 电芯顶面丝印铭牌贴图平面 (Rechargeable Li-ion Battery / ♻ Li-ion)
    const labelPlane = new THREE.PlaneGeometry(cellL * 0.92, mainW * 0.88);
    labelPlane.rotateX(-Math.PI / 2);
    labelPlane.translate(tabL * 0.4, H - 0.10, mainDy);
    const labelMat = new THREE.MeshStandardMaterial({
      map: getBatterySilkscreenTexture(),
      roughness: 0.62,
      metalness: 0.15,
      clippingPlanes
    });
    bodyGroup.add(new THREE.Mesh(labelPlane, labelMat));

    // 顶部保护板封装台阶 (BMS 保护电路黑胶条)
    const bmsGeo = new THREE.BoxGeometry(tabL, H * 0.56, mainW * 0.92);
    bmsGeo.translate(-L / 2 + tabL / 2, (H * 0.56) / 2, mainDy);
    bodyGroup.add(new THREE.Mesh(bmsGeo, matBlackFpc));

    // 侧边伸出的Z字折弯黑色电源排线 + 镀金 B2B 扣头 (还原参考图电池右侧突出的小耳朵排线!)
    const batFpc = createPolygonShape([
      [L * 0.08, -(mainDy + mainW * 0.46)],
      [L * 0.18, -(mainDy + mainW * 0.46)],
      [L * 0.18, -(W * 0.48)],
      [L * 0.25, -(W * 0.48)],
      [L * 0.25, -(W * 0.34)],
      [L * 0.08, -(W * 0.34)]
    ]);
    bodyGroup.add(
      new THREE.Mesh(extrudeCadShape(batFpc, 0.35, 0.75, 0), matBlackFpc),
      createGoldB2BConnector(L * 0.21, W * 0.42, 1.1, 3.8, 1.9, 0.42, clippingPlanes)
    );
  } else if (comp.type === 'taptic_engine') {
    // 7. Taptic Engine 线性振动马达 + 顶面激光印字 + 左右不对称金属安装耳 + 小排线
    const coreL = L * 0.86;
    const coreW = W * 0.80;
    const coreShape = createRoundedRectShape(coreL, coreW, 0.9);
    bodyGroup.add(new THREE.Mesh(extrudeCadShape(coreShape, H - 0.08, 0, 0.12), matDarkMetal));

    const tapLabel = new THREE.PlaneGeometry(coreL * 0.92, coreW * 0.92);
    tapLabel.rotateX(-Math.PI / 2);
    tapLabel.translate(0, H - 0.05, 0);
    bodyGroup.add(
      new THREE.Mesh(
        tapLabel,
        new THREE.MeshStandardMaterial({ map: getTapticSilkscreenTexture(), roughness: 0.45, metalness: 0.4, clippingPlanes })
      )
    );

    // 左右固定螺丝耳 + 短尾排线
    bodyGroup.add(
      createScrewEarMesh(-L * 0.14, -W * 0.45, 0, 1.45, 0.75, matSilverCNC),
      createScrewEarMesh(L * 0.16, W * 0.45, 0, 1.45, 0.75, matSilverCNC),
      createGoldB2BConnector(-L * 0.32, W * 0.46, 0.35, 2.8, 1.6, 0.35, clippingPlanes)
    );
  } else if (comp.type === 'charging_flex') {
    // 8. 尾插金属接口座 + 双麦克风硅胶套 + 大跨度异形 L 折弯黑色底部主排线总成 (1:1 还原参考图下方黑色大异形排线!)
    const portDx = L * 0.28;
    const portDy = -W * 0.12;

    // CNC 亮银色尾插金属母座护套 + 左右双翼固定螺丝架
    const portShape = createRoundedRectShape(8.8, 8.6, 1.5, portDx, -portDy);
    bodyGroup.add(new THREE.Mesh(extrudeCadShape(portShape, H, 0, 0.15), matSilverCNC));
    bodyGroup.add(
      createScrewEarMesh(portDx + 1.0, portDy - 6.2, 0, 1.5, 0.9, matBrushedSteel),
      createScrewEarMesh(portDx + 1.0, portDy + 6.2, 0, 1.5, 0.9, matBrushedSteel)
    );

    // 底部麦克风与气压平衡腔黑色橡胶封套
    const micGeo = new THREE.BoxGeometry(4.5, H * 0.68, 5.2);
    micGeo.translate(portDx + 1.2, (H * 0.68) / 2, -W * 0.38);
    bodyGroup.add(new THREE.Mesh(micGeo, matBlackPlastic));

    // 蜿蜒向上的大跨度 L 型黑色主 FPC 排线树 + 露铜接地焊盘 + 顶端镀金 B2B 插头
    const harnessShape = createPolygonShape([
      [portDx - 2.0,  -(portDy - 3.0)],
      [portDx + 2.5,  -(portDy - 3.0)],
      [portDx + 2.5,  -(W * 0.24)],
      [L * 0.05,      -(W * 0.46)],
      [-L * 0.48,     -(W * 0.46)],
      [-L * 0.48,     -(W * 0.24)],
      [-L * 0.02,     -(W * 0.24)],
      [portDx - 2.0,  -(W * 0.05)]
    ]);
    bodyGroup.add(new THREE.Mesh(extrudeCadShape(harnessShape, 0.38, 0.2, 0), matBlackFpc));

    // 排线上的金色露铜接地块与顶端主板对接 B2B
    const padGeo = new THREE.BoxGeometry(3.2, 0.42, 2.6);
    padGeo.translate(0, 0.42, W * 0.22);
    bodyGroup.add(
      new THREE.Mesh(padGeo, matCopper),
      createGoldB2BConnector(-L * 0.40, W * 0.35, 0.58, 2.4, 5.2, 0.45, clippingPlanes)
    );
  } else if (comp.type === 'sim_reader') {
    // 9. 冲压不锈钢 6 孔 SIM 读卡器屏蔽座 + 黑绿色底板 + 侧边镂空金属 Nano-SIM 卡托 (1:1 还原参考图右下组件!)
    const cageL = L * 0.86;
    const cageW = W * 0.72;
    const cageDy = -W * 0.11;

    // 底层深色 SIM 读卡小 PCB 与内部金色弹片
    const basePcb = new THREE.BoxGeometry(cageL * 0.96, 0.45, cageW * 0.96);
    basePcb.translate(0, 0.22, cageDy);
    bodyGroup.add(new THREE.Mesh(basePcb, matBlackFpc));

    const pinsGeo = new THREE.BoxGeometry(cageL * 0.55, 0.65, cageW * 0.50);
    pinsGeo.translate(0, 0.45, cageDy);
    bodyGroup.add(new THREE.Mesh(pinsGeo, matCopper));

    // 顶部带 6 个冲压圆孔的不锈钢屏蔽铁壳
    const cageShape = createRoundedRectShape(cageL, cageW, 0.8, 0, -cageDy);
    for (const hx of [-cageL * 0.24, cageL * 0.24]) {
      for (const hy of [-cageW * 0.26, 0, cageW * 0.26]) {
        addCircularHole(cageShape, hx, -cageDy + hy, 1.05);
      }
    }
    bodyGroup.add(new THREE.Mesh(extrudeCadShape(cageShape, H - 0.45, 0.45, 0.05), matSilverCNC));

    // 侧边半露出的深空灰镂空 T 型 Nano-SIM 金属卡托
    const trayDy = W * 0.24;
    const trayShape = createRoundedRectShape(cageL * 0.78, W * 0.46, 0.6, 0, -trayDy);
    const simCutout = createRoundedRectShape(cageL * 0.58, W * 0.28, 0.4, 0, -(trayDy - W * 0.04));
    trayShape.holes.push(simCutout);
    bodyGroup.add(new THREE.Mesh(extrudeCadShape(trayShape, 1.15, 0.45, 0.04), matDarkMetal));
  } else if (comp.type === 'btm_speaker') {
    // 10. 底部 L 型异形外放扬声器音腔 (切角避让尾插与SIM座 + 银色金属谐振窗 + 螺丝固定脚)
    const spkShape = createPolygonShape([
      [-L * 0.46, -W * 0.46],
      [ L * 0.46, -W * 0.46],
      [ L * 0.46,  W * 0.46],
      [-L * 0.08,  W * 0.46],
      [-L * 0.08,  W * 0.04],
      [-L * 0.46,  W * 0.04]
    ]);
    bodyGroup.add(new THREE.Mesh(extrudeCadShape(spkShape, H * 0.94, 0, 0.14), matBlackPlastic));

    const winGeo = new THREE.BoxGeometry(L * 0.36, 0.22, W * 0.42);
    winGeo.translate(L * 0.16, H * 0.95, 0);
    bodyGroup.add(
      new THREE.Mesh(winGeo, matBrushedSteel),
      createScrewEarMesh(-L * 0.46, W * 0.25, 0, 1.35, 0.95, matSilverCNC),
      createScrewEarMesh(L * 0.40, -W * 0.46, 0, 1.35, 0.95, matSilverCNC)
    );
  } else {
    const boxGeo = new THREE.BoxGeometry(L, H, W);
    boxGeo.translate(0, H / 2, 0);
    bodyGroup.add(new THREE.Mesh(boxGeo, matDarkMetal));
  }

  // 标记所有实体网格可被射线拖拽拾取并启用阴影
  bodyGroup.traverse((m) => {
    if (m.isMesh) {
      m.userData.compId = comp.id;
      m.castShadow = true;
      m.receiveShadow = true;
    }
  });

  // ==================== 5. 贴合异形轮廓的复合状态边框与安全净空包络 ====================
  const subSolids = externalGeometry
    ? [{ dx: 0, dy: 0, zRel: 0, dl: L, dw: W, dh: H }]
    : getComponentSubSolids(comp);

  const outlineGroup = new THREE.Group();
  outlineGroup.name = 'STATUS_OUTLINE';
  const outlineSharedMat = new THREE.LineBasicMaterial({ color: 0xe2e8f0, transparent: true, opacity: 0.36 });
  outlineGroup.userData.sharedMat = outlineSharedMat;

  const envGroup = new THREE.Group();
  envGroup.name = 'SAFETY_ENVELOPE';
  envGroup.visible = showEnvelope;
  const margin = comp.margin || 0.15;
  const envMat = new THREE.LineDashedMaterial({
    color: new THREE.Color(comp.color || '#64748b'),
    dashSize: 1.4,
    gapSize: 1.0,
    transparent: true,
    opacity: 0.55
  });

  for (const sub of subSolids) {
    // 贴合每个异形子体积的紧致轮廓线
    const sGeo = new THREE.BoxGeometry(sub.dl, sub.dh, sub.dw);
    sGeo.translate(sub.dx, sub.zRel + sub.dh / 2, sub.dy);
    const sLine = new THREE.LineSegments(new THREE.EdgesGeometry(sGeo), outlineSharedMat);
    sLine.raycast = () => {};
    outlineGroup.add(sLine);

    // 贴合异形轮廓的膨胀/净空安全包络框 (+margin)
    const eGeo = new THREE.BoxGeometry(sub.dl + margin * 2, sub.dh + margin, sub.dw + margin * 2);
    eGeo.translate(sub.dx, sub.zRel + (sub.dh + margin) / 2, sub.dy);
    const eLine = new THREE.LineSegments(new THREE.EdgesGeometry(eGeo), envMat);
    eLine.computeLineDistances();
    eLine.raycast = () => {};
    envGroup.add(eLine);
  }

  root.add(outlineGroup, envGroup);
  root.add(createCsysTriad(Math.min(5.5, Math.min(L, W) * 0.32)));

  // 主镜头光学中心发光准星标记 (支持绕光轴旋转与 Deco 孔位磁吸对齐)
  const isCamModule = ['cam_single', 'cam_main', 'cam_tele', 'cam_ultra', 'cam_dual'].includes(comp.type);
  if (isCamModule || comp.opticalOffset) {
    const optDx = comp.opticalOffset ? Number(comp.opticalOffset.dx) || 0 : comp.type === 'cam_dual' ? -L * 0.22 : 0;
    const optDy = comp.opticalOffset ? Number(comp.opticalOffset.dy) || 0 : comp.type === 'cam_dual' ? -W * 0.13 : 0;
    const optGroup = new THREE.Group();
    optGroup.name = 'OPTICAL_AXIS_MARKER';
    const yMark = H + 0.16;

    const ringGeo = new THREE.RingGeometry(1.35, 1.85, 28);
    ringGeo.rotateX(-Math.PI / 2);
    ringGeo.translate(optDx, yMark, optDy);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x22d3ee,
      transparent: true,
      opacity: 0.85,
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false
    });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.renderOrder = 14;
    ringMesh.raycast = () => {};

    const crossPts = [
      new THREE.Vector3(optDx - 2.8, yMark, optDy),
      new THREE.Vector3(optDx + 2.8, yMark, optDy),
      new THREE.Vector3(optDx, yMark, optDy - 2.8),
      new THREE.Vector3(optDx, yMark, optDy + 2.8)
    ];
    const crossLine = new THREE.LineSegments(
      new THREE.BufferGeometry().setFromPoints(crossPts),
      new THREE.LineBasicMaterial({ color: 0x67e8f9, transparent: true, opacity: 0.9, depthTest: false })
    );
    crossLine.renderOrder = 15;
    crossLine.raycast = () => {};

    optGroup.add(ringMesh, crossLine);
    root.add(optGroup);
  }

  return root;
}
