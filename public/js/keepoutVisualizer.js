// keepoutVisualizer.js - 架构师空间预留与避让槽 (中框减胶避让槽 / RF天线净空禁布区 / FPC过线预留通道) 三维工程可视化与预设工厂
import * as THREE from 'three';

export const KEEPOUT_PRESETS = {
  midframe_cutout: {
    kind: 'midframe_cutout',
    label: '中框减胶避让槽',
    shortTag: '减胶槽',
    codePrefix: 'KO_CUTOUT',
    csysPrefix: 'CSYS_CUTOUT',
    color: '#06b6d4',
    hex: 0x06b6d4,
    defaultSize: { l: 22.000, w: 14.500, h: 0.450, z0: 0.250 }
  },
  antenna_keepout: {
    kind: 'antenna_keepout',
    label: 'RF天线净空禁布区',
    shortTag: '禁布区',
    codePrefix: 'KO_RF_ANT',
    csysPrefix: 'CSYS_RF_KEEPOUT',
    color: '#f43f5e',
    hex: 0xf43f5e,
    defaultSize: { l: 8.500, w: 30.000, h: 6.200, z0: 0.700 }
  },
  fpc_corridor: {
    kind: 'fpc_corridor',
    label: 'FPC过线预留通道',
    shortTag: '过线槽',
    codePrefix: 'KO_FPC_CH',
    csysPrefix: 'CSYS_FPC_CORRIDOR',
    color: '#a855f7',
    hex: 0xa855f7,
    defaultSize: { l: 30.000, w: 6.800, h: 0.850, z0: 4.850 }
  }
};

export function getKeepoutKindMeta(kind) {
  if (kind === 'keep_out' || kind === 'antenna_keepout') {
    return KEEPOUT_PRESETS.antenna_keepout;
  }
  if (kind === 'fpc_corridor' || kind === 'routing_channel') {
    return KEEPOUT_PRESETS.fpc_corridor;
  }
  return KEEPOUT_PRESETS.midframe_cutout;
}

export function createKeepoutData(presetKey, phoneSpec, existingKeepouts = [], anchorComp = null) {
  const meta = KEEPOUT_PRESETS[presetKey] || KEEPOUT_PRESETS.midframe_cutout;
  const sameKindCount = existingKeepouts.filter((k) => getKeepoutKindMeta(k.kind).kind === meta.kind).length + 1;
  const code = `${meta.codePrefix}_${sameKindCount}`;
  const offsetStep = ((sameKindCount - 1) % 4) * 3.5;

  let cx = phoneSpec.length / 2;
  let cy = phoneSpec.width / 2;
  let z0 = meta.defaultSize.z0;
  let l = meta.defaultSize.l;
  let w = meta.defaultSize.w;
  let h = meta.defaultSize.h;

  if (meta.kind === 'midframe_cutout') {
    if (anchorComp && !anchorComp.isKeepout) {
      cx = Number(anchorComp.cx);
      cy = Number(anchorComp.cy);
      l = Number(Math.max(8.0, Math.min(anchorComp.l * 0.85, phoneSpec.length - 8)).toFixed(3));
      w = Number(Math.max(6.0, Math.min(anchorComp.w * 0.85, phoneSpec.width - 8)).toFixed(3));
      z0 = 0.250;
      h = 0.450;
    } else {
      cx = Number((46.000 + offsetStep * 2.0).toFixed(3));
      cy = Number((26.500 + offsetStep).toFixed(3));
    }
  } else if (meta.kind === 'antenna_keepout') {
    const atTop = sameKindCount % 2 === 0;
    cx = atTop ? 6.200 : Number((phoneSpec.length - 6.200).toFixed(3));
    cy = Number((phoneSpec.width / 2 + (sameKindCount > 2 ? offsetStep : 0)).toFixed(3));
  } else if (meta.kind === 'fpc_corridor') {
    cx = Number((72.000 + offsetStep).toFixed(3));
    cy = Number((48.800 + offsetStep * 0.5).toFixed(3));
  }

  return {
    id: `ko_${meta.kind}_${Date.now().toString(36)}`,
    isKeepout: true,
    kind: meta.kind,
    name: `${meta.label} #${sameKindCount}`,
    code,
    csys: `${meta.csysPrefix}_${sameKindCount}`,
    cx: Number(cx.toFixed(3)),
    cy: Number(cy.toFixed(3)),
    z0: Number(z0.toFixed(3)),
    l: Number(l.toFixed(3)),
    w: Number(w.toFixed(3)),
    h: Number(h.toFixed(3)),
    rotZ: 0,
    margin: 0,
    explodeLayer: meta.kind === 'midframe_cutout' ? 0.35 : 1.4,
    color: meta.color,
    visible: true
  };
}

function createKeepoutLabelSprite(keepout, meta) {
  const canvas = document.createElement('canvas');
  canvas.width = 384;
  canvas.height = 84;
  const ctx = canvas.getContext('2d');

  ctx.clearRect(0, 0, canvas.width, canvas.height);

  // CAD 工程悬浮铭牌背景
  const r = 12;
  ctx.fillStyle = 'rgba(9, 14, 26, 0.88)';
  ctx.strokeStyle = meta.color;
  ctx.lineWidth = 3;

  ctx.beginPath();
  ctx.moveTo(4 + r, 4);
  ctx.lineTo(canvas.width - 4 - r, 4);
  ctx.quadraticCurveTo(canvas.width - 4, 4, canvas.width - 4, 4 + r);
  ctx.lineTo(canvas.width - 4, canvas.height - 4 - r);
  ctx.quadraticCurveTo(canvas.width - 4, canvas.height - 4, canvas.width - 4 - r, canvas.height - 4);
  ctx.lineTo(4 + r, canvas.height - 4);
  ctx.quadraticCurveTo(4, canvas.height - 4, 4, canvas.height - 4 - r);
  ctx.lineTo(4, 4 + r);
  ctx.quadraticCurveTo(4, 4, 4 + r, 4);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // 左侧色块标签
  ctx.fillStyle = meta.color;
  ctx.fillRect(14, 16, 6, 52);

  ctx.fillStyle = '#f8fafc';
  ctx.font = 'bold 23px "Segoe UI", "Microsoft YaHei", sans-serif';
  ctx.textBaseline = 'top';
  ctx.fillText(`[${meta.shortTag}] ${keepout.code}`, 28, 14);

  ctx.fillStyle = '#94a3b8';
  ctx.font = '20px Consolas, monospace';
  const dimText = `${Number(keepout.l).toFixed(2)}×${Number(keepout.w).toFixed(2)} · ΔZ=${Number(keepout.h).toFixed(3)}mm`;
  ctx.fillText(dimText, 28, 46);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    depthTest: false,
    depthWrite: false
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(16.5, 3.6, 1);
  sprite.renderOrder = 28;
  sprite.raycast = () => {};
  return sprite;
}

function createFloorHatchGeometry(L, W, step = 2.6) {
  const pts = [];
  const halfL = L / 2;
  const halfW = W / 2;
  // 45° 斜向 CAD 剖面预留网格线: x + z = c
  const minC = -halfL - halfW;
  const maxC = halfL + halfW;
  for (let c = minC + step; c < maxC; c += step) {
    const seg = [];
    const zAtMinX = c - (-halfL);
    if (zAtMinX >= -halfW && zAtMinX <= halfW) seg.push(new THREE.Vector3(-halfL, 0.02, zAtMinX));
    const zAtMaxX = c - halfL;
    if (zAtMaxX >= -halfW && zAtMaxX <= halfW) seg.push(new THREE.Vector3(halfL, 0.02, zAtMaxX));
    const xAtMinZ = c - (-halfW);
    if (xAtMinZ > -halfL && xAtMinZ < halfL) seg.push(new THREE.Vector3(xAtMinZ, 0.02, -halfW));
    const xAtMaxZ = c - halfW;
    if (xAtMaxZ > -halfL && xAtMaxZ < halfL) seg.push(new THREE.Vector3(xAtMaxZ, 0.02, halfW));

    if (seg.length >= 2) {
      pts.push(seg[0], seg[1]);
    }
  }
  return new THREE.BufferGeometry().setFromPoints(pts);
}

export function createKeepoutNode(keepout, options = {}) {
  const { clippingPlanes = [] } = options;
  const meta = getKeepoutKindMeta(keepout.kind);

  const L = Math.max(0.5, Number(keepout.l) || 10);
  const W = Math.max(0.5, Number(keepout.w) || 10);
  const H = Math.max(0.05, Number(keepout.h) || 0.45);

  const root = new THREE.Group();
  root.name = `KEEPOUT_${keepout.id}`;
  root.userData.compId = keepout.id;
  root.userData.keepoutId = keepout.id;
  root.userData.isKeepout = true;

  // 1. 半透明 CAD 预留体块 (支持射线点击与直拖拾取)
  const boxGeo = new THREE.BoxGeometry(L, H, W);
  boxGeo.translate(0, H / 2, 0);

  const volMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(keepout.color || meta.color),
    emissive: new THREE.Color(keepout.color || meta.color),
    emissiveIntensity: 0.22,
    roughness: 0.35,
    metalness: 0.1,
    transparent: true,
    opacity: meta.kind === 'midframe_cutout' ? 0.26 : 0.20,
    depthWrite: false,
    side: THREE.DoubleSide,
    clippingPlanes
  });
  const volMesh = new THREE.Mesh(boxGeo, volMat);
  volMesh.userData.compId = keepout.id;
  volMesh.userData.isKeepout = true;
  volMesh.renderOrder = 12;
  root.add(volMesh);

  // 2. 底面 CAD 工程斜剖线 (Hatch Pattern)
  const hatchGeo = createFloorHatchGeometry(L, W, Math.max(1.8, Math.min(L, W) * 0.22));
  const hatchLines = new THREE.LineSegments(
    hatchGeo,
    new THREE.LineBasicMaterial({
      color: new THREE.Color(keepout.color || meta.color),
      transparent: true,
      opacity: 0.52,
      clippingPlanes
    })
  );
  hatchLines.raycast = () => {};
  root.add(hatchLines);

  // 3. 工程虚线边框 + 选中/冲突高亮边框 (STATUS_OUTLINE 兼容 scene3d.applyAuditVisuals)
  const edgesGeo = new THREE.EdgesGeometry(boxGeo);
  const dashedBorder = new THREE.LineSegments(
    edgesGeo,
    new THREE.LineDashedMaterial({
      color: new THREE.Color(keepout.color || meta.color),
      dashSize: 1.5,
      gapSize: 0.85,
      transparent: true,
      opacity: 0.92
    })
  );
  dashedBorder.computeLineDistances();
  dashedBorder.raycast = () => {};
  root.add(dashedBorder);

  const outlineGroup = new THREE.Group();
  outlineGroup.name = 'STATUS_OUTLINE';
  const outlineMat = new THREE.LineBasicMaterial({
    color: new THREE.Color(keepout.color || meta.color),
    transparent: true,
    opacity: 0.45
  });
  outlineGroup.userData.sharedMat = outlineMat;
  outlineGroup.userData.baseColorHex = meta.hex;

  const padGeo = new THREE.BoxGeometry(L + 0.16, H + 0.08, W + 0.16);
  padGeo.translate(0, H / 2, 0);
  const selOutline = new THREE.LineSegments(new THREE.EdgesGeometry(padGeo), outlineMat);
  selOutline.raycast = () => {};
  outlineGroup.add(selOutline);
  root.add(outlineGroup);

  // 4. 顶角悬浮工程标签
  const labelSprite = createKeepoutLabelSprite(keepout, meta);
  labelSprite.position.set(-L * 0.18, H + 1.45, -W * 0.35);
  labelSprite.name = 'KEEPOUT_CORNER_LABEL';
  root.add(labelSprite);

  return root;
}
