// Purpose: Tauri 2 build script for generating compile-time context and bundle metadata.
// Context: Invoked by Cargo prior to compiling mbot-desktop and mbot_desktop_lib.
// Exports: main() entrypoint calling tauri_build::build().
// Prerequisites: tauri-build = 2.6.3 in Cargo.toml [build-dependencies].

fn main() {
    tauri_build::build();
}
