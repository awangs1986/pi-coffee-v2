#import <Foundation/Foundation.h>
#import "State.h"
#define check(x) if(!(x)){fprintf(stderr,"failed at %d\n",__LINE__);return 1;}
int main(void) {
 @autoreleasepool {
    check(Phase(@{@"state":@"pending", @"reason":@"desktop_locked"})==WaitingForUnlock);
    check(Phase(@{@"state":@"pending", @"accessibility":@NO})==NeedsControl);
    check(Phase(@{@"state":@"pending", @"accessibility":@YES})==NeedsCapture);
    check(Phase(@{@"state":@"pending", @"accessibility":@YES, @"screenRecording":@YES})==Verifying);
    check(Phase(@{@"state":@"ready", @"accessibility":@YES, @"screenRecording":@YES, @"verified":@YES})==Completed);
    check(Phase(@{@"state":@"ready", @"screenRecording":@NO, @"verified":@YES})!=Completed);
    check(Phase(@{@"state":@"unavailable"})==Interrupted);
    check(Phase(@{})==Interrupted);
    check([SettingsLink(NeedsControl) hasSuffix:@"Privacy_Accessibility"]);
    check([SettingsLink(NeedsCapture) hasSuffix:@"Privacy_ScreenCapture"]);
    check(SettingsLink(WaitingForUnlock)==nil && SettingsLink(Completed)==nil);
    puts("setting transitions + allowed pane links: OK");
 }
 return 0;
}
