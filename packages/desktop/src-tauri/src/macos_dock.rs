// Purpose: Native macOS Dock tile badge count formatter and main-thread NSDockTile synchronization.
// Context: Updates NSApplication.sharedApplication.dockTile().badgeLabel on macOS with zero-cost stubs on non-macOS targets.
// Exports: format_dock_badge_label, set_dock_badge.
// Prerequisites: tauri AppHandle and (on macOS) objc2 0.6, objc2-app-kit (NSApplication, NSDockTile), objc2-foundation (NSString).

use tauri::AppHandle;

/// Formats an attention count into a macOS Dock tile badge string (0 -> None, 1..=99 -> n, >99 -> "99+").
pub fn format_dock_badge_label(count: u32) -> Option<String> {
    if count == 0 {
        None
    } else if count > 99 {
        Some("99+".to_string())
    } else {
        Some(count.to_string())
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::format_dock_badge_label;
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;
    use objc2_foundation::NSString;
    use tauri::AppHandle;

    pub fn set_dock_badge(app: &AppHandle, count: u32) -> Result<(), String> {
        let label = format_dock_badge_label(count);
        app.run_on_main_thread(move || {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let ns_app = NSApplication::sharedApplication(mtm);
            let tile = ns_app.dockTile();
            let ns_label = label.as_deref().map(NSString::from_str);
            tile.setBadgeLabel(ns_label.as_deref());
        })
        .map_err(|err| err.to_string())
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use tauri::AppHandle;

    pub fn set_dock_badge(_app: &AppHandle, _count: u32) -> Result<(), String> {
        Ok(())
    }
}

pub fn set_dock_badge(app: &AppHandle, count: u32) -> Result<(), String> {
    imp::set_dock_badge(app, count)
}

#[cfg(test)]
mod tests {
    use super::format_dock_badge_label;

    #[test]
    fn format_dock_badge_label_handles_zero_bounds_and_overflow() {
        assert_eq!(format_dock_badge_label(0), None);
        assert_eq!(format_dock_badge_label(1), Some("1".to_string()));
        assert_eq!(format_dock_badge_label(42), Some("42".to_string()));
        assert_eq!(format_dock_badge_label(99), Some("99".to_string()));
        assert_eq!(format_dock_badge_label(100), Some("99+".to_string()));
        assert_eq!(format_dock_badge_label(500), Some("99+".to_string()));
    }
}
