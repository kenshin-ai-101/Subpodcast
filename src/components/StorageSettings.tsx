/**
 * [INPUT]: api.storageInfo / openDataFolder / clearTemp / clearTtsCache / clearVideoCache / trimVideoCache / revealFile / cliStatus / cliInstall；lib/offline；confirm.ask；plugin-dialog
 * [OUTPUT]: StorageSettings（「存储空间」折叠：总占用 + 各类缓存行与清理、高光导出目录、视频缓存策略）、CliSettings（subpodcast 命令行安装）
 * [POS]: SettingsDialog 通用 / 高级功能分区里两个自洽的折叠体；落点 id 为 storage-section，供 openSettings("storage") 直达
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ChevronDown, FolderOpen, HardDrive, Loader2, Terminal, Trash2 } from "lucide-react";
import { api, errText, type CliStatus, type StorageInfo } from "../lib/api";
import { ask } from "../lib/confirm";
import { useT } from "../lib/i18n";
import { bytes, clearAudioCache, clearDownloads, useOffline } from "../lib/offline";
import { stopDub } from "../lib/dub";
import { stopSpeaking } from "../lib/tts";
import { useStore } from "../store";

export function StorageSettings({ expanded, toggle, onAsr, onTts }: {
  expanded: boolean; toggle: () => void; onAsr: () => void; onTts: () => void;
}) {
  const t = useT();
  const saved = useOffline((s) => s.saved);
  const [info, setInfo] = useState<StorageInfo | null>(null);
  const reload = () => void api.storageInfo().then(setInfo).catch(() => {});
  useEffect(() => {
    if (expanded) reload();
  }, [expanded, saved]);
  const total = info
    ? info.downloads +
      info.models +
      info.library +
      info.temp +
      (info.audioCache ?? 0) +
      (info.videoCache ?? 0) +
      (info.clipsCache ?? 0) +
      (info.ttsCache ?? 0) +
      (info.dubCache ?? 0) +
      (info.ttsModels ?? 0)
    : null;
  return (
    <>
      <button id="storage-section" type="button" className="sg-fold-btn" aria-expanded={expanded} onClick={toggle}>
        <HardDrive size={15} />
        <span>{t("存储空间")}</span>
        <span className="muted small">{total != null ? t("占用 {size}", { size: bytes(total) }) : ""}</span>
        <ChevronDown size={14} className={expanded ? "flip" : ""} />
      </button>
      {expanded && (
        <div className="sg-fold-body">
          <Storage info={info} reload={reload} onAsr={onAsr} onTts={onTts} />
        </div>
      )}
    </>
  );
}

/** 高光剪辑默认落到系统「下载」，可改到自选目录。 */
function ClipExportRow() {
  const t = useT();
  const notify = useStore((s) => s.notify);
  const { clipExportDir, saveSettings } = useStore(
    useShallow((s) => ({
      clipExportDir: s.settings.clipExportDir ?? "",
      saveSettings: s.saveSettings,
    })),
  );
  const pick = async () => {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const dir = await open({
        directory: true,
        multiple: false,
        defaultPath: clipExportDir || undefined,
      });
      if (typeof dir === "string" && dir) void saveSettings({ clipExportDir: dir });
    } catch (e) {
      notify(errText(e));
    }
  };
  const openDir = async () => {
    try {
      await api.revealFile(clipExportDir);
    } catch (e) {
      notify(errText(e));
    }
  };
  return (
    <div className="storage-row">
      <div className="storage-row-text">
        <p className="storage-row-name">{t("高光剪辑导出到")}</p>
        <p className="muted small clamp1" title={clipExportDir || undefined}>
          {clipExportDir || t("「下载」文件夹")}
        </p>
      </div>
      <button type="button" className="btn sm" onClick={() => void pick()}>
        <FolderOpen size={13} /> {t("选择文件夹")}
      </button>
      {!!clipExportDir && (
        <button type="button" className="btn ghost sm" onClick={() => void openDir()}>
          {t("打开")}
        </button>
      )}
      {!!clipExportDir && (
        <button type="button" className="btn ghost sm" onClick={() => void saveSettings({ clipExportDir: "" })}>
          {t("恢复默认")}
        </button>
      )}
    </div>
  );
}

function Storage({ info, reload, onAsr, onTts }: {
  info: StorageInfo | null; reload: () => void; onAsr: () => void; onTts: () => void;
}) {
  const t = useT();
  const saved = useOffline((s) => s.saved);
  const { notify, saveSettings, autoVideoCache, videoCacheQuality, videoCacheLimitGb, clipTools } = useStore(
    useShallow((s) => ({
      notify: s.notify,
      saveSettings: s.saveSettings,
      autoVideoCache: s.settings.autoVideoCache !== false,
      videoCacheQuality: s.settings.videoCacheQuality ?? 1080,
      videoCacheLimitGb: s.settings.videoCacheLimitGb ?? 20,
      clipTools: s.settings.clipTools !== false,
    })),
  );
  const n = Object.keys(saved).length;
  const size = (b?: number) => (info ? (b ? bytes(b) : "0 MB") : "…");
  const clearAll = async () => {
    if (!(await ask(t("删除全部已下载的音频？字幕、精读和收听进度都会保留。")))) return;
    await clearDownloads();
    reload();
  };
  const clearTts = async () => {
    if (!(await ask(t("清理朗读缓存？下次朗读会重新合成，字幕与精读内容不受影响。")))) return;
    stopSpeaking();
    await api.clearTtsCache();
    reload();
  };
  const clearDub = async () => {
    if (!(await ask(t("清除所有已生成的 AI 配音缓存？之后播放相同句子会重新生成并计费。")))) return;
    stopDub();
    await api.clearDubCache();
    reload();
  };
  const clearAlignCache = async () => {
    if (!(await ask(t("清理字幕对齐音频缓存？之后需要对齐时会重新下载。")))) return;
    await clearAudioCache();
    reload();
  };
  return (
    <div className="storage-list">
      <div className="storage-row">
        <div className="storage-row-text">
          <p className="storage-row-name">{t("离线下载")}</p>
          <p className="muted small">
            {n ? t("{n} 集音频，没有网络也能听", { n }) : t("在单集页点下载按钮，就能离线收听")}
          </p>
        </div>
        <span className="storage-size">{size(info?.downloads)}</span>
        <button type="button" className="btn sm" onClick={() => void api.openDataFolder("downloads")}>
          <FolderOpen size={13} /> {t("打开文件夹")}
        </button>
        {n > 0 && (
          <button type="button" className="icon-btn" title={t("全部删除")} onClick={() => void clearAll().catch((e) => notify(errText(e)))}>
            <Trash2 size={14} />
          </button>
        )}
      </div>
      {clipTools && <ClipExportRow />}
      <div className="storage-row">
        <div className="storage-row-text">
          <p className="storage-row-name">{t("语音识别模型")}</p>
          <p className="muted small">{t("本机识别用的模型，在「语音识别」里下载或删除")}</p>
        </div>
        <span className="storage-size">{size(info?.models)}</span>
        <button type="button" className="btn sm" onClick={() => void api.openDataFolder("models")}>
          <FolderOpen size={13} /> {t("打开文件夹")}
        </button>
        <button type="button" className="btn ghost sm" onClick={onAsr}>
          {t("管理")}
        </button>
      </div>
      <div className="storage-row">
        <div className="storage-row-text">
          <p className="storage-row-name">{t("节目库")}</p>
          <p className="muted small">{t("订阅、字幕、翻译、精读和收听进度")}</p>
        </div>
        <span className="storage-size">{size(info?.library)}</span>
        <button type="button" className="btn ghost sm" onClick={() => void api.openDataFolder("data")}>
          <FolderOpen size={13} /> {t("打开文件夹")}
        </button>
      </div>
      {!!info?.ttsModels && (
        <div className="storage-row">
          <div className="storage-row-text">
            <p className="storage-row-name">{t("本地语音模型")}</p>
            <p className="muted small">{t("Melo、Kokoro 离线朗读用的模型，在「朗读」里下载或删除")}</p>
          </div>
          <span className="storage-size">{size(info.ttsModels)}</span>
          <button type="button" className="btn sm" onClick={() => void api.openDataFolder("tts-models")}>
            <FolderOpen size={13} /> {t("打开文件夹")}
          </button>
          <button type="button" className="btn ghost sm" onClick={onTts}>
            {t("管理")}
          </button>
        </div>
      )}
      {!!info?.ttsCache && (
        <div className="storage-row">
          <div className="storage-row-text">
            <p className="storage-row-name">{t("朗读缓存")}</p>
            <p className="muted small">
              {t("朗读精读和字幕中文翻译生成的语音缓存；最多占 500 MB，久不用的先删")}
            </p>
          </div>
          <span className="storage-size">{size(info.ttsCache)}</span>
          <button type="button" className="btn ghost sm" onClick={() => void api.openDataFolder("tts-cache")}>
            <FolderOpen size={13} /> {t("打开文件夹")}
          </button>
          <button
            type="button"
            className="btn sm"
            onClick={() => void clearTts().catch((e) => notify(errText(e)))}
          >
            {t("清理")}
          </button>
        </div>
      )}
      {!!info?.dubCache && (
        <div className="storage-row">
          <div className="storage-row-text">
            <p className="storage-row-name">{t("AI 配音缓存")}</p>
            <p className="muted small">
              {t("AI 中文配音按句生成的语音缓存；最多占 500 MB，命中时不重复计费")}
            </p>
          </div>
          <span className="storage-size">{size(info.dubCache)}</span>
          <button type="button" className="btn ghost sm" onClick={() => void api.openDataFolder("dub-cache")}>
            <FolderOpen size={13} /> {t("打开文件夹")}
          </button>
          <button
            type="button"
            className="btn sm"
            onClick={() => void clearDub().catch((e) => notify(errText(e)))}
          >
            {t("清理")}
          </button>
        </div>
      )}
      {!!info?.audioCache && (
        <div className="storage-row">
          <div className="storage-row-text">
            <p className="storage-row-name">{t("对齐音频缓存")}</p>
            <p className="muted small">
              {t("用于声纹/语音对齐的播客音频缓存，最多占 2 GB，久不用的会自动清理")}
            </p>
          </div>
          <span className="storage-size">{size(info.audioCache)}</span>
          <button type="button" className="btn ghost sm" onClick={() => void api.openDataFolder("audio-cache")}>
            <FolderOpen size={13} /> {t("打开文件夹")}
          </button>
          <button
            type="button"
            className="btn sm"
            onClick={() => void clearAlignCache().catch((e) => notify(errText(e)))}
          >
            {t("清理")}
          </button>
        </div>
      )}
      <div className="storage-row">
        <div className="storage-row-text">
          <p className="storage-row-name">{t("视频缓存")}</p>
          <p className="muted small">
            {t("本地缓存的高清视频与切片素材，与配额联合自动淘汰久不用的文件")}
          </p>
          <div className="row-actions tight" style={{ marginTop: 6, flexWrap: "wrap" }}>
            <label className="small" style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <input
                type="checkbox"
                checked={autoVideoCache}
                onChange={(e) => void saveSettings({ autoVideoCache: e.target.checked })}
              />
              {t("观看满 10 分钟自动缓存")}
            </label>
            <select
              className="sm"
              aria-label={t("视频缓存清晰度")}
              value={videoCacheQuality}
              onChange={(e) =>
                void saveSettings({ videoCacheQuality: Number(e.target.value) === 720 ? 720 : 1080 })
              }
            >
              <option value={1080}>{t("1080p（适合剪辑）")}</option>
              <option value={720}>{t("720p（省空间）")}</option>
            </select>
            <select
              className="sm"
              aria-label={t("视频缓存上限")}
              value={videoCacheLimitGb}
              onChange={(e) => {
                const gb = Number(e.target.value);
                void saveSettings({ videoCacheLimitGb: gb });
                if (gb > 0) void api.trimVideoCache(gb).then(reload).catch(() => {});
              }}
            >
              <option value={2}>{t("上限 {n} GB", { n: 2 })}</option>
              <option value={5}>{t("上限 {n} GB", { n: 5 })}</option>
              <option value={10}>{t("上限 {n} GB", { n: 10 })}</option>
              <option value={20}>{t("上限 20 GB（默认）")}</option>
              <option value={50}>{t("上限 {n} GB", { n: 50 })}</option>
              <option value={0}>{t("不限空间")}</option>
            </select>
          </div>
        </div>
        <span className="storage-size">
          {size((info?.videoCache ?? 0) + (info?.clipsCache ?? 0))}
        </span>
        <button type="button" className="btn ghost sm" onClick={() => void api.openDataFolder("video-cache")}>
          <FolderOpen size={13} /> {t("打开文件夹")}
        </button>
        <button
          type="button"
          className="btn sm"
          disabled={!((info?.videoCache ?? 0) > 0)}
          onClick={() =>
            void api
              .clearVideoCache()
              .then(() => {
                useOffline.setState({ videoCached: {} });
                reload();
                notify(t("已清理视频缓存"));
              })
              .catch((e) => notify(errText(e)))
          }
        >
          {t("清理")}
        </button>
      </div>
      {!!info?.temp && (
        <div className="storage-row">
          <div className="storage-row-text">
            <p className="storage-row-name">{t("临时文件")}</p>
            <p className="muted small">{t("中断的识别留下的音频，可以放心清理")}</p>
          </div>
          <span className="storage-size">{size(info.temp)}</span>
          <button
            type="button"
            className="btn sm"
            onClick={() => void api.clearTemp().then(reload).catch((e) => notify(errText(e)))}
          >
            {t("清理")}
          </button>
        </div>
      )}
    </div>
  );
}

export function CliSettings() {
  const t = useT();
  const notify = useStore((s) => s.notify);
  const [status, setStatus] = useState<CliStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { void api.cliStatus().then(setStatus).catch(e => setError(errText(e))); }, []);

  const install = async () => {
    setBusy(true);
    try {
      const next = await api.cliInstall();
      setStatus(next);
      notify(t("已安装 subpodcast 命令"));
    } catch (e) {
      notify(errText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!status) return <p className="muted small">{error || t("正在检查…")}</p>;

  const badge = !status.bundled
    ? t("开发态需先构建 subpodcast-cli")
    : status.installed && !status.needsUpdate
      ? t("已就绪")
      : status.needsUpdate
        ? t("需要更新链接")
        : t("未安装");

  return (
    <div className="provider-form cli-settings">
      <p className="muted small">
        {t("在终端使用 subpodcast 命令管理播客。")}
      </p>
      <p className="small">
        <span>
          {t("命令行状态")}：{badge}
        </span>
        {status.linkPath ? ` · ${status.linkPath}` : ""}
      </p>
      {status.installed && !status.inPath && status.linkPath && (
        <p className="muted small">
          {t("请将 {dir} 加入 PATH 环境变量。", {
            dir: status.linkPath.replace(/[/\\][^/\\]+$/, ""),
          })}
        </p>
      )}
      <div className="row-actions">
        {status.bundled && (!status.installed || status.needsUpdate) && (
          <button type="button" className="btn sm" disabled={busy} onClick={() => void install()}>
            {busy ? <Loader2 size={13} className="spin" /> : <Terminal size={13} />}{" "}
            {status.needsUpdate ? t("更新链接") : t("安装 subpodcast 命令")}
          </button>
        )}
      </div>
    </div>
  );
}
