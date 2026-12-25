//! Cards that open in place and grouped cards that clip pressed rows
use crate::fakes::launch;
use crate::support::Screen;
use exact_scene::{flag, ClipRect, Hatch};

impl Screen {
    /// Whether the boxes that clip a node leave any of it to see, wherever its scroll view is
    fn is_seen(&self, node: u32) -> bool {
        let own = self.node(node);
        let (mut left, mut top, mut right, mut bottom) = (0., 0., own.width, own.height);
        let mut at = own;
        while let Some(id) = self.scene.parent(at.node).filter(|&id| self.node(id).flags & flag::SCROLLS == 0) {
            (left, top, right, bottom) = (left + at.x, top + at.y, right + at.x, bottom + at.y);
            if let Some((clip, _)) = self.scene.row::<ClipRect>(id) {
                (left, right) = (left.max(clip.x), right.min(clip.x + clip.width));
                (top, bottom) = (top.max(clip.y), bottom.min(clip.y + clip.height));
            }
            at = self.node(id);
        }
        left < right && top < bottom
    }

    fn shows(&mut self, id: &str) -> bool {
        let root = self.find(id);
        let mut shows = false;
        self.walk(root, &mut |node, _| shows |= self.is_seen(node));
        shows
    }
}

/// Closed disclosure cards hide their detail at launch and after closing, and every disclosure and grouped card carries a scene clip
#[test]
fn closed_disclosure_and_grouped_cards_clip_their_contents() {
    let mut app = launch([]);
    let mut wrong = Vec::new();
    for (toggle, detail) in [("toggle-more", "more-detail"), ("toggle-closures", "closures-detail")] {
        for (step, is_open) in [("at launch", false), ("opened", true), ("closed again", false)] {
            if step != "at launch" {
                app.press(toggle);
            }
            if app.screen.shows(detail) != is_open {
                wrong.push(format!("{detail} {step}"));
            }
            // Keep closed More controls buttons disabled so Exact preserves their opaque label ink while collapsing
            if detail == "more-detail" && app.screen.is_disabled("command-trunk-lock") == is_open {
                wrong.push(format!("command-trunk-lock disabled mismatch {step}"));
            }
        }
    }
    assert!(wrong.is_empty(), "{wrong:?}");

    crate::settings::open(&mut app, "report-problem");
    let root = app.screen.find("lexy");
    let (mut cards, mut clipped) = (0, 0);
    app.screen.walk(root, &mut |node, _| {
        if app.screen.scene.row::<Hatch>(node).is_some_and(|(_, hatch)| hatch.starts_with("disclosure\0")) {
            cards += 1;
            clipped += app.screen.scene.row::<ClipRect>(node).is_some() as u32;
        }
    });
    // More controls, Doors & Windows and Redacted Diagnostics
    assert_eq!((cards, clipped), (3, 3));

    crate::settings::open(&mut app, "/settings/updates");
    let apply = app.screen.find("updates-apply");
    let group = app.screen.scene.parent(apply).expect("updates-apply sits inside a SettingsGroup");
    assert!(app.screen.scene.row::<ClipRect>(group).is_some(), "SettingsGroup clips pressed rows to its corners");
}
