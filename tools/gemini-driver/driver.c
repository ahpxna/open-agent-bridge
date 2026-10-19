// Argon Gemini Driver — minimal Accessibility primitives for the Gemini Mac app ONLY.
// Written in C with hand-declared AX prototypes so it builds even when the Command
// Line Tools SDK lacks CarbonCore headers (Swift/Cocoa modules fail to build there).
//
// Usage: ArgonGeminiDriver <out.json> <command> [args...]
// When launched by the bridge service, run it via LaunchServices so this app owns its
// own Accessibility grant:  open -n -W -g -a ArgonGeminiDriver.app --args <out.json> ...
//
// Commands:
//   trusted                        {"trusted":bool} (prompts for Accessibility if needed)
//   tree [maxDepth]                AX tree of every Gemini window; paths look like "0/3/1"
//   activate                       bring Gemini to the front (AXFrontmost)
//   press <path> <role> [label]    AXPress after re-checking role (+label) at that path
//   focus <path> <role>            focus the element
//   setvalue <path> <role> <file>  set AXValue to the file's UTF-8 text
//   type <path> <role> <file>      focus element, then type the file text as key events
//   key <return|escape|tab|down|up|cmd-return>   key event to Gemini
// The target is fixed to /Applications/Gemini.app; no other process can be touched.
#include <CoreFoundation/CoreFoundation.h>
#include <CoreGraphics/CoreGraphics.h>
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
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
extern AXError AXUIElementSetMessagingTimeout(AXUIElementRef element, float timeoutInSeconds);
extern CFTypeID AXUIElementGetTypeID(void);

static const char *GEMINI = "/Applications/Gemini.app/Contents/MacOS/Gemini";
static FILE *out;
static pid_t pid;
static AXUIElementRef app;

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
  fputs("{\"ok\":false,\"error\":", out); jstr(msg); fputs("}\n", out); fclose(out); exit(1);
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

// Resolve "w/i/j/..." from the app's window list. Caller releases the result.
static AXUIElementRef resolve(const char *path) {
  CFTypeRef wins = get(app, "AXWindows");
  if (!wins || CFGetTypeID(wins) != CFArrayGetTypeID()) { if (wins) CFRelease(wins); return NULL; }
  char *copy = strdup(path), *save = NULL;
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
static pid_t find_gemini(void) {
  int n = proc_listallpids(NULL, 0);
  if (n <= 0) return 0;
  pid_t *pids = calloc((size_t)n + 64, sizeof(pid_t));
  n = proc_listallpids(pids, (int)((n + 64) * sizeof(pid_t)));
  pid_t found = 0;
  char path[PROC_PIDPATHINFO_MAXSIZE];
  for (int i = 0; i < n; i++) {
    if (pids[i] <= 0) continue;
    if (proc_pidpath(pids[i], path, sizeof path) > 0 && strcmp(path, GEMINI) == 0) { found = pids[i]; break; }
  }
  free(pids);
  return found;
}
static int frontmost(void) { int f = 0; bget(app, "AXFrontmost", &f); return f; }
static void activate(void) {
  if (frontmost()) return;
  setattr(app, "AXFrontmost", kCFBooleanTrue);
  for (int i = 0; i < 60 && !frontmost(); i++) usleep(50000);
  if (!frontmost()) fail("could-not-activate-gemini");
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
static void walk(AXUIElementRef el, const char *path, int depth, int maxDepth) {
  if (nodes >= 20000) return;
  nodes++;
  char buf[1024];
  fputs(first ? "\n{" : ",\n{", out); first = 0;
  fputs("\"path\":", out); jstr(path);
  const char *keys[][2] = {{"role", "AXRole"}, {"subrole", "AXSubrole"}, {"title", "AXTitle"}, {"desc", "AXDescription"},
                           {"value", "AXValue"}, {"id", "AXIdentifier"}, {"help", "AXHelp"}, {"placeholder", "AXPlaceholderValue"}};
  for (int i = 0; i < 8; i++) {
    if (sget(el, keys[i][1], buf, i == 4 ? 300 : sizeof buf)) { fprintf(out, ",\"%s\":", keys[i][0]); jstr(buf); }
  }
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
  if (!AXIsProcessTrusted()) fail("not-trusted: grant Accessibility to ArgonGeminiDriver in System Settings > Privacy & Security");
  pid = find_gemini();
  if (!pid) fail("gemini-not-running");
  app = AXUIElementCreateApplication(pid);
  AXUIElementSetMessagingTimeout(app, 5);

  if (strcmp(cmd, "tree") == 0) {
    int maxDepth = argc > 3 ? atoi(argv[3]) : 60;
    CFTypeRef wins = get(app, "AXWindows");
    fprintf(out, "{\"ok\":true,\"pid\":%d,\"frontmost\":%s,\"nodes\":[", pid, frontmost() ? "true" : "false");
    if (wins && CFGetTypeID(wins) == CFArrayGetTypeID()) {
      for (CFIndex i = 0; i < CFArrayGetCount(wins); i++) {
        char p[32]; snprintf(p, sizeof p, "%ld", (long)i);
        walk(CFArrayGetValueAtIndex(wins, i), p, 0, maxDepth);
      }
    }
    if (wins) CFRelease(wins);
    fputs("\n]}\n", out); fclose(out); return 0;
  }
  if (strcmp(cmd, "activate") == 0) { activate(); ok(); }
  if (strcmp(cmd, "press") == 0) {
    if (argc < 5) fail("usage: press <path> <role> [label]");
    AXUIElementRef el = checked(argv[3], argv[4], argc > 5 ? argv[5] : NULL);
    AXError e = AXUIElementPerformAction(el, CFSTR("AXPress"));
    if (e != 0) { char m[64]; snprintf(m, sizeof m, "press-failed: %d", e); fail(m); }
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
