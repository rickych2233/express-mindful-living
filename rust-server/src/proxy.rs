use crate::db::AppState;
use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, HeaderName, HeaderValue, Method, StatusCode},
    middleware::Next,
    response::Response,
};
use futures_util::TryStreamExt;

pub async fn proxy_to_node_worker(
    State(state): State<AppState>,
    req: Request,
) -> Response {
    let method = req.method().clone();
    let is_mutation = matches!(
        method,
        Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    );
    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/");
    let target_url = format!("{}{}", state.node_worker_url, path_and_query);

    let reqwest_method = reqwest::Method::from_bytes(method.as_str().as_bytes())
        .unwrap_or(reqwest::Method::GET);

    let mut builder = state.http_client.request(reqwest_method, &target_url);
    for (name, val) in req.headers() {
        if name == header::HOST || name == header::CONNECTION {
            continue;
        }
        builder = builder.header(name.as_str(), val.as_bytes());
    }

    let body_stream = req.into_body().into_data_stream();
    builder = builder.body(reqwest::Body::wrap_stream(body_stream));

    match builder.send().await {
        Ok(upstream) => {
            if is_mutation {
                state.invalidate_all();
            }
            let status =
                StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::OK);
            let mut resp_builder = Response::builder().status(status);
            for (name, val) in upstream.headers() {
                if name == header::TRANSFER_ENCODING || name == header::CONNECTION {
                    continue;
                }
                if let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_bytes(name.as_str().as_bytes()),
                    HeaderValue::from_bytes(val.as_bytes()),
                ) {
                    resp_builder = resp_builder.header(hn, hv);
                }
            }
            let stream = upstream.bytes_stream().map_err(std::io::Error::other);
            resp_builder
                .body(Body::from_stream(stream))
                .unwrap_or_else(|_| Response::new(Body::empty()))
        }
        Err(err) => Response::builder()
            .status(StatusCode::BAD_GATEWAY)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(format!(
                r#"{{"message":"Backend worker unavailable: {err}"}}"#
            )))
            .unwrap(),
    }
}

fn is_allowed_origin(origin: &str, state: &AppState) -> bool {
    if state.allowed_origins.iter().any(|o| o == origin) {
        return true;
    }
    if !state.is_prod {
        let lower = origin.to_lowercase();
        if let Some(rest) = lower
            .strip_prefix("https://")
            .or_else(|| lower.strip_prefix("http://"))
        {
            if rest == "satyatech.org" || rest.ends_with(".satyatech.org") {
                return true;
            }
        }
    }
    false
}

pub async fn security_and_cors_middleware(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    if let Some(ref orig) = origin {
        if !is_allowed_origin(orig, &state) {
            return Response::builder()
                .status(StatusCode::INTERNAL_SERVER_ERROR)
                .body(Body::from("Not allowed by CORS"))
                .unwrap();
        }
    }

    if req.method() == Method::OPTIONS {
        let mut builder = Response::builder().status(StatusCode::NO_CONTENT);
        if let Some(ref orig) = origin {
            builder = builder
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, orig)
                .header(header::ACCESS_CONTROL_ALLOW_CREDENTIALS, "true")
                .header(
                    header::ACCESS_CONTROL_ALLOW_METHODS,
                    "GET,HEAD,PUT,PATCH,POST,DELETE",
                )
                .header(
                    header::ACCESS_CONTROL_ALLOW_HEADERS,
                    "Content-Type,Authorization,Accept,Origin,X-Requested-With,Range",
                )
                .header(
                    header::ACCESS_CONTROL_EXPOSE_HEADERS,
                    "RateLimit-Reset,Retry-After",
                );
        }
        return builder.body(Body::empty()).unwrap();
    }

    let is_upload_path = req.uri().path().starts_with("/uploads/");
    let mut resp = next.run(req).await;
    let headers = resp.headers_mut();

    if let Some(orig) = origin {
        if let Ok(hv) = HeaderValue::from_str(&orig) {
            headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, hv);
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
                HeaderValue::from_static("true"),
            );
            headers.insert(
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                HeaderValue::from_static("RateLimit-Reset,Retry-After"),
            );
            headers.insert(header::VARY, HeaderValue::from_static("Origin"));
        }
    }

    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        HeaderName::from_static("x-frame-options"),
        HeaderValue::from_static("DENY"),
    );
    headers.insert(
        HeaderName::from_static("referrer-policy"),
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        HeaderName::from_static("strict-transport-security"),
        HeaderValue::from_static("max-age=31536000; includeSubDomains"),
    );
    headers.insert(
        HeaderName::from_static("x-engine"),
        HeaderValue::from_static("satyatech-rust-axum"),
    );
    if is_upload_path {
        headers.insert(
            HeaderName::from_static("content-security-policy"),
            HeaderValue::from_static("default-src 'none'; sandbox"),
        );
    }

    resp
}
