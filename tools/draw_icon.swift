import AppKit
let size = 1024
let image = NSImage(size: NSSize(width:size,height:size))
image.lockFocus()
NSColor(srgbRed:0.08,green:0.10,blue:0.20,alpha:1).setFill()
NSBezierPath(rect:NSRect(x:0,y:0,width:size,height:size)).fill()
let heights:[CGFloat] = [120,220,360,540,680,460,280,160]
for (i,height) in heights.enumerated() {
    let color = i < 4 ? NSColor(srgbRed:0.40,green:0.83,blue:0.82,alpha:1) : NSColor.white
    color.setFill()
    NSBezierPath(roundedRect:NSRect(x:CGFloat(170+i*88),y:(1024-height)/2,width:50,height:height),xRadius:25,yRadius:25).fill()
}
image.unlockFocus()
let bitmap=NSBitmapImageRep(data:image.tiffRepresentation!)!
try bitmap.representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:CommandLine.arguments[1]))
