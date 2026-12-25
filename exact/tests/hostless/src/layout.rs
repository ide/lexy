//! The screens of layout.contract on an iPhone and in each posture of an iPhone Duo: their margins and safe areas, and
//! that nothing scrolls which should not
use crate::support::{plan, Screen};
use exact_engine_api::{LayoutRegions, SafeAreaInsets, SegmentRect, Verdict, Viewport, ViewportFold, ViewportSample};
use exact_plan::Plan;
use exact_scene::{ClipRect, ScrollExtent};
use std::sync::LazyLock;

static LAYOUT: LazyLock<Plan> = LazyLock::new(|| plan("layout.plan"));

/// A window, with the margins that UIKit gives its content
struct Posture {
    name: &'static str,
    size: (f32, f32),
    safe_area: SafeAreaInsets,
    margins: (f32, f32),
    fold: ViewportFold,
}

const FLAT: SafeAreaInsets = SafeAreaInsets { top: 82., right: 0., bottom: 34., left: 0. };
/// The status bar of a Duo that lies on its side, or is closed, takes a rail at the right
const RAIL: SafeAreaInsets = SafeAreaInsets { top: 0., right: 84., bottom: 34., left: 0. };

fn postures() -> [Posture; 6] {
    let flat = ViewportFold::default();
    let segments = |first, second| [first, second, SegmentRect::new(0., 0., 0., 0.), SegmentRect::new(0., 0., 0., 0.)];
    let folded = ViewportFold { posture: 1, separating: true, segment_count: 2, ..flat };
    [
        Posture {
            name: "iPhone",
            size: (390., 844.),
            safe_area: SafeAreaInsets { top: 59., bottom: 34., ..FLAT },
            margins: (16., 16.),
            fold: flat,
        },
        Posture { name: "closed Duo", size: (466., 678.), safe_area: RAIL, margins: (20., 84.), fold: flat },
        Posture { name: "Duo upright", size: (669., 951.), safe_area: FLAT, margins: (20., 20.), fold: flat },
        Posture { name: "Duo on its side", size: (951., 669.), safe_area: RAIL, margins: (20., 84.), fold: flat },
        Posture {
            name: "Duo as a book",
            size: (669., 951.),
            safe_area: FLAT,
            margins: (20., 20.),
            fold: ViewportFold {
                cols: 2, rows: 1, hinge_x: 320., hinge_w: 29.,
                segments: segments(SegmentRect::new(0., 0., 320., 951.), SegmentRect::new(349., 0., 320., 951.)),
                ..folded
            },
        },
        Posture {
            name: "Duo as a laptop",
            size: (951., 669.),
            safe_area: RAIL,
            margins: (20., 84.),
            fold: ViewportFold {
                cols: 1, rows: 2, hinge_y: 320., hinge_h: 29.,
                segments: segments(SegmentRect::new(0., 0., 951., 320.), SegmentRect::new(0., 349., 951., 320.)),
                ..folded
            },
        },
    ]
}

impl Posture {
    fn is_book(&self) -> bool {
        self.fold.cols == 2 && self.fold.posture == 1
    }

    fn is_laptop(&self) -> bool {
        self.fold.rows == 2 && self.fold.posture == 1
    }

    fn safe_height(&self) -> f32 {
        self.size.1 - self.safe_area.top - self.safe_area.bottom
    }

    fn margins_of(&self, (left, right): (f32, f32)) -> LayoutRegions {
        LayoutRegions::some([[self.safe_area.top, right, self.safe_area.bottom, left]; 5])
    }

    fn sample(&self, font: f32) -> ViewportSample {
        let (width, height) = self.size;
        let mut sample = ViewportSample::from_viewport(Viewport { width, height, font });
        sample.safe_area = self.safe_area;
        sample.regions = self.margins_of(self.margins);
        sample.fold = self.fold;
        sample
    }

    fn open(&self) -> Screen {
        Screen::open(&LAYOUT, self.sample(17.))
    }
}

/// Where a node starts and ends across, in the coordinates of a scroll view's content
fn span(screen: &mut Screen, scroll: u32, id: &str) -> (f32, f32) {
    let node = screen.find(id);
    let mut found = None;
    screen.walk(scroll, &mut |each, above| {
        if each == node {
            // Leave out the scroll view itself, whose own place is not in its content
            let left: f32 = above[1..].iter().chain([&node]).map(|&node| screen.node(node).x).sum();
            found = Some((left, left + screen.node(node).width));
        }
    });
    found.unwrap_or_else(|| panic!("{id} is not in the scroll view"))
}

fn assert_near(name: &str, found: impl IntoIterator<Item = f32>, expected: impl IntoIterator<Item = f32>) {
    let (found, expected): (Vec<_>, Vec<_>) = (found.into_iter().collect(), expected.into_iter().collect());
    let is_near = found.len() == expected.len() && found.iter().zip(&expected).all(|(a, b)| (a - b).abs() < 0.5);
    assert!(is_near, "{name}: {found:?} is not {expected:?}");
}

/// Checks that what a node shows stays between two edges, down to what clips its own content
fn assert_inside(name: &str, screen: &Screen, root: u32, edges: (f32, f32)) {
    fn step(name: &str, screen: &Screen, node: u32, left: f32, edges: (f32, f32)) {
        let shown = screen.node(node);
        let (left, right) = (left + shown.x, left + shown.x + shown.width);
        assert!(
            shown.width <= 0. || (left >= edges.0 - 0.5 && right <= edges.1 + 0.5),
            "{name}: node {node} spans {left}..{right}, outside {edges:?}"
        );
        if screen.scene.row::<ClipRect>(node).is_none() {
            for &child in &screen.scene.item(node).unwrap().children {
                step(name, screen, child, left, edges);
            }
        }
    }
    for &child in &screen.scene.item(root).unwrap().children {
        step(name, screen, child, 0., edges);
    }
}

/// Checks that the cards of a grid stand beside or above each other, and each on one side of a hinge
fn assert_apart(name: &str, screen: &mut Screen, grid: &str, hinge: Option<(f32, f32)>) {
    let grid = screen.find(grid);
    let cards: Vec<_> = screen.scene.item(grid).unwrap().children.iter().map(|&card| screen.node(card)).collect();
    for (i, a) in cards.iter().enumerate() {
        for b in &cards[i + 1..] {
            let is_beside = a.x + a.width <= b.x + 0.5 || b.x + b.width <= a.x + 0.5;
            let is_above = a.y + a.height <= b.y + 0.5 || b.y + b.height <= a.y + 0.5;
            assert!(is_beside || is_above, "{name}: {a:?} covers {b:?}");
        }
        let is_clear = hinge.is_none_or(|(start, end)| a.x + a.width <= start + 0.5 || a.x >= end - 0.5);
        assert!(is_clear, "{name}: {a:?} crosses the hinge at {hinge:?}");
    }
}

fn extent(screen: &Screen, scroll: u32) -> (f32, f32) {
    let (extent, _) = screen.scene.row::<ScrollExtent>(scroll).unwrap();
    (extent.width, extent.height)
}

/// Two columns where both fit, each on its side of a hinge, and otherwise one
#[test]
fn the_cards_of_a_screen_fill_its_margins_and_clear_the_hinge() {
    for posture in postures() {
        let is_wide = posture.is_book() || posture.size.0 >= 700.;
        let is_wide_tool = is_wide && !posture.is_laptop();
        let width = posture.size.0;
        let edges = (posture.margins.0, width - posture.margins.1);
        let hinge = posture.is_book().then_some((posture.fold.hinge_x, posture.fold.hinge_x + posture.fold.hinge_w));
        let mut screen = posture.open();
        for (button, scroll, grid, leading, trailing, is_split) in [
            (None, "status-scroll", "status-body", "hero", "controls-column", is_wide),
            (Some("go-specs"), "specs-scroll", "specs-body", "specs-vehicle", "specs-right", is_wide),
            (Some("go-updates"), "updates-panes-scroll", "updates-panes", "updates-details", "updates-actions", is_wide_tool),
            (Some("go-performance"), "performance-panes-scroll", "performance-panes", "performance-recent-list", "performance-medians-list", is_wide_tool),
        ] {
            let name = format!("{}, {grid}", posture.name);
            if let Some(button) = button {
                screen.press(button);
            }
            let scroll = screen.find(scroll);
            assert_eq!(screen.node(scroll).width, width, "{name}");
            assert!(extent(&screen, scroll).0 <= width + 0.5, "{name} scrolls sideways");

            // The content's own margins cover the safe areas at the sides, so the scroll view adds none
            let revision = screen.scene.header.revision;
            let overlap = screen.engine.scroll_terms(revision, scroll).unwrap().overlap;
            assert_eq!((overlap.left, overlap.right), (0., 0.), "{name}");
            let credit = screen.engine.scroll_clearance(revision, scroll).unwrap().credit;
            assert_eq!((credit.left, credit.right), (posture.safe_area.left, posture.safe_area.right), "{name}");

            let (left, right) = span(&mut screen, scroll, grid);
            assert_near(&name, [left, right], [edges.0, edges.1]);
            assert_inside(&name, &screen, scroll, edges);
            assert_apart(&name, &mut screen, grid, hinge.map(|(start, end)| (start - left, end - left)));

            let (left, right) = span(&mut screen, scroll, leading);
            if is_split {
                let gap = hinge.unwrap_or((right, right + 16.));
                let (start, end) = span(&mut screen, scroll, trailing);
                assert_near(&name, [left, right, start, end], [edges.0, gap.0, gap.1, edges.1]);
            } else {
                assert_near(&name, [left, right], [edges.0, edges.1]);
            }

            if grid == "status-body" {
                let header = screen.find("controls-header");
                let pair = &screen.scene.item(header).unwrap().children;
                let (title, states) = (screen.node(pair[0]), screen.node(pair[1]));
                if states.y < title.y + title.height {
                    assert_near(&format!("{name}, controls-header center"), [title.y + title.height / 2.], [states.y + states.height / 2.]);
                }
                // Status titles and pills leave line-height unset so UIKit's natural SF Pro line box centers glyphs optically
                assert_near(&format!("{name}, section title natural height"), [title.height], [17. * 1.2]);
                for id in ["lock-state", "engine-state"] {
                    let row = screen.find(id);
                    let parts = &screen.scene.item(row).unwrap().children;
                    let (icon, label) = (screen.node(parts[0]), screen.node(parts[1]));
                    assert_near(&format!("{name}, {id} alignment"), [icon.y + icon.height / 2., label.height], [label.y + label.height / 2., 17. * 0.8235 * 1.2]);
                }
            }
        }
    }
}

/// On a closed Duo, only the window has room for the status bar at one side, and a sheet has margins of its own
#[test]
fn a_scroll_view_s_own_margins_win_over_the_window_s() {
    for posture in postures() {
        let mut screen = posture.open();
        for (button, scroll, body) in [(None, "status-scroll", "status-body"), (Some("go-specs"), "specs-scroll", "specs-body")] {
            if let Some(button) = button {
                screen.press(button);
            }
            let scroll = screen.find(scroll);
            let mut cursor = 0;
            let owner = std::iter::from_fn(|| screen.engine.next_view_geometry(&mut cursor))
                .find_map(|(owner, fields)| (owner.node == scroll && fields & 1 != 0).then_some(owner))
                .expect("the scroll view asks for its margins");
            let (left, right) = (24., 28.);
            let revision = screen.scene.header.revision;
            let updated = screen.engine.update_view_geometry(revision, owner, posture.margins_of((left, right)), None);
            assert_eq!(updated, Verdict::Accepted, "{}", posture.name);
            screen.present();
            let (start, end) = span(&mut screen, scroll, body);
            assert_near(&format!("{}, {body}", posture.name), [start, end], [left, posture.size.0 - right]);
        }
    }
}

/// UIKit clips a popover that is wider than the room between the margins, and an empty screen fills the safe area without scrolling
#[test]
fn popovers_and_empty_screens_fit_without_scrolling() {
    for posture in postures() {
        let mut screen = posture.open();
        for font in [17., 21.] {
            if font != 17. {
                screen.resize(posture.sample(font));
            }
            let room = (posture.size.0 - posture.margins.0 - posture.margins.1).min(21. * font);
            for id in ["full-check-popover", "sync-popover"] {
                let name = format!("{}, {id}, {font} pt text", posture.name);
                let popover = screen.find(id);
                let width = screen.node(popover).width;
                assert!(width > 0. && width <= room + 0.5, "{name}: {width} of {room}");
                assert_inside(&name, &screen, popover, (0., width));
            }
        }
        screen.resize(posture.sample(17.));
        for (button, scroll) in [("go-status-empty", "status-scroll"), ("go-specs-empty", "specs-scroll")] {
            screen.press(button);
            let scroll = screen.find(scroll);
            let height = screen.node(scroll).height;
            assert_near(posture.name, [height], [posture.safe_height()]);
            assert!(extent(&screen, scroll).1 <= height + 0.5, "{}: {button}", posture.name);
        }
    }
}

/// Forms keep to the side after the hinge in a book, fit sign-in without scrolling, and add no height for closed diagnostics
#[test]
fn forms_fit_their_side_of_a_hinge_and_avoid_extra_scrolling() {
    for posture in postures() {
        let start = if posture.is_book() { posture.fold.hinge_x + posture.fold.hinge_w } else { posture.margins.0 };
        let mut screen = posture.open();

        // Sign-in: UIKit insets the form at top and bottom, so its own layout must not
        screen.press("go-login");
        let sign_in_scroll = screen.find("sign-in");
        let credit = screen.engine.scroll_clearance(screen.scene.header.revision, sign_in_scroll).unwrap().credit;
        assert_eq!((credit.top, credit.bottom), (0., 0.), "{}", posture.name);
        let (left, right) = span(&mut screen, sign_in_scroll, "sign-in-column");
        assert_near(&format!("{}, sign-in-column", posture.name), [left, right], [start, posture.size.0 - posture.margins.1]);
        let sign_in_column = screen.find("sign-in-column");
        assert_inside(&format!("{}, sign-in-column", posture.name), &screen, sign_in_column, (0., right - left));
        let height = screen.node(sign_in_column).height;
        assert!(height <= posture.safe_height() + 0.5, "{}: {height} of {}", posture.name, posture.safe_height());
        let mark = screen.find("lexy-mark");
        let mark = screen.node(mark);
        let size = if posture.is_laptop() { 32. } else if posture.size.1 < 700. { 96. } else { 120. };
        assert_near(posture.name, [mark.width, mark.height, screen.y("try-demo")], [size, size, 4.]);

        // Feedback: aligns with the same hinge rule and keeps closed diagnostics from adding scroll height
        screen.press("go-feedback");
        let feedback_scroll = screen.find("feedback-scroll");
        let (left, right) = span(&mut screen, feedback_scroll, "feedback-column");
        assert_near(&format!("{}, feedback-column", posture.name), [left, right], [start, posture.size.0 - posture.margins.1]);
        let feedback_column = screen.find("feedback-column");
        assert_inside(&format!("{}, feedback-column", posture.name), &screen, feedback_column, (0., right - left));
        assert!(extent(&screen, feedback_scroll).1 <= screen.node(feedback_column).height + 0.5, "{}", posture.name);
    }
}
