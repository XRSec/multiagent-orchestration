// Purpose: AppKit view definitions, subview builders, and layout helpers for the macOS notch island.
// Context: Keeps NSView/NSPanel construction and mode-specific rendering separate from state/event orchestration.
// Exports: NotchRootView, NotchUiViews, RecentRowViews, build_panel, build_views, set_mode_visibility, apply_*_views.
// Prerequisites: macOS AppKit/QuartzCore via objc2 0.6 + objc2-*-0.3, crate::macos_notch, crate::macos_notch_geometry.

use crate::macos_notch::NotchMode;
use crate::macos_notch_geometry::{
    compute_recent_row_y, recent_top_band, tone_accent_rgb, tone_badge_label, NotchEventTone,
    NotchPayload, NotchRecentItem, NotchRect, ScreenNotchMetrics, MAX_RECENT_ITEMS,
    RECENT_HEADER_HEIGHT,
};
use objc2::rc::Retained;
use objc2::{define_class, msg_send, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSBackingStoreType, NSColor, NSEvent, NSFont, NSLineBreakMode, NSPanel, NSTextAlignment,
    NSTextField, NSView, NSWindowCollectionBehavior, NSWindowStyleMask,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_foundation::NSString;
use objc2_quartz_core::CACornerMask;

define_class!(
    #[unsafe(super(NSView, objc2_app_kit::NSResponder, objc2::runtime::NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = ()]
    pub(crate) struct NotchRootView;

    impl NotchRootView {
        #[unsafe(method(acceptsFirstMouse:))]
        fn accepts_first_mouse(&self, _event: Option<&NSEvent>) -> bool { true }

        #[unsafe(method(mouseDownCanMoveWindow))]
        fn mouse_down_can_move_window(&self) -> bool { false }

        #[unsafe(method(mouseDown:))]
        fn mouse_down(&self, event: &NSEvent) {
            let pt = self.convertPoint_fromView(event.locationInWindow(), None);
            let root_ptr = self as *const Self as usize;
            crate::macos_notch::handle_notch_click(root_ptr, pt.y, self.bounds().size.height);
        }
    }
);

impl NotchRootView {
    fn new(mtm: MainThreadMarker, frame: CGRect) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(());
        unsafe { msg_send![super(this), initWithFrame: frame] }
    }
}

pub(crate) struct RecentRowViews {
    pub bg: Retained<NSView>,
    pub dot: Retained<NSView>,
    pub title: Retained<NSTextField>,
    pub subtitle: Retained<NSTextField>,
}

pub(crate) struct NotchUiViews {
    pub root_view: Retained<NotchRootView>,
    pub idle_dot: Retained<NSView>,
    pub idle_label: Retained<NSTextField>,
    pub exp_dot: Retained<NSView>,
    pub exp_badge: Retained<NSTextField>,
    pub exp_title: Retained<NSTextField>,
    pub exp_body: Retained<NSTextField>,
    pub recent_header_title: Retained<NSTextField>,
    pub recent_header_hint: Retained<NSTextField>,
    pub recent_empty_label: Retained<NSTextField>,
    pub recent_rows: Vec<RecentRowViews>,
}

pub(crate) fn cg_rect(r: NotchRect) -> CGRect { CGRect::new(CGPoint::new(r.x, r.y), CGSize::new(r.width, r.height)) }
pub(crate) fn from_cg_rect(r: CGRect) -> NotchRect { NotchRect { x: r.origin.x, y: r.origin.y, width: r.size.width, height: r.size.height } }
pub(crate) fn local_rect(x: f64, y: f64, width: f64, height: f64) -> CGRect { CGRect::new(CGPoint::new(x, y), CGSize::new(width, height)) }
pub(crate) fn rgba(r: f64, g: f64, b: f64, a: f64) -> Retained<NSColor> { NSColor::colorWithSRGBRed_green_blue_alpha(r, g, b, a) }

fn make_circle(mtm: MainThreadMarker, size: f64, rgb: (f64, f64, f64)) -> Retained<NSView> {
    let view = NSView::initWithFrame(NSView::alloc(mtm), local_rect(0.0, 0.0, size, size));
    view.setWantsLayer(true);
    if let Some(layer) = view.layer() {
        layer.setBackgroundColor(Some(&rgba(rgb.0, rgb.1, rgb.2, 1.0).CGColor()));
        layer.setCornerRadius(size / 2.0);
    }
    view
}

fn make_card_bg(mtm: MainThreadMarker) -> Retained<NSView> {
    let view = NSView::initWithFrame(NSView::alloc(mtm), local_rect(0.0, 0.0, 100.0, 32.0));
    view.setWantsLayer(true);
    if let Some(layer) = view.layer() {
        layer.setBackgroundColor(Some(&rgba(1.0, 1.0, 1.0, 0.06).CGColor()));
        layer.setCornerRadius(9.0);
    }
    view
}

fn make_label(mtm: MainThreadMarker, text: &str, font: &NSFont, color: &NSColor, align: NSTextAlignment) -> Retained<NSTextField> {
    let label = NSTextField::labelWithString(&NSString::from_str(text), mtm);
    label.setFont(Some(font));
    label.setTextColor(Some(color));
    label.setAlignment(align);
    label.setLineBreakMode(NSLineBreakMode::ByTruncatingTail);
    label.setMaximumNumberOfLines(1);
    label
}

fn configure_root_layer(root: &NotchRootView, radius: f64) {
    root.setWantsLayer(true);
    if let Some(layer) = root.layer() {
        layer.setBackgroundColor(Some(&NSColor::blackColor().CGColor()));
        layer.setBorderColor(Some(&rgba(1.0, 1.0, 1.0, 0.14).CGColor()));
        layer.setBorderWidth(0.5);
        layer.setMasksToBounds(true);
        layer.setMaskedCorners(CACornerMask::LayerMinXMinYCorner | CACornerMask::LayerMaxXMinYCorner);
        layer.setCornerRadius(radius);
    }
}

pub(crate) fn build_panel(mtm: MainThreadMarker, rect: NotchRect) -> Retained<NSPanel> {
    let style = NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel;
    let panel = NSPanel::initWithContentRect_styleMask_backing_defer(
        NSPanel::alloc(mtm), cg_rect(rect), style, NSBackingStoreType::Buffered, false,
    );
    panel.setFloatingPanel(true);
    panel.setBecomesKeyOnlyIfNeeded(true);
    panel.setMovable(false);
    panel.setMovableByWindowBackground(false);
    panel.setOpaque(false);
    panel.setBackgroundColor(Some(&NSColor::clearColor()));
    panel.setHasShadow(false);
    panel.setLevel(27);
    panel.setCollectionBehavior(
        NSWindowCollectionBehavior::CanJoinAllSpaces
            | NSWindowCollectionBehavior::FullScreenAuxiliary
            | NSWindowCollectionBehavior::Stationary
            | NSWindowCollectionBehavior::IgnoresCycle,
    );
    panel.setHidesOnDeactivate(false);
    unsafe { panel.setReleasedWhenClosed(false) };
    panel
}

fn build_recent_row(mtm: MainThreadMarker, root: &NotchRootView) -> RecentRowViews {
    let bg = make_card_bg(mtm);
    let dot = make_circle(mtm, 6.0, (156.0 / 255.0, 163.0 / 255.0, 175.0 / 255.0));
    let title = make_label(mtm, "", &NSFont::boldSystemFontOfSize(12.5), &rgba(1.0, 1.0, 1.0, 0.94), NSTextAlignment::Left);
    let subtitle = make_label(mtm, "", &NSFont::systemFontOfSize(10.5), &rgba(1.0, 1.0, 1.0, 0.52), NSTextAlignment::Right);
    for v in [&*bg, &*dot, &*title, &*subtitle] {
        root.addSubview(v);
    }
    RecentRowViews { bg, dot, title, subtitle }
}

pub(crate) fn build_views(mtm: MainThreadMarker, idle: NotchRect) -> NotchUiViews {
    let root_view = NotchRootView::new(mtm, local_rect(0.0, 0.0, idle.width, idle.height));
    configure_root_layer(&root_view, 14.0);
    let emerald = tone_accent_rgb(NotchEventTone::Done);
    let white = rgba(1.0, 1.0, 1.0, 0.96);
    let idle_dot = make_circle(mtm, 6.0, emerald);
    let idle_label = make_label(mtm, "M", &NSFont::boldSystemFontOfSize(10.5), &rgba(1.0, 1.0, 1.0, 0.78), NSTextAlignment::Center);
    let exp_dot = make_circle(mtm, 8.0, emerald);
    let exp_badge = make_label(mtm, &tone_badge_label(NotchEventTone::Done), &NSFont::boldSystemFontOfSize(11.0), &white, NSTextAlignment::Left);
    let exp_title = make_label(mtm, "", &NSFont::boldSystemFontOfSize(12.5), &white, NSTextAlignment::Left);
    let exp_body = make_label(mtm, "", &NSFont::systemFontOfSize(11.5), &rgba(1.0, 1.0, 1.0, 0.68), NSTextAlignment::Left);
    let recent_header_title = make_label(mtm, &crate::i18n::t("notch.recentHeaderTitle"), &NSFont::boldSystemFontOfSize(11.5), &rgba(1.0, 1.0, 1.0, 0.76), NSTextAlignment::Left);
    let recent_header_hint = make_label(mtm, &crate::i18n::t("notch.recentHeaderHint"), &NSFont::systemFontOfSize(10.5), &rgba(1.0, 1.0, 1.0, 0.45), NSTextAlignment::Right);
    let recent_empty_label = make_label(mtm, &crate::i18n::t("notch.recentEmptyLabel"), &NSFont::systemFontOfSize(11.5), &rgba(1.0, 1.0, 1.0, 0.58), NSTextAlignment::Center);
    for v in [&*idle_dot, &*idle_label, &*exp_dot, &*exp_badge, &*exp_title, &*exp_body, &*recent_header_title, &*recent_header_hint, &*recent_empty_label] {
        root_view.addSubview(v);
    }
    let recent_rows = (0..MAX_RECENT_ITEMS).map(|_| build_recent_row(mtm, &root_view)).collect();
    NotchUiViews {
        root_view, idle_dot, idle_label, exp_dot, exp_badge, exp_title, exp_body,
        recent_header_title, recent_header_hint, recent_empty_label, recent_rows,
    }
}

pub(crate) fn set_mode_visibility(views: &NotchUiViews, mode: NotchMode) {
    let (idle, alert, recent) = (mode == NotchMode::Idle, mode == NotchMode::Alert, mode == NotchMode::RecentList);
    views.idle_dot.setHidden(!idle);
    views.idle_label.setHidden(!idle);
    for v in [&*views.exp_dot, &*views.exp_badge, &*views.exp_title, &*views.exp_body] {
        v.setHidden(!alert);
    }
    views.recent_header_title.setHidden(!recent);
    views.recent_header_hint.setHidden(!recent);
    if !recent {
        views.recent_empty_label.setHidden(true);
        for row in &views.recent_rows {
            for v in [&*row.bg, &*row.dot, &*row.title, &*row.subtitle] {
                v.setHidden(true);
            }
        }
    }
}

pub(crate) fn apply_idle_views(views: &NotchUiViews, m: &ScreenNotchMetrics, idle: NotchRect) {
    if m.has_notch {
        views.idle_dot.setFrame(local_rect(9.0, (idle.height - 6.0) / 2.0, 6.0, 6.0));
        views.idle_label.setStringValue(&NSString::from_str("M"));
        views.idle_label.setAlignment(NSTextAlignment::Center);
        views.idle_label.setFrame(local_rect(idle.width - 23.0, (idle.height - 14.0) / 2.0, 16.0, 14.0));
    } else {
        views.idle_dot.setFrame(local_rect(38.0, (idle.height - 6.0) / 2.0, 6.0, 6.0));
        views.idle_label.setStringValue(&NSString::from_str("MBot"));
        views.idle_label.setAlignment(NSTextAlignment::Left);
        views.idle_label.setFrame(local_rect(49.0, (idle.height - 15.0) / 2.0, 48.0, 15.0));
    }
    set_mode_visibility(views, NotchMode::Idle);
    if let Some(layer) = views.root_view.layer() { layer.setCornerRadius(14.0); }
}

pub(crate) fn apply_alert_views(views: &NotchUiViews, m: &ScreenNotchMetrics, exp: NotchRect, payload: &NotchPayload) {
    let band_y = if m.has_notch { 0.0 } else { 11.0 };
    let (r, g, b) = tone_accent_rgb(payload.tone);
    let accent = rgba(r, g, b, 1.0);
    if let Some(dot_layer) = views.exp_dot.layer() { dot_layer.setBackgroundColor(Some(&accent.CGColor())); }
    views.exp_badge.setStringValue(&NSString::from_str(&tone_badge_label(payload.tone)));
    views.exp_badge.setTextColor(Some(&accent));
    views.exp_title.setStringValue(&NSString::from_str(&payload.title));
    views.exp_body.setStringValue(&NSString::from_str(&payload.body));
    views.exp_dot.setFrame(local_rect(16.0, band_y + 35.0, 8.0, 8.0));
    views.exp_badge.setFrame(local_rect(30.0, band_y + 30.0, 52.0, 18.0));
    views.exp_title.setFrame(local_rect(84.0, band_y + 30.0, (exp.width - 100.0).max(80.0), 18.0));
    views.exp_body.setFrame(local_rect(16.0, band_y + 10.0, (exp.width - 32.0).max(120.0), 16.0));
    set_mode_visibility(views, NotchMode::Alert);
    if let Some(layer) = views.root_view.layer() { layer.setCornerRadius(20.0); }
}

fn apply_recent_row(row: &RecentRowViews, item: Option<&NotchRecentItem>, idx: usize, rect: NotchRect, m: &ScreenNotchMetrics) {
    let Some(item) = item else {
        for v in [&*row.bg, &*row.dot, &*row.title, &*row.subtitle] { v.setHidden(true); }
        return;
    };
    let card_y = compute_recent_row_y(rect.height, m, idx) + 3.0;
    let card_w = (rect.width - 24.0).max(160.0);
    row.bg.setFrame(local_rect(12.0, card_y, card_w, 32.0));
    if let Some(layer) = row.bg.layer() {
        layer.setBackgroundColor(Some(&rgba(1.0, 1.0, 1.0, if item.active { 0.12 } else { 0.06 }).CGColor()));
    }
    let dot_color = if item.running {
        rgba(52.0 / 255.0, 211.0 / 255.0, 153.0 / 255.0, 1.0)
    } else if item.active {
        rgba(96.0 / 255.0, 165.0 / 255.0, 250.0 / 255.0, 1.0)
    } else {
        rgba(156.0 / 255.0, 163.0 / 255.0, 175.0 / 255.0, 1.0)
    };
    if let Some(dot_layer) = row.dot.layer() { dot_layer.setBackgroundColor(Some(&dot_color.CGColor())); }
    row.dot.setFrame(local_rect(22.0, card_y + 13.0, 6.0, 6.0));
    let sub_color = if item.running { rgba(52.0 / 255.0, 211.0 / 255.0, 153.0 / 255.0, 0.95) } else { rgba(1.0, 1.0, 1.0, 0.52) };
    row.subtitle.setTextColor(Some(&sub_color));
    row.subtitle.setStringValue(&NSString::from_str(&item.subtitle));
    row.subtitle.setFrame(local_rect(12.0 + card_w - 74.0, card_y + 9.0, 64.0, 14.0));
    let title_w = if item.subtitle.is_empty() { card_w - 34.0 } else { card_w - 104.0 };
    row.title.setStringValue(&NSString::from_str(&item.title));
    row.title.setFrame(local_rect(36.0, card_y + 8.0, title_w.max(60.0), 16.0));
    for v in [&*row.bg, &*row.dot, &*row.title, &*row.subtitle] { v.setHidden(false); }
}

pub(crate) fn refresh_static_labels(views: &NotchUiViews) {
    views.recent_header_title.setStringValue(&NSString::from_str(&crate::i18n::t("notch.recentHeaderTitle")));
    views.recent_header_hint.setStringValue(&NSString::from_str(&crate::i18n::t("notch.recentHeaderHint")));
    views.recent_empty_label.setStringValue(&NSString::from_str(&crate::i18n::t("notch.recentEmptyLabel")));
}

pub(crate) fn apply_recent_views(views: &NotchUiViews, m: &ScreenNotchMetrics, rect: NotchRect, items: &[NotchRecentItem]) {
    let header_bottom = rect.height - recent_top_band(m) - RECENT_HEADER_HEIGHT;
    views.recent_header_title.setFrame(local_rect(14.0, header_bottom + 6.0, 120.0, 16.0));
    views.recent_header_hint.setFrame(local_rect((rect.width - 154.0).max(140.0), header_bottom + 7.0, 140.0, 14.0));
    set_mode_visibility(views, NotchMode::RecentList);
    if items.is_empty() {
        let row_y = compute_recent_row_y(rect.height, m, 0);
        views.recent_empty_label.setFrame(local_rect(16.0, row_y + 11.0, (rect.width - 32.0).max(160.0), 16.0));
        views.recent_empty_label.setHidden(false);
        for row in &views.recent_rows { apply_recent_row(row, None, 0, rect, m); }
    } else {
        views.recent_empty_label.setHidden(true);
        for (idx, row) in views.recent_rows.iter().enumerate() { apply_recent_row(row, items.get(idx), idx, rect, m); }
    }
    if let Some(layer) = views.root_view.layer() { layer.setCornerRadius(20.0); }
}
