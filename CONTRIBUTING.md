# 贡献指南

感谢你参与 AutoDocCrawler。提交 Issue 或 Pull Request 前，请先确认搜索过现有讨论，并尽量提供可复现信息。

## 本地开发

```bash
npm ci
# 如使用 npm ci --ignore-scripts，必须手动执行：node scripts/patch-cheerio-select.mjs
npm run selftest
npm test
npm run test:unit
npm run test:publisher
npm run test:wp-assistant
npm run test:r2-borrow
node tests/unit-converter.mjs
node tests/e2e-gate.mjs
```

## 提交规范

提交信息使用 Conventional Commits：

- `fix:` 修复缺陷
- `feat:` 新增用户可见功能
- `docs:` 文档变更
- `test:` 测试变更
- `refactor:` 不改变行为的重构
- `chore:` 构建、依赖或工程配置

示例：`fix: 保留 HTML 数据表中的行内代码`

## Pull Request 要求

1. 一个 PR 只解决一个清晰问题。
2. 新增行为必须补充正常、边界、异常三类测试。
3. 不得修改 `tests/golden/*.expected.md` 或删除断言来让测试通过。
4. 不得提交 `.env`、`data/`、`output/`、日志、密钥或真实凭据。
5. 文档、CHANGELOG 与代码保持同步。
6. 涉及抓取、凭据、文件写出或鉴权时，请补充安全影响说明。

## Issue 模板

提交 Bug 时请包含：

- 版本号（`GET /api/health` 返回的 version）
- 操作系统与 Node.js 版本
- 最小复现步骤
- 期望结果与实际结果
- 脱敏后的日志或错误堆栈

提交功能建议时请说明：

- 使用场景
- 期望行为
- 是否与现有能力重叠
- 兼容性或迁移影响

## 行为准则

请遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
