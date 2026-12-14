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

1. **Tier-1 + Tier-2（`0.001 mm`）两级间隙检查流水线**：
   - **拖拽中（Tier-1，`< 2 ms`）**：基于前端复合 `OBB + MeshBVH` 实现 60FPS 实时磁吸与红/黄/绿粗筛，并自动剪枝出距离 `< 2.2 mm` 的高风险邻接对（1~8 对）。
   - **松手后 `220 ms`（Tier-2，`5 ~ 25 ms`）**：前端仅发送高风险零件 ID 与 4×4 位姿矩阵（零模型拷贝）至本地常驻 OCCT 几何侧车，返回精确到 **`0.001 mm`（1 微米）** 的曲面净空真值，并在 3D 视口绘制微米级最近点发光连线与悬浮标尺。
2. **顶层架构师空间预留与中框避让槽（Keep-Out / Cutout）**：
   - 顶栏选择预留类型（`中框减胶避让槽` / `RF天线净空禁布区` / `FPC过线预留通道`）并点击 **`+ 预留/避让槽`**，可在 3D 与 2D 剖面中直接布置、拖拽并以 `0.001 mm` 精度设定槽深与包络，发布基线时自动写入 `Top_Skeleton` 契约与 CSV。
3. **双模态 `.STEP` 原生直导**：
   - 左侧支持一键载入 `data/brep/*.step`（如带八角螺纹柱的 `MIDFRAME_BOSS_BRACKET.step`）或上传外部 `.step/.stp/.iges/.brep` 文件，OCCT 侧车自动离散 `.glb` 供 60FPS 渲染，同时在内存保留 B-Rep 句柄供 `0.001 mm` 测距。
4. **切入 Creo 造特征 & `.STEP` 保存即热回传（Save-to-Reload）**：
   - 点击右侧 **`切入 Creo 造特征 ↗`** 生成带当前 3D 相机视角与 `0.001 mm` `CSYS` 矩阵的唤醒契约与 `.trail` 脚本；
   - 点击 **`模拟 Creo 修改 .STEP 保存回传`**（或在 Creo 中直接另存覆盖 `data/brep/*.step`），网关 `fs.watch` 自动捕获变更、调用 OCCT 重新离散 `.glb`、通过 SSE 秒级热替换前端 3D 模型并自动触发 `0.001 mm` 精检。
