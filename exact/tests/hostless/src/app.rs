//! The whole app without a device: its Contract on Exact's engine, answered by its own TypeScript on Ibex
use crate::phone::{Fate, Phone};
use crate::support::{App, HOUR, LAUNCH, SECOND};
use exact_scene::NativeEvent;
use serde_json::{json, Value as Json};
use std::cell::{Cell, RefCell};
use std::rc::Rc;

type Lexy = App<Phone>;

fn no_network(request: &Json) -> Json {
    panic!("The demo sent {request}")
}

/// The app signed in to the demo with App Review's account, as a person types it
fn demo() -> Lexy {
    let mut app = App::launch(Phone::new(no_network));
    app.catch_up();
    app.sign_in("demo@example.com", "demo");
    app
}

// --- The demo -----------------------------------------------------------------------------------------

#[test]
fn a_launch_starts_from_what_the_last_one_kept() {
    let mut app = demo();
    assert_eq!(app.screen.text("odometer-value"), "12,482");
    // Hold every read of the next launch, two hours later
    let mut phone = app.backend.relaunched();
    phone.fate = Box::new(|_, payload| if payload.contains(r#""op":"wait""#) { Fate::Held } else { Fate::Answered });
    let mut app = App::launch_at(phone, LAUNCH + 2. * HOUR);
    app.catch_up();
    assert!(app.backend.is_holding() && app.screen.has("status-body"));
    assert_eq!(app.screen.text("odometer-value"), "12,482");
    assert!(app.screen.text("sync-status").contains("Lexy last checked 2 hours ago."));
    app.backend.fate = Box::new(|_, _| Fate::Answered);
    app.backend.release();
    app.settle();
    assert!(app.screen.text("sync-status").contains("Lexy last checked just now."), "{}", app.screen.text("sync-status"));
}

/// With developer mode on, one tap signs in to the demo
#[test]
fn try_demo_opens_a_car_in_memory() {
    let mut app = App::launch(Phone::new(no_network));
    app.catch_up();
    assert!(!app.screen.has("try-demo"));
    app.native("lexy", NativeEvent::Navigate, "/settings?developer=lexy%3A%2F%2Fdeveloper");
    app.catch_up();
    app.press("try-demo");
    app.catch_up();
    assert_eq!(app.screen.text("odometer-value"), "12,482");
}

#[test]
fn a_command_and_a_rename_reach_the_car_and_come_back() {
    let mut app = demo();
    assert_eq!(app.screen.text("lock-label"), "Locked");
    app.press("command-door-unlock");
    app.press("confirm-door-unlock");
    app.advance(5. * SECOND);
    assert_eq!(app.screen.text("lock-label"), "Unlocked");

    app.press("tab-settings");
    app.native("settings-scroll", NativeEvent::ControlChange, "edit-name");
    app.enter("name-input", "Road Trip");
    app.press("save-name");
    app.advance(5. * SECOND);
    let title = app.screen.find("lexy");
    let mut titles = 0;
    let screen = &app.screen;
    screen.walk(title, &mut |node, _| titles += usize::from(screen.own_text(node).as_deref() == Some("Road Trip")));
    assert!(titles > 0, "the car's new name shows nowhere");
}

/// A plain read after a sign-in can miss the car's latest state, so the sign-in ends as a pull does. A change made before
/// that shows until the read after it lands.
#[test]
fn a_climate_change_made_right_after_a_sign_in_survives_its_wake_up() {
    let mut app = demo();
    // Turning the climate off disables the defrost buttons
    assert!(!app.screen.is_disabled("defrost-front"));
    app.native("climate-switch", NativeEvent::ControlChange, "false");
    for _ in 0..3 {
        assert!(app.screen.is_disabled("defrost-front"), "an older reading shows over the change");
        app.advance(5. * SECOND);
    }
}

// --- Login Flow ------------------------------------------------------------------------------------------

/// Developer Tools plays the sign-in against a tree of its own, which never touches the session
#[test]
fn login_flow_plays_each_outcome_of_a_sign_in() {
    let mut app = demo();
    app.press("tab-settings");
    app.native("settings-scroll", NativeEvent::ControlChange, "/settings/login");
    let session = app.backend.keychain.clone();
    let sign_in = |app: &mut Lexy| {
        app.enter("email", "driver@example.com");
        app.enter("password", "secret");
        app.press("sign-in-button");
        app.advance(1.);
    };
    let play = |app: &mut Lexy, scenario: &str| {
        app.press("scenario");
        app.press(&format!("scenario-{scenario}"));
        app.advance(1.);
        sign_in(app);
    };

    // Choose a method, go back for another one, ask for a new code, and enter it
    sign_in(&mut app);
    app.press("method-1");
    assert!(app.screen.has("code"));
    app.press("back");
    app.advance(1.);
    assert!(!app.screen.has("code") && !app.screen.is_disabled("method-1"));
    app.press("method-1");
    app.press("resend");
    assert_eq!(app.screen.text("sign-in-info"), "Lexus sent a new code.");
    app.enter("code", "123456");
    app.press("verify-button");
    app.advance(1.);
    assert!(app.screen.has("preview-done"));
    app.press("run-again");
    app.advance(1.);
    sign_in(&mut app);
    assert!(app.screen.has("method-1") && !app.screen.has("preview-done"));

    // Without a choice of methods, a code alone
    play(&mut app, "success-single");
    assert!(app.screen.has("code") && !app.screen.has("sign-in-info"));

    // After a refusal, the same step can be answered again at once
    play(&mut app, "wrong-password");
    assert!(app.screen.text("sign-in-error").contains("Lexus didn’t accept that email and password."));
    assert!(!app.screen.is_disabled("sign-in-button") && !app.screen.is_disabled("email"));
    assert!(!app.screen.has("sign-in-button-spinner"));
    play(&mut app, "wrong-code");
    app.press("method-0");
    app.enter("code", "123456");
    app.press("verify-button");
    assert!(app.screen.text("sign-in-error").contains("Lexus didn’t accept that code."));
    assert!(!app.screen.is_disabled("verify-button") && !app.screen.is_disabled("code"));
    assert!(!app.screen.has("verify-button-spinner"));
    play(&mut app, "network-error");
    assert!(app.screen.text("sign-in-error").contains("Couldn’t connect to Lexus."));

    // Leave by a tab
    app.press("tab-status");
    app.advance(1.);
    assert!(app.screen.has("status-body"));
    assert_eq!(app.backend.keychain, session);
}

// --- The session log ---------------------------------------------------------------------------------------

/// A source logs without waiting for it, and Exact drops its script as it answers
#[test]
fn what_a_source_leaves_running_still_lands() {
    let mut app = App::launch(Phone::new(no_network));
    app.catch_up();
    assert_eq!(app.backend.log(), ["no saved session"]);
    app.sign_in("demo@example.com", "demo");
    app.press("tab-settings");
    app.native("settings-scroll", NativeEvent::ControlChange, "confirm-sign-out");
    app.catch_up();
    assert_eq!(app.backend.log()[..2], ["signed out", "signed in"]);
}

// --- A Lexus session ----------------------------------------------------------------------------------------

/// Lexus for one account with one car. As the real one does, it answers a renewal with a new refresh token and takes
/// each only once.
#[derive(Default)]
struct Lexus {
    /// The number of the latest access and refresh tokens
    issued: u32,
    /// The oldest access token that the API still takes
    accepted: u32,
}

impl Lexus {
    fn answer(&mut self, request: &Json) -> Json {
        let (url, body) = (request["url"].as_str().unwrap(), request["body"].as_str().unwrap_or_default());
        let reply = |status: u16, body: Json| json!({ "status": status, "headers": {}, "body": body.to_string() });
        // Reports go to Lexy's own server
        if url.starts_with("https://lexy-") {
            return reply(503, json!({}));
        }
        if url.ends_with("/access_token") {
            if !body.contains(&format!("refresh_token=refresh-{}&", self.issued)) {
                return reply(400, json!({ "error": "invalid_grant" }));
            }
            self.issued += 1;
            let (access, refresh) = (format!("access-{}", self.issued), format!("refresh-{}", self.issued));
            return reply(200, json!({ "access_token": access, "refresh_token": refresh, "token_type": "Bearer", "expires_in": 3600 }));
        }
        let token = request["headers"].as_array().unwrap().iter().find(|header| header[0] == "authorization");
        let token: u32 = token.unwrap()[1].as_str().unwrap().strip_prefix("Bearer access-").unwrap().parse().unwrap();
        if token < self.accepted {
            return reply(403, json!({ "message": "Forbidden" }));
        }
        match url.rsplit('/').next().unwrap() {
            "guid" => reply(200, json!({ "payload": [{ "vin": "VIN1", "modelName": "IS 350" }] })),
            "status" => reply(200, json!({ "payload": { "status": {
                "occurrenceDate": "2027-01-15T08:00:00Z", "vehicleStatus": [],
                "telemetry": { "fugage": { "value": 62 }, "rage": { "value": 214, "unit": "Mile" }, "odo": { "value": 12482, "unit": "Mile" } },
            } } })),
            _ => reply(503, json!({})),
        }
    }
}

/// A phone whose session's access token has expired
fn expired() -> (Phone, Rc<RefCell<Lexus>>) {
    let lexus = Rc::new(RefCell::new(Lexus { issued: 0, accepted: 1 }));
    let server = lexus.clone();
    let mut phone = Phone::new(move |request| server.borrow_mut().answer(request));
    let session = json!({ "accessToken": "access-0", "refreshToken": "refresh-0", "idToken": "e30.eyJleHRlbnNpb25fdG1zZ3VpZCI6ImRyaXZlciJ9.test" });
    phone.keychain.insert("lexy.lexus".into(), session.to_string());
    (phone, lexus)
}

fn is_renewal(payload: &str) -> bool {
    payload.contains("/access_token")
}

/// Exact drops a read that another replaces, while Lexus has already spent the refresh token that the read sent
#[test]
fn a_read_replaced_during_its_renewal_keeps_the_session() {
    let (mut phone, lexus) = expired();
    phone.fate = Box::new(|_, payload| if is_renewal(payload) { Fate::Held } else { Fate::Answered });
    let mut app = App::launch(phone);
    app.catch_up();
    assert!(app.backend.is_holding());
    app.pull("status-scroll");
    app.backend.fate = Box::new(|_, _| Fate::Answered);
    app.backend.release();
    app.settle();
    app.catch_up();
    assert!(app.screen.has("status-body"), "Lexy signed the person out");
    let refresh = format!("refresh-{}", lexus.borrow().issued);
    assert!(app.backend.keychain["lexy.lexus"].contains(&refresh), "{refresh} is lost: {}", app.backend.keychain["lexy.lexus"]);
}

#[test]
fn a_session_that_lexus_ends_returns_to_the_sign_in_and_says_why() {
    let (phone, lexus) = expired();
    lexus.borrow_mut().issued = 7;
    let mut app = App::launch(phone);
    app.catch_up();
    assert!(app.screen.text("sign-in-error").contains("Your saved Lexus session expired."));
    assert!(!app.screen.has("status-body"));
}

// --- A device that refuses ------------------------------------------------------------------------------------

/// Nobody can read the session between a restart of the device and its first unlock, when iOS can start the app already
#[test]
fn a_launch_that_cannot_read_the_session_tries_again_while_the_app_shows() {
    let (mut phone, _) = expired();
    let reads = Rc::new(Cell::new(0));
    let count = reads.clone();
    phone.fate = Box::new(move |operation, name| {
        count.set(count.get() + usize::from((operation, name) == ("secret.read", "lexy.lexus")));
        if operation == "secret.read" { Fate::Refused("The Keychain is locked.") } else { Fate::Answered }
    });
    let mut app = App::launch(phone);
    app.page("hidden");
    app.advance(5. * SECOND);
    let read = reads.get();
    // Advance well past the 1 s rereadAccount timer while hidden without spinning through 720 5-second ticks
    app.advance(2. * crate::support::MINUTE);
    assert_eq!(reads.get(), read);
    app.page("visible");
    app.advance(5. * SECOND);
    assert!(reads.get() > read);
    assert!(!app.screen.has("sign-in-button") && !app.screen.has("status-body"));
    app.backend.fate = Box::new(|_, _| Fate::Answered);
    app.advance(5. * SECOND);
    app.catch_up();
    assert!(app.screen.has("status-body"));
}

#[test]
fn a_sign_in_that_the_keychain_refuses_says_so_and_can_be_tried_again() {
    let mut phone = Phone::new(no_network);
    phone.fate = Box::new(|operation, payload| match operation {
        "secret.set" if payload.contains("lexy.demo.session") => Fate::Refused("The Keychain is locked."),
        _ => Fate::Answered,
    });
    let mut app = App::launch(phone);
    app.catch_up();
    app.sign_in("demo@example.com", "demo");
    assert!(app.screen.has("sign-in-error"), "Lexy says nothing of a session that it could not keep");
    assert!(!app.screen.is_disabled("sign-in-button") && !app.screen.has("sign-in-button-spinner"));
    app.backend.fate = Box::new(|_, _| Fate::Answered);
    app.press("sign-in-button");
    app.catch_up();
    assert!(app.screen.has("status-body"));
}
