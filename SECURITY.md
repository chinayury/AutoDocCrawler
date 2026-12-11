# 安全策略

## 报告漏洞

如果你发现安全漏洞，请不要在公开 Issue 中披露攻击细节、凭据或用户数据。请通过以下方式私下报告：

- 邮箱：`security@itmsky.com`
- 或通过官网 `http://www.itmsky.com` 提供的联系方式联系维护者

报告时请尽量包含受影响版本、复现条件、影响范围和修复建议。维护者会在合理时间内确认并跟进。

## 支持范围

安全修复仅保证最新 Release 版本。使用旧版本时请先升级到最新版本。

## 敏感信息

- 不要提交 `.env`、真实 Token、Cookie、密码、私钥或服务器地址。
- 不要提交 `data/`、`output/`、运行日志或真实用户数据。
- 示例凭据必须使用明确的占位符。

## 部署建议

- 首次启动通过 `ADMIN_PASSWORD` 设置至少 8 位密码，并在后台及时修改。
- 生产环境设置 `CONFIG_CRYPTO_KEY` 与 `DC_CREDENTIAL_KEY`。
- 默认仅绑定 `127.0.0.1`；需要远程访问时置于 TLS 反向代理之后。
- 合理配置 `ADMIN_ALLOWED_HOSTS`、`trustedProxy`、限流与 robots 策略。
