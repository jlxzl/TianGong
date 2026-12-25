---
name: repo-watch
description: >-
  仅手动触发——当用户显式输入 /repo-watch 或明确要求“登记/查看/检查参考对标仓库更新并评估借鉴价值”时使用；
  记录项目或全局对标仓库（项目/插件/框架/工具/技能）与上次分析节点，手动一键拉取增量并输出三档价值研判。
  严禁在日常调研仓库、讨论技术方案或常规开发时自动触发，严禁未经用户要求擅自将任何仓库加入追踪。
---

# 天工参考对标仓库追踪协议（/repo-watch，仅手动触发）

本技能只记录最核心的**对标目标、上次分析节点与关注维度**，并由用户手动触发检查增量与价值研判。

## 绝对红线（绝不自动越权）
1. **绝不自动追踪**：用户平时发一个 GitHub 链接让你看架构或评估借鉴意义时，**严禁**顺手调用 `add` 把该仓库加入追踪；只有用户明确说“把这个仓加入追踪/记下来以后看更新”时才登记。
2. **隐私与安全守门**：项目级清单默认落盘于 `<项目>/.tiangong/repo-watch.json`（随仓库走，克隆即用）；严禁写入任何 Token、密钥、本机个人绝对路径或私密内网地址。若为公开仓库且用户不希望公开私人对标列表，加仓时附加 `--local`（自动追加至 `.git/info/exclude`，不动 `.gitignore`）。
3. **审完再推节点**：拉完增量并汇报研判后，必须等用户明确确认再执行 `mark-checked` 推进上次分析节点 `base_sha`，不擅自推进，也不顺手改业务代码。

## 4 个手动动作

将 `<PLUGIN_ROOT>` 替换为实际插件根目录（兜底 `~/.gemini/config/plugins/tiangong`）。

### 1. 登记对标仓库（仅用户明确要求时）
先确认 3 件事（若用户未说明则简洁确认）：① 挂在**当前项目**（默认 `.tiangong/repo-watch.json`）还是**全局**（`~/.tiangong/repo-watch.json`）；② 关注哪些目录/维度（`--track` / `--focus`）与要屏蔽的高噪目录（`--exclude`）；③ 公开仓是否需要 `--local` 不入库。确认后执行：

```powershell
node "<PLUGIN_ROOT>/dist/repo-watch-cli.mjs" add "<owner/repo>" --workspace "<项目根>" --scope project --kind project --focus "<关注维度>" --track "<目录1,目录2>" --exclude "<噪音目录>" --text
```

### 2. 一键检查更新与 AI 价值研判（最常用）
用户要求检查参考仓库是否有更新时，执行：

```powershell
node "<PLUGIN_ROOT>/dist/repo-watch-cli.mjs" check --workspace "<项目根>" --diff --text
```

- 如需同时只读巡检外部市场清单（如 `upstream-sources.json`），附加 `--manifest "<清单路径>"`；仅查当前项目加 `--scope project`。
- 若输出超过 9.5 KB 自动落盘临时文件，直接用 `read_file` 按提示路径分段读取。
- 拿到增量简报后，对照每条的**对标关注点（`watch_focus`）**、**已借鉴项（`adopted`）**与当前项目现状做价值过滤，按三档简洁汇报：
  - **值得借鉴**：写出具体新机制/提交点 + 对当前项目的实际价值 + 最小切入方案；
  - **暂观察**：一句话说明为什么暂时不急着跟；
  - **无关噪音**：一句话汇总略过（如文档错字、已吸收项、无关特性）。

### 3. 确认后推进上次分析节点
用户看完研判并确认“已审/推进节点”后执行（若有新落地项可附加 `--adopt` 防下次重复推荐）：

```powershell
node "<PLUGIN_ROOT>/dist/repo-watch-cli.mjs" mark-checked "<id或all>" --workspace "<项目根>" --text
```

### 4. 查看或移除对标条目
```powershell
node "<PLUGIN_ROOT>/dist/repo-watch-cli.mjs" list --workspace "<项目根>" --text
node "<PLUGIN_ROOT>/dist/repo-watch-cli.mjs" remove "<id>" --workspace "<项目根>" --text
```
