import AppKit
import SwiftUI
import UniformTypeIdentifiers

let root = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(
  "Library/Application Support/LoongSuite Pilot/SessionArchive")
func file(_ name: String) -> URL { root.appendingPathComponent(name) }
struct Session: Codable, Identifiable {
  let id, title, agent, project, branch, parent, kind, path: String
  let listed, projectPinned, working: Bool?
  let projectOrder: Int?
  var folderKey: String { agent + "/" + project }
  var dayGroup: String {
    let c = Calendar.current
    let n =
      c.dateComponents([.day], from: c.startOfDay(for: date), to: c.startOfDay(for: Date())).day
      ?? 0
    return n <= 0 ? "今天" : n == 1 ? "昨天" : n < 7 ? "过去 7 天" : "更早"
  }
  var link: URL? {
    let key = String(id.drop(while: { $0 != ":" }).dropFirst())
    guard UUID(uuidString: key) != nil else { return nil }
    if agent == "ChatGPT" { return URL(string: "https://chatgpt.com/c/" + key) }
    if agent == "Claude Chat" { return URL(string: "https://claude.ai/chat/" + key) }
    return nil
  }
  let time: Double
  let pinned: Bool?
  let archived, missing: Bool
  let position: Int
  var date: Date { Date(timeIntervalSince1970: time) }
}
struct Message: Codable, Identifiable {
  let id: Int
  let role, text: String
}
struct Report: Decodable {
  let checked: Int
  let errors: [[String]]
}
func read<T: Decodable>(_ name: String) -> T? {
  try? JSONDecoder().decode(T.self, from: Data(contentsOf: file(name)))
}
func execute(_ args: [String]) -> Data? {
  #if SWIFT_PACKAGE
  let resources = Bundle.module.resourceURL?.appendingPathComponent("SessionArchive/save.py")
  #else
  let resources = Bundle.main.resourceURL?.appendingPathComponent("SessionArchive/save.py")
  #endif
  guard let engine = resources, FileManager.default.fileExists(atPath: engine.path) else { return nil }
  let p = Process()
  let pipe = Pipe()
  p.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
  p.arguments = ["-IB", engine.path] + args
  p.standardOutput = pipe
  do { try p.run() } catch { return nil }
  let data = pipe.fileHandleForReading.readDataToEndOfFile()
  p.waitUntilExit()
  return p.terminationStatus == 0 ? data : nil
}
@MainActor final class ArchiveLibrary: ObservableObject {
  @Published var sessions = [Session]()
  @Published var paused = false
  @Published var busy = false
  @Published var status = "尚未开启本机归档"
  @Published var error = ""
  @Published var chosen: String? = nil
  @Published var notes = [Message]()
  @Published var loading = false
  var last = Date.distantPast
  private var lastRun = Date()
  @Published private(set) var enabled = false
  var readable: Int { sessions.filter { !$0.path.isEmpty }.count }
  func tick() {
    refresh()
    if enabled && !busy && Date().timeIntervalSince(lastRun) >= 60 {
      action("sync")
    }
  }
  var timer: Timer?
  init(watch: Bool = true) {
    guard watch else { return }
    refresh()
    timer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
      Task { @MainActor in self?.tick() }
    }
  }
  func refresh() {
    let off = FileManager.default.fileExists(atPath: file("paused").path)
    let active = !off && FileManager.default.fileExists(atPath: file("enabled").path)
    if enabled != active { enabled = active }
    if paused != off { paused = off }
    guard
      let d = try? file("status.json").resourceValues(forKeys: [.contentModificationDateKey])
        .contentModificationDate, d != last
    else { return }
    guard let r: Report = read("status.json"), let all: [Session] = read("sessions.json") else {
      status = "尚未开启本机归档"
      return
    }
    last = d
    sessions = all
    status =
      "上次检查 " + d.formatted(date: .abbreviated, time: .standard) + " · \(r.checked) 文件"
      + (r.errors.isEmpty ? "" : " · \(r.errors.count) 项异常")
    if let id = chosen {
      if !loading { load(id) }
    } else if let s = all.filter({
      (agent == "全部" || $0.agent == agent) && $0.listed != false && $0.kind != "子代理" && !$0.archived
    }).max(by: { $0.time < $1.time }) {
      load(s.id)
    }
  }
  @Published var messageSearch = ""
  @Published var folders = [String: Bool]()
  @Published var searching = false
  func expanded(_ s: Session) -> Bool { folders[s.folderKey] ?? (s.projectPinned == true) }
  func importFile() {
    let p = NSOpenPanel()
    p.allowedContentTypes = [.zip, .json]
    p.message = "选择 ChatGPT 或 Claude 官方导出的 ZIP 或 conversations.json。只导入会话，保存在本机。"
    if p.runModal() == .OK, let url = p.url { action("import", [url.path]) }
  }
  func action(_ cmd: String, _ extra: [String] = []) {
    guard !busy else { return }
    if cmd == "resume" && !paused {
      let alert = NSAlert()
      alert.messageText = "开启本机会话归档？"
      alert.informativeText = "将复制 Codex 和 Claude Code 现有及新增会话，包括工具输出，可能含密钥。副本未经加密，仅保存在本机，不自动清理。暂停后恢复会补齐仍在的记录。"
      alert.addButton(withTitle: "开启归档")
      alert.addButton(withTitle: "取消")
      guard alert.runModal() == .alertFirstButtonReturn else { return }
    }
    busy = true
    error = ""
    lastRun = Date()
    DispatchQueue.global().async {
      let ok = execute([cmd] + extra) != nil
      DispatchQueue.main.async {
        self.busy = false
        self.refresh()
        if !ok { self.error = "操作未完成，请检查归档组件、Python 3 和文件格式" }
      }
    }
  }

  @Published var query = ""
  @Published var agent = "全部"
  @Published var filter = "最近"
  var ticket = 0
  func load(_ id: String) {
    ticket += 1
    let t = ticket
    if chosen != id {
      notes = []
      loading = true
      messageSearch = ""
    }
    chosen = id
    DispatchQueue.global().async {
      let msgs = execute(["view", id]).flatMap {
        try? JSONDecoder().decode([Message].self, from: $0)
      }
      DispatchQueue.main.async {
        if self.ticket == t {
          self.loading = false
          self.notes = msgs ?? []
          if msgs == nil { self.error = "无法读取会话副本" }
        }
      }
    }
  }
}
enum UI {

  static let line = Color.white.opacity(0.08)
  static let muted = Color(red: 0.62, green: 0.66, blue: 0.74)
  static let ink = Color(red: 0.91, green: 0.93, blue: 0.96)
  static let clay = Color(red: 0.92, green: 0.57, blue: 0.42)
}
struct ArchiveHome: View {
  let showDashboard: () -> Void
  @ObservedObject var lib: ArchiveLibrary
  var mixed: Bool { lib.agent == "全部" }
  var cc: Bool { (active?.agent ?? lib.agent).hasPrefix("Claude") }
  var tone: Color { cc ? UI.clay : Color.white }
  var active: Session? { lib.sessions.first { $0.id == lib.chosen } }
  var items: [Session] {
    lib.sessions.filter { s in
      guard mixed || s.agent == lib.agent else { return false }
      if !lib.query.isEmpty {
        return [s.title, s.id, s.project, s.branch].joined(separator: " ")
          .localizedCaseInsensitiveContains(lib.query)
      }
      switch lib.filter {
      case "子代理": return s.kind == "子代理"
      case "已归档": return s.archived
      case "分支": return s.kind == "分支"
      case "全部记录": return true
      default: return !s.archived && !s.missing && s.kind != "子代理" && s.listed != false
      }
    }.sorted { $0.time > $1.time }
  }
  func choose(_ a: String) {
    lib.agent = a
    lib.query = ""
    lib.filter = "最近"
    if let s = items.first {
      lib.load(s.id)
    } else {
      lib.ticket += 1
      lib.chosen = nil
      lib.notes = []
      lib.loading = false
    }
  }
  func jump(_ s: Session) {
    lib.query = ""
    lib.filter = s.archived ? "已归档" : s.kind == "子代理" ? "子代理" : "最近"
    lib.load(s.id)
  }
  func row(_ s: Session, indent: Bool = false) -> some View {
    Button {
      lib.load(s.id)
    } label: {
      HStack(spacing: 5) {
        Text(verbatim: s.title).font(
          .system(size: 13, weight: s.agent == "ChatGPT" ? .medium : .regular)
        ).lineLimit(1).truncationMode(.tail)
        Spacer(minLength: 2)
        if s.working == true { ProgressView().controlSize(.mini).scaleEffect(0.7) }
        if s.agent.hasPrefix("Claude") {
          Image(systemName: "asterisk").font(.system(size: 10)).foregroundStyle(UI.clay)
        }
      }.padding(.leading, indent ? 29 : 8).padding(.trailing, 12).frame(height: 27).contentShape(
        Rectangle()
      )
      .background(
        RoundedRectangle(cornerRadius: 9).fill(
          lib.chosen == s.id
            && (indent || (!s.project.isEmpty && !lib.expanded(s)) || s.project.isEmpty
              || lib.filter != "最近" || !lib.query.isEmpty)
            ? DT.accent.opacity(0.23) : Color.clear))
    }.buttonStyle(.plain).help(s.agent + " · " + s.kind + " · " + s.title)
  }
  func folder(_ s: Session, _ rows: [Session]) -> some View {
    let expanded = lib.expanded(s)
    return VStack(spacing: 1) {
      Button {
        lib.folders[s.folderKey] = !expanded
      } label: {
        HStack(spacing: 8) {
          Image(systemName: expanded ? "folder.fill" : "folder").frame(width: 14)
          Text(verbatim: s.project).lineLimit(1)
          Spacer()
        }
        .padding(.horizontal, 8).frame(height: 27).contentShape(Rectangle())
      }.buttonStyle(.plain)
      if expanded {
        ForEach(rows.filter { $0.folderKey == s.folderKey }) { child in row(child, indent: true) }
      }
    }
  }
  func label(_ text: String) -> some View {
    Text(text).foregroundStyle(Color(white: 0.57)).font(.system(size: 12, weight: .medium)).padding(
      .leading, 8
    ).padding(.top, 24).padding(.bottom, 8)
  }
  func groups(_ rows: [Session]) -> some View {
    var seen = Set<String>()
    let projects = rows.filter { !$0.project.isEmpty && seen.insert($0.folderKey).inserted }.sorted
    {
      let a = $0.projectOrder ?? 1000
      let b = $1.projectOrder ?? 1000
      return a == b ? $0.time > $1.time : a < b
    }
    let pinned = projects.filter { $0.projectPinned == true }
    let ordinary = projects.filter { $0.projectPinned != true }
    let singles = rows.filter { $0.pinned == true }.sorted { $0.position < $1.position }
    return VStack(alignment: .leading, spacing: 1) {
      if !pinned.isEmpty || !singles.isEmpty {
        label("置顶")
        ForEach(pinned) { s in folder(s, rows) }
        ForEach(singles) { s in row(s) }
      }
      if !ordinary.isEmpty {
        label("项目")
        ForEach(ordinary) { s in folder(s, rows) }
      }
    }
  }
  var selector: some View {
    HStack(spacing: 12) {
      Menu {
        ForEach(["全部", "Codex", "ChatGPT", "Claude Code", "Claude Chat"], id: \.self) { a in
          Button(a == "全部" ? "全部会话" : a) { choose(a) }
        }
      } label: {
        HStack {
          Text(mixed ? active?.agent ?? "全部" : lib.agent).font(.system(size: 17, weight: .bold))
          Image(systemName: "chevron.down").font(.caption)
        }
      }
      .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
      Spacer()
      Menu {
        ForEach(["最近", "分支", "子代理", "已归档", "全部记录"], id: \.self) { f in
          Button(f) {
            lib.query = ""
            lib.filter = f
          }
        }
      } label: {
        Image(systemName: "line.3.horizontal.decrease")
      }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().help("筛选会话")
      Button {
        lib.searching.toggle()
        if !lib.searching { lib.query = "" }
      } label: {
        Image(systemName: "magnifyingglass")
      }.buttonStyle(.plain)
    }.padding(.horizontal, 12).padding(.vertical, 8)
  }
  var sidebar: some View {
    VStack(spacing: 0) {
      selector.tint(DT.text)
      Button(action: showDashboard) {
        HStack(spacing: 8) {
          Image(systemName: "chart.bar.xaxis").foregroundStyle(DT.cyan)
          Text("用量面板").font(.system(size: 13))
          Spacer()
          Image(systemName: "arrow.up.right").font(.caption).foregroundStyle(UI.muted)
        }.padding(.horizontal, 13).frame(height: 29).contentShape(Rectangle())
      }.buttonStyle(.plain)
      if lib.searching {
        TextField("搜索会话、项目或分支", text: $lib.query).textFieldStyle(.roundedBorder).padding(8)
      }
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 1) {
          let rows = items
          if !mixed {
            Button("‹ 全部会话") { choose("全部") }.buttonStyle(.plain).foregroundStyle(UI.muted).padding(
              8)
          }
          if lib.query.isEmpty && lib.filter == "最近" { groups(rows) }
          label(lib.query.isEmpty ? lib.filter : "搜索结果")
          if rows.isEmpty { Text("暂无会话").foregroundStyle(UI.muted).padding(8) }
          if lib.agent.hasPrefix("Claude") && lib.filter == "最近" && lib.query.isEmpty {
            ForEach(["今天", "昨天", "过去 7 天", "更早"], id: \.self) { group in
              let visible = rows.filter { $0.dayGroup == group }
              if !visible.isEmpty {
                Text(group).font(.caption).foregroundStyle(UI.muted).padding(8)
                ForEach(visible) { s in row(s) }
              }
            }
          } else {
            ForEach(rows) { s in row(s) }
          }
        }.padding(.leading, 5).padding(.trailing, 12).padding(.bottom, 24)
      }
      Divider()
      HStack {
        Button {
          lib.importFile()
        } label: {
          Label("导入聊天", systemImage: "tray.and.arrow.down")
        }.disabled(lib.busy).help("导入 ChatGPT 或 Claude 的 ZIP 或 conversations.json")
        Spacer()
        Button {
          NSWorkspace.shared.open(root)
        } label: {
          Image(systemName: "folder")
        }.help("归档目录")
        Button {
          lib.action("sync")
        } label: {
          Image(systemName: "arrow.triangle.2.circlepath")
        }.disabled(lib.busy || !lib.enabled).help(lib.status)
        Toggle(
          "归档", isOn: Binding(get: { lib.enabled }, set: { lib.action($0 ? "resume" : "pause") })
        ).toggleStyle(.switch).labelsHidden().controlSize(.small).disabled(lib.busy).help(
          "只控制本机归档，恢复时补齐本机记录")
      }.buttonStyle(.plain).font(.system(size: 12)).padding(12)
      if lib.busy { ProgressView().controlSize(.small) }
      if !lib.error.isEmpty { Text(lib.error).font(.caption).foregroundStyle(.orange).padding(6) }
      HStack {
        Circle().fill(lib.enabled ? DT.green : DT.amber).frame(width: 6, height: 6)
        Text(lib.enabled ? "自动归档 · 每分钟" : lib.paused ? "个人归档已暂停" : "尚未开启").font(.caption)
        Spacer()
        Text(String(lib.sessions.count) + " 个会话").font(.caption.monospacedDigit())
      }.foregroundStyle(UI.muted).padding(.horizontal, 12).padding(.bottom, 10).help(lib.status)
    }.frame(minWidth: 218, idealWidth: 234, maxWidth: 252).background(DT.card.opacity(0.58))
  }
  func message(_ m: Message) -> some View {
    let user = m.role == "我"
    return HStack(alignment: .top, spacing: 10) {
      if user && !cc { Spacer(minLength: 0) }
      if !user && cc {
        Image(systemName: "asterisk").font(.headline).foregroundStyle(UI.clay).padding(.top, 5)
      }
      Group {
        if user {
          Text(verbatim: m.text)
        } else {
          Text(
            (try? AttributedString(
              markdown: m.text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
              ?? AttributedString(m.text))
        }
      }.textSelection(.enabled).font(.system(size: 14, design: cc && !user ? .serif : .default))
        .lineSpacing(5).fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, user ? 15 : 0).padding(.vertical, user ? 11 : 4)
        .frame(maxWidth: cc ? .infinity : nil, alignment: .leading)
        .background(
          user ? (cc ? DT.card : Color(red: 0.094, green: 0.24, blue: 0.44)) : Color.clear,
          in: RoundedRectangle(cornerRadius: cc ? 9 : 20)
        )
        .frame(
          maxWidth: user && !cc ? 465 : .infinity, alignment: user && !cc ? .trailing : .leading)
      if !user && !cc { Spacer(minLength: 0) }
    }.frame(maxWidth: .infinity, alignment: .leading)
  }
  func detail(_ s: Session) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack {
        VStack(alignment: .leading, spacing: 6) {
          Text(verbatim: s.title).font(.system(size: 16, weight: .semibold)).lineLimit(1).help(
            s.title)
          Text(
            [
              s.project, s.branch, s.agent, s.kind, s.date.formatted(), s.archived ? "已归档" : "",
              s.missing ? "仅副本" : "",
            ].filter { !$0.isEmpty }.joined(separator: "  ·  ")
          ).font(.caption).foregroundStyle(UI.muted).lineLimit(1)
        }
        Spacer()
        if lib.loading { ProgressView().controlSize(.small) }
        TextField("查找消息", text: $lib.messageSearch).textFieldStyle(.roundedBorder).frame(width: 105)
        if !lib.messageSearch.isEmpty {
          Button {
            lib.messageSearch = ""
          } label: {
            Image(systemName: "xmark.circle")
          }.buttonStyle(.plain)
        }
        if !s.path.isEmpty && s.link != nil {
          Button {
            lib.importFile()
          } label: {
            Image(systemName: "tray.and.arrow.down")
          }.disabled(lib.busy).help("从官方导出更新正文")
        }
        if let url = s.link { Link("打开原对话", destination: url) }
        if !s.path.isEmpty {
          Button {
            NSWorkspace.shared.activateFileViewerSelecting([file(s.path)])
          } label: {
            Image(systemName: "doc.zipper")
          }.help("定位原始副本")
        }
      }.padding(18)
      let kids = lib.sessions.filter { $0.parent == s.id }.sorted { $0.time > $1.time }
      if !s.parent.isEmpty || !kids.isEmpty {
        HStack {
          if let p = lib.sessions.first(where: { $0.id == s.parent }) {
            Button {
              jump(p)
            } label: {
              Label("来源 · " + String(p.title.prefix(16)), systemImage: "arrow.turn.up.left")
            }.buttonStyle(.plain).foregroundStyle(tone)
          }
          Spacer()
          ForEach(["分支", "子代理"], id: \.self) { kind in
            let group = kids.filter { $0.kind == kind }
            if !group.isEmpty {
              Menu("\(kind) · \(group.count)") {
                ForEach(group) { k in Button(String(k.title.prefix(45))) { jump(k) } }
              }.fixedSize()
            }
          }
        }.font(.caption).padding(.horizontal, 18).padding(.bottom, 10)
      }
      Divider()
      ScrollViewReader { reader in
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 33) {
            Color.clear.frame(height: 1).id("start")
            if lib.notes.isEmpty && !lib.loading {
              Text(
                s.path.isEmpty
                  ? "已同步会话目录，正文尚未存入本机。可打开原对话，或从左下角导入聊天记录。"
                  : s.kind == "子代理" ? "此子代理副本没有可预览的对话消息。" : "此副本暂无可预览的消息"
              ).foregroundStyle(UI.muted)
              if let parent = lib.sessions.first(where: { $0.id == s.parent }) {
                Button("查看来源会话") { jump(parent) }.foregroundStyle(tone)
              }
            }
            let matching = lib.notes.filter {
              lib.messageSearch.isEmpty
                || $0.text.localizedCaseInsensitiveContains(lib.messageSearch)
            }
            if matching.isEmpty && !lib.messageSearch.isEmpty {
              Text("没有匹配的消息").foregroundStyle(UI.muted)
            }
            ForEach(matching) { m in message(m) }
            Color.clear.frame(height: 1).id("end")
          }.frame(maxWidth: cc ? 720 : 664).padding(.horizontal, 30).frame(maxWidth: .infinity)
        }.id(s.id)
        Divider()
        HStack {
          Text(
            s.link != nil
              ? "云端聊天 · \(lib.notes.count) 条本地消息 · 导入官方导出包以补齐"
              : s.agent + " · \(lib.notes.count) 条消息 · 只读预览"
          ).font(.caption).foregroundStyle(UI.muted)
          Spacer()
          Button {
            reader.scrollTo("start", anchor: .top)
          } label: {
            Image(systemName: "arrow.up")
          }
          Button {
            reader.scrollTo("end", anchor: .bottom)
          } label: {
            Image(systemName: "arrow.down")
          }
        }.padding(.horizontal, 16).padding(.vertical, 10)
      }
    }.frame(minWidth: 480, maxWidth: .infinity, maxHeight: .infinity)
  }
  var body: some View {
    HSplitView {
      sidebar
      if let s = active {
        detail(s)
      } else {
        VStack(spacing: 15) {
          Image(systemName: "bubble.left.and.bubble.right").font(.largeTitle)
          Text(lib.agent == "全部" ? "本地会话归档" : lib.agent).font(.title2.bold())
          if !lib.enabled { Button("开启本机归档") { lib.action("resume") }.disabled(lib.busy) }
          Text("开启后会保存本机对话和工具记录。云端聊天可从官方导出补齐。").foregroundStyle(UI.muted)
          Button("导入 ZIP 或 JSON") { lib.importFile() }.disabled(lib.busy)
          Link(
            "查看导出方法",
            destination: URL(
              string: lib.agent.hasPrefix("Claude")
                ? "https://support.claude.com/en/articles/9450526-export-your-claude-data"
                : "https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data"
            )!)
        }.frame(minWidth: 480, maxWidth: .infinity, maxHeight: .infinity)
      }
    }.frame(minWidth: 800, minHeight: 550).background(DT.bg).foregroundStyle(DT.text).tint(
      DT.accent
    ).preferredColorScheme(.dark)
  }
}
