// Hostless behavioral regression test for Lexy's compiled app.plan wake, visibility, resume, and warning banner policy
use exact_core_engine::CoreEngine;
use exact_engine_api::{
    Acknowledgement, Answered, Call, Calls, Engine, Event, Question, Reply, Verdict, Viewport,
};
use exact_plan::{Plan, TypeKind, TypesId, Value};
use exact_scene::{NativeEvent, Snapshot, Target};
use std::collections::HashMap;

const T0: f64 = 1_800_000_000_000.0;

fn host() -> exact_core_engine::HostInputs {
    struct Monospace;
    impl exact_engine_api::StyledPlatform for Monospace {
        fn measure(&self, request: &exact_scene::text::Measurement<'_>) -> exact_engine_api::Metrics {
            let width = match request.width {
                exact_scene::text::AxisOffer::Definite(w) => w,
                exact_scene::text::AxisOffer::MinContent => 0.,
                exact_scene::text::AxisOffer::MaxContent => f32::INFINITY,
            };
            let text: String = request.runs.iter().map(|run| run.text.as_ref()).collect();
            let size = request.runs[0].style.font_size;
            let advance = size * 0.55;
            let wrap = ((width / advance).floor() as usize).max(1);
            let (mut widest, mut lines) = (0, 0);
            for line in text.split('\n') {
                let count = line.chars().count();
                widest = widest.max(count.min(wrap));
                lines += count.max(1).div_ceil(wrap);
            }
            exact_engine_api::Metrics::new(
                (advance * widest as f32).min(width),
                size * 1.2 * lines as f32,
                size,
            )
        }
    }
    exact_core_engine::HostInputs {
        viewport: Viewport {
            width: 390.,
            height: 844.,
            font: 17.,
        },
        platform: Box::new(Monospace),
        column: exact_kernel_style::style::metrics::Column::Ios,
    }
}

fn default_value(plan: &Plan, ty: TypesId) -> Value {
    let row = &plan.types[ty.0 as usize];
    match row.kind {
        TypeKind::Unit => Value::Unit,
        TypeKind::Bool => Value::Bool(false),
        TypeKind::Number => Value::Number(0.),
        TypeKind::String => Value::str(""),
        TypeKind::List => Value::list(Vec::new()),
        TypeKind::Option => Value::Option(None),
        TypeKind::Record => {
            let fields = row
                .fields
                .iter()
                .map(|id| default_value(plan, plan.fields[id.0 as usize].ty))
                .collect();
            Value::Record(fields)
        }
    }
}

fn build_record(plan: &Plan, ty: TypesId, overrides: &[(&str, Value)]) -> Value {
    let row = &plan.types[ty.0 as usize];
    assert_eq!(row.kind, TypeKind::Record);
    let map: HashMap<&str, &Value> = overrides.iter().map(|(k, v)| (*k, v)).collect();
    let fields = row
        .fields
        .iter()
        .map(|id| {
            let field = &plan.fields[id.0 as usize];
            let name = plan.str(field.name);
            match map.get(name) {
                Some(v) => (*v).clone(),
                None => default_value(plan, field.ty),
            }
        })
        .collect();
    Value::Record(fields)
}

fn source_ty(plan: &Plan, name: &str) -> TypesId {
    plan.sources
        .iter()
        .find(|s| plan.str(s.name) == name)
        .unwrap_or_else(|| panic!("missing source {name}"))
        .ty
}

fn field_ty(plan: &Plan, record_ty: TypesId, field_name: &str) -> TypesId {
    let row = &plan.types[record_ty.0 as usize];
    row.fields
        .iter()
        .map(|id| &plan.fields[id.0 as usize])
        .find(|f| plan.str(f.name) == field_name)
        .unwrap_or_else(|| panic!("missing field {field_name}"))
        .ty
}

fn car_value(plan: &Plan) -> Value {
    let garage_ty = source_ty(plan, "garage");
    let car_ty = field_ty(plan, garage_ty, "car");
    build_record(
        plan,
        car_ty,
        &[
            ("vin", Value::str("VIN1")),
            ("brand", Value::str("L")),
            ("generation", Value::str("21MM")),
            ("modelName", Value::str("IS 350")),
            ("nickName", Value::str("My Lexus")),
        ],
    )
}

fn garage_value_with(
    plan: &Plan,
    asked_ms: f64,
    ok: bool,
    status: f64,
    error: &str,
    has_car: bool,
) -> Value {
    let ty = source_ty(plan, "garage");
    let car_ty = field_ty(plan, ty, "car");
    build_record(
        plan,
        ty,
        &[
            ("ok", Value::Bool(ok)),
            ("status", Value::Number(status)),
            ("error", Value::str(error)),
            (
                "car",
                if has_car {
                    car_value(plan)
                } else {
                    default_value(plan, car_ty)
                },
            ),
            ("carCount", Value::Number(if has_car { 1. } else { 0. })),
            ("askedMs", Value::Number(asked_ms)),
        ],
    )
}

fn garage_value(plan: &Plan, asked_ms: f64) -> Value {
    garage_value_with(plan, asked_ms, true, 200., "", true)
}

fn status_value_full(
    plan: &Plan,
    fetched_ms: f64,
    occurred_ms: f64,
    closures_stale_ms: f64,
    status_code: f64,
    error: &str,
    asked_ms: f64,
) -> Value {
    let ty = source_ty(plan, "status");
    let section_ty = field_ty(plan, ty, "sections");
    // Plan lists wrap an item type; build one door section so Doors & Windows renders
    let section_item_ty = plan.types[section_ty.0 as usize].elem.expect("section elem");
    let door = build_record(
        plan,
        section_item_ty,
        &[
            ("category", Value::str("Driver Side")),
            ("section", Value::str("Door")),
            ("values", Value::list(vec![Value::str("Closed"), Value::str("Locked")])),
            ("at", Value::Number(occurred_ms)),
        ],
    );
    build_record(
        plan,
        ty,
        &[
            ("ok", Value::Bool(true)),
            ("status", Value::Number(status_code)),
            ("error", Value::str(error)),
            ("occurredMs", Value::Number(occurred_ms)),
            ("fetchedMs", Value::Number(fetched_ms)),
            ("fuel", Value::Number(80.)),
            ("range", Value::Number(250.)),
            ("rangeUnit", Value::str("Mile")),
            ("odometer", Value::Number(2200.)),
            ("odometerUnit", Value::str("Mile")),
            ("latitude", Value::Number(37.33)),
            ("longitude", Value::Number(-122.01)),
            ("sections", Value::list(vec![door])),
            ("closuresStaleMs", Value::Number(closures_stale_ms)),
            ("askedMs", Value::Number(asked_ms)),
        ],
    )
}

fn status_value_with(
    plan: &Plan,
    fetched_ms: f64,
    occurred_ms: f64,
    closures_stale_ms: f64,
) -> Value {
    status_value_full(plan, fetched_ms, occurred_ms, closures_stale_ms, 200., "", fetched_ms)
}

fn status_value(plan: &Plan, fetched_ms: f64) -> Value {
    status_value_with(plan, fetched_ms, fetched_ms - 5_000., 0.)
}

fn saved_vehicle_value_with(plan: &Plan, status: Value) -> Value {
    let ty = source_ty(plan, "savedVehicle");
    let climate_ty = source_ty(plan, "climate");
    let tires_ty = source_ty(plan, "tires");
    let climate = build_record(
        plan,
        climate_ty,
        &[
            ("ok", Value::Bool(true)),
            ("raw", Value::str("{}")),
            ("on", Value::Bool(true)),
            ("temperature", Value::Number(72.)),
            ("unit", Value::str("F")),
            ("min", Value::Number(65.)),
            ("max", Value::Number(85.)),
            ("step", Value::Number(1.)),
        ],
    );
    let tires = build_record(plan, tires_ty, &[("ok", Value::Bool(true))]);
    build_record(
        plan,
        ty,
        &[
            ("garage", garage_value(plan, 0.)),
            ("status", status),
            ("tires", tires),
            ("climate", climate),
        ],
    )
}

fn saved_vehicle_value(plan: &Plan, status_fetched_ms: f64) -> Value {
    saved_vehicle_value_with(plan, status_value(plan, status_fetched_ms))
}

struct Harness<'a> {
    plan: &'a Plan,
    engine: CoreEngine,
    scene: Snapshot,
    elapsed_ms: f64,
    wall_sleep_ms: f64,
    saved_status_ms: f64,
    custom_status: Option<(f64, f64)>,
    custom_saved_status: Option<(f64, f64, f64)>,
    garage_error: Option<(f64, &'static str)>,
    status_error: Option<(f64, &'static str)>,
    data_state: String,
    hold_bg_saved: bool,
    hold_prime: bool,
    held_bg_saved: Vec<Call<exact_core_engine::Capability>>,
    held_primes: Vec<Call<exact_core_engine::Capability>>,
    counts: HashMap<String, usize>,
}

impl<'a> Harness<'a> {
    fn new(plan: &'a Plan, saved_status_ms: f64) -> Self {
        let mut engine = CoreEngine::new(plan, 1, host()).expect("engine");
        engine.open("/").expect("open");
        assert_eq!(engine.set_time(T0, -480.), Verdict::Accepted);
        let mut scene = Snapshot::default();
        Self::sync_scene(&mut engine, &mut scene);
        Self {
            plan,
            engine,
            scene,
            elapsed_ms: 0.,
            wall_sleep_ms: 0.,
            saved_status_ms,
            custom_status: None,
            custom_saved_status: None,
            garage_error: None,
            status_error: None,
            data_state: "live".into(),
            hold_bg_saved: false,
            hold_prime: false,
            held_bg_saved: Vec::new(),
            held_primes: Vec::new(),
            counts: HashMap::new(),
        }
    }

    fn sync_scene(engine: &mut CoreEngine, scene: &mut Snapshot) {
        while let Some(revision) = engine.take_revision().expect("take revision") {
            let ack = Acknowledgement::new(
                revision.header.session,
                revision.header.revision,
                revision.header.generation,
            );
            scene.apply(&revision).expect("apply revision");
            assert_eq!(engine.acknowledge(ack), Verdict::Accepted);
        }
    }

    fn sync(&mut self) {
        Self::sync_scene(&mut self.engine, &mut self.scene);
    }

    fn now_ms(&self) -> f64 {
        T0 + self.elapsed_ms + self.wall_sleep_ms
    }

    fn count(&self, source: &str) -> usize {
        *self.counts.get(source).unwrap_or(&0)
    }

    fn find_opt(&mut self, test_id: &str) -> Option<u32> {
        match self
            .engine
            .sync(Question::Find {
                test_id: test_id.into(),
            })
            .expect("find")
        {
            Answered::Node(id) => id,
            other => panic!("unexpected find result for testId={test_id}: {other:?}"),
        }
    }

    fn find(&mut self, test_id: &str) -> u32 {
        self.find_opt(test_id)
            .unwrap_or_else(|| panic!("missing testId={test_id}"))
    }

    fn subtree_text(&self, id: u32) -> String {
        let mut parts = Vec::new();
        let mut stack = vec![id];
        while let Some(node_id) = stack.pop() {
            if let Some((_, text)) = self.scene.row::<exact_scene::Text>(node_id) {
                if !text.is_empty() {
                    parts.push(text.clone());
                }
            }
            if let Some(item) = self.scene.item(node_id) {
                for &child in item.children.iter().rev() {
                    stack.push(child);
                }
            }
        }
        parts.join(" ")
    }

    fn lexy_page_target(&mut self) -> Target {
        let root = self.find("lexy");
        let page_node = self
            .scene
            .item(root)
            .expect("lexy root")
            .children
            .first()
            .copied()
            .expect("lexy-page child");
        let gen = self.scene.item(page_node).expect("page item").node.generation;
        Target::new(self.scene.header.revision, page_node, gen)
    }

    fn send_page(&mut self, event: &str) {
        let target = self.lexy_page_target();
        assert_eq!(
            self.engine.post(Event::Native {
                target,
                kind: NativeEvent::Message,
                request: 0,
                value: event.to_owned(),
            }),
            Verdict::Queued
        );
        assert_eq!(self.engine.run(), Verdict::Accepted);
        self.sync();
        self.pump_calls();
    }

    fn node_y(&mut self, test_id: &str) -> f32 {
        let id = self.find(test_id);
        self.scene.item(id).expect("node item").node.y
    }

    fn press(&mut self, test_id: &str) {
        let node = self.find(test_id);
        assert_eq!(self.engine.post(Event::Press { node }), Verdict::Queued);
        assert_eq!(self.engine.run(), Verdict::Accepted);
        self.sync();
        self.pump_calls();
    }

    fn send_change(&mut self, test_id: &str, value: &str) {
        let node = self.find(test_id);
        let gen = self.scene.item(node).expect("change item").node.generation;
        let target = Target::new(self.scene.header.revision, node, gen);
        assert_eq!(
            self.engine.post(Event::Native {
                target,
                kind: NativeEvent::ControlChange,
                request: 0,
                value: value.to_owned(),
            }),
            Verdict::Queued
        );
        assert_eq!(self.engine.run(), Verdict::Accepted);
        self.sync();
        self.pump_calls();
    }

    fn choose_data_state(&mut self, kind: &str) {
        self.data_state = kind.to_owned();
        self.press("tab-settings");
        if self.find_opt("data-state-scroll").is_none() {
            self.send_change("settings-scroll", "/settings/data-state");
        }
        self.send_change("data-state-scroll", kind);
    }

    fn pull_status(&mut self) {
        let scroll = self.find("status-scroll");
        let gen = self.scene.item(scroll).expect("scroll item").node.generation;
        let target = Target::new(self.scene.header.revision, scroll, gen);
        assert_eq!(
            self.engine.post(Event::Native {
                target,
                kind: NativeEvent::Refresh,
                request: 0,
                value: String::new(),
            }),
            Verdict::Queued
        );
        assert_eq!(self.engine.run(), Verdict::Accepted);
        self.sync();
        self.pump_calls();
    }

    fn advance(&mut self, ms: f64) {
        self.elapsed_ms += ms;
        assert_eq!(
            self.engine.post(Event::Clock { by_ms: Some(ms) }),
            Verdict::Queued
        );
        assert_eq!(self.engine.run(), Verdict::Accepted);
        self.sync();
        self.pump_calls();
    }

    fn reply_for(&self, source: &str) -> Value {
        let now = self.now_ms();
        let ty = source_ty(self.plan, source);
        match source {
            "session" => build_record(
                self.plan,
                ty,
                &[
                    ("signedIn", Value::Bool(true)),
                    ("status", Value::Number(200.)),
                    ("expiresAt", Value::Number(now + 3_600_000.)),
                ],
            ),
            "savedVehicle" => match self.custom_saved_status {
                Some((fetched, occurred, stale)) => saved_vehicle_value_with(
                    self.plan,
                    status_value_with(self.plan, fetched, occurred, stale),
                ),
                None => saved_vehicle_value(self.plan, self.saved_status_ms),
            },
            "garage" => match self.garage_error {
                Some((code, msg)) => garage_value_with(self.plan, now, false, code, msg, true),
                None => garage_value(self.plan, now),
            },
            "debugGarage" => match self.data_state.as_str() {
                "error-cached" => {
                    garage_value_with(self.plan, now, false, 503., "Service Unavailable", true)
                }
                "loading" | "offline-empty" => garage_value_with(self.plan, now, true, 200., "", false),
                "error-empty" => {
                    garage_value_with(self.plan, now, false, 503., "Service Unavailable", false)
                }
                "no-vehicle" => garage_value_with(self.plan, now, true, 200., "", false),
                _ => garage_value(self.plan, now),
            },
            "status" => match self.status_error {
                Some((code, msg)) => status_value_full(
                    self.plan,
                    self.saved_status_ms,
                    self.saved_status_ms - 5_000.,
                    0.,
                    code,
                    msg,
                    now,
                ),
                None => match self.custom_status {
                    Some((occurred, stale)) => status_value_with(self.plan, now, occurred, stale),
                    None => status_value(self.plan, now),
                },
            },
            "wallClock" => Value::Number(now),
            "tires" => build_record(self.plan, ty, &[("ok", Value::Bool(true))]),
            "engine" => build_record(
                self.plan,
                ty,
                &[
                    ("ok", Value::Bool(true)),
                    ("status", Value::str("0")),
                    ("fetchedMs", Value::Number(now)),
                ],
            ),
            "climate" => build_record(
                self.plan,
                ty,
                &[
                    ("ok", Value::Bool(true)),
                    ("raw", Value::str("{}")),
                    ("on", Value::Bool(true)),
                    ("temperature", Value::Number(72.)),
                    ("unit", Value::str("F")),
                    ("min", Value::Number(65.)),
                    ("max", Value::Number(85.)),
                    ("step", Value::Number(1.)),
                ],
            ),
            "spec" | "services" => build_record(self.plan, ty, &[("ok", Value::Bool(true))]),
            "prime" => build_record(
                self.plan,
                ty,
                &[
                    ("ok", Value::Bool(true)),
                    ("status", Value::Number(200.)),
                    ("at", Value::Number(now)),
                ],
            ),
            "mapsApp" => build_record(self.plan, ty, &[("apple", Value::Bool(true))]),
            "flushReports" => build_record(self.plan, ty, &[("ok", Value::Bool(true))]),
            _ => default_value(self.plan, ty),
        }
    }

    fn pump_calls(&mut self) {
        loop {
            let calls = self.engine.take_calls();
            if calls.is_empty() {
                break;
            }
            for call in calls {
                if !self.engine.accepts_reply(&call.capability) {
                    continue;
                }
                *self.counts.entry(call.source.clone()).or_insert(0) += 1;
                if call.target == "bgSaved" && self.hold_bg_saved {
                    self.held_bg_saved.push(call);
                    continue;
                }
                if call.source == "prime" && self.hold_prime {
                    self.held_primes.push(call);
                    continue;
                }
                let value = self.reply_for(&call.source);
                assert_eq!(
                    self.engine
                        .deliver(&call.capability, Reply::Called(Ok(value.to_bytes()))),
                    Verdict::Accepted,
                    "deliver failed for {} ({})",
                    call.source,
                    call.target
                );
                self.sync();
            }
        }
    }

    fn release_bg_saved(&mut self, fetched_ms: f64) {
        self.saved_status_ms = fetched_ms;
        let held = std::mem::take(&mut self.held_bg_saved);
        assert!(!held.is_empty(), "expected a pending bgSaved read");
        for call in held {
            let value = saved_vehicle_value(self.plan, fetched_ms);
            assert_eq!(
                self.engine
                    .deliver(&call.capability, Reply::Called(Ok(value.to_bytes()))),
                Verdict::Accepted
            );
            self.sync();
        }
        self.pump_calls();
    }

    fn release_primes(&mut self) {
        let held = std::mem::take(&mut self.held_primes);
        assert!(!held.is_empty(), "expected a pending prime call");
        for call in held {
            let value = self.reply_for("prime");
            assert_eq!(
                self.engine
                    .deliver(&call.capability, Reply::Called(Ok(value.to_bytes()))),
                Verdict::Accepted
            );
            self.sync();
        }
        self.pump_calls();
    }
}

fn load_plan() -> Plan {
    let path = std::env::var("LEXY_APP_PLAN").expect("LEXY_APP_PLAN");
    Plan::decode(&std::fs::read(&path).expect("read plan")).expect("decode plan")
}

#[test]
fn cold_launch_and_foreground_resume_never_auto_wake_and_wait_for_bg_saved() {
    let plan = load_plan();
    // Start with two-hour-old saved status to verify cold launch reads server cache without waking the car
    let mut h = Harness::new(&plan, T0 - 7_200_000.);
    h.pump_calls();
    h.advance(10.);
    h.advance(5_000.);
    h.advance(10_000.);
    h.advance(60_000.);

    assert_eq!(h.count("prime"), 0, "cold launch with stale cache must never wake the car");
    let status_after_launch = h.count("status");
    assert!(status_after_launch >= 1, "cold launch must still read server-cached status");

    // Background for one hour, then return to foreground while bgSaved is still reading SQLite
    h.send_page("hidden");
    h.advance(3_600_000.);
    h.hold_bg_saved = true;
    h.send_page("visible");
    assert_eq!(h.held_bg_saved.len(), 1, "foregrounding must refresh bgSaved");

    // Hold resumeRefresh and periodic ticks until bgSaved settles
    h.advance(5.);
    h.advance(5_000.);
    assert_eq!(
        h.count("status"),
        status_after_launch,
        "resume check must wait for pending bgSaved before reading status"
    );
    assert_eq!(h.count("prime"), 0);

    // Deliver a 10-second-old backgroundRefresh snapshot so neither a reread nor a wake runs
    let fresh_bg_ms = h.now_ms() - 10_000.;
    h.hold_bg_saved = false;
    h.release_bg_saved(fresh_bg_ms);
    h.advance(5.);
    h.advance(5_000.);
    assert_eq!(
        h.count("status"),
        status_after_launch,
        "fresh bgSaved reading (<60s) must avoid redundant status GET"
    );
    assert_eq!(h.count("prime"), 0);

    // Background for another hour and return with stale bgSaved (>15 min old): GET only, zero wakes
    h.send_page("hidden");
    h.advance(3_600_000.);
    h.saved_status_ms = fresh_bg_ms;
    let status_before_stale_resume = h.count("status");
    let climate_before_stale_resume = h.count("climate");
    h.send_page("visible");
    h.advance(5.);
    h.advance(5_000.);
    assert_eq!(
        h.count("status"),
        status_before_stale_resume + 1,
        "stale foreground resume must re-read server-cached status"
    );
    assert_eq!(
        h.count("climate"),
        climate_before_stale_resume + 1,
        "stale foreground resume must re-read climate settings"
    );
    assert_eq!(h.count("prime"), 0, "stale foreground resume must never wake the car");

    // Wake the vehicle once on explicit pull-to-refresh without stacking concurrent primes
    h.hold_prime = true;
    let status_before_pull = h.count("status");
    h.pull_status();
    assert_eq!(h.count("prime"), 1, "manual pull-to-refresh must wake the car");
    h.pull_status();
    assert_eq!(
        h.count("prime"),
        1,
        "a second pull while prime is in flight must not stack another wake"
    );
    h.hold_prime = false;
    h.release_primes();
    assert_eq!(
        h.count("status"),
        status_before_pull + 1,
        "afterPrime must re-read status once the manual wake settles"
    );
}

#[test]
fn background_scene_hidden_at_boot_never_wakes_or_runs_foreground_resumes() {
    let plan = load_plan();
    let mut h = Harness::new(&plan, T0 - 7_200_000.);
    // Report hidden at boot as PageEvents.init does when UIApplication.shared.applicationState == .background
    h.send_page("hidden");
    h.advance(10.);
    h.advance(5_000.);
    let status_after_boot = h.count("status");
    h.advance(3_600_000.);
    h.advance(5_000.);
    assert_eq!(h.count("prime"), 0, "hidden background scene must never wake the car");
    assert_eq!(
        h.count("status"),
        status_after_boot,
        "hidden background scene must not run foreground resume rereads"
    );
}

#[test]
fn status_timestamps_render_accurately_and_reconcile_across_ios_sleep() {
    let plan = load_plan();
    let min = 60_000.0;
    let hr = 3_600_000.0;

    // 1. Partial snapshot (10m-old door sync, 7h 19m-old full check) renders single-unit text
    // as native left-aligned buttons whose symbol inherits the button's secondary-label foreground.
    let mut h = Harness::new(&plan, T0 - 10. * min);
    h.custom_status = Some((T0 - 10. * min, T0 - (7. * hr + 19. * min)));
    h.pump_calls();
    h.advance(10.);

    let stale_id = h.find("closures-stale");
    let sync_id = h.find("sync-status");
    assert_eq!(h.subtree_text(stale_id), "Last full check 7 hours ago");
    assert_eq!(
        h.subtree_text(sync_id),
        "Vehicle last synced with Lexus 10 minutes ago.\nLexy last checked just now."
    );

    let (images, _) = h.engine.image_and_vector_rows().unwrap();
    for (name, id) in [("closures-stale", stale_id), ("sync-status", sync_id)] {
        let item = h.scene.item(id).unwrap();
        assert_eq!(
            item.node.kind,
            exact_scene::Kind::Button as u32,
            "{name} must lower as a native button so UIKit applies ButtonFace alignment and foreground"
        );
        assert_eq!(
            item.node.x, 16.0,
            "{name} must align with the cards' 16 pt leading text edge"
        );
        let (face, _) = h
            .scene
            .row::<exact_scene::ButtonFace>(id)
            .unwrap_or_else(|| panic!("{name} must publish a ButtonFace row"));
        assert_eq!(face.style, 1, "{name} must use plain buttonStyle");
        assert_eq!(face.text_align, 1, "{name} must project leading horizontal alignment");
        assert_eq!(face.line_break, 2, "{name} must allow word wrapping");
        assert_eq!(
            (face.inset_top, face.inset_right, face.inset_bottom, face.inset_left),
            (0.0, 0.0, 0.0, 0.0),
            "{name} must zero contentInsets"
        );
        assert_eq!(
            (face.corner_style, face.corner_radius),
            (6, 0.0),
            "{name} must fix corner radius to 0 so capsule masking does not clip leading glyphs"
        );
    }
    let (_, stale_hatch) = h
        .scene
        .row::<exact_scene::Hatch>(stale_id)
        .expect("closures-stale must carry hatch=reflow so collapsing Doors & Windows animates it");
    assert_eq!(stale_hatch.split('\0').next(), Some("reflow"));

    let stale_children = &h.scene.item(stale_id).unwrap().children;
    let stale_icon = stale_children
        .iter()
        .find_map(|&cid| images.iter().find(|img| img.node == cid))
        .expect("closures-stale must include its symbol image");
    assert_eq!(stale_icon.source, "clock.arrow.circlepath");
    assert_eq!(
        (stale_icon.tint, stale_icon.tint_role),
        (None, None),
        "closures-stale symbol must defer tinting to UIButton.Configuration.baseForegroundColor"
    );

    // Both timestamp popovers are mounted unconditionally as native anchored popovers (kind == 3)
    // explaining the timestamps in user-friendly prose.
    let full_check_popover = h.find("full-check-popover");
    let sync_popover = h.find("sync-popover");
    for (name, id) in [
        ("full-check-popover", full_check_popover),
        ("sync-popover", sync_popover),
    ] {
        let (dialog, _) = h
            .scene
            .row::<exact_scene::Dialog>(id)
            .unwrap_or_else(|| panic!("{name} must publish a Dialog row"));
        assert_eq!(
            (dialog.kind, dialog.closedby),
            (3, 2),
            "{name} must lower as a light-dismissible native UIKit popover (kind=3, closedby=2)"
        );
    }
    let full_check_text = h.subtree_text(full_check_popover);
    assert!(
        full_check_text.contains("Last full check")
            && full_check_text.contains("Your car’s latest update only included the door locks.")
            && !full_check_text.contains("Unknown time"),
        "full-check-popover copy mismatch: {full_check_text}"
    );
    let sync_popover_text = h.subtree_text(sync_popover);
    assert!(
        sync_popover_text.contains("Vehicle last synced")
            && sync_popover_text.contains("Lexy last checked")
            && sync_popover_text.contains("without waking your car.")
            && !sync_popover_text.contains("Unknown time"),
        "sync-popover copy mismatch: {sync_popover_text}"
    );

    // 2. Simulate 3 hours of iOS sleep (wall clock advances +3h while monotonic performanceNow() pauses)
    // with a fresh 30s-old background refresh snapshot carrying the same car timestamps.
    // Rounding 7h 19m + 3h = 10h 19m -> 10 hours; 10m + 3h = 3h 10m -> 3 hours.
    h.send_page("hidden");
    h.wall_sleep_ms += 3. * hr;
    let wake_now = h.now_ms();
    h.custom_saved_status = Some((wake_now - 30_000., T0 - 10. * min, T0 - (7. * hr + 19. * min)));
    let status_before_wake = h.count("status");
    h.send_page("visible");
    h.advance(5.);

    assert_eq!(
        h.count("status"),
        status_before_wake,
        "fresh 30s-old bgSaved after 3h sleep must avoid redundant status GET"
    );
    let stale_after = h.find("closures-stale");
    let sync_after = h.find("sync-status");
    assert_eq!(h.subtree_text(stale_after), "Last full check 10 hours ago");
    assert_eq!(
        h.subtree_text(sync_after),
        "Vehicle last synced with Lexus 3 hours ago.\nLexy last checked just now."
    );

    // 3. Half-hour rounding boundary and day rounding: 7h 45m -> 8 hours ago; 36h -> 2 days ago.
    h.send_page("hidden");
    h.wall_sleep_ms += 2. * min;
    let now3 = h.now_ms();
    h.custom_status = Some((now3 - (7. * hr + 45. * min), now3 - 36. * hr));
    let status_before_stale_sleep = h.count("status");
    h.send_page("visible");
    h.advance(5.);
    assert_eq!(
        h.count("status"),
        status_before_stale_sleep + 1,
        "post-sleep wall clock must still trigger >=60s server-cache reread when monotonic clock paused"
    );
    let stale3 = h.find("closures-stale");
    let sync3 = h.find("sync-status");
    assert_eq!(h.subtree_text(stale3), "Last full check 2 days ago");
    assert_eq!(
        h.subtree_text(sync3),
        "Vehicle last synced with Lexus 8 hours ago.\nLexy last checked just now."
    );

    // 4. Full snapshot (closuresStaleMs = 0) hides closures-stale.
    h.send_page("hidden");
    h.wall_sleep_ms += 2. * min;
    h.custom_status = Some((h.now_ms() - 5. * min, 0.));
    h.send_page("visible");
    h.advance(5.);
    assert_eq!(
        h.find_opt("closures-stale"),
        None,
        "full snapshot with closuresStaleMs=0 must hide Last full check"
    );
    let sync4 = h.find("sync-status");
    assert_eq!(
        h.subtree_text(sync4),
        "Vehicle last synced with Lexus 5 minutes ago.\nLexy last checked just now."
    );

    // 5. Stale timestamp rounding to the same displayed unit as syncedMs hides the redundant caveat.
    h.send_page("hidden");
    h.wall_sleep_ms += 2. * min;
    let now5 = h.now_ms();
    h.custom_status = Some((now5 - (7. * hr + 10. * min), now5 - (7. * hr + 20. * min)));
    h.send_page("visible");
    h.advance(5.);
    assert_eq!(
        h.find_opt("closures-stale"),
        None,
        "closuresStaleMs rounding to the same relative time as syncedMs must not repeat the footer"
    );
}

#[test]
fn offline_and_data_state_banners_stay_mounted_across_tabs_and_sheets() {
    let plan = load_plan();
    let mut h = Harness::new(&plan, T0 - 60_000.);
    h.pump_calls();
    h.advance(10.);

    // 1. Active foreground offline shows immediately on Status and on Specs's first visit,
    //    shifts the existing body node without recreating it, emits exit animation metadata
    //    for leaving banners, and never unmounts or shifts either body across tabs or sheets.
    let status_body_id = h.find("status-body");
    let online_status_body_y = h.node_y("status-body");
    h.send_page("offline");
    let offline_id = h.find("offline");
    let status_body_y = h.node_y("status-body");
    assert_eq!(
        h.find("status-body"),
        status_body_id,
        "Status body must keep the same node identity when offline banner mounts so body-glide runs"
    );
    assert!(
        status_body_y > online_status_body_y,
        "Status body must shift downward when offline banner mounts (was {online_status_body_y}, now {status_body_y})"
    );
    let (offline_anim, _) = h
        .scene
        .row::<exact_scene::KeyframeAnim>(offline_id)
        .expect("Status offline banner must carry a KeyframeAnim row for its exit fade");
    assert_ne!(
        offline_anim.flags & exact_scene::motion::anim_flag::HAS_EXIT,
        0,
        "Status offline banner must declare an exit animation"
    );

    // First selection of Specs realizes its panel with the offline banner already mounted.
    h.press("tab-specs");
    let specs_offline_id = h.find("specs-offline");
    let specs_body_id = h.find("specs-body");
    let specs_body_y = h.node_y("specs-body");
    let (specs_offline_anim, _) = h
        .scene
        .row::<exact_scene::KeyframeAnim>(specs_offline_id)
        .expect("Specs offline banner must carry a KeyframeAnim row for its exit fade");
    assert_ne!(
        specs_offline_anim.flags & exact_scene::motion::anim_flag::HAS_EXIT,
        0,
        "Specs offline banner must declare an exit animation"
    );
    assert_eq!(
        h.find_opt("offline"),
        Some(offline_id),
        "Status offline banner must stay mounted on first switch to Specs"
    );

    for tab in ["tab-settings", "tab-status", "tab-specs", "tab-status"] {
        h.press(tab);
        assert_eq!(
            h.find_opt("offline"),
            Some(offline_id),
            "Status offline banner must stay mounted across tab switch to {tab}"
        );
        assert_eq!(
            h.find_opt("specs-offline"),
            Some(specs_offline_id),
            "Specs offline banner must stay mounted across tab switch to {tab}"
        );
        assert_eq!(
            h.node_y("status-body"),
            status_body_y,
            "Status body must not shift vertically on tab switch to {tab}"
        );
        assert_eq!(
            h.node_y("specs-body"),
            specs_body_y,
            "Specs body must not shift vertically on tab switch to {tab}"
        );
    }

    h.press("last-parked");
    assert_eq!(
        h.find_opt("offline"),
        Some(offline_id),
        "Status offline banner must stay mounted behind Last Parked sheet"
    );
    h.press("close-map");
    assert_eq!(
        h.find_opt("offline"),
        Some(offline_id),
        "Closing Last Parked must keep the same Status offline banner node"
    );

    h.send_page("online");
    assert_eq!(h.find_opt("offline"), None, "Status offline banner must clear on recovery");
    assert_eq!(h.find_opt("specs-offline"), None, "Specs offline banner must clear on recovery");
    assert_eq!(
        h.find("status-body"),
        status_body_id,
        "Status body must keep the same node identity when offline banner leaves so body-glide runs"
    );
    assert_eq!(
        h.node_y("status-body"),
        online_status_body_y,
        "Status body must return to its online y offset when offline banner leaves"
    );
    assert_eq!(
        h.find("specs-body"),
        specs_body_id,
        "Specs body must keep the same node identity when offline banner leaves"
    );
    assert!(
        h.node_y("specs-body") < specs_body_y,
        "Specs body must shift upward when Specs offline banner leaves"
    );

    // 2. Background return enforces one app-wide foreground grace second that tab switches do not reset.
    h.send_page("hidden");
    h.send_page("offline");
    h.advance(10_000.);
    assert_eq!(h.find_opt("offline"), None);
    h.send_page("visible");
    h.advance(500.);
    assert_eq!(h.find_opt("offline"), None, "Offline stays hidden during foreground grace");
    h.press("tab-specs");
    h.advance(499.);
    assert_eq!(h.find_opt("specs-offline"), None, "Grace window lasts a full 1000 ms");
    h.advance(1.);
    assert!(h.find_opt("offline").is_some(), "Status offline appears when foreground grace ends");
    assert!(
        h.find_opt("specs-offline").is_some(),
        "Specs offline appears when foreground grace ends without tab switch reset"
    );
    h.send_page("online");
    assert_eq!(h.find_opt("offline"), None);
    assert_eq!(h.find_opt("specs-offline"), None);

    // 3. Developer Data State "Offline — no cache" mounts both banners while on Settings and keeps
    //    their node identities and skeleton positions stable across every tab switch.
    h.choose_data_state("offline-empty");
    let empty_offline_id = h.find("offline");
    let empty_specs_offline_id = h.find("specs-offline");
    assert!(
        h.subtree_text(empty_offline_id).contains("Reconnect to see your vehicle."),
        "offline-empty banner copy mismatch"
    );
    let skeleton_y = h.node_y("skeleton");
    let specs_skeleton_y = h.node_y("specs-skeleton");

    for tab in ["tab-status", "tab-specs", "tab-status", "tab-settings", "tab-status"] {
        h.press(tab);
        assert_eq!(
            h.find_opt("offline"),
            Some(empty_offline_id),
            "offline-empty Status banner must not remount on tab switch to {tab}"
        );
        assert_eq!(
            h.find_opt("specs-offline"),
            Some(empty_specs_offline_id),
            "offline-empty Specs banner must not remount on tab switch to {tab}"
        );
        assert_eq!(
            h.node_y("skeleton"),
            skeleton_y,
            "offline-empty Status skeleton must not glide on tab switch to {tab}"
        );
        assert_eq!(
            h.node_y("specs-skeleton"),
            specs_skeleton_y,
            "offline-empty Specs skeleton must not glide on tab switch to {tab}"
        );
    }

    h.choose_data_state("live");
    assert_eq!(h.find_opt("offline"), None);
    assert_eq!(h.find_opt("specs-offline"), None);
}

#[test]
fn refresh_and_session_warnings_confirm_once_and_stay_stable_across_tabs() {
    let plan = load_plan();
    let mut h = Harness::new(&plan, T0 - 60_000.);
    h.pump_calls();
    h.advance(10.);

    // 1. A garage failure that confirms before Specs has ever been visited appears immediately on
    //    Specs's very first tab selection (no stale per-view confirmation or extra 1 s wait).
    h.garage_error = Some((503., "Service Unavailable"));
    h.pull_status();
    h.advance(999.);
    assert_eq!(h.find_opt("garage-error"), None, "Warning must stay hidden before 1000 ms");
    h.advance(1.);
    let initial_status_err = h.find("garage-error");
    h.press("tab-specs");
    let initial_specs_err = h.find("specs-garage-error");
    assert_eq!(
        h.find_opt("garage-error"),
        Some(initial_status_err),
        "Status banner must stay mounted on first visit to Specs"
    );
    h.press("tab-status");
    assert_eq!(h.find_opt("garage-error"), Some(initial_status_err));
    assert_eq!(h.find_opt("specs-garage-error"), Some(initial_specs_err));

    h.garage_error = None;
    h.pull_status();
    assert_eq!(h.find_opt("garage-error"), None);
    assert_eq!(h.find_opt("specs-garage-error"), None);

    // 2. A transient status failure that clears before 1000 ms never shows a banner.
    h.status_error = Some((503., "Service Unavailable"));
    h.pull_status();
    assert_eq!(h.find_opt("garage-error"), None);
    h.advance(999.);
    assert_eq!(h.find_opt("garage-error"), None, "Warning must stay hidden before 1000 ms");
    h.status_error = None;
    h.pull_status();
    h.advance(500.);
    assert_eq!(h.find_opt("garage-error"), None, "Recovered transient failure must never appear");

    // 3. A sustained status failure confirms at 1000 ms and stays mounted across tabs, sheets, and background return.
    h.status_error = Some((503., "Service Unavailable"));
    h.pull_status();
    h.advance(999.);
    assert_eq!(h.find_opt("garage-error"), None);
    h.advance(1.);
    let err_id = h.find("garage-error");
    assert_eq!(h.find_opt("specs-garage-error"), None, "Status-only failure must not warn Specs");

    for tab in ["tab-specs", "tab-settings", "tab-status", "tab-specs", "tab-status"] {
        h.press(tab);
        assert_eq!(
            h.find_opt("garage-error"),
            Some(err_id),
            "Confirmed Status warning must stay mounted immediately across tab switch to {tab}"
        );
    }

    h.press("last-parked");
    assert_eq!(h.find_opt("garage-error"), Some(err_id));
    h.press("close-map");
    assert_eq!(h.find_opt("garage-error"), Some(err_id));

    h.send_page("hidden");
    h.send_page("visible");
    assert_eq!(
        h.find_opt("garage-error"),
        Some(err_id),
        "Already confirmed failure stays visible across foreground return until a read clears it"
    );

    // 4. Recovery clears immediately, and an immediate subsequent failure (0 ms later) waits a full 1000 ms.
    h.status_error = None;
    h.pull_status();
    assert_eq!(h.find_opt("garage-error"), None, "Recovery must dismiss the warning immediately");

    h.status_error = Some((503., "Service Unavailable"));
    h.pull_status();
    assert_eq!(h.find_opt("garage-error"), None, "A new failure must not reuse an earlier confirmation");
    h.advance(999.);
    assert_eq!(h.find_opt("garage-error"), None);
    h.advance(1.);
    assert!(h.find_opt("garage-error").is_some());

    // 5. Backgrounding mid-quiescence cancels the pending timer; background time does not count.
    h.status_error = None;
    h.pull_status();
    assert_eq!(h.find_opt("garage-error"), None);

    h.status_error = Some((503., "Service Unavailable"));
    h.pull_status();
    h.advance(500.);
    assert_eq!(h.find_opt("garage-error"), None);
    h.send_page("hidden");
    h.advance(10_000.);
    assert_eq!(h.find_opt("garage-error"), None, "Hidden time must never confirm a warning");
    h.send_page("visible");
    h.advance(999.);
    assert_eq!(
        h.find_opt("garage-error"),
        None,
        "Returning to foreground must restart the 1000 ms quiescence window"
    );
    h.advance(1.);
    assert!(h.find_opt("garage-error").is_some());

    // 6. Status and Specs confirm independently: Specs confirming garage-error at 1000 ms must not
    //    prematurely confirm Status's session refusal that started at 500 ms.
    h.status_error = None;
    h.pull_status();
    assert_eq!(h.find_opt("garage-error"), None);

    h.garage_error = Some((503., "Service Unavailable"));
    h.pull_status();
    h.advance(500.);
    assert_eq!(h.find_opt("garage-error"), None);
    assert_eq!(h.find_opt("specs-garage-error"), None);

    h.status_error = Some((401., "Unauthorized"));
    h.pull_status();
    h.advance(500.);
    let specs_err_id = h.find("specs-garage-error");
    assert_eq!(
        h.find_opt("session-refused"),
        None,
        "Specs confirmation must not confirm Status's newer session refusal early"
    );
    h.advance(499.);
    assert_eq!(h.find_opt("session-refused"), None);
    h.advance(1.);
    let session_id = h.find("session-refused");

    for tab in ["tab-specs", "tab-status", "tab-settings", "tab-status"] {
        h.press(tab);
        assert_eq!(h.find_opt("session-refused"), Some(session_id));
        assert_eq!(h.find_opt("specs-garage-error"), Some(specs_err_id));
    }

    // 7. Developer Data State "Fetch error — cached data" confirms once while on Settings and stays
    //    mounted across Status and Specs tab switches with zero 1 s disappearance.
    h.garage_error = None;
    h.status_error = None;
    h.pull_status();
    assert_eq!(h.find_opt("session-refused"), None);
    assert_eq!(h.find_opt("specs-garage-error"), None);

    h.choose_data_state("error-cached");
    h.advance(999.);
    assert_eq!(h.find_opt("garage-error"), None);
    assert_eq!(h.find_opt("specs-garage-error"), None);
    h.advance(1.);
    let forced_status_id = h.find("garage-error");
    let forced_specs_id = h.find("specs-garage-error");

    for tab in ["tab-status", "tab-specs", "tab-status", "tab-settings", "tab-status"] {
        h.press(tab);
        assert_eq!(
            h.find_opt("garage-error"),
            Some(forced_status_id),
            "error-cached Status banner must stay mounted on tab switch to {tab}"
        );
        assert_eq!(
            h.find_opt("specs-garage-error"),
            Some(forced_specs_id),
            "error-cached Specs banner must stay mounted on tab switch to {tab}"
        );
    }
}
