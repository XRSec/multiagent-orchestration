// Purpose: Dual Global+Local NSEvent monitor lifecycle for macOS notch outside-click and Escape collapse.
// Context: AppKit global monitors miss clicks inside MBot's own windows; local monitors cover intra-app clicks and Esc without swallowing events.
// Exports: OutsideMonitors.
// Prerequisites: macOS AppKit/block2 via objc2 0.6 + objc2-app-kit 0.3, crate::macos_notch_geometry.

use crate::macos_notch_geometry::is_escape_key_code;
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2_app_kit::{NSEvent, NSEventMask, NSEventType};
use std::ptr::NonNull;

#[derive(Clone, Copy)]
enum MonitorTrigger {
    MouseDown,
    Escape,
}

#[derive(Default)]
pub(crate) struct OutsideMonitors {
    global: Option<Retained<AnyObject>>,
    local: Option<Retained<AnyObject>>,
}

impl Drop for OutsideMonitors {
    fn drop(&mut self) {
        self.remove_all();
    }
}

fn classify_event(event: &NSEvent) -> Option<MonitorTrigger> {
    let ev_type = event.r#type();
    if matches!(
        ev_type,
        NSEventType::LeftMouseDown | NSEventType::RightMouseDown | NSEventType::OtherMouseDown
    ) {
        return Some(MonitorTrigger::MouseDown);
    }
    if ev_type == NSEventType::KeyDown && is_escape_key_code(event.keyCode()) {
        return Some(MonitorTrigger::Escape);
    }
    None
}

fn dispatch_trigger(trigger: Option<MonitorTrigger>, on_mouse_down: &dyn Fn(), on_escape: &dyn Fn()) {
    match trigger {
        Some(MonitorTrigger::MouseDown) => on_mouse_down(),
        Some(MonitorTrigger::Escape) => on_escape(),
        None => {}
    }
}

impl OutsideMonitors {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn is_active(&self) -> bool {
        self.global.is_some() || self.local.is_some()
    }

    pub(crate) fn remove_all(&mut self) {
        if let Some(monitor) = self.global.take() {
            unsafe { NSEvent::removeMonitor(&monitor) };
        }
        if let Some(monitor) = self.local.take() {
            unsafe { NSEvent::removeMonitor(&monitor) };
        }
    }

    pub(crate) fn install<FMouse, FEsc>(&mut self, on_mouse_down: FMouse, on_escape: FEsc)
    where
        FMouse: Fn() + Clone + 'static,
        FEsc: Fn() + Clone + 'static,
    {
        self.remove_all();
        let mask = NSEventMask::LeftMouseDown
            | NSEventMask::RightMouseDown
            | NSEventMask::OtherMouseDown
            | NSEventMask::KeyDown;

        let (mouse_g, esc_g) = (on_mouse_down.clone(), on_escape.clone());
        let global_block = RcBlock::new(move |event: NonNull<NSEvent>| {
            let ev = unsafe { event.as_ref() };
            dispatch_trigger(classify_event(ev), &mouse_g, &esc_g);
        });
        self.global = NSEvent::addGlobalMonitorForEventsMatchingMask_handler(mask, &global_block);

        let local_block = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
            let ev = unsafe { event.as_ref() };
            dispatch_trigger(classify_event(ev), &on_mouse_down, &on_escape);
            event.as_ptr()
        });
        self.local = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &local_block) };
    }
}
