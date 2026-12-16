/**
 * [INPUT]: cpal 麦克风采集、asr（resolve / write_wav / encode_wav_bytes / run_crispasr / run_whisper_worker）、secrets、net、应用设置 JSON
 * [OUTPUT]: ShadowReady / ShadowStatus / ShadowStopResult；status / ready / start_recording / stop_and_transcribe / clear_recording / last_recording_path / open_mic_settings
 * [POS]: 英语跟读录音与打分后端：优先按用户所选引擎工作；未安装本机模型时自动接入已配置的云端语音识别（DeepSeek 等），停止后单次识别返回口语文本
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use anyhow::{anyhow, bail, Context, Result};
use base64::Engine;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use once_cell::sync::Lazy;
use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const TARGET_RATE: usize = 16_000;
const MAX_RECORD_SECS: usize = 60;
const MAX_SAMPLES: usize = TARGET_RATE * MAX_RECORD_SECS;

/// 云端跟读自动兜底顺序（仅在存在有效 API Key 时启用，绝不自动兜底无需 Key 的 local-server）。
const CLOUD_FALLBACK_ORDER: &[&str] = &[
    "deepseek",
    "doubao",
    "groq",
    "openai",
    "siliconflow",
    "glm",
    "stepfun",
];

static CRISPASR_INSTALL_LOCK: Lazy<tokio::sync::Mutex<()>> =
    Lazy::new(|| tokio::sync::Mutex::new(()));

#[derive(Clone, Debug)]
pub struct CloudAsrSpec {
    pub id: String,
    pub name: String,
    pub protocol: String,
    pub base_url: String,
    pub model: String,
    pub needs_key: bool,
}

pub enum ShadowBackend {
    Local(String, crate::asr::Resolved),
    Cloud(CloudAsrSpec),
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShadowStatus {
    /// "local" | "cloud" | "none"
    pub kind: &'static str,
    pub id: Option<String>,
    pub name: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ShadowReady {
    pub ready: bool,
    pub has_mic: bool,
    pub has_model: bool,
    pub model_id: Option<String>,
    /// "local" | "cloud" | "none"
    pub backend_kind: &'static str,
    pub backend_id: Option<String>,
    pub backend_name: Option<String>,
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

/// 内置云端 ASR 默认参数：即便用户只在 AI Provider 填了 DeepSeek Key、未曾打开语音识别设置页，也可直接生效。
fn builtin_cloud_preset(id: &str) -> Option<CloudAsrSpec> {
    let (name, protocol, base_url, model, needs_key) = match id {
        "deepseek" => ("DeepSeek", "deepseek", "https://api.deepseek.com", "asr", true),
        "doubao" => ("豆包语音", "doubao", "https://openspeech.bytedance.com/api/v3", "bigmodel", true),
        "groq" => ("Groq", "openai", "https://api.groq.com/openai/v1", "whisper-large-v3-turbo", true),
        "openai" => ("OpenAI", "openai", "https://api.openai.com/v1", "gpt-4o-mini-transcribe", true),
        "siliconflow" => ("硅基流动", "openai", "https://api.siliconflow.cn/v1", "Qwen/Qwen3-ASR-1.7B", true),
        "glm" => ("智谱 GLM-ASR", "openai", "https://open.bigmodel.cn/api/paas/v4", "glm-asr-2512", true),
        "stepfun" => ("阶跃星辰", "openai", "https://api.stepfun.com/v1", "step-asr", true),
        "local-server" => ("本机识别服务", "openai", "http://127.0.0.1:8765/v1", "whisper-1", false),
        _ => return None,
    };
    Some(CloudAsrSpec {
        id: id.to_string(),
        name: name.to_string(),
        protocol: protocol.to_string(),
        base_url: base_url.to_string(),
        model: model.to_string(),
        needs_key,
    })
}

fn cloud_spec_from_settings(settings: &Value, id: &str) -> Option<CloudAsrSpec> {
    let base = builtin_cloud_preset(id);
    let obj = settings.get("cloudAsr").and_then(|m| m.get(id)).filter(|v| v.is_object());
    match (obj, base) {
        (Some(o), Some(mut def)) => {
            if let Some(u) = o.get("baseUrl").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                def.base_url = u.to_string();
            }
            if let Some(m) = o.get("model").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                def.model = m.to_string();
            }
            if let Some(n) = o.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                def.name = n.to_string();
            }
            if let Some(nk) = o.get("needsKey").and_then(Value::as_bool) {
                def.needs_key = nk;
            }
            // Subpodcast 前端里 DeepSeek protocol 记为 "openai"，此处按 id 归一化协议
            if id == "deepseek" {
                def.protocol = "deepseek".to_string();
            } else if id == "doubao" {
                def.protocol = "doubao".to_string();
            } else if let Some(p) = o.get("protocol").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                def.protocol = p.to_string();
            }
            Some(def)
        }
        (Some(o), None) => {
            let base_url = o.get("baseUrl").and_then(Value::as_str).map(str::trim).unwrap_or("");
            if base_url.is_empty() {
                return None;
            }
            Some(CloudAsrSpec {
                id: id.to_string(),
                name: o.get("name").and_then(Value::as_str).unwrap_or(id).to_string(),
                protocol: o.get("protocol").and_then(Value::as_str).unwrap_or("openai").to_string(),
                base_url: base_url.to_string(),
                model: o.get("model").and_then(Value::as_str).unwrap_or("").to_string(),
                needs_key: o.get("needsKey").and_then(Value::as_bool).unwrap_or(true),
            })
        }
        (None, Some(def)) => Some(def),
        (None, None) => None,
    }
}

/// 解析云端 ASR 服务 API Key；DeepSeek 自动回落共用 AI Provider 里的 `deepseek` Key。
pub fn resolve_cloud_api_key(cfg: &CloudAsrSpec) -> Option<String> {
    crate::secrets::get_key(&format!("asr.{}", cfg.id))
        .ok()
        .flatten()
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
        .or_else(|| {
            (cfg.id == "deepseek" || cfg.protocol == "deepseek")
                .then(|| {
                    crate::secrets::get_key("deepseek")
                        .ok()
                        .flatten()
                        .map(|k| k.trim().to_string())
                        .filter(|k| !k.is_empty())
                })
                .flatten()
        })
}

/// 选择适合短句跟读打分的已装本机 ASR 模型（先尝试设置选定模型，再按推荐顺序兜底）。
fn pick_local_model(data: &Path, wanted: &str) -> Option<(String, crate::asr::Resolved)> {
    let usable = |r: &crate::asr::Resolved| {
        r.path.is_file() && (r.engine != "qwen3" || crate::asr::crispasr_supported())
    };
    let mut order: Vec<String> = Vec::new();
    if !wanted.trim().is_empty() {
        order.push(wanted.trim().to_string());
    }
    for id in ["qwen3-asr", "small", "base", "large-v3-turbo", "tiny"] {
        if !order.iter().any(|x| x == id) {
            order.push(id.to_string());
        }
    }
    for m in crate::asr::MODELS {
        if !order.iter().any(|x| x == m.id) {
            order.push(m.id.to_string());
        }
    }
    for id in order {
        if let Some(r) = crate::asr::resolve(data, &id).filter(usable) {
            return Some((id, r));
        }
    }
    None
}

fn resolve_backend_with(
    settings: &Value,
    wanted_model: Option<&str>,
    pick_local: impl Fn(&str) -> Option<(String, crate::asr::Resolved)>,
    has_key: impl Fn(&CloudAsrSpec) -> bool,
) -> Option<ShadowBackend> {
    let asr_engine = settings
        .get("asrEngine")
        .and_then(Value::as_str)
        .unwrap_or("local");
    let effective_model = wanted_model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| settings.get("asrModel").and_then(Value::as_str))
        .unwrap_or("qwen3-asr");

    let cloud_ready = |id: &str, explicit: bool| -> Option<CloudAsrSpec> {
        let cfg = cloud_spec_from_settings(settings, id)?;
        if cfg.base_url.trim().is_empty() {
            return None;
        }
        let ok = if cfg.needs_key { has_key(&cfg) } else { explicit };
        ok.then_some(cfg)
    };

    if asr_engine != "local" {
        return cloud_ready(asr_engine, true)
            .map(ShadowBackend::Cloud)
            .or_else(|| pick_local(effective_model).map(|(id, r)| ShadowBackend::Local(id, r)))
            .or_else(|| {
                CLOUD_FALLBACK_ORDER
                    .iter()
                    .find_map(|id| cloud_ready(id, false))
                    .map(ShadowBackend::Cloud)
            });
    }

    pick_local(effective_model)
        .map(|(id, r)| ShadowBackend::Local(id, r))
        .or_else(|| {
            CLOUD_FALLBACK_ORDER
                .iter()
                .find_map(|id| cloud_ready(id, false))
                .map(ShadowBackend::Cloud)
        })
}

pub fn resolve_backend(
    data: &Path,
    settings_json: Option<&str>,
    wanted_model: Option<&str>,
) -> Option<ShadowBackend> {
    let settings = settings_json
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .unwrap_or_else(|| json!({}));
    resolve_backend_with(
        &settings,
        wanted_model,
        |wanted| pick_local_model(data, wanted),
        |cfg| resolve_cloud_api_key(cfg).is_some(),
    )
}

fn status_from_backend(backend: Option<&ShadowBackend>) -> ShadowStatus {
    match backend {
        Some(ShadowBackend::Local(id, _)) => ShadowStatus {
            kind: "local",
            id: Some(id.clone()),
            name: None,
        },
        Some(ShadowBackend::Cloud(c)) => ShadowStatus {
            kind: "cloud",
            id: Some(c.id.clone()),
            name: Some(c.name.clone()),
        },
        None => ShadowStatus {
            kind: "none",
            id: None,
            name: None,
        },
    }
}

pub fn status(data: &Path, settings_json: Option<&str>, wanted_model: Option<&str>) -> ShadowStatus {
    status_from_backend(resolve_backend(data, settings_json, wanted_model).as_ref())
}

/// 探测麦克风与跟读打分引擎就绪态（兼容本机模型与已配置云端 ASR，不弹窗打扰用户）。
pub fn ready(data: &Path, settings_json: Option<&str>, wanted_model: Option<&str>) -> ShadowReady {
    let st = status(data, settings_json, wanted_model);
    let has_model = st.kind != "none";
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
        model_id: st.id.clone(),
        backend_kind: st.kind,
        backend_id: st.id,
        backend_name: st.name,
        reason,
    }
}

/// 单句云端语音识别（DeepSeek / 豆包 / OpenAI 兼容），停顿结束后调用一次，最多重试一次。
pub async fn recognize_cloud_utterance(
    cfg: &CloudAsrSpec,
    samples: &[f32],
    language: &str,
) -> Result<String> {
    let key = resolve_cloud_api_key(cfg).unwrap_or_default();
    if cfg.needs_key && key.is_empty() {
        return Err(anyhow!("请先在设置里填写这个识别服务的 API Key"));
    }
    let wav = crate::asr::encode_wav_bytes(samples);
    let base = cfg.base_url.trim().trim_end_matches('/');
    let mut last = String::new();

    for attempt in 0..2 {
        let res = if cfg.protocol == "deepseek" || cfg.id == "deepseek" {
            let root = base.trim_end_matches("/v1");
            let part = reqwest::multipart::Part::bytes(wav.clone())
                .file_name("input.wav")
                .mime_str("audio/wav")?;
            let req = crate::net::client()
                .post(format!("{root}/v1/tools/asr"))
                .multipart(reqwest::multipart::Form::new().part("file", part))
                .timeout(Duration::from_secs(25));
            (if key.is_empty() { req } else { req.bearer_auth(&key) })
                .send()
                .await
        } else if cfg.protocol == "doubao" {
            let audio_b64 = base64::engine::general_purpose::STANDARD.encode(&wav);
            let mut req = crate::net::client()
                .post(format!("{base}/auc/bigmodel/recognize/flash"))
                .header("X-Api-Resource-Id", "volc.bigasr.auc_turbo")
                .header("X-Api-Request-Id", uuid::Uuid::new_v4().to_string())
                .header("X-Api-Sequence", "-1")
                .json(&json!({
                    "user": { "uid": "subpodcast" },
                    "audio": { "data": audio_b64 },
                    "request": {
                        "model_name": if cfg.model.is_empty() { "bigmodel" } else { cfg.model.as_str() },
                        "enable_itn": true,
                        "enable_punc": true,
                        "show_utterances": true
                    }
                }))
                .timeout(Duration::from_secs(25));
            if !key.is_empty() {
                req = req.header("X-Api-Key", &key);
            }
            req.send().await
        } else {
            let part = reqwest::multipart::Part::bytes(wav.clone())
                .file_name("chunk.wav")
                .mime_str("audio/wav")?;
            let mut form = reqwest::multipart::Form::new().text("model", cfg.model.clone());
            if cfg.id != "siliconflow" {
                form = form.text("response_format", "json");
                if language != "auto" && !language.trim().is_empty() {
                    form = form.text("language", language.to_string());
                }
            }
            let req = crate::net::client()
                .post(format!("{base}/audio/transcriptions"))
                .multipart(form.part("file", part))
                .timeout(Duration::from_secs(25));
            (if key.is_empty() { req } else { req.bearer_auth(&key) })
                .send()
                .await
        };

        match res {
            Err(err) => {
                last = err.to_string();
            }
            Ok(resp) => {
                let status = resp.status();
                let api_code = resp
                    .headers()
                    .get("X-Api-Status-Code")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                let api_msg = resp
                    .headers()
                    .get("X-Api-Message")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                let body = resp.text().await.unwrap_or_default();
                if !status.is_success() {
                    let detail: String = body.chars().take(200).collect();
                    if matches!(status.as_u16(), 401 | 403) {
                        return Err(anyhow!("识别服务拒绝了请求：Key 无效或没有权限（{detail}）"));
                    }
                    if status.is_client_error() && status.as_u16() != 429 {
                        return Err(anyhow!("识别服务出错（{status}）：{detail}"));
                    }
                    last = format!("{status} {detail}");
                } else if cfg.protocol == "deepseek" || cfg.id == "deepseek" {
                    let v: Value = serde_json::from_str(&body)
                        .map_err(|_| anyhow!("DeepSeek 返回了无法解析的结果"))?;
                    if let Some(err) = v.get("error") {
                        return Err(anyhow!(
                            "DeepSeek 识别失败：{}",
                            err["message"].as_str().unwrap_or(&err.to_string())
                        ));
                    }
                    return Ok(v["text"].as_str().unwrap_or("").trim().to_string());
                } else if cfg.protocol == "doubao" {
                    if api_code == "20000003" {
                        return Ok(String::new());
                    }
                    if !api_code.is_empty() && api_code != "20000000" {
                        if api_code.starts_with("55") {
                            last = format!("{api_code} {api_msg}");
                        } else {
                            return Err(anyhow!("豆包识别失败（{api_code}）：{api_msg}"));
                        }
                    } else {
                        let v: Value = serde_json::from_str(&body)
                            .map_err(|_| anyhow!("豆包返回了无法解析的结果"))?;
                        let utts = v["result"]["utterances"].as_array().cloned().unwrap_or_default();
                        let text = if !utts.is_empty() {
                            utts.iter()
                                .filter_map(|u| u["text"].as_str().map(str::trim).filter(|s| !s.is_empty()))
                                .collect::<Vec<_>>()
                                .join(" ")
                        } else {
                            v["result"]["text"].as_str().unwrap_or("").trim().to_string()
                        };
                        return Ok(text);
                    }
                } else {
                    let v: Value = serde_json::from_str(&body)
                        .map_err(|_| anyhow!("识别服务返回了无法解析的结果"))?;
                    if let Some(t) = v["text"].as_str() {
                        return Ok(t.trim().to_string());
                    }
                    let text = v["segments"]
                        .as_array()
                        .map(|segs| {
                            segs.iter()
                                .filter_map(|s| s["text"].as_str().map(str::trim).filter(|t| !t.is_empty()))
                                .collect::<Vec<_>>()
                                .join(" ")
                        })
                        .unwrap_or_default();
                    return Ok(text);
                }
            }
        }
        if attempt == 0 {
            tokio::time::sleep(Duration::from_millis(400)).await;
        }
    }
    Err(anyhow!("连接识别服务失败：{last}"))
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
                let (out, rs, le, cb) = (samples_t.clone(), resampler.clone(), last_emit.clone(), on_level.clone());
                device.build_input_stream(
                    &stream_cfg,
                    move |data: &[f32], _| {
                        let mut mono = Vec::with_capacity(data.len() / channels + 1);
                        for frame in data.chunks(channels) {
                            mono.push(frame.iter().sum::<f32>() / channels as f32);
                        }
                        if let Ok(mut le_g) = le.lock() { push_level(&mono, &mut le_g, cb.as_ref()); }
                        if let (Ok(mut rs_g), Ok(mut out_g)) = (rs.lock(), out.lock()) { rs_g.push(&mono, &mut out_g); }
                    },
                    err_fn,
                    None,
                )
            }
            cpal::SampleFormat::I16 => {
                let (out, rs, le, cb) = (samples_t.clone(), resampler.clone(), last_emit.clone(), on_level.clone());
                device.build_input_stream(
                    &stream_cfg,
                    move |data: &[i16], _| {
                        let mut mono = Vec::with_capacity(data.len() / channels + 1);
                        for frame in data.chunks(channels) {
                            let avg = frame.iter().map(|&v| v as f32 / 32768.0).sum::<f32>() / channels as f32;
                            mono.push(avg);
                        }
                        if let Ok(mut le_g) = le.lock() { push_level(&mono, &mut le_g, cb.as_ref()); }
                        if let (Ok(mut rs_g), Ok(mut out_g)) = (rs.lock(), out.lock()) { rs_g.push(&mono, &mut out_g); }
                    },
                    err_fn,
                    None,
                )
            }
            cpal::SampleFormat::I32 => {
                let (out, rs, le, cb) = (samples_t.clone(), resampler.clone(), last_emit.clone(), on_level.clone());
                device.build_input_stream(
                    &stream_cfg,
                    move |data: &[i32], _| {
                        let mut mono = Vec::with_capacity(data.len() / channels + 1);
                        for frame in data.chunks(channels) {
                            let avg = frame.iter().map(|&v| v as f32 / 2_147_483_648.0).sum::<f32>() / channels as f32;
                            mono.push(avg);
                        }
                        if let Ok(mut le_g) = le.lock() { push_level(&mono, &mut le_g, cb.as_ref()); }
                        if let (Ok(mut rs_g), Ok(mut out_g)) = (rs.lock(), out.lock()) { rs_g.push(&mono, &mut out_g); }
                    },
                    err_fn,
                    None,
                )
            }
            cpal::SampleFormat::U16 => {
                let (out, rs, le, cb) = (samples_t.clone(), resampler.clone(), last_emit.clone(), on_level.clone());
                device.build_input_stream(
                    &stream_cfg,
                    move |data: &[u16], _| {
                        let mut mono = Vec::with_capacity(data.len() / channels + 1);
                        for frame in data.chunks(channels) {
                            let avg = frame.iter().map(|&v| (v as f32 - 32768.0) / 32768.0).sum::<f32>() / channels as f32;
                            mono.push(avg);
                        }
                        if let Ok(mut le_g) = le.lock() { push_level(&mono, &mut le_g, cb.as_ref()); }
                        if let (Ok(mut rs_g), Ok(mut out_g)) = (rs.lock(), out.lock()) { rs_g.push(&mono, &mut out_g); }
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
        while !stop_t.load(Ordering::Relaxed)
            && began.elapsed() < Duration::from_secs(MAX_RECORD_SECS as u64)
        {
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

/// 停止录音、落盘 WAV 并运行本机或已配置云端 ASR 转写，返回识别文本与录音路径。
pub async fn stop_and_transcribe(
    data: &Path,
    settings_json: Option<&str>,
    language: Option<&str>,
) -> Result<ShadowStopResult> {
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

    let Some(backend) = resolve_backend(data, settings_json, None) else {
        bail!("先在「语音识别」里下载本机模型，或配置 DeepSeek 等云端 API Key，即可跟读打分");
    };
    let lang = language
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("en");

    let heard = match backend {
        ShadowBackend::Cloud(cfg) => recognize_cloud_utterance(&cfg, &samples, lang).await?,
        ShadowBackend::Local(_, model) => {
            let cancel = Arc::new(AtomicBool::new(false));
            let segs = if model.engine == "qwen3" {
                let bin = match crate::asr::find_crispasr(data) {
                    Some(p) => p,
                    None => {
                        let _g = CRISPASR_INSTALL_LOCK.lock().await;
                        match crate::asr::find_crispasr(data) {
                            Some(p) => p,
                            None => crate::asr::ensure_crispasr(data, &cancel, |_, _| {}).await?,
                        }
                    }
                };
                crate::asr::run_crispasr(&bin, &model.path, &wav_path, lang, cancel, |_| {}).await?
            } else {
                crate::asr::run_whisper_worker(&wav_path, &model.path, lang, cancel, |_| {})
                    .await?
                    .segments
            };
            segs.into_iter()
                .map(|s| s.text.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ")
        }
    };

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
        use std::os::windows::process::CommandExt;
        std::process::Command::new("cmd")
            .args(["/C", "start", "", "ms-settings:privacy-microphone"])
            .creation_flags(0x08000000)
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

    #[test]
    fn resolves_local_and_cloud_shadow_backends() {
        let empty = json!({ "asrEngine": "local", "asrModel": "qwen3-asr" });
        let no_local = |_: &str| None;
        let has_base_local = |_: &str| {
            Some((
                "base".to_string(),
                crate::asr::Resolved {
                    id: "base".to_string(),
                    engine: "whisper",
                    path: PathBuf::from("/tmp/ggml-base.bin"),
                },
            ))
        };

        // 1. 无本机模型、无 Key -> none（不可自动挑中无需 Key 的 local-server）
        let none = resolve_backend_with(&empty, Some("qwen3-asr"), no_local, |_| false);
        assert_eq!(status_from_backend(none.as_ref()).kind, "none");

        // 2. 无本机模型，配置了 DeepSeek Key -> 自动回退到 Cloud(deepseek)
        let ds_fb = resolve_backend_with(&empty, Some("qwen3-asr"), no_local, |cfg| cfg.id == "deepseek");
        assert_eq!(
            status_from_backend(ds_fb.as_ref()),
            ShadowStatus {
                kind: "cloud",
                id: Some("deepseek".into()),
                name: Some("DeepSeek".into()),
            }
        );

        // 3. 显式选择 deepseek -> Cloud(deepseek)
        let ds_explicit = json!({ "asrEngine": "deepseek", "asrModel": "asr" });
        let ds = resolve_backend_with(&ds_explicit, None, has_base_local, |cfg| cfg.id == "deepseek");
        assert_eq!(
            status_from_backend(ds.as_ref()),
            ShadowStatus {
                kind: "cloud",
                id: Some("deepseek".into()),
                name: Some("DeepSeek".into()),
            }
        );

        // 4. 显式选择 local-server（needsKey=false）-> Cloud(local-server)
        let local_srv = json!({ "asrEngine": "local-server" });
        let ls = resolve_backend_with(&local_srv, None, no_local, |_| false);
        assert_eq!(
            status_from_backend(ls.as_ref()),
            ShadowStatus {
                kind: "cloud",
                id: Some("local-server".into()),
                name: Some("本机识别服务".into()),
            }
        );

        // 5. 已装本机模型 + asrEngine="local" + DeepSeek Key -> 优先本机
        let local_pref =
            resolve_backend_with(&empty, Some("qwen3-asr"), has_base_local, |cfg| cfg.id == "deepseek");
        assert_eq!(
            status_from_backend(local_pref.as_ref()),
            ShadowStatus {
                kind: "local",
                id: Some("base".into()),
                name: None,
            }
        );
    }

    #[tokio::test]
    async fn recognize_cloud_utterance_deepseek_posts_wav() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let base_url = format!("http://{}", server.server_addr());
        let (tx, rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let mut req = server
                .recv_timeout(Duration::from_secs(15))
                .unwrap()
                .expect("request");
            assert_eq!(req.url(), "/v1/tools/asr");
            let mut body = Vec::new();
            req.as_reader().read_to_end(&mut body).unwrap();
            req.respond(tiny_http::Response::from_string(r#"{"text":"Hello shadowing."}"#))
                .unwrap();
            tx.send(String::from_utf8_lossy(&body).into_owned()).unwrap();
        });
        let cfg = CloudAsrSpec {
            id: "deepseek".into(),
            name: "DeepSeek".into(),
            protocol: "deepseek".into(),
            base_url,
            model: "asr".into(),
            needs_key: false,
        };
        let text = recognize_cloud_utterance(&cfg, &[0.0; 160], "en").await.unwrap();
        let body = rx.recv_timeout(Duration::from_secs(15)).unwrap();
        worker.join().unwrap();
        assert_eq!(text, "Hello shadowing.");
        assert!(body.contains("filename=\"input.wav\""));
        assert!(body.contains("RIFF"));
    }
}
