// Purpose: Apple-native Core Animation/Metal layer backing, App Nap guard, and opaque theme surface sync for MBot.
// Context: Isolated behind #[cfg(target_os = "macos")] with zero-cost stubs on non-macOS targets.
// Exports: AppNapGuard, theme_surface_rgb, configure_native_window_acceleration, apply_window_theme_surface.
// Prerequisites: tauri 2.11.x and (on macOS) objc2 0.6 + objc2-{app-kit,foundation,web-kit} 0.3.

#[cfg(test)]
pub const LIGHT_SURFACE_HEX: &str = "#FAF9F6";
#[cfg(test)]
pub const DARK_SURFACE_HEX: &str = "#18181B";

/// Maps light/dark UI theme state to normalized sRGB channels for native NSWindow backing.
pub fn theme_surface_rgb(dark: bool) -> (f64, f64, f64) {
    if dark {
        (24.0 / 255.0, 24.0 / 255.0, 27.0 / 255.0)
    } else {
        (250.0 / 255.0, 249.0 / 255.0, 246.0 / 255.0)
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::theme_surface_rgb;
    use objc2::rc::Retained;
    use objc2::runtime::{NSObjectProtocol, ProtocolObject};
    use objc2_app_kit::{NSColor, NSView, NSWindow};
    use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};
    use objc2_web_kit::WKWebView;

    struct SendableActivityToken(Retained<ProtocolObject<dyn NSObjectProtocol>>);

    // SAFETY: Apple documents NSProcessInfo activity tokens as opaque tokens safe to retain
    // across threads and release via endActivity: on process shutdown.
    unsafe impl Send for SendableActivityToken {}
    unsafe impl Sync for SendableActivityToken {}

    impl Drop for SendableActivityToken {
        fn drop(&mut self) {
            let process_info = NSProcessInfo::processInfo();
            unsafe {
                process_info.endActivity(&self.0);
            }
        }
    }

    pub struct AppNapGuard {
        _token: SendableActivityToken,
    }

    impl AppNapGuard {
        pub fn acquire() -> Self {
            let process_info = NSProcessInfo::processInfo();
            let reason = NSString::from_str(
                "MBot desktop workspace rendering and live daemon SSE stream",
            );
            let token = process_info.beginActivityWithOptions_reason(
                NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
                &reason,
            );
            Self {
                _token: SendableActivityToken(token),
            }
        }
    }

    fn build_surface_color(dark: bool) -> Retained<NSColor> {
        let (r, g, b) = theme_surface_rgb(dark);
        NSColor::colorWithSRGBRed_green_blue_alpha(r, g, b, 1.0)
    }

    fn apply_opaque_surface(ns_window_ptr: *mut std::ffi::c_void, dark: bool) {
        if ns_window_ptr.is_null() {
            return;
        }
        let color = build_surface_color(dark);
        // SAFETY: Tauri's with_webview callback executes on the main thread with a valid NSWindow.
        unsafe {
            let ns_window = &*(ns_window_ptr as *const NSWindow);
            ns_window.setOpaque(true);
            ns_window.setBackgroundColor(Some(&color));
        }
    }

    pub fn configure_native_window_acceleration(window: &tauri::WebviewWindow) {
        let _ = window.with_webview(|platform_webview| {
            let wk_ptr = platform_webview.inner();
            let ns_win_ptr = platform_webview.ns_window();
            apply_opaque_surface(ns_win_ptr, false);
            if !ns_win_ptr.is_null() {
                unsafe {
                    let ns_window = &*(ns_win_ptr as *const NSWindow);
                    if let Some(content_view) = ns_window.contentView() {
                        content_view.setWantsLayer(true);
                    }
                }
            }
            if !wk_ptr.is_null() {
                unsafe {
                    let wk_view = &*(wk_ptr as *const NSView);
                    wk_view.setWantsLayer(true);
                    let wk_web_view = &*(wk_ptr as *const WKWebView);
                    wk_web_view.setAllowsBackForwardNavigationGestures(false);
                }
            }
        });
    }

    pub fn apply_window_theme_surface(
        window: &tauri::WebviewWindow,
        dark: bool,
    ) -> Result<(), String> {
        window
            .with_webview(move |platform_webview| {
                apply_opaque_surface(platform_webview.ns_window(), dark);
            })
            .map_err(|err| format!("Failed to update native window theme surface: {err}"))
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    pub struct AppNapGuard;

    impl AppNapGuard {
        pub fn acquire() -> Self {
            Self
        }
    }

    pub fn configure_native_window_acceleration(_window: &tauri::WebviewWindow) {}

    pub fn apply_window_theme_surface(
        _window: &tauri::WebviewWindow,
        _dark: bool,
    ) -> Result<(), String> {
        Ok(())
    }
}

pub use imp::{
    apply_window_theme_surface, configure_native_window_acceleration, AppNapGuard,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theme_surface_rgb_matches_light_and_dark_hex_tokens() {
        let (lr, lg, lb) = theme_surface_rgb(false);
        assert_eq!((lr * 255.0).round() as u8, 0xFA);
        assert_eq!((lg * 255.0).round() as u8, 0xF9);
        assert_eq!((lb * 255.0).round() as u8, 0xF6);

        let (dr, dg, db) = theme_surface_rgb(true);
        assert_eq!(
            format!(
                "#{:02X}{:02X}{:02X}",
                (dr * 255.0).round() as u8,
                (dg * 255.0).round() as u8,
                (db * 255.0).round() as u8
            ),
            DARK_SURFACE_HEX
        );
    }

    #[test]
    fn app_nap_guard_acquires_and_drops_cleanly() {
        let guard = AppNapGuard::acquire();
        drop(guard);
    }

    #[test]
    fn tauri_conf_rebrand_and_surface_metadata_are_valid() {
        let raw = include_str!("../tauri.conf.json");
        let parsed: serde_json::Value =
            serde_json::from_str(raw).expect("valid tauri.conf.json");
        assert_eq!(parsed["productName"].as_str(), Some("MBot"));
        assert_eq!(parsed["identifier"].as_str(), Some("com.xrsec.mbot"));
        let win0 = &parsed["app"]["windows"][0];
        assert_eq!(win0["title"].as_str(), Some("MBot"));
        assert_eq!(win0["backgroundColor"].as_str(), Some(LIGHT_SURFACE_HEX));
    }
}
