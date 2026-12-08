---
name: flow-image
description: >-
  通过 Google Flow（https://flow.google.com/）独立配额生成、编辑或放大图片并自动归档落盘：
  主会话产出结构化英文 Prompt 与目标路径，由固定 Model: "flash" 的 browser 子代理在单标签页内串行执行
  （含内置浏览器未登录与受保护认证域引导、参考图沙箱中转、网页内纯文本质检、自动下载归档及零缓存损耗会话直显预览），
  避免消耗 Antigravity 主配额。
---

# Google Flow 独立配额生图与编辑（flow-image）

本技能采用零第三方代码、零外部 MCP 的纯原生编排方案：仅依赖 Antigravity 原生 `browser` 子代理、文件工具与终端搬运命令，将图片生成/编辑路由至用户的 Google Flow（`https://flow.google.com/`）独立订阅配额，避免消耗 Antigravity 主配额。

严禁引入第三方 Flow MCP、外挂 Playwright / CDP 脚本，严禁尝试绕过登录、权限弹窗或任何反机器人/人机验证。

## 1. 职责分工与缓存保护

- **主会话（编排与归档）**：
  - 理解用户的生图、改图或高清放大需求，明确主体、构图、画幅比例、风格、光照、清晰度目标与工作区归档路径；
  - 将需求转化为高质量结构化英文 Prompt；
  - 负责参考图沙箱中转、核验宿主 `BROWSER_HOST_FACTS`、将下载成图搬运至目标归档路径，并生成零缓存损耗的会话预览。
- **`browser` 子代理（页面执行与视觉初检）**：
  - 固定传参 `TypeName: "browser"` 与 `Model: "flash"`，严禁升级高价主模型；
  - 直接访问 `https://flow.google.com/`，在图片生成模式下默认优先选择当前最高画质图片模型（如 Nano Banana Pro / Nano Banana 2.1 等，以页面实际可用高画质图片模型为准），按需执行 2K/4K 放大并触发下载；
  - 在网页内自行目视检查生成画面，仅向主会话返回**精简纯文本质检结论**与**下载文件绝对路径**。
- **主会话缓存保护红线**：
  - 主会话**严禁在长编程对话中调用 `read_file` 读取生成的大图文件**，防止向大模型多模态上下文灌入图像像素导致 Prompt Cache 失效与首字延迟飙升；
  - 严禁将图片转成 base64 字符串写入对话正文或文本产物；视觉核对由 `browser` 子代理在浏览器页内完成，主会话只处理纯文本结论与文件路径搬运。

## 2. 安全红线、风控与天工联动

- **单会话串行低频防风控**：同一会话同时最多维持 **1 个** Flow `browser` 子代理；多图需求必须按张串行生成，严禁多子代理或 `run_workflow` 并发刷量，保护订阅主号安全。
- **单标签页复用与生命周期**：本会话后续连续生图、改图或登录后续跑，必须通过 `send_message` 复用已有 `browser` 子代理（沿用原 `conversationId`）与已登录标签页，严禁反复 `invoke_subagent` 新开子代理；任务结束后保持 `browser` 子代理为 `idle` 状态，**严禁 `kill`**（`idle` 零 token 消耗且保留登录页现场）。
- **宿主事实核验（`BROWSER_HOST_FACTS`）**：每次收到 `browser` 子代理回报，必须对照宿主注入的隐藏系统消息 `BROWSER_HOST_FACTS` 核验实际访问域名、被拦截域名及用户权限决策；未收到 `BROWSER_HOST_FACTS` 或域名不符时不得将结果表述为已核验，严禁编造出图结果。
- **回退内置 `image-generator` 的唯一条件**：仅在以下两种情形允许调用内置 `image-generator`：① 用户明确指定使用内置生图或只需快速低成本草图；② Flow 服务确实受阻（如网络不可达、平台故障、地区或订阅不可用，或用户明确表示暂不登录内置浏览器）且**经用户明确同意回退**后。严禁擅自静默回退。
- **与天工配额守卫及 `/handoff` 兼容**：
  - 严禁将主会话或子代理切往第三方模型池（除非用户消息包含 `#allow-3p`）；
  - 触发天工低配额只收不发（软冻结）、强收尾或 `/handoff` 时，立即停止派发新的生图任务；若当前已有单张图片处于生成或下载收尾阶段，仅待该单张完成下载归档后即刻收口，且保持闲置 `browser` 子代理 `idle` 不 `kill`。

## 3. 未登录与验证拦截的完整处置流程

Antigravity 桌面端（个人 Google 账号，以及 Antigravity v2.39+ 起支持的 Google Workspace 商业版账号）的内置浏览器拥有**独立于外部 Chrome 的持久化 Cookie Profile**——首次使用 Flow 时自然处于未登录状态；一旦用户手动登录成功，会话与 Cookie 会跨标签页、跨会话及应用重启持续保留，后续无需重复登录。若处于 IDE 扩展 / CLI 或未启用内置浏览器的模式，子代理则通过远程调试复用本机 Chrome Profile。

当 `browser` 子代理访问 `https://flow.google.com/` 遇到以下任一情况时，**立即暂停并按对应场景处理，严禁尝试自动登录或绕过**：

1. **场景 A：页面内显示未登录入口（如 Sign in / 登录按钮）**
   - 子代理立即暂停并回报 `LOGIN_REQUIRED`，保持当前标签页打开且不输入任何凭据。
2. **场景 B：自动跳转至 `accounts.google.com` 等受保护认证域名被宿主拦截**
   - Antigravity 宿主安全策略会阻止 `browser` 子代理访问受保护认证域名，并在 `BROWSER_HOST_FACTS` 中将 `accounts.google.com` 记为受保护认证拦截。
   - 主会话必须准确识别：**这是内置浏览器尚未登录 Google 账号的正常现象，不是 Flow 服务不可用**；严禁因此误判并擅自引导回退 `image-generator`。
3. **场景 C：登录态过期、Google 安全校验（2FA / Passkey / CAPTCHA / 异常验证）或首次条款确认**
   - 子代理立即暂停并回报 `CAPTCHA_REQUIRED` 或 `LOGIN_REQUIRED`，严禁尝试点击、等待绕过或破解任何反机器人验证。
4. **场景 D：宿主弹出 `flow.google.com` 域名访问授权弹窗且用户选择拒绝**
   - 对照 `BROWSER_HOST_FACTS` 如实向用户复述其拒绝决定，由用户选择重新放行该域名，或明确授权改用内置 `image-generator`。

### 人工接管登录与无缝续跑步骤

1. **保留原 `browser` 子代理**：严禁 `kill` 或重建子代理，保持当前窗格与会话处于 `idle` 等待态。
2. **向用户给出明确操作指引**：
   - 引导用户切到右侧 **Antigravity 内置浏览器窗格**（若右侧边栏处于折叠状态，先手动展开再查看内置浏览器标签页；IDE / CLI 模式则切到已连接的本机 Chrome 窗口）；
   - 如当前页面停留在拦截页或空白页，请用户在内置浏览器地址栏打开 `https://flow.google.com/` 并点击 **Sign in**；
   - 由用户本人手动登录拥有 **20x / AI Ultra 订阅**的 Google 账号，完成密码、2FA / Passkey 或人机验证，并确认可能出现的 Flow 首次欢迎或条款弹窗，直至进入 Flow 创作工作台；
   - 说明内置浏览器会自动持久化保存登录 Cookie，后续会话无需重复登录；若用户当前不方便登录，也可直接告知是否授权本轮改用内置 `image-generator`。
3. **同标签页续跑**：用户回复「已登录 / 好了 / 继续」后，主会话使用 **`send_message` 唤醒同一个 `browser` 子代理（沿用原 `conversationId`）**，在同一标签页刷新或重新访问 `https://flow.google.com/`，确认进入创作台后继续执行原定生图与下载任务。
4. **登录后常见异常排查**：
   - **账号或订阅错配**：进入 Flow 后若提示无可用额度、模型列表缺少高画质图片模型（如 Nano Banana Pro / 2.1）或显示免费受限，子代理立即暂停回报 `ACCOUNT_OR_QUOTA_ISSUE`，主会话提示用户核对内置浏览器右上角头像是否误登为其他 Google 账号，切回订阅主账号后再续跑；
   - **反复跳登录或 OAuth 卡死**：提示用户前往 Antigravity **Settings > Browser** 按站点删除 `flow.google.com` 的 Cookie（或点击内置浏览器地址栏左侧安全/锁图标清理站点 Cookie）后重登，并核查本机网络与代理配置，切勿让子代理循环重试。

## 4. 标准执行流水线

### 步骤 1：需求拆解与英文 Prompt 构造

1. 确认目标工作区归档路径与文件名（未指定时按项目资产目录习惯约定或先向用户确认）、画幅比例（如 `16:9`、`1:1`、`4:3`、`9:16`）、是否需要 2K/4K 放大，以及是否需要垫图/局部编辑。
2. 构造结构化英文 Prompt，建议覆盖：主体与动作、构图与景别、画风或摄影镜头质感、光影与色彩基调、细节质感、画面文字精确拼写（若有）以及需避开的缺陷（如无多余水印或杂乱文字）。

### 步骤 2：参考图 / 图生图沙箱中转（按需）

仅当任务需要垫图、风格参考或保持角色一致时执行：

1. 使用终端或文件复制命令将本地参考图复制为**单层裸文件名**（不含子目录）至当前会话沙箱上传目录：
   `<Artifact Directory Path>/browser_sandbox/uploads/<filename>`（例如 `ref-style.png`）。
2. 向 `browser` 子代理传参时，**仅传递裸文件名 `<filename>`** 供网页上传（`setInputFiles` / `fileChooser.setFiles`），严禁传递工作区路径或任意宿主机绝对路径。
3. 因 `browser_sandbox/uploads/` 会在跨域跳转及每次子代理轮次结束时自动清空，**每次需要上传参考图前均须重新复制一次**，不得假设上轮文件残留；且该目录不支持 `read_file`（若仅需子代理视觉对照参考图而不上传，改为复制到 `<Artifact Directory Path>/browser_sandbox/references/<filename>` 并传该完整路径）。

### 步骤 3：派发或复用单标签页 `browser` 子代理

- **本会话首次生图**：调用 `invoke_subagent`，固定传参：
  - `TypeName: "browser"`
  - `Model: "flash"`
  - `Role: "Google Flow 生图执行员"`
- **本会话后续生图、改图或登录后续跑**：调用 `send_message`，传入已有 Flow `browser` 子代理的 `conversationId`。
- **子代理指令须明确包含以下验收闭环**：
  1. 访问 `https://flow.google.com/`；若遇未登录、跳转 `accounts.google.com`、任何安全验证 / CAPTCHA 或账号无额度/缺高画质模型，立即停手并按固定状态标签回报（`LOGIN_REQUIRED` / `CAPTCHA_REQUIRED` / `ACCOUNT_OR_QUOTA_ISSUE` / `BLOCKED`）。
  2. 切换到图片生成（Image）工作区，优先选择当前最高画质图片模型（如 Nano Banana Pro / 2.1 等），设置指定画幅比例；如有传入参考图裸文件名，先完成对应参考槽位上传。
  3. 提交完整英文 Prompt 并等待生成完成。
  4. 在网页内自行目视质检：核对主体、构图、比例、风格匹配度、文字拼写及明显畸变/伪影；若出现严重跑题或崩坏废片，可在 Flow 内调整/重试最多 1 次，或如实回报由主会话优化 Prompt。
  5. 若需求指定 2K/4K 高清输出，对选定成图触发 Flow 内置高清放大，完成后点击下载并获取实际落盘的下载文件绝对路径（若 Flow 页面下载按钮无响应或未触发落盘，可在内置浏览器中对成图右键选择 **Save Image** 作为兜底下载方式）。
  6. 仅返回精简纯文本结构化回报：
     - `status`: `OK` / `LOGIN_REQUIRED` / `CAPTCHA_REQUIRED` / `ACCOUNT_OR_QUOTA_ISSUE` / `BLOCKED`
     - `model_used`: 实际使用的图片模型名称
     - `aspect_ratio`: 画幅比例
     - `upscaled`: `none` / `2K` / `4K`
     - `visual_check`: 2 至 3 句客观画面核对结论
     - `downloaded_path`: 下载文件的完整绝对路径（仅 `OK` 时必填）

### 步骤 4：事实核验与归档落盘（主会话）

1. 先核对宿主隐藏消息 `BROWSER_HOST_FACTS`，确认访问源包含 `flow.google.com` 且无未处理阻断。
2. 在终端核验 `downloaded_path` 文件存在、体积大于 0 字节且文件头/扩展名为合法图片格式（`.png` / `.jpg` / `.jpeg` / `.webp`）。
3. 自动创建目标父目录并将图片复制或移动到用户指定的归档路径；若目标扩展名与实际文件编码不一致，保留真实格式后缀或先经无损工具显式转码，避免「假后缀」损坏图片。
4. 全程**不调用 `read_file` 读取该图片文件**。

### 步骤 5：零缓存损耗的会话内直显预览与交付

将「用户在前端直接看到预览图」与「主会话模型读入图片进多模态上下文」严格解耦：只要主会话**不调用 `read_file` 读图、不输出 base64**，仅通过文件复制与路径引用呈现图片，即不会破坏主会话 Prompt Cache。

1. **复制预览副本至会话产物目录**：在终端将已归档图片额外复制一份到：
   `<Artifact Directory Path>/flow-previews/<filename>`
   （必须放入 `flow-previews/` 等常规产物子目录，严禁放入会被自动清空的 `browser_sandbox/uploads/`）。
2. **回复正文同时提供内联直显与工作区归档链接（单图默认）**：
   - 先输出会话内联图片引用（Windows 路径统一转正斜杠）：
     `![<简短中文图名>](file:///<Artifact Directory Path 正斜杠路径>/flow-previews/<filename>)`
   - 紧随其后给出工作区归档文件的可点击链接：
     `[<filename>](file:///<工作区归档绝对正斜杠路径>)`
   - 附带 2 至 3 行纯文本交付摘要（所用模型、画幅与分辨率、子代理质检结论、提示词微调建议）。
3. **多图对比或侧栏大图批注兜底（Markdown Artifact 预览页）**：
   - 当一次交付 2 张及以上候选图供挑选、用户需要大图审阅/圈选批注，或当前客户端聊天流不直接渲染本地内联图片时，在 `<Artifact Directory Path>` 下创建轻量预览产物（如 `flow-preview.md`，`UserFacing: true`、`RequestFeedback: false`），在产物中按 Antigravity 原生规范使用 `![说明](<Artifact Directory Path>/flow-previews/<filename>)`（多图用 ````carousel` 轮播）嵌入图片，确保右侧产物窗格 100% 直接看图并支持原生区域批注。

### 步骤 6：收尾保持子代理闲置

- 交付后保持该 Flow `browser` 子代理处于 `idle` 状态，**严禁调用 `manage_subagents(Action: "kill")`**，便于用户在本会话继续追问「换个角度」「微调光影」「放大 4K」或生成系列配图时直接 `send_message` 复用原标签页。

## 5. `browser` 子代理派工指令模板

```text
请操作 Google Flow（https://flow.google.com/）完成以下图片任务：
1. 若本会话尚未打开 Flow，请访问 https://flow.google.com/；若已处于 Flow 标签页，直接在当前标签页继续操作。
2. 如检测到未登录、被跳转至 accounts.google.com、触发任何 Google 安全验证/CAPTCHA、或缺少可用高画质图片模型/额度，立即停止并按以下状态之一回报：LOGIN_REQUIRED / CAPTCHA_REQUIRED / ACCOUNT_OR_QUOTA_ISSUE / BLOCKED，严禁尝试自动登录或绕过验证。
3. 进入图片生成模式，优先选择当前最高画质图片模型（如 Nano Banana Pro / 2.1 等），设置画幅比例为：<ASPECT_RATIO>。
4. （可选）上传参考图裸文件名：<REF_FILENAME_OR_NONE>（位于 browser_sandbox/uploads/）。
5. 输入以下英文 Prompt 并生成：
   <ENGLISH_PROMPT>
6. 出图后在网页内自行目视检查构图、主体完整性、风格匹配度与文字/伪影；如出现严重崩坏废片最多重试 1 次。
7. 清晰度要求：<NONE_OR_2K_OR_4K>（如要求放大，选定成图后先执行 Flow 放大再下载）；完成后点击下载（若下载按钮无响应，可对成图右键选择 Save Image 兜底落盘）。
8. 仅返回精简纯文本字段：status、model_used、aspect_ratio、upscaled、visual_check（2-3 句客观结论）、downloaded_path（下载文件完整绝对路径）。
```
