// Hostless regression check for StatusScreen and SpecsScreen margins, safe-area scroll credit,
// and horizontal bounds across iPhone and iPhone Duo postures.
use exact_core_engine::CoreEngine;
use exact_engine_api::{
    Acknowledgement, Answered, Engine, Event, LayoutRegions, Question, SafeAreaInsets, SegmentRect,
    Verdict, Viewport, ViewportFold, ViewportSample,
};
use exact_plan::Plan;
use exact_scene::{ClipRect, ScrollExtent, Snapshot};

fn host(viewport: Viewport) -> exact_core_engine::HostInputs {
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
        viewport,
        platform: Box::new(Monospace),
        column: exact_kernel_style::style::metrics::Column::Web,
    }
}

fn sync(engine: &mut CoreEngine, scene: &mut Snapshot) {
    if let Some(revision) = engine.take_revision().expect("take revision") {
        let ack = Acknowledgement::new(
            revision.header.session,
            revision.header.revision,
            revision.header.generation,
        );
        scene.apply(&revision).expect("apply revision");
        assert_eq!(engine.acknowledge(ack), Verdict::Accepted);
    }
}

fn find(engine: &mut CoreEngine, test_id: &str) -> u32 {
    match engine
        .sync(Question::Find {
            test_id: test_id.into(),
        })
        .expect("find node")
    {
        Answered::Node(Some(id)) => id,
        other => panic!("missing testId={test_id}: {other:?}"),
    }
}

fn frame_in_scroll(scene: &Snapshot, scroll_id: u32, target_id: u32) -> (f32, f32) {
    fn walk(scene: &Snapshot, id: u32, target_id: u32, ox: f32) -> Option<(f32, f32)> {
        let item = scene.item(id)?;
        let x = ox + item.node.x;
        if id == target_id {
            return Some((x, item.node.width));
        }
        for &child in &item.children {
            if let Some(found) = walk(scene, child, target_id, x) {
                return Some(found);
            }
        }
        None
    }
    let root = scene.item(scroll_id).expect("scroll item");
    for &child in &root.children {
        if let Some(found) = walk(scene, child, target_id, 0.) {
            return found;
        }
    }
    panic!("node {target_id} not under scroll {scroll_id}");
}

fn assert_children_within(
    label: &str,
    scene: &Snapshot,
    id: u32,
    ox: f32,
    min_x: f32,
    max_x: f32,
    depth: usize,
) {
    let Some(item) = scene.item(id) else { return };
    let x = if depth == 0 { 0. } else { ox + item.node.x };
    let right = x + item.node.width;
    if depth > 0 && item.node.width > 0. {
        assert!(
            x >= min_x - 0.5 && right <= max_x + 0.5,
            "{label}: descendant id={id} kind={} spans {x:.1}..{right:.1}, outside [{min_x:.1}, {max_x:.1}]",
            item.node.kind
        );
    }
    if depth == 0 || scene.row::<ClipRect>(id).is_none() {
        for &child in &item.children {
            assert_children_within(label, scene, child, x, min_x, max_x, depth + 1);
        }
    }
}

struct Posture {
    name: &'static str,
    width: f32,
    height: f32,
    safe_area: SafeAreaInsets,
    margin_left: f32,
    margin_right: f32,
    fold: ViewportFold,
}

fn check_posture(plan: &Plan, posture: &Posture, specs: bool) {
    let label = format!("{} ({})", posture.name, if specs { "Specs" } else { "Status" });
    let mut sample = ViewportSample::from_viewport(Viewport {
        width: posture.width,
        height: posture.height,
        font: 17.,
    });
    sample.safe_area = posture.safe_area;
    sample.regions = LayoutRegions::some([[
        posture.safe_area.top,
        posture.margin_right,
        posture.safe_area.bottom,
        posture.margin_left,
    ]; 5]);
    sample.fold = posture.fold;

    let mut engine = CoreEngine::new(plan, 1, host(sample.viewport())).expect("engine");
    engine.open("/").expect("open");
    let mut scene = Snapshot::default();
    sync(&mut engine, &mut scene);
    assert_eq!(engine.resize_with_sample(sample), Verdict::Accepted);
    sync(&mut engine, &mut scene);

    if specs {
        let button = find(&mut engine, "go-specs");
        let _ = engine.post(Event::Press { node: button });
        let _ = engine.run();
        sync(&mut engine, &mut scene);
    }

    let scroll_tid = if specs { "specs-scroll" } else { "status-scroll" };
    let scroll_id = find(&mut engine, scroll_tid);
    let scroll_node = scene.item(scroll_id).expect("scroll node").node;
    assert_eq!(scroll_node.width, posture.width, "{label}: scroll width");

    // 1. Clipped horizontal scroll extent stays bounded at the port width (zero horizontal overflow).
    let extent = scene
        .row::<ScrollExtent>(scroll_id)
        .expect("scroll extent")
        .0;
    assert!(
        extent.width <= posture.width + 0.5,
        "{label}: horizontal extent {:.1} exceeds port {:.1}",
        extent.width,
        posture.width
    );

    // 2. Clipped horizontal scroll omits horizontal overlap from scroll_terms
    //    and layout-margins padding credits the matching safe-area edges.
    let terms = engine
        .scroll_terms(scene.header.revision, scroll_id)
        .expect("scroll terms");
    assert_eq!(
        (terms.overlap.left, terms.overlap.right),
        (0., 0.),
        "{label}: clipped horizontal scroll must omit side obstruction overlap"
    );
    let clearance = engine
        .scroll_clearance(scene.header.revision, scroll_id)
        .expect("scroll clearance");
    assert_eq!(
        clearance.credit.right, posture.safe_area.right,
        "{label}: right safe-area band must be fully credited by local layout-margin padding"
    );
    assert_eq!(
        clearance.credit.left, posture.safe_area.left,
        "{label}: left safe-area band credit mismatch"
    );

    // 3. Primary cards sit cleanly inside [margin_left, width - margin_right] (never flush 0..width).
    let max_x = posture.width - posture.margin_right;
    let body_tid = if specs { "specs-body" } else { "status-body" };
    let body_id = find(&mut engine, body_tid);
    let (bx, bw) = frame_in_scroll(&scene, scroll_id, body_id);
    assert!(
        (bx - posture.margin_left).abs() < 0.5 && (bx + bw - max_x).abs() < 0.5,
        "{label}: {body_tid} spans {bx:.1}..{:.1}, expected {:.1}..{max_x:.1}",
        bx + bw,
        posture.margin_left
    );
    assert_children_within(&label, &scene, scroll_id, 0., posture.margin_left, max_x, 0);

    // 4. Book mode keeps leading and trailing columns on opposite sides of the hinge.
    if posture.fold.posture == 1 && posture.fold.cols == 2 {
        let lead_tid = if specs { "specs-vehicle" } else { "hero" };
        let trail_tid = if specs { "specs-right" } else { "controls-column" };
        let (lx, lw) = frame_in_scroll(&scene, scroll_id, find(&mut engine, lead_tid));
        let (rx, rw) = frame_in_scroll(&scene, scroll_id, find(&mut engine, trail_tid));
        assert!(
            (lx - posture.margin_left).abs() < 0.5 && lx + lw <= posture.fold.hinge_x + 0.5,
            "{label}: {lead_tid} spans {lx:.1}..{:.1}, crosses hinge at {}",
            lx + lw,
            posture.fold.hinge_x
        );
        let hinge_end = posture.fold.hinge_x + posture.fold.hinge_w;
        assert!(
            rx >= hinge_end - 0.5 && rx + rw <= max_x + 0.5,
            "{label}: {trail_tid} spans {rx:.1}..{:.1}, expected inside [{hinge_end:.1}, {max_x:.1}]",
            rx + rw
        );
    }

    // 5. Local view-margin geometry overrides document margins (e.g. a modal sheet on closed Duo
    //    reports its own symmetric margins rather than the window's 84pt side rail).
    let mut cursor = 0;
    let mut target = None;
    while let Some((owner, fields)) = engine.next_view_geometry(&mut cursor) {
        if owner.node == scroll_id && fields & 1 != 0 {
            target = Some(owner);
            break;
        }
    }
    let scroll_owner = target.expect("SafeScroll must request local view-margin geometry");
    let local_left = 24.;
    let local_right = 28.;
    let local_regions = LayoutRegions::some([[
        posture.safe_area.top,
        local_right,
        posture.safe_area.bottom,
        local_left,
    ]; 5]);
    assert_eq!(
        engine.update_view_geometry(scene.header.revision, scroll_owner, local_regions, None),
        Verdict::Accepted,
        "{label}: update_view_geometry must update SafeScroll local margins"
    );
    sync(&mut engine, &mut scene);
    let (lx, lw) = frame_in_scroll(&scene, scroll_id, body_id);
    let expected_right = posture.width - local_right;
    assert!(
        (lx - local_left).abs() < 0.5 && (lx + lw - expected_right).abs() < 0.5,
        "{label}: {body_tid} ignored local view margins: spans {lx:.1}..{:.1}, expected {local_left:.1}..{expected_right:.1}",
        lx + lw
    );

    // 6. Timestamp popovers stay bounded within the layout-margin safe width at both default and
    //    XXL Dynamic Type sizes so UIKit never clips prose on narrow screens or Duo's 84pt rail.
    if !specs {
        let usable = posture.width - posture.margin_left - posture.margin_right;
        for font in [17., 21.] {
            if font != sample.font {
                let mut sized = sample;
                sized.font = font;
                assert_eq!(engine.resize_with_sample(sized), Verdict::Accepted);
                sync(&mut engine, &mut scene);
            }
            for tid in ["full-check-popover", "sync-popover"] {
                let pop_id = find(&mut engine, tid);
                let pop = scene.item(pop_id).expect("popover item").node;
                let cap = usable.min(21. * font);
                assert!(
                    pop.width > 0. && pop.width <= cap + 0.5,
                    "{label} (font={font}): {tid} width {:.1} exceeds safe cap {cap:.1}",
                    pop.width
                );
                assert_children_within(&format!("{label} {tid} font={font}"), &scene, pop_id, 0., 0., pop.width, 0);
            }
        }
    }
}

fn press_tab(engine: &mut CoreEngine, scene: &mut Snapshot, button_tid: &str) {
    let button = find(engine, button_tid);
    let _ = engine.post(Event::Press { node: button });
    let _ = engine.run();
    sync(engine, scene);
}

fn check_vertical_scroll_invariants(plan: &Plan, posture: &Posture) {
    let mut sample = ViewportSample::from_viewport(Viewport {
        width: posture.width,
        height: posture.height,
        font: 17.,
    });
    sample.safe_area = posture.safe_area;
    sample.regions = LayoutRegions::some([[
        posture.safe_area.top,
        posture.margin_right,
        posture.safe_area.bottom,
        posture.margin_left,
    ]; 5]);
    sample.fold = posture.fold;

    let mut engine = CoreEngine::new(plan, 1, host(sample.viewport())).expect("engine");
    engine.open("/").expect("open");
    let mut scene = Snapshot::default();
    sync(&mut engine, &mut scene);
    assert_eq!(engine.resize_with_sample(sample), Verdict::Accepted);
    sync(&mut engine, &mut scene);

    // 1. Standalone LockScreen: UIKit owns vertical safe areas, content fits without phantom vertical
    //    scroll on every posture, and Try Demo sits 4pt inside the safe top (never double-offset).
    press_tab(&mut engine, &mut scene, "go-login");
    let login_scroll = find(&mut engine, "sign-in");
    let login_col = find(&mut engine, "sign-in-column");
    let try_demo = find(&mut engine, "try-demo");
    let login_clearance = engine
        .scroll_clearance(scene.header.revision, login_scroll)
        .expect("login scroll clearance");
    assert_eq!(
        (login_clearance.credit.top, login_clearance.credit.bottom),
        (0., 0.),
        "{} (Login): vertical safe areas belong to UIKit, not SafeScroll padding",
        posture.name
    );
    let col_h = scene.item(login_col).expect("sign-in-column").node.height;
    let safe_h = posture.height - posture.safe_area.top - posture.safe_area.bottom;
    assert!(
        col_h <= safe_h + 0.5,
        "{} (Login): sign-in-column height {col_h:.1} exceeds safe viewport height {safe_h:.1}",
        posture.name
    );
    let mark = scene.item(find(&mut engine, "lexy-mark")).expect("lexy-mark").node;
    let is_tabletop = posture.fold.posture == 1 && posture.fold.rows == 2;
    let expected_mark = if is_tabletop {
        32.
    } else if posture.height < 700. {
        96.
    } else {
        120.
    };
    assert!(
        (mark.width - expected_mark).abs() < 0.5 && (mark.height - expected_mark).abs() < 0.5,
        "{} (Login): lexy-mark is {:.1}x{:.1}, expected {expected_mark:.1}x{expected_mark:.1}",
        posture.name,
        mark.width,
        mark.height
    );
    let demo_y = scene.item(try_demo).expect("try-demo").node.y;
    assert!(
        (demo_y - 4.).abs() < 0.5,
        "{} (Login): try-demo y={demo_y:.1}, expected 4.0 (no double safe-area top offset)",
        posture.name
    );

    // 2. FeedbackScreen with collapsed Redacted Diagnostics: collapsed detail must not inflate ScrollExtent.
    press_tab(&mut engine, &mut scene, "go-feedback");
    let fb_scroll = find(&mut engine, "feedback-scroll");
    let fb_col = find(&mut engine, "feedback-column");
    let fb_col_h = scene.item(fb_col).expect("feedback-column").node.height;
    let fb_extent = scene
        .row::<ScrollExtent>(fb_scroll)
        .expect("feedback scroll extent")
        .0;
    assert!(
        fb_extent.height <= fb_col_h + 0.5,
        "{} (Feedback): collapsed scroll extent {:.1} exceeds feedback-column height {fb_col_h:.1}",
        posture.name,
        fb_extent.height
    );

    // 3. Empty StatusScreen and SpecsScreen: scroll port shrinks to the safe height so min-height="100%"
    //    centers the empty state with zero phantom vertical travel.
    for (btn, scroll_tid, label) in [
        ("go-status-empty", "status-scroll", "Status empty"),
        ("go-specs-empty", "specs-scroll", "Specs empty"),
    ] {
        press_tab(&mut engine, &mut scene, btn);
        let sid = find(&mut engine, scroll_tid);
        let snode = scene.item(sid).expect("empty scroll node").node;
        assert!(
            (snode.height - safe_h).abs() < 0.5,
            "{} ({label}): scroll height {:.1} should match safe viewport height {safe_h:.1}",
            posture.name,
            snode.height
        );
        let extent = scene.row::<ScrollExtent>(sid).expect("empty scroll extent").0;
        assert!(
            extent.height <= snode.height + 0.5,
            "{} ({label}): empty scroll extent {:.1} exceeds port height {:.1}",
            posture.name,
            extent.height,
            snode.height
        );
    }
}

#[test]
fn status_and_specs_keep_margins_and_zero_horizontal_overflow_across_duo_postures() {
    let plan_path = std::env::var("LEXY_DUO_LAYOUT_PLAN").expect("LEXY_DUO_LAYOUT_PLAN");
    let plan = Plan::decode(&std::fs::read(&plan_path).expect("read plan")).expect("decode plan");
    let postures = [
        Posture {
            name: "iPhone portrait",
            width: 390.,
            height: 844.,
            safe_area: SafeAreaInsets { top: 59., bottom: 34., ..Default::default() },
            margin_left: 16.,
            margin_right: 16.,
            fold: ViewportFold::default(),
        },
        Posture {
            name: "Folded Duo portrait (84pt right rail)",
            width: 466.,
            height: 678.,
            safe_area: SafeAreaInsets { right: 84., bottom: 34., ..Default::default() },
            margin_left: 20.,
            margin_right: 84.,
            fold: ViewportFold::default(),
        },
        Posture {
            name: "Unfolded Duo portrait continuous",
            width: 669.,
            height: 951.,
            safe_area: SafeAreaInsets { top: 82., bottom: 34., ..Default::default() },
            margin_left: 20.,
            margin_right: 20.,
            fold: ViewportFold::default(),
        },
        Posture {
            name: "Unfolded Duo landscape continuous (84pt right rail)",
            width: 951.,
            height: 669.,
            safe_area: SafeAreaInsets { right: 84., bottom: 34., ..Default::default() },
            margin_left: 20.,
            margin_right: 84.,
            fold: ViewportFold::default(),
        },
        Posture {
            name: "Unfolded Duo book mode",
            width: 669.,
            height: 951.,
            safe_area: SafeAreaInsets { top: 82., bottom: 34., ..Default::default() },
            margin_left: 20.,
            margin_right: 20.,
            fold: ViewportFold {
                posture: 1,
                cols: 2,
                rows: 1,
                separating: true,
                hinge_x: 320.,
                hinge_w: 29.,
                hinge_y: 0.,
                hinge_h: 0.,
                segment_count: 2,
                segments: [
                    SegmentRect::new(0., 0., 320., 951.),
                    SegmentRect::new(349., 0., 320., 951.),
                    SegmentRect::new(0., 0., 0., 0.),
                    SegmentRect::new(0., 0., 0., 0.),
                ],
            },
        },
    ];
    for posture in &postures {
        check_posture(&plan, posture, false);
        check_posture(&plan, posture, true);
        check_vertical_scroll_invariants(&plan, posture);
    }
    let tabletop = Posture {
        name: "Unfolded Duo tabletop",
        width: 951.,
        height: 669.,
        safe_area: SafeAreaInsets { right: 84., bottom: 34., ..Default::default() },
        margin_left: 20.,
        margin_right: 84.,
        fold: ViewportFold {
            posture: 1,
            cols: 1,
            rows: 2,
            separating: true,
            hinge_x: 0.,
            hinge_w: 0.,
            hinge_y: 320.,
            hinge_h: 29.,
            segment_count: 2,
            segments: [
                SegmentRect::new(0., 0., 951., 320.),
                SegmentRect::new(0., 349., 951., 320.),
                SegmentRect::new(0., 0., 0., 0.),
                SegmentRect::new(0., 0., 0., 0.),
            ],
        },
    };
    check_vertical_scroll_invariants(&plan, &tabletop);
}
