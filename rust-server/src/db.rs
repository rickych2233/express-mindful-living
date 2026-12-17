use bytes::Bytes;
use chrono::{DateTime, NaiveDateTime, SecondsFormat, Utc};
use deadpool_postgres::{Config, ManagerConfig, Pool, RecyclingMethod, Runtime};
use flate2::{write::GzEncoder, Compression};
use serde_json::{Map, Number, Value};
use std::collections::HashMap;
use std::io::Write;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tokio_postgres::{types::Type, NoTls, Row};

#[derive(Clone)]
pub struct CachedEntry {
    pub bytes: Bytes,
    pub gzip_bytes: Bytes,
    pub inserted_at: Instant,
    pub ttl: Duration,
}

#[derive(Clone)]
pub struct AppState {
    pub pool: Pool,
    pub auth_secret: String,
    pub admin_emails: Vec<String>,
    pub node_worker_url: String,
    pub http_client: reqwest::Client,
    pub cache: Arc<RwLock<HashMap<String, CachedEntry>>>,
    pub is_prod: bool,
    pub allowed_origins: Vec<String>,
}

impl AppState {
    pub fn get_cached_entry(&self, key: &str) -> Option<CachedEntry> {
        let guard = self.cache.read().ok()?;
        let entry = guard.get(key)?;
        if entry.inserted_at.elapsed() <= entry.ttl {
            Some(entry.clone())
        } else {
            None
        }
    }

    pub fn get_cached(&self, key: &str) -> Option<Bytes> {
        self.get_cached_entry(key).map(|e| e.bytes)
    }

    pub fn set_cached(&self, key: String, bytes: Bytes, ttl: Duration) -> CachedEntry {
        let mut encoder = GzEncoder::new(Vec::with_capacity(bytes.len() / 4), Compression::fast());
        let _ = encoder.write_all(&bytes);
        let gzip_bytes = Bytes::from(encoder.finish().unwrap_or_default());
        let entry = CachedEntry {
            bytes,
            gzip_bytes,
            inserted_at: Instant::now(),
            ttl,
        };
        if let Ok(mut guard) = self.cache.write() {
            guard.insert(key, entry.clone());
        }
        entry
    }

    pub fn invalidate_all(&self) {
        if let Ok(mut guard) = self.cache.write() {
            guard.clear();
        }
    }

    pub fn cache_len(&self) -> usize {
        self.cache.read().map(|g| g.len()).unwrap_or(0)
    }
}

pub fn create_pg_pool() -> Result<Pool, String> {
    let mut cfg = Config::new();
    cfg.host = Some(std::env::var("DB_HOST").unwrap_or_else(|_| "127.0.0.1".to_string()));
    cfg.port = Some(
        std::env::var("DB_PORT")
            .ok()
            .and_then(|p| p.parse::<u16>().ok())
            .unwrap_or(5432),
    );
    cfg.user = Some(std::env::var("DB_USER").unwrap_or_else(|_| "postgres".to_string()));
    cfg.password = Some(std::env::var("DB_PASSWORD").unwrap_or_default());
    cfg.dbname = Some(std::env::var("DB_NAME").unwrap_or_else(|_| "mindful_living".to_string()));
    cfg.manager = Some(ManagerConfig {
        recycling_method: RecyclingMethod::Fast,
    });
    cfg.create_pool(Some(Runtime::Tokio1), NoTls)
        .map_err(|e| format!("Failed to create PostgreSQL pool: {e}"))
}

pub fn row_to_json(row: &Row) -> Value {
    let mut map = Map::with_capacity(row.columns().len());
    for (idx, col) in row.columns().iter().enumerate() {
        let name = col.name().to_string();
        let val = match *col.type_() {
            Type::BOOL => row
                .try_get::<_, Option<bool>>(idx)
                .ok()
                .flatten()
                .map(Value::Bool)
                .unwrap_or(Value::Null),
            Type::INT2 => row
                .try_get::<_, Option<i16>>(idx)
                .ok()
                .flatten()
                .map(|v| Value::Number(v.into()))
                .unwrap_or(Value::Null),
            Type::INT4 => row
                .try_get::<_, Option<i32>>(idx)
                .ok()
                .flatten()
                .map(|v| Value::Number(v.into()))
                .unwrap_or(Value::Null),
            Type::INT8 => row
                .try_get::<_, Option<i64>>(idx)
                .ok()
                .flatten()
                .map(|v| Value::Number(v.into()))
                .unwrap_or(Value::Null),
            Type::FLOAT4 => row
                .try_get::<_, Option<f32>>(idx)
                .ok()
                .flatten()
                .and_then(|v| Number::from_f64(v as f64))
                .map(Value::Number)
                .unwrap_or(Value::Null),
            Type::FLOAT8 => row
                .try_get::<_, Option<f64>>(idx)
                .ok()
                .flatten()
                .and_then(Number::from_f64)
                .map(Value::Number)
                .unwrap_or(Value::Null),
            Type::JSON | Type::JSONB => row
                .try_get::<_, Option<Value>>(idx)
                .ok()
                .flatten()
                .unwrap_or(Value::Null),
            Type::TIMESTAMP => row
                .try_get::<_, Option<NaiveDateTime>>(idx)
                .ok()
                .flatten()
                .map(|dt| Value::String(dt.and_utc().to_rfc3339_opts(SecondsFormat::Millis, true)))
                .unwrap_or(Value::Null),
            Type::TIMESTAMPTZ => row
                .try_get::<_, Option<DateTime<Utc>>>(idx)
                .ok()
                .flatten()
                .map(|dt| Value::String(dt.to_rfc3339_opts(SecondsFormat::Millis, true)))
                .unwrap_or(Value::Null),
            _ => row
                .try_get::<_, Option<String>>(idx)
                .ok()
                .flatten()
                .map(Value::String)
                .unwrap_or(Value::Null),
        };
        map.insert(name, val);
    }
    Value::Object(map)
}
