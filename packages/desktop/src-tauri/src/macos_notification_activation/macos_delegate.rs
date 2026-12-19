// Purpose: Objective-C UNUserNotificationCenterDelegate implementation and main-thread window activation for macOS.
// Context: Preserves any pre-existing notification delegate, forwards non-MBot notifications, and routes MBot clicks to Tauri.
// Exports/Usage: Exports `has_delegate_ownership` and `install_notification_delegate` for crate::macos_notification_activation.
// Prerequisites: macOS target (`cfg(target_os = "macos")`), block2, objc2, objc2-app-kit, objc2-foundation, objc2-user-notifications, and crate::tray.

use super::*;
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{define_class, msg_send, sel, AnyThread, MainThreadMarker, Message};
use objc2_app_kit::NSApplication;
use objc2_foundation::{NSDictionary, NSProcessInfo, NSString};
use objc2_user_notifications::{
    UNNotification, UNNotificationDefaultActionIdentifier, UNNotificationDismissActionIdentifier,
    UNNotificationPresentationOptions, UNNotificationResponse, UNUserNotificationCenter,
    UNUserNotificationCenterDelegate,
};

struct SendPrevDelegate(Retained<ProtocolObject<dyn UNUserNotificationCenterDelegate>>);
unsafe impl Send for SendPrevDelegate {}
unsafe impl Sync for SendPrevDelegate {}

struct SendOurDelegate(Retained<MBotNotificationCenterDelegate>);
unsafe impl Send for SendOurDelegate {}
unsafe impl Sync for SendOurDelegate {}

struct SendRetainedResponse(Retained<UNNotificationResponse>);
unsafe impl Send for SendRetainedResponse {}

struct SendCompletionBlock(RcBlock<dyn Fn()>);
unsafe impl Send for SendCompletionBlock {}

struct DelegateRuntime {
    app_handle: AppHandle,
    our_delegate: SendOurDelegate,
    prev_delegate: Option<SendPrevDelegate>,
}

static DELEGATE_RUNTIME: Mutex<Option<DelegateRuntime>> = Mutex::new(None);

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = AnyThread]
    #[name = "MBotNotificationCenterDelegate"]
    #[ivars = ()]
    struct MBotNotificationCenterDelegate;

    unsafe impl NSObjectProtocol for MBotNotificationCenterDelegate {}

    unsafe impl UNUserNotificationCenterDelegate for MBotNotificationCenterDelegate {
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present(&self, center: &UNUserNotificationCenter, notif: &UNNotification, handler: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>) {
            handle_will_present(center, notif, handler);
        }

        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn did_receive(&self, center: &UNUserNotificationCenter, response: &UNNotificationResponse, handler: &block2::DynBlock<dyn Fn()>) {
            handle_did_receive_response(center, response, handler);
        }

        #[unsafe(method(userNotificationCenter:openSettingsForNotification:))]
        fn open_settings(&self, center: &UNUserNotificationCenter, notif: Option<&UNNotification>) {
            if let Some(prev) = clone_prev_delegate() {
                if prev.respondsToSelector(sel!(userNotificationCenter:openSettingsForNotification:)) {
                    prev.userNotificationCenter_openSettingsForNotification(center, notif);
                }
            }
        }
    }
);

impl MBotNotificationCenterDelegate {
    fn new() -> Retained<Self> {
        let this = Self::alloc().set_ivars(());
        unsafe { msg_send![super(this), init] }
    }
}

fn clone_app_handle() -> Option<AppHandle> {
    DELEGATE_RUNTIME.lock().ok().and_then(|g| g.as_ref().map(|rt| rt.app_handle.clone()))
}

fn clone_prev_delegate() -> Option<Retained<ProtocolObject<dyn UNUserNotificationCenterDelegate>>> {
    DELEGATE_RUNTIME.lock().ok().and_then(|g| g.as_ref().and_then(|rt| rt.prev_delegate.as_ref().map(|d| d.0.clone())))
}

fn handle_will_present(
    center: &UNUserNotificationCenter, notification: &UNNotification,
    completion_handler: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
) {
    let copied = completion_handler.copy();
    let called = Arc::new(AtomicBool::new(false));
    let called_inner = Arc::clone(&called);
    let once_block = RcBlock::new(move |opts: UNNotificationPresentationOptions| {
        if !called_inner.swap(true, Ordering::SeqCst) { copied.call((opts,)); }
    });
    if let Some(prev) = clone_prev_delegate() {
        if prev.respondsToSelector(sel!(userNotificationCenter:willPresentNotification:withCompletionHandler:)) {
            prev.userNotificationCenter_willPresentNotification_withCompletionHandler(center, notification, &once_block);
            return;
        }
    }
    let default_opts = UNNotificationPresentationOptions::Banner
        | UNNotificationPresentationOptions::List
        | UNNotificationPresentationOptions::Sound;
    once_block.call((default_opts,));
}

fn read_user_info_str(dict: &NSDictionary, key: &str) -> Option<String> {
    let ns_key = NSString::from_str(key);
    let obj = dict.objectForKey(ns_key.as_ref())?;
    obj.downcast::<NSString>().ok().map(|s| s.to_string())
}

fn extract_response(response: &UNNotificationResponse) -> ExtractedResponse {
    let action_id = response.actionIdentifier();
    let action = unsafe {
        if &*action_id == UNNotificationDefaultActionIdentifier { DelegateActionKind::DefaultClick }
        else if &*action_id == UNNotificationDismissActionIdentifier { DelegateActionKind::Dismiss }
        else { DelegateActionKind::OtherAction }
    };
    let req = response.notification().request();
    let req_id = req.identifier().to_string();
    let user_info = req.content().userInfo();
    let (p, n, c, t, m) = (
        read_user_info_str(&user_info, KEY_PROFILE_ID),
        read_user_info_str(&user_info, KEY_NOTIFICATION_ID),
        read_user_info_str(&user_info, KEY_CONVERSATION_ID),
        read_user_info_str(&user_info, KEY_THREAD_ID),
        read_user_info_str(&user_info, KEY_MESSAGE_ID),
    );
    let is_mbot = req_id.starts_with(MBOT_REQUEST_PREFIX) || p.is_some() || n.is_some() || c.is_some();
    let target = parse_target_from_fields(p.as_deref(), n.as_deref(), c.as_deref(), t.as_deref(), m.as_deref());
    ExtractedResponse { is_mbot_notification: is_mbot, action, target }
}

fn focus_main_window_on_main_thread(app: &AppHandle, mtm: MainThreadMarker) {
    let ns_app = NSApplication::sharedApplication(mtm);
    if NSProcessInfo::processInfo().operatingSystemVersion().majorVersion >= 14 {
        ns_app.activate();
    } else {
        #[allow(deprecated)]
        ns_app.activateIgnoringOtherApps(true);
    }
    crate::tray::show_main_window(app);
}

fn execute_activation_on_main(
    app: &AppHandle, mtm: MainThreadMarker, retained_response: SendRetainedResponse,
    target: Option<NativeNotificationTarget>, completion: Arc<CompletionOnce>,
) {
    let _keep_response_alive = retained_response;
    focus_main_window_on_main_thread(app, mtm);
    if let Some(valid) = target { record_and_emit_activation(app, valid); }
    completion.complete();
}

fn dispatch_focus_and_activate(
    app: AppHandle, retained_response: SendRetainedResponse,
    target: Option<NativeNotificationTarget>, completion: Arc<CompletionOnce>,
) {
    if let Some(mtm) = MainThreadMarker::new() {
        execute_activation_on_main(&app, mtm, retained_response, target, completion);
        return;
    }
    let app_for_main = app.clone();
    let completion_fallback = Arc::clone(&completion);
    let res = app.run_on_main_thread(move || {
        if let Some(mtm) = MainThreadMarker::new() {
            execute_activation_on_main(&app_for_main, mtm, retained_response, target, completion);
        } else {
            completion.complete();
        }
    });
    if res.is_err() { completion_fallback.complete(); }
}

fn forward_response_to_prev(
    prev: &ProtocolObject<dyn UNUserNotificationCenterDelegate>, center: &UNUserNotificationCenter,
    response: &UNNotificationResponse, completion: Arc<CompletionOnce>,
) -> bool {
    if !prev.respondsToSelector(sel!(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:)) {
        return false;
    }
    let once_block = RcBlock::new(move || { completion.complete(); });
    prev.userNotificationCenter_didReceiveNotificationResponse_withCompletionHandler(center, response, &once_block);
    true
}

fn handle_did_receive_response(
    center: &UNUserNotificationCenter, response: &UNNotificationResponse,
    completion_handler: &block2::DynBlock<dyn Fn()>,
) {
    let retained = SendRetainedResponse(response.retain());
    let copied_block = SendCompletionBlock(completion_handler.copy());
    let completion = Arc::new(CompletionOnce::new(move || {
        let block = copied_block;
        block.0.call(());
    }));
    let extracted = extract_response(&retained.0);
    let prev = clone_prev_delegate();
    match decide_response_handling(extracted, prev.is_some()) {
        ResponseHandlingDecision::ForwardToPreviousDelegate => {
            if !prev.is_some_and(|p| forward_response_to_prev(&p, center, &retained.0, Arc::clone(&completion))) {
                completion.complete();
            }
        }
        ResponseHandlingDecision::IgnoreDismissOrNonDefault => {
            drop(retained);
            completion.complete();
        }
        ResponseHandlingDecision::FocusOnlyNoActivation => match clone_app_handle() {
            Some(app) => dispatch_focus_and_activate(app, retained, None, completion),
            None => completion.complete(),
        },
        ResponseHandlingDecision::FocusAndActivate(target) => match clone_app_handle() {
            Some(app) => dispatch_focus_and_activate(app, retained, Some(target), completion),
            None => completion.complete(),
        },
    }
}

fn delegate_ptr(delegate: &ProtocolObject<dyn UNUserNotificationCenterDelegate>) -> usize {
    delegate as *const ProtocolObject<dyn UNUserNotificationCenterDelegate> as usize
}

#[allow(dead_code)]
pub fn has_delegate_ownership() -> bool {
    if !crate::macos_notif::has_app_bundle() { return false; }
    let Ok(guard) = DELEGATE_RUNTIME.lock() else { return false; };
    let Some(rt) = guard.as_ref() else { return false; };
    let Some(current) = UNUserNotificationCenter::currentNotificationCenter().delegate() else { return false; };
    let ours: &ProtocolObject<dyn UNUserNotificationCenterDelegate> = ProtocolObject::from_ref(&*rt.our_delegate.0);
    delegate_ptr(&current) == delegate_ptr(ours)
}

pub fn install_notification_delegate(app: &AppHandle) -> bool {
    if !crate::macos_notif::has_app_bundle() { return false; }
    let Ok(mut guard) = DELEGATE_RUNTIME.lock() else { return false; };
    let center = UNUserNotificationCenter::currentNotificationCenter();
    if let Some(rt) = guard.as_mut() {
        rt.app_handle = app.clone();
        let ours: &ProtocolObject<dyn UNUserNotificationCenterDelegate> = ProtocolObject::from_ref(&*rt.our_delegate.0);
        if let Some(current) = center.delegate() {
            if delegate_ptr(&current) == delegate_ptr(ours) { return true; }
            rt.prev_delegate = Some(SendPrevDelegate(current));
        }
        center.setDelegate(Some(ours));
        return center.delegate().is_some_and(|cur| delegate_ptr(&cur) == delegate_ptr(ours));
    }
    let our_delegate = MBotNotificationCenterDelegate::new();
    let ours: &ProtocolObject<dyn UNUserNotificationCenterDelegate> = ProtocolObject::from_ref(&*our_delegate);
    let prev_delegate = center.delegate().filter(|c| delegate_ptr(c) != delegate_ptr(ours)).map(SendPrevDelegate);
    center.setDelegate(Some(ours));
    let verified = center.delegate().is_some_and(|cur| delegate_ptr(&cur) == delegate_ptr(ours));
    *guard = Some(DelegateRuntime { app_handle: app.clone(), our_delegate: SendOurDelegate(our_delegate), prev_delegate });
    verified
}
