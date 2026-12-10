---
name: sculta-3d
description: >-
  使用轻量纯 Rust 无头 3D 建模引擎 Sculta（本地 sculta 或 npx -y sculta-3d）通过声明式脚本生成、修改、校验并导出水密硬表面/机械零件与参数化 3D 模型（.glb/.step/.3mf/.stl/.obj）、四视图 PNG 预览及尺寸标注 SVG 蓝图。
  涉 3D 硬表面建模、CAD 机构件、支架外壳、齿轮螺纹、装配体布尔运算或 .sculta 脚本时触发；不用于有机角色雕刻、骨骼蒙皮动画或纯 Three.js/Unity 场景交互逻辑。
---

# 天工 Sculta 3D 无头建模工作流（/sculta-3d）

面向 AI 代理的参数化硬表面 3D 建模与工程导出规范，通过命令行按需调用零 GPU 纯 Rust / WASM 引擎 Sculta，不常驻额外 MCP 进程，避免占用日常会话上下文预算。

## 1. 适用边界与工具分工

- **优先使用 Sculta**：硬表面几何体、机械零件（法兰、支架、外壳、机架、载具、齿轮、螺纹、管路）、参数化装配体、水密布尔运算、`.glb / .step (B-Rep AP214) / .3mf / .stl / .obj` 导出、四视图 `.png` 预览与尺寸标注 `.svg` 工程蓝图。
- **回退 Blender / 专业 CAD**：有机角色与生物雕刻、骨骼绑定与蒙皮动画、复杂节点材质烘焙、影视级全局光照渲染，或需要读取原生 `.dwg / .sldprt` 参数树时，交回对应工具处理，不强行用 Sculta 硬拼。
- **CAD 图纸对齐**：按图纸建模时先放大核清截面与连接关系；标注链与图形冲突时以标注链为准；仅平面图且含升降/驱动/分段机构时，先向用户确认竖向动作与分段再动手。

## 2. 零安装调用入口（优先原生、自动兜底 WASM）

在工作区执行建模命令前，先探测本机是否已安装原生 `sculta` 二进制；若未安装，直接使用跨平台零 GPU npm WASM 包 `sculta-3d`（无需预先安装依赖）：

```powershell
# 探测原生二进制（存在则优先使用，冷启动约 15ms）
$scultaCmd = if (Get-Command sculta -ErrorAction SilentlyContinue) { 'sculta' } else { 'npx -y sculta-3d' }
```

- 非交互或单次脚本直接调用：`npx -y sculta-3d <subcommand> ...`（Windows 下若报命令解析问题，可将脚本落盘 `.sculta` 文件再传文件路径，避免 shell 引号与管道转义损坏）。

## 3. 反过时语法与高效率建模闭环

不凭旧记忆硬猜 `Sculta-Pipe` 参数名，按以下 4 步闭环推进：

1. **按需拉取实时语法参考（仅约 485 tokens）**：首次编写或拿不准原语/选择器签名时，先跑一次 `spec` 获取当前安装版本的权威语法；涉及变形、曲线、UV 或重拓扑时按主题拉取：
   ```powershell
   npx -y sculta-3d spec
   npx -y sculta-3d spec --topic curves   # 可选：deform | curves | uv | remesh | scene
   ```
2. **脚本落盘 + 参数化建模**：将 `Sculta-Pipe` 写入 `.sculta` 文件（复杂装配体将共享尺寸抽成顶层变量与 `def` 宏，临时布尔切割体统一用 `_` 前缀防止污染导出场景）；明确声明单位（工程件开头写 `units("mm")` 或命令行加 `--unit mm`，`.glb` 导出自动缩放到米制，`.step/.3mf` 保留毫米单位）。
3. **单次命令完成严格校验、导出与出图**：执行 `eval` 时启用 `--strict`（非水密或非流形自动失败回滚）与 `--critique`（零噪音几何/装配体干涉检测）；**多部件装配体导出或渲染务必加 `--scene`**（不加 `--scene` 仅导出最后一个零件，且不要为了同时导出而把独立零件布尔 `add` 合并破坏各自材质）：
   ```powershell
   npx -y sculta-3d eval --strict --critique --scene --unit mm `
     --out model.glb `
     --render preview.png `
     --draw blueprint.svg `
     model.sculta
   ```
   如需排查独立网格或已有 `.stl/.obj/.glb` 文件的壁厚、孔径与拓扑缺陷，运行：
   ```powershell
   npx -y sculta-3d inspect model.glb
   npx -y sculta-3d lint --json model.sculta
   ```
4. **几何指标 + 四视图预览验收**：
   - 先核对命令行返回的 `WT=ok`、`NM=0`、包围盒 `size`、`clearance` 间隙与装配接触状态（`INTERSECTING / CONTACT / NEAR_GAP`）；
   - 再核对四视图 `preview.png`：短会话（<150K tokens）可直接读图检查结构比例与破面；**超长会话（>150K tokens）或批量验图时，将预览图交给只读子代理检查并仅回传纯文本结论**，保护主会话 Prompt Cache。

## 4. 协议与产物清理

- Sculta 源码为 `GPL-3.0-or-later` 协议，通过外部 CLI 生成 `.glb/.step/.stl/.png/.svg` 模型资产与项目代码解耦；不在闭源工程中静态链接其源码。
- 临时调试用的 `.png` 预览或中间 `.sculta` 草稿，按项目 `.gitignore` 或用户要求决定是否保留，避免把无用大体积临时资产误提交入库。
