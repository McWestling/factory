// Renders 🏭 as the app icon PNG at the path given. It runs on the Mac at build time, so Apple's emoji art never ships in this repo.
import AppKit

let size = 1024
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
let emoji = "🏭" as NSString
let attributes: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 700)]
let glyph = emoji.size(withAttributes: attributes)
emoji.draw(at: NSPoint(x: (CGFloat(size) - glyph.width) / 2, y: (CGFloat(size) - glyph.height) / 2), withAttributes: attributes)
NSGraphicsContext.current = nil
try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
