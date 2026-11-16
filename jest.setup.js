// Mock vscode module for tests
jest.mock('vscode', () => ({
  workspace: {
    getConfiguration: jest.fn(() => ({
      get: jest.fn((key, defaultValue) => defaultValue),
    })),
  },
  env: {
    appName: 'Visual Studio Code',
  },
  extensions: {
    getExtension: jest.fn(() => undefined),
  },
  RemoteAuthorityResolver: jest.fn(),
  Disposable: jest.fn(),
  EventEmitter: jest.fn().mockImplementation(() => ({
    event: jest.fn(),
    fire: jest.fn(),
    dispose: jest.fn(),
  })),
  Uri: {
    parse: jest.fn((uri) => ({ toString: () => uri })),
  },
  TreeItem: class {
    constructor(label, collapsibleState) {
      this.label = label;
      this.collapsibleState = collapsibleState;
    }
  },
  TreeItemCollapsibleState: {
    None: 0,
    Collapsed: 1,
    Expanded: 2,
  },
  ThemeIcon: class {
    constructor(id, color) {
      this.id = id;
      this.color = color;
    }
  },
  ThemeColor: class {
    constructor(id) {
      this.id = id;
    }
  },
  MarkdownString: class {
    constructor(value = '') {
      this.value = value;
    }
    appendMarkdown(str) {
      this.value += str;
      return this;
    }
  },
  ProgressLocation: {
    SourceControl: 1,
    Window: 10,
    Notification: 15,
  },
  authentication: {
    getSession: jest.fn(),
  },
  window: {
    showErrorMessage: jest.fn(),
    showInformationMessage: jest.fn(),
    showWarningMessage: jest.fn(),
    showQuickPick: jest.fn(),
    showInputBox: jest.fn(),
    withProgress: jest.fn((_opts, task) => task({ report: jest.fn() })),
    registerUriHandler: jest.fn(() => ({ dispose: jest.fn() })),
    createOutputChannel: jest.fn(() => ({
      appendLine: jest.fn(),
      show: jest.fn(),
    })),
  },
  commands: {
    registerCommand: jest.fn(),
    executeCommand: jest.fn(),
  },
  ConfigurationTarget: {
    Global: 1,
  },
}), { virtual: true });

// Mock @kubernetes/client-node module for tests
jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: jest.fn(),
  Exec: jest.fn(),
  V1Status: jest.fn(),
}), { virtual: true });
