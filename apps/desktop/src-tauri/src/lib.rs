use serde::Serialize;
use tauri::Theme;

mod native_ui;
mod runtime_config;
mod secure_store;

#[derive(Debug, Serialize)]
struct AppMeta {
    version: &'static str,
    platform: &'static str,
}

#[tauri::command]
fn get_app_meta() -> AppMeta {
    AppMeta {
        version: env!("CARGO_PKG_VERSION"),
        platform: std::env::consts::OS,
    }
}

fn parse_window_theme(theme: &str) -> Result<Option<Theme>, String> {
    match theme {
        "system" => Ok(None),
        "dark" => Ok(Some(Theme::Dark)),
        "light" => Ok(Some(Theme::Light)),
        _ => Err("Invalid theme. Expected system, dark or light.".into()),
    }
}

#[tauri::command]
fn set_window_theme(window: tauri::Window, theme: String) -> Result<(), String> {
    window
        .set_theme(parse_window_theme(&theme)?)
        .map_err(|error| format!("Failed to set window theme: {error}"))
}

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build());
    #[cfg(target_os = "macos")]
    let builder = builder.setup(|app| {
        use tauri::Manager;
        use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial};

        if let Err(error) = native_ui::install_menu(app) {
            eprintln!("Warning: could not install the application menu: {error}");
        }
        if let Err(error) = native_ui::install_tray(app) {
            eprintln!("Warning: could not install the tray icon: {error}");
        }
        let Some(window) = app.get_webview_window("main") else {
            eprintln!("Warning: main window unavailable for vibrancy");
            return Ok(());
        };
        if let Err(error) = apply_vibrancy(&window, NSVisualEffectMaterial::Sidebar, None, None) {
            eprintln!("Warning: could not apply sidebar vibrancy: {error}");
        }
        Ok(())
    });
    let app = builder
        .invoke_handler(tauri::generate_handler![
            get_app_meta,
            set_window_theme,
            native_ui::set_dock_badge,
            native_ui::focus_main_window,
            runtime_config::get_runtime_config,
            secure_store::secure_store_get,
            secure_store::secure_store_set,
            secure_store::secure_store_delete,
        ])
        .build(app_context())
        .expect("failed to build HJM·CHAT");
    #[cfg(target_os = "macos")]
    native_ui::run(app);
    #[cfg(not(target_os = "macos"))]
    app.run(|_, _| {});
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exposes_build_metadata() {
        let meta = get_app_meta();
        assert_eq!(meta.version, env!("CARGO_PKG_VERSION"));
        assert_eq!(meta.platform, std::env::consts::OS);
        assert!(!meta.platform.is_empty());
    }

    #[test]
    fn embeds_the_desktop_window_and_icon() {
        let context = app_context();
        let config = context.config();
        assert_eq!(config.product_name.as_deref(), Some("HJM·CHAT"));
        assert_eq!(config.identifier, "com.hjmchat.desktop");
        assert_eq!(config.version.as_deref(), Some(get_app_meta().version));
        assert_eq!(config.version.as_deref(), Some("1.1.0"));
        assert!(config.bundle.active);

        // generate_context! omits build-only macOS settings from the runtime config.
        let release: tauri::Config = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("valid Tauri release configuration");
        assert!(matches!(
            release.bundle.create_updater_artifacts,
            tauri::utils::config::Updater::Bool(true)
        ));
        let updater = release
            .plugins
            .0
            .get("updater")
            .expect("updater plugin configuration");
        assert!(
            updater
                .get("pubkey")
                .and_then(|v| v.as_str())
                .is_some_and(|key| !key.is_empty())
        );
        assert!(
            updater
                .get("endpoints")
                .and_then(|v| v.as_array())
                .is_some_and(|items| items
                    .iter()
                    .any(|item| item.as_str() == Some("https://chat.sunwell.best/releases/latest.json")))
        );
        assert_eq!(
            release.bundle.macos.minimum_system_version.as_deref(),
            Some("13.0")
        );
        assert_eq!(release.bundle.category.as_deref(), Some("SocialNetworking"));
        assert!(release.bundle.macos.signing_identity.is_none());

        assert_eq!(config.app.windows.len(), 1);
        let main = &config.app.windows[0];
        assert_eq!(main.label, "main");
        assert_eq!((main.width, main.height), (1280.0, 820.0));
        assert_eq!(
            (main.min_width, main.min_height),
            (Some(960.0), Some(640.0))
        );
        assert_eq!(main.title_bar_style, tauri::TitleBarStyle::Overlay);
        assert!(main.hidden_title);
        assert!(main.transparent);
        assert!(context.default_window_icon().is_some());

        let security = &config.app.security;
        for policy in [&security.csp, &security.dev_csp] {
            let policy = policy.as_ref().unwrap().to_string();
            let connect = policy
                .split(';')
                .find_map(|directive| directive.trim().strip_prefix("connect-src "))
                .unwrap();
            assert!(!connect.contains('*'));
            for source in [
                "https://chat.sunwell.best",
                "wss://chat.sunwell.best",
                "http://localhost:8080",
                "http://127.0.0.1:8080",
                "ws://localhost:8080",
                "ws://127.0.0.1:8080",
            ] {
                assert!(connect.split_whitespace().any(|token| token == source));
            }
            let img = policy
                .split(';')
                .find_map(|directive| directive.trim().strip_prefix("img-src "))
                .unwrap();
            assert!(!img.contains('*'));
            for source in [
                "blob:",
                "https://chat.sunwell.best",
                "http://localhost:8080",
                "http://127.0.0.1:8080",
            ] {
                assert!(img.split_whitespace().any(|token| token == source));
            }
        }
    }

    #[test]
    fn parses_only_supported_window_themes() {
        assert_eq!(parse_window_theme("system"), Ok(None));
        assert_eq!(parse_window_theme("dark"), Ok(Some(Theme::Dark)));
        assert_eq!(parse_window_theme("light"), Ok(Some(Theme::Light)));
        for theme in ["", "Dark", "auto", "light "] {
            let error = parse_window_theme(theme).unwrap_err();
            assert!(error.contains("system, dark or light"));
        }
    }

    #[test]
    fn allows_platform_commands_only_for_the_local_main_window() {
        use tauri::ipc::Origin;

        let mut context = app_context();
        let acl = context.runtime_authority_mut();
        let remote = Origin::Remote {
            url: "https://example.org".parse().unwrap(),
        };
        for command in [
            "get_app_meta",
            "get_runtime_config",
            "set_window_theme",
            "set_dock_badge",
            "focus_main_window",
            "plugin:event|listen",
            "plugin:event|unlisten",
            "secure_store_get",
            "secure_store_set",
            "secure_store_delete",
            "plugin:updater|check",
            "plugin:updater|download_and_install",
            "plugin:process|restart",
        ] {
            let allowed = |window, origin| {
                acl.resolve_access(command, window, window, origin)
                    .is_some()
            };
            assert!(allowed("main", &Origin::Local), "{command}");
            assert!(!allowed("other", &Origin::Local), "{command}");
            assert!(!allowed("main", &remote), "{command}");
            assert!(!allowed("other", &remote), "{command}");
        }
        // Only Rust dispatches actions and controls the window through this bridge.
        for command in [
            "plugin:event|emit",
            "plugin:event|emit_to",
            "plugin:window|set_badge_label",
            "plugin:window|set_badge_count",
            "plugin:window|show",
            "plugin:window|unminimize",
            "plugin:window|set_focus",
            "plugin:process|exit",
        ] {
            assert!(
                acl.resolve_access(command, "main", "main", &Origin::Local)
                    .is_none(),
                "{command}"
            );
        }
    }
}
