'use strict';

const vscode = require('vscode');
const { init: i18nInit, t } = require('./i18n');
const { AuthManager }       = require('./auth');
const { GitCommands }       = require('./gitCommands');
const { StatusBarWidget, StagingAreaPanel, AccountManagerPanel, HistoryPanel } = require('./uiComponents');
const { AccountsTreeProvider, BranchesTreeProvider, BranchItem } = require('./treeProviders');

// ─── Activate ─────────────────────────────────────────────────────────────────

/** @param {vscode.ExtensionContext} context */
async function activate(context) {

  // Init i18n before anything else
  i18nInit(vscode);

  // Core modules
  const auth   = new AuthManager(context);
  await auth.initialize();

  const git    = new GitCommands(auth);
  const widget = new StatusBarWidget(auth);
  context.subscriptions.push(widget);

  // ── Tree providers ────────────────────────────────────────────────────────
  const accountsTree = new AccountsTreeProvider(auth);
  const branchesTree = new BranchesTreeProvider(git, auth);

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('antigravity.accountsView', accountsTree),
    vscode.window.registerTreeDataProvider('antigravity.branchView',   branchesTree)
  );

  // Refresh branches when workspace changes
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => branchesTree.refresh())
  );

  // ── Helper: resolve target path from command context ─────────────────────
  function resolveTarget(uri) {
    if (uri?.fsPath) return uri.fsPath;
    const editor = vscode.window.activeTextEditor;
    if (editor) return editor.document.uri.fsPath;
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (ws) return ws;
    vscode.window.showWarningMessage('AG Git: Could not determine the repository.');
    return null;
  }

  // ── Commands ──────────────────────────────────────────────────────────────
  const cmds = {

    // Auth
    'antigravity.addAccount': async () => {
      await auth.addAccount();
      accountsTree.refresh();
    },

    'antigravity.switchAccount': async () => {
      const accounts = auth.getAccounts();
      if (!accounts.length) {
        const add = await vscode.window.showInformationMessage(
          t('noAccountsTree'), t('addAccount')
        );
        if (add) await auth.addAccount();
        return;
      }
      AccountManagerPanel.create(context.extensionUri, auth);
    },

    // Tree: account actions
    'antigravity.activateAccount': async (item) => {
      if (!item?.id) return;
      await auth.setActiveAccount(item.id);
      accountsTree.refresh();
    },

    'antigravity.removeAccount': async (item) => {
      if (!item?.id) return;
      const account = auth.getAccounts().find(a => a.id === item.id);
      if (!account) return;
      const ok = await vscode.window.showWarningMessage(
        t('removeAccountConfirm', account.username, account.provider),
        { modal: true }, t('removeBtn')
      );
      if (ok === t('removeBtn')) {
        await auth.removeAccount(item.id);
        accountsTree.refresh();
      }
    },

    'antigravity.refreshAccounts': () => accountsTree.refresh(),

    // Tree: branch actions
    'antigravity.checkoutBranch': async (item) => {
      if (!(item instanceof BranchItem) || !item.repoRoot || !item.branchName) return;
      const name = item.branchName.replace(/^origin\//, '').replace(/^remotes\/[^/]+\//, '');
      try {
        await git._git(item.repoRoot, `checkout ${name}`);
        vscode.window.showInformationMessage(t('branchSwitched', name));
        branchesTree.refresh();
      } catch (err) {
        vscode.window.showErrorMessage(t('branchError', err?.stderr?.trim() || err.message));
      }
    },

    'antigravity.refreshBranches': () => branchesTree.refresh(),

    // Assign a specific account to a repo (right-click on repo in Branches tree)
    'antigravity.setRepoAccount': async (item) => {
      const { RepoItem } = require('./treeProviders');
      if (!(item instanceof RepoItem) || !item.remoteUrl) {
        vscode.window.showWarningMessage('AG Git: Select a repository from the Branches tree.');
        return;
      }
      const accounts = auth.getAccounts();
      if (!accounts.length) {
        const add = await vscode.window.showWarningMessage('No accounts connected.', t('addAccount'));
        if (add) await auth.addAccount();
        return;
      }
      const current = auth.getBestAccountForRemote(item.remoteUrl);
      const choices  = [
        { label: '$(circle-slash) Auto-detect (default)', description: 'Remove per-repo override', value: null },
        ...accounts.map(a => ({
          label:       `$(${a.method === 'ssh' ? 'lock' : 'key'}) ${a.username}`,
          description: `${a.provider}  ${a.method.toUpperCase()}${a.id === current?.id ? '  [current]' : ''}`,
          value:       a.id
        }))
      ];
      const pick = await vscode.window.showQuickPick(choices, {
        placeHolder: `Account for: ${require('path').basename(item.repoRoot)}  (${item.remoteUrl})`,
        title: 'AG Git: Set Account for Repository'
      });
      if (pick === undefined) return;
      if (pick.value === null) {
        await auth.clearAccountForRemote(item.remoteUrl);
        vscode.window.showInformationMessage(`Account reset to auto for ${require('path').basename(item.repoRoot)}`);
      } else {
        await auth.setAccountForRemote(item.remoteUrl, pick.value);
        const chosen = accounts.find(a => a.id === pick.value);
        vscode.window.showInformationMessage(
          `${require('path').basename(item.repoRoot)} → ${chosen.username} (${chosen.method.toUpperCase()})`
        );
      }
      branchesTree.refresh();
    },

    // File-level
    'antigravity.commitFile': (uri) => { const t = resolveTarget(uri); if (t) git.commitFile(t); },
    'antigravity.rollbackFile': (uri) => { const t = resolveTarget(uri); if (t) git.rollbackFile(t); },
    'antigravity.diffFile': (uri) => { const t = resolveTarget(uri); if (t) git.diffFile(t); },

    // Project / folder
    'antigravity.pullProject': (uri) => { const t = resolveTarget(uri); if (t) git.pull(t); },
    'antigravity.pushProject': (uri) => { const t = resolveTarget(uri); if (t) git.push(t); },

    'antigravity.commitAll': async (uri) => {
      const target = resolveTarget(uri);
      if (target) await git.commitAll(target, StagingAreaPanel, context.extensionUri);
    },

    'antigravity.openStaging': async (uri) => {
      const target = resolveTarget(uri);
      if (!target) return;
      const repoRoot = git._getRepoRoot(target);
      if (!repoRoot) return vscode.window.showErrorMessage(t('noGitRepo'));

      const { stdout } = await git._git(repoRoot, 'status --porcelain').catch(() => ({ stdout: '' }));
      if (!stdout.trim()) return vscode.window.showInformationMessage(t('commitEmpty'));

      const relScope = require('path').relative(repoRoot, target);
      const isRoot   = !relScope;

      const allFiles = stdout.trim().split('\n').map(line => ({
        status: line.substring(0, 2).trim() || '?',
        file:   line.substring(3).trim().replace(/^"(.+)"$/, '$1')
      }));
      const files = isRoot
        ? allFiles
        : allFiles.filter(f => f.file.startsWith(relScope + '/') || f.file === relScope);

      if (!files.length) return vscode.window.showInformationMessage(t('commitEmpty'));

      StagingAreaPanel.create(context.extensionUri, files, async (selectedFiles, message) => {
        try {
          await git._git(repoRoot, 'reset HEAD');
          for (const f of selectedFiles) await git._git(repoRoot, `add -- "${f}"`);
          const msg = message.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
          await git._git(repoRoot, `commit -m "${msg}"`);
          vscode.window.showInformationMessage(t('commitSuccess', `${selectedFiles.length} file(s)`));
        } catch (err) {
          vscode.window.showErrorMessage(t('commitError', err?.stderr?.trim() || err.message));
        }
      });
    },

    'antigravity.merge': async (uri) => {
      const target = resolveTarget(uri);
      if (target) { await git.merge(target); branchesTree.refresh(); }
    },

    'antigravity.resetProject': async (uri) => {
      const target = resolveTarget(uri);
      if (target) await git.resetProject(target);
    },

    // History
    'antigravity.showHistory': async (uri) => {
      const target = resolveTarget(uri);
      if (!target) return;
      const repoRoot = git._getRepoRoot(target) ?? branchesTree._detectRoot();
      if (!repoRoot) return vscode.window.showErrorMessage(t('noGitRepo'));
      HistoryPanel.create(context.extensionUri, git, repoRoot, null);
    },

    'antigravity.showFileHistory': async (uri) => {
      const filePath = resolveTarget(uri);
      if (!filePath) return;
      const repoRoot = git._getRepoRoot(filePath);
      if (!repoRoot) return vscode.window.showErrorMessage(t('noGitRepo'));
      const fs = require('fs');
      const isFile = fs.existsSync(filePath) && !fs.statSync(filePath).isDirectory();
      HistoryPanel.create(context.extensionUri, git, repoRoot, isFile ? filePath : null);
    },

    'antigravity.manageBranches': async (uri) => {
      const target = resolveTarget(uri);
      if (!target) return;
      const repoRoot = git._getRepoRoot(target) ?? branchesTree._detectRoot();
      if (!repoRoot) return vscode.window.showErrorMessage(t('noGitRepo'));
      await git.manageBranches(repoRoot);
      branchesTree.refresh();
    }
  };

  for (const [id, handler] of Object.entries(cmds)) {
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));
  }

  // ── First-run welcome ─────────────────────────────────────────────────────
  const firstRun = context.globalState.get('antigravity.firstRun', true);
  if (firstRun) {
    await context.globalState.update('antigravity.firstRun', false);
    const action = await vscode.window.showInformationMessage(
      t('firstRun'), t('connectNow'), t('later')
    );
    if (action === t('connectNow')) {
      await auth.addAccount();
      accountsTree.refresh();
    }
  }

  // Trigger initial branch tree population
  branchesTree.refresh();
}

// ─── Deactivate ───────────────────────────────────────────────────────────────

function deactivate() {}

module.exports = { activate, deactivate };
