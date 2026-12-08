//go:build darwin
// tray_darwin.m — macOS 選單列 icon（t194 三修，原生實作）
//
// 🔴 為什麼不用 energye/systray：實測證明它在 Wails 之下**根本沒建立托盤**。
//    systray.go:83 的 setInternalLoop(true) 只在 systray.Run() 裡呼叫；
//    RunWithExternalLoop 沒有 ⇒ registerSystray() 第一行就
//    `if (!internalLoop) return;` ⇒ delegate 從沒建立
//    ⇒ onReady 不會被呼叫、enable_on_click 不會執行、左右鍵事件根本不存在。
//    最小重現（scratchpad/traytest）：READY 從未印出、點擊無反應。
//    ⇒ 直接用 NSStatusItem，行為完全由我們掌握。
#import <Cocoa/Cocoa.h>

extern void trayOnLeftClick(void);
extern void trayOnQuit(void);
extern void trayOnSync(void);
extern void trayOnDiag(void);
extern void trayOnCheckUpdate(void);
extern void trayOnUpdate(void);

@interface ArcrunTray : NSObject
@property (strong) NSStatusItem *item;
@property (strong) NSMenu *menu;
@property (strong) NSMenuItem *progressItem;
@property (strong) NSMenuItem *meterItem;
@property (strong) NSMenuItem *updateItem;
- (void)onClick:(id)sender;
- (void)onQuit:(id)sender;
- (void)onOpen:(id)sender;
- (void)onSync:(id)sender;
- (void)onDiag:(id)sender;
- (void)onUpdate:(id)sender;
- (void)onCheckUpdate:(id)sender;
@end

@implementation ArcrunTray
// 🔴 #418（leo 12-06）：左鍵點托盤 icon＝**直接把主視窗叫出來、帶到最前面**，不先彈面板、不必再按「打開 Arcrun」。
//    右鍵（或 Ctrl+左鍵，macOS 慣例）＝彈「托盤面板」：上面兩行狀態（上傳進度、用量碼表），
//    下面「打開 Arcrun」「立即同步」「匯出診斷檔…」「重新啟動以更新」「結束」——功能都留著，只是改放右鍵。
//    選單只在右鍵當下暫時掛上再拿掉（官方建議的寫法），所以左鍵事件不會被選單吃掉。
- (void)onClick:(id)sender {
  NSEvent *e = [NSApp currentEvent];
  if (e.type == NSEventTypeRightMouseUp ||
      (e.type == NSEventTypeLeftMouseUp && (e.modifierFlags & NSEventModifierFlagControl))) {
    self.item.menu = self.menu;
    [self.item.button performClick:nil];
    self.item.menu = nil;
    return;
  }
  [NSApp activateIgnoringOtherApps:YES];
  trayOnLeftClick();
}
- (void)onOpen:(id)sender { trayOnLeftClick(); }
- (void)onSync:(id)sender { trayOnSync(); }
- (void)onDiag:(id)sender { trayOnDiag(); }
- (void)onUpdate:(id)sender { trayOnUpdate(); }
- (void)onCheckUpdate:(id)sender { trayOnCheckUpdate(); }
- (void)onQuit:(id)sender { trayOnQuit(); }
@end

static ArcrunTray *gTray = nil;
static void createTrayNow(NSData *iconData, NSString *tip, NSString *quitTitle, NSString *label, NSString *openTitle);

// 用一個小物件把參數帶到主執行緒（performSelectorOnMainThread 只能傳一個 object）
@interface ArcrunTrayBoot : NSObject
@property (strong) NSData *iconData;
@property (strong) NSString *tip;
@property (strong) NSString *quitTitle;
@property (strong) NSString *label;
@property (strong) NSString *openTitle;
- (void)run;
@end
@implementation ArcrunTrayBoot
- (void)run { createTrayNow(self.iconData, self.tip, self.quitTitle, self.label, self.openTitle); }
@end

// createTray：兩個條件同時要滿足，缺一個都會靜默失敗（兩個我都踩過）：
//   ① **主執行緒**——NSStatusItem 內部會 new NSWindow
//      （在別的 goroutine 呼叫 ⇒ "NSWindow should only be instantiated on the main thread!"）
//   ② **NSApplication 已初始化**——[NSStatusBar systemStatusBar] 在 NSApp
//      還沒 finishLaunching 時拿不到東西 ⇒ icon 不會出現、也不報錯
//      （實測：在 wails.Run() 之前呼叫 ⇒ menu bar item 數 = 0）
// ⇒ 用 dispatch_async 丟到 main queue：Wails 起來後才會被執行，且保證在主執行緒。
void createTray(const char *iconBytes, int iconLen, const char *tooltip, const char *quitTitle, const char *label, const char *openTitle) {
  // 先把參數複製一份——呼叫端的 C 字串在 dispatch 執行時可能已被釋放
  NSData *iconData = [NSData dataWithBytes:iconBytes length:iconLen];
  NSString *tip = [NSString stringWithUTF8String:tooltip];
  NSString *qt  = [NSString stringWithUTF8String:quitTitle];
  NSString *ot  = [NSString stringWithUTF8String:openTitle];
  NSString *lb  = [NSString stringWithUTF8String:label];   // 空字串＝正式版，不顯示文字（#135）
  // 🔴 **不能用 dispatch_async(main_queue)**——實測 Wails 佔住主執行緒後
  //    沒有跑標準 run loop，排進 main queue 的 block **永遠不會被執行**
  //    （log 只印到 "dispatching…"，block 內完全沒動靜）。
  //    改用 performSelectorOnMainThread：它走的是 run loop 的 common modes，
  //    在 Wails 的 loop 之下仍會被處理。
  ArcrunTrayBoot *boot = [[ArcrunTrayBoot alloc] init];
  boot.iconData = iconData; boot.tip = tip; boot.quitTitle = qt; boot.label = lb; boot.openTitle = ot;
  [boot performSelectorOnMainThread:@selector(run) withObject:nil waitUntilDone:NO];
}

static void createTrayNow(NSData *iconData, NSString *tip, NSString *quitTitle, NSString *label, NSString *openTitle) {
  gTray = [[ArcrunTray alloc] init];
  gTray.item = [[NSStatusBar systemStatusBar] statusItemWithLength:NSVariableStatusItemLength];

  NSImage *img = [[NSImage alloc] initWithData:iconData];
  [img setSize:NSMakeSize(18, 18)];
  [img setTemplate:YES];          // 由系統依深淺色自動上色
  gTray.item.button.image = img;
  gTray.item.button.toolTip = tip;
  // 🔴 #135：Stage 版在 icon 旁顯示文字，兩個 App 並排時一眼分得出哪個是測試版。正式版 label 為空＝不動。
  if (label.length > 0) { gTray.item.button.title = label; }

  // 托盤面板（見 onClick）。狀態兩行是 disabled 的文字項，由 setTrayStatus 更新。
  gTray.menu = [[NSMenu alloc] init];
  gTray.menu.autoenablesItems = NO;
  gTray.progressItem = [[NSMenuItem alloc] initWithTitle:@"看守中" action:nil keyEquivalent:@""];
  gTray.progressItem.enabled = NO;
  gTray.meterItem = [[NSMenuItem alloc] initWithTitle:@"" action:nil keyEquivalent:@""];
  gTray.meterItem.enabled = NO;
  gTray.meterItem.hidden = YES;
  [gTray.menu addItem:gTray.progressItem];
  [gTray.menu addItem:gTray.meterItem];
  [gTray.menu addItem:[NSMenuItem separatorItem]];
  NSMenuItem *open = [[NSMenuItem alloc] initWithTitle:openTitle action:@selector(onOpen:) keyEquivalent:@""];
  [open setTarget:gTray]; [gTray.menu addItem:open];
  NSMenuItem *sync = [[NSMenuItem alloc] initWithTitle:@"立即同步" action:@selector(onSync:) keyEquivalent:@""];
  [sync setTarget:gTray]; [gTray.menu addItem:sync];
  NSMenuItem *diag = [[NSMenuItem alloc] initWithTitle:@"匯出診斷檔…" action:@selector(onDiag:) keyEquivalent:@""];
  [diag setTarget:gTray]; [gTray.menu addItem:diag];
  NSMenuItem *chk = [[NSMenuItem alloc] initWithTitle:@"檢查更新…" action:@selector(onCheckUpdate:) keyEquivalent:@""];
  [chk setTarget:gTray]; [gTray.menu addItem:chk];
  gTray.updateItem = [[NSMenuItem alloc] initWithTitle:@"重新啟動以更新" action:@selector(onUpdate:) keyEquivalent:@""];
  [gTray.updateItem setTarget:gTray]; gTray.updateItem.hidden = YES;
  [gTray.menu addItem:gTray.updateItem];
  [gTray.menu addItem:[NSMenuItem separatorItem]];
  NSMenuItem *q = [[NSMenuItem alloc] initWithTitle:quitTitle
                                             action:@selector(onQuit:) keyEquivalent:@""];
  [q setTarget:gTray];
  [gTray.menu addItem:q];

  // ⚠️ **不要** setMenu:——一旦設了選單，按鈕的 action 就不會被呼叫，
  //    左鍵也會變成彈選單（這正是 systray 那個「建了選單滑鼠事件失效」的同一件事）。
  //    改成自己在 onClick: 暫時掛上選單、送一次 click、再拿掉（見 onClick）。
  [gTray.item.button setTarget:gTray];
  [gTray.item.button setAction:@selector(onClick:)];
  [gTray.item.button sendActionOn:(NSEventMaskLeftMouseUp | NSEventMaskRightMouseUp)];
}

// setTrayStatus：更新托盤面板的狀態字（可從任何執行緒呼叫，實際改動丟回主執行緒）。
@interface ArcrunTrayStatus : NSObject
@property (strong) NSString *progress;
@property (strong) NSString *meter;
@property (assign) BOOL update;
- (void)run;
@end
@implementation ArcrunTrayStatus
- (void)run {
  if (gTray == nil) { return; }
  gTray.progressItem.title = self.progress;
  gTray.meterItem.title = self.meter;
  gTray.meterItem.hidden = (self.meter.length == 0);
  gTray.updateItem.hidden = !self.update;
}
@end

void setTrayStatus(const char *progress, const char *meter, int update) {
  ArcrunTrayStatus *st = [[ArcrunTrayStatus alloc] init];
  st.progress = [NSString stringWithUTF8String:progress];
  st.meter = [NSString stringWithUTF8String:meter];
  st.update = update != 0;
  [st performSelectorOnMainThread:@selector(run) withObject:nil waitUntilDone:NO];
}
