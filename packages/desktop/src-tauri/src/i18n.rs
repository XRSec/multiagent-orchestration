// Purpose: Bilingual (zh-CN / en-US) translation dictionary loader and active locale state for Tauri desktop.
// Context: Replaces hardcoded strings across app_menu, tray, and macos_notch* modules using embedded locale JSON files.
// Exports: DesktopLocale, resolve_desktop_locale, current_locale, set_locale_pref, t_for, t, t_fmt.
// Prerequisites: serde_json, std::sync::{OnceLock, atomic::AtomicU8}, and src/i18n/locales/*/desktop.json.

use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::OnceLock;

const ZH_CN_JSON: &str = include_str!("i18n/locales/zh-CN/desktop.json");
const EN_US_JSON: &str = include_str!("i18n/locales/en-US/desktop.json");

const LOCALE_ZH_CN: u8 = 0;
const LOCALE_EN_US: u8 = 1;
const LOCALE_UNSET: u8 = 255;

static ACTIVE_LOCALE: AtomicU8 = AtomicU8::new(LOCALE_UNSET);
static ZH_CN_DICT: OnceLock<BTreeMap<String, String>> = OnceLock::new();
static EN_US_DICT: OnceLock<BTreeMap<String, String>> = OnceLock::new();

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DesktopLocale {
    ZhCn,
    EnUs,
}

impl DesktopLocale {
    pub fn as_code(self) -> &'static str {
        match self {
            Self::ZhCn => "zh-CN",
            Self::EnUs => "en-US",
        }
    }

    fn to_u8(self) -> u8 {
        match self {
            Self::ZhCn => LOCALE_ZH_CN,
            Self::EnUs => LOCALE_EN_US,
        }
    }
}

fn flatten_json_value(value: &Value, prefix: &str, out: &mut BTreeMap<String, String>) {
    match value {
        Value::Object(map) => {
            for (k, v) in map {
                let next_key = if prefix.is_empty() { k.clone() } else { format!("{prefix}.{k}") };
                flatten_json_value(v, &next_key, out);
            }
        }
        Value::String(s) => {
            out.insert(prefix.to_string(), s.clone());
        }
        _ => {}
    }
}

fn parse_locale_dict(raw: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    if let Ok(value) = serde_json::from_str::<Value>(raw) {
        flatten_json_value(&value, "", &mut out);
    }
    out
}

fn dict_for(locale: DesktopLocale) -> &'static BTreeMap<String, String> {
    match locale {
        DesktopLocale::ZhCn => ZH_CN_DICT.get_or_init(|| parse_locale_dict(ZH_CN_JSON)),
        DesktopLocale::EnUs => EN_US_DICT.get_or_init(|| parse_locale_dict(EN_US_JSON)),
    }
}

fn match_locale_tag(tag: &str) -> DesktopLocale {
    let lower = tag.trim().to_ascii_lowercase();
    if lower.starts_with("en") {
        DesktopLocale::EnUs
    } else {
        DesktopLocale::ZhCn
    }
}

pub(crate) fn resolve_system_locale_from_tags(
    mbot_locale: Option<&str>,
    lc_all: Option<&str>,
    lang: Option<&str>,
) -> DesktopLocale {
    for candidate in [mbot_locale, lc_all, lang].into_iter().flatten() {
        let trimmed = candidate.trim();
        if !trimmed.is_empty() {
            return match_locale_tag(trimmed);
        }
    }
    DesktopLocale::ZhCn
}

#[cfg(not(test))]
fn resolve_runtime_system_locale() -> DesktopLocale {
    let mbot = std::env::var("MBOT_LOCALE").ok();
    let lc_all = std::env::var("LC_ALL").ok();
    let lang = std::env::var("LANG").ok();
    resolve_system_locale_from_tags(mbot.as_deref(), lc_all.as_deref(), lang.as_deref())
}

pub fn resolve_desktop_locale(pref: &str) -> DesktopLocale {
    let lower = pref.trim().to_ascii_lowercase();
    if lower.starts_with("zh") {
        return DesktopLocale::ZhCn;
    }
    if lower.starts_with("en") {
        return DesktopLocale::EnUs;
    }
    #[cfg(test)]
    {
        DesktopLocale::ZhCn
    }
    #[cfg(not(test))]
    {
        resolve_runtime_system_locale()
    }
}

pub fn current_locale() -> DesktopLocale {
    match ACTIVE_LOCALE.load(Ordering::SeqCst) {
        LOCALE_ZH_CN => DesktopLocale::ZhCn,
        LOCALE_EN_US => DesktopLocale::EnUs,
        _ => {
            let resolved = resolve_desktop_locale("system");
            let _ = ACTIVE_LOCALE.compare_exchange(
                LOCALE_UNSET,
                resolved.to_u8(),
                Ordering::SeqCst,
                Ordering::SeqCst,
            );
            resolved
        }
    }
}

pub fn set_locale_pref(pref: &str) -> DesktopLocale {
    let resolved = resolve_desktop_locale(pref);
    ACTIVE_LOCALE.store(resolved.to_u8(), Ordering::SeqCst);
    resolved
}

pub fn t_for(locale: DesktopLocale, key: &str) -> String {
    if let Some(val) = dict_for(locale).get(key) {
        return val.clone();
    }
    if locale != DesktopLocale::ZhCn {
        if let Some(fallback) = dict_for(DesktopLocale::ZhCn).get(key) {
            return fallback.clone();
        }
    }
    key.to_string()
}

pub fn t(key: &str) -> String {
    t_for(current_locale(), key)
}

pub fn t_fmt(locale: DesktopLocale, key: &str, vars: &[(&str, &str)]) -> String {
    let mut text = t_for(locale, key);
    for (name, value) in vars {
        let placeholder = format!("{{{{{name}}}}}");
        text = text.replace(&placeholder, value);
    }
    text
}

#[cfg(test)]
pub(crate) fn lock_locale_for_test() -> std::sync::MutexGuard<'static, ()> {
    static TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn extract_placeholders(raw: &str) -> Vec<String> {
        let mut vars = Vec::new();
        let mut rest = raw;
        while let Some(start) = rest.find("{{") {
            let after = &rest[start + 2..];
            if let Some(end) = after.find("}}") {
                vars.push(after[..end].trim().to_string());
                rest = &after[end + 2..];
            } else {
                break;
            }
        }
        vars.sort();
        vars.dedup();
        vars
    }

    #[test]
    fn locale_dicts_have_full_key_and_placeholder_parity() {
        let zh = dict_for(DesktopLocale::ZhCn);
        let en = dict_for(DesktopLocale::EnUs);
        let zh_keys: Vec<&String> = zh.keys().collect();
        let en_keys: Vec<&String> = en.keys().collect();
        assert_eq!(zh_keys, en_keys);
        assert_eq!(zh.len(), 26);

        let expected_keys = [
            "app_menu.about", "app_menu.hide", "app_menu.quit", "app_menu.edit",
            "app_menu.view", "app_menu.reload", "app_menu.window",
            "tray.open", "tray.openWeb", "tray.statusRunning", "tray.statusStarting",
            "tray.statusOffline", "tray.remoteConnectedFallback", "tray.remotePrefix",
            "tray.keepDaemon", "tray.keepBroker", "tray.restartDaemon", "tray.restartBroker",
            "tray.quit", "notch.untitledConversation", "notch.toneDone", "notch.toneConfirm",
            "notch.toneError", "notch.recentHeaderTitle", "notch.recentHeaderHint",
            "notch.recentEmptyLabel",
        ];
        for key in expected_keys {
            assert!(zh.contains_key(key), "missing key in zh-CN: {key}");
            assert!(en.contains_key(key), "missing key in en-US: {key}");
        }

        for (key, zh_val) in zh {
            let en_val = en.get(key).expect("parity");
            assert!(!zh_val.trim().is_empty(), "empty zh-CN value for {key}");
            assert!(!en_val.trim().is_empty(), "empty en-US value for {key}");
            assert_eq!(
                extract_placeholders(zh_val),
                extract_placeholders(en_val),
                "placeholder mismatch for {key}"
            );
            if zh_val.contains("MBot") {
                assert!(en_val.contains("MBot"), "brand term MBot missing in en-US for {key}");
            }
            assert!(!zh_val.is_ascii(), "expected localized non-ASCII text in zh-CN for {key}");
        }
    }

    #[test]
    fn resolve_desktop_locale_handles_explicit_and_system_tags() {
        assert_eq!(resolve_desktop_locale("zh-CN"), DesktopLocale::ZhCn);
        assert_eq!(resolve_desktop_locale("zh-Hans"), DesktopLocale::ZhCn);
        assert_eq!(resolve_desktop_locale("en-US"), DesktopLocale::EnUs);
        assert_eq!(resolve_desktop_locale("en-GB"), DesktopLocale::EnUs);
        assert_eq!(resolve_desktop_locale("system"), DesktopLocale::ZhCn);

        assert_eq!(resolve_system_locale_from_tags(Some("en-US"), None, None), DesktopLocale::EnUs);
        assert_eq!(
            resolve_system_locale_from_tags(Some("zh-CN"), None, Some("en_US.UTF-8")),
            DesktopLocale::ZhCn
        );
        assert_eq!(
            resolve_system_locale_from_tags(Some(""), Some("en_GB.UTF-8"), Some("zh_CN.UTF-8")),
            DesktopLocale::EnUs
        );
        assert_eq!(
            resolve_system_locale_from_tags(None, Some(""), Some("en_US.UTF-8")),
            DesktopLocale::EnUs
        );
        assert_eq!(resolve_system_locale_from_tags(None, None, Some("zh_CN.UTF-8")), DesktopLocale::ZhCn);
        assert_eq!(resolve_system_locale_from_tags(None, None, None), DesktopLocale::ZhCn);
    }

    #[test]
    fn t_fmt_substitutes_placeholders_and_falls_back_cleanly() {
        assert_eq!(
            t_fmt(DesktopLocale::EnUs, "tray.statusRunning", &[("port", "4310")]),
            "Daemon: Running (:4310)"
        );
        assert_eq!(
            t_fmt(DesktopLocale::EnUs, "tray.remotePrefix", &[("name", "Studio Mac")]),
            "Remote: Studio Mac"
        );
        let zh_status = t_fmt(DesktopLocale::ZhCn, "tray.statusRunning", &[("port", "4310")]);
        assert!(zh_status.contains("Daemon:") && zh_status.ends_with("(:4310)"));
        assert_eq!(t_for(DesktopLocale::EnUs, "nonexistent.key"), "nonexistent.key");
    }

    #[test]
    fn set_locale_pref_switches_active_locale_and_t_output() {
        let _guard = lock_locale_for_test();
        assert_eq!(set_locale_pref("en-US"), DesktopLocale::EnUs);
        assert_eq!(current_locale(), DesktopLocale::EnUs);
        assert_eq!(t("app_menu.about"), "About MBot");
        assert_eq!(t("tray.openWeb"), "Open Web UI");
        assert_eq!(t("notch.toneDone"), "Done");

        assert_eq!(set_locale_pref("zh-CN"), DesktopLocale::ZhCn);
        assert_eq!(current_locale(), DesktopLocale::ZhCn);
        assert_eq!(t("app_menu.about"), t_for(DesktopLocale::ZhCn, "app_menu.about"));
        assert_eq!(t("tray.openWeb"), t_for(DesktopLocale::ZhCn, "tray.openWeb"));

        assert_eq!(set_locale_pref("system"), DesktopLocale::ZhCn);
        assert_eq!(current_locale(), DesktopLocale::ZhCn);
    }
}
