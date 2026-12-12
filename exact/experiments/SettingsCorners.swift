// Pair the AX tree with the rendered pixels from the same stationary Settings screen.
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
