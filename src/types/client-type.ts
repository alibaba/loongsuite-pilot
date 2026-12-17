/**
 * All supported AI coding tool types.
 * Extend this enum when adding a new agent.
 */
export enum ClientType {
  // IDE tools
  Cursor = 'cursor',
  Qoder = 'qoder',
  QoderApp = 'qoder-app',
  QoderCn = 'qoder-cn',
  QoderIdea = 'qoder-idea',
  QoderWork = 'qoder-work',
  QoderWorkCN = 'qoder-work-cn',
  QwenWorkCN = 'qwen-work-cn',
  Kiro = 'kiro',
  KiroCli = 'kiro-cli',
  Antigravity = 'antigravity',
  Lingma = 'lingma',
  LingmaVscode = 'lingma-vscode',
  Wukong = 'wukong',
  WorkBuddy = 'workbuddy',
  WorkBuddyAI = 'workbuddy-ai',
  CodeBuddyIde = 'codebuddy-ide',
  CodeBuddyIdeIntl = 'codebuddy-ide-intl',
  DoubaoWork = 'doubao-work',
  Doubao = 'doubao',

  // CLI tools
  GeminiCli = 'gemini-cli',
  YkCli = 'ykcli',
  QwenCodeCli = 'qwen-code-cli',
  KimiCodeCli = 'kimi-code-cli',
  CodexSession = 'codex-session',
  QoderCli = 'qoder-cli',
  CursorCli = 'cursor-cli',
  AntigravityCli = 'antigravity-cli',
  PiCodingAgent = 'pi-coding-agent',
  TraeAgent = 'trae-agent',

  // Hook-based tools
  ClaudeCliHook = 'claude-code',
  IflowCliHook = 'iflow-cli-hook',
  CursorHook = 'cursor-hook',
  QoderCliHook = 'qoder-cli-hook',
  QoderIdeaHook = 'qoder-idea-hook',
  QoderCnHook = 'qoder-cn-hook',

  CodexCliHook = 'codex',
  ClineHook = 'cline-hook',
  GithubCopilotHook = 'github-copilot-hook',
  AoneCopilotHook = 'aone-copilot-hook',
  GrokBuildHook = 'grok-build',
  CopilotCli = 'copilot',
  OpenCode = 'opencode',
  MimoCode = 'mimo-code',
  Hermes = 'hermes',
  OpenClaw = 'openclaw',
  Dsh = 'dsh',
  TraeCn = 'trae-cn',
  StrandsHarness = 'strands-harness',

}

export enum ToolType {
  IDE = 'ide',
  CLI = 'cli',
  Hook = 'hook',
  Plugin = 'plugin',
}

export enum CollectionMethod {
  /** Periodically read IDE local DiskKV / history files */
  IdeSnapshotPolling = 'ide-snapshot-polling',
  /** Incrementally query a local SQLite database */
  SqlitePolling = 'sqlite-polling',
  /** Intercept tool events via injected hook scripts, read JSONL logs */
  HookJsonl = 'hook-jsonl',
  /** Configure tool telemetry output to a file, poll and forward */
  CliTelemetryForwarding = 'cli-telemetry-forwarding',
  /** Read session record files (JSONL/JSON) */
  SessionFilePolling = 'session-file-polling',
  /** Access tool's Language Server via HTTP API */
  LsHttpApi = 'ls-http-api',
  /** Poll agent data via local CLI API (e.g. wukong) */
  CliApiPolling = 'cli-api-polling',
  /** Re-read a single trajectory JSON file overwritten each cycle (e.g. trae-agent) */
  LogWatchPolling = 'log-watch-polling',
}
