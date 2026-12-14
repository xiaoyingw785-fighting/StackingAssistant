# StackingAssistant Desktop v3.0 · 三体融合架构与多Agent开发接口契约

> 架构目标：面向手机顶层堆叠架构师，融合 **60FPS 家装级轻量化空间排版** + **双级间隙检查（Tier-1 实时粗筛 + Tier-2 OpenCASCADE B-Rep `0.001 mm` 微米级精算）** + **空间预留/避让槽设计（Keep-Out / Mid-frame Cutout）** + **本地桌面宿主与 Creo 异步双向桥接（Push-to-Skeleton / Jump-to-Creo / STEP Save-to-Reload）**。

---

## 1. 统一空间基准与坐标系契约 (`SE(3)` 零误差对齐)

* **长度单位**：毫米（`mm`），Tier-2 内核采用 `Float64` 双精度计算，对外精确到 **`0.001 mm`（1 微米，小数点后 3 位）**。
* **整机全局坐标系 (`Top_Skeleton.prt`)**：
  * `X`: `0.000 .. 151.000 mm`（整机长度方向，顶部镜头端 → 底部尾插端）
  * `Y`: `0.000 .. 75.600 mm`（整机宽度方向）
  * `Z`: `0.000 .. 8.300 mm`（整机厚度方向，后盖外底面 `0` → 屏幕外表面 `8.3`）
* **器件局部基准坐标系 (`CSYS_*`)**：
  * 局部原点 `(0, 0, 0)` 位于器件水平外廓中心 `(X=0, Y=0)`、安装底面 `(Z=0)`。
  * 世界位姿 `(cx, cy, z0, rotZ_deg)` 对应的 4×4 齐次变换矩阵（在 Three.js、Tier-1 OBB 与 Tier-2 OpenCASCADE `gp_Trsf` 中严格一致）：
    ```text
    [ cos(θ)  -sin(θ)   0   cx ]
    [ sin(θ)   cos(θ)   0   cy ]
    [   0        0      1   z0 ]
    [   0        0      0    1 ]
    ```

---

## 2. 模块职责与并行 Agent 文件边界（严禁跨边界改写）

| 模块 / Agent | 独占负责目录与文件 | 核心交付物 |
| :--- | :--- | :--- |
| **Agent-1: OCCT 几何侧车工程师** | `occt-sidecar/*`<br>`data/brep/*` | 1. 基于 `occt-import-js` (OpenCASCADE C++ WebAssembly 内核) + `Float64` 解析几何曲面算法构建常驻内存几何侧车 `occt-sidecar/occt_server.js` (`127.0.0.1:3081`)<br>2. 生成并校验标准 ISO-10303-21 `.step` B-Rep 零件库 (`data/brep/*.step`)，支持任意 `.step/.stp/.iges/.brep` 自动离散为二进制 `.glb`（可调弦高至 `0.001 mm`）并缓存高精曲面句柄，提供 `0.001 mm` 级 `POST /occt/tier2-clearance` 精算与三维最近点坐标返回 |
| **Agent-2: 桌面宿主与 Creo 桥接工程师** | `desktop/*`<br>`creo-bridge/*`<br>`server.js`<br>`start-desktop.bat`<br>`start.bat` | 1. 本地桌面客户端宿主（Electron / Windows 原生无边框 App 宿主自动降级兼容），统一纳管 Node 主服务与 OCCT 侧车进程生命周期<br>2. `server.js` 升级：代理 `/api/tier2-clearance`、`/api/step/import`、`/api/keepouts`、`/api/creo/jump`、`/api/creo/simulate-step-save` 及 `data/brep/*.step` 保存即自动转 `.glb` 热更新闭环<br>3. `creo-bridge/`：OTK C++ 异步插件源码框架 + J-Link Python 同步器 + 局部视角与骨架契约双向协议 |
| **Agent-3: 前端双级测距与空间规划工程师** | `public/*`<br>`data/schemes/*` (如需扩展 keepouts 字段) | 1. **Tier-1 + Tier-2 两级测距联动**：拖拽中 `<2ms` OBB/BVH 实时粗筛并剪枝出距离 `< 1.8mm` 的 1~6 对高风险对；松手静止 `200ms` 自动异步请求 Tier-2，回填 `0.001 mm` 精确值并在 3D 视口渲染微米级最近点连线与浮动标尺标签<br>2. **中框预留/避让槽工具 (`Keep-Out / Cutout`)**：支持架构师一键在 3D 场景创建、拖拽、微调 `0.001 mm` 级预留空间（中框减胶槽、天线净空区、FPC过线槽）<br>3. **`.STEP/.STP` 原生导入**、**A/B 方案参数对比抽屉**、**“切入 Creo 造特征”与“模拟 Creo 保存 .STEP 热回传”交互闭环** |

---

## 3. 核心 HTTP / IPC 接口规范

### 3.1 OCCT 几何侧车接口 (`http://127.0.0.1:3081`)

#### `GET /occt/health`
返回：
```json
{
  "ok": true,
  "kernel": "OpenCASCADE C++ (OCP)",
  "cachedShapes": 11,
  "precision_mm": 0.001
}
```

#### `POST /occt/tier2-clearance`
请求体（仅传剪枝后的高风险候选对与位姿参数，零模型拷贝）：
```json
{
  "phoneSpec": {
    "length": 151.0,
    "width": 75.6,
    "thickness": 8.3,
    "wallThickness": 1.8,
    "cornerRadius": 11.5,
    "backCoverThickness": 0.7
  },
  "pairs": [
    {
      "pairId": "inst_bat__inst_mlb",
      "tier1Estimate_mm": 0.40,
      "a": {
        "id": "inst_bat",
        "code": "LI_ION_BAT",
        "type": "battery",
        "stepFile": "LI_ION_BAT.step",
        "cx": 82.8,
        "cy": 26.2,
        "z0": 0.9,
        "rotZ": 0,
        "l": 90.5,
        "w": 42.0,
        "h": 5.35
      },
      "b": {
        "id": "inst_mlb",
        "code": "MLB_LOGIC_PCB",
        "type": "mlb_pcb",
        "stepFile": "MLB_LOGIC_PCB.step",
        "cx": 69.5,
        "cy": 61.2,
        "z0": 1.15,
        "rotZ": 0,
        "l": 65.0,
        "w": 20.2,
        "h": 3.85
      }
    }
  ]
}
```
响应体：
```json
{
  "ok": true,
  "kernel": "OpenCASCADE BRepExtrema",
  "elapsedMs": 9.4,
  "minExactClearance_mm": 0.412,
  "results": [
    {
      "pairId": "inst_bat__inst_mlb",
      "aId": "inst_bat",
      "bId": "inst_mlb",
      "aCode": "LI_ION_BAT",
      "bCode": "MLB_LOGIC_PCB",
      "tier1Estimate_mm": 0.40,
      "exactClearance_mm": 0.412,
      "intersecting": false,
      "witnessA": { "x": 82.800, "y": 47.200, "z": 1.500 },
      "witnessB": { "x": 82.800, "y": 47.612, "z": 1.500 }
    }
  ]
}
```

#### `POST /occt/convert-step`
请求体：
```json
{
  "stepPath": "D:\\StackingAssistant\\data\\brep\\custom_bracket.step",
  "outputGlbPath": "D:\\StackingAssistant\\data\\models\\custom_bracket.glb",
  "shapeKey": "custom_bracket.step",
  "linearDeflection": 0.015
}
```
响应体：
```json
{
  "ok": true,
  "stepPath": "D:\\StackingAssistant\\data\\brep\\custom_bracket.step",
  "glbPath": "D:\\StackingAssistant\\data\\models\\custom_bracket.glb",
  "size_mm": { "l": 24.500, "w": 16.200, "h": 3.800 },
  "triangles": 1840,
  "elapsedMs": 34.2
}
```

### 3.2 Node 主控网关新增接口 (`http://127.0.0.1:3080`)

1. `GET /api/kernel-status`：聚合 Node 网关、OCCT C++ 几何侧车健康状态与本地 Creo 桥接状态。
2. `POST /api/tier2-clearance`：转发前端剪枝后的候选对至 `127.0.0.1:3081/occt/tier2-clearance` 并返回 `0.001 mm` 精算结果。
3. `POST /api/step/upload?filename=xxx.step`：接收上传的 `.step`/`.stp` 原始流，保存至 `data/brep/`，自动调用 `/occt/convert-step` 产出高精度 `.glb` 至 `data/models/`，返回双模态资产元数据（`glbUrl`, `stepFile`, `size_mm`, `triangles`）。
4. `POST /api/creo/jump`：接收当前选中器件/中框预留槽 + 相机视角参数 + 最新骨架位姿，写出 `data/contracts/creo_jump_context.json` 与 `.trail` 唤醒脚本；若检测到本地 Creo (`PRO_COMM_MSG_EXE` / `xtop.exe`) 则直接拉起，否则返回本地桥接就绪回执。
5. `POST /api/creo/simulate-step-save`：调用 OCCT 实时修改某个零件（例如给中框或双摄支架切出真实的 B-Rep 减胶避让槽或调整高度）并覆写 `data/brep/<part>.step` —— 触发 `fs.watch` 监听闭环 → 自动重转 `.glb` → SSE 推送 `brep_hot_reload` → 前端 3 秒内自动热替换 3D 模型并重跑 `0.001 mm` B-Rep 精检！
