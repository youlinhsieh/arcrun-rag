// confirmwin_darwin.m — 確認視窗（--confirm 行程）在 Mac 上的身分（inkstone/arcrun-rag#491）。
#import <AppKit/AppKit.h>

void arcrunPrepareConfirmWindow(void) {
  dispatch_async(dispatch_get_main_queue(), ^{
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    for (NSWindow *w in [NSApp windows]) {
      w.collectionBehavior = NSWindowCollectionBehaviorMoveToActiveSpace | NSWindowCollectionBehaviorFullScreenAuxiliary;
    }
    [NSApp activateIgnoringOtherApps:YES];
  });
}
