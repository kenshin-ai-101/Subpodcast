/**
 * [INPUT]: 依赖 model、rusqlite
 * [OUTPUT]: shows/episodes/transcripts/blobs/settings/tr_cache/listens；sync_episodes / clear_show_videos / set_duration / fill_video_duration / dedupe_show_episodes；count_episodes / list_shows.episode_count；search_library / library_stats（含 indexed_shows：研究工作台可检索范围）
 * [POS]: 本机持久化唯一入口；upsert_show 同步 kind/feed_url；刷新用 sync 删孤儿；侧栏数量=入库 COUNT（全量）
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use crate::model::*;
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;

/// GUI 与 CLI/MCP 共用的 SQLite 文件名（位于应用数据目录下）
pub const DB_FILE: &str = "library.db";

pub fn open(path: &Path) -> Result<Connection> {
    let conn = Connection::open(path)?;
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA synchronous=NORMAL;
         PRAGMA busy_timeout=5000;
         CREATE TABLE IF NOT EXISTS shows(
            id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, author TEXT, cover TEXT,
            feed_url TEXT NOT NULL, link TEXT, description TEXT, updated_at INTEGER NOT NULL DEFAULT 0);
         CREATE TABLE IF NOT EXISTS episodes(
            id TEXT PRIMARY KEY, show_id TEXT NOT NULL, guid TEXT NOT NULL, title TEXT NOT NULL,
            published INTEGER, duration REAL, audio_url TEXT, video_id TEXT, link TEXT, cover TEXT, notes TEXT,
            transcript_url TEXT, transcript_type TEXT, progress REAL NOT NULL DEFAULT 0);
         CREATE INDEX IF NOT EXISTS episodes_show ON episodes(show_id, published DESC);
         CREATE TABLE IF NOT EXISTS transcripts(
            episode_id TEXT PRIMARY KEY, source TEXT NOT NULL, language TEXT NOT NULL, segments TEXT NOT NULL, created_at INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS blobs(
            episode_id TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(episode_id, kind));
         CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS tr_cache(key TEXT PRIMARY KEY, value TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS listens(
            day TEXT NOT NULL, hour INTEGER NOT NULL, episode_id TEXT NOT NULL, show_id TEXT NOT NULL,
            seconds REAL NOT NULL, translated INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(day, hour, episode_id));",
    )?;
    // 旧库补 deep 列；原精读站单集回填为 1
    let has_deep: bool = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('episodes') WHERE name='deep'",
        [],
        |r| r.get::<_, i64>(0),
    )? > 0;
    if !has_deep {
        conn.execute_batch(
            "ALTER TABLE episodes ADD COLUMN deep INTEGER NOT NULL DEFAULT 0;
             UPDATE episodes SET deep=1 WHERE transcript_type='qiaomu';",
        )?;
    }
    // 最近收听时间：首页「继续收听」按此排序
    let has_heard: bool = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('episodes') WHERE name='heard_at'",
        [],
        |r| r.get::<_, i64>(0),
    )? > 0;
    if !has_heard {
        conn.execute_batch("ALTER TABLE episodes ADD COLUMN heard_at INTEGER NOT NULL DEFAULT 0;")?;
    }
    // 节目未读计数基线：升级老库时回填当前时间，避免首次升级后出现数百条假未读
    let has_seen_at: bool = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('shows') WHERE name='seen_at'",
        [],
        |r| r.get::<_, i64>(0),
    )? > 0;
    if !has_seen_at {
        conn.execute_batch("ALTER TABLE shows ADD COLUMN seen_at INTEGER;")?;
        conn.execute(
            "UPDATE shows SET seen_at=?1 WHERE seen_at IS NULL",
            [now_ms()],
        )?;
    }
    // 手动/播毕覆写的已看标记："done" | "unseen" | NULL
    let has_watched: bool = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('episodes') WHERE name='watched_override'",
        [],
        |r| r.get::<_, i64>(0),
    )? > 0;
    if !has_watched {
        conn.execute_batch("ALTER TABLE episodes ADD COLUMN watched_override TEXT;")?;
    }
    // schema 版本化迁移：补足高频排序索引，加速首页最近收听与全库按时间拉取
    let user_ver: i64 = conn.query_row("PRAGMA user_version;", [], |r| r.get(0))?;
    if user_ver < 1 {
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS episodes_heard ON episodes(heard_at DESC);
             CREATE INDEX IF NOT EXISTS episodes_pub ON episodes(published DESC);
             PRAGMA user_version = 1;",
        )?;
    }
    Ok(conn)
}

pub fn upsert_show(conn: &Connection, s: &Show) -> Result<()> {
    conn.execute(
        "INSERT INTO shows(id,kind,title,author,cover,feed_url,link,description,updated_at,seen_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
         ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, title=excluded.title, author=excluded.author,
         cover=COALESCE(excluded.cover, shows.cover), feed_url=excluded.feed_url, link=COALESCE(excluded.link, shows.link),
         description=COALESCE(excluded.description, shows.description), updated_at=excluded.updated_at",
        params![
            s.id,
            s.kind,
            s.title,
            s.author,
            s.cover,
            s.feed_url,
            s.link,
            s.description,
            s.updated_at,
            now_ms()
        ],
    )?;
    Ok(())
}

pub fn mark_show_seen(conn: &Connection, show_id: &str) -> Result<()> {
    conn.execute(
        "UPDATE shows SET seen_at=?1 WHERE id=?2",
        params![now_ms(), show_id],
    )?;
    Ok(())
}

#[allow(dead_code)]
pub fn find_episode_ids_by_video(conn: &Connection, video_id: &str) -> Result<Vec<String>> {
    let mut st = conn.prepare("SELECT id FROM episodes WHERE video_id=?1")?;
    let rows = st
        .query_map([video_id], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn upsert_episodes(conn: &mut Connection, eps: &[Episode]) -> Result<()> {
    let tx = conn.transaction()?;
    {
        let mut st = tx.prepare(
            "INSERT INTO episodes(id,show_id,guid,title,published,duration,audio_url,video_id,link,cover,notes,transcript_url,transcript_type,deep)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
             ON CONFLICT(id) DO UPDATE SET title=excluded.title,
             published=COALESCE(excluded.published, episodes.published),
             duration=COALESCE(excluded.duration, episodes.duration),
             audio_url=COALESCE(excluded.audio_url, episodes.audio_url),
             video_id=COALESCE(NULLIF(episodes.video_id, ''), excluded.video_id),
             link=COALESCE(excluded.link, episodes.link),
             cover=COALESCE(excluded.cover, episodes.cover),
             notes=COALESCE(excluded.notes, episodes.notes),
             transcript_url=COALESCE(excluded.transcript_url, episodes.transcript_url),
             transcript_type=COALESCE(excluded.transcript_type, episodes.transcript_type),
             deep=MAX(episodes.deep, excluded.deep)",
        )?;
        for e in eps {
            st.execute(params![
                e.id, e.show_id, e.guid, e.title, e.published, e.duration, e.audio_url, e.video_id,
                e.link, e.cover, e.notes, e.transcript_url, e.transcript_type, e.deep as i64
            ])?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// 写入本批单集后删掉同节目下被换 guid 的旧行（先按标题把进度/字幕吸到新行）。
pub fn sync_episodes(conn: &mut Connection, show_id: &str, eps: &[Episode]) -> Result<()> {
    let tx = conn.transaction()?;
    {
        let mut st = tx.prepare(
            "INSERT INTO episodes(id,show_id,guid,title,published,duration,audio_url,video_id,link,cover,notes,transcript_url,transcript_type,deep)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
             ON CONFLICT(id) DO UPDATE SET title=excluded.title,
             published=COALESCE(excluded.published, episodes.published),
             duration=COALESCE(excluded.duration, episodes.duration),
             audio_url=COALESCE(excluded.audio_url, episodes.audio_url),
             video_id=COALESCE(NULLIF(episodes.video_id, ''), excluded.video_id),
             link=COALESCE(excluded.link, episodes.link),
             cover=COALESCE(excluded.cover, episodes.cover),
             notes=COALESCE(excluded.notes, episodes.notes),
             transcript_url=excluded.transcript_url, transcript_type=excluded.transcript_type,
             deep=excluded.deep",
        )?;
        for e in eps {
            st.execute(params![
                e.id, e.show_id, e.guid, e.title, e.published, e.duration, e.audio_url, e.video_id,
                e.link, e.cover, e.notes, e.transcript_url, e.transcript_type, e.deep as i64
            ])?;
        }
    }
    let keep: std::collections::HashSet<&str> = eps.iter().map(|e| e.id.as_str()).collect();
    let by_key: std::collections::HashMap<String, &Episode> = {
        let mut m = std::collections::HashMap::new();
        for e in eps {
            m.entry(crate::feeds::episode_dedupe_key(&e.title))
                .or_insert(e);
        }
        m
    };
    let orphans: Vec<(String, String, f64, bool)> = {
        let mut st = tx.prepare(
            "SELECT e.id, e.title, e.progress,
                    EXISTS(SELECT 1 FROM transcripts t WHERE t.episode_id=e.id)
             FROM episodes e WHERE e.show_id=?1",
        )?;
        let rows = st
            .query_map([show_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, f64>(2)?,
                    r.get::<_, i64>(3)? != 0,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows.into_iter()
            .filter(|(id, _, _, _)| !keep.contains(id.as_str()))
            .collect()
    };
    for (id, title, progress, has_tr) in orphans {
        let key = crate::feeds::episode_dedupe_key(&title);
        if let Some(keeper) = by_key.get(&key) {
            absorb_episode(&tx, &keeper.id, &id)?;
        } else if progress > 0.01 || has_tr {
            // 已听/已有字幕但不在本批（窗口外）：保留，避免误删
            continue;
        } else {
            delete_episode_cascade(&tx, &id)?;
        }
    }
    dedupe_show_episodes(&tx, show_id)?;
    tx.commit()?;
    Ok(())
}

fn delete_episode_cascade(conn: &Connection, id: &str) -> Result<()> {
    let tm_id = format!("tm:{id}");
    conn.execute("DELETE FROM transcripts WHERE episode_id=?1", [id])?;
    conn.execute(
        "DELETE FROM blobs WHERE episode_id=?1 OR episode_id=?2",
        params![id, &tm_id],
    )?;
    conn.execute("DELETE FROM episodes WHERE id=?1", [id])?;
    Ok(())
}

/// 把 loser 的进度/字幕/blobs 并入 keeper，再删 loser。
fn absorb_episode(conn: &Connection, keeper_id: &str, loser_id: &str) -> Result<()> {
    if keeper_id == loser_id {
        return Ok(());
    }
    let (kp, kh, k_vid, k_audio, k_cover, k_watched): (
        f64,
        i64,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    ) = conn.query_row(
        "SELECT progress, heard_at, video_id, audio_url, cover, watched_override FROM episodes WHERE id=?1",
        [keeper_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
    )?;
    let (lp, lh, l_vid, l_audio, l_cover, l_watched): (
        f64,
        i64,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    ) = conn.query_row(
        "SELECT progress, heard_at, video_id, audio_url, cover, watched_override FROM episodes WHERE id=?1",
        [loser_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
    )?;
    let vid = k_vid.filter(|v| !v.is_empty()).or_else(|| l_vid.filter(|v| !v.is_empty()));
    let audio = k_audio
        .filter(|v| !v.is_empty())
        .or_else(|| l_audio.filter(|v| !v.is_empty()));
    let cover = k_cover
        .filter(|v| !v.is_empty())
        .or_else(|| l_cover.filter(|v| !v.is_empty()));
    let watched = k_watched.or(l_watched);
    conn.execute(
        "UPDATE episodes SET progress=?1, heard_at=?2, video_id=?3, audio_url=?4, cover=?5, watched_override=?6 WHERE id=?7",
        params![kp.max(lp), kh.max(lh), vid, audio, cover, watched, keeper_id],
    )?;
    let keeper_has_tr: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM transcripts WHERE episode_id=?1)",
        [keeper_id],
        |r| r.get::<_, i64>(0),
    )? != 0;
    if !keeper_has_tr {
        conn.execute(
            "UPDATE transcripts SET episode_id=?1 WHERE episode_id=?2",
            params![keeper_id, loser_id],
        )?;
    }
    for (from_id, to_id) in [
        (loser_id.to_string(), keeper_id.to_string()),
        (format!("tm:{loser_id}"), format!("tm:{keeper_id}")),
    ] {
        let kinds: Vec<(String, String)> = {
            let mut st = conn.prepare("SELECT kind, data FROM blobs WHERE episode_id=?1")?;
            let rows = st
                .query_map([&from_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        for (kind, data) in kinds {
            let exists: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM blobs WHERE episode_id=?1 AND kind=?2)",
                params![&to_id, &kind],
                |r| r.get::<_, i64>(0),
            )? != 0;
            if !exists {
                conn.execute(
                    "INSERT INTO blobs(episode_id,kind,data) VALUES(?1,?2,?3)",
                    params![&to_id, kind, data],
                )?;
            }
        }
    }
    // 合并收听记录，避免 loser 被删后统计孤立
    conn.execute(
        "INSERT INTO listens(day,hour,episode_id,show_id,seconds,translated)
         SELECT day, hour, ?1, show_id, seconds, translated FROM listens WHERE episode_id=?2
         ON CONFLICT(day,hour,episode_id) DO UPDATE SET
           seconds = listens.seconds + excluded.seconds,
           translated = MAX(listens.translated, excluded.translated)",
        params![keeper_id, loser_id],
    )?;
    conn.execute("DELETE FROM listens WHERE episode_id=?1", [loser_id])?;
    delete_episode_cascade(conn, loser_id)?;
    Ok(())
}

/// 同节目同标题（期号键）多行时只留一条：进度高 / 有字幕 / 有视频 优先。
pub fn dedupe_show_episodes(conn: &Connection, show_id: &str) -> Result<u32> {
    #[derive(Clone)]
    struct Row {
        id: String,
        title: String,
        progress: f64,
        has_tr: bool,
        has_vid: bool,
        has_audio: bool,
        published: i64,
    }
    let rows: Vec<Row> = {
        let mut st = conn.prepare(
            "SELECT e.id, e.title, e.progress,
                    EXISTS(SELECT 1 FROM transcripts t WHERE t.episode_id=e.id),
                    COALESCE(e.video_id,''), COALESCE(e.audio_url,''), COALESCE(e.published,0)
             FROM episodes e WHERE e.show_id=?1",
        )?;
        let mapped: Vec<_> = st
            .query_map([show_id], |r| {
                let vid: String = r.get(4)?;
                let audio: String = r.get(5)?;
                Ok(Row {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    progress: r.get(2)?,
                    has_tr: r.get::<_, i64>(3)? != 0,
                    has_vid: !vid.is_empty(),
                    has_audio: !audio.is_empty(),
                    published: r.get(6)?,
                })
            })?
            .collect();
        mapped.into_iter().filter_map(|r| r.ok()).collect()
    };
    use std::collections::HashMap;
    let mut groups: HashMap<String, Vec<Row>> = HashMap::new();
    for r in rows {
        groups
            .entry(crate::feeds::episode_dedupe_key(&r.title))
            .or_default()
            .push(r);
    }
    let mut removed = 0u32;
    for (_, mut g) in groups {
        if g.len() < 2 {
            continue;
        }
        g.sort_by(|a, b| {
            b.progress
                .partial_cmp(&a.progress)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| b.has_tr.cmp(&a.has_tr))
                .then_with(|| b.has_vid.cmp(&a.has_vid))
                .then_with(|| b.has_audio.cmp(&a.has_audio))
                .then_with(|| b.published.cmp(&a.published))
        });
        let keeper = g[0].id.clone();
        for loser in g.into_iter().skip(1) {
            absorb_episode(conn, &keeper, &loser.id)?;
            removed += 1;
        }
    }
    Ok(removed)
}

fn show_from(r: &rusqlite::Row) -> rusqlite::Result<Show> {
    Ok(Show {
        id: r.get(0)?,
        kind: r.get(1)?,
        title: r.get(2)?,
        author: r.get(3)?,
        cover: r.get(4)?,
        feed_url: r.get(5)?,
        link: r.get(6)?,
        description: r.get(7)?,
        updated_at: r.get(8)?,
        episode_count: r.get(9).unwrap_or(0),
        new_count: r.get(10).unwrap_or(0),
    })
}

/// 与前端 `src/lib/watched.ts` 完全一致的「已看」判定谓词（用 COALESCE 防止 NOT 后出现 SQL NULL）。
const IS_WATCHED_SQL: &str = "(COALESCE(e.watched_override, '') = 'done' OR (e.watched_override IS NULL AND COALESCE(e.duration, 0) > 0 AND (e.progress >= e.duration * 0.95 OR (e.duration > 300.0 AND (e.duration - e.progress) <= 90.0))))";

pub fn list_shows(conn: &Connection) -> Result<Vec<Show>> {
    let sql = format!(
        "SELECT s.id,s.kind,s.title,s.author,s.cover,s.feed_url,s.link,s.description,s.updated_at,
         (SELECT COUNT(*) FROM episodes e WHERE e.show_id=s.id),
         (SELECT COUNT(*) FROM episodes e WHERE e.show_id=s.id AND e.progress <= 0 AND NOT {IS_WATCHED_SQL} AND s.seen_at IS NOT NULL AND e.published IS NOT NULL AND e.published > s.seen_at)
         FROM shows s WHERE s.kind != 'single' ORDER BY s.title COLLATE NOCASE"
    );
    let mut st = conn.prepare(&sql)?;
    let rows = st.query_map([], show_from)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn get_show(conn: &Connection, id: &str) -> Result<Option<Show>> {
    let sql = format!(
        "SELECT id,kind,title,author,cover,feed_url,link,description,updated_at,
         (SELECT COUNT(*) FROM episodes e WHERE e.show_id=shows.id),
         (SELECT COUNT(*) FROM episodes e WHERE e.show_id=shows.id AND e.progress <= 0 AND NOT {IS_WATCHED_SQL} AND shows.seen_at IS NOT NULL AND e.published IS NOT NULL AND e.published > shows.seen_at)
         FROM shows WHERE id=?1"
    );
    Ok(conn.query_row(&sql, [id], show_from).optional()?)
}

pub fn delete_show(conn: &Connection, id: &str, keep_episode_id: Option<&str>) -> Result<()> {
    conn.execute_batch("SAVEPOINT delete_show_sp;")?;
    let res = (|| -> Result<()> {
        // 在单集页取消订阅时先存下节目元数据，保留节目名称并支持随时一键重新订阅
        if keep_episode_id.is_some() {
            if let Some(show) = get_show(conn, id)? {
                set_blob(conn, id, "show-json", &serde_json::to_string(&show)?)?;
            }
        }
        conn.execute(
            "DELETE FROM blobs WHERE episode_id IN (
                SELECT id FROM episodes WHERE show_id=?1
                 AND id NOT IN (SELECT episode_id FROM transcripts)
                 AND (?2 IS NULL OR (id != ?2 AND progress <= 0))
                UNION
                SELECT 'tm:' || id FROM episodes WHERE show_id=?1
                 AND id NOT IN (SELECT episode_id FROM transcripts)
                 AND (?2 IS NULL OR (id != ?2 AND progress <= 0))
             )",
            params![id, keep_episode_id],
        )?;
        conn.execute(
            "DELETE FROM episodes WHERE show_id=?1
             AND id NOT IN (SELECT episode_id FROM transcripts)
             AND (?2 IS NULL OR (id != ?2 AND progress <= 0))",
            params![id, keep_episode_id],
        )?;
        conn.execute("DELETE FROM shows WHERE id=?1", [id])?;
        Ok(())
    })();
    match res {
        Ok(()) => {
            conn.execute_batch("RELEASE SAVEPOINT delete_show_sp;")?;
            Ok(())
        }
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK TO SAVEPOINT delete_show_sp; RELEASE SAVEPOINT delete_show_sp;");
            Err(err)
        }
    }
}

fn episode_from(r: &rusqlite::Row) -> rusqlite::Result<Episode> {
    Ok(Episode {
        id: r.get(0)?,
        show_id: r.get(1)?,
        guid: r.get(2)?,
        title: r.get(3)?,
        published: r.get(4)?,
        duration: r.get(5)?,
        audio_url: r.get(6)?,
        video_id: r.get(7)?,
        link: r.get(8)?,
        cover: r.get(9)?,
        notes: r.get(10)?,
        transcript_url: r.get(11)?,
        transcript_type: r.get(12)?,
        deep: r.get::<_, i64>(13)? != 0,
        progress: r.get(14)?,
        has_transcript: r.get(15)?,
        show_title: r.get(16)?,
        watched_override: r.get(17)?,
    })
}

const EP_COLS: &str = "e.id,e.show_id,e.guid,e.title,e.published,e.duration,e.audio_url,e.video_id,e.link,COALESCE(NULLIF(e.cover,''), s.cover),e.notes,e.transcript_url,e.transcript_type,e.deep,e.progress,
    EXISTS(SELECT 1 FROM transcripts t WHERE t.episode_id=e.id),
    COALESCE(s.title, (SELECT json_extract(b.data, '$.title') FROM blobs b WHERE b.episode_id=e.show_id AND b.kind='show-json')),
    e.watched_override";

pub fn count_episodes(conn: &Connection, show_id: &str) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM episodes WHERE show_id=?1",
        [show_id],
        |r| r.get(0),
    )?)
}

pub fn list_episodes(conn: &Connection, show_id: Option<&str>, limit: i64) -> Result<Vec<Episode>> {
    if let Some(sid) = show_id {
        let mut st = conn.prepare(&format!(
            "SELECT {EP_COLS} FROM episodes e LEFT JOIN shows s ON s.id=e.show_id WHERE e.show_id=?1 ORDER BY e.published DESC LIMIT ?2"
        ))?;
        let rows = st.query_map(params![sid, limit], episode_from)?.collect::<rusqlite::Result<_>>()?;
        return Ok(rows);
    }
    let mut st = conn.prepare(&format!(
        "SELECT {EP_COLS} FROM episodes e LEFT JOIN shows s ON s.id=e.show_id ORDER BY e.published DESC LIMIT ?1"
    ))?;
    let rows = st.query_map([limit], episode_from)?.collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

/// 首页「最近」：优先按最近收听时间；有进度 / 字幕 / 单集才入列。
pub fn recent_episodes(conn: &Connection, limit: i64) -> Result<Vec<Episode>> {
    let sql = format!(
        "SELECT {EP_COLS} FROM episodes e LEFT JOIN shows s ON s.id=e.show_id
         WHERE e.progress > 0 OR EXISTS(SELECT 1 FROM transcripts t WHERE t.episode_id=e.id) OR s.kind='single'
         ORDER BY e.heard_at DESC, e.rowid DESC LIMIT ?1"
    );
    let mut st = conn.prepare(&sql)?;
    let rows = st.query_map(params![limit], episode_from)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn get_episode(conn: &Connection, id: &str) -> Result<Option<Episode>> {
    Ok(conn
        .query_row(
            &format!("SELECT {EP_COLS} FROM episodes e LEFT JOIN shows s ON s.id=e.show_id WHERE e.id=?1"),
            [id],
            episode_from,
        )
        .optional()?)
}

pub fn set_progress(conn: &Connection, id: &str, progress: f64) -> Result<()> {
    let val = if progress <= 0.0 { 0.0 } else { progress.max(0.01) };
    // 继续播放超过 5 秒后清除手动「未看」覆写，交回按进度自动判定
    conn.execute(
        "UPDATE episodes SET progress=?1, heard_at=?2,
         watched_override = CASE WHEN watched_override = 'unseen' AND ?1 > 5.0 THEN NULL ELSE watched_override END
         WHERE id=?3",
        params![val, now_ms(), id],
    )?;
    Ok(())
}

/// 手动设置或清除单集已看状态（"done" | "unseen" | None）；标为未看同时将进度归零。
pub fn set_watched(conn: &Connection, id: &str, watched: Option<&str>) -> Result<()> {
    let ts = now_ms();
    match watched {
        Some("done") => {
            conn.execute(
                "UPDATE episodes SET watched_override = 'done', heard_at = ?2 WHERE id = ?1",
                params![id, ts],
            )?;
        }
        Some("unseen") => {
            conn.execute(
                "UPDATE episodes SET watched_override = 'unseen', progress = 0, heard_at = ?2 WHERE id = ?1",
                params![id, ts],
            )?;
        }
        _ => {
            conn.execute(
                "UPDATE episodes SET watched_override = NULL WHERE id = ?1",
                [id],
            )?;
        }
    }
    Ok(())
}

/// 将指定节目下全部未看单集标为已看，返回受影响条数。
pub fn mark_show_watched(conn: &Connection, show_id: &str) -> Result<usize> {
    let predicate = IS_WATCHED_SQL.replace("e.", "");
    let sql = format!(
        "UPDATE episodes SET watched_override = 'done', heard_at = ?2 WHERE show_id = ?1 AND NOT {predicate}"
    );
    Ok(conn.execute(&sql, params![show_id, now_ms()])?)
}

pub fn set_audio_url(conn: &Connection, id: &str, audio_url: &str) -> Result<()> {
    conn.execute("UPDATE episodes SET audio_url=?1 WHERE id=?2", params![audio_url, id])?;
    Ok(())
}

pub fn set_video_id(conn: &Connection, id: &str, video_id: &str) -> Result<()> {
    conn.execute(
        "UPDATE episodes SET video_id=?1,
         cover=COALESCE(NULLIF(cover, ''), ?2) WHERE id=?3",
        params![
            video_id,
            format!("https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"),
            id
        ],
    )?;
    Ok(())
}

/// 仅在尚无正时长时写入（RSS/Atom 常缺 duration）。
pub fn set_duration(conn: &Connection, id: &str, seconds: f64) -> Result<()> {
    if seconds <= 0.0 || !seconds.is_finite() {
        return Ok(());
    }
    conn.execute(
        "UPDATE episodes SET duration=?1 WHERE id=?2 AND COALESCE(duration, 0) <= 0",
        params![seconds, id],
    )?;
    Ok(())
}

/// 按 video_id 给缺时长的集回填（同视频可挂多行）。
pub fn fill_video_duration(conn: &Connection, video_id: &str, seconds: f64) -> Result<usize> {
    if seconds <= 0.0 || !seconds.is_finite() {
        return Ok(0);
    }
    Ok(conn.execute(
        "UPDATE episodes SET duration=?2 WHERE video_id=?1 AND COALESCE(duration, 0) <= 0",
        params![video_id, seconds],
    )?)
}

/// 权威视频检查后清掉该节目下陈旧 video_id（及 yt 方图封面），再由 sync 写入新值。
pub fn clear_show_videos(conn: &Connection, show_id: &str) -> Result<()> {
    conn.execute(
        "UPDATE episodes SET video_id=NULL,
         cover=CASE WHEN cover LIKE 'https://i.ytimg.com/%' THEN NULL ELSE cover END
         WHERE show_id=?1 AND video_id IS NOT NULL AND video_id != ''",
        [show_id],
    )?;
    Ok(())
}

pub fn save_transcript(conn: &Connection, t: &Transcript) -> Result<()> {
    let segs = serde_json::to_string(&t.segments)?;
    conn.execute(
        "INSERT INTO transcripts(episode_id,source,language,segments,created_at) VALUES(?1,?2,?3,?4,?5)
         ON CONFLICT(episode_id) DO UPDATE SET source=excluded.source, language=excluded.language, segments=excluded.segments, created_at=excluded.created_at",
        params![t.episode_id, t.source, t.language, segs, now_ms()],
    )?;
    // 换字幕时清掉旧字幕派生的译文、声纹、时间映射、导读等缓存；保留问答/笔记/高光/音轨选择/官方文档
    conn.execute(
        "DELETE FROM blobs WHERE episode_id=?1 AND kind NOT IN ('chat','chat-archive','notes-full','ctx','deep-read','highlights','track-picked','official-doc','article','ai-quotes','ai-chapters')",
        [&t.episode_id],
    )?;
    Ok(())
}

pub fn load_transcript(conn: &Connection, episode_id: &str) -> Result<Option<Transcript>> {
    Ok(conn
        .query_row(
            "SELECT episode_id,source,language,segments FROM transcripts WHERE episode_id=?1",
            [episode_id],
            |r| {
                let segs: String = r.get(3)?;
                Ok(Transcript {
                    episode_id: r.get(0)?,
                    source: r.get(1)?,
                    language: r.get(2)?,
                    segments: serde_json::from_str(&segs).unwrap_or_default(),
                })
            },
        )
        .optional()?)
}

pub fn get_blob(conn: &Connection, episode_id: &str, kind: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT data FROM blobs WHERE episode_id=?1 AND kind=?2",
            params![episode_id, kind],
            |r| r.get(0),
        )
        .optional()?)
}

pub fn set_blob(conn: &Connection, episode_id: &str, kind: &str, data: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO blobs(episode_id,kind,data) VALUES(?1,?2,?3)
         ON CONFLICT(episode_id,kind) DO UPDATE SET data=excluded.data",
        params![episode_id, kind, data],
    )?;
    Ok(())
}

pub fn tr_get(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row("SELECT value FROM tr_cache WHERE key=?1", [key], |r| r.get(0))
        .optional()?)
}

pub fn tr_put_batch(conn: &mut Connection, pairs: &[(String, String)]) -> Result<()> {
    let tx = conn.transaction()?;
    {
        let mut st = tx.prepare(
            "INSERT INTO tr_cache(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )?;
        for (k, v) in pairs {
            st.execute(params![k, v])?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// SQLite 跨连接写版本号：外部进程（CLI / MCP）修改数据库后该值递增，桌面端据此刷新状态。
pub fn data_version(conn: &Connection) -> Result<i64> {
    Ok(conn.query_row("PRAGMA data_version;", [], |r| r.get(0))?)
}

pub fn count_all_episodes(conn: &Connection) -> Result<i64> {
    Ok(conn.query_row("SELECT COUNT(*) FROM episodes", [], |r| r.get(0))?)
}

pub fn get_setting(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row("SELECT value FROM settings WHERE key=?1", [key], |r| r.get(0))
        .optional()?)
}

pub fn set_setting(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, value],
    )?;
    Ok(())
}

/// 按本地日/小时累计收听时长（单次最多 120 秒）；translated 取或。
pub fn log_listen(
    conn: &Connection,
    episode_id: &str,
    show_id: &str,
    seconds: f64,
    translated: bool,
) -> Result<()> {
    let now = chrono::Local::now();
    let day = now.format("%Y-%m-%d").to_string();
    let hour: i64 = now.format("%H").to_string().parse().unwrap_or(0);
    let secs = seconds.clamp(0.0, 120.0);
    conn.execute(
        "INSERT INTO listens(day,hour,episode_id,show_id,seconds,translated) VALUES(?1,?2,?3,?4,?5,?6)
         ON CONFLICT(day,hour,episode_id) DO UPDATE SET
         seconds = listens.seconds + excluded.seconds,
         translated = MAX(listens.translated, excluded.translated)",
        params![day, hour, episode_id, show_id, secs, translated as i64],
    )?;
    Ok(())
}

/// 自某日起的收听明细（camelCase JSON，含节目/单集展示字段）。
pub fn listens_since(conn: &Connection, since: &str) -> Result<Vec<serde_json::Value>> {
    let mut st = conn.prepare(
        "SELECT l.day, l.hour, l.episode_id, l.show_id, l.seconds, l.translated,
                COALESCE(s.title,''), COALESCE(s.kind,''), COALESCE(s.cover,''),
                COALESCE(e.title,''), COALESCE(e.video_id,''),
                COALESCE(e.duration,0), COALESCE(e.progress,0), COALESCE(e.published,0)
         FROM listens l
         LEFT JOIN shows s ON s.id = l.show_id
         LEFT JOIN episodes e ON e.id = l.episode_id
         WHERE l.day >= ?1
         ORDER BY l.day, l.hour",
    )?;
    let rows = st.query_map([since], |r| {
        let video_id: String = r.get(10)?;
        Ok(serde_json::json!({
            "day": r.get::<_, String>(0)?,
            "hour": r.get::<_, i64>(1)?,
            "episodeId": r.get::<_, String>(2)?,
            "showId": r.get::<_, String>(3)?,
            "seconds": r.get::<_, f64>(4)?,
            "translated": r.get::<_, i64>(5)? != 0,
            "showTitle": r.get::<_, String>(6)?,
            "kind": r.get::<_, String>(7)?,
            "cover": r.get::<_, String>(8)?,
            "episodeTitle": r.get::<_, String>(9)?,
            "video": !video_id.is_empty(),
            "duration": r.get::<_, f64>(11)?,
            "progress": r.get::<_, f64>(12)?,
            "published": r.get::<_, i64>(13)?,
        }))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LibraryHit {
    pub episode_id: String,
    pub show_id: String,
    pub show_title: String,
    pub episode_title: String,
    pub published: Option<i64>,
    pub cover: Option<String>,
    /// note | quote | summary | deep-read | article | official-doc | transcript | episode
    pub kind: String,
    pub snippet: String,
    pub time: Option<f64>,
    pub score: f64,
}

#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LibraryStats {
    pub shows: i64,
    pub episodes: i64,
    pub transcribed: i64,
    pub notes: i64,
    pub words: i64,
    pub quotes: i64,
    pub downloads: i64,
    pub listened_seconds: f64,
    /// 研究工作台可检索的单集数（有字幕 / 导读 / 精读 / 长文 / 精校稿 / 金句 / 笔记之一）
    pub indexed_episodes: i64,
    pub indexed_shows: i64,
    /// 按可检索单集数降序的节目清单，供研究工作台「按节目筛选」
    pub indexed: Vec<IndexedShow>,
}

#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct IndexedShow {
    pub id: String,
    pub title: String,
    pub count: i64,
}

/// 收集「可被跨节目检索命中」的单集，并按节目聚合。
fn indexed_shows(conn: &Connection) -> Result<Vec<IndexedShow>> {
    let mut ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    {
        let mut st = conn.prepare(
            "SELECT episode_id FROM transcripts
             UNION SELECT episode_id FROM blobs
             WHERE kind IN ('ai-quotes', 'summary', 'deep-read', 'article', 'official-doc')",
        )?;
        for id in st.query_map([], |r| r.get::<_, String>(0))?.flatten() {
            ids.insert(id);
        }
    }
    if let Some(raw) = get_blob(conn, "_app", "notes")? {
        if let Ok(arr) = serde_json::from_str::<Vec<serde_json::Value>>(&raw) {
            ids.extend(arr.iter().filter_map(|n| n["episodeId"].as_str().map(str::to_string)));
        }
    }
    let mut per_show: std::collections::HashMap<String, IndexedShow> = std::collections::HashMap::new();
    let mut st = conn.prepare(
        "SELECT e.id, e.show_id, COALESCE(s.title, '') FROM episodes e JOIN shows s ON s.id = e.show_id",
    )?;
    let rows = st.query_map([], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
    })?;
    for (ep_id, show_id, title) in rows.flatten() {
        if !ids.contains(&ep_id) {
            continue;
        }
        per_show
            .entry(show_id.clone())
            .or_insert(IndexedShow { id: show_id, title, count: 0 })
            .count += 1;
    }
    let mut out: Vec<IndexedShow> = per_show.into_values().collect();
    out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.title.cmp(&b.title)));
    Ok(out)
}

fn build_search_terms(query: &str, extra_terms: Option<&[String]>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |raw: &str| {
        let low = raw.trim().to_lowercase();
        if low.chars().count() < 2 {
            return;
        }
        if !out.contains(&low) {
            out.push(low);
        }
    };
    push(query);
    for tok in query.split(|c: char| c.is_whitespace() || matches!(c, ',' | '，' | '、' | ';' | '；' | '/' | '|')) {
        push(tok);
    }
    if let Some(extra) = extra_terms {
        for term in extra {
            push(term);
        }
    }
    out
}

fn score_text_snippet(haystack: &str, terms: &[String], full_query: &str, weight: f64) -> Option<(f64, String)> {
    if haystack.trim().is_empty() || terms.is_empty() {
        return None;
    }
    let low = haystack.to_lowercase();
    let mut matched = 0usize;
    let mut first_byte: Option<usize> = None;
    let mut score = 0.0f64;

    if !full_query.is_empty() {
        if let Some(pos) = low.find(full_query) {
            score += 3.0 * weight;
            first_byte = Some(pos);
            matched += 1;
        }
    }
    for term in terms {
        if let Some(pos) = low.find(term.as_str()) {
            matched += 1;
            score += weight * (1.0 + (term.chars().count().min(12) as f64) * 0.08);
            first_byte = Some(first_byte.map_or(pos, |p| p.min(pos)));
        }
    }
    if matched == 0 {
        return None;
    }
    // 截取命中点附近的干净摘录（按 char 边界安全切片，避免多字节 UTF-8 panic）
    let chars: Vec<(usize, char)> = haystack.char_indices().collect();
    let target_byte = first_byte.unwrap_or(0);
    let hit_char = chars
        .iter()
        .position(|(b, _)| *b >= target_byte)
        .unwrap_or(0);
    let c_start = hit_char.saturating_sub(42);
    let c_end = (hit_char + 128).min(chars.len());
    let b_start = chars.get(c_start).map(|(b, _)| *b).unwrap_or(0);
    let b_end = chars.get(c_end).map(|(b, _)| *b).unwrap_or(haystack.len());
    let mut snippet = haystack[b_start..b_end]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if c_start > 0 {
        snippet = format!("…{snippet}");
    }
    if c_end < chars.len() {
        snippet.push('…');
    }
    Some((score, snippet))
}

fn strip_html_quick(s: &str) -> String {
    let mut out = String::with_capacity(s.len().min(4096));
    let mut in_tag = false;
    for c in s.chars() {
        match c {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out
}

/// 跨节目资料库检索：覆盖个人笔记、AI 金句、导读、精读/长文、官方精校稿、双语字幕与单集标题/简介。
pub fn search_library(
    conn: &Connection,
    query: &str,
    limit: Option<usize>,
    show_ids: Option<&[String]>,
    since_ms: Option<i64>,
    mode: Option<&str>,
    extra_terms: Option<&[String]>,
) -> Result<Vec<LibraryHit>> {
    let q_low = query.trim().to_lowercase();
    let terms = build_search_terms(query, extra_terms);
    if terms.is_empty() {
        return Ok(Vec::new());
    }
    let cap = limit.unwrap_or(28).clamp(1, 80);
    let mode = mode.unwrap_or("all");
    let show_filter: Option<std::collections::HashSet<&str>> = show_ids
        .filter(|v| !v.is_empty())
        .map(|v| v.iter().map(String::as_str).collect());

    struct EpMeta {
        show_id: String,
        show_title: String,
        title: String,
        published: Option<i64>,
        cover: Option<String>,
        notes: Option<String>,
    }

    let mut ep_map: std::collections::HashMap<String, EpMeta> = std::collections::HashMap::new();
    {
        let mut st = conn.prepare(
            "SELECT e.id, e.show_id, COALESCE(s.title,''), e.title, e.published, COALESCE(e.cover, s.cover), e.notes
             FROM episodes e LEFT JOIN shows s ON s.id = e.show_id",
        )?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                EpMeta {
                    show_id: r.get(1)?,
                    show_title: r.get(2)?,
                    title: r.get(3)?,
                    published: r.get(4)?,
                    cover: r.get(5)?,
                    notes: r.get(6)?,
                },
            ))
        })?;
        for row in rows.flatten() {
            let (id, m) = row;
            if let Some(ref f) = show_filter {
                if !f.contains(m.show_id.as_str()) {
                    continue;
                }
            }
            if let Some(since) = since_ms {
                if let Some(pub_ts) = m.published {
                    // episodes.published 可能是秒或毫秒，统一换算成毫秒比较
                    let pub_ms = if pub_ts < 10_000_000_000 { pub_ts * 1000 } else { pub_ts };
                    if pub_ms < since {
                        continue;
                    }
                }
            }
            ep_map.insert(id, m);
        }
    }

    let mut hits: Vec<LibraryHit> = Vec::new();
    let push_hit = |hits: &mut Vec<LibraryHit>,
                    ep_id: &str,
                    meta: &EpMeta,
                    kind: &str,
                    snippet: String,
                    time: Option<f64>,
                    score: f64| {
        hits.push(LibraryHit {
            episode_id: ep_id.to_string(),
            show_id: meta.show_id.clone(),
            show_title: meta.show_title.clone(),
            episode_title: meta.title.clone(),
            published: meta.published,
            cover: meta.cover.clone(),
            kind: kind.to_string(),
            snippet,
            time,
            score,
        });
    };

    // 1. 个人笔记（_app / notes）
    if mode == "all" || mode == "notes" {
        if let Ok(Some(raw)) = get_blob(conn, "_app", "notes") {
            if let Ok(arr) = serde_json::from_str::<Vec<serde_json::Value>>(&raw) {
                for item in arr {
                    let ep_id = item["episodeId"].as_str().unwrap_or("");
                    let Some(meta) = ep_map.get(ep_id) else { continue };
                    let combined = format!(
                        "{} {} {}",
                        item["quote"].as_str().unwrap_or(""),
                        item["translation"].as_str().unwrap_or(""),
                        item["memo"].as_str().unwrap_or("")
                    );
                    if let Some((sc, snip)) = score_text_snippet(&combined, &terms, &q_low, 2.2) {
                        let t = item["time"].as_f64().or_else(|| item["start"].as_f64());
                        push_hit(&mut hits, ep_id, meta, "note", snip, t, sc);
                    }
                }
            }
        }
    }

    // 2. 单集 AI 金句 / 导读 / 精读 / 长文 / 官方精校稿
    if mode == "all" || mode == "notes" {
        let mut st = conn.prepare(
            "SELECT episode_id, kind, data FROM blobs
             WHERE kind IN ('ai-quotes', 'summary', 'deep-read', 'article', 'official-doc')",
        )?;
        let rows = st.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
        })?;
        for (ep_id, kind, data) in rows.flatten() {
            let Some(meta) = ep_map.get(&ep_id) else { continue };
            if kind == "ai-quotes" {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&data) {
                    let items = v
                        .as_array()
                        .or_else(|| v.get("items").and_then(|x| x.as_array()))
                        .or_else(|| v.get("quotes").and_then(|x| x.as_array()));
                    for q in items.into_iter().flatten() {
                        let text = format!(
                            "{} {} {}",
                            q["zh"].as_str().unwrap_or(""),
                            q["text"].as_str().unwrap_or(""),
                            q["insight"].as_str().unwrap_or("")
                        );
                        if let Some((sc, snip)) = score_text_snippet(&text, &terms, &q_low, 1.9) {
                            let t = q["start"].as_f64().or_else(|| q["time"].as_f64());
                            push_hit(&mut hits, &ep_id, meta, "quote", snip, t, sc);
                        }
                    }
                }
                continue;
            }
            let plain = if kind == "deep-read" {
                strip_html_quick(&data)
            } else {
                data
            };
            let weight = match kind.as_str() {
                "summary" => 1.6,
                "deep-read" | "article" => 1.5,
                "official-doc" => 1.4,
                _ => 1.2,
            };
            if let Some((sc, snip)) = score_text_snippet(&plain, &terms, &q_low, weight) {
                push_hit(&mut hits, &ep_id, meta, &kind, snip, None, sc);
            }
        }
    }

    // 3. 双语字幕逐段检索（每集最多保留前 3 条最高分片段，防止单集刷屏）
    if mode == "all" || mode == "transcripts" {
        let mut zh_map: std::collections::HashMap<String, Vec<Option<String>>> =
            std::collections::HashMap::new();
        {
            let mut st = conn.prepare("SELECT episode_id, data FROM blobs WHERE kind='zh'")?;
            let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for (ep_id, raw) in rows.flatten() {
                if ep_map.contains_key(&ep_id) {
                    if let Ok(items) = serde_json::from_str::<Vec<Option<String>>>(&raw) {
                        zh_map.insert(ep_id, items);
                    }
                }
            }
        }
        let mut st = conn.prepare("SELECT episode_id, segments FROM transcripts")?;
        let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        for (ep_id, seg_raw) in rows.flatten() {
            let Some(meta) = ep_map.get(&ep_id) else { continue };
            let Ok(segs) = serde_json::from_str::<Vec<Segment>>(&seg_raw) else { continue };
            let zh = zh_map.get(&ep_id);
            let mut per_ep: Vec<(f64, f64, String)> = Vec::new();
            for (idx, seg) in segs.iter().enumerate() {
                let tr = zh
                    .and_then(|v| v.get(idx))
                    .and_then(|o| o.as_deref())
                    .unwrap_or("");
                let combined = if tr.is_empty() {
                    seg.text.clone()
                } else {
                    format!("{tr} — {}", seg.text)
                };
                if let Some((sc, snip)) = score_text_snippet(&combined, &terms, &q_low, 1.35) {
                    per_ep.push((sc, seg.start, snip));
                }
            }
            per_ep.sort_by(|a, b| b.0.total_cmp(&a.0));
            let mut kept_times: Vec<f64> = Vec::new();
            for (sc, tm, snip) in per_ep {
                if kept_times.iter().any(|t| (*t - tm).abs() < 20.0) {
                    continue;
                }
                kept_times.push(tm);
                push_hit(&mut hits, &ep_id, meta, "transcript", snip, Some(tm), sc);
                if kept_times.len() >= 3 {
                    break;
                }
            }
        }
    }

    // 4. 单集标题与简介
    if mode == "all" || mode == "episodes" {
        for (ep_id, meta) in &ep_map {
            let text = format!(
                "{} {} {}",
                meta.title,
                meta.show_title,
                meta.notes.as_deref().map(strip_html_quick).unwrap_or_default()
            );
            if let Some((sc, snip)) = score_text_snippet(&text, &terms, &q_low, 1.1) {
                push_hit(&mut hits, ep_id, meta, "episode", snip, None, sc);
            }
        }
    }

    hits.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| b.published.unwrap_or(0).cmp(&a.published.unwrap_or(0)))
    });
    hits.truncate(cap);
    Ok(hits)
}

/// 资料库聚合统计（节目数、单集数、已转写、个人笔记、生词、AI 金句、下载数与累计收听秒数）。
pub fn library_stats(conn: &Connection, downloads: i64) -> Result<LibraryStats> {
    let shows: i64 = conn.query_row("SELECT COUNT(*) FROM shows", [], |r| r.get(0))?;
    let episodes: i64 = conn.query_row("SELECT COUNT(*) FROM episodes", [], |r| r.get(0))?;
    let transcribed: i64 = conn.query_row("SELECT COUNT(*) FROM transcripts", [], |r| r.get(0))?;
    let listened_seconds: f64 =
        conn.query_row("SELECT COALESCE(SUM(seconds), 0) FROM listens", [], |r| r.get(0))?;
    let notes = get_blob(conn, "_app", "notes")?
        .and_then(|s| serde_json::from_str::<Vec<serde_json::Value>>(&s).ok())
        .map(|v| v.len() as i64)
        .unwrap_or(0);
    let words = get_blob(conn, "_app", "words")?
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .map(|v| {
            v.as_array()
                .map(|a| a.len() as i64)
                .or_else(|| v.as_object().map(|o| o.len() as i64))
                .unwrap_or(0)
        })
        .unwrap_or(0);
    let mut quotes = 0i64;
    {
        let mut st = conn.prepare("SELECT data FROM blobs WHERE kind='ai-quotes'")?;
        let rows = st.query_map([], |r| r.get::<_, String>(0))?;
        for raw in rows.flatten() {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                let n = v
                    .as_array()
                    .or_else(|| v.get("items").and_then(|x| x.as_array()))
                    .or_else(|| v.get("quotes").and_then(|x| x.as_array()))
                    .map(|a| a.len() as i64)
                    .unwrap_or(0);
                quotes += n;
            }
        }
    }
    let indexed = indexed_shows(conn)?;
    Ok(LibraryStats {
        shows,
        episodes,
        transcribed,
        notes,
        words,
        quotes,
        downloads,
        listened_seconds,
        indexed_episodes: indexed.iter().map(|s| s.count).sum(),
        indexed_shows: indexed.len() as i64,
        indexed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::feeds::episode_dedupe_key;

    #[test]
    fn dedupe_merges_same_episode_number() {
        let path = std::env::temp_dir().join(format!("subpodcast-dedupe-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let conn = open(&path).unwrap();
        conn.execute(
            "INSERT INTO shows(id,kind,title,feed_url,updated_at) VALUES('s','podcast','T','http://x',1)",
            [],
        )
        .unwrap();
        for (id, guid) in [("a", "g1"), ("b", "g2"), ("c", "g3")] {
            conn.execute(
                "INSERT INTO episodes(id,show_id,guid,title,progress,deep,heard_at) VALUES(?1,'s',?2,'#009 hello',?3,0,0)",
                params![id, guid, if id == "b" { 12.0 } else { 0.0 }],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO transcripts(episode_id,source,language,segments,created_at) VALUES('a','x','en','[]',1)",
            [],
        )
        .unwrap();
        assert_eq!(episode_dedupe_key("#009 hello"), "#9");
        let n = dedupe_show_episodes(&conn, "s").unwrap();
        assert_eq!(n, 2);
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM episodes WHERE show_id='s'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 1);
        let (id, progress): (String, f64) = conn
            .query_row("SELECT id, progress FROM episodes WHERE show_id='s'", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(id, "b"); // highest progress wins
        assert!((progress - 12.0).abs() < 0.01);
        let has_tr: i64 = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM transcripts WHERE episode_id='b')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(has_tr, 1); // transcript absorbed from a
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn save_transcript_clears_stale_transcript_blobs_only() {
        let path = std::env::temp_dir().join(format!(
            "subpodcast-tr-blobs-{}.db",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let conn = open(&path).unwrap();
        conn.execute(
            "INSERT INTO shows(id,kind,title,feed_url,updated_at) VALUES('s','podcast','T','http://x',1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO episodes(id,show_id,guid,title,progress,deep,heard_at) VALUES('e1','s','g1','Ep 1',0,0,0)",
            [],
        )
        .unwrap();
        for (k, v) in [
            ("zh", "[\"旧译\"]"),
            ("zh-engine", "google"),
            ("tmap", "{\"method\":\"manual\"}"),
            ("audio-ref", "{\"bytes\":1}"),
            ("summary", "old"),
            ("asr-meta", "{}"),
            ("chat", "[{\"role\":\"user\"}]"),
            ("highlights", "{\"clips\":[]}"),
            ("track-picked", "en:0"),
        ] {
            set_blob(&conn, "e1", k, v).unwrap();
        }
        save_transcript(
            &conn,
            &Transcript {
                episode_id: "e1".into(),
                source: "qwen3".into(),
                language: "en".into(),
                segments: vec![],
            },
        )
        .unwrap();
        for cleared in ["zh", "zh-engine", "tmap", "audio-ref", "summary", "asr-meta"] {
            assert!(get_blob(&conn, "e1", cleared).unwrap().is_none(), "{cleared} should be cleared");
        }
        for kept in ["chat", "highlights", "track-picked"] {
            assert!(get_blob(&conn, "e1", kept).unwrap().is_some(), "{kept} should be kept");
        }
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn upsert_preserves_published_and_link_and_tracks_new_count() {
        let path = std::env::temp_dir().join(format!(
            "subpodcast-seen-{}.db",
            uuid::Uuid::new_v4().simple()
        ));
        let mut conn = open(&path).unwrap();
        let show = Show {
            id: "s1".into(),
            kind: "podcast".into(),
            title: "Show 1".into(),
            feed_url: "https://example.com/rss".into(),
            updated_at: 100,
            ..Default::default()
        };
        upsert_show(&conn, &show).unwrap();
        let future_pub = now_ms() + 60_000;
        let ep1 = Episode {
            id: "e1".into(),
            show_id: "s1".into(),
            guid: "g1".into(),
            title: "Ep 1".into(),
            published: Some(future_pub),
            link: Some("https://example.com/ep1".into()),
            ..Default::default()
        };
        upsert_episodes(&mut conn, &[ep1]).unwrap();
        // Partial upsert with None published & link must preserve existing values
        let ep1_partial = Episode {
            id: "e1".into(),
            show_id: "s1".into(),
            guid: "g1".into(),
            title: "Ep 1 Updated".into(),
            published: None,
            link: None,
            ..Default::default()
        };
        upsert_episodes(&mut conn, &[ep1_partial]).unwrap();
        let loaded = get_episode(&conn, "e1").unwrap().unwrap();
        assert_eq!(loaded.published, Some(future_pub));
        assert_eq!(loaded.link.as_deref(), Some("https://example.com/ep1"));
        let s = get_show(&conn, "s1").unwrap().unwrap();
        assert_eq!(s.new_count, 1);
        mark_show_seen(&conn, "s1").unwrap();
        // Push seen_at beyond future_pub to assert seen clears new_count
        conn.execute("UPDATE shows SET seen_at=?1 WHERE id='s1'", [future_pub + 1000])
            .unwrap();
        let s2 = get_show(&conn, "s1").unwrap().unwrap();
        assert_eq!(s2.new_count, 0);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn data_version_bumps_on_external_connection_write() {
        let path = std::env::temp_dir().join(format!(
            "subpodcast-dataver-{}.db",
            uuid::Uuid::new_v4().simple()
        ));
        let reader = open(&path).unwrap();
        let writer = open(&path).unwrap();
        let v1 = data_version(&reader).unwrap();
        set_setting(&writer, "probe", "1").unwrap();
        let v2 = data_version(&reader).unwrap();
        assert!(v2 > v1, "expected data_version bump: {v1} -> {v2}");
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(path.with_extension("db-wal"));
        let _ = std::fs::remove_file(path.with_extension("db-shm"));
    }

    #[test]
    fn search_library_and_stats_cover_notes_quotes_and_transcripts() {
        let path = std::env::temp_dir().join(format!(
            "subpodcast-search-{}.db",
            uuid::Uuid::new_v4().simple()
        ));
        let mut conn = open(&path).unwrap();
        let show = Show {
            id: "s1".into(),
            kind: "podcast".into(),
            title: "AI Engineering".into(),
            author: None,
            cover: None,
            feed_url: "https://example.com/feed.xml".into(),
            link: None,
            description: None,
            updated_at: 1,
            episode_count: 1,
            new_count: 0,
        };
        upsert_show(&conn, &show).unwrap();
        let ep = Episode {
            id: "e1".into(),
            show_id: "s1".into(),
            guid: "g1".into(),
            title: "Agentic Coding Deep Dive".into(),
            published: Some(1_730_000_000),
            ..Default::default()
        };
        upsert_episodes(&mut conn, &[ep]).unwrap();
        save_transcript(
            &conn,
            &Transcript {
                episode_id: "e1".into(),
                source: "whisper".into(),
                language: "en".into(),
                segments: vec![Segment::plain(
                    42.5,
                    48.0,
                    "Context compaction keeps long agent sessions fast.".into(),
                )],
            },
        )
        .unwrap();
        set_blob(
            &conn,
            "e1",
            "zh",
            r#"["上下文压缩让长会话代理保持高速。"]"#,
        )
        .unwrap();
        set_blob(
            &conn,
            "_app",
            "notes",
            r#"[{"id":"n1","episodeId":"e1","quote":"Context compaction","memo":"核心架构洞察","time":42.5}]"#,
        )
        .unwrap();
        set_blob(
            &conn,
            "e1",
            "ai-quotes",
            r#"{"quotes":[{"text":"Compaction is memory hygiene","zh":"压缩即记忆卫生","start":42.5}]}"#,
        )
        .unwrap();

        let hits = search_library(
            &conn,
            "上下文压缩",
            Some(10),
            None,
            None,
            None,
            Some(&["compaction".into()]),
        )
        .unwrap();
        assert!(!hits.is_empty());
        assert!(hits.iter().any(|h| h.kind == "transcript" && h.time == Some(42.5)));
        assert!(hits.iter().any(|h| h.kind == "note"));
        assert!(hits.iter().any(|h| h.kind == "quote"));

        let stats = library_stats(&conn, 2).unwrap();
        assert_eq!(stats.shows, 1);
        assert_eq!(stats.episodes, 1);
        assert_eq!(stats.transcribed, 1);
        assert_eq!(stats.notes, 1);
        assert_eq!(stats.quotes, 1);
        assert_eq!(stats.downloads, 2);
        assert_eq!(stats.indexed_episodes, 1);
        assert_eq!(stats.indexed_shows, 1);
        assert_eq!(stats.indexed[0].id, "s1");
        assert_eq!(stats.indexed[0].count, 1);

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn watched_override_and_delete_show_keep_episode() {
        let path = std::env::temp_dir().join(format!(
            "subpodcast-watched-{}.db",
            uuid::Uuid::new_v4().simple()
        ));
        let mut conn = open(&path).unwrap();
        let show = Show {
            id: "s1".into(),
            kind: "podcast".into(),
            title: "Keep Show".into(),
            author: None,
            cover: None,
            feed_url: "https://example.com/keep.xml".into(),
            link: None,
            description: None,
            updated_at: 1,
            episode_count: 2,
            new_count: 0,
        };
        upsert_show(&conn, &show).unwrap();
        upsert_episodes(
            &mut conn,
            &[
                Episode {
                    id: "e1".into(),
                    show_id: "s1".into(),
                    guid: "g1".into(),
                    title: "Ep 1".into(),
                    duration: Some(600.0),
                    ..Default::default()
                },
                Episode {
                    id: "e2".into(),
                    show_id: "s1".into(),
                    guid: "g2".into(),
                    title: "Ep 2".into(),
                    duration: Some(600.0),
                    ..Default::default()
                },
            ],
        )
        .unwrap();

        set_watched(&conn, "e1", Some("done")).unwrap();
        assert_eq!(
            get_episode(&conn, "e1").unwrap().unwrap().watched_override.as_deref(),
            Some("done")
        );

        set_progress(&conn, "e1", 120.0).unwrap();
        set_watched(&conn, "e1", Some("unseen")).unwrap();
        let ep1 = get_episode(&conn, "e1").unwrap().unwrap();
        assert_eq!(ep1.watched_override.as_deref(), Some("unseen"));
        assert_eq!(ep1.progress, 0.0);

        // Resuming playback past 5s clears "unseen" override
        set_progress(&conn, "e1", 12.0).unwrap();
        let ep1_resumed = get_episode(&conn, "e1").unwrap().unwrap();
        assert_eq!(ep1_resumed.watched_override, None);

        assert_eq!(mark_show_watched(&conn, "s1").unwrap(), 2);
        assert_eq!(mark_show_watched(&conn, "s1").unwrap(), 0);

        // Unsubscribing while keeping e2 preserves e2, keeps show-json fallback title, and removes show
        delete_show(&conn, "s1", Some("e2")).unwrap();
        assert!(get_show(&conn, "s1").unwrap().is_none());
        let kept = get_episode(&conn, "e2").unwrap().unwrap();
        assert_eq!(kept.show_title.as_deref(), Some("Keep Show"));
        assert!(get_blob(&conn, "s1", "show-json").unwrap().is_some());

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn tm_blobs_migrate_on_absorb_and_clean_on_delete() {
        let path = std::env::temp_dir().join(format!(
            "subpodcast-tm-{}.db",
            uuid::Uuid::new_v4().simple()
        ));
        let mut conn = open(&path).unwrap();
        let show = Show {
            id: "s-tm".into(),
            kind: "podcast".into(),
            title: "TM Show".into(),
            author: None,
            cover: None,
            feed_url: "https://example.com/tm.xml".into(),
            link: None,
            description: None,
            updated_at: 1,
            episode_count: 3,
            new_count: 0,
        };
        upsert_show(&conn, &show).unwrap();
        upsert_episodes(
            &mut conn,
            &[
                Episode {
                    id: "keep".into(),
                    show_id: "s-tm".into(),
                    guid: "g-keep".into(),
                    title: "Keep".into(),
                    ..Default::default()
                },
                Episode {
                    id: "lose".into(),
                    show_id: "s-tm".into(),
                    guid: "g-lose".into(),
                    title: "Lose".into(),
                    ..Default::default()
                },
                Episode {
                    id: "drop".into(),
                    show_id: "s-tm".into(),
                    guid: "g-drop".into(),
                    title: "Drop".into(),
                    ..Default::default()
                },
            ],
        )
        .unwrap();

        set_blob(&conn, "tm:keep", "k1", "keeper-val").unwrap();
        set_blob(&conn, "tm:lose", "k1", "loser-should-not-overwrite").unwrap();
        set_blob(&conn, "tm:lose", "k2", "migrated-val").unwrap();
        set_blob(&conn, "tm:drop", "k3", "will-be-deleted").unwrap();

        absorb_episode(&conn, "keep", "lose").unwrap();
        assert_eq!(get_blob(&conn, "tm:keep", "k1").unwrap().as_deref(), Some("keeper-val"));
        assert_eq!(get_blob(&conn, "tm:keep", "k2").unwrap().as_deref(), Some("migrated-val"));
        assert!(get_blob(&conn, "tm:lose", "k1").unwrap().is_none());
        assert!(get_blob(&conn, "tm:lose", "k2").unwrap().is_none());

        delete_show(&conn, "s-tm", Some("keep")).unwrap();
        assert!(get_blob(&conn, "tm:drop", "k3").unwrap().is_none());
        assert_eq!(get_blob(&conn, "tm:keep", "k2").unwrap().as_deref(), Some("migrated-val"));

        delete_episode_cascade(&conn, "keep").unwrap();
        assert!(get_blob(&conn, "tm:keep", "k1").unwrap().is_none());
        assert!(get_blob(&conn, "tm:keep", "k2").unwrap().is_none());

        let _ = std::fs::remove_file(&path);
    }
}
