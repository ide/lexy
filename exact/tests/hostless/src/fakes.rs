//! Answers the app's calls with what a signed-in person's car and Lexus would say, changed as a test chooses, and as late
use crate::support::{arguments, encoded, merged, source, App, Backend, Screen, APP, HOUR, LAUNCH, MINUTE, SECOND};
use exact_core_engine::Capability;
use exact_engine_api::{Call, CallFailure, CallFailureKind, Calls, Engine, Reply, Verdict};
use exact_scene::NativeEvent;
use serde_json::{json, Value as Json};
use std::collections::{HashMap, HashSet};

pub struct Fakes {
    signed_in: bool,
    /// What a test changes in a source's usual answer
    changes: HashMap<&'static str, Json>,
    /// The sources that a test answers itself, from their arguments
    scripts: HashMap<&'static str, Box<dyn Fn(&[Json]) -> Json>>,
    /// The sources whose next call fails instead of answering, as TypeScript that throws does
    failing: HashSet<&'static str>,
    /// The calls that wait for a test, by the resource or mutation they answer
    held: HashMap<&'static str, Vec<Call<Capability>>>,
    /// Each call so far, with its arguments
    asked: Vec<(String, Vec<Json>)>,
}

impl Fakes {
    fn answer(&mut self, name: &str, args: &[Json], now: f64) -> Json {
        if let Some(script) = self.scripts.get(name) {
            return script(args);
        }
        let usual = match name {
            "session" if self.signed_in => json!({ "signedIn": true, "status": 200, "expiresAt": now + HOUR }),
            "session" => json!({ "status": 401 }),
            "authStart" => step(args, "NameCallback"),
            "authAnswer" if args[3] == "NameCallback" => step(args, "PasswordCallback"),
            "authAnswer" => merged(step(args, "SuccessCallback"), &json!({ "done": true })),
            "authFinish" => {
                self.signed_in = true;
                json!({ "attempt": args[0], "ok": true })
            }
            "signOut" => {
                self.signed_in = false;
                json!({ "ok": true })
            }
            "garage" => garage(now),
            "debugGarage" => debug_garage(args),
            "savedVehicle" => json!({ "garage": garage(0.), "status": reading(LAUNCH - MINUTE), "tires": { "ok": true }, "engine": { "ok": true, "status": "0" }, "climate": climate() }),
            "status" => reading(now),
            "climate" => climate(),
            "setClimate" => json!({ "ok": true, "raw": "{}", "on": args[2], "temperature": args[3], "unit": "F", "frontEnabled": args[4], "rearEnabled": args[5], "front": true, "rear": true, "min": 65, "max": 85, "step": 1 }),
            "engine" => json!({ "ok": true, "status": "0", "fetchedMs": now }),
            "tires" | "spec" | "services" => json!({ "ok": true }),
            "prime" => json!({ "ok": true, "status": 200, "at": now }),
            "command" => json!({ "ok": true, "status": 200, "command": args[1], "returnCode": "000000" }),
            "rename" | "useDemo" | "setDeveloperMode" => json!({ "ok": true, "status": 200 }),
            "mapsApp" => json!({ "apple": true }),
            "wallClock" => json!(now),
            "flushReports" => json!(true),
            _ => Json::Null,
        };
        match self.changes.get(name) {
            Some(change) => merged(usual, change),
            None => usual,
        }
    }

    fn reply(&mut self, screen: &mut Screen, call: &Call<Capability>, now: f64) {
        let reply = if self.failing.remove(call.source.as_str()) {
            Err(CallFailure::new(CallFailureKind::Unavailable, "The Keychain is locked."))
        } else {
            let answer = self.answer(&call.source, &arguments(&APP, call), now);
            Ok(encoded(&source(&APP, &call.source).result, &answer).to_bytes())
        };
        let verdict = screen.engine.deliver(&call.capability, Reply::Called(reply));
        assert_eq!(verdict, Verdict::Accepted, "{} for {}", call.source, call.target);
        screen.present();
    }
}

impl Backend for Fakes {
    fn settle(&mut self, screen: &mut Screen, now: f64) {
        loop {
            let calls = screen.engine.take_calls();
            if calls.is_empty() {
                return;
            }
            for call in calls {
                // The reply to one before it can have replaced it
                if !screen.engine.accepts_reply(&call.capability) {
                    continue;
                }
                self.asked.push((call.source.clone(), arguments(&APP, &call)));
                match self.held.get_mut(call.target.as_str()) {
                    Some(held) => held.push(call),
                    None => self.reply(screen, &call, now),
                }
            }
        }
    }
}

pub type Lexy = App<Fakes>;

/// A return to the app of a person who is signed in, with a status saved a minute earlier
pub fn launch(changes: impl IntoIterator<Item = (&'static str, Json)>) -> Lexy {
    let mut app = open(true, changes, []);
    app.advance(10.);
    app
}

pub fn launch_signed_out() -> Lexy {
    let mut app = open(false, [("savedVehicle", nothing_saved())], []);
    app.advance(10.);
    app
}

/// Opens the app, with the calls for the `held` targets waiting
pub fn open(signed_in: bool, changes: impl IntoIterator<Item = (&'static str, Json)>, held: impl IntoIterator<Item = &'static str>) -> Lexy {
    let held = held.into_iter().map(|target| (target, Vec::new())).collect();
    let changes = changes.into_iter().collect();
    App::launch(Fakes { signed_in, changes, scripts: HashMap::new(), failing: HashSet::new(), held, asked: Vec::new() })
}

impl Lexy {
    pub fn change(&mut self, source: &'static str, change: Json) {
        self.backend.changes.insert(source, change);
    }

    /// Answers a source from its arguments
    pub fn script(&mut self, source: &'static str, script: impl Fn(&[Json]) -> Json + 'static) {
        self.backend.scripts.insert(source, Box::new(script));
    }

    /// Fails a source's next call
    pub fn fail(&mut self, source: &'static str) {
        self.backend.failing.insert(source);
    }

    pub fn restore(&mut self, source: &str) {
        self.backend.changes.remove(source);
        self.backend.scripts.remove(source);
    }

    /// Keeps the calls for a resource or mutation waiting until `release`
    pub fn hold(&mut self, target: &'static str) {
        self.backend.held.insert(target, Vec::new());
    }

    /// Answers the calls that waited, and lets later ones through
    pub fn release(&mut self, target: &str) {
        let held = self.backend.held.remove(target).unwrap();
        assert!(!held.is_empty(), "nothing asked for {target}");
        let now = self.now();
        for call in held {
            if self.screen.engine.accepts_reply(&call.capability) {
                self.backend.reply(&mut self.screen, &call, now);
            }
        }
        self.settle();
    }

    pub fn waiting(&self, target: &str) -> usize {
        self.backend.held[target].len()
    }

    /// How often the app has called a source
    pub fn asked(&self, source: &str) -> usize {
        self.backend.asked.iter().filter(|(name, _)| name == source).count()
    }

    /// The calls to these sources so far, in order
    pub fn order(&self, sources: &[&str]) -> Vec<String> {
        self.backend.asked.iter().map(|(name, _)| name.clone()).filter(|name| sources.contains(&name.as_str())).collect()
    }

    pub fn last_args(&self, source: &str) -> &[Json] {
        let (_, args) = self.backend.asked.iter().rfind(|(name, _)| name == source).unwrap();
        args
    }

    pub fn sign_out(&mut self) {
        self.press("tab-settings");
        self.native("settings-scroll", NativeEvent::ControlChange, "confirm-sign-out");
        assert!(!self.backend.signed_in);
    }

    pub fn choose_data_state(&mut self, state: &str) {
        self.press("tab-settings");
        if !self.screen.has("data-state-scroll") {
            self.native("settings-scroll", NativeEvent::ControlChange, "/settings/data-state");
        }
        self.native("data-state-scroll", NativeEvent::ControlChange, state);
    }

    /// Runs a command as a person does, through its confirmation
    pub fn command(&mut self, name: &str) {
        self.press(&format!("command-{name}"));
        self.press(&format!("confirm-{name}"));
    }
}

/// A step of Lexus's sign-in tree, which asks for `question` and says which attempt's tree it is
pub fn step(args: &[Json], question: &str) -> Json {
    json!({ "attempt": args[0], "ok": true, "status": 200, "raw": tree(args[0].as_f64().unwrap()), "types": [question] })
}

pub fn tree(attempt: f64) -> String {
    format!("tree {attempt}")
}

pub fn car() -> Json {
    json!({ "vin": "VIN1", "brand": "L", "generation": "21MM", "modelName": "IS 350", "nickName": "My Lexus",
        "capabilities": ["doorLockUnlockCapable", "remoteEngineStartStop", "trunkLockUnlockCapable", "hazardCapable", "lightsCapable", "buzzerCapable", "hornCapable"] })
}

pub fn garage(asked: f64) -> Json {
    json!({ "ok": true, "status": 200, "car": car(), "carCount": 1, "askedMs": asked })
}

/// The status as read at `fetched`, which the car reported five seconds earlier
pub fn reading(fetched: f64) -> Json {
    let occurred = fetched - 5. * SECOND;
    // Doors & Windows needs a door to show
    let door = json!({ "category": "Driver Side", "section": "Door", "values": ["Closed", "Locked"], "at": occurred });
    json!({ "ok": true, "status": 200, "occurredMs": occurred, "fetchedMs": fetched, "askedMs": fetched,
        "fuel": 80, "range": 250, "rangeUnit": "Mile", "odometer": 2200, "odometerUnit": "Mile",
        "latitude": 37.33, "longitude": -122.01, "sections": [door] })
}

fn climate() -> Json {
    json!({ "ok": true, "raw": "{}", "on": true, "temperature": 72, "unit": "F", "min": 65, "max": 85, "step": 1, "front": true, "rear": true })
}

/// What a phone without a session has kept
pub fn nothing_saved() -> Json {
    json!({ "garage": null, "status": null, "tires": null, "engine": null, "climate": null })
}

fn debug_garage(args: &[Json]) -> Json {
    match args[0].as_str().unwrap() {
        "error-cached" => merged(args[1].clone(), &failed_garage()),
        "offline-empty" => merged(args[1].clone(), &json!({ "car": null, "carCount": 0 })),
        state => panic!("no test uses {state}"),
    }
}

/// A read that Lexus failed, which keeps the reading of a minute before the launch
pub fn failed(status: u16, error: &str) -> Json {
    json!({ "status": status, "error": error, "fetchedMs": LAUNCH - MINUTE, "occurredMs": LAUNCH - MINUTE })
}

pub fn failed_garage() -> Json {
    json!({ "ok": false, "status": 503, "error": "Service Unavailable" })
}
