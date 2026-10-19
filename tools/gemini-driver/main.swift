// Argon Gemini Driver — minimal Accessibility primitives for the Gemini Mac app ONLY.
// Usage (always via LaunchServices so this app owns its own Accessibility grant):
//   open -n -W -g -a ArgonGeminiDriver.app --args <out.json> <command> [args...]
// Commands:
//   trusted                       -> {"trusted":bool}
//   tree [maxDepth]               -> AX tree of every Gemini window (paths like "0/3/1")
//   activate                      -> bring Gemini to the front
//   press <path> <role> <label>   -> AXPress after re-checking role + label at that path
//   setvalue <path> <role> <file> -> set AXValue to the file's UTF-8 text
//   paste <path> <role> <file>    -> focus element, paste file text, restore clipboard
//   key <name>                    -> post return|escape|down|up|tab to Gemini's process
// The target bundle ID is fixed; no other application can be inspected or controlled.
import Cocoa
import ApplicationServices

let geminiBundle = "com.google.GeminiMacOS"
let args = CommandLine.arguments
guard args.count >= 3 else { exit(64) }
let outPath = args[1]
let command = args[2]
let rest = Array(args.dropFirst(3))

func finish(_ object: Any, code: Int32 = 0) -> Never {
  let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{}".utf8)
  FileManager.default.createFile(atPath: outPath, contents: data, attributes: [.posixPermissions: 0o600])
  exit(code)
}
func fail(_ message: String) -> Never { finish(["ok": false, "error": message], code: 1) }

if command == "trusted" {
  let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
  finish(["ok": true, "trusted": AXIsProcessTrustedWithOptions(opts)])
}
guard AXIsProcessTrusted() else {
  let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
  _ = AXIsProcessTrustedWithOptions(opts)
  fail("not-trusted: grant Accessibility to ArgonGeminiDriver in System Settings > Privacy & Security")
}
guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: geminiBundle).first else {
  fail("gemini-not-running")
}
let pid = app.processIdentifier
let axApp = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(axApp, 5)

func attr(_ el: AXUIElement, _ name: String) -> AnyObject? {
  var value: AnyObject?
  return AXUIElementCopyAttributeValue(el, name as CFString, &value) == .success ? value : nil
}
func str(_ el: AXUIElement, _ name: String) -> String? {
  guard let v = attr(el, name) else { return nil }
  if let s = v as? String { return s }
  if let n = v as? NSNumber { return n.stringValue }
  return nil
}
func children(_ el: AXUIElement) -> [AXUIElement] { (attr(el, kAXChildrenAttribute) as? [AXUIElement]) ?? [] }
func windows() -> [AXUIElement] { (attr(axApp, kAXWindowsAttribute) as? [AXUIElement]) ?? [] }
func label(_ el: AXUIElement) -> String {
  for key in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXHelpAttribute] {
    if let s = str(el, key), !s.isEmpty { return s }
  }
  return ""
}
func resolve(_ path: String) -> AXUIElement? {
  let parts = path.split(separator: "/").compactMap { Int($0) }
  guard let first = parts.first, first < windows().count else { return nil }
  var el = windows()[first]
  for index in parts.dropFirst() {
    let kids = children(el)
    guard index < kids.count else { return nil }
    el = kids[index]
  }
  return el
}
func checked(_ path: String, _ role: String, _ expected: String?) -> AXUIElement {
  guard let el = resolve(path) else { fail("path-missing: \(path)") }
  let actual = str(el, kAXRoleAttribute) ?? ""
  guard actual == role else { fail("role-mismatch at \(path): \(actual) != \(role)") }
  if let expected, label(el) != expected { fail("label-mismatch at \(path): \(label(el)) != \(expected)") }
  return el
}
func frontmost() -> Bool { NSWorkspace.shared.frontmostApplication?.bundleIdentifier == geminiBundle }
func activate() {
  if !frontmost() { app.activate() }
  for _ in 0..<40 where !frontmost() { usleep(50_000) }
  guard frontmost() else { fail("could-not-activate-gemini") }
}
func post(_ key: CGKeyCode, _ flags: CGEventFlags = []) {
  for down in [true, false] {
    guard let e = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: down) else { continue }
    e.flags = flags
    e.postToPid(pid)
    usleep(20_000)
  }
}

switch command {
case "tree":
  let maxDepth = Int(rest.first ?? "") ?? 40
  var nodes: [[String: Any]] = []
  func walk(_ el: AXUIElement, _ path: String, _ depth: Int) {
    guard nodes.count < 20000 else { return }
    var node: [String: Any] = ["path": path, "role": str(el, kAXRoleAttribute) ?? ""]
    for (key, name) in [("subrole", kAXSubroleAttribute), ("title", kAXTitleAttribute), ("desc", kAXDescriptionAttribute),
                        ("id", kAXIdentifierAttribute), ("help", kAXHelpAttribute), ("roleDesc", kAXRoleDescriptionAttribute)] {
      if let s = str(el, name), !s.isEmpty { node[key] = s }
    }
    if let v = str(el, kAXValueAttribute), !v.isEmpty { node["value"] = String(v.prefix(400)) }
    for (key, name) in [("enabled", kAXEnabledAttribute), ("focused", kAXFocusedAttribute), ("selected", kAXSelectedAttribute)] {
      if let b = attr(el, name) as? Bool, b != (key == "enabled") { node[key] = b }
    }
    let kids = children(el)
    if !kids.isEmpty { node["n"] = kids.count }
    nodes.append(node)
    guard depth < maxDepth else { return }
    for (i, kid) in kids.enumerated() { walk(kid, "\(path)/\(i)", depth + 1) }
  }
  for (i, w) in windows().enumerated() { walk(w, "\(i)", 0) }
  finish(["ok": true, "frontmost": frontmost(), "nodes": nodes])
case "activate":
  activate()
  finish(["ok": true])
case "press":
  guard rest.count >= 2 else { fail("usage: press <path> <role> [label]") }
  let el = checked(rest[0], rest[1], rest.count > 2 ? rest[2] : nil)
  let result = AXUIElementPerformAction(el, kAXPressAction as CFString)
  guard result == .success else { fail("press-failed: \(result.rawValue)") }
  finish(["ok": true])
case "setvalue", "paste":
  guard rest.count >= 3, let text = try? String(contentsOfFile: rest[2], encoding: .utf8) else { fail("usage: \(command) <path> <role> <file>") }
  let el = checked(rest[0], rest[1], nil)
  activate()
  AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
  usleep(150_000)
  if command == "setvalue" {
    let result = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, text as CFString)
    guard result == .success else { fail("setvalue-failed: \(result.rawValue)") }
  } else {
    let board = NSPasteboard.general
    let saved = board.pasteboardItems?.map { item -> [(NSPasteboard.PasteboardType, Data)] in
      item.types.compactMap { t in item.data(forType: t).map { (t, $0) } }
    } ?? []
    board.clearContents()
    board.setString(text, forType: .string)
    post(9, .maskCommand)  // Cmd+V
    usleep(400_000)
    board.clearContents()
    for entries in saved {
      let item = NSPasteboardItem()
      for (t, d) in entries { item.setData(d, forType: t) }
      board.writeObjects([item])
    }
  }
  finish(["ok": true, "value": String((str(el, kAXValueAttribute) ?? "").suffix(400))])
case "key":
  let codes: [String: CGKeyCode] = ["return": 36, "escape": 53, "down": 125, "up": 126, "tab": 48]
  guard let name = rest.first, let code = codes[name] else { fail("usage: key return|escape|down|up|tab") }
  activate()
  post(code)
  finish(["ok": true])
default:
  fail("unknown-command")
}
