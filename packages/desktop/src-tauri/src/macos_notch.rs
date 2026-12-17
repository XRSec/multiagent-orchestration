// Purpose: Always-resident multi-display macOS notch dynamic island NSPanel controller.
// Context: Manages per-screen Idle, Alert, and RecentList panels, display hot-plug sync, and click-to-navigate events.
// Exports: init_notch_island, set_notch_enabled, show_notch_alert, update_recent_conversations, hide_notch_island.
// Prerequisites: macOS AppKit/Foundation/block2 via objc2 0.6, Tauri AppHandle, macos_notch_geometry, macos_notch_views.

use crate::macos_notch_geometry::{sanitize_recent_items, NotchEventTone, NotchPayload, NotchRecentItem};
use std::sync::Mutex;
use tauri::AppHandle;

#[cfg(target_os = "macos")]
pub(crate) use crate::macos_notch_geometry::NotchMode;

static RECENT_CACHE: Mutex<Vec<NotchRecentItem>> = Mutex::new(Vec::new());

#[cfg(target_os = "macos")]
fn cached_recent_items() -> Vec<NotchRecentItem> {
    RECENT_CACHE.lock().map(|g| g.clone()).unwrap_or_default()
}

#[cfg(target_os = "macos")]
mod imp {
    use super::{cached_recent_items, NotchMode};
    use crate::macos_notch_geometry::{
        auto_collapse_duration_ms, compute_expanded_frame, compute_idle_frame,
        compute_notch_metrics, compute_recent_list_frame, hit_test_recent_click,
        is_frame_drifted, next_mode_on_outside_collapse, plan_screen_reconcile,
        should_collapse_on_outside_click, should_install_outside_monitors, NotchPayload,
        NotchRecentItem, NotchRect, RecentClickAction, ScreenNotchMetrics, FRAME_DRIFT_TOLERANCE,
    };
    use crate::macos_notch_monitors::OutsideMonitors;
    use crate::macos_notch_views::{
        apply_alert_views, apply_idle_views, apply_recent_views, build_panel, build_views, cg_rect,
        from_cg_rect, NotchUiViews,
    };
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::ProtocolObject;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{
        NSApplicationDidChangeScreenParametersNotification, NSEvent, NSPanel, NSScreen,
        NSWindowDidMoveNotification,
    };
    use objc2_foundation::{NSNotification, NSNotificationCenter, NSObjectProtocol, NSOperationQueue};
    use std::cell::RefCell;
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::time::Duration;
    use tauri::{AppHandle, Emitter};

    static ENABLED_FLAG: AtomicBool = AtomicBool::new(false);
    static INTERNAL_LAYOUT: AtomicBool = AtomicBool::new(false);
    static ALERT_GEN: AtomicU64 = AtomicU64::new(0);

    thread_local! {
        static MANAGER: RefCell<Option<NotchManager>> = const { RefCell::new(None) };
    }

    struct ScreenNotchInstance {
        panel: Retained<NSPanel>,
        views: NotchUiViews,
        metrics: ScreenNotchMetrics,
        mode: NotchMode,
    }

    struct NotchManager {
        app_handle: AppHandle,
        instances: Vec<ScreenNotchInstance>,
        active_nav: Option<(String, Option<String>)>,
        recent_items: Vec<NotchRecentItem>,
        outside_monitors: OutsideMonitors,
        screen_observer: Option<Retained<ProtocolObject<dyn NSObjectProtocol>>>,
        move_observer: Option<Retained<ProtocolObject<dyn NSObjectProtocol>>>,
    }

    impl Drop for NotchManager {
        fn drop(&mut self) {
            self.outside_monitors.remove_all();
            remove_notification_observer(&mut self.screen_observer);
            remove_notification_observer(&mut self.move_observer);
            for inst in &self.instances { inst.panel.orderOut(None); }
        }
    }

    fn screen_metrics(screen: &NSScreen) -> ScreenNotchMetrics {
        let (f, v, safe, l, r) = (
            screen.frame(), screen.visibleFrame(), screen.safeAreaInsets(),
            screen.auxiliaryTopLeftArea(), screen.auxiliaryTopRightArea(),
        );
        compute_notch_metrics(
            f.origin.x, f.origin.y, f.size.width, f.size.height,
            v.origin.y + v.size.height, safe.top, l.size.width, r.size.width,
        )
    }

    fn all_screen_metrics(mtm: MainThreadMarker) -> Vec<ScreenNotchMetrics> {
        let screens = NSScreen::screens(mtm);
        let list: Vec<ScreenNotchMetrics> = screens.iter().map(|s| screen_metrics(&s)).collect();
        if !list.is_empty() {
            return list;
        }
        NSScreen::mainScreen(mtm).map(|s| vec![screen_metrics(&s)]).unwrap_or_default()
    }

    fn remove_notification_observer(slot: &mut Option<Retained<ProtocolObject<dyn NSObjectProtocol>>>) {
        if let Some(obs) = slot.take() {
            let center = NSNotificationCenter::defaultCenter();
            unsafe { center.removeObserver_name_object(obs.as_ref(), None, None) };
        }
    }

    fn ensure_outside_monitors(mgr: &mut NotchManager) {
        if mgr.outside_monitors.is_active() { return; }
        let (app_m, app_e) = (mgr.app_handle.clone(), mgr.app_handle.clone());
        mgr.outside_monitors.install(
            move || { let a = app_m.clone(); run_on_main(&app_m, move |mtm| collapse_from_outside(mtm, true, &a)); },
            move || { let a = app_e.clone(); run_on_main(&app_e, move |mtm| collapse_from_outside(mtm, false, &a)); },
        );
    }

    fn install_observers(mgr: &mut NotchManager) {
        let center = NSNotificationCenter::defaultCenter();
        let queue = NSOperationQueue::mainQueue();
        if mgr.screen_observer.is_none() {
            let app_c = mgr.app_handle.clone();
            let block = RcBlock::new(move |_notif: NonNull<NSNotification>| {
                if !ENABLED_FLAG.load(Ordering::SeqCst) { return; }
                let app_inner = app_c.clone();
                let _ = app_c.run_on_main_thread(move || {
                    if !ENABLED_FLAG.load(Ordering::SeqCst) { return; }
                    if let Some(mtm) = MainThreadMarker::new() { ensure_idle_visible(mtm, &app_inner); }
                });
            });
            let name = unsafe { NSApplicationDidChangeScreenParametersNotification };
            mgr.screen_observer = Some(unsafe {
                center.addObserverForName_object_queue_usingBlock(Some(name), None, Some(&queue), &block)
            });
        }
        if mgr.move_observer.is_none() {
            let block = RcBlock::new(move |notif: NonNull<NSNotification>| {
                if INTERNAL_LAYOUT.load(Ordering::SeqCst) || !ENABLED_FLAG.load(Ordering::SeqCst) { return; }
                let moved_ptr = unsafe { notif.as_ref().object() }.map(|o| Retained::as_ptr(&o) as usize).unwrap_or(0);
                if moved_ptr != 0 { reanchor_if_moved_panel(moved_ptr); }
            });
            let name = unsafe { NSWindowDidMoveNotification };
            mgr.move_observer = Some(unsafe {
                center.addObserverForName_object_queue_usingBlock(Some(name), None, Some(&queue), &block)
            });
        }
    }

    fn build_instance(mtm: MainThreadMarker, m: ScreenNotchMetrics) -> ScreenNotchInstance {
        let idle = compute_idle_frame(&m);
        let panel = build_panel(mtm, idle);
        let views = build_views(mtm, idle);
        panel.setContentView(Some(&views.root_view));
        let mut inst = ScreenNotchInstance { panel, views, metrics: m, mode: NotchMode::Idle };
        layout_instance_idle(&mut inst, false);
        inst
    }

    fn build_manager(app: AppHandle) -> NotchManager {
        let mut mgr = NotchManager {
            app_handle: app,
            instances: Vec::new(),
            active_nav: None,
            recent_items: cached_recent_items(),
            outside_monitors: OutsideMonitors::new(),
            screen_observer: None,
            move_observer: None,
        };
        install_observers(&mut mgr);
        mgr
    }

    fn sync_screen_instances(mtm: MainThreadMarker, mgr: &mut NotchManager, screens: &[ScreenNotchMetrics]) {
        let plan = plan_screen_reconcile(mgr.instances.len(), screens.len());
        if plan.remove > 0 {
            for inst in mgr.instances.drain(plan.reuse..) {
                inst.panel.orderOut(None);
            }
        }
        for (idx, m) in screens.iter().enumerate().take(plan.reuse) {
            mgr.instances[idx].metrics = *m;
        }
        for m in screens.iter().skip(plan.reuse) {
            mgr.instances.push(build_instance(mtm, *m));
        }
    }

    fn set_panel_frame(panel: &NSPanel, rect: NotchRect, animate: bool) {
        INTERNAL_LAYOUT.store(true, Ordering::SeqCst);
        panel.setFrame_display_animate(cg_rect(rect), true, animate);
        INTERNAL_LAYOUT.store(false, Ordering::SeqCst);
    }

    fn expected_instance_frame(inst: &ScreenNotchInstance, recent_count: usize) -> NotchRect {
        match inst.mode {
            NotchMode::Idle => compute_idle_frame(&inst.metrics),
            NotchMode::Alert => compute_expanded_frame(&inst.metrics),
            NotchMode::RecentList => compute_recent_list_frame(&inst.metrics, recent_count),
        }
    }

    fn reanchor_if_moved_panel(moved_ptr: usize) {
        MANAGER.with(|cell| {
            let Ok(slot) = cell.try_borrow() else { return };
            let Some(mgr) = slot.as_ref() else { return };
            let Some(inst) = mgr.instances.iter().find(|i| {
                Retained::as_ptr(&i.panel) as usize == moved_ptr
            }) else { return };
            let expected = expected_instance_frame(inst, mgr.recent_items.len());
            let actual = from_cg_rect(inst.panel.frame());
            if is_frame_drifted(actual, expected, FRAME_DRIFT_TOLERANCE) {
                set_panel_frame(&inst.panel, expected, false);
            }
        });
    }

    fn layout_instance_idle(inst: &mut ScreenNotchInstance, animate: bool) {
        let idle = compute_idle_frame(&inst.metrics);
        apply_idle_views(&inst.views, &inst.metrics, idle);
        inst.panel.setHasShadow(false);
        set_panel_frame(&inst.panel, idle, animate);
        inst.mode = NotchMode::Idle;
    }

    fn layout_instance_alert(inst: &mut ScreenNotchInstance, payload: &NotchPayload) {
        let exp = compute_expanded_frame(&inst.metrics);
        apply_alert_views(&inst.views, &inst.metrics, exp, payload);
        inst.panel.setHasShadow(true);
        set_panel_frame(&inst.panel, exp, true);
        inst.mode = NotchMode::Alert;
    }

    fn layout_instance_recent(inst: &mut ScreenNotchInstance, items: &[NotchRecentItem], animate: bool) {
        let rect = compute_recent_list_frame(&inst.metrics, items.len());
        apply_recent_views(&inst.views, &inst.metrics, rect, items);
        inst.panel.setHasShadow(true);
        set_panel_frame(&inst.panel, rect, animate);
        inst.mode = NotchMode::RecentList;
    }

    fn collapse_all_to_idle(mgr: &mut NotchManager, animate: bool) {
        mgr.outside_monitors.remove_all();
        mgr.active_nav = None;
        for inst in &mut mgr.instances {
            layout_instance_idle(inst, animate);
        }
    }

    fn collapse_from_outside(mtm: MainThreadMarker, check_pointer: bool, app: &AppHandle) {
        let loc = NSEvent::mouseLocation();
        let screens = all_screen_metrics(mtm);
        let deferred = MANAGER.with(|cell| {
            let Ok(mut slot) = cell.try_borrow_mut() else { return true };
            let Some(mgr) = slot.as_mut() else { return false };
            let modes: Vec<NotchMode> = mgr.instances.iter().map(|i| i.mode).collect();
            let should_collapse = if check_pointer {
                let rects: Vec<NotchRect> = mgr.instances.iter().map(|i| from_cg_rect(i.panel.frame())).collect();
                should_collapse_on_outside_click(loc.x, loc.y, &rects, &modes)
            } else {
                should_install_outside_monitors(&modes)
            };
            if should_collapse {
                sync_screen_instances(mtm, mgr, &screens);
                ALERT_GEN.fetch_add(1, Ordering::SeqCst);
                collapse_all_to_idle(mgr, true);
            } else if !should_install_outside_monitors(&modes) {
                mgr.outside_monitors.remove_all();
            }
            false
        });
        if deferred {
            let app_inner = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(m) = MainThreadMarker::new() { collapse_from_outside(m, check_pointer, &app_inner); }
            });
        }
    }

    fn run_on_main<F: FnOnce(MainThreadMarker) + Send + 'static>(app: &AppHandle, f: F) {
        if let Some(mtm) = MainThreadMarker::new() { f(mtm); return; }
        let _ = app.run_on_main_thread(move || { if let Some(mtm) = MainThreadMarker::new() { f(mtm); } });
    }

    fn ensure_idle_visible(mtm: MainThreadMarker, app: &AppHandle) {
        let screens = all_screen_metrics(mtm);
        if screens.is_empty() { return; }
        MANAGER.with(|cell| {
            let mut slot = cell.borrow_mut();
            let mgr = slot.get_or_insert_with(|| build_manager(app.clone()));
            install_observers(mgr);
            sync_screen_instances(mtm, mgr, &screens);
            collapse_all_to_idle(mgr, false);
            for inst in &mgr.instances {
                inst.panel.orderFrontRegardless();
            }
        });
    }

    fn hide_manager() {
        MANAGER.with(|cell| {
            if let Some(mgr) = cell.borrow_mut().as_mut() {
                mgr.outside_monitors.remove_all();
                mgr.active_nav = None;
                for inst in &mut mgr.instances {
                    inst.mode = next_mode_on_outside_collapse(inst.mode);
                    inst.panel.orderOut(None);
                }
            }
        });
    }

    fn process_instance_click(
        mgr: &mut NotchManager, idx: usize, local_y: f64, panel_height: f64,
    ) -> Option<(AppHandle, Option<(String, Option<String>)>)> {
        let app = mgr.app_handle.clone();
        match mgr.instances[idx].mode {
            NotchMode::Idle => {
                mgr.recent_items = cached_recent_items();
                mgr.active_nav = None;
                for (i, inst) in mgr.instances.iter_mut().enumerate() {
                    if i == idx {
                        layout_instance_recent(inst, &mgr.recent_items, true);
                    } else if inst.mode != NotchMode::Idle {
                        layout_instance_idle(inst, true);
                    }
                }
                ensure_outside_monitors(mgr);
                None
            }
            NotchMode::Alert => {
                let nav = mgr.active_nav.take();
                collapse_all_to_idle(mgr, true);
                Some((app, nav))
            }
            NotchMode::RecentList => {
                let metrics = mgr.instances[idx].metrics;
                let action = hit_test_recent_click(local_y, panel_height, &metrics, mgr.recent_items.len());
                let nav = match action {
                    RecentClickAction::CollapseHeader => {
                        collapse_all_to_idle(mgr, true);
                        return None;
                    }
                    RecentClickAction::OpenMainWindow => None,
                    RecentClickAction::SelectRow(row_idx) => {
                        mgr.recent_items.get(row_idx).map(|i| (i.id.clone(), None))
                    }
                };
                collapse_all_to_idle(mgr, true);
                Some((app, nav))
            }
        }
    }

    pub(crate) fn handle_notch_click(root_ptr: usize, local_y: f64, panel_height: f64) {
        ALERT_GEN.fetch_add(1, Ordering::SeqCst);
        let outcome = MANAGER.with(|cell| {
            let mut slot = cell.borrow_mut();
            let mgr = slot.as_mut()?;
            let idx = mgr.instances.iter().position(|inst| {
                Retained::as_ptr(&inst.views.root_view) as usize == root_ptr
            })?;
            process_instance_click(mgr, idx, local_y, panel_height)
        });
        if let Some((app, nav)) = outcome {
            crate::tray::show_main_window(&app);
            if let Some((cid, tid)) = nav {
                let _ = app.emit("mbot:notch-navigate", serde_json::json!({ "conversationId": cid, "threadId": tid }));
            }
        }
    }

    pub(super) fn refresh_recent_conversations(app: &AppHandle, items: Vec<NotchRecentItem>) {
        run_on_main(app, move |_mtm| {
            MANAGER.with(|cell| {
                if let Some(mgr) = cell.borrow_mut().as_mut() {
                    mgr.recent_items = items;
                    for inst in &mut mgr.instances {
                        if inst.mode == NotchMode::RecentList {
                            layout_instance_recent(inst, &mgr.recent_items, true);
                        }
                    }
                }
            });
        });
    }

    pub fn init_notch_island(app: &AppHandle, enabled: bool) {
        ENABLED_FLAG.store(enabled, Ordering::SeqCst);
        if enabled {
            let app_c = app.clone();
            run_on_main(app, move |mtm| ensure_idle_visible(mtm, &app_c));
        }
    }

    pub fn set_notch_enabled(app: &AppHandle, enabled: bool) {
        ENABLED_FLAG.store(enabled, Ordering::SeqCst);
        ALERT_GEN.fetch_add(1, Ordering::SeqCst);
        let app_c = app.clone();
        run_on_main(app, move |mtm| if enabled { ensure_idle_visible(mtm, &app_c) } else { hide_manager() });
    }

    pub fn show_notch_alert(app: &AppHandle, payload: NotchPayload) -> bool {
        if !ENABLED_FLAG.load(Ordering::SeqCst) { return false; }
        let gen = ALERT_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let delay_ms = auto_collapse_duration_ms(payload.tone);
        let app_show = app.clone();
        run_on_main(app, move |mtm| {
            if !ENABLED_FLAG.load(Ordering::SeqCst) { return; }
            let screens = all_screen_metrics(mtm);
            if screens.is_empty() { return; }
            MANAGER.with(|cell| {
                let mut slot = cell.borrow_mut();
                let mgr = slot.get_or_insert_with(|| build_manager(app_show.clone()));
                install_observers(mgr);
                sync_screen_instances(mtm, mgr, &screens);
                mgr.active_nav = payload.conversation_id.clone().map(|cid| (cid, payload.thread_id.clone()));
                for inst in &mut mgr.instances {
                    layout_instance_alert(inst, &payload);
                    inst.panel.orderFrontRegardless();
                }
                ensure_outside_monitors(mgr);
            });
        });
        let app_timer = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            if ALERT_GEN.load(Ordering::SeqCst) != gen { return; }
            run_on_main(&app_timer, move |mtm| {
                if ALERT_GEN.load(Ordering::SeqCst) != gen || !ENABLED_FLAG.load(Ordering::SeqCst) { return; }
                let screens = all_screen_metrics(mtm);
                MANAGER.with(|cell| {
                    let mut slot = cell.borrow_mut();
                    let Some(mgr) = slot.as_mut() else { return };
                    sync_screen_instances(mtm, mgr, &screens);
                    let any_alert = mgr.instances.iter().any(|i| i.mode == NotchMode::Alert);
                    if any_alert {
                        collapse_all_to_idle(mgr, true);
                    }
                });
            });
        });
        true
    }

    pub fn hide_notch_island(app: &AppHandle) {
        ENABLED_FLAG.store(false, Ordering::SeqCst);
        ALERT_GEN.fetch_add(1, Ordering::SeqCst);
        run_on_main(app, |_| hide_manager());
    }

    pub fn refresh_notch_locale(app: &AppHandle) {
        run_on_main(app, |_| {
            MANAGER.with(|cell| {
                if let Some(mgr) = cell.borrow().as_ref() {
                    for inst in &mgr.instances { crate::macos_notch_views::refresh_static_labels(&inst.views); }
                }
            });
        });
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use crate::macos_notch_geometry::{NotchPayload, NotchRecentItem};
    use tauri::AppHandle;
    pub fn init_notch_island(_app: &AppHandle, _enabled: bool) {}
    pub fn set_notch_enabled(_app: &AppHandle, _enabled: bool) {}
    pub fn show_notch_alert(_app: &AppHandle, _payload: NotchPayload) -> bool { false }
    pub(super) fn refresh_recent_conversations(_app: &AppHandle, _items: Vec<NotchRecentItem>) {}
    pub fn hide_notch_island(_app: &AppHandle) {}
    pub fn refresh_notch_locale(_app: &AppHandle) {}
}

#[cfg(target_os = "macos")]
pub(crate) use imp::handle_notch_click;
pub use imp::{hide_notch_island, init_notch_island, refresh_notch_locale, set_notch_enabled};

pub fn update_recent_conversations(app: &AppHandle, items: Vec<NotchRecentItem>) {
    let sanitized = sanitize_recent_items(items);
    if let Ok(mut guard) = RECENT_CACHE.lock() { *guard = sanitized.clone(); }
    imp::refresh_recent_conversations(app, sanitized);
}

pub fn show_notch_alert(
    app: &AppHandle, kind: &str, title: &str, body: &str,
    conversation_id: Option<String>, thread_id: Option<String>,
) -> bool {
    let payload = NotchPayload {
        tone: NotchEventTone::from_kind(kind),
        title: title.to_string(),
        body: body.to_string(),
        conversation_id,
        thread_id,
    };
    imp::show_notch_alert(app, payload)
}
