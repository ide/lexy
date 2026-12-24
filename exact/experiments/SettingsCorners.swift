// Checks a screenshot of Settings for rows that paint over their group's rounded corners or, with --highlight, for the
// separators that show around a held row. The accessibility tree says where the rows are.
import AppKit
import simd

struct Element: Decodable {
    struct Frame: Decodable {
        let x, y, width, height: CGFloat
    }
    let AXUniqueId: String?
    let frame: Frame
    let children: [Element]?

    func find(_ id: String) -> Frame? {
        if AXUniqueId == id { return frame }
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

func pressedEdges(_ prefix: String, row id: String) throws -> [Bool] {
    func capture(_ suffix: String) throws -> Data {
        try Data(contentsOf: URL(fileURLWithPath: prefix + suffix))
    }
    let tree = try capture(".json")
    guard let app = try JSONDecoder().decode([Element].self, from: tree).first,
          let row = app.find(id),
          let rest = NSBitmapImageRep(data: try capture(".png")),
          let held = NSBitmapImageRep(data: try capture("-held.png")),
          rest.pixelsWide == held.pixelsWide, rest.pixelsHigh == held.pixelsHigh else {
        fail("Missing row or mismatched captures for \(prefix). Capture \(id) at rest and held in the same position.")
    }
    let scale = CGFloat(rest.pixelsWide) / app.frame.width
    let leading = Int((row.x + row.width * 0.035) * scale)
    let trailing = Int((row.x + row.width * 0.85) * scale)
    let middle = Int((row.y + row.height / 2) * scale)
    guard leading >= 0, trailing < rest.pixelsWide, (0..<rest.pixelsHigh).contains(middle) else {
        fail("The row is outside the screenshot. Capture \(id) fully visible.")
    }
    guard rest.colorAt(x: leading, y: middle) != held.colorAt(x: leading, y: middle) else {
        fail("No highlight on \(id) in \(prefix). Take the second screenshot while holding the row.")
    }

    // A separator crosses the text column but stops short of the leading inset.
    return [row.y, row.y + row.height].map { edge in
        let center = Int((edge * scale).rounded())
        let radius = Int(scale.rounded(.up))
        guard center >= radius && center + radius < rest.pixelsHigh else {
            fail("An edge of \(id) is offscreen. Scroll the entire row into view.")
        }
        func hasLine(_ image: NSBitmapImageRep) -> Bool {
            (center - radius...center + radius).contains { y in
                image.colorAt(x: leading, y: y) != image.colorAt(x: trailing, y: y)
            }
        }
        guard hasLine(rest) else {
            fail("Missing resting separator in \(prefix). Use a middle row with inset separators on both sides.")
        }
        return hasLine(held)
    }
}

// Compare with a plain UIKit table on the same OS, so UIKit can change its highlight.
if CommandLine.arguments.count == 5, CommandLine.arguments[1] == "--highlight" {
    let reference = try pressedEdges(CommandLine.arguments[2], row: CommandLine.arguments[3])
    let actual = try pressedEdges(CommandLine.arguments[4], row: "dev-data-state")
    let sides = ["above", "below"].enumerated().compactMap { index, side in
        actual[index] == reference[index] ? nil : side
    }
    if !sides.isEmpty {
        fail("Separator visibility \(sides.joined(separator: " and ")) Data State differs from UIKit during a press. Check which view draws the lines.")
    }
    print("Both pressed edges match UIKit.")
    exit(0)
}

guard CommandLine.arguments.count == 3 else {
    fail("Pass the AXe UI description JSON and its screenshot PNG. See exact/README.md.")
}
let tree = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
let png = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[2]))
guard let app = try JSONDecoder().decode([Element].self, from: tree).first,
      let image = NSBitmapImageRep(data: png) else {
    fail("Could not read the app or screenshot. Capture Settings again.")
}
// AXe can report the application's portrait bounds on the unfolded display.
let scale = CGFloat(min(image.pixelsWide, image.pixelsHigh)) / min(app.frame.width, app.frame.height)
func color(_ x: CGFloat, _ y: CGFloat) -> SIMD3<Double> {
    let px = Int(x * scale), py = Int(y * scale)
    guard (0..<image.pixelsWide).contains(px), (0..<image.pixelsHigh).contains(py),
          let c = image.colorAt(x: px, y: py)?.usingColorSpace(.sRGB) else {
        fail("A row is outside the screenshot. Scroll both Settings rows fully into view.")
    }
    return SIMD3(c.redComponent, c.greenComponent, c.blueComponent)
}

var failures = [String]()
for id in ["maps-app", "edit-name"] {
    guard let row = app.find(id) else { fail("Missing \(id). Capture the root Settings screen.") }
    for side: CGFloat in [1, -1] {
        let edge = side == 1 ? row.x : row.x + row.width
        let x = edge + side * 2
        let middle = row.y + row.height / 2
        // Sample local colors so the same check covers light, dark and highlighted rows.
        let outside = color(edge - side * 2, middle)
        let fill = color(x, middle)
        if outside == fill { fail("No visible edge for \(id). Check that the row is unobscured.") }
        for y in [row.y + 2, row.y + row.height - 2] {
            let corner = color(x, y)
            if simd_distance(corner, outside) >= simd_distance(corner, fill) {
                failures.append("\(id) paints over its corner at (\(x), \(y))")
            }
        }
    }
}
if !failures.isEmpty { fail(failures.joined(separator: "\n")) }
print("Maps App and Name have rounded corners.")
