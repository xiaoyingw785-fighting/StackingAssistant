# ID 曲面与关键样条混合约束规范 (v3.2)

1. **核心原则**：
   - **关键样条 / 孔位锚点 (`idConstraint.opticalAnchors` + `splines`)** → 专司 **Deco 光学孔位磁吸对齐**、**绕主镜头光轴原地旋转**、**天线断点/Deco 外环分区**。
   - **导入/参数化 ID 外观曲面 (`idConstraint.surface`)** → 专司 **四曲后盖/前屏/中框/Deco 凸台的实时空间容纳与分区域壁厚检查**。
2. **主镜头光学中心对齐 (`opticalOffset`)**：
   - 光学模组在局部坐标系中定义 `opticalOffset: { dx, dy }`（相对外廓几何中心）。
   - 世界光轴坐标：
     `optX = cx + dx * cos(rotZ) - dy * sin(rotZ)`
     `optY = cy + dx * sin(rotZ) + dy * cos(rotZ)`
   - 拖拽磁吸时将 `(optX, optY)` 吸附至 Deco 孔位圆心 `(ax, ay)`；按 `R` 旋转时保持 `(optX, optY)` 固定，围绕光轴旋转模组姿态。
3. **分区域壁厚 (`zoneWalls`)**：
   - `backCover`: 后盖玻璃曲面最小壁厚（默认 `0.700 mm`）
   - `decoDome`: Deco 凸台区域最小壁厚（默认 `0.450 mm`）
   - `sideFrame`: 中框侧壁最小壁厚（默认 `1.600 mm`）
   - `frontScreen`: 前屏盖板最小壁厚（默认 `1.100 mm`）
