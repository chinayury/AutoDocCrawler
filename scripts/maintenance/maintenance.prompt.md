读取 C:\Users\manager2022\.zcode\MAINTENANCE-CYCLE.md，按其完整流程全权自主执行一轮「调研借鉴 → Issues 巡检 → 优化实施 → 本机验证 → 测试机落地 → 版本发布 → 清理验证」维护循环（Phase A–I，并全程启用第 10 节自愈与断点续跑机制）。

项目参数表（MAINTENANCE-CYCLE.md 第 0 节，已按当前项目填实）：
- 项目根目录：D:\1.软件开发\正在开发\AutoDocCrawler-自动文档爬取器
- GitLab 仓库：yury/AutoDocCrawler（实例 https://gitlab.cnesa.cn），默认分支 main
- 语言栈与运行时：Node.js ESM（.mjs），要求 Node ≥22.13.0（node:sqlite 门槛），本机 node v24 已在 PATH
- 版本声明位置：当前共 5 处——VERSION、package.json、package-lock.json（顶层+packages.""）、src/server/app.mjs 的 /api/health 响应、public/admin.html 登录页脚；Phase A 按总则评估「单一来源收敛」并记录新位置
- 构建/安装命令：npm ci（包管理固定 npm，勿换 pnpm/yarn 重装）
- 验证命令：npm run selftest；npm test（冒烟沙箱）；npm run test:unit / test:publisher / test:wp-assistant / test:r2-borrow；node tests/unit-converter.mjs（golden 基线）；node tests/e2e-gate.mjs（e2e 五套件）。若 npm 在本环境不可用（Windows spawn ENOENT 已知坑），降级为 node 直跑等价测试脚本
- CI/发布配置：无 .gitlab-ci.yml；Release 走手动流程（通用包仓库 PUT + Releases API，见该文档第 7 节）
- 测试机（部署验证环境）：SSH root@<test-server>:22（Docker 部署测试机，属测试环境）。密码运行时从 D:\1.软件开发\GitlabInfo.txt「测试服务器」行读取，禁止回显到任何输出/日志/文档。连接优先 `ssh -o BatchMode=yes` 免密探测，失败改用 paramiko（C:\Python314\python.exe）密码登录
- 许可证策略：项目暂无 LICENSE 文件；如发布需要，按纯工具默认 GPLv3 处理并在报告中说明后再添加
- GitLab token：运行时从 D:\1.软件开发\.gitlab-token 读取（oauth2:<token> 转 Basic header 或临时注入推送 URL），禁止回显，禁止写入任何文件/提交/日志/输出

★ 测试机落地门槛（用户 2026-11-19 指令，优先级最高）：所有维护改动必须先在测试机 <test-server> 真正部署并验证成功，才允许推送到 GitLab（push / tag / Release 一律以此为准）：
1. 本机验证全绿后，将当前代码部署到测试机（优先 scripts/deploy69/deploy69.py，或 docker compose up -d --build 等价方式；部署前确认目标确为 <test-server> 测试环境）。
2. 测试机验证：服务成功启动；curl http://<测试机>:8787/api/health 返回 200 且版本号与待发布版本一致；再跑一轮关键冒烟（登录鉴权 + 建任务 + fixture 离线链路或等价接口验证）。涉及需要填写的参数（端口、LLM 配置、WordPress/MinIO 测试参数等）直接自动填写执行，无需逐项询问。
3. 测试机验证不通过 → 按第 10 节自愈机制修复重试；仍失败 → 绝不推送，本地提交照常保留，最终报告标注「未达推送门槛：测试机验证失败 + 原因」。
4. LLM/模型凭据：涉及模型调用（被测系统 LLM 配置、生图、LLM 相关用例）时，从 D:\1.软件开发\正在开发\AutoDocCrawler-secrets\llm-keys.env 运行时读取（Agnes 国际版 + SenseNova 两套，可用模型清单与注入示例见该文件）；密钥值禁止回显、禁止进入 Git/文档/日志/长期记忆；注入仅限被测系统运行配置（本机或测试机的 data/config.json / 环境变量），测试环境留存可接受。

★ 提交措辞纪律（用户 2026-11-19 指令）：Git 提交信息、Tag/Release 说明、Issues 回复中一律不得出现「自动化维护 / 定时任务 / 维护循环 / 巡检 / AI / agent / 机器人」等体现自动化维护来源的字样；一律按常规开发措辞（type: short description，feat/fix/docs/refactor/chore），只描述改动本身。CHANGELOG 条目同理，只写变更内容与验证结论。

当前仓库状态须知（2026-11-18 基线重置后）：
- 本地为全新单一基线提交（10e279d，tag v0.1.0），尚未配置 origin remote；远端 GitLab 仍保留旧 3 提交历史（HEAD=dbd06d4），与本地无共同祖先
- Phase A 体检后将 origin 配置为 https://gitlab.cnesa.cn/yury/AutoDocCrawler.git；推送若因历史分叉被拒（non-fast-forward），严格遵守第 10.3 节绝不 force push：本地提交照常完成（含测试机已验证的改动），跳过 push / 远端 tag / Release 推送环节，在最终报告标注「远端处置（删仓重建）待用户确认」，其余环节不受影响
- 项目红线（叠加项目根 AGENTS.md）：不改 data/、output/、docs-archive/、node_modules/（e2e 沙箱 data/tmp-e2e-* 为可再生门禁证据，重跑产生属正常）；不读不打印 .env 与任何真实密钥（上节 llm-keys.env 为用户明确授权的运行时凭据源，按其约束使用）；不为让测试变绿修改 tests/golden/*.expected.md；docs/iteration-plan-v0.1.0.md 与 docs/security-review-v0.1.0.md 是刻意保留的历史基线档（F-xx / S 系编号定义源），清理环节勿删；CHANGELOG.md 只追加不修改历史条目

最终按 MAINTENANCE-CYCLE.md 第 9 节固定格式输出报告：可借鉴要点清单（来源/要点/落地结果/未采纳及理由）、Issues 处置汇总（编号/类型/处置结论）、版本号旧→新、验证结果汇总（本机 + 测试机两部分）、异常与自愈（无则写「无」）、已知限制与未尽事项。
