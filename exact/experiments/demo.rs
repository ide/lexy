// Exercise the bundled exports across fresh Ibex realms with no network or platform credentials.
use exact_js_ibex::{IbexAppCarrier, TurnHost};
use exact_plan::Value;
use std::{cell::RefCell, rc::Rc};

#[derive(Default)]
struct Demo {
    memory: String,
    kept: bool,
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
            "lexy.native" | "legacy.remove" | "database.write" => Ok("{}".into()),
            "legacy.list" => Ok("[]".into()),
            "database.query" => Ok(r#"{"rows":[]}"#.into()),
            "secret.get" if text == r#"{"name":"lexy.demo"}"# => Ok(r#""1""#.into()),
            "secret.get" => Ok("null".into()),
            "secret.set" => {
                assert!(text.contains(r#""name":"lexy.demo.session""#));
                self.kept = true;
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
    assert!(host.borrow().kept);
    assert_eq!(call("authFinish", finish)[1], Value::Bool(false));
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
