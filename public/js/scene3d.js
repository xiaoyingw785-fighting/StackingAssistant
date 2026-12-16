// scene3d.js - Desktop v3.0 三维堆叠与微米精算视口 (支持异形总成+空间预留槽直拖、三轴Gizmo、OCCT 0.001mm 三维最近点标尺、爆炸拆解、剖切及GLB导出)
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { MeshBVH } from 'three-mesh-bvh';

import { createPhoneShellGroup, createComponentNode } from './meshFactory.js';
import { buildGeneratedMidframeGroup } from './midframeBuilder.js';
import { createKeepoutNode } from './keepoutVisualizer.js';
import { buildCurvedIdShellGroup } from './idShellBuilder.js';
import { computeMagneticSnap } from './spatialEngine.js';

function disposeObjectResources(root) {
  if (!root) return;
  root.traverse((obj) => {
    if (obj.geometry) {
      obj.geometry.dispose();
    }
    if (obj.material) {
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (m.map) m.map.dispose();
        m.dispose();
      }
    }
  });
}

function shortPartTag(code = '') {
  return String(code)
    .replace('MIDFRAME_CAVITY', '中框内腔')
    .replace('_ASSY', '')
    .replace('_LOGIC_PCB', '')
    .replace('LI_ION_', '')
    .replace('TAIL_PLUG_', 'TAIL_')
    .slice(0, 11);
}

export class StackingScene3D {
  constructor(container, callbacks = {}) {
    this.container = container;
    this.onSelect = callbacks.onSelect || (() => {});
    this.onDragStart = callbacks.onDragStart || (() => {});
    this.onTransformChange = callbacks.onTransformChange || (() => {});
    this.onTransformCommit = callbacks.onTransformCommit || (() => {});
    this.onPickSurfaceAnchor = callbacks.onPickSurfaceAnchor || (() => {});

    this.phoneSpec = { length: 151, width: 75.6, thickness: 8.3, wallThickness: 1.8, cornerRadius: 11.5 };
    this.idConstraint = null;
    this.components = [];
    this.keepouts = [];
    this.nodeMap = new Map();
    this.externalGeoCache = new Map();

    this.selectedId = null;
    this.snapEnabled = true;
    this.showEnvelope = false;
    this.showFov = false;
    this.showDisplayPanel = true;
    this.showChassis = true;
    this.showIdSurface = true;
    this.showKeySplines = true;
    this.pickAnchorMode = false;
    this.showWitnessCallouts = true;
    this.isolatedIds = null;
    this.explodeFactor = 0;
    this.dragMode = 'plane';

    this.clipAxis = 'none';
    this.clipPosMm = 61.0;
    this.clipPlane = new THREE.Plane(new THREE.Vector3(0, 0, -1), 0);
    this.activeClipPlanes = [];

    this._lastTier2Results = [];
    this._highlightPairId = null;

    this.stlLoader = new STLLoader();
    this.gltfLoader = new GLTFLoader();
    this.gltfExporter = new GLTFExporter();

    this._initEngine();
    this._initInteractions();
  }

  _findItemById(id) {
    if (!id) return null;
    return (
      this.components.find((c) => c.id === id) ||
      this.keepouts.find((k) => k.id === id) ||
      null
    );
  }

  cadToScene(cx, cy, z0) {
    return new THREE.Vector3(
      cx - this.phoneSpec.length / 2,
      z0,
      cy - this.phoneSpec.width / 2
    );
  }

  sceneToCad(vec3) {
    return {
      cx: vec3.x + this.phoneSpec.length / 2,
      cy: vec3.z + this.phoneSpec.width / 2,
      z0: vec3.y
    };
  }

  _getExplodeOffset(item) {
    if (!item) return 0;
    return this.explodeFactor * (item.explodeLayer ?? 1.5) * 11.0;
  }

  getCameraState() {
    return {
      mode: this.camera === this.orthoCamera ? 'orthographic_top' : 'perspective_3d',
      position: {
        x: Number(this.camera.position.x.toFixed(3)),
        y: Number(this.camera.position.y.toFixed(3)),
        z: Number(this.camera.position.z.toFixed(3))
      },
      target: {
        x: Number(this.orbit.target.x.toFixed(3)),
        y: Number(this.orbit.target.y.toFixed(3)),
        z: Number(this.orbit.target.z.toFixed(3))
      },
      zoom: Number((this.camera.zoom || 1).toFixed(3)),
      explodeFactor: Number(this.explodeFactor.toFixed(2))
    };
  }

  _initEngine() {
    const w = Math.max(300, this.container.clientWidth);
    const h = Math.max(240, this.container.clientHeight);

    this.scene = new THREE.Scene();
    // Creo Parametric 标志性顶部蓝灰 -> 底部浅白渐变三维画布背景
    const bgCanvas = document.createElement('canvas');
    bgCanvas.width = 4;
    bgCanvas.height = 256;
    const bgCtx = bgCanvas.getContext('2d');
    const grad = bgCtx.createLinearGradient(0, 0, 0, 256);
    grad.addColorStop(0.0, '#9db7d4');
    grad.addColorStop(0.55, '#d5e2f0');
    grad.addColorStop(1.0, '#f4f7fb');
    bgCtx.fillStyle = grad;
    bgCtx.fillRect(0, 0, 4, 256);
    const bgTex = new THREE.CanvasTexture(bgCanvas);
    bgTex.colorSpace = THREE.SRGBColorSpace;
    this.scene.background = bgTex;

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.42;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.localClippingEnabled = true;
    this.container.appendChild(this.renderer.domElement);

    this.perspCamera = new THREE.PerspectiveCamera(36, w / h, 1, 1200);
    this.perspCamera.position.set(0, 142, 118);

    const aspect = w / h;
    const frustum = 108;
    this.orthoCamera = new THREE.OrthographicCamera(
      (-frustum * aspect) / 2,
      (frustum * aspect) / 2,
      frustum / 2,
      -frustum / 2,
      1,
      1000
    );
    this.orthoCamera.position.set(0, 200, 0.01);

    this.camera = this.perspCamera;

    this.orbit = new OrbitControls(this.camera, this.renderer.domElement);
    this.orbit.enableDamping = true;
    this.orbit.dampingFactor = 0.08;
    this.orbit.maxPolarAngle = Math.PI * 0.49;
    this.orbit.target.set(0, 3.5, 0);

    // 摄影棚级三点工业金属布光
    const hemi = new THREE.HemisphereLight(0xf8fafc, 0x1e293b, 1.15);
    this.scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.65);
    keyLight.position.set(45, 155, 75);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(1024, 1024);
    keyLight.shadow.camera.left = -95;
    keyLight.shadow.camera.right = 95;
    keyLight.shadow.camera.top = 65;
    keyLight.shadow.camera.bottom = -65;
    keyLight.shadow.bias = -0.0005;
    this.scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xbae6fd, 0.75);
    fillLight.position.set(-85, 80, -65);
    this.scene.add(fillLight);

    const sideAccent = new THREE.DirectionalLight(0xfef08a, 0.35);
    sideAccent.position.set(80, 40, -70);
    this.scene.add(sideAccent);

    const grid = new THREE.GridHelper(240, 24, 0x94a3b8, 0xcbd5e1);
    grid.position.y = -0.25;
    grid.raycast = () => {};
    this.scene.add(grid);

    this.shellHolder = new THREE.Group();
    this.midframeHolder = new THREE.Group();
    this.idShellHolder = new THREE.Group();
    this.partsHolder = new THREE.Group();
    this.overlayHolder = new THREE.Group();
    this.witnessHolder = new THREE.Group();
    this.witnessHolder.name = 'TIER2_MICRON_WITNESS';
    this.overlayHolder.add(this.witnessHolder);
    this.scene.add(this.shellHolder, this.midframeHolder, this.idShellHolder, this.partsHolder, this.overlayHolder);

    this.gizmo = new TransformControls(this.camera, this.renderer.domElement);
    this.gizmo.setSize(0.75);
    this.gizmo.addEventListener('dragging-changed', (e) => {
      this.orbit.enabled = !e.value;
      if (e.value) {
        this.clearTier2WitnessCallouts();
        this.onDragStart(this.selectedId);
      } else if (this.selectedId) {
        this.onTransformCommit(this.selectedId);
      }
    });
    this.gizmo.addEventListener('objectChange', () => {
      if (!this.selectedId) return;
      const node = this.nodeMap.get(this.selectedId);
      const item = this._findItemById(this.selectedId);
      if (!node || !item) return;
      const expOff = this._getExplodeOffset(item);
      const cad = this.sceneToCad(new THREE.Vector3(node.position.x, node.position.y - expOff, node.position.z));
      const minZ = item.isKeepout ? 0.0 : 0.15;
      item.cx = Number((Math.round(cad.cx * 200) / 200).toFixed(3));
      item.cy = Number((Math.round(cad.cy * 200) / 200).toFixed(3));
      item.z0 = Number(Math.max(minZ, Math.round(cad.z0 * 200) / 200).toFixed(3));
      this.syncNodeTransform(item, node);
      this.onTransformChange(item);
    });
    const gizmoHelper = this.gizmo.getHelper ? this.gizmo.getHelper() : this.gizmo;
    this.scene.add(gizmoHelper);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.container);

    const animate = () => {
      requestAnimationFrame(animate);
      this.orbit.update();
      this.renderer.render(this.scene, this.camera);
    };
    animate();
  }

  resize() {
    const w = Math.max(200, this.container.clientWidth);
    const h = Math.max(180, this.container.clientHeight);
    this.renderer.setSize(w, h);

    this.perspCamera.aspect = w / h;
    this.perspCamera.updateProjectionMatrix();

    const aspect = w / h;
    const frustum = 108;
    this.orthoCamera.left = (-frustum * aspect) / 2;
    this.orthoCamera.right = (frustum * aspect) / 2;
    this.orthoCamera.top = frustum / 2;
    this.orthoCamera.bottom = -frustum / 2;
    this.orthoCamera.updateProjectionMatrix();
  }

  setCameraPreset(preset) {
    if (preset === 'top') {
      this.camera = this.orthoCamera;
      this.orthoCamera.position.set(0, 200, 0.001);
      this.orthoCamera.zoom = 1.12;
      this.orthoCamera.updateProjectionMatrix();
    } else if (preset === 'explode') {
      this.camera = this.perspCamera;
      this.perspCamera.position.set(-48, 128, 145);
    } else {
      this.camera = this.perspCamera;
      this.perspCamera.position.set(0, 142, 118);
    }
    this.orbit.object = this.camera;
    this.orbit.target.set(0, 3.5 + this.explodeFactor * 14, 0);
    this.orbit.update();
    this.gizmo.camera = this.camera;
  }

  setExplodeFactor(factor) {
    this.explodeFactor = Math.max(0, Math.min(1, Number(factor) || 0));
    for (const comp of this.components) {
      this.syncNodeTransform(comp);
    }
    for (const ko of this.keepouts) {
      this.syncNodeTransform(ko);
    }
    this._syncDisplayPanelState();
    if (this._lastTier2Results && this._lastTier2Results.length > 0) {
      this.renderTier2WitnessCallouts(this._lastTier2Results, this._highlightPairId);
    }
  }

  _syncDisplayPanelState() {
    if (this.idShellHolder) {
      // 背面后盖 + 星环 Deco 随爆炸向 +Y (背面方向) 抬升
      this.idShellHolder.position.y = this.explodeFactor * 34.0;
    }
    if (!this.shellGroup) return;
    const panel = this.shellGroup.getObjectByName('SCREEN_GLASS_REF');
    if (!panel) return;
    const visible = this.showDisplayPanel || this.explodeFactor > 0.03;
    panel.visible = visible;
    // 正面前屏总成位于 Z=0 底侧（与背面 Deco 相反），爆炸时向 -Y (正面方向) 展开
    panel.position.y = -this.explodeFactor * 26.0;

    const glassMesh = panel.getObjectByName('DISPLAY_GLASS_MESH');
    if (glassMesh && glassMesh.material) {
      glassMesh.material.opacity = this.explodeFactor > 0.05 ? 0.85 : 0.78;
    }
  }

  setDragMode(mode) {
    this.dragMode = mode;
    this._syncGizmoAttachment();
  }

  _syncGizmoAttachment() {
    if (this.dragMode === 'gizmo' && this.selectedId && this.nodeMap.has(this.selectedId)) {
      this.gizmo.attach(this.nodeMap.get(this.selectedId));
    } else {
      this.gizmo.detach();
    }
  }

  setClipping(axis, posMm) {
    this.clipAxis = axis;
    this.clipPosMm = posMm;
    this.activeClipPlanes.length = 0;

    if (axis === 'y') {
      const zScene = posMm - this.phoneSpec.width / 2;
      this.clipPlane.set(new THREE.Vector3(0, 0, -1), zScene);
      this.activeClipPlanes.push(this.clipPlane);
    } else if (axis === 'x') {
      const xScene = posMm - this.phoneSpec.length / 2;
      this.clipPlane.set(new THREE.Vector3(-1, 0, 0), xScene);
      this.activeClipPlanes.push(this.clipPlane);
    }
    this._drawSectionPlaneIndicator();
  }

  _drawSectionPlaneIndicator() {
    const old = this.overlayHolder.getObjectByName('CLIP_INDICATOR');
    if (old) {
      disposeObjectResources(old);
      this.overlayHolder.remove(old);
    }
    if (this.clipAxis === 'none') return;

    const L = this.phoneSpec.length + 8;
    const W = this.phoneSpec.width + 8;
    const T = this.phoneSpec.thickness + 4;

    const geo = this.clipAxis === 'y' ? new THREE.PlaneGeometry(L, T) : new THREE.PlaneGeometry(W, T);
    const mat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.12,
      side: THREE.DoubleSide,
      depthWrite: false
    });
    const planeMesh = new THREE.Mesh(geo, mat);
    planeMesh.name = 'CLIP_INDICATOR';
    planeMesh.raycast = () => {};

    if (this.clipAxis === 'y') {
      planeMesh.position.set(0, T / 2 - 1, this.clipPosMm - this.phoneSpec.width / 2);
    } else {
      planeMesh.rotation.y = Math.PI / 2;
      planeMesh.position.set(this.clipPosMm - this.phoneSpec.length / 2, T / 2 - 1, 0);
    }

    planeMesh.add(
      new THREE.LineSegments(
        new THREE.EdgesGeometry(geo),
        new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.7 })
      )
    );
    this.overlayHolder.add(planeMesh);
  }

  invalidateExternalGeometry(modelUrl) {
    if (!modelUrl) return;
    const cleanTarget = String(modelUrl).split('?')[0];
    for (const key of Array.from(this.externalGeoCache.keys())) {
      if (key === modelUrl || String(key).split('?')[0] === cleanTarget) {
        const rec = this.externalGeoCache.get(key);
        if (rec?.geometry) rec.geometry.dispose();
        this.externalGeoCache.delete(key);
      }
    }
  }

  async loadExternalGeometry(modelUrl, expectedSize = null) {
    if (this.externalGeoCache.has(modelUrl)) {
      return this.externalGeoCache.get(modelUrl);
    }
    const cleanPath = String(modelUrl).split('?')[0].toLowerCase();
    let geometry = null;

    if (cleanPath.endsWith('.stl')) {
      const buffer = await (await fetch(modelUrl)).arrayBuffer();
      geometry = this.stlLoader.parse(buffer);
      geometry.rotateX(-Math.PI / 2);
    } else {
      const gltf = await this.gltfLoader.loadAsync(modelUrl);
      const geos = [];
      gltf.scene.updateMatrixWorld(true);
      gltf.scene.traverse((child) => {
        if (child.isMesh && child.geometry) {
          const g = child.geometry.clone();
          g.applyMatrix4(child.matrixWorld);
          for (const key of Object.keys(g.attributes)) {
            if (key !== 'position' && key !== 'normal' && key !== 'color') {
              g.deleteAttribute(key);
            }
          }
          if (!g.attributes.normal) g.computeVertexNormals();
          geos.push(g.index ? g.toNonIndexed() : g);
        }
      });
      if (geos.length === 0) {
        throw new Error('GLB 文件未包含有效三角网格');
      }
      const allHaveColor = geos.every((g) => Boolean(g.attributes.color));
      if (!allHaveColor) {
        for (const g of geos) {
          if (g.attributes.color) g.deleteAttribute('color');
        }
      }
      geometry = geos.length === 1 ? geos[0] : mergeGeometries(geos, false);

      // 自适应识别 CAD Z-up 与 glTF Y-up 坐标朝向，确保与 SE(3) 位姿契约零误差对齐
      geometry.computeBoundingBox();
      const rawBb = geometry.boundingBox;
      const rawY = rawBb.max.y - rawBb.min.y;
      const rawZ = rawBb.max.z - rawBb.min.z;
      if (expectedSize && Number.isFinite(expectedSize.h) && Number.isFinite(expectedSize.w)) {
        const errYUp = Math.abs(rawY - expectedSize.h) + Math.abs(rawZ - expectedSize.w);
        const errZUp = Math.abs(rawZ - expectedSize.h) + Math.abs(rawY - expectedSize.w);
        if (errZUp + 0.25 < errYUp) {
          geometry.rotateX(-Math.PI / 2);
        }
      } else if (Math.abs(rawBb.min.z) < 0.05 && rawBb.max.z > 0.2 && rawBb.min.y < -0.5 && rawY > rawZ * 1.35) {
        geometry.rotateX(-Math.PI / 2);
      }
    }

    geometry.computeBoundingBox();
    const bb = geometry.boundingBox;
    const sizeX = Math.max(0.5, bb.max.x - bb.min.x);
    const sizeY = Math.max(0.1, bb.max.y - bb.min.y);
    const sizeZ = Math.max(0.5, bb.max.z - bb.min.z);

    geometry.translate(-(bb.min.x + bb.max.x) / 2, -bb.min.y, -(bb.min.z + bb.max.z) / 2);
    geometry.computeVertexNormals();
    geometry.computeBoundingBox();

    const bvh = new MeshBVH(geometry);
    geometry.boundsTree = bvh;

    const record = {
      geometry,
      bvh,
      size: {
        l: Number(sizeX.toFixed(3)),
        h: Number(sizeY.toFixed(3)),
        w: Number(sizeZ.toFixed(3))
      }
    };
    this.externalGeoCache.set(modelUrl, record);
    return record;
  }

  exportAssemblyGLB() {
    return new Promise((resolve, reject) => {
      const exportGroup = new THREE.Group();
      exportGroup.name = 'Smartphone_Stacking_Assembly';
      exportGroup.add(this.shellGroup.clone(true));
      for (const node of this.nodeMap.values()) {
        if (node.userData?.isKeepout) continue;
        const cloned = node.clone(true);
        const outline = cloned.getObjectByName('STATUS_OUTLINE');
        const env = cloned.getObjectByName('SAFETY_ENVELOPE');
        const triad = cloned.getObjectByName('CSYS_TRIAD');
        if (outline) cloned.remove(outline);
        if (env) cloned.remove(env);
        if (triad) cloned.remove(triad);
        exportGroup.add(cloned);
      }

      this.gltfExporter.parse(
        exportGroup,
        (result) => resolve(result),
        (err) => reject(err),
        { binary: true }
      );
    });
  }

  evaluateMeshBvhPair(idA, idB) {
    const nodeA = this.nodeMap.get(idA);
    const nodeB = this.nodeMap.get(idB);
    if (!nodeA || !nodeB) return null;

    const findBvhMesh = (group) => {
      let found = null;
      group.traverse((m) => {
        if (!found && m.isMesh && m.geometry) {
          if (!m.geometry.boundsTree) {
            m.geometry.boundsTree = new MeshBVH(m.geometry);
          }
          found = m;
        }
      });
      return found;
    };

    const meshA = findBvhMesh(nodeA);
    const meshB = findBvhMesh(nodeB);
    if (!meshA || !meshB) return null;

    meshA.updateMatrixWorld(true);
    meshB.updateMatrixWorld(true);

    const bToA = new THREE.Matrix4().copy(meshA.matrixWorld).invert().multiply(meshB.matrixWorld);
    if (meshA.geometry.boundsTree.intersectsGeometry(meshB.geometry, bToA)) {
      return { distance: -0.08 };
    }

    const hitA = { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 };
    const hitB = { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 };
    meshA.geometry.boundsTree.closestPointToGeometry(meshB.geometry, bToA, hitA, hitB);
    return Number.isFinite(hitA.distance) ? { distance: hitA.distance } : null;
  }

  async loadIdConstraint(phoneSpec, idConstraint = null) {
    this.phoneSpec = phoneSpec || this.phoneSpec;
    this.idConstraint = idConstraint || null;
    this.idExternalGeo = null;

    if (this.idShellHolder) {
      disposeObjectResources(this.idShellHolder);
      this.idShellHolder.clear();
    }
    this.idShellGroup = null;

    if (!this.idConstraint) return;

    if (this.idConstraint.surfaceUrl) {
      try {
        const rec = await this.loadExternalGeometry(this.idConstraint.surfaceUrl);
        this.idExternalGeo = rec.geometry;
      } catch (err) {
        console.warn('Failed to load external ID surface:', this.idConstraint.surfaceUrl, err);
      }
    }

    this.idShellGroup = buildCurvedIdShellGroup(
      this.phoneSpec,
      this.idConstraint,
      this.activeClipPlanes,
      this.idExternalGeo
    );
    this.idShellHolder.add(this.idShellGroup);
    this.setIdVisibility({ showIdSurface: this.showIdSurface, showKeySplines: this.showKeySplines });
  }

  loadGeneratedMidframe(midframeData = null) {
    disposeObjectResources(this.midframeHolder);
    this.midframeHolder.clear();
    this.midframeGroup = null;
    if (!midframeData || !midframeData.generated) return null;

    const { group, meta } = buildGeneratedMidframeGroup(
      this.phoneSpec,
      this.components,
      this.idConstraint,
      this.keepouts,
      this.activeClipPlanes
    );
    this.midframeGroup = group;
    this.midframeGroup.visible = midframeData.visible !== false;
    this.midframeHolder.add(this.midframeGroup);
    return meta;
  }

  setMidframeVisible(visible) {
    if (this.midframeGroup) {
      this.midframeGroup.visible = Boolean(visible);
    }
  }

  setIdVisibility({ showIdSurface, showKeySplines } = {}) {
    if (typeof showIdSurface === 'boolean') this.showIdSurface = showIdSurface;
    if (typeof showKeySplines === 'boolean') this.showKeySplines = showKeySplines;
    if (!this.idShellGroup) return;

    const surfMesh = this.idShellGroup.getObjectByName('ID_SURFACE_MESH');
    if (surfMesh) surfMesh.visible = this.showIdSurface;
    const splinesGrp = this.idShellGroup.getObjectByName('KEY_SPLINES_GROUP');
    if (splinesGrp) splinesGrp.visible = this.showKeySplines;
    const anchorsGrp = this.idShellGroup.getObjectByName('OPTICAL_ANCHORS_GROUP');
    if (anchorsGrp) anchorsGrp.visible = this.showKeySplines;
  }

  setPickAnchorMode(enabled) {
    this.pickAnchorMode = Boolean(enabled);
    if (this.renderer?.domElement) {
      this.renderer.domElement.style.cursor = this.pickAnchorMode ? 'crosshair' : 'default';
    }
  }

  evaluateIdSurfaceBvh(compId) {
    if (!this.idShellGroup || !this.idExternalGeo) return null;
    const surfMesh = this.idShellGroup.getObjectByName('ID_SURFACE_MESH');
    const compNode = this.nodeMap.get(compId);
    if (!surfMesh?.geometry?.boundsTree || !compNode) return null;

    let compMesh = null;
    compNode.traverse((m) => {
      if (!compMesh && m.isMesh && m.geometry) {
        if (!m.geometry.boundsTree) m.geometry.boundsTree = new MeshBVH(m.geometry);
        compMesh = m;
      }
    });
    if (!compMesh) return null;

    surfMesh.updateMatrixWorld(true);
    compMesh.updateMatrixWorld(true);
    const compToSurf = new THREE.Matrix4().copy(surfMesh.matrixWorld).invert().multiply(compMesh.matrixWorld);
    if (surfMesh.geometry.boundsTree.intersectsGeometry(compMesh.geometry, compToSurf)) {
      return { distance: 0 };
    }
    const hitA = { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 };
    const hitB = { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 };
    surfMesh.geometry.boundsTree.closestPointToGeometry(compMesh.geometry, compToSurf, hitA, hitB);
    return Number.isFinite(hitA.distance) ? { distance: hitA.distance } : null;
  }

  async loadScheme(phoneSpec, components, keepouts = [], idConstraint = null) {
    this.phoneSpec = phoneSpec;
    this.components = components || [];
    this.keepouts = keepouts || [];

    this.clearTier2WitnessCallouts();

    this.shellHolder.clear();
    this.shellGroup = createPhoneShellGroup(phoneSpec, this.activeClipPlanes);
    this.shellHolder.add(this.shellGroup);
    this._syncDisplayPanelState();

    this.midframeHolder.clear();
    this.midframeGroup = null;

    await this.loadIdConstraint(phoneSpec, idConstraint);

    this.gizmo.detach();
    for (const node of this.nodeMap.values()) {
      this.partsHolder.remove(node);
    }
    this.partsHolder.clear();
    this.nodeMap.clear();

    for (const comp of this.components) {
      await this.upsertComponentNode(comp);
    }
    for (const ko of this.keepouts) {
      this.upsertKeepoutNode(ko);
    }

    if (this.selectedId && !this.nodeMap.has(this.selectedId)) {
      this.selectedId = this.components[0]?.id || this.keepouts[0]?.id || null;
    }
    this._syncGizmoAttachment();
  }

  async upsertComponentNode(comp) {
    if (comp?.isKeepout) {
      return this.upsertKeepoutNode(comp);
    }
    const existing = this.nodeMap.get(comp.id);
    if (existing) {
      if (this.gizmo.object === existing) this.gizmo.detach();
      this.partsHolder.remove(existing);
      this.nodeMap.delete(comp.id);
    }

    let externalGeometry = null;
    if (comp.modelUrl) {
      try {
        const rec = await this.loadExternalGeometry(comp.modelUrl, { l: comp.l, w: comp.w, h: comp.h });
        externalGeometry = rec.geometry;
      } catch (err) {
        console.warn('Failed to load external mesh:', comp.modelUrl, err);
      }
    }

    const node = createComponentNode(comp, {
      clippingPlanes: this.activeClipPlanes,
      showEnvelope: this.showEnvelope,
      showFov: this.showFov,
      externalGeometry
    });

    node.visible = comp.visible !== false;
    this.syncNodeTransform(comp, node);
    this.partsHolder.add(node);
    this.nodeMap.set(comp.id, node);

    if (comp.id === this.selectedId) {
      this._syncGizmoAttachment();
    }
    this._applyIsolationState();
    return node;
  }

  upsertKeepoutNode(keepout) {
    keepout.isKeepout = true;
    const existing = this.nodeMap.get(keepout.id);
    if (existing) {
      if (this.gizmo.object === existing) this.gizmo.detach();
      disposeObjectResources(existing);
      this.partsHolder.remove(existing);
      this.nodeMap.delete(keepout.id);
    }

    const node = createKeepoutNode(keepout, {
      clippingPlanes: this.activeClipPlanes
    });

    node.visible = keepout.visible !== false;
    this.syncNodeTransform(keepout, node);
    this.partsHolder.add(node);
    this.nodeMap.set(keepout.id, node);

    if (keepout.id === this.selectedId) {
      this._syncGizmoAttachment();
    }
    this._applyIsolationState();
    return node;
  }

  removeComponentNode(id) {
    const node = this.nodeMap.get(id);
    if (node) {
      if (this.gizmo.object === node) this.gizmo.detach();
      if (node.userData?.isKeepout) {
        disposeObjectResources(node);
      }
      this.partsHolder.remove(node);
      this.nodeMap.delete(id);
    }
    if (this.selectedId === id) {
      this.selectedId = null;
    }
  }

  syncNodeTransform(item, node = this.nodeMap.get(item?.id)) {
    if (!node || !item) return;
    const visualZ = item.z0 + this._getExplodeOffset(item);
    node.position.copy(this.cadToScene(item.cx, item.cy, visualZ));
    node.rotation.set(0, -((item.rotZ || 0) * Math.PI) / 180, 0);
    node.visible = item.visible !== false;
  }

  setVisibilityOptions({ showEnvelope, showFov, showDisplayPanel }) {
    if (typeof showEnvelope === 'boolean') this.showEnvelope = showEnvelope;
    if (typeof showFov === 'boolean') this.showFov = showFov;
    if (typeof showDisplayPanel === 'boolean') {
      this.showDisplayPanel = showDisplayPanel;
      this._syncDisplayPanelState();
    }

    for (const node of this.nodeMap.values()) {
      const env = node.getObjectByName('SAFETY_ENVELOPE');
      if (env) env.visible = this.showEnvelope;
      const fov = node.getObjectByName('FOV_CONE');
      if (fov) fov.visible = this.showFov;
    }
  }

  setChassisVisible(visible) {
    this.showChassis = Boolean(visible);
    if (this.shellGroup) {
      const env = this.shellGroup.getObjectByName('ID_EXTERIOR_ENVELOPE');
      if (env) env.visible = this.showChassis;
    }
    // ID_EXTERIOR_SHELL.surf 与 ID 曲面合二为一，统一受控
    this.setIdVisibility({ showIdSurface: this.showChassis });
  }

  setWitnessVisible(visible) {
    this.showWitnessCallouts = Boolean(visible);
    if (this.witnessHolder) {
      this.witnessHolder.visible = this.showWitnessCallouts;
    }
  }

  setIsolatedIds(idCollection = null) {
    if (!idCollection) {
      this.isolatedIds = null;
    } else {
      const set = new Set(Array.isArray(idCollection) ? idCollection : [idCollection]);
      this.isolatedIds = set.size > 0 ? set : null;
    }
    this._applyIsolationState();
  }

  _applyIsolationState() {
    for (const [id, node] of this.nodeMap.entries()) {
      const ghosted = this.isolatedIds !== null && !this.isolatedIds.has(id);
      node.userData.isGhosted = ghosted;
      const seenMats = new Set();
      node.traverse((child) => {
        if (!child.isMesh || !child.material) return;
        const mats = Array.isArray(child.material) ? child.material : [child.material];
        for (const mat of mats) {
          if (seenMats.has(mat)) continue;
          seenMats.add(mat);
          if (!mat.userData._origState) {
            mat.userData._origState = {
              transparent: Boolean(mat.transparent),
              opacity: typeof mat.opacity === 'number' ? mat.opacity : 1.0,
              depthWrite: mat.depthWrite !== false
            };
          }
          if (ghosted) {
            mat.transparent = true;
            mat.opacity = 0.08;
            mat.depthWrite = false;
          } else {
            const orig = mat.userData._origState;
            mat.transparent = orig.transparent;
            mat.opacity = orig.opacity;
            mat.depthWrite = orig.depthWrite;
          }
          mat.needsUpdate = true;
        }
      });
    }
  }

  focusItems(idOrList) {
    const ids = Array.isArray(idOrList) ? idOrList : [idOrList];
    const items = ids.map((id) => this._findItemById(id)).filter(Boolean);
    if (items.length === 0) {
      this.setCameraPreset('3d');
      return;
    }

    let minX = Infinity, maxX = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    let minZ = Infinity, maxZ = -Infinity;

    for (const it of items) {
      const p = this.cadToScene(it.cx, it.cy, it.z0 + this._getExplodeOffset(it) + it.h * 0.5);
      const hx = (it.l || 10) * 0.5;
      const hz = (it.w || 10) * 0.5;
      const hy = (it.h || 3) * 0.5;
      minX = Math.min(minX, p.x - hx);
      maxX = Math.max(maxX, p.x + hx);
      minY = Math.min(minY, p.y - hy);
      maxY = Math.max(maxY, p.y + hy);
      minZ = Math.min(minZ, p.z - hz);
      maxZ = Math.max(maxZ, p.z + hz);
    }

    const center = new THREE.Vector3((minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5);
    const span = Math.max(26, Math.hypot(maxX - minX, maxZ - minZ, maxY - minY));

    if (this.camera === this.orthoCamera) {
      this.orbit.target.set(center.x, center.y, center.z);
      this.orthoCamera.position.set(center.x, 200, center.z + 0.001);
      this.orthoCamera.zoom = Math.min(2.6, Math.max(1.1, 120 / span));
      this.orthoCamera.updateProjectionMatrix();
    } else {
      const dist = Math.max(55, Math.min(160, span * 1.7));
      this.orbit.target.copy(center);
      this.perspCamera.position.set(center.x - dist * 0.16, center.y + dist * 0.78, center.z + dist * 0.65);
    }
    this.orbit.update();
  }

  clearTier2WitnessCallouts() {
    this._lastTier2Results = [];
    this._highlightPairId = null;
    if (!this.witnessHolder) return;
    this.witnessHolder.visible = this.showWitnessCallouts;
    disposeObjectResources(this.witnessHolder);
    this.witnessHolder.clear();
  }

  _createMicronCalloutSprite(pairTitle, valueText, borderColorCss, isHighlighted = false) {
    const canvas = document.createElement('canvas');
    canvas.width = 368;
    canvas.height = 92;
    const ctx = canvas.getContext('2d');

    const r = 10;
    ctx.fillStyle = isHighlighted ? 'rgba(255, 255, 255, 0.97)' : 'rgba(250, 252, 255, 0.94)';
    ctx.strokeStyle = borderColorCss;
    ctx.lineWidth = isHighlighted ? 4.5 : 3;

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

    // 顶部对标识
    ctx.fillStyle = '#475569';
    ctx.font = '600 18px "Segoe UI", "Microsoft YaHei", sans-serif';
    ctx.textBaseline = 'top';
    ctx.fillText(pairTitle, 18, 13);

    // 右上 B-Rep 标签
    ctx.fillStyle = borderColorCss;
    ctx.font = 'bold 16px Consolas, monospace';
    ctx.textAlign = 'right';
    ctx.fillText('B-Rep', canvas.width - 16, 14);

    // 0.001mm 精确数值
    ctx.textAlign = 'left';
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 31px Consolas, monospace';
    ctx.fillText(valueText, 18, 44);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const mat = new THREE.SpriteMaterial({
      map: tex,
      transparent: true,
      depthTest: false,
      depthWrite: false
    });
    const sprite = new THREE.Sprite(mat);
    const wScale = isHighlighted ? 16.8 : 14.4;
    const hScale = isHighlighted ? 4.2 : 3.6;
    sprite.scale.set(wScale, hScale, 1);
    sprite.renderOrder = isHighlighted ? 40 : 35;
    sprite.raycast = () => {};
    return sprite;
  }

  renderTier2WitnessCallouts(results = [], highlightPairId = null) {
    if (!this.witnessHolder) return;
    this.witnessHolder.visible = this.showWitnessCallouts;
    disposeObjectResources(this.witnessHolder);
    this.witnessHolder.clear();

    this._lastTier2Results = Array.isArray(results) ? results : [];
    this._highlightPairId = highlightPairId;
    if (this._lastTier2Results.length === 0) return;

    const valid = this._lastTier2Results
      .filter((r) => {
        const wA = r.witnessA || r.pointA || r.pA;
        const wB = r.witnessB || r.pointB || r.pB;
        return (
          wA &&
          wB &&
          Number.isFinite(Number(wA.x)) &&
          Number.isFinite(Number(wA.y)) &&
          Number.isFinite(Number(wA.z)) &&
          Number.isFinite(Number(wB.x)) &&
          Number.isFinite(Number(wB.y)) &&
          Number.isFinite(Number(wB.z))
        );
      })
      .sort((a, b) => Number(a.exactClearance_mm ?? 0) - Number(b.exactClearance_mm ?? 0));

    const chosen = [];
    for (let i = 0; i < valid.length; i++) {
      const r = valid[i];
      const exact = Number(r.exactClearance_mm ?? 0);
      const isHi = r.pairId === highlightPairId;
      const involvesSel = this.selectedId && (r.aId === this.selectedId || r.bId === this.selectedId);
      if (i < 4 || exact < 0.18 || isHi || involvesSel) {
        chosen.push(r);
      }
      if (chosen.length >= 6) break;
    }

    chosen.forEach((r, idx) => {
      const wA = r.witnessA || r.pointA || r.pA;
      const wB = r.witnessB || r.pointB || r.pB;
      const exact = Number(r.exactClearance_mm ?? 0);
      const intersecting = Boolean(r.intersecting || exact < 0);
      const isHi = r.pairId === highlightPairId;

      const compA = this._findItemById(r.aId);
      const compB = this._findItemById(r.bId);
      const zOffA = compA ? this._getExplodeOffset(compA) : 0;
      const zOffB = compB ? this._getExplodeOffset(compB) : 0;

      const pA = this.cadToScene(Number(wA.x), Number(wA.y), Number(wA.z) + zOffA);
      const pB = this.cadToScene(Number(wB.x), Number(wB.y), Number(wB.z) + zOffB);

      let hexColor = 0x007a3d;
      let cssColor = '#007a3d';
      if (intersecting) {
        hexColor = 0xdc2626;
        cssColor = '#dc2626';
      } else if (exact < 0.18) {
        hexColor = 0xd97706;
        cssColor = '#b45309';
      } else if (isHi) {
        hexColor = 0x1b6ca8;
        cssColor = '#1b6ca8';
      }

      // 1. 三维最近点连线
      const witnessLine = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints([pA, pB]),
        new THREE.LineBasicMaterial({ color: hexColor, depthTest: false, transparent: true, opacity: 1.0 })
      );
      witnessLine.renderOrder = 32;
      witnessLine.raycast = () => {};
      this.witnessHolder.add(witnessLine);

      // 2. 微型最近点发光特征球 (witnessA & witnessB)
      const sphereRadius = isHi ? 0.56 : 0.40;
      const sphereGeo = new THREE.SphereGeometry(sphereRadius, 14, 14);
      const sphereMat = new THREE.MeshBasicMaterial({ color: hexColor, depthTest: false });
      const sA = new THREE.Mesh(sphereGeo, sphereMat);
      sA.position.copy(pA);
      sA.renderOrder = 33;
      sA.raycast = () => {};

      const sB = new THREE.Mesh(sphereGeo.clone(), sphereMat.clone());
      sB.position.copy(pB);
      sB.renderOrder = 33;
      sB.raycast = () => {};

      const haloGeo = new THREE.SphereGeometry(sphereRadius * 1.9, 12, 12);
      const haloMat = new THREE.MeshBasicMaterial({
        color: hexColor,
        transparent: true,
        opacity: 0.24,
        depthTest: false,
        depthWrite: false
      });
      const hA = new THREE.Mesh(haloGeo, haloMat);
      hA.position.copy(pA);
      hA.renderOrder = 31;
      hA.raycast = () => {};

      const hB = new THREE.Mesh(haloGeo.clone(), haloMat.clone());
      hB.position.copy(pB);
      hB.renderOrder = 31;
      hB.raycast = () => {};

      this.witnessHolder.add(sA, sB, hA, hB);

      // 3. 悬浮引出线与高清 Canvas Sprite 0.001mm 标尺
      const mid = pA.clone().add(pB).multiplyScalar(0.5);
      const liftY = 4.6 + (idx % 4) * 3.1;
      const spreadX = ((idx % 3) - 1) * 2.2;
      const labelAnchor = new THREE.Vector3(mid.x + spreadX, Math.max(mid.y + liftY, 6.2 + idx * 2.2), mid.z);

      const leaderLine = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints([mid, labelAnchor]),
        new THREE.LineBasicMaterial({
          color: hexColor,
          transparent: true,
          opacity: isHi ? 0.92 : 0.58,
          depthTest: false
        })
      );
      leaderLine.renderOrder = 31;
      leaderLine.raycast = () => {};
      this.witnessHolder.add(leaderLine);

      const aLabel = shortPartTag(r.aCode || r.aId);
      const bLabel = shortPartTag(r.bCode || r.bId);
      const valStr = `${exact >= 0 ? '+' : ''}${exact.toFixed(3)} mm`;
      const sprite = this._createMicronCalloutSprite(`${aLabel}↔${bLabel}`, valStr, cssColor, isHi);
      sprite.position.copy(labelAnchor);
      this.witnessHolder.add(sprite);
    });
  }

  applyAuditVisuals(audit, snapGuides = []) {
    for (const [id, node] of this.nodeMap.entries()) {
      const status = audit.componentStatus.get(id) || 'ok';
      const isSelected = id === this.selectedId;
      const outline = node.getObjectByName('STATUS_OUTLINE');
      const mat = outline?.material || outline?.userData?.sharedMat;
      if (mat) {
        if (status === 'error') {
          mat.color.setHex(0xef4444);
          mat.opacity = 1.0;
        } else if (status === 'warn') {
          mat.color.setHex(0xf59e0b);
          mat.opacity = 0.92;
        } else if (isSelected) {
          mat.color.setHex(0x38bdf8);
          mat.opacity = 0.98;
        } else if (node.userData?.isKeepout && outline?.userData?.baseColorHex) {
          mat.color.setHex(outline.userData.baseColorHex);
          mat.opacity = 0.42;
        } else {
          mat.color.setHex(0x94a3b8);
          mat.opacity = 0.14;
        }
      }
    }

    const oldGuides = this.overlayHolder.getObjectByName('DYNAMIC_GUIDES');
    if (oldGuides) {
      disposeObjectResources(oldGuides);
      this.overlayHolder.remove(oldGuides);
    }

    const guideGroup = new THREE.Group();
    guideGroup.name = 'DYNAMIC_GUIDES';

    for (const g of snapGuides) {
      if (g.kind === 'optical_snap') {
        const r = Math.max(2.0, Number(g.radius) || 5.0);
        const ringGeo = new THREE.RingGeometry(r - 0.45, r + 0.35, 36);
        ringGeo.rotateX(-Math.PI / 2);
        const centerPt = this.cadToScene(g.x, g.y, 10.65);
        ringGeo.translate(centerPt.x, centerPt.y, centerPt.z);
        const ringMesh = new THREE.Mesh(
          ringGeo,
          new THREE.MeshBasicMaterial({
            color: 0x10b981,
            transparent: true,
            opacity: 0.95,
            side: THREE.DoubleSide,
            depthTest: false
          })
        );
        ringMesh.renderOrder = 26;
        ringMesh.raycast = () => {};
        guideGroup.add(ringMesh);
        continue;
      }

      const pts =
        g.axis === 'x'
          ? [
              this.cadToScene(g.pos, -4, 4.5),
              this.cadToScene(g.pos, this.phoneSpec.width + 4, 4.5)
            ]
          : [
              this.cadToScene(-4, g.pos, 4.5),
              this.cadToScene(this.phoneSpec.length + 4, g.pos, 4.5)
            ];
      const line = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(pts),
        new THREE.LineBasicMaterial({ color: 0x38bdf8, depthTest: false })
      );
      line.renderOrder = 20;
      line.raycast = () => {};
      guideGroup.add(line);
    }

    const hasTier2Witness = this.witnessHolder && this.witnessHolder.children.length > 0;
    for (const pair of audit.pairLines) {
      // 当 Tier-2 B-Rep 微米标尺已就绪时，仅保留硬干涉/禁布冲突红线，避免与精确最近点连线重叠
      if (hasTier2Witness && pair.level === 'ok') continue;
      if (pair.level === 'ok' && pair.aId !== this.selectedId && pair.bId !== this.selectedId) {
        continue;
      }
      const p1 = this.cadToScene(pair.pA.x, pair.pA.y, pair.pA.z);
      const p2 = this.cadToScene(pair.pB.x, pair.pB.y, pair.pB.z);
      const color = pair.level === 'error' ? 0xef4444 : pair.level === 'warn' ? 0xf59e0b : 0x10b981;
      const line = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints([p1, p2]),
        new THREE.LineBasicMaterial({ color, depthTest: false })
      );
      line.renderOrder = 25;
      line.raycast = () => {};
      guideGroup.add(line);
    }

    this.overlayHolder.add(guideGroup);
  }

  selectComponent(id) {
    this.selectedId = id;
    this._syncGizmoAttachment();
    this.onSelect(id);
  }

  _initInteractions() {
    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const dragPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const hitPoint = new THREE.Vector3();

    let draggingItem = null;
    let dragOffset = { dx: 0, dy: 0 };
    let didMoveDuringDrag = false;

    const updateNDC = (e) => {
      const rect = this.renderer.domElement.getBoundingClientRect();
      ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    };

    const pickItem = (e) => {
      updateNDC(e);
      raycaster.setFromCamera(ndc, this.camera);
      const hits = raycaster.intersectObjects(this.partsHolder.children, true);
      for (const h of hits) {
        const cid = h.object?.userData?.compId;
        if (!cid) continue;
        if (this.isolatedIds && !this.isolatedIds.has(cid)) continue;
        return cid;
      }
      return null;
    };

    this.renderer.domElement.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (this.gizmo.dragging) return;

      if (this.pickAnchorMode && this.idShellHolder) {
        updateNDC(e);
        raycaster.setFromCamera(ndc, this.camera);
        const surfHits = raycaster.intersectObjects(this.idShellHolder.children, true);
        const hitSurf = surfHits.find((h) => h.object?.userData?.isIdSurface);
        if (hitSurf) {
          const cadPt = this.sceneToCad(hitSurf.point);
          this.onPickSurfaceAnchor({
            x: Number(cadPt.cx.toFixed(3)),
            y: Number(cadPt.cy.toFixed(3)),
            z: Number(cadPt.z0.toFixed(3))
          });
          return;
        }
      }

      const hitId = pickItem(e);
      if (!hitId) return;

      this.selectComponent(hitId);

      if (this.dragMode === 'plane') {
        const item = this._findItemById(hitId);
        if (!item) return;
        const visualHeight = item.z0 + this._getExplodeOffset(item) + item.h * 0.5;
        dragPlane.set(new THREE.Vector3(0, 1, 0), -visualHeight);
        raycaster.setFromCamera(ndc, this.camera);
        if (raycaster.ray.intersectPlane(dragPlane, hitPoint)) {
          const cadHit = this.sceneToCad(hitPoint);
          draggingItem = item;
          didMoveDuringDrag = false;
          dragOffset = { dx: cadHit.cx - item.cx, dy: cadHit.cy - item.cy };
          this.orbit.enabled = false;
          this.renderer.domElement.setPointerCapture(e.pointerId);
          this.renderer.domElement.style.cursor = 'grabbing';
        }
      }
    });

    this.renderer.domElement.addEventListener('pointermove', (e) => {
      if (!draggingItem) {
        const hoverId = pickItem(e);
        this.renderer.domElement.style.cursor = hoverId ? 'grab' : 'default';
        return;
      }

      updateNDC(e);
      raycaster.setFromCamera(ndc, this.camera);
      if (raycaster.ray.intersectPlane(dragPlane, hitPoint)) {
        if (!didMoveDuringDrag) {
          didMoveDuringDrag = true;
          this.clearTier2WitnessCallouts();
          this.onDragStart(draggingItem.id);
        }

        const cadHit = this.sceneToCad(hitPoint);
        const rawCx = cadHit.cx - dragOffset.dx;
        const rawCy = cadHit.cy - dragOffset.dy;

        const snapped = computeMagneticSnap(
          draggingItem,
          rawCx,
          rawCy,
          this.components,
          this.phoneSpec,
          this.snapEnabled,
          this.idConstraint
        );

        draggingItem.cx = snapped.cx;
        draggingItem.cy = snapped.cy;
        this.syncNodeTransform(draggingItem);
        this.onTransformChange(draggingItem, snapped.guides);
      }
    });

    const stopPlaneDrag = () => {
      if (draggingItem) {
        const finishedId = draggingItem.id;
        const moved = didMoveDuringDrag;
        draggingItem = null;
        didMoveDuringDrag = false;
        this.orbit.enabled = true;
        this.renderer.domElement.style.cursor = 'default';
        if (moved) {
          this.onTransformCommit(finishedId);
        }
      }
    };

    this.renderer.domElement.addEventListener('pointerup', stopPlaneDrag);
    this.renderer.domElement.addEventListener('pointercancel', stopPlaneDrag);
  }
}
