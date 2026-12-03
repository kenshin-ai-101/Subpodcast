/**
 * [INPUT]: cpal 麦克风采集、asr（resolve / write_wav / run_crispasr / run_whisper_worker）、tauri_plugin_opener
 * [OUTPUT]: ShadowReady / ShadowStopResult；ready、start_recording、stop_and_score、clear_recording、last_recording_path、open_mic_settings
 * [POS]: 英语跟读录音与本机 ASR 打分后端：独立 OS 线程采集 16kHz 单声道并实时发 RMS 电平，停止后识别返回口语文本供前端逐词比对
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use anyhow::{anyhow, bail, Context, Result};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use once_cell::sync::Lazy;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const TARGET_RATE: usize = 16_000;
const MAX_RECORD_SECS: usize = 60;
const MAX_SAMPLES: usize = TARGET_RATE * MAX_RECORD_SECS;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ShadowReady {
    pub ready: bool,
    pub has_mic: bool,
    pub has_model: bool,
    pub model_id: Option<String>,
    /// no_model | no_mic | mic_denied
    pub reason: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ShadowStopResult {
    pub heard: String,
    pub duration_sec: f64,
    pub recording_path: Option<String>,
}

struct ActiveRec {
    stop: Arc<AtomicBool>,
    samples: Arc<Mutex<Vec<f32>>>,
    handle: Option<JoinHandle<()>>,
}

static ACTIVE: Lazy<Mutex<Option<ActiveRec>>> = Lazy::new(Default::default);

pub fn last_recording_path(data: &Path) -> PathBuf {
    data.join("clips").join("_shadow_last.wav")
}

/// 选择适合短句跟读打分的已装本机 ASR 模型（兼顾英语精度与低延迟）。
fn pick_shadow_model(data: &Path) -> Option<(String, crate::asr::Resolved)> {
    let order = ["qwen3-asr", "small", "base", "large-v3-turbo", "tiny"];
    for id in order {
        if let Some(r) = crate::asr::resolve(data, id).filter(|r| r.path.is_file()) {
            return Some((id.to_string(), r));
        }
    }
    for m in crate::asr::MODELS {
        if let Some(r) = crate::asr::resolve(data, m.id).filter(|r| r.path.is_file()) {
            return Some((m.id.to_string(), r));
        }
    }
    None
}

/// 探测麦克风与本机 ASR 就绪态（不弹窗打扰用户，仅查询设备与已装模型）。
pub fn ready(data: &Path) -> ShadowReady {
    let model = pick_shadow_model(data);
    let has_model = model.is_some();
    let host = cpal::default_host();
    let has_mic = host.default_input_device().is_some();
    let reason = if !has_model {
        Some("no_model".into())
    } else if !has_mic {
        Some("no_mic".into())
    } else {
        None
    };
    ShadowReady {
        ready: has_model && has_mic,
        has_mic,
        has_model,
        model_id: model.map(|(id, _)| id),
        reason,
    }
}

/// 线性重采样任意采样率单声道帧到 16kHz（保留跨块相位，无爆音）。
struct Resampler {
    src_rate: f64,
    pos: f64,
    prev: f32,
    has_prev: bool,
}

impl Resampler {
    fn new(src_rate: u32) -> Self {
        Self {
            src_rate: src_rate.max(1) as f64,
            pos: 0.0,
            prev: 0.0,
            has_prev: false,
        }
    }

    fn push(&mut self, mono: &[f32], out: &mut Vec<f32>) {
        if mono.is_empty() || out.len() >= MAX_SAMPLES {
            return;
        }
        if (self.src_rate - TARGET_RATE as f64).abs() < 1.0 {
            let room = MAX_SAMPLES.saturating_sub(out.len());
            out.extend_from_slice(&mono[..mono.len().min(room)]);
            self.prev = *mono.last().unwrap_or(&0.0);
            self.has_prev = true;
            return;
        }
        let step = self.src_rate / TARGET_RATE as f64;
        let len = mono.len() as f64;
        while self.pos < len && out.len() < MAX_SAMPLES {
            let idx = self.pos.floor() as isize;
            let frac = (self.pos - idx as f64) as f32;
            let a = if idx < 0 {
                if self.has_prev { self.prev } else { mono[0] }
            } else {
                mono[idx as usize]
            };
            let b = mono[(idx + 1).clamp(0, mono.len() as isize - 1) as usize];
            out.push(a + (b - a) * frac);
            self.pos += step;
        }
        self.pos -= len;
        self.prev = *mono.last().unwrap_or(&0.0);
        self.has_prev = true;
    }
}

fn push_level(samples: &[f32], last_emit: &mut Instant, on_level: &(dyn Fn(f32) + Send + Sync)) {
    if last_emit.elapsed() < Duration::from_millis(75) || samples.is_empty() {
        return;
    }
    *last_emit = Instant::now();
    let sum_sq: f32 = samples.iter().map(|s| s * s).sum();
    let rms = (sum_sq / samples.len() as f32).sqrt();
    // 把人声常见 RMS（0.005..0.25）映射到易观察的 0..1 电平条
    let norm = ((rms * 6.0).clamp(0.0, 1.0)).powf(0.75);
    on_level(norm);
}

fn stop_active_inner() -> Vec<f32> {
    let rec = ACTIVE.lock().unwrap().take();
    let Some(mut rec) = rec else {
        return Vec::new();
    };
    rec.stop.store(true, Ordering::Relaxed);
    if let Some(h) = rec.handle.take() {
        let _ = h.join();
    }
    let samples = rec.samples.lock().unwrap().clone();
    samples
}

/// 开始录制本机默认麦克风；若权限被拒或无输入设备则返回可读错误（含 `MIC_DENIED` 标记便于前端引导）。
pub fn start_recording<F>(on_level: F) -> Result<()>
where
    F: Fn(f32) + Send + Sync + 'static,
{
    let _ = stop_active_inner();

    let stop = Arc::new(AtomicBool::new(false));
    let samples = Arc::new(Mutex::new(Vec::<f32>::with_capacity(TARGET_RATE * 10)));
    let (init_tx, init_rx) = std::sync::mpsc::channel::<Result<()>>();

    let stop_t = stop.clone();
    let samples_t = samples.clone();
    let on_level: Arc<dyn Fn(f32) + Send + Sync> = Arc::new(on_level);

    let handle = std::thread::spawn(move || {
        let host = cpal::default_host();
        let Some(device) = host.default_input_device() else {
            let _ = init_tx.send(Err(anyhow!("未检测到可用的麦克风设备")));
            return;
        };
        let cfg = match device.default_input_config() {
            Ok(c) => c,
            Err(err) => {
                let msg = err.to_string();
                let denied = msg.to_ascii_lowercase().contains("permission")
                    || msg.to_ascii_lowercase().contains("denied")
                    || msg.to_ascii_lowercase().contains("unauthorized");
                let _ = init_tx.send(Err(anyhow!(if denied {
                    format!("MIC_DENIED: 麦克风权限未开启（{msg}）")
                } else {
                    format!("无法访问麦克风：{msg}")
                })));
                return;
            }
        };

        let channels = cfg.channels().max(1) as usize;
        let sample_rate = cfg.sample_rate().0;
        let sample_format = cfg.sample_format();
        let stream_cfg: cpal::StreamConfig = cfg.into();

        let err_fn = |err| {
            eprintln!("Subpodcast: shadow mic stream error: {err}");
        };

        let resampler = Arc::new(Mutex::new(Resampler::new(sample_rate)));
        let last_emit = Arc::new(Mutex::new(Instant::now() - Duration::from_secs(1)));

        let stream_res = match sample_format {
            cpal::SampleFormat::F32 => {
                let out = samples_t.clone();
                let rs = resampler.clone();
                let le = last_emit.clone();
                let cb = on_level.clone();
                device.build_input_stream(
                    &stream_cfg,
                    move |data: &[f32], _| {
                        let mut mono = Vec::with_capacity(data.len() / channels + 1);
                        for frame in data.chunks(channels) {
                            mono.push(frame.iter().sum::<f32>() / channels as f32);
                        }
                        if let Ok(mut le_g) = le.lock() {
                            push_level(&mono, &mut le_g, cb.as_ref());
                        }
                        if let (Ok(mut rs_g), Ok(mut out_g)) = (rs.lock(), out.lock()) {
                            rs_g.push(&mono, &mut out_g);
                        }
                    },
                    err_fn,
                    None,
                )
            }
            cpal::SampleFormat::I16 => {
                let out = samples_t.clone();
                let rs = resampler.clone();
                let le = last_emit.clone();
                let cb = on_level.clone();
                device.build_input_stream(
                    &stream_cfg,
                    move |data: &[i16], _| {
                        let mut mono = Vec::with_capacity(data.len() / channels + 1);
                        for frame in data.chunks(channels) {
                            let avg = frame.iter().map(|&v| v as f32 / 32768.0).sum::<f32>()
                                / channels as f32;
                            mono.push(avg);
                        }
                        if let Ok(mut le_g) = le.lock() {
                            push_level(&mono, &mut le_g, cb.as_ref());
                        }
                        if let (Ok(mut rs_g), Ok(mut out_g)) = (rs.lock(), out.lock()) {
                            rs_g.push(&mono, &mut out_g);
                        }
                    },
                    err_fn,
                    None,
                )
            }
            cpal::SampleFormat::U16 => {
                let out = samples_t.clone();
                let rs = resampler.clone();
                let le = last_emit.clone();
                let cb = on_level.clone();
                device.build_input_stream(
                    &stream_cfg,
                    move |data: &[u16], _| {
                        let mut mono = Vec::with_capacity(data.len() / channels + 1);
                        for frame in data.chunks(channels) {
                            let avg = frame
                                .iter()
                                .map(|&v| (v as f32 - 32768.0) / 32768.0)
                                .sum::<f32>()
                                / channels as f32;
                            mono.push(avg);
                        }
                        if let Ok(mut le_g) = le.lock() {
                            push_level(&mono, &mut le_g, cb.as_ref());
                        }
                        if let (Ok(mut rs_g), Ok(mut out_g)) = (rs.lock(), out.lock()) {
                            rs_g.push(&mono, &mut out_g);
                        }
                    },
                    err_fn,
                    None,
                )
            }
            other => {
                let _ = init_tx.send(Err(anyhow!("暂不支持的麦克风采样格式：{other:?}")));
                return;
            }
        };

        let stream = match stream_res {
            Ok(s) => s,
            Err(err) => {
                let msg = err.to_string();
                let denied = msg.to_ascii_lowercase().contains("permission")
                    || msg.to_ascii_lowercase().contains("denied");
                let _ = init_tx.send(Err(anyhow!(if denied {
                    format!("MIC_DENIED: 麦克风权限未开启（{msg}）")
                } else {
                    format!("无法启动麦克风录音：{msg}")
                })));
                return;
            }
        };

        if let Err(err) = stream.play() {
            let _ = init_tx.send(Err(anyhow!("无法开始录音：{err}")));
            return;
        }
        let _ = init_tx.send(Ok(()));

        let began = Instant::now();
        while !stop_t.load(Ordering::Relaxed) && began.elapsed() < Duration::from_secs(MAX_RECORD_SECS as u64) {
            std::thread::sleep(Duration::from_millis(30));
        }
        drop(stream);
    });

    match init_rx.recv_timeout(Duration::from_secs(4)) {
        Ok(Ok(())) => {
            *ACTIVE.lock().unwrap() = Some(ActiveRec {
                stop,
                samples,
                handle: Some(handle),
            });
            Ok(())
        }
        Ok(Err(err)) => {
            stop.store(true, Ordering::Relaxed);
            let _ = handle.join();
            Err(err)
        }
        Err(_) => {
            stop.store(true, Ordering::Relaxed);
            bail!("打开麦克风超时，请检查系统麦克风权限")
        }
    }
}

/// 停止录音、落盘 WAV 并运行本机 ASR 转写，返回识别文本与录音路径。
pub async fn stop_and_transcribe(data: &Path, language: Option<&str>) -> Result<ShadowStopResult> {
    let samples = tokio::task::spawn_blocking(stop_active_inner)
        .await
        .context("停止录音失败")?;
    let duration_sec = samples.len() as f64 / TARGET_RATE as f64;
    if samples.len() < TARGET_RATE / 4 {
        return Ok(ShadowStopResult {
            heard: String::new(),
            duration_sec,
            recording_path: None,
        });
    }

    let wav_path = last_recording_path(data);
    if let Some(parent) = wav_path.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let wav_clone = wav_path.clone();
    let samples_clone = samples.clone();
    tokio::task::spawn_blocking(move || crate::asr::write_wav(&wav_clone, &samples_clone))
        .await??;

    let Some((_, model)) = pick_shadow_model(data) else {
        bail!("未安装本机语音识别模型，请先在「设置 → 语音识别」下载");
    };
    let lang = language
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("en");
    let cancel = Arc::new(AtomicBool::new(false));

    let segs = if model.engine == "qwen3" {
        let bin = crate::asr::ensure_crispasr(data, &cancel, |_, _| {}).await?;
        crate::asr::run_crispasr(&bin, &model.path, &wav_path, lang, cancel, |_| {}).await?
    } else {
        crate::asr::run_whisper_worker(&wav_path, &model.path, lang, cancel, |_| {})
            .await?
            .segments
    };

    let heard = segs
        .into_iter()
        .map(|s| s.text.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");

    Ok(ShadowStopResult {
        heard,
        duration_sec,
        recording_path: Some(wav_path.to_string_lossy().into_owned()),
    })
}

pub fn clear_recording(data: &Path) {
    let _ = stop_active_inner();
    let _ = std::fs::remove_file(last_recording_path(data));
}

pub fn open_mic_settings() -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")
            .spawn()
            .context("无法打开系统隐私设置")?;
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", "ms-settings:privacy-microphone"])
            .spawn()
            .context("无法打开系统麦克风设置")?;
        return Ok(());
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        bail!("请在系统声音设置中允许麦克风权限")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resampler_preserves_duration_from_48k_to_16k() {
        let mut rs = Resampler::new(48_000);
        let input: Vec<f32> = (0..48_000).map(|i| (i as f32 / 48_000.0).sin()).collect();
        let mut out = Vec::new();
        rs.push(&input, &mut out);
        assert!((out.len() as i32 - 16_000).abs() <= 2, "got {}", out.len());
    }
}
