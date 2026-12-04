# 安全策略 / Security Policy

## 报告安全漏洞

如发现安全隐患（包括但不限于 WebView XSS/CSP 绕过、Tauri IPC 越权读写、API Key / 同步密钥泄露、本机 AI 沙箱逃逸、二进制下载校验漏洞等），请**不要**在公开 Issue 中披露细节。

请通过本仓库的私密安全通告渠道（GitHub Repository › Security › Advisories › Report a vulnerability）提交，或直接联系项目维护者，并尽量提供：

1. 受影响的版本与操作系统平台
2. 最小复现步骤或 PoC
3. 潜在影响范围评估

我们会在确认后尽快修复并发布安全版本，随后再公开漏洞细节。仅最新发布的稳定版本获得安全更新支持。

## 内建安全防线概览

- **WebView 与渲染安全**：Tauri WebView 启用显式 CSP 策略；远端精读 HTML 经 `DOMPurify` 严格清洗；原生 PDF 导出在离屏无脚本 WebView 中通过一次性令牌渲染，不执行外部脚本。
- **IPC 与文件系统边界**：外部链接打开强制校验 `http://` / `https://` 协议；`reveal_file` 对 macOS `.app`/`.pkg` 等 Bundle 仅定位不执行；`export_anki` 仅允许打包应用 `clips/` 目录内音频；`save_text` / `save_download` / `export_pdf` 执行路径与扩展名白名单校验；内置 YouTube 登录窗口仅放行 Google / YouTube OAuth 域名白名单。
- **本机 AI 助手沙箱**：通过 `agents.rs` 调用本机已登录 CLI/ACP 助手时，强制使用空临时工作目录、禁用所有工具权限并自动拒绝一切审批请求，且只加载最小项目级配置，仅用于纯文本推理。
- **密钥、凭据与端到端同步加密**：API Key 仅发往用户已持久化保存的服务 `baseUrl`（强制 `https://`，仅本机回环允许 `http://`）；API Key、WebDAV 密码、E2EE 云同步恢复码主密钥与 YouTube 登录态均经 `secrets.rs` 独立存储（正式签名包入系统钥匙串，开发构建入 `0o600` 本地文件）；E2EE 云同步在本机以 `ring` AES-256-GCM + path-bound AAD 加密后上传，中继服务器无法读取明文。
- **二进制与模型完整性**：离线神经语音模型（Melo / Kokoro）与本机组件下载均执行完整性校验，音频默认不出本机。
