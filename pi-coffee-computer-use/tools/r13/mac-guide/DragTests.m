// In-process AppKit regression. No posted input, global pointer, real drop
// destination, window activation or preferences change.
#define main coffee_guide_entry
#import "Guide.m"
#undef main
#define CHECK(x) do { if (!(x)){ fprintf(stderr,"failed L%d: %s\n",__LINE__,#x);return 1;} } while (0)

@interface DragRecorder : AppTile
@property NSUInteger starts;
@property(strong) id<NSPasteboardWriting> payload;
@property NSEventType startType;
@end
@implementation DragRecorder
- (NSDraggingSession *)beginDraggingSessionWithItems:(NSArray<NSDraggingItem *> *)items
                                              event:(NSEvent *)event source:(id<NSDraggingSource>)source {
    self.starts++;
    self.startType=event.type;
    if(items.count==1 && source==self)self.payload=items.firstObject.item;
    return nil;
}
@end
static NSEvent *sample(NSWindow *window,NSEventType type,NSPoint point){
    return [NSEvent mouseEventWithType:type location:point modifierFlags:0 timestamp:0
         windowNumber:window.windowNumber context:nil eventNumber:1 clickCount:1 pressure:1];
}
int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
        Guide *controller=[Guide new];
        NSString *app=@"/Applications/Example Fixture.app";
        controller.parameters=@{@"--app":app};
        [controller makeWindow];
        NSWindow *window=controller.panel;
        AppTile *real=controller.tile;
        CHECK(window.isMovable);
        CHECK(!window.isMovableByWindowBackground);
        CHECK(!real.mouseDownCanMoveWindow);
        CHECK([real acceptsFirstMouse:nil]);
        for(NSValue *v in @[[NSValue valueWithPoint:NSMakePoint(35,35)],
                            [NSValue valueWithPoint:NSMakePoint(108,47)],
                            [NSValue valueWithPoint:NSMakePoint(205,20)],
                            [NSValue valueWithPoint:NSMakePoint(352,10)]]){
            NSPoint p=[real convertPoint:v.pointValue toView:window.contentView];
            CHECK([window.contentView hitTest:p]==real);
        }
        DragRecorder *tile=[[DragRecorder alloc] initWithFrame:real.frame];
        tile.bundle=real.bundle;
        tile.icon=[NSImage imageWithSize:NSMakeSize(48,48) flipped:NO drawingHandler:^BOOL(NSRect r){return YES;}];
        [window.contentView addSubview:tile];
        NSPoint down=[tile convertPoint:NSMakePoint(36,36) toView:nil];
        NSPoint near=NSMakePoint(down.x+1,down.y+1);
        NSPoint far=NSMakePoint(down.x-20,down.y+17);
        NSRect original=window.frame;
        [tile mouseDown:sample(window,NSEventTypeLeftMouseDown,down)];
        [tile mouseDragged:sample(window,NSEventTypeLeftMouseDragged,near)];
        [tile mouseUp:sample(window,NSEventTypeLeftMouseUp,near)];
        [tile mouseDragged:sample(window,NSEventTypeLeftMouseDragged,far)];
        CHECK(tile.starts==0);
        [tile mouseDown:sample(window,NSEventTypeLeftMouseDown,down)];
        [tile mouseDragged:sample(window,NSEventTypeLeftMouseDragged,far)];
        [tile mouseDragged:sample(window,NSEventTypeLeftMouseDragged,far)];
        CHECK(tile.starts==1);
        CHECK(tile.startType==NSEventTypeLeftMouseDragged);
        CHECK([tile.payload isKindOfClass:NSURL.class]);
        CHECK([[(NSURL *)tile.payload path] isEqual:app]);
        CHECK([[(NSURL *)tile.payload absoluteString] hasPrefix:@"file:///"]);
        NSDraggingSession *testSession=(id)[NSObject new];
        CHECK([tile draggingSession:testSession sourceOperationMaskForDraggingContext:NSDraggingContextOutsideApplication]==NSDragOperationCopy);
        CHECK(NSEqualRects(window.frame,original));
        puts("PASS: title moves window, tile hits icon/title/hint/edge, click cancels, one drag of a file URL, window stationary");
    }
    return 0;
}
