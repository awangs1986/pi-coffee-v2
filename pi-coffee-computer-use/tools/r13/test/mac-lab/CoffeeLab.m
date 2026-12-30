// Independent two-window witness. Never generate events, touch another
// application or store raw screen data. All names belong to the lab.
#import <Cocoa/Cocoa.h>
#import <CommonCrypto/CommonDigest.h>
#import <sys/stat.h>
#import <unistd.h>
#import <fcntl.h>

static NSString * const type = @"app.pi-coffee.test.CoffeeLab.drag";
static const CGFloat width=420, height=350;
static NSRect rect(CGFloat x,CGFloat y,CGFloat w,CGFloat h) {
    return NSMakeRect(x,height-y-h,w,h);
}
static NSColor *color(unsigned rgb) {
    return [NSColor colorWithSRGBRed:(rgb>>16)/255.0 green:((rgb>>8)&255)/255.0 blue:(rgb&255)/255.0 alpha:1.0];
}
static NSString *digest(NSData *data) {
    unsigned char bytes[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(data.bytes,(CC_LONG)data.length,bytes);
    NSMutableString *s=[NSMutableString string];
    for(int i=0;i<CC_SHA256_DIGEST_LENGTH;i++)[s appendFormat:@"%02x",bytes[i]];
    return s;
}
static NSTextField *label(NSString *title, NSRect frame, CGFloat size, NSColor *ink) {
    NSTextField *t=[NSTextField labelWithString:title];
    t.frame=frame; t.font=[NSFont systemFontOfSize:size weight:NSFontWeightSemibold];
    t.textColor=ink; t.accessibilityLabel=title; return t;
}

typedef NS_ENUM(NSInteger, Kind) { Canvas, Source, Target };
@class Station;
@interface Pad : NSView <NSDraggingSource,NSDraggingDestination>
@property Kind kind;
@property NSInteger hits;
@property BOOL armed;
@property NSPoint origin;
@property(weak) Station *station;
@property(copy) NSString *caption;
- (void)registerHit;
@end
@interface Station : NSObject <NSWindowDelegate,NSTextFieldDelegate>
@property(strong) NSWindow *window;
@property(strong) NSTextField *note, *status;
@property(strong) NSMutableDictionary<NSString *,NSNumber *> *counts;
@property(copy) NSString *key,*folder;
- (void)event:(NSString *)name bytes:(NSData *)bytes;
@end

@implementation Pad
- (BOOL)acceptsFirstMouse:(NSEvent *)event {return YES;}
- (BOOL)mouseDownCanMoveWindow {return NO;}
- (void)drawRect:(NSRect)dirty {
    unsigned rgb=self.hits?0x2FC57A:self.kind==Canvas?0xF5962F:self.kind==Source?0x175A52:0xDBE9E6;
    [color(rgb) setFill];
    [[NSBezierPath bezierPathWithRoundedRect:self.bounds xRadius:13 yRadius:13] fill];
    NSString *text=self.hits?[NSString stringWithFormat:@"%@   %ld",self.caption,(long)self.hits]:self.caption;
    NSDictionary *style=@{NSFontAttributeName:[NSFont systemFontOfSize:15 weight:NSFontWeightSemibold],
        NSForegroundColorAttributeName:(self.kind==Source&&!self.hits)?NSColor.whiteColor:color(0x132F2C)};
    NSSize size=[text sizeWithAttributes:style];
    [text drawAtPoint:NSMakePoint(floor((NSWidth(self.bounds)-size.width)/2),floor((NSHeight(self.bounds)-size.height)/2)) withAttributes:style];
}
- (void)registerHit {
    self.hits++;
    self.needsDisplay=YES;
    [self.station event:self.kind==Canvas?@"click":@"drop" bytes:nil];
}
- (void)mouseDown:(NSEvent *)event {
    self.armed=self.kind!=Target;
    self.origin=event.locationInWindow;
    if(self.kind==Canvas)[self.station event:@"press" bytes:nil];
}
- (void)mouseUp:(NSEvent *)event {
    NSPoint at=[self convertPoint:event.locationInWindow fromView:nil];
    if(self.armed && self.kind==Canvas && NSPointInRect(at,self.bounds))[self registerHit];
    self.armed=NO;
}
- (void)mouseDragged:(NSEvent *)event {
    if(self.kind!=Source||!self.armed)return;
    NSPoint pt=event.locationInWindow;
    if(hypot(pt.x-self.origin.x,pt.y-self.origin.y)<3.0)return;
    self.armed=NO;
    NSPasteboardItem *data=[NSPasteboardItem new];
    [data setString:self.station.key forType:type];
    NSDraggingItem *item=[[NSDraggingItem alloc] initWithPasteboardWriter:data];
    NSImage *icon=[NSImage imageWithSize:NSMakeSize(24,24) flipped:NO drawingHandler:^BOOL(NSRect r){
        [color(0x175A52) setFill];
        [[NSBezierPath bezierPathWithOvalInRect:r] fill];return YES;
    }];
    NSPoint local=[self convertPoint:pt fromView:nil];
    [item setDraggingFrame:NSMakeRect(local.x-12,local.y-12,24,24) contents:icon];
    [self.station event:@"drag" bytes:nil];
    [self beginDraggingSessionWithItems:@[item] event:event source:self];
}
- (NSDragOperation)draggingSession:(NSDraggingSession *)s sourceOperationMaskForDraggingContext:(NSDraggingContext)context {
    return context==NSDraggingContextWithinApplication?NSDragOperationCopy:NSDragOperationNone;
}
- (NSDragOperation)draggingEntered:(id<NSDraggingInfo>)sender {
    Pad *source=[sender draggingSource];
    return self.kind==Target && [source isKindOfClass:Pad.class] && source.kind==Source && source.station==self.station
        ?NSDragOperationCopy:NSDragOperationNone;
}
- (BOOL)performDragOperation:(id<NSDraggingInfo>)sender {
    if([self draggingEntered:sender]==NSDragOperationNone||
       ![[sender.draggingPasteboard stringForType:type] isEqualToString:self.station.key])return NO;
    [self registerHit];
    return YES;
}
@end

@implementation Station
- (NSString *)path:(NSString *)suffix {
    return [self.folder stringByAppendingPathComponent:[self.key stringByAppendingPathExtension:suffix]];
}
- (void)event:(NSString *)name bytes:(NSData *)bytes {
    NSInteger count=self.counts[name].integerValue+1;
    self.counts[name]=@(count);
    NSMutableDictionary *d=[@{@"event":name,@"count":@(count),@"active":@(self.window.isKeyWindow && NSApp.isActive)} mutableCopy];
    if(bytes)d[@"sha256"]=digest(bytes);
    NSData *data=[NSJSONSerialization dataWithJSONObject:d options:0 error:nil];
    int fd=open([self path:@"jsonl"].fileSystemRepresentation,O_WRONLY|O_APPEND|O_CREAT|O_NOFOLLOW,0600);
    if(fd>=0){
        struct stat info;
        if(!fstat(fd,&info)&&S_ISREG(info.st_mode)&&info.st_uid==getuid()&&info.st_nlink==1){
            write(fd,data.bytes,data.length);write(fd,"\n",1);
        }
        close(fd);
    }
}
- (void)windowDidBecomeKey:(NSNotification *)note {[self event:@"focus" bytes:nil];}
- (void)windowDidResignKey:(NSNotification *)note {[self event:@"blur" bytes:nil];}
- (void)controlTextDidChange:(NSNotification *)notification {[self event:@"edited" bytes:nil];}
- (void)save:(id)sender {
    NSData *data=[self.note.stringValue dataUsingEncoding:NSUTF8StringEncoding];
    BOOL ok=[data writeToFile:[self path:@"txt"] options:NSDataWritingWithoutOverwriting error:nil];
    [self event:ok?@"write":@"rejected" bytes:ok?data:nil];
    self.status.stringValue=ok?@"Written":@"Write refused";
    self.status.accessibilityLabel=self.status.stringValue;
}
- (void)finish:(id)sender {
    [self event:@"finish" bytes:nil];
    [NSApp terminate:nil];
}
- (void)addButton:(NSString *)title x:(CGFloat)x action:(SEL)action {
    NSButton *b=[NSButton buttonWithTitle:title target:self action:action];
    b.frame=rect(x,127,100,37); b.controlSize=NSControlSizeLarge;
    b.bezelStyle=NSBezelStyleRounded; b.accessibilityLabel=title;
    b.accessibilityIdentifier=[self.key stringByAppendingString:title];
    [self.window.contentView addSubview:b];
}
- (void)addPad:(Kind)kind text:(NSString *)caption frame:(NSRect)frame {
    Pad *pad=[[Pad alloc] initWithFrame:frame];
    pad.kind=kind;pad.station=self;pad.caption=caption;
    pad.accessibilityElement=YES;pad.accessibilityRole=NSAccessibilityGroupRole;
    pad.accessibilityLabel=caption;pad.accessibilityIdentifier=[self.key stringByAppendingString:caption];
    if(kind==Target)[pad registerForDraggedTypes:@[type]];
    [self.window.contentView addSubview:pad];
}
- (instancetype)initAt:(NSPoint)origin key:(NSString *)key folder:(NSString *)folder {
    if(!(self=[super init]))return nil;
    self.key=key;self.folder=folder;self.counts=[NSMutableDictionary dictionary];
    self.window=[[NSWindow alloc] initWithContentRect:NSMakeRect(origin.x,origin.y,width,height)
        styleMask:NSWindowStyleMaskTitled|NSWindowStyleMaskClosable|NSWindowStyleMaskFullSizeContentView
        backing:NSBackingStoreBuffered defer:NO];
    self.window.releasedWhenClosed=NO;
    self.window.restorable=NO;
    self.window.title=@"Coffee Twin";
    self.window.titlebarAppearsTransparent=YES;
    self.window.movableByWindowBackground=NO;
    self.window.appearance=[NSAppearance appearanceNamed:NSAppearanceNameAqua];
    self.window.backgroundColor=color(0xF6F8F6);
    self.window.delegate=self;
    NSView *v=self.window.contentView;
    [v addSubview:label([@"Station " stringByAppendingString:key],rect(24,41,232,31),22,color(0x183C37))];
    self.note=[[NSTextField alloc] initWithFrame:rect(24,81,372,34)];
    self.note.font=[NSFont systemFontOfSize:16];self.note.placeholderString=@"Note";
    self.note.accessibilityLabel=@"Note";self.note.accessibilityIdentifier=[key stringByAppendingString:@"Note"];
    self.note.delegate=self;
    [v addSubview:self.note];
    [self addButton:@"Finish" x:188 action:@selector(finish:)];
    [self addButton:@"Write" x:296 action:@selector(save:)];
    self.status=label(@"Ready",rect(24,136,160,24),14,color(0x316B60));
    [v addSubview:self.status];
    [v addSubview:label(@"→",rect(201,279,36,34),23,color(0x40625D))];
    [self addPad:Canvas text:@"Canvas" frame:rect(24,184,372,62)];
    [self addPad:Source text:@"Drag source" frame:rect(24,266,146,58)];
    [self addPad:Target text:@"Drop target" frame:rect(250,266,146,58)];
    struct stat info;
    const char *file=[self path:@"txt"].fileSystemRepresentation;
    if(!lstat(file,&info)&&S_ISREG(info.st_mode)&&info.st_uid==getuid()&&info.st_nlink==1&&info.st_size<65536){
        NSString *saved=[NSString stringWithContentsOfFile:[self path:@"txt"] encoding:NSUTF8StringEncoding error:nil];
        if(saved){self.note.stringValue=saved;self.status.stringValue=@"Reopened";self.status.accessibilityLabel=@"Reopened";}
    }
    [self event:@"launch" bytes:nil];
    return self;
}
@end

@interface Lab : NSObject <NSApplicationDelegate>
@property(strong) NSArray<Station *> *stations;
@property(copy) NSString *folder;
@end
@implementation Lab
- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    NSRect screen=NSScreen.mainScreen.visibleFrame;
    CGFloat gap=MAX(0,MIN(24,NSWidth(screen)-2*width));
    CGFloat x=MAX(NSMinX(screen),floor(NSMidX(screen)-width-gap/2));
    CGFloat y=MAX(NSMinY(screen),floor(NSMidY(screen)-height/2));
    CGFloat right=MIN(x+width+gap,NSMaxX(screen)-width);
    Station *a=[[Station alloc] initAt:NSMakePoint(x,y) key:@"A" folder:self.folder];
    Station *b=[[Station alloc] initAt:NSMakePoint(right,y) key:@"B" folder:self.folder];
    self.stations=@[a,b];
    [a.window orderFront:nil];
    [b.window makeKeyAndOrderFront:nil];
    [NSApp activate];
    [NSTimer scheduledTimerWithTimeInterval:180 repeats:NO block:^(NSTimer *t){[NSApp terminate:nil];}];
}
- (void)applicationWillTerminate:(NSNotification *)notification {
    for(Station *s in self.stations)[s event:@"exit" bytes:nil];
}
- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender {return YES;}
@end
int main(int argc,const char *argv[]) {
    @autoreleasepool {
        if(argc!=2)return 2;
        NSString *folder=[NSString stringWithUTF8String:argv[1]];
        struct stat info;
        if(!folder.isAbsolutePath||lstat(folder.fileSystemRepresentation,&info)||!S_ISDIR(info.st_mode)||
            info.st_uid!=getuid()||(info.st_mode&0777)!=0700)return 3;
        umask(0077);
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
        __attribute__((objc_precise_lifetime)) Lab *lab=[Lab new];
        lab.folder=folder;
        NSApp.delegate=lab;
        [NSApp run];(void)lab;
    }
    return 0;
}
