// Purpose: Unit tests for notification activation validation, userInfo encoding, bounded queue, response decisions, and completion guards.
// Context: Verifies safety invariants (no URLs/secrets, default-action-only, completion-once) for crate::macos_notification_activation.
// Exports/Usage: Executed via `cargo test --manifest-path packages/desktop/src-tauri/Cargo.toml`.
// Prerequisites: crate::macos_notification_activation parent module items.

use super::*;
use std::sync::atomic::AtomicUsize;

fn sample_target() -> NativeNotificationTarget {
    NativeNotificationTarget {
        profile_id: "local".into(), notification_id: "notif_1".into(), conversation_id: "conv_123".into(),
        thread_id: Some("th-2".into()), message_id: Some("msg_9".into()),
    }
}

#[test]
fn validates_bounded_ids_and_rejects_urls_secrets_and_oversized_inputs() {
    let valid = validate_notification_target(sample_target()).expect("valid");
    assert_eq!(valid.profile_id, "local");
    assert_eq!(valid.thread_id.as_deref(), Some("th-2"));
    assert_eq!(valid.message_id.as_deref(), Some("msg_9"));
    let bad_cases = [
        NativeNotificationTarget { profile_id: "https://evil.com".into(), ..sample_target() },
        NativeNotificationTarget { profile_id: "Bearer secret-tok".into(), ..sample_target() },
        NativeNotificationTarget { notification_id: "mbot://chat/c1".into(), ..sample_target() },
        NativeNotificationTarget { conversation_id: "../etc/passwd".into(), ..sample_target() },
        NativeNotificationTarget { conversation_id: "conv-1?token=abc".into(), ..sample_target() },
        NativeNotificationTarget { conversation_id: "".into(), ..sample_target() },
        NativeNotificationTarget { thread_id: Some("javascript:alert(1)".into()), ..sample_target() },
        NativeNotificationTarget { message_id: Some("x".repeat(MAX_ID_LEN + 1)), ..sample_target() },
        NativeNotificationTarget { notification_id: "bad\nid".into(), ..sample_target() },
    ];
    for bad in bad_cases { assert_eq!(validate_notification_target(bad), None); }
}

#[test]
fn user_info_entries_omit_invalid_or_missing_targets_and_exclude_urls_or_secrets() {
    let entries = build_user_info_entries(Some(sample_target()));
    assert_eq!(entries, vec![
        (KEY_PROFILE_ID, "local".into()), (KEY_NOTIFICATION_ID, "notif_1".into()),
        (KEY_CONVERSATION_ID, "conv_123".into()), (KEY_THREAD_ID, "th-2".into()), (KEY_MESSAGE_ID, "msg_9".into()),
    ]);
    assert!(build_user_info_entries(None).is_empty());
    let invalid = NativeNotificationTarget { conversation_id: "https://evil.example/conv".into(), ..sample_target() };
    assert!(build_user_info_entries(Some(invalid)).is_empty());
}

#[test]
fn pending_queue_deduplicates_bounds_and_drains_once() {
    let queue = PendingNotificationActivationQueue::new();
    assert!(queue.enqueue(sample_target()).is_some());
    assert!(queue.enqueue(sample_target()).is_none());
    assert_eq!(queue.len(), 1);
    for i in 2..27 {
        assert!(queue.enqueue(NativeNotificationTarget { notification_id: format!("notif_{i}"), ..sample_target() }).is_some());
    }
    assert_eq!(queue.len(), MAX_PENDING_ACTIVATIONS);
    let drained = queue.drain();
    assert_eq!(drained.len(), MAX_PENDING_ACTIVATIONS);
    assert_eq!(drained[0].notification_id, "notif_11");
    assert_eq!(drained[15].notification_id, "notif_26");
    assert!(queue.drain().is_empty());
}

#[test]
fn response_decision_enforces_default_action_only_dismissal_no_target_invalid_and_prev_delegate() {
    assert_eq!(decide_response_handling(ExtractedResponse { is_mbot_notification: true, action: DelegateActionKind::Dismiss, target: Some(sample_target()) }, true), ResponseHandlingDecision::IgnoreDismissOrNonDefault);
    assert_eq!(decide_response_handling(ExtractedResponse { is_mbot_notification: true, action: DelegateActionKind::OtherAction, target: Some(sample_target()) }, false), ResponseHandlingDecision::IgnoreDismissOrNonDefault);
    assert_eq!(decide_response_handling(ExtractedResponse { is_mbot_notification: true, action: DelegateActionKind::DefaultClick, target: None }, false), ResponseHandlingDecision::FocusOnlyNoActivation);
    assert_eq!(decide_response_handling(ExtractedResponse { is_mbot_notification: true, action: DelegateActionKind::DefaultClick, target: Some(NativeNotificationTarget { conversation_id: "https://bad.example".into(), ..sample_target() }) }, false), ResponseHandlingDecision::FocusOnlyNoActivation);
    assert_eq!(decide_response_handling(ExtractedResponse { is_mbot_notification: true, action: DelegateActionKind::DefaultClick, target: Some(sample_target()) }, true), ResponseHandlingDecision::FocusAndActivate(sample_target()));
    assert_eq!(decide_response_handling(ExtractedResponse { is_mbot_notification: false, action: DelegateActionKind::DefaultClick, target: None }, true), ResponseHandlingDecision::ForwardToPreviousDelegate);
}

#[test]
fn completion_once_executes_exactly_once_on_multiple_calls_or_drop() {
    let count = Arc::new(AtomicUsize::new(0));
    let count_c = Arc::clone(&count);
    let guard = CompletionOnce::new(move || { count_c.fetch_add(1, Ordering::SeqCst); });
    guard.complete();
    guard.complete();
    drop(guard);
    assert_eq!(count.load(Ordering::SeqCst), 1);
    let drop_count = Arc::new(AtomicUsize::new(0));
    let drop_c = Arc::clone(&drop_count);
    { let _unused = CompletionOnce::new(move || { drop_c.fetch_add(1, Ordering::SeqCst); }); }
    assert_eq!(drop_count.load(Ordering::SeqCst), 1);
}

#[test]
fn delegate_ownership_is_false_under_unbundled_cargo_test() {
    assert!(!has_delegate_ownership());
}
