use satyatech_rust_api::{build_router, build_state_from_env};
use std::{net::SocketAddr, path::PathBuf};

#[tokio::main]
async fn main() {
    if dotenvy::dotenv().is_err() {
        let _ = dotenvy::from_filename("../.env");
    }

    let port = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(3001);

    let uploads_dir = if PathBuf::from("./uploads").exists() {
        PathBuf::from("./uploads")
    } else if PathBuf::from("../uploads").exists() {
        PathBuf::from("../uploads")
    } else {
        let p = PathBuf::from("./uploads");
        let _ = std::fs::create_dir_all(&p);
        p
    };

    let state = build_state_from_env().expect("Failed to initialize SatyaTech Rust AppState");
    let app = build_router(state, uploads_dir);

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    println!("SatyaTech Rust (Axum) API server listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("Failed to bind port");
    axum::serve(listener, app).await.expect("Server error");
}
