// app.js - StackingAssistant Desktop v3.1 主控逻辑
// 融合：类Creo层级模型树(聚焦/孤立)、6大子系统分类资产导入中心、堆叠齐套清单模板核查、高清晰度分栏看板与 OCCT 0.001mm 双级精算
import { StackingScene3D } from './scene3d.js';
import { LiveSection2D } from './section2d.js';
import {
  evaluateAssembly,
  getWorldOpticalCenter,
  setPoseFromOpticalCenter
} from './spatialEngine.js';
import { createKeepoutData, getKeepoutKindMeta } from './keepoutVisualizer.js';
import {
  inferDomainCategory,
  evaluateStackingBom,
  renderCreoModelTree,
  renderCategorizedAssetHub,
  renderStackingBomChecklist
} from './uiPanels.js';

const state = {
  catalog: { templates: [], localModels: [], brepModels: [], phoneSpec: null },
  bomStore: { defaultTemplateId: 'flagship-bar-10', templates: [] },
  activeBomTemplateId: 'flagship-bar-10',
  lastBomAudit: null,

  projects: [],
  currentProjectId: 'proj_flagship_2026',
  pendingNewProjectSkeleton: null,
  schemes: [],
  currentScheme: null,
  selectedId: null,
  lastAudit: null,
  lastTier2: null,
  isDragging: false,
  kernelOnline: true,
  sectionAxis: 'y',
  sectionPos: 61.0,
  clip3dEnabled: false,

  // UI 分栏与模型树状态
  leftTab: 'tree', // 'tree' | 'assets' | 'bom'
  rightTab: 'props', // 'props' | 'audit' | 'creo'
  treeUiState: {
    search: '',
    abnormalOnly: false,
    collapsedGroups: new Set(),
    expandedParts: new Set(),
    showChassis: true,
    showDisplay: true
  },
  assetFilterState: {
    source: 'standard',
    category: 'all',
    search: ''
  }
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
    .slice(0, 14);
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

// 左右工作面板页签切换
function switchLeftTab(tabName) {
  state.leftTab = tabName;
  document.querySelectorAll('#leftTabStrip .panel-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.leftTab === tabName);
  });
  document.getElementById('leftPaneTree').classList.toggle('active', tabName === 'tree');
  document.getElementById('leftPaneAssets').classList.toggle('active', tabName === 'assets');
  document.getElementById('leftPaneBom').classList.toggle('active', tabName === 'bom');
}

function switchRightTab(tabName) {
  state.rightTab = tabName;
  document.querySelectorAll('#rightTabStrip .panel-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.rightTab === tabName);
  });
  document.getElementById('rightPaneProps').classList.toggle('active', tabName === 'props');
  document.getElementById('rightPaneAudit').classList.toggle('active', tabName === 'audit');
  document.getElementById('rightPaneCreo').classList.toggle('active', tabName === 'creo');
  document.getElementById('rightPaneId')?.classList.toggle('active', tabName === 'id');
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
  },
  onPickSurfaceAnchor: async ({ x, y, z }) => {
    if (!state.currentScheme) return;
    if (!state.currentScheme.idConstraint) {
      state.currentScheme.idConstraint = {
        mode: 'custom_id',
        label: '自定义 ID 曲面孔位约束',
        zoneWalls: {
          backCover: state.currentScheme.phoneSpec.backCoverThickness || 0.7,
          decoDome: 0.45,
          sideFrame: state.currentScheme.phoneSpec.wallThickness || 1.6,
          frontScreen: state.currentScheme.phoneSpec.screenStackThickness || 1.1
        },
        opticalAnchors: [],
        keySplines: []
      };
    }
    const idC = state.currentScheme.idConstraint;
    if (!Array.isArray(idC.opticalAnchors)) idC.opticalAnchors = [];
    const idx = idC.opticalAnchors.length + 1;
    const newAnc = {
      id: `anc_custom_${Date.now().toString(36)}`,
      role: 'custom_optical',
      label: `曲面标定孔位 #${idx}`,
      x: Number(x.toFixed(3)),
      y: Number(y.toFixed(3)),
      radius: 4.8,
      boundCode: null,
      custom: true
    };
    idC.opticalAnchors.push(newAnc);
    scene3d.setPickAnchorMode(false);
    const btnPick = document.getElementById('btnPickIdAnchor');
    if (btnPick) {
      btnPick.classList.remove('active');
      btnPick.textContent = '📍 拾取曲面标定孔位';
    }
    await scene3d.loadIdConstraint(state.currentScheme.phoneSpec, idC);
    runSpatialAudit();
    showToast(`📍 已标定 ID 光学孔位: <b>${newAnc.label}</b> (${newAnc.x.toFixed(2)}, ${newAnc.y.toFixed(2)}, Z=${z.toFixed(2)} mm)`);
  }
});

const section2d = new LiveSection2D(document.getElementById('sectionCanvas'), (id) => {
  scene3d.selectComponent(id);
});

// ==================== 1. Tier-1 (<2ms) + Tier-2 (OCCT B-Rep 0.001mm) 双级间隙检查 ====================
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
    elClr.style.color = valueMm < 0 ? '#dc2626' : valueMm < 0.18 ? '#b45309' : '#007a3d';
    badge.className = 'tier-badge tier-2';
    badge.textContent = `B-Rep ${Number(elapsedMs || 0).toFixed(1)}ms`;
  } else {
    elClr.textContent = `~${valueMm.toFixed(2)} mm`;
    elClr.style.color = valueMm < 0 ? '#dc2626' : valueMm < 0.2 ? '#b45309' : '#007a3d';
    badge.className = 'tier-badge tier-1';
    badge.textContent = 'Tier-1 粗筛';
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
          <td style="color:${col};">~${t1.toFixed(2)}</td>
          <td style="color:#64748b;">计算中...</td>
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
      const valCol = isHit ? '#dc2626' : exact < 0.18 ? '#b45309' : '#007a3d';
      const sign = exact >= 0 ? '+' : '';
      return `
        <tr class="${isActive ? 'active-pair' : ''}" data-pair-id="${r.pairId || ''}" data-a-id="${r.aId || ''}">
          <td title="${r.aCode || r.aId} ↔ ${r.bCode || r.bId}">${aLbl} ↔ ${bLbl}</td>
          <td style="color:#94a3b8;">~${t1.toFixed(2)}</td>
          <td style="color:${valCol};font-weight:700;">${sign}${exact.toFixed(3)} mm</td>
        </tr>`;
    })
    .join('');

  tbody.querySelectorAll('tr[data-pair-id]').forEach((tr) => {
    tr.addEventListener('click', () => {
      const pairId = tr.dataset.pairId;
      const aId = tr.dataset.aId;
      if (state.lastTier2) state.lastTier2.highlightPairId = pairId;
      if (aId && findItemById(aId)) {
        state.selectedId = aId;
        scene3d.selectedId = aId;
        scene3d._syncGizmoAttachment();
        scene3d.focusItems([aId]);
        syncInspectorInputs(findItemById(aId));
        refreshModelTree();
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
    if (!data || data.ok === false) throw new Error(data?.error || 'OCCT 侧车未就绪');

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
    const minExact =
      typeof data.minExactClearance_mm === 'number'
        ? data.minExactClearance_mm
        : results.length > 0
        ? Math.min(...results.map((r) => r.exactClearance_mm))
        : state.lastAudit.minGlobalClearance;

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
          `已复核 ${results.length} 对高风险邻接对，最小真值: <b>${minExact >= 0 ? '+' : ''}${minExact.toFixed(3)} mm</b>`
      );
    }
  } catch (err) {
    if (seq !== tier2ReqSeq) return;
    if (noteEl) noteEl.textContent = 'Tier-1 模式 (OCCT 待机)';
    renderTier2CandidatePreview(pairs, 'Tier-1 粗筛值');
    if (showSuccessToast) {
      showToast(`OCCT B-Rep 精检暂不可用: ${err.message}`);
    }
  }
}

// ==================== 2. 全局空间审计 + 堆叠齐套清单核查 + 模型树同步 ====================
function getActiveBomTemplate() {
  const list = state.bomStore.templates || [];
  return list.find((t) => t.id === state.activeBomTemplateId) || list[0] || null;
}

function refreshBomAuditUI() {
  if (!state.currentScheme) return;
  const tpl = getActiveBomTemplate();
  if (!tpl) return;

  const bomAudit = evaluateStackingBom(state.currentScheme, tpl);
  state.lastBomAudit = bomAudit;

  // 左上页签徽标 & 右上摘要卡片同步
  const tabBadge = document.getElementById('bomTabBadge');
  const kpiBom = document.getElementById('kpiBomStatus');
  const ratioText = `${bomAudit.requiredMatched}/${bomAudit.requiredTotal}`;

  if (bomAudit.isComplete) {
    tabBadge.textContent = ratioText;
    tabBadge.className = 'tab-pill pill-ok';
    kpiBom.textContent = `${ratioText} 齐套 ✓`;
    kpiBom.style.color = '#10b981';
  } else {
    tabBadge.textContent = `缺${bomAudit.missingRequiredCount}`;
    tabBadge.className = 'tab-pill pill-err';
    kpiBom.textContent = `${ratioText} 缺 ${bomAudit.missingRequiredCount} 项 ⚠️`;
    kpiBom.style.color = '#ef4444';
  }

  document.getElementById('bomDescText').textContent = tpl.description || '';
  document.getElementById('bomProgressText').textContent =
    `必选模组齐套度: ${ratioText} (${bomAudit.completionPct}%)`;

  const fillEl = document.getElementById('bomProgressBarFill');
  fillEl.style.width = `${bomAudit.completionPct}%`;
  fillEl.style.background = bomAudit.isComplete
    ? 'linear-gradient(90deg, #10b981, #22d3ee)'
    : 'linear-gradient(90deg, #ef4444, #f59e0b)';

  const btnFillAll = document.getElementById('btnFillAllMissing');
  btnFillAll.style.display = bomAudit.missingRequiredCount > 0 ? 'inline-flex' : 'none';

  renderStackingBomChecklist(document.getElementById('bomChecklistContainer'), bomAudit, {
    onSelectMatchedItem: (id) => {
      scene3d.selectComponent(id);
      scene3d.focusItems([id]);
    },
    onQuickFillMissingRule: async (rule) => {
      await quickFillBomRule(rule);
    }
  });
}

async function quickFillBomRule(rule) {
  if (!state.currentScheme || !rule) return;

  if (rule.isKeepout) {
    ensureSchemeKeepouts(state.currentScheme);
    const kind = rule.keepoutKind || 'midframe_cutout';
    const anchor =
      kind === 'midframe_cutout'
        ? state.currentScheme.components.find((c) => String(c.type).startsWith('cam'))
        : null;
    const newKo = createKeepoutData(kind, state.currentScheme.phoneSpec, state.currentScheme.keepouts, anchor);
    state.currentScheme.keepouts.push(newKo);
    scene3d.upsertKeepoutNode(newKo);
    scene3d.selectComponent(newKo.id);
    scene3d.focusItems([newKo.id]);
    runSpatialAudit();
    showToast(`✅ 已按清单补齐空间预留: <b>${newKo.name}</b>`);
    return;
  }

  if (rule.defaultBrepFile) {
    await loadBrepCatalogModelToScene(rule.defaultBrepFile);
    return;
  }

  const tpl =
    (state.catalog.templates || []).find((t) => t.type === rule.defaultTemplateType) ||
    (state.catalog.templates || []).find((t) => t.roleKey === rule.roleKey);

  if (tpl) {
    await instantiateStandardTemplate(tpl, true);
  } else {
    showToast(`请从器件库手动拖入匹配 [${rule.label}] 的模型`);
  }
}

function refreshModelTree() {
  if (!state.currentScheme) return;
  const comps = state.currentScheme.components || [];
  const keepouts = state.currentScheme.keepouts || [];
  document.getElementById('partCountBadge').textContent = String(comps.length + keepouts.length);

  const isoBanner = document.getElementById('isolateBanner');
  isoBanner.style.display = scene3d.isolatedIds ? 'flex' : 'none';

  renderCreoModelTree(document.getElementById('assemblyTree'), {
    scheme: state.currentScheme,
    audit: state.lastAudit,
    selectedId: state.selectedId,
    isolatedIds: scene3d.isolatedIds,
    treeUiState: state.treeUiState,
    onSelectPart: (id) => {
      scene3d.selectComponent(id);
    },
    onTogglePartVis: (id) => {
      const it = findItemById(id);
      if (it) {
        it.visible = it.visible === false;
        scene3d.syncNodeTransform(it);
        runSpatialAudit();
      }
    },
    onToggleGroupVis: (items) => {
      const allVis = items.every((x) => x.visible !== false);
      for (const it of items) {
        it.visible = !allVis;
        scene3d.syncNodeTransform(it);
      }
      runSpatialAudit();
    },
    onFocusIds: (ids) => {
      scene3d.focusItems(ids);
    },
    onToggleIsolateIds: (ids) => {
      const cur = scene3d.isolatedIds;
      const isSame =
        cur && cur.size === ids.length && ids.every((x) => cur.has(x));
      scene3d.setIsolatedIds(isSame ? null : ids);
      syncIsolateButtonState();
      refreshModelTree();
    },
    onToggleChassis: () => {
      state.treeUiState.showChassis = !state.treeUiState.showChassis;
      scene3d.setChassisVisible(state.treeUiState.showChassis);
      const btnIdSurf = document.getElementById('btnIdSurfaceToggle');
      if (btnIdSurf) {
        btnIdSurf.classList.toggle('active', state.treeUiState.showChassis);
        btnIdSurf.textContent = `ID外壳: ${state.treeUiState.showChassis ? '显' : '隐'}`;
      }
      refreshModelTree();
    },
    onToggleDisplay: () => {
      document.getElementById('btnDisplayToggle').click();
    },
    onImportProjectSkeleton: () => {
      document.getElementById('fileTreeImportSkeleton')?.click();
    },
    onGenerateMidframe: async () => {
      if (!state.currentScheme) return;
      const mfMeta = scene3d.loadGeneratedMidframe({ generated: true, visible: true });
      state.currentScheme.midframe = {
        generated: true,
        visible: true,
        generatedAt: new Date().toISOString(),
        pocketCount: mfMeta?.pocketCount || 0,
        decoRing: Boolean(mfMeta?.decoRing),
        sourceMode: 'auto_from_layout'
      };
      await fetchJson('/api/schemes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(state.currentScheme)
      });
      refreshModelTree();
      showToast(
        `🔩 <b>MID_HOUSING.prt 已基于当前布局生成</b>！<br/>` +
          `含外圈金属中框（${mfMeta?.antennaBreakCount || 4} 处天线断点）与内部承载框架（${mfMeta?.pocketCount || 0} 个避让槽）。`,
        4500
      );
    },
    onToggleMidframeVis: () => {
      if (!state.currentScheme?.midframe) return;
      const next = state.currentScheme.midframe.visible === false;
      state.currentScheme.midframe.visible = next;
      scene3d.setMidframeVisible(next);
      refreshModelTree();
    }
  });
}

function syncIsolateButtonState() {
  const btnIso = document.getElementById('btnInspIsolate');
  if (!btnIso) return;
  const isSelIso =
    scene3d.isolatedIds &&
    state.selectedId &&
    scene3d.isolatedIds.size === 1 &&
    scene3d.isolatedIds.has(state.selectedId);
  btnIso.classList.toggle('active', Boolean(isSelIso));
  btnIso.textContent = isSelIso ? '🔍 退出孤立' : '🔍 孤立';
}

function syncOpticalAnchorBindings() {
  const idC = state.currentScheme?.idConstraint;
  if (!idC || !Array.isArray(idC.opticalAnchors)) return;
  const cams = (state.currentScheme.components || []).filter(
    (c) => c && c.visible !== false && (c.opticalOffset || String(c.type || '').startsWith('cam_'))
  );

  for (const anc of idC.opticalAnchors) {
    let matchedCode = null;
    let bestDist = 0.501;
    for (const cam of cams) {
      const { optX, optY } = getWorldOpticalCenter(cam);
      const d = Math.hypot(optX - anc.x, optY - anc.y);
      if (d <= 0.5 && d < bestDist) {
        bestDist = d;
        matchedCode = cam.code;
      }
    }
    anc.boundCode = matchedCode;
  }
}

function refreshIdConstraintPanel() {
  const idC = state.currentScheme?.idConstraint || null;
  const badge = document.getElementById('idModeBadge');
  const labelEl = document.getElementById('idConstraintLabel');
  const countBadge = document.getElementById('idAnchorCountBadge');
  const listEl = document.getElementById('idAnchorList');
  if (!badge || !labelEl || !listEl) return;

  if (!idC) {
    badge.textContent = '未启用';
    badge.className = 'modality-badge';
    labelEl.textContent = '当前方案未配置 ID 曲面约束 (可切换至 Mate60 星环方案或导入外部 ID .STEP)';
    if (countBadge) countBadge.textContent = '0 锚点';
    listEl.innerHTML = `<div class="empty-hint" style="padding:12px 8px;">暂无光学孔位锚点</div>`;
    return;
  }

  badge.textContent = idC.surfaceUrl ? '外部ID曲面' : 'Mate60四曲星环';
  badge.className = 'modality-badge';
  labelEl.textContent = idC.label || (idC.stepFile ? `已导入: ${idC.stepFile}` : '参数化四曲星环 ID 约束');

  const zw = idC.zoneWalls || {};
  setInputIfUnfocused('inpWallBack', Number(zw.backCover ?? 0.7).toFixed(3));
  setInputIfUnfocused('inpWallDeco', Number(zw.decoDome ?? 0.45).toFixed(3));
  setInputIfUnfocused('inpWallSide', Number(zw.sideFrame ?? 1.6).toFixed(3));
  setInputIfUnfocused('inpWallFront', Number(zw.frontScreen ?? 1.1).toFixed(3));

  const anchors = idC.opticalAnchors || [];
  if (countBadge) countBadge.textContent = `${anchors.length} 锚点`;

  if (anchors.length === 0) {
    listEl.innerHTML = `<div class="empty-hint" style="padding:12px 8px;">点击上方“拾取曲面标定孔位”在 3D 曲面点选标定</div>`;
    return;
  }

  listEl.innerHTML = anchors
    .map((anc) => {
      const boundHtml = anc.boundCode
        ? `<span style="color:#10b981;font-family:monospace;">🔒 ${anc.boundCode}</span>`
        : `<span style="color:#64748b;">未绑定</span>`;
      const delBtn = anc.custom
        ? `<button type="button" class="btn btn-xs btn-danger-outline btn-del-anchor" data-anc-id="${anc.id}" title="删除自定义锚点">✕</button>`
        : '';
      return `
        <div class="issue-item ${anc.boundCode ? '' : 'warn'}" data-anc-focus="${anc.id}" style="cursor:pointer;display:flex;justify-content:space-between;align-items:center;gap:6px;">
          <div style="min-width:0;">
            <div style="font-weight:600;">${anc.label || anc.id}</div>
            <div style="color:#94a3b8;font-family:monospace;font-size:11px;margin-top:2px;">
              (${Number(anc.x).toFixed(1)}, ${Number(anc.y).toFixed(1)}) R${Number(anc.radius || 5).toFixed(1)} · ${boundHtml}
            </div>
          </div>
          ${delBtn}
        </div>`;
    })
    .join('');

  listEl.querySelectorAll('[data-anc-focus]').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.btn-del-anchor')) return;
      const anc = anchors.find((a) => a.id === row.dataset.ancFocus);
      if (!anc) return;
      const boundComp = anc.boundCode
        ? state.currentScheme.components.find((c) => c.code === anc.boundCode)
        : null;
      if (boundComp) {
        scene3d.selectComponent(boundComp.id);
        scene3d.focusItems([boundComp.id]);
      } else {
        const p = scene3d.cadToScene(anc.x, anc.y, state.currentScheme.phoneSpec.thickness);
        scene3d.orbit.target.set(p.x, p.y, p.z);
        scene3d.orbit.update();
      }
    });
  });

  listEl.querySelectorAll('.btn-del-anchor').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const idx = anchors.findIndex((a) => a.id === btn.dataset.ancId);
      if (idx !== -1) {
        anchors.splice(idx, 1);
        await scene3d.loadIdConstraint(state.currentScheme.phoneSpec, idC);
        runSpatialAudit();
      }
    });
  });
}

function runSpatialAudit(snapGuides = [], options = {}) {
  if (!state.currentScheme) return;
  ensureSchemeKeepouts(state.currentScheme);
  syncOpticalAnchorBindings();
  const { components, phoneSpec, keepouts } = state.currentScheme;
  const idConstraint = state.currentScheme.idConstraint || null;

  const audit = evaluateAssembly(
    components,
    phoneSpec,
    (idA, idB) => scene3d.evaluateMeshBvhPair(idA, idB),
    keepouts,
    idConstraint,
    idConstraint?.surfaceUrl ? (compId) => scene3d.evaluateIdSurfaceBvh(compId) : null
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
      options.tier1Only ? `Tier-1 剪枝 (${audit.tier1ElapsedMs}ms)` : '等待 B-Rep 精算...'
    );
    if (!options.tier1Only) {
      scheduleTier2Check(options.delayTier2Ms ?? 220);
    }
  }

  section2d.updateState({
    axis: state.sectionAxis,
    cutPos: state.sectionPos,
    phoneSpec,
    idConstraint,
    components,
    keepouts,
    selectedId: state.selectedId,
    statusMap: audit.componentStatus
  });
  refreshIdConstraintPanel();

  document.getElementById('kpiBattery').textContent = `${audit.batteryMah} mAh`;
  document.getElementById('kpiUtil').textContent = `${audit.spaceUtilization.toFixed(1)}%`;
  document.getElementById('kpiPeakZ').textContent = `${audit.peakStackZ.toFixed(2)}mm`;

  // 同步更新堆叠清单齐套状态
  refreshBomAuditUI();

  // 更新净空审计页签徽标与列表
  const summaryBadge = document.getElementById('issueSummaryBadge');
  const auditTabBadge = document.getElementById('auditTabBadge');

  if (audit.interferenceCount > 0) {
    summaryBadge.textContent = `${audit.interferenceCount} 干涉 / ${audit.warningCount} 预警`;
    summaryBadge.style.color = '#ef4444';
    auditTabBadge.textContent = `${audit.interferenceCount}干涉`;
    auditTabBadge.className = 'tab-pill pill-err';
  } else if (audit.warningCount > 0) {
    summaryBadge.textContent = `0 干涉 / ${audit.warningCount} 预警`;
    summaryBadge.style.color = '#f59e0b';
    auditTabBadge.textContent = `${audit.warningCount}预警`;
    auditTabBadge.className = 'tab-pill pill-warn';
  } else {
    summaryBadge.textContent = '全部安全通过 ✓';
    summaryBadge.style.color = '#10b981';
    auditTabBadge.textContent = '✓';
    auditTabBadge.className = 'tab-pill pill-ok';
  }

  const issueList = document.getElementById('issueList');
  const extraMissingIssues = (state.lastBomAudit?.missingRequiredRules || []).map((r) => ({
    level: 'warn',
    title: `堆叠清单缺失必选模组: ${r.label}`,
    detail: '可切换至左侧 [堆叠清单] 页签一键补齐该核心模组'
  }));
  const combinedIssues = [...audit.issues, ...extraMissingIssues];

  if (combinedIssues.length === 0) {
    issueList.innerHTML = `<div class="issue-item" style="border-left-color:#10b981;color:#94a3b8;">异形器件各子结构、排线、预留区与中框 R 角净空均安全，且必选模组齐套</div>`;
  } else {
    issueList.innerHTML = combinedIssues
      .map(
        (it) => `
        <div class="issue-item ${it.level}">
          <div style="font-weight:600;">${it.title}</div>
          <div style="color:#94a3b8;margin-top:2px;">${it.detail}</div>
        </div>`
      )
      .join('');
  }

  refreshModelTree();
}

// ==================== 3. 内核状态 & 分类器件与双模态资产导入 ====================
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

function refreshAssetHub() {
  renderCategorizedAssetHub(document.getElementById('categorizedAssetsContainer'), {
    catalog: state.catalog,
    assetFilterState: state.assetFilterState,
    onAddStandardTemplate: async (tpl) => {
      await instantiateStandardTemplate(tpl, false);
    },
    onLoadBrepModel: async (brepItem) => {
      await loadBrepCatalogModelToScene(brepItem);
    },
    onLoadLocalMesh: async (meshItem) => {
      await addExternalModelToScene(meshItem.filename, meshItem.url);
    }
  });
}

async function instantiateStandardTemplate(tpl, useRecommendedPos = false) {
  if (!tpl || !state.currentScheme) return;
  const count = state.currentScheme.components.filter((c) => c.type === tpl.type).length + 1;
  const suffix = count > 1 ? `_${count}` : '';
  const cx = useRecommendedPos && typeof tpl.defaultCx === 'number'
    ? tpl.defaultCx
    : Number((state.currentScheme.phoneSpec.length / 2).toFixed(3));
  const cy = useRecommendedPos && typeof tpl.defaultCy === 'number'
    ? tpl.defaultCy
    : Number((state.currentScheme.phoneSpec.width / 2).toFixed(3));

  const newComp = {
    ...JSON.parse(JSON.stringify(tpl)),
    id: `inst_${tpl.type}_${Date.now().toString(36)}`,
    code: `${tpl.code}${suffix}`,
    stepFile: tpl.stepFile || `${tpl.code}.step`,
    csys: `${tpl.csys}${suffix}`,
    cx,
    cy,
    rotZ: 0,
    version: '3.1'
  };
  state.currentScheme.components.push(newComp);
  await scene3d.upsertComponentNode(newComp);
  scene3d.selectComponent(newComp.id);
  scene3d.focusItems([newComp.id]);
  runSpatialAudit();
  showToast(`✅ 已放入总成器件 <b>${newComp.name} (${newComp.code})</b>`);
}

async function loadBrepCatalogModelToScene(item) {
  if (!state.currentScheme || !item) return;
  const stepFilename =
    typeof item === 'string'
      ? item
      : item.stepFilename || item.stepFile || item.filename || item.name;
  if (!stepFilename) return;

  try {
    const imported = await fetchJson('/api/step/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: stepFilename, stepFile: stepFilename })
    });
    const modelUrl = imported.url || imported.glbUrl || imported.modelUrl;
    const sizeMm = imported.size_mm || imported.size || null;
    const triangles = imported.triangles ?? imported.triangleCount ?? null;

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
    domainCategory: inferDomainCategory(stepFilename),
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
    version: '3.1-BRep'
  };

  state.currentScheme.components.push(newComp);
  await scene3d.upsertComponentNode(newComp);
  scene3d.selectComponent(newComp.id);
  scene3d.focusItems([newComp.id]);
  runSpatialAudit();

  const triNote = triangles != null ? ` · 离散三角面 <b>${triangles}</b> 个` : '';
  showToast(
    `✅ <b>双模态 B-Rep 零件已载入</b>: <code>${stepFilename}</code><br/>` +
      `精确包络: <b>${l.toFixed(3)} × ${w.toFixed(3)} × ${h.toFixed(3)} mm</b>${triNote}`,
    5200
  );
}

async function addExternalModelToScene(filename, url) {
  if (!state.currentScheme) return;
  try {
    const rec = await scene3d.loadExternalGeometry(url);
    const baseCode = filename.replace(/\.(stl|glb|gltf)$/i, '').toUpperCase().slice(0, 16);
    const newComp = {
      id: `inst_mesh_${Date.now().toString(36)}`,
      type: 'custom_mesh',
      name: filename,
      code: baseCode,
      domainCategory: inferDomainCategory(filename),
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
      version: '3.1'
    };
    state.currentScheme.components.push(newComp);
    await scene3d.upsertComponentNode(newComp);
    scene3d.selectComponent(newComp.id);
    scene3d.focusItems([newComp.id]);
    runSpatialAudit();
    showToast(`已载入轻量化网格 <b>${filename}</b> (${rec.size.l.toFixed(2)}×${rec.size.w.toFixed(2)}×${rec.size.h.toFixed(2)}mm)`);
  } catch (err) {
    showToast(`加载模型失败: ${err.message}`);
  }
}

async function handleUploadedCadFile(file) {
  if (!file) return;
  const isBrepFile = /\.(step|stp|iges|igs|brep)$/i.test(file.name);
  const buf = await file.arrayBuffer();

  if (isBrepFile) {
    showToast(`⚙️ 正在通过 OpenCASCADE B-Rep 内核解析 <b>${file.name}</b>...`, 3000);
    const res = await fetch(`/api/step/upload?filename=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      body: buf
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'STEP 上传解析失败');

    const cat = await fetchJson('/api/catalog');
    state.catalog.localModels = cat.localModels || [];
    state.catalog.brepModels = cat.brepModels || [];
    refreshAssetHub();

    await instantiateDualModalityBrepComponent({
      stepFilename: data.stepFilename || file.name,
      modelUrl: data.url || data.glbUrl,
      sizeMm: data.size_mm || null,
      triangles: data.triangles ?? null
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
    refreshAssetHub();
    await addExternalModelToScene(data.filename, data.url);
  }
}

// ==================== 4. 0.001mm 属性面板同步 ====================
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
  formEl.style.display = 'flex';

  const isKo = Boolean(item.isKeepout);
  delBtn.textContent = isKo ? '删除预留' : '删除';
  lblH.textContent = isKo ? '槽深 / 净高 H (mm)' : '总厚 H (mm)';

  document.getElementById('inspName').textContent = item.name || item.code;
  document.getElementById('inspCsys').textContent = `Top_Skel::${item.csys || 'CSYS_' + item.code}`;
  syncIsolateButtonState();

  if (isKo) {
    const meta = getKeepoutKindMeta(item.kind);
    modBadge.style.display = 'inline-block';
    modBadge.className = 'modality-badge ko-badge';
    modBadge.textContent = meta.shortTag;
    koRow.style.display = 'block';
    marginWrap.style.opacity = '0.45';
    const selKind = document.getElementById('inpKeepoutKind');
    if (selKind && document.activeElement !== selKind) selKind.value = meta.kind;
    const vol = (Number(item.l) || 0) * (Number(item.w) || 0) * (Number(item.h) || 0);
    document.getElementById('keepoutVolumeReadout').textContent =
      `预留体积: ${vol.toFixed(3)} mm³ · 深度/净高: ${Number(item.h).toFixed(3)} mm`;
  } else {
    koRow.style.display = 'none';
    marginWrap.style.opacity = '1';
    if (item.stepFile) {
      modBadge.style.display = 'inline-block';
      modBadge.className = 'modality-badge';
      modBadge.textContent = item.modelUrl ? 'B-Rep+GLB' : 'B-Rep';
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
  document.getElementById('baselineBadge').textContent = state.currentScheme.baselineVersion || 'v3.1';
  syncInspectorInputs(findItemById(state.selectedId));
  runSpatialAudit();
}

async function loadSchemeById(id) {
  const scheme = await fetchJson(`/api/schemes/${encodeURIComponent(id)}`);
  ensureSchemeKeepouts(scheme);
  if (!scheme.idConstraint) {
    const proj = getCurrentProject();
    if (proj?.topSkeleton?.idConstraint) {
      scheme.idConstraint = JSON.parse(JSON.stringify(proj.topSkeleton.idConstraint));
    }
  }
  state.currentScheme = scheme;
  state.selectedId = scheme.components[0]?.id || scheme.keepouts[0]?.id || null;
  state.lastTier2 = null;
  scene3d.setIsolatedIds(null);
  scene3d.setPickAnchorMode(false);
  const btnPick = document.getElementById('btnPickIdAnchor');
  if (btnPick) {
    btnPick.classList.remove('active');
    btnPick.textContent = '📍 拾取曲面标定孔位';
  }
  await scene3d.loadScheme(scheme.phoneSpec, scheme.components, scheme.keepouts, scheme.idConstraint || null);
  scene3d.setChassisVisible(state.treeUiState.showChassis);
  scene3d.loadGeneratedMidframe(scheme.midframe || null);
  scene3d.selectedId = state.selectedId;
  scene3d._syncGizmoAttachment();
  refreshAllUI();
}

function buildPresetTopSkeleton(presetKey) {
  if (presetKey === 'preset_mate60') {
    const phoneSpec = {
      length: 163.6,
      width: 79.0,
      thickness: 8.1,
      wallThickness: 1.6,
      cornerRadius: 12.5,
      backCoverThickness: 0.7,
      screenStackThickness: 1.1
    };
    return {
      sourceType: 'preset',
      sourceFile: 'MATE60_STAR_RING_SKEL',
      label: 'Mate60 星环四曲 ID 骨架 (163.6×79×8.1mm)',
      phoneSpec,
      idConstraint: {
        mode: 'parametric_mate60',
        label: 'Mate60 四曲后盖 + 星环 Deco 约束',
        surfaceUrl: null,
        stepFile: null,
        zoneWalls: { backCover: 0.7, decoDome: 0.45, sideFrame: 1.6, frontScreen: 1.1 },
        decoSpec: {
          cx: 33.5,
          cy: 39.5,
          outerRadius: 25.0,
          innerIslandRadius: 12.5,
          domeExtraHeight: 2.45,
          stepTransitionWidth: 3.0
        },
        backCurveSpec: {
          edgeDropZ: 1.85,
          edgeSpan: 13.5,
          frontEdgeDropZ: 0.85
        },
        opticalAnchors: [
          { id: 'anc_main', role: 'rear_camera', label: '星环主摄孔位', x: 23.0, y: 29.0, radius: 6.4, boundCode: null },
          { id: 'anc_tele', role: 'tele_camera', label: '星环潜望长焦孔位', x: 43.0, y: 30.5, radius: 5.8, boundCode: null },
          { id: 'anc_ultra', role: 'ultra_camera', label: '星环超广角孔位', x: 23.5, y: 49.5, radius: 5.2, boundCode: null },
          { id: 'anc_flash', role: 'flash_sensor', label: '星环闪光/激光孔位', x: 43.0, y: 48.5, radius: 3.5, boundCode: null }
        ],
        keySplines: [
          { id: 'sp_deco_outer', kind: 'deco_outer', label: '星环外轮廓样条 (R25.0)', cx: 33.5, cy: 39.5, radius: 25.0, z: 10.55 },
          { id: 'sp_deco_inner', kind: 'deco_inner', label: '星环内岛分割样条 (R12.5)', cx: 33.5, cy: 39.5, radius: 12.5, z: 10.55 },
          { id: 'sp_ant_top', kind: 'antenna_break', label: '顶部天线断点样条', x: 16.0, y1: 0.5, y2: 78.5, z: 4.05 },
          { id: 'sp_ant_btm', kind: 'antenna_break', label: '底部天线断点样条', x: 147.6, y1: 0.5, y2: 78.5, z: 4.05 }
        ]
      }
    };
  }
  const phoneSpec = {
    length: 158.0,
    width: 75.0,
    thickness: 7.9,
    wallThickness: 1.6,
    cornerRadius: 10.5,
    backCoverThickness: 0.7,
    screenStackThickness: 1.1
  };
  return {
    sourceType: 'preset',
    sourceFile: 'BAR_STANDARD_SKEL',
    label: '标准直板 ID 基准骨架 (158×75×7.9mm)',
    phoneSpec,
    idConstraint: null
  };
}

async function parseTopSkeletonFile(file) {
  const isJson = /\.json$/i.test(file.name);
  if (isJson) {
    const txt = await file.text();
    const parsed = JSON.parse(txt);
    const phoneSpec = parsed.phoneSpec || {
      length: Number(parsed.length) || 158.0,
      width: Number(parsed.width) || 75.0,
      thickness: Number(parsed.thickness) || 7.9,
      wallThickness: Number(parsed.wallThickness) || 1.6,
      cornerRadius: Number(parsed.cornerRadius) || 10.5,
      backCoverThickness: 0.7,
      screenStackThickness: 1.1
    };
    return {
      sourceType: 'imported_json',
      sourceFile: file.name,
      label: parsed.label || `导入骨架 JSON: ${file.name}`,
      phoneSpec,
      idConstraint: parsed.idConstraint || null,
      keepouts: Array.isArray(parsed.keepouts) ? parsed.keepouts : []
    };
  }

  const buf = await file.arrayBuffer();
  const res = await fetch(`/api/id-constraint/upload?filename=${encodeURIComponent(file.name)}`, {
    method: 'POST',
    body: buf
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Top Skeleton STEP 解析失败');

  const L = Number(data.size_mm?.l) || 160.0;
  const W = Number(data.size_mm?.w) || 76.0;
  const rawH = Number(data.size_mm?.h) || 8.0;
  const H = rawH < 5.0 ? 8.1 : rawH;
  const phoneSpec = {
    length: Number(L.toFixed(2)),
    width: Number(W.toFixed(2)),
    thickness: Number(H.toFixed(2)),
    wallThickness: 1.6,
    cornerRadius: 11.0,
    backCoverThickness: 0.7,
    screenStackThickness: 1.1
  };
  const rawAnchors = Array.isArray(data.opticalAnchors) ? data.opticalAnchors : [];
  const rawSplines = Array.isArray(data.keySplines) ? data.keySplines : [];

  // 若 OCCT 解析坐标为居中坐标系 (存在负值 cx/cy)，自动平移到 [0..L, 0..W] 装配坐标系
  const isCenteredCoords =
    rawAnchors.some((a) => Number(a.cx ?? a.x) < 0 || Number(a.cy ?? a.y) < 0) ||
    rawSplines.some((s) => Number(s.cx ?? s.x) < 0 || Number(s.cy ?? s.y) < 0);
  const shiftX = (v) => Number(((isCenteredCoords ? Number(v) + L / 2 : Number(v)) || 0).toFixed(3));
  const shiftY = (v) => Number(((isCenteredCoords ? Number(v) + W / 2 : Number(v)) || 0).toFixed(3));

  const anchors = rawAnchors.map((a, idx) => ({
    id: a.id || `anc_step_${idx}`,
    role: a.role || a.suggestedRole || 'rear_camera',
    label: a.label || a.name || `STEP 孔位 ${idx + 1}`,
    x: shiftX(a.x ?? a.cx ?? L * 0.25),
    y: shiftY(a.y ?? a.cy ?? W * 0.5),
    radius: Number(a.radius ?? (a.diameter ? Number(a.diameter) / 2 : 5.5)),
    boundCode: a.boundCode || null
  }));

  const splines = rawSplines.map((s, idx) => {
    const kind = s.kind || s.suggestedRole || s.type || 'circle';
    const rawZ = Number(s.z ?? H);
    const zPos = rawH < 5.0 ? Number((H + Math.max(0.5, rawZ)).toFixed(2)) : rawZ;
    return {
      ...s,
      id: s.id || `sp_step_${idx}`,
      kind,
      label: s.label || s.name || `STEP 样条 ${idx + 1}`,
      cx: s.cx !== undefined ? shiftX(s.cx) : undefined,
      cy: s.cy !== undefined ? shiftY(s.cy) : undefined,
      z: zPos
    };
  });

  const outerRing = splines.find((s) => s.kind === 'deco_outer');
  const innerRing = splines.find((s) => s.kind === 'deco_inner');
  const decoSpec = outerRing
    ? {
        cx: outerRing.cx,
        cy: outerRing.cy,
        outerRadius: Number(outerRing.radius) || 25.0,
        innerIslandRadius: Number(innerRing?.radius) || 12.5,
        domeExtraHeight: 2.45,
        stepTransitionWidth: 3.0
      }
    : undefined;

  return {
    sourceType: 'imported_step',
    sourceFile: data.stepFilename || file.name,
    label: `导入骨架 STEP: ${file.name} (${phoneSpec.length}×${phoneSpec.width}×${phoneSpec.thickness}mm, ${anchors.length} 孔位)`,
    phoneSpec,
    idConstraint: {
      mode: 'imported_surface',
      stepFile: data.stepFilename || file.name,
      surfaceUrl: `${String(data.glbUrl).split('?')[0]}?t=${Date.now()}`,
      label: `项目 Top Skeleton: ${file.name}`,
      zoneWalls: { backCover: 0.7, decoDome: 0.45, sideFrame: 1.6, frontScreen: 1.1 },
      ...(decoSpec ? { decoSpec } : {}),
      backCurveSpec: { edgeDropZ: 1.85, edgeSpan: 13.5, frontEdgeDropZ: 0.85 },
      opticalAnchors: anchors,
      keySplines: splines
    },
    keepouts: []
  };
}

function getCurrentProject() {
  return state.projects.find((p) => p.id === state.currentProjectId) || state.projects[0] || null;
}

function buildStarterComponentsForSpec(phoneSpec) {
  const L = Number(phoneSpec?.length) || 158;
  const W = Number(phoneSpec?.width) || 75;
  const tpls = state.catalog.templates || [];
  const findTpl = (type) => tpls.find((t) => t.type === type);

  const mk = (type, idSuffix, cx, cy, z0, custom = {}) => {
    const tpl = findTpl(type);
    if (!tpl) return null;
    return {
      ...JSON.parse(JSON.stringify(tpl)),
      id: `inst_${type}_${idSuffix}_${Date.now().toString(36)}`,
      cx: Number(cx.toFixed(3)),
      cy: Number(cy.toFixed(3)),
      z0: Number(z0.toFixed(3)),
      rotZ: 0,
      version: '1.0',
      ...custom
    };
  };

  const batL = Math.max(40, Math.min(92, L - 60));
  const batW = Math.max(28, Math.min(46, W - 32));
  const pcbL = Math.max(36, Math.min(68, L - 86));

  return [
    mk('cam_dual', 'cam', 21.0, 14.5, 0.75),
    mk('mlb_pcb', 'pcb', 26.0 + pcbL / 2, W - 14.5, 1.15, { l: pcbL, w: 20.0 }),
    mk('battery', 'bat', 38.0 + batL / 2, 26.0, 0.90, { l: batL, w: batW }),
    mk('charging_flex', 'usb', L - 12.5, W / 2, 1.15)
  ].filter(Boolean);
}

async function reloadProjectList(selectProjectId = null, selectSchemeId = null) {
  const store = await fetchJson('/api/projects');
  state.projects = store.projects || [];
  const targetProjId =
    selectProjectId ||
    (state.projects.some((p) => p.id === state.currentProjectId)
      ? state.currentProjectId
      : store.defaultProjectId || state.projects[0]?.id);
  state.currentProjectId = targetProjId;

  const sel = document.getElementById('projectSelect');
  if (sel) {
    sel.innerHTML = state.projects
      .map((p) => `<option value="${p.id}">${p.name}</option>`)
      .join('');
    if (targetProjId) sel.value = targetProjId;
  }

  const proj = getCurrentProject();
  if (proj?.defaultBomTemplateId && (state.bomStore.templates || []).some((t) => t.id === proj.defaultBomTemplateId)) {
    state.activeBomTemplateId = proj.defaultBomTemplateId;
    renderBomTemplateSelector();
  }

  await reloadSchemeList(selectSchemeId);
}

async function reloadSchemeList(selectId = null) {
  const projQuery = state.currentProjectId ? `?projectId=${encodeURIComponent(state.currentProjectId)}` : '';
  const { schemes } = await fetchJson(`/api/schemes${projQuery}`);
  state.schemes = schemes || [];
  const sel = document.getElementById('schemeSelect');
  sel.innerHTML = state.schemes
    .map((s) => `<option value="${s.id}">${s.name} (${s.baselineVersion || 'v1.0'})</option>`)
    .join('');

  const targetId =
    (selectId && state.schemes.some((s) => s.id === selectId) ? selectId : null) ||
    state.schemes[0]?.id;
  if (targetId) {
    sel.value = targetId;
    await loadSchemeById(targetId);
  } else {
    state.currentScheme = null;
    refreshAllUI();
  }
}

function renderBomTemplateSelector() {
  const sel = document.getElementById('bomTemplateSelect');
  const list = state.bomStore.templates || [];
  sel.innerHTML = list.map((t) => `<option value="${t.id}">${t.name}</option>`).join('');
  if (list.some((t) => t.id === state.activeBomTemplateId)) {
    sel.value = state.activeBomTemplateId;
  } else if (list[0]) {
    state.activeBomTemplateId = list[0].id;
    sel.value = list[0].id;
  }
}

// ==================== 5. A/B 方案对比弹窗 (含堆叠清单齐套率列) ====================
async function openSchemeCompareModal() {
  const modal = document.getElementById('compareModal');
  const tbody = document.getElementById('compareTableBody');
  modal.style.display = 'flex';
  tbody.innerHTML = `<tr><td colspan="9" style="text-align:center;color:var(--text-muted);padding:18px;">正在并行核算所有方案的齐套率与空间指标...</td></tr>`;

  try {
    const projQuery = state.currentProjectId ? `?projectId=${encodeURIComponent(state.currentProjectId)}` : '';
    const { schemes } = await fetchJson(`/api/schemes${projQuery}`);
    state.schemes = schemes || [];
    const activeTpl = getActiveBomTemplate();

    const fullSchemes = await Promise.all(
      state.schemes.map(async (meta) => {
        if (state.currentScheme && meta.id === state.currentScheme.id) return state.currentScheme;
        return fetchJson(`/api/schemes/${encodeURIComponent(meta.id)}`);
      })
    );

    const rows = fullSchemes.map((sch) => {
      ensureSchemeKeepouts(sch);
      const audit = evaluateAssembly(sch.components || [], sch.phoneSpec, null, sch.keepouts || [], sch.idConstraint || null);
      const bom = evaluateStackingBom(sch, activeTpl);
      const isCurrent = state.currentScheme && sch.id === state.currentScheme.id;
      const clr = isCurrent && state.lastTier2 ? state.lastTier2.minExactClearance_mm : audit.minGlobalClearance;
      return {
        scheme: sch,
        isCurrent,
        bom,
        batteryMah: audit.batteryMah,
        minClearance: clr,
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
        const clrColor = r.minClearance < 0 ? '#dc2626' : r.minClearance < 0.18 ? '#b45309' : '#007a3d';
        const clrSign = r.minClearance >= 0 ? '+' : '';
        const bomColor = r.bom.isComplete ? '#007a3d' : '#dc2626';
        return `
          <tr class="${r.isCurrent ? 'current-scheme-row' : ''}">
            <td>
              <div style="font-weight:600;">${r.scheme.name}</div>
              ${r.isCurrent ? '<span class="modality-badge" style="margin-top:3px;display:inline-block;">当前方案</span>' : ''}
            </td>
            <td style="font-family:monospace;color:#1b6ca8;">${r.scheme.baselineVersion || 'v2.0'}</td>
            <td style="font-family:monospace;color:${bomColor};font-weight:700;">
              ${r.bom.requiredMatched}/${r.bom.requiredTotal} ${r.bom.isComplete ? '✓' : `(缺${r.bom.missingRequiredCount})`}
            </td>
            <td style="font-family:monospace;" class="${r.batteryMah === maxBat && maxBat > 0 ? 'cmp-best' : ''}">
              ${r.batteryMah} mAh
            </td>
            <td style="font-family:monospace;color:${clrColor};font-weight:700;">
              ${clrSign}${r.minClearance.toFixed(3)} mm ${r.minClearance === maxClr ? '★' : ''}
            </td>
            <td style="font-family:monospace;" class="${r.peakStackZ === minPeak ? 'cmp-best' : ''}">
              ${r.peakStackZ.toFixed(2)} mm
            </td>
            <td style="font-family:monospace;">${r.spaceUtil.toFixed(1)}%</td>
            <td style="font-family:monospace;">${r.keepoutCount} 个</td>
            <td>
              ${
                r.isCurrent
                  ? '<span style="color:var(--text-muted);font-size:11px;">编辑中</span>'
                  : `<button class="btn btn-sm btn-primary btn-switch-scheme" data-scheme-id="${r.scheme.id}">切换</button>`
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
    tbody.innerHTML = `<tr><td colspan="9" style="text-align:center;color:#f87171;padding:16px;">加载对比失败: ${err.message}</td></tr>`;
  }
}

// ==================== 6. Creo 保存 .STEP 热回传 ====================
async function applyBrepHotReloadPayload(payload) {
  if (!state.currentScheme || !payload) return false;

  const stepFile = payload.stepFile || payload.stepFilename || payload.filename || '';
  const rawGlbUrl = payload.glbUrl || payload.url || payload.modelUrl || '';
  const sizeMm = payload.size_mm || payload.size || null;
  const codeFromStep = stepFile ? stepFile.replace(/\.(step|stp|iges|igs|brep)$/i, '').toUpperCase() : '';
  const targetCode = (payload.code || payload.partCode || codeFromStep).toUpperCase();

  const sig = `${stepFile}|${rawGlbUrl}|${sizeMm ? `${sizeMm.l}_${sizeMm.w}_${sizeMm.h}` : ''}`;
  const now = Date.now();
  if (sig && sig === lastHotReloadSig && now - lastHotReloadAt < 1000) return true;
  lastHotReloadSig = sig;
  lastHotReloadAt = now;

  try {
    const cat = await fetchJson('/api/catalog');
    state.catalog.localModels = cat.localModels || [];
    state.catalog.brepModels = cat.brepModels || [];
    refreshAssetHub();
  } catch {
    // ignore
  }

  const matched = state.currentScheme.components.filter(
    (c) =>
      (payload.componentId && c.id === payload.componentId) ||
      (stepFile && c.stepFile && c.stepFile.toLowerCase() === stepFile.toLowerCase()) ||
      (targetCode && (c.code.toUpperCase() === targetCode || c.code.toUpperCase().startsWith(`${targetCode}_`)))
  );

  if (matched.length === 0) {
    if (stepFile) showToast(`检测到 B-Rep 库新增/更新 <code>${stepFile}</code>`);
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
    }
    await scene3d.upsertComponentNode(comp);
  }

  syncInspectorInputs(findItemById(state.selectedId));
  runSpatialAudit([], { tier1Only: true });
  showToast(
    `🔄 <b>捕获 Creo .STEP 保存 -> OCCT 已重转 GLB 并触发 0.001mm 精检</b><br/>` +
      `热替换器件: <code>${matched.map((m) => `${m.code} (H=${m.h.toFixed(3)}mm)`).join(', ')}</code>`,
    5200
  );
  await runTier2ClearanceCheck();
  return true;
}

// ==================== 7. 绑定全部交互事件 ====================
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

async function triggerJumpToCreo() {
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
      res.skeletonTarget ||
      res.targetCsys ||
      (targetItem ? `Top_Skeleton::${targetItem.csys || 'CSYS_' + targetItem.code}` : 'Top_Skeleton::PRT_CSYS_DEF');
    const trailPath = res.trailPath || 'data/contracts/creo_feature_session.txt';
    showToast(
      `🚀 <b>切入 Creo 造特征指令已就绪</b><br/>` +
        `定位基准: <code>${csysTarget}</code><br/>` +
        `Trail 脚本: <code>${trailPath}</code>`,
      5400
    );
  } catch (err) {
    showToast(`Creo 桥接调用失败: ${err.message}`);
  }
}

function bindWorkspaceEvents() {
  // 左右侧栏页签切换
  document.querySelectorAll('#leftTabStrip .panel-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchLeftTab(btn.dataset.leftTab));
  });
  document.querySelectorAll('#rightTabStrip .panel-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchRightTab(btn.dataset.rightTab));
  });

  // 右上常驻 KPI 快捷跳转
  document.getElementById('kpiCardClearance').addEventListener('click', () => switchRightTab('audit'));
  document.getElementById('kpiCardBom').addEventListener('click', () => switchLeftTab('bom'));

  // 类 Creo 模型树工具栏
  document.getElementById('treeSearchInput').addEventListener('input', (e) => {
    state.treeUiState.search = e.target.value;
    refreshModelTree();
  });
  document.getElementById('btnTreeExpandAll').addEventListener('click', () => {
    state.treeUiState.collapsedGroups.clear();
    refreshModelTree();
  });
  document.getElementById('btnTreeCollapseAll').addEventListener('click', () => {
    ['GRP_SKELETON', 'GRP_camera_optical', 'GRP_core_board', 'GRP_power_battery', 'GRP_acoustic_haptic', 'GRP_io_connectivity', 'GRP_struct_emi'].forEach(
      (k) => state.treeUiState.collapsedGroups.add(k)
    );
    state.treeUiState.expandedParts.clear();
    refreshModelTree();
  });
  document.getElementById('btnTreeAbnormalOnly').addEventListener('click', (e) => {
    state.treeUiState.abnormalOnly = !state.treeUiState.abnormalOnly;
    e.currentTarget.classList.toggle('active', state.treeUiState.abnormalOnly);
    refreshModelTree();
  });
  const exitIsolate = () => {
    scene3d.setIsolatedIds(null);
    state.treeUiState.showChassis = true;
    scene3d.setChassisVisible(true);
    syncIsolateButtonState();
    refreshModelTree();
  };
  document.getElementById('btnTreeResetIso').addEventListener('click', exitIsolate);
  document.getElementById('btnExitIsolate').addEventListener('click', exitIsolate);

  // 分类器件库与拖拽上传交互
  document.querySelectorAll('#assetSourceBar .sub-seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.assetFilterState.source = btn.dataset.assetSrc;
      document.querySelectorAll('#assetSourceBar .sub-seg-btn').forEach((b) =>
        b.classList.toggle('active', b === btn)
      );
      refreshAssetHub();
    });
  });
  document.querySelectorAll('#assetCategoryBar .cat-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.assetFilterState.category = chip.dataset.assetCat;
      document.querySelectorAll('#assetCategoryBar .cat-chip').forEach((c) =>
        c.classList.toggle('active', c === chip)
      );
      refreshAssetHub();
    });
  });
  document.getElementById('assetSearchInput').addEventListener('input', (e) => {
    state.assetFilterState.search = e.target.value;
    refreshAssetHub();
  });

  const dropzone = document.getElementById('cadDropzone');
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      try {
        await handleUploadedCadFile(file);
      } catch (err) {
        showToast(`导入失败: ${err.message}`);
      }
    }
  });
  document.getElementById('fileUploadMesh').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      await handleUploadedCadFile(file);
    } catch (err) {
      showToast(`导入失败: ${err.message}`);
    } finally {
      e.target.value = '';
    }
  });

  // 堆叠清单模板切换、一键全补齐与保存自定义模板
  document.getElementById('bomTemplateSelect').addEventListener('change', (e) => {
    state.activeBomTemplateId = e.target.value;
    runSpatialAudit([], { preserveTier2: Boolean(state.lastTier2) });
  });
  document.getElementById('btnFillAllMissing').addEventListener('click', async () => {
    const missing = state.lastBomAudit?.missingRequiredRules || [];
    for (const rule of missing) {
      await quickFillBomRule(rule);
    }
  });
  document.getElementById('btnSaveBomTemplate').addEventListener('click', async () => {
    if (!state.currentScheme) return;
    const comps = state.currentScheme.components || [];
    const seenTypes = new Set();
    const items = [];
    for (const c of comps) {
      const key = `${c.type}:${c.code.replace(/_\d+$/, '')}`;
      if (seenTypes.has(key)) continue;
      seenTypes.add(key);
      items.push({
        roleKey: c.roleKey || c.type,
        label: c.name || c.code,
        domainCategory: inferDomainCategory(c),
        required: true,
        matchTypes: [c.type],
        matchCodePrefix: [c.code.slice(0, 6)],
        ...(c.type === 'custom_brep' && c.stepFile ? { defaultBrepFile: c.stepFile } : { defaultTemplateType: c.type })
      });
    }
    const tplName = `自定义清单: ${state.currentScheme.name.slice(0, 12)} (${items.length}项必选)`;
    const res = await fetchJson('/api/bom-templates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: tplName,
        description: `基于 [${state.currentScheme.name}] 自动提取的模组齐套核查清单模板`,
        items
      })
    });
    state.bomStore = res.store;
    state.activeBomTemplateId = res.template.id;
    renderBomTemplateSelector();
    refreshBomAuditUI();
    showToast(`📋 已保存自定义堆叠核查清单模板: <b>${tplName}</b>`);
  });

  // 选中属性面板快捷按钮
  document.getElementById('btnInspFocus').addEventListener('click', () => {
    if (state.selectedId) scene3d.focusItems([state.selectedId]);
  });
  document.getElementById('btnInspIsolate').addEventListener('click', () => {
    if (!state.selectedId) return;
    const isAlready =
      scene3d.isolatedIds && scene3d.isolatedIds.size === 1 && scene3d.isolatedIds.has(state.selectedId);
    scene3d.setIsolatedIds(isAlready ? null : [state.selectedId]);
    syncIsolateButtonState();
    refreshModelTree();
  });
  document.getElementById('btnInspRotate').addEventListener('click', () => rotateSelected90());
  document.getElementById('btnInspCreoJump').addEventListener('click', () => triggerJumpToCreo());

  // 3D 微米标尺显隐开关
  document.getElementById('btnToggleWitness').addEventListener('click', (e) => {
    const next = !scene3d.showWitnessCallouts;
    scene3d.setWitnessVisible(next);
    e.currentTarget.classList.toggle('active', next);
    e.currentTarget.textContent = `3D标尺: ${next ? '显' : '隐'}`;
  });

  // 项目切换与新建项目弹窗
  document.getElementById('projectSelect').addEventListener('change', async (e) => {
    state.currentProjectId = e.target.value;
    const proj = getCurrentProject();
    if (proj?.defaultBomTemplateId && (state.bomStore.templates || []).some((t) => t.id === proj.defaultBomTemplateId)) {
      state.activeBomTemplateId = proj.defaultBomTemplateId;
      renderBomTemplateSelector();
    }
    await reloadSchemeList();
    showToast(`已切换至项目 <b>${proj?.name || state.currentProjectId}</b>`);
  });

  const newProjModal = document.getElementById('newProjectModal');
  const closeNewProjModal = () => {
    newProjModal.style.display = 'none';
  };
  document.getElementById('btnNewProject').addEventListener('click', () => {
    const bomSel = document.getElementById('newProjBomTpl');
    bomSel.innerHTML = (state.bomStore.templates || [])
      .map((t) => `<option value="${t.id}">${t.name}</option>`)
      .join('');
    document.getElementById('newProjName').value = `新手机项目 ${state.projects.length + 1}`;
    document.getElementById('newProjSchemeName').value = '方案1：初始基线架构';
    document.getElementById('newProjSkelSource').value = 'preset_bar';
    document.getElementById('btnPickNewProjSkel').style.display = 'none';
    const defSkel = buildPresetTopSkeleton('preset_bar');
    state.pendingNewProjectSkeleton = defSkel;
    document.getElementById('newProjL').value = defSkel.phoneSpec.length;
    document.getElementById('newProjW').value = defSkel.phoneSpec.width;
    document.getElementById('newProjT').value = defSkel.phoneSpec.thickness;
    document.getElementById('newProjWall').value = defSkel.phoneSpec.wallThickness;
    document.getElementById('newProjR').value = defSkel.phoneSpec.cornerRadius;
    document.getElementById('newProjSkelStatus').textContent = '标准直板 ID 基准骨架，含 1.6mm 边框参考与 R10.5 圆角包络。';
    newProjModal.style.display = 'flex';
  });

  document.getElementById('newProjSkelSource').addEventListener('change', (e) => {
    const val = e.target.value;
    const pickBtn = document.getElementById('btnPickNewProjSkel');
    const statusEl = document.getElementById('newProjSkelStatus');
    if (val === 'import_file') {
      pickBtn.style.display = 'inline-flex';
      state.pendingNewProjectSkeleton = null;
      statusEl.textContent = '请选择项目 Top Skeleton (.step/.stp/.iges/.brep/.json) 文件，将自动提取外包络与光学孔位。';
      return;
    }
    pickBtn.style.display = 'none';
    const skel = buildPresetTopSkeleton(val);
    state.pendingNewProjectSkeleton = skel;
    document.getElementById('newProjL').value = skel.phoneSpec.length;
    document.getElementById('newProjW').value = skel.phoneSpec.width;
    document.getElementById('newProjT').value = skel.phoneSpec.thickness;
    document.getElementById('newProjWall').value = skel.phoneSpec.wallThickness;
    document.getElementById('newProjR').value = skel.phoneSpec.cornerRadius;
    const ancCnt = skel.idConstraint?.opticalAnchors?.length || 0;
    statusEl.textContent = ancCnt > 0
      ? `✅ ${skel.label} — 已载入 ${ancCnt} 个光学孔位基准与 Deco 样条。`
      : '标准直板 ID 基准骨架，含 1.6mm 边框参考与 R10.5 圆角包络。';
  });

  document.getElementById('btnPickNewProjSkel').addEventListener('click', () => {
    document.getElementById('fileNewProjSkeleton').click();
  });

  document.getElementById('fileNewProjSkeleton').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const statusEl = document.getElementById('newProjSkelStatus');
    statusEl.textContent = `⚙️ 正在解析 Top Skeleton: ${file.name} ...`;
    try {
      const skel = await parseTopSkeletonFile(file);
      state.pendingNewProjectSkeleton = skel;
      document.getElementById('newProjL').value = skel.phoneSpec.length;
      document.getElementById('newProjW').value = skel.phoneSpec.width;
      document.getElementById('newProjT').value = skel.phoneSpec.thickness;
      document.getElementById('newProjWall').value = skel.phoneSpec.wallThickness;
      document.getElementById('newProjR').value = skel.phoneSpec.cornerRadius;
      const ancCnt = skel.idConstraint?.opticalAnchors?.length || 0;
      const splCnt = skel.idConstraint?.keySplines?.length || 0;
      statusEl.textContent = `✅ ${skel.label} (光学孔位: ${ancCnt}, 关键样条: ${splCnt})`;
    } catch (err) {
      statusEl.textContent = `❌ 解析失败: ${err.message}`;
    } finally {
      e.target.value = '';
    }
  });

  document.getElementById('fileTreeImportSkeleton').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file || !state.currentScheme) return;
    try {
      showToast(`⚙️ 正在解析并更新项目 Top Skeleton: <b>${file.name}</b>...`, 3500);
      const skel = await parseTopSkeletonFile(file);
      const res = await fetchJson('/api/projects/update-skeleton', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: state.currentProjectId,
          phoneSpec: skel.phoneSpec,
          sourceType: skel.sourceType,
          sourceFile: skel.sourceFile,
          label: skel.label,
          idConstraint: skel.idConstraint
        })
      });
      const idx = state.projects.findIndex((p) => p.id === state.currentProjectId);
      if (idx >= 0 && res.project) state.projects[idx] = res.project;
      state.currentScheme.phoneSpec = JSON.parse(JSON.stringify(skel.phoneSpec));
      state.currentScheme.idConstraint = skel.idConstraint ? JSON.parse(JSON.stringify(skel.idConstraint)) : null;
      await scene3d.loadScheme(
        state.currentScheme.phoneSpec,
        state.currentScheme.components,
        state.currentScheme.keepouts,
        state.currentScheme.idConstraint || null
      );
      scene3d.loadGeneratedMidframe(state.currentScheme.midframe || null);
      runSpatialAudit();
      showToast(`✅ 已更新项目 Top Skeleton <b>${file.name}</b> 并同步至当前方案`, 4500);
    } catch (err) {
      showToast(`更新项目 Top Skeleton 失败: ${err.message}`);
    } finally {
      e.target.value = '';
    }
  });
  document.getElementById('btnCloseNewProjModal').addEventListener('click', closeNewProjModal);
  document.getElementById('btnCancelNewProj').addEventListener('click', closeNewProjModal);
  newProjModal.addEventListener('click', (e) => {
    if (e.target.id === 'newProjectModal') closeNewProjModal();
  });

  document.getElementById('btnConfirmNewProj').addEventListener('click', async () => {
    const name = document.getElementById('newProjName').value.trim() || `新手机项目 ${state.projects.length + 1}`;
    const phoneSpec = {
      length: Number(document.getElementById('newProjL').value) || 158.0,
      width: Number(document.getElementById('newProjW').value) || 75.0,
      thickness: Number(document.getElementById('newProjT').value) || 7.9,
      wallThickness: Number(document.getElementById('newProjWall').value) || 1.6,
      cornerRadius: Number(document.getElementById('newProjR').value) || 10.5,
      backCoverThickness: 0.70,
      screenStackThickness: 1.10
    };
    const defaultBomTemplateId = document.getElementById('newProjBomTpl').value || 'flagship-bar-10';
    const initialSchemeName = document.getElementById('newProjSchemeName').value.trim() || '方案1：初始基线架构';
    const seedCore = document.getElementById('newProjSeedCore').checked;
    const initialComponents = seedCore ? buildStarterComponentsForSpec(phoneSpec) : [];
    const skel = state.pendingNewProjectSkeleton;
    const topSkeleton = skel
      ? {
          sourceType: skel.sourceType,
          sourceFile: skel.sourceFile,
          label: skel.label,
          idConstraint: skel.idConstraint || null
        }
      : { sourceType: 'preset', sourceFile: 'BAR_STANDARD_SKEL', label: '标准直板 ID 基准骨架', idConstraint: null };

    const res = await fetchJson('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        phoneSpec,
        defaultBomTemplateId,
        initialSchemeName,
        initialComponents,
        topSkeleton,
        initialIdConstraint: topSkeleton.idConstraint,
        initialKeepouts: skel?.keepouts || []
      })
    });
    closeNewProjModal();
    await reloadProjectList(res.project.id, res.initialScheme.id);
    showToast(`🎉 已创建项目 <b>${res.project.name}</b> 并进入 <b>${res.initialScheme.name}</b>`);
  });

  // 项目内新建方案弹窗
  const newSchemeModal = document.getElementById('newSchemeModal');
  const closeNewSchemeModal = () => {
    newSchemeModal.style.display = 'none';
  };
  document.getElementById('btnNewScheme').addEventListener('click', () => {
    const proj = getCurrentProject();
    document.getElementById('newSchemeProjBadge').textContent = proj?.name || state.currentProjectId;
    document.getElementById('newSchemeName').value = `方案${state.schemes.length + 1}：新堆叠变体`;
    newSchemeModal.style.display = 'flex';
  });
  document.getElementById('btnCloseNewSchemeModal').addEventListener('click', closeNewSchemeModal);
  document.getElementById('btnCancelNewScheme').addEventListener('click', closeNewSchemeModal);
  newSchemeModal.addEventListener('click', (e) => {
    if (e.target.id === 'newSchemeModal') closeNewSchemeModal();
  });

  document.getElementById('btnConfirmNewScheme').addEventListener('click', async () => {
    const proj = getCurrentProject();
    const schemeName = document.getElementById('newSchemeName').value.trim() || `方案${state.schemes.length + 1}`;
    const mode = document.getElementById('newSchemeMode').value;
    const projSpec = JSON.parse(JSON.stringify(proj?.phoneSpec || state.currentScheme?.phoneSpec || {
      length: 158.0, width: 75.0, thickness: 7.9, wallThickness: 1.6, cornerRadius: 10.5, backCoverThickness: 0.70, screenStackThickness: 1.10
    }));

    let newScheme;
    if (mode === 'clone' && state.currentScheme) {
      newScheme = JSON.parse(JSON.stringify(state.currentScheme));
      newScheme.id = `sch_${Date.now().toString(36)}`;
      newScheme.projectId = state.currentProjectId;
      newScheme.name = schemeName;
      newScheme.baselineVersion = 'v1.0';
    } else if (mode === 'starter') {
      newScheme = {
        id: `sch_${Date.now().toString(36)}`,
        projectId: state.currentProjectId,
        name: schemeName,
        baselineVersion: 'v1.0',
        phoneSpec: projSpec,
        idConstraint: proj?.topSkeleton?.idConstraint ? JSON.parse(JSON.stringify(proj.topSkeleton.idConstraint)) : null,
        midframe: null,
        keepouts: [],
        components: buildStarterComponentsForSpec(projSpec)
      };
    } else {
      newScheme = {
        id: `sch_${Date.now().toString(36)}`,
        projectId: state.currentProjectId,
        name: schemeName,
        baselineVersion: 'v1.0',
        phoneSpec: projSpec,
        idConstraint: proj?.topSkeleton?.idConstraint ? JSON.parse(JSON.stringify(proj.topSkeleton.idConstraint)) : null,
        midframe: null,
        keepouts: [],
        components: []
      };
    }

    await fetchJson('/api/schemes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newScheme)
    });
    closeNewSchemeModal();
    await reloadSchemeList(newScheme.id);
    showToast(`✨ 已在项目 [${proj?.name || state.currentProjectId}] 内创建 <b>${schemeName}</b>`);
  });

  // 顶部主工具栏事件
  document.getElementById('kernelStatusPill').addEventListener('click', () => pollKernelStatus(true));
  document.getElementById('schemeSelect').addEventListener('change', (e) => loadSchemeById(e.target.value));
  document.getElementById('btnCompareSchemes').addEventListener('click', () => openSchemeCompareModal());
  document.getElementById('btnRefreshCompare').addEventListener('click', () => openSchemeCompareModal());
  document.getElementById('btnCloseCompareModal').addEventListener('click', () => {
    document.getElementById('compareModal').style.display = 'none';
  });
  document.getElementById('compareModal').addEventListener('click', (e) => {
    if (e.target.id === 'compareModal') e.currentTarget.style.display = 'none';
  });

  document.getElementById('btnSaveScheme').addEventListener('click', async () => {
    if (!state.currentScheme) return;
    state.currentScheme.projectId = state.currentScheme.projectId || state.currentProjectId;
    const res = await fetchJson('/api/schemes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state.currentScheme)
    });
    showToast(`方案已保存至本地:<br/><code>${res.savedPath}</code>`);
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
      refreshAssetHub();
      showToast(`已导出整机轻量化模型:<br/><code>${data.savedPath}</code>`, 5000);
    } catch (err) {
      showToast(`GLB 导出失败: ${err.message}`);
    }
  });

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
    switchRightTab('props');
    syncInspectorInputs(newKo);
    runSpatialAudit();
    showToast(`✨ 已创建空间预留 <b>${newKo.name} (${newKo.code})</b>`);
  });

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
    e.currentTarget.textContent = `包络: ${next ? '显' : '隐'}`;
  });

  document.getElementById('btnDisplayToggle').addEventListener('click', (e) => {
    const next = !scene3d.showDisplayPanel;
    state.treeUiState.showDisplay = next;
    scene3d.setVisibilityOptions({ showDisplayPanel: next });
    e.currentTarget.classList.toggle('active', next);
    e.currentTarget.textContent = `前屏: ${next ? '显' : '隐'}`;
    refreshModelTree();
  });

  document.getElementById('btnIdSurfaceToggle')?.addEventListener('click', (e) => {
    const next = !state.treeUiState.showChassis;
    state.treeUiState.showChassis = next;
    scene3d.setChassisVisible(next);
    e.currentTarget.classList.toggle('active', next);
    e.currentTarget.textContent = `ID外壳: ${next ? '显' : '隐'}`;
    refreshModelTree();
  });

  document.getElementById('btnKeySplineToggle')?.addEventListener('click', (e) => {
    const next = !scene3d.showKeySplines;
    scene3d.setIdVisibility({ showKeySplines: next });
    e.currentTarget.classList.toggle('active', next);
    e.currentTarget.textContent = `样条: ${next ? '显' : '隐'}`;
  });

  document.getElementById('btnPickIdAnchor')?.addEventListener('click', (e) => {
    const next = !scene3d.pickAnchorMode;
    scene3d.setPickAnchorMode(next);
    e.currentTarget.classList.toggle('active', next);
    e.currentTarget.textContent = next ? '📍 点击3D曲面标定中 (ESC取消)' : '📍 拾取曲面标定孔位';
    if (next && !scene3d.showIdSurface) {
      scene3d.setIdVisibility({ showIdSurface: true });
      const btnSurf = document.getElementById('btnIdSurfaceToggle');
      if (btnSurf) {
        btnSurf.classList.add('active');
        btnSurf.textContent = 'ID曲面: 显';
      }
    }
  });

  document.getElementById('fileUploadIdSurface')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file || !state.currentScheme) return;
    try {
      const isBrep = /\.(step|stp|iges|igs|brep)$/i.test(file.name);
      const buf = await file.arrayBuffer();
      let modelUrl = null;
      if (isBrep) {
        showToast(`⚙️ 正在解析外部 ID 曲面 <b>${file.name}</b>...`, 3000);
        const res = await fetch(`/api/step/upload?filename=${encodeURIComponent(file.name)}`, { method: 'POST', body: buf });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'STEP ID曲面解析失败');
        modelUrl = data.url || data.glbUrl;
      } else {
        const res = await fetch(`/api/models/upload?filename=${encodeURIComponent(file.name)}`, { method: 'POST', body: buf });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'GLB ID曲面上传失败');
        modelUrl = data.url;
      }

      if (!state.currentScheme.idConstraint) {
        state.currentScheme.idConstraint = {
          mode: 'imported_surface',
          zoneWalls: {
            backCover: state.currentScheme.phoneSpec.backCoverThickness || 0.7,
            decoDome: 0.45,
            sideFrame: state.currentScheme.phoneSpec.wallThickness || 1.6,
            frontScreen: state.currentScheme.phoneSpec.screenStackThickness || 1.1
          },
          opticalAnchors: [],
          keySplines: []
        };
      }
      state.currentScheme.idConstraint.mode = 'imported_surface';
      state.currentScheme.idConstraint.stepFile = isBrep ? file.name : null;
      state.currentScheme.idConstraint.surfaceUrl = `${String(modelUrl).split('?')[0]}?t=${Date.now()}`;
      state.currentScheme.idConstraint.label = `已导入 ID 外观曲面: ${file.name}`;
      await scene3d.loadIdConstraint(state.currentScheme.phoneSpec, state.currentScheme.idConstraint);
      runSpatialAudit();
      showToast(`✅ 已加载外部 ID 外观曲面 <b>${file.name}</b> 并启用 MeshBVH 壁厚检查`);
    } catch (err) {
      showToast(`导入 ID 曲面失败: ${err.message}`);
    } finally {
      e.target.value = '';
    }
  });

  const wallInputs = [
    ['inpWallBack', 'backCover'],
    ['inpWallDeco', 'decoDome'],
    ['inpWallSide', 'sideFrame'],
    ['inpWallFront', 'frontScreen']
  ];
  for (const [elId, wallKey] of wallInputs) {
    document.getElementById(elId)?.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      if (!state.currentScheme?.idConstraint || Number.isNaN(val) || val < 0.05) return;
      if (!state.currentScheme.idConstraint.zoneWalls) {
        state.currentScheme.idConstraint.zoneWalls = {};
      }
      state.currentScheme.idConstraint.zoneWalls[wallKey] = Number(val.toFixed(3));
      runSpatialAudit([], { delayTier2Ms: 220 });
    });
  }

  document.getElementById('explodeSlider').addEventListener('input', (e) => {
    const val = Number(e.target.value) / 100;
    scene3d.setExplodeFactor(val);
    if (val > 0.35 && scene3d.camera === scene3d.orthoCamera) {
      scene3d.setCameraPreset('explode');
    }
  });

  document.getElementById('btnCam3D').addEventListener('click', () => scene3d.setCameraPreset('3d'));
  document.getElementById('btnCamTop').addEventListener('click', () => scene3d.setCameraPreset('top'));
  document.getElementById('btnDeletePart').addEventListener('click', () => deleteSelectedItem());

  // 2D/3D 实时剖面控制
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
    section2d.updateState({ axis: state.sectionAxis, cutPos: state.sectionPos });
  };

  axisSelect.addEventListener('change', () => {
    slider.value = axisSelect.value === 'y' ? '61.0' : '70.0';
    syncSection();
  });
  slider.addEventListener('input', syncSection);
  chkClip.addEventListener('change', syncSection);

  // 发布空间基线契约 (同步附带 BOM 齐套审计结果)
  document.getElementById('btnPublishContract').addEventListener('click', async () => {
    if (!state.currentScheme) return;
    if (state.lastBomAudit && !state.lastBomAudit.isComplete) {
      showToast(
        `⚠️ <b>提示：当前方案缺失 ${state.lastBomAudit.missingRequiredCount} 项必选模组</b>，仍为你导出草稿基线，建议在 [堆叠清单] 补齐后再正式签核`,
        4800
      );
    }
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
          peakStackZ: state.lastAudit?.peakStackZ,
          bomCompleteness: state.lastBomAudit
            ? `${state.lastBomAudit.requiredMatched}/${state.lastBomAudit.requiredTotal}`
            : null
        }
      })
    });
    state.currentScheme.baselineVersion = res.baselineVersion;
    await reloadSchemeList(state.currentScheme.id);
    showToast(
      `<b>空间基线 ${res.baselineVersion} 已发布！</b><br/>` +
        `1. 骨架契约: <code>${res.contractPath}</code><br/>` +
        `2. CSYS坐标表: <code>${res.csvPath}</code>`,
      5400
    );
  });

  // Creo 桥接与热回传模拟按钮
  document.getElementById('btnCreoJump').addEventListener('click', () => triggerJumpToCreo());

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
      showToast(`🛠️ 正在模拟 Creo 保存 <code>${stepFile}</code> (ΔH = +0.385 mm)...`, 3000);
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
      showToast(`模拟 Creo 保存失败: ${err.message}`);
    }
  });

  document.getElementById('btnOpenProjectDir').addEventListener('click', async () => {
    try {
      const res = await fetchJson('/api/desktop/open-path', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'data' })
      });
      showToast(`📂 已打开本地工程目录:<br/><code>${res.openedPath || res.path || 'D:\\StackingAssistant\\data'}</code>`);
    } catch (err) {
      showToast(`打开目录失败: ${err.message}`);
    }
  });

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
        deliverables: [{ code: 'LI_ION_BAT', version: '2.3-标准包络版', l: 90.5, w: 42.0, h: 5.35 }]
      })
    });
  });

  // 快捷键支持
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (scene3d.pickAnchorMode) {
        scene3d.setPickAnchorMode(false);
        const btnPick = document.getElementById('btnPickIdAnchor');
        if (btnPick) {
          btnPick.classList.remove('active');
          btnPick.textContent = '📍 拾取曲面标定孔位';
        }
        return;
      }
      const modal = document.getElementById('compareModal');
      if (modal && modal.style.display !== 'none') {
        modal.style.display = 'none';
        return;
      }
      if (scene3d.isolatedIds) {
        exitIsolate();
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
    } else if (e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      scene3d.focusItems([item.id]);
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
  const newRotZ = ((item.rotZ || 0) + 90) % 360;
  if (item.opticalOffset) {
    const { optX, optY } = getWorldOpticalCenter(item);
    setPoseFromOpticalCenter(item, optX, optY, newRotZ);
  } else {
    item.rotZ = newRotZ;
  }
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
    showToast(`已移除零件 <b>${removed.code}</b> (堆叠清单已自动复核缺件状态)`);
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
    showToast(`已移除预留区 <b>${removedKo.code}</b>`);
  }
}

function connectHotReloadSSE() {
  const es = new EventSource('/api/events');
  const statusEl = document.getElementById('watchStatusText');

  es.addEventListener('connected', () => {
    statusEl.textContent = '实时监听 data/brep & subsystems';
  });

  es.addEventListener('brep_hot_reload', async (ev) => {
    try {
      await applyBrepHotReloadPayload(JSON.parse(ev.data));
    } catch (err) {
      console.warn('brep_hot_reload error:', err);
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
          `已自动重绘总成并触发 0.001mm 复检: <code>${updatedCodes.join(', ')}</code>`,
        5000
      );
    }
  });

  es.addEventListener('model_added', async (ev) => {
    const payload = JSON.parse(ev.data);
    const cat = await fetchJson('/api/catalog');
    state.catalog.localModels = cat.localModels || [];
    state.catalog.brepModels = cat.brepModels || [];
    refreshAssetHub();
    showToast(`检测到模型库新增资产: <b>${payload.filename}</b>`);
  });

  es.onerror = () => {
    statusEl.textContent = '热更新重连中...';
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

  if (cat.bomTemplates && Array.isArray(cat.bomTemplates.templates)) {
    state.bomStore = cat.bomTemplates;
    state.activeBomTemplateId = cat.bomTemplates.defaultTemplateId || cat.bomTemplates.templates[0]?.id || 'flagship-bar-10';
  } else {
    try {
      state.bomStore = await fetchJson('/api/bom-templates');
      state.activeBomTemplateId = state.bomStore.defaultTemplateId || state.bomStore.templates?.[0]?.id || 'flagship-bar-10';
    } catch {
      // fallback
    }
  }

  renderBomTemplateSelector();
  refreshAssetHub();
  bindInspectorEvents();
  bindWorkspaceEvents();
  pollKernelStatus(false);
  setInterval(() => pollKernelStatus(false), 10000);
  await reloadProjectList('proj_flagship_2026', 'flagship-left-deco');
  connectHotReloadSSE();
}

bootstrap().catch((err) => {
  console.error(err);
  showToast(`初始化失败: ${err.message}`);
});
