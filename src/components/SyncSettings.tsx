/**
 * [INPUT]: lib/sync、api、confirm.ask、qrcode-generator、i18n、shortcuts.IS_MAC
 * [OUTPUT]: SyncSettings（关闭 / iCloud 云盘 / WebDAV / 零注册 E2EE 云同步 + 二维码配对 + 恢复码）
 * [POS]: 设置对话框「同步」分区；所有敏感密码与恢复码只经 Rust 钥匙串存取，绝不落入普通设置 JSON
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import qrcode from "qrcode-generator";
import {
  Check,
  Cloud,
  CloudOff,
  Copy,
  Eye,
  EyeOff,
  HardDrive,
  KeyRound,
  Loader2,
  LogOut,
  QrCode,
  RefreshCw,
  Server,
  ShieldCheck,
} from "lucide-react";
import { api, type SyncBackend } from "../lib/api";
import { ask } from "../lib/confirm";
import { useT } from "../lib/i18n";
import { IS_MAC } from "../lib/shortcuts";
import {
  createCloudSyncSpace,
  hideCloudSyncInfo,
  joinCloudSyncSpace,
  leaveCloudSyncSpace,
  loadCloudSyncInfo,
  refreshSync,
  runSyncNow,
  testWebdavConnection,
  useSync,
} from "../lib/sync";
import { useStore } from "../store";

const NO_AUTO = { autoCapitalize: "off" as const, autoCorrect: "off" as const, spellCheck: false };

function QrCodeSvg({ value, size = 156 }: { value: string; size?: number }) {
  const { count, d } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(value);
    qr.make();
    const n = qr.getModuleCount();
    const parts: string[] = [];
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (qr.isDark(r, c)) parts.push(`M${c},${r}h1v1h-1z`);
      }
    }
    return { count: n, d: parts.join("") };
  }, [value]);
  const pad = 2;
  return (
    <svg
      className="sync-qr-svg"
      width={size}
      height={size}
      viewBox={`${-pad} ${-pad} ${count + pad * 2} ${count + pad * 2}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label="Pairing QR code"
    >
      <rect x={-pad} y={-pad} width={count + pad * 2} height={count + pad * 2} fill="#ffffff" rx={1} />
      <path d={d} fill="#111111" />
    </svg>
  );
}

function formatSyncTime(ms: number): string {
  if (!ms) return "";
  try {
    return new Date(ms).toLocaleString(undefined, {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function SyncSettings() {
  const t = useT();
  const notify = useStore((s) => s.notify);
  const { status, icloud, cloudInfo, loading, syncing, testing, lastReport, testMessage, error } = useSync(
    useShallow((s) => ({
      status: s.status,
      icloud: s.icloud,
      cloudInfo: s.cloudInfo,
      loading: s.loading,
      syncing: s.syncing,
      testing: s.testing,
      lastReport: s.lastReport,
      testMessage: s.testMessage,
      error: s.error,
    })),
  );

  const [selected, setSelected] = useState<SyncBackend>("off");
  const [webdavUrl, setWebdavUrl] = useState("");
  const [webdavUser, setWebdavUser] = useState("");
  const [webdavPassword, setWebdavPassword] = useState("");
  const [relayUrl, setRelayUrl] = useState("https://sync.subpodcast.app");
  const [joinInput, setJoinInput] = useState("");
  const [showRelay, setShowRelay] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    void refreshSync().then((st) => {
      if (!st) return;
      const b = (["off", "icloud", "webdav", "cloud"].includes(st.backend) ? st.backend : "off") as SyncBackend;
      setSelected(b);
      setWebdavUrl(st.webdavUrl || "");
      setWebdavUser(st.webdavUser || "");
      setRelayUrl(st.cloudRelayUrl || "https://sync.subpodcast.app");
    });
  }, []);

  const activeBackend = (status?.backend ?? "off") as SyncBackend;

  const chooseBackend = (next: SyncBackend) => {
    setSelected(next);
    if (next === "off" && activeBackend !== "off") {
      void runSyncNow({ backend: "off" });
    }
  };

  const handleCopyCode = async (text: string) => {
    try {
      await api.clipboardWrite(text);
      setCopied(true);
      notify(t("已复制恢复码"));
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      notify(t("复制失败"));
    }
  };

  const handleLeaveCloud = async () => {
    const ok = await ask({
      title: t("退出同步空间"),
      message: t("退出当前加密同步空间？本地订阅、笔记与生词本都会保留，但本机将不再与该空间同步。"),
      ok: t("退出空间"),
      danger: true,
    });
    if (!ok) return;
    await leaveCloudSyncSpace();
    setSelected("off");
  };

  const options: { id: SyncBackend; label: string; desc: string; Icon: typeof Cloud; disabled?: boolean }[] = [
    { id: "off", label: t("仅本机"), desc: t("关闭跨设备同步"), Icon: CloudOff },
    {
      id: "icloud",
      label: t("iCloud 云盘"),
      desc: IS_MAC ? t("通过系统 iCloud Drive 同步") : t("仅限 macOS"),
      Icon: HardDrive,
      disabled: !IS_MAC,
    },
    { id: "webdav", label: "WebDAV", desc: t("坚果云 / Nextcloud / 自建网盘"), Icon: Server },
    { id: "cloud", label: t("加密云同步"), desc: t("免注册端到端加密，扫码配对"), Icon: ShieldCheck },
  ];

  const syncError = error || status?.lastError || null;

  return (
    <div className="sync-settings">
      <section className="setup-block">
        <p className="setup-title">{t("跨设备同步")}</p>
        <p className="muted small">
          {t("同步订阅节目、收听进度、个人笔记、收藏、待播队列、生词本与基础偏好；API Key、登录凭证与本地媒体缓存永不上传。")}
        </p>
        <div className="sync-backends">
          {options.map(({ id, label, desc, Icon, disabled }) => (
            <button
              key={id}
              type="button"
              disabled={disabled}
              className={`sync-backend-card ${selected === id ? "on" : ""} ${activeBackend === id && id !== "off" ? "active-live" : ""}`}
              onClick={() => chooseBackend(id)}
            >
              <div className="sync-backend-head">
                <Icon size={16} aria-hidden />
                <span>{label}</span>
                {activeBackend === id && id !== "off" && (
                  <span className="sync-badge">{t("已启用")}</span>
                )}
              </div>
              <p className="muted small">{desc}</p>
            </button>
          ))}
        </div>
      </section>

      {selected === "icloud" && (
        <section className="setup-block">
          <p className="setup-title">{t("iCloud 云盘（macOS）")}</p>
          {icloud?.available ? (
            <div className="sync-info-box">
              <p className="small">
                <Check size={14} className="inline-icon" /> {t("已检测到 iCloud 云盘")}
                {icloud.hasRemote ? ` · ${t("发现云端备份")}` : ""}
              </p>
              {icloud.path && <p className="muted small mono sync-path">{icloud.path}</p>}
              {icloud.placeholderPending && (
                <p className="small sync-warn">
                  {t("检测到 iCloud 正在下载云端快照占位文件，请稍候片刻再同步；空库保护会阻止本地空库覆盖云端数据。")}
                </p>
              )}
            </div>
          ) : (
            <p className="muted small">
              {loading
                ? t("正在检测 iCloud 云盘…")
                : t("未检测到 iCloud Drive 目录。请先在系统设置中登录 Apple 账户并开启「iCloud 云盘」。")}
            </p>
          )}
          <p className="muted small">
            {t("内置新设备空库保护：当本机尚未订阅节目而云端已有数据时，只拉取恢复，绝不反向清空云端备份。")}
          </p>
          <div className="row-actions">
            <button
              type="button"
              className="btn primary sm"
              disabled={syncing || !icloud?.available}
              onClick={() => void runSyncNow({ backend: "icloud" })}
            >
              {syncing ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
              {activeBackend === "icloud" ? t("立即同步") : t("启用并立即同步")}
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={loading || syncing}
              onClick={() => void refreshSync()}
            >
              {t("重新检测")}
            </button>
          </div>
        </section>
      )}

      {selected === "webdav" && (
        <section className="setup-block">
          <p className="setup-title">{t("WebDAV 网盘")}</p>
          <label>
            <span>{t("服务器目录地址")}</span>
            <input
              {...NO_AUTO}
              value={webdavUrl}
              onChange={(e) => setWebdavUrl(e.target.value)}
              placeholder="https://dav.jianguoyun.com/dav/Subpodcast"
            />
          </label>
          <label>
            <span>{t("用户名")}</span>
            <input
              {...NO_AUTO}
              value={webdavUser}
              onChange={(e) => setWebdavUser(e.target.value)}
              placeholder={t("网盘账号或邮箱")}
            />
          </label>
          <label>
            <span>{t("应用密码")}</span>
            <input
              {...NO_AUTO}
              type="password"
              value={webdavPassword}
              onChange={(e) => setWebdavPassword(e.target.value)}
              placeholder={
                status?.hasWebdavPassword
                  ? t("已保存在钥匙串，留空保持不变")
                  : t("填入应用专用密码（仅存本机钥匙串）")
              }
            />
          </label>
          {testMessage && (
            <p className="small sync-ok">
              <Check size={14} className="inline-icon" /> {testMessage}
            </p>
          )}
          <div className="row-actions">
            <button
              type="button"
              className="btn sm"
              disabled={testing || syncing || !webdavUrl.trim()}
              onClick={() => void testWebdavConnection(webdavUrl, webdavUser, webdavPassword)}
            >
              {testing ? <Loader2 size={14} className="spin" /> : <Server size={14} />}
              {t("测试连接")}
            </button>
            <button
              type="button"
              className="btn primary sm"
              disabled={syncing || !webdavUrl.trim()}
              onClick={() => {
                const pw = webdavPassword.trim();
                void runSyncNow({
                  backend: "webdav",
                  webdavUrl: webdavUrl.trim(),
                  webdavUser: webdavUser.trim(),
                  ...(pw ? { webdavPassword: pw } : {}),
                }).then((rep) => {
                  if (rep) setWebdavPassword("");
                });
              }}
            >
              {syncing ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
              {t("保存并同步")}
            </button>
          </div>
        </section>
      )}

      {selected === "cloud" && (
        <section className="setup-block">
          <div className="sync-section-head">
            <p className="setup-title">{t("零注册端到端加密云同步")}</p>
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => setShowRelay((v) => !v)}
            >
              {showRelay ? t("隐藏中继地址") : t("自定义中继服务器")}
            </button>
          </div>
          <p className="muted small">
            {t("所有数据在本机经 AES-256-GCM 加密后再上传，中继服务器只保存密文，无需邮箱或账号。")}
          </p>

          {showRelay && (
            <label>
              <span>{t("同步中继服务器地址")}</span>
              <input
                {...NO_AUTO}
                value={relayUrl}
                onChange={(e) => setRelayUrl(e.target.value)}
                placeholder="https://sync.subpodcast.app"
              />
            </label>
          )}

          {status?.cloudPaired ? (
            <div className="sync-paired-card">
              <div className="sync-paired-meta">
                <span className="sync-badge">{t("已配对")}</span>
                {status.spaceId && (
                  <span className="muted small mono">
                    {t("空间")} #{status.spaceId.slice(0, 12)}
                  </span>
                )}
                <span className="muted small">{status.cloudRelayUrl}</span>
              </div>

              {cloudInfo ? (
                <div className="sync-qr-panel">
                  <QrCodeSvg value={cloudInfo.pairingUri} />
                  <div className="sync-qr-details">
                    <p className="small">
                      <strong>{t("配对恢复码")}</strong>
                    </p>
                    <code className="sync-code-box">{cloudInfo.code}</code>
                    <p className="muted small">
                      {t("在另一台设备选择「加入已有空间」，粘贴上方恢复码或扫描二维码即可同步。恢复码即加密主密钥，请勿泄露。")}
                    </p>
                    <div className="row-actions">
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => void handleCopyCode(cloudInfo.code)}
                      >
                        {copied ? <Check size={14} /> : <Copy size={14} />}
                        {copied ? t("已复制") : t("复制恢复码")}
                      </button>
                      <button
                        type="button"
                        className="btn ghost sm"
                        onClick={() => hideCloudSyncInfo()}
                      >
                        <EyeOff size={14} /> {t("收起")}
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => void loadCloudSyncInfo()}
                  >
                    <QrCode size={14} /> {t("显示配对二维码与恢复码")}
                  </button>
                </div>
              )}

              <div className="row-actions sync-paired-actions">
                <button
                  type="button"
                  className="btn primary sm"
                  disabled={syncing}
                  onClick={() =>
                    void runSyncNow({
                      backend: "cloud",
                      cloudRelayUrl: relayUrl.trim() || undefined,
                    })
                  }
                >
                  {syncing ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
                  {t("立即同步")}
                </button>
                <button
                  type="button"
                  className="btn ghost sm"
                  disabled={syncing}
                  onClick={() => void handleLeaveCloud()}
                >
                  <LogOut size={14} /> {t("退出空间")}
                </button>
              </div>
            </div>
          ) : (
            <div className="sync-unpaired-grid">
              <div className="sync-card">
                <p className="small">
                  <strong>{t("首次使用？新建同步空间")}</strong>
                </p>
                <p className="muted small">
                  {t("在本机生成随机 160-bit 加密恢复码与配对二维码，随后把当前设备数据加密上传。")}
                </p>
                <button
                  type="button"
                  className="btn primary sm"
                  disabled={syncing}
                  onClick={() =>
                    void createCloudSyncSpace(relayUrl).then((info) => {
                      if (info) void runSyncNow({ backend: "cloud", cloudRelayUrl: relayUrl.trim() || undefined });
                    })
                  }
                >
                  {syncing ? <Loader2 size={14} className="spin" /> : <KeyRound size={14} />}
                  {t("创建新的同步空间")}
                </button>
              </div>

              <div className="sync-card">
                <p className="small">
                  <strong>{t("已有其他设备？加入空间")}</strong>
                </p>
                <p className="muted small">
                  {t("粘贴另一台设备的恢复码（SP1-…）或二维码链接，立即拉取并合并。")}
                </p>
                <div className="key-row">
                  <input
                    {...NO_AUTO}
                    value={joinInput}
                    onChange={(e) => setJoinInput(e.target.value)}
                    placeholder="SP1-XXXX-XXXX-XXXX-…"
                  />
                  <button
                    type="button"
                    className="btn sm"
                    disabled={syncing || !joinInput.trim()}
                    onClick={() =>
                      void joinCloudSyncSpace(joinInput.trim(), relayUrl).then((info) => {
                        if (info) setJoinInput("");
                      })
                    }
                  >
                    {syncing ? <Loader2 size={14} className="spin" /> : <Eye size={14} />}
                    {t("加入")}
                  </button>
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      {(status?.lastSyncAt || lastReport || syncError) && (
        <section className="setup-block sync-status-strip">
          {status?.lastSyncAt ? (
            <p className="muted small">
              {t("上次同步")}：{formatSyncTime(status.lastSyncAt)}
              {lastReport && !lastReport.note && (
                <>
                  {" · "}
                  {t("拉取 {shows} 节目 / 合并 {progress} 进度 / {notes} 笔记 / {words} 生词", {
                    shows: lastReport.pulledShows,
                    progress: lastReport.mergedProgress,
                    notes: lastReport.mergedNotes,
                    words: lastReport.mergedWords,
                  })}
                </>
              )}
            </p>
          ) : null}
          {lastReport?.note && <p className="small sync-warn">{lastReport.note}</p>}
          {syncError && <p className="small sync-err">{syncError}</p>}
        </section>
      )}
    </div>
  );
}
