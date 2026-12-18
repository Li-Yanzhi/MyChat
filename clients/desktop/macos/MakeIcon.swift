// Draw all app icon resolutions from the same normalized vector artwork.
import Foundation
import CoreGraphics
import ImageIO

let space = CGColorSpace(name: CGColorSpace.sRGB)!
func color(_ rgb: Int, _ opacity: CGFloat = 1) -> CGColor {
    CGColor(colorSpace: space, components: [CGFloat(rgb >> 16) / 255, CGFloat((rgb >> 8) & 255) / 255,
                                         CGFloat(rgb & 255) / 255, opacity])!
}
func drawIcon(size: Int, to url: URL) {
    let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
                        space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    let s = CGFloat(size) / 1024
    ctx.scaleBy(x: s, y: s)
    ctx.translateBy(x: 0, y: 1024)
    ctx.scaleBy(x: 1, y: -1)
    let tile = CGPath(roundedRect: CGRect(x: 100, y: 100, width: 824, height: 824), cornerWidth: 188, cornerHeight: 188, transform: nil)
    func fill(_ path: CGPath, _ ink: CGColor) {
        ctx.setFillColor(ink)
        ctx.addPath(path)
        ctx.fillPath()
    }
    func gradient(_ path: CGPath, _ inks: [CGColor], _ top: CGPoint, _ bottom: CGPoint) {
        ctx.saveGState()
        ctx.addPath(path)
        ctx.clip()
        ctx.drawLinearGradient(CGGradient(colorsSpace: space, colors: inks as CFArray, locations: nil)!,
                               start: top, end: bottom, options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        ctx.restoreGState()
    }
    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 0, height: -12*s), blur: 23*s, color: color(0x07231B, 0.22))
    fill(tile, color(0x13B972))
    ctx.restoreGState()
    gradient(tile, [color(0x50EA96), color(0x0DCC78), color(0x01996B)], CGPoint(x: 280, y: 100), CGPoint(x: 660, y: 924))
    ctx.setStrokeColor(color(0xFFFFFF, 0.22))
    ctx.setLineWidth(5)
    ctx.addPath(tile)
    ctx.strokePath()

    let shape = CGMutablePath()
    shape.move(to: CGPoint(x: 512, y: 244))
    func cubic(_ x: CGFloat, _ y: CGFloat, _ c1x: CGFloat, _ c1y: CGFloat, _ c2x: CGFloat, _ c2y: CGFloat) {
        shape.addCurve(to: CGPoint(x: x, y: y), control1: CGPoint(x: c1x, y: c1y), control2: CGPoint(x: c2x, y: c2y))
    }
    cubic(813, 486, 691, 244, 813, 337)
    cubic(512, 731, 813, 640, 683, 731)
    cubic(447, 726, 494, 731, 468, 730)
    cubic(314, 796, 398, 765, 346, 788)
    cubic(295, 776, 300, 801, 289, 790)
    cubic(316, 676, 313, 741, 320, 705)
    cubic(211, 486, 248, 636, 211, 568)
    cubic(512, 244, 211, 337, 333, 244)
    shape.closeSubpath()
    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 0, height: -14*s), blur: 26*s, color: color(0x003D2C, 0.22))
    fill(shape, color(0xFFFFFF))
    ctx.restoreGState()
    gradient(shape, [color(0xFFFFFF), color(0xEDFFF8)], CGPoint(x: 512, y: 250), CGPoint(x: 512, y: 765))
    let ink = color(0x08BA76)
    for x in [418, 606] {
        ctx.setFillColor(ink)
        ctx.fillEllipse(in: CGRect(x: x - 34, y: 398, width: 68, height: 71))
    }
    ctx.setLineWidth(43)
    ctx.setLineCap(.round)
    ctx.setStrokeColor(ink)
    ctx.move(to: CGPoint(x: 410, y: 545))
    ctx.addCurve(to: CGPoint(x: 614, y: 545), control1: CGPoint(x: 454, y: 612), control2: CGPoint(x: 570, y: 612))
    ctx.strokePath()
    let dest = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil)!
    CGImageDestinationAddImage(dest, ctx.makeImage()!, nil)
    precondition(CGImageDestinationFinalize(dest))
}

let folder = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
for points in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let filename = "icon_\(points)x\(points)" + (scale == 2 ? "@2x" : "") + ".png"
        drawIcon(size: points * scale, to: folder.appendingPathComponent(filename))
    }
}
