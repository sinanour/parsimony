/*
 * Parsimony desktop launcher: the app that the macOS and Windows installers install and start.
 *
 * It runs the Parsimony server that sits next to it (`parsimony app --desktop`, backend-api/src/bin.ts) and shows
 * the web app in a window of its own, through the system's web view: WKWebView on macOS, Microsoft Edge WebView2
 * on Windows. There is no address bar; the web app is fully navigable on its own.
 *
 *   1. The server prints `PARSIMONY_READY <url>` once it accepts connections (the url carries ?setup=<code> on a
 *      new installation), or `PARSIMONY_RUNNING <url>` and exits when a Parsimony server already runs there.
 *   2. The window, which shows "Starting Parsimony…" until then, opens that url. Links to other sites open in the
 *      default browser.
 *   3. Quitting the app closes the server's standard input, upon which the server stops gracefully. A server that
 *      is still running after 5 seconds is terminated. If the app itself dies, the system closes that pipe too.
 *   4. If the server cannot start, or stops on its own, the app shows the end of its output and quits.
 *
 * Built by scripts/build-installer.mjs:
 *   macOS    plain C that talks to Cocoa and WebKit through the Objective-C runtime (and clang's blocks):
 *            clang -std=c2x -O2 -mmacosx-version-min=13.5 -framework Cocoa -framework WebKit parsimony-desktop.c
 *   Windows  MSVC, with the WebView2 SDK (Microsoft.Web.WebView2 on NuGet) for WebView2.h and its static loader:
 *            cl /O2 /MT /I <sdk>\build\native\include parsimony-desktop.c parsimony-desktop.res
 *               /link /SUBSYSTEM:WINDOWS <sdk>\build\native\x64\WebView2LoaderStatic.lib
 */

#if !defined(_WIN32) && !defined(__APPLE__)
#error "The desktop launcher is for macOS and Windows; on Linux the app opens in the browser."
#endif

#ifdef _WIN32
#define WINVER 0x0A00
#define _WIN32_WINNT 0x0A00
#define UNICODE
#define _UNICODE
#define COBJMACROS
#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include "WebView2.h"
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "oleaut32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "version.lib")
#pragma comment(lib, "shlwapi.lib")
#pragma comment(lib, "uuid.lib")
#endif

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define APP_NAME "Parsimony"
#define STOP_TIMEOUT_MS 5000

static const char LOADING_PAGE[] =
    "<!DOCTYPE html><html><head><meta charset='utf-8'><meta name='color-scheme' content='light dark'>"
    "<title>Parsimony</title></head><body style='margin:0;height:100vh;display:flex;align-items:center;"
    "justify-content:center;font:14px system-ui,-apple-system,\"Segoe UI\",sans-serif;color:GrayText'>"
    "Starting Parsimony\xE2\x80\xA6</body></html>";

/* ---- What the server prints: shared by both platforms. Called on the thread that reads the server's output. ---- */

static void post_url(const char *url, int owned); /* hands the url to the UI thread */

static char tail[4096]; /* the end of the server's output, for the message shown when it fails */
static size_t tail_len;
static char line[2048];
static size_t line_len;
static int url_posted;

static void keep_tail(const char *buf, size_t n) {
  if (n >= sizeof tail - 1) {
    memcpy(tail, buf + n - (sizeof tail - 1), sizeof tail - 1);
    tail_len = sizeof tail - 1;
  } else {
    if (tail_len + n > sizeof tail - 1) {
      size_t drop = tail_len + n - (sizeof tail - 1);
      memmove(tail, tail + drop, tail_len - drop);
      tail_len -= drop;
    }
    memcpy(tail + tail_len, buf, n);
    tail_len += n;
  }
  tail[tail_len] = '\0';
}

static void on_output(const char *buf, size_t n) {
  keep_tail(buf, n);
  for (size_t i = 0; i < n; i++) {
    if (buf[i] != '\n') {
      if (line_len < sizeof line - 1) line[line_len++] = buf[i];
      continue;
    }
    if (line_len && line[line_len - 1] == '\r') line_len--;
    line[line_len] = '\0';
    line_len = 0;
    if (url_posted) continue;
    if (!strncmp(line, "PARSIMONY_READY ", 16)) url_posted = 1, post_url(line + 16, 1);
    else if (!strncmp(line, "PARSIMONY_RUNNING ", 18)) url_posted = 1, post_url(line + 18, 0);
  }
}

/** The server's output tail as valid UTF-8 text: whole lines only, at most the last 1500 bytes. */
static const char *output_tail(void) {
  const char *t = tail_len > 1500 ? tail + tail_len - 1500 : tail;
  if (t != tail) {
    const char *nl = strchr(t, '\n');
    if (nl) t = nl + 1;
  }
  while ((unsigned char)*t >= 0x80 && (unsigned char)*t < 0xC0) t++; /* never start inside a character */
  return *t ? t : "(no output)";
}

/* ---- Which urls stay in the window: shared. Used on the UI thread. ---- */

static char origin[512]; /* scheme://host:port of the server */

static void set_origin(const char *url) {
  const char *p = strstr(url, "://");
  size_t n = p ? (size_t)(p + 3 - url) + strcspn(p + 3, "/?#") : 0;
  if (n >= sizeof origin) n = 0;
  memcpy(origin, url, n);
  origin[n] = '\0';
}

static int is_internal(const char *url) {
  size_t n = strlen(origin);
  return n && !strncmp(url, origin, n) && strchr("/?#", url[n]) != NULL; /* url[n] may be the terminator */
}

/** A link to another site, which belongs in the default browser rather than this window. */
static int is_external(const char *url) {
  return !is_internal(url) && (!strncmp(url, "http:", 5) || !strncmp(url, "https:", 6) || !strncmp(url, "mailto:", 7));
}

/* ---- State of the UI thread ---- */

static int have_url;  /* the server reported its address */
static int owned;     /* this app started that server (PARSIMONY_READY), so its exit is unexpected */
static int quitting;  /* the user quit: the server's exit is expected */

/* ============================================================================================================ */
#ifdef __APPLE__
/* macOS: Cocoa and WebKit through the Objective-C runtime, from C. Completion handlers are blocks. */

#include <CoreGraphics/CoreGraphics.h>
#include <dispatch/dispatch.h>
#include <errno.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <objc/message.h>
#include <objc/runtime.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

/* objc_msgSend must be called through a cast to the method's exact type: MSG(type, receiver, "selector:", args) */
#define MSG(T, obj, name, ...) ((T)objc_msgSend)((id)(obj), sel_registerName(name) __VA_OPT__(, ) __VA_ARGS__)
static id CLS(const char *name) { return (id)objc_getClass(name); }
static id NEW(const char *name) { return MSG(id (*)(id, SEL), CLS(name), "new"); }
static id STR(const char *s) { return MSG(id (*)(id, SEL, const char *), CLS("NSString"), "stringWithUTF8String:", s); }
static const char *UTF8(id nsstring) { return MSG(const char *(*)(id, SEL), nsstring, "UTF8String"); }

enum { STYLE_WINDOW = 1 | 2 | 4 | 8 /* titled, closable, miniaturizable, resizable */, BACKING_BUFFERED = 2 };
enum { KEY_CMD = 1 << 20, KEY_SHIFT = 1 << 17, KEY_OPTION = 1 << 19, KEY_CTRL = 1 << 18 };
enum { POLICY_CANCEL = 0, POLICY_ALLOW = 1, POLICY_DOWNLOAD = 2 };
enum { MODAL_OK = 1 };

static id window, webview;
static pid_t server_pid;
static int server_in = -1;

static void load_url(const char *url) {
  id nsurl = MSG(id (*)(id, SEL, id), CLS("NSURL"), "URLWithString:", STR(url));
  id request = MSG(id (*)(id, SEL, id), CLS("NSURLRequest"), "requestWithURL:", nsurl);
  MSG(id (*)(id, SEL, id), webview, "loadRequest:", request);
}

static void open_in_browser(id nsurl) {
  id workspace = MSG(id (*)(id, SEL), CLS("NSWorkspace"), "sharedWorkspace");
  MSG(BOOL (*)(id, SEL, id), workspace, "openURL:", nsurl);
}

static void alert(const char *message, const char *details) {
  id a = NEW("NSAlert");
  MSG(void (*)(id, SEL, long), a, "setAlertStyle:", 2 /* critical */);
  MSG(void (*)(id, SEL, id), a, "setMessageText:", STR(message));
  id text = STR(details);
  MSG(void (*)(id, SEL, id), a, "setInformativeText:", text ? text : STR(""));
  MSG(long (*)(id, SEL), a, "runModal");
}

static void terminate(void) {
  MSG(void (*)(id, SEL, id), MSG(id (*)(id, SEL), CLS("NSApplication"), "sharedApplication"), "terminate:", nil);
}

/* -- The server process -- */

static void *read_server(void *arg) {
  int fd = (int)(intptr_t)arg;
  char buf[4096];
  for (;;) {
    ssize_t n = read(fd, buf, sizeof buf);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) break;
    fwrite(buf, 1, (size_t)n, stdout); /* visible when the app is started from a terminal */
    fflush(stdout);
    on_output(buf, (size_t)n);
  }
  close(fd);
  dispatch_async(dispatch_get_main_queue(), ^{
    if (quitting || (have_url && !owned)) return; /* PARSIMONY_RUNNING: this process exits once it has said so */
    alert(have_url ? "Parsimony stopped unexpectedly." : "Parsimony could not start.", output_tail());
    terminate();
  });
  return NULL;
}

static void post_url(const char *url, int is_owned) {
  char *copy = strdup(url);
  dispatch_async(dispatch_get_main_queue(), ^{
    have_url = 1;
    owned = is_owned;
    set_origin(copy);
    load_url(copy);
    free(copy);
  });
}

/** Starts Contents/MacOS/parsimony, the server next to this executable. Returns an error message, or NULL. */
static const char *start_server(void) {
  static char path[PATH_MAX];
  char exe[PATH_MAX];
  uint32_t size = sizeof exe;
  if (_NSGetExecutablePath(exe, &size) != 0 || !realpath(exe, path)) return "Cannot find the app's own location.";
  char *slash = strrchr(path, '/');
  if (!slash || (size_t)(slash - path) + sizeof "/parsimony" > sizeof path) return "The app's location is too long.";
  strcpy(slash + 1, "parsimony");

  int in[2], out[2];
  if (pipe(in) != 0) return strerror(errno);
  if (pipe(out) != 0) return strerror(errno);
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, in[0], 0);
  posix_spawn_file_actions_adddup2(&actions, out[1], 1);
  posix_spawn_file_actions_adddup2(&actions, out[1], 2);
  posix_spawnattr_t attr;
  posix_spawnattr_init(&attr);
  posix_spawnattr_setflags(&attr, POSIX_SPAWN_CLOEXEC_DEFAULT); /* the child gets only stdin, stdout and stderr */
  char *argv[] = {path, "app", "--desktop", NULL};
  int err = posix_spawn(&server_pid, path, &actions, &attr, argv, environ);
  posix_spawn_file_actions_destroy(&actions);
  posix_spawnattr_destroy(&attr);
  close(in[0]);
  close(out[1]);
  if (err) {
    close(in[1]);
    close(out[0]);
    server_pid = 0;
    return strerror(err);
  }
  server_in = in[1];
  fcntl(server_in, F_SETFD, FD_CLOEXEC);
  fcntl(out[0], F_SETFD, FD_CLOEXEC);
  pthread_t thread;
  pthread_create(&thread, NULL, read_server, (void *)(intptr_t)out[0]);
  pthread_detach(thread);
  return NULL;
}

/** Waits up to ms milliseconds for the server to exit. */
static int wait_server(int ms) {
  for (int waited = 0;; waited += 20) {
    pid_t r = waitpid(server_pid, NULL, WNOHANG);
    if (r == server_pid || (r < 0 && errno != EINTR)) return 1;
    if (waited >= ms) return 0;
    usleep(20 * 1000);
  }
}

static void stop_server(void) {
  quitting = 1;
  if (server_in >= 0) close(server_in), server_in = -1; /* the server shuts down when its stdin closes */
  if (server_pid <= 0) return;
  if (!wait_server(STOP_TIMEOUT_MS)) {
    kill(server_pid, SIGTERM);
    if (!wait_server(2000)) kill(server_pid, SIGKILL), waitpid(server_pid, NULL, 0);
  }
  server_pid = 0;
}

/* -- The application delegate, which is also the web view's UI, navigation and download delegate -- */

static void did_finish_launching(id self, SEL _cmd, id notification) {
  (void)_cmd, (void)notification;
  CGRect frame = {{0, 0}, {1280, 840}};
  window = MSG(id (*)(id, SEL, CGRect, unsigned long, unsigned long, BOOL), MSG(id (*)(id, SEL), CLS("NSWindow"), "alloc"),
               "initWithContentRect:styleMask:backing:defer:", frame, STYLE_WINDOW, BACKING_BUFFERED, NO);
  MSG(void (*)(id, SEL, BOOL), window, "setReleasedWhenClosed:", NO);
  MSG(void (*)(id, SEL, id), window, "setTitle:", STR(APP_NAME));
  MSG(void (*)(id, SEL, CGSize), window, "setContentMinSize:", (CGSize){720, 480});
  MSG(void (*)(id, SEL, long), window, "setTabbingMode:", 2 /* disallowed */);
  MSG(void (*)(id, SEL), window, "center");
  MSG(BOOL (*)(id, SEL, id), window, "setFrameAutosaveName:", STR(APP_NAME)); /* restores the last size and place */

  id config = NEW("WKWebViewConfiguration");
  webview = MSG(id (*)(id, SEL, CGRect, id), MSG(id (*)(id, SEL), CLS("WKWebView"), "alloc"), "initWithFrame:configuration:",
                frame, config);
  MSG(void (*)(id, SEL, id), webview, "setUIDelegate:", self);
  MSG(void (*)(id, SEL, id), webview, "setNavigationDelegate:", self);
  MSG(void (*)(id, SEL, id), window, "setContentView:", webview);
  MSG(id (*)(id, SEL, id, id), webview, "loadHTMLString:baseURL:", STR(LOADING_PAGE), nil);
  MSG(void (*)(id, SEL, id), window, "makeKeyAndOrderFront:", nil);
  MSG(void (*)(id, SEL, BOOL), MSG(id (*)(id, SEL), CLS("NSApplication"), "sharedApplication"), "activateIgnoringOtherApps:", YES);

  const char *error = start_server();
  if (error) {
    alert("Parsimony could not start.", error);
    terminate();
  }
}

static BOOL should_terminate_after_last_window_closed(id self, SEL _cmd, id app) {
  (void)self, (void)_cmd, (void)app;
  return YES;
}

static void will_terminate(id self, SEL _cmd, id notification) {
  (void)self, (void)_cmd, (void)notification;
  if (window) MSG(void (*)(id, SEL, id), window, "orderOut:", nil);
  stop_server();
}

/* View menu actions */
static void reload_page(id self, SEL _cmd, id sender) {
  (void)self, (void)_cmd, (void)sender;
  MSG(id (*)(id, SEL), webview, "reload");
}
static void go_back(id self, SEL _cmd, id sender) {
  (void)self, (void)_cmd, (void)sender;
  MSG(id (*)(id, SEL), webview, "goBack");
}
static void go_forward(id self, SEL _cmd, id sender) {
  (void)self, (void)_cmd, (void)sender;
  MSG(id (*)(id, SEL), webview, "goForward");
}

/* WKNavigationDelegate: other sites open in the browser; downloads (the web app's exports) are saved. */
static void decide_navigation_action(id self, SEL _cmd, id wv, id action, void (^handler)(long)) {
  (void)self, (void)_cmd, (void)wv;
  id url = MSG(id (*)(id, SEL), MSG(id (*)(id, SEL), action, "request"), "URL");
  const char *s = url ? UTF8(MSG(id (*)(id, SEL), url, "absoluteString")) : NULL;
  if (MSG(BOOL (*)(id, SEL), action, "shouldPerformDownload")) {
    handler(POLICY_DOWNLOAD);
  } else if (s && is_external(s)) {
    open_in_browser(url);
    handler(POLICY_CANCEL);
  } else {
    handler(POLICY_ALLOW);
  }
}

static void decide_navigation_response(id self, SEL _cmd, id wv, id response, void (^handler)(long)) {
  (void)self, (void)_cmd, (void)wv;
  handler(MSG(BOOL (*)(id, SEL), response, "canShowMIMEType") ? POLICY_ALLOW : POLICY_DOWNLOAD);
}

static void did_become_download(id self, SEL _cmd, id wv, id actionOrResponse, id download) {
  (void)_cmd, (void)wv, (void)actionOrResponse;
  MSG(void (*)(id, SEL, id), download, "setDelegate:", self);
}

static void web_content_process_did_terminate(id self, SEL _cmd, id wv) {
  (void)self, (void)_cmd;
  MSG(id (*)(id, SEL), wv, "reload");
}

/* WKDownloadDelegate: ask where to save. */
static void decide_download_destination(id self, SEL _cmd, id download, id response, id filename, void (^handler)(id)) {
  (void)self, (void)_cmd, (void)download, (void)response;
  id panel = MSG(id (*)(id, SEL), CLS("NSSavePanel"), "savePanel");
  MSG(void (*)(id, SEL, id), panel, "setNameFieldStringValue:", filename);
  if (MSG(long (*)(id, SEL), panel, "runModal") != MODAL_OK) {
    handler(nil);
    return;
  }
  id url = MSG(id (*)(id, SEL), panel, "URL");
  /* The panel already asked whether to replace an existing file; WebKit refuses to overwrite one. */
  id files = MSG(id (*)(id, SEL), CLS("NSFileManager"), "defaultManager");
  MSG(BOOL (*)(id, SEL, id, id *), files, "removeItemAtURL:error:", url, NULL);
  handler(url);
}

/* WKUIDelegate: file inputs (statement imports) and links that open a new window. */
static void run_open_panel(id self, SEL _cmd, id wv, id parameters, id frame, void (^handler)(id)) {
  (void)self, (void)_cmd, (void)wv, (void)frame;
  id panel = MSG(id (*)(id, SEL), CLS("NSOpenPanel"), "openPanel");
  MSG(void (*)(id, SEL, BOOL), panel, "setCanChooseFiles:", YES);
  MSG(void (*)(id, SEL, BOOL), panel, "setCanChooseDirectories:", MSG(BOOL (*)(id, SEL), parameters, "allowsDirectories"));
  MSG(void (*)(id, SEL, BOOL), panel, "setAllowsMultipleSelection:", MSG(BOOL (*)(id, SEL), parameters, "allowsMultipleSelection"));
  handler(MSG(long (*)(id, SEL), panel, "runModal") == MODAL_OK ? MSG(id (*)(id, SEL), panel, "URLs") : nil);
}

static id create_web_view(id self, SEL _cmd, id wv, id config, id action, id features) {
  (void)self, (void)_cmd, (void)config, (void)features;
  id request = MSG(id (*)(id, SEL), action, "request");
  id url = MSG(id (*)(id, SEL), request, "URL");
  if (url) {
    if (is_internal(UTF8(MSG(id (*)(id, SEL), url, "absoluteString")))) MSG(id (*)(id, SEL, id), wv, "loadRequest:", request);
    else open_in_browser(url);
  }
  return nil; /* never a second window */
}

static id make_delegate(void) {
  Class c = objc_allocateClassPair(objc_getClass("NSObject"), "ParsimonyAppDelegate", 0);
  const char *protocols[] = {"NSApplicationDelegate", "WKUIDelegate", "WKNavigationDelegate", "WKDownloadDelegate"};
  for (size_t i = 0; i < sizeof protocols / sizeof *protocols; i++) {
    Protocol *p = objc_getProtocol(protocols[i]);
    if (p) class_addProtocol(c, p);
  }
  class_addMethod(c, sel_registerName("applicationDidFinishLaunching:"), (IMP)did_finish_launching, "v@:@");
  class_addMethod(c, sel_registerName("applicationShouldTerminateAfterLastWindowClosed:"),
                  (IMP)should_terminate_after_last_window_closed, "c@:@");
  class_addMethod(c, sel_registerName("applicationWillTerminate:"), (IMP)will_terminate, "v@:@");
  class_addMethod(c, sel_registerName("reloadPage:"), (IMP)reload_page, "v@:@");
  class_addMethod(c, sel_registerName("goBack:"), (IMP)go_back, "v@:@");
  class_addMethod(c, sel_registerName("goForward:"), (IMP)go_forward, "v@:@");
  class_addMethod(c, sel_registerName("webView:decidePolicyForNavigationAction:decisionHandler:"),
                  (IMP)decide_navigation_action, "v@:@@@?");
  class_addMethod(c, sel_registerName("webView:decidePolicyForNavigationResponse:decisionHandler:"),
                  (IMP)decide_navigation_response, "v@:@@@?");
  class_addMethod(c, sel_registerName("webView:navigationAction:didBecomeDownload:"), (IMP)did_become_download, "v@:@@@");
  class_addMethod(c, sel_registerName("webView:navigationResponse:didBecomeDownload:"), (IMP)did_become_download, "v@:@@@");
  class_addMethod(c, sel_registerName("webViewWebContentProcessDidTerminate:"), (IMP)web_content_process_did_terminate, "v@:@");
  class_addMethod(c, sel_registerName("download:decideDestinationUsingResponse:suggestedFilename:completionHandler:"),
                  (IMP)decide_download_destination, "v@:@@@@?");
  class_addMethod(c, sel_registerName("webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:"),
                  (IMP)run_open_panel, "v@:@@@@?");
  class_addMethod(c, sel_registerName("webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:"),
                  (IMP)create_web_view, "@@:@@@@");
  objc_registerClassPair(c);
  return MSG(id (*)(id, SEL), (id)c, "new");
}

/* -- The menu bar: the standard items, so that ⌘Q, ⌘W and copy and paste work -- */

static id menu_item(id menu, const char *title, const char *action, const char *key, unsigned long modifiers, id target) {
  id item = MSG(id (*)(id, SEL, id, SEL, id), MSG(id (*)(id, SEL), CLS("NSMenuItem"), "alloc"), "initWithTitle:action:keyEquivalent:",
                STR(title), action ? sel_registerName(action) : NULL, STR(key));
  if (*key) MSG(void (*)(id, SEL, unsigned long), item, "setKeyEquivalentModifierMask:", modifiers);
  if (target) MSG(void (*)(id, SEL, id), item, "setTarget:", target);
  MSG(void (*)(id, SEL, id), menu, "addItem:", item);
  return item;
}

static void separator(id menu) {
  MSG(void (*)(id, SEL, id), menu, "addItem:", MSG(id (*)(id, SEL), CLS("NSMenuItem"), "separatorItem"));
}

static id submenu(id bar, const char *title) {
  id menu = MSG(id (*)(id, SEL, id), MSG(id (*)(id, SEL), CLS("NSMenu"), "alloc"), "initWithTitle:", STR(title));
  id item = menu_item(bar, title, NULL, "", 0, nil);
  MSG(void (*)(id, SEL, id), item, "setSubmenu:", menu);
  return menu;
}

static void make_menus(id app, id delegate) {
  id bar = NEW("NSMenu");
  id m = submenu(bar, APP_NAME);
  menu_item(m, "About " APP_NAME, "orderFrontStandardAboutPanel:", "", 0, nil);
  separator(m);
  menu_item(m, "Hide " APP_NAME, "hide:", "h", KEY_CMD, nil);
  menu_item(m, "Hide Others", "hideOtherApplications:", "h", KEY_CMD | KEY_OPTION, nil);
  menu_item(m, "Show All", "unhideAllApplications:", "", 0, nil);
  separator(m);
  menu_item(m, "Quit " APP_NAME, "terminate:", "q", KEY_CMD, nil);

  m = submenu(bar, "Edit");
  menu_item(m, "Undo", "undo:", "z", KEY_CMD, nil);
  menu_item(m, "Redo", "redo:", "z", KEY_CMD | KEY_SHIFT, nil);
  separator(m);
  menu_item(m, "Cut", "cut:", "x", KEY_CMD, nil);
  menu_item(m, "Copy", "copy:", "c", KEY_CMD, nil);
  menu_item(m, "Paste", "paste:", "v", KEY_CMD, nil);
  menu_item(m, "Select All", "selectAll:", "a", KEY_CMD, nil);

  m = submenu(bar, "View");
  menu_item(m, "Reload", "reloadPage:", "r", KEY_CMD, delegate);
  menu_item(m, "Back", "goBack:", "[", KEY_CMD, delegate);
  menu_item(m, "Forward", "goForward:", "]", KEY_CMD, delegate);
  separator(m);
  menu_item(m, "Enter Full Screen", "toggleFullScreen:", "f", KEY_CMD | KEY_CTRL, nil);

  m = submenu(bar, "Window");
  menu_item(m, "Minimize", "performMiniaturize:", "m", KEY_CMD, nil);
  menu_item(m, "Zoom", "performZoom:", "", 0, nil);
  separator(m);
  menu_item(m, "Close", "performClose:", "w", KEY_CMD, nil);

  MSG(void (*)(id, SEL, id), app, "setMainMenu:", bar);
  MSG(void (*)(id, SEL, id), app, "setWindowsMenu:", m);
}

int main(void) {
  signal(SIGPIPE, SIG_IGN);
  NEW("NSAutoreleasePool"); /* for the objects made before the run loop starts */
  id app = MSG(id (*)(id, SEL), CLS("NSApplication"), "sharedApplication");
  MSG(BOOL (*)(id, SEL, long), app, "setActivationPolicy:", 0 /* regular: a Dock icon and a menu bar */);
  id delegate = make_delegate();
  MSG(void (*)(id, SEL, id), app, "setDelegate:", delegate);
  make_menus(app, delegate);
  MSG(void (*)(id, SEL), app, "run");
  return 0;
}

#endif /* __APPLE__ */

/* ============================================================================================================ */
#ifdef _WIN32
/* Windows: Win32 and WebView2 through its C COM interfaces. */

#define WINDOW_CLASS L"ParsimonyDesktop"
#define WM_SERVER_URL (WM_APP + 1)   /* wParam: owned, lParam: the url (malloc'd UTF-16) */
#define WM_SERVER_ENDED (WM_APP + 2) /* the server's output closed */

static HWND hwnd;
static ICoreWebView2Controller *controller;
static ICoreWebView2 *webview;
static wchar_t *pending_url; /* reported before the web view was ready */
static HANDLE server_process, server_in;

static wchar_t *widen(const char *s) {
  int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
  wchar_t *w = malloc(sizeof(wchar_t) * (n > 0 ? n : 1));
  if (!w) abort();
  if (n <= 0 || !MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n)) w[0] = 0;
  return w;
}

static char *narrow(const wchar_t *w) {
  int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
  char *s = malloc(n > 0 ? n : 1);
  if (!s) abort();
  if (n <= 0 || !WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL)) s[0] = 0;
  return s;
}

static void message_box(const char *message, const char *details) {
  size_t n = strlen(message) + strlen(details) + 3;
  char *text = malloc(n);
  if (!text) abort();
  snprintf(text, n, "%s\n\n%s", message, details);
  wchar_t *w = widen(text);
  MessageBoxW(hwnd, w, L"Parsimony", MB_OK | MB_ICONERROR);
  free(w);
  free(text);
}

static void open_in_browser(const wchar_t *url) {
  ShellExecuteW(NULL, L"open", url, NULL, NULL, SW_SHOWNORMAL);
}

/* -- The server process -- */

static DWORD WINAPI read_server(void *arg) {
  HANDLE out = arg;
  char buf[4096];
  DWORD n;
  while (ReadFile(out, buf, sizeof buf, &n, NULL) && n > 0) on_output(buf, n);
  CloseHandle(out);
  PostMessageW(hwnd, WM_SERVER_ENDED, 0, 0);
  return 0;
}

static void post_url(const char *url, int is_owned) {
  PostMessageW(hwnd, WM_SERVER_URL, (WPARAM)is_owned, (LPARAM)widen(url));
}

/** Starts parsimony.exe, the server next to this executable, without a console window. */
static const char *start_server(void) {
  static wchar_t path[MAX_PATH + 32];
  DWORD n = GetModuleFileNameW(NULL, path, MAX_PATH);
  if (n == 0 || n >= MAX_PATH) return "Cannot find the app's own location.";
  wchar_t *slash = wcsrchr(path, L'\\');
  if (!slash) return "Cannot find the app's own location.";
  wcscpy(slash + 1, L"parsimony.exe");
  wchar_t command[MAX_PATH + 64];
  _snwprintf(command, sizeof command / sizeof *command, L"\"%s\" app --desktop", path);
  command[sizeof command / sizeof *command - 1] = 0;

  SECURITY_ATTRIBUTES inherit = {sizeof inherit, NULL, TRUE};
  HANDLE in_read, in_write, out_read, out_write;
  if (!CreatePipe(&in_read, &in_write, &inherit, 0)) return "Cannot create a pipe.";
  if (!CreatePipe(&out_read, &out_write, &inherit, 0)) return "Cannot create a pipe.";
  SetHandleInformation(in_write, HANDLE_FLAG_INHERIT, 0); /* the server inherits only its own ends */
  SetHandleInformation(out_read, HANDLE_FLAG_INHERIT, 0);

  STARTUPINFOW si = {0};
  si.cb = sizeof si;
  si.dwFlags = STARTF_USESTDHANDLES;
  si.hStdInput = in_read;
  si.hStdOutput = out_write;
  si.hStdError = out_write;
  PROCESS_INFORMATION pi;
  BOOL started = CreateProcessW(path, command, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi);
  CloseHandle(in_read);
  CloseHandle(out_write);
  if (!started) {
    CloseHandle(in_write);
    CloseHandle(out_read);
    return "Cannot run parsimony.exe; reinstalling Parsimony may help.";
  }
  CloseHandle(pi.hThread);
  server_process = pi.hProcess;
  server_in = in_write;
  HANDLE thread = CreateThread(NULL, 0, read_server, out_read, 0, NULL);
  if (thread) CloseHandle(thread);
  return NULL;
}

static void stop_server(void) {
  quitting = 1;
  if (server_in) CloseHandle(server_in), server_in = NULL; /* the server shuts down when its stdin closes */
  if (!server_process) return;
  if (WaitForSingleObject(server_process, STOP_TIMEOUT_MS) == WAIT_TIMEOUT) TerminateProcess(server_process, 1);
  CloseHandle(server_process);
  server_process = NULL;
}

/* -- WebView2 event handlers: static COM objects, one per interface -- */

/* (Not Iface##_QueryInterface and so on: COBJMACROS defines those names as macros.) */
#define HANDLER(Iface, invoke)                                                                          \
  static HRESULT STDMETHODCALLTYPE Iface##_query(Iface *This, REFIID riid, void **out) {                \
    (void)riid;                                                                                         \
    *out = This;                                                                                        \
    return S_OK;                                                                                        \
  }                                                                                                     \
  static ULONG STDMETHODCALLTYPE Iface##_ref(Iface *This) { return (void)This, 1; } /* static: no count */ \
  static Iface##Vtbl Iface##_vtbl = {Iface##_query, Iface##_ref, Iface##_ref, invoke};                  \
  static Iface Iface##_handler = {&Iface##_vtbl};

static void fail(const char *message, HRESULT hr);

static void resize(void) {
  RECT bounds;
  if (!controller) return;
  GetClientRect(hwnd, &bounds);
  ICoreWebView2Controller_put_Bounds(controller, bounds);
}

/** Other sites open in the default browser. */
static HRESULT STDMETHODCALLTYPE navigation_starting(ICoreWebView2NavigationStartingEventHandler *This, ICoreWebView2 *sender,
                                                     ICoreWebView2NavigationStartingEventArgs *args) {
  (void)This, (void)sender;
  LPWSTR uri = NULL;
  if (SUCCEEDED(ICoreWebView2NavigationStartingEventArgs_get_Uri(args, &uri)) && uri) {
    char *s = narrow(uri);
    if (is_external(s)) {
      ICoreWebView2NavigationStartingEventArgs_put_Cancel(args, TRUE);
      open_in_browser(uri);
    }
    free(s);
    CoTaskMemFree(uri);
  }
  return S_OK;
}
HANDLER(ICoreWebView2NavigationStartingEventHandler, navigation_starting)

/** Never a second window: links meant for one open here, or in the browser for other sites. */
static HRESULT STDMETHODCALLTYPE new_window_requested(ICoreWebView2NewWindowRequestedEventHandler *This, ICoreWebView2 *sender,
                                                      ICoreWebView2NewWindowRequestedEventArgs *args) {
  (void)This;
  LPWSTR uri = NULL;
  ICoreWebView2NewWindowRequestedEventArgs_put_Handled(args, TRUE);
  if (SUCCEEDED(ICoreWebView2NewWindowRequestedEventArgs_get_Uri(args, &uri)) && uri) {
    char *s = narrow(uri);
    if (is_internal(s)) ICoreWebView2_Navigate(sender, uri);
    else if (is_external(s)) open_in_browser(uri);
    free(s);
    CoTaskMemFree(uri);
  }
  return S_OK;
}
HANDLER(ICoreWebView2NewWindowRequestedEventHandler, new_window_requested)

static HRESULT STDMETHODCALLTYPE controller_created(ICoreWebView2CreateCoreWebView2ControllerCompletedHandler *This, HRESULT hr,
                                                    ICoreWebView2Controller *created) {
  (void)This;
  if (FAILED(hr) || !created) {
    fail("Parsimony could not open its window.", hr);
    return S_OK;
  }
  controller = created;
  ICoreWebView2Controller_AddRef(controller);
  ICoreWebView2Controller_get_CoreWebView2(controller, &webview);

  ICoreWebView2Settings *settings = NULL;
  if (SUCCEEDED(ICoreWebView2_get_Settings(webview, &settings)) && settings) {
    ICoreWebView2Settings_put_IsStatusBarEnabled(settings, FALSE); /* no address shown, as there is no address bar */
    ICoreWebView2Settings_put_AreDevToolsEnabled(settings, FALSE);
    ICoreWebView2Settings_Release(settings);
  }
  EventRegistrationToken token;
  ICoreWebView2_add_NavigationStarting(webview, &ICoreWebView2NavigationStartingEventHandler_handler, &token);
  ICoreWebView2_add_NewWindowRequested(webview, &ICoreWebView2NewWindowRequestedEventHandler_handler, &token);
  resize();

  if (pending_url) {
    ICoreWebView2_Navigate(webview, pending_url);
    free(pending_url);
    pending_url = NULL;
  } else {
    wchar_t *page = widen(LOADING_PAGE);
    ICoreWebView2_NavigateToString(webview, page);
    free(page);
  }
  return S_OK;
}
HANDLER(ICoreWebView2CreateCoreWebView2ControllerCompletedHandler, controller_created)

static HRESULT STDMETHODCALLTYPE environment_created(ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler *This, HRESULT hr,
                                                     ICoreWebView2Environment *environment) {
  (void)This;
  if (FAILED(hr) || !environment) {
    fail("Parsimony could not open its window.", hr);
    return S_OK;
  }
  hr = ICoreWebView2Environment_CreateCoreWebView2Controller(environment, hwnd,
                                                            &ICoreWebView2CreateCoreWebView2ControllerCompletedHandler_handler);
  if (FAILED(hr)) fail("Parsimony could not open its window.", hr);
  return S_OK;
}
HANDLER(ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler, environment_created)

static void fail(const char *message, HRESULT hr) {
  char details[512];
  if (hr == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND))
    snprintf(details, sizeof details,
             "It needs the Microsoft Edge WebView2 Runtime, which comes with Windows 11 and with current versions of "
             "Windows 10. Install it from https://go.microsoft.com/fwlink/p/?LinkId=2124703, then start Parsimony again.");
  else
    snprintf(details, sizeof details, "WebView2 error 0x%08lX.", (unsigned long)hr);
  message_box(message, details);
  DestroyWindow(hwnd);
}

/** The web view's own data (cache, local storage) goes in %LOCALAPPDATA%\Parsimony\WebView2: the default, next to
 *  the executable, is in Program Files and so not writable. */
static wchar_t *user_data_folder(void) {
  PWSTR local = NULL;
  static wchar_t folder[MAX_PATH * 2];
  if (FAILED(SHGetKnownFolderPath(&FOLDERID_LocalAppData, 0, NULL, &local))) return NULL;
  _snwprintf(folder, sizeof folder / sizeof *folder, L"%s\\Parsimony\\WebView2", local);
  folder[sizeof folder / sizeof *folder - 1] = 0;
  CoTaskMemFree(local);
  return folder;
}

static LRESULT CALLBACK window_proc(HWND w, UINT msg, WPARAM wp, LPARAM lp) {
  switch (msg) {
    case WM_SIZE:
      resize();
      return 0;
    case WM_DPICHANGED: {
      const RECT *r = (const RECT *)lp;
      SetWindowPos(w, NULL, r->left, r->top, r->right - r->left, r->bottom - r->top, SWP_NOZORDER | SWP_NOACTIVATE);
      return 0;
    }
    case WM_SERVER_URL: {
      wchar_t *url = (wchar_t *)lp;
      char *s = narrow(url);
      have_url = 1;
      owned = (int)wp;
      set_origin(s);
      free(s);
      if (webview) {
        ICoreWebView2_Navigate(webview, url);
        free(url);
      } else {
        free(pending_url);
        pending_url = url;
      }
      return 0;
    }
    case WM_SERVER_ENDED:
      if (quitting || (have_url && !owned)) return 0; /* PARSIMONY_RUNNING: this process exits once it has said so */
      message_box(have_url ? "Parsimony stopped unexpectedly." : "Parsimony could not start.", output_tail());
      DestroyWindow(w);
      return 0;
    case WM_DESTROY:
      quitting = 1;
      if (controller) ICoreWebView2Controller_Close(controller);
      PostQuitMessage(0);
      return 0;
  }
  return DefWindowProcW(w, msg, wp, lp);
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE previous, PWSTR args, int show) {
  (void)previous, (void)args;
  /* One window at a time: starting Parsimony again brings the open one forward. */
  HWND open = FindWindowW(WINDOW_CLASS, NULL);
  if (open) {
    if (IsIconic(open)) ShowWindow(open, SW_RESTORE);
    SetForegroundWindow(open);
    return 0;
  }

  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);

  WNDCLASSEXW wc = {0};
  wc.cbSize = sizeof wc;
  wc.lpfnWndProc = window_proc;
  wc.hInstance = instance;
  wc.hIcon = LoadIconW(instance, MAKEINTRESOURCEW(1)); /* the icon in parsimony-desktop.rc */
  wc.hCursor = LoadCursorW(NULL, (LPCWSTR)IDC_ARROW);
  wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
  wc.lpszClassName = WINDOW_CLASS;
  RegisterClassExW(&wc);
  UINT dpi = GetDpiForSystem();
  hwnd = CreateWindowExW(0, WINDOW_CLASS, L"Parsimony", WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT, MulDiv(1280, dpi, 96),
                         MulDiv(840, dpi, 96), NULL, NULL, instance, NULL);
  if (!hwnd) return 1;
  ShowWindow(hwnd, show);
  UpdateWindow(hwnd);

  const char *error = start_server();
  if (error) {
    message_box("Parsimony could not start.", error);
    DestroyWindow(hwnd);
  } else {
    HRESULT hr = CreateCoreWebView2EnvironmentWithOptions(NULL, user_data_folder(), NULL,
                                                          &ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler_handler);
    if (FAILED(hr)) fail("Parsimony could not open its window.", hr);
  }

  MSG msg;
  while (GetMessageW(&msg, NULL, 0, 0) > 0) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }
  stop_server(); /* after the window has gone */
  CoUninitialize();
  return 0;
}

#endif /* _WIN32 */
