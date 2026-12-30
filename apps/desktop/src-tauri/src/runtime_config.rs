use serde::Serialize;
use tauri::Url;

const DEFAULT_SERVER_URL: &str = "https://chat.sunwell.best";

#[derive(Debug, Serialize)]
pub(super) struct RuntimeConfig {
    api_base_url: String,
    ws_base_url: String,
}

fn parse_server_url(value: &str) -> Option<Url> {
    let value = value.trim();
    // URL parsers repair inputs like "http:host" and "http:///host". A server
    // base must have an explicit authority and be safe to append routes to.
    let (scheme, rest) = value.split_once("://")?;
    let authority = rest.split('/').next()?;
    if authority.is_empty()
        || authority.contains('@')
        || value.contains('\\')
        || value.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }
    let url = Url::parse(value).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.scheme().eq_ignore_ascii_case(scheme)
        && url.has_host()
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

fn runtime_config(server_url: Option<&str>) -> RuntimeConfig {
    let url = server_url.and_then(parse_server_url);
    let api_base_url = url
        .as_ref()
        .map(Url::as_str)
        .unwrap_or(DEFAULT_SERVER_URL)
        .trim_end_matches('/')
        .to_owned();
    let ws_base_url = api_base_url.replacen("http", "ws", 1);
    RuntimeConfig {
        api_base_url,
        ws_base_url,
    }
}

#[tauri::command]
pub(super) fn get_runtime_config() -> RuntimeConfig {
    runtime_config(std::env::var("HJM_SERVER_URL").ok().as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_to_cloud_origin_for_missing_or_invalid_server_urls() {
        for value in [
            None,
            Some(""),
            Some("localhost:8080"),
            Some("ftp://example.org"),
            Some("http://"),
            Some("http:///missing-host"),
            Some("https:example.org"),
            Some("http://a b"),
            Some("http://example.org:65536"),
            Some("https://user:password@example.org"),
            Some("http://example.org\\other"),
            Some("http://example.org?param=1"),
            Some("http://example.org/#fragment"),
        ] {
            let config = runtime_config(value);
            assert_eq!(config.api_base_url, "https://chat.sunwell.best");
            assert_eq!(config.ws_base_url, "wss://chat.sunwell.best");
        }
    }

    #[test]
    fn derives_websocket_scheme_and_preserves_host_port_and_base_path() {
        let config = runtime_config(Some("http://[::1]:8081/"));
        assert_eq!(config.api_base_url, "http://[::1]:8081");
        assert_eq!(config.ws_base_url, "ws://[::1]:8081");

        let config = runtime_config(Some(" https://chat.example.org:8443/team/http/ "));
        assert_eq!(
            serde_json::to_value(config).unwrap(),
            serde_json::json!({
                "api_base_url": "https://chat.example.org:8443/team/http",
                "ws_base_url": "wss://chat.example.org:8443/team/http",
            })
        );
    }
}
