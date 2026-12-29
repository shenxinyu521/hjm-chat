use serde::Serialize;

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

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![get_app_meta])
        .run(app_context())
        .expect("failed to run HJM·CHAT");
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
        assert!(context.default_window_icon().is_some());
    }
}
