/**
 * [INPUT]: 依赖 ytdlp::find_tool 定位二进制、asr::download_file 拉静态包、zip/tar/flate2 解包、regex 解析探测输出
 * [OUTPUT]: find / status / ensure（缺失时镜像 → 上游下载到 data/bin）；hardware_h264；command / run（-progress 进度 + 取消）；
 *           probe / parse_meta；h264 编码参数与 encode_h264（硬编失败退软编）；mux_copy / normalize 两个取段配方
 * [POS]: videoclip 的 FFmpeg 边界层：兄弟文件只拼滤镜与参数，子进程生命周期、取消与错误尾行都收口于此
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use super::FfmpegStatus;
use anyhow::{anyhow, bail, Context, Result};
use once_cell::sync::Lazy;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};
use tokio::io::{AsyncBufReadExt, BufReader};

// ============================================================================
// 定位与安装
// ============================================================================

fn exe_name() -> &'static str {
    if cfg!(windows) {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    }
}

static HEALTH_CACHE: Lazy<Mutex<HashMap<PathBuf, (u64, Option<SystemTime>, bool)>>> =
    Lazy::new(Default::default);

pub fn invalidate_health_cache(bin: &Path) {
    if let Ok(mut map) = HEALTH_CACHE.lock() {
        map.remove(bin);
    }
}

/// 校验 ffmpeg 二进制能否正常启动（`-hide_banner -version`），避免缺失 DLL 的残缺副本遮蔽正常安装。
pub fn is_usable(bin: &Path) -> bool {
    crate::suppress_windows_error_dialogs();
    let Ok(meta) = std::fs::metadata(bin) else {
        return false;
    };
    if !meta.is_file() || meta.len() < 1024 {
        return false;
    }
    let stamp = (meta.len(), meta.modified().ok());
    if let Ok(cache) = HEALTH_CACHE.lock() {
        if let Some(&(len, mtime, ok)) = cache.get(bin) {
            if len == stamp.0 && mtime == stamp.1 {
                return ok;
            }
        }
    }
    let mut cmd = std::process::Command::new(bin);
    cmd.args(["-hide_banner", "-version"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let ok = match cmd.spawn() {
        Ok(mut child) => {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                match child.try_wait() {
                    Ok(Some(status)) => break status.success(),
                    Ok(None) if Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(25));
                    }
                    _ => {
                        let _ = child.kill();
                        let _ = child.wait();
                        break false;
                    }
                }
            }
        }
        Err(_) => false,
    };
    if let Ok(mut cache) = HEALTH_CACHE.lock() {
        cache.insert(bin.to_path_buf(), (stamp.0, stamp.1, ok));
    }
    ok
}

pub fn find(data: &Path) -> Option<PathBuf> {
    let name = exe_name();
    let own = data.join("bin").join(name);
    if own.is_file() && is_usable(&own) {
        return Some(own);
    }
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    for d in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/opt/local/bin"] {
        dirs.push(d.into());
    }
    if let Some(h) = dirs::home_dir() {
        dirs.push(h.join(".local/bin"));
    }
    let mut seen = HashSet::new();
    dirs.retain(|d| seen.insert(d.clone()));
    dirs.into_iter()
        .map(|d| d.join(name))
        .find(|p| p.is_file() && is_usable(p))
}

static HW: Lazy<Mutex<HashMap<PathBuf, bool>>> = Lazy::new(Default::default);

/// macOS 的 VideoToolbox H.264 硬编；其它平台一律软编。按二进制缓存，只探测一次。
pub fn hardware_h264(bin: &Path) -> bool {
    if !cfg!(target_os = "macos") {
        return false;
    }
    if let Some(ok) = HW.lock().unwrap().get(bin) {
        return *ok;
    }
    let ok = std::process::Command::new(bin)
        .args(["-hide_banner", "-encoders"])
        .output()
        .map(|o| {
            o.status.success() && String::from_utf8_lossy(&o.stdout).contains("h264_videotoolbox")
        })
        .unwrap_or(false);
    HW.lock().unwrap().insert(bin.to_path_buf(), ok);
    ok
}

pub fn status(data: &Path) -> FfmpegStatus {
    let bin = find(data);
    FfmpegStatus {
        installed: bin.is_some(),
        hardware_h264: bin.as_deref().is_some_and(hardware_h264),
        path: bin.map(|p| p.to_string_lossy().into_owned()),
    }
}

/// 静态构建包：镜像（与 yt-dlp 同源，国内可达）优先，上游兜底。
fn archives() -> &'static [&'static str] {
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        &[
            "https://subcast.qiaomu.ai/tools/ffmpeg/ffmpeg-macos-arm64.zip",
            "https://www.osxexperts.net/ffmpeg711arm.zip",
        ]
    } else if cfg!(target_os = "macos") {
        &[
            "https://subcast.qiaomu.ai/tools/ffmpeg/ffmpeg-macos-x64.zip",
            "https://evermeet.cx/ffmpeg/getrelease/zip",
        ]
    } else if cfg!(windows) {
        &[
            "https://subcast.qiaomu.ai/tools/ffmpeg/ffmpeg-windows-x64.zip",
            "https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip",
            "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
        ]
    } else if cfg!(target_arch = "aarch64") {
        &["https://subcast.qiaomu.ai/tools/ffmpeg/ffmpeg-linux-arm64.tar.gz"]
    } else {
        &["https://subcast.qiaomu.ai/tools/ffmpeg/ffmpeg-linux-x64.tar.gz"]
    }
}

static INSTALLING: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));

/// 找到即用；否则下载静态构建到 data/bin（并发调用只下一次），装好后跑一次 `-version` 才算数。
pub async fn ensure(
    data: &Path,
    cancel: &AtomicBool,
    mut progress: impl FnMut(u64, Option<u64>),
) -> Result<PathBuf> {
    if let Some(p) = find(data) {
        return Ok(p);
    }
    let _one = INSTALLING.lock().await;
    if let Some(p) = find(data) {
        return Ok(p);
    }
    let dest = data.join("bin").join(exe_name());
    if dest.is_file() && !is_usable(&dest) {
        let _ = tokio::fs::remove_file(&dest).await;
        invalidate_health_cache(&dest);
    }
    let stage = data.join("bin").join(".ffmpeg-download");
    for url in archives() {
        if cancel.load(Ordering::Relaxed) {
            bail!("已取消");
        }
        let _ = tokio::fs::remove_dir_all(&stage).await;
        let archive = stage.join(if url.ends_with(".tar.gz") { "pkg.tar.gz" } else { "pkg.zip" });
        let installed = match crate::asr::download_file(url, &archive, cancel, &mut progress).await {
            Ok(()) => {
                let (a, d) = (archive.clone(), dest.clone());
                tokio::task::spawn_blocking(move || unpack(&a, &d))
                    .await
                    .map_err(|e| anyhow!(e))
                    .and_then(|r| r)
            }
            Err(e) => Err(e),
        };
        let _ = tokio::fs::remove_dir_all(&stage).await;
        match installed {
            Ok(()) => {
                invalidate_health_cache(&dest);
                let check_path = dest.clone();
                let ok = tokio::task::spawn_blocking(move || is_usable(&check_path))
                    .await
                    .unwrap_or(false);
                if ok {
                    return Ok(dest);
                }
                let _ = tokio::fs::remove_file(&dest).await;
                invalidate_health_cache(&dest);
            }
            Err(e) if cancel.load(Ordering::Relaxed) => return Err(e),
            Err(e) => eprintln!("Subpodcast: ffmpeg download {url} failed: {e}"),
        }
    }
    bail!("没有找到 FFmpeg，自动下载也没有成功。可用 Homebrew 安装（brew install ffmpeg）后重试")
}

fn matches_bin_name(candidate: &str, expected: &str) -> bool {
    if cfg!(windows) {
        candidate.eq_ignore_ascii_case(expected)
    } else {
        candidate == expected
    }
}

/// 从 zip / tar.gz 取出 ffmpeg 本体；zip 内与 ffmpeg 同目录的动态库 `.dll` 一并安全解出，避免 Windows 缺库弹窗。
fn unpack_named(archive: &Path, dest: &Path, want: &str) -> Result<()> {
    let dest_dir = dest.parent().context("bin 目录无效")?;
    std::fs::create_dir_all(dest_dir)?;
    let tmp = dest.with_extension("unpack");
    let file = std::fs::File::open(archive)?;
    if archive.to_string_lossy().ends_with(".tar.gz") {
        let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(file));
        let mut hit = false;
        for entry in tar.entries()? {
            let mut entry = entry?;
            let named = entry
                .path()?
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| matches_bin_name(n, want));
            if named && entry.header().entry_type().is_file() {
                std::io::copy(&mut entry, &mut std::fs::File::create(&tmp)?)?;
                hit = true;
                break;
            }
        }
        if !hit {
            bail!("安装包里没有 ffmpeg");
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
        }
        std::fs::rename(&tmp, dest)?;
    } else {
        let mut zip = zip::ZipArchive::new(file)?;
        let mut found: Option<(usize, Option<PathBuf>)> = None;
        for i in 0..zip.len() {
            let f = zip.by_index(i)?;
            if !f.is_file() {
                continue;
            }
            let p = Path::new(f.name());
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if matches_bin_name(name, want) {
                found = Some((i, p.parent().map(Path::to_path_buf)));
                break;
            }
        }
        let Some((bin_idx, bin_dir)) = found else {
            bail!("安装包里没有 ffmpeg");
        };
        {
            let mut f = zip.by_index(bin_idx)?;
            let mut out = std::fs::File::create(&tmp)?;
            std::io::copy(&mut f, &mut out)?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
        }
        std::fs::rename(&tmp, dest)?;

        if let Some(dir_in_zip) = bin_dir {
            for i in 0..zip.len() {
                if i == bin_idx {
                    continue;
                }
                let dll_name = {
                    let f = zip.by_index(i)?;
                    if !f.is_file() {
                        continue;
                    }
                    let p = Path::new(f.name());
                    if p.parent() != Some(dir_in_zip.as_path()) {
                        continue;
                    }
                    p.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string()
                };
                if !dll_name.to_ascii_lowercase().ends_with(".dll")
                    || dll_name.contains('/')
                    || dll_name.contains('\\')
                    || dll_name.contains("..")
                {
                    continue;
                }
                let dll_dest = dest_dir.join(&dll_name);
                let dll_tmp = dest_dir.join(format!("{dll_name}.unpack"));
                let mut f = zip.by_index(i)?;
                let mut out = std::fs::File::create(&dll_tmp)?;
                std::io::copy(&mut f, &mut out)?;
                std::fs::rename(&dll_tmp, &dll_dest)?;
            }
        }
    }
    Ok(())
}

fn unpack(archive: &Path, dest: &Path) -> Result<()> {
    unpack_named(archive, dest, exe_name())
}

// ============================================================================
// 运行
// ============================================================================

pub fn command(bin: &Path) -> tokio::process::Command {
    let mut c = tokio::process::Command::new(bin);
    c.stdin(Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    {
        c.creation_flags(0x08000000);
    }
    c
}

/// `-progress` 的 `out_time_us=`（旧版叫 out_time_ms，单位同为微秒）。
fn progress_secs(line: &str) -> Option<f64> {
    let v = line
        .strip_prefix("out_time_us=")
        .or_else(|| line.strip_prefix("out_time_ms="))?;
    v.trim().parse::<i64>().ok().filter(|v| *v >= 0).map(|us| us as f64 / 1e6)
}

/// 跑一条 ffmpeg。进度走 `-progress pipe:1`（按行，不受 stats 行用 `\r` 刷新的影响），
/// 折算成 0–0.99；取消即杀进程；失败带回 stderr 最后一行。
pub async fn run(
    bin: &Path,
    cwd: Option<&Path>,
    args: &[String],
    total: f64,
    cancel: &AtomicBool,
    mut on_progress: impl FnMut(f64),
) -> Result<()> {
    let mut cmd = command(bin);
    if let Some(d) = cwd {
        cmd.current_dir(d);
    }
    cmd.args(["-hide_banner", "-nostats", "-v", "error", "-progress", "pipe:1"])
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().context("无法启动 FFmpeg")?;
    let stderr = child.stderr.take();
    let tail = tokio::spawn(async move {
        let mut last = String::new();
        if let Some(s) = stderr {
            let mut lines = BufReader::new(s).lines();
            while let Ok(Some(l)) = lines.next_line().await {
                if !l.trim().is_empty() {
                    last = l;
                }
            }
        }
        last
    });
    let mut out = BufReader::new(child.stdout.take().context("FFmpeg 没有输出")?).lines();
    let mut tick = tokio::time::interval(Duration::from_millis(200));
    loop {
        tokio::select! {
            line = out.next_line() => match line {
                Ok(Some(l)) => {
                    if let Some(t) = progress_secs(&l).filter(|_| total > 0.1) {
                        on_progress((t / total).clamp(0.0, 0.99));
                    }
                }
                _ => break,
            },
            _ = tick.tick() => {}
        }
        if cancel.load(Ordering::Relaxed) {
            let _ = child.kill().await;
            tail.abort();
            bail!("已取消");
        }
    }
    let status = child.wait().await?;
    let last = tail.await.unwrap_or_default();
    if cancel.load(Ordering::Relaxed) {
        bail!("已取消");
    }
    if !status.success() {
        bail!("视频处理失败：{}", last.chars().take(180).collect::<String>());
    }
    Ok(())
}

// ============================================================================
// 探测
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Meta {
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub has_audio: bool,
}

static DURATION: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)").unwrap());
static DIMS: Lazy<Regex> = Lazy::new(|| Regex::new(r"\b(\d{2,5})x(\d{2,5})\b").unwrap());
static FPS_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(\d+(?:\.\d+)?)\s*fps\b").unwrap());
static TBR_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(\d+(?:\.\d+)?)\s*tbr\b").unwrap());

/// 解析 `ffmpeg -i` 的流信息；缺项按 0 秒 / 1920×1080 / 30fps 兜底。
pub fn parse_meta(text: &str) -> Meta {
    let duration = DURATION
        .captures(text)
        .and_then(|c| {
            let h: f64 = c[1].parse().ok()?;
            let m: f64 = c[2].parse().ok()?;
            let s: f64 = c[3].parse().ok()?;
            Some(h * 3600.0 + m * 60.0 + s)
        })
        .unwrap_or(0.0);
    let streams = || text.lines().filter(|l| l.contains("Stream #"));
    let video_line = streams().find(|l| l.contains("Video:"));
    let (width, height) = video_line
        .and_then(|l| {
            let c = DIMS.captures(l)?;
            Some((c[1].parse().ok()?, c[2].parse().ok()?))
        })
        .unwrap_or((1920, 1080));
    let fps = video_line
        .and_then(|l| {
            FPS_RE
                .captures(l)
                .or_else(|| TBR_RE.captures(l))
                .and_then(|c| c[1].parse::<f64>().ok())
        })
        .filter(|&f| f.is_finite() && (12.0..=120.0).contains(&f))
        .unwrap_or(30.0);
    let has_audio = streams().any(|l| l.contains("Audio:"));
    Meta { duration, width, height, fps, has_audio }
}

/// 根据源帧率与倍速选择干净的恒定帧率（CFR：24 / 25 / 30 / 50 / 60），避免 VFR/非标帧率导出卡顿。
pub fn target_output_fps(src_fps: f64, speed: f64) -> u32 {
    let base = if src_fps.is_finite() && src_fps >= 12.0 {
        src_fps
    } else {
        30.0
    };
    let eff = (base * speed.clamp(0.5, 2.0)).clamp(24.0, 60.0);
    const CANDIDATES: [u32; 5] = [24, 25, 30, 50, 60];
    if (speed - 1.0).abs() > 1e-3 && eff >= 42.0 {
        return 60;
    }
    *CANDIDATES
        .iter()
        .min_by(|&&a, &&b| ((a as f64) - eff).abs().total_cmp(&((b as f64) - eff).abs()))
        .unwrap_or(&30)
}

/// `ffmpeg -i` 不给输出会以非零退出，但流信息照常打在 stderr。
pub async fn probe(bin: &Path, path: &Path) -> Option<Meta> {
    let mut cmd = command(bin);
    cmd.arg("-hide_banner")
        .arg("-i")
        .arg(path)
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let out = tokio::time::timeout(Duration::from_secs(15), cmd.output()).await.ok()?.ok()?;
    let meta = parse_meta(&String::from_utf8_lossy(&out.stderr));
    (meta.duration > 0.0).then_some(meta)
}

// ============================================================================
// 编码
// ============================================================================

/// H.264 参数（按标准 2s GOP、high profile、level 4.2、VBV 码率上限与 yuv420p 输出，消除跨播放器卡顿）。
pub fn h264(hw: bool, spec: &str, intermediate: bool) -> Vec<String> {
    h264_with_fps(hw, spec, intermediate, 30)
}

pub fn h264_with_fps(hw: bool, spec: &str, intermediate: bool, fps: u32) -> Vec<String> {
    let k = |name: &str| format!("{name}{spec}");
    let gop = (fps.max(12) * 2).clamp(24, 120).to_string();
    if hw {
        let (rate, max) = if intermediate { ("12M", "16M") } else { ("10M", "14M") };
        vec![
            k("-c"), "h264_videotoolbox".into(),
            k("-b"), rate.into(),
            k("-maxrate"), max.into(),
            k("-bufsize"), "28M".into(),
            k("-profile"), "high".into(),
            k("-g"), gop,
            k("-pix_fmt"), "yuv420p".into(),
        ]
    } else {
        let (crf, max, buf) = if intermediate {
            ("18", "16M", "32M")
        } else {
            ("20", "14M", "28M")
        };
        vec![
            k("-c"), "libx264".into(),
            k("-preset"), "veryfast".into(),
            k("-crf"), crf.into(),
            k("-profile"), "high".into(),
            k("-level"), "4.2".into(),
            k("-maxrate"), max.into(),
            k("-bufsize"), buf.into(),
            k("-g"), gop,
            k("-pix_fmt"), "yuv420p".into(),
        ]
    }
}

/// 先硬编，VideoToolbox 拒绝（部分分辨率/机型）时退回 libx264；取消不重试。失败会删掉 `out`。
pub async fn encode_h264(
    bin: &Path,
    cwd: Option<&Path>,
    out: &Path,
    total: f64,
    cancel: &AtomicBool,
    mut on_progress: impl FnMut(f64),
    args_for: impl Fn(bool) -> Vec<String>,
) -> Result<()> {
    let tries: &[bool] = if hardware_h264(bin) { &[true, false] } else { &[false] };
    let mut failure = None;
    for &hw in tries {
        match run(bin, cwd, &args_for(hw), total, cancel, &mut on_progress).await {
            Ok(()) => return Ok(()),
            Err(e) => {
                let _ = tokio::fs::remove_file(out).await;
                if cancel.load(Ordering::Relaxed) {
                    return Err(e);
                }
                failure = Some(e);
            }
        }
    }
    Err(failure.unwrap_or_else(|| anyhow!("视频处理失败")))
}

fn s(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// 快速取段的拼装：画面从关键帧 `v0` 原样拷贝（不重编），音频对齐到 `v0` 后转 AAC，避免负时间戳导致卡顿。
#[allow(clippy::too_many_arguments)]
pub async fn mux_copy(
    bin: &Path,
    video: &Path,
    v0: f64,
    audio: &Path,
    a0: f64,
    end: f64,
    out: &Path,
    cancel: &AtomicBool,
) -> Result<()> {
    let mut args: Vec<String> = vec!["-y".into(), "-i".into(), s(video)];
    if a0 < v0 {
        args.extend(["-ss".into(), format!("{:.3}", v0 - a0)]);
    } else if a0 > v0 {
        args.extend(["-itsoffset".into(), format!("{:.3}", a0 - v0)]);
    }
    args.extend(["-i".into(), s(audio)]);
    args.extend([
        "-t".into(), format!("{:.3}", end - v0),
        "-map".into(), "0:v:0".into(),
        "-map".into(), "1:a:0".into(),
        "-c:v".into(), "copy".into(),
        "-c:a".into(), "aac".into(),
        "-b:a".into(), "192k".into(),
        "-avoid_negative_ts".into(), "make_zero".into(),
        "-movflags".into(), "+faststart".into(),
        s(out),
    ]);
    let res = run(bin, None, &args, end - v0, cancel, |_| {}).await;
    if res.is_err() {
        let _ = tokio::fs::remove_file(out).await;
    }
    res
}

/// 重编成标准 MP4（偶数宽高、yuv420p、AAC），`trim = (起点, 时长)` 时顺带精确截取。
pub async fn normalize(
    bin: &Path,
    input: &Path,
    out: &Path,
    trim: Option<(f64, f64)>,
    total: f64,
    cancel: &AtomicBool,
    on_progress: impl FnMut(f64),
) -> Result<()> {
    encode_h264(bin, None, out, total, cancel, on_progress, |hw| {
        let mut a: Vec<String> = vec!["-y".into()];
        if let Some((ss, dur)) = trim {
            a.extend([
                "-ss".into(), format!("{ss:.3}"),
                "-t".into(), format!("{dur:.3}"),
            ]);
        }
        a.extend([
            "-i".into(), s(input),
            "-vf".into(), "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p".into(),
        ]);
        a.extend(h264(hw, ":v", true));
        a.extend([
            "-c:a".into(), "aac".into(),
            "-b:a".into(), "192k".into(),
            "-movflags".into(), "+faststart".into(),
            s(out),
        ]);
        a
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_stream_info_and_progress() {
        let text = "\
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'clip.mp4':
  Duration: 00:01:23.45, start: 0.000000, bitrate: 1543 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709), 1280x720 [SAR 1:1 DAR 16:9], 30 fps
  Stream #0:1[0x2](und): Audio: aac (LC), 48000 Hz, stereo, fltp
";
        let m = parse_meta(text);
        assert!((m.duration - 83.45).abs() < 1e-6);
        assert_eq!((m.width, m.height, m.has_audio), (1280, 720, true));
        assert!((m.fps - 30.0).abs() < 1e-6);
        let tbr = parse_meta("Duration: 00:00:10.00\n  Stream #0:0: Video: h264, 1920x1080, 29.97 tbr");
        assert!((tbr.fps - 29.97).abs() < 0.01);
        assert_eq!(target_output_fps(30.0, 1.0), 30);
        assert_eq!(target_output_fps(30.0, 1.5), 60);
        assert_eq!(target_output_fps(24.0, 1.0), 24);
        assert!(!parse_meta("Duration: 00:00:02.00\n  Stream #0:0: Video: h264, 640x360").has_audio);
        assert_eq!(progress_secs("out_time_us=4250000"), Some(4.25));
        assert_eq!(progress_secs("out_time_ms=1000000"), Some(1.0));
        assert_eq!(progress_secs("out_time_us=N/A"), None);
        assert_eq!(progress_secs("frame=12"), None);
    }

    #[test]
    fn encoder_args_respect_stream_spec() {
        let hw = h264(true, ":v:0", false);
        assert!(hw.windows(2).any(|w| w[0] == "-c:v:0" && w[1] == "h264_videotoolbox"));
        assert!(hw.windows(2).any(|w| w[0] == "-profile:v:0" && w[1] == "high"));
        let sw = h264(false, ":v", true);
        assert!(sw.windows(2).any(|w| w[0] == "-c:v" && w[1] == "libx264"));
        assert!(sw.windows(2).any(|w| w[0] == "-crf:v" && w[1] == "18"));
        assert!(sw.windows(2).any(|w| w[0] == "-level:v" && w[1] == "4.2"));
    }

    #[cfg(unix)]
    fn write_test_script(path: &Path, exit_code: i32) {
        use std::os::unix::fs::PermissionsExt;
        let pad = "# ".to_string() + &"a".repeat(1100);
        std::fs::write(path, format!("#!/bin/sh\n{pad}\nexit {exit_code}\n")).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn health_check_and_find_skip_broken_binary() {
        let dir = std::env::temp_dir().join(format!("subpodcast-ff-health-{}", uuid::Uuid::new_v4()));
        let bin_dir = dir.join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let own = bin_dir.join(exe_name());

        assert!(!is_usable(&own));
        std::fs::write(&own, b"tiny-bad").unwrap();
        invalidate_health_cache(&own);
        assert!(!is_usable(&own));

        #[cfg(unix)]
        {
            write_test_script(&own, 1);
            invalidate_health_cache(&own);
            assert!(!is_usable(&own));
            assert_ne!(find(&dir).as_deref(), Some(own.as_path()));

            write_test_script(&own, 0);
            invalidate_health_cache(&own);
            assert!(is_usable(&own));
            assert_eq!(find(&dir).as_deref(), Some(own.as_path()));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unpack_zip_copies_sibling_dlls() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!("subpodcast-ff-zip-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let archive = dir.join("ffmpeg.zip");
        let dest = dir.join("out").join("ffmpeg.exe");
        {
            let file = std::fs::File::create(&archive).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("pkg/bin/ffmpeg.exe", opts).unwrap();
            zw.write_all(b"MZ-ffmpeg").unwrap();
            zw.start_file("pkg/bin/avcodec-62.dll", opts).unwrap();
            zw.write_all(b"MZ-avcodec").unwrap();
            zw.start_file("pkg/doc/other.dll", opts).unwrap();
            zw.write_all(b"ignored").unwrap();
            zw.finish().unwrap();
        }
        unpack_named(&archive, &dest, "ffmpeg.exe").unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"MZ-ffmpeg");
        assert_eq!(
            std::fs::read(dest.parent().unwrap().join("avcodec-62.dll")).unwrap(),
            b"MZ-avcodec"
        );
        assert!(!dest.parent().unwrap().join("other.dll").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
