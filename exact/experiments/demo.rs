// Exercise the bundled exports across fresh Ibex realms with no network or platform credentials.
use exact_js_ibex::{IbexAppCarrier, TurnHost};
use exact_plan::Value;
use std::{cell::RefCell, rc::Rc};

#[derive(Default)]
struct Demo {
    memory: String,
    session: Option<String>,
    refreshing: bool,
}

impl TurnHost for Demo {
    fn request(&mut self, op: &str, text: &str) -> Result<String, String> {
        match op {
            "session.read" => Ok(self.memory.clone()),
            "session.replace" => {
                assert!(text.len() <= 64 * 1024);
                self.memory = text.to_owned();
                Ok(String::new())
            }
            "lexy.native" => {
                if text.contains("begin-refresh") {
                    assert!(!self.refreshing);
                    self.refreshing = true;
                }
                if text.contains("end-refresh") {
                    assert!(self.refreshing);
                    self.refreshing = false;
                }
                Ok("{}".into())
            }
            "legacy.remove" | "database.write" => Ok("{}".into()),
            "legacy.list" => Ok("[]".into()),
            "database.query" => Ok(r#"{"rows":[]}"#.into()),
            "secret.get" if text == r#"{"name":"lexy.demo"}"# => Ok(r#""1""#.into()),
            "secret.get" if text == r#"{"name":"lexy.demo.session"}"# => {
                Ok(self.session.clone().unwrap_or_else(|| "null".into()))
            }
            "secret.get" => Ok("null".into()),
            "secret.set" => {
                if self.session.is_some() {
                    assert!(self.refreshing);
                }
                let value = text
                    .strip_prefix(r#"{"name":"lexy.demo.session","value":"#)
                    .unwrap();
                self.session = Some(value.strip_suffix('}').unwrap().into());
                Ok(String::new())
            }
            _ => panic!("Unexpected operation {op}"),
        }
    }
}

#[test]
fn demo_sign_in() {
    let mut app = IbexAppCarrier::from_bytes(
        &std::fs::read("app.plan").unwrap(),
        std::fs::read("app.ibc").unwrap(),
        Default::default(),
    )
    .unwrap()
    .with_turn_host();
    let host = Rc::new(RefCell::new(Demo::default()));
    let mut call = |name: &str, args: Vec<Value>| {
        let (bytes, _) = app
            .invoke_bytes_with_host(name, &Value::list(args).to_bytes(), host.clone())
            .unwrap();
        let Value::Record(fields) = Value::from_bytes(&bytes).unwrap() else {
            panic!("Missing answer from {name}")
        };
        fields
    };
    let attempt = || vec![Value::Number(1.), Value::str("")];
    let mut node = call("authStart", attempt());
    for (kind, value) in [
        ("NameCallback", "driver@example.com"),
        ("PasswordCallback", "demo"),
    ] {
        assert_eq!(node[1], Value::Bool(true), "{:?}", node[3]);
        let mut args = attempt();
        args.extend([node[4].clone(), Value::str(kind), Value::str(value)]);
        node = call("authAnswer", args);
    }
    assert_eq!(node[5], Value::Bool(true));
    let mut finish = attempt();
    finish.push(Value::Number(1_800_000_000_000.));
    let answer = call("authFinish", finish.clone());
    assert_eq!(answer[1], Value::Bool(true), "{:?}", answer[3]);
    assert!(host.borrow().session.is_some());
    assert_eq!(call("authFinish", finish)[1], Value::Bool(false));

    let now = Value::Number(1_800_000_005_000.);
    let garage = call(
        "garage",
        vec![Value::Bool(true), Value::Number(1.), now.clone()],
    );
    assert_eq!(garage[0], Value::Bool(true), "{:?}", garage[2]);
    let car = garage[3].clone();
    let read = vec![Value::str(""), car.clone(), Value::Number(1.), now.clone()];
    let climate = call("climate", read.clone());
    assert_eq!(climate[0], Value::Bool(true));
    let saved = call(
        "setClimate",
        vec![
            car,
            climate[1].clone(),
            Value::Bool(true),
            Value::Number(75.),
            Value::Bool(true),
            Value::Bool(false),
            now,
        ],
    );
    assert_eq!(saved[0], Value::Bool(true));
    let refreshed = call("climate", read);
    assert_eq!(refreshed[3], Value::Number(75.));
    assert_eq!(refreshed[9], Value::Bool(true));

    // Replaying the pre-rotation session simulates losing the refresh response
    let before = host.borrow().session.clone();
    let later = Value::Number(1_800_003_700_000.);
    let args = vec![Value::Bool(true), Value::Number(2.), later.clone()];
    let renewed = call("garage", args.clone());
    assert_eq!(renewed[0], Value::Bool(true), "{:?}", renewed[2]);
    assert_ne!(before, host.borrow().session);
    assert!(!host.borrow().refreshing);
    host.borrow_mut().session = before;
    let refused = call("garage", args);
    assert_eq!(refused[1], Value::Number(401.), "{:?}", refused[2]);
    assert!(!host.borrow().refreshing);
    assert_eq!(call("session", vec![later])[0], Value::Bool(false));
}

#[derive(Default)]
struct Identity {
    requests: Vec<String>,
    memory: String,
}

impl TurnHost for Identity {
    fn request(&mut self, op: &str, text: &str) -> Result<String, String> {
        match op {
            "session.read" => Ok(self.memory.clone()),
            "session.replace" => {
                self.memory = text.to_owned();
                Ok(String::new())
            }
            "secret.get" => Ok("null".into()),
            "lexy.http" => {
                self.requests.push(text.to_owned());
                Ok(r#"{"status":200,"headers":{"set-cookie":"route=test; HttpOnly"},"body":"{\"callbacks\":[{\"type\":\"NameCallback\",\"input\":[{\"name\":\"answer\",\"value\":\"\"}]}]}"}"#.into())
            }
            _ => Err(format!("Unexpected operation {op}")),
        }
    }
}

#[test]
fn identity_cookie_stays_with_the_attempt() {
    let mut app = IbexAppCarrier::from_bytes(
        &std::fs::read("app.plan").unwrap(),
        std::fs::read("app.ibc").unwrap(),
        Default::default(),
    )
    .unwrap()
    .with_turn_host();
    let host = Rc::new(RefCell::new(Identity::default()));
    let mut raw = Value::str("");
    for name in ["authStart", "authAnswer", "authStart"] {
        let mut args = vec![Value::Number(1.), Value::str("")];
        if name == "authAnswer" {
            args.extend([
                raw,
                Value::str("NameCallback"),
                Value::str("driver@example.com"),
            ]);
        }
        let (bytes, _) = app
            .invoke_bytes_with_host(name, &Value::list(args).to_bytes(), host.clone())
            .unwrap();
        let Value::Record(answer) = Value::from_bytes(&bytes).unwrap() else {
            panic!("missing reply")
        };
        assert_eq!(answer[1], Value::Bool(true), "{:?}", answer[3]);
        raw = answer[4].clone();
    }
    let requests = &host.borrow().requests;
    assert_eq!(requests.len(), 3);
    for (i, request) in requests.iter().enumerate() {
        assert_eq!(request.contains("route=test"), i == 1);
        assert!(request.contains("application/json"));
    }
}

#[derive(Default)]
struct Vehicle {
    host: Demo,
    requests: Vec<String>,
}

impl TurnHost for Vehicle {
    fn request(&mut self, op: &str, text: &str) -> Result<String, String> {
        match op {
            "secret.get" if text == r#"{"name":"lexy.lexus"}"# => {
                // The ID token carries only the test driver's account identifier
                Ok(r#""{\"accessToken\":\"test\",\"idToken\":\"e30.eyJleHRlbnNpb25fdG1zZ3VpZCI6ImRyaXZlciJ9.test\"}""#.into())
            }
            "secret.get" => Ok("null".into()),
            "lexy.http" => {
                self.requests.push(text.into());
                if text.contains("/vehicle/guid") {
                    Ok(r#"{"status":200,"headers":{},"body":"{\"payload\":[{\"vin\":\"VIN1\",\"generation\":\"G1\",\"region\":\"US\",\"asiCode\":\"A\",\"hwType\":\"B\",\"extendedCapabilities\":{\"remoteEngineStartStop\":true}}]}"}"#.into())
                } else if text.contains("/route/status") {
                    Ok(r#"{"status":400,"headers":{},"body":""}"#.into())
                } else {
                    Ok(r#"{"status":503,"headers":{},"body":"{}"}"#.into())
                }
            }
            _ => self.host.request(op, text),
        }
    }
}

#[test]
fn initial_vehicle_reads_share_one_group_across_ibex_calls() {
    let requests = initial_reads(None);
    assert_eq!(requests.len(), 8);
    let group = requests[1]
        .split_once(r#""group":""#)
        .unwrap()
        .1
        .split('"')
        .next()
        .unwrap();
    assert_eq!(group.len(), 36);
    assert_eq!(requests[1].matches("Bearer test").count(), 1);
    let (primary, _) = requests[1].split_once(r#""start":"#).unwrap();
    for header in [
        r#"["vin","VIN1"]"#,
        r#"["x-guid","driver"]"#,
        r#"["x-generation","G1"]"#,
        r#"["generation","G1"]"#,
    ] {
        assert!(primary.contains(header), "Missing {header} on status");
    }
    for endpoint in [
        "/tires/pressure",
        "/climate-settings",
        "/engine-status",
        "/vehicle-spec",
        "/vehicle-subscriptions",
    ] {
        assert!(requests[1].contains(endpoint));
    }
    assert!(requests[1].contains("SUBSCRIPTIONS"));
    for request in &requests[2..7] {
        assert!(request.contains(group) && request.contains(r#""start":[]"#));
    }
    assert!(!requests[7].contains(group));
}

#[test]
fn wake_up_invalidates_unclaimed_vehicle_replies() {
    let requests = initial_reads(Some(true));
    assert_eq!(requests.len(), 10);
    assert!(requests[1].contains(r#""group""#));
    assert!(requests[2].contains("/refresh-status"));
    assert!(requests[3].contains("/vehicle/guid"));
    let group = |request: &str| request.split_once(r#""group":""#).unwrap().1[..36].to_owned();
    assert_ne!(group(&requests[1]), group(&requests[4]));
    assert!(requests[4].contains("/route/status") && requests[4].contains("/climate-settings"));
    assert_eq!(group(&requests[4]), group(&requests[5]));
    assert_eq!(group(&requests[4]), group(&requests[9]));
    assert!(requests[6..9].iter().all(|r| !r.contains(r#""group""#)));

    let lock = initial_reads(Some(false));
    assert!(!lock[4].contains("/climate-settings"));
    assert!(!lock[5].contains(r#""group""#));
    assert_eq!(group(&lock[4]), group(&lock[9]));
}

fn initial_reads(wake: Option<bool>) -> Vec<String> {
    let mut app = IbexAppCarrier::from_bytes(
        &std::fs::read("app.plan").unwrap(),
        std::fs::read("app.ibc").unwrap(),
        Default::default(),
    )
    .unwrap()
    .with_turn_host();
    let host = Rc::new(RefCell::new(Vehicle::default()));
    let mut call = |name: &str, args: Vec<Value>| {
        let (bytes, _) = app
            .invoke_bytes_with_host(name, &Value::list(args).to_bytes(), host.clone())
            .unwrap();
        let Value::Record(fields) = Value::from_bytes(&bytes).unwrap() else {
            panic!("Missing answer from {name}")
        };
        fields
    };
    let now = Value::Number(1_800_000_000_000.);
    let garage = call(
        "garage",
        vec![Value::Bool(true), Value::Number(1.), now.clone()],
    );
    assert_eq!(garage[0], Value::Bool(true), "{:?}", garage[2]);
    for name in [
        "status", "tires", "climate", "engine", "spec", "services", "status",
    ] {
        if matches!(name, "spec" | "services") {
            call(
                name,
                vec![Value::str("VIN1"), garage[3].clone(), now.clone()],
            );
            continue;
        }
        if let Some(include_climate) = wake.filter(|_| name == "tires") {
            call(
                "prime",
                vec![garage[3].clone(), now.clone(), Value::Bool(include_climate)],
            );
            call(
                "garage",
                vec![Value::Bool(true), Value::Number(2.), now.clone()],
            );
        }
        let answer = call(
            name,
            vec![
                Value::str("VIN1"),
                garage[3].clone(),
                Value::Number(1.),
                now.clone(),
            ],
        );
        if name == "status" {
            assert_eq!(answer[1], Value::Number(400.));
            assert_eq!(answer[2], Value::str(""));
        }
    }
    host.take().requests
}
