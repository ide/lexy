//! An iPhone for the app's TypeScript, which runs on Ibex as the app runs it: each call in a realm of its own, which has
//! only what the host carried over from the last one. The host answers as modules/lexy-host does, with a Keychain and a
//! database of its own, and lets one source run at a time (TurnGate.swift). A test plays Lexus.
use crate::support::{built, decoded, encoded, source, Backend, Screen, Source, APP};
use exact_core_engine::Capability;
use exact_engine_api::{Call, Calls, Engine, Reply};
use exact_js_ibex::{IbexAppCarrier, LocalCall, LocalRequest};
use exact_js_value::PlanShapes;
use exact_plan::Value;
use rusqlite::types::Value as Cell;
use rusqlite::{params_from_iter, Connection};
use serde_json::{json, Value as Json};
use std::collections::{BTreeMap, VecDeque};

pub struct Phone {
    carrier: IbexAppCarrier,
    /// What `Date.now()` says
    clock: f64,
    pub keychain: BTreeMap<String, String>,
    database: Connection,
    /// What one source keeps for the next
    memory: String,
    running: Vec<Running>,
    /// The renewals that go on without the source that asked, which keep its turn until they land
    renewals: Vec<(u64, Held)>,
    /// The sources in line for their turn, after the one that has it
    turns: VecDeque<u64>,
    started: u64,
    /// Answers a request to Lexus with its status, headers and body
    pub lexus: Box<dyn FnMut(&Json) -> Json>,
    /// What becomes of a request, by its operation and payload
    pub fate: Box<dyn Fn(&str, &str) -> Fate>,
    /// Each HTTP request so far
    pub sent: Vec<Json>,
}

pub enum Fate {
    Answered,
    Refused(&'static str),
    /// Answered by `release`, although Lexus hears it at once
    Held,
}

struct Running {
    id: u64,
    script: LocalCall,
    /// The app's call that it answers; none for one that a test makes
    call: Option<Call<Capability>>,
    /// Its request for a turn, until it gets one
    waits: Option<u64>,
    held: Vec<Held>,
    reply: Option<Reply>,
}

/// The reply to a request of a script, on its way
struct Held {
    request: u64,
    reply: Json,
    /// The Keychain item of the session that the request renews
    renews: Option<String>,
}

impl Phone {
    pub fn new(lexus: impl FnMut(&Json) -> Json + 'static) -> Self {
        let carrier = IbexAppCarrier::from_plan(APP.clone(), built("app.ibc"), Default::default());
        Self {
            carrier: carrier.unwrap(),
            clock: 0.,
            keychain: BTreeMap::new(),
            database: Connection::open_in_memory().unwrap(),
            memory: String::new(),
            running: Vec::new(),
            renewals: Vec::new(),
            turns: VecDeque::new(),
            started: 0,
            lexus: Box::new(lexus),
            fate: Box::new(|_, _| Fate::Answered),
            sent: Vec::new(),
        }
    }

    /// The same phone after the app was closed and opened again
    pub fn relaunched(self) -> Self {
        let Self { keychain, database, lexus, .. } = self;
        Self { keychain, database, ..Self::new(lexus) }
    }

    /// Calls a source on its own, and answers why it failed if it threw
    pub fn call(&mut self, name: &str, args: Json, now: f64) -> Result<Json, String> {
        let Source { params, result } = source(&APP, name);
        let args = args.as_array().unwrap();
        assert_eq!(args.len(), params.len(), "{name} takes other arguments");
        let args = params.iter().zip(args).map(|(shape, json)| encoded(shape, json)).collect();
        assert!(self.running.is_empty(), "{name} would wait for its turn");
        self.start(name, &Value::list(args).to_bytes(), None, now);
        while self.step(0) {}
        let (_, reply) = self.finished().unwrap_or_else(|| panic!("{name} waits for nothing"));
        match reply {
            Reply::Called(Ok(bytes)) => Ok(decoded(&result, &bytes)),
            Reply::Called(Err(failure)) => Err(failure.message),
            other => panic!("{name} answered {other:?}"),
        }
    }

    pub fn source_names(&self) -> Vec<String> {
        self.carrier.source_names().map(str::to_owned).collect()
    }

    /// Gives the held requests their answers
    pub fn release(&mut self) {
        for index in 0..self.running.len() {
            let id = self.running[index].id;
            for held in std::mem::take(&mut self.running[index].held) {
                self.land(id, held);
            }
        }
        for (id, held) in std::mem::take(&mut self.renewals) {
            self.land(id, held);
            self.turns.retain(|&turn| turn != id);
            self.admit();
        }
    }

    /// What the session log says, newest first
    pub fn log(&self) -> Vec<String> {
        let mut statement = self.database.prepare("SELECT kind FROM session_log ORDER BY id DESC").unwrap();
        let kinds = statement.query_map([], |row| row.get(0)).unwrap();
        kinds.map(Result::unwrap).collect()
    }

    pub fn is_holding(&self) -> bool {
        !self.renewals.is_empty() || self.running.iter().any(|running| !running.held.is_empty())
    }

    fn start(&mut self, name: &str, args: &[u8], call: Option<Call<Capability>>, now: f64) {
        // Changing the clock costs the carrier what it keeps between calls
        if self.clock != now {
            self.clock = now;
            self.carrier.engine_mut().set_fixed_now_ms(Some(now as i64));
        }
        self.started += 1;
        let script = self.carrier.start_local_call(name, args);
        self.running.push(Running { id: self.started, script, call, waits: None, held: Vec::new(), reply: None });
    }

    /// Answers what a script has asked for since its last answer; false when that was nothing
    fn step(&mut self, index: usize) -> bool {
        let running = &mut self.running[index];
        let (id, requests) = (running.id, running.script.take_requests());
        running.reply = running.reply.take().or_else(|| running.script.take_reply());
        for request in &requests {
            self.answer(id, request);
        }
        !requests.is_empty()
    }

    /// Takes the oldest source that has answered
    fn finished(&mut self) -> Option<(Option<Call<Capability>>, Reply)> {
        let at = self.running.iter().position(|running| running.reply.is_some())?;
        let Running { id, call, reply, .. } = self.running.remove(at);
        assert!(!self.turns.contains(&id), "a source kept its turn: {}", call.map_or(String::new(), |call| call.source));
        Some((call, reply?))
    }

    fn find(&mut self, id: u64) -> Option<&mut Running> {
        self.running.iter_mut().find(|running| running.id == id)
    }

    fn answer(&mut self, id: u64, request: &LocalRequest) {
        let args = Value::from_bytes(&request.args).unwrap();
        let args = match (&args, &operation(&request.operation).params[..]) {
            (Value::List(values), [shape]) => decoded(shape, &values[0].to_bytes()),
            _ => Json::Null,
        };
        let field = |name: &str| args[name].as_str().unwrap();
        match request.operation.as_str() {
            "beginTurn" => {
                self.turns.push_back(id);
                self.find(id).unwrap().waits = Some(request.id);
                self.admit();
            }
            "endTurn" => {
                assert_eq!(self.turns.front(), Some(&id), "a source ended a turn that is not its own");
                assert_eq!(field("token"), id.to_string());
                assert!(field("session").len() <= 64 * 1024, "the device keeps no more");
                self.memory = field("session").to_owned();
                self.complete(id, request.id, "endTurn", &json!(true));
                self.turns.pop_front();
                self.admit();
            }
            "request" => {
                assert_eq!(field("token"), id.to_string());
                let (operation, payload) = (field("operation"), field("payload"));
                let fate = (self.fate)(operation, payload);
                let answer = match fate {
                    Fate::Refused(error) => Err(error.into()),
                    _ => self.run(operation, payload),
                };
                let reply = match answer {
                    Ok(body) => json!({ "ok": true, "body": body }),
                    Err(error) => json!({ "ok": false, "error": error }),
                };
                let item = || serde_json::from_str::<Json>(payload).unwrap()["item"].as_str().unwrap().to_owned();
                let held = Held { request: request.id, reply, renews: (operation == "lexy.renew").then(item) };
                match fate {
                    Fate::Held => self.find(id).unwrap().held.push(held),
                    _ => self.land(id, held),
                }
            }
            other => panic!("the host has no {other}"),
        }
    }

    /// Lets a reply land. The host keeps a renewal's refresh token before the script hears of it, if there still is one.
    fn land(&mut self, id: u64, Held { request, reply, renews }: Held) {
        if let Some(item) = renews {
            let answer: Json = reply["body"].as_str().and_then(|body| serde_json::from_str(body).ok()).unwrap_or_default();
            let tokens: Json = answer["body"].as_str().and_then(|body| serde_json::from_str(body).ok()).unwrap_or_default();
            if let (Some(200), Some(token)) = (answer["status"].as_u64(), tokens["refresh_token"].as_str()) {
                let mut session: Json = serde_json::from_str(&self.keychain[&item]).unwrap();
                session["refreshToken"] = json!(token);
                self.keychain.insert(item, session.to_string());
            }
        }
        if self.find(id).is_some() {
            self.complete(id, request, "request", &reply);
        }
    }

    /// Gives the turn to the source that is first in line, unless it has it
    fn admit(&mut self) {
        let Some(&id) = self.turns.front() else { return };
        let Some(request) = self.find(id).and_then(|running| running.waits.take()) else { return };
        let secrets: Vec<_> = ["lexy.lexus", "lexy.demo", "lexy.demo.session", "lexy.session", "lexy.maps"].iter()
            .map(|name| match (self.fate)("secret.read", name) {
                Fate::Refused(error) => json!({ "name": name, "error": error }),
                _ => json!({ "name": name, "value": self.keychain.get(*name) }),
            }).collect();
        let turn = json!({ "token": id.to_string(), "session": self.memory, "secrets": secrets });
        self.complete(id, request, "beginTurn", &turn);
    }

    fn complete(&mut self, id: u64, request: u64, operation_name: &str, reply: &Json) {
        let value = encoded(&operation(operation_name).result, reply);
        // A script that has answered needs no more
        let _ = self.find(id).unwrap().script.complete(request, Ok(value.to_bytes()));
    }

    fn run(&mut self, operation: &str, payload: &str) -> Result<String, String> {
        let request = || serde_json::from_str::<Json>(payload).unwrap();
        match operation {
            "lexy.http" | "lexy.renew" => {
                self.sent.push(request());
                Ok((self.lexus)(&request()).to_string())
            }
            "lexy.native" => Ok(match request()["op"].as_str().unwrap() {
                "installed" => json!({ "apple": true }),
                "device" => json!({ "model": "iPhone" }),
                "observe" => json!({ "session": "launch", "metrics": [] }),
                "open" | "link" => json!({ "opened": true }),
                "geocode" => json!({ "line": "1 Infinite Loop" }),
                _ => json!({}),
            }.to_string()),
            "secret.set" => {
                let request = request();
                let field = |name: &str| request[name].as_str().unwrap().to_owned();
                self.keychain.insert(field("name"), field("value"));
                Ok(String::new())
            }
            "secret.forget" => {
                self.keychain.remove(request()["name"].as_str().unwrap());
                Ok(String::new())
            }
            "database.query" => self.query(&request()).map_err(|e| e.to_string()),
            "database.write" => self.write(&request()).map_err(|e| e.to_string()),
            "legacy.list" => Ok("[]".into()),
            _ => Err(format!("the host has no operation {operation}")),
        }
    }

    fn query(&self, command: &Json) -> rusqlite::Result<String> {
        let mut statement = self.database.prepare(command["sql"].as_str().unwrap())?;
        let columns: Vec<_> = statement.column_names().into_iter().map(str::to_owned).collect();
        let rows = statement.query_map(params_from_iter(cells(command)), |row| {
            (0..columns.len()).map(|column| Ok(match row.get(column)? {
                Cell::Null => Json::Null,
                Cell::Integer(value) => json!(value),
                Cell::Real(value) => json!(value),
                Cell::Text(value) => json!(value),
                Cell::Blob(_) => panic!("the app keeps no blobs"),
            })).collect::<rusqlite::Result<Vec<_>>>()
        })?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json!({ "columns": columns, "rows": rows }).to_string())
    }

    fn write(&mut self, commands: &Json) -> rusqlite::Result<String> {
        let transaction = self.database.transaction()?;
        for command in commands.as_array().unwrap() {
            transaction.execute(command["sql"].as_str().unwrap(), params_from_iter(cells(command)))?;
        }
        transaction.commit()?;
        Ok(String::new())
    }
}

impl Backend for Phone {
    fn settle(&mut self, screen: &mut Screen, now: f64) {
        loop {
            let calls = screen.engine.take_calls();
            let mut is_done = calls.is_empty();
            for call in calls {
                let (source, args) = (call.source.clone(), call.args.clone());
                self.start(&source, &args, Some(call), now);
            }
            // Exact drops the script of a call that the app has replaced, and cancels its requests to the host, which carries
            // only a renewal through
            let is_live = |running: &Running| running.call.as_ref().is_none_or(|call| screen.engine.accepts_reply(&call.capability));
            let (live, dropped): (Vec<_>, Vec<_>) = std::mem::take(&mut self.running).into_iter().partition(is_live);
            self.running = live;
            for Running { id, held, .. } in dropped {
                match held.into_iter().find(|held| held.renews.is_some()) {
                    Some(renewal) => self.renewals.push((id, renewal)),
                    None => self.turns.retain(|&turn| turn != id),
                }
            }
            self.admit();
            for index in 0..self.running.len() {
                is_done &= !self.step(index);
            }
            while let Some((call, reply)) = self.finished() {
                screen.engine.deliver(&call.unwrap().capability, reply);
                screen.present();
                is_done = false;
            }
            if is_done {
                return;
            }
        }
    }
}

fn operation(name: &str) -> Source {
    let row = APP.modules.iter().find(|row| APP.str(row.declared) == name).unwrap();
    let source = APP.source(row.source);
    let mut shapes = PlanShapes::new(&APP);
    let params = source.params.iter().map(|id| shapes.shape(APP.source_param(id).ty).unwrap()).collect();
    Source { params, result: shapes.shape(source.ty).unwrap() }
}

fn cells(command: &Json) -> Vec<Cell> {
    command["params"].as_array().into_iter().flatten().map(|value| match value {
        Json::Null => Cell::Null,
        Json::Number(number) => Cell::Real(number.as_f64().unwrap()),
        Json::String(text) => Cell::Text(text.clone()),
        other => panic!("the host binds no {other}"),
    }).collect()
}
