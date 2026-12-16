/**
 * [INPUT]: store（settingsOpen / settingsSection / settingsNonce）；api；各分区面板 Reading / LocalAsrPicker / ProviderEditor / ModelSettings / Tts / Learn / Sync / Shortcut / Storage / NetworkCheck / YouTubeAccount / AgentSettings
 * [OUTPUT]: SettingsDialog — 设置弹窗外壳（字幕 / 语音识别 / AI / 朗读 / 学英语 / 通用 / 订阅同步 / 高级功能），内含 Switch / SettingRow 行级基元
 * [POS]: 弹窗形态保留，内部分区、开关控件与分组卡片全面对齐参考桌面端；不做「关于」。
 *        打开只走 store.openSettings(section)：nonce 驱动重定位，shortcuts/storage/network/sync/agents 为直达锚点（自动展开 + 滚动）
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  Captions,
  ChevronDown,
  Cloud,
  Cpu,
  GraduationCap,
  Keyboard,
  Languages,
  Mic,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Volume2,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { api, errText } from "../lib/api";
import { resolveLocale, useT } from "../lib/i18n";
import { setLab, useLab } from "../lib/labs";
import {
  ASR_SERVICES,
  CLOUD_ASR_MAIN,
  activeCloudAsr,
  type LangSetting,
  type SettingsSection,
  type ThemeSetting,
} from "../lib/settings";
import { IS_MAC, kbd } from "../lib/shortcuts";
import { stopSpeaking } from "../lib/tts";
import { useStore } from "../store";
import { AgentSettings } from "./AgentConnectDialog";
import { DubSettings } from "./DubSettings";
import { NO_AUTO } from "./KeyField";
import { LearnSettings } from "./LearnSettings";
import { AlignerRow } from "./AlignerRow";
import { LocalAsrPicker } from "./LocalAsrSettings";
import { ModelSettings } from "./ModelSettings";
import { NetworkCheck } from "./NetworkCheck";
import { CloudAsrEditor, ProviderEditor } from "./ProviderEditor";
import { ReadingSettings, Seg } from "./ReadingSettings";
import { ShortcutSettings } from "./ShortcutSettings";
import { CliSettings, StorageSettings } from "./StorageSettings";
import { SyncSettings } from "./SyncSettings";
import { TtsSettings } from "./TtsSettings";
import { YouTubeAccount } from "./YouTubeAccount";

type Section = "subtitles" | "asr" | "ai" | "tts" | "dub" | "learn" | "general" | "sync" | "advanced";

/* ──────────────────────────────────────────────────────────────
 * 直达锚点 → 所属分区 + 落点元素 id（对齐参考端的 LEGACY 映射）
 * ────────────────────────────────────────────────────────────── */
const ANCHORS: Partial<Record<SettingsSection, { section: Section; id: string }>> = {
  agents: { section: "advanced", id: "agent-connect" },
  network: { section: "advanced", id: "network" },
  shortcuts: { section: "general", id: "shortcuts-section" },
  storage: { section: "general", id: "storage-section" },
  sync: { section: "sync", id: "sync-section" },
};

function sectionOf(s: SettingsSection | null): Section {
  if (!s) return "subtitles";
  return ANCHORS[s]?.section ?? (s as Section);
}

const NAV: [Section, string, LucideIcon, boolean?][] = [
  ["subtitles", "字幕", Captions],
  ["asr", "语音识别", Mic],
  ["ai", "AI Provider", Sparkles],
  ["tts", "朗读", Volume2],
  ["learn", "学英语", GraduationCap],
  ["general", "通用", SlidersHorizontal, true],
  ["sync", "订阅同步", Cloud],
  ["advanced", "高级功能", Wrench],
];

function Switch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`switch ${checked ? "on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  );
}

function SettingRow({
  title,
  note,
  control,
  disabled,
}: {
  title: string;
  note?: string;
  control: ReactNode;
  disabled?: boolean;
}) {
  return (
    <div className={`ls-row sg-row ${disabled ? "disabled" : ""}`}>
      <div className="sg-text">
        <p className="sg-title">{title}</p>
        {note && <p className="muted small sg-sub">{note}</p>}
      </div>
      {control}
    </div>
  );
}

const LANGS: { id: LangSetting; name: string }[] = [
  { id: "zh-CN", name: "简体中文" },
  { id: "zh-TW", name: "繁體中文" },
  { id: "en", name: "English" },
];

function systemLangName() {
  const tag = (navigator.language || "zh-CN").toLowerCase();
  if (tag.startsWith("zh-tw") || tag.startsWith("zh-hk")) return "繁體中文";
  if (tag.startsWith("zh")) return "简体中文";
  if (tag.startsWith("en")) return "English";
  return navigator.language;
}

export function SettingsDialog() {
  const t = useT();
  const { settingsOpen, settingsSection, settingsNonce, settings, saveSettings, set, notify } = useStore(
    useShallow((s) => ({
      settingsOpen: s.settingsOpen,
      settingsSection: s.settingsSection,
      settingsNonce: s.settingsNonce,
      settings: s.settings,
      saveSettings: s.saveSettings,
      set: s.set,
      notify: s.notify,
    })),
  );
  const dubLab = useLab("dub");
  const [section, setSection] = useState<Section>(sectionOf(settingsSection));
  const [moreCloud, setMoreCloud] = useState(false);
  const [proxy, setProxy] = useState(settings.proxy);
  const [showPromo, setShowPromo] = useState(false);
  const [showKeys, setShowKeys] = useState(false);
  const [showStorage, setShowStorage] = useState(false);
  const [showCli, setShowCli] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  // 每次 openSettings（nonce 自增）：指定分区就跳过去；未指定时，新打开回到「字幕」，已开着则原地不动
  const wasOpen = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只由开关与 nonce 驱动，section/proxy 读最新值即可
  useEffect(() => {
    if (!settingsOpen) {
      wasOpen.current = false;
      return;
    }
    const fresh = !wasOpen.current;
    wasOpen.current = true;
    if (fresh) setProxy(settings.proxy);
    if (!settingsSection) {
      if (fresh) setSection("subtitles");
      return;
    }
    setSection(sectionOf(settingsSection));
    const anchor = ANCHORS[settingsSection];
    if (!anchor) {
      bodyRef.current?.scrollTo({ top: 0 });
      return;
    }
    if (settingsSection === "shortcuts") setShowKeys(true);
    if (settingsSection === "storage") setShowStorage(true);
    const timer = window.setTimeout(
      () => document.getElementById(anchor.id)?.scrollIntoView({ behavior: "smooth", block: "start" }),
      80,
    );
    return () => window.clearTimeout(timer);
  }, [settingsOpen, settingsNonce]);

  useEffect(() => {
    if (settingsOpen) return stopSpeaking;
  }, [settingsOpen]);

  useEffect(() => {
    if (!settingsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        set({ settingsOpen: false, settingsSection: null });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen, set]);

  useEffect(() => {
    if (!dubLab && section === "dub") setSection("advanced");
  }, [dubLab, section]);

  if (!settingsOpen) return null;
  const close = () => set({ settingsOpen: false, settingsSection: null });
  const navItems: [Section, string, LucideIcon, boolean?][] = dubLab
    ? [
        ...NAV.slice(0, 4),
        ["dub", "AI 配音", Languages],
        ...NAV.slice(4),
      ]
    : NAV;
  const cloud = activeCloudAsr(settings);
  const isLocal = settings.asrEngine === "local";
  const isZhUi = resolveLocale(settings.uiLang) !== "en";
  const clipToolsOn = settings.clipTools !== false;
  const promoOn =
    (settings.youtubePromo ? 1 : 0) +
    (settings.youtubePromo && !settings.homeBannerHidden ? 1 : 0) +
    (settings.sideCurated ? 1 : 0);

  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="modal wide settings-modal" role="dialog" aria-modal="true" aria-label={t("设置")}>
        <div className="modal-head">
          <h3>{t("设置")}</h3>
          <button type="button" className="icon-btn" onClick={close} aria-label={t("关闭")}>
            <X size={16} />
          </button>
        </div>
        <div className="modal-body settings-modal-body">
          <div className="settings">
            <nav className="settings-nav">
              {navItems.map(([k, label, Icon, gap]) => (
                <button
                  key={k}
                  type="button"
                  className={`${section === k ? "on" : ""}${gap ? " nav-gap" : ""}`}
                  onClick={() => {
                    setSection(k);
                    bodyRef.current?.scrollTo({ top: 0 });
                  }}
                >
                  <Icon size={15} aria-hidden />
                  {t(label)}
                </button>
              ))}
            </nav>
            <div className="settings-body" ref={bodyRef}>
              {section === "subtitles" && <ReadingSettings />}

              {section === "asr" && (
                <section className="setup-block">
                  <p className="setup-title">{t("语音识别")}</p>
                  <p className="muted small">
                    {t("本机模型用于没有字幕时听写、音频时间轴对齐和跟读打分；云端服务更快，支持听写字幕和跟读打分。")}
                  </p>
                  <div className="engine-switch">
                    <button
                      type="button"
                      className={`engine ${isLocal ? "on" : ""}`}
                      onClick={() =>
                        void saveSettings({
                          asrEngine: "local",
                          asrModel:
                            settings.asrModel?.startsWith("gpt") || settings.asrModel?.includes("/")
                              ? "qwen3-asr"
                              : settings.asrModel || "qwen3-asr",
                        })
                      }
                    >
                      <Cpu size={18} />
                      <div>
                        <p>{t("本机模型")}</p>
                        <p className="muted small">{t("免费，音频不出本机")}</p>
                      </div>
                    </button>
                    <button
                      type="button"
                      className={`engine ${!isLocal ? "on" : ""}`}
                      onClick={() => void saveSettings({ asrEngine: !isLocal ? settings.asrEngine : "deepseek", asrModel: !isLocal ? settings.asrModel : "asr" })}
                    >
                      <Cloud size={18} />
                      <div>
                        <p>{t("云端服务")}</p>
                        <p className="muted small">{t("更快，需要 Key，按量付费")}</p>
                      </div>
                    </button>
                  </div>
                  {isLocal ? (
                    <LocalAsrPicker />
                  ) : (
                    <>
                      <div className="provider-tabs">
                        {ASR_SERVICES.filter((a) => moreCloud || CLOUD_ASR_MAIN.includes(a.id) || settings.asrEngine === a.id).map((a) => (
                          <button
                            key={a.id}
                            type="button"
                            className={`chip ${settings.asrEngine === a.id ? "on" : ""}`}
                            onClick={() => void saveSettings({ asrEngine: a.id, asrModel: settings.cloudAsr[a.id]?.model ?? a.model })}
                          >
                            {t(a.name)}
                          </button>
                        ))}
                        {!moreCloud && (
                          <button type="button" className="chip" onClick={() => setMoreCloud(true)}>
                            {t("更多")}
                          </button>
                        )}
                      </div>
                      {cloud && (
                        <CloudAsrEditor
                          key={cloud.id}
                          a={cloud}
                          onChange={(na) =>
                            void saveSettings({
                              cloudAsr: { ...settings.cloudAsr, [na.id]: na },
                              asrModel: na.model,
                            })
                          }
                        />
                      )}
                    </>
                  )}
                  {(isLocal || settings.asrEngine === "deepseek") && <AlignerRow />}
                </section>
              )}

              {section === "ai" && <ModelSettings ProviderEditor={ProviderEditor} />}

              {section === "tts" && <TtsSettings />}

              {section === "dub" && dubLab && <DubSettings />}

              {section === "learn" && <LearnSettings />}

              {section === "general" && (
                <>
                  <section className="setup-block">
                    <p className="setup-title">{t("外观与语言")}</p>
                    <div className="ls-group">
                      <SettingRow
                        title={t("外观")}
                        control={
                          <Seg<ThemeSetting>
                            value={settings.theme ?? "system"}
                            options={[
                              ["system", t("跟随系统")],
                              ["light", t("浅色")],
                              ["dark", t("深色")],
                            ]}
                            onChange={(v) => void saveSettings({ theme: v })}
                          />
                        }
                      />
                      <SettingRow
                        title={t("界面语言")}
                        control={
                          <select
                            className="sg-select"
                            aria-label={t("界面语言")}
                            value={settings.uiLang}
                            onChange={(e) => void saveSettings({ uiLang: e.target.value as LangSetting })}
                          >
                            <option value="auto">
                              {t("跟随系统")}（{systemLangName()}）
                            </option>
                            {LANGS.map((l) => (
                              <option key={l.id} value={l.id}>
                                {l.name}
                              </option>
                            ))}
                          </select>
                        }
                      />
                      {isZhUi && (
                        <SettingRow
                          title={t("外文节目名")}
                          note={t("侧栏和订阅列表保留原名，如 Lenny's Podcast。")}
                          control={
                            <Seg<"orig" | "zh">
                              value={settings.translateShowNames ? "zh" : "orig"}
                              options={[
                                ["orig", t("保留原名")],
                                ["zh", t("译为中文")],
                              ]}
                              onChange={(v) => void saveSettings({ translateShowNames: v === "zh" })}
                            />
                          }
                        />
                      )}
                    </div>
                  </section>
                  <section className="setup-block">
                    <p className="setup-title">{t("功能与显示")}</p>
                    <div className="ls-group">
                      <SettingRow
                        title={t("显示高光与剪视频功能")}
                        note={t("字幕旁的「高光」、进度条上的高光标记、选中文字里的「剪成视频」与时间线剪辑。")}
                        control={
                          <Switch
                            checked={clipToolsOn}
                            label={t("显示高光与剪视频功能")}
                            onChange={(v) => void saveSettings({ clipTools: v })}
                          />
                        }
                      />
                      <button
                        type="button"
                        className="sg-fold-btn"
                        aria-expanded={showPromo}
                        onClick={() => setShowPromo(!showPromo)}
                      >
                        <span>{t("推荐内容与订阅入口")}</span>
                        <span className="muted small">
                          {t("已开启 {on}/{total}", { on: promoOn, total: 3 })}
                        </span>
                        <ChevronDown size={14} className={showPromo ? "flip" : ""} />
                      </button>
                      {showPromo && (
                        <div className="sg-subrows">
                          <SettingRow
                            title={t("显示节目的 YouTube 订阅按钮")}
                            control={
                              <Switch
                                checked={settings.youtubePromo}
                                label={t("显示节目的 YouTube 订阅按钮")}
                                onChange={(v) => void saveSettings({ youtubePromo: v })}
                              />
                            }
                          />
                          <SettingRow
                            title={t("在发现页顶部显示推荐横幅")}
                            disabled={!settings.youtubePromo}
                            control={
                              <Switch
                                checked={settings.youtubePromo && !settings.homeBannerHidden}
                                disabled={!settings.youtubePromo}
                                label={t("在发现页顶部显示推荐横幅")}
                                onChange={(v) => void saveSettings({ homeBannerHidden: !v })}
                              />
                            }
                          />
                          <SettingRow
                            title={t("在侧栏显示「乔木精读」推荐")}
                            control={
                              <Switch
                                checked={!!settings.sideCurated}
                                label={t("在侧栏显示「乔木精读」推荐")}
                                onChange={(v) => void saveSettings({ sideCurated: v })}
                              />
                            }
                          />
                        </div>
                      )}
                    </div>
                  </section>
                  <section className="setup-block">
                    <p className="setup-title">{t("使用习惯与存储")}</p>
                    <div className="ls-group">
                      <SettingRow
                        title={t("匿名分享我生成的字幕、译文和导读")}
                        note={t("只分享文字与匿名安装标识，默认关闭；含鉴权或内网的私有源永不上传。")}
                        control={
                          <Switch
                            checked={settings.shareTranscripts}
                            label={t("匿名分享我生成的字幕、译文和导读")}
                            onChange={(v) => void saveSettings({ shareTranscripts: v })}
                          />
                        }
                      />
                      <button
                        id="shortcuts-section"
                        type="button"
                        className="sg-fold-btn"
                        aria-expanded={showKeys}
                        onClick={() => setShowKeys(!showKeys)}
                      >
                        <Keyboard size={15} />
                        <span>{t("快捷键")}</span>
                        <span className="muted small">
                          {kbd("⌘/")} {t("随时查看")}
                        </span>
                        <ChevronDown size={14} className={showKeys ? "flip" : ""} />
                      </button>
                      {showKeys && (
                        <div className="sg-fold-body">
                          <ShortcutSettings />
                        </div>
                      )}
                      <StorageSettings
                        expanded={showStorage}
                        toggle={() => setShowStorage(!showStorage)}
                        onAsr={() => setSection("asr")}
                        onTts={() => setSection("tts")}
                      />
                    </div>
                  </section>
                </>
              )}

              {section === "sync" && (
                <>
                  <section className="setup-block">
                    <p className="setup-title">{t("订阅迁移")}</p>
                    <div className="ls-group">
                      <SettingRow
                        title={t("导入与导出订阅")}
                        note={t("从其他播客客户端导入，或导出为 OPML 备份。")}
                        control={
                          <div className="row-actions">
                            <button
                              type="button"
                              className="btn sm"
                              onClick={() => set({ settingsOpen: false, addOpen: true, addTab: "import" })}
                            >
                              {t("导入订阅…")}
                            </button>
                            <button
                              type="button"
                              className="btn sm"
                              onClick={async () => {
                                try {
                                  const path = await api.exportOpml();
                                  notify(t("已导出到「下载」：{file}", { file: path.split(/[\\/]/).pop() ?? "" }));
                                  void revealItemInDir(path).catch(() => {});
                                } catch (e) {
                                  notify(errText(e));
                                }
                              }}
                            >
                              {t("导出 OPML")}
                            </button>
                          </div>
                        }
                      />
                    </div>
                  </section>
                  <div id="sync-section">
                    <SyncSettings />
                  </div>
                </>
              )}

              {section === "advanced" && (
                <>
                  <section className="setup-block">
                    <p className="setup-title">{t("网络与代理")}</p>
                    <div className="ls-group">
                      <SettingRow
                        title={t("代理")}
                        control={
                          <div className="key-row sg-proxy">
                            <input
                              {...NO_AUTO}
                              aria-label={t("代理")}
                              value={proxy}
                              onChange={(e) => setProxy(e.target.value)}
                              placeholder={t("留空则直连；连不上再试系统代理")}
                            />
                            <button
                              type="button"
                              className="btn sm"
                              onClick={async () => {
                                try {
                                  await saveSettings({ proxy });
                                  notify(t("代理已保存"));
                                } catch (e) {
                                  notify(errText(e));
                                }
                              }}
                            >
                              {t("保存")}
                            </button>
                          </div>
                        }
                      />
                      <div id="network" className="ls-row sg-block-row">
                        <NetworkCheck />
                      </div>
                    </div>
                  </section>
                  <section className="setup-block">
                    <p className="setup-title">{t("YouTube 账号与验证")}</p>
                    <div className="ls-group">
                      <div className="ls-row sg-block-row">
                        <YouTubeAccount />
                      </div>
                      <SettingRow
                        title={t("YouTube 要求验证时")}
                        control={
                          <select
                            className="sg-select sg-select-wide"
                            aria-label={t("YouTube 要求验证时")}
                            value={settings.ytCookiesBrowser ?? ""}
                            onChange={(e) => void saveSettings({ ytCookiesBrowser: e.target.value })}
                          >
                            <option value="">{t("用声译里登录的账号，没登录就问我")}</option>
                            {(IS_MAC ? ["chrome", "safari", "edge", "firefox", "brave"] : ["chrome", "edge", "firefox", "brave"]).map((b) => (
                              <option key={b} value={b}>
                                {t("借用 {browser} 的 YouTube 登录", { browser: b[0]!.toUpperCase() + b.slice(1) })}
                              </option>
                            ))}
                          </select>
                        }
                      />
                    </div>
                  </section>
                  <section className="setup-block">
                    <p className="setup-title">{t("实验功能")}</p>
                    <div className="ls-group">
                      <SettingRow
                        title={t("AI 中文配音（火山方舟 Seed-Audio 1.5）")}
                        note={t("开启后在设置侧栏和播放控制条显示 AI 配音入口；关闭会立即停止当前配音。")}
                        control={
                          <Switch
                            checked={dubLab}
                            label={t("AI 中文配音（火山方舟 Seed-Audio 1.5）")}
                            onChange={(v) => {
                              setLab("dub", v);
                              notify(v ? t("已开启 AI 中文配音实验功能") : t("已关闭 AI 中文配音"));
                            }}
                          />
                        }
                      />
                      <SettingRow
                        title={t("本机 CLI AI 最大并发数")}
                        note={t("同时运行多个本机命令行 AI 温进程执行翻译与分析；超出时按 FIFO 队列自动等待。")}
                        control={
                          <Seg<number>
                            value={Math.min(6, Math.max(1, settings.cliMaxConcurrency ?? 3))}
                            options={[
                              [1, "1"],
                              [2, "2"],
                              [3, "3"],
                              [4, "4"],
                              [5, "5"],
                              [6, "6"],
                            ]}
                            onChange={(cliMaxConcurrency) => void saveSettings({ cliMaxConcurrency })}
                          />
                        }
                      />
                    </div>
                  </section>
                  <section className="setup-block" id="agent-connect">
                    <p className="setup-title">{t("让 AI 助手调用声译")}</p>
                    <div className="ls-group sg-pad">
                      <AgentSettings />
                    </div>
                    <div className="ls-group">
                      <button
                        type="button"
                        className="sg-fold-btn"
                        aria-expanded={showCli}
                        onClick={() => setShowCli(!showCli)}
                      >
                        <Terminal size={15} />
                        <span>{t("命令行工具（CLI）")}</span>
                        <span className="muted small">subpodcast</span>
                        <ChevronDown size={14} className={showCli ? "flip" : ""} />
                      </button>
                      {showCli && (
                        <div className="sg-fold-body">
                          <CliSettings />
                        </div>
                      )}
                    </div>
                  </section>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
