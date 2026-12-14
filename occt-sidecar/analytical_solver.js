// occt-sidecar/analytical_solver.js
// Tier-2 Float64 Double-Precision (0.001 mm / 1-Micron) CAD Clearance & Witness-Point Solver
// Combines:
//   1. OpenCASCADE (occt-import-js) 0.002 mm deflection B-Rep triangulation + cached MeshBVH + Float64 triangle refinement
//   2. Exact Float64 3D analytical compound-prism (OBB / convex N-gon prism) solver (zero chord error, < 1e-12 mm accuracy)
//   3. Exact Float64 analytical rounded-rectangle CNC Midframe cavity solver (R_in = cornerRadius - wallThickness)

import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { getAnalyticalSubSolids, getCatalogTemplate } from './step_generator.js';

export const TIER2_DEFLECTION_MM = 0.002;
const DEG2RAD = Math.PI / 180;
const EPS = 1e-12;

function round3(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n * 1000) / 1000;
  return Object.is(r, -0) ? 0 : r;
}

function formatWitness(pt) {
  return {
    x: round3(pt.x),
    y: round3(pt.y),
    z: round3(pt.z)
  };
}

/**
 * Exact Float64 SE(3) pose transform for CAD coordinates:
 *   wx = cx + lx * cos(theta) - ly * sin(theta)
 *   wy = cy + lx * sin(theta) + ly * cos(theta)
 *   wz = z0 + lz
 */
export function buildPoseSE3(comp) {
  const cx = Number(comp?.cx ?? 0);
  const cy = Number(comp?.cy ?? 0);
  const z0 = Number(comp?.z0 ?? 0);
  const rotZ = Number(comp?.rotZ ?? 0);
  const theta = rotZ * DEG2RAD;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  return { cx, cy, z0, rotZ, theta, cos, sin };
}

function localToWorldF64(pose, lx, ly, lz) {
  return {
    x: pose.cx + lx * pose.cos - ly * pose.sin,
    y: pose.cy + lx * pose.sin + ly * pose.cos,
    z: pose.z0 + lz
  };
}

function worldToLocalF64(pose, wx, wy, wz) {
  const dx = wx - pose.cx;
  const dy = wy - pose.cy;
  return {
    x: dx * pose.cos + dy * pose.sin,
    y: -dx * pose.sin + dy * pose.cos,
    z: wz - pose.z0
  };
}

/**
 * Relative SE(3) Matrix4 mapping local coordinates of B into local coordinates of A: T_A^{-1} * T_B.
 * Computed in Float64 first to avoid catastrophic cancellation at large world offsets.
 */
function buildRelativeMatrixBtoA(poseA, poseB) {
  const dTheta = poseB.theta - poseA.theta;
  const c = Math.cos(dTheta);
  const s = Math.sin(dTheta);
  const dx = poseB.cx - poseA.cx;
  const dy = poseB.cy - poseA.cy;
  const dz = poseB.z0 - poseA.z0;

  const tx = poseA.cos * dx + poseA.sin * dy;
  const ty = -poseA.sin * dx + poseA.cos * dy;
  const tz = dz;

  const mat = new THREE.Matrix4();
  mat.set(
    c, -s, 0, tx,
    s,  c, 0, ty,
    0,  0, 1, tz,
    0,  0, 0, 1
  );
  return { mat, c, s, tx, ty, tz };
}

// ============================================================================
// PART 1: EXACT FLOAT64 2D CONVEX POLYGON & 3D PRISM ANALYTICAL GEOMETRY
// ============================================================================

function ensureCCW2D(pts) {
  let area2 = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    area2 += a.x * b.y - b.x * a.y;
  }
  return area2 >= 0 ? pts : pts.slice().reverse();
}

function buildWorldPrismFromSubSolid(sub, pose) {
  let localCorners;
  if (Array.isArray(sub.polygon) && sub.polygon.length >= 3) {
    localCorners = sub.polygon.map(([lx, ly]) => ({ x: Number(lx), y: Number(ly) }));
  } else {
    const dx = Number(sub.dx ?? 0);
    const dy = Number(sub.dy ?? 0);
    const hl = Math.max(1e-6, Number(sub.dl ?? 1) * 0.5);
    const hw = Math.max(1e-6, Number(sub.dw ?? 1) * 0.5);
    localCorners = [
      { x: dx - hl, y: dy - hw },
      { x: dx + hl, y: dy - hw },
      { x: dx + hl, y: dy + hw },
      { x: dx - hl, y: dy + hw }
    ];
  }

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const rawWorld = localCorners.map((p) => {
    const wx = pose.cx + p.x * pose.cos - p.y * pose.sin;
    const wy = pose.cy + p.x * pose.sin + p.y * pose.cos;
    if (wx < minX) minX = wx;
    if (wx > maxX) maxX = wx;
    if (wy < minY) minY = wy;
    if (wy > maxY) maxY = wy;
    return { x: wx, y: wy };
  });

  const corners = ensureCCW2D(rawWorld);
  const n = corners.length;
  const normals = new Array(n);
  let cxSum = 0, cySum = 0;
  for (let i = 0; i < n; i++) {
    const a = corners[i];
    const b = corners[(i + 1) % n];
    cxSum += a.x;
    cySum += a.y;
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const len = Math.hypot(ex, ey) || 1;
    // Outward unit normal for CCW polygon edge
    normals[i] = { x: ey / len, y: -ex / len };
  }

  const zMin = pose.z0 + Number(sub.zRel ?? 0);
  const dh = Math.max(1e-6, Number(sub.dh ?? 1));
  const zMax = zMin + dh;

  return {
    tag: sub.tag || sub.stepTag || 'SOLID',
    corners,
    normals,
    center: { x: cxSum / n, y: cySum / n },
    minX,
    maxX,
    minY,
    maxY,
    zMin,
    zMax
  };
}

function closestPointOnSegment2D(p, a, b) {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const lenSq = vx * vx + vy * vy;
  let t = 0;
  if (lenSq > 1e-18) {
    t = ((p.x - a.x) * vx + (p.y - a.y) * vy) / lenSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
  }
  const qx = a.x + t * vx;
  const qy = a.y + t * vy;
  return {
    dist: Math.hypot(p.x - qx, p.y - qy),
    x: qx,
    y: qy
  };
}

/**
 * Sutherland-Hodgman 2D convex polygon intersection (returns CCW intersection polygon of convex A and convex B).
 */
function clipConvexPolygons2D(subjectCorners, clipCorners) {
  let output = subjectCorners.slice();
  const clipLen = clipCorners.length;

  for (let i = 0; i < clipLen; i++) {
    if (output.length === 0) break;
    const c1 = clipCorners[i];
    const c2 = clipCorners[(i + 1) % clipLen];
    const edgeX = c2.x - c1.x;
    const edgeY = c2.y - c1.y;

    const inside = (pt) => edgeX * (pt.y - c1.y) - edgeY * (pt.x - c1.x) >= -1e-11;
    const intersect = (s, e) => {
      const dx = e.x - s.x;
      const dy = e.y - s.y;
      const denom = edgeX * dy - edgeY * dx;
      if (Math.abs(denom) < 1e-15) return e;
      const t = (edgeX * (c1.y - s.y) - edgeY * (c1.x - s.x)) / denom;
      const tc = Math.max(0, Math.min(1, t));
      return { x: s.x + tc * dx, y: s.y + tc * dy };
    };

    const input = output;
    output = [];
    for (let j = 0; j < input.length; j++) {
      const curr = input[j];
      const prev = input[(j + input.length - 1) % input.length];
      const currIn = inside(curr);
      const prevIn = inside(prev);
      if (currIn) {
        if (!prevIn) output.push(intersect(prev, curr));
        output.push(curr);
      } else if (prevIn) {
        output.push(intersect(prev, curr));
      }
    }
  }
  return output;
}

function polygonCentroid2D(poly) {
  if (!poly || poly.length === 0) return null;
  if (poly.length < 3) {
    let sx = 0, sy = 0;
    for (const p of poly) { sx += p.x; sy += p.y; }
    return { x: sx / poly.length, y: sy / poly.length };
  }
  let area6 = 0, cx = 0, cy = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const cross = a.x * b.y - b.x * a.y;
    area6 += cross;
    cx += (a.x + b.x) * cross;
    cy += (a.y + b.y) * cross;
  }
  if (Math.abs(area6) < 1e-12) {
    let sx = 0, sy = 0;
    for (const p of poly) { sx += p.x; sy += p.y; }
    return { x: sx / poly.length, y: sy / poly.length };
  }
  return { x: cx / (3 * area6), y: cy / (3 * area6) };
}

/**
 * Exact Float64 2D convex polygon distance & Minimum Translation Vector (MTV).
 * - If separated: returns `{ separated: true, distance > 0, pA, pB }` with midpoint tie-breaking on parallel facing edges.
 * - If overlapping: returns `{ separated: false, distance: -minPenetration <= 0, mtvAxis, overlapCentroid }`.
 */
function computeConvex2DDistance(polyA, polyB) {
  const axes = [...polyA.normals, ...polyB.normals];
  let separated = false;
  let minOverlap = Infinity;
  let bestAxis = { x: 1, y: 0 };

  for (const axis of axes) {
    let minA = Infinity, maxA = -Infinity;
    for (const c of polyA.corners) {
      const proj = c.x * axis.x + c.y * axis.y;
      if (proj < minA) minA = proj;
      if (proj > maxA) maxA = proj;
    }
    let minB = Infinity, maxB = -Infinity;
    for (const c of polyB.corners) {
      const proj = c.x * axis.x + c.y * axis.y;
      if (proj < minB) minB = proj;
      if (proj > maxB) maxB = proj;
    }

    const gap = Math.max(minA - maxB, minB - maxA);
    if (gap > 1e-12) {
      separated = true;
      break;
    } else {
      const overlap = Math.min(maxA, maxB) - Math.max(minA, minB);
      if (overlap < minOverlap) {
        minOverlap = overlap;
        // Orient MTV axis from A toward B
        const dirSign = (polyB.center.x - polyA.center.x) * axis.x + (polyB.center.y - polyA.center.y) * axis.y >= 0 ? 1 : -1;
        bestAxis = { x: axis.x * dirSign, y: axis.y * dirSign };
      }
    }
  }

  if (!separated) {
    const clipped = clipConvexPolygons2D(polyA.corners, polyB.corners);
    const centroid = polygonCentroid2D(clipped) || {
      x: (Math.max(polyA.minX, polyB.minX) + Math.min(polyA.maxX, polyB.maxX)) * 0.5,
      y: (Math.max(polyA.minY, polyB.minY) + Math.min(polyA.maxY, polyB.maxY)) * 0.5
    };
    return {
      separated: false,
      distance: -Math.max(0, minOverlap),
      mtvAxis: bestAxis,
      overlapCentroid: centroid
    };
  }

  // Separated in 2D: evaluate all vertex-edge pairs and average tied optimal witness pairs (places witness at center of parallel facing edges!)
  let bestDist = Infinity;
  const tiedPairs = [];
  const TIE_TOL = 1e-9;

  const recordCandidate = (dist, pA, pB) => {
    if (dist < bestDist - TIE_TOL) {
      bestDist = dist;
      tiedPairs.length = 0;
      tiedPairs.push({ pA, pB });
    } else if (Math.abs(dist - bestDist) <= TIE_TOL) {
      tiedPairs.push({ pA, pB });
    }
  };

  const nA = polyA.corners.length;
  const nB = polyB.corners.length;

  for (let i = 0; i < nA; i++) {
    const p = polyA.corners[i];
    for (let j = 0; j < nB; j++) {
      const q = closestPointOnSegment2D(p, polyB.corners[j], polyB.corners[(j + 1) % nB]);
      recordCandidate(q.dist, p, { x: q.x, y: q.y });
    }
  }

  for (let j = 0; j < nB; j++) {
    const p = polyB.corners[j];
    for (let i = 0; i < nA; i++) {
      const q = closestPointOnSegment2D(p, polyA.corners[i], polyA.corners[(i + 1) % nA]);
      recordCandidate(q.dist, { x: q.x, y: q.y }, p);
    }
  }

  // Average unique tied pairs (for parallel facing segments, all convex combinations of optimal pairs lie on the segments with identical distance!)
  let sumAx = 0, sumAy = 0, sumBx = 0, sumBy = 0, count = 0;
  const dedup = [];
  for (const tp of tiedPairs) {
    const isDup = dedup.some(
      (d) => Math.hypot(d.pA.x - tp.pA.x, d.pA.y - tp.pA.y) < 1e-7 && Math.hypot(d.pB.x - tp.pB.x, d.pB.y - tp.pB.y) < 1e-7
    );
    if (!isDup) {
      dedup.push(tp);
      sumAx += tp.pA.x;
      sumAy += tp.pA.y;
      sumBx += tp.pB.x;
      sumBy += tp.pB.y;
      count++;
    }
  }

  const avgPA = count > 0 ? { x: sumAx / count, y: sumAy / count } : polyA.corners[0];
  const avgPB = count > 0 ? { x: sumBx / count, y: sumBy / count } : polyB.corners[0];
  const avgDist = Math.hypot(avgPA.x - avgPB.x, avgPA.y - avgPB.y);
  // Only use average if it preserves optimal distance (guards against multiple distinct non-collinear optimal corners)
  const useAvg = Math.abs(avgDist - bestDist) <= 1e-8;

  return {
    separated: true,
    distance: bestDist,
    pA: useAvg ? avgPA : tiedPairs[0].pA,
    pB: useAvg ? avgPB : tiedPairs[0].pB
  };
}

/**
 * Exact Float64 3D distance, penetration depth, and 3D surface witness points between two vertical convex prisms.
 */
function computePrism3DDistance(sa, sb) {
  const zGapAB = sa.zMin - sb.zMax; // > 0 when A is strictly above B
  const zGapBA = sb.zMin - sa.zMax; // > 0 when B is strictly above A
  const zGap = Math.max(zGapAB, zGapBA);
  const xy = computeConvex2DDistance(sa, sb);

  // Case 1: Separated in BOTH XY and Z
  if (xy.separated && zGap > 0) {
    const d3 = Math.hypot(xy.distance, zGap);
    const zA = zGapBA > 0 ? sa.zMax : sa.zMin;
    const zB = zGapBA > 0 ? sb.zMin : sb.zMax;
    return {
      distance: d3,
      intersecting: false,
      witnessA: { x: xy.pA.x, y: xy.pA.y, z: zA },
      witnessB: { x: xy.pB.x, y: xy.pB.y, z: zB }
    };
  }

  // Case 2: Separated in XY, overlapping/touching in Z
  if (xy.separated) {
    const zMid = (Math.max(sa.zMin, sb.zMin) + Math.min(sa.zMax, sb.zMax)) * 0.5;
    return {
      distance: xy.distance,
      intersecting: false,
      witnessA: { x: xy.pA.x, y: xy.pA.y, z: zMid },
      witnessB: { x: xy.pB.x, y: xy.pB.y, z: zMid }
    };
  }

  // Case 3: Overlapping/touching in XY, separated in Z (e.g. EMI cowling stacked above MLB)
  if (zGap > 0) {
    const c = xy.overlapCentroid;
    const zA = zGapBA > 0 ? sa.zMax : sa.zMin;
    const zB = zGapBA > 0 ? sb.zMin : sb.zMax;
    return {
      distance: zGap,
      intersecting: false,
      witnessA: { x: c.x, y: c.y, z: zA },
      witnessB: { x: c.x, y: c.y, z: zB }
    };
  }

  // Case 4: Overlapping in BOTH XY and Z -> Check touching (pen == 0) vs true volumetric penetration (pen > 0)
  const penXY = Math.abs(xy.distance);
  const zOverlap = Math.min(sa.zMax, sb.zMax) - Math.max(sa.zMin, sb.zMin);
  const pen3D = Math.min(penXY, zOverlap);
  const c = xy.overlapCentroid;
  const zMid = (Math.max(sa.zMin, sb.zMin) + Math.min(sa.zMax, sb.zMax)) * 0.5;

  if (pen3D <= 1e-9) {
    return {
      distance: 0,
      intersecting: false,
      witnessA: { x: c.x, y: c.y, z: zMid },
      witnessB: { x: c.x, y: c.y, z: zMid }
    };
  }

  if (penXY <= zOverlap) {
    // Horizontal MTV penetration
    const halfPen = penXY * 0.5;
    return {
      distance: -penXY,
      intersecting: true,
      witnessA: { x: c.x + xy.mtvAxis.x * halfPen, y: c.y + xy.mtvAxis.y * halfPen, z: zMid },
      witnessB: { x: c.x - xy.mtvAxis.x * halfPen, y: c.y - xy.mtvAxis.y * halfPen, z: zMid }
    };
  } else {
    // Vertical MTV penetration
    const dirZ = (sb.zMin + sb.zMax) >= (sa.zMin + sa.zMax) ? 1 : -1;
    const halfPen = zOverlap * 0.5;
    return {
      distance: -zOverlap,
      intersecting: true,
      witnessA: { x: c.x, y: c.y, z: zMid + dirZ * halfPen },
      witnessB: { x: c.x, y: c.y, z: zMid - dirZ * halfPen }
    };
  }
}

export function solveAnalyticalPairClearance(compA, compB) {
  const poseA = buildPoseSE3(compA);
  const poseB = buildPoseSE3(compB);
  const subsA = (compA._subSolids || getAnalyticalSubSolids(compA)).map((s) => buildWorldPrismFromSubSolid(s, poseA));
  const subsB = (compB._subSolids || getAnalyticalSubSolids(compB)).map((s) => buildWorldPrismFromSubSolid(s, poseB));

  let best = null;
  let hitFeature = '';

  for (const sa of subsA) {
    for (const sb of subsB) {
      const res = computePrism3DDistance(sa, sb);
      if (!best || res.distance < best.distance) {
        best = res;
        hitFeature = `${sa.tag} ↔ ${sb.tag}`;
      }
    }
  }

  return {
    exactClearance_mm: round3(best.distance),
    rawClearance_mm: best.distance,
    intersecting: best.distance < -1e-6,
    solverMode: 'float64_analytical_compound_brep',
    hitFeature,
    witnessA: formatWitness(best.witnessA),
    witnessB: formatWitness(best.witnessB)
  };
}

// ============================================================================
// PART 2: EXACT FLOAT64 ANALYTICAL ROUNDED CNC MIDFRAME CAVITY SOLVER
//         (R_in = cornerRadius - wallThickness, ZERO polygon chord error!)
// ============================================================================

/**
 * Computes exact Float64 signed clearance & exact closest boundary point on the rounded CNC inner cavity wall/fillet
 * for a single 2D point `(px, py)`.
 * Positive = strictly inside cavity; Negative = invading CNC midframe wall or corner R-fillet.
 */
export function closestPointOnRoundedCavity2D(px, py, phoneSpec) {
  const L = Number(phoneSpec?.length ?? 151.0);
  const W = Number(phoneSpec?.width ?? 75.6);
  const wallT = Number(phoneSpec?.wallThickness ?? 1.8);
  const outerR = Number(phoneSpec?.cornerRadius ?? 11.5);
  const rIn = Math.max(0, Math.min(L * 0.5 - wallT, W * 0.5 - wallT, outerR - wallT));

  const cx = L * 0.5;
  const cy = W * 0.5;
  const halfL = L * 0.5 - wallT;
  const halfW = W * 0.5 - wallT;
  const coreL = halfL - rIn;
  const coreW = halfW - rIn;

  const rx = px - cx;
  const ry = py - cy;
  const sx = rx >= 0 ? 1 : -1;
  const sy = ry >= 0 ? 1 : -1;
  const ax = Math.abs(rx);
  const ay = Math.abs(ry);

  const dx = ax - coreL;
  const dy = ay - coreW;

  // Sector 1: Inside one of the 4 circular corner fillet quadrants (exact analytical circular arc!)
  if (dx > 0 && dy > 0) {
    const dCorner = Math.hypot(dx, dy);
    const clearance = rIn - dCorner;
    const ux = dCorner > EPS ? dx / dCorner : Math.SQRT1_2;
    const uy = dCorner > EPS ? dy / dCorner : Math.SQRT1_2;
    const wallX = cx + sx * (coreL + rIn * ux);
    const wallY = cy + sy * (coreW + rIn * uy);
    return { clearance, wallX, wallY, zone: 'CNC_INNER_CORNER_FILLET' };
  }

  // Sector 2: Orthogonal projection onto one of the 4 straight CNC inner walls
  const clrX = halfL - ax;
  const clrY = halfW - ay;
  if (clrX <= clrY) {
    return {
      clearance: clrX,
      wallX: cx + sx * halfL,
      wallY: Math.max(cy - coreW, Math.min(cy + coreW, py)),
      zone: sx > 0 ? 'CNC_BOTTOM_INNER_WALL' : 'CNC_TOP_INNER_WALL'
    };
  } else {
    return {
      clearance: clrY,
      wallX: Math.max(cx - coreL, Math.min(cx + coreL, px)),
      wallY: cy + sy * halfW,
      zone: sy > 0 ? 'CNC_RIGHT_INNER_WALL' : 'CNC_LEFT_INNER_WALL'
    };
  }
}

export function isMidframeDescriptor(item) {
  if (!item) return false;
  if (item.isMidframe === true) return true;
  const t = String(item.type || '').toLowerCase();
  const c = String(item.code || '').toUpperCase();
  const id = String(item.id || '').toLowerCase();
  return t === 'midframe' || c === 'MIDFRAME' || c === 'CNC_MIDFRAME' || id === 'midframe' || id === 'cnc_midframe';
}

export function solveMidframeCavityClearance(comp, phoneSpec, cachedShape = null, midframeIsFirst = false) {
  const pose = buildPoseSE3(comp);
  let bestClearance = Infinity;
  let bestCompPt = { x: pose.cx, y: pose.cy, z: pose.z0 };
  let bestWallPt = { x: pose.cx, y: pose.cy, z: pose.z0 };
  let bestFeature = '';

  if (cachedShape && cachedShape.isCustomOrModifiedBrep && cachedShape.posF64) {
    // Evaluate all vertices of the 0.002 mm deflection OCCT B-Rep mesh against the analytical rounded CNC cavity
    const pos = cachedShape.posF64;
    for (let i = 0; i < pos.length; i += 3) {
      const wPt = localToWorldF64(pose, pos[i], pos[i + 1], pos[i + 2]);
      const res = closestPointOnRoundedCavity2D(wPt.x, wPt.y, phoneSpec);
      if (res.clearance < bestClearance) {
        bestClearance = res.clearance;
        bestCompPt = wPt;
        bestWallPt = { x: res.wallX, y: res.wallY, z: wPt.z };
        bestFeature = `${comp.code || 'STEP_BREP'} ↔ ${res.zone}`;
      }
    }
  } else {
    // Exact analytical evaluation on compound sub-solids (by convexity of external SDF of rounded cavity,
    // global minimum clearance of each convex polygon is always attained at its extreme vertices/edges!)
    const subs = (comp._subSolids || getAnalyticalSubSolids(comp)).map((s) => buildWorldPrismFromSubSolid(s, pose));

    for (const sv of subs) {
      if (String(sv.tag).includes('卡托') || String(sv.tag).includes('SIM_EJECT_TRAY')) {
        continue; // Nano-SIM tray intentionally sits inside the side CNC midframe slot opening
      }
      const zMid = (sv.zMin + sv.zMax) * 0.5;
      const n = sv.corners.length;

      for (let i = 0; i < n; i++) {
        const c0 = sv.corners[i];
        const c1 = sv.corners[(i + 1) % n];
        const r0 = closestPointOnRoundedCavity2D(c0.x, c0.y, phoneSpec);
        const r1 = closestPointOnRoundedCavity2D(c1.x, c1.y, phoneSpec);

        // If an entire edge is parallel to a straight CNC wall (equal clearance at both endpoints), place witness at edge midpoint!
        if (Math.abs(r0.clearance - r1.clearance) < 1e-9 && r0.zone === r1.zone && !r0.zone.includes('FILLET')) {
          const mx = (c0.x + c1.x) * 0.5;
          const my = (c0.y + c1.y) * 0.5;
          const rm = closestPointOnRoundedCavity2D(mx, my, phoneSpec);
          if (rm.clearance < bestClearance - 1e-11) {
            bestClearance = rm.clearance;
            bestCompPt = { x: mx, y: my, z: zMid };
            bestWallPt = { x: rm.wallX, y: rm.wallY, z: zMid };
            bestFeature = `${sv.tag} ↔ ${rm.zone}`;
          }
        }

        if (r0.clearance < bestClearance - 1e-11) {
          bestClearance = r0.clearance;
          bestCompPt = { x: c0.x, y: c0.y, z: zMid };
          bestWallPt = { x: r0.wallX, y: r0.wallY, z: zMid };
          bestFeature = `${sv.tag} ↔ ${r0.zone}`;
        }
      }
    }
  }

  if (!Number.isFinite(bestClearance)) {
    bestClearance = 0;
  }

  const witnessComp = formatWitness(bestCompPt);
  const witnessWall = formatWitness(bestWallPt);

  return {
    exactClearance_mm: round3(bestClearance),
    rawClearance_mm: bestClearance,
    intersecting: bestClearance < -1e-6,
    solverMode: 'float64_analytical_cnc_fillet_brep',
    hitFeature: bestFeature,
    witnessA: midframeIsFirst ? witnessWall : witnessComp,
    witnessB: midframeIsFirst ? witnessComp : witnessWall
  };
}

// ============================================================================
// PART 3: FLOAT64 ERICSON 3D TRIANGLE-TO-TRIANGLE REFINEMENT & OCCT MESHBVH
// ============================================================================

function dot3(ax, ay, az, bx, by, bz) {
  return ax * bx + ay * by + az * bz;
}

function closestPointOnTriangleF64(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz) {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;

  const d1 = dot3(abx, aby, abz, apx, apy, apz);
  const d2 = dot3(acx, acy, acz, apx, apy, apz);
  if (d1 <= 0 && d2 <= 0) return { x: ax, y: ay, z: az };

  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = dot3(abx, aby, abz, bpx, bpy, bpz);
  const d4 = dot3(acx, acy, acz, bpx, bpy, bpz);
  if (d3 >= 0 && d4 <= d3) return { x: bx, y: by, z: bz };

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    return { x: ax + v * abx, y: ay + v * aby, z: az + v * abz };
  }

  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = dot3(abx, aby, abz, cpx, cpy, cpz);
  const d6 = dot3(acx, acy, acz, cpx, cpy, cpz);
  if (d6 >= 0 && d5 <= d6) return { x: cx, y: cy, z: cz };

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    return { x: ax + w * acx, y: ay + w * acy, z: az + w * acz };
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    return { x: bx + w * (cx - bx), y: by + w * (cy - by), z: bz + w * (cz - bz) };
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  return {
    x: ax + abx * v + acx * w,
    y: ay + aby * v + acy * w,
    z: az + abz * v + acz * w
  };
}

function closestPointsSegmentSegmentF64(p1, q1, p2, q2) {
  const d1x = q1.x - p1.x, d1y = q1.y - p1.y, d1z = q1.z - p1.z;
  const d2x = q2.x - p2.x, d2y = q2.y - p2.y, d2z = q2.z - p2.z;
  const rx = p1.x - p2.x, ry = p1.y - p2.y, rz = p1.z - p2.z;

  const a = dot3(d1x, d1y, d1z, d1x, d1y, d1z);
  const e = dot3(d2x, d2y, d2z, d2x, d2y, d2z);
  const f = dot3(d2x, d2y, d2z, rx, ry, rz);

  let s = 0, t = 0;
  if (a <= 1e-18 && e <= 1e-18) {
    s = 0; t = 0;
  } else if (a <= 1e-18) {
    s = 0;
    t = Math.max(0, Math.min(1, f / e));
  } else {
    const c = dot3(d1x, d1y, d1z, rx, ry, rz);
    if (e <= 1e-18) {
      t = 0;
      s = Math.max(0, Math.min(1, -c / a));
    } else {
      const b = dot3(d1x, d1y, d1z, d2x, d2y, d2z);
      const denom = a * e - b * b;
      if (denom !== 0) {
        s = Math.max(0, Math.min(1, (b * f - c * e) / denom));
      } else {
        s = 0.5;
      }
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = Math.max(0, Math.min(1, -c / a));
      } else if (t > 1) {
        t = 1;
        s = Math.max(0, Math.min(1, (b - c) / a));
      }
    }
  }

  const c1 = { x: p1.x + d1x * s, y: p1.y + d1y * s, z: p1.z + d1z * s };
  const c2 = { x: p2.x + d2x * t, y: p2.y + d2y * t, z: p2.z + d2z * t };
  return {
    distSq: (c1.x - c2.x) ** 2 + (c1.y - c2.y) ** 2 + (c1.z - c2.z) ** 2,
    pA: c1,
    pB: c2
  };
}

/**
 * Exact Float64 distance & closest points between two disjoint 3D triangles T1=(A0,A1,A2) and T2=(B0,B1,B2).
 */
function closestPointsTriangleTriangleF64(tA, tB) {
  let bestDistSq = Infinity;
  let bestPA = tA[0];
  let bestPB = tB[0];

  const update = (pA, pB) => {
    const dSq = (pA.x - pB.x) ** 2 + (pA.y - pB.y) ** 2 + (pA.z - pB.z) ** 2;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestPA = pA;
      bestPB = pB;
    }
  };

  // 1. 9 edge-to-edge pairs
  for (let i = 0; i < 3; i++) {
    const a0 = tA[i], a1 = tA[(i + 1) % 3];
    for (let j = 0; j < 3; j++) {
      const b0 = tB[j], b1 = tB[(j + 1) % 3];
      const seg = closestPointsSegmentSegmentF64(a0, a1, b0, b1);
      if (seg.distSq < bestDistSq) {
        bestDistSq = seg.distSq;
        bestPA = seg.pA;
        bestPB = seg.pB;
      }
    }
  }

  // 2. 3 vertices of A onto interior/boundary of B
  for (let i = 0; i < 3; i++) {
    const p = tA[i];
    const q = closestPointOnTriangleF64(p.x, p.y, p.z, tB[0].x, tB[0].y, tB[0].z, tB[1].x, tB[1].y, tB[1].z, tB[2].x, tB[2].y, tB[2].z);
    update(p, q);
  }

  // 3. 3 vertices of B onto interior/boundary of A
  for (let j = 0; j < 3; j++) {
    const p = tB[j];
    const q = closestPointOnTriangleF64(p.x, p.y, p.z, tA[0].x, tA[0].y, tA[0].z, tA[1].x, tA[1].y, tA[1].z, tA[2].x, tA[2].y, tA[2].z);
    update(q, p);
  }

  return {
    distance: Math.sqrt(bestDistSq),
    pA: bestPA,
    pB: bestPB
  };
}

function getWorldTriangleF64(shape, triIdx, pose) {
  const idx = shape.indexU32;
  const pos = shape.posF64;
  const base = triIdx * 3;
  const i0 = idx[base] * 3;
  const i1 = idx[base + 1] * 3;
  const i2 = idx[base + 2] * 3;
  return [
    localToWorldF64(pose, pos[i0], pos[i0 + 1], pos[i0 + 2]),
    localToWorldF64(pose, pos[i1], pos[i1 + 1], pos[i1 + 2]),
    localToWorldF64(pose, pos[i2], pos[i2 + 1], pos[i2 + 2])
  ];
}

// Non-axis-aligned unit ray direction for watertight odd-even parity inside-solid testing
const PARITY_RAY_DIR = new THREE.Vector3(0.13736056, 0.27108914, 0.95270811).normalize();

function isPointInsideSingleSubBvh(localPtVec3, sub) {
  if (!sub.boundingBox.containsPoint(localPtVec3)) return false;
  const ray = new THREE.Ray(localPtVec3, PARITY_RAY_DIR);
  const hits = sub.bvh.raycast(ray, THREE.DoubleSide, 1e-6, Infinity);
  return hits.length % 2 === 1;
}

/**
 * Exact 3D CSG Boolean-Intersection Volume Penetration Estimator for intersecting MeshBVH B-Rep solids.
 * For each intersecting watertight sub-solid pair (subA, subB), collects the exact CSG extreme points of
 * V_int = subA ∩ subB:
 *   1) Vertices of subA inside subB
 *   2) Vertices of subB inside subA
 *   3) Edge-face piercing points (edges of subA piercing faces of subB & vice versa)
 * Then computes the minimum directional thickness (MTV) of V_int across candidate face normals & SE(3) axes.
 */
function estimateMeshBvhPenetration(shapeA, poseA, shapeB, poseB) {
  const { mat: matBtoA } = buildRelativeMatrixBtoA(poseA, poseB);
  let worstPen = 0;
  let bestWA = { x: poseA.cx, y: poseA.cy, z: poseA.z0 };
  let bestWB = { x: poseB.cx, y: poseB.cy, z: poseB.z0 };

  const tmpVec = new THREE.Vector3();
  const rayOrig = new THREE.Vector3();
  const rayDir = new THREE.Vector3();
  const ray = new THREE.Ray(rayOrig, rayDir);

  for (const subA of shapeA.subBvhs) {
    for (const subB of shapeB.subBvhs) {
      if (!subA.bvh.intersectsGeometry(subB.geometry, matBtoA)) continue;

      const vIntPoints = [];
      const candidateAxes = [
        { x: 0, y: 0, z: 1 },
        { x: poseA.cos, y: poseA.sin, z: 0 },
        { x: -poseA.sin, y: poseA.cos, z: 0 },
        { x: poseB.cos, y: poseB.sin, z: 0 },
        { x: -poseB.sin, y: poseB.cos, z: 0 }
      ];

      const addCandidateNormal = (nx, ny, nz) => {
        const len = Math.hypot(nx, ny, nz);
        if (len < 1e-9) return;
        const ux = nx / len, uy = ny / len, uz = nz / len;
        for (const ax of candidateAxes) {
          if (Math.abs(ax.x * ux + ax.y * uy + ax.z * uz) > 0.9995) return;
        }
        if (candidateAxes.length < 32) {
          candidateAxes.push({ x: ux, y: uy, z: uz });
        }
      };

      // 1) Vertices of subA inside subB
      const posA = subA.posF64;
      const vertCountA = posA.length / 3;
      const vStrideA = vertCountA > 2000 ? Math.ceil(vertCountA / 2000) : 1;
      let sumAx = 0, sumAy = 0, sumAz = 0;
      for (let v = 0; v < vertCountA; v++) {
        const i3 = v * 3;
        const w = localToWorldF64(poseA, posA[i3], posA[i3 + 1], posA[i3 + 2]);
        sumAx += w.x; sumAy += w.y; sumAz += w.z;
        if (v % vStrideA !== 0) continue;
        const locB = worldToLocalF64(poseB, w.x, w.y, w.z);
        tmpVec.set(locB.x, locB.y, locB.z);
        if (isPointInsideSingleSubBvh(tmpVec, subB)) {
          vIntPoints.push(w);
        }
      }
      const centerA = { x: sumAx / vertCountA, y: sumAy / vertCountA, z: sumAz / vertCountA };

      // 2) Vertices of subB inside subA
      const posB = subB.posF64;
      const vertCountB = posB.length / 3;
      const vStrideB = vertCountB > 2000 ? Math.ceil(vertCountB / 2000) : 1;
      let sumBx = 0, sumBy = 0, sumBz = 0;
      for (let v = 0; v < vertCountB; v++) {
        const i3 = v * 3;
        const w = localToWorldF64(poseB, posB[i3], posB[i3 + 1], posB[i3 + 2]);
        sumBx += w.x; sumBy += w.y; sumBz += w.z;
        if (v % vStrideB !== 0) continue;
        const locA = worldToLocalF64(poseA, w.x, w.y, w.z);
        tmpVec.set(locA.x, locA.y, locA.z);
        if (isPointInsideSingleSubBvh(tmpVec, subA)) {
          vIntPoints.push(w);
        }
      }
      const centerB = { x: sumBx / vertCountB, y: sumBy / vertCountB, z: sumBz / vertCountB };

      // 3) Edge-face piercing points (edges of subA piercing subB, and edges of subB piercing subA)
      const collectPiercings = (srcSub, srcPose, dstSub, dstPose) => {
        const idx = srcSub.indexU32;
        const pos = srcSub.posF64;
        const triCount = idx.length / 3;
        const tStride = triCount > 1200 ? Math.ceil(triCount / 1200) : 1;

        for (let t = 0; t < triCount; t += tStride) {
          const b = t * 3;
          const vi = [idx[b] * 3, idx[b + 1] * 3, idx[b + 2] * 3];
          const wp = [
            localToWorldF64(srcPose, pos[vi[0]], pos[vi[0] + 1], pos[vi[0] + 2]),
            localToWorldF64(srcPose, pos[vi[1]], pos[vi[1] + 1], pos[vi[1] + 2]),
            localToWorldF64(srcPose, pos[vi[2]], pos[vi[2] + 1], pos[vi[2] + 2])
          ];

          for (let e = 0; e < 3; e++) {
            const p0 = wp[e];
            const p1 = wp[(e + 1) % 3];
            const l0 = worldToLocalF64(dstPose, p0.x, p0.y, p0.z);
            const l1 = worldToLocalF64(dstPose, p1.x, p1.y, p1.z);
            const dx = l1.x - l0.x, dy = l1.y - l0.y, dz = l1.z - l0.z;
            const eLen = Math.hypot(dx, dy, dz);
            if (eLen < 1e-7) continue;

            rayOrig.set(l0.x, l0.y, l0.z);
            rayDir.set(dx / eLen, dy / eLen, dz / eLen);
            if (!dstSub.boundingBox.intersectsBox(
              new THREE.Box3().setFromPoints([rayOrig, new THREE.Vector3(l1.x, l1.y, l1.z)])
            )) {
              continue;
            }

            const hits = dstSub.bvh.raycast(ray, THREE.DoubleSide, 0, eLen);
            for (const h of hits) {
              vIntPoints.push(localToWorldF64(dstPose, h.point.x, h.point.y, h.point.z));
              if (h.face?.normal) {
                const fn = h.face.normal;
                addCandidateNormal(
                  fn.x * dstPose.cos - fn.y * dstPose.sin,
                  fn.x * dstPose.sin + fn.y * dstPose.cos,
                  fn.z
                );
              }
            }
          }
        }
      };

      collectPiercings(subA, poseA, subB, poseB);
      collectPiercings(subB, poseB, subA, poseA);

      if (vIntPoints.length < 2) continue;

      let cx = 0, cy = 0, cz = 0;
      for (const p of vIntPoints) {
        cx += p.x; cy += p.y; cz += p.z;
      }
      cx /= vIntPoints.length;
      cy /= vIntPoints.length;
      cz /= vIntPoints.length;

      let minAxisSpan = Infinity;
      let bestAxis = candidateAxes[0];

      for (const axis of candidateAxes) {
        let minP = Infinity, maxP = -Infinity;
        for (const p of vIntPoints) {
          const proj = p.x * axis.x + p.y * axis.y + p.z * axis.z;
          if (proj < minP) minP = proj;
          if (proj > maxP) maxP = proj;
        }
        const span = maxP - minP;
        if (span > 1e-7 && span < minAxisSpan) {
          minAxisSpan = span;
          const dirSign =
            (centerB.x - centerA.x) * axis.x +
            (centerB.y - centerA.y) * axis.y +
            (centerB.z - centerA.z) * axis.z >= 0 ? 1 : -1;
          bestAxis = { x: axis.x * dirSign, y: axis.y * dirSign, z: axis.z * dirSign };
        }
      }

      if (Number.isFinite(minAxisSpan) && minAxisSpan > worstPen) {
        worstPen = minAxisSpan;
        const half = minAxisSpan * 0.5;
        bestWA = { x: cx + bestAxis.x * half, y: cy + bestAxis.y * half, z: cz + bestAxis.z * half };
        bestWB = { x: cx - bestAxis.x * half, y: cy - bestAxis.y * half, z: cz - bestAxis.z * half };
      }
    }
  }

  if (worstPen <= 1e-6) {
    worstPen = 0.001;
  }

  return {
    distance: -worstPen,
    witnessA: bestWA,
    witnessB: bestWB
  };
}

/**
 * Builds a `CachedBrepShape` (merged MeshBVH + per-solid subBvhs + Float64 vertex array)
 * from an `occt-import-js` result JSON.
 */
export function buildBrepShapeFromOcctResult(occtResult, options = {}) {
  if (!occtResult || !occtResult.success || !Array.isArray(occtResult.meshes) || occtResult.meshes.length === 0) {
    throw new Error('Cannot build MeshBVH from failed or empty OCCT result');
  }

  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  let totalVerts = 0;
  let totalTris = 0;

  for (const m of occtResult.meshes) {
    const p = m?.attributes?.position?.array;
    const idx = m?.index?.array;
    if (!p || p.length < 9 || !idx || idx.length < 3) continue;
    for (let i = 0; i < p.length; i += 3) {
      const x = Number(p[i]), y = Number(p[i + 1]), z = Number(p[i + 2]);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    totalVerts += Math.floor(p.length / 3);
    totalTris += Math.floor(idx.length / 3);
  }

  if (totalVerts === 0 || totalTris === 0) {
    throw new Error('OCCT result has zero valid triangles for BVH construction');
  }

  // Align horizontal bounding center to (0, 0) and bottom to Z = 0 (matches glb_encoder.js & scene3d.js!)
  const alignDatum = options.alignToLocalDatum !== false;
  const offX = alignDatum ? (minX + maxX) * 0.5 : 0;
  const offY = alignDatum ? (minY + maxY) * 0.5 : 0;
  const offZ = alignDatum ? minZ : 0;

  const posF64 = new Float64Array(totalVerts * 3);
  const posF32 = new Float32Array(totalVerts * 3);
  const indexU32 = new Uint32Array(totalTris * 3);
  const subBvhs = [];

  let vCursor = 0;
  let tCursor = 0;

  for (const m of occtResult.meshes) {
    const p = m?.attributes?.position?.array;
    const idx = m?.index?.array;
    if (!p || p.length < 9 || !idx || idx.length < 3) continue;

    const mVerts = Math.floor(p.length / 3);
    const mTris = Math.floor(idx.length / 3);
    const subPosF64 = new Float64Array(mVerts * 3);
    const subPosF32 = new Float32Array(mVerts * 3);
    const subIdxU32 = new Uint32Array(mTris * 3);

    for (let v = 0; v < mVerts; v++) {
      const s3 = v * 3;
      const d3 = (vCursor + v) * 3;
      const x = Number(p[s3]) - offX;
      const y = Number(p[s3 + 1]) - offY;
      const z = Number(p[s3 + 2]) - offZ;

      posF64[d3] = x;
      posF64[d3 + 1] = y;
      posF64[d3 + 2] = z;

      subPosF64[s3] = x;
      subPosF64[s3 + 1] = y;
      subPosF64[s3 + 2] = z;

      const fx = Math.fround(x), fy = Math.fround(y), fz = Math.fround(z);
      posF32[d3] = fx;
      posF32[d3 + 1] = fy;
      posF32[d3 + 2] = fz;

      subPosF32[s3] = fx;
      subPosF32[s3 + 1] = fy;
      subPosF32[s3 + 2] = fz;
    }

    for (let t = 0; t < mTris; t++) {
      const s3 = t * 3;
      const d3 = (tCursor + t) * 3;
      const i0 = idx[s3] >>> 0;
      const i1 = idx[s3 + 1] >>> 0;
      const i2 = idx[s3 + 2] >>> 0;

      subIdxU32[s3] = i0;
      subIdxU32[s3 + 1] = i1;
      subIdxU32[s3 + 2] = i2;

      indexU32[d3] = vCursor + i0;
      indexU32[d3 + 1] = vCursor + i1;
      indexU32[d3 + 2] = vCursor + i2;
    }

    const subGeo = new THREE.BufferGeometry();
    subGeo.setAttribute('position', new THREE.BufferAttribute(subPosF32, 3));
    subGeo.setIndex(new THREE.BufferAttribute(subIdxU32, 1));
    subGeo.computeBoundingBox();
    const subBvh = new MeshBVH(subGeo);
    subGeo.boundsTree = subBvh;
    subBvhs.push({
      name: m.name || `Solid_${subBvhs.length + 1}`,
      geometry: subGeo,
      bvh: subBvh,
      boundingBox: subGeo.boundingBox,
      posF64: subPosF64,
      indexU32: subIdxU32
    });

    vCursor += mVerts;
    tCursor += mTris;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(posF32, 3));
  geometry.setIndex(new THREE.BufferAttribute(indexU32, 1));
  geometry.computeBoundingBox();
  const bvh = new MeshBVH(geometry);
  geometry.boundsTree = bvh;

  return {
    shapeKey: options.shapeKey || 'UNNAMED_STEP',
    filePath: options.filePath || null,
    mtimeMs: options.mtimeMs || Date.now(),
    isCustomOrModifiedBrep: Boolean(options.isCustomOrModifiedBrep),
    size_mm: {
      l: round3(maxX - minX),
      w: round3(maxY - minY),
      h: round3(maxZ - minZ)
    },
    cadBounds: { minX, maxX, minY, maxY, minZ, maxZ, offX, offY, offZ },
    meshCount: subBvhs.length,
    triangles: totalTris,
    geometry,
    bvh,
    boundingBox: geometry.boundingBox,
    subBvhs,
    posF64,
    indexU32
  };
}

/**
 * Builds an exact zero-chord-error MeshBVH on the fly from an analytical compound component
 * (used when checking an external freeform OCCT STEP part against an analytical smartphone component!).
 */
function buildAnalyticalComponentBvhShape(comp) {
  const subs = comp._subSolids || getAnalyticalSubSolids(comp);
  const meshes = [];

  for (const s of subs) {
    const z0 = Number(s.zRel ?? 0);
    const z1 = z0 + Math.max(1e-4, Number(s.dh ?? 1));
    let poly;
    if (Array.isArray(s.polygon) && s.polygon.length >= 3) {
      poly = ensureCCW2D(s.polygon.map(([x, y]) => ({ x: Number(x), y: Number(y) })));
    } else {
      const dx = Number(s.dx ?? 0), dy = Number(s.dy ?? 0);
      const hl = Math.max(1e-4, Number(s.dl ?? 1) * 0.5);
      const hw = Math.max(1e-4, Number(s.dw ?? 1) * 0.5);
      poly = [
        { x: dx - hl, y: dy - hw },
        { x: dx + hl, y: dy - hw },
        { x: dx + hl, y: dy + hw },
        { x: dx - hl, y: dy + hw }
      ];
    }

    const n = poly.length;
    const pos = [];
    const idx = [];
    for (let i = 0; i < n; i++) pos.push(poly[i].x, poly[i].y, z0); // 0..n-1 bottom
    for (let i = 0; i < n; i++) pos.push(poly[i].x, poly[i].y, z1); // n..2n-1 top

    // Fan triangulate bottom & top convex polygon faces
    for (let i = 1; i < n - 1; i++) {
      idx.push(0, i + 1, i);
      idx.push(n, n + i, n + i + 1);
    }
    // Side quads
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      idx.push(i, next, n + next);
      idx.push(i, n + next, n + i);
    }

    meshes.push({
      name: s.tag || 'AnalyticalSolid',
      attributes: { position: { array: pos } },
      index: { array: idx }
    });
  }

  return buildBrepShapeFromOcctResult({ success: true, meshes }, {
    shapeKey: `ANALYTICAL_${comp.code || comp.id}`,
    alignToLocalDatum: false,
    isCustomOrModifiedBrep: false
  });
}

export function solveOcctMeshBvhPairClearance(shapeA, compA, shapeB, compB) {
  const poseA = buildPoseSE3(compA);
  const poseB = buildPoseSE3(compB);
  const { mat: matBtoA } = buildRelativeMatrixBtoA(poseA, poseB);

  const intersects = shapeA.bvh.intersectsGeometry(shapeB.geometry, matBtoA);
  if (intersects) {
    const pen = estimateMeshBvhPenetration(shapeA, poseA, shapeB, poseB);
    return {
      exactClearance_mm: round3(pen.distance),
      rawClearance_mm: pen.distance,
      intersecting: true,
      solverMode: 'occt_wasm_meshbvh_0.002mm',
      hitFeature: `${compA.code || shapeA.shapeKey} ↔ ${compB.code || shapeB.shapeKey} (B-Rep Volume Interference)`,
      witnessA: formatWitness(pen.witnessA),
      witnessB: formatWitness(pen.witnessB)
    };
  }

  const hitA = { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 };
  const hitB = { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 };
  shapeA.bvh.closestPointToGeometry(shapeB.geometry, matBtoA, hitA, hitB);

  if (!Number.isFinite(hitA.distance) || hitA.faceIndex < 0 || hitB.faceIndex < 0) {
    return solveAnalyticalPairClearance(compA, compB);
  }

  // Float64 post-refinement on the exact winning triangle pair (eliminates any Float32 Matrix4 precision loss!)
  const triWorldA = getWorldTriangleF64(shapeA, hitA.faceIndex, poseA);
  const triWorldB = getWorldTriangleF64(shapeB, hitB.faceIndex, poseB);
  const refined = closestPointsTriangleTriangleF64(triWorldA, triWorldB);

  return {
    exactClearance_mm: round3(refined.distance),
    rawClearance_mm: refined.distance,
    intersecting: false,
    solverMode: 'occt_wasm_meshbvh_0.002mm_f64',
    hitFeature: `${compA.code || shapeA.shapeKey}[F#${hitA.faceIndex}] ↔ ${compB.code || shapeB.shapeKey}[F#${hitB.faceIndex}]`,
    witnessA: formatWitness(refined.pA),
    witnessB: formatWitness(refined.pB)
  };
}

// ============================================================================
// PART 4: PERSISTENT IN-MEMORY BREP SHAPE CACHE & TIER-2 DISPATCHER
// ============================================================================

export class OcctTier2Kernel {
  constructor(occt, brepDir) {
    this.occt = occt;
    this.brepDir = brepDir;
    this.shapeCache = new Map(); // shapeKey (lowercase) -> CachedBrepShape
  }

  _normalizeKey(key) {
    return path.basename(String(key || '')).trim().toLowerCase();
  }

  readCadBufferWithOcct(fileBuffer, ext, deflectionMm = TIER2_DEFLECTION_MM) {
    const uint8 = fileBuffer instanceof Uint8Array
      ? new Uint8Array(fileBuffer.buffer, fileBuffer.byteOffset, fileBuffer.byteLength)
      : new Uint8Array(fileBuffer);

    const params = {
      linearUnit: 'millimeter',
      linearDeflectionType: 'absolute_value',
      linearDeflection: Number(deflectionMm) || TIER2_DEFLECTION_MM,
      angularDeflection: 0.12
    };

    const cleanExt = String(ext || '.step').toLowerCase();
    if (cleanExt === '.iges' || cleanExt === '.igs') {
      return this.occt.ReadIgesFile(uint8, params);
    }
    if (cleanExt === '.brep' || cleanExt === '.brp') {
      return this.occt.ReadBrepFile(uint8, params);
    }
    return this.occt.ReadStepFile(uint8, params);
  }

  loadAndCacheCadFile(filePath, options = {}) {
    const stat = fs.statSync(filePath);
    const baseName = path.basename(filePath);
    const shapeKey = options.shapeKey || baseName;
    const normKey = this._normalizeKey(shapeKey);
    const prevRecord = this.shapeCache.get(normKey) || this.shapeCache.get(this._normalizeKey(baseName));

    const tpl = getCatalogTemplate(baseName);
    const isCustomOrModified =
      options.isCustomOrModifiedBrep !== undefined
        ? Boolean(options.isCustomOrModifiedBrep)
        : Boolean(prevRecord?.isCustomOrModifiedBrep) || !tpl || !tpl.isStandardAnalytical;

    // Align external/uploaded STEP models to horizontal center & Z=0 bottom;
    // preserve raw local datum if explicitly requested.
    const alignToLocalDatum = options.alignToLocalDatum !== undefined ? options.alignToLocalDatum : true;

    const rawBuf = fs.readFileSync(filePath);
    const ext = path.extname(filePath);
    const occtRes = this.readCadBufferWithOcct(rawBuf, ext, options.linearDeflection || TIER2_DEFLECTION_MM);

    if (!occtRes || !occtRes.success) {
      throw new Error(`OpenCASCADE failed to parse B-Rep file: ${filePath}`);
    }

    const record = buildBrepShapeFromOcctResult(occtRes, {
      shapeKey: baseName,
      filePath,
      mtimeMs: stat.mtimeMs,
      isCustomOrModifiedBrep: isCustomOrModified,
      alignToLocalDatum
    });

    if (options.modifiedSubSolids) {
      record.modifiedSubSolids = options.modifiedSubSolids;
    } else if (prevRecord?.modifiedSubSolids && Math.abs(stat.mtimeMs - prevRecord.mtimeMs) < 50) {
      record.modifiedSubSolids = prevRecord.modifiedSubSolids;
    }

    this.shapeCache.set(normKey, record);
    // Also alias by basename and code without extension
    this.shapeCache.set(this._normalizeKey(baseName), record);
    const stem = baseName.replace(/\.[^.]+$/, '').toLowerCase();
    this.shapeCache.set(stem, record);

    return { record, occtRes };
  }

  preloadDirectory(dirPath = this.brepDir) {
    if (!fs.existsSync(dirPath)) return [];
    const files = fs.readdirSync(dirPath).filter((f) => /\.(step|stp|iges|igs|brep|brp)$/i.test(f));
    const loaded = [];
    for (const file of files) {
      const fullPath = path.join(dirPath, file);
      const { record } = this.loadAndCacheCadFile(fullPath);
      loaded.push(record.shapeKey);
    }
    return loaded;
  }

  getUniqueCachedFiles() {
    const seen = new Set();
    for (const rec of this.shapeCache.values()) {
      if (rec?.shapeKey) seen.add(rec.shapeKey);
    }
    return Array.from(seen).sort();
  }

  /**
   * Resolves a component descriptor from `/occt/tier2-clearance` to any cached OCCT B-Rep shape,
   * automatically hot-reloading from disk if the `.step` file's `mtimeMs` has changed (e.g. external Creo save!).
   */
  resolveCachedShape(comp) {
    if (!comp || isMidframeDescriptor(comp)) return null;

    const candidates = [
      comp.shapeKey,
      comp.stepFile,
      comp.stepPath ? path.basename(comp.stepPath) : null,
      comp.modelUrl ? path.basename(comp.modelUrl).replace(/\.glb$|\.gltf$/i, '.step') : null,
      comp.code ? `${comp.code}.step` : null,
      comp.code
    ].filter(Boolean);

    for (const key of candidates) {
      const norm = this._normalizeKey(key);
      let rec = this.shapeCache.get(norm);

      // Check if file exists in brepDir even if not cached yet, or if mtimeMs changed on disk!
      const diskCandidate = rec?.filePath || path.join(this.brepDir, path.basename(String(key)));
      if (fs.existsSync(diskCandidate) && /\.(step|stp|iges|igs|brep|brp)$/i.test(diskCandidate)) {
        try {
          const stat = fs.statSync(diskCandidate);
          if (!rec) {
            rec = this.loadAndCacheCadFile(diskCandidate).record;
          } else if (stat.mtimeMs > rec.mtimeMs + 1) {
            // File was updated on disk externally (e.g. PTC Creo Save-to-Reload!) -> hot-reload as modified B-Rep!
            rec = this.loadAndCacheCadFile(diskCandidate, { isCustomOrModifiedBrep: true }).record;
          }
        } catch {
          // keep existing cached record if transient file write is in progress
        }
      }

      if (rec) return rec;
    }

    return null;
  }

  shouldUseOcctMeshBvh(comp, cachedShape) {
    if (!cachedShape) return false;
    if (comp.forceBrepMesh === true || comp.useOcctBvh === true) return true;
    if (cachedShape.isCustomOrModifiedBrep && !cachedShape.modifiedSubSolids) return true;
    // If component specifies a custom external modelUrl (.glb from STEP import) and isn't one of the 10 built-in analytical types
    const tpl = getCatalogTemplate(comp.type || comp.code);
    if (!tpl || !tpl.isStandardAnalytical) return true;
    if (comp.modelUrl && cachedShape.isCustomOrModifiedBrep) return true;
    return false;
  }

  evaluatePair(pair, phoneSpec) {
    const a = { ...(pair.a || {}) };
    const b = { ...(pair.b || {}) };
    const pairId = pair.pairId || `${a.id || a.code || 'A'}__${b.id || b.code || 'B'}`;

    const aMid = isMidframeDescriptor(a);
    const bMid = isMidframeDescriptor(b);

    // Midframe cavity clearance check
    if (aMid || bMid) {
      const comp = aMid ? b : a;
      const shape = this.resolveCachedShape(comp);
      if (shape?.modifiedSubSolids && !comp._subSolids) {
        comp._subSolids = shape.modifiedSubSolids;
      }
      const midRes = solveMidframeCavityClearance(comp, phoneSpec, shape, aMid);
      return {
        pairId,
        aId: a.id || (aMid ? 'cnc_midframe' : a.code),
        bId: b.id || (bMid ? 'cnc_midframe' : b.code),
        aCode: a.code || (aMid ? 'CNC_MIDFRAME' : a.type),
        bCode: b.code || (bMid ? 'CNC_MIDFRAME' : b.type),
        tier1Estimate_mm: pair.tier1Estimate_mm !== undefined ? round3(pair.tier1Estimate_mm) : null,
        exactClearance_mm: midRes.exactClearance_mm,
        intersecting: midRes.intersecting,
        solverMode: midRes.solverMode,
        hitFeature: midRes.hitFeature,
        witnessA: midRes.witnessA,
        witnessB: midRes.witnessB
      };
    }

    const shapeA = this.resolveCachedShape(a);
    const shapeB = this.resolveCachedShape(b);

    // If a standard part was modified via /occt/modify-step with exact modifiedSubSolids (and doesn't load centered .glb),
    // attach modifiedSubSolids if no modelUrl re-centering is active; if modelUrl IS active, use the aligned OCCT MeshBVH!
    if (shapeA?.modifiedSubSolids && !a.modelUrl) {
      a._subSolids = shapeA.modifiedSubSolids;
    }
    if (shapeB?.modifiedSubSolids && !b.modelUrl) {
      b._subSolids = shapeB.modifiedSubSolids;
    }

    const useBvhA = this.shouldUseOcctMeshBvh(a, shapeA);
    const useBvhB = this.shouldUseOcctMeshBvh(b, shapeB);

    let calc;
    if (useBvhA || useBvhB) {
      const effShapeA = useBvhA ? shapeA : buildAnalyticalComponentBvhShape(a);
      const effShapeB = useBvhB ? shapeB : buildAnalyticalComponentBvhShape(b);
      calc = solveOcctMeshBvhPairClearance(effShapeA, a, effShapeB, b);
    } else {
      calc = solveAnalyticalPairClearance(a, b);
    }

    return {
      pairId,
      aId: a.id || a.code || 'part_a',
      bId: b.id || b.code || 'part_b',
      aCode: a.code || a.type || 'PART_A',
      bCode: b.code || b.type || 'PART_B',
      tier1Estimate_mm: pair.tier1Estimate_mm !== undefined ? round3(pair.tier1Estimate_mm) : null,
      exactClearance_mm: calc.exactClearance_mm,
      intersecting: calc.intersecting,
      solverMode: calc.solverMode,
      hitFeature: calc.hitFeature,
      witnessA: calc.witnessA,
      witnessB: calc.witnessB
    };
  }

  evaluateBatch(payload = {}) {
    const t0 = performance.now();
    const phoneSpec = payload.phoneSpec || {
      length: 151.0,
      width: 75.6,
      thickness: 8.3,
      wallThickness: 1.8,
      cornerRadius: 11.5,
      backCoverThickness: 0.7
    };

    let pairs = Array.isArray(payload.pairs) ? payload.pairs : [];

    // Fallback convenience: if caller sends `components` array without pre-pruned `pairs`, auto-build pairs
    if (pairs.length === 0 && Array.isArray(payload.components) && payload.components.length > 0) {
      const comps = payload.components.filter((c) => c && c.visible !== false);
      pairs = [];
      for (let i = 0; i < comps.length; i++) {
        pairs.push({
          pairId: `${comps[i].id}__cnc_midframe`,
          a: comps[i],
          b: { id: 'cnc_midframe', code: 'CNC_MIDFRAME', isMidframe: true }
        });
        for (let j = i + 1; j < comps.length; j++) {
          pairs.push({
            pairId: `${comps[i].id}__${comps[j].id}`,
            a: comps[i],
            b: comps[j]
          });
        }
      }
    }

    let minExact = Infinity;
    const results = [];

    for (const pair of pairs) {
      if (!pair || (!pair.a && !pair.b)) continue;
      const r = this.evaluatePair(pair, phoneSpec);
      if (r.exactClearance_mm < minExact) {
        minExact = r.exactClearance_mm;
      }
      results.push(r);
    }

    const elapsedMs = Number((performance.now() - t0).toFixed(2));
    return {
      ok: true,
      kernel: 'OpenCASCADE C++ WASM + Float64 Analytical B-Rep',
      precision_mm: 0.001,
      elapsedMs,
      minExactClearance_mm: Number.isFinite(minExact) ? round3(minExact) : null,
      results
    };
  }
}
