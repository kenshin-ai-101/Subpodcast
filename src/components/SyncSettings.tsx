/**
 * [INPUT]: lib/sync、api、confirm.ask、qrcode-generator、i18n、shortcuts.IS_MAC
 * [OUTPUT]: SyncSettings（云同步 / iCloud 云盘 / WebDAV 三卡切换 + 各自面板：独立开关、二维码配对与口令、自选 iCloud 目录、WebDAV 预设/目录/已存密码）
 * [POS]: 设置 › 订阅同步；与参考端同构——三种方式各有开关、可同时开启，「立即同步」依次同步所有开着的方式；
 *        底部五个「同步什么」开关所有方式共用。敏感密码与口令只经 Rust 钥匙串存取，绝不落入普通设置 JSON
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import qrcode from "qrcode-generator";
import {
  Check,
  ChevronDown,
  Cloud,
  Copy,
  Eye,
  EyeOff,
  FolderOpen,
  Globe,
  Loader2,
  LogOut,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { api, errText, type IcloudCheck, type SyncBackend, type SyncOptions, type SyncStatus } from "../lib/api";
import { ask } from "../lib/confirm";
import { useT } from "../lib/i18n";
import { IS_MAC } from "../lib/shortcuts";
import {
  createCloudSyncSpace,
  hideCloudSyncInfo,
  joinCloudSyncSpace,
  leaveCloudSyncSpace,
  loadCloudSyncInfo,
  configureSync,
  refreshSync,
  runSyncNow,
  setSyncOptions,
  testWebdavConnection,
  useSync,
  wipeCloudSyncSpace,
} from "../lib/sync";
import { useStore } from "../store";

import { KeyRow, NO_AUTO } from "./KeyField";

type Tab = Exclude<SyncBackend, "off">;
const DEFAULT_RELAY = "https://sync.subpodcast.app";
/** 常见 WebDAV 服务：点选后只填地址，目录与账号仍由用户自己填。 */
const WEBDAV_PRESETS: { id: string; label: string; url: string }[] = [
  { id: "jianguoyun", label: "坚果云", url: "https://dav.jianguoyun.com/dav/" },
  { id: "nextcloud", label: "Nextcloud", url: "https://your-server/remote.php/dav/files/username/" },
  { id: "infinicloud", label: "InfiniCLOUD", url: "https://your-host.teracloud.jp/dav/" },
];
const WEBDAV_ACCOUNT = "sync.webdav";

/** 口令默认只露头尾两段，中间打码。 */
function maskCode(code: string): string {
  const parts = code.split("-");
  if (parts.length <= 3) return code;
  return [parts[0], parts[1], ...parts.slice(2, -1).map(() => "••••"), parts[parts.length - 1]].join("-");
}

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

  const [tab, setTab] = useState<Tab>(IS_MAC ? "icloud" : "cloud");
  const [relayUrl, setRelayUrl] = useState(DEFAULT_RELAY);
  const [joinInput, setJoinInput] = useState("");
  const [showRelay, setShowRelay] = useState(false);
  const [showCode, setShowCode] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    void refreshSync().then((st) => {
      if (!st) return;
      // 打开时停在第一个开着的方式上
      const on = (["cloud", "icloud", "webdav"] as const).find((k) => st[`${k}Enabled`]);
      if (on) setTab(on);
      setRelayUrl(st.cloudRelayUrl || DEFAULT_RELAY);
    });
  }, []);

  /* ──────────────────────────────────────────────────────────────
   * 三种方式各自开关、可同时开启。打开 = 存开关并立刻同步一次；关闭只存开关。
   * 「立即同步」依次同步所有开着的方式。
   * ────────────────────────────────────────────────────────────── */
  const enabled = (k: Tab) => !!status?.[`${k}Enabled`];
  const paired = !!status?.cloudPaired;
  const relay = relayUrl.trim() || undefined;
  const toggle = (k: Tab, on: boolean) =>
    void configureSync({ [`${k}Enabled`]: on }).then(() => {
      if (on) void runSyncNow(k === "cloud" && relay ? { cloudRelayUrl: relay } : undefined);
    });
  const syncAll = () => void runSyncNow();

  const badge = (id: Tab) => {
    if (enabled(id)) return { text: t("已开启"), on: true };
    if (id === "icloud" && icloud && !icloud.available) return { text: t("不可用"), on: false };
    if (id === "cloud" && paired) return { text: t("已配对"), on: false };
    return { text: t("未开启"), on: false };
  };

  const copyCode = async (code: string) => {
    try {
      await api.clipboardWrite(code);
      setCopied(true);
      notify(t("同步口令已复制，请妥善保管"));
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      notify(t("复制失败"));
    }
  };

  const leaveCloud = async () => {
    const ok = await ask({
      title: t("退出此设备的云同步？"),
      message: t("仅从本机移除配对口令，云端和其他设备的数据保持不变。之后可通过扫码或重新输入口令恢复。"),
      ok: t("退出"),
      danger: true,
    });
    if (!ok) return;
    await leaveCloudSyncSpace();
    notify(t("已退出此设备的云同步"));
  };

  const wipeCloud = async () => {
    const ok = await ask({
      title: t("清空云端同步数据？"),
      message: t("将删除云端保存的加密同步数据，并清除本机的配对口令；其他设备再同步时只会上传它们自己的数据。本机已有的节目与笔记不会被删除。"),
      ok: t("清空并退出"),
      danger: true,
    });
    if (ok) await wipeCloudSyncSpace();
  };

  /* ── 同步什么：五个开关，所有同步方式共用 ── */
  const opt = (k: keyof SyncOptions, fallback: boolean) => status?.[k] ?? fallback;
  const optRow = (k: keyof SyncOptions, label: string, fallback: boolean, disabled = false) => (
    <label className="check">
      <input type="checkbox" checked={opt(k, fallback)} disabled={disabled} onChange={(e) => void setSyncOptions({ [k]: e.target.checked })} />{" "}
      {label}
    </label>
  );

  const cards: { id: Tab; title: string; note: string; Icon: typeof Cloud }[] = [
    { id: "cloud", title: t("云同步"), note: t("免注册 · 端到端加密 · 扫码跨设备互通"), Icon: QrCode },
    { id: "icloud", title: t("iCloud 云盘"), note: IS_MAC ? t("适合 Mac 与 iPhone / iPad") : t("仅限 macOS"), Icon: Cloud },
    { id: "webdav", title: "WebDAV", note: t("坚果云、Nextcloud 等，自备网盘"), Icon: Globe },
  ];

  /* ── 上次同步 / 告警 / 错误：每个面板底部共用 ── */
  const syncError = error || status?.lastError || null;
  const summary = (
    <>
      {status?.lastSyncAt ? (
        <p className="sync-status-line muted small">
          <Check size={12} /> {t("上次同步")}：{formatSyncTime(status.lastSyncAt)}
          {lastReport && !lastReport.note
            ? ` · ${t("拉取 {shows} 节目 / 合并 {progress} 进度 / {notes} 笔记 / {words} 生词", {
                shows: lastReport.pulledShows,
                progress: lastReport.mergedProgress,
                notes: lastReport.mergedNotes,
                words: lastReport.mergedWords,
              })}`
            : ""}
        </p>
      ) : null}
      {lastReport?.note && <p className="sync-status-line small sync-warn">{lastReport.note}</p>}
      {syncError && <p className="sync-status-line error-text small">{syncError}</p>}
    </>
  );
  const syncBtn = (onClick: () => void, disabled = false) => (
    <button type="button" className="btn sm primary" disabled={syncing || disabled} onClick={onClick}>
      {syncing ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} {t("立即同步")}
    </button>
  );

  return (
    <div className="sync-box sync-standalone">
      <div className="sync-head">
        <p className="setup-title">{t("跨设备同步")}</p>
        <p className="muted small">
          {t("同步订阅节目、收听进度、个人笔记、收藏、待播队列、生词本与基础偏好；可在下方按需开启同步 AI 模型配置与端到端加密 API Key，本地媒体缓存永不上传。")}
        </p>
      </div>

      <div className="engine-switch sync-cards">
        {cards.map(({ id, title, note, Icon }) => {
          const b = badge(id);
          return (
            <button key={id} type="button" className={`engine ${tab === id ? "on" : ""}`} onClick={() => setTab(id)}>
              <Icon size={18} />
              <div>
                <p className="sync-card-title">
                  <span>{title}</span>
                  <span className={`sync-badge ${b.on ? "on" : ""}`}>{b.text}</span>
                </p>
                <p className="muted small">{note}</p>
              </div>
            </button>
          );
        })}
      </div>

      {/* ══ 云同步 ══ */}
      {tab === "cloud" &&
        (!paired ? (
          <div className="provider-form">
            <p className="muted small">
              <ShieldCheck size={13} className="inline-ico" />{" "}
              {t("无需注册账号。开启后在本机生成一把加密口令，数据经 AES-256-GCM 加密后才上传，中继服务器只存密文；其他设备扫码或粘贴口令即可加入。")}
            </p>
            <div className="row-actions">
              <button
                type="button"
                className="btn sm primary"
                disabled={syncing}
                onClick={() =>
                  void createCloudSyncSpace(relayUrl).then((info) => {
                    if (info) void runSyncNow({ cloudEnabled: true, cloudRelayUrl: relay });
                  })
                }
              >
                {syncing ? <Loader2 size={13} className="spin" /> : <QrCode size={13} />} {t("开启云同步（生成配对码）")}
              </button>
            </div>
            <div className="sync-join-box">
              <p className="small">{t("已在另一台设备开启云同步？粘贴同步口令或配对链接加入")}</p>
              <div className="sync-join-row">
                <input
                  {...NO_AUTO}
                  value={joinInput}
                  onChange={(e) => setJoinInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && joinInput.trim())
                      void joinCloudSyncSpace(joinInput.trim(), relayUrl).then((info) => info && setJoinInput(""));
                  }}
                  placeholder={t("粘贴 SP1-… 同步口令或配对链接")}
                />
                <button
                  type="button"
                  className="btn sm"
                  disabled={syncing || !joinInput.trim()}
                  onClick={() => void joinCloudSyncSpace(joinInput.trim(), relayUrl).then((info) => info && setJoinInput(""))}
                >
                  {t("加入并同步")}
                </button>
              </div>
            </div>
            <RelayField show={showRelay} onToggle={() => setShowRelay(!showRelay)} value={relayUrl} onValue={setRelayUrl} />
            {summary}
          </div>
        ) : (
          <div className="provider-form">
            <label className="check">
              <input
                type="checkbox"
                checked={enabled("cloud")}
                onChange={(e) => toggle("cloud", e.target.checked)}
              />{" "}
              {t("开启端到端加密云同步")}
            </label>
            {cloudInfo ? (
              <div className="sync-cloud-pair">
                <div className="sync-qr-wrap">
                  <QrCodeSvg value={cloudInfo.pairingUri} />
                  <span className="small muted">{t("其他设备扫码加入")}</span>
                </div>
                <div className="sync-code-box">
                  <p className="small">{t("同步口令（相当于你的加密同步密码）")}</p>
                  <code className="sync-code-val num">{showCode ? cloudInfo.code : maskCode(cloudInfo.code)}</code>
                  <div className="row-actions">
                    <button type="button" className="btn sm ghost" onClick={() => setShowCode((v) => !v)}>
                      {showCode ? <EyeOff size={13} /> : <Eye size={13} />} {showCode ? t("隐藏") : t("显示")}
                    </button>
                    <button type="button" className="btn sm" onClick={() => void copyCode(cloudInfo.code)}>
                      {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? t("已复制") : t("复制口令")}
                    </button>
                    <button type="button" className="btn sm ghost" onClick={() => hideCloudSyncInfo()}>
                      {t("收起")}
                    </button>
                  </div>
                  <p className="muted small">{t("口令即加密主密钥，丢失后无法找回旧的云端密文，请妥善保存，不要发给别人。")}</p>
                </div>
              </div>
            ) : (
              <div className="row-actions">
                <button type="button" className="btn sm" onClick={() => void loadCloudSyncInfo()}>
                  <QrCode size={13} /> {t("显示配对二维码与同步口令")}
                </button>
              </div>
            )}
            {summary}
            <div className="row-actions">
              {syncBtn(syncAll)}
              <button type="button" className="btn sm ghost" disabled={syncing} onClick={() => void leaveCloud()}>
                <LogOut size={13} /> {t("退出此设备")}
              </button>
              <button type="button" className="btn sm ghost" disabled={syncing} onClick={() => void wipeCloud()}>
                <Trash2 size={13} /> {t("清空云端数据")}
              </button>
            </div>
          </div>
        ))}

      {/* ══ iCloud ══ */}
      {tab === "icloud" && (
        <IcloudPanel
          status={status}
          icloud={icloud}
          loading={loading}
          syncing={syncing}
          onToggle={(on) => toggle("icloud", on)}
          onSync={syncAll}
          summary={summary}
        />
      )}

      {/* ══ WebDAV ══ */}
      {tab === "webdav" && (
        <WebdavPanel
          status={status}
          syncing={syncing}
          testing={testing}
          testMessage={testMessage}
          onToggle={(on) => toggle("webdav", on)}
          onSync={syncAll}
          summary={summary}
        />
      )}

      <div className="sync-shared-opts">
        {optRow("syncProgress", t("同时同步播放进度与已听状态"), true)}
        {optRow("syncContent", t("同时同步导读、精读与问答"), true)}
        {optRow("syncAiConfig", t("同时同步 AI 模型配置（各功能服务商与模型，不含 API Key）"), false)}
        {optRow("syncApiKeys", t("同时同步 API Key（云同步端到端加密；iCloud、WebDAV 里以明文存放）"), false, !opt("syncAiConfig", false))}
        {optRow("autoSync", t("启动、切回窗口或每 10 分钟自动同步"), true)}
      </div>
    </div>
  );
}

/** 自定义中继服务器：默认收起，给自建中继的人用。 */
function RelayField({ show, onToggle, value, onValue }: { show: boolean; onToggle: () => void; value: string; onValue: (v: string) => void }) {
  const t = useT();
  return (
    <>
      <div className="row-actions">
        <span className="spacer" />
        <button type="button" className="adv-toggle" aria-expanded={show} onClick={onToggle}>
          <ChevronDown size={12} className={show ? "flip" : ""} /> {t("自定义中继服务器")}
        </button>
      </div>
      {show && (
        <div className="adv-body">
          <label>
            <span>{t("同步中继服务器地址")}</span>
            <input {...NO_AUTO} value={value} onChange={(e) => onValue(e.target.value)} placeholder={DEFAULT_RELAY} />
          </label>
        </div>
      )}
    </>
  );
}

/* ══════════════════════════════════════════════════════════════
 * iCloud：开关 + 同步目录（默认 iCloud 云盘里的专属目录，可自选）
 * ══════════════════════════════════════════════════════════════ */
function IcloudPanel({
  status,
  icloud,
  loading,
  syncing,
  onToggle,
  onSync,
  summary,
}: {
  status: SyncStatus | null;
  icloud: IcloudCheck | null;
  loading: boolean;
  syncing: boolean;
  onToggle: (on: boolean) => void;
  onSync: () => void;
  summary: React.ReactNode;
}) {
  const t = useT();
  const notify = useStore((s) => s.notify);
  const on = !!status?.icloudEnabled;
  const custom = status?.icloudDir?.trim() ?? "";
  const pickDir = async () => {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const dir = await open({ directory: true, multiple: false, defaultPath: icloud?.path ?? undefined });
      if (typeof dir === "string" && dir) await configureSync({ icloudDir: dir });
    } catch (e) {
      notify(errText(e));
    }
  };
  return (
    <div className="provider-form">
      <label className="check">
        <input type="checkbox" checked={on} disabled={!icloud?.available && !on} onChange={(e) => onToggle(e.target.checked)} />{" "}
        {t("开启 iCloud 云盘同步")}
      </label>
      {icloud?.hasRemote && <p className="muted small">{t("已发现云端同步数据，开启开关或点击「立即同步」即可恢复全部订阅与记录。")}</p>}
      {icloud?.placeholderPending && (
        <p className="small sync-warn">{t("iCloud 正在下载云端快照，请稍候再同步；空库保护会阻止本机空库覆盖云端数据。")}</p>
      )}
      {!icloud?.available && !loading && !custom && (
        <p className="muted small">{t("未检测到 iCloud Drive 目录。请先在系统设置中登录 Apple 账户并开启「iCloud 云盘」。")}</p>
      )}
      <div className="sync-path-row">
        <div className="sync-path-text">
          <p className="small">{t("同步目录")}</p>
          <p className="muted small clamp1" title={icloud?.path ?? undefined}>
            {custom || icloud?.path || t("iCloud 云盘里的专属目录（Subpodcast Sync）")}
          </p>
        </div>
        <button type="button" className="btn sm" onClick={() => void pickDir()}>
          <FolderOpen size={13} /> {t("选择文件夹")}
        </button>
        {icloud?.path && (
          <button type="button" className="btn ghost sm" onClick={() => void api.revealFile(icloud.path!).catch((e) => notify(errText(e)))}>
            {t("打开")}
          </button>
        )}
        {custom && (
          <button type="button" className="btn ghost sm" onClick={() => void configureSync({ icloudDir: "" })}>
            {t("恢复默认")}
          </button>
        )}
      </div>
      <p className="muted small">{t("内置新设备空库保护：本机还没订阅节目而云端已有数据时，只拉取恢复，绝不反向清空云端。")}</p>
      {summary}
      <div className="row-actions">
        <button type="button" className="btn sm primary" disabled={syncing || !on} onClick={onSync}>
          {syncing ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} {t("立即同步")}
        </button>
        <button type="button" className="btn sm ghost" disabled={loading || syncing} onClick={() => void refreshSync()}>
          {t("重新检测")}
        </button>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
 * WebDAV：开关 + 预设 + 地址 / 目录 / 用户名（失焦即存）+ 已存态密码
 * ══════════════════════════════════════════════════════════════ */
function WebdavPanel({
  status,
  syncing,
  testing,
  testMessage,
  onToggle,
  onSync,
  summary,
}: {
  status: SyncStatus | null;
  syncing: boolean;
  testing: boolean;
  testMessage: string | null;
  onToggle: (on: boolean) => void;
  onSync: () => void;
  summary: React.ReactNode;
}) {
  const t = useT();
  const [url, setUrl] = useState(status?.webdavUrl ?? "");
  const [path, setPath] = useState(status?.webdavPath ?? "");
  const [user, setUser] = useState(status?.webdavUser ?? "");
  const [password, setPassword] = useState("");
  const [hasPass, setHasPass] = useState(!!status?.hasWebdavPassword);
  useEffect(() => {
    void api.hasApiKey(WEBDAV_ACCOUNT).then(setHasPass).catch(() => setHasPass(false));
  }, []);
  const on = !!status?.webdavEnabled;
  const full = () => {
    const base = url.trim().replace(/\/+$/, "");
    const dir = path.trim().replace(/^\/+|\/+$/g, "");
    return dir ? `${base}/${dir}` : base;
  };
  const save = (patch: Parameters<typeof configureSync>[0]) => void configureSync(patch);
  const savePass = async () => {
    await api.setApiKey(WEBDAV_ACCOUNT, password.trim());
    setHasPass(!!password.trim());
    setPassword("");
  };
  return (
    <div className="provider-form">
      <label className="check">
        <input type="checkbox" checked={on} disabled={!on && !url.trim()} onChange={(e) => onToggle(e.target.checked)} />{" "}
        {t("开启 WebDAV 同步")}
      </label>
      <div className="model-chips">
        {WEBDAV_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            className={`chip sm ${url.trim() === p.url ? "on" : ""}`}
            onClick={() => {
              setUrl(p.url);
              save({ webdavUrl: p.url });
            }}
          >
            {p.id === "jianguoyun" ? t("坚果云") : p.label}
          </button>
        ))}
      </div>
      {url.toLowerCase().includes("jianguoyun.com") && (
        <p className="muted small">{t("坚果云请在网页端「账户信息 › 安全选项」生成第三方应用密码，不要填登录密码。")}</p>
      )}
      <label>
        <span>{t("服务器地址")}</span>
        <input {...NO_AUTO} value={url} onChange={(e) => setUrl(e.target.value)} onBlur={() => save({ webdavUrl: url.trim() })} placeholder="https://dav.jianguoyun.com/dav/" />
      </label>
      <label>
        <span>{t("同步目录")}</span>
        <input {...NO_AUTO} value={path} onChange={(e) => setPath(e.target.value)} onBlur={() => save({ webdavPath: path.trim() })} placeholder="/Subpodcast" />
      </label>
      <label>
        <span>{t("用户名")}</span>
        <input {...NO_AUTO} value={user} onChange={(e) => setUser(e.target.value)} onBlur={() => save({ webdavUser: user.trim() })} placeholder={t("邮箱或账号")} />
      </label>
      <div className="field">
        <span>{t("密码")}</span>
        <KeyRow
          has={hasPass}
          value={password}
          onValue={setPassword}
          placeholder={t("输入密码或应用密码")}
          onSave={savePass}
          onDelete={async () => {
            await api.setApiKey(WEBDAV_ACCOUNT, "");
            setHasPass(false);
          }}
        />
      </div>
      {summary}
      <div className="row-actions">
        <button
          type="button"
          className="btn sm"
          disabled={testing || syncing || !url.trim()}
          onClick={() => void testWebdavConnection(full(), user.trim(), password.trim() || undefined)}
        >
          {testing && <Loader2 size={13} className="spin" />} {t("测试连接")}
        </button>
        <button
          type="button"
          className="btn sm primary"
          disabled={syncing || !on}
          onClick={async () => {
            if (password.trim()) await savePass();
            await configureSync({ webdavUrl: url.trim(), webdavPath: path.trim(), webdavUser: user.trim() });
            onSync();
          }}
        >
          {syncing ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} {t("立即同步")}
        </button>
        {testMessage && <span className="ok-text small">{testMessage}</span>}
      </div>
    </div>
  );
}
