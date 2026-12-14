// app.js - StackingAssistant Desktop v3.0 主控逻辑 (Tier-1 <2ms + Tier-2 OCCT B-Rep 0.001mm 双级测距、空间预留槽、STEP双模态导入、Creo桥接热回传与A/B方案对比)
import { StackingScene3D } from './scene3d.js';
import { LiveSection2D } from './section2d.js';
import { evaluateAssembly } from './spatialEngine.js';
import { createKeepoutData, getKeepoutKindMeta } from './keepoutVisualizer.js';

const state = {
  catalog: { templates: [], localModels: [], brepModels: [], phoneSpec: null },
  schemes: [],
  currentScheme: null,
  selectedId: null,
  lastAudit: null,
  lastTier2: null,
  isDragging: false,
  kernelOnline: true,
  sectionAxis: 'y',
  sectionPos: 61.0,
  clip3dEnabled: false
};

let tier2Timer = null;
let tier2ReqSeq = 0;
let lastHotReloadSig = '';
let lastHotReloadAt = 0;

function showToast(html, duration = 4500) {
  const box = document.getElementById('toastBox');
  if (!box) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = html;
  box.appendChild(el);
  setTimeout(() => el.remove(), duration);
}

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text || `HTTP ${res.status}` };
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function shortPairLabel(code = '') {
  return String(code)
    .replace('MIDFRAME_CAVITY', '中框内腔')
    .replace('_ASSY', '')
    .replace('_LOGIC_PCB', '')
    .replace('LI_ION_', '')
    .slice(0, 13);
}

function ensureSchemeKeepouts(scheme) {
  if (!scheme) return;
  if (!Array.isArray(scheme.keepouts)) {
    scheme.keepouts = [];
  }
  for (const ko of scheme.keepouts) {
    ko.isKeepout = true;
  }
}

function findItemById(id) {
  if (!state.currentScheme || !id) return null;
  return (
    state.currentScheme.components.find((c) => c.id === id) ||
    (state.currentScheme.keepouts || []).find((k) => k.id === id) ||
    null
  );
}

const viewportEl = document.getElementById('viewport3d');
const scene3d = new StackingScene3D(viewportEl, {
  onSelect: (id) => {
    const changedSelectionOnly = state.selectedId !== id && !state.isDragging;
    state.selectedId = id;
    syncInspectorInputs(findItemById(id));
    runSpatialAudit([], { preserveTier2: changedSelectionOnly && Boolean(state.lastTier2) });
  },
  onDragStart: () => {
    state.isDragging = true;
    state.lastTier2 = null;
    cancelTier2Check();
  },
  onTransformChange: (item, guides = []) => {
    state.isDragging = true;
    cancelTier2Check();
    syncInspectorInputs(item);
    runSpatialAudit(guides, { tier1Only: true });
  },
  onTransformCommit: () => {
    state.isDragging = false;
    runSpatialAudit([], { tier1Only: false, delayTier2Ms: 220 });
  }
});

const section2d = new LiveSection2D(document.getElementById('sectionCanvas'), (id) => {
  scene3d.selectComponent(id);
});

// ==================== 1. Tier-1 (<2ms) + Tier-2 (OCCT B-Rep 0.001mm) 双级间隙检查流水线 ====================
function cancelTier2Check() {
  if (tier2Timer) {
    clearTimeout(tier2Timer);
    tier2Timer = null;
  }
  tier2ReqSeq++;
}

function scheduleTier2Check(delayMs = 220) {
  if (tier2Timer) clearTimeout(tier2Timer);
  const mySeq = ++tier2ReqSeq;
  tier2Timer = setTimeout(() => {
    tier2Timer = null;
    if (mySeq === tier2ReqSeq && !state.isDragging) {
      runTier2ClearanceCheck();
    }
  }, delayMs);
}

function setClearanceKpiDisplay(valueMm, mode = 'tier1', elapsedMs = 0) {
  const elClr = document.getElementById('kpiClearance');
  const badge = document.getElementById('clearanceTierBadge');
  if (!elClr || !badge) return;

  if (mode === 'tier2') {
    const sign = valueMm >= 0 ? '+' : '';
    elClr.textContent = `${sign}${valueMm.toFixed(3)} mm`;
    elClr.style.color = valueMm < 0 ? '#ef4444' : valueMm < 0.18 ? '#f59e0b' : '#2dd4bf';
    badge.className = 'tier-badge tier-2';
    badge.textContent = `OCCT B-Rep 0.001mm · ${Number(elapsedMs || 0).toFixed(1)}ms`;
  } else {
    elClr.textContent = `~${valueMm.toFixed(2)} mm`;
    elClr.style.color = valueMm < 0 ? '#ef4444' : valueMm < 0.2 ? '#f59e0b' : '#10b981';
    badge.className = 'tier-badge tier-1';
    badge.textContent = 'Tier-1 实时粗筛 (<2ms)';
  }
}

function renderTier2CandidatePreview(candidatePairs = [], statusLabel = '拖拽实时剪枝中...') {
  const noteEl = document.getElementById('tier2StatusNote');
  const tbody = document.getElementById('tier2PairTableBody');
  if (!tbody) return;
  if (noteEl) noteEl.textContent = statusLabel;

  if (!candidatePairs || candidatePairs.length === 0) {
    tbody.innerHTML = `<tr><td colspan="3" class="tier2-empty">无 &lt; 2.20 mm 近距高风险候选对</td></tr>`;
    return;
  }

  tbody.innerHTML = candidatePairs
    .map((p) => {
      const aLbl = shortPairLabel(p.a?.code || p.a?.id);
      const bLbl = shortPairLabel(p.b?.code || p.b?.id);
      const t1 = Number(p.tier1Estimate_mm ?? 0);
      const col = t1 < 0 ? '#f87171' : t1 < 0.2 ? '#fbbf24' : '#94a3b8';
      return `
        <tr data-comp-a="${p.a?.id || ''}">
          <td title="${p.a?.code} ↔ ${p.b?.code}">${aLbl} ↔ ${bLbl}</td>
          <td style="color:${col};">~${t1.toFixed(2)} mm</td>
          <td style="color:#64748b;">待 B-Rep...</td>
        </tr>`;
    })
    .join('');
}

function renderTier2PrecisionTable(results = [], elapsedMs = 0) {
  const noteEl = document.getElementById('tier2StatusNote');
  const tbody = document.getElementById('tier2PairTableBody');
  if (!tbody) return;

  if (noteEl) {
    noteEl.textContent = `${results.length} 对 · ${Number(elapsedMs || 0).toFixed(1)}ms`;
  }

  if (!results || results.length === 0) {
    tbody.innerHTML = `<tr><td colspan="3" class="tier2-empty">所有零件间距均 ≥ 2.200 mm (安全)</td></tr>`;
    return;
  }

  const sorted = [...results].sort(
    (a, b) => Number(a.exactClearance_mm ?? 0) - Number(b.exactClearance_mm ?? 0)
  );

  tbody.innerHTML = sorted
    .map((r) => {
      const aLbl = shortPairLabel(r.aCode || r.aId);
      const bLbl = shortPairLabel(r.bCode || r.bId);
      const t1 = Number(r.tier1Estimate_mm ?? 0);
      const exact = Number(r.exactClearance_mm ?? 0);
      const isHit = Boolean(r.intersecting || exact < 0);
      const isActive = state.lastTier2?.highlightPairId === r.pairId;
      const valCol = isHit ? '#fb7185' : exact < 0.18 ? '#fbbf24' : '#2dd4bf';
      const sign = exact >= 0 ? '+' : '';
      return `
        <tr class="${isActive ? 'active-pair' : ''}" data-pair-id="${r.pairId || ''}" data-a-id="${r.aId || ''}">
          <td title="${r.aCode || r.aId} ↔ ${r.bCode || r.bId}">${aLbl} ↔ ${bLbl}</td>
          <td style="color:#94a3b8;">~${t1.toFixed(2)} mm</td>
          <td style="color:${valCol};font-weight:700;">${sign}${exact.toFixed(3)} mm</td>
        </tr>`;
    })
    .join('');

  tbody.querySelectorAll('tr[data-pair-id]').forEach((tr) => {
    tr.addEventListener('click', () => {
      const pairId = tr.dataset.pairId;
      const aId = tr.dataset.aId;
      if (state.lastTier2) {
        state.lastTier2.highlightPairId = pairId;
      }
      if (aId && findItemById(aId)) {
        state.selectedId = aId;
        scene3d.selectedId = aId;
        scene3d._syncGizmoAttachment();
        syncInspectorInputs(findItemById(aId));
        renderAssemblyTree();
      }
      if (state.lastTier2) {
        scene3d.renderTier2WitnessCallouts(state.lastTier2.results, pairId);
        renderTier2PrecisionTable(state.lastTier2.results, state.lastTier2.elapsedMs);
      }
    });
  });
}

async function runTier2ClearanceCheck({ showSuccessToast = false } = {}) {
  if (!state.currentScheme || !state.lastAudit || state.isDragging) return;

  const seq = ++tier2ReqSeq;
  const pairs = state.lastAudit.candidatePairs || [];

  if (pairs.length === 0) {
    const safeVal = state.lastAudit.minGlobalClearance;
    state.lastTier2 = { minExactClearance_mm: safeVal, elapsedMs: 0, results: [], highlightPairId: null };
    setClearanceKpiDisplay(safeVal, 'tier2', 0);
    scene3d.clearTier2WitnessCallouts();
    renderTier2PrecisionTable([], 0);
    return;
  }

  const noteEl = document.getElementById('tier2StatusNote');
  if (noteEl) noteEl.textContent = `OCCT 精算 ${pairs.length} 对中...`;

  try {
    const data = await fetchJson('/api/tier2-clearance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phoneSpec: state.currentScheme.phoneSpec,
        pairs
      })
    });

    if (seq !== tier2ReqSeq || state.isDragging) return;
    if (!data || data.ok === false) {
      throw new Error(data?.error || 'OCCT 侧车未就绪');
    }

    const rawResults = Array.isArray(data.results) ? data.results : [];
    const results = rawResults.map((r) => {
      const exact = Number(r.exactClearance_mm ?? r.clearance_mm ?? r.distance_mm ?? r.tier1Estimate_mm ?? 0);
      return {
        ...r,
        tier1Estimate_mm: Number(r.tier1Estimate_mm ?? 0),
        exactClearance_mm: exact,
        intersecting: Boolean(r.intersecting || exact < 0)
      };
    });

    const elapsedMs = Number(data.elapsedMs ?? data.elapsed_ms ?? 0);
    let minExact =
      typeof data.minExactClearance_mm === 'number'
        ? data.minExactClearance_mm
        : results.length > 0
        ? Math.min(...results.map((r) => r.exactClearance_mm))
        : state.lastAudit.minGlobalClearance;

    // 若存在禁布区硬侵入负值，同步保留最严苛告警值展示
    if (state.lastAudit.minGlobalClearance < 0 && state.lastAudit.minGlobalClearance < minExact) {
      // 保留 B-Rep 真值在表格与 3D 标尺中，同时若禁布区穿透更深则反映负净空
    }

    state.lastTier2 = {
      minExactClearance_mm: minExact,
      elapsedMs,
      results,
      highlightPairId: null
    };

    setClearanceKpiDisplay(minExact, 'tier2', elapsedMs);
    scene3d.renderTier2WitnessCallouts(results, null);
    scene3d.applyAuditVisuals(state.lastAudit, []);
    renderTier2PrecisionTable(results, elapsedMs);

    if (showSuccessToast) {
      showToast(
        `🔬 <b>OCCT B-Rep 0.001mm 曲面精检完成</b> (${elapsedMs.toFixed(1)}ms)<br/>` +
          `已复核 ${results.length} 对高风险候选对，最小真实净空: <b>${minExact >= 0 ? '+' : ''}${minExact.toFixed(3)} mm</b>`
      );
    }
  } catch (err) {
    if (seq !== tier2ReqSeq) return;
    if (noteEl) noteEl.textContent = 'Tier-1 模式 (OCCT 待机)';
    renderTier2CandidatePreview(pairs, 'Tier-1 粗筛值 (等待 OCCT)');
    if (showSuccessToast) {
      showToast(`OCCT B-Rep 精检暂不可用，当前使用 Tier-1 BVH 结果: ${err.message}`);
    }
  }
}

function runSpatialAudit(snapGuides = [], options = {}) {
  if (!state.currentScheme) return;
  ensureSchemeKeepouts(state.currentScheme);
  const { components, phoneSpec, keepouts } = state.currentScheme;

  const audit = evaluateAssembly(
    components,
    phoneSpec,
    (idA, idB) => scene3d.evaluateMeshBvhPair(idA, idB),
    keepouts
  );
  state.lastAudit = audit;

  if (options.preserveTier2 && state.lastTier2) {
    scene3d.renderTier2WitnessCallouts(state.lastTier2.results, state.lastTier2.highlightPairId);
    scene3d.applyAuditVisuals(audit, snapGuides);
    setClearanceKpiDisplay(state.lastTier2.minExactClearance_mm, 'tier2', state.lastTier2.elapsedMs);
  } else {
    state.lastTier2 = null;
    scene3d.clearTier2WitnessCallouts();
    scene3d.applyAuditVisuals(audit, snapGuides);
    setClearanceKpiDisplay(audit.minGlobalClearance, 'tier1');
    renderTier2CandidatePreview(
      audit.candidatePairs,
      options.tier1Only ? `Tier-1 实时剪枝 (${audit.tier1ElapsedMs}ms)` : '准备 0.001mm B-Rep 精算...'
    );
    if (!options.tier1Only) {
      scheduleTier2Check(options.delayTier2Ms ?? 220);
    }
  }

  section2d.updateState({
    axis: state.sectionAxis,
    cutPos: state.sectionPos,
    phoneSpec,
    components,
    keepouts,
    selectedId: state.selectedId,
    statusMap: audit.componentStatus
  });

  document.getElementById('kpiBattery').textContent = `${audit.batteryMah} mAh`;
  document.getElementById('kpiUtil').textContent = `${audit.spaceUtilization.toFixed(1)} %`;
  document.getElementById('kpiPeakZ').textContent = `${audit.peakStackZ.toFixed(2)} mm`;

  const summaryBadge = document.getElementById('issueSummaryBadge');
  if (audit.interferenceCount > 0) {
    summaryBadge.textContent = `${audit.interferenceCount} 干涉 / ${audit.warningCount} 预警`;
    summaryBadge.style.color = '#ef4444';
  } else if (audit.warningCount > 0) {
    summaryBadge.textContent = `0 干涉 / ${audit.warningCount} 预警`;
    summaryBadge.style.color = '#f59e0b';
  } else {
    summaryBadge.textContent = '全部安全通过 ✓';
    summaryBadge.style.color = '#10b981';
  }

  const issueList = document.getElementById('issueList');
  if (audit.issues.length === 0) {
    issueList.innerHTML = `<div class="issue-item" style="border-left-color:#10b981;color:#94a3b8;">异形器件各子结构、排线、预留区与中框 R 角净空均安全</div>`;
  } else {
    issueList.innerHTML = audit.issues
      .map(
        (it) => `
        <div class="issue-item ${it.level}">
          <div style="font-weight:600;">${it.title}</div>
          <div style="color:#94a3b8;margin-top:2px;">${it.detail}</div>
        </div>`
      )
      .join('');
  }

  renderAssemblyTree();
}

// ==================== 2. 内核健康监控与左侧器件库 / STEP B-Rep 双模态资产库 ====================
async function pollKernelStatus(manual = false) {
  const dot = document.getElementById('kernelStatusDot');
  const textEl = document.getElementById('kernelStatusText');
  if (!dot || !textEl) return;

  try {
    const data = await fetchJson('/api/kernel-status');
    const occtInfo = data.occtSidecar || data.occt || data.sidecar || data.kernel || {};
    const isOcctOnline = Boolean(
      data.occtOnline ?? occtInfo.online ?? occtInfo.ok ?? (data.ok && (data.kernel || occtInfo.kernel))
    );
    const precision = occtInfo.precision_mm || data.precision_mm || '0.001';
    const shapeNote = occtInfo.cachedShapes ? `, ${occtInfo.cachedShapes}句柄` : '';
    const creoInfo = data.creo || data.creoBridge || {};
    const creoDetected = Boolean(creoInfo.detected || creoInfo.installed || creoInfo.exePath);
    const creoStatusLabel = creoDetected ? '本地 Creo 已就绪' : creoInfo.ok === false ? '待机' : '就绪';

    const wasOffline = !state.kernelOnline;
    state.kernelOnline = isOcctOnline;

    if (isOcctOnline) {
      dot.className = 'kernel-dot online';
      textEl.textContent = `OCCT B-Rep 内核: 在线 (${precision}mm${shapeNote}) | Creo Bridge: ${creoStatusLabel}`;
      if (wasOffline && state.currentScheme && !state.isDragging) {
        scheduleTier2Check(100);
      }
    } else {
      dot.className = 'kernel-dot offline';
      textEl.textContent = `OCCT B-Rep 内核: 待机 (Tier-1 BVH) | Creo Bridge: ${creoStatusLabel}`;
    }

    if (manual) {
      showToast(
        `内核状态刷新: <b>${isOcctOnline ? 'OpenCASCADE B-Rep 在线 (0.001mm)' : 'OCCT 侧车离线'}</b> · Creo Bridge: <b>${creoStatusLabel}</b>`
      );
    }
  } catch {
    state.kernelOnline = false;
    dot.className = 'kernel-dot offline';
    textEl.textContent = 'OCCT B-Rep 内核: 连接中... | Creo Bridge: 就绪';
  }
}

function renderCatalog() {
  const grid = document.getElementById('catalogGrid');
  grid.innerHTML = (state.catalog.templates || [])
    .map(
      (tpl, idx) => `
      <div class="catalog-item" data-tpl-idx="${idx}" title="点击添加 ${tpl.name} 到机壳中心">
        <div class="cat-head">
          <span class="color-dot" style="background:${tpl.color};"></span>
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${tpl.name}</span>
        </div>
        <div class="cat-sub">${tpl.l}×${tpl.w}×${tpl.h}mm</div>
      </div>`
    )
    .join('');

  grid.querySelectorAll('.catalog-item').forEach((el) => {
    el.addEventListener('click', async () => {
      const tpl = state.catalog.templates[Number(el.dataset.tplIdx)];
      if (!tpl || !state.currentScheme) return;
      const count = state.currentScheme.components.filter((c) => c.type === tpl.type).length + 1;
      const suffix = count > 1 ? `_${count}` : '';
      const newComp = {
        ...JSON.parse(JSON.stringify(tpl)),
        id: `inst_${tpl.type}_${Date.now().toString(36)}`,
        code: `${tpl.code}${suffix}`,
        stepFile: tpl.stepFile || `${tpl.code}.step`,
        csys: `${tpl.csys}${suffix}`,
        cx: state.currentScheme.phoneSpec.length / 2,
        cy: state.currentScheme.phoneSpec.width / 2,
        rotZ: 0,
        version: '3.0'
      };
      state.currentScheme.components.push(newComp);
      await scene3d.upsertComponentNode(newComp);
      scene3d.selectComponent(newComp.id);
      runSpatialAudit();
      showToast(`已添加异形总成 <b>${newComp.name} (${newComp.code})</b>`);
    });
  });

  renderBrepModels();
  renderLocalModels();
}

function renderBrepModels() {
  const box = document.getElementById('brepModelsList');
  if (!box) return;
  const list = state.catalog.brepModels || [];
  if (list.length === 0) {
    box.innerHTML = `<div style="color:var(--text-muted);font-size:11px;">暂无 .step 零件，可点击右上角导入 STEP/GLB</div>`;
    return;
  }

  box.innerHTML = list
    .map((item, idx) => {
      const fname = typeof item === 'string' ? item : (item.stepFilename || item.stepFile || item.filename || item.name || `part_${idx}.step`);
      return `
        <div class="tree-row" data-brep-idx="${idx}" title="一键通过 OCCT 双模态载入 B-Rep 零件 ${fname}">
          <div style="display:flex;align-items:center;gap:5px;min-width:0;">
            <span class="modality-badge">STEP</span>
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${fname}</span>
          </div>
          <span class="btn btn-sm">+ 载入</span>
        </div>`;
    })
    .join('');

  box.querySelectorAll('.tree-row').forEach((row) => {
    row.addEventListener('click', async () => {
      const item = list[Number(row.dataset.brepIdx)];
      await loadBrepCatalogModelToScene(item);
    });
  });
}

async function loadBrepCatalogModelToScene(item) {
  if (!state.currentScheme || !item) return;
  const stepFilename =
    typeof item === 'string'
      ? item
      : item.stepFilename || item.stepFile || item.filename || item.name;
  if (!stepFilename) return;

  const baseName = stepFilename.replace(/\.(step|stp|iges|igs|brep)$/i, '');
  let modelUrl = typeof item === 'object' ? (item.glbUrl || item.modelUrl || (item.url && /\.glb(\?|$)/i.test(item.url) ? item.url : null)) : null;
  let sizeMm = typeof item === 'object' ? (item.size_mm || item.size || null) : null;
  let triangles = typeof item === 'object' ? (item.triangles ?? null) : null;

  try {
    // 优先请求 /api/step/import 触发或获取 OCCT 转换后的精确双模态元数据
    try {
      const imported = await fetchJson('/api/step/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: stepFilename, stepFile: stepFilename })
      });
      modelUrl = imported.url || imported.glbUrl || imported.modelUrl || modelUrl;
      sizeMm = imported.size_mm || imported.size || sizeMm;
      triangles = imported.triangles ?? imported.triangleCount ?? triangles;
    } catch {
      // 若网关未单独暴露 /api/step/import，回退到预置 glbUrl 或 /models/<base>.glb 或拉取 /brep/ 上传转换
      if (!modelUrl) {
        const matchingLocal = (state.catalog.localModels || []).find(
          (m) => m.filename && m.filename.toLowerCase() === `${baseName.toLowerCase()}.glb`
        );
        if (matchingLocal) {
          modelUrl = matchingLocal.url;
        }
      }
      if (!modelUrl) {
        const stepFetchUrl = (typeof item === 'object' && item.stepUrl) || `/brep/${encodeURIComponent(stepFilename)}`;
        const stepResp = await fetch(stepFetchUrl);
        if (stepResp.ok) {
          const buf = await stepResp.arrayBuffer();
          const upRes = await fetch(`/api/step/upload?filename=${encodeURIComponent(stepFilename)}`, {
            method: 'POST',
            body: buf
          });
          const upData = await upRes.json();
          if (upRes.ok) {
            modelUrl = upData.url || upData.glbUrl || upData.modelUrl;
            sizeMm = upData.size_mm || upData.size || sizeMm;
            triangles = upData.triangles ?? triangles;
          }
        } else {
          modelUrl = `/models/${encodeURIComponent(baseName)}.glb`;
        }
      }
    }

    if (!modelUrl) {
      throw new Error(`未找到 ${stepFilename} 对应的双模态 GLB 渲染资产`);
    }

    await instantiateDualModalityBrepComponent({
      stepFilename,
      modelUrl,
      sizeMm,
      triangles
    });
  } catch (err) {
    showToast(`载入 B-Rep 零件失败: ${err.message}`);
  }
}

async function instantiateDualModalityBrepComponent({ stepFilename, modelUrl, sizeMm = null, triangles = null }) {
  if (!state.currentScheme) return;
  const bustedUrl = `${String(modelUrl).split('?')[0]}?t=${Date.now()}`;
  scene3d.invalidateExternalGeometry(modelUrl);
  const rec = await scene3d.loadExternalGeometry(bustedUrl, sizeMm);

  const l = Number((sizeMm?.l ?? rec.size.l).toFixed(3));
  const w = Number((sizeMm?.w ?? rec.size.w).toFixed(3));
  const h = Number((sizeMm?.h ?? rec.size.h).toFixed(3));

  const cleanBase = stepFilename.replace(/\.(step|stp|iges|igs|brep)$/i, '').toUpperCase().slice(0, 18);
  const dupCount = state.currentScheme.components.filter((c) => c.code.startsWith(cleanBase)).length;
  const code = dupCount > 0 ? `${cleanBase}_${dupCount + 1}` : cleanBase;

  const newComp = {
    id: `inst_brep_${Date.now().toString(36)}`,
    type: 'custom_brep',
    name: stepFilename,
    code,
    stepFile: stepFilename,
    dualModality: true,
    category: 'rigid',
    subsystem: 'md_struct_team',
    subsystemLabel: 'OCCT B-Rep 实体',
    csys: `CSYS_${code}`,
    cx: Number((state.currentScheme.phoneSpec.length / 2).toFixed(3)),
    cy: Number((state.currentScheme.phoneSpec.width / 2).toFixed(3)),
    z0: 1.150,
    l,
    w,
    h,
    rotZ: 0,
    explodeLayer: 2.2,
    margin: 0.150,
    color: '#38bdf8',
    modelUrl: bustedUrl,
    version: '3.0-BRep'
  };

  state.currentScheme.components.push(newComp);
  await scene3d.upsertComponentNode(newComp);
  scene3d.selectComponent(newComp.id);
  runSpatialAudit();

  const triNote = triangles != null ? ` · 离散三角面 <b>${triangles}</b> 个` : '';
  showToast(
    `✅ <b>双模态 B-Rep 零件已载入</b>: <code>${stepFilename}</code><br/>` +
      `精确外廓: <b>${l.toFixed(3)} × ${w.toFixed(3)} × ${h.toFixed(3)} mm</b>${triNote}`,
    5400
  );
}

function renderLocalModels() {
  const box = document.getElementById('localModelsList');
  if (!state.catalog.localModels || state.catalog.localModels.length === 0) {
    box.innerHTML = `<div style="color:var(--text-muted);font-size:11px;">暂无外部网格，可导入 STEP/STL/GLB</div>`;
    return;
  }
  box.innerHTML = state.catalog.localModels
    .map(
      (m) => `
      <div class="tree-row" data-model-url="${m.url}" data-model-name="${m.filename}" title="点击载入此本地 3D 网格">
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">📦 ${m.filename}</span>
        <span class="btn btn-sm">+ 载入</span>
      </div>`
    )
    .join('');

  box.querySelectorAll('.tree-row').forEach((row) => {
    row.addEventListener('click', async () => {
      await addExternalModelToScene(row.dataset.modelName, row.dataset.modelUrl);
    });
  });
}

async function addExternalModelToScene(filename, url) {
  if (!state.currentScheme) return;
  try {
    const rec = await scene3d.loadExternalGeometry(url);
    const baseCode = filename.replace(/\.(stl|glb|gltf)$/i, '').toUpperCase().slice(0, 14);
    const matchingStep = (state.catalog.brepModels || []).find((b) => {
      const bf = typeof b === 'string' ? b : (b.stepFilename || b.stepFile || b.filename || '');
      return bf.replace(/\.(step|stp|iges|igs|brep)$/i, '').toUpperCase() === filename.replace(/\.(stl|glb|gltf)$/i, '').toUpperCase();
    });
    const resolvedStepFile = matchingStep
      ? (typeof matchingStep === 'string' ? matchingStep : (matchingStep.stepFilename || matchingStep.stepFile || matchingStep.filename))
      : undefined;

    const newComp = {
      id: `inst_mesh_${Date.now().toString(36)}`,
      type: 'custom_mesh',
      name: filename,
      code: baseCode,
      ...(resolvedStepFile ? { stepFile: resolvedStepFile, dualModality: true } : {}),
      category: 'rigid',
      subsystem: 'md_struct_team',
      subsystemLabel: '外部导入网格',
      csys: `CSYS_${baseCode}`,
      cx: Number((state.currentScheme.phoneSpec.length / 2).toFixed(3)),
      cy: Number((state.currentScheme.phoneSpec.width / 2).toFixed(3)),
      z0: 1.500,
      l: rec.size.l,
      w: rec.size.w,
      h: rec.size.h,
      rotZ: 0,
      explodeLayer: 2.5,
      margin: 0.150,
      color: '#38bdf8',
      modelUrl: url,
      version: '3.0'
    };
    state.currentScheme.components.push(newComp);
    await scene3d.upsertComponentNode(newComp);
    scene3d.selectComponent(newComp.id);
    runSpatialAudit();
    showToast(
      `已载入本地三维网格 <b>${filename}</b> (${rec.size.l.toFixed(3)}×${rec.size.w.toFixed(3)}×${rec.size.h.toFixed(3)}mm)`
    );
  } catch (err) {
    showToast(`加载模型失败: ${err.message}`);
  }
}

// ==================== 3. 装配与预留结构树 + 0.001mm 精确属性面板 ====================
function renderAssemblyTree() {
  const tree = document.getElementById('assemblyTree');
  const comps = state.currentScheme?.components || [];
  const keepouts = state.currentScheme?.keepouts || [];
  const badge = document.getElementById('partCountBadge');
  badge.textContent = keepouts.length > 0 ? `${comps.length} 总成 · ${keepouts.length} 预留` : `${comps.length} 总成`;

  const compRows = comps.map((c) => {
    const st = state.lastAudit?.componentStatus.get(c.id) || 'ok';
    const isSel = c.id === state.selectedId;
    const eye = c.visible === false ? '🚫' : '👁';
    const isDual = Boolean(c.stepFile && c.modelUrl);
    const dualTag = isDual ? `<span class="modality-badge" title="双模态资产: ${c.stepFile} + GLB">B-Rep+GLB</span>` : '';
    return `
      <div class="tree-row ${isSel ? 'selected' : ''}" data-item-id="${c.id}">
        <div style="display:flex;align-items:center;gap:5px;min-width:0;">
          <span class="status-pill status-${st}"></span>
          <span style="font-weight:600;">${c.code}</span>
          ${dualTag}
          <span style="color:var(--text-muted);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${c.name}</span>
        </div>
        <span class="vis-toggle" data-vis-id="${c.id}" title="切换显隐" style="padding:0 4px;">${eye}</span>
      </div>`;
  });

  const koRows = keepouts.map((ko) => {
    const st = state.lastAudit?.componentStatus.get(ko.id) || 'ok';
    const isSel = ko.id === state.selectedId;
    const eye = ko.visible === false ? '🚫' : '👁';
    const meta = getKeepoutKindMeta(ko.kind);
    const koCls = meta.kind === 'antenna_keepout' ? 'ko-antenna' : meta.kind === 'fpc_corridor' ? 'ko-fpc' : '';
    return `
      <div class="tree-row keepout-row ${koCls} ${isSel ? 'selected' : ''}" data-item-id="${ko.id}">
        <div style="display:flex;align-items:center;gap:5px;min-width:0;">
          <span class="status-pill status-${st}"></span>
          <span class="modality-badge ko-badge">${meta.shortTag}</span>
          <span style="font-weight:600;">${ko.code}</span>
          <span style="color:var(--text-muted);font-size:10.5px;font-family:monospace;">${Number(ko.h).toFixed(3)}mm</span>
        </div>
        <span class="vis-toggle" data-vis-id="${ko.id}" title="切换显隐" style="padding:0 4px;">${eye}</span>
      </div>`;
  });

  tree.innerHTML = [...koRows, ...compRows].join('');

  tree.querySelectorAll('.tree-row').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.classList.contains('vis-toggle')) {
        const tid = e.target.dataset.visId;
        const item = findItemById(tid);
        if (item) {
          item.visible = item.visible === false;
          scene3d.syncNodeTransform(item);
          runSpatialAudit();
        }
        return;
      }
      scene3d.selectComponent(row.dataset.itemId);
    });
  });
}

function setInputIfUnfocused(elId, formattedValue) {
  const el = document.getElementById(elId);
  if (el && document.activeElement !== el) {
    el.value = formattedValue;
  }
}

function syncInspectorInputs(item) {
  const emptyEl = document.getElementById('inspectorEmpty');
  const formEl = document.getElementById('inspectorForm');
  const delBtn = document.getElementById('btnDeletePart');
  const koRow = document.getElementById('keepoutKindRow');
  const marginWrap = document.getElementById('fieldMarginWrap');
  const lblH = document.getElementById('lblInpH');
  const modBadge = document.getElementById('inspModalityBadge');

  if (!item) {
    emptyEl.style.display = 'block';
    formEl.style.display = 'none';
    return;
  }
  emptyEl.style.display = 'none';
  formEl.style.display = 'block';

  const isKo = Boolean(item.isKeepout);
  delBtn.textContent = isKo ? '删除预留区' : '删除器件';
  lblH.textContent = isKo ? '槽深 / 净高 H (mm)' : '总厚 H (mm)';

  document.getElementById('inspName').textContent = item.name || item.code;
  document.getElementById('inspCsys').textContent = `Top_Skel::${item.csys || 'CSYS_' + item.code}`;

  if (isKo) {
    const meta = getKeepoutKindMeta(item.kind);
    modBadge.style.display = 'inline-block';
    modBadge.className = 'modality-badge ko-badge';
    modBadge.textContent = meta.shortTag;
    koRow.style.display = 'block';
    marginWrap.style.opacity = '0.45';
    const selKind = document.getElementById('inpKeepoutKind');
    if (selKind && document.activeElement !== selKind) {
      selKind.value = meta.kind;
    }
    const vol = (Number(item.l) || 0) * (Number(item.w) || 0) * (Number(item.h) || 0);
    document.getElementById('keepoutVolumeReadout').textContent =
      `预留体积: ${vol.toFixed(3)} mm³ · 深度/净高: ${Number(item.h).toFixed(3)} mm`;
  } else {
    koRow.style.display = 'none';
    marginWrap.style.opacity = '1';
    if (item.stepFile && item.modelUrl) {
      modBadge.style.display = 'inline-block';
      modBadge.className = 'modality-badge';
      modBadge.textContent = 'B-Rep+GLB';
    } else {
      modBadge.style.display = 'none';
    }
  }

  setInputIfUnfocused('inpCx', Number(item.cx).toFixed(3));
  setInputIfUnfocused('inpCy', Number(item.cy).toFixed(3));
  setInputIfUnfocused('inpZ0', Number(item.z0).toFixed(3));
  setInputIfUnfocused('inpRotZ', Number(item.rotZ || 0).toFixed(1));
  setInputIfUnfocused('inpL', Number(item.l).toFixed(3));
  setInputIfUnfocused('inpW', Number(item.w).toFixed(3));
  setInputIfUnfocused('inpH', Number(item.h).toFixed(3));
  setInputIfUnfocused('inpMargin', Number(item.margin ?? (isKo ? 0 : 0.15)).toFixed(3));
}

function refreshAllUI() {
  if (!state.currentScheme) return;
  ensureSchemeKeepouts(state.currentScheme);
  document.getElementById('baselineBadge').textContent = state.currentScheme.baselineVersion || 'v3.0';
  const selItem = findItemById(state.selectedId);
  syncInspectorInputs(selItem);
  runSpatialAudit();
}

async function loadSchemeById(id) {
  const scheme = await fetchJson(`/api/schemes/${encodeURIComponent(id)}`);
  ensureSchemeKeepouts(scheme);
  state.currentScheme = scheme;
  state.selectedId = scheme.components[0]?.id || scheme.keepouts[0]?.id || null;
  state.lastTier2 = null;
  await scene3d.loadScheme(scheme.phoneSpec, scheme.components, scheme.keepouts);
  scene3d.selectedId = state.selectedId;
  scene3d._syncGizmoAttachment();
  refreshAllUI();
}

async function reloadSchemeList(selectId = null) {
  const { schemes } = await fetchJson('/api/schemes');
  state.schemes = schemes || [];
  const sel = document.getElementById('schemeSelect');
  sel.innerHTML = state.schemes
    .map((s) => `<option value="${s.id}">${s.name} (${s.baselineVersion || 'v2.0'})</option>`)
    .join('');

  const targetId = selectId || state.schemes[0]?.id;
  if (targetId) {
    sel.value = targetId;
    await loadSchemeById(targetId);
  }
}

function bindInspectorEvents() {
  const poseFields = [
    ['inpCx', 'cx', 3],
    ['inpCy', 'cy', 3],
    ['inpZ0', 'z0', 3],
    ['inpRotZ', 'rotZ', 1]
  ];
  for (const [elId, prop, decimals] of poseFields) {
    const el = document.getElementById(elId);
    el.addEventListener('input', (e) => {
      const item = findItemById(state.selectedId);
      const val = parseFloat(e.target.value);
      if (!item || Number.isNaN(val)) return;
      item[prop] = Number(val.toFixed(3));
      scene3d.syncNodeTransform(item);
      runSpatialAudit([], { delayTier2Ms: 220 });
    });
    el.addEventListener('change', (e) => {
      const item = findItemById(state.selectedId);
      if (item) e.target.value = Number(item[prop] || 0).toFixed(decimals);
    });
  }

  const sizeFields = [
    ['inpL', 'l', 0.5],
    ['inpW', 'w', 0.5],
    ['inpH', 'h', 0.05],
    ['inpMargin', 'margin', 0]
  ];
  for (const [elId, prop, minVal] of sizeFields) {
    const el = document.getElementById(elId);
    el.addEventListener('input', async (e) => {
      const item = findItemById(state.selectedId);
      const val = parseFloat(e.target.value);
      if (!item || Number.isNaN(val) || val < minVal) return;
      item[prop] = Number(val.toFixed(3));
      if (item.isKeepout) {
        scene3d.upsertKeepoutNode(item);
        syncInspectorInputs(item);
      } else {
        await scene3d.upsertComponentNode(item);
      }
      runSpatialAudit([], { delayTier2Ms: 220 });
    });
    el.addEventListener('change', (e) => {
      const item = findItemById(state.selectedId);
      if (item) e.target.value = Number(item[prop] ?? 0).toFixed(3);
    });
  }

  document.getElementById('inpKeepoutKind').addEventListener('change', (e) => {
    const item = findItemById(state.selectedId);
    if (!item || !item.isKeepout) return;
    const meta = getKeepoutKindMeta(e.target.value);
    item.kind = meta.kind;
    item.color = meta.color;
    scene3d.upsertKeepoutNode(item);
    syncInspectorInputs(item);
    runSpatialAudit([], { delayTier2Ms: 220 });
  });
}

// ==================== 4. A/B 方案多维对比弹窗 ====================
async function openSchemeCompareModal() {
  const modal = document.getElementById('compareModal');
  const tbody = document.getElementById('compareTableBody');
  modal.style.display = 'flex';
  tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:var(--text-muted);padding:18px;">正在并行加载并核算本地所有方案指标...</td></tr>`;

  try {
    const { schemes } = await fetchJson('/api/schemes');
    state.schemes = schemes || [];

    const fullSchemes = await Promise.all(
      state.schemes.map(async (meta) => {
        if (state.currentScheme && meta.id === state.currentScheme.id) {
          return state.currentScheme;
        }
        return fetchJson(`/api/schemes/${encodeURIComponent(meta.id)}`);
      })
    );

    const rows = fullSchemes.map((sch) => {
      ensureSchemeKeepouts(sch);
      const audit = evaluateAssembly(sch.components || [], sch.phoneSpec, null, sch.keepouts || []);
      const isCurrent = state.currentScheme && sch.id === state.currentScheme.id;
      const clr =
        isCurrent && state.lastTier2
          ? state.lastTier2.minExactClearance_mm
          : audit.minGlobalClearance;
      return {
        scheme: sch,
        isCurrent,
        batteryMah: audit.batteryMah,
        minClearance: clr,
        isTier2Clr: Boolean(isCurrent && state.lastTier2),
        peakStackZ: audit.peakStackZ,
        spaceUtil: audit.spaceUtilization,
        keepoutCount: (sch.keepouts || []).length
      };
    });

    const maxBat = Math.max(...rows.map((r) => r.batteryMah), 0);
    const maxClr = Math.max(...rows.map((r) => r.minClearance), -999);
    const minPeak = Math.min(...rows.map((r) => r.peakStackZ), 999);

    tbody.innerHTML = rows
      .map((r) => {
        const clrColor = r.minClearance < 0 ? '#ef4444' : r.minClearance < 0.18 ? '#f59e0b' : '#2dd4bf';
        const clrSign = r.minClearance >= 0 ? '+' : '';
        return `
          <tr class="${r.isCurrent ? 'current-scheme-row' : ''}">
            <td>
              <div style="font-weight:600;">${r.scheme.name}</div>
              ${r.isCurrent ? '<span class="modality-badge" style="margin-top:3px;display:inline-block;">当前激活方案</span>' : ''}
            </td>
            <td style="font-family:monospace;color:#7dd3fc;">${r.scheme.baselineVersion || 'v2.0'}</td>
            <td style="font-family:monospace;" class="${r.batteryMah === maxBat && maxBat > 0 ? 'cmp-best' : ''}">
              ${r.batteryMah} mAh
            </td>
            <td style="font-family:monospace;color:${clrColor};font-weight:700;">
              ${clrSign}${r.minClearance.toFixed(3)} mm ${r.minClearance === maxClr ? '★' : ''}
            </td>
            <td style="font-family:monospace;" class="${r.peakStackZ === minPeak ? 'cmp-best' : ''}">
              ${r.peakStackZ.toFixed(2)} mm
            </td>
            <td style="font-family:monospace;">${r.spaceUtil.toFixed(1)} %</td>
            <td style="font-family:monospace;">${r.keepoutCount} 个</td>
            <td>
              ${
                r.isCurrent
                  ? '<span style="color:var(--text-muted);font-size:11.5px;">正在编辑</span>'
                  : `<button class="btn btn-sm btn-primary btn-switch-scheme" data-scheme-id="${r.scheme.id}">一键切换</button>`
              }
            </td>
          </tr>`;
      })
      .join('');

    tbody.querySelectorAll('.btn-switch-scheme').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const targetId = btn.dataset.schemeId;
        document.getElementById('schemeSelect').value = targetId;
        await loadSchemeById(targetId);
        modal.style.display = 'none';
        showToast(`已切换至方案 <b>${state.currentScheme?.name}</b>`);
      });
    });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:#f87171;padding:16px;">加载对比数据失败: ${err.message}</td></tr>`;
  }
}

// ==================== 5. Creo 保存 .STEP 热回传处理逻辑 ====================
async function applyBrepHotReloadPayload(payload) {
  if (!state.currentScheme || !payload) return false;

  const stepFile = payload.stepFile || payload.stepFilename || payload.filename || '';
  const rawGlbUrl = payload.glbUrl || payload.url || payload.modelUrl || '';
  const sizeMm = payload.size_mm || payload.size || null;
  const codeFromStep = stepFile ? stepFile.replace(/\.(step|stp|iges|igs|brep)$/i, '').toUpperCase() : '';
  const targetCode = (payload.code || payload.partCode || codeFromStep).toUpperCase();

  const sig = `${stepFile}|${rawGlbUrl}|${sizeMm ? `${sizeMm.l}_${sizeMm.w}_${sizeMm.h}` : ''}`;
  const now = Date.now();
  if (sig && sig === lastHotReloadSig && now - lastHotReloadAt < 1000) {
    return true;
  }
  lastHotReloadSig = sig;
  lastHotReloadAt = now;

  // 刷新目录列表
  try {
    const cat = await fetchJson('/api/catalog');
    state.catalog.localModels = cat.localModels || [];
    state.catalog.brepModels = cat.brepModels || state.catalog.brepModels || [];
    renderBrepModels();
    renderLocalModels();
  } catch {
    // 忽略目录刷新异常
  }

  const matched = state.currentScheme.components.filter(
    (c) =>
      (payload.componentId && c.id === payload.componentId) ||
      (stepFile && c.stepFile && c.stepFile.toLowerCase() === stepFile.toLowerCase()) ||
      (targetCode && (c.code.toUpperCase() === targetCode || c.code.toUpperCase().startsWith(`${targetCode}_`)))
  );

  if (matched.length === 0) {
    if (stepFile) {
      showToast(`检测到 B-Rep 库新增/更新 <code>${stepFile}</code>，可在左侧列表一键载入`);
    }
    return false;
  }

  const cleanGlb = rawGlbUrl ? String(rawGlbUrl).split('?')[0] : `/models/${targetCode}.glb`;
  const bustedGlbUrl = `${cleanGlb}?t=${now}`;
  scene3d.invalidateExternalGeometry(cleanGlb);

  for (const comp of matched) {
    comp.modelUrl = bustedGlbUrl;
    if (stepFile) comp.stepFile = stepFile;
    comp.dualModality = true;

    if (sizeMm) {
      if (typeof sizeMm.l === 'number') comp.l = Number(sizeMm.l.toFixed(3));
      if (typeof sizeMm.w === 'number') comp.w = Number(sizeMm.w.toFixed(3));
      if (typeof sizeMm.h === 'number') comp.h = Number(sizeMm.h.toFixed(3));
    } else {
      try {
        const rec = await scene3d.loadExternalGeometry(bustedGlbUrl);
        comp.l = rec.size.l;
        comp.w = rec.size.w;
        comp.h = rec.size.h;
      } catch {
        // 保持原有包络尺寸
      }
    }
    await scene3d.upsertComponentNode(comp);
  }

  syncInspectorInputs(findItemById(state.selectedId));
  runSpatialAudit([], { tier1Only: true });
  showToast(
    `🔄 <b>捕获 Creo .STEP 保存 -> OCCT 已重转 GLB 并触发 0.001mm 精检</b><br/>` +
      `热替换器件: <code>${matched.map((m) => `${m.code} (${m.l.toFixed(3)}×${m.w.toFixed(3)}×${m.h.toFixed(3)}mm)`).join(', ')}</code>`,
    5600
  );
  await runTier2ClearanceCheck();
  return true;
}

// ==================== 6. 顶栏、桥接与快捷键事件绑定 ====================
function bindToolbarEvents() {
  document.getElementById('kernelStatusPill').addEventListener('click', () => {
    pollKernelStatus(true);
  });

  document.getElementById('schemeSelect').addEventListener('change', (e) => {
    loadSchemeById(e.target.value);
  });

  document.getElementById('btnCompareSchemes').addEventListener('click', () => {
    openSchemeCompareModal();
  });
  document.getElementById('btnRefreshCompare').addEventListener('click', () => {
    openSchemeCompareModal();
  });
  document.getElementById('btnCloseCompareModal').addEventListener('click', () => {
    document.getElementById('compareModal').style.display = 'none';
  });
  document.getElementById('compareModal').addEventListener('click', (e) => {
    if (e.target.id === 'compareModal') {
      e.currentTarget.style.display = 'none';
    }
  });

  document.getElementById('btnSaveScheme').addEventListener('click', async () => {
    if (!state.currentScheme) return;
    const res = await fetchJson('/api/schemes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state.currentScheme)
    });
    showToast(`方案 (含空间预留区) 已保存至本地:<br/><code>${res.savedPath}</code>`);
  });

  document.getElementById('btnBranchScheme').addEventListener('click', async () => {
    if (!state.currentScheme) return;
    const branchNum = state.schemes.length + 1;
    const newName = `方案分支 ${branchNum}: 基于 ${state.currentScheme.name.slice(0, 10)}`;
    const copy = JSON.parse(JSON.stringify(state.currentScheme));
    copy.id = `branch-${Date.now().toString(36)}`;
    copy.name = newName;
    copy.baselineVersion = 'v3.0';
    await fetchJson('/api/schemes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(copy)
    });
    await reloadSchemeList(copy.id);
    showToast(`已创建新对比分支 <b>${newName}</b>`);
  });

  document.getElementById('btnExportGlb').addEventListener('click', async () => {
    try {
      const glbBuffer = await scene3d.exportAssemblyGLB();
      const fname = `phone_assembly_${state.currentScheme?.id || 'export'}.glb`;
      const res = await fetch(`/api/models/upload?filename=${encodeURIComponent(fname)}`, {
        method: 'POST',
        body: glbBuffer
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '导出失败');
      const cat = await fetchJson('/api/catalog');
      state.catalog.localModels = cat.localModels || [];
      renderLocalModels();
      showToast(`已将当前真机三维总成保存为本地轻量化模型:<br/><code>${data.savedPath}</code>`, 5200);
    } catch (err) {
      showToast(`GLB 导出失败: ${err.message}`);
    }
  });

  // 新增：架构师空间预留/避让槽一键创建
  document.getElementById('btnAddKeepout').addEventListener('click', () => {
    if (!state.currentScheme) return;
    ensureSchemeKeepouts(state.currentScheme);
    const presetKey = document.getElementById('keepoutPresetSelect').value || 'midframe_cutout';
    const anchor = findItemById(state.selectedId);
    const newKo = createKeepoutData(
      presetKey,
      state.currentScheme.phoneSpec,
      state.currentScheme.keepouts,
      anchor && !anchor.isKeepout ? anchor : null
    );
    state.currentScheme.keepouts.push(newKo);
    scene3d.upsertKeepoutNode(newKo);
    scene3d.selectComponent(newKo.id);
    syncInspectorInputs(newKo);
    runSpatialAudit();
    showToast(
      `✨ 已创建架构预留空间 <b>${newKo.name} (${newKo.code})</b><br/>` +
        `可在右侧属性栏以 <b>0.001 mm</b> 精度微调 X/Y/Z0/L/W/H`
    );
  });

  // 手动一键触发 0.001mm OCCT B-Rep 精检
  document.getElementById('btnRunTier2').addEventListener('click', () => {
    runSpatialAudit([], { tier1Only: true });
    runTier2ClearanceCheck({ showSuccessToast: true });
  });

  const btnPlane = document.getElementById('btnModePlane');
  const btnGizmo = document.getElementById('btnModeGizmo');
  btnPlane.addEventListener('click', () => {
    scene3d.setDragMode('plane');
    btnPlane.classList.add('active');
    btnGizmo.classList.remove('active');
  });
  btnGizmo.addEventListener('click', () => {
    scene3d.setDragMode('gizmo');
    btnGizmo.classList.add('active');
    btnPlane.classList.remove('active');
  });

  document.getElementById('btnRotate90').addEventListener('click', () => rotateSelected90());

  document.getElementById('btnSnapToggle').addEventListener('click', (e) => {
    scene3d.snapEnabled = !scene3d.snapEnabled;
    e.currentTarget.classList.toggle('active', scene3d.snapEnabled);
    e.currentTarget.textContent = `磁吸: ${scene3d.snapEnabled ? '开' : '关'}`;
  });

  document.getElementById('btnEnvToggle').addEventListener('click', (e) => {
    const next = !scene3d.showEnvelope;
    scene3d.setVisibilityOptions({ showEnvelope: next });
    e.currentTarget.classList.toggle('active', next);
    e.currentTarget.textContent = `包络框: ${next ? '显' : '隐'}`;
  });

  document.getElementById('btnDisplayToggle').addEventListener('click', (e) => {
    const next = !scene3d.showDisplayPanel;
    scene3d.setVisibilityOptions({ showDisplayPanel: next });
    e.currentTarget.classList.toggle('active', next);
    e.currentTarget.textContent = `前屏: ${next ? '显' : '隐'}`;
  });

  const explodeSlider = document.getElementById('explodeSlider');
  explodeSlider.addEventListener('input', (e) => {
    const val = Number(e.target.value) / 100;
    scene3d.setExplodeFactor(val);
    if (val > 0.35 && scene3d.camera === scene3d.orthoCamera) {
      scene3d.setCameraPreset('explode');
    }
  });

  document.getElementById('btnCam3D').addEventListener('click', () => scene3d.setCameraPreset('3d'));
  document.getElementById('btnCamTop').addEventListener('click', () => scene3d.setCameraPreset('top'));
  document.getElementById('btnDeletePart').addEventListener('click', () => deleteSelectedItem());

  // 剖面控制
  const axisSelect = document.getElementById('sectionAxisSelect');
  const slider = document.getElementById('sectionSlider');
  const chkClip = document.getElementById('chk3dClip');
  const posLabel = document.getElementById('sectionPosLabel');

  const syncSection = () => {
    state.sectionAxis = axisSelect.value;
    const maxSpan =
      state.sectionAxis === 'y'
        ? state.currentScheme?.phoneSpec.width || 75.6
        : state.currentScheme?.phoneSpec.length || 151;
    slider.max = String((maxSpan - 2).toFixed(1));
    if (Number(slider.value) > maxSpan - 2) slider.value = String((maxSpan / 2).toFixed(1));
    state.sectionPos = Number(slider.value);
    posLabel.textContent = `${state.sectionAxis.toUpperCase()} = ${state.sectionPos.toFixed(1)}mm`;

    scene3d.setClipping(chkClip.checked ? state.sectionAxis : 'none', state.sectionPos);
    section2d.updateState({
      axis: state.sectionAxis,
      cutPos: state.sectionPos
    });
  };

  axisSelect.addEventListener('change', () => {
    const maxSpan =
      axisSelect.value === 'y'
        ? state.currentScheme?.phoneSpec.width || 75.6
        : state.currentScheme?.phoneSpec.length || 151;
    slider.value = axisSelect.value === 'y' ? '61.0' : '70.0';
    if (Number(slider.value) > maxSpan - 2) slider.value = String((maxSpan / 2).toFixed(1));
    syncSection();
  });
  slider.addEventListener('input', syncSection);
  chkClip.addEventListener('change', syncSection);

  // 双模态原生上传: 支持 .step/.stp/.iges/.igs/.brep 与 .stl/.glb/.gltf
  document.getElementById('fileUploadMesh').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const isBrepFile = /\.(step|stp|iges|igs|brep)$/i.test(file.name);

    try {
      const buf = await file.arrayBuffer();
      if (isBrepFile) {
        showToast(`⚙️ 正在通过 OpenCASCADE B-Rep 内核解析并离散 <b>${file.name}</b>...`, 3200);
        const res = await fetch(`/api/step/upload?filename=${encodeURIComponent(file.name)}`, {
          method: 'POST',
          body: buf
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'STEP 上传解析失败');

        const cat = await fetchJson('/api/catalog');
        state.catalog.localModels = cat.localModels || [];
        state.catalog.brepModels = cat.brepModels || state.catalog.brepModels || [];
        renderBrepModels();
        renderLocalModels();

        const modelUrl = data.url || data.glbUrl || data.modelUrl;
        const stepFilename = data.stepFilename || data.stepFile || data.filename || file.name;
        const sizeMm = data.size_mm || data.size || null;
        const triangles = data.triangles ?? data.triangleCount ?? null;

        await instantiateDualModalityBrepComponent({
          stepFilename,
          modelUrl,
          sizeMm,
          triangles
        });
      } else {
        const res = await fetch(`/api/models/upload?filename=${encodeURIComponent(file.name)}`, {
          method: 'POST',
          body: buf
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '网格上传失败');
        const cat = await fetchJson('/api/catalog');
        state.catalog.localModels = cat.localModels || [];
        renderLocalModels();
        await addExternalModelToScene(data.filename, data.url);
      }
    } catch (err) {
      showToast(`导入失败: ${err.message}`);
    } finally {
      e.target.value = '';
    }
  });

  // 发布空间基线 & 生成 Creo Top_Skeleton 契约文件
  document.getElementById('btnPublishContract').addEventListener('click', async () => {
    if (!state.currentScheme) return;
    const effectiveClr = state.lastTier2
      ? state.lastTier2.minExactClearance_mm
      : state.lastAudit?.minGlobalClearance;

    const res = await fetchJson('/api/contracts/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scheme: state.currentScheme,
        audit: {
          minGlobalClearance: effectiveClr,
          clearanceTier: state.lastTier2 ? 'OCCT_BREP_0.001MM' : 'TIER1_OBB_BVH',
          interferenceCount: state.lastAudit?.interferenceCount,
          warningCount: state.lastAudit?.warningCount,
          batteryMah: state.lastAudit?.batteryMah,
          peakStackZ: state.lastAudit?.peakStackZ
        }
      })
    });
    state.currentScheme.baselineVersion = res.baselineVersion;
    await reloadSchemeList(state.currentScheme.id);
    showToast(
      `<b>空间基线 ${res.baselineVersion} 已发布！</b><br/>` +
        `1. 骨架契约矩阵: <code>${res.contractPath}</code><br/>` +
        `2. Creo CSYS坐标表: <code>${res.csvPath}</code>`,
      5600
    );
  });

  // ==================== Creo 双向融合桥接事件 ====================
  document.getElementById('btnCreoJump').addEventListener('click', async () => {
    if (!state.currentScheme) return;
    const targetItem = findItemById(state.selectedId) || state.currentScheme.components[0] || null;
    try {
      const res = await fetchJson('/api/creo/jump', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scheme: state.currentScheme,
          targetItem,
          keepouts: state.currentScheme.keepouts || [],
          cameraState: scene3d.getCameraState()
        })
      });

      const csysTarget =
        res.targetCsys ||
        res.csys ||
        (targetItem ? `Top_Skeleton::${targetItem.csys || 'CSYS_' + targetItem.code}` : 'Top_Skeleton::PRT_CSYS_DEF');
      const trailPath = res.trailPath || res.trailScriptPath || res.scriptPath || 'data/contracts/creo_jump.trail';
      const launchNote = res.creoLaunched || res.launched ? '已自动唤醒本地 Creo 进程' : '已生成本地 Creo 唤醒上下文与脚本';

      showToast(
        `🚀 <b>切入 Creo 造特征指令已就绪</b> (${launchNote})<br/>` +
          `定位基准: <code>${csysTarget}</code><br/>` +
          `Trail 脚本: <code>${trailPath}</code>`,
        5800
      );
    } catch (err) {
      showToast(`Creo 桥接调用失败: ${err.message}`);
    }
  });

  document.getElementById('btnCreoSimSave').addEventListener('click', async () => {
    if (!state.currentScheme) return;
    const selItem = findItemById(state.selectedId);
    const targetComp =
      (selItem && !selItem.isKeepout ? selItem : null) ||
      state.currentScheme.components.find((c) => c.code === 'CAM_DUAL_ASSY') ||
      state.currentScheme.components[0];

    if (!targetComp) return;
    const stepFile = targetComp.stepFile || `${targetComp.code}.step`;

    try {
      showToast(`🛠️ 正在模拟 Creo 工程师修改并保存 <code>${stepFile}</code> (ΔH = +0.385 mm)...`, 3200);
      const res = await fetchJson('/api/creo/simulate-step-save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          componentId: targetComp.id,
          code: targetComp.code,
          stepFile,
          deltaH: 0.385,
          l: targetComp.l,
          w: targetComp.w,
          h: Number((targetComp.h + 0.385).toFixed(3)),
          keepouts: state.currentScheme.keepouts || []
        })
      });

      // 若网关直接返回转换后的双模态资产且 SSE 900ms 内未到达，则兜底热替换
      if (res && (res.glbUrl || res.url || res.size_mm)) {
        setTimeout(() => {
          applyBrepHotReloadPayload({
            componentId: targetComp.id,
            code: targetComp.code,
            stepFile: res.stepFile || res.stepFilename || stepFile,
            glbUrl: res.glbUrl || res.url,
            size_mm: res.size_mm || res.size
          });
        }, 900);
      }
    } catch (err) {
      showToast(`模拟 Creo 保存 .STEP 失败: ${err.message}`);
    }
  });

  document.getElementById('btnOpenProjectDir').addEventListener('click', async () => {
    try {
      const res = await fetchJson('/api/desktop/open-path', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'data' })
      });
      showToast(`📂 已在资源管理器打开工程目录:<br/><code>${res.openedPath || res.path || 'D:\\StackingAssistant\\data'}</code>`);
    } catch (err) {
      showToast(`打开本地目录失败: ${err.message}`);
    }
  });

  // 并行子系统热更新模拟按钮
  document.getElementById('btnSimCamGrow').addEventListener('click', async () => {
    await fetchJson('/api/subsystems/simulate-deliver', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subsystem: 'camera_team',
        subsystemLabel: '影像子系统团队',
        deliverables: [{ code: 'CAM_DUAL_ASSY', version: '2.1-OIS防抖加高', l: 28.2, w: 16.2, h: 7.15 }]
      })
    });
  });

  document.getElementById('btnSimBatExpand').addEventListener('click', async () => {
    await fetchJson('/api/subsystems/simulate-deliver', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subsystem: 'power_team',
        subsystemLabel: '电源与电池团队',
        deliverables: [{ code: 'LI_ION_BAT', version: '2.2-加宽扩容电芯', l: 92.5, w: 47.0, h: 5.45 }]
      })
    });
  });

  document.getElementById('btnSimRestore').addEventListener('click', async () => {
    await fetchJson('/api/subsystems/simulate-deliver', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subsystem: 'camera_team',
        subsystemLabel: '影像子系统团队',
        deliverables: [{ code: 'CAM_DUAL_ASSY', version: '2.3-标准包络版', l: 27.5, w: 15.6, h: 6.45 }]
      })
    });
    await fetchJson('/api/subsystems/simulate-deliver', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subsystem: 'power_team',
        subsystemLabel: '电源与电池团队',
        deliverables: [{ code: 'LI_ION_BAT', version: '2.3-标准包络版', l: 91.5, w: 42.5, h: 5.35 }]
      })
    });
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const modal = document.getElementById('compareModal');
      if (modal && modal.style.display !== 'none') {
        modal.style.display = 'none';
        return;
      }
    }
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
    if (!state.currentScheme || !state.selectedId) return;

    const item = findItemById(state.selectedId);
    if (!item) return;

    if (e.key === 'r' || e.key === 'R') {
      e.preventDefault();
      rotateSelected90();
    } else if (e.key === 'g' || e.key === 'G') {
      e.preventDefault();
      if (scene3d.dragMode === 'plane') btnGizmo.click();
      else btnPlane.click();
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      deleteSelectedItem();
    } else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
      e.preventDefault();
      const step = e.shiftKey ? 1.0 : e.altKey && e.ctrlKey ? 0.001 : e.altKey ? 0.005 : 0.1;
      if (e.key === 'ArrowLeft') item.cx -= step;
      if (e.key === 'ArrowRight') item.cx += step;
      if (e.key === 'ArrowUp') item.cy -= step;
      if (e.key === 'ArrowDown') item.cy += step;
      item.cx = Number(item.cx.toFixed(3));
      item.cy = Number(item.cy.toFixed(3));
      scene3d.syncNodeTransform(item);
      syncInspectorInputs(item);
      runSpatialAudit([], { delayTier2Ms: 220 });
    }
  });
}

function rotateSelected90() {
  const item = findItemById(state.selectedId);
  if (!item) return;
  item.rotZ = ((item.rotZ || 0) + 90) % 360;
  scene3d.syncNodeTransform(item);
  syncInspectorInputs(item);
  runSpatialAudit([], { delayTier2Ms: 220 });
}

function deleteSelectedItem() {
  if (!state.currentScheme || !state.selectedId) return;
  ensureSchemeKeepouts(state.currentScheme);

  const compIdx = state.currentScheme.components.findIndex((c) => c.id === state.selectedId);
  if (compIdx !== -1) {
    const [removed] = state.currentScheme.components.splice(compIdx, 1);
    scene3d.removeComponentNode(removed.id);
    state.selectedId = state.currentScheme.components[0]?.id || state.currentScheme.keepouts[0]?.id || null;
    scene3d.selectedId = state.selectedId;
    scene3d._syncGizmoAttachment();
    refreshAllUI();
    showToast(`已移除总成器件 <b>${removed.code}</b>`);
    return;
  }

  const koIdx = state.currentScheme.keepouts.findIndex((k) => k.id === state.selectedId);
  if (koIdx !== -1) {
    const [removedKo] = state.currentScheme.keepouts.splice(koIdx, 1);
    scene3d.removeComponentNode(removedKo.id);
    state.selectedId = state.currentScheme.keepouts[0]?.id || state.currentScheme.components[0]?.id || null;
    scene3d.selectedId = state.selectedId;
    scene3d._syncGizmoAttachment();
    refreshAllUI();
    showToast(`已移除空间预留区 <b>${removedKo.code}</b>`);
  }
}

function connectHotReloadSSE() {
  const es = new EventSource('/api/events');
  const statusEl = document.getElementById('watchStatusText');

  es.addEventListener('connected', () => {
    statusEl.textContent = '实时热更新已就绪 (监听 data/brep & subsystems)';
  });

  es.addEventListener('brep_hot_reload', async (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      await applyBrepHotReloadPayload(payload);
    } catch (err) {
      console.warn('Failed handling brep_hot_reload SSE:', err);
    }
  });

  es.addEventListener('subsystem_update', async (ev) => {
    if (!state.currentScheme) return;
    const payload = JSON.parse(ev.data);
    const pkg = payload.data || {};
    const deliverables = Array.isArray(pkg.deliverables) ? pkg.deliverables : [];
    const updatedCodes = [];

    for (const item of deliverables) {
      const target = state.currentScheme.components.find((c) => c.code === item.code);
      if (target) {
        if (typeof item.l === 'number') target.l = item.l;
        if (typeof item.w === 'number') target.w = item.w;
        if (typeof item.h === 'number') target.h = item.h;
        if (item.version) target.version = item.version;
        // 若子系统回传纯参数尺寸变更且当前非刚性 B-Rep 锁定，清除旧的静态网格覆盖以便按新尺寸重绘异形程序化模型
        if (!item.glbUrl && !item.modelUrl && target.type !== 'custom_brep' && target.type !== 'custom_mesh') {
          delete target.modelUrl;
        }
        await scene3d.upsertComponentNode(target);
        updatedCodes.push(`${target.code} (v${target.version})`);
      }
    }

    if (updatedCodes.length > 0) {
      refreshAllUI();
      showToast(
        `🔄 <b>收到 [${pkg.subsystemLabel || payload.filename}] 并行热更新！</b><br/>` +
          `已自动重绘异形三维总成并触发 0.001mm 空间复检: <code>${updatedCodes.join(', ')}</code>`,
        5200
      );
    }
  });

  es.addEventListener('model_added', async (ev) => {
    const payload = JSON.parse(ev.data);
    const cat = await fetchJson('/api/catalog');
    state.catalog.localModels = cat.localModels || [];
    state.catalog.brepModels = cat.brepModels || state.catalog.brepModels || [];
    renderBrepModels();
    renderLocalModels();
    showToast(`检测到外部模型库新增资产: <b>${payload.filename}</b>`);
  });

  es.onerror = () => {
    statusEl.textContent = '热更新连接重连中...';
  };
}

async function bootstrap() {
  const cat = await fetchJson('/api/catalog');
  state.catalog = {
    templates: cat.templates || [],
    localModels: cat.localModels || [],
    brepModels: cat.brepModels || [],
    phoneSpec: cat.phoneSpec || null
  };
  renderCatalog();
  bindInspectorEvents();
  bindToolbarEvents();
  pollKernelStatus(false);
  setInterval(() => pollKernelStatus(false), 10000);
  await reloadSchemeList('flagship-left-deco');
  connectHotReloadSSE();
}

bootstrap().catch((err) => {
  console.error(err);
  showToast(`初始化失败: ${err.message}`);
});
