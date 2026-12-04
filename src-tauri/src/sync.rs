/**
 * [INPUT]: db、feeds、net、secrets、ring（AES-256-GCM + SystemRandom）、sha2、flate2
 * [OUTPUT]: 两层跨设备同步引擎（iCloud Drive 含空库保护 / WebDAV / 零注册 E2EE 云同步 + 二维码配对）；同步内容开关 set_options（进度 / 单集内容 / AI 配置 / API Key / 自动同步）与 cloud_wipe
 * [POS]: 为 Settings › 同步提供 10 个 Tauri 命令；密钥永不进 SQLite 或日志，仅存 secrets.rs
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
    /* ── 三种同步方式各自开关，可同时开启（旧版 backend 单选会迁移过来）── */
    #[serde(default)]
    pub cloud_enabled: bool,
    #[serde(default)]
    pub icloud_enabled: bool,
    #[serde(default)]
    pub webdav_enabled: bool,
    /// WebDAV 服务器上的同步目录（拼在地址后面）；空 = 地址本身
    #[serde(default)]
    pub webdav_path: String,
    /// 自选的 iCloud 同步文件夹；空 = iCloud 云盘里的默认目录
    #[serde(default)]
    pub icloud_dir: String,
    /* ── 同步内容开关（与参考端一致）── */
    /// 播放进度与已听状态
    #[serde(default = "yes")]
    pub sync_progress: bool,
    /// 每集的导读 / 精读 / 问答 / 金句 / 章节
    #[serde(default = "yes")]
    pub sync_content: bool,
    /// AI 模型配置（服务商地址与各功能模型，不含 Key）
    #[serde(default)]
    pub sync_ai_config: bool,
    /// API Key：云同步端到端加密；iCloud / WebDAV 以明文存放
    #[serde(default)]
    pub sync_api_keys: bool,
    /// 启动、切回窗口或内容变更时自动同步
    #[serde(default = "yes")]
    pub auto_sync: bool,
    /// 本机 AI 配置的指纹与最后变更时间：判断谁的配置更新
    #[serde(default)]
    pub ai_config_sig: String,
    #[serde(default)]
    pub ai_config_at: i64,
    /// 本机 API Key 指纹账本（仅存 SHA-256 哈希，不存明文密钥），用于检测轮换与 90 天删除墓碑
    #[serde(default)]
    pub key_ledger_local: HashMap<String, LocalKeyRecord>,
}

/// 本机已观测 API Key 的摘要记录（绝不落盘明文）。
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct LocalKeyRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<i64>,
}

fn yes() -> bool {
    true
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
            cloud_enabled: false,
            icloud_enabled: false,
            webdav_enabled: false,
            webdav_path: String::new(),
            icloud_dir: String::new(),
            sync_progress: true,
            sync_content: true,
            sync_ai_config: false,
            sync_api_keys: false,
            auto_sync: true,
            ai_config_sig: String::new(),
            ai_config_at: 0,
            key_ledger_local: HashMap::new(),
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
    pub sync_progress: bool,
    pub sync_content: bool,
    pub sync_ai_config: bool,
    pub sync_api_keys: bool,
    pub auto_sync: bool,
    pub cloud_enabled: bool,
    pub icloud_enabled: bool,
    pub webdav_enabled: bool,
    pub webdav_path: String,
    pub icloud_dir: String,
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
    let raw = crate::db::get_setting(conn, "sync").ok().flatten();
    let mut cfg: SyncConfig = raw.as_deref().and_then(|s| serde_json::from_str(s).ok()).unwrap_or_default();
    // 旧版只有一个 backend：第一次读到时把它迁成对应的开关
    let has_flags = raw.as_deref().is_some_and(|s| s.contains("cloudEnabled") || s.contains("icloudEnabled") || s.contains("webdavEnabled"));
    if !has_flags {
        match cfg.backend.as_str() {
            "cloud" => cfg.cloud_enabled = true,
            "icloud" => cfg.icloud_enabled = true,
            "webdav" => cfg.webdav_enabled = true,
            _ => {}
        }
    }
    cfg
}

/// 开着的同步方式，按「云同步 → iCloud → WebDAV」的顺序跑。
fn enabled_backends(cfg: &SyncConfig) -> Vec<&'static str> {
    let mut v = Vec::new();
    if cfg.cloud_enabled {
        v.push("cloud");
    }
    if cfg.icloud_enabled {
        v.push("icloud");
    }
    if cfg.webdav_enabled {
        v.push("webdav");
    }
    v
}

/// iCloud 同步目录：自选的优先，否则默认目录。
pub fn icloud_dir_for(cfg: &SyncConfig) -> Option<PathBuf> {
    let custom = cfg.icloud_dir.trim();
    if !custom.is_empty() {
        return Some(PathBuf::from(custom));
    }
    icloud_sync_dir()
}

/// WebDAV 完整目录地址 = 服务器地址 + 同步目录。
fn webdav_base(cfg: &SyncConfig) -> String {
    let url = cfg.webdav_url.trim().trim_end_matches('/');
    let path = cfg.webdav_path.trim().trim_matches('/');
    if path.is_empty() {
        url.to_string()
    } else {
        format!("{url}/{path}")
    }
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
        sync_progress: cfg.sync_progress,
        sync_content: cfg.sync_content,
        sync_ai_config: cfg.sync_ai_config,
        sync_api_keys: cfg.sync_api_keys,
        auto_sync: cfg.auto_sync,
        cloud_enabled: cfg.cloud_enabled,
        icloud_enabled: cfg.icloud_enabled,
        webdav_enabled: cfg.webdav_enabled,
        webdav_path: cfg.webdav_path,
        icloud_dir: cfg.icloud_dir,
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
    cfg.cloud_enabled = true;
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
    cfg.cloud_enabled = true;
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

/// 清空云端：删掉中继上的加密快照（中继不支持删除时改写成加密空快照），再退出本机配对。
/// 本机已有的节目与笔记不受影响。
pub async fn cloud_wipe(db: &Mutex<Connection>) -> Result<()> {
    let cfg = {
        let conn = db.lock().map_err(|e| anyhow!("{e}"))?;
        load_config(&conn)
    };
    let raw_code = crate::secrets::get_key(KEYCHAIN_CLOUD)?.ok_or_else(|| anyhow!("尚未创建或加入加密云同步空间"))?;
    let (master, _) = parse_pairing_input(&raw_code)?;
    let keys = derive_keys(&master);
    let relay = effective_relay(&cfg.cloud_relay_url);
    let url = format!("{relay}/v1/spaces/{}/objects/snapshot.bin", keys.space_id);
    let resp = crate::net::client()
        .delete(&url)
        .bearer_auth(&keys.auth_token)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .context("无法连接加密云同步中继服务")?;
    let code = resp.status().as_u16();
    if !(resp.status().is_success() || code == 404) {
        // 中继不支持删除：用加密空快照覆盖，等同清空
        let empty = serde_json::to_vec(&SyncSnapshot { updated_at: now_ms(), ..Default::default() })?;
        let wire = encrypt_envelope(&keys.enc_key, &keys.space_id, "snapshot.bin", &empty)?;
        let put = crate::net::client()
            .put(&url)
            .bearer_auth(&keys.auth_token)
            .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
            .timeout(Duration::from_secs(20))
            .body(wire)
            .send()
            .await
            .context("清空云端数据失败")?;
        if !put.status().is_success() {
            bail!("清空云端数据失败（HTTP {}）", put.status().as_u16());
        }
    }
    let conn = db.lock().map_err(|e| anyhow!("{e}"))?;
    cloud_leave(&conn)
}

/// 同步内容开关（来自设置页）；只改这五项，不动后端与地址。
pub fn set_options(conn: &Connection, patch: &serde_json::Value) -> Result<SyncConfig> {
    let mut cfg = load_config(conn);
    let flag = |k: &str, cur: bool| patch.get(k).and_then(|v| v.as_bool()).unwrap_or(cur);
    cfg.sync_progress = flag("syncProgress", cfg.sync_progress);
    cfg.sync_content = flag("syncContent", cfg.sync_content);
    cfg.sync_ai_config = flag("syncAiConfig", cfg.sync_ai_config);
    cfg.sync_api_keys = flag("syncApiKeys", cfg.sync_api_keys) && cfg.sync_ai_config;
    cfg.auto_sync = flag("autoSync", cfg.auto_sync);
    save_config(conn, &cfg)?;
    Ok(cfg)
}

pub fn cloud_leave(conn: &Connection) -> Result<()> {
    let _ = crate::secrets::set_key(KEYCHAIN_CLOUD, "");
    let mut cfg = load_config(conn);
    if cfg.backend == "cloud" {
        cfg.backend = "off".into();
    }
    cfg.cloud_enabled = false;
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

pub fn icloud_check(cfg: &SyncConfig) -> IcloudCheck {
    let Some(dir) = icloud_dir_for(cfg) else {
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watched_override: Option<String>,
}

/// API Key 账本条目（带更新时间与 90 天删除墓碑，支持轮换与删除传播）。
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncKeyEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<i64>,
}

const KEY_TOMBSTONE_MS: i64 = 90 * 24 * 60 * 60 * 1000;

/// 跨设备同步快照。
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
    /// 稳定单集键（yt:视频 id / guid）→ 内容种类 → 数据
    #[serde(default)]
    pub episode_content: HashMap<String, HashMap<String, String>>,
    /// AI 模型配置（不含 Key，且已剥离仅限本机的 provider）与其最后变更时间
    #[serde(default)]
    pub ai_config: serde_json::Value,
    #[serde(default)]
    pub ai_config_at: i64,
    /// 兼容旧快照的纯键值对 API Key
    #[serde(default)]
    pub api_keys: HashMap<String, String>,
    /// 带时间戳与墓碑的 API Key 账本（支持轮换与跨设备删除）
    #[serde(default)]
    pub api_key_ledger: HashMap<String, SyncKeyEntry>,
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
            episode_content: HashMap::new(),
            ai_config: serde_json::Value::Null,
            ai_config_at: 0,
            api_keys: HashMap::new(),
            api_key_ledger: HashMap::new(),
        }
    }
}

/// 随同步走的单集内容种类（导读 / AI 精读 / 问答 / 金句 / 章节）。
const CONTENT_KINDS: [&str; 6] = ["summary", "article", "chat", "chat-archive", "ai-quotes", "ai-chapters"];

/// AI 模型配置里随同步走的字段：服务商（只有地址与模型）、全局默认与各功能槽位、翻译与精修、思考深度。
const AI_KEYS: [&str; 23] = [
    "providers", "modelSlots", "defaultProvider", "defaultModel", "chatProvider", "chatModel",
    "articleProvider", "articleModel", "guideProvider", "guideModel", "chaptersProvider", "chaptersModel",
    "translateProvider", "translateModel", "translateMode", "translateQuality", "refine", "refineConcurrency",
    "refineThinking", "refineModel", "reviewModel", "thinkingMode", "asrEngine",
];

/// 判断是否为仅限本机生效的 AI 服务商（ollama / lmstudio / CLI 代理 / localhost 地址），不随跨设备同步外发。
fn is_local_only_provider(id: &str, val: &serde_json::Value) -> bool {
    let low = id.to_ascii_lowercase();
    if low == "ollama" || low == "lmstudio" || low.starts_with("agent-") {
        return true;
    }
    if val.get("protocol").and_then(|v| v.as_str()) == Some("cli") {
        return true;
    }
    if val.get("group").and_then(|v| v.as_str()) == Some("local") {
        return true;
    }
    if let Some(url) = val.get("baseUrl").and_then(|v| v.as_str()) {
        let u = url.to_ascii_lowercase();
        if u.contains("://localhost") || u.contains("://127.0.0.1") || u.contains("://[::1]") || u.contains("://0.0.0.0") {
            return true;
        }
    }
    false
}

fn pick_ai_config(app: &serde_json::Value) -> serde_json::Value {
    let mut m = serde_json::Map::new();
    for k in AI_KEYS {
        let Some(v) = app.get(k) else { continue };
        if k == "providers" {
            if let Some(obj) = v.as_object() {
                let mut filtered = serde_json::Map::new();
                for (pid, pval) in obj {
                    if !is_local_only_provider(pid, pval) {
                        filtered.insert(pid.clone(), pval.clone());
                    }
                }
                m.insert(k.to_string(), serde_json::Value::Object(filtered));
                continue;
            }
        }
        // 若全局默认或槽位指向本机服务商，不同步该默认槽位以免污染另一台设备
        if (k == "defaultProvider" || k.ends_with("Provider"))
            && v.as_str().is_some_and(|pid| {
                app.get("providers")
                    .and_then(|p| p.get(pid))
                    .is_some_and(|pv| is_local_only_provider(pid, pv))
                    || pid.starts_with("agent-")
                    || pid == "ollama"
                    || pid == "lmstudio"
            })
        {
            continue;
        }
        m.insert(k.to_string(), v.clone());
    }
    serde_json::Value::Object(m)
}

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

/// 本机可能存有 Key 的账号：各非本机 AI 服务商、云端识别 asr.*、朗读 tts.*。
fn key_accounts(app: &serde_json::Value) -> Vec<String> {
    let mut v: Vec<String> = Vec::new();
    for (section, prefix) in [("providers", ""), ("cloudAsr", "asr."), ("ttsServices", "tts.")] {
        if let Some(o) = app.get(section).and_then(|x| x.as_object()) {
            for (k, val) in o {
                if section == "providers" && is_local_only_provider(k, val) {
                    continue;
                }
                v.push(format!("{prefix}{k}"));
            }
        }
    }
    v
}

/// 单集的稳定键：YouTube 视频 id，否则 guid，否则本地 id（与进度同一套规则）。
fn stable_key(id: String, guid: String, vid: Option<String>) -> String {
    vid.filter(|v| !v.is_empty())
        .map(|v| format!("yt:{v}"))
        .unwrap_or_else(|| if !guid.is_empty() { guid } else { id })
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

    // 单集内容：按键与种类取并集；同一份两边都有时留更完整（更长）的那份
    let mut episode_content = remote.episode_content.clone();
    for (k, kinds) in &local.episode_content {
        let slot = episode_content.entry(k.clone()).or_default();
        for (kind, data) in kinds {
            match slot.get(kind) {
                Some(cur) if cur.len() > data.len() => {}
                _ => {
                    slot.insert(kind.clone(), data.clone());
                }
            }
        }
    }

    // AI 配置：谁改得晚听谁的
    let (ai_config, ai_config_at) = if remote.ai_config_at > local.ai_config_at && !remote.ai_config.is_null() {
        (remote.ai_config.clone(), remote.ai_config_at)
    } else if !local.ai_config.is_null() {
        (local.ai_config.clone(), local.ai_config_at)
    } else {
        (remote.ai_config.clone(), remote.ai_config_at)
    };

    // Key 账本合并：优先按 updated_at 取较新状态（支持轮换与 90 天删除墓碑），兼容旧快照纯 api_keys
    let now = now_ms().max(local.updated_at).max(remote.updated_at);
    let lift_ledger = |snap: &SyncSnapshot| -> HashMap<String, SyncKeyEntry> {
        let mut out = snap.api_key_ledger.clone();
        for (k, v) in &snap.api_keys {
            if !v.trim().is_empty() && !out.contains_key(k) {
                out.insert(
                    k.clone(),
                    SyncKeyEntry {
                        value: Some(v.clone()),
                        updated_at: snap.updated_at,
                        deleted_at: None,
                    },
                );
            }
        }
        out
    };
    let mut api_key_ledger = lift_ledger(local);
    for (k, re) in lift_ledger(remote) {
        match api_key_ledger.get(&k) {
            Some(le) if le.updated_at >= re.updated_at => {}
            _ => {
                api_key_ledger.insert(k, re);
            }
        }
    }
    api_key_ledger.retain(|_, entry| match entry.deleted_at {
        Some(dt) => now.saturating_sub(dt) <= KEY_TOMBSTONE_MS,
        None => entry
            .value
            .as_deref()
            .is_some_and(|v| !v.trim().is_empty()),
    });
    let mut api_keys = HashMap::new();
    for (k, entry) in &api_key_ledger {
        if entry.deleted_at.is_none() {
            if let Some(v) = entry.value.as_deref().filter(|s| !s.trim().is_empty()) {
                api_keys.insert(k.clone(), v.to_string());
            }
        }
    }

    SyncSnapshot {
        version: 1,
        updated_at: now,
        shows,
        progress,
        app_blobs,
        sync_prefs,
        episode_digests,
        episode_content,
        ai_config,
        ai_config_at,
        api_keys,
        api_key_ledger,
    }
}

/// 检查空库恢复保护：当远端快照缺失且本机为空库时，拒绝覆盖远端以防误抹云端数据。
pub fn should_block_empty_overwrite(local: &SyncSnapshot, remote: Option<&SyncSnapshot>, backend: &str) -> bool {
    remote.is_none() && local_is_empty(local) && backend == "icloud"
}

fn export_local_snapshot(conn: &Connection, cfg: &mut SyncConfig) -> Result<SyncSnapshot> {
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
            "SELECT e.id, e.guid, e.video_id, e.progress, e.heard_at, e.title, COALESCE(s.feed_url, ''), e.watched_override
             FROM episodes e LEFT JOIN shows s ON s.id = e.show_id
             WHERE (e.progress > 1.0 OR e.heard_at > 0 OR e.watched_override IS NOT NULL) AND ?1",
        )?;
        let rows = st.query_map([cfg.sync_progress], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, f64>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, Option<String>>(7)?,
            ))
        })?;
        for (id, guid, vid, prog, heard, title, feed, watched_override) in rows.flatten() {
            let key = stable_key(id, guid, vid);
            progress.insert(
                key,
                SyncProgress {
                    progress: prog,
                    heard_at: heard,
                    show_feed: feed,
                    title,
                    watched_override,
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

    // 单集内容（导读 / 精读 / 问答 / 金句 / 章节）
    let mut episode_content: HashMap<String, HashMap<String, String>> = HashMap::new();
    if cfg.sync_content {
        let mut st = conn.prepare(&format!(
            "SELECT e.id, e.guid, e.video_id, b.kind, b.data FROM blobs b JOIN episodes e ON e.id = b.episode_id
             WHERE b.kind IN ({})",
            CONTENT_KINDS.iter().map(|k| format!("'{k}'")).collect::<Vec<_>>().join(",")
        ))?;
        let rows = st.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?))
        })?;
        for (id, guid, vid, kind, data) in rows.flatten() {
            episode_content.entry(stable_key(id, guid, vid)).or_default().insert(kind, data);
        }
    }

    // AI 配置：结合前端显式记录的 aiConfigUpdatedAt 与指纹变化判断更新时间
    let app = crate::db::get_setting(conn, "app")
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .unwrap_or(serde_json::Value::Null);
    let now = now_ms();
    let (ai_config, ai_config_at) = if cfg.sync_ai_config {
        let ai = pick_ai_config(&app);
        let sig = sha256_hex(&ai.to_string());
        let explicit_ts = app["aiConfigUpdatedAt"].as_i64().unwrap_or(0);
        if sig != cfg.ai_config_sig {
            cfg.ai_config_sig = sig;
            cfg.ai_config_at = explicit_ts.max(now);
        } else if explicit_ts > cfg.ai_config_at {
            cfg.ai_config_at = explicit_ts;
        }
        (ai, cfg.ai_config_at)
    } else {
        (serde_json::Value::Null, 0)
    };

    let mut api_keys = HashMap::new();
    let mut api_key_ledger = HashMap::new();
    if cfg.sync_ai_config && cfg.sync_api_keys {
        let mut accounts: HashSet<String> = key_accounts(&app).into_iter().collect();
        accounts.extend(cfg.key_ledger_local.keys().cloned());
        let mut expired = Vec::new();
        for account in accounts {
            let cur = crate::secrets::get_key(&account)
                .ok()
                .flatten()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            match cur {
                Some(val) => {
                    let h = sha256_hex(&val);
                    let updated_at = match cfg.key_ledger_local.get(&account) {
                        Some(rec) if rec.deleted_at.is_none() && rec.hash.as_deref() == Some(h.as_str()) => {
                            rec.updated_at.max(1)
                        }
                        _ => {
                            cfg.key_ledger_local.insert(
                                account.clone(),
                                LocalKeyRecord {
                                    hash: Some(h),
                                    updated_at: now,
                                    deleted_at: None,
                                },
                            );
                            now
                        }
                    };
                    api_keys.insert(account.clone(), val.clone());
                    api_key_ledger.insert(
                        account,
                        SyncKeyEntry {
                            value: Some(val),
                            updated_at,
                            deleted_at: None,
                        },
                    );
                }
                None => {
                    if let Some(prev) = cfg.key_ledger_local.get(&account).cloned() {
                        if prev.hash.is_some() && prev.deleted_at.is_none() {
                            // 曾同步过但本机已清除：写入 90 天删除墓碑
                            cfg.key_ledger_local.insert(
                                account.clone(),
                                LocalKeyRecord {
                                    hash: None,
                                    updated_at: now,
                                    deleted_at: Some(now),
                                },
                            );
                            api_key_ledger.insert(
                                account,
                                SyncKeyEntry {
                                    value: None,
                                    updated_at: now,
                                    deleted_at: Some(now),
                                },
                            );
                        } else if let Some(dt) = prev.deleted_at {
                            if now.saturating_sub(dt) <= KEY_TOMBSTONE_MS {
                                api_key_ledger.insert(
                                    account,
                                    SyncKeyEntry {
                                        value: None,
                                        updated_at: prev.updated_at.max(dt),
                                        deleted_at: Some(dt),
                                    },
                                );
                            } else {
                                expired.push(account);
                            }
                        }
                    }
                }
            }
        }
        for k in expired {
            cfg.key_ledger_local.remove(&k);
        }
    }

    Ok(SyncSnapshot {
        version: 1,
        updated_at: now,
        shows,
        progress,
        app_blobs,
        sync_prefs,
        episode_digests: HashMap::new(),
        episode_content,
        ai_config,
        ai_config_at,
        api_keys,
        api_key_ledger,
    })
}

fn apply_merged_to_db(conn: &Connection, merged: &SyncSnapshot, cfg: &mut SyncConfig) -> Result<(usize, usize, usize)> {
    // 1. 合并 _app blobs（notes/favorites/words/queue/research-threads）
    for (kind, data) in &merged.app_blobs {
        crate::db::set_blob(conn, "_app", kind, data)?;
    }

    // 2. 合并单集播放进度与已看状态（按 video_id 或 guid 匹配）
    let mut merged_progress = 0usize;
    for (key, rec) in merged.progress.iter().filter(|_| cfg.sync_progress) {
        let updated = if let Some(vid) = key.strip_prefix("yt:") {
            conn.execute(
                "UPDATE episodes SET progress=?1, heard_at=?2, watched_override=?3
                 WHERE video_id=?4 AND (heard_at < ?2 OR (heard_at = ?2 AND progress < ?1))",
                rusqlite::params![rec.progress, rec.heard_at, rec.watched_override, vid],
            )?
        } else {
            conn.execute(
                "UPDATE episodes SET progress=?1, heard_at=?2, watched_override=?3
                 WHERE (guid=?4 OR id=?4) AND (heard_at < ?2 OR (heard_at = ?2 AND progress < ?1))",
                rusqlite::params![rec.progress, rec.heard_at, rec.watched_override, key],
            )?
        };
        merged_progress += updated;
    }

    // 2b. 单集内容：只补本机没有的，绝不覆盖本机已生成的
    if cfg.sync_content {
        let mut find = conn.prepare(
            "SELECT id FROM episodes WHERE (video_id = ?1 AND ?1 <> '') OR guid = ?2 OR id = ?2 LIMIT 1",
        )?;
        for (key, kinds) in &merged.episode_content {
            let (vid, other) = key.strip_prefix("yt:").map_or(("", key.as_str()), |v| (v, ""));
            let Ok(ep_id) = find.query_row(rusqlite::params![vid, other], |r| r.get::<_, String>(0)) else { continue };
            for (kind, data) in kinds {
                if CONTENT_KINDS.contains(&kind.as_str()) && crate::db::get_blob(conn, &ep_id, kind)?.is_none() {
                    crate::db::set_blob(conn, &ep_id, kind, data)?;
                }
            }
        }
    }

    // 2c. 远端 AI 配置更新：保留本机独占 provider（ollama/lmstudio/CLI/localhost），写入其余配置并对齐指纹
    if cfg.sync_ai_config && merged.ai_config_at > cfg.ai_config_at {
        if let Some(remote_ai) = merged.ai_config.as_object() {
            let mut app_obj = crate::db::get_setting(conn, "app")
                .ok()
                .flatten()
                .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
                .and_then(|v| v.as_object().cloned())
                .unwrap_or_default();
            for (k, v) in remote_ai {
                if k == "providers" {
                    let mut next_providers = v.as_object().cloned().unwrap_or_default();
                    if let Some(local_providers) = app_obj.get("providers").and_then(|x| x.as_object()) {
                        for (pid, pval) in local_providers {
                            if is_local_only_provider(pid, pval) {
                                next_providers.insert(pid.clone(), pval.clone());
                            }
                        }
                    }
                    app_obj.insert(k.clone(), serde_json::Value::Object(next_providers));
                } else {
                    app_obj.insert(k.clone(), v.clone());
                }
            }
            app_obj.insert("aiConfigUpdatedAt".into(), serde_json::json!(merged.ai_config_at));
            let app = serde_json::Value::Object(app_obj);
            if let Ok(raw) = serde_json::to_string(&app) {
                let _ = crate::db::set_setting(conn, "app", &raw);
            }
            cfg.ai_config_sig = sha256_hex(&pick_ai_config(&app).to_string());
            cfg.ai_config_at = merged.ai_config_at;
        }
    }

    // 2d. API Key 账本应用：支持轮换覆盖与 90 天删除墓碑，同时兼容旧快照 api_keys
    if cfg.sync_ai_config && cfg.sync_api_keys {
        if !merged.api_key_ledger.is_empty() {
            for (account, entry) in &merged.api_key_ledger {
                let local_ts = cfg
                    .key_ledger_local
                    .get(account)
                    .map(|r| r.updated_at)
                    .unwrap_or(0);
                if let Some(dt) = entry.deleted_at {
                    if entry.updated_at > local_ts {
                        let _ = crate::secrets::set_key(account, "");
                        cfg.key_ledger_local.insert(
                            account.clone(),
                            LocalKeyRecord {
                                hash: None,
                                updated_at: entry.updated_at,
                                deleted_at: Some(dt),
                            },
                        );
                    }
                } else if let Some(val) = entry.value.as_deref().filter(|s| !s.trim().is_empty()) {
                    if !crate::secrets::has_key(account) || entry.updated_at > local_ts {
                        let _ = crate::secrets::set_key(account, val);
                        cfg.key_ledger_local.insert(
                            account.clone(),
                            LocalKeyRecord {
                                hash: Some(sha256_hex(val)),
                                updated_at: entry.updated_at,
                                deleted_at: None,
                            },
                        );
                    }
                }
            }
        } else {
            for (account, key) in &merged.api_keys {
                if !crate::secrets::has_key(account) && !key.trim().is_empty() {
                    let _ = crate::secrets::set_key(account, key);
                }
            }
        }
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

async fn read_remote_snapshot(cfg: &SyncConfig, backend: &str) -> Result<Option<SyncSnapshot>> {
    match backend {
        "icloud" => {
            let dir = icloud_dir_for(cfg).ok_or_else(|| anyhow!("当前设备未开启 iCloud 云盘"))?;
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
            let base = webdav_base(cfg);
            let base = base.as_str();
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

async fn write_remote_snapshot(cfg: &SyncConfig, backend: &str, snap: &SyncSnapshot) -> Result<()> {
    let json = serde_json::to_vec(snap)?;
    match backend {
        "icloud" => {
            let dir = icloud_dir_for(cfg).ok_or_else(|| anyhow!("当前设备未开启 iCloud 云盘"))?;
            tokio::fs::create_dir_all(&dir).await?;
            let dest = dir.join("snapshot.json");
            let tmp = dir.join(format!(".snapshot-{}.tmp", uuid::Uuid::new_v4().simple()));
            tokio::fs::write(&tmp, &json).await?;
            tokio::fs::rename(&tmp, &dest).await?;
            Ok(())
        }
        "webdav" => {
            let base = webdav_base(cfg);
            let base = base.as_str();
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

/// 依次同步每一种开着的方式；一种失败不挡其它，全部失败才报错。
pub async fn sync_now(db: &Mutex<Connection>) -> Result<SyncReport> {
    let cfg = {
        let conn = db.lock().map_err(|e| anyhow!("{e}"))?;
        load_config(&conn)
    };
    let backends = enabled_backends(&cfg);
    if backends.is_empty() {
        bail!("请先开启一种同步方式");
    }
    let mut total: Option<SyncReport> = None;
    let mut errors: Vec<String> = Vec::new();
    for b in backends {
        match sync_one(db, b).await {
            Ok(r) => {
                total = Some(match total {
                    None => r,
                    Some(t) => SyncReport {
                        backend: format!("{}+{}", t.backend, r.backend),
                        pulled_shows: t.pulled_shows + r.pulled_shows,
                        merged_progress: t.merged_progress.max(r.merged_progress),
                        merged_notes: t.merged_notes.max(r.merged_notes),
                        merged_words: t.merged_words.max(r.merged_words),
                        uploaded: t.uploaded || r.uploaded,
                        synced_at: t.synced_at.max(r.synced_at),
                        note: t.note.or(r.note),
                    },
                });
            }
            Err(e) => errors.push(format!("{}：{e}", match b { "cloud" => "云同步", "icloud" => "iCloud", _ => "WebDAV" })),
        }
    }
    match total {
        Some(mut r) => {
            if !errors.is_empty() {
                r.note = Some(errors.join("；"));
            }
            Ok(r)
        }
        None => Err(anyhow!("{}", errors.join("；"))),
    }
}

/// 立即执行一次双向同步：拉取远端 → 空库保护检查 → 6 路并发拉取新订阅（8s/节目、25s 总限）→ 确定性合并 → 写回本地与远端。
async fn sync_one(db: &Mutex<Connection>, backend: &str) -> Result<SyncReport> {
    let (mut cfg, local) = {
        let conn = db.lock().map_err(|e| anyhow!("{e}"))?;
        let mut cfg = load_config(&conn);
        let snap = export_local_snapshot(&conn, &mut cfg)?;
        (cfg, snap)
    };
    let remote_res = read_remote_snapshot(&cfg, backend).await;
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
    if should_block_empty_overwrite(&local, remote.as_ref(), backend) {
        let msg = "当前设备为空库且未检测到云端快照，已跳过写入以防覆盖旧数据".to_string();
        cfg.last_error = None;
        if let Ok(conn) = db.lock() {
            let _ = save_config(&conn, &cfg);
        }
        return Ok(SyncReport {
            backend: backend.into(),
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
        apply_merged_to_db(&conn, &merged, &mut cfg)?
    };

    // 本机关掉了「同步 API Key」：上传时把 Key 与账本一并撤下，云端不再留存
    let mut upload = merged.clone();
    if !(cfg.sync_ai_config && cfg.sync_api_keys) {
        upload.api_keys.clear();
        upload.api_key_ledger.clear();
    }
    write_remote_snapshot(&cfg, backend, &upload).await.map_err(|err| {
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
        backend: backend.into(),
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
    fn merge_keeps_richer_content_newer_ai_config_and_local_keys() {
        let mut local = SyncSnapshot::default();
        let mut remote = SyncSnapshot::default();
        local.episode_content.insert("yt:a".into(), HashMap::from([("summary".into(), "short".into())]));
        remote.episode_content.insert("yt:a".into(), HashMap::from([("summary".into(), "a much longer guide".into())]));
        remote.episode_content.insert("guid-b".into(), HashMap::from([("chat".into(), "[]".into())]));
        local.ai_config = serde_json::json!({"defaultProvider": "ollama"});
        local.ai_config_at = 10;
        remote.ai_config = serde_json::json!({"defaultProvider": "deepseek"});
        remote.ai_config_at = 20;
        local.api_keys.insert("deepseek".into(), "local-key".into());
        remote.api_keys.insert("deepseek".into(), "remote-key".into());
        remote.api_keys.insert("openai".into(), "remote-openai".into());

        let m = merge_snapshots(&local, &remote);
        assert_eq!(m.episode_content["yt:a"]["summary"], "a much longer guide");
        assert!(m.episode_content.contains_key("guid-b"));
        assert_eq!(m.ai_config["defaultProvider"], "deepseek");
        assert_eq!(m.ai_config_at, 20);
        assert_eq!(m.api_keys["deepseek"], "local-key");
        assert_eq!(m.api_keys["openai"], "remote-openai");
    }

    #[test]
    fn legacy_single_backend_becomes_its_switch() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);").unwrap();
        crate::db::set_setting(&conn, "sync", r#"{"backend":"webdav","webdavUrl":"https://dav.example.com/dav/"}"#).unwrap();
        let cfg = load_config(&conn);
        assert!(cfg.webdav_enabled && !cfg.cloud_enabled && !cfg.icloud_enabled);
        assert_eq!(enabled_backends(&cfg), vec!["webdav"]);
        // 新版里显式关掉的不会被迁移逻辑重新打开
        crate::db::set_setting(&conn, "sync", r#"{"backend":"webdav","webdavEnabled":false}"#).unwrap();
        assert!(enabled_backends(&load_config(&conn)).is_empty());
    }

    #[test]
    fn webdav_base_joins_server_and_folder() {
        let mut cfg = SyncConfig { webdav_url: "https://dav.jianguoyun.com/dav/".into(), ..Default::default() };
        assert_eq!(webdav_base(&cfg), "https://dav.jianguoyun.com/dav");
        cfg.webdav_path = "/Subpodcast/".into();
        assert_eq!(webdav_base(&cfg), "https://dav.jianguoyun.com/dav/Subpodcast");
    }

    #[test]
    fn old_snapshots_without_new_fields_still_parse() {
        let snap: SyncSnapshot = serde_json::from_str(r#"{"version":1,"updatedAt":5}"#).unwrap();
        assert!(snap.episode_content.is_empty() && snap.api_keys.is_empty() && snap.ai_config.is_null());
        let cfg: SyncConfig = serde_json::from_str(r#"{"backend":"cloud"}"#).unwrap();
        assert!(cfg.sync_progress && cfg.sync_content && cfg.auto_sync && !cfg.sync_ai_config && !cfg.sync_api_keys);
    }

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
                watched_override: None,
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
                watched_override: None,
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

    #[test]
    fn ai_config_strips_local_only_providers_and_ledger_handles_rotation_and_tombstone() {
        let app = serde_json::json!({
            "providers": {
                "ollama": { "baseUrl": "http://localhost:11434/v1", "group": "local" },
                "agent-claude": { "protocol": "cli", "group": "agent" },
                "custom-local": { "baseUrl": "http://127.0.0.1:8080/v1" },
                "deepseek": { "baseUrl": "https://api.deepseek.com/v1", "group": "cloud" }
            },
            "defaultProvider": "ollama",
            "translateProvider": "deepseek"
        });
        let picked = pick_ai_config(&app);
        let providers = picked["providers"].as_object().unwrap();
        assert!(providers.contains_key("deepseek"));
        assert!(!providers.contains_key("ollama"));
        assert!(!providers.contains_key("agent-claude"));
        assert!(!providers.contains_key("custom-local"));
        assert!(picked.get("defaultProvider").is_none());
        assert_eq!(picked["translateProvider"], "deepseek");

        let now = now_ms();
        let mut local = SyncSnapshot { updated_at: now - 10_000, ..Default::default() };
        local.api_key_ledger.insert(
            "deepseek".into(),
            SyncKeyEntry { value: Some("old-key".into()), updated_at: now - 5_000, deleted_at: None },
        );
        local.api_key_ledger.insert(
            "openai".into(),
            SyncKeyEntry { value: Some("stale-openai".into()), updated_at: now - 8_000, deleted_at: None },
        );
        let mut remote = SyncSnapshot { updated_at: now, ..Default::default() };
        remote.api_key_ledger.insert(
            "deepseek".into(),
            SyncKeyEntry { value: Some("rotated-key".into()), updated_at: now - 1_000, deleted_at: None },
        );
        remote.api_key_ledger.insert(
            "openai".into(),
            SyncKeyEntry { value: None, updated_at: now - 1_000, deleted_at: Some(now - 1_000) },
        );
        remote.api_key_ledger.insert(
            "expired".into(),
            SyncKeyEntry {
                value: None,
                updated_at: now - KEY_TOMBSTONE_MS - 1_000,
                deleted_at: Some(now - KEY_TOMBSTONE_MS - 1_000),
            },
        );
        let merged = merge_snapshots(&local, &remote);
        assert_eq!(merged.api_keys.get("deepseek").map(String::as_str), Some("rotated-key"));
        assert!(!merged.api_keys.contains_key("openai"));
        assert!(merged.api_key_ledger["openai"].deleted_at.is_some());
        assert!(!merged.api_key_ledger.contains_key("expired"));
    }
}
