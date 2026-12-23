// Generated from agents.d by node scripts/generate-repository-sources.mjs.
const sources = new Map([
  ["claude-code","checkout"],
  ["codex","checkout"],
  ["pi-coding-agent","checkout"],
  ["qoder-cn","checkout"],
  ["qoder","checkout"],
  ["qoder-cli","checkout"],
  ["qoder-app","checkout"],
  ["qwen-work-cn","bound-project"],
]);
export const repositorySource = agent => sources.get(agent);
