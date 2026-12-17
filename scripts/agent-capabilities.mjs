// Keys match the client names in docs/agent-platform-support.json.
// A cell is a shared string or [English, Chinese]. Column order follows the READMEs.
const standard = ['Yes', 'Yes', 'Yes', 'Yes', 'No'];
const multimodal = ['Yes', 'Yes', 'Yes', 'Yes', 'Yes (Opt-in)'];
const available = ['When available', '源端有数据时'];
const hook = ['Hook', ...standard];
const plugin = [['Plugin injection', '插件注入'], ...standard];
const antigravity = [['Read-only SQLite + transcript', '只读 SQLite + transcript'], ...multimodal];
const codex = [['Hook + local transcript', 'Hook + 本地会话'], ...multimodal];
const qoderWork = [['Hook / local data polling', 'Hook / 本地数据轮询'], ...standard];
const codeBuddy = {
  link: 'agents.md#codebuddy-ide',
  cells: [['Shared lifecycle hooks + native IDE transcripts', '共用生命周期 Hook + IDE 原生会话'],
    'Yes', 'Yes', available, ['Craft text and tools', 'Craft 文本与工具'], 'No'],
};
const workBuddy = {
  link: ['agents.md#workbuddy-editions', 'agents.md#workbuddy-国内版与国际版'],
  cells: [['Hook wakeup + local transcript watch/poll fallback', 'Hook 唤醒 + 本地 transcript 监听/轮询兜底'],
    'Yes', 'Yes', 'Yes', available, 'No'],
};

export const capabilities = {
  'Antigravity App': { cells: antigravity },
  'Antigravity IDE (new)': { zh: 'Antigravity 新 IDE', cells: antigravity },
  'Antigravity CLI (agy)': { cells: antigravity },
  'Claude Code CLI': { cells: hook },
  'CodeBuddy IDE (CN)': { ...codeBuddy, zh: 'CodeBuddy IDE 国内版' },
  'CodeBuddy IDE (International)': { ...codeBuddy, zh: 'CodeBuddy IDE 国际版' },
  'Codex CLI': { cells: codex },
  'Codex Desktop': { cells: codex },
  'Codex IDE extension': { zh: 'Codex IDE 扩展', cells: codex },
  'Cursor IDE': { cells: hook },
  'Cursor CLI': { cells: [['Shared Cursor hook', '复用 Cursor Hook'], ...standard] },
  'DeepSeek Harness': { cells: [['YAML patch plugin + local JSONL polling', 'YAML patch 插件 + 本地 JSONL 轮询'], ...standard] },
  'Doubao App': {
    zh: '豆包 App', link: 'doubao-work.md',
    cells: [['Read-only logs, work trajectories and chat task store', '只读日志、工作轨迹与聊天任务库'],
      ['Client turns, text chat + work-mode local tools/executions', '客户端轮次、文本聊天及工作模式本地工具与执行'],
      ['Client events and available I/O', '客户端事件及可用的输入输出'], 'No',
      ['Text chat and work-mode content', '文本聊天及工作模式内容'], 'No'],
  },
  'Doubao Work': {
    zh: '豆包工作', link: 'doubao-work.md',
    cells: [['Read-only logs + execution metadata', '只读日志与执行元数据'],
      ['Client turns, local tools + native sandbox executions', '客户端轮次、本地工具与原生 sandbox 执行'],
      ['Metadata only', '仅元数据'], 'No', 'No', 'No'],
  },
  'GitHub Copilot CLI': {
    cells: [['Native plugin + transcript / native OTel', '原生插件 + 本地会话 / 原生 OTel'],
      'Yes', 'Yes', ['Yes (native OTel)', 'Yes（原生 OTel）'], 'Yes', 'No'],
  },
  'Grok Build': { cells: [['Hook + local session logs', 'Hook + 本地 session 日志'], ...standard] },
  'Hermes Agent': { cells: [['Native directory plugin', '原生目录插件'], ...standard] },
  'Kiro CLI': { cells: [['Hook / session polling', 'Hook / session 轮询'], 'Yes', 'Yes', 'No', 'Yes', 'No'] },
  'MiMo Code': { cells: plugin },
  'OpenClaw': { cells: plugin },
  'OpenCode': { cells: plugin },
  'Pi Coding Agent': { cells: [['Extension injection', 'Extension 注入'], ...standard] },
  'Qoder IDE': { cells: ['Hook', ...multimodal] },
  'Qoder CLI': { cells: [['Hook / session polling', 'Hook / session 轮询'], ...multimodal] },
  'Qoder Desktop': { cells: [['Hook + local transcript', 'Hook + 本地会话'], 'Yes', 'Yes', 'Yes', 'Yes', ['Unverified', '未确认']] },
  'Qoder CN IDE': { cells: hook },
  'Qoder CN CLI': { cells: hook },
  'Qoder CN Desktop': { cells: [['Hook + local transcript', 'Hook + 本地会话'], ...standard] },
  'Qoder for JetBrains': { cells: [['Detection-only', '自动检测'], ...standard] },
  'Qoder Work': { cells: qoderWork },
  'Qoder Work CN': { cells: qoderWork },
  'Qwen Code CLI': { cells: hook },
  'Qwen Work CN': { cells: ['Hook', ...multimodal] },
  'trae-agent CLI': { cells: [['Native trajectory polling', '原生 trajectory 轮询'], ...standard] },
  'TRAE CN IDE': { cells: [['Hook + local session data', 'Hook + 本地会话数据'], ...standard] },
  'WorkBuddy (CN)': { ...workBuddy, zh: 'WorkBuddy 国内版' },
  'WorkBuddy AI (International)': { ...workBuddy, zh: 'WorkBuddy AI 国际版' },
  'Wukong': { cells: [['CLI API polling', 'CLI API 轮询'], ...standard] },
};
