//! The app's TypeScript on Ibex, one source after another. A JavaScript feature or global that Ibex lacks fails here
//! before it fails on a device.
use crate::phone::{Fate, Phone};
use crate::support::{source, APP, HOUR, LAUNCH, SECOND};
use exact_js_value::Shape;
use serde_json::{json, Value as Json};

const DEMO: &str = "lexy.demo.session";
const OFFLINE: &str = "The Internet connection appears to be offline.";

fn no_network(request: &Json) -> Json {
    panic!("The demo sent {request}")
}

fn reply(status: u16, body: Json) -> Json {
    json!({ "status": status, "headers": {}, "body": body.to_string() })
}

/// A phone that is signed in to the demo
fn demo_phone() -> Phone {
    let mut phone = Phone::new(no_network);
    phone.keychain.insert("lexy.demo".into(), "1".into());
    let mut step = phone.call("authStart", json!([1, ""]), LAUNCH).unwrap();
    for (kind, answer) in [("NameCallback", "driver@example.com"), ("PasswordCallback", "secret")] {
        assert_eq!(step["ok"], true, "{step}");
        step = phone.call("authAnswer", json!([1, "", step["raw"], kind, answer]), LAUNCH).unwrap();
    }
    assert_eq!(step["done"], true, "{step}");
    phone
}

fn finish(phone: &mut Phone) -> Result<Json, String> {
    phone.call("authFinish", json!([1, "", LAUNCH]), LAUNCH)
}

fn garage(phone: &mut Phone, at: f64) -> Json {
    phone.call("garage", json!([true, 1, at]), at).unwrap()
}

#[test]
fn the_demo_s_session_and_car_live_across_calls() {
    let mut phone = demo_phone();
    assert_eq!(finish(&mut phone).unwrap()["ok"], true);
    assert_eq!(finish(&mut phone).unwrap()["ok"], false, "a tree's token is used once");

    let car = garage(&mut phone, LAUNCH + 5. * SECOND)["car"].clone();
    let at = LAUNCH + 6. * SECOND;
    let read = json!(["", car, 1, at]);
    let climate = phone.call("climate", read.clone(), at).unwrap();
    let change = json!([car, climate["raw"], true, 75, true, false, at]);
    assert_eq!(phone.call("setClimate", change, at).unwrap()["ok"], true);
    let changed = phone.call("climate", read, at).unwrap();
    assert_eq!((&changed["temperature"], &changed["frontEnabled"]), (&json!(75.), &json!(true)));

    let session = phone.keychain[DEMO].clone();
    assert_eq!(garage(&mut phone, LAUNCH + HOUR + 5. * SECOND)["ok"], true);
    assert_ne!(phone.keychain[DEMO], session, "an expired token is renewed");
}

#[test]
fn every_source_answers() {
    for signed_in in [false, true] {
        let mut phone = if signed_in { demo_phone() } else { Phone::new(no_network) };
        if signed_in {
            finish(&mut phone).unwrap();
        }
        // Reports go to Lexy's own server, also in the demo
        phone.lexus = Box::new(|_| reply(503, json!({})));
        let garage = garage(&mut phone, LAUNCH);
        let Shape::Record(fields) = source(&APP, "garage").result else { panic!("the garage is a record") };
        let (_, car) = fields.iter().find(|(name, _)| name == "car").unwrap();
        // Signing out would leave the rest signed out
        for name in phone.source_names().into_iter().filter(|name| name != "signOut").chain(["signOut".into()]) {
            let args = source(&APP, &name).params.iter().map(|shape| match shape {
                Shape::Number => json!(LAUNCH),
                Shape::Bool => json!(true),
                Shape::String => json!("settings"),
                shape if shape == car => garage["car"].clone(),
                _ => Json::Null,
            }).collect();
            phone.call(&name, args, LAUNCH).unwrap_or_else(|e| panic!("{name}: {e}"));
        }
    }
}

#[test]
fn the_identity_host_s_cookies_stay_with_one_sign_in() {
    let step = json!({ "callbacks": [{ "type": "NameCallback", "input": [{ "name": "answer", "value": "" }] }] });
    let mut phone = Phone::new(move |_| json!({ "status": 200, "headers": { "set-cookie": "route=test; HttpOnly" }, "body": step.to_string() }));
    let first = phone.call("authStart", json!([1, ""]), LAUNCH).unwrap();
    phone.call("authAnswer", json!([1, "", first["raw"], "NameCallback", "driver@example.com"]), LAUNCH).unwrap();
    phone.call("authStart", json!([2, ""]), LAUNCH).unwrap();
    let cookies: Vec<_> = phone.sent.iter().map(|request| header(request, "cookie")).collect();
    assert_eq!(cookies, [None, Some("route=test".into()), None]);
}

/// Only what the device refuses changes: the next call starts from what the last one kept
#[test]
fn a_request_that_the_device_fails_ends_the_call_and_its_turn() {
    let mut phone = lexus_phone();
    phone.fate = Box::new(|operation, _| if operation == "lexy.http" { Fate::Refused(OFFLINE) } else { Fate::Answered });
    let failed = garage(&mut phone, LAUNCH);
    assert_eq!((&failed["ok"], &failed["status"]), (&json!(false), &json!(0.)));
    assert!(failed["error"].as_str().unwrap().starts_with("Couldn’t reach Lexus"), "{failed}");

    let mut phone = demo_phone();
    phone.fate = Box::new(|operation, payload| match operation {
        "secret.set" if payload.contains(DEMO) => Fate::Refused("The Keychain is locked."),
        _ => Fate::Answered,
    });
    assert!(finish(&mut phone).unwrap_err().contains("The Keychain is locked."));
    phone.fate = Box::new(|_, _| Fate::Answered);
    assert_eq!(phone.call("session", json!([LAUNCH]), LAUNCH).unwrap()["signedIn"], false);
}

/// The host's records reach the script by the names of their fields
#[test]
fn an_unreadable_keychain_item_fails_only_what_needs_it() {
    let mut phone = lexus_phone();
    phone.fate = Box::new(|operation, name| match (operation, name) {
        ("secret.read", "lexy.maps") => Fate::Refused("lexy.maps is unreadable"),
        _ => Fate::Answered,
    });
    assert!(phone.call("mapsApp", json!([1]), LAUNCH).unwrap_err().contains("lexy.maps is unreadable"));
    assert_eq!(phone.call("session", json!([LAUNCH]), LAUNCH).unwrap()["signedIn"], true);
}

// --- The vehicle's reads ---------------------------------------------------------------------------

#[test]
fn the_first_reads_go_out_in_one_group() {
    let requests = first_reads(None);
    let first = &requests[1];
    assert_eq!(header(first, "authorization").as_deref(), Some("Bearer test"));
    for (name, value) in [("vin", "VIN1"), ("x-guid", "driver"), ("x-generation", "G1"), ("generation", "G1")] {
        assert_eq!(header(first, name).as_deref(), Some(value), "{name}");
    }
    let others: Vec<_> = first["start"].as_array().unwrap().iter().map(|read| path(read)).collect();
    assert_eq!(others, ["/tires/pressure", "/climate-settings", "/engine-status", "/vehicle-spec", "/vehicle-subscriptions"]);
    assert!(!first["start"].to_string().contains("Bearer"), "the host adds the token to the rest");
    for claim in &requests[2..7] {
        assert_eq!((&claim["group"], &claim["start"]), (&first["group"], &json!([])));
    }
    assert_eq!(requests.len(), 8);
    assert_eq!(requests[7]["group"], Json::Null, "a reply is claimed once");
}

#[test]
fn a_wake_up_drops_the_replies_that_it_outdates() {
    let requests = first_reads(Some(true));
    assert_eq!([path(&requests[2]), path(&requests[3])], ["/refresh-status", "/guid"]);
    let after = &requests[4]["group"];
    assert_ne!(&requests[1]["group"], after);
    let groups: Vec<_> = requests[4..].iter().map(|request| (path(request), &request["group"] == after)).collect();
    let expected = [("/tires/pressure", true), ("/climate-settings", true), ("/engine-status", true), ("/vehicle-spec", false), ("/vehicle-subscriptions", false), ("/status", true)];
    assert_eq!(groups, expected.map(|(path, is_grouped)| (path.to_owned(), is_grouped)));

    // A lock's poll reads neither the climate settings nor the engine's state again
    let lock = first_reads(Some(false));
    let grouped: Vec<_> = lock[4].as_object().unwrap()["start"].as_array().unwrap().iter().map(path).collect();
    assert_eq!(grouped, ["/status"]);
    assert_eq!((path(&lock[5]), &lock[5]["group"]), ("/climate-settings".into(), &Json::Null));
}

/// A phone with a Lexus session, whose ID token names only the account, "driver", and a car that reports nothing yet
fn lexus_phone() -> Phone {
    let mut phone = Phone::new(|request| match path(request).as_str() {
        "/guid" => reply(200, json!({ "payload": [{ "vin": "VIN1", "generation": "G1", "region": "US", "asiCode": "A", "hwType": "B", "extendedCapabilities": { "remoteEngineStartStop": true } }] })),
        "/status" => json!({ "status": 400, "headers": {}, "body": "" }),
        _ => reply(503, json!({})),
    });
    let session = json!({ "accessToken": "test", "idToken": "e30.eyJleHRlbnNpb25fdG1zZ3VpZCI6ImRyaXZlciJ9.test" });
    phone.keychain.insert("lexy.lexus".into(), session.to_string());
    phone
}

/// The requests of a launch and of one more status read, with a wake-up before the tires when `wake` says whether it is
/// to read the climate settings again
fn first_reads(wake: Option<bool>) -> Vec<Json> {
    let mut phone = lexus_phone();
    let car = garage(&mut phone, LAUNCH)["car"].clone();
    for name in ["status", "tires", "climate", "engine", "spec", "services", "status"] {
        if let Some(reads_climate) = wake.filter(|_| name == "tires") {
            phone.call("prime", json!([car, LAUNCH, reads_climate]), LAUNCH).unwrap();
            garage(&mut phone, LAUNCH);
        }
        let args = if matches!(name, "spec" | "services") { json!(["VIN1", car, LAUNCH]) } else { json!(["VIN1", car, 1, LAUNCH]) };
        let answer = phone.call(name, args, LAUNCH).unwrap();
        if name == "status" {
            assert_eq!((&answer["status"], &answer["error"]), (&json!(400.), &json!("")));
        }
    }
    phone.sent
}

fn header(request: &Json, name: &str) -> Option<String> {
    let headers = request["headers"].as_array().unwrap();
    headers.iter().find(|header| header[0] == name).map(|header| header[1].as_str().unwrap().to_owned())
}

/// The end of a request's path, which says what it reads
fn path(request: &Json) -> String {
    let url = request["url"].as_str().unwrap();
    let known = ["/tires/pressure", "/climate-settings", "/vehicle-spec", "/engine-status", "/vehicle-subscriptions", "/refresh-status", "/guid", "/status"];
    known.iter().find(|end| url.ends_with(**end)).unwrap_or_else(|| panic!("unexpected {url}")).to_string()
}
