'use strict';

const vscode                  = require('vscode');
const { exec, execFile }      = require('child_process');
const { promisify }           = require('util');
const path                    = require('path');
const fs                      = require('fs');
const os                      = require('os');
const { t }                   = require('./i18n');

const execAsync     = promisify(exec);
const execFileAsync = promisify(execFile);

// ─── GitCommands ──────────────────────────────────────────────────────────────

class GitCommands {
  constructor(authManager) {
    this._auth = authManager;
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  _getRepoRoot(startPath) {
    let dir = fs.existsSync(startPath) && fs.statSync(startPath).isDirectory()
      ? startPath
      : path.dirname(startPath);
    while (dir !== path.parse(dir).root) {
      if (fs.existsSync(path.join(dir, '.git'))) return dir;
      dir = path.dirname(dir);
    }
    return null;
  }

  async _git(repoRoot, args, opts = {}) {
    return execAsync(`git -C "${repoRoot}" ${args}`, { encoding: 'utf8', ...opts });
  }

  // Shell-free git runner — safe for format strings containing ( ) | etc.
  async _gitRaw(repoRoot, argsArray, opts = {}) {
    return execFileAsync('git', ['-C', repoRoot, ...argsArray], { encoding: 'utf8', ...opts });
  }

  // Returns the remote URL for origin (or null).
  async _getRemoteUrl(repoRoot) {
    try {
      const { stdout } = await this._git(repoRoot, 'remote get-url origin');
      return stdout.trim() || null;
    } catch { return null; }
  }

  // Runs a git network command (pull/push/fetch) with credentials injected.
  // Picks the best account for the repo's remote URL automatically.
  // Credentials are passed via a temporary GIT_ASKPASS script that reads
  // environment variables — the token never appears in argv or the process list.
  // -c credential.helper= clears any system keyring that might provide stale creds.
  async _gitWithCreds(repoRoot, args, opts = {}) {
    const remoteUrl = await this._getRemoteUrl(repoRoot);
    const account   = remoteUrl
      ? this._auth.getBestAccountForRemote(remoteUrl)
      : this._auth.getActiveAccount();
    const env0      = { ...process.env, GIT_TERMINAL_PROMPT: '0' };

    if (!account) {
      return execAsync(`git -C "${repoRoot}" ${args}`, { encoding: 'utf8', env: env0, ...opts });
    }

    if (account.method === 'pat') {
      const token = await this._auth.getTokenForAccount(account.id);
      if (!token) {
        return execAsync(`git -C "${repoRoot}" ${args}`, { encoding: 'utf8', env: env0, ...opts });
      }

      // Write a temporary askpass helper — values come from env vars so the
      // token is never embedded in the script text or visible in the process list.
      // Cross-platform: .bat on Windows, .sh on Unix/macOS.
      const isWin = process.platform === 'win32';
      const tmp   = path.join(os.tmpdir(), `ag-askpass-${process.pid}${isWin ? '.bat' : '.sh'}`);

      if (isWin) {
        // Windows: git-for-windows calls the askpass .bat; echo to stdout
        fs.writeFileSync(
          tmp,
          '@echo off\r\necho %~1 | findstr /i "username" >nul && echo %_AG_USER% && exit /b\r\necho %_AG_PASS%\r\n',
          { encoding: 'utf8' }
        );
      } else {
        // Unix/macOS: POSIX sh with printf to avoid trailing-newline issues
        fs.writeFileSync(
          tmp,
          '#!/bin/sh\ncase "$1" in\n  *sername*) printf \'%s\\n\' "$_AG_USER" ;;\n  *) printf \'%s\\n\' "$_AG_PASS" ;;\nesac\n',
          { mode: 0o700 }
        );
      }

      const env = { ...env0, GIT_ASKPASS: tmp, _AG_USER: account.username, _AG_PASS: token };
      try {
        // -c credential.helper= clears any system keyring so our ASKPASS always runs
        return await execAsync(
          `git -C "${repoRoot}" -c credential.helper= ${args}`,
          { encoding: 'utf8', env, ...opts }
        );
      } finally {
        try { fs.unlinkSync(tmp); } catch {}
      }
    }

    if (account.method === 'ssh' && account.sshKeyPath) {
      const env = {
        ...env0,
        GIT_SSH_COMMAND: `ssh -i "${account.sshKeyPath}" -o BatchMode=yes -o StrictHostKeyChecking=accept-new`
      };
      return execAsync(`git -C "${repoRoot}" ${args}`, { encoding: 'utf8', env, ...opts });
    }

    return execAsync(`git -C "${repoRoot}" ${args}`, { encoding: 'utf8', env: env0, ...opts });
  }

  async _getCurrentBranch(repoRoot) {
    const { stdout } = await this._git(repoRoot, 'branch --show-current');
    return stdout.trim();
  }

  async _isWorkingTreeDirty(repoRoot) {
    const { stdout } = await this._git(repoRoot, 'status --porcelain');
    return stdout.trim().length > 0;
  }

  async _checkConflicts(repoRoot) {
    try {
      const { stdout } = await this._git(repoRoot, 'diff --name-only --diff-filter=U');
      return stdout.trim() ? stdout.trim().split('\n') : [];
    } catch { return []; }
  }

  _resolveRoot(targetPath) {
    const root = this._getRepoRoot(targetPath);
    if (!root) vscode.window.showErrorMessage(t('noGitRepo'));
    return root;
  }

  _escapeMsg(msg) {
    return msg.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  _errMsg(err) {
    return err?.stderr?.trim() || err?.message || String(err);
  }

  // ── File-level ops ────────────────────────────────────────────────────────

  async commitFile(filePath) {
    const repoRoot = this._getRepoRoot(filePath);
    if (!repoRoot) return vscode.window.showErrorMessage(t('noGitRepo'));

    const relPath = path.relative(repoRoot, filePath);
    const message = await vscode.window.showInputBox({
      title:         t('commitMsgTitle', path.basename(filePath)),
      prompt:        t('commitMsgPrompt'),
      placeHolder:   t('commitMsgPlaceholder'),
      validateInput: v => v?.trim() ? null : t('commitMsgEmpty')
    });
    if (!message) return;

    try {
      await this._git(repoRoot, `add -- "${relPath}"`);
      await this._git(repoRoot, `commit -m "${this._escapeMsg(message)}"`);
      vscode.window.showInformationMessage(t('commitSuccess', path.basename(filePath)));
    } catch (err) {
      vscode.window.showErrorMessage(t('commitError', this._errMsg(err)));
    }
  }

  async rollbackFile(filePath) {
    const repoRoot = this._getRepoRoot(filePath);
    if (!repoRoot) return;

    const relPath = path.relative(repoRoot, filePath);
    const confirm = await vscode.window.showWarningMessage(
      t('revertConfirm', path.basename(filePath)),
      { modal: true }, t('revertBtn')
    );
    if (confirm !== t('revertBtn')) return;

    try {
      await this._git(repoRoot, `checkout -- "${relPath}"`);
      vscode.window.showInformationMessage(t('revertSuccess', path.basename(filePath)));
    } catch (err) {
      vscode.window.showErrorMessage(t('revertError', this._errMsg(err)));
    }
  }

  async diffFile(filePath) {
    const repoRoot = this._getRepoRoot(filePath);
    if (!repoRoot) return;

    const relPath = path.relative(repoRoot, filePath);
    try {
      const { stdout } = await this._git(repoRoot, `diff HEAD -- "${relPath}"`);
      if (!stdout.trim()) return vscode.window.showInformationMessage(t('noChanges'));

      const uri = vscode.Uri.file(filePath);
      await vscode.commands.executeCommand(
        'vscode.diff',
        uri.with({ scheme: 'git', query: JSON.stringify({ path: relPath, ref: 'HEAD' }) }),
        uri,
        `Diff: ${path.basename(filePath)} (HEAD ↔ local)`
      );
    } catch (err) {
      vscode.window.showErrorMessage(this._errMsg(err));
    }
  }

  // ── Network ops ───────────────────────────────────────────────────────────

  async pull(dirPath) {
    const repoRoot = this._resolveRoot(dirPath);
    if (!repoRoot) return;

    if (!this._auth.getActiveAccount() && !this._auth.getAccounts().length) {
      const choice = await vscode.window.showWarningMessage(
        t('noAccountWarning'), t('addAccount'), t('continue')
      );
      if (choice === t('addAccount')) { await this._auth.addAccount(); return; }
      if (choice !== t('continue'))   return;
    }

    return vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'AG Git: Pulling…', cancellable: false },
      async () => {
        try {
          const { stdout } = await this._gitWithCreds(repoRoot, 'pull --rebase');
          const conflicts  = await this._checkConflicts(repoRoot);
          if (conflicts.length) return this._handleConflicts(repoRoot, conflicts);
          const msg = stdout.trim();
          vscode.window.showInformationMessage(
            msg.toLowerCase().includes('already') ? t('pullUpToDate') : t('pullSuccess', msg || t('pullUpToDate'))
          );
        } catch (err) {
          const conflicts = await this._checkConflicts(repoRoot);
          if (conflicts.length) return this._handleConflicts(repoRoot, conflicts);
          vscode.window.showErrorMessage(t('pullError', this._errMsg(err)));
        }
      }
    );
  }

  async push(dirPath) {
    const repoRoot = this._resolveRoot(dirPath);
    if (!repoRoot) return;

    if (!this._auth.getAccounts().length) {
      const choice = await vscode.window.showWarningMessage(
        t('noAccountWarning'), t('addAccount'), t('cancel')
      );
      if (choice === t('addAccount')) await this._auth.addAccount();
      return;
    }

    return vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'AG Git: Pushing…', cancellable: false },
      async () => {
        try {
          await this._gitWithCreds(repoRoot, 'push');
          vscode.window.showInformationMessage(t('pushSuccess'));
        } catch (err) {
          const msg = this._errMsg(err);
          if (msg.includes('no upstream')) {
            const branch = await this._getCurrentBranch(repoRoot);
            const ok = await vscode.window.showWarningMessage(
              t('noUpstream', branch), t('noUpstreamYes'), t('cancel')
            );
            if (ok === t('noUpstreamYes')) {
              try {
                await this._gitWithCreds(repoRoot, `push --set-upstream origin ${branch}`);
                vscode.window.showInformationMessage(t('upstreamSet', branch));
              } catch (err2) {
                vscode.window.showErrorMessage(t('pushError', this._errMsg(err2)));
              }
            }
          } else {
            vscode.window.showErrorMessage(t('pushError', msg));
          }
        }
      }
    );
  }

  // ── Commit (scoped to dirPath) ────────────────────────────────────────────

  async commitAll(dirPath, StagingAreaPanel, extensionUri) {
    const repoRoot = this._resolveRoot(dirPath);
    if (!repoRoot) return;

    const { stdout } = await this._git(repoRoot, 'status --porcelain');
    if (!stdout.trim()) return vscode.window.showInformationMessage(t('commitEmpty'));

    const relScope = path.relative(repoRoot, dirPath);
    const isRoot   = !relScope;

    const allFiles = stdout.trim().split('\n').map(line => ({
      status: line.substring(0, 2).trim() || '?',
      file:   line.substring(3).trim().replace(/^"(.+)"$/, '$1') // unquote git-escaped paths
    }));

    // Only show files under the selected folder (or all files if root was selected)
    const files = isRoot
      ? allFiles
      : allFiles.filter(f => f.file.startsWith(relScope + '/') || f.file === relScope);

    if (!files.length) return vscode.window.showInformationMessage(t('commitEmpty'));

    StagingAreaPanel.create(extensionUri, files, async (selectedFiles, message) => {
      try {
        await this._git(repoRoot, 'reset HEAD');
        for (const f of selectedFiles) await this._git(repoRoot, `add -- "${f}"`);
        await this._git(repoRoot, `commit -m "${this._escapeMsg(message)}"`);
        vscode.window.showInformationMessage(t('commitSuccess', `${selectedFiles.length} file(s)`));
      } catch (err) {
        vscode.window.showErrorMessage(t('commitError', this._errMsg(err)));
      }
    });
  }

  // ── Merge ─────────────────────────────────────────────────────────────────

  async merge(dirPath) {
    const repoRoot = this._resolveRoot(dirPath);
    if (!repoRoot) return;

    const { stdout } = await this._git(repoRoot, 'branch -a');
    const current    = await this._getCurrentBranch(repoRoot);
    const branches   = stdout.trim().split('\n')
      .map(b => b.trim().replace(/^\* /, '').replace(/^remotes\//, ''))
      .filter(b => b && !b.startsWith('HEAD') && b !== current);

    const target = await vscode.window.showQuickPick(
      branches.map(b => ({ label: `$(git-branch) ${b}` })),
      { placeHolder: t('selectBranchMerge') }
    );
    if (!target) return;

    const branchName = target.label.replace('$(git-branch) ', '');
    try {
      await this._git(repoRoot, `merge ${branchName}`);
      const conflicts = await this._checkConflicts(repoRoot);
      if (conflicts.length) return this._handleConflicts(repoRoot, conflicts);
      vscode.window.showInformationMessage(t('mergeSuccess', branchName, current));
    } catch (err) {
      const conflicts = await this._checkConflicts(repoRoot);
      if (conflicts.length) return this._handleConflicts(repoRoot, conflicts);
      vscode.window.showErrorMessage(t('mergeError', this._errMsg(err)));
    }
  }

  // ── Reset ─────────────────────────────────────────────────────────────────

  async resetProject(dirPath) {
    const repoRoot = this._resolveRoot(dirPath);
    if (!repoRoot) return;

    const mode = await vscode.window.showQuickPick([
      { label: `$(history) ${t('softReset')}`,        description: t('softResetDesc'),  detail: t('softResetDetail'),  value: '--soft'  },
      { label: `$(list-unordered) ${t('mixedReset')}`, description: t('mixedResetDesc'), detail: t('mixedResetDetail'), value: '--mixed' },
      { label: `$(trash) ${t('hardReset')}`,           description: t('hardResetDesc'),  detail: t('hardResetDetail'),  value: '--hard'  }
    ], { placeHolder: t('resetTypeTitle') });
    if (!mode) return;

    if (mode.value === '--hard') {
      const confirmed = await vscode.window.showWarningMessage(
        t('resetHardWarning'), { modal: true }, t('resetHardConfirm')
      );
      if (confirmed !== t('resetHardConfirm')) return;
    }

    const ref = await vscode.window.showInputBox({
      title:   t('resetTargetTitle'),
      prompt:  t('resetTargetPrompt'),
      value:   'HEAD~1'
    });
    if (!ref) return;

    try {
      await this._git(repoRoot, `reset ${mode.value} ${ref}`);
      vscode.window.showInformationMessage(t('resetSuccess', mode.value, ref));
    } catch (err) {
      vscode.window.showErrorMessage(t('resetError', this._errMsg(err)));
    }
  }

  // ── Branch management ─────────────────────────────────────────────────────

  async manageBranches(repoRoot) {
    const current    = await this._getCurrentBranch(repoRoot);
    const { stdout } = await this._git(repoRoot, 'branch -a');
    const allBranches = stdout.trim().split('\n')
      .map(b => b.trim().replace(/^\* /, ''))
      .filter(Boolean);

    const action = await vscode.window.showQuickPick([
      { label: `$(git-branch) ${t('switchBranch')}`, description: t('switchBranchDesc', current), value: 'checkout' },
      { label: `$(add) ${t('createBranch')}`,                                                       value: 'create'   },
      { label: `$(trash) ${t('deleteBranch')}`,                                                     value: 'delete'   }
    ], { placeHolder: t('manageBranchesTitle') });
    if (!action) return;

    if (action.value === 'checkout') await this._checkoutBranch(repoRoot, current, allBranches);
    else if (action.value === 'create') await this._createBranch(repoRoot);
    else if (action.value === 'delete') await this._deleteBranch(repoRoot, current, allBranches);
  }

  async _checkoutBranch(repoRoot, current, allBranches) {
    const target = await vscode.window.showQuickPick(
      allBranches
        .filter(b => b !== current && !b.startsWith('HEAD'))
        .map(b => ({ label: `$(git-branch) ${b}` })),
      { placeHolder: t('selectBranchCheckout') }
    );
    if (!target) return;

    const branchName = target.label.replace('$(git-branch) ', '');
    const isDirty    = await this._isWorkingTreeDirty(repoRoot);

    if (isDirty) {
      const opt = await vscode.window.showWarningMessage(
        t('unsavedChanges', current), { modal: true },
        t('autoStash'), t('discardChanges'), t('cancel')
      );
      if (!opt || opt === t('cancel')) return;
      if (opt === t('autoStash')) {
        await this._git(repoRoot, `stash push -m "ag-autostash-${current}-${Date.now()}"`);
        vscode.window.showInformationMessage(t('stashSaved', current));
      } else {
        await this._git(repoRoot, 'checkout -- .');
      }
    }

    try {
      await this._git(repoRoot, `checkout ${branchName}`);
      vscode.window.showInformationMessage(t('branchSwitched', branchName));
    } catch (err) {
      vscode.window.showErrorMessage(t('branchError', this._errMsg(err)));
    }
  }

  async _createBranch(repoRoot) {
    const name = await vscode.window.showInputBox({
      title:         t('newBranchTitle'),
      prompt:        t('newBranchPrompt'),
      placeHolder:   t('newBranchPlaceholder'),
      validateInput: v => /^[a-zA-Z0-9/_.-]+$/.test(v?.trim() || '') ? null : t('newBranchInvalid')
    });
    if (!name) return;

    try {
      await this._git(repoRoot, `checkout -b ${name.trim()}`);
      vscode.window.showInformationMessage(t('branchCreated', name.trim()));
    } catch (err) {
      vscode.window.showErrorMessage(t('branchError', this._errMsg(err)));
    }
  }

  async _deleteBranch(repoRoot, current, allBranches) {
    const target = await vscode.window.showQuickPick(
      allBranches
        .filter(b => b !== current && !b.startsWith('remotes/') && !b.startsWith('HEAD'))
        .map(b => ({ label: `$(git-branch) ${b}` })),
      { placeHolder: t('selectBranchDelete') }
    );
    if (!target) return;

    const branchName = target.label.replace('$(git-branch) ', '');
    const ok = await vscode.window.showWarningMessage(
      t('deleteConfirm', branchName), { modal: true }, t('deleteBtn')
    );
    if (ok !== t('deleteBtn')) return;

    try {
      await this._git(repoRoot, `branch -d ${branchName}`);
      vscode.window.showInformationMessage(t('branchDeleted', branchName));
    } catch {
      const force = await vscode.window.showWarningMessage(
        t('forceDeleteMsg'), { modal: true }, t('forceBtn')
      );
      if (force === t('forceBtn')) {
        await this._git(repoRoot, `branch -D ${branchName}`);
        vscode.window.showInformationMessage(t('branchDeletedForce', branchName));
      }
    }
  }

  // ── History ───────────────────────────────────────────────────────────────

  async getHistory(repoRoot, limit = 50, filePath = null, offset = 0) {
    const SEP  = '\x1f';
    const fmt  = ['%H', '%h', '%an', '%ae', '%ai', '%s'].join(SEP);
    const args = ['log', `--format=${fmt}`, `--skip=${offset}`, `-n`, String(limit)];
    if (filePath) args.push('--', filePath);
    try {
      const { stdout } = await this._gitRaw(repoRoot, args);
      return stdout.trim().split('\n').filter(Boolean).map(line => {
        const [hash, short, author, email, date, ...rest] = line.split(SEP);
        return { hash, short, author, email, date: date?.trim(), subject: rest.join(SEP) };
      });
    } catch { return []; }
  }

  async getCommitFiles(repoRoot, hash) {
    try {
      const { stdout } = await this._gitRaw(repoRoot, [
        'diff-tree', '--no-commit-id', '-r', '--name-status', hash
      ]);
      return stdout.trim().split('\n').filter(Boolean).map(line => {
        const parts = line.split('\t');
        return { status: parts[0]?.trim(), file: parts[1]?.trim(), oldFile: parts[2]?.trim() };
      });
    } catch { return []; }
  }

  // ── Conflicts ─────────────────────────────────────────────────────────────

  async _handleConflicts(repoRoot, conflictFiles) {
    const action = await vscode.window.showWarningMessage(
      t('conflictsMsg', conflictFiles.length),
      t('openConflicts'), t('ignore')
    );
    if (action !== t('openConflicts')) return;
    for (const file of conflictFiles) {
      const full = path.join(repoRoot, file);
      if (fs.existsSync(full)) await vscode.window.showTextDocument(vscode.Uri.file(full), { preview: false });
    }
  }
}

module.exports = { GitCommands };
