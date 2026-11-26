import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// The app icon, drawn in code as pixel art: the console's flame on a near-black plate, with a strip of
/// phosphor-green pipe carrying heat away underneath. Two hand-placed grids keep every size crisp:
/// a 16×16 one for the 16-point sizes and a 32×32 one, scaled by whole pixels, for everything larger.
enum Icon {
    private struct RGBA { let r, g, b, a: CGFloat }
    private static func hex(_ v: UInt32, _ a: CGFloat = 1) -> RGBA {
        RGBA(r: CGFloat((v >> 16) & 0xff) / 255, g: CGFloat((v >> 8) & 0xff) / 255, b: CGFloat(v & 0xff) / 255, a: a)
    }

    /// The colours, from the console's palette.
    private static let palette: [Character: RGBA] = [
        "#": hex(0x2b3b2f),          // plate border (--line-2, a touch brighter)
        "-": hex(0x0b100c),          // plate
        "o": hex(0xff8840),          // flame edge (--orange)
        "a": hex(0xffb547),          // flame body (--amber)
        "y": hex(0xffe6a6),          // flame core
        "g": hex(0xff8840, 0.20),    // glow around the flame
        "p": hex(0x1f6b3a),          // pipe wall
        "P": hex(0x5cf08c),          // heat pixel in the pipe (--green)
        "q": hex(0x2f9b57),          // its tail
        "e": hex(0x15301f),          // pipe, empty stretch
    ]

    /// 16×16, for 16 points (one cell per pixel at 1×, two at 2×).
    private static let small = [
        "................",
        "..############..",
        ".#------------#.",
        ".#-----o------#.",
        ".#-----oo-----#.",
        ".#----oooo-o--#.",
        ".#----ooaooo--#.",
        ".#---ooaaaoo--#.",
        ".#---oaayaao--#.",
        ".#---oayyyao--#.",
        ".#----ooooo---#.",
        ".#------------#.",
        ".#-qPeeqPeeqP-#.",
        ".#------------#.",
        "..############..",
        "................",
    ]

    /// 32×32, for 32 points and up (the plate covers about 81% of the canvas, as Apple's icon grid does).
    private static let large = [
        "................................",
        "................................",
        "................................",
        ".....######################.....",
        "....##--------------------##....",
        "...#----------gg------------#...",
        "...#---------goog-----------#...",
        "...#---------gooog----------#...",
        "...#--------gooooog---------#...",
        "...#--------goooooog-g------#...",
        "...#-------goooaoooggog-----#...",
        "...#-------gooaaaooooog-----#...",
        "...#------gooaaaaaoooog-----#...",
        "...#------gooaaaaaaooog-----#...",
        "...#-----goooaaayaaaoog-----#...",
        "...#-----gooaaayyyaaaog-----#...",
        "...#-----gooaayyyyyaaog-----#...",
        "...#-----gooaayyyyyaaog-----#...",
        "...#-----goooaayyyaaoog-----#...",
        "...#------gooaaaaaaaog------#...",
        "...#-------goooaaaoog-------#...",
        "...#--------gggggggg--------#...",
        "...#------------------------#...",
        "...#--pppppppppppppppppppp--#...",
        "...#--qqPeeeeqqPeeeeqqPeee--#...",
        "...#--pppppppppppppppppppp--#...",
        "...#------------------------#...",
        "....##--------------------##....",
        ".....######################.....",
        "................................",
        "................................",
        "................................",
    ]

    /// The icon at `pixels` × `pixels`. `retinaOf16` picks the 16-point design for a 32-pixel image.
    static func image(pixels: Int, retinaOf16: Bool = false) -> CGImage? {
        let grid = pixels < 32 || retinaOf16 ? small : large
        let n = grid.count
        guard pixels % n == 0, grid.allSatisfy({ $0.count == n }) else { return nil }
        let cell = pixels / n
        guard let ctx = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        ctx.interpolationQuality = .none
        ctx.setShouldAntialias(false)
        for (row, line) in grid.enumerated() {
            for (col, ch) in line.enumerated() {
                guard let c = palette[ch] else { continue }
                // The glow sits on the plate: paint the plate first so its alpha blends onto it, not onto nothing.
                if c.a < 1, let plate = palette["-"] { fill(ctx, plate, col, row, cell, n) }
                fill(ctx, c, col, row, cell, n)
            }
        }
        // Faint scan lines across the plate at the larger sizes, a quarter cell thick, like the console's tank.
        if cell >= 8 {
            ctx.setFillColor(red: 0.36, green: 0.94, blue: 0.55, alpha: 0.025)
            for (row, line) in grid.enumerated() where row % 2 == 1 {
                for (col, ch) in line.enumerated() where ch == "-" {
                    ctx.fill(CGRect(x: col * cell, y: (n - 1 - row) * cell, width: cell, height: cell / 4))
                }
            }
        }
        return ctx.makeImage()
    }

    private static func fill(_ ctx: CGContext, _ c: RGBA, _ col: Int, _ row: Int, _ cell: Int, _ n: Int) {
        ctx.setFillColor(red: c.r, green: c.g, blue: c.b, alpha: c.a)
        ctx.fill(CGRect(x: col * cell, y: (n - 1 - row) * cell, width: cell, height: cell))
    }

    /// Write a complete .iconset folder (for `iconutil -c icns`). False if any file couldn't be written.
    static func writeIconset(to folder: String) -> Bool {
        try? FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
        let files: [(String, Int, Bool)] = [
            ("icon_16x16.png", 16, false), ("icon_16x16@2x.png", 32, true),
            ("icon_32x32.png", 32, false), ("icon_32x32@2x.png", 64, false),
            ("icon_128x128.png", 128, false), ("icon_128x128@2x.png", 256, false),
            ("icon_256x256.png", 256, false), ("icon_256x256@2x.png", 512, false),
            ("icon_512x512.png", 512, false), ("icon_512x512@2x.png", 1024, false),
        ]
        for (name, px, retina16) in files {
            guard let img = image(pixels: px, retinaOf16: retina16), writePNG(img, to: folder + "/" + name) else { return false }
        }
        return true
    }

    static func writePNG(_ image: CGImage, to path: String) -> Bool {
        guard let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, UTType.png.identifier as CFString, 1, nil)
        else { return false }
        CGImageDestinationAddImage(dest, image, nil)
        return CGImageDestinationFinalize(dest)
    }
}
