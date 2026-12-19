// Purpose: Native macOS system notification click delegation, bounded activation queue, and main-thread window focus.
// Context: Verifies UNUserNotificationCenter delegate ownership, preserves existing delegates, enforces default-action-only & completion-once, and prevents secrets/URLs in payloads.
// Exports: NOTIFICATION_ACTIVATION_EVENT, NativeNotificationTarget, PendingNotificationActivationQueue, validate_notification_target, install_notification_delegate, has_delegate_ownership.
// Prerequisites: tauri 2.11, serde, crate::commands::AppState, crate::tray, and macOS objc2-user-notifications/app-kit/foundation/block2.

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};

pub const NOTIFICATION_ACTIVATION_EVENT: &str = "mbot:notification-activation";
pub const MAX_PENDING_ACTIVATIONS: usize = 16;
pub const MAX_ID_LEN: usize = 128;

pub const KEY_PROFILE_ID: &str = "mbotProfileId";
pub const KEY_NOTIFICATION_ID: &str = "mbotNotificationId";
pub const KEY_CONVERSATION_ID: &str = "mbotConversationId";
pub const KEY_THREAD_ID: &str = "mbotThreadId";
pub const KEY_MESSAGE_ID: &str = "mbotMessageId";
const MBOT_REQUEST_PREFIX: &str = "mbot-";

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeNotificationTarget {
    pub profile_id: String,
    pub notification_id: String,
    pub conversation_id: String,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub message_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelegateActionKind { DefaultClick, Dismiss, OtherAction }

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedResponse {
    pub is_mbot_notification: bool,
    pub action: DelegateActionKind,
    pub target: Option<NativeNotificationTarget>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResponseHandlingDecision {
    ForwardToPreviousDelegate,
    IgnoreDismissOrNonDefault,
    FocusOnlyNoActivation,
    FocusAndActivate(NativeNotificationTarget),
}

fn is_safe_id_byte(b: u8) -> bool {
    matches!(b, b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-' | b'.')
}

pub fn normalize_bounded_id(raw: &str) -> Option<String> {
    if raw.chars().any(char::is_control) { return None; }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_ID_LEN || trimmed.starts_with('.') || trimmed.contains("..") {
        return None;
    }
    trimmed.bytes().all(is_safe_id_byte).then(|| trimmed.to_string())
}

fn normalize_optional_bounded_id(raw: Option<&str>) -> Result<Option<String>, ()> {
    let Some(value) = raw else { return Ok(None); };
    if value.chars().any(char::is_control) { return Err(()); }
    let trimmed = value.trim();
    if trimmed.is_empty() { return Ok(None); }
    normalize_bounded_id(trimmed).map(Some).ok_or(())
}

pub fn validate_notification_target(input: NativeNotificationTarget) -> Option<NativeNotificationTarget> {
    let profile_id = normalize_bounded_id(&input.profile_id)?;
    let notification_id = normalize_bounded_id(&input.notification_id)?;
    let conversation_id = normalize_bounded_id(&input.conversation_id)?;
    let thread_id = normalize_optional_bounded_id(input.thread_id.as_deref()).ok()?;
    let message_id = normalize_optional_bounded_id(input.message_id.as_deref()).ok()?;
    Some(NativeNotificationTarget { profile_id, notification_id, conversation_id, thread_id, message_id })
}

pub fn build_user_info_entries(target: Option<NativeNotificationTarget>) -> Vec<(&'static str, String)> {
    let Some(valid) = target.and_then(validate_notification_target) else { return Vec::new(); };
    let mut entries = vec![
        (KEY_PROFILE_ID, valid.profile_id),
        (KEY_NOTIFICATION_ID, valid.notification_id),
        (KEY_CONVERSATION_ID, valid.conversation_id),
    ];
    if let Some(tid) = valid.thread_id { entries.push((KEY_THREAD_ID, tid)); }
    if let Some(mid) = valid.message_id { entries.push((KEY_MESSAGE_ID, mid)); }
    entries
}

pub fn parse_target_from_fields(
    profile_id: Option<&str>, notification_id: Option<&str>, conversation_id: Option<&str>,
    thread_id: Option<&str>, message_id: Option<&str>,
) -> Option<NativeNotificationTarget> {
    validate_notification_target(NativeNotificationTarget {
        profile_id: profile_id?.to_string(),
        notification_id: notification_id?.to_string(),
        conversation_id: conversation_id?.to_string(),
        thread_id: thread_id.map(str::to_string),
        message_id: message_id.map(str::to_string),
    })
}

pub fn decide_response_handling(extracted: ExtractedResponse, has_prev_delegate: bool) -> ResponseHandlingDecision {
    if !extracted.is_mbot_notification && has_prev_delegate {
        return ResponseHandlingDecision::ForwardToPreviousDelegate;
    }
    if extracted.action != DelegateActionKind::DefaultClick {
        return ResponseHandlingDecision::IgnoreDismissOrNonDefault;
    }
    match extracted.target.and_then(validate_notification_target) {
        Some(valid) => ResponseHandlingDecision::FocusAndActivate(valid),
        None => ResponseHandlingDecision::FocusOnlyNoActivation,
    }
}

#[derive(Default)]
pub struct PendingNotificationActivationQueue {
    inner: Mutex<VecDeque<NativeNotificationTarget>>,
}

impl PendingNotificationActivationQueue {
    pub fn new() -> Self { Self { inner: Mutex::new(VecDeque::new()) } }

    pub fn enqueue(&self, input: NativeNotificationTarget) -> Option<NativeNotificationTarget> {
        let valid = validate_notification_target(input)?;
        let Ok(mut guard) = self.inner.lock() else { return None; };
        let dup = guard.iter().any(|i| i.profile_id == valid.profile_id && i.notification_id == valid.notification_id);
        if dup { return None; }
        if guard.len() >= MAX_PENDING_ACTIVATIONS { guard.pop_front(); }
        guard.push_back(valid.clone());
        Some(valid)
    }

    pub fn drain(&self) -> Vec<NativeNotificationTarget> {
        self.inner.lock().map(|mut g| g.drain(..).collect()).unwrap_or_default()
    }

    #[cfg(test)]
    pub fn len(&self) -> usize { self.inner.lock().map(|g| g.len()).unwrap_or(0) }
}

pub struct CompletionOnce {
    done: Arc<AtomicBool>,
    callback: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl CompletionOnce {
    pub fn new<F: FnOnce() + Send + 'static>(f: F) -> Self {
        Self { done: Arc::new(AtomicBool::new(false)), callback: Mutex::new(Some(Box::new(f))) }
    }

    pub fn complete(&self) {
        if self.done.swap(true, Ordering::SeqCst) { return; }
        if let Ok(mut guard) = self.callback.lock() {
            if let Some(cb) = guard.take() { cb(); }
        }
    }
}

impl Drop for CompletionOnce {
    fn drop(&mut self) { self.complete(); }
}

pub fn record_and_emit_activation(app: &AppHandle, target: NativeNotificationTarget) {
    let Some(valid) = validate_notification_target(target) else { return; };
    let should_emit = app
        .try_state::<crate::commands::AppState>()
        .map(|s| s.pending_notification_activations.enqueue(valid.clone()).is_some())
        .unwrap_or(true);
    if should_emit { let _ = app.emit(NOTIFICATION_ACTIVATION_EVENT, valid); }
}

#[cfg(target_os = "macos")]
mod macos_delegate;

#[cfg(not(target_os = "macos"))]
mod macos_delegate {
    use tauri::AppHandle;
    #[allow(dead_code)]
    pub fn has_delegate_ownership() -> bool { false }
    pub fn install_notification_delegate(_app: &AppHandle) -> bool { false }
}

#[allow(unused_imports)]
pub use macos_delegate::{has_delegate_ownership, install_notification_delegate};

#[cfg(test)]
mod tests;
