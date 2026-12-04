# scripts/
> L2 | 父级: /CLAUDE.md

成员清单
macos-sign-setup.sh: 本机 Developer ID / notarytool 凭据检查与写入（release/signing.env + 钥匙串 profile notary）
macos-release.sh: 签名构建 → 公证 → staple → 收口 release/\<ver\>/\*.dmg
check-i18n.mjs: 三语文案（简体 / 繁體 / English）缺失与插值变量严格校验（`npm run i18n -- --strict`）
build-dict.py: 离线 ECDICT 词典资源构建

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
