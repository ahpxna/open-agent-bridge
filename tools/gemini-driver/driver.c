// Argon Gemini Driver — minimal Accessibility primitives for ONE fixed Mac app: the Gemini
// app by default, or the app named by -DTARGET_APP at build time (build-chatgpt.sh).
// Written in C with hand-declared AX prototypes so it builds even when the Command
// Line Tools SDK lacks CarbonCore headers (Swift/Cocoa modules fail to build there).
//
// Usage: ArgonGeminiDriver <out.json> <command> [args...]
// When launched by the bridge service, run it via LaunchServices so this app owns its
// own Accessibility grant:  open -n -W -g -a ArgonGeminiDriver.app --args <out.json> ...
//
// Commands:
//   trusted                        {"trusted":bool} (prompts for Accessibility if needed)
//   tree [maxDepth] [valueChars]   AX tree of every window; paths look like "0/3/1"; values
//                                  are cut to valueChars (default 300); buttons list their actions
//   menus [maxDepth] [valueChars]  the app's other children (menu bar, open menus/popovers, and
//                                  windows missing from AXWindows); paths look like "m/1/0"
//   focused                        role and label of the focused element and its ancestors
//   activate                       bring the app to the front (AXFrontmost)
//   press <path> <role> [label]    AXPress after re-checking role (+label) at that path
//   showmenu <path> <role> [label] AXShowMenu, checked the same way
//   focus <path> <role>            focus the element
//   setvalue <path> <role> <file>  set AXValue to the file's UTF-8 text
//   type <path> <role> <file>      focus element, then type the file text as key events
//   key <return|escape|tab|down|up|cmd-return>   key event to the app
// The target is fixed at build time; no other process can be touched.
#include <CoreFoundation/CoreFoundation.h>
#include <CoreGraphics/CoreGraphics.h>
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

typedef const struct __AXUIElement *AXUIElementRef;
typedef int32_t AXError;
extern Boolean AXIsProcessTrusted(void);
extern Boolean AXIsProcessTrustedWithOptions(CFDictionaryRef options);
extern const CFStringRef kAXTrustedCheckOptionPrompt;
extern AXUIElementRef AXUIElementCreateApplication(pid_t pid);
extern AXError AXUIElementCopyAttributeValue(AXUIElementRef element, CFStringRef attribute, CFTypeRef *value);
extern AXError AXUIElementSetAttributeValue(AXUIElementRef element, CFStringRef attribute, CFTypeRef value);
extern AXError AXUIElementPerformAction(AXUIElementRef element, CFStringRef action);
extern AXError AXUIElementCopyActionNames(AXUIElementRef element, CFArrayRef *names);
extern AXError AXUIElementSetMessagingTimeout(AXUIElementRef element, float timeoutInSeconds);
extern CFTypeID AXUIElementGetTypeID(void);
extern AXError _AXUIElementGetWindow(AXUIElementRef element, CGWindowID *window);

#ifndef TARGET_APP
#define TARGET_APP "/Applications/Gemini.app/Contents/MacOS/Gemini"
#define TARGET_NAME "gemini"
#ifndef DRIVER_NAME
#define DRIVER_NAME "ArgonGeminiDriver"
#endif
#endif
static const char *TARGET = TARGET_APP;
static FILE *out;
static pid_t pid;
static AXUIElementRef app;
static void diagnostic(void);

// ---------- JSON output ----------
static void jstr(const char *s) {
  fputc('"', out);
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    if (*p == '"' || *p == '\\') { fputc('\\', out); fputc(*p, out); }
    else if (*p == '\n') fputs("\\n", out);
    else if (*p == '\r') fputs("\\r", out);
    else if (*p == '\t') fputs("\\t", out);
    else if (*p < 0x20) fprintf(out, "\\u%04x", *p);
    else fputc(*p, out);
  }
  fputc('"', out);
}
static void fail(const char *msg) {
  fputs("{\"ok\":false,\"error\":", out); jstr(msg);
  if (app && strcmp(TARGET_NAME, "chatgpt") == 0) diagnostic();
  fputs("}\n", out); fclose(out); exit(1);
}
static void ok(void) { fputs("{\"ok\":true}\n", out); fclose(out); exit(0); }

// ---------- AX helpers ----------
static CFTypeRef get(AXUIElementRef el, const char *name) {
  CFStringRef key = CFStringCreateWithCString(NULL, name, kCFStringEncodingUTF8);
  CFTypeRef v = NULL;
  AXError e = AXUIElementCopyAttributeValue(el, key, &v);
  CFRelease(key);
  return e == 0 ? v : NULL;
}
// Copies a string/number/bool attribute into buf (UTF-8, truncated). Returns 1 if non-empty.
static int sget(AXUIElementRef el, const char *name, char *buf, size_t size) {
  buf[0] = 0;
  CFTypeRef v = get(el, name);
  if (!v) return 0;
  if (CFGetTypeID(v) == CFStringGetTypeID()) {
    CFIndex len = CFStringGetLength(v);
    CFIndex max = CFStringGetMaximumSizeForEncoding(len, kCFStringEncodingUTF8) + 1;
    char *tmp = malloc(max);
    if (tmp && CFStringGetCString(v, tmp, max, kCFStringEncodingUTF8)) {
      strncpy(buf, tmp, size - 1); buf[size - 1] = 0;
      // Do not cut a UTF-8 sequence in half.
      size_t n = strlen(buf);
      while (n > 0 && ((unsigned char)buf[n - 1] & 0xC0) == 0x80) n--;
      if (n > 0 && ((unsigned char)buf[n - 1] & 0x80)) { size_t lead = n - 1; unsigned char c = buf[lead];
        size_t need = c >= 0xF0 ? 4 : c >= 0xE0 ? 3 : c >= 0xC0 ? 2 : 1; if (strlen(buf) - lead < need) buf[lead] = 0; }
    }
    free(tmp);
  } else if (CFGetTypeID(v) == CFNumberGetTypeID()) {
    double d = 0; CFNumberGetValue(v, kCFNumberDoubleType, &d); snprintf(buf, size, "%g", d);
  } else if (CFGetTypeID(v) == CFBooleanGetTypeID()) {
    snprintf(buf, size, "%s", CFBooleanGetValue(v) ? "true" : "false");
  }
  CFRelease(v);
  return buf[0] != 0;
}
static int bget(AXUIElementRef el, const char *name, int *value) {
  CFTypeRef v = get(el, name);
  if (!v) return 0;
  int okb = CFGetTypeID(v) == CFBooleanGetTypeID();
  if (okb) *value = CFBooleanGetValue(v);
  CFRelease(v);
  return okb;
}
static CFArrayRef kids(AXUIElementRef el) {
  CFTypeRef v = get(el, "AXChildren");
  if (v && CFGetTypeID(v) != CFArrayGetTypeID()) { CFRelease(v); return NULL; }
  return v;
}
static void label(AXUIElementRef el, char *buf, size_t size) {
  const char *keys[] = {"AXTitle", "AXDescription", "AXValue", "AXHelp"};
  for (int i = 0; i < 4; i++) if (sget(el, keys[i], buf, size)) return;
  buf[0] = 0;
}
static int setattr(AXUIElementRef el, const char *name, CFTypeRef value) {
  CFStringRef key = CFStringCreateWithCString(NULL, name, kCFStringEncodingUTF8);
  AXError e = AXUIElementSetAttributeValue(el, key, value);
  CFRelease(key);
  return e;
}

static double monotonic_seconds(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (double)t.tv_sec + (double)t.tv_nsec / 1e9;
}
// Only structure and exact known UI labels: never AXValue, message text or sidebar titles.
static void diagnostic_walk(AXUIElementRef el, int depth, int *budget, double end,
                            char *buf, size_t size) {
  if (depth > 80 || --*budget < 0 || monotonic_seconds() >= end || strlen(buf) > size - 160) return;
  char role[64], text[128];
  sget(el, "AXRole", role, sizeof role);
  if (strncmp(role, "AX", 2) != 0 || strspn(role, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz") != strlen(role)) return;
  snprintf(buf + strlen(buf), size - strlen(buf), " %s", role);
  if (strcmp(role, "AXButton") == 0 || strcmp(role, "AXPopUpButton") == 0 || strcmp(role, "AXMenuItem") == 0) {
    const char *safe[] = {"New Temporary Chat", "Turn off temporary chat", "Select ChatGPT model", "Select model", "Send", "Stop", "Stop generating", "Add files and more"};
    const char *keys[] = {"AXTitle", "AXDescription", "AXHelp"};
    for (int k = 0; k < 3; k++) if (sget(el, keys[k], text, sizeof text))
      for (size_t i = 0; i < sizeof safe / sizeof safe[0]; i++) if (strcasecmp(text, safe[i]) == 0) {
        snprintf(buf + strlen(buf), size - strlen(buf), ":%s", safe[i]); k = 3; break;
      }
  }
  CFArrayRef list = kids(el);
  for (CFIndex i = 0; list && i < CFArrayGetCount(list) && *budget > 0 && monotonic_seconds() < end; i++)
    diagnostic_walk(CFArrayGetValueAtIndex(list, i), depth + 1, budget, end, buf, size);
  if (list) CFRelease(list);
}
static void diagnostic(void) {
  char buf[2001] = "window=[unavailable]", title[128];
  CFTypeRef window = get(app, "AXFocusedWindow");
  if (window && CFGetTypeID(window) == AXUIElementGetTypeID()) {
    const char *safe = "[redacted]";
    if (sget(window, "AXTitle", title, sizeof title) &&
        (strcmp(title, "ChatGPT") == 0 || strcmp(title, "Temporary Chat") == 0)) safe = title;
    snprintf(buf, sizeof buf, "window=%s; roles:", safe);
    int budget = 512;
    diagnostic_walk(window, 0, &budget, monotonic_seconds() + 2, buf, sizeof buf);
  }
  if (window) CFRelease(window);
  fputs(",\"diagnostic\":", out); jstr(buf);
}
// Probe structure only: never return text from an existing conversation.
static int populated_web_area(AXUIElementRef el, int depth, int *budget, double end, int *areas) {
  if (depth > 80 || --*budget < 0 || monotonic_seconds() >= end) return 0;
  char role[64];
  sget(el, "AXRole", role, sizeof role);
  CFArrayRef list = kids(el);
  CFIndex count = list ? CFArrayGetCount(list) : 0;
  int ready = 0;
  if (strcmp(role, "AXWebArea") == 0) { ++*areas; ready = count > 0; }
  for (CFIndex i = 0; !ready && i < count; i++)
    ready = populated_web_area(CFArrayGetValueAtIndex(list, i), depth + 1, budget, end, areas);
  if (list) CFRelease(list);
  return ready;
}
static void enable_chatgpt_accessibility(int report) {
  int enabled = 0;
  int enhanced = bget(app, "AXEnhancedUserInterface", &enabled) && enabled ? 0
    : setattr(app, "AXEnhancedUserInterface", kCFBooleanTrue);
  // Electron supports this second attribute; other Chromium hosts may return -25205.
  int manual = bget(app, "AXManualAccessibility", &enabled) && enabled ? 0
    : setattr(app, "AXManualAccessibility", kCFBooleanTrue);
  double end = monotonic_seconds() + 2.0;
  int ready = 0, areas = 0;
  do {
    int budget = 4096;
    areas = 0;
    CFTypeRef wins = get(app, "AXWindows");
    if (wins && CFGetTypeID(wins) == CFArrayGetTypeID())
      for (CFIndex i = 0; !ready && i < CFArrayGetCount(wins); i++)
        ready = populated_web_area(CFArrayGetValueAtIndex(wins, i), 0, &budget, end, &areas);
    if (wins) CFRelease(wins);
    if (!ready && monotonic_seconds() < end) usleep(100000);
  } while (!ready && monotonic_seconds() < end);
  if (report) {
    fprintf(out, "{\"ok\":true,\"enhancedError\":%d,\"manualError\":%d,\"webAreas\":%d,\"populated\":%s}\n",
      enhanced, manual, areas, ready ? "true" : "false");
    fclose(out);
  }
}

static CGWindowID window_id(AXUIElementRef el) {
  CGWindowID id = 0;
  _AXUIElementGetWindow(el, &id);
  return id;
}
static int temporary_enabled(AXUIElementRef el, int depth, int *budget) {
  if (depth > 80 || --*budget < 0) return 0;
  char role[64], text[256];
  sget(el, "AXRole", role, sizeof role);
  if (strcmp(role, "AXButton") == 0 || strcmp(role, "AXCheckBox") == 0) {
    const char *keys[] = {"AXTitle", "AXDescription", "AXHelp"};
    for (int i = 0; i < 3; i++)
      if (sget(el, keys[i], text, sizeof text) && strcasecmp(text, "Turn off temporary chat") == 0) return 1;
  }
  CFArrayRef list = kids(el);
  int found = 0;
  for (CFIndex i = 0; !found && list && i < CFArrayGetCount(list); i++)
    found = temporary_enabled(CFArrayGetValueAtIndex(list, i), depth + 1, budget);
  if (list) CFRelease(list);
  return found;
}
static AXUIElementRef temporary_window(CGWindowID scope) {
  CFTypeRef wins = get(app, "AXWindows");
  AXUIElementRef found = NULL;
  if (scope && wins && CFGetTypeID(wins) == CFArrayGetTypeID())
    for (CFIndex i = 0; i < CFArrayGetCount(wins); i++) {
      AXUIElementRef w = CFArrayGetValueAtIndex(wins, i);
      int budget = 4096;
      if (window_id(w) == scope && temporary_enabled(w, 0, &budget)) { found = w; CFRetain(found); break; }
    }
  if (wins) CFRelease(wins);
  if (!found) fail("temporary-window-unverified");
  return found;
}
static AXUIElementRef native_temporary_item(void) {
  CFArrayRef roots = kids(app);
  AXUIElementRef found = NULL;
  for (CFIndex i = 0; !found && roots && i < CFArrayGetCount(roots); i++) {
    AXUIElementRef bar = CFArrayGetValueAtIndex(roots, i);
    char text[128];
    if (!sget(bar, "AXRole", text, sizeof text) || strcmp(text, "AXMenuBar") != 0) continue;
    CFArrayRef items = kids(bar);
    for (CFIndex j = 0; !found && items && j < CFArrayGetCount(items); j++) {
      AXUIElementRef file = CFArrayGetValueAtIndex(items, j);
      if (!sget(file, "AXTitle", text, sizeof text) || strcmp(text, "File") != 0) continue;
      CFArrayRef menus = kids(file);
      for (CFIndex k = 0; !found && menus && k < CFArrayGetCount(menus); k++) {
        AXUIElementRef menu = CFArrayGetValueAtIndex(menus, k);
        if (!sget(menu, "AXRole", text, sizeof text) || strcmp(text, "AXMenu") != 0) continue;
        CFArrayRef entries = kids(menu);
        for (CFIndex n = 0; !found && entries && n < CFArrayGetCount(entries); n++) {
          AXUIElementRef item = CFArrayGetValueAtIndex(entries, n);
          if (sget(item, "AXRole", text, sizeof text) && strcmp(text, "AXMenuItem") == 0
              && sget(item, "AXTitle", text, sizeof text) && strcmp(text, "New Temporary Chat") == 0) {
            found = item; CFRetain(found);
          }
        }
        if (entries) CFRelease(entries);
      }
      if (menus) CFRelease(menus);
    }
    if (items) CFRelease(items);
  }
  if (roots) CFRelease(roots);
  if (!found) fail("temporary-menu-required");
  return found;
}

// Resolve "w/i/j/..." from the app's window list, or "m/i/j/..." from the app's own
// children (menus). Caller releases the result.
static AXUIElementRef resolve(const char *path) {
  if (path[0] == 'w') {
    char *end;
    unsigned long requested = strtoul(path + 1, &end, 10);
    if (!requested || (*end && *end != '/')) return NULL;
    AXUIElementRef cur = temporary_window((CGWindowID)requested);
    char *copy = strdup(*end ? end + 1 : end), *save = NULL;
    for (char *tok = strtok_r(copy, "/", &save); cur && tok; tok = strtok_r(NULL, "/", &save)) {
      CFArrayRef list = kids(cur);
      long idx = strtol(tok, NULL, 10);
      AXUIElementRef next = NULL;
      if (list && idx >= 0 && idx < CFArrayGetCount(list)) { next = CFArrayGetValueAtIndex(list, idx); CFRetain(next); }
      if (list) CFRelease(list);
      CFRelease(cur); cur = next;
    }
    free(copy);
    return cur;
  }
  int menus = strncmp(path, "m/", 2) == 0;
  CFTypeRef wins = get(app, menus ? "AXChildren" : "AXWindows");
  if (!wins || CFGetTypeID(wins) != CFArrayGetTypeID()) { if (wins) CFRelease(wins); return NULL; }
  char *copy = strdup(menus ? path + 2 : path), *save = NULL;
  AXUIElementRef cur = NULL;
  CFArrayRef list = wins;
  for (char *tok = strtok_r(copy, "/", &save); tok; tok = strtok_r(NULL, "/", &save)) {
    long idx = strtol(tok, NULL, 10);
    if (!list || idx < 0 || idx >= CFArrayGetCount(list)) { if (cur) CFRelease(cur); cur = NULL; break; }
    AXUIElementRef next = CFArrayGetValueAtIndex(list, idx);
    CFRetain(next);
    if (list != wins) CFRelease(list);
    if (cur) CFRelease(cur);
    cur = next;
    list = kids(cur);
  }
  if (list && list != wins) CFRelease(list);
  CFRelease(wins);
  free(copy);
  return cur;
}
static AXUIElementRef checked(const char *path, const char *role, const char *expect) {
  AXUIElementRef el = resolve(path);
  char msg[2048], buf[1024];
  if (!el) { snprintf(msg, sizeof msg, "path-missing: %s", path); fail(msg); }
  sget(el, "AXRole", buf, sizeof buf);
  if (strcmp(buf, role) != 0) { snprintf(msg, sizeof msg, "role-mismatch at %s: %s != %s", path, buf, role); fail(msg); }
  if (expect) {
    label(el, buf, sizeof buf);
    if (strcmp(buf, expect) != 0) { snprintf(msg, sizeof msg, "label-mismatch at %s: %s != %s", path, buf, expect); fail(msg); }
  }
  return el;
}

// ---------- process / keyboard ----------
static pid_t find_target(void) {
  int n = proc_listallpids(NULL, 0);
  if (n <= 0) return 0;
  pid_t *pids = calloc((size_t)n + 64, sizeof(pid_t));
  n = proc_listallpids(pids, (int)((n + 64) * sizeof(pid_t)));
  pid_t found = 0;
  char path[PROC_PIDPATHINFO_MAXSIZE];
  for (int i = 0; i < n; i++) {
    if (pids[i] <= 0) continue;
    if (proc_pidpath(pids[i], path, sizeof path) > 0 && strcmp(path, TARGET) == 0) { found = pids[i]; break; }
  }
  free(pids);
  return found;
}
static int frontmost(void) { int f = 0; bget(app, "AXFrontmost", &f); return f; }
static void activate(void) {
  if (frontmost()) return;
  setattr(app, "AXFrontmost", kCFBooleanTrue);
  for (int i = 0; i < 60 && !frontmost(); i++) usleep(50000);
  if (!frontmost()) fail("could-not-activate-" TARGET_NAME);
}
static void post_key(CGKeyCode code, CGEventFlags flags) {
  for (int down = 1; down >= 0; down--) {
    CGEventRef e = CGEventCreateKeyboardEvent(NULL, code, down);
    if (!e) continue;
    CGEventSetFlags(e, flags);
    CGEventPostToPid(pid, e);
    CFRelease(e);
    usleep(15000);
  }
}
static void type_text(const char *utf8) {
  CFStringRef s = CFStringCreateWithCString(NULL, utf8, kCFStringEncodingUTF8);
  if (!s) fail("invalid-utf8");
  CFIndex len = CFStringGetLength(s);
  UniChar chunk[16];
  for (CFIndex i = 0; i < len; i += 16) {
    CFIndex n = len - i < 16 ? len - i : 16;
    // Keep surrogate pairs together.
    if (n == 16 && CFStringIsSurrogateHighCharacter(CFStringGetCharacterAtIndex(s, i + 15))) n = 15;
    CFStringGetCharacters(s, CFRangeMake(i, n), chunk);
    for (int down = 1; down >= 0; down--) {
      CGEventRef e = CGEventCreateKeyboardEvent(NULL, 0, down);
      CGEventKeyboardSetUnicodeString(e, n, chunk);
      CGEventPostToPid(pid, e);
      CFRelease(e);
    }
    usleep(8000);
    if (n == 15) i -= 1;
  }
  CFRelease(s);
}
static char *read_file(const char *path) {
  FILE *f = fopen(path, "rb");
  if (!f) fail("cannot-read-input-file");
  fseek(f, 0, SEEK_END); long size = ftell(f); fseek(f, 0, SEEK_SET);
  if (size < 0 || size > 200000) fail("input-too-large");
  char *buf = malloc((size_t)size + 1);
  size_t got = fread(buf, 1, (size_t)size, f); buf[got] = 0; fclose(f);
  return buf;
}

// ---------- tree ----------
static int nodes = 0, first = 1;
static size_t valueChars = 300;
static void walk(AXUIElementRef el, const char *path, int depth, int maxDepth) {
  if (nodes >= 20000) return;
  nodes++;
  char buf[1024], role[64] = "";
  fputs(first ? "\n{" : ",\n{", out); first = 0;
  fputs("\"path\":", out); jstr(path);
  const char *keys[][2] = {{"role", "AXRole"}, {"subrole", "AXSubrole"}, {"title", "AXTitle"}, {"desc", "AXDescription"},
                           {"value", "AXValue"}, {"id", "AXIdentifier"}, {"help", "AXHelp"}, {"placeholder", "AXPlaceholderValue"},
                           {"mark", "AXMenuItemMarkChar"}, {"cmd", "AXMenuItemCmdChar"}, {"mods", "AXMenuItemCmdModifiers"}};
  for (int i = 0; i < 11; i++) {
    if (i == 4 && valueChars > sizeof buf) {
      char *big = malloc(valueChars);
      if (big && sget(el, keys[i][1], big, valueChars)) { fprintf(out, ",\"%s\":", keys[i][0]); jstr(big); }
      free(big);
    } else if (sget(el, keys[i][1], buf, i == 4 ? valueChars : sizeof buf)
        || (i == 5 && sget(el, "AXDOMIdentifier", buf, sizeof buf))) {
      fprintf(out, ",\"%s\":", keys[i][0]); jstr(buf);
      if (i == 0) snprintf(role, sizeof role, "%s", buf);
    }
  }
  // What a control can do: some menus open on AXShowMenu only.
  CFArrayRef acts = NULL;
  if ((strstr(role, "Button") || strcmp(role, "AXCheckBox") == 0) && AXUIElementCopyActionNames(el, &acts) == 0 && acts) {
    buf[0] = 0;
    for (CFIndex i = 0; i < CFArrayGetCount(acts); i++) {
      char name[128];
      CFTypeRef a = CFArrayGetValueAtIndex(acts, i);
      if (CFGetTypeID(a) != CFStringGetTypeID() || !CFStringGetCString(a, name, sizeof name, kCFStringEncodingUTF8)) continue;
      if (strlen(buf) + strlen(name) + 2 >= sizeof buf) break;
      if (buf[0]) strcat(buf, ",");
      strcat(buf, name);
    }
    if (buf[0]) { fputs(",\"actions\":", out); jstr(buf); }
  }
  if (acts) CFRelease(acts);
  int b;
  if (bget(el, "AXEnabled", &b) && !b) fputs(",\"enabled\":false", out);
  if (bget(el, "AXFocused", &b) && b) fputs(",\"focused\":true", out);
  if (bget(el, "AXSelected", &b) && b) fputs(",\"selected\":true", out);
  CFArrayRef list = kids(el);
  CFIndex count = list ? CFArrayGetCount(list) : 0;
  if (count) fprintf(out, ",\"n\":%ld", (long)count);
  fputc('}', out);
  if (depth < maxDepth) {
    for (CFIndex i = 0; i < count; i++) {
      char child[512];
      snprintf(child, sizeof child, "%s/%ld", path, (long)i);
      walk(CFArrayGetValueAtIndex(list, i), child, depth + 1, maxDepth);
    }
  }
  if (list) CFRelease(list);
}

int main(int argc, char **argv) {
  if (argc < 3) return 64;
  out = fopen(argv[1], "w");
  if (!out) return 65;
  const char *cmd = argv[2];
  if (strcmp(cmd, "trusted") == 0) {
    const void *k[] = {kAXTrustedCheckOptionPrompt}, *v[] = {kCFBooleanTrue};
    CFDictionaryRef opts = CFDictionaryCreate(NULL, k, v, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    fprintf(out, "{\"ok\":true,\"trusted\":%s}\n", AXIsProcessTrustedWithOptions(opts) ? "true" : "false");
    fclose(out); return 0;
  }
  if (!AXIsProcessTrusted()) fail("not-trusted: grant Accessibility to " DRIVER_NAME " in System Settings > Privacy & Security");
  pid = find_target();
  if (!pid) fail(TARGET_NAME "-not-running");
  app = AXUIElementCreateApplication(pid);
  AXUIElementSetMessagingTimeout(app, 5);

  if (strcmp(TARGET_NAME, "chatgpt") == 0 && strcmp(cmd, "accessibility") == 0) {
    enable_chatgpt_accessibility(1);
    return 0;
  }
  if (strcmp(TARGET_NAME, "chatgpt") == 0 &&
      (strcmp(cmd, "tree") == 0 || strcmp(cmd, "menus") == 0 || strcmp(cmd, "newtemporary") == 0))
    enable_chatgpt_accessibility(0);

  if (strcmp(TARGET_NAME, "chatgpt") == 0 && strcmp(cmd, "newtemporary") == 0) {
    AXUIElementRef item = native_temporary_item();
    if (AXUIElementPerformAction(item, CFSTR("AXPress")) != 0) fail("temporary-open-failed");
    CFRelease(item);
    for (double end = monotonic_seconds() + 15; monotonic_seconds() < end; usleep(100000)) {
      CFTypeRef window = get(app, "AXFocusedWindow");
      if (window && CFGetTypeID(window) == AXUIElementGetTypeID()) {
        int budget = 4096;
        CGWindowID id = window_id(window);
        int temporary = id && temporary_enabled(window, 0, &budget);
        CFRelease(window);
        if (temporary) { fprintf(out, "{\"ok\":true,\"windowId\":%u}\n", id); fclose(out); return 0; }
      } else if (window) CFRelease(window);
    }
    fail("temporary-window-unverified");
  }

  if (strcmp(cmd, "tree") == 0 || strcmp(cmd, "menus") == 0) {
    int menus = strcmp(cmd, "menus") == 0;
    int maxDepth = argc > 3 ? atoi(argv[3]) : 60;
    long chars = argc > 4 ? atol(argv[4]) : 300;
    CGWindowID scope = argc > 5 ? (CGWindowID)strtoul(argv[5], NULL, 10) : 0;
    int chatgpt = strcmp(TARGET_NAME, "chatgpt") == 0;
    if (chatgpt && !menus && !scope) fail("temporary-window-required");
    if (chatgpt && scope) { AXUIElementRef w = temporary_window(scope); CFRelease(w); }
    valueChars = (size_t)(chars < 16 ? 16 : chars > 400000 ? 400000 : chars);
    CFTypeRef wins = get(app, menus ? "AXChildren" : "AXWindows");
    // A window that AXWindows leaves out (a popover panel, say) is listed with the menus.
    CFTypeRef listed = menus ? get(app, "AXWindows") : NULL;
    int haveListed = listed && CFGetTypeID(listed) == CFArrayGetTypeID();
    fprintf(out, "{\"ok\":true,\"pid\":%d,\"frontmost\":%s,\"nodes\":[", pid, frontmost() ? "true" : "false");
    if (wins && CFGetTypeID(wins) == CFArrayGetTypeID()) {
      for (CFIndex i = 0; i < CFArrayGetCount(wins); i++) {
        AXUIElementRef w = CFArrayGetValueAtIndex(wins, i);
        char p[32], role[64];
        sget(w, "AXRole", role, sizeof role);
        if (chatgpt && !menus && window_id(w) != scope) continue;
        if (chatgpt && menus && strcmp(role, "AXWindow") == 0 && window_id(w) != scope) continue;
        if (chatgpt && menus && strcmp(role, "AXMenuBar") != 0 && strcmp(role, "AXWindow") != 0) continue;
        if (chatgpt && menus && strcmp(role, "AXMenuBar") == 0) {
          CFArrayRef items = kids(w);
          for (CFIndex j = 0; items && j < CFArrayGetCount(items); j++) {
            AXUIElementRef item = CFArrayGetValueAtIndex(items, j);
            char name[64];
            if (sget(item, "AXTitle", name, sizeof name) && strcmp(name, "File") == 0) {
              snprintf(p, sizeof p, "m/%ld/%ld", (long)i, (long)j);
              walk(item, p, 0, maxDepth);
            }
          }
          if (items) CFRelease(items);
          continue;
        }
        if (menus && sget(w, "AXRole", role, sizeof role) && strcmp(role, "AXWindow") == 0 && haveListed
            && CFArrayContainsValue(listed, CFRangeMake(0, CFArrayGetCount(listed)), w)) continue;
        if (chatgpt && !menus) snprintf(p, sizeof p, "w%u", scope);
        else snprintf(p, sizeof p, menus ? "m/%ld" : "%ld", (long)i);
        walk(w, p, 0, maxDepth);
      }
    }
    if (wins) CFRelease(wins);
    if (listed) CFRelease(listed);
    fputs("\n]}\n", out); fclose(out); return 0;
  }
  if (strcmp(cmd, "focused") == 0) {
    // Where the keyboard focus is (an open menu takes it). Windows give no label: their title may be a chat's.
    CFTypeRef f = get(app, "AXFocusedUIElement");
    if (strcmp(TARGET_NAME, "chatgpt") == 0) {
      CGWindowID scope = argc > 3 ? (CGWindowID)strtoul(argv[3], NULL, 10) : 0;
      AXUIElementRef w = temporary_window(scope);
      CFRelease(w);
      CFTypeRef ancestor = f;
      if (ancestor) CFRetain(ancestor);
      int belongs = 0;
      for (int i = 0; ancestor && CFGetTypeID(ancestor) == AXUIElementGetTypeID() && i < 32; i++) {
        if (window_id(ancestor) == scope) { belongs = 1; break; }
        CFTypeRef parent = get(ancestor, "AXParent");
        CFRelease(ancestor); ancestor = parent;
      }
      if (ancestor) CFRelease(ancestor);
      if (!belongs) fail("focus-outside-temporary");
    }
    fputs("{\"ok\":true,\"chain\":[", out);
    for (int i = 0; f && CFGetTypeID(f) == AXUIElementGetTypeID() && i < 16; i++) {
      char role[64] = "", lab[81] = "";
      sget(f, "AXRole", role, sizeof role);
      if (strcmp(role, "AXWindow") != 0 && strcmp(role, "AXApplication") != 0) label(f, lab, sizeof lab);
      fputs(i ? ",{\"role\":" : "{\"role\":", out); jstr(role); fputs(",\"label\":", out); jstr(lab); fputc('}', out);
      CFTypeRef parent = get(f, "AXParent");
      CFRelease(f); f = parent;
    }
    if (f) CFRelease(f);
    fputs("]}\n", out); fclose(out); return 0;
  }
  if (strcmp(cmd, "activate") == 0) { activate(); ok(); }
  if (strcmp(cmd, "press") == 0 || strcmp(cmd, "showmenu") == 0) {
    if (argc < 5) fail("usage: press|showmenu <path> <role> [label]");
    AXUIElementRef el = checked(argv[3], argv[4], argc > 5 ? argv[5] : NULL);
    AXError e = AXUIElementPerformAction(el, strcmp(cmd, "press") == 0 ? CFSTR("AXPress") : CFSTR("AXShowMenu"));
    if (e != 0) { char m[64]; snprintf(m, sizeof m, "%s-failed: %d", cmd, e); fail(m); }
    ok();
  }
  if (strcmp(cmd, "focus") == 0) {
    if (argc < 5) fail("usage: focus <path> <role>");
    AXUIElementRef el = checked(argv[3], argv[4], NULL);
    activate();
    setattr(el, "AXFocused", kCFBooleanTrue);
    ok();
  }
  if (strcmp(cmd, "setvalue") == 0 || strcmp(cmd, "type") == 0) {
    if (argc < 6) fail("usage: setvalue|type <path> <role> <file>");
    AXUIElementRef el = checked(argv[3], argv[4], NULL);
    char *text = read_file(argv[5]);
    // setvalue works on a background window (no focus steal); typing needs the keyboard.
    if (strcmp(cmd, "type") == 0) activate();
    setattr(el, "AXFocused", kCFBooleanTrue);
    usleep(150000);
    if (strcmp(cmd, "setvalue") == 0) {
      CFStringRef s = CFStringCreateWithCString(NULL, text, kCFStringEncodingUTF8);
      int e = s ? setattr(el, "AXValue", s) : -1;
      if (s) CFRelease(s);
      if (e != 0) { char m[64]; snprintf(m, sizeof m, "setvalue-failed: %d", e); fail(m); }
    } else {
      type_text(text);
    }
    usleep(200000);
    char buf[400];
    sget(el, "AXValue", buf, sizeof buf);
    fputs("{\"ok\":true,\"value\":", out); jstr(buf); fputs("}\n", out); fclose(out); return 0;
  }
  if (strcmp(cmd, "key") == 0) {
    if (argc < 4) fail("usage: key <name>");
    activate();
    const char *k = argv[3];
    if (strcmp(k, "return") == 0) post_key(36, 0);
    else if (strcmp(k, "cmd-return") == 0) post_key(36, kCGEventFlagMaskCommand);
    else if (strcmp(k, "escape") == 0) post_key(53, 0);
    else if (strcmp(k, "tab") == 0) post_key(48, 0);
    else if (strcmp(k, "down") == 0) post_key(125, 0);
    else if (strcmp(k, "up") == 0) post_key(126, 0);
    else fail("unknown-key");
    ok();
  }
  fail("unknown-command");
}
