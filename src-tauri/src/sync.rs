/**
 * [INPUT]: db、feeds、net、secrets、ring（AES-256-GCM + SystemRandom）、sha2、flate2
 * [OUTPUT]: 两层跨设备同步引擎（iCloud Drive 含空库保护 / WebDAV / 零注册 E2EE 云同步 + 二维码配对）
 * [POS]: 为 Settings › 同步提供 8 个 Tauri 命令；密钥永不进 SQLite 或日志，仅存 secrets.rs
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use anyhow::{anyhow, bail, Context, Result};
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use futures_util::{stream, StreamExt};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::rand::{SecureRandom, SystemRandom};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const DEFAULT_CLOUD_RELAY: &str = "https://sync.subpodcast.app";
const KEYCHAIN_WEBDAV: &str = "sync.webdav";
const KEYCHAIN_CLOUD: &str = "sync.cloud";
const WIRE_VERSION: u8 = 0x01;
const NONCE_LEN: usize = 12;
const MASTER_KEY_LEN: usize = 20;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ============================================================================
// 配置与契约
// ============================================================================

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SyncConfig {
    /// "off" | "icloud" | "webdav" | "cloud"
    #[serde(default = "default_off")]
    pub backend: String,
    #[serde(default)]
    pub webdav_url: String,
    #[serde(default)]
    pub webdav_user: String,
    #[serde(default)]
    pub cloud_relay_url: String,
    #[serde(default)]
    pub last_sync_at: i64,
    #[serde(default)]
    pub last_error: Option<String>,
}

fn default_off() -> String {
    "off".into()
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            backend: "off".into(),
            webdav_url: String::new(),
            webdav_user: String::new(),
            cloud_relay_url: String::new(),
            last_sync_at: 0,
            last_error: None,
        }
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub backend: String,
    pub webdav_url: String,
    pub webdav_user: String,
    pub has_webdav_password: bool,
    pub cloud_relay_url: String,
    pub cloud_paired: bool,
    pub space_id: Option<String>,
    pub last_sync_at: i64,
    pub last_error: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct IcloudCheck {
    pub available: bool,
    pub path: Option<String>,
    pub has_remote: bool,
    pub placeholder_pending: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncInfo {
    pub code: String,
    pub pairing_uri: String,
    pub space_id: String,
    pub relay_url: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub backend: String,
    pub pulled_shows: usize,
    pub merged_progress: usize,
    pub merged_notes: usize,
    pub merged_words: usize,
    pub uploaded: bool,
    pub synced_at: i64,
    pub note: Option<String>,
}

pub fn load_config(conn: &Connection) -> SyncConfig {
    crate::db::get_setting(conn, "sync")
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save_config(conn: &Connection, cfg: &SyncConfig) -> Result<()> {
    let raw = serde_json::to_string(cfg)?;
    crate::db::set_setting(conn, "sync", &raw)
}

pub fn status(conn: &Connection) -> SyncStatus {
    let cfg = load_config(conn);
    let has_webdav_password = crate::secrets::has_key(KEYCHAIN_WEBDAV);
    let cloud_raw = crate::secrets::get_key(KEYCHAIN_CLOUD).ok().flatten();
    let space_id = cloud_raw
        .as_deref()
        .and_then(|c| parse_pairing_input(c).ok())
        .map(|(k, _)| derive_keys(&k).space_id);
    SyncStatus {
        backend: cfg.backend,
        webdav_url: cfg.webdav_url,
        webdav_user: cfg.webdav_user,
        has_webdav_password,
        cloud_relay_url: effective_relay(&cfg.cloud_relay_url),
        cloud_paired: space_id.is_some(),
        space_id,
        last_sync_at: cfg.last_sync_at,
        last_error: cfg.last_error,
    }
}

fn effective_relay(raw: &str) -> String {
    let t = raw.trim().trim_end_matches('/');
    if t.is_empty() {
        DEFAULT_CLOUD_RELAY.to_string()
    } else {
        t.to_string()
    }
}

// ============================================================================
// RFC-4648 Base32、配对码与 AES-256-GCM 端到端加密
// ============================================================================

const B32_ALPHA: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

pub fn base32_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity((bytes.len() * 8).div_ceil(5));
    let mut buf: u32 = 0;
    let mut bits: u32 = 0;
    for &b in bytes {
        buf = (buf << 8) | b as u32;
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            let idx = ((buf >> bits) & 0x1f) as usize;
            out.push(B32_ALPHA[idx] as char);
        }
    }
    if bits > 0 {
        let idx = ((buf << (5 - bits)) & 0x1f) as usize;
        out.push(B32_ALPHA[idx] as char);
    }
    out
}

pub fn base32_decode(input: &str) -> Result<Vec<u8>> {
    let mut out = Vec::with_capacity((input.len() * 5) / 8);
    let mut buf: u32 = 0;
    let mut bits: u32 = 0;
    for ch in input.chars() {
        if ch == '=' || ch == '-' || ch.is_whitespace() {
            continue;
        }
        let val: u32 = match ch.to_ascii_uppercase() {
            'A'..='Z' => (ch.to_ascii_uppercase() as u8 - b'A') as u32,
            '2'..='7' => (ch as u8 - b'2' + 26) as u32,
            _ => bail!("同步恢复码包含无效字符"),
        };
        buf = (buf << 5) | val;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Ok(out)
}

pub fn format_recovery_code(key: &[u8; MASTER_KEY_LEN]) -> String {
    let raw = base32_encode(key);
    let groups: Vec<&str> = raw
        .as_bytes()
        .chunks(4)
        .map(|c| std::str::from_utf8(c).unwrap_or(""))
        .collect();
    format!("SP1-{}", groups.join("-"))
}

pub fn build_pairing_uri(code: &str, relay_url: &str) -> String {
    let relay = effective_relay(relay_url);
    if relay == DEFAULT_CLOUD_RELAY {
        format!("subpodcast://sync?k={}", urlencoding::encode(code))
    } else {
        format!(
            "subpodcast://sync?k={}&u={}",
            urlencoding::encode(code),
            urlencoding::encode(&relay)
        )
    }
}

/// 解析配对输入：支持 `SP1-...`、`SC1-...`、原始 Base32 或完整 `subpodcast://sync?k=...&u=...` 二维码内容。
pub fn parse_pairing_input(raw: &str) -> Result<([u8; MASTER_KEY_LEN], Option<String>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("请输入同步恢复码或扫描配对二维码");
    }
    let mut code_part = trimmed.to_string();
    let mut relay_opt = None;

    if trimmed.starts_with("subpodcast://") || trimmed.starts_with("subcast://") {
        let parsed = reqwest::Url::parse(trimmed).context("配对二维码格式无效")?;
        for (k, v) in parsed.query_pairs() {
            if k == "k" || k == "code" {
                code_part = v.into_owned();
            } else if k == "u" || k == "url" || k == "relay" {
                let u = v.trim().to_string();
                if !u.is_empty() {
                    relay_opt = Some(u);
                }
            }
        }
    }

    let upper = code_part.trim().to_ascii_uppercase();
    let body = upper
        .strip_prefix("SP1-")
        .or_else(|| upper.strip_prefix("SC1-"))
        .or_else(|| upper.strip_prefix("SP1"))
        .or_else(|| upper.strip_prefix("SC1"))
        .unwrap_or(&upper);

    let decoded = base32_decode(body)?;
    if decoded.len() != MASTER_KEY_LEN {
        bail!("同步恢复码长度不正确，请检查是否完整复制");
    }
    let mut key = [0u8; MASTER_KEY_LEN];
    key.copy_from_slice(&decoded);
    Ok((key, relay_opt))
}

pub struct DerivedKeys {
    pub space_id: String,
    pub auth_token: String,
    pub enc_key: [u8; 32],
}

pub fn derive_keys(master: &[u8; MASTER_KEY_LEN]) -> DerivedKeys {
    let hash_domain = |label: &[u8]| -> [u8; 32] {
        let mut h = Sha256::new();
        h.update(label);
        h.update(master);
        let d = h.finalize();
        let mut out = [0u8; 32];
        out.copy_from_slice(&d);
        out
    };
    let space_hash = hash_domain(b"subpodcast-sync-v1:space:");
    let auth_hash = hash_domain(b"subpodcast-sync-v1:auth:");
    let enc_key = hash_domain(b"subpodcast-sync-v1:enc:");
    DerivedKeys {
        space_id: hex::encode(&space_hash[..16]),
        auth_token: hex::encode(auth_hash),
        enc_key,
    }
}

pub fn encrypt_envelope(
    enc_key: &[u8; 32],
    space_id: &str,
    object_path: &str,
    plaintext: &[u8],
) -> Result<Vec<u8>> {
    let mut gz = GzEncoder::new(Vec::new(), Compression::default());
    gz.write_all(plaintext)?;
    let mut in_out = gz.finish()?;

    let mut nonce_bytes = [0u8; NONCE_LEN];
    SystemRandom::new()
        .fill(&mut nonce_bytes)
        .map_err(|_| anyhow!("生成随机 Nonce 失败"))?;
    let unbound = UnboundKey::new(&AES_256_GCM, enc_key).map_err(|_| anyhow!("初始化加密密钥失败"))?;
    let key = LessSafeKey::new(unbound);
    let aad_str = format!("subpodcast-sync-v1:{space_id}:{object_path}");
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);
    key.seal_in_place_append_tag(nonce, Aad::from(aad_str.as_bytes()), &mut in_out)
        .map_err(|_| anyhow!("加密同步数据失败"))?;

    let mut wire = Vec::with_capacity(1 + NONCE_LEN + in_out.len());
    wire.push(WIRE_VERSION);
    wire.extend_from_slice(&nonce_bytes);
    wire.extend_from_slice(&in_out);
    Ok(wire)
}

pub fn decrypt_envelope(
    enc_key: &[u8; 32],
    space_id: &str,
    object_path: &str,
    wire: &[u8],
) -> Result<Vec<u8>> {
    if wire.len() < 1 + NONCE_LEN + 16 {
        bail!("同步密文长度无效");
    }
    if wire[0] != WIRE_VERSION {
        bail!("不支持的同步密文版本：{}", wire[0]);
    }
    let mut nonce_bytes = [0u8; NONCE_LEN];
    nonce_bytes.copy_from_slice(&wire[1..1 + NONCE_LEN]);
    let mut buf = wire[1 + NONCE_LEN..].to_vec();

    let unbound = UnboundKey::new(&AES_256_GCM, enc_key).map_err(|_| anyhow!("初始化解密密钥失败"))?;
    let key = LessSafeKey::new(unbound);
    let aad_str = format!("subpodcast-sync-v1:{space_id}:{object_path}");
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);
    let compressed = key
        .open_in_place(nonce, Aad::from(aad_str.as_bytes()), &mut buf)
        .map_err(|_| anyhow!("解密同步数据失败（恢复码不匹配或数据已被篡改）"))?;

    let mut dec = GzDecoder::new(&*compressed);
    let mut plain = Vec::new();
    dec.read_to_end(&mut plain).context("解压同步数据失败")?;
    Ok(plain)
}

// ============================================================================
// 云同步配对生命周期
// ============================================================================

pub fn cloud_create(conn: &Connection, relay_url: Option<&str>) -> Result<CloudSyncInfo> {
    let mut master = [0u8; MASTER_KEY_LEN];
    SystemRandom::new()
        .fill(&mut master)
        .map_err(|_| anyhow!("生成随机同步密钥失败"))?;
    let code = format_recovery_code(&master);
    let relay = effective_relay(relay_url.unwrap_or(""));
    crate::secrets::set_key(KEYCHAIN_CLOUD, &code)?;
    let mut cfg = load_config(conn);
    cfg.backend = "cloud".into();
    cfg.cloud_relay_url = relay.clone();
    cfg.last_error = None;
    save_config(conn, &cfg)?;
    let derived = derive_keys(&master);
    Ok(CloudSyncInfo {
        pairing_uri: build_pairing_uri(&code, &relay),
        code,
        space_id: derived.space_id,
        relay_url: relay,
    })
}

pub fn cloud_join(
    conn: &Connection,
    input: &str,
    relay_override: Option<&str>,
) -> Result<CloudSyncInfo> {
    let (master, uri_relay) = parse_pairing_input(input)?;
    let code = format_recovery_code(&master);
    let relay = effective_relay(
        relay_override
            .filter(|s| !s.trim().is_empty())
            .or(uri_relay.as_deref())
            .unwrap_or(""),
    );
    crate::secrets::set_key(KEYCHAIN_CLOUD, &code)?;
    let mut cfg = load_config(conn);
    cfg.backend = "cloud".into();
    cfg.cloud_relay_url = relay.clone();
    cfg.last_error = None;
    save_config(conn, &cfg)?;
    let derived = derive_keys(&master);
    Ok(CloudSyncInfo {
        pairing_uri: build_pairing_uri(&code, &relay),
        code,
        space_id: derived.space_id,
        relay_url: relay,
    })
}

pub fn cloud_info(conn: &Connection) -> Result<Option<CloudSyncInfo>> {
    let Some(raw) = crate::secrets::get_key(KEYCHAIN_CLOUD)? else {
        return Ok(None);
    };
    let (master, _) = parse_pairing_input(&raw)?;
    let code = format_recovery_code(&master);
    let cfg = load_config(conn);
    let relay = effective_relay(&cfg.cloud_relay_url);
    let derived = derive_keys(&master);
    Ok(Some(CloudSyncInfo {
        pairing_uri: build_pairing_uri(&code, &relay),
        code,
        space_id: derived.space_id,
        relay_url: relay,
    }))
}

pub fn cloud_leave(conn: &Connection) -> Result<()> {
    let _ = crate::secrets::set_key(KEYCHAIN_CLOUD, "");
    let mut cfg = load_config(conn);
    if cfg.backend == "cloud" {
        cfg.backend = "off".into();
    }
    cfg.last_error = None;
    save_config(conn, &cfg)
}

// ============================================================================
// iCloud Drive 探测与 WebDAV 连通性检查
// ============================================================================

pub fn icloud_sync_dir() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let home = dirs::home_dir()?;
        let root = home
            .join("Library")
            .join("Mobile Documents")
            .join("com~apple~CloudDocs");
        if root.is_dir() {
            return Some(root.join("Subpodcast Sync"));
        }
    }
    None
}

pub fn icloud_check() -> IcloudCheck {
    let Some(dir) = icloud_sync_dir() else {
        return IcloudCheck {
            available: false,
            path: None,
            has_remote: false,
            placeholder_pending: false,
        };
    };
    let snap = dir.join("snapshot.json");
    let placeholder = dir.join(".snapshot.json.icloud");
    IcloudCheck {
        available: true,
        path: Some(dir.to_string_lossy().into_owned()),
        has_remote: snap.is_file(),
        placeholder_pending: !snap.is_file() && placeholder.exists(),
    }
}

pub async fn webdav_test(url: &str, user: &str, password: Option<&str>) -> Result<String> {
    let clean = url.trim().trim_end_matches('/');
    if !(clean.starts_with("https://") || clean.starts_with("http://")) {
        bail!("WebDAV 地址需以 https:// 或 http:// 开头");
    }
    let pass = match password.filter(|s| !s.is_empty()) {
        Some(p) => p.to_string(),
        None => crate::secrets::get_key(KEYCHAIN_WEBDAV)?.unwrap_or_default(),
    };
    let client = crate::net::client();
    let method = reqwest::Method::from_bytes(b"PROPFIND").unwrap();
    let mut req = client
        .request(method, format!("{clean}/"))
        .header("Depth", "0")
        .timeout(Duration::from_secs(12));
    if !user.trim().is_empty() {
        req = req.basic_auth(user.trim(), Some(&pass));
    }
    let resp = req.send().await.context("无法连接 WebDAV 服务器")?;
    let code = resp.status().as_u16();
    if matches!(code, 200 | 204 | 207) {
        return Ok("WebDAV 连接正常".into());
    }
    if code == 404 {
        // 目标子目录尚未创建，尝试 MKCOL 自动建目录
        let mk = reqwest::Method::from_bytes(b"MKCOL").unwrap();
        let mut r2 = client
            .request(mk, format!("{clean}/"))
            .timeout(Duration::from_secs(12));
        if !user.trim().is_empty() {
            r2 = r2.basic_auth(user.trim(), Some(&pass));
        }
        let resp2 = r2.send().await?;
        if resp2.status().is_success() || resp2.status().as_u16() == 405 {
            return Ok("WebDAV 连接正常（已自动创建同步目录）".into());
        }
        bail!("创建 WebDAV 同步目录失败（HTTP {}）", resp2.status().as_u16());
    }
    if matches!(code, 401 | 403) {
        bail!("WebDAV 认证失败，请检查账号和应用专用密码");
    }
    bail!("WebDAV 返回异常状态码 HTTP {code}")
}

// ============================================================================
// 两层快照模型与确定性合并
// ============================================================================

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncShow {
    pub feed_url: String,
    pub kind: String,
    pub title: String,
    pub author: Option<String>,
    pub cover: Option<String>,
    pub link: Option<String>,
    #[serde(default)]
    pub removed: bool,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgress {
    pub progress: f64,
    pub heard_at: i64,
    pub show_feed: String,
    pub title: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SyncSnapshot {
    pub version: u32,
    pub updated_at: i64,
    #[serde(default)]
    pub shows: Vec<SyncShow>,
    #[serde(default)]
    pub progress: HashMap<String, SyncProgress>,
    #[serde(default)]
    pub app_blobs: HashMap<String, String>,
    #[serde(default)]
    pub sync_prefs: serde_json::Value,
    #[serde(default)]
    pub episode_digests: HashMap<String, i64>,
}

impl Default for SyncSnapshot {
    fn default() -> Self {
        Self {
            version: 1,
            updated_at: 0,
            shows: Vec::new(),
            progress: HashMap::new(),
            app_blobs: HashMap::new(),
            sync_prefs: serde_json::json!({}),
            episode_digests: HashMap::new(),
        }
    }
}

/// 判断本机是否为“全新空库”（v0.3.19 恢复保护核心守卫）。
pub fn local_is_empty(snap: &SyncSnapshot) -> bool {
    if snap.shows.iter().any(|s| !s.removed) {
        return false;
    }
    if !snap.progress.is_empty() {
        return false;
    }
    for key in ["notes", "favorites", "words", "queue"] {
        if let Some(raw) = snap.app_blobs.get(key) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(raw) {
                let non_empty = v
                    .as_array()
                    .is_some_and(|a| !a.is_empty())
                    || v.as_object().is_some_and(|o| !o.is_empty());
                if non_empty {
                    return false;
                }
            }
        }
    }
    true
}

fn norm_feed(u: &str) -> String {
    u.trim().trim_end_matches('/').to_ascii_lowercase()
}

fn merge_json_array_by_id(local_raw: Option<&String>, remote_raw: Option<&String>) -> Option<String> {
    let parse = |r: Option<&String>| -> Vec<serde_json::Value> {
        r.and_then(|s| serde_json::from_str::<Vec<serde_json::Value>>(s).ok())
            .unwrap_or_default()
    };
    let a = parse(local_raw);
    let b = parse(remote_raw);
    if a.is_empty() && b.is_empty() {
        return None;
    }
    let mut by_id: HashMap<String, serde_json::Value> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let ts_of = |v: &serde_json::Value| {
        v["updatedAt"]
            .as_i64()
            .or_else(|| v["createdAt"].as_i64())
            .or_else(|| v["added"].as_i64())
            .unwrap_or(0)
    };
    for item in a.into_iter().chain(b.into_iter()) {
        let id = item["id"]
            .as_str()
            .or_else(|| item["episodeId"].as_str())
            .map(str::to_string)
            .unwrap_or_else(|| item.to_string());
        match by_id.get(&id) {
            Some(existing) if ts_of(existing) >= ts_of(&item) => {}
            Some(_) => {
                by_id.insert(id, item);
            }
            None => {
                order.push(id.clone());
                by_id.insert(id, item);
            }
        }
    }
    let mut merged: Vec<serde_json::Value> = order.into_iter().filter_map(|id| by_id.remove(&id)).collect();
    merged.sort_by(|x, y| ts_of(y).cmp(&ts_of(x)));
    serde_json::to_string(&merged).ok()
}

fn merge_words_map(local_raw: Option<&String>, remote_raw: Option<&String>) -> Option<String> {
    let parse = |r: Option<&String>| -> serde_json::Map<String, serde_json::Value> {
        r.and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    };
    let mut out = parse(local_raw);
    let remote = parse(remote_raw);
    if out.is_empty() && remote.is_empty() {
        return None;
    }
    let rank = |v: &serde_json::Value| {
        (
            v["reps"].as_i64().unwrap_or(0),
            v["due"].as_i64().unwrap_or(0),
            v["added"].as_i64().unwrap_or(0),
        )
    };
    for (k, v) in remote {
        match out.get(&k) {
            Some(existing) if rank(existing) >= rank(&v) => {}
            _ => {
                out.insert(k, v);
            }
        }
    }
    serde_json::to_string(&serde_json::Value::Object(out)).ok()
}

/// 确定性双向合并：节目按 feed_url 并集取最新，进度取最新 heard_at，笔记/生词/收藏按 id 无损合并。
pub fn merge_snapshots(local: &SyncSnapshot, remote: &SyncSnapshot) -> SyncSnapshot {
    let mut shows_map: HashMap<String, SyncShow> = HashMap::new();
    for s in local.shows.iter().chain(remote.shows.iter()) {
        let k = norm_feed(&s.feed_url);
        if k.is_empty() {
            continue;
        }
        match shows_map.get(&k) {
            Some(cur) if cur.updated_at > s.updated_at => {}
            Some(cur) if cur.updated_at == s.updated_at && !cur.removed && s.removed => {}
            _ => {
                shows_map.insert(k, s.clone());
            }
        }
    }
    let mut shows: Vec<SyncShow> = shows_map.into_values().collect();
    shows.sort_by(|a, b| a.feed_url.cmp(&b.feed_url));

    let mut progress = local.progress.clone();
    for (ep_key, rp) in &remote.progress {
        match progress.get(ep_key) {
            Some(lp)
                if lp.heard_at > rp.heard_at
                    || (lp.heard_at == rp.heard_at && lp.progress >= rp.progress) => {}
            _ => {
                progress.insert(ep_key.clone(), rp.clone());
            }
        }
    }

    let mut app_blobs = HashMap::new();
    for key in ["notes", "favorites", "queue", "research-threads"] {
        if let Some(m) = merge_json_array_by_id(local.app_blobs.get(key), remote.app_blobs.get(key)) {
            app_blobs.insert(key.to_string(), m);
        }
    }
    if let Some(m) = merge_words_map(local.app_blobs.get("words"), remote.app_blobs.get("words")) {
        app_blobs.insert("words".to_string(), m);
    }

    let sync_prefs = if remote.updated_at > local.updated_at
        && remote.sync_prefs.as_object().is_some_and(|o| !o.is_empty())
    {
        remote.sync_prefs.clone()
    } else {
        local.sync_prefs.clone()
    };

    let mut episode_digests = local.episode_digests.clone();
    for (k, &ts) in &remote.episode_digests {
        let e = episode_digests.entry(k.clone()).or_insert(0);
        if ts > *e {
            *e = ts;
        }
    }

    SyncSnapshot {
        version: 1,
        updated_at: now_ms().max(local.updated_at).max(remote.updated_at),
        shows,
        progress,
        app_blobs,
        sync_prefs,
        episode_digests,
    }
}

/// 检查空库恢复保护：当远端快照缺失且本机为空库时，拒绝覆盖远端以防误抹云端数据。
pub fn should_block_empty_overwrite(local: &SyncSnapshot, remote: Option<&SyncSnapshot>, backend: &str) -> bool {
    remote.is_none() && local_is_empty(local) && backend == "icloud"
}

fn export_local_snapshot(conn: &Connection) -> Result<SyncSnapshot> {
    let shows_raw = crate::db::list_shows(conn)?;
    let shows: Vec<SyncShow> = shows_raw
        .into_iter()
        .map(|s| SyncShow {
            feed_url: s.feed_url,
            kind: s.kind,
            title: s.title,
            author: s.author,
            cover: s.cover,
            link: s.link,
            removed: false,
            updated_at: s.updated_at,
        })
        .collect();

    let mut progress = HashMap::new();
    {
        let mut st = conn.prepare(
            "SELECT e.id, e.guid, e.video_id, e.progress, e.heard_at, e.title, COALESCE(s.feed_url, '')
             FROM episodes e LEFT JOIN shows s ON s.id = e.show_id
             WHERE e.progress > 1.0 OR e.heard_at > 0",
        )?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, f64>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
            ))
        })?;
        for (id, guid, vid, prog, heard, title, feed) in rows.flatten() {
            let key = vid
                .filter(|v| !v.is_empty())
                .map(|v| format!("yt:{v}"))
                .unwrap_or_else(|| if !guid.is_empty() { guid } else { id });
            progress.insert(
                key,
                SyncProgress {
                    progress: prog,
                    heard_at: heard,
                    show_feed: feed,
                    title,
                },
            );
        }
    }

    let mut app_blobs = HashMap::new();
    for kind in ["notes", "favorites", "words", "queue", "research-threads"] {
        if let Ok(Some(v)) = crate::db::get_blob(conn, "_app", kind) {
            app_blobs.insert(kind.to_string(), v);
        }
    }

    // 仅同步安全 UI/听读偏好，绝不同步 API Key、代理或本机路径
    let sync_prefs = crate::db::get_setting(conn, "app")
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .map(|v| {
            let mut m = serde_json::Map::new();
            for k in [
                "subtitleMode",
                "uiLang",
                "theme",
                "playbackRate",
                "showRates",
                "showSkips",
                "learnOn",
                "learnLevel",
                "shadowPauseSec",
                "shadowScoring",
            ] {
                if let Some(val) = v.get(k) {
                    m.insert(k.to_string(), val.clone());
                }
            }
            serde_json::Value::Object(m)
        })
        .unwrap_or_else(|| serde_json::json!({}));

    Ok(SyncSnapshot {
        version: 1,
        updated_at: now_ms(),
        shows,
        progress,
        app_blobs,
        sync_prefs,
        episode_digests: HashMap::new(),
    })
}

fn apply_merged_to_db(conn: &Connection, merged: &SyncSnapshot) -> Result<(usize, usize, usize)> {
    // 1. 合并 _app blobs（notes/favorites/words/queue/research-threads）
    for (kind, data) in &merged.app_blobs {
        crate::db::set_blob(conn, "_app", kind, data)?;
    }

    // 2. 合并单集播放进度（按 video_id 或 guid 匹配）
    let mut merged_progress = 0usize;
    for (key, rec) in &merged.progress {
        let updated = if let Some(vid) = key.strip_prefix("yt:") {
            conn.execute(
                "UPDATE episodes SET progress=?1, heard_at=?2
                 WHERE video_id=?3 AND (heard_at < ?2 OR (heard_at = ?2 AND progress < ?1))",
                rusqlite::params![rec.progress, rec.heard_at, vid],
            )?
        } else {
            conn.execute(
                "UPDATE episodes SET progress=?1, heard_at=?2
                 WHERE (guid=?3 OR id=?3) AND (heard_at < ?2 OR (heard_at = ?2 AND progress < ?1))",
                rusqlite::params![rec.progress, rec.heard_at, key],
            )?
        };
        merged_progress += updated;
    }

    // 3. 安全合并非敏感偏好设置
    if let Some(remote_prefs) = merged.sync_prefs.as_object() {
        if !remote_prefs.is_empty() {
            let mut app_obj = crate::db::get_setting(conn, "app")
                .ok()
                .flatten()
                .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
                .and_then(|v| v.as_object().cloned())
                .unwrap_or_default();
            for (k, v) in remote_prefs {
                app_obj.insert(k.clone(), v.clone());
            }
            if let Ok(raw) = serde_json::to_string(&serde_json::Value::Object(app_obj)) {
                let _ = crate::db::set_setting(conn, "app", &raw);
            }
        }
    }

    let merged_notes = merged
        .app_blobs
        .get("notes")
        .and_then(|s| serde_json::from_str::<Vec<serde_json::Value>>(s).ok())
        .map(|v| v.len())
        .unwrap_or(0);
    let merged_words = merged
        .app_blobs
        .get("words")
        .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
        .and_then(|v| v.as_object().map(|o| o.len()))
        .unwrap_or(0);
    Ok((merged_progress, merged_notes, merged_words))
}

// ============================================================================
// 远端传输（iCloud / WebDAV / E2EE Cloud）
// ============================================================================

async fn read_remote_snapshot(cfg: &SyncConfig) -> Result<Option<SyncSnapshot>> {
    match cfg.backend.as_str() {
        "icloud" => {
            let dir = icloud_sync_dir().ok_or_else(|| anyhow!("当前设备未开启 iCloud 云盘"))?;
            let path = dir.join("snapshot.json");
            let placeholder = dir.join(".snapshot.json.icloud");
            if !path.is_file() {
                if placeholder.exists() {
                    bail!("iCloud 同步文件仍在云端下载中，请稍候片刻再试（已中止写入以保护云端数据）");
                }
                return Ok(None);
            }
            let bytes = tokio::fs::read(&path).await.context("读取 iCloud 快照失败")?;
            let snap: SyncSnapshot = serde_json::from_slice(&bytes).context("解析 iCloud 快照失败")?;
            Ok(Some(snap))
        }
        "webdav" => {
            let base = cfg.webdav_url.trim().trim_end_matches('/');
            if base.is_empty() {
                bail!("请先填写 WebDAV 地址");
            }
            let pass = crate::secrets::get_key(KEYCHAIN_WEBDAV)?.unwrap_or_default();
            let mut req = crate::net::client()
                .get(format!("{base}/snapshot.json"))
                .timeout(Duration::from_secs(15));
            if !cfg.webdav_user.trim().is_empty() {
                req = req.basic_auth(cfg.webdav_user.trim(), Some(&pass));
            }
            let resp = req.send().await.context("拉取 WebDAV 同步快照失败")?;
            if resp.status().as_u16() == 404 {
                return Ok(None);
            }
            if !resp.status().is_success() {
                bail!("WebDAV 拉取失败（HTTP {}）", resp.status().as_u16());
            }
            let bytes = resp.bytes().await?;
            let snap: SyncSnapshot = serde_json::from_slice(&bytes).context("解析 WebDAV 快照失败")?;
            Ok(Some(snap))
        }
        "cloud" => {
            let raw_code = crate::secrets::get_key(KEYCHAIN_CLOUD)?
                .ok_or_else(|| anyhow!("尚未创建或加入加密云同步空间"))?;
            let (master, _) = parse_pairing_input(&raw_code)?;
            let keys = derive_keys(&master);
            let relay = effective_relay(&cfg.cloud_relay_url);
            let url = format!("{relay}/v1/spaces/{}/objects/snapshot.bin", keys.space_id);
            let resp = crate::net::client()
                .get(&url)
                .bearer_auth(&keys.auth_token)
                .timeout(Duration::from_secs(15))
                .send()
                .await
                .context("无法连接加密云同步中继服务")?;
            if resp.status().as_u16() == 404 {
                return Ok(None);
            }
            if !resp.status().is_success() {
                bail!("云同步拉取失败（HTTP {}）", resp.status().as_u16());
            }
            let wire = resp.bytes().await?;
            let plain = decrypt_envelope(&keys.enc_key, &keys.space_id, "snapshot.bin", &wire)?;
            let snap: SyncSnapshot = serde_json::from_slice(&plain).context("解析加密同步快照失败")?;
            Ok(Some(snap))
        }
        _ => bail!("同步未开启"),
    }
}

async fn write_remote_snapshot(cfg: &SyncConfig, snap: &SyncSnapshot) -> Result<()> {
    let json = serde_json::to_vec(snap)?;
    match cfg.backend.as_str() {
        "icloud" => {
            let dir = icloud_sync_dir().ok_or_else(|| anyhow!("当前设备未开启 iCloud 云盘"))?;
            tokio::fs::create_dir_all(&dir).await?;
            let dest = dir.join("snapshot.json");
            let tmp = dir.join(format!(".snapshot-{}.tmp", uuid::Uuid::new_v4().simple()));
            tokio::fs::write(&tmp, &json).await?;
            tokio::fs::rename(&tmp, &dest).await?;
            Ok(())
        }
        "webdav" => {
            let base = cfg.webdav_url.trim().trim_end_matches('/');
            let pass = crate::secrets::get_key(KEYCHAIN_WEBDAV)?.unwrap_or_default();
            let mut req = crate::net::client()
                .put(format!("{base}/snapshot.json"))
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .timeout(Duration::from_secs(20))
                .body(json);
            if !cfg.webdav_user.trim().is_empty() {
                req = req.basic_auth(cfg.webdav_user.trim(), Some(&pass));
            }
            let resp = req.send().await.context("上传 WebDAV 快照失败")?;
            if !resp.status().is_success() {
                bail!("WebDAV 上传失败（HTTP {}）", resp.status().as_u16());
            }
            Ok(())
        }
        "cloud" => {
            let raw_code = crate::secrets::get_key(KEYCHAIN_CLOUD)?
                .ok_or_else(|| anyhow!("尚未创建或加入加密云同步空间"))?;
            let (master, _) = parse_pairing_input(&raw_code)?;
            let keys = derive_keys(&master);
            let wire = encrypt_envelope(&keys.enc_key, &keys.space_id, "snapshot.bin", &json)?;
            let relay = effective_relay(&cfg.cloud_relay_url);
            let url = format!("{relay}/v1/spaces/{}/objects/snapshot.bin", keys.space_id);
            let resp = crate::net::client()
                .put(&url)
                .bearer_auth(&keys.auth_token)
                .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
                .timeout(Duration::from_secs(20))
                .body(wire)
                .send()
                .await
                .context("上传加密云同步快照失败")?;
            if !resp.status().is_success() {
                bail!("云同步上传失败（HTTP {}）", resp.status().as_u16());
            }
            Ok(())
        }
        _ => bail!("同步未开启"),
    }
}

/// 立即执行一次双向同步：拉取远端 → 空库保护检查 → 6 路并发拉取新订阅（8s/节目、25s 总限）→ 确定性合并 → 写回本地与远端。
pub async fn sync_now(db: &Mutex<Connection>) -> Result<SyncReport> {
    let (mut cfg, local) = {
        let conn = db.lock().map_err(|e| anyhow!("{e}"))?;
        (load_config(&conn), export_local_snapshot(&conn)?)
    };
    if cfg.backend == "off" || cfg.backend.is_empty() {
        bail!("请先选择并配置同步方式");
    }

    let remote_res = read_remote_snapshot(&cfg).await;
    let remote = match remote_res {
        Ok(r) => r,
        Err(err) => {
            cfg.last_error = Some(err.to_string());
            if let Ok(conn) = db.lock() {
                let _ = save_config(&conn, &cfg);
            }
            return Err(err);
        }
    };

    // v0.3.19 空库恢复保护：防止新设备在 iCloud 尚未同步完成时用空快照抹掉云端数据
    if should_block_empty_overwrite(&local, remote.as_ref(), &cfg.backend) {
        let msg = "当前设备为空库且未检测到云端快照，已跳过写入以防覆盖旧数据".to_string();
        cfg.last_error = None;
        if let Ok(conn) = db.lock() {
            let _ = save_config(&conn, &cfg);
        }
        return Ok(SyncReport {
            backend: cfg.backend,
            pulled_shows: 0,
            merged_progress: 0,
            merged_notes: 0,
            merged_words: 0,
            uploaded: false,
            synced_at: now_ms(),
            note: Some(msg),
        });
    }

    let merged = match remote.as_ref() {
        Some(r) => merge_snapshots(&local, r),
        None => local.clone(),
    };

    // 找出本机尚未订阅的远端节目，6 路并发拉取（单节目 8s，总限 25s）
    let local_feeds: HashSet<String> = local.shows.iter().map(|s| norm_feed(&s.feed_url)).collect();
    let missing_shows: Vec<SyncShow> = merged
        .shows
        .iter()
        .filter(|s| !s.removed && !local_feeds.contains(&norm_feed(&s.feed_url)))
        .cloned()
        .collect();

    let deadline = Instant::now() + Duration::from_secs(25);
    let fetched: Vec<crate::feeds::Resolved> = stream::iter(missing_shows)
        .map(|s| async move {
            let remain = deadline.saturating_duration_since(Instant::now());
            if remain < Duration::from_secs(1) {
                return None;
            }
            let cap = remain.min(Duration::from_secs(8));
            tokio::time::timeout(cap, crate::feeds::resolve(&s.feed_url))
                .await
                .ok()?
                .ok()
        })
        .buffer_unordered(6)
        .filter_map(|x| async move { x })
        .collect()
        .await;

    let pulled_shows = fetched.len();
    let (merged_progress, merged_notes, merged_words) = {
        let mut conn = db.lock().map_err(|e| anyhow!("{e}"))?;
        for resolved in fetched {
            let _ = crate::db::upsert_show(&conn, &resolved.show);
            let _ = crate::db::upsert_episodes(&mut conn, &resolved.episodes);
        }
        apply_merged_to_db(&conn, &merged)?
    };

    write_remote_snapshot(&cfg, &merged).await.map_err(|err| {
        cfg.last_error = Some(err.to_string());
        if let Ok(conn) = db.lock() {
            let _ = save_config(&conn, &cfg);
        }
        err
    })?;

    let synced_at = now_ms();
    cfg.last_sync_at = synced_at;
    cfg.last_error = None;
    if let Ok(conn) = db.lock() {
        let _ = save_config(&conn, &cfg);
    }

    Ok(SyncReport {
        backend: cfg.backend,
        pulled_shows,
        merged_progress,
        merged_notes,
        merged_words,
        uploaded: true,
        synced_at,
        note: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base32_and_recovery_code_roundtrip() {
        let key: [u8; MASTER_KEY_LEN] = [
            0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x10, 0x32,
            0x54, 0x76, 0x98, 0xba, 0xdc, 0xfe, 0x0f, 0x1e, 0x2d, 0x3c,
        ];
        let code = format_recovery_code(&key);
        assert!(code.starts_with("SP1-"));
        let (parsed, relay) = parse_pairing_input(&code).unwrap();
        assert_eq!(parsed, key);
        assert!(relay.is_none());

        // 兼容 SC1 前缀与完整二维码 URI
        let sc_code = code.replacen("SP1-", "SC1-", 1).to_lowercase();
        assert_eq!(parse_pairing_input(&sc_code).unwrap().0, key);

        let uri = build_pairing_uri(&code, "https://my-relay.example.com");
        let (k2, r2) = parse_pairing_input(&uri).unwrap();
        assert_eq!(k2, key);
        assert_eq!(r2.as_deref(), Some("https://my-relay.example.com"));
    }

    #[test]
    fn e2ee_envelope_encrypt_decrypt_and_aad_tamper_rejection() {
        let master = [7u8; MASTER_KEY_LEN];
        let keys = derive_keys(&master);
        let payload = br#"{"version":1,"notes":[{"id":"n1","quote":"hello sync"}]}"#;
        let wire = encrypt_envelope(&keys.enc_key, &keys.space_id, "snapshot.bin", payload).unwrap();
        assert_eq!(wire[0], WIRE_VERSION);

        let dec = decrypt_envelope(&keys.enc_key, &keys.space_id, "snapshot.bin", &wire).unwrap();
        assert_eq!(dec, payload);

        // 篡改对象路径（AAD 不一致）必须拒解
        assert!(decrypt_envelope(&keys.enc_key, &keys.space_id, "episodes/x.bin", &wire).is_err());

        // 篡改密文字节必须拒解
        let mut tampered = wire.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0xff;
        assert!(decrypt_envelope(&keys.enc_key, &keys.space_id, "snapshot.bin", &tampered).is_err());
    }

    #[test]
    fn deterministic_merge_combines_shows_progress_notes_and_words() {
        let mut local = SyncSnapshot::default();
        local.shows.push(SyncShow {
            feed_url: "https://a.com/rss".into(),
            kind: "podcast".into(),
            title: "Show A".into(),
            updated_at: 100,
            ..Default::default()
        });
        local.progress.insert(
            "yt:abc".into(),
            SyncProgress {
                progress: 120.0,
                heard_at: 200,
                show_feed: "https://a.com/rss".into(),
                title: "Ep 1".into(),
            },
        );
        local.app_blobs.insert(
            "notes".into(),
            r#"[{"id":"n1","quote":"local","updatedAt":100}]"#.into(),
        );
        local.app_blobs.insert(
            "words".into(),
            r#"{"apple":{"reps":1,"due":100,"added":50}}"#.into(),
        );

        let mut remote = SyncSnapshot::default();
        remote.shows.push(SyncShow {
            feed_url: "https://b.com/rss".into(),
            kind: "podcast".into(),
            title: "Show B".into(),
            updated_at: 150,
            ..Default::default()
        });
        remote.progress.insert(
            "yt:abc".into(),
            SyncProgress {
                progress: 240.0,
                heard_at: 300,
                show_feed: "https://a.com/rss".into(),
                title: "Ep 1".into(),
            },
        );
        remote.app_blobs.insert(
            "notes".into(),
            r#"[{"id":"n1","quote":"newer","updatedAt":200},{"id":"n2","quote":"second","updatedAt":150}]"#
                .into(),
        );
        remote.app_blobs.insert(
            "words".into(),
            r#"{"apple":{"reps":3,"due":500,"added":50},"banana":{"reps":1,"due":200,"added":90}}"#
                .into(),
        );

        let merged = merge_snapshots(&local, &remote);
        assert_eq!(merged.shows.len(), 2);
        assert_eq!(merged.progress["yt:abc"].progress, 240.0);
        let notes: Vec<serde_json::Value> = serde_json::from_str(&merged.app_blobs["notes"]).unwrap();
        assert_eq!(notes.len(), 2);
        assert_eq!(notes[0]["quote"], "newer");
        let words: serde_json::Value = serde_json::from_str(&merged.app_blobs["words"]).unwrap();
        assert_eq!(words["apple"]["reps"], 3);
        assert_eq!(words["banana"]["reps"], 1);
    }

    #[test]
    fn empty_local_restore_protection_blocks_overwriting_missing_remote() {
        let empty = SyncSnapshot::default();
        assert!(local_is_empty(&empty));
        assert!(should_block_empty_overwrite(&empty, None, "icloud"));
        // 远端已有快照时不阻止（允许空机拉取恢复）
        let mut remote = SyncSnapshot::default();
        remote.shows.push(SyncShow {
            feed_url: "https://a.com/rss".into(),
            title: "Show A".into(),
            ..Default::default()
        });
        assert!(!should_block_empty_overwrite(&empty, Some(&remote), "icloud"));
        assert!(!local_is_empty(&remote));
    }
}
