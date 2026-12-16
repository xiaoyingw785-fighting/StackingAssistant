// occt-sidecar/id_surface_parser.js
// ISO-10303-21 STEP Curve, Circle & B-Spline Extractor + Mate 60 ID Shell STEP Generator
// Extracts optical hole anchors (R = 2.0..10.0 mm), Deco key splines (R = 11.0..35.0 mm),
// and B_SPLINE_CURVE_WITH_KNOTS entities from .step/.stp text.

import fsp from 'node:fs/promises';
import path from 'node:path';

function round3(n) {
  const v = Math.round(Number(n) * 1000) / 1000;
  return Object.is(v, -0) ? 0 : v;
}

function fmtStepReal(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || Math.abs(v) < 1e-9) return '0.';
  const fixed = Number(v.toFixed(6));
  const str = String(fixed);
  return str.includes('.') || str.includes('e') || str.includes('E') ? str : `${str}.`;
}

/**
 * Splits top-level comma-separated arguments inside a STEP entity parameter list,
 * respecting nested parentheses `(...)` and single-quoted strings `'...'`.
 */
function splitStepArgs(argString) {
  const args = [];
  let depth = 0;
  let inString = false;
  let start = 0;

  for (let i = 0; i < argString.length; i++) {
    const ch = argString[i];
    if (ch === "'") {
      // Handle escaped '' inside STEP strings
      if (inString && argString[i + 1] === "'") {
        i++;
        continue;
      }
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      args.push(argString.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = argString.slice(start).trim();
  if (tail.length > 0) args.push(tail);
  return args;
}

function unquoteStepString(raw) {
  if (!raw) return '';
  const s = raw.trim();
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseTupleRefsOrNumbers(raw) {
  const s = (raw || '').trim();
  if (!s.startsWith('(') || !s.endsWith(')')) return [];
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  return splitStepArgs(inner);
}

function classifyOpticalRole(radius, name, index) {
  const lower = (name || '').toLowerCase();
  if (lower.includes('rear') || lower.includes('main')) return 'rear_camera';
  if (lower.includes('tele') || lower.includes('periscope')) return 'tele_camera';
  if (lower.includes('ultra') || lower.includes('wide')) return 'ultra_camera';
  if (lower.includes('flash') || lower.includes('sensor') || lower.includes('tof')) return 'flash_sensor';

  if (radius >= 6.1) return 'rear_camera';
  if (radius >= 5.5) return 'tele_camera';
  if (radius >= 4.5) return 'ultra_camera';
  if (radius >= 2.0) return 'flash_sensor';

  const fallbackRoles = ['rear_camera', 'tele_camera', 'ultra_camera', 'flash_sensor'];
  return fallbackRoles[index % fallbackRoles.length];
}

function classifyDecoRole(radius, name) {
  const lower = (name || '').toLowerCase();
  if (lower.includes('inner')) return 'deco_inner';
  if (lower.includes('outer')) return 'deco_outer';
  return radius < 18.0 ? 'deco_inner' : 'deco_outer';
}

/**
 * Parses ISO-10303-21 STEP text and extracts:
 *   - CARTESIAN_POINT(...)
 *   - AXIS2_PLACEMENT_3D(...)
 *   - CIRCLE(...) -> classified into `opticalAnchors` (2.0..10.0 mm) and `keySplines` (11.0..35.0 mm)
 *   - B_SPLINE_CURVE_WITH_KNOTS(...) -> added to `bSplines` and `keySplines`
 */
export function extractStepCurvesAndAnchors(stepText) {
  if (typeof stepText !== 'string' || !stepText.trim()) {
    return {
      opticalAnchors: [],
      keySplines: [],
      circles: [],
      bSplines: [],
      stats: { cartesianPoints: 0, axis2Placements: 0, circles: 0, bSplines: 0 }
    };
  }

  // Strip C-style /* ... */ STEP comments and isolate DATA; section if present
  const cleaned = stepText.replace(/\/\*[\s\S]*?\*\//g, '');
  const dataMatch = /DATA\s*;([\s\S]*?)ENDSEC\s*;/i.exec(cleaned);
  const body = dataMatch ? dataMatch[1] : cleaned;

  const cartesianPoints = new Map();
  const axis2Placements = new Map();
  const rawCircles = [];
  const rawBSplines = [];

  // Match STEP entity statements: #123 = ENTITY_TYPE ( ... );
  const stmtRegex = /(#\d+)\s*=\s*([A-Z0-9_]+)\s*\(([\s\S]*?)\)\s*;/gi;
  let match;
  while ((match = stmtRegex.exec(body)) !== null) {
    const id = match[1];
    const type = match[2].toUpperCase();
    const argsRaw = match[3];

    if (type === 'CARTESIAN_POINT') {
      const args = splitStepArgs(argsRaw);
      const coords = parseTupleRefsOrNumbers(args[1]).map(Number);
      if (coords.length >= 2 && coords.every(Number.isFinite)) {
        cartesianPoints.set(id, {
          id,
          name: unquoteStepString(args[0]),
          x: coords[0],
          y: coords[1],
          z: coords[2] ?? 0
        });
      }
    } else if (type === 'AXIS2_PLACEMENT_3D') {
      const args = splitStepArgs(argsRaw);
      axis2Placements.set(id, {
        id,
        name: unquoteStepString(args[0]),
        locationRef: args[1] || '',
        axisRef: args[2] || '',
        refDirRef: args[3] || ''
      });
    } else if (type === 'CIRCLE') {
      const args = splitStepArgs(argsRaw);
      const radius = Number(args[2]);
      if (Number.isFinite(radius) && radius > 0) {
        rawCircles.push({
          id,
          name: unquoteStepString(args[0]),
          positionRef: args[1] || '',
          radius
        });
      }
    } else if (type === 'B_SPLINE_CURVE_WITH_KNOTS') {
      const args = splitStepArgs(argsRaw);
      const degree = Number(args[1]);
      const cpRefs = parseTupleRefsOrNumbers(args[2]);
      const closedFlag = (args[4] || '').toUpperCase().includes('.T.');
      rawBSplines.push({
        id,
        name: unquoteStepString(args[0]),
        degree: Number.isFinite(degree) ? degree : 3,
        cpRefs,
        closed: closedFlag
      });
    }
  }

  const circles = [];
  const opticalAnchors = [];
  const keySplines = [];
  const seenCircleKeys = new Set();

  for (const c of rawCircles) {
    const placement = axis2Placements.get(c.positionRef);
    const pt = placement ? cartesianPoints.get(placement.locationRef) : null;
    const cx = round3(pt ? pt.x : 0);
    const cy = round3(pt ? pt.y : 0);
    const z = round3(pt ? pt.z : 0);
    const radius = round3(c.radius);

    const circleObj = {
      id: c.id,
      name: c.name,
      cx,
      cy,
      z,
      radius
    };
    circles.push(circleObj);

    // Deduplicate identical XY+R circles (e.g. top/bottom edges of the same cylindrical hole)
    const dedupKey = `${cx.toFixed(2)}_${cy.toFixed(2)}_${radius.toFixed(2)}`;
    if (seenCircleKeys.has(dedupKey)) continue;

    if (radius >= 2.0 && radius <= 10.0) {
      seenCircleKeys.add(dedupKey);
      opticalAnchors.push({
        id: c.id,
        name: c.name || `OPTICAL_HOLE_${opticalAnchors.length + 1}`,
        cx,
        cy,
        z,
        radius,
        suggestedRole: classifyOpticalRole(radius, c.name, opticalAnchors.length)
      });
    } else if (radius >= 11.0 && radius <= 35.0) {
      seenCircleKeys.add(dedupKey);
      keySplines.push({
        id: c.id,
        name: c.name || `DECO_RING_${keySplines.length + 1}`,
        type: 'circle',
        cx,
        cy,
        z,
        radius,
        closed: true,
        suggestedRole: classifyDecoRole(radius, c.name)
      });
    }
  }

  // Sort optical anchors largest radius first for deterministic role/UI ordering
  opticalAnchors.sort((a, b) => b.radius - a.radius);

  const bSplines = [];
  for (const bs of rawBSplines) {
    const controlPoints = bs.cpRefs
      .map((ref) => cartesianPoints.get(ref))
      .filter(Boolean)
      .map((p) => ({ x: round3(p.x), y: round3(p.y), z: round3(p.z) }));

    if (controlPoints.length < 2) continue;

    let sx = 0, sy = 0, sz = 0;
    for (const p of controlPoints) {
      sx += p.x;
      sy += p.y;
      sz += p.z;
    }
    const n = controlPoints.length;
    const splineObj = {
      id: bs.id,
      name: bs.name || `BSPLINE_${bSplines.length + 1}`,
      type: 'b_spline',
      degree: bs.degree,
      closed: bs.closed,
      cx: round3(sx / n),
      cy: round3(sy / n),
      z: round3(sz / n),
      controlPoints,
      suggestedRole: bs.name.toLowerCase().includes('deco') ? 'deco_spline' : 'contour_spline'
    };
    bSplines.push(splineObj);
    keySplines.push(splineObj);
  }

  return {
    opticalAnchors,
    keySplines,
    circles,
    bSplines,
    stats: {
      cartesianPoints: cartesianPoints.size,
      axis2Placements: axis2Placements.size,
      circles: circles.length,
      bSplines: bSplines.length
    }
  };
}

function makeRoundedRectPolygon(hl, hw, r, segmentsPerCorner = 5) {
  const pts = [];
  const corners = [
    { cx: hl - r, cy: hw - r, start: 0 },
    { cx: -hl + r, cy: hw - r, start: Math.PI * 0.5 },
    { cx: -hl + r, cy: -hw + r, start: Math.PI },
    { cx: hl - r, cy: -hw + r, start: Math.PI * 1.5 }
  ];
  for (const c of corners) {
    for (let i = 0; i <= segmentsPerCorner; i++) {
      const a = c.start + (i / segmentsPerCorner) * (Math.PI * 0.5);
      pts.push([c.cx + r * Math.cos(a), c.cy + r * Math.sin(a)]);
    }
  }
  return pts;
}

function makeCirclePolygon(cx, cy, r, segments = 24) {
  const pts = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return pts;
}

/**
 * Generates a valid ISO-10303-21 STEP AP214 file (`MATE60_ID_SHELL.step`) representing
 * the Mate 60 back-cover contour & raised star-ring Deco step (parseable by `occt.ReadStepFile`),
 * plus explicit `CIRCLE` entities for the Deco outer ring (R=25.0), inner ring (R=12.5),
 * 4 optical hole circles (R=6.4, 5.8, 5.2, 3.5), and a `B_SPLINE_CURVE_WITH_KNOTS` contour spline.
 */
export async function generateSampleMate60IdStep(filePath) {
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
  const prod = add("PRODUCT('MATE60_ID_SHELL','MATE60_ID_SHELL','',(${prodCtx}))".replace('${prodCtx}', prodCtx));
  add(`PRODUCT_RELATED_PRODUCT_CATEGORY('part',$,(${prod}))`);
  const pdf = add(`PRODUCT_DEFINITION_FORMATION('','',${prod})`);
  const pdc = add(`PRODUCT_DEFINITION_CONTEXT('part definition',${appCtx},'design')`);
  const pd = add(`PRODUCT_DEFINITION('design','',${pdf},${pdc})`);
  const pds = add(`PRODUCT_DEFINITION_SHAPE('','',${pd})`);

  // 2. Units (Millimeter)
  const lenUnit = add('( LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.) )');
  const angUnit = add('( NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.) )');
  const solUnit = add('( NAMED_UNIT(*) SI_UNIT($,.STERADIAN.) SOLID_ANGLE_UNIT() )');
  const uncert = add(
    `UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-06),${lenUnit},'distance_accuracy_value','confusion accuracy')`
  );
  const geomCtx = add(
    `( GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((${uncert})) GLOBAL_UNIT_ASSIGNED_CONTEXT((${lenUnit},${angUnit},${solUnit})) REPRESENTATION_CONTEXT('Context #1','3D Context with UNIT and UNCERTAINTY') )`
  );

  const originPt = addPoint(0, 0, 0);
  const dirPosZ = addDir(0, 0, 1);
  const dirNegZ = addDir(0, 0, -1);
  const dirPosX = addDir(1, 0, 0);
  const rootAxis = add(`AXIS2_PLACEMENT_3D('',${originPt},${dirPosZ},${dirPosX})`);
  const vecPosZ = add(`VECTOR('',${dirPosZ},1.)`);

  const solidRefs = [];
  const styledItemRefs = [];

  const appendPrismSolid = (label, poly2d, z0, z1, rgb) => {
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
    const bottomOriented = [];
    for (let i = n - 1; i >= 0; i--) {
      bottomOriented.push(add(`ORIENTED_EDGE('',*,*,${edgeBottom[i]},.F.)`));
    }
    const bottomLoop = add(`EDGE_LOOP('',(${bottomOriented.join(',')}))`);
    const bottomBound = add(`FACE_OUTER_BOUND('',${bottomLoop},.T.)`);
    const bottomAxis = add(`AXIS2_PLACEMENT_3D('',${bPts[0]},${dirNegZ},${dirPosX})`);
    const bottomPlane = add(`PLANE('',${bottomAxis})`);
    faceRefs.push(add(`ADVANCED_FACE('',(${bottomBound}),${bottomPlane},.T.)`));

    const topOriented = [];
    for (let i = 0; i < n; i++) {
      topOriented.push(add(`ORIENTED_EDGE('',*,*,${edgeTop[i]},.T.)`));
    }
    const topLoop = add(`EDGE_LOOP('',(${topOriented.join(',')}))`);
    const topBound = add(`FACE_OUTER_BOUND('',${topLoop},.T.)`);
    const topAxis = add(`AXIS2_PLACEMENT_3D('',${tPts[0]},${dirPosZ},${dirPosX})`);
    const topPlane = add(`PLANE('',${topAxis})`);
    faceRefs.push(add(`ADVANCED_FACE('',(${topBound}),${topPlane},.T.)`));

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
    const solid = add(`MANIFOLD_SOLID_BREP('${label}',${shell})`);
    solidRefs.push(solid);

    const col = add(`COLOUR_RGB('',${fmtStepReal(rgb[0])},${fmtStepReal(rgb[1])},${fmtStepReal(rgb[2])})`);
    const fillCol = add(`FILL_AREA_STYLE_COLOUR('',${col})`);
    const fillStyle = add(`FILL_AREA_STYLE('',(${fillCol}))`);
    const surfFill = add(`SURFACE_STYLE_FILL_AREA(${fillStyle})`);
    const sideStyle = add(`SURFACE_SIDE_STYLE('',(${surfFill}))`);
    const styleUsage = add(`SURFACE_STYLE_USAGE(.BOTH.,${sideStyle})`);
    const styleAssign = add(`PRESENTATION_STYLE_ASSIGNMENT((${styleUsage}))`);
    styledItemRefs.push(add(`STYLED_ITEM('${label}_COLOR',(${styleAssign}),${solid})`));
  };

  // Back cover plate: 163.65 x 79.0 mm, corner radius 9.5 mm, z = 0.0 -> 0.8 mm
  const backCoverPoly = makeRoundedRectPolygon(81.825, 39.5, 9.5, 4);
  appendPrismSolid('MATE60_BACK_COVER_SHELL', backCoverPoly, 0.0, 0.8, [0.16, 0.22, 0.28]);

  // Raised Star-Ring Deco step centered at (-42.0, 0.0), outer R=25.0 mm, z = 0.8 -> 2.3 mm
  const decoCx = -42.0;
  const decoCy = 0.0;
  const decoTopZ = 2.3;
  const decoOuterPoly = makeCirclePolygon(decoCx, decoCy, 25.0, 32);
  appendPrismSolid('MATE60_STAR_RING_DECO_STEP', decoOuterPoly, 0.8, decoTopZ, [0.58, 0.64, 0.72]);

  // Inner raised center island: R=12.5 mm, z = 2.3 -> 2.55 mm
  const decoInnerPoly = makeCirclePolygon(decoCx, decoCy, 12.5, 24);
  appendPrismSolid('MATE60_STAR_RING_INNER_ISLAND', decoInnerPoly, decoTopZ, 2.55, [0.12, 0.16, 0.22]);

  // Explicit ISO-10303-21 CIRCLE entities for Deco rings & 4 optical holes
  const curveRefs = [];
  const addNamedCircle = (name, cx, cy, z, radius) => {
    const pt = addPoint(cx, cy, z);
    const axis = add(`AXIS2_PLACEMENT_3D('',${pt},${dirPosZ},${dirPosX})`);
    const circle = add(`CIRCLE('${name}',${axis},${fmtStepReal(radius)})`);
    curveRefs.push(circle);
    return circle;
  };

  addNamedCircle('DECO_OUTER_RING', decoCx, decoCy, decoTopZ, 25.0);
  addNamedCircle('DECO_INNER_RING', decoCx, decoCy, decoTopZ, 12.5);
  addNamedCircle('REAR_CAMERA_APERTURE', decoCx - 13.2, decoCy + 13.2, decoTopZ, 6.4);
  addNamedCircle('TELE_CAMERA_APERTURE', decoCx + 13.2, decoCy + 13.2, decoTopZ, 5.8);
  addNamedCircle('ULTRA_CAMERA_APERTURE', decoCx - 13.2, decoCy - 13.2, decoTopZ, 5.2);
  addNamedCircle('FLASH_SENSOR_APERTURE', decoCx + 13.2, decoCy - 13.2, decoTopZ, 3.5);

  // Explicit B_SPLINE_CURVE_WITH_KNOTS for Mate 60 back-cover perimeter spline
  const splinePts = [
    addPoint(-81.825, -30.0, 0.8),
    addPoint(-81.825, 30.0, 0.8),
    addPoint(-72.0, 39.5, 0.8),
    addPoint(72.0, 39.5, 0.8),
    addPoint(81.825, 30.0, 0.8),
    addPoint(81.825, -30.0, 0.8),
    addPoint(72.0, -39.5, 0.8),
    addPoint(-72.0, -39.5, 0.8),
    addPoint(-81.825, -30.0, 0.8)
  ];
  const bSpline = add(
    `B_SPLINE_CURVE_WITH_KNOTS('MATE60_BACK_CONTOUR_SPLINE',3,(${splinePts.join(',')}),.UNSPECIFIED.,.T.,.F.,(4,1,1,1,1,1,4),(0.,0.16,0.33,0.5,0.66,0.83,1.),.UNSPECIFIED.)`
  );
  curveRefs.push(bSpline);

  const curveSet = add(`GEOMETRIC_CURVE_SET('MATE60_ID_KEY_SPLINES',(${curveRefs.join(',')}))`);

  const absr = add(
    `ADVANCED_BREP_SHAPE_REPRESENTATION('MATE60_ID_SHELL',(${rootAxis},${solidRefs.join(',')},${curveSet}),${geomCtx})`
  );
  add(`SHAPE_DEFINITION_REPRESENTATION(${pds},${absr})`);
  add(`MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION('',(${styledItemRefs.join(',')}),${geomCtx})`);

  const stepContent = [
    'ISO-10303-21;',
    'HEADER;',
    "FILE_DESCRIPTION(('StackingAssistant Mate60 ID Back-Cover Shell & Star-Ring Deco'),'2;1');",
    `FILE_NAME('MATE60_ID_SHELL.step','${timestamp}',('StackingAssistant OCCT Kernel'),('Smartphone ID Architecture'),'StackingAssistant ID STEP Generator v3.2','OpenCASCADE / Creo Bridge','');`,
    "FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));",
    'ENDSEC;',
    'DATA;',
    ...dataLines,
    'ENDSEC;',
    'END-ISO-10303-21;',
    ''
  ].join('\n');

  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, stepContent, 'utf8');

  return {
    filePath,
    byteLength: Buffer.byteLength(stepContent, 'utf8'),
    solidCount: solidRefs.length,
    curveCount: curveRefs.length
  };
}
