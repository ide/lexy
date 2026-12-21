// Hostless behavioral regression test for Lexy's compiled app.plan wake, visibility, and resume policy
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
        column: exact_kernel_style::style::metrics::Column::Web,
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

fn garage_value(plan: &Plan, asked_ms: f64) -> Value {
    let ty = source_ty(plan, "garage");
    build_record(
        plan,
        ty,
        &[
            ("ok", Value::Bool(true)),
            ("status", Value::Number(200.)),
            ("car", car_value(plan)),
            ("carCount", Value::Number(1.)),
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
            ("status", Value::Number(200.)),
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
            ("askedMs", Value::Number(fetched_ms)),
        ],
    )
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
            "garage" => garage_value(self.plan, now),
            "status" => match self.custom_status {
                Some((occurred, stale)) => status_value_with(self.plan, now, occurred, stale),
                None => status_value(self.plan, now),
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

    // 1. Partial snapshot (10m-old door sync, 6h-old full check) renders distinct, natural text with no "unknown"
    let mut h = Harness::new(&plan, T0 - 10. * min);
    h.custom_status = Some((T0 - 10. * min, T0 - 6. * hr));
    h.pump_calls();
    h.advance(10.);

    let stale_id = h.find("closures-stale");
    let synced_id = h.find("synced-line");
    let checked_id = h.find("checked-line");
    assert_eq!(h.subtree_text(stale_id), "Last full check 6 hours ago");
    assert_eq!(
        h.subtree_text(synced_id),
        "Vehicle last synced with Lexus 10 minutes ago."
    );
    assert_eq!(
        h.subtree_text(checked_id),
        "Lexy checked for data just now."
    );

    // 2. Simulate 3 hours of iOS sleep (wall clock advances +3h while monotonic performanceNow() pauses)
    // with a fresh 30s-old background refresh snapshot carrying the same car timestamps.
    h.send_page("hidden");
    h.wall_sleep_ms += 3. * hr;
    let wake_now = h.now_ms();
    h.custom_saved_status = Some((wake_now - 30_000., T0 - 10. * min, T0 - 6. * hr));
    let status_before_wake = h.count("status");
    h.send_page("visible");
    h.advance(5.);

    assert_eq!(
        h.count("status"),
        status_before_wake,
        "fresh 30s-old bgSaved after 3h sleep must avoid redundant status GET"
    );
    let stale_after = h.find("closures-stale");
    let synced_after = h.find("synced-line");
    let checked_after = h.find("checked-line");
    assert_eq!(h.subtree_text(stale_after), "Last full check 9 hours ago");
    assert_eq!(
        h.subtree_text(synced_after),
        "Vehicle last synced with Lexus 3 hours 10 minutes ago."
    );
    assert_eq!(
        h.subtree_text(checked_after),
        "Lexy checked for data just now."
    );

    // 3. Simulate another 2-minute sleep where monotonic time stays frozen: wallClock sync must still
    // trigger the 60-second staleness reread, and a full snapshot (closuresStaleMs = 0) hides closures-stale.
    h.send_page("hidden");
    h.wall_sleep_ms += 2. * min;
    h.custom_status = Some((h.now_ms() - 5. * min, 0.));
    let status_before_stale_sleep = h.count("status");
    h.send_page("visible");
    h.advance(5.);
    assert_eq!(
        h.count("status"),
        status_before_stale_sleep + 1,
        "post-sleep wall clock must still trigger >=60s server-cache reread when monotonic clock paused"
    );
    assert_eq!(
        h.find_opt("closures-stale"),
        None,
        "full snapshot with closuresStaleMs=0 must hide Last full check"
    );
    let synced_full = h.find("synced-line");
    assert_eq!(
        h.subtree_text(synced_full),
        "Vehicle last synced with Lexus 5 minutes ago."
    );

    // 4. Stale timestamp within the same displayed minute as syncedMs hides the redundant caveat
    h.send_page("hidden");
    h.wall_sleep_ms += 2. * min;
    let now4 = h.now_ms();
    h.custom_status = Some((now4 - 5. * min, now4 - 5. * min - 20_000.));
    h.send_page("visible");
    h.advance(5.);
    assert_eq!(
        h.find_opt("closures-stale"),
        None,
        "closuresStaleMs rounding to the same relative time as syncedMs must not repeat the footer"
    );
}
