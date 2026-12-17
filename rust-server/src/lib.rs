pub mod auth;
pub mod db;
pub mod handlers;
pub mod proxy;

use axum::{
    extract::DefaultBodyLimit,
    handler::Handler,
    middleware,
    routing::{any, get, MethodRouter},
    Router,
};
use db::{create_pg_pool, AppState};
use handlers::{
    get_all_chapters, get_bookmarks, get_chapter_by_id, get_chapter_settings,
    get_community_categories, get_community_discussions, get_community_replies,
    get_dashboard_stats, get_media, get_note_categories, get_notes, get_notifications,
    get_practice_categories, get_practices, get_progress, get_resources, get_sections_by_chapter,
    health_handler, root_handler,
};
use proxy::{proxy_to_node_worker, security_and_cors_middleware};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, RwLock},
    time::Duration,
};
use tower_http::services::ServeDir;

fn get_or_proxy<H, T>(handler: H) -> MethodRouter<AppState>
where
    H: Handler<T, AppState>,
    T: 'static,
{
    get(handler)
        .post(proxy_to_node_worker)
        .put(proxy_to_node_worker)
        .patch(proxy_to_node_worker)
        .delete(proxy_to_node_worker)
}

pub fn build_state_from_env() -> Result<AppState, String> {
    let pool = create_pg_pool()?;
    let is_prod = std::env::var("NODE_ENV").unwrap_or_default() == "production";
    let auth_secret = std::env::var("AUTH_SECRET")
        .unwrap_or_else(|_| "dev-only-secret-change-me-in-production".to_string());
    if is_prod && auth_secret.len() < 32 {
        return Err("AUTH_SECRET must be set to at least 32 characters in production".to_string());
    }

    let admin_emails: Vec<String> = std::env::var("ADMIN_EMAILS")
        .unwrap_or_default()
        .split(',')
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    let node_port = std::env::var("INTERNAL_NODE_PORT")
        .ok()
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(3002);
    let node_worker_url = std::env::var("INTERNAL_NODE_URL")
        .unwrap_or_else(|_| format!("http://127.0.0.1:{node_port}"));

    let mut origins_set = HashSet::new();
    for o in [
        "https://admin.satyatech.org",
        "https://satyatech.org",
        "https://www.satyatech.org",
    ] {
        origins_set.insert(o.to_string());
    }
    if !is_prod {
        for o in [
            "http://localhost:5173",
            "http://localhost:3000",
            "http://187.124.129.55",
            "http://admin.satyatech.org",
            "http://satyatech.org",
            "http://www.satyatech.org",
        ] {
            origins_set.insert(o.to_string());
        }
    }
    if let Ok(extra) = std::env::var("FRONTEND_ORIGIN") {
        for o in extra.split(',').map(|s| s.trim()).filter(|s| !s.is_empty()) {
            origins_set.insert(o.to_string());
        }
    }

    let http_client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .pool_max_idle_per_host(32)
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))?;

    Ok(AppState {
        pool,
        auth_secret,
        admin_emails,
        node_worker_url,
        http_client,
        cache: Arc::new(RwLock::new(HashMap::new())),
        is_prod,
        allowed_origins: origins_set.into_iter().collect(),
    })
}

pub fn build_router(state: AppState, uploads_dir: PathBuf) -> Router {
    Router::new()
        .route("/", get(root_handler))
        .route("/api/health", get(health_handler))
        .route("/api/chapters/settings", get_or_proxy(get_chapter_settings))
        .route("/api/chapters", get_or_proxy(get_all_chapters))
        .route(
            "/api/chapters/:chapterId/sections",
            get_or_proxy(get_sections_by_chapter),
        )
        .route("/api/chapters/:id", get_or_proxy(get_chapter_by_id))
        .route(
            "/api/practices/categories",
            get_or_proxy(get_practice_categories),
        )
        .route("/api/practices", get_or_proxy(get_practices))
        .route("/api/resources", get_or_proxy(get_resources))
        .route("/api/media", get_or_proxy(get_media))
        .route(
            "/api/community/categories",
            get_or_proxy(get_community_categories),
        )
        .route(
            "/api/community/discussions",
            get_or_proxy(get_community_discussions),
        )
        .route(
            "/api/community/replies",
            get_or_proxy(get_community_replies),
        )
        .route("/api/note-categories", get_or_proxy(get_note_categories))
        .route("/api/notes", get_or_proxy(get_notes))
        .route("/api/bookmarks", get_or_proxy(get_bookmarks))
        .route("/api/progress", get_or_proxy(get_progress))
        .route("/api/notifications", get_or_proxy(get_notifications))
        .route("/api/dashboard/stats", get_or_proxy(get_dashboard_stats))
        .nest_service("/uploads", ServeDir::new(uploads_dir))
        .fallback(any(proxy_to_node_worker))
        .layer(DefaultBodyLimit::max(520 * 1024 * 1024))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            security_and_cors_middleware,
        ))
        .with_state(state)
}
