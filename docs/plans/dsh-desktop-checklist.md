# Desktop profile 手动验证清单（G05/A05 剩余项）

> 宿主明确拒绝命令行操作 `desktop` profile（`error: profile "desktop" is managed exclusively by the Electron application`），
> 只能由桌面应用自身管理。下面是 3 步手动验证，全部在应用界面内完成，约 5 分钟。

## 前置

- **先正常打开一次 DeepSeek Harness 桌面应用，然后完全退出**。宿主对命令行有硬要求：`Open DeepSeek Harness Desktop once to initialize its profile, then fully quit it before running dsh plugin --profile desktop`——没有这一步，任何 desktop profile 的插件操作都会被拒绝。
- 已构建分发包：`release/dsh/tiangong-dsh-0.25.5`（`npm run build:dsh:release`）。
- 确认应用版本：设置 → 关于，记下 DSH 版本（应满足 `^0.3.0-rc.1`）。

## 第 1 步：安装

1. 打开 **插件** 页 → **添加插件**，在「输入插件的包名、GitHub 仓库地址或本地目录路径」输入框里
   填入包目录的**绝对路径**。在仓库根目录用 PowerShell 运行以下命令，复制输出的路径：

   ```powershell
   (Resolve-Path -LiteralPath .\release\dsh\tiangong-dsh-0.25.5).Path
   ```

   填到包目录这一层，不要填里面的 `dist`。相对路径 `release/dsh/...` 会被当成包名去查注册表，
   报 `无法识别这个包名或地址：not a package name the registry accepts`；那是写法问题，不是包的问题。
   安装源（中国大陆镜像源 / 官方源）只影响远程包，本地路径不受影响。
2. 点 **安装**，确认插件卡片出现，名称「天工」，版本 0.25.5，状态为已启用。
3. 若提示不兼容：说明应用版本不在 `^0.3.0-rc.1` 范围内，不要强行放行，把提示原文告诉我。

## 第 2 步：验证生效

1. 打开 **设置 → 天工**，确认能看到：状态卡、用量、费用与缓存、演进、编队、文件与命令、策略与清单、上下文时间线、日志。
2. 新开一个会话，在输入框右侧工具栏确认有「记忆」按钮；点开应出现记忆浮层（首次可能提示「本工作区还没有近期记忆」，属正常）。
3. 会话右侧面板应出现「记忆」「检索」两个分栏。
4. 让助手执行一句「记一下：这个项目的发版流程是构建、测试、提交」，然后看记忆分栏是否出现该条。

把每步的实际所见（正常/异常 + 截图或文字）告诉我；异常时同时给出应用版本与插件页状态。

## 第 3 步：卸载

1. **插件** 页 → 天工 → 卸载。
2. 确认插件卡片消失、设置页「天工」分区消失、工具栏「记忆」按钮消失。
3. 重新打开设置确认没有残留报错。

## 热更新（可选）

1. 在应用保持打开、且**没有正在运行的会话**时，把 `packages/dsh/package.json` 的版本改成 `0.25.6`，重新 `npm run build:dsh` 后按同一份**绝对路径**安装（包目录名会变成 `tiangong-dsh-0.25.6`，路径要跟着改）。
2. 观察插件页是否给出更新说明；有活跃会话时应推迟（不打断对话）。
3. 验证完把版本改回 `0.25.5` 并重建，避免与发版编号不一致。

## 需要回传的最小信息

- 应用 DSH 版本、安装结果（成功/报错原文）、设置页与工具栏是否出现、卸载后是否清理干净。
- 若某步失败：该步编号 + 界面报错原文 + `%USERPROFILE%\.dsh\profiles\desktop\package.json` 里 `dsh.profile.bundles` 是否包含 `@tiangong/dsh`。
