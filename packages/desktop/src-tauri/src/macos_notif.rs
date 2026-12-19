// Purpose: Native macOS UNUserNotificationCenter delivery with safe unbundled binary detection.
// Context: Sends notifications branded as MBot.app when bundled, attaches bounded click targets, and safely skips UNUserNotificationCenter in `cargo test` / `tauri dev`.
// Exports: has_app_bundle, send_macos_app_notification, send_macos_app_notification_with_target.
// Prerequisites: macOS objc2-foundation (NSBundle, NSDictionary, NSString), objc2-user-notifications 0.3, block2 0.6, crate::macos_notification_activation.

#[cfg(target_os = "macos")]
mod imp {
    use crate::macos_notification_activation::{
        build_user_info_entries, NativeNotificationTarget,
    };
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::Bool;
    use objc2_foundation::{NSBundle, NSDictionary, NSError, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotificationRequest,
        UNNotificationSound, UNUserNotificationCenter,
    };
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::Once;
    use std::time::{SystemTime, UNIX_EPOCH};

    static NOTIF_AUTH_ONCE: Once = Once::new();
    static NOTIF_AUTH_DENIED: AtomicBool = AtomicBool::new(false);
    static NOTIF_SEQ: AtomicU64 = AtomicU64::new(1);

    pub(super) fn next_notification_id() -> String {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = NOTIF_SEQ.fetch_add(1, Ordering::Relaxed);
        format!("mbot-{nanos}-{seq}")
    }

    /// Returns true only when running inside a macOS .app bundle with a valid CFBundleIdentifier.
    pub fn has_app_bundle() -> bool {
        NSBundle::mainBundle().bundleIdentifier().is_some()
    }

    fn ensure_authorization_requested(center: &UNUserNotificationCenter) {
        NOTIF_AUTH_ONCE.call_once(|| {
            let auth_handler = RcBlock::new(|granted: Bool, _err: *mut NSError| {
                if !granted.as_bool() {
                    NOTIF_AUTH_DENIED.store(true, Ordering::Relaxed);
                } else {
                    NOTIF_AUTH_DENIED.store(false, Ordering::Relaxed);
                }
            });
            center.requestAuthorizationWithOptions_completionHandler(
                UNAuthorizationOptions::Alert
                    | UNAuthorizationOptions::Sound
                    | UNAuthorizationOptions::Badge,
                &auth_handler,
            );
        });
    }

    #[cfg(test)]
    pub(super) fn is_auth_denied() -> bool {
        NOTIF_AUTH_DENIED.load(Ordering::Relaxed)
    }

    #[cfg(test)]
    pub(super) fn set_auth_denied_for_test(denied: bool) {
        NOTIF_AUTH_DENIED.store(denied, Ordering::Relaxed);
    }

    fn attach_user_info(
        content: &UNMutableNotificationContent,
        target: Option<NativeNotificationTarget>,
    ) {
        let entries = build_user_info_entries(target);
        if entries.is_empty() {
            return;
        }
        let keys: Vec<Retained<NSString>> = entries.iter().map(|(k, _)| NSString::from_str(k)).collect();
        let vals: Vec<Retained<NSString>> = entries.iter().map(|(_, v)| NSString::from_str(v)).collect();
        let key_refs: Vec<&NSString> = keys.iter().map(|k| &**k).collect();
        let val_refs: Vec<&NSString> = vals.iter().map(|v| &**v).collect();
        let dict = NSDictionary::<NSString, NSString>::from_slices(&key_refs, &val_refs);
        let untyped: Retained<NSDictionary> = unsafe { Retained::cast_unchecked(dict) };
        unsafe { content.setUserInfo(&untyped) };
    }

    /// Delivers a native macOS UserNotification with optional bounded click target when bundled; returns Ok(false) safely when unbundled or denied.
    pub fn send_macos_app_notification_with_target(
        title: &str,
        body: &str,
        target: Option<NativeNotificationTarget>,
    ) -> Result<bool, String> {
        if !has_app_bundle() || NOTIF_AUTH_DENIED.load(Ordering::Relaxed) {
            return Ok(false);
        }
        let center = UNUserNotificationCenter::currentNotificationCenter();
        ensure_authorization_requested(&center);

        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(title));
        content.setBody(&NSString::from_str(body));
        let sound = UNNotificationSound::defaultSound();
        content.setSound(Some(&sound));
        attach_user_info(&content, target);

        let request_id = NSString::from_str(&next_notification_id());
        let request =
            UNNotificationRequest::requestWithIdentifier_content_trigger(&request_id, &content, None);
        center.addNotificationRequest_withCompletionHandler(&request, None);
        Ok(true)
    }

    #[allow(dead_code)]
    pub fn send_macos_app_notification(title: &str, body: &str) -> Result<bool, String> {
        send_macos_app_notification_with_target(title, body, None)
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use crate::macos_notification_activation::NativeNotificationTarget;

    pub fn has_app_bundle() -> bool {
        false
    }

    pub fn send_macos_app_notification(_title: &str, _body: &str) -> Result<bool, String> {
        Ok(false)
    }

    pub fn send_macos_app_notification_with_target(
        _title: &str,
        _body: &str,
        _target: Option<NativeNotificationTarget>,
    ) -> Result<bool, String> {
        Ok(false)
    }
}

#[allow(unused_imports)]
pub use imp::{has_app_bundle, send_macos_app_notification};
pub use imp::send_macos_app_notification_with_target;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::macos_notification_activation::NativeNotificationTarget;

    #[test]
    fn has_app_bundle_returns_false_under_cargo_test() {
        assert!(!has_app_bundle());
    }

    #[test]
    fn send_macos_app_notification_returns_ok_false_safely_when_unbundled() {
        let res = send_macos_app_notification("MBot", "hello");
        assert_eq!(res, Ok(false));
        let targeted = send_macos_app_notification_with_target(
            "MBot",
            "hello",
            Some(NativeNotificationTarget {
                profile_id: "local".to_string(),
                notification_id: "notif_1".to_string(),
                conversation_id: "conv_1".to_string(),
                thread_id: Some("th-1".to_string()),
                message_id: None,
            }),
        );
        assert_eq!(targeted, Ok(false));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn next_notification_id_is_unique_and_prefixed() {
        let a = imp::next_notification_id();
        let b = imp::next_notification_id();
        assert!(a.starts_with("mbot-"));
        assert_ne!(a, b);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn auth_denied_flag_toggles_cleanly_and_blocks_delivery() {
        imp::set_auth_denied_for_test(true);
        assert!(imp::is_auth_denied());
        assert_eq!(send_macos_app_notification("MBot", "denied"), Ok(false));
        imp::set_auth_denied_for_test(false);
        assert!(!imp::is_auth_denied());
    }
}
