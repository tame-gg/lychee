#import <Sparkle/Sparkle.h>

// Called synchronously by Electron's macOS main thread. Hold the installation
// until the download manager has confirmed it can safely pause active work.
typedef void (*ConfirmRestart)(void);
static ConfirmRestart confirmRestart;
static void (^resumeInstallation)(void);
static SPUStandardUpdaterController *controller;

@interface LycheeUpdates : NSObject <SPUUpdaterDelegate>
@end

@implementation LycheeUpdates
- (BOOL)updater:(SPUUpdater *)updater shouldPostponeRelaunchForUpdate:(SUAppcastItem *)item
    untilInvokingBlock:(void (^)(void))installHandler {
    resumeInstallation = [installHandler copy];
    confirmRestart();
    return YES;
}
@end

void startSparkle(bool automatic, ConfirmRestart confirm) {
    static LycheeUpdates *delegate;
    if (controller) return;
    confirmRestart = confirm;
    delegate = [LycheeUpdates new];
    controller = [[SPUStandardUpdaterController alloc] initWithStartingUpdater:NO
        updaterDelegate:delegate userDriverDelegate:nil];
    controller.updater.automaticallyChecksForUpdates = automatic;
    [controller startUpdater];
}

void setAutomaticChecks(bool enabled) {
    controller.updater.automaticallyChecksForUpdates = enabled;
}

void checkForUpdates(void) {
    if (resumeInstallation) confirmRestart();
    else [controller checkForUpdates:nil];
}

void resumeUpdate(void) {
    void (^install)(void) = resumeInstallation;
    resumeInstallation = nil;
    if (install) install();
}
