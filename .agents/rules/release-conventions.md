---
trigger: always_on
description: "天工（TianGong）项目级发版与脱敏约定"
---

# 天工项目级开发与发版约定

- **发版说明直写正文**：每次发布新版本前，必须在仓库根目录 `CHANGELOG.md` 写明该版本（`## v<version>`）的完整中文更新内容；GitHub Release 必须由 `.github/workflows/release.yml` 调用 `scripts/extract-release-notes.mjs` 将更新内容直接写入发布说明正文，严禁使用 `--generate-notes` 或仅放 `Full Changelog` 跳转链接代替。
- **版本一致性**：打 `v<version>` 标签前，确保 `package.json`、`plugin.json` 与 `CHANGELOG.md` 对应章节版本一致，且 `npm run build` 与 `npm test` 全部通过。
- **说明文档定位**：根目录 `README.md` 仅面向最终用户说明项目功能与安装使用方式，不写入发版或 CI 流程说明。
- **仓库脱敏**：提交记录、文档、测试与发布说明严禁出现个人隐私信息或本机绝对路径。
