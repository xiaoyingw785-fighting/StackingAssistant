// occt-sidecar/glb_encoder.js
// Pure Node.js Khronos Binary glTF 2.0 (.glb) Serializer for OpenCASCADE (occt-import-js) Meshes
// Maps STEP/IGES/BREP CAD coordinates (X_len, Y_wid, Z_height) -> glTF/Three.js (X=X_len, Y=Z_height, Z=Y_wid),
// horizontally centered in X & Z around 0, with bottom plane aligned to Y = 0.

import fsp from 'node:fs/promises';
import path from 'node:path';

const GLB_MAGIC = 0x46546c67; // 'glTF'
const GLB_VERSION = 2;
const CHUNK_TYPE_JSON = 0x4e4f534a; // 'JSON'
const CHUNK_TYPE_BIN = 0x004e4942;  // 'BIN\0'

const COMPONENT_TYPE_UNSIGNED_INT = 5125;
const COMPONENT_TYPE_FLOAT = 5126;
const TARGET_ARRAY_BUFFER = 34962;
const TARGET_ELEMENT_ARRAY_BUFFER = 34963;

function normalizeColorArray(rawColor, fallback = [0.58, 0.64, 0.72]) {
  if (!Array.isArray(rawColor) || rawColor.length < 3) {
    return [fallback[0], fallback[1], fallback[2], 1.0];
  }
  let r = Number(rawColor[0]);
  let g = Number(rawColor[1]);
  let b = Number(rawColor[2]);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
    return [fallback[0], fallback[1], fallback[2], 1.0];
  }
  if (r > 1.001 || g > 1.001 || b > 1.001) {
    r /= 255;
    g /= 255;
    b /= 255;
  }
  return [
    Math.max(0, Math.min(1, Number(r.toFixed(6)))),
    Math.max(0, Math.min(1, Number(g.toFixed(6)))),
    Math.max(0, Math.min(1, Number(b.toFixed(6)))),
    1.0
  ];
}

function colorKey(rgba) {
  return `${rgba[0].toFixed(5)}_${rgba[1].toFixed(5)}_${rgba[2].toFixed(5)}`;
}

function computeFallbackNormals(posFloat32, idxUint32) {
  const normals = new Float32Array(posFloat32.length);
  for (let t = 0; t < idxUint32.length; t += 3) {
    const i0 = idxUint32[t] * 3;
    const i1 = idxUint32[t + 1] * 3;
    const i2 = idxUint32[t + 2] * 3;

    const ax = posFloat32[i0], ay = posFloat32[i0 + 1], az = posFloat32[i0 + 2];
    const bx = posFloat32[i1], by = posFloat32[i1 + 1], bz = posFloat32[i1 + 2];
    const cx = posFloat32[i2], cy = posFloat32[i2 + 1], cz = posFloat32[i2 + 2];

    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;

    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;

    normals[i0] += nx; normals[i0 + 1] += ny; normals[i0 + 2] += nz;
    normals[i1] += nx; normals[i1 + 1] += ny; normals[i1 + 2] += nz;
    normals[i2] += nx; normals[i2 + 1] += ny; normals[i2 + 2] += nz;
  }

  for (let i = 0; i < normals.length; i += 3) {
    const len = Math.hypot(normals[i], normals[i + 1], normals[i + 2]);
    if (len > 1e-12) {
      normals[i] /= len;
      normals[i + 1] /= len;
      normals[i + 2] /= len;
    } else {
      normals[i] = 0;
      normals[i + 1] = 1;
      normals[i + 2] = 0;
    }
  }
  return normals;
}

/**
 * Encodes an `occt-import-js` import result object into a binary glTF 2.0 (.glb) Buffer
 * and returns `{ glbBuffer, size_mm: { l, w, h }, cadBounds, triangles, meshCount }`.
 */
export function encodeOcctToGlbBuffer(occtResult, options = {}) {
  if (!occtResult || !occtResult.success || !Array.isArray(occtResult.meshes) || occtResult.meshes.length === 0) {
    throw new Error('Invalid or empty OCCT triangulation result');
  }

  // Pass 1: Compute exact Float64 global CAD bounding box across all meshes
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  let totalVertices = 0;

  for (const mesh of occtResult.meshes) {
    const posArr = mesh?.attributes?.position?.array;
    const idxArr = mesh?.index?.array;
    if (!posArr || posArr.length < 9 || !idxArr || idxArr.length < 3) continue;
    for (let i = 0; i < posArr.length; i += 3) {
      const px = Number(posArr[i]);
      const py = Number(posArr[i + 1]);
      const pz = Number(posArr[i + 2]);
      if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) continue;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
      if (pz < minZ) minZ = pz;
      if (pz > maxZ) maxZ = pz;
      totalVertices++;
    }
  }

  if (totalVertices === 0 || !Number.isFinite(minX)) {
    throw new Error('OCCT result contains zero valid 3D vertices');
  }

  const centerX = options.preserveHorizontalOrigin ? 0 : (minX + maxX) * 0.5;
  const centerY = options.preserveHorizontalOrigin ? 0 : (minY + maxY) * 0.5;
  const baseZ = options.preserveVerticalOrigin ? 0 : minZ;

  const size_mm = {
    l: Number((maxX - minX).toFixed(3)),
    w: Number((maxY - minY).toFixed(3)),
    h: Number((maxZ - minZ).toFixed(3))
  };

  // Pass 2: Build glTF 2.0 buffers, bufferViews, accessors, materials, meshes, and nodes
  const materials = [];
  const materialMap = new Map();
  const bufferViews = [];
  const accessors = [];
  const gltfMeshes = [];
  const gltfNodes = [];
  const binChunks = [];
  let binByteOffset = 0;
  let totalTriangles = 0;

  const getOrCreateMaterial = (rgba) => {
    const key = colorKey(rgba);
    if (materialMap.has(key)) return materialMap.get(key);
    const matIdx = materials.length;
    materials.push({
      name: `CAD_PBR_Mat_${matIdx}`,
      doubleSided: true,
      pbrMetallicRoughness: {
        baseColorFactor: rgba,
        metallicFactor: options.metallicFactor ?? 0.45,
        roughnessFactor: options.roughnessFactor ?? 0.38
      }
    });
    materialMap.set(key, matIdx);
    return matIdx;
  };

  const appendBinChunk = (typedArray, target) => {
    const rawBuf = Buffer.from(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength);
    const padBytes = (4 - (rawBuf.length % 4)) % 4;
    const byteOffset = binByteOffset;
    const byteLength = rawBuf.length;

    binChunks.push(rawBuf);
    if (padBytes > 0) {
      binChunks.push(Buffer.alloc(padBytes, 0));
    }
    binByteOffset += byteLength + padBytes;

    const bvIdx = bufferViews.length;
    const bv = {
      buffer: 0,
      byteOffset,
      byteLength
    };
    if (target) bv.target = target;
    bufferViews.push(bv);
    return bvIdx;
  };

  for (let mIdx = 0; mIdx < occtResult.meshes.length; mIdx++) {
    const srcMesh = occtResult.meshes[mIdx];
    const srcPos = srcMesh?.attributes?.position?.array;
    const srcIdx = srcMesh?.index?.array;
    if (!srcPos || srcPos.length < 9 || !srcIdx || srcIdx.length < 3) continue;

    const vertCount = Math.floor(srcPos.length / 3);
    const triCount = Math.floor(srcIdx.length / 3);
    totalTriangles += triCount;

    // Transform positions: STEP (x_len, y_wid, z_height) -> glTF (x = x_len - cx, y = z_height - minZ, z = y_wid - cy)
    const posFloat32 = new Float32Array(vertCount * 3);
    let minGx = Infinity, minGy = Infinity, minGz = Infinity;
    let maxGx = -Infinity, maxGy = -Infinity, maxGz = -Infinity;

    for (let v = 0; v < vertCount; v++) {
      const i3 = v * 3;
      const rawX = Number(srcPos[i3]);
      const rawY = Number(srcPos[i3 + 1]);
      const rawZ = Number(srcPos[i3 + 2]);
      const gx = Math.fround((Number.isFinite(rawX) ? rawX : centerX) - centerX);
      const gy = Math.fround((Number.isFinite(rawZ) ? rawZ : baseZ) - baseZ);
      const gz = Math.fround((Number.isFinite(rawY) ? rawY : centerY) - centerY);

      posFloat32[i3] = gx;
      posFloat32[i3 + 1] = gy;
      posFloat32[i3 + 2] = gz;

      if (gx < minGx) minGx = gx;
      if (gx > maxGx) maxGx = gx;
      if (gy < minGy) minGy = gy;
      if (gy > maxGy) maxGy = gy;
      if (gz < minGz) minGz = gz;
      if (gz > maxGz) maxGz = gz;
    }

    // Build flipped-winding index array (det([[1,0,0],[0,0,1],[0,1,0]]) = -1 -> swap i1 and i2 to preserve outward CCW winding)
    const allIndicesFlipped = new Uint32Array(triCount * 3);
    for (let t = 0; t < triCount; t++) {
      const t3 = t * 3;
      allIndicesFlipped[t3] = srcIdx[t3] >>> 0;
      allIndicesFlipped[t3 + 1] = srcIdx[t3 + 2] >>> 0;
      allIndicesFlipped[t3 + 2] = srcIdx[t3 + 1] >>> 0;
    }

    // Transform normals: STEP (nx, ny, nz) -> glTF (nx, nz, ny)
    const srcNorm = srcMesh?.attributes?.normal?.array;
    let normFloat32;
    if (srcNorm && srcNorm.length === vertCount * 3) {
      normFloat32 = new Float32Array(vertCount * 3);
      for (let v = 0; v < vertCount; v++) {
        const i3 = v * 3;
        const nx = Number(srcNorm[i3]);
        const ny = Number(srcNorm[i3 + 2]);
        const nz = Number(srcNorm[i3 + 1]);
        const len = Math.hypot(nx, ny, nz);
        if (len > 1e-12) {
          normFloat32[i3] = Math.fround(nx / len);
          normFloat32[i3 + 1] = Math.fround(ny / len);
          normFloat32[i3 + 2] = Math.fround(nz / len);
        } else {
          normFloat32[i3] = 0;
          normFloat32[i3 + 1] = 1;
          normFloat32[i3 + 2] = 0;
        }
      }
    } else {
      normFloat32 = computeFallbackNormals(posFloat32, allIndicesFlipped);
    }

    const posBv = appendBinChunk(posFloat32, TARGET_ARRAY_BUFFER);
    const posAcc = accessors.length;
    accessors.push({
      bufferView: posBv,
      byteOffset: 0,
      componentType: COMPONENT_TYPE_FLOAT,
      count: vertCount,
      type: 'VEC3',
      min: [minGx, minGy, minGz],
      max: [maxGx, maxGy, maxGz]
    });

    const normBv = appendBinChunk(normFloat32, TARGET_ARRAY_BUFFER);
    const normAcc = accessors.length;
    accessors.push({
      bufferView: normBv,
      byteOffset: 0,
      componentType: COMPONENT_TYPE_FLOAT,
      count: vertCount,
      type: 'VEC3'
    });

    const defaultMeshRgba = normalizeColorArray(srcMesh.color, options.defaultColor || [0.58, 0.64, 0.72]);

    // Check if brep_faces define distinct per-face overriding colors
    let hasFaceColorOverrides = false;
    if (Array.isArray(srcMesh.brep_faces) && srcMesh.brep_faces.length > 1) {
      const baseKey = colorKey(defaultMeshRgba);
      for (const bf of srcMesh.brep_faces) {
        if (Array.isArray(bf.color) && colorKey(normalizeColorArray(bf.color)) !== baseKey) {
          hasFaceColorOverrides = true;
          break;
        }
      }
    }

    const primitives = [];
    if (!hasFaceColorOverrides) {
      const firstFaceColor = srcMesh.brep_faces?.find((f) => Array.isArray(f.color))?.color;
      const rgba = Array.isArray(srcMesh.color)
        ? defaultMeshRgba
        : normalizeColorArray(firstFaceColor, options.defaultColor || [0.58, 0.64, 0.72]);
      const matIdx = getOrCreateMaterial(rgba);
      const idxBv = appendBinChunk(allIndicesFlipped, TARGET_ELEMENT_ARRAY_BUFFER);
      const idxAcc = accessors.length;
      accessors.push({
        bufferView: idxBv,
        byteOffset: 0,
        componentType: COMPONENT_TYPE_UNSIGNED_INT,
        count: allIndicesFlipped.length,
        type: 'SCALAR'
      });
      primitives.push({
        attributes: { POSITION: posAcc, NORMAL: normAcc },
        indices: idxAcc,
        material: matIdx,
        mode: 4
      });
    } else {
      // Group triangles by face color into multi-material primitives sharing POSITION & NORMAL accessors
      const colorGroups = new Map();
      for (const bf of srcMesh.brep_faces) {
        const rgba = Array.isArray(bf.color) ? normalizeColorArray(bf.color) : defaultMeshRgba;
        const k = colorKey(rgba);
        if (!colorGroups.has(k)) {
          colorGroups.set(k, { rgba, indices: [] });
        }
        const bucket = colorGroups.get(k).indices;
        const rawFirst = Number(bf.first);
        const rawLast = Number(bf.last);
        if (!Number.isFinite(rawFirst) || !Number.isFinite(rawLast)) continue;
        const firstTri = Math.max(0, Math.floor(rawFirst));
        const lastTri = Math.min(triCount - 1, Math.floor(rawLast));
        for (let t = firstTri; t <= lastTri; t++) {
          const t3 = t * 3;
          bucket.push(allIndicesFlipped[t3], allIndicesFlipped[t3 + 1], allIndicesFlipped[t3 + 2]);
        }
      }

      for (const grp of colorGroups.values()) {
        if (grp.indices.length === 0) continue;
        const grpArr = new Uint32Array(grp.indices);
        const matIdx = getOrCreateMaterial(grp.rgba);
        const idxBv = appendBinChunk(grpArr, TARGET_ELEMENT_ARRAY_BUFFER);
        const idxAcc = accessors.length;
        accessors.push({
          bufferView: idxBv,
          byteOffset: 0,
          componentType: COMPONENT_TYPE_UNSIGNED_INT,
          count: grpArr.length,
          type: 'SCALAR'
        });
        primitives.push({
          attributes: { POSITION: posAcc, NORMAL: normAcc },
          indices: idxAcc,
          material: matIdx,
          mode: 4
        });
      }

      // Fallback for open shells with incomplete/empty brep_faces ranges
      if (primitives.length === 0) {
        const matIdx = getOrCreateMaterial(defaultMeshRgba);
        const idxBv = appendBinChunk(allIndicesFlipped, TARGET_ELEMENT_ARRAY_BUFFER);
        const idxAcc = accessors.length;
        accessors.push({
          bufferView: idxBv,
          byteOffset: 0,
          componentType: COMPONENT_TYPE_UNSIGNED_INT,
          count: allIndicesFlipped.length,
          type: 'SCALAR'
        });
        primitives.push({
          attributes: { POSITION: posAcc, NORMAL: normAcc },
          indices: idxAcc,
          material: matIdx,
          mode: 4
        });
      }
    }

    if (primitives.length > 0) {
      const meshName = srcMesh.name || `Solid_${mIdx + 1}`;
      const gltfMeshIdx = gltfMeshes.length;
      gltfMeshes.push({
        name: meshName,
        primitives
      });
      gltfNodes.push({
        name: meshName,
        mesh: gltfMeshIdx
      });
    }
  }

  if (gltfMeshes.length === 0) {
    throw new Error('OCCT result produced zero non-degenerate triangle meshes');
  }

  const binBuffer = Buffer.concat(binChunks, binByteOffset);

  const gltfJson = {
    asset: {
      version: '2.0',
      generator: 'StackingAssistant OCCT Sidecar Binary glTF 2.0 Encoder v3.0',
      extras: {
        cadUnits: 'millimeter',
        size_mm,
        alignmentOffset_mm: { centerX, centerY, baseZ }
      }
    },
    scene: 0,
    scenes: [
      {
        name: options.sceneName || 'OCCT_CAD_Assembly',
        nodes: gltfNodes.map((_, idx) => idx)
      }
    ],
    nodes: gltfNodes,
    meshes: gltfMeshes,
    materials,
    accessors,
    bufferViews,
    buffers: [
      {
        byteLength: binBuffer.length
      }
    ]
  };

  const jsonRaw = Buffer.from(JSON.stringify(gltfJson), 'utf8');
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const jsonChunkData = jsonPad > 0 ? Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]) : jsonRaw;

  const totalLength = 12 + 8 + jsonChunkData.length + 8 + binBuffer.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(GLB_MAGIC, 0);
  header.writeUInt32LE(GLB_VERSION, 4);
  header.writeUInt32LE(totalLength, 8);

  const jsonChunkHeader = Buffer.alloc(8);
  jsonChunkHeader.writeUInt32LE(jsonChunkData.length, 0);
  jsonChunkHeader.writeUInt32LE(CHUNK_TYPE_JSON, 4);

  const binChunkHeader = Buffer.alloc(8);
  binChunkHeader.writeUInt32LE(binBuffer.length, 0);
  binChunkHeader.writeUInt32LE(CHUNK_TYPE_BIN, 4);

  const glbBuffer = Buffer.concat([header, jsonChunkHeader, jsonChunkData, binChunkHeader, binBuffer], totalLength);

  return {
    glbBuffer,
    size_mm,
    cadBounds: { minX, maxX, minY, maxY, minZ, maxZ, centerX, centerY, baseZ },
    triangles: totalTriangles,
    meshCount: gltfMeshes.length
  };
}

/**
 * Serializes an `occt-import-js` result directly to a `.glb` file on disk.
 */
export async function writeOcctToGlbFile(occtResult, outputGlbPath, options = {}) {
  const encoded = encodeOcctToGlbBuffer(occtResult, options);
  await fsp.mkdir(path.dirname(outputGlbPath), { recursive: true });
  await fsp.writeFile(outputGlbPath, encoded.glbBuffer);
  return {
    glbPath: outputGlbPath,
    byteLength: encoded.glbBuffer.length,
    size_mm: encoded.size_mm,
    cadBounds: encoded.cadBounds,
    triangles: encoded.triangles,
    meshCount: encoded.meshCount
  };
}
