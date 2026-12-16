# src-tauri/
> L2 | 父级: /CLAUDE.md

成员清单
tauri.conf.json: 应用标识 app.subpodcast.desktop / 打包；显式 CSP 白名单；assetProtocol=$DATA/Subpodcast/downloads·audio-cache·video-cache·clips·work/clips·tts-cache·dub-cache + $APPDATA；macOS 11.0 + hardenedRuntime + Entitlements.plist
Entitlements.plist: Developer ID 公证用 Hardened Runtime（JIT / unsigned-exec-mem / disable-library-validation）
capabilities/default.json: 142 项命令 ACL（覆盖 AI 配音 / 字幕 v3 / ASR / 精对齐 / 本机 AI / 媒体代理 / 视频缓存 / 高光切片 / 本机与云端麦克风跟读 / 跨设备同步 / 原生 PDF / 网络诊断 / MCP 接入）+ dialog:allow-save|open + localhost UI 端口（14427–14446）
Cargo.toml / build.rs: 双二进制（`subpodcast` + `subpodcast-cli`）、Rust 依赖（含 tauri `macos-proxy`、whisper-rs、cpal、ring、objc2 macOS PDF、webview2-com Windows PDF、windows-registry 系统代理）与命令清单；macOS weak-link Network.framework
icons/: 应用图标
src/: 见 src/CLAUDE.md（含 videoclip/ 与 bin/subpodcast-cli.rs）

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
