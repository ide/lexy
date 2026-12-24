// Checks that Status's loading cards take the places of the live ones. The loading ones are inert, so compare the edges
// that they draw with the live controls' accessibility frames.
import AppKit

struct Element: Decodable {
    struct Frame: Decodable {
        let x, y, width, height: CGFloat
    }
    let AXUniqueId: String?
    let AXLabel: String?
    let role: String?
    let frame: Frame
    let children: [Element]?

    func find(_ id: String) -> Frame? {
        if AXUniqueId == id { return frame }
        if id == "tab-status", role == "AXRadioButton", AXLabel == "Status" { return frame }
        for child in children ?? [] {
            if let match = child.find(id) { return match }
        }
        return nil
    }
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

guard CommandLine.arguments.count == 3 else {
    fail("Pass the demo’s live Status AXe JSON and loading PNG at the same posture and scroll offset.")
}
let tree = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
let png = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[2]))
guard let app = try JSONDecoder().decode([Element].self, from: tree).first,
      let screen = app.find("lexy"), let image = NSBitmapImageRep(data: png) else {
    fail("Could not read Status. Capture the live accessibility tree and loading screenshot again.")
}
let scale = CGFloat(image.pixelsWide) / screen.width
guard abs(CGFloat(image.pixelsHigh) - screen.height * scale) < 1 else {
    fail("The display sizes differ. Capture both states in the same orientation.")
}
func pixel(_ x: CGFloat, _ y: CGFloat) -> CGFloat {
    guard let color = image.colorAt(x: Int(x * scale), y: Int(y * scale))?.usingColorSpace(.sRGB) else {
        fail("Could not read the pixel at (\(x), \(y)). Capture the whole display.")
    }
    return color.redComponent + color.greenComponent + color.blueComponent
}

// The bottom tab bar obscures edges behind its glass on narrow phones
let visibleBottom = app.find("tab-status")?.y ?? screen.height
for id in ["hero", "fuel", "command-door-lock", "command-door-unlock", "command-engine-start", "more-controls", "climate"] {
    guard let card = app.find(id) else { fail("Missing \(id). Use the stopped demo vehicle on Status.") }
    if card.y + 22 >= visibleBottom { continue }
    let left = card.x, right = card.x + card.width
    let top = card.y, bottom = card.y + card.height
    // Sample just inside the straight edges, clear of rounded corners and content.
    let x = left + 22, y = top + 22
    // UIKit softens content under the tab bar. Check local contrast across
    // each boundary instead of assuming one flat background color.
    guard pixel(x, top - 1) < pixel(x, top + 1),
          pixel(left - 1, y) < pixel(left + 1, y),
          pixel(right - 1, y) > pixel(right + 1, y) else {
        fail("The loading outline for \(id) misses its live top or side edges. Compare both captures.")
    }
    if bottom + 1 < visibleBottom && pixel(x, bottom - 1) <= pixel(x, bottom + 1) {
        fail("The bottom edge of the loading outline for \(id) misses its live frame. Compare both captures.")
    }
}

// A matching card outline can still hide missing buttons or a track that spans
// the readout. Check each visible placeholder against its control's centerline.
for id in ["climate-switch", "climate-temperature", "temperature-value", "defrost-front", "defrost-rear"] {
    guard let slot = app.find(id) else { fail("Missing \(id). Capture live Status with the demo climate settings loaded.") }
    let x = slot.x + slot.width / 2, y = slot.y + slot.height / 2
    guard slot.y > 0, slot.y + slot.height < visibleBottom else { continue }
    let left = slot.x, right = slot.x + slot.width
    guard pixel(left - 1, y) > pixel(left + 1, y),
          pixel(right - 1, y) < pixel(right + 1, y) else {
        fail("The \(id) placeholder misses its live width. Compare both captures at the same scroll offset.")
    }
    if id != "climate-temperature" {
        let top = slot.y, bottom = top + slot.height
        guard pixel(x, top - 1) > pixel(x, top + 1),
              pixel(x, bottom - 1) < pixel(x, bottom + 1) else {
            fail("The \(id) placeholder misses its live height. Compare both captures at the same scroll offset.")
        }
    }
}
