use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use bytes::Bytes;
use satyatech_rust_api::{build_router, build_state_from_env};
use std::time::Duration;
use tower::ServiceExt;

#[tokio::test]
async fn test_root_security_headers_and_auth_guard() {
    std::env::set_var("AUTH_SECRET", "test-secret-at-least-32-characters-long-1234");
    let state = build_state_from_env().expect("build state");
    let uploads_dir = std::env::temp_dir().join("satyatech-rust-test-uploads");
    let _ = std::fs::create_dir_all(&uploads_dir);
    std::fs::write(uploads_dir.join("sample.txt"), b"hello").unwrap();

    let app = build_router(state.clone(), uploads_dir);

    // 1. Root endpoint + security headers
    let resp = app
        .clone()
        .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers().get("x-content-type-options").unwrap(),
        "nosniff"
    );
    assert_eq!(resp.headers().get("x-frame-options").unwrap(), "DENY");
    assert_eq!(
        resp.headers().get("x-engine").unwrap(),
        "satyatech-rust-axum"
    );

    // 2. Auth guard on /api/notes without token -> 401
    let resp_unauth = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/notes")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_unauth.status(), StatusCode::UNAUTHORIZED);

    // 3. Uploads static serving with CSP sandbox + nosniff
    let resp_upload = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/uploads/sample.txt")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_upload.status(), StatusCode::OK);
    assert_eq!(
        resp_upload.headers().get("content-security-policy").unwrap(),
        "default-src 'none'; sandbox"
    );

    // 4. In-memory Bytes cache hit + invalidation
    state.set_cached(
        "chapters:settings".to_string(),
        Bytes::from_static(b"{\"freeChapterLimit\":4}"),
        Duration::from_secs(60),
    );
    let resp_cached = app
        .oneshot(
            Request::builder()
                .uri("/api/chapters/settings")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_cached.status(), StatusCode::OK);
    state.invalidate_all();
    assert_eq!(state.cache_len(), 0);
}
