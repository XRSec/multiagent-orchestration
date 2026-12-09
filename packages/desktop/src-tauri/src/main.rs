// Purpose: Binary entrypoint for the MBot macOS Tauri desktop application.
// Context: Delegates immediately to mbot_desktop_lib::run().
// Exports: main().
// Prerequisites: mbot_desktop_lib defined in src/lib.rs.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    mbot_desktop_lib::run();
}
