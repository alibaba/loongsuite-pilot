import AppKit
import SwiftUI

@MainActor
final class ArchiveController {
  let library = ArchiveLibrary()
  private var window: NSWindow?

  func show(dashboard: @escaping () -> Void) {
    if window == nil {
      let view = NSHostingController(rootView: ArchiveHome(showDashboard: dashboard, lib: library))
      let archive = NSWindow(contentViewController: view)
      archive.title = "LoongSuite Pilot  ·  会话归档"
      archive.styleMask = [.titled, .closable, .miniaturizable, .resizable]
      archive.appearance = NSAppearance(named: .darkAqua)
      archive.setContentSize(NSSize(width: 1150, height: 765))
      archive.minSize = NSSize(width: 850, height: 595)
      archive.isReleasedWhenClosed = false
      archive.collectionBehavior = [.moveToActiveSpace, .fullScreenPrimary]
      archive.center()
      archive.setFrameAutosaveName("PilotSessionArchive")
      window = archive
    }
    library.refresh()
    NSApp.activate(ignoringOtherApps: true)
    window?.deminiaturize(nil)
    window?.makeKeyAndOrderFront(nil)
  }
}

struct ArchiveEntry: View {
  @ObservedObject var library: ArchiveLibrary
  let open: () -> Void

  var body: some View {
    HStack(spacing: 12) {
      Button(action: open) {
        HStack(spacing: 11) {
          Image(systemName: "archivebox")
            .font(.system(size: 16, weight: .medium))
            .foregroundStyle(DT.text)
            .frame(width: 34, height: 34)
            .background(RoundedRectangle(cornerRadius: 9).fill(DT.accent))
          VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
              Text("会话归档").font(.system(size: 13, weight: .semibold))
              Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                .foregroundStyle(DT.muted)
            }
            Text(
              library.sessions.isEmpty
                ? "Codex · ChatGPT · Claude Code · Claude Chat"
                : "\(library.sessions.count) 个会话   ·   \(library.readable) 份本地副本"
            )
            .foregroundStyle(DT.text.opacity(0.65)).font(.system(size: 11).monospacedDigit())
          }
          Spacer()
        }.contentShape(Rectangle())
      }.buttonStyle(.plain).foregroundStyle(DT.text)
      if library.busy { ProgressView().controlSize(.small) }
      Toggle(
        library.enabled ? "自动归档" : library.paused ? "已暂停" : "开启归档",
        isOn: Binding(get: { library.enabled }, set: { library.action($0 ? "resume" : "pause") })
      )
      .toggleStyle(.switch).controlSize(.small).tint(DT.accent)
      .foregroundStyle(DT.text.opacity(0.8)).disabled(library.busy)
      .help("只控制个人副本。恢复后补齐仍能读取的本地记录。")
    }
    .padding(13)
    .background(RoundedRectangle(cornerRadius: 12).fill(DT.card))
    .overlay(RoundedRectangle(cornerRadius: 12).stroke(DT.border))
  }
}
