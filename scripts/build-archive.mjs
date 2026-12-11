// 一次性归档构建脚本（UTF-8 显式处理，规避 Windows GBK 乱码）。
// 用法：node scripts/build-archive.mjs  （幂等：先清空 docs-archive 再重建）
import { mkdir, rm, copyFile, writeFile, readdir, stat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const A = join(ROOT, 'docs-archive');

const CATS = {
  '00-Executive': [
    ['归档索引清单-[V0.1.0]-[20261103].md', null, indexDoc],
    ['项目README-[V0.1.0]-[20261103].md', 'README.md', null],
  ],
  '01-立项与产品规划': [['迭代计划-[V0.1.0]-[20261103].md', 'docs/iteration-plan-v0.1.0.md', null]],
  '02-产品设计文档': [['版本迭代说明-[V0.1.0]-[20261103].md', 'docs/iteration-notes-v0.1.0.md', null]],
  '03-竞品调研': [
    ['同类项目调研-[V0.1.0]-[20261103].md', 'docs/research-borrowings-20261102.md', null],
    ['同类项目调研-[V0.1.0]-[20261026].md', 'docs/research-borrowings-20261026.md', null],
  ],
  '04-UI&交互原型': [],
  '05-技术架构设计': [['技术架构规格-[V0.1.0]-[20261103].md', 'docs/arch-spec-v0.1.0.md', null]],
  '06-数据库&接口设计': [],
  '07-源码分析报告': [['可借鉴要点清单-[V0.1.0]-[20261103].md', 'docs/research-borrowings-20261102.md', null]],
  '08-开发实施计划': [['实施计划-[V0.1.0]-[20261103].md', 'docs/iteration-plan-v0.1.0.md', null]],
  '09-开发日志': [['开发日志-[V0.1.0]-[20261103].md', 'docs/开发日志.md', null]],
  '10-开发源码': [],
  '11-测试资料': [
    ['测试报告-[V0.1.0]-[20261103].md', 'docs/TEST-REPORT.md', null],
    ['BUG修复清单-[V0.1.0]-[20261103].md', 'docs/BUG-FIXES-20261102.md', null],
    ['UI验收记录-[V0.1.0]-[20261103].md', 'docs/UI-验收记录-[V0.1.0]-[20261103].md', null],
  ],
  '12-部署&运维文档': [
    ['部署与环境变量说明-[V0.1.0]-[20261103].md', '.env.example', null],
    ['Docker部署-[V0.1.0]-[20261103].md', null, dockerDoc],
  ],
  '13-上线交付资料': [['功能使用说明-[V0.1.0]-[20261103].md', null, usageDoc]],
  '14-变更&风险管理': [
    ['变更日志-[V0.1.0]-[20261103].md', 'CHANGELOG.md', null],
    ['安全审查报告-[V0.1.0]-[20261103].md', 'docs/security-review-v0.1.0.md', null],
    ['功能优化与新增日志-[V0.1.0]-[20261103].md', 'docs/IMPROVEMENTS-20261102.md', null],
    ['CHANGELOG-v0.1.0-[V0.1.0]-[20261103].md', 'docs/CHANGELOG-v0.1.0.md', null],
  ],
  '15-项目结项归档': [
    ['升级报告-[V0.1.0]-[20261103].md', 'docs/UPGRADE-REPORT.md', null],
    ['LICENSE', 'LICENSE', null],
    ['CONTRIBUTING.md', 'CONTRIBUTING.md', null],
    ['ROADMAP.md', 'ROADMAP.md', null],
    ['SECURITY.md', 'SECURITY.md', null],
    ['CODE_OF_CONDUCT.md', 'CODE_OF_CONDUCT.md', null],
  ],
};
function indexDoc() {
  return `# AutoDocCrawler v0.1.0 归档索引清单

- 版本：v0.1.0（VERSION / package.json / package-lock.json 顶层三处一致）
- 归档日期：2026-11-03
- 归档范围：docs/ 正式交付文档 + README + CHANGELOG + 环境变量模板 + LICENSE + 社区文件
- 排除项（依 AGENTS.md §5.4）：.env 及真实密钥、data/（SQLite 与 config.json）、output/（抓取产物）、node_modules/、日志、测试沙箱 data/tmp-e2e-*、备份 .bak
- 源码包：app_YYYYMMDD_HHMMSS.zip（仓库同级，命名符合 AGENTS.md §3.2）

## 类目对照

| 类目 | 内容 |
|---|---|
| 00 | 索引清单、项目 README |
| 01 | 迭代计划（v0.1.0 范围与里程碑） |
| 02 | 版本迭代说明（兼容性影响与回滚） |
| 03 | 两轮同类项目调研（2026-10-26 / 2026-11-02） |
| 05 | 技术架构规格（五层七目录、分层规则） |
| 07 | 可借鉴要点清单（六项目 37 条） |
| 08 | 实施计划 |
| 09 | 开发日志（问题闭环记录） |
| 11 | 测试报告、BUG 修复清单、UI 验收记录 |
| 12 | 部署与环境变量说明、Docker 部署 |
| 13 | 功能使用说明 |
| 14 | 变更日志、安全审查报告、优化与新增日志 |
| 15 | 升级报告、LICENSE |

## 空类目说明（本项目无对应产物，按归档规范保留目录）

- 04-UI&交互原型：管理界面为单文件 SPA（public/admin.html），视觉重构说明见 11-测试资料/UI验收记录。
- 06-数据库&接口设计：SQLite 表结构与 API 契约见 README「技术选型」与 docs/arch-spec-v0.1.0.md §3.3。
- 10-开发源码：源码包为仓库同级 app_YYYYMMDD_HHMMSS.zip，不复制进归档目录（避免重复与体积翻倍）。
`;
}

function dockerDoc() {
  return `# Docker 部署说明 — v0.1.0

- \`docker compose up -d --build\` 一键启动；容器 \`node:24-slim\` + 系统 Chromium（CHROMIUM_PATH=/usr/bin/chromium）。
- 持久化：宿主机 \`./data\`（配置 + SQLite）与 \`./output\`（产物）绑定挂载，重建不丢数据。
- 强烈建议在 \`docker-compose.yml\` 的 \`environment\` 段补 \`CONFIG_CRYPTO_KEY\` 与 \`DC_CREDENTIAL_KEY\`
  （未设则凭据明文落盘，见安全复审 S-02/S-09 系列）。
- 无需爬本机/环回服务时可加 \`FETCH_ALLOW_LOOPBACK=0\` 收紧 SSRF 闸（注意 fixture 自检的环回目标同样会被拒）。
- 经域名/反向代理访问必须设 \`ADMIN_ALLOWED_HOSTS=你的域名\`。
- **本轮验证状态（如实）**：本机 Docker 客户端可用（Compose v5.5.1）但 Linux daemon 未运行，
  故 2026-11-03 轮未执行容器化实跑；npm 本地部署路径已全量实跑通过（见 11-测试资料）。
`;
}

function usageDoc() {
  return `# 功能使用说明 — v0.1.0

完整使用说明见仓库 README.md（含功能全景表、管理后台操作、四通道说明、发布流程）。
本文为归档索引，不重复展开。

- 启动：\`npm install && npm run admin\`（或 \`docker compose up -d --build\`）
- 访问：http://127.0.0.1:8787/，默认密码 admin123，首登强制改密
- 采集：后台「采集工作台」单任务 / 批量 / 多任务三模式
- 产物：任务详情查看目标明细、产物树、执行日志、打包下载与直链
- 发布：任务详情「发布到 WordPress」，章节 Markdown → Gutenberg 块 + MinIO 图床
`;
}

await rm(A, { recursive: true, force: true });
for (const [cat, entries] of Object.entries(CATS)) {
  const d = join(A, cat);
  await mkdir(d, { recursive: true });
  if (cat === '10-开发源码') {
    await mkdir(join(d, 'source-code'), { recursive: true });
    await mkdir(join(d, 'build-artifacts'), { recursive: true });
  }
  for (const [name, src, gen] of entries) {
    if (src) {
      const from = join(ROOT, src);
      const st = await stat(from).catch(() => null);
      if (!st) { console.error('MISSING', src); continue; }
      await copyFile(from, join(d, name));
      console.log('copy', src, '->', cat + '/' + name);
    } else if (gen) {
      await writeFile(join(d, name), gen(), 'utf8');
      console.log('write', cat + '/' + name);
    }
  }
}
console.log('ARCHIVE DONE');
