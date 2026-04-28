'use strict';

const vscode = require('vscode');
const path   = require('path');
const fs     = require('fs');
const { t }  = require('./i18n');

// ─── Tree item types ──────────────────────────────────────────────────────────

class RepoItem extends vscode.TreeItem {
  /**
   * @param {string}      repoRoot    Absolute path to the repo
   * @param {string}      repoName    Display name
   * @param {string}      branch      Current branch
   * @param {string|null} remoteUrl   Remote origin URL
   * @param {object|null} account     Account assigned to this repo (or null = auto)
   */
  constructor(repoRoot, repoName, branch, remoteUrl, account) {
    super(repoName, vscode.TreeItemCollapsibleState.Expanded);
    this.repoRoot      = repoRoot;
    this.remoteUrl     = remoteUrl;
    this.currentBranch = branch;

    const acctLabel = account ? `${account.username} (${account.method.toUpperCase()})` : 'auto';
    this.description  = [branch, acctLabel].filter(Boolean).join('  ·  ');
    this.iconPath     = new vscode.ThemeIcon('repo');
    this.contextValue = 'repo';
    this.tooltip      = new vscode.MarkdownString(
      `**${repoName}**\n\n` +
      `Path: \`${repoRoot}\`\n` +
      (remoteUrl ? `Remote: \`${remoteUrl}\`\n` : '') +
      `Branch: \`${branch || '?'}\`\n` +
      `Account: \`${acctLabel}\``
    );
  }
}

class BranchItem extends vscode.TreeItem {
  /**
   * @param {string}  displayName  Label to show
   * @param {string}  branchName   Actual branch name for git commands
   * @param {boolean} isCurrent
   * @param {boolean} isRemote
   * @param {string}  sha
   * @param {string}  upstream
   * @param {string}  repoRoot
   */
  constructor(displayName, branchName, isCurrent, isRemote, sha, upstream, repoRoot) {
    super(displayName, vscode.TreeItemCollapsibleState.None);
    this.branchName   = branchName;
    this.repoRoot     = repoRoot;
    this.description  = sha ? sha.substring(0, 7) : '';
    this.contextValue = isCurrent ? 'branchCurrent' : isRemote ? 'branchRemote' : 'branchLocal';

    if (isCurrent) {
      this.iconPath    = new vscode.ThemeIcon('git-branch', new vscode.ThemeColor('charts.green'));
      this.description = `${this.description}  [${t('branchCurrent')}]`;
    } else if (isRemote) {
      this.iconPath = new vscode.ThemeIcon('cloud');
    } else {
      this.iconPath = new vscode.ThemeIcon('git-branch');
    }

    const lines = [displayName];
    if (sha)      lines.push(`SHA: ${sha}`);
    if (upstream) lines.push(`Upstream: ${upstream}`);
    this.tooltip = lines.join('\n');
  }
}

// ─── AccountsTreeProvider ─────────────────────────────────────────────────────

class AccountsTreeProvider {
  constructor(authManager) {
    this._auth    = authManager;
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._emitter.event;
    authManager.onDidChangeAccount(() => this._emitter.fire());
  }

  refresh() { this._emitter.fire(); }

  getTreeItem(el) { return el; }

  getChildren(el) {
    if (el) return [];

    const accounts = this._auth.getAccounts();
    const active   = this._auth.getActiveAccount();

    if (!accounts.length) {
      const item = new vscode.TreeItem(t('noAccountsTree'), vscode.TreeItemCollapsibleState.None);
      item.iconPath = new vscode.ThemeIcon('info');
      return [item];
    }

    return accounts.map(a => {
      const isActive = a.id === active?.id;
      const item     = new vscode.TreeItem(a.username, vscode.TreeItemCollapsibleState.None);
      item.id           = a.id;
      item.description  = `${a.provider}  ${a.method.toUpperCase()}${isActive ? `  ${t('active')}` : ''}`;
      item.iconPath     = new vscode.ThemeIcon(isActive ? 'account' : 'person');
      item.contextValue = isActive ? 'accountActive' : 'accountInactive';
      item.tooltip      = new vscode.MarkdownString(
        `**${a.username}**\n\nProvider: \`${a.provider}\`\nMethod: \`${a.method.toUpperCase()}\`\nAdded: ${new Date(a.createdAt).toLocaleDateString()}`
      );
      return item;
    });
  }
}

// ─── BranchesTreeProvider ─────────────────────────────────────────────────────

class BranchesTreeProvider {
  constructor(gitCommands, authManager) {
    this._git     = gitCommands;
    this._auth    = authManager;
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._emitter.event;

    // Auto-refresh when the active editor changes to a different repo
    vscode.window.onDidChangeActiveTextEditor(() => this._emitter.fire());
    vscode.workspace.onDidChangeWorkspaceFolders(() => this._emitter.fire());
  }

  refresh() { this._emitter.fire(); }

  getTreeItem(el) { return el; }

  async getChildren(el) {
    // ── Level 2: branches of a specific repo ─────────────────────────────
    if (el instanceof RepoItem) {
      return this._getBranchItems(el.repoRoot, el.currentBranch);
    }

    // ── Level 1: all git repos found in workspace ─────────────────────────
    const repos = this._findGitRepos();

    if (!repos.length) {
      const item = new vscode.TreeItem(t('noGitRepoTree'), vscode.TreeItemCollapsibleState.None);
      item.iconPath = new vscode.ThemeIcon('warning');
      return [item];
    }

    const items = await Promise.all(repos.map(async repoRoot => {
      let branch    = '';
      let remoteUrl = null;
      try {
        const [bRes, rRes] = await Promise.allSettled([
          this._git._git(repoRoot, 'branch --show-current'),
          this._git._git(repoRoot, 'remote get-url origin')
        ]);
        branch    = bRes.status === 'fulfilled' ? bRes.value.stdout.trim() : '';
        remoteUrl = rRes.status === 'fulfilled' ? rRes.value.stdout.trim() : null;
      } catch {}
      const account = remoteUrl && this._auth ? this._auth.getBestAccountForRemote(remoteUrl) : null;
      return new RepoItem(repoRoot, path.basename(repoRoot), branch, remoteUrl, account);
    }));

    return items;
  }

  async _getBranchItems(repoRoot, currentBranch) {
    try {
      // Use _gitRaw (execFile) so the %(…) format tokens are never seen by a shell
      const { stdout } = await this._git._gitRaw(repoRoot, [
        'branch', '-a',
        '--format=%(refname:short)\t%(objectname:short)\t%(upstream:short)\t%(upstream:track)'
      ]);

      const lines   = stdout.trim().split('\n').filter(Boolean);
      const local   = [];
      const remote  = [];

      for (const line of lines) {
        const [ref, sha, upstream, track] = line.split('\t');
        const name = ref.trim();
        if (!name || name === 'HEAD' || name.startsWith('HEAD ')) continue;

        const isRemote  = name.startsWith('origin/') || name.startsWith('remotes/');
        const display   = name.replace(/^remotes\//, '');
        const isCurrent = name === currentBranch;

        const item = new BranchItem(display, name, isCurrent, isRemote, sha?.trim(), upstream?.trim(), repoRoot);
        isRemote ? remote.push(item) : (isCurrent ? local.unshift(item) : local.push(item));
      }

      const all = [...local, ...remote];
      return all.length ? all : [new vscode.TreeItem(t('noBranches'))];
    } catch {
      const item = new vscode.TreeItem(t('branchLoadError'), vscode.TreeItemCollapsibleState.None);
      item.iconPath = new vscode.ThemeIcon('error');
      return [item];
    }
  }

  // Scans workspace folders recursively (max depth 3) for .git directories.
  // Does not descend into a directory that already contains .git.
  // Works on any machine — no hardcoded paths.
  _findGitRepos() {
    const results = [];
    const wsRoots = vscode.workspace.workspaceFolders?.map(f => f.uri.fsPath) ?? [];
    for (const root of wsRoots) {
      this._scan(root, 0, 3, results);
    }
    return results;
  }

  _scan(dir, depth, max, out) {
    if (depth > max) return;
    try {
      if (fs.existsSync(path.join(dir, '.git'))) {
        out.push(dir);
        return; // don't descend inside a git repo
      }
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
        this._scan(path.join(dir, e.name), depth + 1, max, out);
      }
    } catch {}
  }

  // Still exposed so manageBranches command can use it
  _detectRoot() {
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      const r = this._git._getRepoRoot(editor.document.uri.fsPath);
      if (r) return r;
    }
    const repos = this._findGitRepos();
    return repos[0] ?? null;
  }
}

module.exports = { AccountsTreeProvider, BranchesTreeProvider, RepoItem, BranchItem };
