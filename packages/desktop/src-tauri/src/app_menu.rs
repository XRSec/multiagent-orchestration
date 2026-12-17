// Purpose: Native macOS application menu bar (MBot, Edit, View, Window).
// Context: Enables standard WKWebView clipboard shortcuts, reload, fullscreen, and window actions.
// Exports: build_app_menu, refresh_app_menu, handle_app_menu_event.
// Prerequisites: tauri::menu primitives, crate::i18n, and WebviewWindow navigation support.

use crate::i18n;
use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager, Runtime};

const MENU_RELOAD: &str = "app_view_reload";

fn build_app_submenu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Submenu<R>> {
    let about_label = i18n::t("app_menu.about");
    let hide_label = i18n::t("app_menu.hide");
    let quit_label = i18n::t("app_menu.quit");
    Submenu::with_items(
        app,
        "MBot",
        true,
        &[
            &PredefinedMenuItem::about(app, Some(about_label.as_str()), None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, Some(hide_label.as_str()))?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, Some(quit_label.as_str()))?,
        ],
    )
}

fn build_edit_submenu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Submenu<R>> {
    Submenu::with_items(
        app,
        i18n::t("app_menu.edit"),
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )
}

fn build_view_submenu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Submenu<R>> {
    let reload = MenuItem::with_id(app, MENU_RELOAD, i18n::t("app_menu.reload"), true, Some("CmdOrCtrl+R"))?;
    Submenu::with_items(
        app,
        i18n::t("app_menu.view"),
        true,
        &[
            &reload,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )
}

fn build_window_submenu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Submenu<R>> {
    Submenu::with_items(
        app,
        i18n::t("app_menu.window"),
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )
}

pub fn build_app_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let app_menu = build_app_submenu(app)?;
    let edit_menu = build_edit_submenu(app)?;
    let view_menu = build_view_submenu(app)?;
    let window_menu = build_window_submenu(app)?;
    Menu::with_items(app, &[&app_menu, &edit_menu, &view_menu, &window_menu])
}

pub fn refresh_app_menu<R: Runtime>(app: &AppHandle<R>) {
    match build_app_menu(app) {
        Ok(menu) => {
            if let Err(err) = app.set_menu(menu) {
                eprintln!("[mbot-menu] set_menu failed: {err}");
            }
        }
        Err(err) => {
            eprintln!("[mbot-menu] build_app_menu failed: {err}");
        }
    }
}

pub fn handle_app_menu_event<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
    if event.id().as_ref() == MENU_RELOAD {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.eval("window.location.reload()");
        }
    }
}
