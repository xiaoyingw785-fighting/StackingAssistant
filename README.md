# StackingAssistant Desktop v3.0 · 手机顶层堆叠架构与 0.001mm 双级精算桌面平台

面向智能手机**顶层堆叠架构师（MD / System Architect）**的本地桌面融合工作台：将**家装级 60FPS 轻量化拖拽排版**、**OpenCASCADE (OCCT) `0.001 mm` 微米级 B-Rep 精确测距**、**中框预留/避让槽（Keep-Out / Cutout）规划**与**本地 PTC Creo 异步双向融合桥接**打通为一个完整闭环。

---

## 一、 一键启动方式

1. **桌面独立客户端模式（推荐）**：
   双击 [StackingDesktop.bat](file:///D:/StackingAssistant/StackingDesktop.bat)（或执行 `node desktop\desktop-launcher.js`）
   - 自动拉起并守护 **OCCT B-Rep 几何侧车 (`127.0.0.1:3081`)** 与 **主控 IPC 网关 (`127.0.0.1:3080`)**；
   - 自动打开无地址栏的原生独立桌面窗口，退出窗口时自动回收后台几何侧车进程。
2. **开发 / Web 服务模式**：
   双击 [start.bat](file:///D:/StackingAssistant/start.bat) 并访问 `http://localhost:3080`。

---

## 二、 三体融合工程目录结构

```text
D:\StackingAssistant\
├── StackingDesktop.bat           # 一键启动独立桌面客户端 (自动拉起 OCCT 侧车 + 网关 + 原生桌面窗口)
├── ARCHITECTURE_DESKTOP_V3.md    # 三体融合系统架构与接口契约规范
├── desktop\
│   └── desktop-launcher.js       # 桌面宿主守护进程与子进程生命周期管理器
├── occt-sidecar\                 # 本地常驻 OpenCASCADE (C++ WASM + Float64 解析几何) 侧车 (:3081)
│   ├── occt_server.js            # B-Rep 内存句柄池、0.001mm Tier-2 精算、STEP 转 GLB 服务
│   ├── analytical_solver.js      # Float64 解析曲面/圆角 R 角测距 + 0.002mm MeshBVH/CSG 穿透求解器
│   ├── step_generator.js         # 标准 ISO-10303-21 STEP AP214 多实体 B-Rep 生成与布尔减胶槽修改器
│   ├── glb_encoder.js            # Khronos glTF 2.0 (.glb) 二进制网格与法线/材质序列化器
│   └── verify_sidecar.js         # 几何内核 0.001mm 精度自动化基准测试套件
├── creo-bridge\                  # 本地 PTC Creo 异步双向融合桥接器
│   ├── creo_bridge.js            # 本地 Creo 探测、0.001mm SE(3) 骨架契约与 Trail 视角同步脚本生成
│   ├── otk_skeleton_sync.cxx     # Creo Object Toolkit (OTK C++) 异步直连插件参考实现源码
│   └── jlink_skeleton_updater.py # 免编译 Python J-Link / Creoson 骨架参数与保存导出脚本
├── public\                       # 前端 3D/2D 堆叠驾驶舱 (Three.js + 双级测距 + 预留槽设计 + 方案对比)
├── server.js                     # 本地 IPC 主控网关 + data/brep/*.step 保存热回传 (Save-to-Reload) 引擎
└── data\                         # 纯本地工程数据资产包
    ├── brep\                     # 精确模态资产库 (*.step ISO-10303-21 B-Rep 实体模型)
    ├── models\                   # 视觉模态资产库 (*.glb / *.stl 轻量化渲染网格)
    ├── schemes\                  # 多方案分支快照 (含异形器件位姿与 Keep-Out 中框预留区)
    ├── subsystems\               # 子系统并行交付目录 (fs.watch 实时监听热更新)
    └── contracts\                # 发布的 Top_Skeleton 4x4 矩阵 JSON、CSYS+KeepOut CSV 与 Creo Trail 脚本
```

---

## 三、 核心能力与操作指南

1. **类 Creo 多级装配模型树（左侧 `[装配模型树]` 页签）**：
   - 还原 `PHONE_TOP_ASSY.asm` → `TOP_SKELETON.prt`（空间骨架/机壳底盘/前屏/预留组） → `SUB_*.asm`（6 大专业子总成） → `*.prt`（点击 `▸` 可展开零件 `CSYS` 基准、位姿与包络特征）多级树形结构；
   - 支持节点/CSYS 搜索、`仅看异常` 过滤、子总成整组显隐（`👁`）、三维镜头一键聚焦（`🎯` / 双击节点）及**孤立检视模式（`🔍`，其余零件自动 8% 半透虚化且不遮挡拾取）**。
2. **多维分类器件与双模态导入中心（左侧 `[器件与导入]` 页签）**：
   - 顶部支持拖拽或点击导入 `.STEP / .IGES / .BREP`（OCCT 自动离散并驻留 `0.001 mm` B-Rep 句柄）与 `.GLB / .STL`；
   - 按来源（`标准总成库` / `STEP 精确库` / `本地网格库`）与 6 大手机专业子系统（`影像` / `主板` / `电池` / `声学` / `接口` / `结构`）分类检索。
3. **堆叠齐套清单模板与缺件补齐（左侧 `[堆叠清单]` 页签）**：
   - 内置 `直板全功能旗舰标准清单 (10必选)`、`无卡槽 eSIM 超薄清单 (9必选)`、`电竞散热增强旗舰清单 (11必选)`，并支持将当前装配提取 **`存为模板`**；
   - 实时监测必选模组是否遗漏（缺失时页签与右上摘要条自动标红告警），支持单项 **`+ 补齐`** 或 **`一键补齐缺失项`**。
4. **高清晰度分栏看板与 `0.001 mm` 双级测距（右侧三页签）**：
   - **顶部常驻 2×2 摘要条**：实时汇总 `最小净空`、`电芯容量`、`必选模组齐套` 与 `峰厚/占空比`；
   - **`[属性精调]` 页签**：专注选中对象的 `0.001 mm` 位姿与包络微调，集成聚焦、孤立、旋转与切入 Creo 快捷栏；
   - **`[净空审计]` 页签**：拖拽中 `< 2 ms` Tier-1 实时粗筛剪枝，松手后 `220 ms` 自动触发 OCCT B-Rep `0.001 mm` 精算、三维微米标尺及高风险对对比表；
   - **`[Creo协同]` 页签**：集中管理 `切入 Creo 造特征 ↗`、整机 `.GLB` 导出及 `.STEP` 保存即热回传（Save-to-Reload）闭环。
