// dock_darwin.m — Dock icon 一直在、視窗可全螢幕、點 Dock 叫回視窗（inkstone/arcrun-rag#418）。
#import <AppKit/AppKit.h>
#import <objc/runtime.h>

extern void dockOnReopen(void);

// 點 Dock icon：視窗被「關掉」（其實是隱藏，見 main.go 的 HideWindowOnClose）時叫回來。
// Wails 的 AppDelegate 沒有實作這個方法，這裡在執行期補上。
static BOOL arcrunShouldHandleReopen(id self, SEL _cmd, NSApplication *app, BOOL hasVisibleWindows) {
  // #418 第 8 則：視窗「可見」但在別的桌面（例如使用者正在全螢幕的瀏覽器裡）時 hasVisibleWindows＝YES，
  // 以前就什麼都不做 ⇒ 點 Dock 看不到視窗。現在一律叫出來並拉到目前桌面。
  (void)hasVisibleWindows;
  dockOnReopen();
  return YES;
}

static void arcrunConfigureWindows(void) {
  for (NSWindow *w in [NSApp windows]) {
    // 只動「有標題列、可調整大小」的主視窗——選單列的 NSStatusBarWindow 之類不能碰。
    if ((w.styleMask & NSWindowStyleMaskTitled) == 0 || (w.styleMask & NSWindowStyleMaskResizable) == 0) { continue; }
    NSWindowCollectionBehavior b = w.collectionBehavior;
    b |= NSWindowCollectionBehaviorFullScreenPrimary;   // 綠色按鈕＝原生全螢幕、獨佔一個桌面
    b &= ~NSWindowCollectionBehaviorFullScreenAuxiliary;
    w.collectionBehavior = b;
  }
}

void arcrunPrepareDockAndFullscreen(void) {
  dispatch_async(dispatch_get_main_queue(), ^{
    // Wails 在 applicationWillFinishLaunching 已設成 Regular；這裡再確認一次（Info.plist 已不含 LSUIElement）。
    [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
    arcrunConfigureWindows();
    id d = [NSApp delegate];
    if (d != nil) {
      class_addMethod([d class], @selector(applicationShouldHandleReopen:hasVisibleWindows:),
                      (IMP)arcrunShouldHandleReopen, "c@:@c");
    }
  });
}

// #418 第 8 則：leo 的 Mac 實撞「視窗開在螢幕外」（AX 回報 x:-1308）、看不到視窗。
// 叫出視窗時一律檢查：主視窗沒有任何一部分落在目前任何螢幕的可見範圍內 ⇒ 移回主螢幕置中；
// 再把 App 帶到前景，讓視窗真的出現在使用者眼前。
void arcrunEnsureWindowOnScreen(void) {
  dispatch_async(dispatch_get_main_queue(), ^{
    for (NSWindow *w in [NSApp windows]) {
      if ((w.styleMask & NSWindowStyleMaskTitled) == 0 || (w.styleMask & NSWindowStyleMaskResizable) == 0) { continue; }
      if ((w.styleMask & NSWindowStyleMaskFullScreen) != 0) { continue; }
      BOOL visible = NO;
      for (NSScreen *s in [NSScreen screens]) {
        NSRect inter = NSIntersectionRect(w.frame, s.visibleFrame);
        // 至少要露出 100x100 才算看得到（只露一條邊等於看不到）。
        if (inter.size.width >= 100 && inter.size.height >= 100) { visible = YES; break; }
      }
      if (!visible) {
        NSScreen *m = [NSScreen mainScreen] ?: [[NSScreen screens] firstObject];
        if (m != nil) {
          NSRect vf = m.visibleFrame, f = w.frame;
          f.size.width = MIN(f.size.width, vf.size.width);
          f.size.height = MIN(f.size.height, vf.size.height);
          f.origin.x = vf.origin.x + (vf.size.width - f.size.width) / 2;
          f.origin.y = vf.origin.y + (vf.size.height - f.size.height) / 2;
          [w setFrame:f display:YES];
        }
      }
      // 視窗在別的桌面（使用者正在全螢幕的 App 裡時最常見）⇒ 暫時加上 MoveToActiveSpace 叫到目前桌面，再還原。
      if (![w isOnActiveSpace]) {
        NSWindowCollectionBehavior old = w.collectionBehavior;
        w.collectionBehavior = old | NSWindowCollectionBehaviorMoveToActiveSpace;
        [w makeKeyAndOrderFront:nil];
        w.collectionBehavior = old;
      } else {
        [w makeKeyAndOrderFront:nil];
      }
    }
    [NSApp activateIgnoringOtherApps:YES];
  });
}
