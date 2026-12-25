//! What the suites share: the plans that `bun exact.mjs test` compiles, JSON in the shapes they declare, and the app on
//! Exact's engine, presented as a host would
use exact_core_engine::{Capability, CoreEngine, HostCommand, HostInputs};
use exact_engine_api::{
    Acknowledgement, Answered, Call, Engine, Event, Metrics, Question, ShownIdentity, ShownInputs, StyledPlatform, Verdict, Viewport, ViewportSample,
};
use exact_js_value::{from_json, to_json, PlanShapes, Shape};
use exact_kernel_style::style::metrics::Column;
use exact_plan::{Plan, Value};
use exact_scene::text::{AxisOffer, Measurement};
use exact_scene::{Hatch, NativeEvent, NativeViewData, Snapshot, Target, Text};
use serde_json::{json, Value as Json};
use std::io::Write;
use std::sync::LazyLock;

/// When each test launches the app, in epoch milliseconds
pub const LAUNCH: f64 = 1_800_000_000_000.;
pub const SECOND: f64 = 1000.;
pub const MINUTE: f64 = 60. * SECOND;
pub const HOUR: f64 = 60. * MINUTE;

pub static APP: LazyLock<Plan> = LazyLock::new(|| plan("app.plan"));

pub fn plan(name: &str) -> Plan {
    Plan::decode(&built(name)).unwrap_or_else(|e| panic!("{name} is not a plan of this Exact: {e}"))
}

/// Reads what `bun exact.mjs test` built, or what is in the folder that LEXY_BUILT names, such as one with a mistake seeded
/// in the app
pub fn built(name: &str) -> Vec<u8> {
    let folder = std::env::var("LEXY_BUILT").unwrap_or(concat!(env!("CARGO_MANIFEST_DIR"), "/built").into());
    let path = std::path::Path::new(&folder).join(name);
    std::fs::read(&path).unwrap_or_else(|e| {
        panic!("Could not read {}: {e}. Run `bun exact.mjs test` in exact/lexy, which builds it.", path.display())
    })
}

pub fn iphone() -> ViewportSample {
    ViewportSample::from_viewport(Viewport { width: 390., height: 844., font: 17. })
}

// --- JSON --------------------------------------------------------------------------

/// What a source of the plan takes and answers
pub struct Source {
    pub params: Vec<Shape>,
    pub result: Shape,
}

pub fn source(plan: &Plan, name: &str) -> Source {
    let row = plan.sources.iter().find(|row| plan.str(row.name) == name);
    let row = row.unwrap_or_else(|| panic!("the app has no source {name}"));
    let params = &plan.source_params[row.params.start as usize..][..row.params.len as usize];
    let mut shapes = PlanShapes::new(plan);
    let mut shape = |ty| shapes.shape(ty).unwrap();
    Source { params: params.iter().map(|param| shape(param.ty)).collect(), result: shape(row.ty) }
}

/// `json` in the plan's own encoding. A field that it leaves out is empty, and one that the shape lacks fails the test, so
/// that a change to the app's types cannot pass unnoticed.
pub fn encoded(shape: &Shape, json: &Json) -> Value {
    let filled = filled(shape, json);
    from_json(&filled, shape).unwrap_or_else(|e| panic!("{e}, in {filled}"))
}

pub fn decoded(shape: &Shape, bytes: &[u8]) -> Json {
    to_json(&Value::from_bytes(bytes).unwrap(), shape).unwrap()
}

pub fn arguments(plan: &Plan, call: &Call<Capability>) -> Vec<Json> {
    let Ok(Value::List(values)) = Value::from_bytes(&call.args) else {
        panic!("{} got arguments that are no list", call.source)
    };
    let params = source(plan, &call.source).params;
    values.iter().zip(&params).map(|(value, shape)| to_json(value, shape).unwrap()).collect()
}

fn filled(shape: &Shape, json: &Json) -> Json {
    match (shape, json) {
        (Shape::Record(fields), Json::Null) => {
            Json::Object(fields.iter().map(|(name, shape)| (name.clone(), filled(shape, &Json::Null))).collect())
        }
        (Shape::Record(fields), Json::Object(given)) => {
            let unknown = given.keys().find(|key| fields.iter().all(|(name, _)| name != *key));
            assert_eq!(unknown, None, "the app's type has no such field, only {:?}", fields.iter().map(|(name, _)| name).collect::<Vec<_>>());
            let field = |(name, shape): &(String, Shape)| (name.clone(), filled(shape, given.get(name).unwrap_or(&Json::Null)));
            Json::Object(fields.iter().map(field).collect())
        }
        (Shape::List(item), Json::Array(items)) => items.iter().map(|json| filled(item, json)).collect(),
        (Shape::Option(some), json) if !json.is_null() => filled(some, json),
        (Shape::List(_), Json::Null) => json!([]),
        (Shape::Number, Json::Null) => json!(0),
        (Shape::Bool, Json::Null) => json!(false),
        (Shape::String, Json::Null) => json!(""),
        _ => json.clone(),
    }
}

/// `base` with the fields of `change`, at any depth
pub fn merged(base: Json, change: &Json) -> Json {
    match (base, change) {
        (Json::Object(mut base), Json::Object(change)) => {
            for (name, change) in change {
                let before = base.remove(name).unwrap_or_default();
                base.insert(name.clone(), merged(before, change));
            }
            Json::Object(base)
        }
        (_, change) => change.clone(),
    }
}

// --- The app on the engine ------------------------------------------------------------

/// The app's screens, with text as wide as its characters are many
pub struct Screen {
    pub engine: CoreEngine,
    pub scene: Snapshot,
    /// What the app has asked of the phone besides showing its screens, such as to put the keyboard away
    pub commands: Vec<HostCommand>,
    /// Proves to the engine that native input comes from the host that showed the screen
    identity: ShownIdentity,
}

/// Keeps what a copy of the app noted as it ran, which contract/coverage.mjs makes for `test --coverage`
impl Drop for Screen {
    fn drop(&mut self) {
        let Ok(file) = std::env::var("LEXY_NOTES") else { return };
        if !std::thread::panicking() && self.has("lexy") {
            let (_, data) = self.hatch("lexy");
            let line = format!("{}\n", data["ran"].as_str().unwrap());
            std::fs::OpenOptions::new().append(true).open(file).and_then(|mut file| file.write_all(line.as_bytes())).unwrap();
        }
    }
}

impl Screen {
    pub fn open(plan: &Plan, sample: ViewportSample) -> Self {
        Self::open_at(plan, sample, LAUNCH)
    }

    fn open_at(plan: &Plan, sample: ViewportSample, at: f64) -> Self {
        // The engine keeps the column for the whole process, so every suite shows the iPhone's
        let host = HostInputs { viewport: sample.viewport(), platform: Box::new(Monospace), column: Column::Ios };
        let mut engine = CoreEngine::new(plan, 1, host).unwrap();
        engine.install_field_submit();
        engine.open("/").unwrap();
        assert_eq!(engine.set_time(at, -480.), Verdict::Accepted);
        let identity = engine.shown_identity();
        let mut screen = Self { engine, scene: Snapshot::default(), commands: Vec::new(), identity };
        screen.present();
        screen.resize(sample);
        screen
    }

    pub fn resize(&mut self, sample: ViewportSample) {
        // Idle for the size that it already has
        assert!(matches!(self.engine.resize_with_sample(sample), Verdict::Accepted | Verdict::Idle));
        self.present();
    }

    pub fn present(&mut self) {
        while let Some(revision) = self.engine.take_revision().unwrap() {
            let header = revision.header;
            self.scene.apply(&revision).unwrap();
            let shown = Acknowledgement::new(header.session, header.revision, header.generation);
            assert_eq!(self.engine.acknowledge(shown), Verdict::Accepted);
            self.commands.extend(self.engine.take_acknowledged_host_commands(shown));
        }
        self.commands.extend(self.engine.take_host_commands());
    }

    pub fn post(&mut self, event: Event) {
        assert_eq!(self.engine.post(event.clone()), Verdict::Queued, "{event:?}");
        self.run(&event);
    }

    /// Reports what a native control did
    pub fn native(&mut self, node: u32, kind: NativeEvent, value: &str) {
        self.post_shown(node, |target| Event::Native { target, kind, request: 0, value: value.into() });
    }

    /// Presses Return in a field
    pub fn submit(&mut self, id: &str) {
        let node = self.find(id);
        self.post_shown(node, |target| Event::Submit { target });
    }

    fn post_shown(&mut self, node: u32, event: impl FnOnce(Target) -> Event) {
        let target = Target::new(self.scene.header.revision, node, self.node(node).generation);
        let event = event(target);
        let posted = self.engine.post_shown(self.identity.clone(), target.revision, target.generation, event.clone());
        assert_eq!(posted, Verdict::Queued, "{event:?}");
        self.run(&event);
    }

    fn run(&mut self, event: &Event) {
        assert_eq!(self.engine.run(), Verdict::Accepted, "{event:?}");
        self.present();
    }

    pub fn press(&mut self, id: &str) {
        let node = self.find(id);
        self.post(Event::Press { node });
    }

    pub fn has(&mut self, id: &str) -> bool {
        self.seek(id).is_some()
    }

    pub fn find(&mut self, id: &str) -> u32 {
        self.seek(id).unwrap_or_else(|| panic!("no {id} on the screen, which shows {:?}", self.shown()))
    }

    pub fn seek(&mut self, id: &str) -> Option<u32> {
        match self.engine.sync(Question::Find { test_id: id.into() }).unwrap() {
            Answered::Node(node) => node,
            other => panic!("{id} is {other:?}"),
        }
    }

    pub fn is_disabled(&mut self, id: &str) -> bool {
        match self.engine.sync(Question::Disabled { test_id: id.into() }).unwrap() {
            Answered::Disabled(Some(disabled)) => disabled,
            other => panic!("{id} is {other:?}"),
        }
    }

    pub fn node(&self, node: u32) -> exact_scene::Node {
        self.scene.item(node).expect("a node in the scene").node
    }

    /// Where a node is on the screen, with every scroll view at its top
    pub fn place(&mut self, id: &str) -> (f32, f32) {
        let (root, node) = (self.find("lexy"), self.find(id));
        let mut found = None;
        self.walk(root, &mut |each, above| {
            if each == node {
                let boxes = above.iter().chain([&node]).map(|&node| self.node(node));
                found = Some(boxes.fold((0., 0.), |(x, y), each| (x + each.x, y + each.y)));
            }
        });
        found.unwrap_or_else(|| panic!("{id} is not under the root"))
    }

    pub fn y(&mut self, id: &str) -> f32 {
        let node = self.find(id);
        self.node(node).y
    }

    /// Each text under a test id
    pub fn texts(&mut self, id: &str) -> Vec<String> {
        let root = self.find(id);
        let mut found = Vec::new();
        self.walk(root, &mut |node, _| found.extend(self.own_text(node)));
        found
    }

    pub fn text(&mut self, id: &str) -> String {
        self.texts(id).join(" ")
    }

    pub fn url(&self) -> String {
        self.engine.url()
    }

    /// The name and data of the hatch at a test id, as its Swift receives them
    pub fn hatch(&mut self, id: &str) -> (String, Json) {
        let node = self.find(id);
        let (_, row) = self.scene.row::<Hatch>(node).unwrap_or_else(|| panic!("{id} has no hatch"));
        let (name, data) = row.split_once('\0').unwrap();
        (name.into(), serde_json::from_str(data).unwrap())
    }

    /// What the Swift of the native view at a test id receives
    pub fn props(&mut self, id: &str) -> Json {
        let node = self.find(id);
        let (_, row) = self.scene.row::<NativeViewData>(node).unwrap_or_else(|| panic!("{id} is no native view"));
        let (_, props) = row.split_once('\0').unwrap();
        serde_json::from_str(props).unwrap()
    }

    /// Visits a node and all below it, each with the nodes above it
    pub fn walk(&self, root: u32, visit: &mut impl FnMut(u32, &[u32])) {
        fn step(screen: &Screen, node: u32, above: &mut Vec<u32>, visit: &mut impl FnMut(u32, &[u32])) {
            let Some(item) = screen.scene.item(node) else { return };
            visit(node, above);
            above.push(node);
            for &child in &item.children {
                step(screen, child, above, visit);
            }
            above.pop();
        }
        step(self, root, &mut Vec::new(), visit);
    }

    pub fn own_text(&self, node: u32) -> Option<String> {
        let (_, text) = self.scene.row::<Text>(node)?;
        (!text.is_empty()).then(|| text.clone())
    }

    fn shown(&self) -> Vec<String> {
        self.scene.reading_order().into_iter().filter_map(|node| self.own_text(node)).collect()
    }
}

struct Monospace;

impl StyledPlatform for Monospace {
    fn measure(&self, request: &Measurement<'_>) -> Metrics {
        let width = match request.width {
            AxisOffer::Definite(width) => width,
            AxisOffer::MinContent => 0.,
            AxisOffer::MaxContent => f32::INFINITY,
        };
        let text: String = request.runs.iter().map(|run| run.text.as_ref()).collect();
        let size = request.runs[0].style.font_size;
        let line = request.runs[0].style.line_height.unwrap_or(size * 1.2);
        let advance = size * 0.55;
        let wrap = ((width / advance).floor() as usize).max(1);
        let lengths = || text.split('\n').map(|line| line.chars().count());
        let widest = lengths().map(|length| length.min(wrap)).max().unwrap_or(0);
        let lines: usize = lengths().map(|length| length.max(1).div_ceil(wrap)).sum();
        Metrics::new((advance * widest as f32).min(width), line * lines as f32, size)
    }
}

/// Answers the calls that the app makes
pub trait Backend {
    /// Runs the calls until each has its answer, or waits for the test
    fn settle(&mut self, screen: &mut Screen, now: f64);
}

/// The app with something to answer it, which has settled after each step of a test
pub struct App<B> {
    pub screen: Screen,
    pub backend: B,
    now: f64,
}

impl<B: Backend> App<B> {
    pub fn launch(backend: B) -> Self {
        Self::launch_at(backend, LAUNCH)
    }

    pub fn launch_at(backend: B, now: f64) -> Self {
        let mut app = Self { screen: Screen::open_at(&APP, iphone(), now), backend, now };
        app.settle();
        app
    }

    pub fn now(&self) -> f64 {
        self.now
    }

    pub fn settle(&mut self) {
        self.backend.settle(&mut self.screen, self.now);
    }

    pub fn advance(&mut self, ms: f64) {
        self.now += ms;
        self.screen.post(Event::Clock { by_ms: Some(ms) });
        self.settle();
    }

    /// Lets the tasks run that the app starts a millisecond after what each follows
    pub fn catch_up(&mut self) {
        (0..10).for_each(|_| self.advance(1.));
    }

    /// Lets time pass while the device sleeps, in which the app's own clock stands still
    pub fn sleep(&mut self, ms: f64) {
        self.now += ms;
    }

    pub fn press(&mut self, id: &str) {
        self.screen.press(id);
        self.settle();
    }

    pub fn enter(&mut self, id: &str, text: &str) {
        let node = self.screen.find(id);
        self.screen.post(Event::Text { node, text: text.into() });
        self.settle();
    }

    /// Presses Return in a field
    pub fn submit(&mut self, id: &str) {
        self.screen.submit(id);
        self.settle();
    }

    pub fn native(&mut self, id: &str, kind: NativeEvent, value: &str) {
        let node = self.screen.find(id);
        self.screen.native(node, kind, value);
        self.settle();
    }

    /// What `lexy-page` in Lexy.swift tells the app: "visible", "hidden", "online", "offline" or "clock"
    pub fn page(&mut self, event: &str) {
        let root = self.screen.find("lexy");
        let page = self.screen.scene.item(root).unwrap().children[0];
        self.screen.native(page, NativeEvent::Message, event);
        self.settle();
    }

    pub fn pull(&mut self, scroll: &str) {
        self.native(scroll, NativeEvent::Refresh, "");
    }

    pub fn sign_in(&mut self, email: &str, password: &str) {
        self.enter("email", email);
        self.enter("password", password);
        self.press("sign-in-button");
        self.catch_up();
    }

    /// The alerts shown so far, and the last one's title and message
    pub fn alerts(&mut self) -> (u64, String, String) {
        let (_, data) = self.screen.hatch("lexy");
        let text = |name: &str| data[name].as_str().unwrap().to_owned();
        (text("serial").parse().unwrap(), text("title"), text("message"))
    }
}
