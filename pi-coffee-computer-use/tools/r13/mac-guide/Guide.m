// The only drag payload is the real, validated Cua bundle URL.
// The wizard never sends input to System Settings or handles a password.
#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>
#import <sys/stat.h>
#import <unistd.h>
#import "State.h"

static NSColor *teal(void) { return [NSColor colorWithSRGBRed:.04 green:.46 blue:.40 alpha:1]; }
static NSTextField *label(NSView *view,NSRect frame,CGFloat size,NSFontWeight weight) {
    NSTextField *text=[NSTextField wrappingLabelWithString:@""];
    text.font=[NSFont systemFontOfSize:size weight:weight];
    text.frame=frame;
    [view addSubview:text];
    return text;
}
static NSButton *button(NSView *view,NSString *name,NSRect frame,id target,SEL action) {
    NSButton *b=[NSButton buttonWithTitle:name target:target action:action];
    b.frame=frame;
    b.controlSize=NSControlSizeLarge;
    b.bezelStyle=NSBezelStyleRounded;
    [view addSubview:b];
    return b;
}

@interface AppTile : NSView <NSDraggingSource>
@property(strong) NSURL *bundle;
@property(strong) NSImage *icon;
@property NSPoint downPoint;
@property BOOL armed;
@end
@implementation AppTile
// The entire tile (including its labels) owns the gesture, even while
// System Settings is the key window. Never delegate it to window motion.
- (BOOL)mouseDownCanMoveWindow {return NO;}
- (BOOL)acceptsFirstMouse:(NSEvent *)event {return YES;}
- (NSView *)hitTest:(NSPoint)point {return [super hitTest:point]?self:nil;}
- (void)resetCursorRects {[self addCursorRect:self.bounds cursor:NSCursor.openHandCursor];}
- (void)drawRect:(NSRect)rect {
    NSBezierPath *shape=[NSBezierPath bezierPathWithRoundedRect:NSInsetRect(self.bounds,1,1) xRadius:14 yRadius:14];
    [[teal() colorWithAlphaComponent:.08] setFill];[shape fill];
    [[teal() colorWithAlphaComponent:.46] setStroke];[shape stroke];
    [self.icon drawInRect:NSMakeRect(13,12,48,48)];
}
- (void)mouseDown:(NSEvent *)event {
    self.armed=self.bundle.isFileURL && self.icon && event.type==NSEventTypeLeftMouseDown;
    self.downPoint=event.locationInWindow;
}
- (void)mouseUp:(NSEvent *)event {self.armed=NO;}
- (void)mouseDragged:(NSEvent *)event {
    if(!self.armed || event.type!=NSEventTypeLeftMouseDragged || self.hiddenOrHasHiddenAncestor)return;
    NSPoint now=event.locationInWindow;
    if(hypot(now.x-self.downPoint.x,now.y-self.downPoint.y)<3.0)return;
    self.armed=NO;
    NSDraggingItem *item=[[NSDraggingItem alloc] initWithPasteboardWriter:self.bundle];
    NSPoint at=[self convertPoint:event.locationInWindow fromView:nil];
    [item setDraggingFrame:NSMakeRect(at.x-24,at.y-24,48,48) contents:self.icon];
    [self beginDraggingSessionWithItems:@[item] event:event source:self];
}
- (NSDragOperation)draggingSession:(NSDraggingSession *)session sourceOperationMaskForDraggingContext:(NSDraggingContext)context {
    return context==NSDraggingContextOutsideApplication?NSDragOperationCopy:NSDragOperationNone;
}
@end

@interface Guide : NSObject <NSApplicationDelegate,NSWindowDelegate>
@property(strong) NSWindow *panel;
@property(strong) NSTextField *step,*headline,*reason,*detail,*hint,*notice;
@property(strong) NSButton *openSettings,*recheck,*later,*reveal;
@property(strong) AppTile *tile;
@property(strong) NSTask *task;
@property(strong) NSPipe *input,*output;
@property(strong) NSMutableData *lines;
@property(strong) NSDictionary *parameters;
@property(strong) NSString *statusPath,*lastStep;
@property GuidePhase phase;
@property BOOL finishing,checking;
@end

@implementation Guide
- (void)makeWindow {
    self.panel=[[NSWindow alloc] initWithContentRect:NSMakeRect(0,0,420,386)
        styleMask:NSWindowStyleMaskTitled|NSWindowStyleMaskClosable|NSWindowStyleMaskFullSizeContentView
        backing:NSBackingStoreBuffered defer:NO];
    self.panel.title=@"PI Coffee 桌面助手";
    self.panel.titleVisibility=NSWindowTitleHidden;
    self.panel.titlebarAppearsTransparent=YES;
    self.panel.releasedWhenClosed=NO;
    self.panel.movable=YES;
    self.panel.movableByWindowBackground=NO;
    self.panel.delegate=self;
    self.panel.collectionBehavior=NSWindowCollectionBehaviorMoveToActiveSpace|NSWindowCollectionBehaviorFullScreenAuxiliary;
    NSView *v=self.panel.contentView;
    NSTextField *brand=label(v,NSMakeRect(27,322,278,23),14,NSFontWeightSemibold);
    brand.stringValue=@"PI Coffee　·　桌面助手";
    brand.textColor=NSColor.secondaryLabelColor;
    self.step=label(v,NSMakeRect(284,322,107,23),13,NSFontWeightSemibold);
    self.step.alignment=NSTextAlignmentRight;self.step.textColor=NSColor.systemTealColor;
    self.headline=label(v,NSMakeRect(26,278,372,38),24,NSFontWeightBold);
    self.reason=label(v,NSMakeRect(28,231,368,48),14,NSFontWeightRegular);
    self.tile=[[AppTile alloc] initWithFrame:NSMakeRect(26,152,368,72)];
    self.tile.bundle=[NSURL fileURLWithPath:self.parameters[@"--app"] isDirectory:YES];
    self.tile.icon=[NSWorkspace.sharedWorkspace iconForFile:self.tile.bundle.path];
    self.tile.toolTip=@"拖动这个应用图标到系统设置的应用列表";
    [v addSubview:self.tile];
    label(self.tile,NSMakeRect(70,35,275,24),17,NSFontWeightSemibold).stringValue=@"Cua Driver";
    self.hint=label(self.tile,NSMakeRect(70,10,280,23),13,NSFontWeightMedium);
    self.hint.textColor=NSColor.secondaryLabelColor;
    self.detail=label(v,NSMakeRect(27,92,370,52),13,NSFontWeightRegular);
    self.detail.textColor=NSColor.secondaryLabelColor;
    self.notice=label(v,NSMakeRect(27,62,235,23),12,NSFontWeightMedium);
    self.notice.textColor=NSColor.secondaryLabelColor;
    self.reveal=button(v,@"显示应用",NSMakeRect(278,57,118,32),self,@selector(revealApp:));
    self.later=button(v,@"稍后设置",NSMakeRect(20,13,102,39),self,@selector(finish:));
    self.recheck=button(v,@"重新检测",NSMakeRect(130,13,110,39),self,@selector(check:));
    self.openSettings=button(v,@"打开系统设置",NSMakeRect(244,13,156,39),self,@selector(open:));
    self.openSettings.bezelColor=teal();
    self.openSettings.keyEquivalent=@"\r";
    NSRect screen=NSScreen.mainScreen.visibleFrame;
    [self.panel setFrameTopLeftPoint:NSMakePoint(NSMaxX(screen)-440, NSMidY(screen)+193)];
}
- (void)open:(id)sender {
    if(self.phase==Completed){[self finish:sender];return;}
    NSString *link=SettingsLink(self.phase);
    if(!link)return;
    if(![NSWorkspace.sharedWorkspace openURL:[NSURL URLWithString:link]])
        self.notice.stringValue=@"请打开系统设置中的隐私与安全";
}
- (void)revealApp:(id)sender {
    [NSWorkspace.sharedWorkspace activateFileViewerSelectingURLs:@[self.tile.bundle]];
}
- (void)save:(NSString *)state reason:(NSString *)reason {
    if(!self.statusPath)return;
    NSMutableDictionary *record=[@{@"state":state,@"step":self.lastStep?:@"accessibility",
        @"at":@((long long)(NSDate.date.timeIntervalSince1970*1000)),@"pid":@(getpid()),
        @"visible":@(self.panel.isVisible),@"waitingForUnlock":@(self.phase==WaitingForUnlock)} mutableCopy];
    if(reason && [@[@"desktop_locked",@"guide_capture_unverified",@"guide_window_required",@"guide_probe_stopped"] containsObject:reason])
        record[@"reason"]=reason;
    NSData *data=[NSJSONSerialization dataWithJSONObject:record options:0 error:nil];
    [data writeToFile:self.statusPath options:NSDataWritingAtomic error:nil];
}
- (void)check:(id)sender {
    if(self.checking||self.finishing||self.phase==WaitingForUnlock)return;
    if(!self.task.running){[self startProbe];return;}
    self.panel.level=NSNormalWindowLevel;
    [self.panel makeKeyAndOrderFront:nil];
    self.checking=YES;
    self.recheck.enabled=NO;
    self.notice.stringValue=@"正在检测…";
    @try{[self.input.fileHandleForWriting writeData:[@"verify\n" dataUsingEncoding:NSUTF8StringEncoding]];}
    @catch(NSException *exception){self.checking=NO;self.recheck.enabled=YES;}
}
- (void)render:(NSDictionary *)message {
    if(self.finishing)return;
    GuidePhase next=Phase(message);
    BOOL changed=next!=self.phase;
    self.phase=next;
    BOOL authorizing=SettingsLink(next)!=nil;
    self.panel.level=authorizing?NSFloatingWindowLevel:NSNormalWindowLevel;
    self.openSettings.hidden=!authorizing && next!=Completed;
    self.recheck.hidden=!authorizing && next!=Verifying && next!=Interrupted;
    self.reveal.hidden=!authorizing;
    self.later.hidden=next==Completed;
    if(!authorizing)self.tile.armed=NO;
    self.tile.hidden=!authorizing;
    self.checking=NO; self.recheck.enabled=YES;
    self.openSettings.title=next==Completed?@"完成":@"打开系统设置";
    self.hint.stringValue=@"按住这张卡片，拖到系统设置的列表";
    self.notice.stringValue=@"";
    self.step.stringValue=@"";
    self.detail.stringValue=@"";
    if(authorizing){
        BOOL control=next==NeedsControl;
        self.step.stringValue=control?@"第 1 / 2 步":@"第 2 / 2 步";
        self.lastStep=control?@"accessibility":@"screen";
        self.headline.stringValue=control?@"允许操作应用":@"允许查看窗口";
        self.reason.stringValue=control?@"让桌面助手在你指定的应用中点击和输入。请在系统设置中打开 Cua Driver 旁的开关。":@"让桌面助手查看窗口画面并核对操作结果。请在录屏设置中打开 Cua Driver 旁的开关。";
        self.detail.stringValue=@"找不到 Cua Driver？请拖入上方图标。若列表不接收，点 ＋ 和「显示应用」，把选中的应用拖进选择框。";
        self.notice.stringValue=@"等待系统确认 · 已开启可重新检测";
    }else if(next==WaitingForUnlock){
        self.headline.stringValue=@"解锁后继续设置";
        self.reason.stringValue=@"正在等待这台 Mac 解锁。解锁后，助手会自动打开所需的设置页面。";
    }else if(next==Completed){
        self.headline.stringValue=@"这台 Mac 已就绪";
        self.reason.stringValue=@"已确认可以读取控件和窗口画面。现在可以回到 PI Coffee 继续工作。";
        self.detail.stringValue=@"✓　操作应用已允许\n✓　窗口画面已核验";
        self.lastStep=@"verify";
    }else if(next==Verifying){
        self.lastStep=@"verify";
        self.headline.stringValue=@"正在核对窗口画面";
        self.reason.stringValue=@"助手只检查这个向导窗口，不会保存画面。";
        if(message[@"reason"]){
            self.headline.stringValue=@"还没读取到窗口画面";
            self.detail.stringValue=@"如果系统要求允许直接访问屏幕，请在 Mac 上确认后点「重新检测」。";
        }
    }else if(next==Interrupted){
        self.headline.stringValue=@"连接已暂停";
        self.reason.stringValue=@"请确认当前登录的 Mac 用户没有变化，然后点「重新检测」。";
    }else{
        self.headline.stringValue=@"正在检查这台 Mac…";
        self.reason.stringValue=@"桌面助手正在确认当前权限。";
    }
    [self save:next==Completed?@"ready":next==Interrupted?@"unavailable":@"pending" reason:message[@"reason"]];
    if(changed&&authorizing){
        [self.panel orderFrontRegardless];
        [self open:nil];
    }
    if(changed&&next==Verifying){
        [self.panel makeKeyAndOrderFront:nil];
        [NSApp activate];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,600*NSEC_PER_MSEC),dispatch_get_main_queue(),^{
            if(self.phase==Verifying)[self check:nil];
        });
    }
    if(changed&&next==Completed){
        [self.panel makeKeyAndOrderFront:nil];
        [NSApp activate];
        [self stopProbe];
    }
}
- (void)stopProbe {
    self.output.fileHandleForReading.readabilityHandler=nil;
    [self.input.fileHandleForWriting closeFile];
    self.input=nil; self.output=nil; self.task=nil;
}
- (void)consume:(NSData *)data {
    [self.lines appendData:data];
    if(self.lines.length>16384){[self stopProbe];[self render:@{}];return;}
    while(self.lines.length){
        const uint8_t *buf=self.lines.bytes;
        const uint8_t *lf=memchr(buf,10,self.lines.length);
        if(!lf)break;
        NSUInteger size=lf-buf;
        NSData *line=[self.lines subdataWithRange:NSMakeRange(0,size)];
        [self.lines replaceBytesInRange:NSMakeRange(0,size+1) withBytes:NULL length:0];
        id value=[NSJSONSerialization JSONObjectWithData:line options:0 error:nil];
        [self render:[value isKindOfClass:NSDictionary.class]?value:@{}];
    }
}
- (void)startProbe {
    if(self.finishing||self.task.running)return;
    [self stopProbe];
    NSTask *task=[NSTask new];
    self.task=task;
    task.executableURL=[NSURL fileURLWithPath:self.parameters[@"--probe-node"]];
    task.arguments=@[self.parameters[@"--probe-module"],@"watch",self.parameters[@"--driver"],self.parameters[@"--seat"]];
    task.environment=@{@"HOME":NSHomeDirectory(),@"TMPDIR":NSTemporaryDirectory(),@"PATH":@"/usr/bin:/bin:/usr/sbin:/sbin"};
    self.input=[NSPipe pipe]; self.output=[NSPipe pipe]; self.lines=[NSMutableData data];
    task.standardOutput=self.output; task.standardInput=self.input; task.standardError=NSFileHandle.fileHandleWithNullDevice;
    __weak Guide *weakSelf=self;
    self.output.fileHandleForReading.readabilityHandler=^(NSFileHandle *f){
        NSData *data=f.availableData;
        if(!data.length)f.readabilityHandler=nil;
        dispatch_async(dispatch_get_main_queue(),^{
            Guide *owner=weakSelf;
            if(f!=owner.output.fileHandleForReading || owner.finishing)return;
            if(!data.length){[owner stopProbe];[owner render:@{}];return;}
            [owner consume:data];
        });
    };
    if(![task launchAndReturnError:nil]){
        [self stopProbe]; [self render:@{}];
    }
}
- (void)applicationDidFinishLaunching:(NSNotification *)n {
    NSArray<NSString *> *args=NSProcessInfo.processInfo.arguments;
    NSMutableDictionary *params=[NSMutableDictionary dictionary];
    for(NSString *key in @[@"--probe-node",@"--probe-module",@"--driver",@"--app",@"--seat"]){
        NSUInteger index=[args indexOfObject:key];
        if(index==NSNotFound||index+1>=args.count){[NSApp terminate:nil];return;}
        NSString *value=args[index+1];
        if([key isEqual:@"--seat"] ? value.length!=64 : !value.isAbsolutePath){[NSApp terminate:nil];return;}
        params[key]=value;
    }
    self.parameters=params;
    NSString *base=[NSHomeDirectory() stringByAppendingPathComponent:@".pi-coffee-desktop-r13"];
    struct stat folder;
    if(lstat(base.fileSystemRepresentation,&folder) || !S_ISDIR(folder.st_mode) ||
       folder.st_uid!=getuid() || (folder.st_mode & 0777)!=0700){[NSApp terminate:nil];return;}
    self.statusPath=[base stringByAppendingPathComponent:@"guide-status.json"];
    [self makeWindow];
    [self.panel makeKeyAndOrderFront:nil];
    [NSApp activate];
    [self render:@{@"state":@"checking"}];
    [self startProbe];
}
- (void)finish:(id)sender { [NSApp terminate:nil]; }
- (BOOL)windowShouldClose:(NSWindow *)sender { [self finish:nil];return NO; }
- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)visible {
    [self.panel makeKeyAndOrderFront:nil]; return YES;
}
- (void)applicationWillTerminate:(NSNotification *)note {
    self.finishing=YES;
    if(self.phase!=Completed)[self save:@"deferred" reason:nil];
    [self stopProbe];
}
@end
int main(int argc, const char *argv[]) {
    @autoreleasepool {
        umask(0077);signal(SIGPIPE,SIG_IGN);
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
        __attribute__((objc_precise_lifetime)) Guide *guide=[Guide new];
        NSApp.delegate=guide;
        [NSApp run];
        (void)guide;
    }
    return 0;
}
