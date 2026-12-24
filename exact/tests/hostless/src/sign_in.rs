//! The way through Lexus's sign-in tree: an email and a password, then perhaps a delivery method and a code
use crate::fakes::{launch, launch_signed_out, open, step, tree, Lexy};
use crate::support::merged;
use exact_core_engine::HostCommand;
use exact_scene::NativeEvent;
use serde_json::{json, Value as Json};

const EMAIL: &str = "driver@example.com";

/// The app after a sign-in's email and password. Lexus then asks for a code, sent by one of `methods` if there are any.
fn sign_in_with(methods: &'static [&'static str]) -> Lexy {
    let mut app = signed_out_with(methods);
    app.sign_in(EMAIL, "secret");
    app
}

fn signed_out_with(methods: &'static [&'static str]) -> Lexy {
    let mut app = launch_signed_out();
    app.script("authAnswer", move |args| match args[3].as_str().unwrap() {
        "NameCallback" => step(args, "PasswordCallback"),
        "PasswordCallback" if methods.is_empty() => code(args),
        "PasswordCallback" => choices(args, methods),
        _ => merged(step(args, "SuccessCallback"), &json!({ "done": true })),
    });
    app.script("authChoose", code);
    app
}

fn code(args: &[Json]) -> Json {
    merged(step(args, "TextInputCallback"), &json!({ "asksCode": true, "prompts": ["Enter the verification code"] }))
}

fn choices(args: &[Json], methods: &[&str]) -> Json {
    merged(step(args, "ChoiceCallback"), &json!({ "prompts": ["How would you like to receive your code?"], "choices": methods }))
}

fn error(app: &mut Lexy) -> String {
    assert!(app.screen.has("sign-in-error"), "nothing says what went wrong");
    app.screen.text("sign-in-error")
}

#[test]
fn a_method_and_a_code_open_the_tabs_and_empty_the_form() {
    let mut app = sign_in_with(&["Email", "Text message"]);
    assert!(!app.screen.has("code"));
    app.press("method-1");
    app.catch_up();
    assert_eq!(app.last_args("authChoose")[3], 1.);
    assert!(app.screen.is_disabled("verify-button"));
    app.enter("code", " 123456 ");
    app.press("verify-button");
    app.catch_up();
    assert_eq!(app.last_args("authAnswer")[4], "123456");
    assert!(app.screen.has("status-body"));
    // Lexus ends the session, and the next person finds nothing of this one
    app.change("session", json!({ "signedIn": false, "status": 401, "error": "The provider ended the session." }));
    app.pull("status-scroll");
    app.catch_up();
    assert!(app.screen.is_disabled("sign-in-button") && !app.screen.has("code"));
    app.enter("email", "another@example.com");
    assert!(app.screen.is_disabled("sign-in-button"), "the last password is still in its field");
}

/// Lexus answers these by the step that they refuse, and the person needs to know what to do about it
#[test]
fn each_refusal_says_what_to_do_next_and_leaves_the_step_ready() {
    let refused = |status: u16| move |args: &[Json]| json!({ "attempt": args[0], "ok": false, "status": status });
    let mut app = launch_signed_out();
    app.enter("email", EMAIL);
    app.enter("password", "secret");
    for (status, words) in [
        (0, "Couldn’t connect to Lexus. Check Wi-Fi or cellular service, then tap Sign In again."),
        (429, "Lexus is limiting sign-in attempts (HTTP 429). Wait a few minutes, then tap Sign In again."),
        (504, "The sign-in request timed out (HTTP 504). Check your connection, then tap Sign In again."),
        (503, "The Lexus sign-in service had a problem (HTTP 503). Wait a moment, then tap Sign In again."),
        (404, "Lexus couldn’t process the request (HTTP 404). Wait a moment, then tap Sign In again."),
        (401, "Lexus didn’t accept that email and password."),
        (200, "Lexy couldn’t read the next sign-in step from Lexus."),
    ] {
        app.script("authStart", refused(status));
        app.press("sign-in-button");
        assert!(error(&mut app).contains(words), "{status}: {}", error(&mut app));
        assert!(!app.screen.is_disabled("sign-in-button") && !app.screen.has("sign-in-button-spinner"), "{status}");
    }

    let mut app = sign_in_with(&["Email", "Text message"]);
    app.script("authChoose", refused(403));
    app.press("method-0");
    assert!(error(&mut app).contains("Lexus couldn’t send a code that way. Try another method"));
    assert!(!app.screen.is_disabled("method-1") && !app.screen.has("method-actions-spinner"));
    app.script("authChoose", code);
    app.press("method-1");
    app.catch_up();
    app.enter("code", "000000");
    app.script("authAnswer", refused(401));
    app.press("verify-button");
    assert!(error(&mut app).contains("Lexus didn’t accept that code."));
    assert!(!app.screen.is_disabled("verify-button") && !app.screen.is_disabled("code"));
    app.script("authStart", refused(403));
    app.press("resend");
    assert!(error(&mut app).contains("Lexus declined the new code request. Wait a few minutes, then tap Resend Code."));
    assert!(app.screen.is_disabled("code"), "a code could go to the tree that the request gave up");
    assert!(!app.screen.is_disabled("resend"));
}

/// It would cover what comes next
#[test]
fn a_request_puts_the_keyboard_away_and_so_does_leaving() {
    let ask = |app: &mut Lexy, button: &str, step: &'static str| {
        app.hold(step);
        app.screen.commands.clear();
        app.press(button);
        assert_eq!(app.screen.commands, [HostCommand::Blur], "{button}");
        app.release(step);
        app.catch_up();
    };
    let mut app = signed_out_with(&[]);
    app.enter("email", EMAIL);
    app.enter("password", "secret");
    ask(&mut app, "sign-in-button", "started");
    ask(&mut app, "resend", "started");
    app.enter("code", "123456");
    ask(&mut app, "verify-button", "verified");
    let mut app = open(false, [("developerMode", json!({ "on": true }))], []);
    app.catch_up();
    ask(&mut app, "try-demo", "demoSet");

    let mut app = login_flow();
    app.screen.commands.clear();
    app.press("back");
    app.catch_up();
    assert_eq!(app.screen.commands, [HostCommand::Blur]);
}

/// It stands below them, so that a second press meets the same button
#[test]
fn what_went_wrong_moves_no_field_and_no_button() {
    let refused = |args: &[Json]| json!({ "attempt": args[0], "ok": false, "status": 401 });
    let mut app = signed_out_with(&["Email", "Text message"]);
    let stays = |app: &mut Lexy, ids: &[&str], source: &'static str, press: &str| {
        let places = |app: &mut Lexy| ids.iter().map(|id| app.screen.place(id)).collect::<Vec<_>>();
        let before = places(app);
        app.script(source, refused);
        app.press(press);
        assert!(app.screen.place("sign-in-error").1 > before.last().unwrap().1);
        assert_eq!(places(app), before, "{press}");
    };
    app.enter("email", EMAIL);
    app.enter("password", "secret");
    stays(&mut app, &["email", "password", "sign-in-button"], "authStart", "sign-in-button");
    let mut app = sign_in_with(&["Email", "Text message"]);
    stays(&mut app, &["method-0", "method-1"], "authChoose", "method-0");
    let mut app = sign_in_with(&[]);
    app.enter("code", "123456");
    stays(&mut app, &["code", "resend", "verify-button"], "authAnswer", "verify-button");
}

#[test]
fn a_session_that_cannot_be_opened_starts_the_sign_in_over() {
    let mut app = launch_signed_out();
    app.script("authFinish", |args| json!({ "attempt": args[0], "ok": false, "status": 500 }));
    app.sign_in(EMAIL, "secret");
    assert!(error(&mut app).contains("The Lexus sign-in service had a problem (HTTP 500)."));
    assert!(!app.screen.is_disabled("sign-in-button"), "the email and the password are still in their fields");
}

/// The step that was asked may be spent, so nothing of the tree is left to go on with
#[test]
fn a_step_that_fails_without_an_answer_starts_the_sign_in_over() {
    let steps = [
        ("demoSet", "useDemo"), ("started", "authStart"), ("named", "authAnswer"), ("passed", "authAnswer"),
        ("chose", "authChoose"), ("verified", "authAnswer"), ("finished", "authFinish"),
    ];
    for (step, source) in steps {
        let mut app = signed_out_with(&["Email", "Text message"]);
        app.hold(step);
        app.sign_in(if step == "demoSet" { "demo@example.com" } else { EMAIL }, "secret");
        if app.waiting(step) == 0 {
            app.press("method-0");
            app.catch_up();
        }
        if app.waiting(step) == 0 {
            app.enter("code", "123456");
            app.press("verify-button");
            app.catch_up();
        }
        app.fail(source);
        app.release(step);
        app.catch_up();
        assert_eq!(error(&mut app), "Lexy couldn’t save your sign-in on this device. Unlock the device, then tap Sign In again.", "{step}");
        assert!(!app.screen.has("code") && !app.screen.has("sign-in-button-spinner"), "{step}");
        app.press("sign-in-button");
        app.catch_up();
        assert!(app.screen.has("method-0"), "{step}");
    }

    // One that the person has left behind says nothing
    let mut app = sign_in_with(&["Email", "Text message"]);
    app.hold("chose");
    app.fail("authChoose");
    app.press("method-0");
    app.press("auth-back");
    app.catch_up();
    app.release("chose");
    assert!(!app.screen.has("sign-in-error"));
}

/// Lexus has opened the session, whatever the person does meanwhile
#[test]
fn a_session_that_opens_behind_a_back_is_entered_like_any_other() {
    let mut app = sign_in_with(&[]);
    app.enter("code", "123456");
    app.hold("finished");
    app.press("verify-button");
    app.catch_up();
    app.press("auth-back");
    app.catch_up();
    app.release("finished");
    app.catch_up();
    assert!(app.screen.has("status-body"));
    assert_eq!(app.asked("prime"), 1, "nothing asked the car to report");
    // Lexus ends the session, and the next person finds nothing of this one
    app.change("session", json!({ "signedIn": false, "status": 401, "error": "The provider ended the session." }));
    app.pull("status-scroll");
    app.catch_up();
    app.enter("email", "another@example.com");
    assert!(app.screen.is_disabled("sign-in-button"), "the last password is still in its field");
}

/// Lexus answers it with a list of no methods
#[test]
fn an_unknown_account_reads_as_a_wrong_email() {
    let mut app = sign_in_with(&[""]);
    app.script("authAnswer", |args| if args[3] == "NameCallback" { step(args, "PasswordCallback") } else { choices(args, &[]) });
    app.press("auth-back");
    app.catch_up();
    app.press("sign-in-button");
    assert!(error(&mut app).contains("Lexus didn’t accept that email and password."));
}

/// Lexus may list the methods in another order the next time
#[test]
fn resend_finds_the_method_by_its_label() {
    let mut app = sign_in_with(&["Email", "Text message"]);
    app.press("method-1");
    app.catch_up();
    let answer = |methods: &'static [&'static str]| move |args: &[Json]| match args[3].as_str().unwrap() {
        "NameCallback" => step(args, "PasswordCallback"),
        _ => choices(args, methods),
    };
    app.script("authAnswer", answer(&["Phone call", "Text message", "Email"]));
    app.press("resend");
    assert_eq!(app.last_args("authChoose")[2..], [json!(tree(2.)), json!(1.)]);
    assert_eq!(app.screen.text("sign-in-info"), "Lexus sent a new code.");
    app.script("authAnswer", answer(&["Text message", "Email"]));
    app.press("resend");
    assert_eq!(app.last_args("authChoose")[3], 0.);

    // Ask again when it is gone
    let chosen = app.asked("authChoose");
    app.script("authAnswer", answer(&["Email", "Phone call"]));
    app.press("resend");
    app.catch_up();
    assert_eq!(app.asked("authChoose"), chosen);
    assert!(app.screen.has("method-1") && !app.screen.is_disabled("method-1"));
}

/// Nor does the answer to a step that Back has given up
#[test]
fn a_late_answer_to_a_step_that_was_left_moves_nothing() {
    for step in ["chose", "verified"] {
        let mut app = sign_in_with(&["Email", "Text message"]);
        if step == "verified" {
            app.press("method-0");
            app.catch_up();
            app.enter("code", "123456");
        }
        app.hold(step);
        app.press(if step == "verified" { "verify-button" } else { "method-0" });
        app.press("auth-back");
        app.catch_up();
        if step == "chose" {
            assert!(app.screen.has("email"), "{step}");
        }
        let (shown, finished) = (app.screen.texts("lexy"), app.asked("authFinish"));
        app.release(step);
        app.catch_up();
        assert_eq!((app.screen.texts("lexy"), app.asked("authFinish")), (shown, finished), "{step}");
    }
}

/// Lexus may ask for the email again in place of the next step
#[test]
fn a_step_out_of_turn_starts_the_sign_in_over_and_says_so() {
    for after_code in [false, true] {
        let mut app = signed_out_with(&[]);
        app.script("authAnswer", move |args| match args[3].as_str().unwrap() {
            "NameCallback" => step(args, "PasswordCallback"),
            "PasswordCallback" if after_code => code(args),
            _ => step(args, "NameCallback"),
        });
        app.sign_in(EMAIL, "secret");
        if after_code {
            app.enter("code", "123456");
            app.press("verify-button");
            app.catch_up();
        }
        assert!(error(&mut app).contains("Lexy couldn’t read the next sign-in step from Lexus."), "{}", error(&mut app));
        assert!(!app.screen.is_disabled("sign-in-button") && !app.screen.has("code"));
    }
}

/// Return is enabled as soon as the field holds a space
#[test]
fn a_blank_code_goes_nowhere() {
    let mut app = sign_in_with(&[]);
    let answered = app.asked("authAnswer");
    app.enter("code", "  ");
    app.submit("code");
    assert_eq!(error(&mut app), "Enter the code Lexus sent you.");
    assert_eq!(app.asked("authAnswer"), answered);
}

#[test]
fn lexus_can_ask_for_another_code() {
    let mut app = sign_in_with(&[]);
    app.enter("code", "123456");
    app.script("authAnswer", code);
    app.press("verify-button");
    assert_eq!(app.screen.text("sign-in-info"), "Lexus requested another code. Enter the latest code you received.");
    assert!(app.screen.is_disabled("verify-button"), "the last code is still in the field");
}

/// The old tree has already sent a code by the first method, so another one needs a tree of its own
#[test]
fn back_from_the_code_asks_for_the_methods_again() {
    let mut app = sign_in_with(&["Email", "Text message"]);
    app.press("method-0");
    app.catch_up();
    app.enter("code", "123456");
    app.press("auth-back");
    app.catch_up();
    assert_eq!(app.asked("authStart"), 2);
    assert!(!app.screen.is_disabled("method-1") && !app.screen.has("code"));
    app.press("method-1");
    app.catch_up();
    assert_eq!(app.last_args("authChoose")[2], tree(2.));
    assert!(app.screen.is_disabled("verify-button"), "the first code is still in the field");

    // Back from the methods ends it
    app.press("auth-back");
    app.catch_up();
    app.press("auth-back");
    app.catch_up();
    assert!(!app.screen.is_disabled("sign-in-button"));
    assert!(!app.screen.has("method-1"));
}

fn login_flow() -> Lexy {
    let mut app = launch([]);
    app.press("tab-settings");
    app.native("settings-scroll", NativeEvent::ControlChange, "/settings/login");
    app
}

fn press_sign_in(app: &mut Lexy) {
    app.enter("email", EMAIL);
    app.enter("password", "secret");
    app.press("sign-in-button");
}

/// Leaving a sign-in, as for another of Login Flow's scenarios, does not stop a request that is on its way
#[test]
fn a_reply_to_a_sign_in_that_was_left_moves_nothing() {
    for step in ["named", "passed"] {
        let mut app = login_flow();
        app.hold(step);
        press_sign_in(&mut app);
        app.press("scenario");
        app.press("scenario-success-single");
        app.catch_up();
        app.hold("started");
        press_sign_in(&mut app);
        let went_on = |app: &Lexy| (app.asked("authAnswer"), app.asked("authFinish"));
        let before = went_on(&app);
        app.release(step);
        assert_eq!(went_on(&app), before, "{step}: the first sign-in went on");
        assert!(app.screen.has("sign-in-button-spinner") && !app.screen.has("sign-in-error"), "{step}");
    }
}

/// It opens no session, and may come after the person has moved on
#[test]
fn the_last_reply_of_a_scenario_that_was_left_moves_nothing() {
    let mut app = login_flow();
    app.hold("finished");
    press_sign_in(&mut app);
    app.press("scenario");
    app.press("scenario-success-multi");
    app.catch_up();
    app.release("finished");
    assert!(app.screen.has("sign-in-button") && !app.screen.has("preview-done"));
    app.hold("finished");
    press_sign_in(&mut app);
    app.press("tab-status");
    app.catch_up();
    let read = app.asked("garage");
    app.release("finished");
    app.catch_up();
    assert!(app.screen.has("status-body"));
    assert_eq!(app.asked("garage"), read, "the app started over as after a sign-in");
}

/// However the person leaves Login Flow, the next sign-in is a real one
#[test]
fn login_flow_ends_where_the_person_leaves_it() {
    let developer = "/settings?developer=lexy%3A%2F%2Fdeveloper";
    for leave in ["back", "tab-status", developer] {
        let mut app = login_flow();
        assert!(app.screen.has("preview-banner"));
        if leave == developer {
            app.native("lexy", NativeEvent::Navigate, leave);
        } else {
            app.press(leave);
        }
        app.catch_up();
        assert!(!app.screen.has("sign-in"), "{leave}");
        app.sign_out();
        app.catch_up();
        app.sign_in(EMAIL, "secret");
        assert_eq!(app.last_args("authStart")[1], "", "{leave}");
    }
}

/// The saved flag decides which server hears the credentials, so it changes before they go out
#[test]
fn the_review_account_turns_the_demo_on_first_and_any_other_turns_it_off() {
    let sources = ["useDemo", "authStart"];
    let mut app = launch_signed_out();
    app.sign_in(" Demo@Example.com ", "demo");
    assert_eq!(app.order(&sources), sources);
    assert_eq!(app.last_args("useDemo"), [json!(true)]);
    let mut app = launch_signed_out();
    app.sign_in(EMAIL, "secret");
    assert_eq!(app.order(&sources), ["authStart"]);
    let mut app = open(false, [("session", json!({ "demo": true }))], []);
    app.catch_up();
    app.sign_in(EMAIL, "secret");
    assert_eq!(app.last_args("useDemo"), [json!(false)]);
}

/// Each tab has the sign-in's screens on its stack, and only one of them may take the keyboard
#[test]
fn the_sign_in_shows_in_the_selected_tab_alone() {
    let mut app = launch([]);
    app.press("tab-specs");
    app.sign_out();
    app.catch_up();
    let root = app.screen.find("lexy");
    let mut fields = 0;
    let screen = &app.screen;
    screen.walk(root, &mut |node, _| fields += usize::from(screen.node(node).kind == exact_scene::Kind::Field as u32));
    assert_eq!(fields, 2, "the email's and the password's");
}
