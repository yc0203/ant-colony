/**
 * Ant Colony zero-dependency macOS frameless floating HUD host
 * powered by built-in AppKit (NSPanel) + WebKit (WKWebView) via JXA (`osascript -l JavaScript`).
 *
 * Security invariants:
 *   - Reads loopback URL strictly from `ANT_COLONY_HUD_URL` env var (never argv).
 *   - Rejects any non-HTTP or non-loopback origin before creating WebView.
 */
ObjC.import("Cocoa");
ObjC.import("WebKit");
ObjC.import("stdlib");

function readEnv(name, fallback) {
  const ptr = $.getenv(name);
  if (!ptr) return fallback;
  const val = ObjC.unwrap($.NSString.stringWithUTF8String(ptr));
  return typeof val === "string" && val.trim() ? val.trim() : fallback;
}

function isSafeLoopbackUrl(raw) {
  if (!raw || typeof raw !== "string") return false;
  return /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})(\/[^\s]*)?$/i.test(raw);
}

function clampNum(raw, min, max, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function run() {
  const targetUrl = readEnv("ANT_COLONY_HUD_URL", "");
  if (!isSafeLoopbackUrl(targetUrl)) {
    return;
  }

  const width = clampNum(readEnv("ANT_COLONY_HUD_WIDTH", "376"), 260, 640, 376);
  const height = clampNum(readEnv("ANT_COLONY_HUD_HEIGHT", "440"), 140, 760, 440);
  const wantPin = readEnv("ANT_COLONY_HUD_PIN", "1") !== "0";

  const app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);

  const screen = $.NSScreen.mainScreen;
  const visFrame = screen ? screen.visibleFrame : $.NSMakeRect(0, 0, 1440, 900);
  const originX = Math.round(visFrame.origin.x + visFrame.size.width - width - 20);
  const originY = Math.round(visFrame.origin.y + visFrame.size.height - height - 20);
  const frame = $.NSMakeRect(originX, originY, width, height);

  // Borderless non-activating floating NSPanel (zero OS titlebar, never steals IDE focus)
  const styleMask = $.NSWindowStyleMaskBorderless | $.NSWindowStyleMaskNonactivatingPanel;
  const panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer(
    frame,
    styleMask,
    $.NSBackingStoreBuffered,
    false
  );
  panel.setTitle($("Ant Colony HUD"));
  panel.setOpaque(false);
  panel.setBackgroundColor($.NSColor.clearColor);
  panel.setHasShadow(false);
  panel.setMovableByWindowBackground(true);
  panel.setHidesOnDeactivate(false);
  panel.setLevel(wantPin ? $.NSFloatingWindowLevel : $.NSNormalWindowLevel);
  panel.setCollectionBehavior(
    $.NSWindowCollectionBehaviorCanJoinAllSpaces | $.NSWindowCollectionBehaviorFullScreenAuxiliary
  );

  const contentView = panel.contentView;
  contentView.setWantsLayer(true);
  contentView.layer.setCornerRadius(20.0);
  contentView.layer.setMasksToBounds(false);

  const webConfig = $.WKWebViewConfiguration.alloc.init;
  const webView = $.WKWebView.alloc.initWithFrameConfiguration(
    $.NSMakeRect(0, 0, width, height),
    webConfig
  );
  webView.setAutoresizingMask($.NSViewWidthSizable | $.NSViewHeightSizable);
  webView.setValueForKey($.NSNumber.numberWithBool(false), $("drawsBackground"));
  contentView.addSubview(webView);

  const nsUrl = $.NSURL.URLWithString($(targetUrl));
  const req = $.NSURLRequest.requestWithURL(nsUrl);
  webView.loadRequest(req);

  panel.orderFrontRegardless;
  app.run;
}
