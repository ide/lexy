//! What a tap on each row of Settings and Developer Tools does. UIKit's lists send these taps by the row's message
//! (SettingsPages.swift).
use crate::fakes::{launch, Lexy};
use crate::support::SECOND;
use exact_core_engine::HostCommand;
use exact_scene::NativeEvent;
use serde_json::json;

fn tap(app: &mut Lexy, list: &str, message: &str) {
    app.native(list, NativeEvent::ControlChange, message);
}

pub fn open(app: &mut Lexy, row: &str) {
    app.press("tab-settings");
    tap(app, "settings-scroll", row);
}

#[test]
fn each_row_opens_its_screen_and_reads_what_it_shows_again() {
    let mut app = launch([]);
    for (row, screen, source) in [
        ("edit-name", "rename", None),
        ("report-problem", "feedback-scroll", Some("diagnosticPreview")),
        ("/settings/updates", "updates-panes", None),
        ("/settings/data-state", "data-state-scroll", None),
        ("/settings/login", "sign-in", None),
        ("/settings/session", "session-scroll", Some("sessionLog")),
        ("/settings/performance", "performance-panes", Some("observed")),
        ("/settings/eas", "eas-scroll", None),
    ] {
        for visit in 1..=2 {
            open(&mut app, row);
            assert!(app.screen.has(screen), "{row}");
            if let Some(source) = source {
                assert!(app.asked(source) >= visit, "{row} shows what {source} said the last time");
            }
            app.press("back");
            assert!(!app.screen.has(screen), "{row}");
        }
    }
}

#[test]
fn the_rows_that_do_something_at_once_ask_for_it() {
    let mut app = launch([("session", json!({ "demo": true }))]);
    app.press("tab-settings");
    for (message, source, args) in [
        ("google", "setMapsApp", json!(["google"])),
        ("demo-failures-on", "setDemoFailures", json!([true])),
        ("demo-failures-off", "setDemoFailures", json!([false])),
        ("developer-mode-off", "setDeveloperMode", json!([false])),
    ] {
        tap(&mut app, "settings-scroll", message);
        assert_eq!(json!(app.last_args(source)), args, "{message}");
    }
    for (screen, list, message, source, args) in [
        ("/settings/data-state", "data-state-scroll", "clear-maps", "setMapsApp", json!([""])),
        ("/settings/session", "session-scroll", "9:41 [1 ms]  Signed in", "copyReport", json!(["9:41 [1 ms]  Signed in"])),
        ("/settings/eas", "eas-scroll", "https://expo.dev/builds", "launchLink", json!(["https://expo.dev/builds"])),
    ] {
        open(&mut app, screen);
        tap(&mut app, list, message);
        assert_eq!(json!(app.last_args(source)), args, "{message}");
        app.press("back");
    }
}

/// A drag may have put it away, and the person clears the name to type another
#[test]
fn clear_brings_the_keyboard_back_to_the_name() {
    let mut app = launch([]);
    open(&mut app, "edit-name");
    app.screen.commands.clear();
    app.press("clear-name");
    let field = app.screen.find("name-input");
    assert_eq!(app.screen.commands, [HostCommand::Focus(field)]);
}

/// A warning waits a second before it moves the screen, which choosing the same state again must not repeat
#[test]
fn a_data_state_that_is_chosen_again_keeps_its_warning() {
    let mut app = launch([]);
    for wait in [SECOND, 0.] {
        app.choose_data_state("error-cached");
        app.press("tab-status");
        app.advance(wait);
        assert!(app.screen.has("garage-error"));
    }
    app.choose_data_state("live");
    app.press("tab-status");
    assert!(!app.screen.has("garage-error"));
}

#[test]
fn a_staged_update_enables_apply_and_reports_its_sequence() {
    let mut app = launch([]);
    open(&mut app, "/settings/updates");
    assert!(app.screen.is_disabled("updates-apply"));
    assert_eq!(app.screen.text("updates-source"), "Embedded in the build");
    app.screen.engine.delivery_checked(3, 2, true);
    app.screen.present();
    assert!(!app.screen.is_disabled("updates-apply"));
    assert_eq!(app.screen.text("updates-source"), "Downloaded update");
    assert_eq!(app.screen.text("updates-seq"), "2");
    app.press("updates-apply");
}
