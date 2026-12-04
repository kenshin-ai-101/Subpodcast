/**
 * [INPUT]: Tauri AppHandle、本机平台 WebView（macOS WKWebView + NSPrintOperation / Windows WebView2 PrintToPdf）与 ui.rs 一次性暂存页
 * [OUTPUT]: render_html_to_pdf(app, dest_path, title, html) — 离屏无脚本 HTML 渲染为 A4（44pt 页边距）PDF 并原子落盘
 * [POS]: 供 Tauri 命令 `export_pdf` 调用；串行互斥防打印管线冲突；macOS 回调显式切回主线程避开 AppKit EXC_BREAKPOINT
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use anyhow::{anyhow, Result};
use once_cell::sync::Lazy;
use std::path::{Path, PathBuf};
use tauri::AppHandle;
use tokio::sync::Mutex;

static RENDER_MUTEX: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

/// 将独立 HTML 文档渲染为 A4 分页 PDF 并原子写入 `dest_path`。
pub async fn render_html_to_pdf(
    app: &AppHandle,
    dest_path: PathBuf,
    title: String,
    html: String,
) -> Result<()> {
    let parent = dest_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| anyhow!("无效的 PDF 导出路径"))?;
    if !parent.exists() {
        std::fs::create_dir_all(parent)?;
    }
    let _serial = RENDER_MUTEX.lock().await;
    render_via_platform(app, &dest_path, &title, &html).await
}

fn make_temp_pdf_path() -> PathBuf {
    std::env::temp_dir().join(format!("subpodcast-export-{}.pdf", uuid::Uuid::new_v4().simple()))
}

fn commit_temp_pdf(temp_path: &Path, dest_path: &Path) -> Result<()> {
    let meta = std::fs::metadata(temp_path)?;
    if meta.len() == 0 {
        let _ = std::fs::remove_file(temp_path);
        return Err(anyhow!("生成的 PDF 文件为空"));
    }
    if std::fs::rename(temp_path, dest_path).is_err() {
        std::fs::copy(temp_path, dest_path)?;
        let _ = std::fs::remove_file(temp_path);
    }
    Ok(())
}

// ============================================================================
// macOS: 离屏无痕 WKWebView（禁用 JS）+ NSPrintOperation -> NSPrintSaveJob
// ============================================================================

#[cfg(target_os = "macos")]
async fn render_via_platform(
    app: &AppHandle,
    dest_path: &Path,
    title: &str,
    html: &str,
) -> Result<()> {
    use std::sync::{Arc, Mutex as StdMutex};
    use std::time::Duration;
    use tokio::sync::oneshot;

    let (tx, rx) = oneshot::channel::<std::result::Result<(), String>>();
    let tx_slot = Arc::new(StdMutex::new(Some(tx)));
    let cancel_slot = Arc::new(StdMutex::new(None::<macos_pdf::AbortHandle>));

    let tx_for_main = tx_slot.clone();
    let cancel_for_main = cancel_slot.clone();
    let title_owned = title.to_string();
    let html_owned = html.to_string();
    let dest_owned = dest_path.to_path_buf();

    app.run_on_main_thread(move || {
        let handle = macos_pdf::spawn_job(title_owned, html_owned, dest_owned, tx_for_main);
        if let Ok(mut slot) = cancel_for_main.lock() {
            *slot = handle;
        }
    })
    .map_err(|err| anyhow!("无法在主线程启动 PDF 渲染：{err}"))?;

    match tokio::time::timeout(Duration::from_secs(30), rx).await {
        Ok(Ok(Ok(()))) => Ok(()),
        Ok(Ok(Err(msg))) => Err(anyhow!(msg)),
        Ok(Err(_)) => Err(anyhow!("PDF 渲染通道异常关闭")),
        Err(_) => {
            if let Ok(mut slot) = cancel_slot.lock() {
                if let Some(handle) = slot.take() {
                    let _ = app.run_on_main_thread(move || handle.cancel());
                }
            }
            Err(anyhow!("导出 PDF 超时（超过 30 秒）"))
        }
    }
}

#[cfg(target_os = "macos")]
mod macos_pdf {
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, Bool, ProtocolObject};
    use objc2::{
        define_class, msg_send, sel, AnyThread, ClassType, DefinedClass, MainThreadMarker,
        MainThreadOnly,
    };
    use objc2_app_kit::{
        NSBackingStoreType, NSPrintInfo, NSPrintJobSavingURL, NSPrintOperation, NSPrintSaveJob,
        NSPrintingPaginationMode, NSView, NSWindow, NSWindowStyleMask,
    };
    use objc2_core_foundation::{CGFloat, CGPoint, CGRect, CGSize};
    use objc2_foundation::{
        NSError, NSNumber, NSObject, NSObjectProtocol, NSSize, NSString, NSURL,
    };
    use objc2_web_kit::{
        WKNavigation, WKNavigationDelegate, WKWebView, WKWebViewConfiguration, WKWebsiteDataStore,
    };
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};
    use tokio::sync::oneshot;

    // A4 尺寸（72dpi 点数）与 44pt 舒适阅读边距
    const PAGE_W: CGFloat = 595.28;
    const PAGE_H: CGFloat = 841.89;
    const PAGE_MARGIN: CGFloat = 44.0;

    type ReplySlot = Arc<Mutex<Option<oneshot::Sender<Result<(), String>>>>>;

    struct PrintSession {
        id: u64,
        reply: ReplySlot,
        title: String,
        dest: PathBuf,
        temp: PathBuf,
        window: Retained<NSWindow>,
        webview: Retained<WKWebView>,
        keep_alive: Option<Retained<PrintDelegate>>,
        printing: bool,
        op: Option<Retained<NSPrintOperation>>,
    }

    #[derive(Default)]
    struct PrintIvars {
        session: RefCell<Option<PrintSession>>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[ivars = PrintIvars]
        struct PrintDelegate;

        impl PrintDelegate {
            #[unsafe(method_id(init))]
            fn init(this: objc2::rc::Allocated<Self>) -> Retained<Self> {
                let this = this.set_ivars(PrintIvars::default());
                unsafe { msg_send![super(this), init] }
            }

            // NSPrintOperation 结束回调会在 AppKit 自建后台线程触发：严禁直接碰 ivars 或 NSWindow，
            // 必须先转发到主线程再完成文件落盘与窗口释放，否则触发 AppKit EXC_BREAKPOINT。
            #[unsafe(method(printOperationDidRun:success:contextInfo:))]
            fn on_print_done(
                &self,
                _op: &NSPrintOperation,
                success: Bool,
                _ctx: *mut std::ffi::c_void,
            ) {
                let flag = NSNumber::new_bool(success.as_bool());
                let arg: &AnyObject = &flag;
                unsafe {
                    let _: () = msg_send![
                        self,
                        performSelectorOnMainThread: sel!(handlePrintFinishedOnMain:),
                        withObject: arg,
                        waitUntilDone: false
                    ];
                }
            }

            #[unsafe(method(handlePrintFinishedOnMain:))]
            fn handle_print_finished_on_main(&self, flag: &NSNumber) {
                let ok = flag.as_bool();
                let outcome = {
                    let guard = self.ivars().session.borrow();
                    let Some(s) = guard.as_ref() else { return };
                    if !ok {
                        Err("系统打印管线生成 PDF 失败".to_string())
                    } else {
                        super::commit_temp_pdf(&s.temp, &s.dest).map_err(|e| e.to_string())
                    }
                };
                self.teardown(outcome);
            }
        }

        unsafe impl NSObjectProtocol for PrintDelegate {}

        unsafe impl WKNavigationDelegate for PrintDelegate {
            #[unsafe(method(webView:didFinishNavigation:))]
            unsafe fn did_finish(&self, _wv: &WKWebView, _nav: Option<&WKNavigation>) {
                self.begin_print();
            }

            #[unsafe(method(webView:didFailNavigation:withError:))]
            unsafe fn did_fail(&self, _wv: &WKWebView, _nav: Option<&WKNavigation>, err: &NSError) {
                self.teardown(Err(err.localizedDescription().to_string()));
            }

            #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
            unsafe fn did_fail_provisional(
                &self,
                _wv: &WKWebView,
                _nav: Option<&WKNavigation>,
                err: &NSError,
            ) {
                self.teardown(Err(err.localizedDescription().to_string()));
            }

            #[unsafe(method(webViewWebContentProcessDidTerminate:))]
            unsafe fn did_terminate(&self, _wv: &WKWebView) {
                self.teardown(Err("PDF 排版渲染进程意外退出".to_string()));
            }
        }
    );

    impl PrintDelegate {
        fn begin_print(&self) {
            let (webview, window, title, temp) = {
                let mut guard = self.ivars().session.borrow_mut();
                let Some(s) = guard.as_mut() else { return };
                if s.printing {
                    return;
                }
                s.printing = true;
                (
                    s.webview.clone(),
                    s.window.clone(),
                    s.title.clone(),
                    s.temp.clone(),
                )
            };

            let info = NSPrintInfo::init(NSPrintInfo::alloc());
            info.setJobDisposition(unsafe { NSPrintSaveJob });
            let file_url = NSURL::fileURLWithPath(&NSString::from_str(&temp.to_string_lossy()));
            unsafe {
                let dict = info.dictionary();
                let key = ProtocolObject::from_ref(NSPrintJobSavingURL);
                let val: &AnyObject = &*file_url;
                dict.setObject_forKey(val, key);
            }
            info.setPaperSize(NSSize::new(PAGE_W, PAGE_H));
            info.setTopMargin(PAGE_MARGIN);
            info.setBottomMargin(PAGE_MARGIN);
            info.setLeftMargin(PAGE_MARGIN);
            info.setRightMargin(PAGE_MARGIN);
            info.setHorizontalPagination(NSPrintingPaginationMode::Fit);
            info.setVerticalPagination(NSPrintingPaginationMode::Automatic);
            info.setHorizontallyCentered(false);
            info.setVerticallyCentered(false);
            info.setScalingFactor(1.0);

            let op = unsafe { webview.printOperationWithPrintInfo(&info) };
            op.setShowsPrintPanel(false);
            op.setShowsProgressPanel(false);
            op.setJobTitle(Some(&NSString::from_str(&title)));
            if let Some(s) = self.ivars().session.borrow_mut().as_mut() {
                s.op = Some(op.clone());
            }

            unsafe {
                let delegate_obj: &AnyObject = &*self;
                op.runOperationModalForWindow_delegate_didRunSelector_contextInfo(
                    &window,
                    Some(delegate_obj),
                    Some(sel!(printOperationDidRun:success:contextInfo:)),
                    std::ptr::null_mut(),
                );
            }
        }

        fn teardown(&self, result: Result<(), String>) {
            let Some(mut s) = self.ivars().session.borrow_mut().take() else {
                return;
            };
            LIVE_DELEGATES.with(|map| {
                map.borrow_mut().remove(&s.id);
            });
            s.op = None;
            unsafe { s.webview.setNavigationDelegate(None) };
            s.window.setContentView(None);
            s.window.close();
            if result.is_err() {
                let _ = std::fs::remove_file(&s.temp);
            }
            if let Ok(mut slot) = s.reply.lock() {
                if let Some(tx) = slot.take() {
                    let _ = tx.send(result);
                }
            }
            s.keep_alive.take();
        }
    }

    pub struct AbortHandle {
        id: u64,
    }

    impl AbortHandle {
        pub fn cancel(self) {
            if MainThreadMarker::new().is_none() || self.id == 0 {
                return;
            }
            LIVE_DELEGATES.with(|map| {
                if let Some(delegate) = map.borrow_mut().remove(&self.id) {
                    delegate.teardown(Err("导出 PDF 超时".to_string()));
                }
            });
        }
    }

    thread_local! {
        static SEQ: Cell<u64> = const { Cell::new(1) };
        static LIVE_DELEGATES: RefCell<HashMap<u64, Retained<PrintDelegate>>> = RefCell::new(HashMap::new());
    }

    pub fn spawn_job(
        title: String,
        html: String,
        dest: PathBuf,
        reply: ReplySlot,
    ) -> Option<AbortHandle> {
        let Some(mtm) = MainThreadMarker::new() else {
            if let Ok(mut slot) = reply.lock() {
                if let Some(tx) = slot.take() {
                    let _ = tx.send(Err("PDF 渲染必须在主线程初始化".to_string()));
                }
            }
            return None;
        };

        let cfg = unsafe { WKWebViewConfiguration::new(mtm) };
        unsafe {
            let store = WKWebsiteDataStore::nonPersistentDataStore(mtm);
            cfg.setWebsiteDataStore(&store);
            cfg.defaultWebpagePreferences()
                .setAllowsContentJavaScript(false);
        }

        let rect = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(PAGE_W, PAGE_H));
        let webview =
            unsafe { WKWebView::initWithFrame_configuration(WKWebView::alloc(mtm), rect, &cfg) };

        let offscreen = CGRect::new(CGPoint::new(-12000.0, -12000.0), CGSize::new(PAGE_W, PAGE_H));
        let window = unsafe {
            NSWindow::initWithContentRect_styleMask_backing_defer(
                NSWindow::alloc(mtm),
                offscreen,
                NSWindowStyleMask::Borderless,
                NSBackingStoreType::Buffered,
                false,
            )
        };
        unsafe { window.setReleasedWhenClosed(false) };
        window.setAlphaValue(0.0);
        let view: &NSView = &webview;
        window.setContentView(Some(view));
        window.orderBack(None);

        let delegate: Retained<PrintDelegate> = unsafe { msg_send![PrintDelegate::class(), new] };
        let id = SEQ.with(|c| {
            let cur = c.get();
            c.set(cur + 1);
            cur
        });
        *delegate.ivars().session.borrow_mut() = Some(PrintSession {
            id,
            reply,
            title,
            dest,
            temp: super::make_temp_pdf_path(),
            window,
            webview: webview.clone(),
            keep_alive: Some(delegate.clone()),
            printing: false,
            op: None,
        });
        LIVE_DELEGATES.with(|map| {
            map.borrow_mut().insert(id, delegate.clone());
        });

        let proto = ProtocolObject::from_ref(&*delegate);
        unsafe {
            webview.setNavigationDelegate(Some(proto));
            let _nav = webview.loadHTMLString_baseURL(&NSString::from_str(&html), None);
        }

        Some(AbortHandle { id })
    }
}

// ============================================================================
// Windows: 隐藏 WebView2 + 一次性 /__pdf/<token> 页 + PrintToPdf
// ============================================================================

#[cfg(windows)]
async fn render_via_platform(
    app: &AppHandle,
    dest_path: &Path,
    _title: &str,
    html: &str,
) -> Result<()> {
    use std::sync::{Arc, Mutex as StdMutex};
    use std::time::Duration;
    use tauri::webview::PageLoadEvent;
    use tauri::{WebviewUrl, WebviewWindowBuilder};
    use tokio::sync::oneshot;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT, ICoreWebView2Environment6, ICoreWebView2_7,
    };
    use webview2_com::PrintToPdfCompletedHandler;
    use windows_core::{Interface, HSTRING};

    let label = format!("pdf-{}", uuid::Uuid::new_v4().simple());
    let temp_pdf = make_temp_pdf_path();
    let mut temp_html: Option<PathBuf> = None;
    let mut staged_token: Option<String> = None;

    let url = if let Some((tok, u)) = crate::ui::stage_pdf_html(html.to_string()) {
        staged_token = Some(tok);
        u
    } else {
        let p = std::env::temp_dir().join(format!("subpodcast-pdf-{}.html", uuid::Uuid::new_v4().simple()));
        std::fs::write(&p, html)?;
        temp_html = Some(p.clone());
        let slash = p.to_string_lossy().replace('\\', "/");
        format!("file:///{}", slash.trim_start_matches('/')).parse()?
    };

    let (loaded_tx, loaded_rx) = oneshot::channel::<()>();
    let loaded_slot = Arc::new(StdMutex::new(Some(loaded_tx)));
    let loaded_cb = loaded_slot.clone();

    let win = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
        .visible(false)
        .skip_taskbar(true)
        .decorations(false)
        .inner_size(794.0, 1123.0)
        .on_page_load(move |_w, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                if let Ok(mut g) = loaded_cb.lock() {
                    if let Some(s) = g.take() {
                        let _ = s.send(());
                    }
                }
            }
        })
        .build()?;

    let cleanup_stage = |tok: &Option<String>, file: &Option<PathBuf>| {
        if let Some(t) = tok {
            crate::ui::drop_pdf_html(t);
        }
        if let Some(f) = file {
            let _ = std::fs::remove_file(f);
        }
    };

    if tokio::time::timeout(Duration::from_secs(15), loaded_rx).await.is_err() {
        let _ = win.close();
        cleanup_stage(&staged_token, &temp_html);
        return Err(anyhow!("加载 PDF 排版页超时"));
    }

    let (done_tx, done_rx) = oneshot::channel::<std::result::Result<(), String>>();
    let done_slot = Arc::new(StdMutex::new(Some(done_tx)));
    let done_wv = done_slot.clone();
    let pdf_out = temp_pdf.clone();

    let fail_now = |slot: &Arc<StdMutex<Option<oneshot::Sender<std::result::Result<(), String>>>>>, msg: String| {
        if let Ok(mut g) = slot.lock() {
            if let Some(tx) = g.take() {
                let _ = tx.send(Err(msg));
            }
        }
    };

    win.with_webview(move |wv| {
        let core = match unsafe { wv.controller().CoreWebView2() } {
            Ok(c) => c,
            Err(e) => {
                fail_now(&done_wv, format!("WebView2 初始化失败：{e}"));
                return;
            }
        };
        let wv7: ICoreWebView2_7 = match core.cast() {
            Ok(v) => v,
            Err(e) => {
                fail_now(&done_wv, format!("请升级 Windows WebView2 运行时以导出 PDF：{e}"));
                return;
            }
        };
        let settings = wv
            .environment()
            .cast::<ICoreWebView2Environment6>()
            .ok()
            .and_then(|env6| unsafe { env6.CreatePrintSettings().ok() });
        if let Some(ref ps) = settings {
            unsafe {
                let _ = ps.SetOrientation(COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT);
                let _ = ps.SetPageWidth(8.27);
                let _ = ps.SetPageHeight(11.69);
                let _ = ps.SetMarginTop(0.61);
                let _ = ps.SetMarginBottom(0.61);
                let _ = ps.SetMarginLeft(0.61);
                let _ = ps.SetMarginRight(0.61);
                let _ = ps.SetShouldPrintBackgrounds(true);
            }
        }
        let target_w = HSTRING::from(pdf_out.to_string_lossy().as_ref());
        let done_cb = done_wv.clone();
        let handler = PrintToPdfCompletedHandler::create(Box::new(move |hr, ok| {
            let res = if hr.is_ok() && ok {
                Ok(())
            } else {
                Err("WebView2 生成 PDF 失败".to_string())
            };
            if let Ok(mut g) = done_cb.lock() {
                if let Some(tx) = g.take() {
                    let _ = tx.send(res);
                }
            }
            Ok(())
        }));
        if let Err(e) = unsafe { wv7.PrintToPdf(&target_w, settings.as_ref(), &handler) } {
            fail_now(&done_wv, format!("调用 PrintToPdf 失败：{e}"));
        }
    })?;

    let res = tokio::time::timeout(Duration::from_secs(30), done_rx).await;
    let _ = win.close();
    cleanup_stage(&staged_token, &temp_html);

    match res {
        Ok(Ok(Ok(()))) => commit_temp_pdf(&temp_pdf, dest_path),
        Ok(Ok(Err(msg))) => {
            let _ = std::fs::remove_file(&temp_pdf);
            Err(anyhow!(msg))
        }
        Ok(Err(_)) => {
            let _ = std::fs::remove_file(&temp_pdf);
            Err(anyhow!("PDF 渲染意外中断"))
        }
        Err(_) => {
            let _ = std::fs::remove_file(&temp_pdf);
            Err(anyhow!("导出 PDF 超时（超过 30 秒）"))
        }
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
async fn render_via_platform(
    _app: &AppHandle,
    _dest_path: &Path,
    _title: &str,
    _html: &str,
) -> Result<()> {
    Err(anyhow!("当前平台暂不支持原生 PDF 导出，请先导出 Markdown"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commit_temp_pdf_rejects_empty_and_moves_non_empty() {
        let dir = tempfile::tempdir().unwrap();
        let empty = dir.path().join("empty.pdf");
        let dest = dir.path().join("out.pdf");
        std::fs::write(&empty, b"").unwrap();
        assert!(commit_temp_pdf(&empty, &dest).is_err());
        assert!(!empty.exists());

        let filled = dir.path().join("filled.pdf");
        std::fs::write(&filled, b"%PDF-1.4\n").unwrap();
        commit_temp_pdf(&filled, &dest).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"%PDF-1.4\n");
    }
}
