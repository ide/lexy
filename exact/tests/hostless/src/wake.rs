//! When the app wakes the car, reads again, and warns
use crate::fakes::{failed, failed_garage, launch, nothing_saved, open, reading, Lexy};
use crate::support::{merged, HOUR, LAUNCH, MINUTE, SECOND};
use exact_scene::{ButtonFace, Dialog, KeyframeAnim, Kind, NativeEvent};
use serde_json::json;

/// A remote start ends by itself after some minutes, and the car can be started or stopped another way
#[test]
fn a_return_and_a_pull_read_the_engine_again() {
    let mut app = launch([("engine", json!({ "status": "1" }))]);
    assert_eq!(app.screen.text("engine-state"), "Started");
    app.change("engine", json!({ "status": "0" }));
    app.page("hidden");
    app.sleep(HOUR);
    app.page("visible");
    app.catch_up();
    assert_eq!(app.screen.text("engine-state"), "Stopped");
    app.change("engine", json!({ "status": "1" }));
    app.pull("status-scroll");
    assert_eq!(app.screen.text("engine-state"), "Started");
}

// --- Waking the car ---------------------------------------------------------------------

#[test]
fn a_launch_and_a_return_read_only_what_lexus_has() {
    let old = json!({ "status": reading(LAUNCH - 2. * HOUR) });
    let mut app = launch([("savedVehicle", old)]);
    for seconds in [5., 10., 60.] {
        app.advance(seconds * SECOND);
    }
    let read = app.asked("status");
    assert!(read >= 1);

    // Return after an hour, before the database has answered what a background refresh saved
    app.page("hidden");
    app.sleep(HOUR);
    app.hold("bgSaved");
    app.page("visible");
    assert_eq!(app.waiting("bgSaved"), 1);
    app.advance(5.);
    app.advance(5. * SECOND);
    assert_eq!(app.asked("status"), read, "it did not wait for what a background refresh saved");

    // Need no other reading when that one is seconds old
    let saved = app.now() - 10. * SECOND;
    app.change("savedVehicle", json!({ "status": reading(saved) }));
    app.release("bgSaved");
    app.advance(5.);
    app.advance(5. * SECOND);
    assert_eq!(app.asked("status"), read);

    // Return after another hour, when it is old
    app.page("hidden");
    app.sleep(HOUR);
    let climates = app.asked("climate");
    app.page("visible");
    app.advance(5.);
    app.advance(5. * SECOND);
    assert_eq!((app.asked("status"), app.asked("climate")), (read + 1, climates + 1));
    assert_eq!(app.asked("prime"), 0, "only a person wakes the car");
}

/// Its status is new enough, and only the vehicle list has to be read again
#[test]
fn a_return_reads_a_vehicle_list_that_failed_again() {
    let come_back = |app: &mut Lexy| {
        let read = (app.asked("garage"), app.asked("status"));
        app.page("hidden");
        app.sleep(10. * SECOND);
        app.page("visible");
        app.catch_up();
        (app.asked("garage") - read.0, app.asked("status") - read.1)
    };
    let mut app = launch([("garage", failed_garage())]);
    assert_eq!(come_back(&mut app), (1, 0));
    app.change("garage", json!({}));
    assert_eq!(come_back(&mut app), (1, 0));
    assert_eq!(come_back(&mut app), (0, 0));
}

#[test]
fn a_launch_for_a_background_refresh_reads_nothing_more_while_hidden() {
    let mut app = launch([("savedVehicle", json!({ "status": reading(LAUNCH - 2. * HOUR) }))]);
    app.page("hidden");
    app.advance(5. * SECOND);
    let read = app.asked("status");
    // Advance past every timer interval (5 s ticker and 60 s report flush) while hidden without running 720 ticks for an hour
    app.advance(2. * MINUTE);
    // The clock jumps when the device wakes at midnight or changes its time zone, as after a return to the app
    app.sleep(HOUR);
    app.page("clock");
    app.advance(5. * SECOND);
    assert_eq!((app.asked("prime"), app.asked("status")), (0, read));
}

#[test]
fn a_pull_wakes_the_car_once_and_reads_after_it() {
    let mut app = launch([]);
    let read = app.asked("status");
    app.hold("primed");
    app.pull("status-scroll");
    app.pull("status-scroll");
    assert_eq!(app.asked("prime"), 1, "the second pull waits for the first one's wake-up");
    assert_eq!(app.last_args("prime")[2], true, "a pull reads the climate settings too");
    assert_eq!(app.asked("status"), read, "it read before the car reported");
    app.release("primed");
    assert_eq!(app.asked("status"), read + 1);
}

/// The car may have heard it all the same
#[test]
fn a_wake_up_that_fails_without_an_answer_still_reads_the_car() {
    let mut app = launch([]);
    let read = app.asked("status");
    app.fail("prime");
    app.pull("status-scroll");
    assert_eq!((app.asked("prime"), app.asked("status")), (1, read + 1));
    // Nor does the one that an unlock's confirmation asks for end its polls
    app.command("door-unlock");
    app.fail("prime");
    for _ in 0..7 {
        app.advance(5. * SECOND);
    }
    assert_eq!((app.asked("prime"), app.screen.text("lock-label").as_str()), (2, "Unlocking"));
    assert!(app.asked("status") >= read + 8);
}

#[test]
fn a_sign_in_wakes_the_car_once_after_its_first_reads() {
    let mut app = launch([]);
    app.sign_out();
    app.advance(SECOND);
    app.hold("liveStatus");
    app.sign_in("driver@example.com", "secret");
    app.advance(SECOND);
    assert_eq!(app.asked("prime"), 0, "the first reads are still out");
    app.release("liveStatus");
    app.advance(1.);
    assert_eq!(app.asked("prime"), 1);
    app.page("hidden");
    app.sleep(HOUR);
    app.page("visible");
    app.advance(MINUTE);
    assert_eq!(app.asked("prime"), 1);

    // A pull during the first reads has already asked
    app.sign_out();
    app.advance(SECOND);
    app.hold("liveTires");
    app.sign_in("driver@example.com", "secret");
    app.pull("status-scroll");
    assert_eq!(app.asked("prime"), 2);
    app.release("liveTires");
    app.advance(MINUTE);
    assert_eq!(app.asked("prime"), 2);
}

#[test]
fn a_lock_wakes_the_car_after_five_polls_and_gives_up_after_ten() {
    let door = json!({ "category": "Driver Side", "section": "Door", "values": ["Closed", "Unlocked"], "at": LAUNCH });
    let mut app = launch([("status", json!({ "sections": [door] }))]);
    app.command("door-lock");
    assert_eq!(app.screen.text("lock-label"), "Locking");
    let read = app.asked("status");
    let tick = |app: &mut Lexy, times: usize| (0..times).for_each(|_| app.advance(5. * SECOND));

    tick(&mut app, 5);
    assert_eq!((app.asked("prime"), app.asked("status")), (0, read + 5));
    tick(&mut app, 1);
    assert_eq!(app.asked("prime"), 1);
    assert_eq!(app.last_args("prime")[2], false, "a lock's wake-up leaves the climate settings alone");
    assert_eq!(app.asked("status"), read + 7, "it reads again once the car has reported");
    tick(&mut app, 4);
    assert_eq!((app.screen.text("lock-label").as_str(), app.asked("status")), ("Locking", read + 11));
    tick(&mut app, 1);
    assert_eq!(app.screen.text("lock-label"), "Unlocked");
    assert_eq!(app.last_args("feel"), [json!("error")]);
    tick(&mut app, 3);
    assert_eq!((app.asked("prime"), app.asked("status")), (1, read + 11));
}

// --- Whose data the screens show -------------------------------------------------------------

#[test]
fn a_background_refresh_of_another_car_changes_nothing() {
    let mut app = launch([]);
    let read = app.asked("status");
    app.page("hidden");
    app.sleep(HOUR);
    let other = reading(app.now() - 10. * SECOND);
    app.change("savedVehicle", json!({ "garage": { "car": { "vin": "VIN2" } }, "status": merged(other, &json!({ "odometer": 99_000 })) }));
    app.hold("liveStatus");
    app.page("visible");
    app.advance(5.);
    assert_eq!(app.screen.text("odometer-value"), "2,200");
    assert_eq!(app.asked("status"), read + 1, "the app's own reading is an hour old");
}

/// The first reads of the next person's session can answer long after its tabs show
#[test]
fn an_account_shows_nothing_of_the_last_one_even_for_the_same_car() {
    let mut app = launch([]);
    assert_eq!(app.screen.text("odometer-value"), "2,200");
    app.sign_out();
    app.advance(SECOND);
    let read = app.asked("status");
    app.change("savedVehicle", nothing_saved());
    app.hold("liveGarage");
    app.hold("liveStatus");
    app.sign_in("another@example.com", "secret");
    app.advance(SECOND);
    assert!(app.screen.has("skeleton"));
    assert_eq!(app.asked("status"), read, "it asked for the car of the account that signed out");

    app.release("liveGarage");
    app.advance(SECOND);
    assert_eq!(app.asked("status"), read + 1);
    assert!(app.screen.has("skeleton"), "it shows the last account's reading of the same car");
    app.change("status", json!({ "odometer": 2300 }));
    app.release("liveStatus");
    // The sign-in has the car report, and shows it once that is done
    app.advance(SECOND);
    assert_eq!(app.screen.text("odometer-value"), "2,300");
}

// --- The times ---------------------------------------------------------------------------------

#[test]
fn times_follow_the_wall_clock_across_the_device_s_sleep() {
    let ago = |now: f64, minutes: f64| now - minutes * MINUTE;
    let seven_hours = 7. * 60. + 19.;
    let times = |occurred: f64, stale: f64| json!({ "occurredMs": occurred, "closuresStaleMs": stale });
    let mut app = launch([("status", times(ago(LAUNCH, 10.), ago(LAUNCH, seven_hours)))]);
    let lines = |app: &mut Lexy| (app.screen.text("closures-stale"), app.screen.text("sync-status"));
    let synced = |ago: &str| format!("Vehicle last synced with Lexus {ago}.\nLexy last checked just now.");
    assert_eq!(lines(&mut app), ("Last full check 7 hours ago".into(), synced("10 minutes ago")));

    // Sleep for three hours, in which the app's own clock stands still, and return to a reading that a background refresh
    // saved with the same times of the car
    app.page("hidden");
    app.sleep(3. * HOUR);
    let saved = merged(reading(app.now() - 30. * SECOND), &times(ago(LAUNCH, 10.), ago(LAUNCH, seven_hours)));
    app.change("savedVehicle", json!({ "status": saved }));
    let read = app.asked("status");
    app.page("visible");
    app.advance(5.);
    assert_eq!(app.asked("status"), read);
    assert_eq!(lines(&mut app), ("Last full check 10 hours ago".into(), synced("3 hours ago")));

    // A maps app may have been installed or removed while the device slept with the screen open
    let maps = app.asked("mapsApp");
    app.sleep(MINUTE);
    app.page("clock");
    app.advance(5. * SECOND);
    assert_eq!(app.asked("mapsApp"), maps + 1, "waking while visible did not check installed maps apps");

    // Round 7 h 45 min up in hours, and 36 h up in days
    let mut return_to = |occurred: f64, stale: f64| {
        app.page("hidden");
        app.sleep(2. * MINUTE);
        let now = app.now();
        let stale = if stale > 0. { ago(now, stale) } else { 0. };
        app.change("status", times(ago(now, occurred), stale));
        let read = app.asked("status");
        app.page("visible");
        app.advance(5.);
        assert_eq!(app.asked("status"), read + 1);
        let stale = app.screen.has("closures-stale").then(|| app.screen.text("closures-stale"));
        (stale, app.screen.text("sync-status"))
    };
    assert_eq!(return_to(7. * 60. + 45., 36. * 60.), (Some("Last full check 2 days ago".into()), synced("8 hours ago")));
    // Leave out the last full check when the status is one, and when it would read the same as the sync
    assert_eq!(return_to(5., 0.), (None, synced("5 minutes ago")));
    assert_eq!(return_to(7. * 60. + 10., 7. * 60. + 20.), (None, synced("7 hours ago")));
}

#[test]
fn each_time_is_a_plain_button_whose_popover_explains_it() {
    let times = json!({ "occurredMs": LAUNCH - 10. * MINUTE, "closuresStaleMs": LAUNCH - 7. * HOUR });
    let mut app = launch([("status", times)]);
    let screen = &mut app.screen;
    let (images, _) = screen.engine.image_and_vector_rows().unwrap();
    for id in ["closures-stale", "sync-status"] {
        let node = screen.find(id);
        let shown = screen.node(node);
        assert_eq!((shown.kind, shown.x), (Kind::Button as u32, 16.), "{id} lines up with the cards' text");
        // Nothing of a button's own shape may move or clip the text
        let (face, _) = screen.scene.row::<ButtonFace>(node).unwrap();
        let plain = (face.style, face.text_align, face.line_break, face.corner_style, face.corner_radius);
        assert_eq!(plain, (1, 1, 2, 6, 0.), "{id}");
        // UIKit uses insets of its own unless the row says that each is the app's
        let insets = (face.inset_top, face.inset_right, face.inset_bottom, face.inset_left);
        assert_eq!((face.flags & 0b1111, insets), (0b1111, (0., 0., 0., 0.)), "{id}");
    }
    assert_eq!(screen.hatch("closures-stale").0, "reflow", "the line moves as Doors & Windows closes above it");
    let stale = screen.find("closures-stale");
    let children = &screen.scene.item(stale).unwrap().children;
    let icon = images.iter().find(|image| children.contains(&image.node)).unwrap();
    assert_eq!((icon.source.as_str(), icon.tint, icon.tint_role), ("clock.arrow.circlepath", None, None), "it takes the text's color");

    for (id, words) in [
        ("full-check-popover", vec!["Last full check", "Your car’s latest update only included the door locks."]),
        ("sync-popover", vec!["Vehicle last synced", "Lexy last checked", "without waking your car."]),
    ] {
        let node = screen.find(id);
        let (dialog, _) = screen.scene.row::<Dialog>(node).unwrap();
        assert_eq!((dialog.kind, dialog.closedby), (3, 2), "{id} is a popover that a tap outside closes");
        let text = screen.text(id);
        assert!(words.iter().all(|words| text.contains(words)) && !text.contains("Unknown time"), "{id}: {text}");
    }
}

/// UIKit measures a scroll view's range with everything inside it, so an alert's or a popover's text would widen it
#[test]
fn no_dialog_sits_in_a_scroll_view() {
    let mut app = launch([]);
    let mut dialogs = 0;
    let mut check = |app: &mut Lexy| {
        let root = app.screen.find("lexy");
        let screen = &app.screen;
        screen.walk(root, &mut |node, above| {
            if screen.scene.row::<Dialog>(node).is_some() {
                dialogs += 1;
                let scroll = above.iter().find(|&&node| screen.node(node).kind == Kind::Scroll as u32);
                assert_eq!(scroll, None, "a dialog in a scroll view: {node}");
            }
        });
    };
    check(&mut app);
    app.press("last-parked");
    check(&mut app);
    app.press("close-map");
    for tab in ["tab-specs", "tab-settings"] {
        app.press(tab);
        check(&mut app);
    }
    for tool in ["/settings/performance", "/settings/login"] {
        app.native("settings-scroll", NativeEvent::ControlChange, tool);
        check(&mut app);
        app.press("back");
    }
    assert!(dialogs > 0);
}

// --- Warnings -------------------------------------------------------------------------------------

/// What a failure looked like in the last launch may no longer hold
#[test]
fn a_failure_kept_from_an_earlier_launch_raises_nothing() {
    let saved = json!({
        "garage": merged(failed_garage(), &json!({ "askedMs": LAUNCH - HOUR })),
        "status": { "status": 503, "error": "Service Unavailable", "askedMs": LAUNCH - HOUR },
    });
    let mut app = open(true, [("savedVehicle", saved), ("garage", failed_garage())], ["liveGarage", "liveStatus"]);
    app.advance(10.);
    app.advance(5. * SECOND);
    assert!(app.screen.has("status-body") && !app.screen.has("garage-error"));
    // The same failure in this launch counts
    app.release("liveGarage");
    app.advance(SECOND);
    assert!(app.screen.has("garage-error"));
}

#[test]
fn an_offline_banner_stays_mounted_and_pushes_the_same_body_down() {
    let mut app = launch([]);
    let body = app.screen.find("status-body");
    let online = app.screen.y("status-body");
    let leaves_with_animation = |app: &mut Lexy, id: &str| {
        let node = app.screen.find(id);
        let (animation, _) = app.screen.scene.row::<KeyframeAnim>(node).unwrap();
        animation.flags & exact_scene::motion::anim_flag::HAS_EXIT != 0
    };

    // Lose the network in use. The banner shows at once, and pushes down the same body, which can then glide.
    app.page("offline");
    let offline = app.screen.find("offline");
    let pushed = app.screen.y("status-body");
    assert_eq!(app.screen.find("status-body"), body);
    assert!(pushed > online);
    assert!(leaves_with_animation(&mut app, "offline"));

    // Open Specs for the first time, where the banner is already up, and go through the tabs and a sheet
    app.press("tab-specs");
    let specs_offline = app.screen.find("specs-offline");
    let specs_body = app.screen.find("specs-body");
    let specs_pushed = app.screen.y("specs-body");
    assert!(leaves_with_animation(&mut app, "specs-offline"));
    for step in ["tab-settings", "tab-status", "tab-specs", "tab-status", "last-parked", "close-map"] {
        app.press(step);
        assert_eq!(app.screen.seek("offline"), Some(offline), "{step}");
        assert_eq!(app.screen.seek("specs-offline"), Some(specs_offline), "{step}");
        assert_eq!((app.screen.y("status-body"), app.screen.y("specs-body")), (pushed, specs_pushed), "{step}");
    }

    app.page("online");
    assert!(!app.screen.has("offline") && !app.screen.has("specs-offline"));
    assert_eq!((app.screen.find("status-body"), app.screen.find("specs-body")), (body, specs_body));
    assert_eq!(app.screen.y("status-body"), online);
    assert!(app.screen.y("specs-body") < specs_pushed);
}

#[test]
fn a_return_without_a_network_gives_it_a_second() {
    let mut app = launch([]);
    let banners = |app: &mut Lexy| (app.screen.has("offline"), app.screen.has("specs-offline"));
    app.press("tab-specs");
    app.press("tab-status");
    let leave_and_return = |app: &mut Lexy| {
        app.page("hidden");
        app.page("visible");
        app.advance(500.);
    };
    app.page("hidden");
    app.page("offline");
    app.advance(10. * SECOND);
    app.page("visible");
    app.advance(500.);
    // A change of tab does not start the second over, and leaving once more does
    app.press("tab-specs");
    app.advance(499.);
    assert_eq!(banners(&mut app), (false, false));
    app.advance(1.);
    assert_eq!(banners(&mut app), (true, true));
    leave_and_return(&mut app);
    leave_and_return(&mut app);
    app.advance(499.);
    assert_eq!(banners(&mut app), (false, false));
    app.advance(1.);
    assert_eq!(banners(&mut app), (true, true));
    app.page("online");
    assert_eq!(banners(&mut app), (false, false));

    // An outage that ends within the second shows nothing, and one that starts within it waits for its end
    app.page("offline");
    leave_and_return(&mut app);
    app.page("online");
    app.advance(500.);
    assert_eq!(banners(&mut app), (false, false));
    leave_and_return(&mut app);
    app.page("offline");
    app.advance(499.);
    assert_eq!(banners(&mut app), (false, false));
    app.advance(1.);
    assert_eq!(banners(&mut app), (true, true));
}

#[test]
fn an_offline_data_state_moves_nothing_between_tabs() {
    let mut app = launch([]);
    app.press("tab-specs");
    app.choose_data_state("offline-empty");
    let shown = |app: &mut Lexy| {
        let ids = ["offline", "specs-offline"].map(|id| app.screen.find(id));
        (ids, ["skeleton", "specs-skeleton"].map(|id| app.screen.y(id)))
    };
    let first = shown(&mut app);
    assert!(app.screen.text("offline").contains("Reconnect to see your vehicle."));
    for tab in ["tab-status", "tab-specs", "tab-status", "tab-settings", "tab-status"] {
        app.press(tab);
        assert_eq!(shown(&mut app), first, "{tab}");
    }
    app.choose_data_state("live");
    assert!(!app.screen.has("offline") && !app.screen.has("specs-offline"));
}

#[test]
fn a_failure_shows_after_a_second_on_each_screen_that_has_it() {
    let mut app = launch([]);
    // Confirm it on Status before Specs has been opened, which then shows it at once
    app.change("garage", failed_garage());
    app.pull("status-scroll");
    app.advance(999.);
    assert!(!app.screen.has("garage-error"));
    app.advance(1.);
    let banner = app.screen.find("garage-error");
    app.press("tab-specs");
    let specs_banner = app.screen.find("specs-garage-error");
    app.press("tab-status");
    assert_eq!((app.screen.find("garage-error"), app.screen.find("specs-garage-error")), (banner, specs_banner));
    app.restore("garage");
    app.pull("status-scroll");
    assert!(!app.screen.has("garage-error") && !app.screen.has("specs-garage-error"), "a recovery shows at once");

    // A failure that clears within a second shows nothing
    app.change("status", failed(503, "Service Unavailable"));
    app.pull("status-scroll");
    app.advance(999.);
    assert!(!app.screen.has("garage-error"));
    app.restore("status");
    app.pull("status-scroll");
    app.advance(500.);
    assert!(!app.screen.has("garage-error"));

    // One that lasts stays through tabs, a sheet and a return to the app
    app.change("status", failed(503, "Service Unavailable"));
    app.pull("status-scroll");
    app.advance(999.);
    assert!(!app.screen.has("garage-error"), "a new failure waits a second of its own");
    app.advance(1.);
    let banner = app.screen.find("garage-error");
    for step in ["tab-specs", "tab-settings", "tab-status", "last-parked", "close-map"] {
        app.press(step);
        assert_eq!(app.screen.seek("garage-error"), Some(banner), "{step}");
        assert!(!app.screen.has("specs-garage-error"), "Specs shows no reading of the status");
    }
    app.page("hidden");
    app.page("visible");
    assert_eq!(app.screen.seek("garage-error"), Some(banner));
}

#[test]
fn only_a_second_in_view_confirms_a_failure() {
    let mut app = launch([]);
    app.change("status", failed(503, "Service Unavailable"));
    app.pull("status-scroll");
    app.advance(500.);
    app.page("hidden");
    app.advance(10. * SECOND);
    app.page("visible");
    app.advance(999.);
    assert!(!app.screen.has("garage-error"));
    app.advance(1.);
    assert!(app.screen.has("garage-error"));
}

#[test]
fn a_refused_session_waits_for_its_own_second() {
    let mut app = launch([]);
    app.change("garage", failed_garage());
    app.pull("status-scroll");
    app.advance(500.);
    // Replace Status's warning halfway. Specs confirms the first one, which says nothing of the newer one.
    app.change("status", failed(401, "Unauthorized"));
    app.pull("status-scroll");
    app.press("tab-specs");
    app.advance(500.);
    let specs = app.screen.find("specs-garage-error");
    assert!(!app.screen.has("session-refused"));
    app.advance(499.);
    assert!(!app.screen.has("session-refused"));
    app.advance(1.);
    let refused = app.screen.find("session-refused");
    for tab in ["tab-status", "tab-settings", "tab-status"] {
        app.press(tab);
        assert_eq!((app.screen.find("session-refused"), app.screen.find("specs-garage-error")), (refused, specs), "{tab}");
    }
    app.restore("garage");
    app.restore("status");
    app.pull("status-scroll");
    assert!(!app.screen.has("session-refused") && !app.screen.has("specs-garage-error"));
}

#[test]
fn a_failed_data_state_confirms_while_settings_is_selected() {
    let mut app = launch([]);
    app.press("tab-specs");
    app.choose_data_state("error-cached");
    app.advance(999.);
    assert!(!app.screen.has("garage-error") && !app.screen.has("specs-garage-error"));
    app.advance(1.);
    let shown = |app: &mut Lexy| (app.screen.find("garage-error"), app.screen.find("specs-garage-error"));
    let first = shown(&mut app);
    for tab in ["tab-status", "tab-specs", "tab-status", "tab-settings", "tab-status"] {
        app.press(tab);
        assert_eq!(shown(&mut app), first, "{tab}");
    }
}
