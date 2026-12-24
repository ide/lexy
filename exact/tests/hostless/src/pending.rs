//! What the screens do while a request is still out, which a Contract test cannot hold back
use crate::fakes::{launch, launch_signed_out, nothing_saved, open, Lexy};
use crate::support::{HOUR, MINUTE, SECOND};
use exact_scene::NativeEvent;
use serde_json::{json, Value as Json};

// --- The launch ---------------------------------------------------------------------------------------

#[test]
fn a_first_launch_keeps_its_skeleton_until_every_reading_has_settled() {
    let readings = ["liveStatus", "liveTires", "liveClimate", "liveEngine"];
    for last in readings {
        let mut app = open(true, [("savedVehicle", nothing_saved())], [last]);
        app.catch_up();
        assert!(app.screen.has("skeleton") && !app.screen.has("status-body"), "{last} is still out");
        app.release(last);
        assert!(app.screen.has("status-body") && !app.screen.has("skeleton"), "{last}");
    }
    // Specs waits for the vehicle list alone
    let mut app = open(true, [("savedVehicle", nothing_saved())], readings);
    app.catch_up();
    app.press("tab-specs");
    assert!(app.screen.has("specs-body"));
}

/// Lexus answers 400 until a car that was just added has reported, which a sign-in asks it to do
#[test]
fn after_a_sign_in_the_skeleton_waits_for_a_car_that_never_reported() {
    let mut app = launch_signed_out();
    app.change("status", json!({ "ok": false, "status": 400 }));
    app.hold("primed");
    app.sign_in("driver@example.com", "secret");
    assert_eq!(app.waiting("primed"), 1);
    assert!(app.screen.has("skeleton"));
    app.hold("liveStatus");
    app.release("primed");
    assert!(app.screen.has("skeleton"), "the reading after the report is still out");
    app.change("status", json!({}));
    app.release("liveStatus");
    app.catch_up();
    assert_eq!(app.screen.text("odometer-value"), "2,200");

    // It shows what there is when the car reports nothing even then
    app.sign_out();
    app.catch_up();
    app.change("status", json!({ "ok": false, "status": 400 }));
    app.sign_in("driver@example.com", "secret");
    app.catch_up();
    assert!(app.screen.has("status-body"));
}

#[test]
fn a_slow_refresh_shows_a_spinner_long_enough_to_be_seen() {
    let mut app = open(true, [], ["liveStatus"]);
    app.advance(1.);
    let shown = |app: &mut Lexy, ms: f64| {
        app.advance(ms);
        app.screen.has("status-refresh")
    };
    assert!(!shown(&mut app, 1499.));
    assert!(shown(&mut app, 5.));
    app.release("liveStatus");
    assert!(shown(&mut app, 1990.));
    assert!(!shown(&mut app, 20.));

    // A quick one shows none, and neither does a pull, which has its own
    app.page("hidden");
    app.sleep(HOUR);
    app.page("visible");
    app.catch_up();
    assert!(!shown(&mut app, 5. * SECOND));
    app.hold("primed");
    app.pull("status-scroll");
    assert!(!shown(&mut app, 2. * SECOND));
    app.release("primed");
    assert!(!shown(&mut app, 10.));
}

// --- Commands -------------------------------------------------------------------------------------------

#[test]
fn a_command_on_its_way_disables_them_all() {
    let mut app = launch([]);
    app.press("toggle-more");
    let buttons = ["door-lock", "door-unlock", "engine-start", "trunk-lock", "trunk-unlock", "hazard-on", "headlight-on", "buzzer-warning", "sound-horn"];
    let disabled = |app: &mut Lexy| buttons.map(|name| app.screen.is_disabled(&format!("command-{name}")));
    app.hold("sent");
    app.command("trunk-lock");
    assert_eq!(disabled(&mut app), [true; 9]);
    app.release("sent");
    assert_eq!(disabled(&mut app), [false; 9]);

    // While the car unlocks, it can be told to lock again
    app.hold("sent");
    app.command("door-unlock");
    assert_eq!(app.screen.text("lock-label"), "Unlocking");
    app.release("sent");
    assert_eq!(disabled(&mut app), buttons.map(|name| name == "door-unlock"));
}

/// The words change length, and what stands beside them is under a finger
#[test]
fn a_command_moves_no_word_and_no_button() {
    let mut app = launch([]);
    let places = |app: &mut Lexy| ["lock-label", "engine-state", "command-door-lock", "command-door-unlock", "toggle-more"].map(|id| app.screen.place(id));
    let before = places(&mut app);
    app.command("door-unlock");
    assert_eq!((app.screen.text("lock-label").as_str(), places(&mut app)), ("Unlocking", before));
    app.command("engine-start");
    assert_eq!((app.screen.text("engine-state").as_str(), places(&mut app)), ("Starting", before));
    app.change("engine", json!({ "status": "1" }));
    app.advance(25. * SECOND);
    assert_eq!((app.screen.text("engine-state").as_str(), places(&mut app)), ("Started", before));
    app.command("engine-stop");
    assert_eq!((app.screen.text("engine-state").as_str(), places(&mut app)), ("Stopping", before));
}

#[test]
fn a_command_waits_only_for_the_car_that_it_went_to() {
    let mut app = launch([]);
    let show = |app: &mut Lexy, vin: &str| {
        app.change("garage", json!({ "car": { "vin": vin } }));
        app.pull("status-scroll");
        app.catch_up();
        app.screen.text("lock-label")
    };
    app.command("door-unlock");
    assert_eq!(app.screen.text("lock-label"), "Unlocking");
    assert_eq!(show(&mut app, "VIN2"), "Locked");
    let read = app.asked("status");
    app.advance(5. * SECOND);
    assert_eq!(app.asked("status"), read, "it polls the new car for the old one's lock");
    assert_eq!(show(&mut app, "VIN1"), "Locked", "the command is over, also for its own car");
    // Whatever comes of one that is still out, it changes nothing for the next car and says nothing there
    for outcome in ["accepted", "refused", "unanswered"] {
        show(&mut app, "VIN1");
        app.hold("sent");
        app.command("door-unlock");
        show(&mut app, "VIN2");
        match outcome {
            "refused" => app.change("command", json!({ "ok": false, "status": 403, "returnCode": "" })),
            "unanswered" => app.fail("command"),
            _ => {}
        }
        let read = app.asked("status");
        app.release("sent");
        assert_eq!((app.screen.text("lock-label").as_str(), app.asked("status"), app.alerts().0), ("Locked", read, 0), "{outcome}");
    }
}

/// An alert asks about the car that was on the screen, which a refresh can replace behind it
#[test]
fn a_confirmation_that_outlives_its_car_sends_nothing() {
    let mut app = launch([]);
    app.hold("liveGarage");
    app.pull("status-scroll");
    app.press("command-door-unlock");
    app.change("garage", json!({ "car": { "vin": "VIN2" } }));
    app.release("liveGarage");
    app.press("confirm-door-unlock");
    assert_eq!(app.asked("command"), 0);
    // The next press asks about the car that is there
    app.command("door-unlock");
    assert_eq!(app.last_args("command")[0]["vin"], "VIN2");
}

// --- The climate ------------------------------------------------------------------------------------------

/// Each write carries every setting, so two at once would undo each other
#[test]
fn climate_changes_go_out_one_at_a_time_with_all_that_shows() {
    let mut app = launch([]);
    app.hold("climateSaved");
    app.native("climate-switch", NativeEvent::ControlChange, "false");
    app.advance(1.);
    app.native("climate-switch", NativeEvent::ControlChange, "true");
    app.press("defrost-front");
    app.native("climate-temperature", NativeEvent::ControlChange, "75");
    app.catch_up();
    assert_eq!(app.asked("setClimate"), 1);
    app.release("climateSaved");
    app.catch_up();
    assert_eq!(app.asked("setClimate"), 2);
    let sent = app.last_args("setClimate");
    assert_eq!(sent[2..6], [json!(true), json!(75.), json!(true), json!(false)]);
    assert_eq!(app.screen.text("temperature-value"), "75°F");
}

/// The person waits for the last change, which carries what the ones before it did
#[test]
fn only_the_last_climate_change_reports_its_outcome() {
    let mut app = launch([]);
    app.hold("climateSaved");
    app.change("setClimate", json!({ "ok": false }));
    app.press("defrost-front");
    app.catch_up();
    app.press("defrost-rear");
    let felt = app.asked("feel");
    app.release("climateSaved");
    app.catch_up();
    // The first one failed as well, and only the second one says so
    assert_eq!(app.asked("setClimate"), 2);
    let (count, title, _) = app.alerts();
    assert_eq!((count, title.as_str()), (1, "Couldn't save climate settings"));
    assert_eq!((app.asked("feel"), app.last_args("feel")), (felt + 1, &[json!("error")][..]));

    app.restore("setClimate");
    app.hold("climateSaved");
    app.press("defrost-front");
    app.catch_up();
    app.press("defrost-rear");
    let felt = app.asked("feel");
    app.release("climateSaved");
    app.catch_up();
    assert_eq!((app.asked("feel"), app.last_args("feel")), (felt + 1, &[json!("success")][..]));
    assert_eq!(app.alerts().0, 1);
}

/// An earlier write may have landed, so the car's own settings are read again
#[test]
fn a_climate_change_that_lexus_refuses_reads_the_settings_again() {
    let mut app = launch([]);
    let read = app.asked("climate");
    app.change("setClimate", json!({ "ok": false }));
    app.change("climate", json!({ "temperature": 70 }));
    app.native("climate-temperature", NativeEvent::ControlChange, "75");
    app.catch_up();
    assert_eq!(app.asked("climate"), read + 1);
    app.advance(5. * SECOND);
    assert_eq!(app.screen.text("temperature-value"), "70°F");

    // Until they are in, the last change that Lexus took stays
    app.restore("setClimate");
    app.native("climate-temperature", NativeEvent::ControlChange, "75");
    app.catch_up();
    app.change("setClimate", json!({ "ok": false }));
    app.hold("liveClimate");
    app.native("climate-temperature", NativeEvent::ControlChange, "80");
    app.catch_up();
    assert_eq!((app.waiting("liveClimate"), app.screen.text("temperature-value").as_str()), (1, "75°F"));
}

/// The next reading can hold a change that was made in the Lexus app
#[test]
fn a_saved_climate_change_shows_until_the_next_reading() {
    let mut app = launch([]);
    let temperature = |app: &mut Lexy| app.screen.text("temperature-value");
    app.native("climate-temperature", NativeEvent::ControlChange, "75");
    app.catch_up();
    app.advance(5. * SECOND);
    assert_eq!(temperature(&mut app), "75°F", "it went back to the reading from before the change");
    app.change("climate", json!({ "temperature": 68 }));
    app.pull("status-scroll");
    app.catch_up();
    assert_eq!(temperature(&mut app), "68°F");
}

#[test]
fn a_temperature_shows_under_the_finger_and_goes_out_on_release() {
    let mut app = launch([]);
    let slider = app.screen.find("climate-temperature");
    for value in ["73", "74"] {
        app.screen.post(exact_engine_api::Event::Text { node: slider, text: value.into() });
        app.settle();
    }
    assert_eq!((app.screen.text("temperature-value").as_str(), app.asked("setClimate")), ("74°F", 0));
    app.native("climate-temperature", NativeEvent::ControlChange, "74");
    app.catch_up();
    assert_eq!((app.asked("setClimate"), &app.last_args("setClimate")[3]), (1, &json!(74.)));
    // Back where it was, there is nothing to send
    app.native("climate-temperature", NativeEvent::ControlChange, "74");
    app.catch_up();
    assert_eq!(app.asked("setClimate"), 1);
}

// --- What waits for the vehicle's requests ------------------------------------------------------------------

#[test]
fn reports_wait_for_the_vehicle_s_requests_and_for_a_minute() {
    let mut app = open(true, [], ["liveStatus"]);
    app.advance(1.);
    app.advance(10. * SECOND);
    assert_eq!(app.asked("flushReports"), 0, "a read is still out");
    app.release("liveStatus");
    app.advance(1499.);
    assert_eq!(app.asked("flushReports"), 0);
    app.advance(10.);
    assert_eq!(app.asked("flushReports"), 1);

    app.hold("sent");
    app.command("door-lock");
    app.advance(2. * MINUTE);
    assert_eq!(app.asked("flushReports"), 1, "a command is still out");
    app.release("sent");
    app.page("hidden");
    app.advance(MINUTE);
    assert_eq!(app.asked("flushReports"), 1, "the app is hidden");
    app.page("visible");
    app.page("offline");
    app.advance(5. * SECOND);
    assert_eq!(app.asked("flushReports"), 1, "there is no network");
    app.page("online");
    app.catch_up();
    app.advance(1.5 * SECOND);
    assert_eq!(app.asked("flushReports"), 2);
}

/// Lexus can end the session in reply to any of them
#[test]
fn the_session_is_read_again_once_the_vehicle_s_requests_have_settled() {
    let mut app = open(true, [], ["liveServices"]);
    app.catch_up();
    let read = app.asked("session");
    app.change("session", json!({ "signedIn": false, "status": 401, "error": "The provider ended the session." }));
    app.advance(5. * SECOND);
    assert_eq!(app.asked("session"), read);
    app.release("liveServices");
    app.catch_up();
    assert!(app.screen.text("sign-in-error").contains("Your saved Lexus session expired."));
}

// --- Doors & Windows --------------------------------------------------------------------------------------------

/// Closed, it says only whether all is shut, and reads out nothing more
#[test]
fn doors_and_windows_lists_each_one_once_it_opens() {
    let mut app = launch([]);
    let height = |app: &mut Lexy| {
        let detail = app.screen.find("closures-detail");
        app.screen.node(detail).height
    };
    assert_eq!(height(&mut app), 0.);
    app.press("toggle-closures");
    assert!(height(&mut app) > 0.);
    app.press("toggle-closures");
    assert_eq!(height(&mut app), 0.);
}

// --- Performance ----------------------------------------------------------------------------------------------

#[test]
fn performance_shows_its_samples_once_they_are_read_and_keeps_their_rows() {
    let sample = |category: &str, time: f64, value: f64| json!({ "session": "now", "time": time, "category": category, "name": "timeToInteractive", "value": value });
    let samples = |latest: &[Json]| {
        json!({ "ok": true, "session": "now", "launch": "now", "latest": latest, "metrics": [sample("navigation", 30., 0.25)], "summary": [{ "name": "timeToInteractive", "count": 2, "median": 0.7 }] })
    };
    let mut app = launch([("observed", samples(&[sample("appStartup", 20., 0.9)]))]);
    app.press("tab-settings");
    app.hold("observed");
    app.native("settings-scroll", NativeEvent::ControlChange, "/settings/performance");
    assert_eq!(app.screen.text("performance-recent-list"), "Loading performance data…");
    app.release("observed");
    let sections = |app: &mut Lexy| {
        let headings = ["This Launch", "Median", "Screens"];
        app.screen.texts("performance-recent-list").into_iter().filter(|text| headings.contains(&text.as_str())).collect::<Vec<_>>()
    };
    assert_eq!(sections(&mut app), ["This Launch", "Median", "Screens"]);
    assert_eq!(app.screen.text("perf-median-timeToInteractive"), "700 ms");

    // A launch can report a mark again, and a row that is there keeps its long press
    let rows = |app: &mut Lexy| {
        let list = app.screen.find("performance-recent-list");
        let mut found = Vec::new();
        app.screen.walk(list, &mut |node, _| {
            if let Some(text) = app.screen.own_text(node).filter(|text| text.ends_with(" ms")) {
                found.push((text, node));
            }
        });
        found
    };
    let first = rows(&mut app)[0].clone();
    assert_eq!(first.0, "900 ms");
    app.change("observed", samples(&[sample("appStartup", 10., 0.4), sample("appStartup", 20., 0.9)]));
    app.press("clear-performance");
    let after = rows(&mut app);
    assert_eq!((after[0].0.as_str(), &after[1]), ("400 ms", &first));
}

// --- Links and names ------------------------------------------------------------------------------------------

#[test]
fn a_link_to_the_open_app_turns_developer_mode_on_in_place() {
    let link = |app: &mut Lexy, url: &str| {
        app.native("lexy", NativeEvent::Navigate, url);
        app.catch_up();
    };
    let mut app = launch([]);
    let developer = "/settings?developer=lexy%3A%2F%2Fdeveloper";
    link(&mut app, "/settings?developer=lexy%3A%2F%2Fgarage");
    assert_eq!((app.asked("setDeveloperMode"), app.screen.url()), (0, "/".into()));
    link(&mut app, "/specs");
    assert_eq!(app.screen.url(), "/specs");
    link(&mut app, developer);
    assert_eq!((app.asked("setDeveloperMode"), app.screen.url()), (1, "/settings".into()));
    // Coming back to Settings does not turn it on again
    app.press("tab-status");
    app.press("tab-settings");
    app.catch_up();
    assert_eq!(app.asked("setDeveloperMode"), 1);

    // Signed out, it changes the mode and nothing else
    let mut app = launch_signed_out();
    link(&mut app, developer);
    assert_eq!((app.asked("setDeveloperMode"), app.screen.url()), (1, "/".into()));
    assert!(app.screen.has("email"));
}

#[test]
fn a_new_name_shows_until_the_vehicle_list_has_it() {
    let mut app = launch([]);
    let title = |app: &mut Lexy| app.screen.texts("screen-status")[0].clone();
    assert_eq!(title(&mut app), "My Lexus");
    app.press("tab-settings");
    app.native("settings-scroll", NativeEvent::ControlChange, "edit-name");
    app.enter("name-input", " Road Trip ");
    app.hold("renamed");
    app.submit("name-input");
    app.submit("name-input");
    assert_eq!(app.waiting("renamed"), 1, "a second Return sends it again");
    app.release("renamed");
    app.catch_up();
    assert_eq!(app.last_args("rename")[1], "Road Trip");
    app.advance(5. * SECOND);
    assert_eq!(title(&mut app), "Road Trip", "the list still has the old name");
    // Another change, made in the Lexus app once the list had this one, shows
    app.change("garage", json!({ "car": { "nickName": "Road Trip" } }));
    app.press("tab-status");
    app.pull("status-scroll");
    app.advance(5. * SECOND);
    app.change("garage", json!({ "car": { "nickName": "Daily" } }));
    app.pull("status-scroll");
    assert_eq!(title(&mut app), "Daily");
}

/// Each kind of failure has its own advice, which the reply's status and the error's words tell apart
#[test]
fn a_setting_that_fails_without_an_answer_goes_back_and_says_so() {
    let mut app = launch([("session", json!({ "demo": true }))]);
    app.press("tab-settings");
    let is_failing = |app: &mut Lexy| app.screen.props("settings-scroll")["failures"].clone();
    app.native("settings-scroll", NativeEvent::ControlChange, "demo-failures-on");
    assert_eq!(is_failing(&mut app), "true");
    app.native("settings-scroll", NativeEvent::ControlChange, "demo-failures-off");
    app.fail("setDemoFailures");
    app.native("settings-scroll", NativeEvent::ControlChange, "demo-failures-on");
    assert_eq!(app.alerts(), (1, "Couldn’t change Simulate Server Errors".into(), "Something unexpected went wrong. Try again.".into()));
    assert_eq!(is_failing(&mut app), "false");
    app.fail("signOut");
    app.native("settings-scroll", NativeEvent::ControlChange, "confirm-sign-out");
    assert_eq!(app.alerts(), (2, "Couldn’t sign out".into(), "Lexy couldn’t remove your sign-in from this device. Unlock the device and try again.".into()));
    assert!(app.screen.has("settings-scroll"));
    // The session can be gone all the same
    app.change("session", json!({ "signedIn": false, "status": 401 }));
    app.fail("signOut");
    app.native("settings-scroll", NativeEvent::ControlChange, "confirm-sign-out");
    assert!(app.screen.has("sign-in-button"));
}

#[test]
fn a_launch_without_data_says_what_to_do_about_its_failure() {
    let mut app = open(true, [("savedVehicle", nothing_saved())], []);
    app.catch_up();
    for (status, error, words) in [
        (403, "", "Your saved sign-in may no longer have access"),
        (503, "", "The Lexus service had a problem on its end"),
        (422, "", "Lexus may have changed how its service works."),
        (0, "Couldn’t reach Lexus: it did not answer.", "Your device may be offline or on a weak connection."),
        (401, "", "Lexus didn't accept Lexy's saved sign-in."),
        (0, "The answer was empty", "Lexy couldn't tell why."),
    ] {
        app.change("garage", json!({ "ok": false, "status": status, "error": error, "car": null, "carCount": 0 }));
        if app.screen.has("vehicle-error-retry") {
            app.press("vehicle-error-retry");
        } else {
            app.pull("status-scroll");
        }
        app.catch_up();
        assert!(app.screen.text("vehicle-error").contains(words), "{status}: {}", app.screen.text("vehicle-error"));
    }
    // A try again keeps the screen, with its button waiting, until the answer is in
    app.restore("garage");
    app.hold("liveGarage");
    app.press("vehicle-error-retry");
    assert!(app.screen.is_disabled("vehicle-error-retry"));
    app.release("liveGarage");
    app.catch_up();
    assert!(app.screen.has("status-body"));
}
