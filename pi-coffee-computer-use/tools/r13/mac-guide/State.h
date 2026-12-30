#import <Foundation/Foundation.h>

typedef NS_ENUM(NSInteger, GuidePhase) {
    Checking, WaitingForUnlock, NeedsControl, NeedsCapture, Verifying, Completed, Interrupted
};

static GuidePhase Phase(NSDictionary *value) {
    if (![value isKindOfClass:NSDictionary.class]) return Interrupted;
    if ([value[@"state"] isEqual:@"checking"]) return Checking;
    if ([value[@"reason"] isEqual:@"desktop_locked"]) return WaitingForUnlock;
    if (![value[@"state"] isEqual:@"pending"] && ![value[@"state"] isEqual:@"ready"]) return Interrupted;
    if (![value[@"accessibility"] isEqual:@YES]) return NeedsControl;
    if (![value[@"screenRecording"] isEqual:@YES]) return NeedsCapture;
    return [value[@"verified"] isEqual:@YES] && [value[@"state"] isEqual:@"ready"] ? Completed : Verifying;
}

static NSString *SettingsLink(GuidePhase phase) {
    if (phase==NeedsControl) return @"x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
    if (phase==NeedsCapture) return @"x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
    return nil;
}
