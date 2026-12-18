use crate::auth::{is_admin_user, optional_auth, require_admin, require_auth};
use crate::db::{row_to_json, AppState, CachedEntry};
use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use bytes::Bytes;
use serde_json::{json, Value};
use std::{collections::HashMap, time::Duration};
use tokio_postgres::types::ToSql;

const CACHE_TTL: Duration = Duration::from_secs(60);
const DASHBOARD_TTL: Duration = Duration::from_secs(30);

fn json_bytes_response(status: StatusCode, bytes: Bytes) -> Response {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .body(Body::from(bytes))
        .unwrap()
}

fn json_entry_response(headers: &HeaderMap, entry: &CachedEntry) -> Response {
    let accepts_gzip = headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.contains("gzip"))
        .unwrap_or(false);
    if accepts_gzip && !entry.gzip_bytes.is_empty() {
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
            .header(header::CONTENT_ENCODING, "gzip")
            .header(header::VARY, "Accept-Encoding")
            .body(Body::from(entry.gzip_bytes.clone()))
            .unwrap()
    } else {
        json_bytes_response(StatusCode::OK, entry.bytes.clone())
    }
}

fn json_val_response(status: StatusCode, val: &Value) -> Response {
    let bytes = Bytes::from(serde_json::to_vec(val).unwrap_or_default());
    json_bytes_response(status, bytes)
}

async fn fetch_free_chapter_limit(client: &deadpool_postgres::Client) -> i64 {
    if let Ok(rows) = client
        .query(
            "SELECT value FROM app_settings WHERE key = 'free_chapter_limit'",
            &[],
        )
        .await
    {
        if let Some(r) = rows.first() {
            if let Ok(Some(val)) = r.try_get::<_, Option<Value>>(0) {
                if let Some(n) = val.as_i64() {
                    return n;
                }
                if let Some(s) = val.as_str() {
                    if let Ok(n) = s.parse::<i64>() {
                        return n;
                    }
                }
            }
        }
    }
    4
}

pub async fn root_handler() -> impl IntoResponse {
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        "API auth Express + PostgreSQL aktif",
    )
}

pub async fn health_handler(State(state): State<AppState>) -> impl IntoResponse {
    let pg_ok = state.pool.get().await.is_ok();
    Json(json!({
        "status": if pg_ok { "ok" } else { "degraded" },
        "engine": "rust-axum",
        "version": "1.0.0",
        "postgres": pg_ok,
        "cachedEntries": state.cache_len(),
    }))
}

pub async fn get_chapter_settings(State(state): State<AppState>) -> Response {
    let cache_key = "chapters:settings";
    if let Some(bytes) = state.get_cached(cache_key) {
        return json_bytes_response(StatusCode::OK, bytes);
    }
    let Ok(client) = state.pool.get().await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "terjadi kesalahan server" }),
        );
    };
    let limit = fetch_free_chapter_limit(&client).await;
    let body = Bytes::from(serde_json::to_vec(&json!({ "freeChapterLimit": limit })).unwrap());
    state.set_cached(cache_key.to_string(), body.clone(), CACHE_TTL);
    json_bytes_response(StatusCode::OK, body)
}

pub async fn get_all_chapters(headers: HeaderMap, State(state): State<AppState>) -> Response {
    let user = optional_auth(&headers, &state);
    let admin = is_admin_user(user.as_ref(), &state).await;
    let cache_key = if admin {
        "chapters:all:admin"
    } else {
        "chapters:all:public"
    };
    if let Some(entry) = state.get_cached_entry(cache_key) {
        return json_entry_response(&headers, &entry);
    }

    let Ok(client) = state.pool.get().await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "terjadi kesalahan server" }),
        );
    };

    let query = r#"
      SELECT c.*,
        COALESCE(s.section_count, 0)::int as section_count,
        COALESCE((SELECT json_agg(json_build_object(
          'id', sec.id,
          'chapter_id', sec.chapter_id,
          'section_order', sec.section_order,
          'title', sec.title,
          'description', sec.description,
          'type', sec.type,
          'status', sec.status,
          'duration', (SELECT CASE
            WHEN bool_and(trim(sc.duration) ~* '^[0-9]+[[:space:]]*(min|mins|minute|minutes)$')
            THEN sum(substring(trim(sc.duration) from '^[0-9]+')::integer)::text || ' mins'
            ELSE string_agg(sc.duration, ', ' ORDER BY sc.content_order)
          END FROM section_contents sc WHERE sc.section_id = sec.id AND sc.duration IS NOT NULL)
        ) ORDER BY sec.section_order) FROM sections sec WHERE sec.chapter_id = c.id), '[]'::json) AS sections
      FROM chapters c
      LEFT JOIN (
        SELECT chapter_id, COUNT(*) as section_count
        FROM sections
        GROUP BY chapter_id
      ) s ON c.id = s.chapter_id
      ORDER BY c.chapter_order ASC
    "#;

    let Ok(rows) = client.query(query, &[]).await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "terjadi kesalahan server" }),
        );
    };

    let mut chapters = Vec::with_capacity(rows.len());
    for row in &rows {
        let mut obj = row_to_json(row);
        if !admin {
            let status = obj
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            if status != "Published" {
                continue;
            }
            if let Some(Value::Array(secs)) = obj.get_mut("sections") {
                secs.retain(|s| s.get("status").and_then(|v| v.as_str()) == Some("Published"));
            }
        }
        chapters.push(obj);
    }

    let free_limit = fetch_free_chapter_limit(&client).await;
    let payload = json!({
        "message": "data chapters berhasil diambil",
        "freeChapterLimit": free_limit,
        "chapters": chapters,
    });
    let bytes = Bytes::from(serde_json::to_vec(&payload).unwrap_or_default());
    let entry = state.set_cached(cache_key.to_string(), bytes, CACHE_TTL);
    json_entry_response(&headers, &entry)
}

pub async fn get_chapter_by_id(
    Path(id_str): Path<String>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Response {
    let Ok(id) = id_str.parse::<i32>() else {
        return json_val_response(
            StatusCode::NOT_FOUND,
            &json!({ "message": "chapter tidak ditemukan" }),
        );
    };
    let user = optional_auth(&headers, &state);
    let admin = is_admin_user(user.as_ref(), &state).await;
    let cache_key = format!("chapter:id:{id}:{admin}");
    if let Some(bytes) = state.get_cached(&cache_key) {
        return json_bytes_response(StatusCode::OK, bytes);
    }

    let Ok(client) = state.pool.get().await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "terjadi kesalahan server" }),
        );
    };
    let query = r#"
      SELECT c.*,
        COALESCE(s.section_count, 0)::int as section_count
      FROM chapters c
      LEFT JOIN (
        SELECT chapter_id, COUNT(*) as section_count
        FROM sections
        GROUP BY chapter_id
      ) s ON c.id = s.chapter_id
      WHERE c.id = $1
    "#;
    let Ok(rows) = client.query(query, &[&id]).await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "terjadi kesalahan server" }),
        );
    };
    let Some(row) = rows.first() else {
        return json_val_response(
            StatusCode::NOT_FOUND,
            &json!({ "message": "chapter tidak ditemukan" }),
        );
    };
    let chapter = row_to_json(row);
    if !admin && chapter.get("status").and_then(|v| v.as_str()) != Some("Published") {
        return json_val_response(
            StatusCode::NOT_FOUND,
            &json!({ "message": "chapter tidak ditemukan" }),
        );
    }
    let payload = json!({
        "message": "data chapter berhasil diambil",
        "chapter": chapter,
    });
    let bytes = Bytes::from(serde_json::to_vec(&payload).unwrap_or_default());
    state.set_cached(cache_key, bytes.clone(), CACHE_TTL);
    json_bytes_response(StatusCode::OK, bytes)
}

pub async fn get_sections_by_chapter(
    Path(chapter_id_str): Path<String>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Response {
    let Ok(chapter_id) = chapter_id_str.parse::<i32>() else {
        return json_val_response(
            StatusCode::NOT_FOUND,
            &json!({ "message": "chapter tidak ditemukan" }),
        );
    };
    let user = optional_auth(&headers, &state);
    let admin = is_admin_user(user.as_ref(), &state).await;

    let Ok(client) = state.pool.get().await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "terjadi kesalahan server" }),
        );
    };

    let Ok(ch_rows) = client
        .query(
            "SELECT id, chapter_order, status FROM chapters WHERE id = $1",
            &[&chapter_id],
        )
        .await
    else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "terjadi kesalahan server" }),
        );
    };
    let Some(ch_row) = ch_rows.first() else {
        return json_val_response(
            StatusCode::NOT_FOUND,
            &json!({ "message": "chapter tidak ditemukan" }),
        );
    };
    let ch_status: String = ch_row.try_get("status").unwrap_or_default();
    let ch_order: i32 = ch_row.try_get("chapter_order").unwrap_or(0);
    if !admin && ch_status != "Published" {
        return json_val_response(
            StatusCode::NOT_FOUND,
            &json!({ "message": "chapter tidak ditemukan" }),
        );
    }

    if !admin {
        let free_limit = fetch_free_chapter_limit(&client).await;
        let Ok(pos_rows) = client
            .query(
                "SELECT COUNT(*)::bigint AS pos FROM chapters WHERE status = 'Published' AND (chapter_order < $1 OR (chapter_order = $1 AND id <= $2))",
                &[&ch_order, &chapter_id],
            )
            .await
        else {
            return json_val_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                &json!({ "message": "terjadi kesalahan server" }),
            );
        };
        let published_position: i64 = pos_rows
            .first()
            .and_then(|r| r.try_get("pos").ok())
            .unwrap_or_else(|| i64::from(ch_order));
        if published_position > free_limit {
            let Some(ref u) = user else {
                return json_val_response(
                    StatusCode::UNAUTHORIZED,
                    &json!({ "message": "login diperlukan untuk konten premium" }),
                );
            };
            let Ok(u_rows) = client
                .query(
                    "SELECT active, COALESCE(donation_amount, 0)::float8 AS donation_amount FROM users WHERE id = $1",
                    &[&u.id],
                )
                .await
            else {
                return json_val_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &json!({ "message": "terjadi kesalahan server" }),
                );
            };
            let Some(u_row) = u_rows.first() else {
                return json_val_response(
                    StatusCode::FORBIDDEN,
                    &json!({ "message": "konten premium memerlukan langganan" }),
                );
            };
            let active: bool = u_row.try_get::<_, Option<bool>>("active").ok().flatten().unwrap_or(true);
            let donation: f64 = u_row
                .try_get::<_, Option<f64>>("donation_amount")
                .ok()
                .flatten()
                .unwrap_or(0.0);
            if !active || donation <= 0.0 {
                return json_val_response(
                    StatusCode::FORBIDDEN,
                    &json!({ "message": "konten premium memerlukan langganan" }),
                );
            }
        }
    }

    let cache_key = format!("sections:chapter:{chapter_id}:{admin}");
    if let Some(entry) = state.get_cached_entry(&cache_key) {
        return json_entry_response(&headers, &entry);
    }

    let sec_query = r#"
      SELECT s.*, 
             COALESCE(
               json_agg(
                 json_build_object(
                   'id', sc.id, 
                   'title', sc.title, 
                   'type', sc.type, 
                   'is_required', sc.is_required, 
                   'url', sc.url,
                   'content_order', sc.content_order,
                   'duration', sc.duration,
                   'instructions', sc.instructions
                 ) ORDER BY sc.content_order ASC
               ) FILTER (WHERE sc.id IS NOT NULL), '[]'::json
             ) as contents
      FROM sections s
      LEFT JOIN section_contents sc ON s.id = sc.section_id
      WHERE s.chapter_id = $1
      GROUP BY s.id
      ORDER BY s.section_order ASC
    "#;
    let Ok(sec_rows) = client.query(sec_query, &[&chapter_id]).await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "terjadi kesalahan server" }),
        );
    };

    let mut sections = Vec::with_capacity(sec_rows.len());
    for row in &sec_rows {
        let obj = row_to_json(row);
        if !admin && obj.get("status").and_then(|v| v.as_str()) != Some("Published") {
            continue;
        }
        sections.push(obj);
    }

    let payload = json!({
        "message": "data sections berhasil diambil",
        "sections": sections,
    });
    let bytes = Bytes::from(serde_json::to_vec(&payload).unwrap_or_default());
    let entry = state.set_cached(cache_key, bytes, CACHE_TTL);
    json_entry_response(&headers, &entry)
}

pub async fn get_practice_categories(State(state): State<AppState>) -> Response {
    let cache_key = "practices:categories";
    if let Some(bytes) = state.get_cached(cache_key) {
        return json_bytes_response(StatusCode::OK, bytes);
    }
    let Ok(client) = state.pool.get().await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let Ok(rows) = client
        .query(
            "SELECT * FROM practice_categories ORDER BY order_index ASC, id ASC",
            &[],
        )
        .await
    else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let items: Vec<Value> = rows.iter().map(row_to_json).collect();
    let bytes = Bytes::from(serde_json::to_vec(&items).unwrap_or_default());
    state.set_cached(cache_key.to_string(), bytes.clone(), CACHE_TTL);
    json_bytes_response(StatusCode::OK, bytes)
}

pub async fn get_practices(
    Query(params): Query<HashMap<String, String>>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Response {
    let user = optional_auth(&headers, &state);
    let admin = is_admin_user(user.as_ref(), &state).await;
    let category = params.get("category").cloned();
    let status = if admin {
        params.get("status").cloned()
    } else {
        Some("Published".to_string())
    };
    let cache_key = format!(
        "practices:list:{admin}:{}:{}",
        category.as_deref().unwrap_or(""),
        status.as_deref().unwrap_or("")
    );
    if let Some(entry) = state.get_cached_entry(&cache_key) {
        return json_entry_response(&headers, &entry);
    }

    let Ok(client) = state.pool.get().await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };

    let rows_res = match (&category, &status) {
        (Some(cat), Some(st)) => {
            client
                .query(
                    "SELECT * FROM practices WHERE category = $1 AND status = $2 ORDER BY order_index ASC, created_at DESC",
                    &[cat, st],
                )
                .await
        }
        (Some(cat), None) => {
            client
                .query(
                    "SELECT * FROM practices WHERE category = $1 ORDER BY order_index ASC, created_at DESC",
                    &[cat],
                )
                .await
        }
        (None, Some(st)) => {
            client
                .query(
                    "SELECT * FROM practices WHERE status = $1 ORDER BY order_index ASC, created_at DESC",
                    &[st],
                )
                .await
        }
        (None, None) => {
            client
                .query(
                    "SELECT * FROM practices ORDER BY order_index ASC, created_at DESC",
                    &[],
                )
                .await
        }
    };
    let Ok(rows) = rows_res else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let items: Vec<Value> = rows
        .iter()
        .map(|row| {
            let mut obj = row_to_json(row);
            if let Some(map) = obj.as_object_mut() {
                let default_dur = map
                    .get("duration")
                    .and_then(|v| v.as_str())
                    .unwrap_or("5 mins")
                    .to_string();
                let mut first_url: Option<String> = None;
                if let Some(Value::Array(sessions)) = map.get_mut("sessions_data") {
                    for s in sessions.iter_mut() {
                        if let Some(s_map) = s.as_object_mut() {
                            let mut file_name = s_map
                                .get("contentFileName")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            if file_name.ends_with(".opus") {
                                file_name = format!("{}.mp3", &file_name[..file_name.len() - 5]);
                                s_map.insert(
                                    "contentFileName".to_string(),
                                    Value::String(file_name.clone()),
                                );
                            }
                            let url_opt = s_map
                                .get("url")
                                .and_then(|v| v.as_str())
                                .filter(|u| !u.is_empty())
                                .map(|u| u.to_string())
                                .or_else(|| {
                                    if !file_name.is_empty() {
                                        if file_name.starts_with("/uploads/") {
                                            Some(file_name)
                                        } else {
                                            Some(format!("/uploads/{file_name}"))
                                        }
                                    } else {
                                        None
                                    }
                                });
                            if let Some(u) = url_opt {
                                if first_url.is_none() {
                                    first_url = Some(u.clone());
                                }
                                s_map.insert("url".to_string(), Value::String(u));
                            }
                            if s_map.get("duration").and_then(|v| v.as_str()).unwrap_or("").is_empty() {
                                s_map.insert(
                                    "duration".to_string(),
                                    Value::String(default_dur.clone()),
                                );
                            }
                        }
                    }
                }
                if map.get("video_url").is_none() {
                    if let Some(u) = first_url {
                        map.insert("video_url".to_string(), Value::String(u));
                    }
                }
            }
            obj
        })
        .collect();
    let bytes = Bytes::from(serde_json::to_vec(&items).unwrap_or_default());
    state.set_cached(cache_key, bytes.clone(), CACHE_TTL);
    json_bytes_response(StatusCode::OK, bytes)
}

pub async fn get_resources(
    Query(params): Query<HashMap<String, String>>,
    State(state): State<AppState>,
) -> Response {
    if let Some(st) = params.get("status") {
        if st != "Published" {
            return json_bytes_response(StatusCode::OK, Bytes::from_static(b"[]"));
        }
    }
    let category = params.get("category").cloned();
    let cache_key = format!("resources:list:{}", category.as_deref().unwrap_or(""));
    if let Some(bytes) = state.get_cached(&cache_key) {
        return json_bytes_response(StatusCode::OK, bytes);
    }

    let Ok(client) = state.pool.get().await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let rows_res = if let Some(ref cat) = category {
        client
            .query(
                "SELECT id, title, caption, category, status, thumbnail, content_type, content_texts, content_files, created_at FROM resources WHERE NOT is_suggestion AND category = $1 AND status = 'Published' ORDER BY created_at DESC",
                &[cat],
            )
            .await
    } else {
        client
            .query(
                "SELECT id, title, caption, category, status, thumbnail, content_type, content_texts, content_files, created_at FROM resources WHERE NOT is_suggestion AND status = 'Published' ORDER BY created_at DESC",
                &[],
            )
            .await
    };
    let Ok(rows) = rows_res else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let items: Vec<Value> = rows.iter().map(row_to_json).collect();
    let bytes = Bytes::from(serde_json::to_vec(&items).unwrap_or_default());
    state.set_cached(cache_key, bytes.clone(), CACHE_TTL);
    json_bytes_response(StatusCode::OK, bytes)
}

pub async fn get_media(
    Query(params): Query<HashMap<String, String>>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Response {
    let user = optional_auth(&headers, &state);
    let admin = is_admin_user(user.as_ref(), &state).await;
    let category = params.get("category").cloned();
    let status = if admin {
        params.get("status").cloned()
    } else {
        Some("Published".to_string())
    };
    let cache_key = format!(
        "media:list:{admin}:{}:{}",
        category.as_deref().unwrap_or(""),
        status.as_deref().unwrap_or("")
    );
    if let Some(entry) = state.get_cached_entry(&cache_key) {
        return json_entry_response(&headers, &entry);
    }

    let Ok(client) = state.pool.get().await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let rows_res = match (&category, &status) {
        (Some(cat), Some(st)) => {
            client
                .query(
                    "SELECT * FROM media_files WHERE category = $1 AND status = $2 ORDER BY created_at DESC",
                    &[cat, st],
                )
                .await
        }
        (Some(cat), None) => {
            client
                .query(
                    "SELECT * FROM media_files WHERE category = $1 ORDER BY created_at DESC",
                    &[cat],
                )
                .await
        }
        (None, Some(st)) => {
            client
                .query(
                    "SELECT * FROM media_files WHERE status = $1 ORDER BY created_at DESC",
                    &[st],
                )
                .await
        }
        (None, None) => {
            client
                .query("SELECT * FROM media_files ORDER BY created_at DESC", &[])
                .await
        }
    };
    let Ok(rows) = rows_res else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let mut items: Vec<Value> = rows.iter().map(row_to_json).collect();

    if !admin {
        let ch_rows = client
            .query(
                "SELECT id, chapter_order, title FROM chapters WHERE status = 'Published' ORDER BY chapter_order ASC",
                &[],
            )
            .await
            .unwrap_or_default();

        let build_ch_label = |order: i32, title_val: &Value| -> Value {
            let prefix = format!("Ch {order} · ");
            if let Some(obj) = title_val.as_object() {
                let mut out = serde_json::Map::new();
                for (lang, v) in obj {
                    if let Some(s) = v.as_str() {
                        let trimmed = s.trim();
                        if !trimmed.is_empty() {
                            out.insert(lang.clone(), Value::String(format!("{prefix}{trimmed}")));
                        }
                    }
                }
                if !out.is_empty() {
                    return Value::Object(out);
                }
            }
            let s = title_val.as_str().unwrap_or("").trim();
            if s.is_empty() {
                Value::String(format!("{prefix}Chapter {order}"))
            } else {
                Value::String(format!("{prefix}{s}"))
            }
        };

        let mut ch_map: HashMap<i64, Value> = HashMap::new();
        let mut fallback_ch: Option<Value> = None;
        for (idx, ch_row) in ch_rows.iter().enumerate() {
            let ch_json = row_to_json(ch_row);
            let ch_id = ch_json.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
            let order = ch_json
                .get("chapter_order")
                .and_then(|v| v.as_i64())
                .map(|v| v as i32)
                .unwrap_or((idx + 1) as i32);
            let title_val = ch_json.get("title").cloned().unwrap_or(Value::Null);
            let label = build_ch_label(order, &title_val);
            if fallback_ch.is_none() {
                fallback_ch = Some(label.clone());
            }
            if ch_id > 0 {
                ch_map.insert(ch_id, label);
            }
        }

        for item in items.iter_mut() {
            if let Some(map) = item.as_object_mut() {
                if let Some(Value::Object(thumb_obj)) = map.get("thumbnail") {
                    if let Some(Value::String(p)) = thumb_obj.get("preview") {
                        map.insert("thumbnail".to_string(), Value::String(p.clone()));
                    }
                }
                if let Some(Value::Object(cf_map)) = map.get_mut("content_file") {
                    let has_url = cf_map
                        .get("url")
                        .and_then(|v| v.as_str())
                        .map(|s| !s.is_empty())
                        .unwrap_or(false);
                    if !has_url {
                        let fn_opt = cf_map
                            .get("filename")
                            .or_else(|| cf_map.get("contentFileName"))
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());
                        if let Some(f) = fn_opt {
                            let u = if f.starts_with("/uploads/") {
                                f
                            } else {
                                format!("/uploads/{f}")
                            };
                            cf_map.insert("url".to_string(), Value::String(u));
                        }
                    }
                }
                let raw_rel = map
                    .get("related_chapters")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                map.insert("related_chapter_ids".to_string(), Value::Array(raw_rel.clone()));
                let mut mapped_rel: Vec<Value> = Vec::new();
                for entry in raw_rel {
                    if let Some(id_num) = entry.as_i64().or_else(|| entry.as_str().and_then(|s| s.trim().parse::<i64>().ok())) {
                        if let Some(lbl) = ch_map.get(&id_num) {
                            mapped_rel.push(lbl.clone());
                        }
                    } else if entry.is_string() || entry.is_object() {
                        mapped_rel.push(entry);
                    }
                }
                if mapped_rel.is_empty() {
                    if let Some(ref fb) = fallback_ch {
                        mapped_rel.push(fb.clone());
                    }
                }
                map.insert("related_chapters".to_string(), Value::Array(mapped_rel));
            }
        }
    }

    let bytes = Bytes::from(serde_json::to_vec(&items).unwrap_or_default());
    state.set_cached(cache_key, bytes.clone(), CACHE_TTL);
    json_bytes_response(StatusCode::OK, bytes)
}

pub async fn get_community_categories(State(state): State<AppState>) -> Response {
    let cache_key = "community:categories";
    if let Some(bytes) = state.get_cached(cache_key) {
        return json_bytes_response(StatusCode::OK, bytes);
    }
    let Ok(client) = state.pool.get().await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let Ok(rows) = client
        .query("SELECT * FROM community_categories ORDER BY id ASC", &[])
        .await
    else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let items: Vec<Value> = rows.iter().map(row_to_json).collect();
    let bytes = Bytes::from(serde_json::to_vec(&items).unwrap_or_default());
    state.set_cached(cache_key.to_string(), bytes.clone(), CACHE_TTL);
    json_bytes_response(StatusCode::OK, bytes)
}

pub async fn get_community_discussions(
    Query(params): Query<HashMap<String, String>>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Response {
    let user = optional_auth(&headers, &state);
    let viewer_id = user.map(|u| u.id);
    let category = params.get("category").cloned();
    let chapter_id = params.get("chapter_id").and_then(|s| s.parse::<i32>().ok());

    if viewer_id.is_none() && category.is_none() && chapter_id.is_none() {
        if let Some(bytes) = state.get_cached("community:discussions:anon") {
            return json_bytes_response(StatusCode::OK, bytes);
        }
    }

    let Ok(client) = state.pool.get().await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };

    let mut sql = String::from(
        "SELECT d.*, c.title AS chapter_title, COALESCE(d.avatar, u.avatar_url) AS avatar, \
         (SELECT count(*)::int FROM discussion_replies r WHERE r.discussion_id = d.id) AS reply_count, ",
    );
    let mut param_refs: Vec<&(dyn ToSql + Sync)> = Vec::new();
    if let Some(ref vid) = viewer_id {
        sql.push_str(
            "EXISTS (SELECT 1 FROM discussion_resonances x WHERE x.discussion_id = d.id AND x.user_id = $1) AS is_resonated ",
        );
        param_refs.push(vid);
    } else {
        sql.push_str("FALSE AS is_resonated ");
    }
    sql.push_str(
        "FROM discussions d LEFT JOIN users u ON u.id = d.user_id LEFT JOIN chapters c ON c.id = d.chapter_id WHERE TRUE",
    );
    if let Some(ref cat) = category {
        param_refs.push(cat);
        sql.push_str(&format!(" AND d.category = ${}", param_refs.len()));
    }
    if let Some(ref ch_id) = chapter_id {
        param_refs.push(ch_id);
        sql.push_str(&format!(" AND d.chapter_id = ${}", param_refs.len()));
    }
    sql.push_str(" ORDER BY d.created_at DESC");

    let Ok(rows) = client.query(&sql, &param_refs).await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let items: Vec<Value> = rows.iter().map(row_to_json).collect();
    let bytes = Bytes::from(serde_json::to_vec(&items).unwrap_or_default());
    if viewer_id.is_none() && category.is_none() && chapter_id.is_none() {
        state.set_cached("community:discussions:anon".to_string(), bytes.clone(), Duration::from_secs(15));
    }
    json_bytes_response(StatusCode::OK, bytes)
}

pub async fn get_community_replies(
    Query(params): Query<HashMap<String, String>>,
    State(state): State<AppState>,
) -> Response {
    let Ok(client) = state.pool.get().await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let rows_res = if let Some(did_str) = params.get("discussion_id") {
        if let Ok(did) = did_str.parse::<i32>() {
            client
                .query(
                    "SELECT * FROM discussion_replies WHERE discussion_id = $1 ORDER BY id ASC",
                    &[&did],
                )
                .await
        } else {
            return json_bytes_response(StatusCode::OK, Bytes::from_static(b"[]"));
        }
    } else {
        client
            .query("SELECT * FROM discussion_replies ORDER BY id ASC", &[])
            .await
    };
    let Ok(rows) = rows_res else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let items: Vec<Value> = rows.iter().map(row_to_json).collect();
    let bytes = Bytes::from(serde_json::to_vec(&items).unwrap_or_default());
    json_bytes_response(StatusCode::OK, bytes)
}

pub async fn get_note_categories(State(state): State<AppState>) -> Response {
    let cache_key = "notes:categories";
    if let Some(bytes) = state.get_cached(cache_key) {
        return json_bytes_response(StatusCode::OK, bytes);
    }
    let Ok(client) = state.pool.get().await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "error": "Database connection failed" }),
        );
    };
    let Ok(rows) = client
        .query("SELECT * FROM note_categories ORDER BY id ASC", &[])
        .await
    else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "error": "Query failed" }),
        );
    };
    let items: Vec<Value> = rows.iter().map(row_to_json).collect();
    let bytes = Bytes::from(serde_json::to_vec(&items).unwrap_or_default());
    state.set_cached(cache_key.to_string(), bytes.clone(), CACHE_TTL);
    json_bytes_response(StatusCode::OK, bytes)
}

pub async fn get_notes(headers: HeaderMap, State(state): State<AppState>) -> Response {
    let user = match require_auth(&headers, &state) {
        Ok(u) => u,
        Err((st, body)) => return json_val_response(st, &body),
    };
    let Ok(client) = state.pool.get().await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let Ok(rows) = client
        .query(
            "SELECT * FROM notes WHERE user_id = $1 ORDER BY id DESC",
            &[&user.id],
        )
        .await
    else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let items: Vec<Value> = rows
        .iter()
        .map(|r| {
            let mut obj = row_to_json(r);
            if let Some(map) = obj.as_object_mut() {
                let cats = match map.get("categories") {
                    Some(Value::Array(arr)) => Value::Array(arr.clone()),
                    Some(Value::String(s)) => serde_json::from_str::<Value>(s)
                        .ok()
                        .filter(|v| v.is_array())
                        .unwrap_or_else(|| Value::Array(vec![])),
                    _ => Value::Array(vec![]),
                };
                map.insert("categories".to_string(), cats);
            }
            obj
        })
        .collect();
    json_bytes_response(
        StatusCode::OK,
        Bytes::from(serde_json::to_vec(&items).unwrap_or_default()),
    )
}

pub async fn get_bookmarks(headers: HeaderMap, State(state): State<AppState>) -> Response {
    let user = match require_auth(&headers, &state) {
        Ok(u) => u,
        Err((st, body)) => return json_val_response(st, &body),
    };
    let Ok(client) = state.pool.get().await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let Ok(rows) = client
        .query(
            "SELECT * FROM bookmarks WHERE user_id = $1 ORDER BY id DESC",
            &[&user.id],
        )
        .await
    else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let items: Vec<Value> = rows.iter().map(row_to_json).collect();
    json_bytes_response(
        StatusCode::OK,
        Bytes::from(serde_json::to_vec(&items).unwrap_or_default()),
    )
}

pub async fn get_progress(headers: HeaderMap, State(state): State<AppState>) -> Response {
    let user = match require_auth(&headers, &state) {
        Ok(u) => u,
        Err((st, body)) => return json_val_response(st, &body),
    };
    if user.id <= 0 {
        return json_val_response(
            StatusCode::UNAUTHORIZED,
            &json!({ "message": "pengguna tidak valid" }),
        );
    }
    let Ok(client) = state.pool.get().await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let Ok(rows) = client
        .query(
            "SELECT chapter_id, section_id, completed, watched_seconds, updated_at FROM user_progress WHERE user_id = $1 ORDER BY updated_at DESC",
            &[&user.id],
        )
        .await
    else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let items: Vec<Value> = rows.iter().map(row_to_json).collect();
    json_bytes_response(
        StatusCode::OK,
        Bytes::from(serde_json::to_vec(&items).unwrap_or_default()),
    )
}

pub async fn get_notifications(headers: HeaderMap, State(state): State<AppState>) -> Response {
    let user = match require_auth(&headers, &state) {
        Ok(u) => u,
        Err((st, body)) => return json_val_response(st, &body),
    };
    let Ok(client) = state.pool.get().await else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let Ok(rows) = client
        .query(
            "SELECT n.id, n.title, n.body, n.type, n.data, (r.user_id IS NOT NULL) AS is_read, n.created_at \
             FROM notifications n LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.user_id = $1 \
             WHERE n.user_id IS NULL OR n.user_id = $1 ORDER BY n.created_at DESC, n.id DESC",
            &[&user.id],
        )
        .await
    else {
        return json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Server error" }),
        );
    };
    let items: Vec<Value> = rows.iter().map(row_to_json).collect();
    json_bytes_response(
        StatusCode::OK,
        Bytes::from(serde_json::to_vec(&items).unwrap_or_default()),
    )
}

pub async fn get_dashboard_stats(headers: HeaderMap, State(state): State<AppState>) -> Response {
    if let Err((st, body)) = require_admin(&headers, &state).await {
        return json_val_response(st, &body);
    }
    let cache_key = "dashboard:stats";
    if let Some(bytes) = state.get_cached(cache_key) {
        return json_bytes_response(StatusCode::OK, bytes);
    }

    let url = format!("{}/api/dashboard/stats", state.node_worker_url);
    let mut req = state.http_client.get(&url);
    if let Some(auth) = headers.get("authorization") {
        req = req.header("authorization", auth);
    }
    match req.send().await {
        Ok(resp) => {
            let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::OK);
            let bytes = resp.bytes().await.unwrap_or_default();
            if status.is_success() {
                state.set_cached(cache_key.to_string(), bytes.clone(), DASHBOARD_TTL);
            }
            json_bytes_response(status, bytes)
        }
        Err(_) => json_val_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "message": "Failed to fetch dashboard statistics" }),
        ),
    }
}
