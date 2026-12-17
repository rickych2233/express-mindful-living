use crate::db::AppState;
use axum::http::{HeaderMap, StatusCode};
use jsonwebtoken::{decode, Algorithm, DecodingKey, Validation};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JwtClaims {
    pub sub: Value,
    pub email: Option<String>,
    pub name: Option<String>,
    pub exp: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct AuthUser {
    pub id: i32,
    pub email: String,
    pub name: Option<String>,
}

fn parse_sub_id(sub: &Value) -> Option<i32> {
    match sub {
        Value::Number(n) => n.as_i64().and_then(|v| i32::try_from(v).ok()),
        Value::String(s) => s.trim().parse::<i32>().ok(),
        _ => None,
    }
}

pub fn optional_auth(headers: &HeaderMap, state: &AppState) -> Option<AuthUser> {
    let auth_header = headers.get("authorization")?.to_str().ok()?;
    let token = auth_header.strip_prefix("Bearer ")?.trim();
    if token.is_empty() {
        return None;
    }
    let mut validation = Validation::new(Algorithm::HS256);
    validation.validate_exp = true;
    let decoded = decode::<JwtClaims>(
        token,
        &DecodingKey::from_secret(state.auth_secret.as_bytes()),
        &validation,
    )
    .ok()?;
    let id = parse_sub_id(&decoded.claims.sub)?;
    Some(AuthUser {
        id,
        email: decoded.claims.email.unwrap_or_default(),
        name: decoded.claims.name,
    })
}

pub fn require_auth(headers: &HeaderMap, state: &AppState) -> Result<AuthUser, (StatusCode, Value)> {
    let auth_header = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let Some(token) = auth_header.strip_prefix("Bearer ") else {
        return Err((StatusCode::UNAUTHORIZED, json!({ "message": "token tidak ada" })));
    };
    if token.trim().is_empty() {
        return Err((StatusCode::UNAUTHORIZED, json!({ "message": "token tidak ada" })));
    }
    let mut validation = Validation::new(Algorithm::HS256);
    validation.validate_exp = true;
    let decoded = decode::<JwtClaims>(
        token.trim(),
        &DecodingKey::from_secret(state.auth_secret.as_bytes()),
        &validation,
    )
    .map_err(|_| {
        (
            StatusCode::UNAUTHORIZED,
            json!({ "message": "token tidak valid atau kedaluwarsa" }),
        )
    })?;
    let Some(id) = parse_sub_id(&decoded.claims.sub) else {
        return Err((
            StatusCode::UNAUTHORIZED,
            json!({ "message": "token tidak valid atau kedaluwarsa" }),
        ));
    };
    Ok(AuthUser {
        id,
        email: decoded.claims.email.unwrap_or_default(),
        name: decoded.claims.name,
    })
}

pub async fn is_admin_user(user: Option<&AuthUser>, state: &AppState) -> bool {
    let Some(u) = user else {
        return false;
    };
    let Ok(client) = state.pool.get().await else {
        return false;
    };
    let Ok(rows) = client
        .query(
            "SELECT active, role, email FROM users WHERE id = $1",
            &[&u.id],
        )
        .await
    else {
        return false;
    };
    let Some(row) = rows.first() else {
        return false;
    };
    let active: bool = row.try_get::<_, Option<bool>>("active").ok().flatten().unwrap_or(true);
    if !active {
        return false;
    }
    let role: String = row.try_get::<_, Option<String>>("role").ok().flatten().unwrap_or_default();
    if role == "admin" {
        return true;
    }
    let email_lower = u.email.to_lowercase();
    state.admin_emails.contains(&email_lower)
}

pub async fn require_admin(
    headers: &HeaderMap,
    state: &AppState,
) -> Result<AuthUser, (StatusCode, Value)> {
    let user = require_auth(headers, state)?;
    let client = state.pool.get().await.map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "message": "akses ditolak" }),
        )
    })?;
    let rows = client
        .query(
            "SELECT active, role, email FROM users WHERE id = $1",
            &[&user.id],
        )
        .await
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "message": "akses ditolak" }),
            )
        })?;
    let Some(row) = rows.first() else {
        return Err((StatusCode::UNAUTHORIZED, json!({ "message": "akun tidak aktif" })));
    };
    let active: bool = row.try_get::<_, Option<bool>>("active").ok().flatten().unwrap_or(true);
    if !active {
        return Err((StatusCode::UNAUTHORIZED, json!({ "message": "akun tidak aktif" })));
    }
    let role: String = row.try_get::<_, Option<String>>("role").ok().flatten().unwrap_or_default();
    if role == "admin" {
        return Ok(user);
    }
    if state.admin_emails.contains(&user.email.to_lowercase()) {
        let _ = client
            .execute("UPDATE users SET role = 'admin' WHERE id = $1", &[&user.id])
            .await;
        return Ok(user);
    }
    Err((StatusCode::FORBIDDEN, json!({ "message": "akses ditolak" })))
}
