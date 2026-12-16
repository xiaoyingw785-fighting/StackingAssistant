// uiPanels.js - 类 Creo 层级装配模型树、多维分类器件导入中心与堆叠齐套清单 (Stacking BOM) 引擎

export const DOMAIN_CATEGORIES = [
  { id: 'camera_optical', name: '影像与光学传感器', shortName: '影像', subAsmCode: 'SUB_CAMERA_OPTICAL.asm', color: '#38bdf8' },
  { id: 'core_board', name: '核心主板与射频', shortName: '主板', subAsmCode: 'SUB_CORE_MLB.asm', color: '#10b981' },
  { id: 'power_battery', name: '电源与电芯系统', shortName: '电池', subAsmCode: 'SUB_POWER_CELL.asm', color: '#f59e0b' },
  { id: 'acoustic_haptic', name: '声学音腔与触感马达', shortName: '声学', subAsmCode: 'SUB_ACOUSTIC_HAPTIC.asm', color: '#a855f7' },
  { id: 'io_connectivity', name: '接口排线与卡座', shortName: '接口', subAsmCode: 'SUB_IO_HARNESS.asm', color: '#6366f1' },
  { id: 'struct_emi', name: '结构与中框子总成', shortName: '结构', subAsmCode: 'SUB_STRUCT_MIDFRAME.asm', color: '#cbd5e1' }
];

const CATEGORY_MAP = new Map(DOMAIN_CATEGORIES.map((c) => [c.id, c]));

// 根据器件元数据、代码或文件名智能归入 6 大手机子系统分类
export function inferDomainCategory(itemOrName) {
  if (typeof itemOrName === 'object' && itemOrName !== null) {
    if (itemOrName.domainCategory && CATEGORY_MAP.has(itemOrName.domainCategory)) {
      return itemOrName.domainCategory;
    }
    const t = String(itemOrName.type || '').toLowerCase();
    if (t.startsWith('cam') || t === 'truedepth') return 'camera_optical';
    if (t.includes('pcb') || t.includes('mlb')) return 'core_board';
    if (t === 'battery') return 'power_battery';
    if (t.includes('earpiece') || t.includes('speaker') || t.includes('taptic') || t.includes('motor') || t === 'receiver') {
      return 'acoustic_haptic';
    }
    if (t.includes('charging') || t.includes('usb') || t.includes('sim')) return 'io_connectivity';
    if (t.includes('cowling')) return 'struct_emi';
  }

  const key = String(
    typeof itemOrName === 'string'
      ? itemOrName
      : itemOrName?.code || itemOrName?.filename || itemOrName?.name || ''
  ).toUpperCase();

  if (/CAM|LENS|TRUEDEPTH|SENSOR|OPTIC/.test(key)) return 'camera_optical';
  if (/MLB|PCB|BOARD|RF_/.test(key)) return 'core_board';
  if (/BAT|CELL|COIL|POWER/.test(key)) return 'power_battery';
  if (/SPK|EARPIECE|RCV|TAPTIC|MOTOR|AUDIO/.test(key)) return 'acoustic_haptic';
  if (/TAIL|USB|SIM|PLUG|CONN|FLEX/.test(key)) return 'io_connectivity';
  return 'struct_emi';
}

export function getCategoryMeta(catId) {
  return CATEGORY_MAP.get(catId) || DOMAIN_CATEGORIES[DOMAIN_CATEGORIES.length - 1];
}

// ==================== 1. 堆叠完整性清单 (Stacking BOM) 齐套核查引擎 ====================
export function evaluateStackingBom(scheme, bomTemplate) {
  const comps = (scheme?.components || []).filter((c) => c.visible !== false || true); // 包含已装配项
  const keepouts = scheme?.keepouts || [];
  const rules = Array.isArray(bomTemplate?.items) ? bomTemplate.items : [];

  let requiredTotal = 0;
  let requiredMatched = 0;
  let optionalTotal = 0;
  let optionalMatched = 0;
  const missingRequiredRules = [];

  const evaluatedRows = rules.map((rule) => {
    let matches = [];
    if (rule.isKeepout) {
      matches = keepouts.filter((k) => !rule.keepoutKind || k.kind === rule.keepoutKind);
    } else {
      matches = comps.filter((c) => {
        if (rule.roleKey && c.roleKey === rule.roleKey) return true;
        if (Array.isArray(rule.matchTypes) && rule.matchTypes.includes(c.type)) return true;
        const upperCode = String(c.code || '').toUpperCase();
        if (
          Array.isArray(rule.matchCodePrefix) &&
          rule.matchCodePrefix.some((pref) => upperCode.startsWith(String(pref).toUpperCase()))
        ) {
          return true;
        }
        return false;
      });
    }

    const matched = matches.length > 0;
    if (rule.required) {
      requiredTotal++;
      if (matched) requiredMatched++;
      else missingRequiredRules.push(rule);
    } else {
      optionalTotal++;
      if (matched) optionalMatched++;
    }

    return {
      rule,
      matched,
      matches,
      status: matched ? 'ok' : rule.required ? 'missing_req' : 'missing_opt'
    };
  });

  const completionPct = requiredTotal > 0 ? Math.round((requiredMatched / requiredTotal) * 100) : 100;

  return {
    templateId: bomTemplate?.id || 'default',
    templateName: bomTemplate?.name || '标准堆叠清单',
    requiredTotal,
    requiredMatched,
    missingRequiredCount: requiredTotal - requiredMatched,
    optionalTotal,
    optionalMatched,
    completionPct,
    isComplete: requiredMatched >= requiredTotal,
    missingRequiredRules,
    rows: evaluatedRows
  };
}

// ==================== 2. 类 Creo Parametric 多级装配模型树渲染器 ====================
export function renderCreoModelTree(container, ctx) {
  const {
    scheme,
    audit,
    selectedId,
    isolatedIds,
    treeUiState, // { search: '', abnormalOnly: false, collapsedGroups: Set, expandedParts: Set, showChassis: true, showDisplay: false }
    onSelectPart,
    onTogglePartVis,
    onToggleGroupVis,
    onFocusIds,
    onToggleIsolateIds,
    onToggleChassis,
    onToggleDisplay,
    onImportProjectSkeleton,
    onGenerateMidframe,
    onToggleMidframeVis
  } = ctx;

  if (!container || !scheme) return;

  const comps = scheme.components || [];
  const keepouts = scheme.keepouts || [];
  const q = (treeUiState.search || '').trim().toLowerCase();
  const abnormalOnly = Boolean(treeUiState.abnormalOnly);

  const matchFilter = (item) => {
    const st = audit?.componentStatus.get(item.id) || 'ok';
    if (abnormalOnly && st === 'ok') return false;
    if (!q) return true;
    const hay = `${item.code || ''} ${item.name || ''} ${item.csys || ''} ${item.stepFile || ''}`.toLowerCase();
    return hay.includes(q);
  };

  // 按 6 大专业子总成聚合
  const grouped = new Map(DOMAIN_CATEGORIES.map((c) => [c.id, []]));
  for (const comp of comps) {
    if (!matchFilter(comp)) continue;
    const cid = inferDomainCategory(comp);
    grouped.get(cid).push(comp);
  }
  const filteredKeepouts = keepouts.filter(matchFilter);

  const rankStatus = (items) => {
    let worst = 'ok';
    for (const it of items) {
      const st = audit?.componentStatus.get(it.id) || 'ok';
      if (st === 'error') return 'error';
      if (st === 'warn') worst = 'warn';
    }
    return worst;
  };

  const skelKey = 'GRP_SKELETON';
  const skelCollapsed = treeUiState.collapsedGroups.has(skelKey);

  let html = `
    <div class="creo-tree-root">
      <!-- 顶层总装根节点 -->
      <div class="creo-node creo-root-assy">
        <span class="creo-icon-asm">❖</span>
        <span class="creo-node-code">PHONE_TOP_ASSY.asm</span>
        <span class="creo-node-meta">${comps.length} 零件 · ${keepouts.length} 预留</span>
      </div>
  `;

  // 1. Top_Skeleton.prt 顶层骨架节点 (Creo 经典第一节点!)
  if (!abnormalOnly || filteredKeepouts.length > 0) {
    html += `
      <div class="creo-group-block">
        <div class="creo-node creo-subasm-row creo-skeleton-row" data-toggle-grp="${skelKey}">
          <span class="creo-chevron">${skelCollapsed ? '▸' : '▾'}</span>
          <span class="creo-icon-skel">📐</span>
          <span class="creo-node-code">TOP_SKELETON.prt</span>
          <span class="creo-node-sub" style="flex:1;">空间基准骨架</span>
          <button type="button" class="tree-act-btn" data-action="import-skeleton" title="导入/更新项目级 Top Skeleton (.STEP/.JSON)" style="width:auto;padding:0 5px;font-size:10px;">📂 导入骨架</button>
        </div>
        ${
          skelCollapsed
            ? ''
            : `
          <div class="creo-children">
            <div class="creo-node creo-feat-leaf">
              <span class="creo-feat-tag">CSYS</span>
              <span class="creo-leaf-text">PRT_CSYS_DEF (${scheme.phoneSpec.length}×${scheme.phoneSpec.width}×${scheme.phoneSpec.thickness}mm)</span>
            </div>
            <div class="creo-node creo-part-row" data-action="toggle-chassis">
              <span class="creo-icon-prt">🛸</span>
              <span class="creo-node-code" style="flex:1;">ID_EXTERIOR_SHELL.surf</span>
              <button type="button" class="tree-act-btn ${treeUiState.showChassis ? 'on' : 'off'}" title="显隐统一 ID 外观壳体 (背面后盖Deco + 侧面轮廓 + 天线分段线)">
                ${treeUiState.showChassis ? '👁' : '🚫'}
              </button>
            </div>
            <div class="creo-node creo-part-row" data-action="toggle-display">
              <span class="creo-icon-prt">🪟</span>
              <span class="creo-node-code" style="flex:1;">DISPLAY_PANEL_ASSY.prt</span>
              <button type="button" class="tree-act-btn ${treeUiState.showDisplay ? 'on' : 'off'}" title="显隐正面底侧前屏总成 (Z=0，与背面 Deco 相反)">
                ${treeUiState.showDisplay ? '👁' : '🚫'}
              </button>
            </div>
            ${filteredKeepouts
              .map((ko) => {
                const st = audit?.componentStatus.get(ko.id) || 'ok';
                const isSel = ko.id === selectedId;
                const isIso = isolatedIds && isolatedIds.has(ko.id) && isolatedIds.size === 1;
                return `
                  <div class="creo-node creo-part-row creo-ko-node ${isSel ? 'selected' : ''}" data-select-id="${ko.id}">
                    <span class="status-pill status-${st}"></span>
                    <span class="modality-badge ko-badge" style="margin-right:3px;">预留</span>
                    <span class="creo-node-code" style="flex:1;">${ko.code}.feat</span>
                    <button type="button" class="tree-act-btn" data-focus-id="${ko.id}" title="镜头聚焦此预留区">🎯</button>
                    <button type="button" class="tree-act-btn ${isIso ? 'iso-active' : ''}" data-iso-id="${ko.id}" title="孤立显示此预留区">🔍</button>
                    <button type="button" class="tree-act-btn ${ko.visible === false ? 'off' : 'on'}" data-vis-id="${ko.id}" title="显隐预留区">
                      ${ko.visible === false ? '🚫' : '👁'}
                    </button>
                  </div>`;
              })
              .join('')}
          </div>`
        }
      </div>
    `;
  }

  // 2. 六大专业子系统总成节点 (SUB_*.asm -> *.prt -> 展开特征子项)
  for (const cat of DOMAIN_CATEGORIES) {
    const items = grouped.get(cat.id) || [];
    const isStructMidframe = cat.id === 'struct_emi';
    if (items.length === 0 && !(isStructMidframe && !abnormalOnly)) continue;

    const grpKey = `GRP_${cat.id}`;
    const isCollapsed = treeUiState.collapsedGroups.has(grpKey);
    const grpStatus = rankStatus(items);
    const allVisible = items.every((it) => it.visible !== false);
    const grpIdsStr = items.map((it) => it.id).join(',');
    const isGrpIsolated =
      isolatedIds &&
      items.length > 0 &&
      isolatedIds.size === items.length &&
      items.every((it) => isolatedIds.has(it.id));

    const mf = scheme.midframe;
    const mfGenerated = Boolean(mf && mf.generated);
    const mfVisible = mf ? mf.visible !== false : true;
    const midframeRowHtml = isStructMidframe
      ? `
        <div class="creo-part-wrap">
          <div class="creo-node creo-part-row" style="border-left:2px solid ${mfGenerated ? '#10b981' : '#f59e0b'};">
            <span class="creo-icon-prt">🔩</span>
            <div class="creo-part-main" style="flex:1;min-width:0;">
              <div class="creo-part-line1" style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;">
                <span class="creo-node-code">MID_HOUSING.prt</span>
                ${
                  mfGenerated
                    ? `<span class="modality-badge" style="background:rgba(16,185,129,0.12);color:#047857;border-color:rgba(16,185,129,0.35);">${mf.pocketCount || 0} 避让槽</span>`
                    : `<span class="modality-badge" style="background:rgba(245,158,11,0.14);color:#b45309;border-color:rgba(245,158,11,0.35);">待生成</span>`
                }
              </div>
              <div class="creo-part-line2" style="font-size:10px;color:#64748b;">
                ${mfGenerated ? '外圈中框(天线分段) + 内部承载框架' : '需在主要器件摆放完成后生成中框总成'}
              </div>
            </div>
            ${
              mfGenerated
                ? `<button type="button" class="tree-act-btn" data-action="generate-midframe" title="重新基于当前布局生成中框">🔄</button>
                   <button type="button" class="tree-act-btn ${mfVisible ? 'on' : 'off'}" data-action="toggle-midframe" title="显隐结构中框">${mfVisible ? '👁' : '🚫'}</button>`
                : `<button type="button" class="tree-act-btn" data-action="generate-midframe" title="基于当前器件布局生成结构中框" style="width:auto;padding:0 6px;font-size:10px;background:#fef3c7;border-color:#f59e0b;color:#92400e;">⚡ 基于当前布局生成中框</button>`
            }
          </div>
        </div>`
      : '';

    html += `
      <div class="creo-group-block">
        <div class="creo-node creo-subasm-row" data-toggle-grp="${grpKey}">
          <span class="creo-chevron">${isCollapsed ? '▸' : '▾'}</span>
          <span class="status-pill status-${grpStatus}"></span>
          <span class="creo-color-bar" style="background:${cat.color};"></span>
          <div class="creo-subasm-title">
            <span class="creo-node-code">${cat.subAsmCode}</span>
            <span class="creo-node-sub">${cat.name} (${items.length})</span>
          </div>
          <button type="button" class="tree-act-btn" data-focus-grp="${grpIdsStr}" title="聚焦整个子总成">🎯</button>
          <button type="button" class="tree-act-btn ${isGrpIsolated ? 'iso-active' : ''}" data-iso-grp="${grpIdsStr}" title="孤立显示此子总成">🔍</button>
          <button type="button" class="tree-act-btn ${allVisible ? 'on' : 'off'}" data-vis-grp="${cat.id}" title="整组显隐切换">
            ${allVisible ? '👁' : '🚫'}
          </button>
        </div>

        ${
          isCollapsed
            ? ''
            : `<div class="creo-children">
                ${midframeRowHtml}
                ${items
                  .map((c) => {
                    const st = audit?.componentStatus.get(c.id) || 'ok';
                    const isSel = c.id === selectedId;
                    const isExpanded = treeUiState.expandedParts.has(c.id);
                    const isDual = Boolean(c.stepFile);
                    const isPartIso = isolatedIds && isolatedIds.size === 1 && isolatedIds.has(c.id);
                    const ghostCls = isolatedIds && !isolatedIds.has(c.id) ? 'is-ghosted' : '';

                    return `
                      <div class="creo-part-wrap ${ghostCls}">
                        <div class="creo-node creo-part-row ${isSel ? 'selected' : ''}" data-select-id="${c.id}">
                          <span class="creo-chevron part-exp-btn" data-exp-part="${c.id}" title="展开零件特征与CSYS基准">${isExpanded ? '▾' : '▸'}</span>
                          <span class="status-pill status-${st}"></span>
                          <div class="creo-part-main">
                            <div class="creo-part-line1">
                              <span class="creo-node-code">${c.code}.prt</span>
                              ${isDual ? `<span class="modality-badge">B-Rep</span>` : ''}
                            </div>
                            <div class="creo-part-line2">${c.name}</div>
                          </div>
                          <button type="button" class="tree-act-btn" data-focus-id="${c.id}" title="镜头聚焦此零件">🎯</button>
                          <button type="button" class="tree-act-btn ${isPartIso ? 'iso-active' : ''}" data-iso-id="${c.id}" title="孤立显示此零件">🔍</button>
                          <button type="button" class="tree-act-btn ${c.visible === false ? 'off' : 'on'}" data-vis-id="${c.id}" title="切换显隐">
                            ${c.visible === false ? '🚫' : '👁'}
                          </button>
                        </div>
                        ${
                          isExpanded
                            ? `
                          <div class="creo-part-features">
                            <div class="creo-feat-item">
                              <span class="creo-feat-tag">基准</span>
                              <code>Top_Skel::${c.csys || 'CSYS_' + c.code}</code>
                            </div>
                            <div class="creo-feat-item">
                              <span class="creo-feat-tag">位姿</span>
                              <span>X=${Number(c.cx).toFixed(2)} Y=${Number(c.cy).toFixed(2)} Z0=${Number(c.z0).toFixed(2)} (${c.rotZ || 0}°)</span>
                            </div>
                            <div class="creo-feat-item">
                              <span class="creo-feat-tag">包络</span>
                              <span>${Number(c.l).toFixed(2)}×${Number(c.w).toFixed(2)}×${Number(c.h).toFixed(2)}mm (余量+${Number(c.margin || 0.15).toFixed(2)})</span>
                            </div>
                            <div class="creo-feat-item">
                              <span class="creo-feat-tag">精确源</span>
                              <span>${c.stepFile || `${c.code}.step`}</span>
                            </div>
                          </div>`
                            : ''
                        }
                      </div>`;
                  })
                  .join('')}
              </div>`
        }
      </div>
    `;
  }

  if (comps.length > 0 && html.indexOf('creo-part-wrap') === -1 && filteredKeepouts.length === 0) {
    html += `<div class="empty-hint">当前筛选条件下无匹配模型节点</div>`;
  }

  html += `</div>`;
  container.innerHTML = html;

  // 绑定模型树交互事件
  container.querySelectorAll('[data-toggle-grp]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      const g = el.dataset.toggleGrp;
      if (treeUiState.collapsedGroups.has(g)) treeUiState.collapsedGroups.delete(g);
      else treeUiState.collapsedGroups.add(g);
      renderCreoModelTree(container, ctx);
    });
  });

  container.querySelectorAll('[data-exp-part]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const pid = el.dataset.expPart;
      if (treeUiState.expandedParts.has(pid)) treeUiState.expandedParts.delete(pid);
      else treeUiState.expandedParts.add(pid);
      renderCreoModelTree(container, ctx);
    });
  });

  container.querySelectorAll('[data-select-id]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('button') || e.target.classList.contains('part-exp-btn')) return;
      onSelectPart(el.dataset.selectId);
    });
    el.addEventListener('dblclick', (e) => {
      if (e.target.closest('button')) return;
      onFocusIds([el.dataset.selectId]);
    });
  });

  container.querySelectorAll('[data-vis-id]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onTogglePartVis(btn.dataset.visId);
    });
  });

  container.querySelectorAll('[data-vis-grp]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const catId = btn.dataset.visGrp;
      const catItems = grouped.get(catId) || [];
      onToggleGroupVis(catItems);
    });
  });

  container.querySelectorAll('[data-focus-id]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onSelectPart(btn.dataset.focusId);
      onFocusIds([btn.dataset.focusId]);
    });
  });

  container.querySelectorAll('[data-focus-grp]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const ids = btn.dataset.focusGrp.split(',').filter(Boolean);
      onFocusIds(ids);
    });
  });

  container.querySelectorAll('[data-iso-id]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onToggleIsolateIds([btn.dataset.isoId]);
    });
  });

  container.querySelectorAll('[data-iso-grp]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const ids = btn.dataset.isoGrp.split(',').filter(Boolean);
      onToggleIsolateIds(ids);
    });
  });

  container.querySelector('[data-action="toggle-chassis"]')?.addEventListener('click', () => onToggleChassis());
  container.querySelector('[data-action="toggle-display"]')?.addEventListener('click', () => onToggleDisplay());
  container.querySelector('[data-action="import-skeleton"]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    onImportProjectSkeleton?.();
  });
  container.querySelectorAll('[data-action="generate-midframe"]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onGenerateMidframe?.();
    });
  });
  container.querySelector('[data-action="toggle-midframe"]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    onToggleMidframeVis?.();
  });
}

// ==================== 3. 多维分类器件与外部模型导入中心渲染器 ====================
export function renderCategorizedAssetHub(container, ctx) {
  const {
    catalog,
    assetFilterState, // { source: 'standard' | 'brep' | 'mesh', category: 'all' | catId, search: '' }
    onAddStandardTemplate,
    onLoadBrepModel,
    onLoadLocalMesh
  } = ctx;

  if (!container) return;

  const q = (assetFilterState.search || '').trim().toLowerCase();
  const catFilter = assetFilterState.category || 'all';
  const source = assetFilterState.source || 'standard';

  // 组装统一结构的资产条目
  let entries = [];
  if (source === 'standard') {
    entries = (catalog.templates || []).map((tpl, idx) => ({
      kind: 'standard',
      raw: tpl,
      idx,
      code: tpl.code,
      title: tpl.name,
      subtitle: `${tpl.l} × ${tpl.w} × ${tpl.h} mm`,
      badge: tpl.category === 'parametric' ? '参数包络' : '标准总成',
      domainCategory: inferDomainCategory(tpl)
    }));
  } else if (source === 'brep') {
    entries = (catalog.brepModels || []).map((b, idx) => {
      const fname = typeof b === 'string' ? b : b.filename || b.stepFilename || `part_${idx}.step`;
      return {
        kind: 'brep',
        raw: b,
        idx,
        code: fname.replace(/\.(step|stp|iges|igs|brep)$/i, ''),
        title: fname,
        subtitle: 'ISO-10303-21 精确 B-Rep 实体',
        badge: 'STEP 0.001mm',
        domainCategory: inferDomainCategory(fname)
      };
    });
  } else {
    entries = (catalog.localModels || []).map((m, idx) => ({
      kind: 'mesh',
      raw: m,
      idx,
      code: m.filename,
      title: m.filename,
      subtitle: `本地轻量化三维网格 (.${m.ext || 'glb'})`,
      badge: String(m.ext || 'GLB').toUpperCase(),
      domainCategory: inferDomainCategory(m.filename)
    }));
  }

  const filtered = entries.filter((e) => {
    if (catFilter !== 'all' && e.domainCategory !== catFilter) return false;
    if (!q) return true;
    return `${e.title} ${e.code} ${e.subtitle}`.toLowerCase().includes(q);
  });

  // 按 6 大分类分组展示，告别杂乱平铺
  const byCat = new Map();
  for (const cat of DOMAIN_CATEGORIES) byCat.set(cat.id, []);
  for (const item of filtered) {
    byCat.get(item.domainCategory).push(item);
  }

  if (filtered.length === 0) {
    container.innerHTML = `<div class="empty-hint">该分类下暂无模型，可切换上方来源或导入外部 CAD 文件</div>`;
    return;
  }

  let html = '';
  for (const cat of DOMAIN_CATEGORIES) {
    const list = byCat.get(cat.id) || [];
    if (list.length === 0) continue;

    html += `
      <div class="asset-cat-group">
        <div class="asset-cat-header">
          <span class="creo-color-bar" style="background:${cat.color};"></span>
          <span>${cat.name}</span>
          <span class="asset-cat-count">${list.length}</span>
        </div>
        <div class="asset-cards-list">
          ${list
            .map(
              (it) => `
            <div class="asset-row-card" data-entry-kind="${it.kind}" data-entry-idx="${it.idx}">
              <div class="asset-row-info">
                <div class="asset-row-title">
                  <span>${it.title}</span>
                  <span class="modality-badge">${it.badge}</span>
                </div>
                <div class="asset-row-sub">${it.code} · ${it.subtitle}</div>
              </div>
              <button type="button" class="btn btn-sm btn-add-asset">+ 放入</button>
            </div>`
            )
            .join('')}
        </div>
      </div>
    `;
  }

  container.innerHTML = html;

  container.querySelectorAll('.asset-row-card').forEach((card) => {
    card.addEventListener('click', () => {
      const kind = card.dataset.entryKind;
      const idx = Number(card.dataset.entryIdx);
      if (kind === 'standard') onAddStandardTemplate(catalog.templates[idx]);
      else if (kind === 'brep') onLoadBrepModel(catalog.brepModels[idx]);
      else onLoadLocalMesh(catalog.localModels[idx]);
    });
  });
}

// ==================== 4. 堆叠齐套清单 (Stacking BOM Checklist) 面板渲染器 ====================
export function renderStackingBomChecklist(container, bomAudit, callbacks) {
  const { onSelectMatchedItem, onQuickFillMissingRule } = callbacks;
  if (!container || !bomAudit) return;

  // 按必选缺失优先、其次必选已齐套、最后可选预留分组，一目了然
  const rowsHtml = bomAudit.rows
    .map((row, idx) => {
      const { rule, matched, matches, status } = row;
      const catMeta = getCategoryMeta(rule.domainCategory);
      const statusBadge =
        status === 'ok'
          ? `<span class="bom-tag bom-ok">已就位 ×${matches.length}</span>`
          : status === 'missing_req'
          ? `<span class="bom-tag bom-err">缺失必选!</span>`
          : `<span class="bom-tag bom-opt">待设预留</span>`;

      const matchedSub = matched
        ? `<div class="bom-match-link" data-jump-id="${matches[0].id}" title="点击在 3D 视口定位该器件">
             ↳ 已匹配: <code>${matches.map((m) => m.code).join(', ')}</code>
           </div>`
        : `<div class="bom-missing-sub">${rule.required ? '当前方案未检测到此核心功能模组' : '建议规划该空间保护/减胶预留区'}</div>`;

      const actionBtn = !matched
        ? `<button type="button" class="btn btn-sm ${rule.required ? 'btn-primary' : 'btn-keepout'}" data-fill-idx="${idx}">
             + 补齐
           </button>`
        : `<button type="button" class="btn btn-sm" data-locate-id="${matches[0].id}" title="聚焦查看">定位</button>`;

      return `
        <div class="bom-check-card status-border-${status}">
          <div class="bom-card-main">
            <div class="bom-card-head">
              <span class="creo-color-bar" style="background:${catMeta.color};"></span>
              <strong class="bom-item-title">${rule.label}</strong>
              ${statusBadge}
            </div>
            ${matchedSub}
          </div>
          <div class="bom-card-act">${actionBtn}</div>
        </div>
      `;
    })
    .join('');

  container.innerHTML = rowsHtml;

  container.querySelectorAll('[data-jump-id], [data-locate-id]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.dataset.jumpId || el.dataset.locateId;
      if (id) onSelectMatchedItem(id);
    });
  });

  container.querySelectorAll('[data-fill-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const row = bomAudit.rows[Number(btn.dataset.fillIdx)];
      if (row) onQuickFillMissingRule(row.rule);
    });
  });
}
