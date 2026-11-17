@AGENTS.md

# Claude Code 补充

- 本仓为 Node ESM，所有源码用 `.mjs` 与 `import`，不要生成 CommonJS。
- 修改后必须真实执行验证命令（见 AGENTS.md「验证命令」），并在总结里贴命令与结果。
- 完成实现后，先用 `code-reviewer` 子代理审查本次改动；有 CRITICAL/HIGH 必须修复。
- 涉及外链抓取、凭据、文件写出、鉴权时，追加 `security-reviewer`。
- 不要修改 `data/`、`output/`、`.env`、`node_modules/`，不要改 golden 期望值来迁就实现。
