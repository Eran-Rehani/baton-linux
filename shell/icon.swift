// Draws Baton's icon: a baton in motion, with one bright trail. Usage: icon <out.iconset>
import AppKit

/// `bleed`: fills the whole square, for the phone, which rounds the corners itself.
func draw(_ px: Int, bleed: Bool = false) -> Data {
    let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    let c = NSGraphicsContext.current!.cgContext
    c.scaleBy(x: CGFloat(px) / 1024, y: CGFloat(px) / 1024)
    if bleed {
        c.translateBy(x: -126, y: -126)
        c.scaleBy(x: 1.246, y: 1.246)
    }
    c.setShouldAntialias(true)
    func col(_ h: UInt32, _ a: CGFloat = 1) -> CGColor {
        CGColor(red: CGFloat(h >> 16 & 255) / 255, green: CGFloat(h >> 8 & 255) / 255, blue: CGFloat(h & 255) / 255, alpha: a)
    }
    let sp = CGColorSpaceCreateDeviceRGB()
    let box = CGRect(x: 100, y: 100, width: 824, height: 824)
    let tile = bleed ? CGPath(rect: box, transform: nil) : CGPath(roundedRect: box, cornerWidth: 186, cornerHeight: 186, transform: nil)
    c.saveGState()
    c.setShadow(offset: CGSize(width: 0, height: -12), blur: 28, color: col(0, 0.34))
    c.addPath(tile)
    c.setFillColor(col(0x14171b))
    c.fillPath()
    c.restoreGState()
    c.saveGState()
    c.addPath(tile)
    c.clip()
    c.drawLinearGradient(
        CGGradient(colorsSpace: sp, colors: [col(0x2b3038), col(0x0e1013)] as CFArray, locations: [0, 1])!, start: CGPoint(x: 512, y: 924),
        end: CGPoint(x: 512, y: 100), options: [])
    // The trail: the path of the swing, bright where the baton is now.
    let p = CGMutablePath()
    p.addArc(center: CGPoint(x: 800, y: 236), radius: 520, startAngle: .pi * 0.99, endAngle: .pi * 0.69, clockwise: true)
    c.saveGState()
    c.addPath(p)
    c.setLineWidth(62)
    c.setLineCap(.round)
    c.replacePathWithStrokedPath()
    c.clip()
    c.drawLinearGradient(
        CGGradient(colorsSpace: sp, colors: [col(0xb8f23a, 0), col(0xb8f23a)] as CFArray, locations: [0, 1])!,
        start: CGPoint(x: 280, y: 250), end: CGPoint(x: 470, y: 660), options: [.drawsAfterEndLocation])
    c.restoreGState()
    c.saveGState()
    c.translateBy(x: 556, y: 484)
    c.rotate(by: .pi / 4)
    let b = CGRect(x: -286, y: -62, width: 572, height: 124)
    let body = CGPath(roundedRect: b, cornerWidth: 62, cornerHeight: 62, transform: nil)
    c.saveGState()
    c.setShadow(offset: CGSize(width: 8, height: -22), blur: 46, color: col(0, 0.6))
    c.addPath(body)
    c.setFillColor(col(0xffffff))
    c.fillPath()
    c.restoreGState()
    c.addPath(body)
    c.clip()
    c.drawLinearGradient(
        CGGradient(colorsSpace: sp, colors: [col(0xffffff), col(0xf4f6f8), col(0xcfd5dd)] as CFArray, locations: [0, 0.55, 1])!,
        start: CGPoint(x: 0, y: 62), end: CGPoint(x: 0, y: -62), options: [])
    c.restoreGState()
    if !bleed {
        c.addPath(CGPath(roundedRect: box.insetBy(dx: 2, dy: 2), cornerWidth: 184, cornerHeight: 184, transform: nil))
        c.setStrokeColor(col(0xffffff, 0.1))
        c.setLineWidth(4)
        c.strokePath()
    }
    c.restoreGState()
    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])!
}
if CommandLine.arguments[1] == "--phone" {
    for n in [180, 512] { try! draw(n, bleed: true).write(to: URL(fileURLWithPath: "\(CommandLine.arguments[2])/icon-\(n).png")) }
    exit(0)
}
let out = CommandLine.arguments[1]
try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
for s in [16, 32, 128, 256, 512] {
    try! draw(s).write(to: URL(fileURLWithPath: "\(out)/icon_\(s)x\(s).png"))
    try! draw(s * 2).write(to: URL(fileURLWithPath: "\(out)/icon_\(s)x\(s)@2x.png"))
}
