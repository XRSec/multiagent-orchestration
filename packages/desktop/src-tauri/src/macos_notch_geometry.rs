// Purpose: Pure cross-platform geometry, timing, and visual tone calculations for the macOS notch island.
// Context: Isolates screen metrics, recent-list layout, and hit-testing from AppKit so invariants run in `cargo test`.
// Exports: ScreenNotchMetrics, NotchRect, NotchEventTone, NotchPayload, NotchRecentItem, RecentClickAction, layout/tone helpers.
// Prerequisites: Rust std and serde.

pub const MAX_RECENT_ITEMS: usize = 5;
pub const RECENT_PANEL_WIDTH: f64 = 340.0;
pub const RECENT_HEADER_HEIGHT: f64 = 28.0;
pub const RECENT_ROW_HEIGHT: f64 = 38.0;
pub const RECENT_BOTTOM_PADDING: f64 = 12.0;
pub const FRAME_DRIFT_TOLERANCE: f64 = 1.0;
pub const ESCAPE_KEY_CODE: u16 = 53;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotchMode { Idle, Alert, RecentList }

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ScreenNotchMetrics {
    pub frame_x: f64,
    pub frame_y: f64,
    pub frame_width: f64,
    pub frame_height: f64,
    pub has_notch: bool,
    pub notch_width: f64,
    pub top_bar_height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct NotchRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotchEventTone { Done, Confirm, Error }

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotchPayload {
    pub tone: NotchEventTone,
    pub title: String,
    pub body: String,
    pub conversation_id: Option<String>,
    pub thread_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotchRecentItem {
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub running: bool,
    pub active: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecentClickAction { CollapseHeader, OpenMainWindow, SelectRow(usize) }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScreenReconcilePlan {
    pub reuse: usize,
    pub create: usize,
    pub remove: usize,
}

pub fn plan_screen_reconcile(existing: usize, target: usize) -> ScreenReconcilePlan {
    let reuse = existing.min(target);
    ScreenReconcilePlan {
        reuse,
        create: target.saturating_sub(existing),
        remove: existing.saturating_sub(target),
    }
}

impl NotchEventTone {
    pub fn from_kind(kind: &str) -> Self {
        match kind.trim().to_ascii_lowercase().as_str() {
            "turn_error" | "error" => Self::Error,
            "permission_request" | "confirm" => Self::Confirm,
            _ => Self::Done,
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub fn compute_notch_metrics(
    frame_x: f64, frame_y: f64, frame_width: f64, frame_height: f64,
    visible_max_y: f64, safe_top: f64, aux_left_width: f64, aux_right_width: f64,
) -> ScreenNotchMetrics {
    let has_notch = aux_left_width > 0.0 || aux_right_width > 0.0;
    let notch_width = if has_notch { (frame_width - aux_left_width - aux_right_width).max(0.0) } else { 0.0 };
    let top_bar_height = if safe_top > 0.0 { safe_top } else { (frame_y + frame_height - visible_max_y).max(0.0) };
    ScreenNotchMetrics { frame_x, frame_y, frame_width, frame_height, has_notch, notch_width, top_bar_height }
}

pub fn compute_idle_frame(metrics: &ScreenNotchMetrics) -> NotchRect {
    let (width, height) = if metrics.has_notch {
        ((metrics.notch_width + 48.0).clamp(216.0, 320.0), metrics.top_bar_height.clamp(30.0, 44.0))
    } else {
        (132.0, 28.0)
    };
    NotchRect {
        x: metrics.frame_x + (metrics.frame_width - width) / 2.0,
        y: metrics.frame_y + metrics.frame_height - height,
        width,
        height,
    }
}

pub fn compute_expanded_frame(metrics: &ScreenNotchMetrics) -> NotchRect {
    let width = 360.0_f64.min((metrics.frame_width - 32.0).max(240.0));
    let height = if metrics.has_notch { metrics.top_bar_height.clamp(30.0, 44.0) + 56.0 } else { 78.0 };
    NotchRect {
        x: metrics.frame_x + (metrics.frame_width - width) / 2.0,
        y: metrics.frame_y + metrics.frame_height - height,
        width,
        height,
    }
}

pub fn sanitize_recent_items(items: Vec<NotchRecentItem>) -> Vec<NotchRecentItem> {
    items
        .into_iter()
        .filter_map(|item| {
            let id = item.id.trim().to_string();
            if id.is_empty() {
                return None;
            }
            let trimmed_title = item.title.trim();
            let title = if trimmed_title.is_empty() {
                crate::i18n::t("notch.untitledConversation")
            } else {
                trimmed_title.to_string()
            };
            Some(NotchRecentItem {
                id,
                title,
                subtitle: item.subtitle.trim().to_string(),
                running: item.running,
                active: item.active,
            })
        })
        .take(MAX_RECENT_ITEMS)
        .collect()
}

pub fn recent_top_band(metrics: &ScreenNotchMetrics) -> f64 {
    if metrics.has_notch { metrics.top_bar_height.clamp(30.0, 44.0) } else { 10.0 }
}

pub fn compute_recent_list_frame(metrics: &ScreenNotchMetrics, item_count: usize) -> NotchRect {
    let visible_rows = item_count.clamp(1, MAX_RECENT_ITEMS);
    let height = recent_top_band(metrics)
        + RECENT_HEADER_HEIGHT
        + (visible_rows as f64) * RECENT_ROW_HEIGHT
        + RECENT_BOTTOM_PADDING;
    let width = RECENT_PANEL_WIDTH.min((metrics.frame_width - 32.0).max(240.0));
    NotchRect {
        x: metrics.frame_x + (metrics.frame_width - width) / 2.0,
        y: metrics.frame_y + metrics.frame_height - height,
        width,
        height,
    }
}

pub fn compute_recent_row_y(panel_height: f64, metrics: &ScreenNotchMetrics, row_index: usize) -> f64 {
    let header_bottom_y = panel_height - recent_top_band(metrics) - RECENT_HEADER_HEIGHT;
    header_bottom_y - ((row_index + 1) as f64) * RECENT_ROW_HEIGHT
}

pub fn hit_test_recent_click(
    local_y: f64, panel_height: f64, metrics: &ScreenNotchMetrics, item_count: usize,
) -> RecentClickAction {
    let header_bottom_y = panel_height - recent_top_band(metrics) - RECENT_HEADER_HEIGHT;
    if local_y >= header_bottom_y {
        return RecentClickAction::CollapseHeader;
    }
    if item_count == 0 {
        return if local_y >= header_bottom_y - RECENT_ROW_HEIGHT {
            RecentClickAction::OpenMainWindow
        } else {
            RecentClickAction::CollapseHeader
        };
    }
    let idx = ((header_bottom_y - local_y) / RECENT_ROW_HEIGHT).floor() as usize;
    if idx < item_count.min(MAX_RECENT_ITEMS) { RecentClickAction::SelectRow(idx) } else { RecentClickAction::CollapseHeader }
}

pub fn is_frame_drifted(actual: NotchRect, expected: NotchRect, tolerance: f64) -> bool {
    (actual.x - expected.x).abs() > tolerance
        || (actual.y - expected.y).abs() > tolerance
        || (actual.width - expected.width).abs() > tolerance
        || (actual.height - expected.height).abs() > tolerance
}

pub fn is_escape_key_code(key_code: u16) -> bool {
    key_code == ESCAPE_KEY_CODE
}

pub fn is_point_in_rect(x: f64, y: f64, rect: NotchRect) -> bool {
    rect.width > 0.0
        && rect.height > 0.0
        && x >= rect.x
        && x <= rect.x + rect.width
        && y >= rect.y
        && y <= rect.y + rect.height
}

pub fn is_point_in_any_rect(x: f64, y: f64, rects: &[NotchRect]) -> bool {
    rects.iter().any(|rect| is_point_in_rect(x, y, *rect))
}

pub fn is_mode_expanded(mode: NotchMode) -> bool {
    matches!(mode, NotchMode::Alert | NotchMode::RecentList)
}

pub fn should_install_outside_monitors(modes: &[NotchMode]) -> bool {
    modes.iter().copied().any(is_mode_expanded)
}

pub fn should_collapse_on_outside_click(
    x: f64,
    y: f64,
    panel_rects: &[NotchRect],
    modes: &[NotchMode],
) -> bool {
    should_install_outside_monitors(modes) && !is_point_in_any_rect(x, y, panel_rects)
}

pub fn next_mode_on_outside_collapse(mode: NotchMode) -> NotchMode {
    match mode {
        NotchMode::Idle => NotchMode::Idle,
        NotchMode::Alert | NotchMode::RecentList => NotchMode::Idle,
    }
}

pub fn auto_collapse_duration_ms(tone: NotchEventTone) -> u64 {
    match tone {
        NotchEventTone::Done => 4_200,
        NotchEventTone::Confirm | NotchEventTone::Error => 6_000,
    }
}

pub fn tone_accent_rgb(tone: NotchEventTone) -> (f64, f64, f64) {
    match tone {
        NotchEventTone::Done => (52.0 / 255.0, 211.0 / 255.0, 153.0 / 255.0),
        NotchEventTone::Confirm => (251.0 / 255.0, 191.0 / 255.0, 36.0 / 255.0),
        NotchEventTone::Error => (248.0 / 255.0, 113.0 / 255.0, 113.0 / 255.0),
    }
}

pub fn tone_badge_label(tone: NotchEventTone) -> String {
    match tone {
        NotchEventTone::Done => crate::i18n::t("notch.toneDone"),
        NotchEventTone::Confirm => crate::i18n::t("notch.toneConfirm"),
        NotchEventTone::Error => crate::i18n::t("notch.toneError"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn macbook_notch_screen() -> ScreenNotchMetrics {
        compute_notch_metrics(0.0, 0.0, 1512.0, 982.0, 945.0, 37.0, 650.0, 650.0)
    }

    fn external_monitor_screen() -> ScreenNotchMetrics {
        compute_notch_metrics(1512.0, 0.0, 2560.0, 1440.0, 1415.0, 0.0, 0.0, 0.0)
    }

    fn item(id: &str, title: &str, subtitle: &str) -> NotchRecentItem {
        NotchRecentItem { id: id.into(), title: title.into(), subtitle: subtitle.into(), running: false, active: false }
    }

    #[test]
    fn tone_mapping_and_metadata_match_spec() {
        let _guard = crate::i18n::lock_locale_for_test();
        crate::i18n::set_locale_pref("zh-CN");
        assert_eq!(NotchEventTone::from_kind("turn_error"), NotchEventTone::Error);
        assert_eq!(NotchEventTone::from_kind("error"), NotchEventTone::Error);
        assert_eq!(NotchEventTone::from_kind("permission_request"), NotchEventTone::Confirm);
        assert_eq!(NotchEventTone::from_kind("confirm"), NotchEventTone::Confirm);
        assert_eq!(NotchEventTone::from_kind("partner_reply"), NotchEventTone::Done);
        assert_eq!(NotchEventTone::from_kind("done"), NotchEventTone::Done);
        assert_eq!(auto_collapse_duration_ms(NotchEventTone::Done), 4_200);
        assert_eq!(auto_collapse_duration_ms(NotchEventTone::Confirm), 6_000);
        assert_eq!(auto_collapse_duration_ms(NotchEventTone::Error), 6_000);
        assert_eq!(
            tone_badge_label(NotchEventTone::Done),
            crate::i18n::t_for(crate::i18n::DesktopLocale::ZhCn, "notch.toneDone")
        );
        assert_eq!(
            tone_badge_label(NotchEventTone::Confirm),
            crate::i18n::t_for(crate::i18n::DesktopLocale::ZhCn, "notch.toneConfirm")
        );
        assert_eq!(
            tone_badge_label(NotchEventTone::Error),
            crate::i18n::t_for(crate::i18n::DesktopLocale::ZhCn, "notch.toneError")
        );
        crate::i18n::set_locale_pref("en-US");
        assert_eq!(tone_badge_label(NotchEventTone::Done), "Done");
        assert_eq!(tone_badge_label(NotchEventTone::Confirm), "Confirm");
        assert_eq!(tone_badge_label(NotchEventTone::Error), "Error");
        crate::i18n::set_locale_pref("zh-CN");
        assert!(tone_accent_rgb(NotchEventTone::Done).1 > 0.8);
    }

    #[test]
    fn idle_and_expanded_frames_flush_to_top_center() {
        let notch = macbook_notch_screen();
        assert!(notch.has_notch);
        let idle = compute_idle_frame(&notch);
        assert_eq!((idle.width, idle.height, idle.y + idle.height), (260.0, 37.0, 982.0));
        let exp = compute_expanded_frame(&notch);
        assert_eq!((exp.width, exp.height, exp.y + exp.height), (360.0, 93.0, 982.0));
        let ext = external_monitor_screen();
        assert!(!ext.has_notch);
        let idle_ext = compute_idle_frame(&ext);
        assert_eq!((idle_ext.width, idle_ext.height, idle_ext.y + idle_ext.height), (132.0, 28.0, 1440.0));
        let exp_ext = compute_expanded_frame(&ext);
        assert_eq!((exp_ext.width, exp_ext.height, exp_ext.y + exp_ext.height), (360.0, 78.0, 1440.0));
    }

    #[test]
    fn sanitize_recent_items_filters_trims_defaults_and_truncates() {
        let _guard = crate::i18n::lock_locale_for_test();
        crate::i18n::set_locale_pref("zh-CN");
        let raw = vec![
            item("   ", "skip", "1m"),
            item(" c1 ", "  ", " 2m "),
            item("c2", " Alpha ", "running"),
            item("c3", "Beta", ""),
            item("c4", "Gamma", "5m"),
            item("c5", "Delta", "10m"),
            item("c6", "Epsilon", "15m"),
        ];
        let out = sanitize_recent_items(raw);
        let default_zh = crate::i18n::t_for(crate::i18n::DesktopLocale::ZhCn, "notch.untitledConversation");
        assert_eq!(out.len(), MAX_RECENT_ITEMS);
        assert_eq!(out[0], item("c1", &default_zh, "2m"));
        assert_eq!(out[1], item("c2", "Alpha", "running"));
        assert_eq!(out[4].id, "c5");

        crate::i18n::set_locale_pref("en-US");
        let out_en = sanitize_recent_items(vec![item("c1", "  ", "2m")]);
        assert_eq!(out_en[0].title, "Untitled Conversation");
        crate::i18n::set_locale_pref("zh-CN");
    }

    #[test]
    fn recent_list_frame_and_row_y_handle_notch_and_external_displays() {
        let notch = macbook_notch_screen();
        let ext = external_monitor_screen();
        for (count, expected_rows) in [(0, 1.0), (1, 1.0), (5, 5.0), (8, 5.0)] {
            let fn_rect = compute_recent_list_frame(&notch, count);
            assert_eq!(fn_rect.width, 340.0);
            assert_eq!(fn_rect.height, 37.0 + 28.0 + expected_rows * 38.0 + 12.0);
            assert_eq!(fn_rect.y + fn_rect.height, 982.0);
            let fe_rect = compute_recent_list_frame(&ext, count);
            assert_eq!(fe_rect.height, 10.0 + 28.0 + expected_rows * 38.0 + 12.0);
            assert_eq!(fe_rect.y + fe_rect.height, 1440.0);
        }
        let rect3 = compute_recent_list_frame(&notch, 3);
        assert_eq!(compute_recent_row_y(rect3.height, &notch, 0), 88.0);
        assert_eq!(compute_recent_row_y(rect3.height, &notch, 1), 50.0);
        assert_eq!(compute_recent_row_y(rect3.height, &notch, 2), 12.0);
    }

    #[test]
    fn hit_test_recent_click_routes_header_rows_empty_and_bottom() {
        let notch = macbook_notch_screen();
        let r3 = compute_recent_list_frame(&notch, 3);
        assert_eq!(hit_test_recent_click(140.0, r3.height, &notch, 3), RecentClickAction::CollapseHeader);
        assert_eq!(hit_test_recent_click(126.0, r3.height, &notch, 3), RecentClickAction::CollapseHeader);
        assert_eq!(hit_test_recent_click(107.0, r3.height, &notch, 3), RecentClickAction::SelectRow(0));
        assert_eq!(hit_test_recent_click(69.0, r3.height, &notch, 3), RecentClickAction::SelectRow(1));
        assert_eq!(hit_test_recent_click(31.0, r3.height, &notch, 3), RecentClickAction::SelectRow(2));
        assert_eq!(hit_test_recent_click(6.0, r3.height, &notch, 3), RecentClickAction::CollapseHeader);
        let r0 = compute_recent_list_frame(&notch, 0);
        assert_eq!(hit_test_recent_click(60.0, r0.height, &notch, 0), RecentClickAction::CollapseHeader);
        assert_eq!(hit_test_recent_click(30.0, r0.height, &notch, 0), RecentClickAction::OpenMainWindow);
        assert_eq!(hit_test_recent_click(5.0, r0.height, &notch, 0), RecentClickAction::CollapseHeader);
    }

    #[test]
    fn multi_screen_reconcile_and_frames_cover_all_displays() {
        assert_eq!(plan_screen_reconcile(0, 2), ScreenReconcilePlan { reuse: 0, create: 2, remove: 0 });
        assert_eq!(plan_screen_reconcile(2, 3), ScreenReconcilePlan { reuse: 2, create: 1, remove: 0 });
        assert_eq!(plan_screen_reconcile(3, 1), ScreenReconcilePlan { reuse: 1, create: 0, remove: 2 });
        assert_eq!(plan_screen_reconcile(2, 2), ScreenReconcilePlan { reuse: 2, create: 0, remove: 0 });

        let left_ext = compute_notch_metrics(-1920.0, 0.0, 1920.0, 1080.0, 1055.0, 0.0, 0.0, 0.0);
        let screens = vec![macbook_notch_screen(), external_monitor_screen(), left_ext];
        let idles: Vec<NotchRect> = screens.iter().map(compute_idle_frame).collect();
        assert_eq!(idles.len(), 3);
        assert_eq!(idles[0].y + idles[0].height, 982.0);
        assert_eq!(idles[1].x, 1512.0 + (2560.0 - 132.0) / 2.0);
        assert_eq!(idles[2].x, -1920.0 + (1920.0 - 132.0) / 2.0);
        assert_eq!(idles[2].y + idles[2].height, 1080.0);

        let expanded: Vec<NotchRect> = screens.iter().map(compute_expanded_frame).collect();
        assert_eq!(expanded.len(), 3);
        assert_eq!(expanded[2].x, -1920.0 + (1920.0 - 360.0) / 2.0);
        assert_eq!(expanded[2].y + expanded[2].height, 1080.0);
    }

    #[test]
    fn frame_drift_detection_catches_dragged_panels_and_ignores_subpixel_jitter() {
        let expected = compute_idle_frame(&macbook_notch_screen());
        assert!(!is_frame_drifted(expected, expected, FRAME_DRIFT_TOLERANCE));
        let jitter = NotchRect { x: expected.x + 0.5, y: expected.y - 0.5, ..expected };
        assert!(!is_frame_drifted(jitter, expected, FRAME_DRIFT_TOLERANCE));
        let dragged_center = NotchRect { x: 600.0, y: 450.0, ..expected };
        assert!(is_frame_drifted(dragged_center, expected, FRAME_DRIFT_TOLERANCE));
        let resized = NotchRect { width: expected.width + 4.0, ..expected };
        assert!(is_frame_drifted(resized, expected, FRAME_DRIFT_TOLERANCE));
    }

    #[test]
    fn point_in_any_rect_handles_single_multi_boundary_and_empty() {
        let primary = compute_recent_list_frame(&macbook_notch_screen(), 2);
        let secondary = compute_expanded_frame(&external_monitor_screen());
        let panels = [primary, secondary];

        assert!(!is_point_in_any_rect(primary.x + 10.0, primary.y + 10.0, &[]));
        assert!(is_point_in_rect(primary.x, primary.y, primary));
        assert!(is_point_in_rect(primary.x + primary.width, primary.y + primary.height, primary));
        assert!(!is_point_in_rect(primary.x - 0.1, primary.y + 5.0, primary));
        assert!(is_point_in_any_rect(primary.x + 20.0, primary.y + 20.0, &panels));
        assert!(is_point_in_any_rect(secondary.x + 20.0, secondary.y + 20.0, &panels));
        assert!(!is_point_in_any_rect(50.0, 50.0, &panels));
    }

    #[test]
    fn escape_and_outside_collapse_cover_alert_and_recent_list_modes() {
        assert!(is_escape_key_code(ESCAPE_KEY_CODE));
        assert!(!is_escape_key_code(36));

        let primary = compute_recent_list_frame(&macbook_notch_screen(), 2);
        let secondary = compute_idle_frame(&external_monitor_screen());
        let panels = [primary, secondary];

        assert!(!should_install_outside_monitors(&[NotchMode::Idle, NotchMode::Idle]));
        assert!(should_install_outside_monitors(&[NotchMode::Idle, NotchMode::Alert]));
        assert!(should_install_outside_monitors(&[NotchMode::RecentList, NotchMode::Idle]));

        assert!(!should_collapse_on_outside_click(primary.x + 5.0, primary.y + 5.0, &panels, &[NotchMode::RecentList, NotchMode::Idle]));
        assert!(should_collapse_on_outside_click(10.0, 10.0, &panels, &[NotchMode::RecentList, NotchMode::Idle]));
        assert!(should_collapse_on_outside_click(10.0, 10.0, &panels, &[NotchMode::Alert, NotchMode::Alert]));
        assert!(!should_collapse_on_outside_click(10.0, 10.0, &panels, &[NotchMode::Idle, NotchMode::Idle]));

        assert_eq!(next_mode_on_outside_collapse(NotchMode::Idle), NotchMode::Idle);
        assert_eq!(next_mode_on_outside_collapse(NotchMode::Alert), NotchMode::Idle);
        assert_eq!(next_mode_on_outside_collapse(NotchMode::RecentList), NotchMode::Idle);
    }
}
