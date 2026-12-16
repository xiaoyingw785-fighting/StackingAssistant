// section2d.js - 支持异形阶梯子结构、ID四曲星环曲面实时剖切与空间预留/避让槽的实时工程级 Z 向层叠剖面图
import { buildOBB2D, getComponentWorldSubVolumes, evaluateIdSurfaceAt } from './spatialEngine.js';
import { getKeepoutKindMeta } from './keepoutVisualizer.js';

export class LiveSection2D {
  constructor(canvas, onSelectComponent = () => {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelectComponent = onSelectComponent;

    this.axis = 'y';
    this.cutPos = 61.0; // 默认切过异形主板+压片+SIM座或电池仓，直观展示多阶层叠
    this.phoneSpec = { length: 151, width: 75.6, thickness: 8.3, wallThickness: 1.8, backCoverThickness: 0.7 };
    this.idConstraint = null;
    this.components = [];
    this.keepouts = [];
    this.selectedId = null;
    this.statusMap = new Map();
    this.hitRects = [];

    this.resizeObserver = new ResizeObserver(() => this.render());
    this.resizeObserver.observe(this.canvas.parentElement);

    this.canvas.addEventListener('pointerdown', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      for (let i = this.hitRects.length - 1; i >= 0; i--) {
        const r = this.hitRects[i];
        if (px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h) {
          this.onSelectComponent(r.id);
          break;
        }
      }
    });
  }

  updateState({ axis, cutPos, phoneSpec, idConstraint, components, keepouts, selectedId, statusMap }) {
    if (axis !== undefined) this.axis = axis;
    if (cutPos !== undefined) this.cutPos = cutPos;
    if (phoneSpec) this.phoneSpec = phoneSpec;
    if (idConstraint !== undefined) this.idConstraint = idConstraint;
    if (components) this.components = components;
    if (keepouts) this.keepouts = keepouts;
    if (selectedId !== undefined) this.selectedId = selectedId;
    if (statusMap) this.statusMap = statusMap;
    this.render();
  }

  _intersectOBBWithLine(obb, axis, cutVal) {
    const pts = obb.corners;
    const hits = [];

    for (let i = 0; i < 4; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % 4];
      if (axis === 'y') {
        if ((a.y <= cutVal && b.y >= cutVal) || (b.y <= cutVal && a.y >= cutVal)) {
          if (Math.abs(b.y - a.y) < 1e-6) hits.push(a.x, b.x);
          else hits.push(a.x + ((cutVal - a.y) / (b.y - a.y)) * (b.x - a.x));
        }
      } else {
        if ((a.x <= cutVal && b.x >= cutVal) || (b.x <= cutVal && a.x >= cutVal)) {
          if (Math.abs(b.x - a.x) < 1e-6) hits.push(a.y, b.y);
          else hits.push(a.y + ((cutVal - a.x) / (b.x - a.x)) * (b.y - a.y));
        }
      }
    }

    if (hits.length < 2) return null;
    const minT = Math.min(...hits);
    const maxT = Math.max(...hits);
    if (maxT - minT < 0.05) return null;
    return [minT, maxT];
  }

  _drawDiagonalHatch(ctx, rx, ry, rw, rh, strokeStyle) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(rx, ry, rw, rh);
    ctx.clip();
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = 1;
    const step = 7;
    for (let x = rx - rh; x < rx + rw + rh; x += step) {
      ctx.beginPath();
      ctx.moveTo(x, ry + rh);
      ctx.lineTo(x + rh, ry);
      ctx.stroke();
    }
    ctx.restore();
  }

  render() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const w = Math.max(240, parent.clientWidth);
    const h = Math.max(100, parent.clientHeight);
    const dpr = window.devicePixelRatio || 1;

    if (this.canvas.width !== w * dpr || this.canvas.height !== h * dpr) {
      this.canvas.width = w * dpr;
      this.canvas.height = h * dpr;
      this.canvas.style.width = `${w}px`;
      this.canvas.style.height = `${h}px`;
    }

    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    this.hitRects = [];

    const spanMm = this.axis === 'y' ? this.phoneSpec.length : this.phoneSpec.width;
    const thickMm = this.phoneSpec.thickness;
    const wallMm = this.idConstraint?.zoneWalls?.sideFrame ?? this.phoneSpec.wallThickness;
    const backMm = this.phoneSpec.backCoverThickness || 0.70;
    const domeExtra = this.idConstraint?.decoSpec?.domeExtraHeight ? Number(this.idConstraint.decoSpec.domeExtraHeight) : 0;
    const maxZMm = Math.max(thickMm + domeExtra + 0.35, 8.8);

    const padX = 36;
    const padTop = 16;
    const padBtm = 22;

    const drawW = w - padX * 2;
    const drawH = h - padTop - padBtm;
    const scaleX = drawW / spanMm;
    const scaleZ = drawH / maxZMm;

    const toPxX = (mm) => padX + mm * scaleX;
    const baseBottomY = padTop + drawH;
    const toPxY = (zMm) => baseBottomY - zMm * scaleZ;

    // 高度网格与标尺 (Creo 工程图浅底深线风格)
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 1;
    for (let z = 0; z <= Math.ceil(maxZMm); z += 2) {
      const py = toPxY(z);
      ctx.beginPath();
      ctx.moveTo(padX - 6, py);
      ctx.lineTo(padX + drawW + 6, py);
      ctx.stroke();

      ctx.fillStyle = '#475569';
      ctx.font = '10px monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(`${z}`, padX - 8, py);
    }

    const stepMm = spanMm > 100 ? 20 : 10;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let x = 0; x <= spanMm; x += stepMm) {
      ctx.fillStyle = '#475569';
      ctx.fillText(`${x}mm`, toPxX(x), baseBottomY + 5);
    }

    // 1. 外壳剖面：若启用 ID 曲面约束，沿剖面采样 120 点绘制真实四曲后盖 + 星环 Deco 凸台 + 安全壁厚虚线
    if (this.idConstraint) {
      const N = 120;
      const samples = [];
      for (let i = 0; i <= N; i++) {
        const s = (i / N) * spanMm;
        const cx = this.axis === 'y' ? s : this.cutPos;
        const cy = this.axis === 'y' ? this.cutPos : s;
        const surf = evaluateIdSurfaceAt(cx, cy, this.phoneSpec, this.idConstraint);
        samples.push({ s, ...surf });
      }

      // 四曲后盖 + Deco 凸台壁厚带填充
      ctx.save();
      ctx.beginPath();
      samples.forEach((p, idx) => {
        if (idx === 0) ctx.moveTo(toPxX(p.s), toPxY(p.backSurfaceZ));
        else ctx.lineTo(toPxX(p.s), toPxY(p.backSurfaceZ));
      });
      for (let i = samples.length - 1; i >= 0; i--) {
        ctx.lineTo(toPxX(samples[i].s), toPxY(samples[i].backSafeMaxZ));
      }
      ctx.closePath();
      ctx.fillStyle = 'rgba(56, 189, 248, 0.18)';
      ctx.fill();

      // 后盖外轮廓实线
      ctx.beginPath();
      samples.forEach((p, idx) => {
        if (idx === 0) ctx.moveTo(toPxX(p.s), toPxY(p.backSurfaceZ));
        else ctx.lineTo(toPxX(p.s), toPxY(p.backSurfaceZ));
      });
      ctx.strokeStyle = '#1b6ca8';
      ctx.lineWidth = 1.8;
      ctx.stroke();

      // 后盖内安全壁厚虚线
      ctx.beginPath();
      samples.forEach((p, idx) => {
        if (idx === 0) ctx.moveTo(toPxX(p.s), toPxY(p.backSafeMaxZ));
        else ctx.lineTo(toPxX(p.s), toPxY(p.backSafeMaxZ));
      });
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = '#007a3d';
      ctx.lineWidth = 1.3;
      ctx.stroke();

      // 四曲前屏盖板带与安全壁厚虚线
      ctx.setLineDash([]);
      ctx.beginPath();
      samples.forEach((p, idx) => {
        if (idx === 0) ctx.moveTo(toPxX(p.s), toPxY(p.frontScreenZ));
        else ctx.lineTo(toPxX(p.s), toPxY(p.frontScreenZ));
      });
      for (let i = samples.length - 1; i >= 0; i--) {
        ctx.lineTo(toPxX(samples[i].s), toPxY(samples[i].frontSafeMinZ));
      }
      ctx.closePath();
      ctx.fillStyle = 'rgba(148, 163, 184, 0.22)';
      ctx.fill();

      ctx.beginPath();
      samples.forEach((p, idx) => {
        if (idx === 0) ctx.moveTo(toPxX(p.s), toPxY(p.frontSafeMinZ));
        else ctx.lineTo(toPxX(p.s), toPxY(p.frontSafeMinZ));
      });
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.72)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.restore();

      // 黑色中框侧壁
      ctx.fillStyle = 'rgba(51, 65, 85, 0.82)';
      ctx.fillRect(toPxX(0), toPxY(thickMm), wallMm * scaleX, thickMm * scaleZ);
      ctx.fillRect(toPxX(spanMm - wallMm), toPxY(thickMm), wallMm * scaleX, thickMm * scaleZ);
    } else {
      // 拉丝银 CNC 内支撑底板 (0 ~ backMm) + 阳极黑左右中框壁 + 顶部 OLED 全面屏总成
      ctx.fillStyle = 'rgba(184, 194, 204, 0.55)';
      ctx.fillRect(toPxX(wallMm), toPxY(backMm), (spanMm - wallMm * 2) * scaleX, backMm * scaleZ);

      // 黑色中框侧壁
      ctx.fillStyle = 'rgba(51, 65, 85, 0.85)';
      ctx.fillRect(toPxX(0), toPxY(thickMm), wallMm * scaleX, thickMm * scaleZ);
      ctx.fillRect(toPxX(spanMm - wallMm), toPxY(thickMm), wallMm * scaleX, thickMm * scaleZ);

      // 顶部全面屏盖板玻璃与OLED层
      const glassT = 0.72;
      ctx.fillStyle = 'rgba(14, 165, 233, 0.18)';
      ctx.fillRect(toPxX(0.6), toPxY(thickMm), (spanMm - 1.2) * scaleX, glassT * scaleZ);
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.42)';
      ctx.strokeRect(toPxX(0.6), toPxY(thickMm), (spanMm - 1.2) * scaleX, glassT * scaleZ);
    }

    // 1.5 绘制中框减胶避让槽底层口袋 (先绘制减胶槽以真实体现中框局部下沉挖空)
    const renderKeepoutSlice = (ko) => {
      if (!ko || ko.visible === false) return;
      const koObb = buildOBB2D(ko.cx, ko.cy, ko.l, ko.w, ko.rotZ || 0);
      const seg = this._intersectOBBWithLine(koObb, this.axis, this.cutPos);
      if (!seg) return;

      const [t0, t1] = seg;
      const rx = toPxX(t0);
      const rw = Math.max(3, (t1 - t0) * scaleX);
      const zTop = (Number(ko.z0) || 0) + (Number(ko.h) || 0.45);
      const ry = toPxY(zTop);
      const rh = Math.max(3, (Number(ko.h) || 0.45) * scaleZ);

      const meta = getKeepoutKindMeta(ko.kind);
      const status = this.statusMap.get(ko.id) || 'ok';
      const isSel = ko.id === this.selectedId;

      if (meta.kind === 'midframe_cutout') {
        // 先用深底色挖穿中框银色底板，表达真实 CNC 减胶避让槽
        ctx.fillStyle = '#0b1222';
        ctx.fillRect(rx, ry, rw, rh);
      }

      const strokeCol =
        status === 'error'
          ? '#ef4444'
          : status === 'warn'
          ? '#f59e0b'
          : isSel
          ? '#38bdf8'
          : meta.color;

      ctx.save();
      ctx.fillStyle =
        status === 'error'
          ? 'rgba(239, 68, 68, 0.28)'
          : meta.kind === 'midframe_cutout'
          ? 'rgba(6, 182, 212, 0.24)'
          : meta.kind === 'antenna_keepout'
          ? 'rgba(244, 63, 94, 0.18)'
          : 'rgba(168, 85, 247, 0.20)';
      ctx.fillRect(rx, ry, rw, rh);

      this._drawDiagonalHatch(ctx, rx, ry, rw, rh, `${strokeCol}66`);

      ctx.setLineDash([5, 3]);
      ctx.lineWidth = isSel ? 2.0 : 1.3;
      ctx.strokeStyle = strokeCol;
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.restore();

      this.hitRects.push({ id: ko.id, x: rx, y: ry, w: rw, h: rh });

      if (rw > 22) {
        ctx.save();
        ctx.fillStyle = strokeCol;
        ctx.shadowColor = 'rgba(0,0,0,0.92)';
        ctx.shadowBlur = 3;
        ctx.font = 'bold 10px Consolas, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        const tag = rw > 70 ? `[${meta.shortTag}] ${Number(ko.h).toFixed(3)}mm` : `[${meta.shortTag}]`;
        ctx.fillText(tag, rx + rw / 2, Math.max(12, ry - 2));
        ctx.restore();
      }
    };

    for (const ko of this.keepouts) {
      if (getKeepoutKindMeta(ko.kind).kind === 'midframe_cutout') {
        renderKeepoutSlice(ko);
      }
    }

    // 2. 逐个器件切片绘制真实的阶梯复合子体积 (PCB板层、屏蔽罩层、镜筒台阶、FPC排线层、悬浮压片层)
    for (const comp of this.components) {
      if (comp.visible === false) continue;
      const subVols = getComponentWorldSubVolumes(comp);
      const status = this.statusMap.get(comp.id) || 'ok';
      const isSel = comp.id === this.selectedId;

      let labelAnchor = null;

      for (const sv of subVols) {
        const seg = this._intersectOBBWithLine(sv.obb, this.axis, this.cutPos);
        if (!seg) continue;

        const [t0, t1] = seg;
        const rx = toPxX(t0);
        const rw = Math.max(2, (t1 - t0) * scaleX);
        const ry = toPxY(sv.zMax);
        const rh = Math.max(2, sv.dh * scaleZ);

        const strokeColor =
          status === 'error'
            ? '#dc2626'
            : status === 'warn'
            ? '#d97706'
            : isSel
            ? '#1b6ca8'
            : '#475569';

        ctx.save();
        ctx.fillStyle = status === 'error' ? 'rgba(239, 68, 68, 0.42)' : (sv.color || comp.color || '#334155');
        ctx.globalAlpha = status === 'error' ? 1 : isSel ? 0.88 : 0.76;
        ctx.fillRect(rx, ry, rw, rh);

        ctx.globalAlpha = 1;
        ctx.lineWidth = isSel ? 1.8 : 1.0;
        ctx.strokeStyle = strokeColor;
        ctx.strokeRect(rx, ry, rw, rh);
        ctx.restore();

        this.hitRects.push({ id: comp.id, x: rx, y: ry, w: rw, h: rh });

        if (!labelAnchor || rw * rh > labelAnchor.area) {
          labelAnchor = { rx, ry, rw, rh, area: rw * rh };
        }
      }

      if (labelAnchor && labelAnchor.rw > 26 && labelAnchor.rh > 10) {
        ctx.save();
        ctx.fillStyle = '#f8fafc';
        ctx.shadowColor = 'rgba(0,0,0,0.85)';
        ctx.shadowBlur = 3;
        ctx.font = '600 11px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const shortCode = comp.code.replace('_ASSY', '').replace('_LOGIC', '');
        const txt = labelAnchor.rw > 78 ? `${shortCode} (${comp.h.toFixed(2)}mm)` : shortCode;
        ctx.fillText(txt, labelAnchor.rx + labelAnchor.rw / 2, labelAnchor.ry + labelAnchor.rh / 2);
        ctx.restore();
      }
    }

    // 3. 绘制顶层禁布区与FPC过线预留区虚线框 (叠加在器件上方以便一眼识别禁布侵入)
    for (const ko of this.keepouts) {
      if (getKeepoutKindMeta(ko.kind).kind !== 'midframe_cutout') {
        renderKeepoutSlice(ko);
      }
    }
  }
}
