use tauri::{AppHandle, Manager};

const MAIN: &str = "main";

#[cfg(any(target_os = "macos", test))]
fn format_badge_label(count: u32) -> Option<String> {
    match count {
        0 => None,
        1..=99 => Some(count.to_string()),
        _ => Some("99+".into()),
    }
}

#[tauri::command]
pub(super) fn set_dock_badge(window: tauri::Window, count: u32) -> Result<(), String> {
    // On macOS the numeric API writes the same Dock tile and cannot display "99+".
    #[cfg(target_os = "macos")]
    let result = window.set_badge_label(format_badge_label(count));
    #[cfg(not(target_os = "macos"))]
    let result = window.set_badge_count(if count == 0 {
        None
    } else {
        Some(i64::from(count))
    });
    result.map_err(|error| format!("Failed to update the Dock badge: {error}"))
}

#[tauri::command]
pub(super) fn focus_main_window(app: AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window(MAIN)
        .ok_or("Main window unavailable")?;
    // Cmd+H hides the entire app, whereas the close button hides only the window.
    #[cfg(target_os = "macos")]
    app.show()
        .map_err(|error| format!("Failed to unhide HJM·CHAT: {error}"))?;
    window
        .show()
        .map_err(|error| format!("Failed to show main window: {error}"))?;
    #[cfg(desktop)]
    window
        .unminimize()
        .map_err(|error| format!("Failed to restore main window: {error}"))?;
    window
        .set_focus()
        .map_err(|error| format!("Failed to focus main window: {error}"))
}

#[cfg(any(target_os = "macos", test))]
mod menu {
    pub(super) const CHECK_UPDATES: &str = "app-check-updates";
    pub(super) const SETTINGS: &str = "app-settings";
    pub(super) const SEARCH: &str = "view-search";
    pub(super) const SIDEBAR: &str = "view-sidebar";
    pub(super) const QUIT: &str = "app-quit";
    pub(super) const TRAY_SHOW: &str = "tray-show";
    pub(super) const TRAY_SEARCH: &str = "tray-search";
    pub(super) const TRAY_QUIT: &str = "tray-quit";

    #[derive(Debug, PartialEq)]
    pub(super) enum Action {
        Show,
        Quit,
        Emit(&'static str),
    }

    pub(super) fn parse_native_action(id: &str) -> Option<Action> {
        match id {
            CHECK_UPDATES => Some(Action::Emit("check-updates")),
            SETTINGS => Some(Action::Emit("open-settings")),
            SEARCH | TRAY_SEARCH => Some(Action::Emit("open-search")),
            SIDEBAR => Some(Action::Emit("toggle-sidebar")),
            TRAY_SHOW => Some(Action::Show),
            QUIT | TRAY_QUIT => Some(Action::Quit),
            _ => None,
        }
    }
}

#[cfg(target_os = "macos")]
pub(super) fn install_menu(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{AboutMetadata, Menu, MenuItem, SubmenuBuilder, WINDOW_SUBMENU_ID};

    let shortcut = |id, title, key| MenuItem::with_id(app, id, title, true, Some(key));
    let about = AboutMetadata {
        name: Some("HJM·CHAT".into()),
        version: Some(app.package_info().version.to_string()),
        ..Default::default()
    };
    let check_updates = MenuItem::with_id(app, menu::CHECK_UPDATES, "检查更新…", true, None::<&str>)?;
    let application = SubmenuBuilder::new(app, "HJM·CHAT")
        .about_with_text("关于 HJM·CHAT", Some(about))
        .item(&check_updates)
        .separator()
        .item(&shortcut(menu::SETTINGS, "设置…", "CmdOrCtrl+,")?)
        .separator()
        .hide_with_text("隐藏 HJM·CHAT")
        .hide_others_with_text("隐藏其他")
        .show_all_with_text("显示全部")
        .separator()
        .item(&shortcut(menu::QUIT, "退出 HJM·CHAT", "CmdOrCtrl+Q")?)
        .build()?;
    let edit = SubmenuBuilder::new(app, "编辑")
        .undo_with_text("撤销")
        .redo_with_text("重做")
        .separator()
        .cut_with_text("剪切")
        .copy_with_text("拷贝")
        .paste_with_text("粘贴")
        .select_all_with_text("全选")
        .build()?;
    let view = SubmenuBuilder::new(app, "视图")
        .item(&shortcut(menu::SEARCH, "快速搜索", "CmdOrCtrl+K")?)
        .item(&shortcut(menu::SIDEBAR, "切换侧栏", "CmdOrCtrl+\\")?)
        .build()?;
    let window = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "窗口")
        .minimize_with_text("最小化")
        .maximize_with_text("缩放")
        .separator()
        .close_window_with_text("关闭窗口")
        .build()?;
    app.set_menu(Menu::with_items(
        app,
        &[&application, &edit, &view, &window],
    )?)?;
    Ok(())
}

#[cfg(target_os = "macos")]
pub(super) fn install_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::{menu::MenuBuilder, tray::TrayIconBuilder};

    let Some(icon) = app.default_window_icon() else {
        eprintln!("Warning: main window icon unavailable for tray");
        return Ok(());
    };
    let tray_menu = MenuBuilder::new(app)
        .text(menu::TRAY_SHOW, "显示 HJM·CHAT")
        .text(menu::TRAY_SEARCH, "快速搜索")
        .separator()
        .text(menu::TRAY_QUIT, "退出 HJM·CHAT")
        .build()?;
    TrayIconBuilder::with_id(MAIN)
        .icon(icon.clone())
        .tooltip("HJM·CHAT")
        .menu(&tray_menu)
        .show_menu_on_left_click(false)
        .build(app)?;
    Ok(())
}

#[cfg(target_os = "macos")]
pub(super) fn run(app: tauri::App) {
    use menu::{parse_native_action, Action};
    use std::sync::atomic::{AtomicBool, Ordering};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
    use tauri::{Emitter, RunEvent, WindowEvent};

    // Tauri delivers both menu bar and tray menu selections to this one event loop.
    let exiting = AtomicBool::new(false);
    app.run(move |handle, event| {
        if exiting.load(Ordering::Relaxed) {
            return;
        }
        let action = match event {
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::CloseRequested { api, .. },
                ..
            } if label == MAIN => {
                api.prevent_close();
                if let Some(window) = handle.get_webview_window(MAIN) {
                    if let Err(error) = window.hide() {
                        eprintln!("Failed to hide main window: {error}");
                    }
                }
                return;
            }
            RunEvent::MenuEvent(event) => parse_native_action(event.id().as_ref()),
            RunEvent::TrayIconEvent(TrayIconEvent::Click {
                id,
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }) if id.as_ref() == MAIN => Some(Action::Show),
            RunEvent::Reopen { .. } => Some(Action::Show),
            _ => None,
        };

        let Some(action) = action else { return };
        if action == Action::Quit {
            exiting.store(true, Ordering::Relaxed);
            handle.exit(0);
            return;
        }
        if let Err(error) = focus_main_window(handle.clone()) {
            eprintln!("{error}");
            return;
        }
        if let Action::Emit(payload) = action {
            if let Err(error) = handle.emit_to(MAIN, "native:action", payload) {
                eprintln!("Failed to deliver native action: {error}");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{format_badge_label, menu::*};

    #[test]
    fn formats_and_clears_dock_badges() {
        for (count, expected) in [
            (0, None),
            (1, Some("1")),
            (99, Some("99")),
            (100, Some("99+")),
            (9999, Some("99+")),
            (u32::MAX, Some("99+")),
        ] {
            assert_eq!(format_badge_label(count).as_deref(), expected);
        }
    }

    #[test]
    fn maps_only_known_menu_ids_to_frontend_actions() {
        for (id, payload) in [
            (CHECK_UPDATES, "check-updates"),
            (SETTINGS, "open-settings"),
            (SEARCH, "open-search"),
            (TRAY_SEARCH, "open-search"),
            (SIDEBAR, "toggle-sidebar"),
        ] {
            assert_eq!(parse_native_action(id), Some(Action::Emit(payload)));
        }
        for id in ["", "open-settings", "tray-search ", "unknown"] {
            assert_eq!(parse_native_action(id), None);
        }
    }

    #[test]
    fn handles_show_and_quit_locally() {
        assert_eq!(parse_native_action(TRAY_SHOW), Some(Action::Show));
        for id in [QUIT, TRAY_QUIT] {
            assert_eq!(parse_native_action(id), Some(Action::Quit));
        }
    }
}
