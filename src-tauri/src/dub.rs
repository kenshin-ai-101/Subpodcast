//! [INPUT]: crate::extract_episode_clip 原句音频、asr::{decode_16k_mono, encode_wav_bytes}、secrets、net::client、speech::duration
//! [OUTPUT]: DubRequest / DubResult；cache_dir / clear_cache / line / test
//! [POS]: AI 中文配音后端（火山方舟 Seed-Audio 1.5 TA2A）：按原句提取参考音色生成中文配音 MP3 并按 SHA-256 缓存
//! [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md

use crate::{asr, net, secrets, speech};
use anyhow::{anyhow, Result};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

pub const ARK_ENDPOINT: &str = "https://ark.cn-beijing.volces.com/api/v3/contents/generations";
pub const DEFAULT_MODEL: &str = "doubao-seed-audio-1-5-261128";
const REF_MIN_SEC: f64 = 2.1;
const REF_MAX_SEC: f64 = 29.0;
const CLIP_MARGIN_SEC: f64 = 0.12;
const CACHE_LIMIT_BYTES: u64 = 500 * 1024 * 1024;

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DubRequest {
    pub episode_id: String,
    pub start: f64,
    pub end: f64,
    pub prompt: String,
    #[serde(default)]
    pub model: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DubResult {
    pub path: String,
    pub seconds: f64,
}

pub fn cache_dir(data: &Path) -> PathBuf {
    data.join("dub-cache")
}

pub fn clear_cache(data: &Path) -> Result<()> {
    let dir = cache_dir(data);
    if dir.exists() {
        std::fs::remove_dir_all(&dir)?;
    }
    Ok(())
}

fn resolve_ark_key() -> Result<String> {
    for account in ["dub.ark", "doubao"] {
        if let Ok(Some(val)) = secrets::get_key(account) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Ok(trimmed.to_string());
            }
        }
    }
    Err(anyhow!("请先在「设置 › AI 配音」填写火山方舟 API Key"))
}

fn resolve_model(model: &Option<String>) -> String {
    model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_MODEL)
        .to_string()
}

fn map_ark_error(status: u16, body: &str) -> anyhow::Error {
    let parsed: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let code = parsed["error"]["code"].as_str().unwrap_or_default();
    let msg = parsed["error"]["message"]
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| body.chars().take(180).collect());
    match code {
        "ModelNotOpen" => {
            anyhow!("火山方舟账号尚未开通 Seed-Audio 模型：请到「设置 › AI 配音」点「去开通」")
        }
        "AuthenticationError" => {
            anyhow!("火山方舟拒绝了该 API Key：AI 配音需使用方舟 API Key，而非豆包语音 Key")
        }
        "InvalidEndpointOrModel.NotFound" => {
            anyhow!("找不到该模型或接入点，请检查「设置 › AI 配音」里的模型 ID")
        }
        _ if status == 429 => anyhow!("AI 配音请求太频繁或额度不足（{msg}）"),
        _ => anyhow!("AI 配音失败（HTTP {status}）：{msg}"),
    }
}

fn prune_cache(dir: &Path, keep: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<(SystemTime, u64, PathBuf)> = rd
        .flatten()
        .filter_map(|ent| {
            let meta = ent.metadata().ok()?;
            meta.is_file().then(|| {
                (
                    meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                    meta.len(),
                    ent.path(),
                )
            })
        })
        .collect();
    let mut total: u64 = entries.iter().map(|(_, sz, _)| *sz).sum();
    if total <= CACHE_LIMIT_BYTES {
        return;
    }
    entries.sort_unstable_by_key(|(ts, _, _)| *ts);
    for (_, sz, path) in entries {
        if total <= CACHE_LIMIT_BYTES {
            break;
        }
        if path != keep && std::fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(sz);
        }
    }
}

async fn request_ark_mp3(model: &str, content: Value) -> Result<Vec<u8>> {
    let api_key = resolve_ark_key()?;
    let payload = json!({
        "model": model,
        "content": content,
        "output_format": "mp3",
        "audio_config": { "sample_rate": 24000 }
    });
    let resp = net::client()
        .post(ARK_ENDPOINT)
        .bearer_auth(api_key)
        .json(&payload)
        .timeout(Duration::from_secs(300))
        .send()
        .await
        .map_err(net::describe)?;
    let status = resp.status().as_u16();
    let body = resp.text().await.map_err(net::describe)?;
    if status != 200 {
        return Err(map_ark_error(status, &body));
    }
    let v: Value = serde_json::from_str(&body)?;
    let audio_url = v["content"]["audios"][0]["url"]
        .as_str()
        .filter(|u| !u.is_empty())
        .ok_or_else(|| anyhow!("AI 配音未返回音频链接"))?;
    let dl = net::client()
        .get(audio_url)
        .timeout(Duration::from_secs(120))
        .send()
        .await
        .map_err(net::describe)?;
    let dl_status = dl.status().as_u16();
    if dl_status != 200 {
        return Err(anyhow!("下载配音音频失败（HTTP {dl_status}）"));
    }
    Ok(dl.bytes().await.map_err(net::describe)?.to_vec())
}

fn store_mp3(data: &Path, stem: &str, bytes: &[u8]) -> Result<DubResult> {
    let dir = cache_dir(data);
    std::fs::create_dir_all(&dir)?;
    let target = dir.join(format!("{stem}.mp3"));
    let tmp = dir.join(format!(".{stem}-{}.tmp", uuid::Uuid::new_v4().simple()));
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, &target)?;
    prune_cache(&dir, &target);
    let seconds = speech::duration(&target).unwrap_or(0.0);
    Ok(DubResult {
        path: target.to_string_lossy().into_owned(),
        seconds,
    })
}

async fn build_reference_data_url(
    data: &Path,
    db: &Mutex<rusqlite::Connection>,
    req: &DubRequest,
) -> Result<String> {
    // extract_episode_clip 会向前扩 0.25s、向后扩 0.35s；长句先收窄避免串进下一位说话人
    let (a, b) = if req.end - req.start > 0.8 {
        (req.start + 0.25 - CLIP_MARGIN_SEC, req.end - 0.35 + CLIP_MARGIN_SEC)
    } else {
        (req.start, req.end)
    };
    let clip_path = crate::extract_episode_clip(data, db, &req.episode_id, a, b).await?;
    let mut samples = tokio::task::spawn_blocking(move || asr::decode_16k_mono(Path::new(&clip_path)))
        .await
        .map_err(|err| anyhow!("解码参考音频失败：{err}"))??;
    let max_samples = (REF_MAX_SEC * 16_000.0) as usize;
    let min_samples = (REF_MIN_SEC * 16_000.0) as usize;
    if samples.len() > max_samples {
        samples.truncate(max_samples);
    }
    if samples.len() < min_samples {
        samples.resize(min_samples, 0.0);
    }
    let wav = asr::encode_wav_bytes(&samples);
    Ok(format!(
        "data:audio/wav;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(wav)
    ))
}

fn cache_key(model: &str, req: &DubRequest) -> String {
    let raw = format!(
        "{model}|{}|{:.2}|{:.2}|{}",
        req.episode_id, req.start, req.end, req.prompt
    );
    Sha256::digest(raw.as_bytes())
        .iter()
        .take(12)
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// 按原句声纹参考合成单句中文配音，同模型/时间槽/提示词直接命中本地缓存。
pub async fn line(
    data: &Path,
    db: &Mutex<rusqlite::Connection>,
    req: DubRequest,
) -> Result<DubResult> {
    if req.prompt.trim().is_empty() {
        return Err(anyhow!("没有需要配音的台词"));
    }
    let model = resolve_model(&req.model);
    let key = cache_key(&model, &req);
    let cached = cache_dir(data).join(format!("{key}.mp3"));
    if cached.is_file() {
        let seconds = speech::duration(&cached).unwrap_or(0.0);
        if seconds > 0.05 {
            return Ok(DubResult {
                path: cached.to_string_lossy().into_owned(),
                seconds,
            });
        }
    }
    let ref_url = build_reference_data_url(data, db, &req).await?;
    let content = json!([
        { "type": "text", "text": req.prompt },
        { "type": "audio_url", "role": "reference_audio", "audio_url": { "url": ref_url } }
    ]);
    let mp3 = request_ark_mp3(&model, content).await?;
    store_mp3(data, &key, &mp3)
}

/// 连通性自检：不带参考音频，用一句简短中文测试 Key 与模型开通状态。
pub async fn test(data: &Path, model: Option<String>) -> Result<DubResult> {
    let model = resolve_model(&model);
    let content = json!([{
        "type": "text",
        "text": "只需要人声，无背景音。一位声音温和的主持人自然地说：“你好，AI 配音已经准备好了。”"
    }]);
    let mp3 = request_ark_mp3(&model, content).await?;
    store_mp3(data, "test", &mp3)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ark_error_messages_are_actionable() {
        let e1 = map_ark_error(
            404,
            r#"{"error":{"code":"ModelNotOpen","message":"not open"}}"#,
        )
        .to_string();
        assert!(e1.contains("开通"), "{e1}");

        let e2 = map_ark_error(
            401,
            r#"{"error":{"code":"AuthenticationError","message":"bad key"}}"#,
        )
        .to_string();
        assert!(e2.contains("方舟"), "{e2}");

        let e3 = map_ark_error(
            404,
            r#"{"error":{"code":"InvalidEndpointOrModel.NotFound","message":"missing"}}"#,
        )
        .to_string();
        assert!(e3.contains("模型 ID"), "{e3}");

        let e4 = map_ark_error(429, r#"{"error":{"message":"rate limit"}}"#).to_string();
        assert!(e4.contains("频繁") || e4.contains("额度"), "{e4}");

        assert!(map_ark_error(500, "internal").to_string().contains("500"));
    }

    #[test]
    fn blank_model_uses_default() {
        assert_eq!(resolve_model(&None), DEFAULT_MODEL);
        assert_eq!(resolve_model(&Some("   ".into())), DEFAULT_MODEL);
        assert_eq!(resolve_model(&Some("ep-2026-test".into())), "ep-2026-test");
    }
}
