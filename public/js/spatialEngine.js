// spatialEngine.js - 支持非凸异形复合体积、双级测距候选对剪枝 (Tier-1 <2ms -> Tier-2 OCCT B-Rep 0.001mm)、空间预留/避让槽审计与磁吸核算引擎
import { getComponentSubSolids } from './partSpecs.js';

function degToRad(deg) {
  return ((Number(deg) || 0) * Math.PI) / 180;
}

// 获取任意中心与尺寸矩形在 XY 平面旋转后的 OBB
export function buildOBB2D(cx, cy, l, w, rotZDeg = 0) {
  const rad = degToRad(rotZDeg);
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const hl = l / 2;
  const hw = w / 2;

  const axes = [
    { x: cos, y: sin },
    { x: -sin, y: cos }
  ];

  const localCorners = [
    [-hl, -hw],
    [hl, -hw],
    [hl, hw],
    [-hl, hw]
  ];

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const corners = localCorners.map(([lx, ly]) => {
    const wx = cx + lx * cos - ly * sin;
    const wy = cy + lx * sin + ly * cos;
    if (wx < minX) minX = wx;
    if (wx > maxX) maxX = wx;
    if (wy < minY) minY = wy;
    if (wy > maxY) maxY = wy;
    return { x: wx, y: wy };
  });

  return {
    cx,
    cy,
    axes,
    corners,
    minX,
    maxX,
    minY,
    maxY,
    effSpanX: maxX - minX,
    effSpanY: maxY - minY
  };
}

export function getFootprintOBB(comp) {
  return buildOBB2D(comp.cx, comp.cy, comp.l, comp.w, comp.rotZ || 0);
}

// 将异形器件拆解为世界坐标系下的多个精确三维子体积 (Sub-OBBs)
export function getComponentWorldSubVolumes(comp) {
  const subs = comp.modelUrl
    ? [{ tag: comp.code, dx: 0, dy: 0, zRel: 0, dl: comp.l, dw: comp.w, dh: comp.h, color: comp.color }]
    : getComponentSubSolids(comp);

  const rad = degToRad(comp.rotZ || 0);
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  return subs.map((s) => {
    const wCx = comp.cx + s.dx * cos - s.dy * sin;
    const wCy = comp.cy + s.dx * sin + s.dy * cos;
    const zMin = comp.z0 + s.zRel;
    const zMax = zMin + s.dh;
    return {
      tag: s.tag,
      color: s.color,
      zMin,
      zMax,
      dh: s.dh,
      obb: buildOBB2D(wCx, wCy, s.dl, s.dw, comp.rotZ || 0)
    };
  });
}

function dot2(a, b) {
  return a.x * b.x + a.y * b.y;
}

function distPointToSegment2D(p, a, b) {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const lenSq = vx * vx + vy * vy;
  let t = 0;
  if (lenSq > 1e-9) {
    t = Math.max(0, Math.min(1, ((p.x - a.x) * vx + (p.y - a.y) * vy) / lenSq));
  }
  const qx = a.x + t * vx;
  const qy = a.y + t * vy;
  return {
    dist: Math.hypot(p.x - qx, p.y - qy),
    point: { x: qx, y: qy }
  };
}

export function computeOBB2DDistance(obbA, obbB) {
  const testAxes = [...obbA.axes, ...obbB.axes];
  let minOverlap = Infinity;
  let sepAxis = null;
  let separated = false;

  for (const axis of testAxes) {
    let minA = Infinity, maxA = -Infinity;
    for (const c of obbA.corners) {
      const proj = dot2(c, axis);
      if (proj < minA) minA = proj;
      if (proj > maxA) maxA = proj;
    }
    let minB = Infinity, maxB = -Infinity;
    for (const c of obbB.corners) {
      const proj = dot2(c, axis);
      if (proj < minB) minB = proj;
      if (proj > maxB) maxB = proj;
    }

    const gap = Math.max(minA - maxB, minB - maxA);
    if (gap > 0) {
      separated = true;
      break;
    } else {
      const overlap = Math.min(maxA, maxB) - Math.max(minA, minB);
      if (overlap < minOverlap) {
        minOverlap = overlap;
        sepAxis = axis;
      }
    }
  }

  if (!separated) {
    const mid = {
      x: (Math.max(obbA.minX, obbB.minX) + Math.min(obbA.maxX, obbB.maxX)) / 2,
      y: (Math.max(obbA.minY, obbB.minY) + Math.min(obbA.maxY, obbB.maxY)) / 2
    };
    return {
      distance: -minOverlap,
      pA: mid,
      pB: {
        x: mid.x + (sepAxis ? sepAxis.x * minOverlap * 0.5 : 0),
        y: mid.y + (sepAxis ? sepAxis.y * minOverlap * 0.5 : 0)
      }
    };
  }

  let bestDist = Infinity;
  let bestPA = obbA.corners[0];
  let bestPB = obbB.corners[0];

  for (let i = 0; i < 4; i++) {
    const p = obbA.corners[i];
    for (let j = 0; j < 4; j++) {
      const res = distPointToSegment2D(p, obbB.corners[j], obbB.corners[(j + 1) % 4]);
      if (res.dist < bestDist) {
        bestDist = res.dist;
        bestPA = p;
        bestPB = res.point;
      }
    }
  }

  for (let i = 0; i < 4; i++) {
    const p = obbB.corners[i];
    for (let j = 0; j < 4; j++) {
      const res = distPointToSegment2D(p, obbA.corners[j], obbA.corners[(j + 1) % 4]);
      if (res.dist < bestDist) {
        bestDist = res.dist;
        bestPA = res.point;
        bestPB = p;
      }
    }
  }

  return { distance: bestDist, pA: bestPA, pB: bestPB };
}

function signedClearanceInsideRoundedCavity(pt, phoneSpec) {
  const halfL = phoneSpec.length / 2 - phoneSpec.wallThickness;
  const halfW = phoneSpec.width / 2 - phoneSpec.wallThickness;
  const r = Math.max(1.2, (phoneSpec.cornerRadius || 11.0) - phoneSpec.wallThickness);

  const dx = Math.abs(pt.x - phoneSpec.length / 2) - (halfL - r);
  const dy = Math.abs(pt.y - phoneSpec.width / 2) - (halfW - r);

  const outsideCorner = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
  return -outsideCorner;
}

function serializeCompForTier2(comp) {
  return {
    id: comp.id,
    code: comp.code,
    type: comp.type,
    stepFile: comp.stepFile || `${comp.code}.step`,
    cx: Number(comp.cx),
    cy: Number(comp.cy),
    z0: Number(comp.z0),
    rotZ: Number(comp.rotZ || 0),
    l: Number(comp.l),
    w: Number(comp.w),
    h: Number(comp.h)
  };
}

// 全局空间评估 (Tier-1 <2ms 复合异形子体积 + MeshBVH + Keep-Out/避让槽预留审计 + Tier-2 高风险候选对剪枝)
export function evaluateAssembly(components, phoneSpec, meshBvhEvaluator = null, keepouts = []) {
  const tStart = typeof performance !== 'undefined' ? performance.now() : Date.now();

  const activeComps = (components || []).filter((c) => c && c.visible !== false);
  const activeKeepouts = (keepouts || []).filter((k) => k && k.visible !== false);

  const subVolMap = new Map();
  for (const c of activeComps) {
    subVolMap.set(c.id, getComponentWorldSubVolumes(c));
  }

  const componentStatus = new Map();
  for (const c of activeComps) componentStatus.set(c.id, 'ok');
  for (const k of activeKeepouts) componentStatus.set(k.id, 'ok');

  const markStatus = (id, level) => {
    const cur = componentStatus.get(id) || 'ok';
    const rank = { ok: 0, warn: 1, error: 2 };
    if (rank[level] > rank[cur]) componentStatus.set(id, level);
  };

  const issues = [];
  const pairLines = [];
  const rawCandidates = [];
  let minGlobalClearance = Infinity;
  let interferenceCount = 0;
  let warningCount = 0;

  // 1. 中框圆角内腔壁越界与 Z 向限高检查 + 收集中框内腔 Tier-2 候选对
  const maxInnerZ = phoneSpec.thickness - (phoneSpec.backCoverThickness || 0.7);
  for (const c of activeComps) {
    const subs = subVolMap.get(c.id);
    let minWallClearance = Infinity;

    for (const sv of subs) {
      // SIM卡托本身需嵌入侧中框卡槽孔，跳过其外侧壁报警
      if (String(sv.tag).includes('卡托')) continue;
      for (const corner of sv.obb.corners) {
        const clr = signedClearanceInsideRoundedCavity(corner, phoneSpec);
        if (clr < minWallClearance) minWallClearance = clr;
      }
    }

    if (Number.isFinite(minWallClearance)) {
      if (minWallClearance < minGlobalClearance) minGlobalClearance = minWallClearance;

      if (minWallClearance < 2.2) {
        rawCandidates.push({
          pairId: `${c.id}__MIDFRAME_CAVITY`,
          tier1Estimate_mm: Number(minWallClearance.toFixed(3)),
          a: serializeCompForTier2(c),
          b: {
            id: 'MIDFRAME_CAVITY',
            code: 'MIDFRAME_CAVITY',
            isMidframe: true
          }
        });
      }

      const marginReq = c.margin ?? 0.15;
      if (minWallClearance < 0) {
        markStatus(c.id, 'error');
        interferenceCount++;
        issues.push({
          level: 'error',
          title: `${c.code} 撞击CNC中框内壁/R角`,
          detail: `侵入中框内壁 ${Math.abs(minWallClearance).toFixed(3)} mm`
        });
      } else if (minWallClearance < marginReq) {
        markStatus(c.id, 'warn');
        warningCount++;
        issues.push({
          level: 'warn',
          title: `${c.code} 距中框内壁净空偏小`,
          detail: `净空 ${minWallClearance.toFixed(3)} mm < 要求 ${marginReq.toFixed(2)} mm`
        });
      }
    }

    const topZ = c.z0 + c.h;
    if (topZ > maxInnerZ) {
      const over = topZ - maxInnerZ;
      const isCam = String(c.type || '').startsWith('cam_');
      if (isCam) {
        markStatus(c.id, 'warn');
        warningCount++;
        issues.push({
          level: 'warn',
          title: `${c.code} 镜头圈凸出后盖基准`,
          detail: `顶面 Z=${topZ.toFixed(2)} mm (Deco凸出 ${over.toFixed(2)} mm)`
        });
      } else {
        markStatus(c.id, 'error');
        interferenceCount++;
        issues.push({
          level: 'error',
          title: `${c.code} Z向层叠顶破屏幕背板`,
          detail: `顶面 ${topZ.toFixed(2)} mm > 内腔上限 ${maxInnerZ.toFixed(2)} mm`
        });
      }
    }
  }

  // 2. 异形器件两两复合子体积精确 3D 距离与干涉检测 + Tier-2 候选对剪枝 (< 2.2mm)
  for (let i = 0; i < activeComps.length; i++) {
    const a = activeComps[i];
    const subsA = subVolMap.get(a.id);

    for (let j = i + 1; j < activeComps.length; j++) {
      const b = activeComps[j];
      const subsB = subVolMap.get(b.id);

      let bestDist3D = Infinity;
      let bestPA = { x: a.cx, y: a.cy, z: a.z0 };
      let bestPB = { x: b.cx, y: b.cy, z: b.z0 };
      let hitTags = '';

      for (const sa of subsA) {
        for (const sb of subsB) {
          const zGap = Math.max(sa.zMin - sb.zMax, sb.zMin - sa.zMax);
          const xyRes = computeOBB2DDistance(sa.obb, sb.obb);

          let d3;
          if (zGap > 0 && xyRes.distance > 0) {
            d3 = Math.hypot(xyRes.distance, zGap);
          } else if (zGap > 0) {
            d3 = zGap;
          } else if (xyRes.distance > 0) {
            d3 = xyRes.distance;
          } else {
            const zOverlap = Math.min(sa.zMax, sb.zMax) - Math.max(sa.zMin, sb.zMin);
            d3 = -Math.min(Math.abs(xyRes.distance), zOverlap);
          }

          if (d3 < bestDist3D) {
            bestDist3D = d3;
            const midZ = (Math.max(sa.zMin, sb.zMin) + Math.min(sa.zMax, sb.zMax)) * 0.5;
            bestPA = { x: xyRes.pA.x, y: xyRes.pA.y, z: midZ };
            bestPB = { x: xyRes.pB.x, y: xyRes.pB.y, z: midZ };
            hitTags = `${sa.tag} ↔ ${sb.tag}`;
          }
        }
      }

      if (meshBvhEvaluator && bestDist3D < 2.5 && (a.modelUrl || b.modelUrl)) {
        const exactRes = meshBvhEvaluator(a.id, b.id);
        if (exactRes && Number.isFinite(exactRes.distance)) {
          bestDist3D = exactRes.distance;
        }
      }

      if (bestDist3D < minGlobalClearance) {
        minGlobalClearance = bestDist3D;
      }

      if (bestDist3D < 2.2) {
        rawCandidates.push({
          pairId: `${a.id}__${b.id}`,
          tier1Estimate_mm: Number(bestDist3D.toFixed(3)),
          a: serializeCompForTier2(a),
          b: serializeCompForTier2(b)
        });
      }

      const reqMargin = Math.max(a.margin ?? 0.15, b.margin ?? 0.15);
      if (bestDist3D < 0) {
        markStatus(a.id, 'error');
        markStatus(b.id, 'error');
        interferenceCount++;
        issues.push({
          level: 'error',
          title: `${a.code} ↔ ${b.code} 实体干涉`,
          detail: `${hitTags} (侵入 ${Math.abs(bestDist3D).toFixed(3)} mm)`
        });
        pairLines.push({ level: 'error', distance: bestDist3D, aId: a.id, bId: b.id, pA: bestPA, pB: bestPB });
      } else if (bestDist3D < reqMargin) {
        markStatus(a.id, 'warn');
        markStatus(b.id, 'warn');
        warningCount++;
        issues.push({
          level: 'warn',
          title: `${a.code} ↔ ${b.code} 净空不足`,
          detail: `${hitTags}: ${bestDist3D.toFixed(3)} mm < ${reqMargin.toFixed(2)} mm`
        });
        pairLines.push({ level: 'warn', distance: bestDist3D, aId: a.id, bId: b.id, pA: bestPA, pB: bestPB });
      } else if (bestDist3D < 1.5) {
        pairLines.push({ level: 'ok', distance: bestDist3D, aId: a.id, bId: b.id, pA: bestPA, pB: bestPB });
      }
    }
  }

  // 3. 架构空间预留与避让槽 (Keep-Out / Midframe Cutout / FPC Corridor) 审计
  for (const ko of activeKeepouts) {
    const koL = Math.max(0.1, Number(ko.l) || 0);
    const koW = Math.max(0.1, Number(ko.w) || 0);
    const koH = Math.max(0.01, Number(ko.h) || 0);
    const koZMin = Number(ko.z0) || 0;
    const koZMax = koZMin + koH;
    const koObb = buildOBB2D(ko.cx, ko.cy, koL, koW, ko.rotZ || 0);
    const koVol = koL * koW * koH;

    if (ko.kind === 'antenna_keepout' || ko.kind === 'keep_out') {
      for (const c of activeComps) {
        const subs = subVolMap.get(c.id);
        let maxPen = 0;
        let worstPA = null;
        let worstPB = null;
        let hitTag = '';

        for (const sv of subs) {
          const zOverlap = Math.min(sv.zMax, koZMax) - Math.max(sv.zMin, koZMin);
          if (zOverlap <= 0.0005) continue;
          const xyRes = computeOBB2DDistance(sv.obb, koObb);
          if (xyRes.distance < -0.0005) {
            const pen = Math.min(Math.abs(xyRes.distance), zOverlap);
            if (pen > maxPen) {
              maxPen = pen;
              const midZ = (Math.max(sv.zMin, koZMin) + Math.min(sv.zMax, koZMax)) * 0.5;
              worstPA = { x: xyRes.pA.x, y: xyRes.pA.y, z: midZ };
              worstPB = { x: xyRes.pB.x, y: xyRes.pB.y, z: midZ };
              hitTag = sv.tag;
            }
          }
        }

        if (maxPen > 0.0005) {
          markStatus(c.id, 'error');
          markStatus(ko.id, 'error');
          interferenceCount++;
          if (-maxPen < minGlobalClearance) {
            minGlobalClearance = -maxPen;
          }
          issues.push({
            level: 'error',
            title: `${c.code} 侵入天线净空/禁布预留区`,
            detail: `侵入 ${ko.code || ko.name} 达 ${maxPen.toFixed(3)} mm (${hitTag})`
          });
          if (worstPA && worstPB) {
            pairLines.push({
              level: 'error',
              distance: -maxPen,
              aId: c.id,
              bId: ko.id,
              pA: worstPA,
              pB: worstPB
            });
          }
        }
      }
    } else if (ko.kind === 'midframe_cutout') {
      // 中框减胶/避让槽预留: 展示预留口袋体积与 0.001mm 槽深，绝不误报干涉
      const hosted = [];
      for (const c of activeComps) {
        const cObb = getFootprintOBB(c);
        const xyRes = computeOBB2DDistance(cObb, koObb);
        if (xyRes.distance < 0 && c.z0 <= koZMax + 0.6) {
          hosted.push(c.code);
        }
      }
      const hostNote = hosted.length > 0 ? ` · 承接 ${hosted.slice(0, 2).join('/')}` : '';
      issues.push({
        level: 'info',
        title: `[中框避让槽] ${ko.code || ko.name}`,
        detail: `减胶深度 ${koH.toFixed(3)} mm · 预留体积 ${koVol.toFixed(2)} mm³${hostNote}`
      });
    } else if (ko.kind === 'fpc_corridor' || ko.kind === 'routing_channel') {
      let intruded = false;
      for (const c of activeComps) {
        if (c.type === 'charging_flex') continue;
        const subs = subVolMap.get(c.id);
        let maxPen = 0;
        let hitTag = '';
        for (const sv of subs) {
          if (String(sv.tag).includes('FPC') || String(sv.tag).includes('排线')) continue;
          const zOverlap = Math.min(sv.zMax, koZMax) - Math.max(sv.zMin, koZMin);
          if (zOverlap <= 0.001) continue;
          const xyRes = computeOBB2DDistance(sv.obb, koObb);
          if (xyRes.distance < -0.001) {
            const pen = Math.min(Math.abs(xyRes.distance), zOverlap);
            if (pen > maxPen) {
              maxPen = pen;
              hitTag = sv.tag;
            }
          }
        }
        if (maxPen > 0.001) {
          intruded = true;
          markStatus(c.id, 'warn');
          markStatus(ko.id, 'warn');
          warningCount++;
          issues.push({
            level: 'warn',
            title: `${c.code} 挤占FPC过线预留通道`,
            detail: `侵入 ${ko.code || ko.name} 达 ${maxPen.toFixed(3)} mm (${hitTag})`
          });
        }
      }
      if (!intruded) {
        issues.push({
          level: 'info',
          title: `[FPC过线通道] ${ko.code || ko.name}`,
          detail: `净高 ${koH.toFixed(3)} mm · 预留通道体积 ${koVol.toFixed(2)} mm³`
        });
      }
    }
  }

  // 4. 电池实际电芯体积换算与内腔占空比核算
  let totalBatteryMah = 0;
  let totalPartsVol = 0;
  let peakStackZ = phoneSpec.thickness;

  for (const c of activeComps) {
    const subs = subVolMap.get(c.id);
    for (const sv of subs) {
      const wSpan = Math.hypot(sv.obb.corners[1].x - sv.obb.corners[0].x, sv.obb.corners[1].y - sv.obb.corners[0].y);
      const lSpan = Math.hypot(sv.obb.corners[2].x - sv.obb.corners[1].x, sv.obb.corners[2].y - sv.obb.corners[1].y);
      totalPartsVol += wSpan * lSpan * sv.dh;
    }

    const topWithCover = c.z0 + c.h + (phoneSpec.backCoverThickness || 0.7);
    if (topWithCover > peakStackZ) peakStackZ = topWithCover;

    if (c.type === 'battery') {
      const effectiveCellVol = (c.l * 0.94) * (c.w * 0.90) * c.h;
      const factor = c.energyDensityFactor || 0.215;
      totalBatteryMah += Math.round(effectiveCellVol * factor);
    }
  }

  const innerVol =
    (phoneSpec.length - phoneSpec.wallThickness * 2) *
    (phoneSpec.width - phoneSpec.wallThickness * 2) *
    (phoneSpec.thickness - (phoneSpec.backCoverThickness || 0.7) - (phoneSpec.screenStackThickness || 1.1));
  const spaceUtilization = innerVol > 0 ? Math.min(99.9, (totalPartsVol / innerVol) * 100) : 0;

  if (!Number.isFinite(minGlobalClearance)) minGlobalClearance = 0;
  pairLines.sort((a, b) => a.distance - b.distance);
  rawCandidates.sort((a, b) => a.tier1Estimate_mm - b.tier1Estimate_mm);

  const levelRank = { error: 0, warn: 1, info: 2 };
  issues.sort((a, b) => (levelRank[a.level] ?? 3) - (levelRank[b.level] ?? 3));

  const tEnd = typeof performance !== 'undefined' ? performance.now() : Date.now();

  return {
    minGlobalClearance: Number(minGlobalClearance.toFixed(3)),
    interferenceCount,
    warningCount,
    batteryMah: totalBatteryMah,
    spaceUtilization: Number(spaceUtilization.toFixed(1)),
    peakStackZ: Number(peakStackZ.toFixed(2)),
    componentStatus,
    issues,
    pairLines: pairLines.slice(0, 6),
    candidatePairs: rawCandidates.slice(0, 8),
    tier1ElapsedMs: Number(Math.max(0.05, tEnd - tStart).toFixed(2)),
    keepoutCount: activeKeepouts.length
  };
}

// 家装式磁吸对齐 (同时兼容异形总成与 Keep-Out 预留区)
export function computeMagneticSnap(movingComp, targetCx, targetCy, allComponents, phoneSpec, enabled = true) {
  const obbTemp = getFootprintOBB({ ...movingComp, cx: targetCx, cy: targetCy });
  const halfSpanX = obbTemp.effSpanX / 2;
  const halfSpanY = obbTemp.effSpanY / 2;

  const edgePad = movingComp.isKeepout ? 0.0 : 0.4;
  let cx = Math.max(halfSpanX + edgePad, Math.min(phoneSpec.length - halfSpanX - edgePad, targetCx));
  let cy = Math.max(halfSpanY + edgePad, Math.min(phoneSpec.width - halfSpanY - edgePad, targetCy));

  const guides = [];
  if (!enabled) {
    return {
      cx: Number((Math.round(cx * 200) / 200).toFixed(3)),
      cy: Number((Math.round(cy * 200) / 200).toFixed(3)),
      guides
    };
  }

  const SNAP_TOL = 1.25;
  let snappedX = false;
  let snappedY = false;

  if (Math.abs(cy - phoneSpec.width / 2) < SNAP_TOL) {
    cy = phoneSpec.width / 2;
    snappedY = true;
    guides.push({ axis: 'y', pos: phoneSpec.width / 2 });
  }
  if (Math.abs(cx - phoneSpec.length / 2) < SNAP_TOL) {
    cx = phoneSpec.length / 2;
    snappedX = true;
    guides.push({ axis: 'x', pos: phoneSpec.length / 2 });
  }

  const ownMargin = movingComp.margin ?? (movingComp.isKeepout ? 0 : 0.15);
  const wallMargin = movingComp.isKeepout
    ? phoneSpec.wallThickness
    : phoneSpec.wallThickness + ownMargin + 0.05;

  if (!snappedX && Math.abs(cx - halfSpanX - wallMargin) < SNAP_TOL) {
    cx = wallMargin + halfSpanX;
    snappedX = true;
    guides.push({ axis: 'x', pos: wallMargin });
  } else if (!snappedX && Math.abs(cx + halfSpanX - (phoneSpec.length - wallMargin)) < SNAP_TOL) {
    cx = phoneSpec.length - wallMargin - halfSpanX;
    snappedX = true;
    guides.push({ axis: 'x', pos: phoneSpec.length - wallMargin });
  }

  if (!snappedY && Math.abs(cy - halfSpanY - wallMargin) < SNAP_TOL) {
    cy = wallMargin + halfSpanY;
    snappedY = true;
    guides.push({ axis: 'y', pos: wallMargin });
  } else if (!snappedY && Math.abs(cy + halfSpanY - (phoneSpec.width - wallMargin)) < SNAP_TOL) {
    cy = phoneSpec.width - wallMargin - halfSpanY;
    snappedY = true;
    guides.push({ axis: 'y', pos: phoneSpec.width - wallMargin });
  }

  for (const other of allComponents || []) {
    if (other.id === movingComp.id || other.visible === false) continue;
    const zOverlap = Math.min(movingComp.z0 + movingComp.h, other.z0 + other.h) - Math.max(movingComp.z0, other.z0);
    const oObb = getFootprintOBB(other);
    const safeGap = movingComp.isKeepout
      ? 0
      : Math.max(ownMargin, other.margin ?? 0.15) + 0.05;

    if (!snappedX) {
      if (Math.abs(cx - other.cx) < SNAP_TOL) {
        cx = other.cx;
        snappedX = true;
        guides.push({ axis: 'x', pos: other.cx });
      } else if (zOverlap > 0 && Math.abs((cx - halfSpanX) - (oObb.maxX + safeGap)) < SNAP_TOL) {
        cx = oObb.maxX + safeGap + halfSpanX;
        snappedX = true;
        guides.push({ axis: 'x', pos: oObb.maxX + safeGap });
      } else if (zOverlap > 0 && Math.abs((cx + halfSpanX) - (oObb.minX - safeGap)) < SNAP_TOL) {
        cx = oObb.minX - safeGap - halfSpanX;
        snappedX = true;
        guides.push({ axis: 'x', pos: oObb.minX - safeGap });
      }
    }

    if (!snappedY) {
      if (Math.abs(cy - other.cy) < SNAP_TOL) {
        cy = other.cy;
        snappedY = true;
        guides.push({ axis: 'y', pos: other.cy });
      } else if (zOverlap > 0 && Math.abs((cy - halfSpanY) - (oObb.maxY + safeGap)) < SNAP_TOL) {
        cy = oObb.maxY + safeGap + halfSpanY;
        snappedY = true;
        guides.push({ axis: 'y', pos: oObb.maxY + safeGap });
      } else if (zOverlap > 0 && Math.abs((cy + halfSpanY) - (oObb.minY - safeGap)) < SNAP_TOL) {
        cy = oObb.minY - safeGap - halfSpanY;
        snappedY = true;
        guides.push({ axis: 'y', pos: oObb.minY - safeGap });
      }
    }
  }

  return {
    cx: Number((Math.round(cx * 20) / 20).toFixed(3)),
    cy: Number((Math.round(cy * 20) / 20).toFixed(3)),
    guides
  };
}
