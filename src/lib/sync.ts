/**
 * [INPUT]: api.sync*、store、library.loadFavorites、notes.loadNotes、queue.useQueue、words.useWords、settings.loadSettings
 * [OUTPUT]: useSync store（同步状态、iCloud 检测、WebDAV 测试、E2EE 云空间创建/加入/退出/清空、立即同步与后台自动同步）、setSyncOptions、wipeCloudSyncSpace、configureSync（三种方式各自开关与地址/目录）
 * [POS]: 跨设备同步前端协调层；同步拉回远端更新后自动刷新内存态与订阅列表
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { create } from "zustand";
import {
  api,
  errText,
  type CloudSyncInfo,
  type IcloudCheck,
  type SyncConfigPatch,
  type SyncOptions,
  type SyncReport,
  type SyncStatus,
} from "./api";
import { tNow } from "./i18n";
import { loadFavorites } from "./library";
import { loadNotes } from "./notes";
import { useQueue } from "./queue";
import { loadSettings } from "./settings";
import { useWords } from "./words";
import { useStore } from "../store";

interface SyncState {
  status: SyncStatus | null;
  icloud: IcloudCheck | null;
  cloudInfo: CloudSyncInfo | null;
  loading: boolean;
  syncing: boolean;
  testing: boolean;
  lastReport: SyncReport | null;
  testMessage: string | null;
  error: string | null;
}

export const useSync = create<SyncState>(() => ({
  status: null,
  icloud: null,
  cloudInfo: null,
  loading: false,
  syncing: false,
  testing: false,
  lastReport: null,
  testMessage: null,
  error: null,
}));

async function hydrateAfterSync() {
  const [settings, shows] = await Promise.all([
    loadSettings().catch(() => null),
    api.listShows().catch(() => null),
  ]);
  const patch: Partial<ReturnType<typeof useStore.getState>> = {};
  if (settings) {
    patch.settings = settings;
    patch.rate = settings.playbackRate ?? useStore.getState().rate;
  }
  if (shows) patch.shows = shows;
  if (Object.keys(patch).length) useStore.setState(patch);
  loadFavorites();
  void loadNotes(true).catch(() => {});
  void useQueue.getState().load(true).catch(() => {});
  if (useWords.getState().loaded) void useWords.getState().load(true).catch(() => {});
}

export async function refreshSync(): Promise<SyncStatus | null> {
  useSync.setState({ loading: true });
  try {
    const [status, icloud] = await Promise.all([
      api.syncStatus(),
      api.syncIcloudCheck().catch(() => null),
    ]);
    useSync.setState((s) => ({
      status,
      icloud,
      cloudInfo: status.cloudPaired ? s.cloudInfo : null,
      loading: false,
    }));
    return status;
  } catch (e) {
    useSync.setState({ loading: false, error: errText(e) });
    return null;
  }
}

export async function runSyncNow(
  patch?: SyncConfigPatch,
  opts?: { silent?: boolean },
): Promise<SyncReport | null> {
  if (useSync.getState().syncing) return null;
  useSync.setState({ syncing: true, error: null, testMessage: null });
  try {
    const report = await api.syncNow(patch ?? null);
    const [status, icloud] = await Promise.all([
      api.syncStatus().catch(() => useSync.getState().status),
      api.syncIcloudCheck().catch(() => useSync.getState().icloud),
    ]);
    useSync.setState({ status, icloud, syncing: false, lastReport: report, error: null });
    const changed =
      report.pulledShows > 0 ||
      report.mergedProgress > 0 ||
      report.mergedNotes > 0 ||
      report.mergedWords > 0;
    if (changed) await hydrateAfterSync();
    if (!opts?.silent) {
      if (report.note) {
        useStore.getState().notify(report.note);
      } else if (changed) {
        useStore.getState().notify(
          tNow("同步完成：新增 {shows} 个节目，合并 {progress} 条进度", {
            shows: report.pulledShows,
            progress: report.mergedProgress,
          }),
        );
      } else {
        useStore.getState().notify(tNow("已同步最新状态"));
      }
    }
    return report;
  } catch (e) {
    const msg = errText(e);
    const status = await api.syncStatus().catch(() => useSync.getState().status);
    useSync.setState({ status, syncing: false, error: msg });
    if (!opts?.silent) useStore.getState().notify(msg);
    return null;
  }
}

export async function testWebdavConnection(
  url: string,
  user: string,
  password?: string,
): Promise<boolean> {
  useSync.setState({ testing: true, testMessage: null, error: null });
  try {
    const msg = await api.syncWebdavTest(url, user, password?.trim() ? password : null);
    useSync.setState({ testing: false, testMessage: msg });
    return true;
  } catch (e) {
    useSync.setState({ testing: false, error: errText(e) });
    return false;
  }
}

export async function createCloudSyncSpace(relayUrl?: string): Promise<CloudSyncInfo | null> {
  useSync.setState({ syncing: true, error: null });
  try {
    const info = await api.syncCloudCreate(relayUrl?.trim() || null);
    const status = await api.syncStatus().catch(() => null);
    useSync.setState({ status, cloudInfo: info, syncing: false, error: null });
    useStore.getState().notify(tNow("已创建加密同步空间，请妥善保存恢复码"));
    return info;
  } catch (e) {
    const msg = errText(e);
    useSync.setState({ syncing: false, error: msg });
    useStore.getState().notify(msg);
    return null;
  }
}

export async function joinCloudSyncSpace(
  input: string,
  relayUrl?: string,
): Promise<CloudSyncInfo | null> {
  useSync.setState({ syncing: true, error: null });
  try {
    const info = await api.syncCloudJoin(input, relayUrl?.trim() || null);
    const status = await api.syncStatus().catch(() => null);
    useSync.setState({ status, cloudInfo: info, syncing: false, error: null });
    await runSyncNow(undefined, { silent: false });
    return info;
  } catch (e) {
    const msg = errText(e);
    useSync.setState({ syncing: false, error: msg });
    useStore.getState().notify(msg);
    return null;
  }
}

export async function loadCloudSyncInfo(): Promise<CloudSyncInfo | null> {
  try {
    const info = await api.syncCloudInfo();
    useSync.setState({ cloudInfo: info });
    return info;
  } catch (e) {
    useSync.setState({ error: errText(e) });
    return null;
  }
}

export function hideCloudSyncInfo() {
  useSync.setState({ cloudInfo: null });
}

export async function leaveCloudSyncSpace(): Promise<void> {
  useSync.setState({ syncing: true, error: null });
  try {
    await api.syncCloudLeave();
    const status = await api.syncStatus().catch(() => null);
    useSync.setState({ status, cloudInfo: null, syncing: false, lastReport: null, error: null });
    useStore.getState().notify(tNow("已退出同步空间（本地数据已保留）"));
  } catch (e) {
    const msg = errText(e);
    useSync.setState({ syncing: false, error: msg });
    useStore.getState().notify(msg);
  }
}

/** 启动后轻量化静默自动同步（仅在用户已启用后端时运行，每 10 分钟一轮）。 */
let autoSyncDebounce: number | undefined;

/** 订阅、已看状态或笔记变更后防抖触发一次静默同步。 */
export function scheduleAutoSync(delayMs = 4000): void {
  if (typeof window === "undefined") return;
  window.clearTimeout(autoSyncDebounce);
  autoSyncDebounce = window.setTimeout(() => {
    if (useSync.getState().syncing) return;
    void api
      .syncStatus()
      .then((status) => {
        if (!status || status.backend === "off" || status.autoSync === false) return;
        if (status.backend === "cloud" && !status.cloudPaired) return;
        return runSyncNow(undefined, { silent: true });
      })
      .catch(() => {});
  }, delayMs);
}

export function startAutoSync(): () => void {
  let disposed = false;
  const runSilent = async () => {
    if (disposed || useSync.getState().syncing) return;
    const status = await api.syncStatus().catch(() => null);
    if (disposed || !status || status.backend === "off" || status.autoSync === false) return;
    if (status.backend === "cloud" && !status.cloudPaired) return;
    await runSyncNow(undefined, { silent: true });
  };
  const bootTimer = window.setTimeout(() => void runSilent(), 6500);
  const pollTimer = window.setInterval(() => void runSilent(), 10 * 60 * 1000);
  // 切回窗口时也同步一次（至少间隔 1 分钟，免得来回切窗口刷请求）
  let lastFocus = 0;
  const onFocus = () => {
    if (Date.now() - lastFocus < 60_000) return;
    lastFocus = Date.now();
    void runSilent();
  };
  window.addEventListener("focus", onFocus);
  return () => {
    disposed = true;
    window.removeEventListener("focus", onFocus);
    window.clearTimeout(bootTimer);
    window.clearInterval(pollTimer);
  };
}

/** 改同步内容开关，立即回显状态。 */
export async function setSyncOptions(patch: Partial<SyncOptions>): Promise<void> {
  try {
    const status = await api.syncSetOptions(patch);
    useSync.setState({ status });
  } catch (e) {
    useStore.getState().notify(errText(e));
  }
}

/** 清空云端加密数据并退出本机配对；本机节目与笔记不受影响。 */
export async function wipeCloudSyncSpace(): Promise<boolean> {
  useSync.setState({ syncing: true, error: null });
  try {
    await api.syncCloudWipe();
    const status = await api.syncStatus().catch(() => null);
    useSync.setState({ status, cloudInfo: null, syncing: false, lastReport: null });
    useStore.getState().notify(tNow("已清空云端数据并退出"));
    return true;
  } catch (e) {
    const msg = errText(e);
    useSync.setState({ syncing: false, error: msg });
    useStore.getState().notify(msg);
    return false;
  }
}

/** 保存同步配置（开关 / 地址 / 目录）；需要时再调 runSyncNow。 */
export async function configureSync(patch: SyncConfigPatch): Promise<void> {
  try {
    const status = await api.syncConfigure(patch);
    const icloud = await api.syncIcloudCheck().catch(() => useSync.getState().icloud);
    useSync.setState({ status, icloud });
  } catch (e) {
    useStore.getState().notify(errText(e));
  }
}
