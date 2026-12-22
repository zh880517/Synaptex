// 页面内的共享视图和草稿。LLM 与源共用 configDigest，工作区独立锁定版本。
const state = {
  initialized: false,
  configDigest: '',
  defaultProject: '',
  mode: 'single',
  llm: null,
  sources: null,
  workspaces: null,
  workspacesDigest: '',
  workspaceRows: [],
  memory: null,
  rebuild: null,
  rebuildHistory: null,
  overview: null,
  logs: null,
  backups: null,
  logTail: null,
  integration: null,
  agentSnippet: '',
  rows: []
};

export { state };
