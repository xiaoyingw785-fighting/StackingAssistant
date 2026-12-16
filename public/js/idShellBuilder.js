// idShellBuilder.js - 参数化四曲星环 ID 外壳、关键样条 (Key Splines) 与 Deco 光学孔位锚点三维构建器
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { evaluateIdSurfaceAt } from './spatialEngine.js';

function clampToRoundedRect(vx, vz, halfL, halfW, radius) {
  const innerL = Math.max(0.5, halfL - radius);
  const innerW = Math.max(0.5, halfW - radius);
  const ax = Math.abs(vx);
  const az = Math.abs(vz);
  if (ax > innerL && az > innerW) {
    const dx = ax - innerL;
    const dz = az - innerW;
    const dist = Math.hypot(dx, dz);
    if (dist > radius && dist > 1e-6) {
      const s = radius / dist;
      return [
        Math.sign(vx) * (innerL + dx * s),
        Math.sign(vz) * (innerW + dz * s)
      ];
    }
  }
  return [vx, vz];
}

function buildParametricIdSurfaceMesh(phoneSpec, idConstraint, clippingPlanes) {
  const L = Number(phoneSpec.length) || 163.6;
  const W = Number(phoneSpec.width) || 79.0;
  const R = Number(phoneSpec.cornerRadius) || 12.5;
  const halfL = L / 2;
  const halfW = W / 2;

  const geo = new THREE.PlaneGeometry(L, W, 96, 54);
  geo.rotateX(-Math.PI / 2);

  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const [cx, cz] = clampToRoundedRect(pos.getX(i), pos.getZ(i), halfL, halfW, R);
    const cadX = cx + halfL;
    const cadY = cz + halfW;
    const surf = evaluateIdSurfaceAt(cadX, cadY, phoneSpec, idConstraint);
    pos.setXYZ(i, cx, surf.backSurfaceZ, cz);
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  geo.boundsTree = new MeshBVH(geo);

  const mat = new THREE.MeshPhysicalMaterial({
    color: 0x38bdf8,
    metalness: 0.22,
    roughness: 0.16,
    clearcoat: 0.85,
    transparent: true,
    opacity: 0.26,
    side: THREE.DoubleSide,
    depthWrite: false,
    clippingPlanes
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'ID_SURFACE_MESH';
  mesh.userData.isIdSurface = true;
  mesh.renderOrder = 4;
  return mesh;
}

function buildExternalIdSurfaceMesh(externalGeometry, clippingPlanes) {
  const geo = externalGeometry.clone();
  if (!geo.attributes.normal) geo.computeVertexNormals();
  geo.boundsTree = new MeshBVH(geo);

  const mat = new THREE.MeshPhysicalMaterial({
    color: 0x22d3ee,
    metalness: 0.25,
    roughness: 0.2,
    transparent: true,
    opacity: 0.28,
    side: THREE.DoubleSide,
    depthWrite: false,
    clippingPlanes
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'ID_SURFACE_MESH';
  mesh.userData.isIdSurface = true;
  mesh.renderOrder = 4;
  return mesh;
}

function buildKeySplinesGroup(phoneSpec, idConstraint, clippingPlanes) {
  const group = new THREE.Group();
  group.name = 'KEY_SPLINES_GROUP';

  const L = Number(phoneSpec.length) || 163.6;
  const W = Number(phoneSpec.width) || 79.0;
  const splines = idConstraint?.keySplines || [];

  for (const sp of splines) {
    if (sp.kind === 'deco_outer' || sp.kind === 'deco_inner') {
      const segs = 72;
      const pts = [];
      const cx = Number(sp.cx ?? L * 0.25) - L / 2;
      const cz = Number(sp.cy ?? W * 0.5) - W / 2;
      const r = Number(sp.radius ?? 20);
      const y = Number(sp.z ?? 10.55) + 0.05;
      for (let i = 0; i < segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        pts.push(new THREE.Vector3(cx + Math.cos(a) * r, y, cz + Math.sin(a) * r));
      }
      const color = sp.kind === 'deco_outer' ? 0x38bdf8 : 0xfbbf24;
      const loop = new THREE.LineLoop(
        new THREE.BufferGeometry().setFromPoints(pts),
        new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.92, clippingPlanes })
      );
      loop.renderOrder = 16;
      loop.raycast = () => {};
      group.add(loop);
    } else if (sp.kind === 'antenna_break') {
      const x = Number(sp.x ?? 16) - L / 2;
      const z1 = Number(sp.y1 ?? 0.5) - W / 2;
      const z2 = Number(sp.y2 ?? W - 0.5) - W / 2;
      const y = Number(sp.z ?? 4.05);
      const line = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(x, y, z1),
          new THREE.Vector3(x, y, z2)
        ]),
        new THREE.LineBasicMaterial({ color: 0xf43f5e, transparent: true, opacity: 0.88, clippingPlanes })
      );
      line.renderOrder = 16;
      line.raycast = () => {};
      group.add(line);
    }
  }

  return group;
}

function buildOpticalAnchorsGroup(phoneSpec, idConstraint, clippingPlanes) {
  const group = new THREE.Group();
  group.name = 'OPTICAL_ANCHORS_GROUP';

  const L = Number(phoneSpec.length) || 163.6;
  const W = Number(phoneSpec.width) || 79.0;
  const anchors = idConstraint?.opticalAnchors || [];

  for (const anc of anchors) {
    const surf = evaluateIdSurfaceAt(anc.x, anc.y, phoneSpec, idConstraint);
    const sx = Number(anc.x) - L / 2;
    const sz = Number(anc.y) - W / 2;
    const sy = surf.backSurfaceZ + 0.08;
    const r = Math.max(1.8, Number(anc.radius) || 5.0);
    const col = anc.boundCode ? 0x10b981 : 0xfbbf24;

    const ringGeo = new THREE.RingGeometry(Math.max(0.5, r - 0.35), r, 36);
    ringGeo.rotateX(-Math.PI / 2);
    ringGeo.translate(sx, sy, sz);
    const ringMesh = new THREE.Mesh(
      ringGeo,
      new THREE.MeshBasicMaterial({
        color: col,
        transparent: true,
        opacity: 0.82,
        side: THREE.DoubleSide,
        depthWrite: false,
        clippingPlanes
      })
    );
    ringMesh.renderOrder = 17;
    ringMesh.raycast = () => {};

    const crossPts = [
      new THREE.Vector3(sx - 1.6, sy + 0.02, sz),
      new THREE.Vector3(sx + 1.6, sy + 0.02, sz),
      new THREE.Vector3(sx, sy + 0.02, sz - 1.6),
      new THREE.Vector3(sx, sy + 0.02, sz + 1.6)
    ];
    const cross = new THREE.LineSegments(
      new THREE.BufferGeometry().setFromPoints(crossPts),
      new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: 0.9, clippingPlanes })
    );
    cross.renderOrder = 18;
    cross.raycast = () => {};

    group.add(ringMesh, cross);
  }

  return group;
}

export function buildCurvedIdShellGroup(phoneSpec, idConstraint, clippingPlanes = [], externalGeometry = null) {
  const group = new THREE.Group();
  group.name = 'ID_CURVED_SHELL_GROUP';
  if (!idConstraint) return group;

  const surfaceMesh = externalGeometry
    ? buildExternalIdSurfaceMesh(externalGeometry, clippingPlanes)
    : buildParametricIdSurfaceMesh(phoneSpec, idConstraint, clippingPlanes);
  group.add(surfaceMesh);

  group.add(buildKeySplinesGroup(phoneSpec, idConstraint, clippingPlanes));
  group.add(buildOpticalAnchorsGroup(phoneSpec, idConstraint, clippingPlanes));

  return group;
}
