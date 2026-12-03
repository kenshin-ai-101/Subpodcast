/**
 * [INPUT]: api.youtubeSignIn / youtubeSignedIn / youtubeSignOut；Tauri 事件 youtube-sign-in-done / youtube-sign-in-closed
 * [OUTPUT]: useYouTubeSignIn、YouTubeAccount — 内置 YouTube WebView 登录态管理与快捷操作条
 * [POS]: 供设置 › 通用、ImportPanel、YouTube 风控恢复卡与播放器复用的登录状态控件
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Check, Loader2, LogIn, LogOut, RefreshCw, Youtube } from "lucide-react";
import { api, errText } from "../lib/api";
import { useT } from "../lib/i18n";
import { useStore } from "../store";

/** 监听内置 YouTube 登录状态变化；可选传入登录成功回调（如自动重试字幕或视频播放）。 */
export function useYouTubeSignIn(onSignedIn?: () => void) {
  const [signedIn, setSignedIn] = useState(false);
  const [opening, setOpening] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const ok = await api.youtubeSignedIn();
      setSignedIn(ok);
      return ok;
    } catch {
      return false;
    }
  }, []);

  useEffect(() => {
    void refresh();
    let active = true;
    const unsubs: (() => void)[] = [];
    void listen<{ signedIn?: boolean }>("youtube-sign-in-done", (ev) => {
      if (!active) return;
      setOpening(false);
      const ok = ev.payload?.signedIn ?? true;
      setSignedIn(ok);
      if (ok) onSignedIn?.();
    }).then((u) => {
      if (active) unsubs.push(u);
      else u();
    });
    void listen<{ signedIn?: boolean }>("youtube-sign-in-closed", (ev) => {
      if (!active) return;
      setOpening(false);
      const ok = !!ev.payload?.signedIn;
      setSignedIn(ok);
      if (ok) onSignedIn?.();
    }).then((u) => {
      if (active) unsubs.push(u);
      else u();
    });
    return () => {
      active = false;
      for (const u of unsubs) u();
    };
  }, [refresh, onSignedIn]);

  const signIn = useCallback(async () => {
    setOpening(true);
    try {
      await api.youtubeSignIn();
    } catch (e) {
      setOpening(false);
      useStore.getState().notify(errText(e));
    }
  }, []);

  const signOut = useCallback(async () => {
    try {
      await api.youtubeSignOut();
      setSignedIn(false);
      useStore.getState().notify("已退出应用内 YouTube 登录");
    } catch (e) {
      useStore.getState().notify(errText(e));
    }
  }, []);

  return { signedIn, opening, signIn, signOut, refresh };
}

export function YouTubeAccount({
  compact = false,
  onSignedIn,
}: {
  compact?: boolean;
  onSignedIn?: () => void;
}) {
  const t = useT();
  const { signedIn, opening, signIn, signOut } = useYouTubeSignIn(onSignedIn);

  if (compact) {
    return (
      <div className="yt-acct-inline">
        {signedIn ? (
          <>
            <span className="yt-acct-ok small">
              <Check size={13} /> {t("已登录 YouTube")}
            </span>
            <button type="button" className="btn sm ghost" onClick={() => void signIn()} disabled={opening}>
              <RefreshCw size={12} /> {t("重新登录")}
            </button>
          </>
        ) : (
          <button type="button" className="btn sm primary" onClick={() => void signIn()} disabled={opening}>
            {opening ? <Loader2 size={13} className="spin" /> : <LogIn size={13} />}{" "}
            {t("在应用内登录 YouTube")}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="yt-acct-row">
      <div className="yt-acct-info">
        <span className="yt-acct-title">
          <Youtube size={15} /> {t("YouTube 账号")}
        </span>
        <span className="muted small">
          {signedIn
            ? t("已在应用内登录，可用于导入订阅与自动绕过机器人验证。")
            : t("登录态仅保存在本机 WebView 中，用于一键导入订阅和解除风控限制。")}
        </span>
      </div>
      <div className="yt-acct-actions">
        {signedIn ? (
          <>
            <span className="pill ok">
              <Check size={12} /> {t("已登录")}
            </span>
            <button type="button" className="btn sm" onClick={() => void signIn()} disabled={opening}>
              {t("切换账号")}
            </button>
            <button type="button" className="btn sm ghost" onClick={() => void signOut()}>
              <LogOut size={13} /> {t("退出")}
            </button>
          </>
        ) : (
          <button type="button" className="btn sm primary" onClick={() => void signIn()} disabled={opening}>
            {opening ? <Loader2 size={13} className="spin" /> : <LogIn size={13} />} {t("登录 YouTube")}
          </button>
        )}
      </div>
    </div>
  );
}
