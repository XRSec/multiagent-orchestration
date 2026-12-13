// Purpose: Node.js >= 22.18 binary discovery and semver validation for MBot desktop launcher.
// Context: Resolves a compatible Node runtime across env overrides, PATH, and standard macOS installs.
// Exports: parse_node_semver, is_supported_node_version, collect_node_candidates, resolve_node_binary.
// Prerequisites: dirs crate; zero hardcoded user home paths.

use std::collections::HashSet;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;

const MIN_NODE_MAJOR: u64 = 22;
const MIN_NODE_MINOR: u64 = 18;
const NODE_BIN_NAME: &str = if cfg!(target_os = "windows") { "node.exe" } else { "node" };

pub fn parse_node_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim().strip_prefix('v').unwrap_or(raw.trim());
    let mut parts = trimmed.split('.');
    let major: u64 = parts.next()?.parse().ok()?;
    let minor: u64 = parts.next()?.parse().ok()?;
    let patch_raw = parts.next()?.split('-').next()?;
    let patch: u64 = patch_raw.parse().ok()?;
    Some((major, minor, patch))
}

pub fn is_supported_node_version(ver: (u64, u64, u64)) -> bool {
    ver.0 > MIN_NODE_MAJOR || (ver.0 == MIN_NODE_MAJOR && ver.1 >= MIN_NODE_MINOR)
}

#[cfg(unix)]
fn collect_versioned_bins(root: &Path, suffix: &str) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut bins: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path().join(suffix))
        .collect();
    bins.sort();
    bins.reverse();
    bins
}

fn push_unique(out: &mut Vec<PathBuf>, seen: &mut HashSet<PathBuf>, path: PathBuf) {
    if seen.insert(path.clone()) {
        out.push(path);
    }
}

pub fn collect_node_candidates(
    env_bin: Option<String>,
    path_var: Option<String>,
    home_dir: Option<PathBuf>,
) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    if let Some(bin) = env_bin.filter(|s| !s.trim().is_empty()) {
        push_unique(&mut out, &mut seen, PathBuf::from(bin));
    }
    if let Some(raw_path) = path_var {
        for dir in std::env::split_paths(&raw_path) {
            push_unique(&mut out, &mut seen, dir.join(NODE_BIN_NAME));
        }
    }
    #[cfg(unix)]
    for sys in ["/opt/homebrew/bin/node", "/usr/local/bin/node"] {
        push_unique(&mut out, &mut seen, PathBuf::from(sys));
    }
    #[cfg(target_os = "windows")]
    for env_key in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Ok(base) = std::env::var(env_key) {
            push_unique(&mut out, &mut seen, PathBuf::from(base).join("nodejs").join(NODE_BIN_NAME));
        }
    }
    if let Some(home) = home_dir {
        #[cfg(unix)]
        {
            push_unique(&mut out, &mut seen, home.join(".volta/bin/node"));
            for bin in collect_versioned_bins(&home.join(".nvm/versions/node"), "bin/node") {
                push_unique(&mut out, &mut seen, bin);
            }
            for bin in collect_versioned_bins(&home.join(".fnm/node-versions"), "installation/bin/node") {
                push_unique(&mut out, &mut seen, bin);
            }
            for bin in collect_versioned_bins(&home.join(".local/share/mise/installs/node"), "bin/node") {
                push_unique(&mut out, &mut seen, bin);
            }
        }
        #[cfg(target_os = "windows")]
        push_unique(&mut out, &mut seen, home.join(".volta").join("bin").join(NODE_BIN_NAME));
    }
    out
}

fn probe_node_version(bin: &Path) -> Option<(u64, u64, u64)> {
    if !bin.is_file() {
        return None;
    }
    let mut cmd = Command::new(bin);
    cmd.arg("-v");
    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x0800_0000);
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_node_semver(&stdout)
}

pub fn resolve_node_binary() -> Result<PathBuf, String> {
    let env_bin = std::env::var("MBOT_NODE_BIN").ok();
    let path_var = std::env::var("PATH").ok();
    let candidates = collect_node_candidates(env_bin, path_var, dirs::home_dir());
    for candidate in candidates {
        if let Some(ver) = probe_node_version(&candidate) {
            if is_supported_node_version(ver) {
                return Ok(candidate);
            }
        }
    }
    Err("Node.js >= 22.18.0 not found (set MBOT_NODE_BIN or install Node 22.18+)".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_node_semver() {
        assert_eq!(parse_node_semver("v22.18.0\n"), Some((22, 18, 0)));
        assert_eq!(parse_node_semver("24.1.2-nightly"), Some((24, 1, 2)));
    }

    #[test]
    fn rejects_invalid_node_semver() {
        assert_eq!(parse_node_semver(""), None);
        assert_eq!(parse_node_semver("v22.18"), None);
        assert_eq!(parse_node_semver("abc.1.2"), None);
    }

    #[test]
    fn enforces_minimum_node_22_18() {
        assert!(!is_supported_node_version((20, 19, 0)));
        assert!(!is_supported_node_version((22, 17, 9)));
        assert!(is_supported_node_version((22, 18, 0)));
        assert!(is_supported_node_version((23, 0, 0)));
    }

    #[test]
    fn collects_candidates_without_duplicates() {
        let dir = PathBuf::from(if cfg!(target_os = "windows") {
            r"C:\Program Files\nodejs"
        } else {
            "/opt/homebrew/bin"
        });
        let bin = dir.join(NODE_BIN_NAME);
        let path_env = std::env::join_paths([dir.as_path()])
            .expect("join paths")
            .to_string_lossy()
            .into_owned();
        let candidates = collect_node_candidates(
            Some(bin.to_string_lossy().into_owned()),
            Some(path_env),
            None,
        );
        let count = candidates.iter().filter(|p| *p == &bin).count();
        assert_eq!(count, 1);
    }
}
