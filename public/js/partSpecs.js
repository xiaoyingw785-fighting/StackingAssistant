// partSpecs.js - 异形手机器件的复合三维子体积定义与主镜头光轴位姿换算
// 局部坐标系约定 (以器件 cx, cy, z0 为原点):
//   dx: 沿局部长度 X 偏移 (-L/2 .. +L/2)
//   dy: 沿局部宽度 Y 偏移 (-W/2 .. +W/2)
//   zRel: 距器件底面 z0 的高度偏移 (0 .. H)
//   dl, dw, dh: 该子实体在局部 X, Y, Z 方向的毫米尺寸

/**
 * 计算带有 opticalOffset 的光学模组在世界坐标系下的主镜头光轴中心 (optX, optY)
 */
export function getWorldOpticalCenter(comp) {
  if (!comp) return { optX: 0, optY: 0 };
  if (!comp.opticalOffset) {
    return { optX: Number(comp.cx) || 0, optY: Number(comp.cy) || 0 };
  }
  const rad = ((Number(comp.rotZ) || 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = Number(comp.opticalOffset.dx) || 0;
  const dy = Number(comp.opticalOffset.dy) || 0;
  return {
    optX: Number(comp.cx) + dx * cos - dy * sin,
    optY: Number(comp.cy) + dx * sin + dy * cos
  };
}

/**
 * 已知目标世界光轴中心 (optX, optY) 与旋转角 rotZ，反算器件几何中心 (cx, cy)
 * 用于绕主镜头光轴原地旋转与 Deco 孔位磁吸对齐
 */
export function setPoseFromOpticalCenter(comp, optX, optY, rotZ = comp?.rotZ || 0) {
  const rad = ((Number(rotZ) || 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = Number(comp?.opticalOffset?.dx) || 0;
  const dy = Number(comp?.opticalOffset?.dy) || 0;
  const cx = Number((Number(optX) - (dx * cos - dy * sin)).toFixed(3));
  const cy = Number((Number(optY) - (dx * sin + dy * cos)).toFixed(3));
  if (comp) {
    comp.cx = cx;
    comp.cy = cy;
    comp.rotZ = Number(rotZ) || 0;
  }
  return { cx, cy, rotZ: Number(rotZ) || 0 };
}

export function getComponentSubSolids(comp) {
  const L = comp.l;
  const W = comp.w;
  const H = comp.h;

  switch (comp.type) {
    case 'cam_single': {
      const dx = Number(comp.opticalOffset?.dx ?? 0);
      const dy = Number(comp.opticalOffset?.dy ?? 0);
      return [
        { tag: '单摄VCM防抖底座', dx: 0, dy: 0, zRel: 0, dl: L, dw: W, dh: H * 0.62, color: '#334155' },
        { tag: '单摄光学镜筒', dx, dy, zRel: H * 0.62, dl: Math.min(L * 0.78, 12.2), dw: Math.min(W * 0.78, 12.2), dh: H * 0.38, color: '#1e293b' },
        { tag: '侧出FPC连接排线', dx: L * 0.56, dy: 0, zRel: 0.15, dl: Math.max(3.0, L * 0.24), dw: Math.min(W * 0.45, 5.5), dh: 0.55, color: '#18181b' }
      ];
    }

    case 'cam_main': {
      const dx = Number(comp.opticalOffset?.dx ?? -L * 0.08);
      const dy = Number(comp.opticalOffset?.dy ?? 0);
      return [
        { tag: '主摄防抖金属底座', dx: 0, dy: 0, zRel: 0, dl: L, dw: W, dh: H * 0.62, color: '#334155' },
        { tag: '可变光圈光学镜筒', dx, dy, zRel: H * 0.62, dl: Math.min(L * 0.72, 13.2), dw: Math.min(W * 0.78, 13.2), dh: H * 0.38, color: '#1e293b' }
      ];
    }

    case 'cam_tele': {
      const dx = Number(comp.opticalOffset?.dx ?? -L * 0.23);
      const dy = Number(comp.opticalOffset?.dy ?? 0);
      return [
        { tag: '潜望棱镜与导轨腔体', dx: 0, dy: 0, zRel: 0, dl: L, dw: W, dh: H * 0.74, color: '#3b2f4a' },
        { tag: '端头棱镜光学入光筒', dx, dy, zRel: H * 0.74, dl: Math.min(L * 0.44, 11.8), dw: Math.min(W * 0.86, 11.8), dh: H * 0.26, color: '#1e293b' }
      ];
    }

    case 'cam_ultra': {
      const dx = Number(comp.opticalOffset?.dx ?? 0);
      const dy = Number(comp.opticalOffset?.dy ?? 0);
      return [
        { tag: '超广角模组底座', dx: 0, dy: 0, zRel: 0, dl: L, dw: W, dh: H * 0.64, color: '#164e63' },
        { tag: '超广角光学镜筒', dx, dy, zRel: H * 0.64, dl: L * 0.76, dw: W * 0.76, dh: H * 0.36, color: '#0f172a' }
      ];
    }

    case 'cam_dual': {
      // 左侧不对称双摄 CNC 主体 + 右侧延伸出的双排黑色 L 型 FPC 排线与 B2B 插头
      const bodyW = W * 0.76;
      const bodyDy = -W * 0.12;
      return [
        { tag: '主摄金属腔体', dx: -L * 0.22, dy: bodyDy, zRel: 0, dl: L * 0.48, dw: bodyW, dh: H * 0.68, color: '#334155' },
        { tag: '主摄光学镜筒', dx: -L * 0.22, dy: bodyDy, zRel: H * 0.68, dl: L * 0.38, dw: bodyW * 0.82, dh: H * 0.32, color: '#1e293b' },
        { tag: '副摄金属腔体', dx: L * 0.23, dy: bodyDy - W * 0.03, zRel: 0, dl: L * 0.44, dw: bodyW * 0.90, dh: H * 0.64, color: '#475569' },
        { tag: '副摄光学镜筒', dx: L * 0.23, dy: bodyDy - W * 0.03, zRel: H * 0.64, dl: L * 0.34, dw: bodyW * 0.74, dh: H * 0.30, color: '#1e293b' },
        { tag: '双排FPC折弯排线', dx: L * 0.10, dy: W * 0.34, zRel: 0.15, dl: L * 0.64, dw: W * 0.30, dh: 0.75, color: '#18181b' }
      ];
    }

    case 'truedepth': {
      // 顶部银色异形金属传感器横梁 + 向下方折弯的多股黑色 FPC 排线
      return [
        { tag: '原深感银色CNC支架', dx: -L * 0.22, dy: 0, zRel: 0.7, dl: L * 0.52, dw: W * 0.94, dh: H - 0.7, color: '#cbd5e1' },
        { tag: '点阵与前摄FPC排线组', dx: L * 0.24, dy: W * 0.08, zRel: 0.05, dl: L * 0.48, dw: W * 0.62, dh: 0.80, color: '#18181b' }
      ];
    }

    case 'earpiece_box': {
      // 多瓣异形黑色注塑音腔 (T/L型阶梯结构 + 不锈钢振膜盖)
      return [
        { tag: '主发声音腔', dx: -L * 0.06, dy: -W * 0.08, zRel: 0, dl: L * 0.76, dw: W * 0.72, dh: H, color: '#27272a' },
        { tag: '侧出导音腔与安装耳', dx: L * 0.18, dy: W * 0.32, zRel: 0, dl: L * 0.50, dw: W * 0.32, dh: H * 0.72, color: '#3f3f46' }
      ];
    }

    case 'mlb_pcb': {
      // 狭长异形阶梯黑金双层主板 (前段缩窄 L 型切角避让听筒 + 中后段宽体 + 阶梯屏蔽罩 + B2B母座排)
      const pcbT = Math.min(1.05, H * 0.28);
      const shieldH = Math.max(0.6, H - pcbT);
      return [
        { tag: '主板前段异形窄颈PCB', dx: -L * 0.31, dy: W * 0.12, zRel: 0, dl: L * 0.38, dw: W * 0.76, dh: pcbT, color: '#18181b' },
        { tag: '主板主躯干高密PCB', dx: L * 0.19, dy: 0, zRel: 0, dl: L * 0.62, dw: W, dh: pcbT, color: '#18181b' },
        { tag: '上层异形金属屏蔽罩', dx: -L * 0.27, dy: W * 0.15, zRel: pcbT, dl: L * 0.30, dw: W * 0.62, dh: shieldH * 0.92, color: '#cbd5e1' },
        { tag: '核心SoC处理器封装', dx: L * 0.05, dy: W * 0.08, zRel: pcbT, dl: L * 0.24, dw: W * 0.56, dh: shieldH * 0.78, color: '#27272a' },
        { tag: '射频功放金属屏蔽罩', dx: L * 0.33, dy: W * 0.05, zRel: pcbT, dl: L * 0.26, dw: W * 0.68, dh: shieldH, color: '#94a3b8' },
        { tag: '镀金B2B连接器阵列', dx: -L * 0.04, dy: -W * 0.34, zRel: pcbT, dl: L * 0.48, dw: W * 0.24, dh: Math.min(1.4, shieldH * 0.55), color: '#eab308' }
      ];
    }

    case 'emi_cowling': {
      // C型镂空冲压不锈钢 B2B 压片盖板
      return [
        { tag: '不锈钢压片主梁', dx: 0, dy: W * 0.22, zRel: 0, dl: L, dw: W * 0.54, dh: H, color: '#e2e8f0' },
        { tag: '压片左折弯扣耳', dx: -L * 0.32, dy: -W * 0.22, zRel: 0, dl: L * 0.34, dw: W * 0.44, dh: H, color: '#cbd5e1' },
        { tag: '压片右折弯扣耳', dx: L * 0.34, dy: -W * 0.20, zRel: 0, dl: L * 0.30, dw: W * 0.46, dh: H, color: '#cbd5e1' }
      ];
    }

    case 'battery': {
      // 纵向哑光黑铝塑膜锂电芯 + 侧边伸出的折弯电源 FPC 排线扣
      const mainW = W * 0.91;
      const mainDy = -W * 0.045;
      return [
        { tag: '黑皮高密锂电芯主体', dx: 0, dy: mainDy, zRel: 0, dl: L * 0.97, dw: mainW, dh: H, color: '#18181b' },
        { tag: '顶部保护板封口台阶', dx: -L * 0.47, dy: mainDy, zRel: 0, dl: L * 0.06, dw: mainW * 0.90, dh: H * 0.58, color: '#27272a' },
        { tag: '侧出电源FPC排线', dx: L * 0.15, dy: W * 0.44, zRel: 0.65, dl: Math.min(14, L * 0.16), dw: W * 0.12, dh: 0.90, color: '#09090b' }
      ];
    }

    case 'taptic_engine': {
      // Taptic Engine 横向线性马达主体 + 左右不对称安装螺丝耳
      return [
        { tag: '线性马达振子腔体', dx: 0, dy: 0, zRel: 0, dl: L * 0.88, dw: W * 0.80, dh: H, color: '#1f2937' },
        { tag: '左CNC螺丝固定耳', dx: -L * 0.12, dy: -W * 0.45, zRel: 0, dl: L * 0.42, dw: W * 0.12, dh: 1.0, color: '#94a3b8' },
        { tag: '右CNC螺丝固定耳', dx: L * 0.15, dy: W * 0.45, zRel: 0, dl: L * 0.42, dw: W * 0.12, dh: 1.0, color: '#94a3b8' }
      ];
    }

    case 'charging_flex': {
      // 尾插金属接口座 + 大跨度 L 型黑色底部主排线总成 (中间大面积镂空绝不误报碰撞！)
      return [
        { tag: '尾插CNC金属接口座', dx: L * 0.24, dy: -W * 0.12, zRel: 0, dl: L * 0.50, dw: W * 0.32, dh: H, color: '#cbd5e1' },
        { tag: '底部双硅麦与气压计封套', dx: L * 0.30, dy: -W * 0.36, zRel: 0, dl: L * 0.32, dw: W * 0.22, dh: H * 0.72, color: '#27272a' },
        { tag: '尾插横向汇流排线', dx: L * 0.12, dy: W * 0.14, zRel: 0.1, dl: L * 0.34, dw: W * 0.48, dh: 0.65, color: '#18181b' },
        { tag: '上行主板连接FPC长臂', dx: -L * 0.20, dy: W * 0.34, zRel: 0.2, dl: L * 0.58, dw: W * 0.24, dh: 0.75, color: '#18181b' }
      ];
    }

    case 'sim_reader': {
      // 冲压不锈钢多孔 SIM 读卡座 + 侧边卡入的镂空金属 SIM 卡托
      return [
        { tag: '不锈钢6孔SIM读卡笼', dx: 0, dy: -W * 0.10, zRel: 0, dl: L * 0.90, dw: W * 0.74, dh: H, color: '#cbd5e1' },
        { tag: '镂空Nano-SIM金属卡托', dx: 0, dy: W * 0.34, zRel: 0.35, dl: L * 0.82, dw: W * 0.28, dh: 1.35, color: '#334155' }
      ];
    }

    case 'btm_speaker': {
      // 底部 L 型异形外放扬声器音腔 (左上切角避让尾插排线与SIM卡座)
      return [
        { tag: '外放音腔主腔体', dx: L * 0.14, dy: 0, zRel: 0, dl: L * 0.70, dw: W * 0.94, dh: H, color: '#18181b' },
        { tag: '音腔侧翼延伸腔', dx: -L * 0.26, dy: W * 0.18, zRel: 0, dl: L * 0.38, dw: W * 0.58, dh: H * 0.86, color: '#27272a' }
      ];
    }

    default:
      return [
        { tag: comp.name || comp.code, dx: 0, dy: 0, zRel: 0, dl: L, dw: W, dh: H, color: comp.color || '#3b82f6' }
      ];
  }
}
