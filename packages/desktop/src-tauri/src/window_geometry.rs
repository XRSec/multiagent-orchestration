// Purpose: Multi-monitor safe window geometry persistence and bounds clamping on startup/restore.
// Context: Prevents main window from spawning offscreen when external macOS displays are disconnected.
// Exports: MonitorRect, WindowBounds, clamp_window_bounds_to_monitors, restore_and_clamp_main_window, persist_main_window_bounds.
// Prerequisites: serde, serde_json, tauri 2.11.x, crate::config.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{PhysicalPosition, PhysicalSize, Position, Size, WebviewWindow};

const BOUNDS_FILE_NAME: &str = "window-bounds.json";
pub const MIN_WINDOW_WIDTH: u32 = 960;
pub const MIN_WINDOW_HEIGHT: u32 = 640;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

fn intersection_area(a: WindowBounds, m: MonitorRect) -> u64 {
    let ax1 = i64::from(a.x);
    let ay1 = i64::from(a.y);
    let ax2 = ax1 + i64::from(a.width);
    let ay2 = ay1 + i64::from(a.height);

    let mx1 = i64::from(m.x);
    let my1 = i64::from(m.y);
    let mx2 = mx1 + i64::from(m.width);
    let my2 = my1 + i64::from(m.height);

    let ix = (ax2.min(mx2) - ax1.max(mx1)).max(0);
    let iy = (ay2.min(my2) - ay1.max(my1)).max(0);
    (ix * iy) as u64
}

fn pick_target_monitor(saved: WindowBounds, monitors: &[MonitorRect]) -> Option<MonitorRect> {
    if monitors.is_empty() {
        return None;
    }
    monitors
        .iter()
        .copied()
        .max_by_key(|m| intersection_area(saved, *m))
        .filter(|m| intersection_area(saved, *m) > 0)
        .or_else(|| Some(monitors[0]))
}

pub fn clamp_window_bounds_to_monitors(
    saved: WindowBounds,
    monitors: &[MonitorRect],
    min_width: u32,
    min_height: u32,
) -> WindowBounds {
    let mut width = saved.width.max(min_width);
    let mut height = saved.height.max(min_height);
    let Some(mon) = pick_target_monitor(saved, monitors) else {
        return WindowBounds { x: saved.x, y: saved.y, width, height };
    };

    if mon.width > 0 {
        width = width.min(mon.width);
    }
    if mon.height > 0 {
        height = height.min(mon.height);
    }

    let max_x = mon.x.saturating_add((mon.width.saturating_sub(width)) as i32);
    let max_y = mon.y.saturating_add((mon.height.saturating_sub(height)) as i32);
    let x = saved.x.clamp(mon.x, max_x.max(mon.x));
    let y = saved.y.clamp(mon.y, max_y.max(mon.y));

    WindowBounds { x, y, width, height }
}

pub fn window_bounds_path() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("MBot")
        .join(BOUNDS_FILE_NAME)
}

pub fn load_window_bounds_from(path: &Path) -> Option<WindowBounds> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn save_window_bounds_to(path: &Path, bounds: &WindowBounds) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create window bounds dir: {e}"))?;
    }
    let json = serde_json::to_string_pretty(bounds)
        .map_err(|e| format!("Failed to serialize window bounds: {e}"))?;
    std::fs::write(path, json).map_err(|e| format!("Failed to write window bounds: {e}"))
}

pub fn restore_and_clamp_main_window(window: &WebviewWindow) {
    let Some(saved) = load_window_bounds_from(&window_bounds_path()) else {
        return;
    };
    let monitors: Vec<MonitorRect> = window
        .available_monitors()
        .unwrap_or_default()
        .into_iter()
        .map(|m| MonitorRect {
            x: m.position().x,
            y: m.position().y,
            width: m.size().width,
            height: m.size().height,
        })
        .collect();
    if monitors.is_empty() {
        return;
    }
    let clamped = clamp_window_bounds_to_monitors(saved, &monitors, MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT);
    let _ = window.set_size(Size::Physical(PhysicalSize::new(clamped.width, clamped.height)));
    let _ = window.set_position(Position::Physical(PhysicalPosition::new(clamped.x, clamped.y)));
}

pub fn persist_main_window_bounds(window: &WebviewWindow) {
    if window.is_minimized().unwrap_or(false) {
        return;
    }
    let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) else {
        return;
    };
    if size.width < MIN_WINDOW_WIDTH / 2 || size.height < MIN_WINDOW_HEIGHT / 2 {
        return;
    }
    let bounds = WindowBounds {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
    };
    let _ = save_window_bounds_to(&window_bounds_path(), &bounds);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamp_moves_disconnected_offscreen_window_onto_primary_monitor() {
        let primary = MonitorRect { x: 0, y: 0, width: 1920, height: 1080 };
        let saved = WindowBounds { x: 2400, y: 120, width: 1280, height: 800 };
        let clamped = clamp_window_bounds_to_monitors(saved, &[primary], MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT);
        assert_eq!(clamped, WindowBounds { x: 640, y: 120, width: 1280, height: 800 });
    }

    #[test]
    fn clamp_keeps_valid_secondary_monitor_position_and_enforces_min_size() {
        let primary = MonitorRect { x: 0, y: 0, width: 1920, height: 1080 };
        let secondary = MonitorRect { x: 1920, y: 0, width: 2560, height: 1440 };
        let saved = WindowBounds { x: 2100, y: 100, width: 500, height: 400 };
        let clamped = clamp_window_bounds_to_monitors(saved, &[primary, secondary], MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT);
        assert_eq!(clamped, WindowBounds { x: 2100, y: 100, width: 960, height: 640 });
    }

    #[test]
    fn bounds_roundtrip_persists_to_disk() {
        let dir = std::env::temp_dir().join(format!("mbot-bounds-test-{}", std::process::id()));
        let file = dir.join("window-bounds.json");
        let input = WindowBounds { x: 120, y: 80, width: 1360, height: 860 };
        save_window_bounds_to(&file, &input).expect("save bounds");
        let loaded = load_window_bounds_from(&file).expect("load bounds");
        assert_eq!(loaded, input);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
