/**
 * [INPUT]: 无外部 crate 业务依赖，仅 serde
 * [OUTPUT]: Show（含 episode_count）/ Episode / Segment / Transcript 与短哈希工具
 * [POS]: 数据契约中枢，被 db、feeds、captions、前端 JSON 共同消费
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Show {
    pub id: String,
    /// youtube | podcast | xiaoyuzhou | qiaomu | single
    pub kind: String,
    pub title: String,
    pub author: Option<String>,
    pub cover: Option<String>,
    pub feed_url: String,
    pub link: Option<String>,
    pub description: Option<String>,
    pub updated_at: i64,
    /// 该节目已入库的单集总数（侧栏与详情「全部」同源）。
    #[serde(default)]
    pub episode_count: i64,
    /// 自上次查看该节目后新发布的未播单集数。
    #[serde(default)]
    pub new_count: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Episode {
    pub id: String,
    pub show_id: String,
    pub guid: String,
    pub title: String,
    pub published: Option<i64>,
    pub duration: Option<f64>,
    pub audio_url: Option<String>,
    pub video_id: Option<String>,
    pub link: Option<String>,
    pub cover: Option<String>,
    pub notes: Option<String>,
    pub transcript_url: Option<String>,
    pub transcript_type: Option<String>,
    /// 是否有乔木精读 / 改写长文（列表「精读」标签与精读 Tab）。
    #[serde(default)]
    pub deep: bool,
    #[serde(default)]
    pub progress: f64,
    #[serde(default)]
    pub has_transcript: bool,
    #[serde(default)]
    pub show_title: Option<String>,
    /// 手动/播毕覆写的已看状态："done" | "unseen" | None（按进度自动判定）。
    #[serde(default)]
    pub watched_override: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct WordTiming {
    pub s: f64,
    pub e: f64,
    pub w: String,
    /// 对齐/识别置信度（0..=1，可选）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score: Option<f32>,
    /// 该词在所属 `Segment.text` 中的 UTF-8 起始字节偏移（可选）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sb: Option<u32>,
    /// 该词在所属 `Segment.text` 中的 UTF-8 结束字节偏移（可选）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eb: Option<u32>,
}

impl WordTiming {
    pub fn plain(s: f64, e: f64, w: String) -> Self {
        Self {
            s,
            e,
            w,
            score: None,
            sb: None,
            eb: None,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Segment {
    pub start: f64,
    pub end: f64,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub words: Option<Vec<WordTiming>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
}

impl Segment {
    pub fn plain(start: f64, end: f64, text: String) -> Self {
        Self {
            start,
            end,
            text,
            words: None,
            speaker: None,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Transcript {
    pub episode_id: String,
    /// youtube | youtube-auto | rss | cloud
    pub source: String,
    pub language: String,
    pub segments: Vec<Segment>,
}

pub fn short_hash(text: &str, len: usize) -> String {
    use sha1::{Digest, Sha1};
    let digest = Sha1::digest(text.as_bytes());
    hex::encode(digest)[..len.min(40)].to_string()
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
