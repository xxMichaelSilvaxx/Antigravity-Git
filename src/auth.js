'use strict';

const vscode = require('vscode');
const { execFile } = require('child_process');
const { promisify } = require('util');
const path = require('path');
const fs   = require('fs');
const os   = require('os');
const { t } = require('./i18n');

const execFileAsync = promisify(execFile);

// ─── Provider definitions ─────────────────────────────────────────────────────

const PROVIDERS = {
  github: {
    name:      'GitHub',
    host:      'github.com',
    apiBase:   'https://api.github.com',
    tokenHelp: 'https://github.com/settings/tokens/new',
    sshHelp:   'https://github.com/settings/ssh/new'
  },
  gitlab: {
    name:      'GitLab',
    host:      'gitlab.com',
    apiBase:   'https://gitlab.com/api/v4',
    tokenHelp: 'https://gitlab.com/-/profile/personal_access_tokens',
    sshHelp:   'https://gitlab.com/-/profile/keys'
  },
  bitbucket: {
    name:      'Bitbucket',
    host:      'bitbucket.org',
    apiBase:   'https://api.bitbucket.org/2.0',
    tokenHelp: 'https://bitbucket.org/account/settings/app-passwords/',
    sshHelp:   'https://bitbucket.org/account/settings/ssh-keys/'
  }
};

// ─── AuthManager ─────────────────────────────────────────────────────────────

class AuthManager {
  constructor(context) {
    this._context       = context;
    this._secrets       = context.secrets;
    this._accounts      = [];
    this._activeAccount = null;
    this._emitter       = new vscode.EventEmitter();
    this.onDidChangeAccount = this._emitter.event;
  }

  // ── Init ──────────────────────────────────────────────────────────────────

  async initialize() {
    const stored  = this._context.globalState.get('antigravity.accounts', []);
    this._accounts = stored;
    const activeId = this._context.globalState.get('antigravity.activeAccount');
    this._activeAccount = this._accounts.find(a => a.id === activeId) || this._accounts[0] || null;
  }

  // ── Public API ────────────────────────────────────────────────────────────

  getActiveAccount() { return this._activeAccount; }
  getAccounts()      { return [...this._accounts]; }

  async addAccount() {
    const providerChoice = await vscode.window.showQuickPick(
      Object.entries(PROVIDERS).map(([id, p]) => ({
        label:       `$(repo) ${p.name}`,
        description: p.host,
        value:       id
      })),
      { placeHolder: t('selectProvider'), title: 'Antigravity Git' }
    );
    if (!providerChoice) return null;

    const methodChoice = await vscode.window.showQuickPick([
      { label: `$(key) ${t('patMethod')}`, description: t('patDesc'), value: 'pat' },
      { label: `$(lock) ${t('sshMethod')}`, description: t('sshDesc'), value: 'ssh' }
    ], { placeHolder: t('selectMethod'), title: t('connectAccount', PROVIDERS[providerChoice.value].name) });
    if (!methodChoice) return null;

    return methodChoice.value === 'pat'
      ? this._addPatAccount(providerChoice.value)
      : this._addSshAccount(providerChoice.value);
  }

  async setActiveAccount(accountId) {
    const account = this._accounts.find(a => a.id === accountId);
    if (!account) return;
    this._activeAccount = account;
    await this._context.globalState.update('antigravity.activeAccount', accountId);
    this._emitter.fire(account);
  }

  async removeAccount(accountId) {
    await this._secrets.delete(`antigravity.pat.${accountId}`);
    this._accounts = this._accounts.filter(a => a.id !== accountId);
    if (this._activeAccount?.id === accountId) {
      this._activeAccount = this._accounts[0] || null;
      await this._context.globalState.update('antigravity.activeAccount', this._activeAccount?.id ?? null);
    }
    await this._persist();
    this._emitter.fire(this._activeAccount);
  }

  async getTokenForAccount(accountId) {
    return this._secrets.get(`antigravity.pat.${accountId}`);
  }

  // ── Per-repo account association ──────────────────────────────────────────
  // Stores { remoteUrl: accountId } so each repo can use a different account.
  // remoteUrl is normalized to host+path to survive https↔ssh changes.

  _normalizeRemote(remoteUrl) {
    // Strip credentials embedded in URL, trailing .git, and trailing slashes
    return (remoteUrl || '').trim()
      .replace(/^https?:\/\/[^@]*@/, 'https://')
      .replace(/\.git$/, '')
      .replace(/\/$/, '');
  }

  getAccountForRemote(remoteUrl) {
    const key = this._normalizeRemote(remoteUrl);
    const map  = this._context.globalState.get('antigravity.repoAccounts', {});
    const id   = map[key];
    return id ? (this._accounts.find(a => a.id === id) ?? null) : null;
  }

  async setAccountForRemote(remoteUrl, accountId) {
    const key = this._normalizeRemote(remoteUrl);
    const map  = { ...this._context.globalState.get('antigravity.repoAccounts', {}), [key]: accountId };
    await this._context.globalState.update('antigravity.repoAccounts', map);
    this._emitter.fire(this._activeAccount);
  }

  async clearAccountForRemote(remoteUrl) {
    const key  = this._normalizeRemote(remoteUrl);
    const map  = { ...this._context.globalState.get('antigravity.repoAccounts', {}) };
    delete map[key];
    await this._context.globalState.update('antigravity.repoAccounts', map);
    this._emitter.fire(this._activeAccount);
  }

  // Auto-pick the best account for a remote URL:
  //  1. Per-repo override (set by the user via "Set Account for Repo")
  //  2. Host match + protocol preference (SSH URL → SSH account, HTTPS → PAT)
  //  3. Active account fallback
  getBestAccountForRemote(remoteUrl) {
    const override = this.getAccountForRemote(remoteUrl);
    if (override) return override;

    try {
      const isSSH = remoteUrl.startsWith('git@') || remoteUrl.startsWith('ssh://');
      let host;

      if (isSSH) {
        // git@github.com:org/repo.git  or  ssh://git@github.com/org/repo.git
        const m = remoteUrl.match(/^(?:ssh:\/\/)?(?:[^@]+@)?([^:/]+)/);
        host = m?.[1];
      } else {
        host = new URL(remoteUrl).hostname;
      }

      if (host) {
        const byHost = this._accounts.filter(a => PROVIDERS[a.provider]?.host === host);
        if (byHost.length === 1) return byHost[0];

        // Multiple accounts on same host: prefer matching protocol
        const preferred = byHost.filter(a => isSSH ? a.method === 'ssh' : a.method === 'pat');
        if (preferred.length >= 1) return preferred[0];
        if (byHost.length > 0)     return byHost[0];
      }
    } catch {}

    return this._activeAccount;
  }

  // ── PAT flow ──────────────────────────────────────────────────────────────

  async _addPatAccount(providerId) {
    const provider = PROVIDERS[providerId];

    const token = await vscode.window.showInputBox({
      title:         t('enterPat'),
      prompt:        t('patPrompt'),
      password:      true,
      placeHolder:   providerId === 'github' ? t('patPlaceholderGitHub') : t('patPlaceholderOther'),
      validateInput: v => (v && v.length > 10) ? null : t('tokenShort')
    });
    if (!token) return null;

    const username = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('validatingToken', provider.name) },
      () => this._validatePatToken(providerId, token)
    );

    if (!username) {
      const openDocs = await vscode.window.showErrorMessage(
        t('invalidToken', provider.name), t('createToken')
      );
      if (openDocs) vscode.env.openExternal(vscode.Uri.parse(provider.tokenHelp));
      return null;
    }

    const account = this._buildAccount(providerId, username, 'pat');
    await this._secrets.store(`antigravity.pat.${account.id}`, token);
    this._accounts.push(account);
    await this._persist();

    if (!this._activeAccount) await this.setActiveAccount(account.id);
    else this._emitter.fire(this._activeAccount);

    vscode.window.showInformationMessage(t('accountConnected', provider.name, username));
    return account;
  }

  // ── SSH flow ──────────────────────────────────────────────────────────────

  async _addSshAccount(providerId) {
    const provider = PROVIDERS[providerId];

    const choice = await vscode.window.showQuickPick([
      { label: `$(search) ${t('detectSsh')}`,  value: 'detect'   },
      { label: `$(add) ${t('generateSsh')}`,   value: 'generate' }
    ], { placeHolder: t('selectSshOption'), title: `SSH — ${provider.name}` });
    if (!choice) return null;

    const keyPath = choice.value === 'detect'
      ? await this._detectSshKeys()
      : await this._generateSshKey(providerId);
    if (!keyPath) return null;

    const username = await vscode.window.showInputBox({
      title:         t('usernameTitle', provider.name),
      prompt:        t('usernamePrompt', provider.name),
      placeHolder:   t('usernamePlaceholder'),
      validateInput: v => v?.trim() ? null : t('usernameEmpty')
    });
    if (!username) return null;

    const account = { ...this._buildAccount(providerId, username.trim(), 'ssh'), sshKeyPath: keyPath };
    this._accounts.push(account);
    await this._persist();

    if (!this._activeAccount) await this.setActiveAccount(account.id);
    else this._emitter.fire(this._activeAccount);

    const pubKeyPath = `${keyPath}.pub`;
    if (fs.existsSync(pubKeyPath)) {
      const pubKey = fs.readFileSync(pubKeyPath, 'utf8').trim();
      const action = await vscode.window.showInformationMessage(
        t('sshKeyReady', provider.name),
        t('copyPublicKey'), t('openSshSettings', provider.name)
      );
      if (action === t('copyPublicKey')) {
        await vscode.env.clipboard.writeText(pubKey);
        vscode.window.showInformationMessage(t('keyCopied'));
      } else if (action) {
        vscode.env.openExternal(vscode.Uri.parse(provider.sshHelp));
      }
    }

    return account;
  }

  async _detectSshKeys() {
    const sshDir   = path.join(os.homedir(), '.ssh');
    const keyFiles = [];
    if (fs.existsSync(sshDir)) {
      for (const file of fs.readdirSync(sshDir)) {
        const full = path.join(sshDir, file);
        if (!file.endsWith('.pub') && fs.existsSync(`${full}.pub`)) {
          keyFiles.push({ label: `$(lock) ${file}`, description: full, value: full });
        }
      }
    }
    if (!keyFiles.length) {
      const gen = await vscode.window.showWarningMessage(t('noSshKeys'), t('generate'), t('cancel'));
      return gen === t('generate') ? this._generateSshKey('default') : null;
    }
    const selected = await vscode.window.showQuickPick(keyFiles, { placeHolder: t('selectSshOption') });
    return selected?.value ?? null;
  }

  async _generateSshKey(label) {
    const keyName = `antigravity_${label}_${Date.now()}`;
    const keyPath = path.join(os.homedir(), '.ssh', keyName);
    const passphrase = await vscode.window.showInputBox({
      title:       t('sshPassTitle'),
      prompt:      t('sshPassPrompt'),
      password:    true,
      placeHolder: t('sshPassPlaceholder')
    });
    if (passphrase === undefined) return null;
    try {
      await execFileAsync('ssh-keygen', [
        '-t', 'ed25519', '-f', keyPath,
        '-N', passphrase || '',
        '-C', `antigravity-${label}-${new Date().getFullYear()}`
      ]);
      vscode.window.showInformationMessage(t('keyGenerated', keyPath));
      return keyPath;
    } catch (err) {
      vscode.window.showErrorMessage(t('keyGenError', err.message));
      return null;
    }
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  _buildAccount(providerId, username, method) {
    return { id: `${providerId}-${username}-${Date.now()}`, provider: providerId, username, method, createdAt: new Date().toISOString() };
  }

  async _validatePatToken(providerId, token) {
    const provider = PROVIDERS[providerId];
    const headers  = { 'User-Agent': 'AntigravityGit/1.1', Accept: 'application/json' };
    if (providerId === 'github')    headers['Authorization'] = `token ${token}`;
    if (providerId === 'gitlab')    headers['Authorization'] = `Bearer ${token}`;
    if (providerId === 'bitbucket') headers['Authorization'] = `Basic ${Buffer.from(`:${token}`).toString('base64')}`;
    try {
      const res  = await fetch(`${provider.apiBase}/user`, { headers });
      if (!res.ok) return null;
      const data = await res.json();
      return data.login || data.username || data.display_name || data.name || null;
    } catch { return null; }
  }

  async _persist() {
    await this._context.globalState.update('antigravity.accounts', this._accounts);
  }
}

module.exports = { AuthManager, PROVIDERS };
