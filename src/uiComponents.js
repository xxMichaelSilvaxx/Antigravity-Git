'use strict';

const vscode = require('vscode');
const path   = require('path');
const { t }  = require('./i18n');

// ─── StatusBarWidget ──────────────────────────────────────────────────────────

class StatusBarWidget {
  constructor(authManager) {
    this._auth = authManager;
    this._item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this._item.command = 'antigravity.switchAccount';
    this.refresh();
    this._item.show();
    authManager.onDidChangeAccount(() => this.refresh());
  }

  refresh() {
    const account = this._auth.getActiveAccount();
    const PROV_ICON = { github: '$(github)', gitlab: '$(git-merge)', bitbucket: '$(git-branch)' };

    if (account) {
      const icon = PROV_ICON[account.provider] || '$(person)';
      this._item.text            = `${icon} ${account.username}  ${account.method.toUpperCase()}`;
      this._item.tooltip         = [
        'Antigravity Git',
        `User    : ${account.username}`,
        `Provider: ${account.provider}`,
        `Method  : ${account.method.toUpperCase()}`,
        '',
        'Click to manage accounts'
      ].join('\n');
      this._item.backgroundColor = undefined;
    } else {
      this._item.text            = `$(git-commit) ${t('statusNoAccount')}`;
      this._item.tooltip         = 'Click to add a Git account';
      this._item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    }
  }

  dispose() { this._item.dispose(); }
}

// ─── StagingAreaPanel ─────────────────────────────────────────────────────────

class StagingAreaPanel {
  static create(extensionUri, files, onCommit) {
    const panel = vscode.window.createWebviewPanel(
      'antigravity.staging',
      t('stagingTitle'),
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true }
    );

    panel.webview.html = StagingAreaPanel._html(files);

    panel.webview.onDidReceiveMessage(msg => {
      if (msg.type === 'commit') { onCommit(msg.files, msg.message); panel.dispose(); }
      else if (msg.type === 'cancel') { panel.dispose(); }
    });

    return panel;
  }

  static _html(files) {
    // Group files by their immediate parent directory
    const groups = new Map();
    for (const f of files) {
      const slash = f.file.lastIndexOf('/');
      const dir   = slash >= 0 ? f.file.substring(0, slash) : '';
      if (!groups.has(dir)) groups.set(dir, []);
      groups.get(dir).push(f);
    }

    // Root group first, then alphabetical
    const sorted = [...groups.entries()].sort(([a], [b]) => {
      if (a === '') return -1;
      if (b === '') return 1;
      return a.localeCompare(b);
    });

    let rows = '';
    for (const [dir, grpFiles] of sorted) {
      const gid = dir ? `g_${dir.replace(/[^a-zA-Z0-9]/g, '_')}` : 'g_root';

      if (dir) {
        rows += `
      <div class="folder-row">
        <label class="row-label">
          <input class="folder-cb" type="checkbox" data-gid="${_esc(gid)}" checked>
          <span class="dir-icon">&#x1F4C2;</span>
          <span class="dir-name">${_esc(dir)}/</span>
          <span class="dir-count">${grpFiles.length}</span>
        </label>
      </div>`;
      }

      for (const f of grpFiles) {
        const sc = `status-${(f.status || '?').toLowerCase().charAt(0)}`;
        const display = dir ? f.file.substring(dir.length + 1) : f.file;
        rows += `
      <div class="file-row${dir ? ' file-row--nested' : ''}" data-gid="${_esc(gid)}">
        <label class="row-label">
          <input class="cb" type="checkbox" value="${_esc(f.file)}" checked>
          <span class="badge ${sc}">${_esc(f.status)}</span>
          <span class="filepath" title="${_esc(f.file)}">${_esc(display)}</span>
        </label>
      </div>`;
      }
    }

    return /* html */`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Staging Area</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  :root {
    --bg:        var(--vscode-editor-background);
    --fg:        var(--vscode-editor-foreground);
    --border:    var(--vscode-panel-border, #454545);
    --accent:    var(--vscode-button-background);
    --accent-fg: var(--vscode-button-foreground);
    --input-bg:  var(--vscode-input-background);
    --input-bd:  var(--vscode-input-border);
    --hover:     var(--vscode-list-hoverBackground);
    --added:     var(--vscode-gitDecoration-addedResourceForeground,    #81b88b);
    --modified:  var(--vscode-gitDecoration-modifiedResourceForeground, #e2c08d);
    --deleted:   var(--vscode-gitDecoration-deletedResourceForeground,  #c74e39);
    --untracked: var(--vscode-gitDecoration-untrackedResourceForeground,#73c991);
    --font:      var(--vscode-font-family);
    --mono:      var(--vscode-editor-font-family, monospace);
    --fs:        var(--vscode-font-size, 13px);
  }
  body { background: var(--bg); color: var(--fg); font-family: var(--font); font-size: var(--fs); padding: 16px; }

  .header { display: flex; align-items: center; gap: 8px; padding-bottom: 10px; border-bottom: 1px solid var(--border); margin-bottom: 12px; }
  .header h2 { font-size: 14px; font-weight: 600; }
  .counter { margin-left: auto; font-size: 11px; opacity: .6; }

  .toolbar { display: flex; gap: 6px; margin-bottom: 8px; }
  .toolbar button { background: transparent; border: 1px solid var(--border); color: var(--fg); padding: 2px 9px; cursor: pointer; font-size: 11px; border-radius: 3px; }
  .toolbar button:hover { background: var(--hover); }

  .file-list { border: 1px solid var(--border); border-radius: 4px; max-height: 320px; overflow-y: auto; margin-bottom: 14px; }

  .folder-row { padding: 5px 10px; border-bottom: 1px solid var(--border); background: rgba(128,128,128,.06); }
  .folder-row:hover { background: var(--hover); }
  .dir-icon { font-size: 12px; flex-shrink: 0; }
  .dir-name { font-family: var(--mono); font-size: 12px; font-weight: 600; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dir-count { font-size: 10px; opacity: .5; flex-shrink: 0; margin-left: 4px; }

  .file-row { padding: 4px 10px; border-bottom: 1px solid var(--border); }
  .file-row--nested { padding-left: 28px; }
  .file-row:last-child { border-bottom: none; }
  .file-row:hover { background: var(--hover); }
  .row-label { display: flex; align-items: center; gap: 8px; cursor: pointer; width: 100%; }
  .cb, .folder-cb { accent-color: var(--accent); flex-shrink: 0; cursor: pointer; }

  .badge { font-size: 10px; font-weight: 700; padding: 1px 5px; border-radius: 3px; min-width: 22px; text-align: center; flex-shrink: 0; }
  .status-a { color: var(--added);     border: 1px solid var(--added); }
  .status-m { color: var(--modified);  border: 1px solid var(--modified); }
  .status-d { color: var(--deleted);   border: 1px solid var(--deleted); }
  .status-? { color: var(--untracked); border: 1px solid var(--untracked); }
  .status-r { color: var(--modified);  border: 1px solid var(--modified); }

  .filepath { font-family: var(--mono); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  .section-label { font-size: 11px; opacity: .7; display: block; margin-bottom: 4px; }
  #msg {
    width: 100%; min-height: 64px; resize: vertical;
    background: var(--input-bg); border: 1px solid var(--input-bd); color: var(--fg);
    font-family: var(--font); font-size: var(--fs); padding: 6px 8px; border-radius: 3px;
  }
  #msg:focus { outline: 1px solid var(--accent); border-color: var(--accent); }

  .actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 10px; }
  .btn-primary   { background: var(--accent); color: var(--accent-fg); border: none; padding: 6px 18px; cursor: pointer; border-radius: 3px; font-size: 12px; font-weight: 600; }
  .btn-primary:hover { filter: brightness(1.1); }
  .btn-secondary { background: transparent; border: 1px solid var(--border); color: var(--fg); padding: 6px 12px; cursor: pointer; border-radius: 3px; font-size: 12px; }
  .btn-secondary:hover { background: var(--hover); }
  .empty { padding: 20px; text-align: center; opacity: .5; font-style: italic; }
</style>
</head>
<body>

<div class="header">
  <h2>Staging Area</h2>
  <span class="counter" id="counter"></span>
</div>

<div class="toolbar">
  <button onclick="all(true)">Select all</button>
  <button onclick="all(false)">Deselect all</button>
</div>

<div class="file-list" id="list">
  ${rows || '<p class="empty">No modified files.</p>'}
</div>

<label class="section-label" for="msg">Commit message</label>
<textarea id="msg" placeholder="feat: describe the change&#10;fix: bug fix&#10;docs: documentation update"></textarea>

<div class="actions">
  <button class="btn-secondary" onclick="cancel()">Cancel</button>
  <button class="btn-primary"   onclick="commit()">Commit</button>
</div>

<script>
  const vscode = acquireVsCodeApi();

  function cbs()   { return [...document.querySelectorAll('.cb')]; }
  function count() { return document.querySelectorAll('.cb:checked').length; }

  function updateCounter() {
    document.getElementById('counter').textContent = count() + ' / ' + cbs().length + ' files selected';
  }

  function updateFolderState(gid) {
    if (!gid) return;
    const folder  = document.querySelector('.folder-cb[data-gid="' + gid + '"]');
    if (!folder) return;
    const fileCbs = [...document.querySelectorAll('.file-row[data-gid="' + gid + '"] .cb')];
    const n = fileCbs.filter(c => c.checked).length;
    folder.indeterminate = n > 0 && n < fileCbs.length;
    folder.checked       = n === fileCbs.length;
  }

  // File checkbox changes → sync folder state + counter
  cbs().forEach(cb => cb.addEventListener('change', () => {
    updateFolderState(cb.closest('.file-row') ? cb.closest('.file-row').dataset.gid : '');
    updateCounter();
  }));

  // Folder checkbox → toggle all files inside
  document.querySelectorAll('.folder-cb').forEach(fcb => {
    fcb.addEventListener('change', () => {
      document.querySelectorAll('.file-row[data-gid="' + fcb.dataset.gid + '"] .cb')
        .forEach(cb => cb.checked = fcb.checked);
      updateCounter();
    });
  });

  updateCounter();

  function all(v) {
    cbs().forEach(cb => cb.checked = v);
    document.querySelectorAll('.folder-cb').forEach(fcb => { fcb.checked = v; fcb.indeterminate = false; });
    updateCounter();
  }

  function commit() {
    const files = cbs().filter(c => c.checked).map(c => c.value);
    const msg   = document.getElementById('msg').value.trim();
    if (!files.length) { alert('Select at least one file.'); return; }
    if (!msg)          { alert('Commit message cannot be empty.'); return; }
    vscode.postMessage({ type: 'commit', files, message: msg });
  }

  function cancel() { vscode.postMessage({ type: 'cancel' }); }
</script>
</body>
</html>`;
  }
}

// ─── HistoryPanel ─────────────────────────────────────────────────────────────

class HistoryPanel {
  static create(extensionUri, gitCommands, repoRoot, filePath = null) {
    const label = filePath ? path.basename(filePath) : path.basename(repoRoot);
    const panel = vscode.window.createWebviewPanel(
      'antigravity.history',
      `History: ${label}`,
      vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true }
    );

    const BATCH = 50;
    let allCommits = [];

    const render = async (offset = 0) => {
      const fresh = await gitCommands.getHistory(repoRoot, BATCH, filePath, offset);
      allCommits  = offset === 0 ? fresh : [...allCommits, ...fresh];
      panel.webview.html = HistoryPanel._html(allCommits, fresh.length === BATCH);
    };

    panel.webview.onDidReceiveMessage(async msg => {
      switch (msg.type) {
        case 'loadMore':
          await render(allCommits.length);
          break;
        case 'getFiles': {
          const files = await gitCommands.getCommitFiles(repoRoot, msg.hash);
          panel.webview.postMessage({ type: 'files', hash: msg.hash, files });
          break;
        }
        case 'openDiff': {
          try {
            const absPath = path.join(repoRoot, msg.file);
            const uri = vscode.Uri.file(absPath);
            await vscode.commands.executeCommand(
              'vscode.diff',
              uri.with({ scheme: 'git', query: JSON.stringify({ path: msg.file, ref: `${msg.hash}^` }) }),
              uri.with({ scheme: 'git', query: JSON.stringify({ path: msg.file, ref: msg.hash }) }),
              `${path.basename(msg.file)} @ ${msg.short}`
            );
          } catch {
            vscode.window.showErrorMessage(`AG Git: Cannot open diff for ${msg.file}`);
          }
          break;
        }
      }
    });

    render();
    return panel;
  }

  static _html(commits, hasMore) {
    const rows = commits.map(c => {
      const d       = c.date ? new Date(c.date) : null;
      const dateStr = d ? d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '';
      const timeStr = d ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '';
      return `<div class="commit" data-hash="${_esc(c.hash)}" data-short="${_esc(c.short)}">
  <div class="commit-hdr" onclick="toggle(this)">
    <code class="sha">${_esc(c.short)}</code>
    <span class="subject">${_esc(c.subject)}</span>
    <div class="commit-right">
      <span class="author">${_esc(c.author)}</span>
      <span class="date" title="${_esc(c.date ?? '')}">${_esc(dateStr)} ${_esc(timeStr)}</span>
      <span class="chevron">&#8250;</span>
    </div>
  </div>
  <div class="commit-files" style="display:none"></div>
</div>`;
    }).join('');

    return /* html */`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Git History</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  :root {
    --bg:       var(--vscode-editor-background);
    --fg:       var(--vscode-editor-foreground);
    --border:   var(--vscode-panel-border, #454545);
    --hover:    var(--vscode-list-hoverBackground);
    --added:    var(--vscode-gitDecoration-addedResourceForeground,    #81b88b);
    --modified: var(--vscode-gitDecoration-modifiedResourceForeground, #e2c08d);
    --deleted:  var(--vscode-gitDecoration-deletedResourceForeground,  #c74e39);
    --font:     var(--vscode-font-family);
    --mono:     var(--vscode-editor-font-family, monospace);
    --fs:       var(--vscode-font-size, 13px);
  }
  body { background: var(--bg); color: var(--fg); font-family: var(--font); font-size: var(--fs); }

  .header { padding: 12px 16px; border-bottom: 1px solid var(--border); font-size: 14px; font-weight: 600; }

  .commit { border-bottom: 1px solid var(--border); }
  .commit:last-child { border-bottom: none; }

  .commit-hdr {
    display: flex; align-items: center; gap: 10px;
    padding: 8px 14px; cursor: pointer; user-select: none;
  }
  .commit-hdr:hover { background: var(--hover); }

  .sha { font-family: var(--mono); font-size: 11px; background: rgba(128,128,128,.15); padding: 2px 6px; border-radius: 3px; flex-shrink: 0; letter-spacing: .04em; }
  .subject { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
  .commit-right { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
  .author { font-size: 11px; opacity: .6; max-width: 130px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .date   { font-size: 11px; opacity: .5; white-space: nowrap; }
  .chevron { font-size: 16px; transition: transform .15s; line-height: 1; }
  .commit.open .chevron { transform: rotate(90deg); }

  .commit-files { padding: 4px 14px 10px 14px; border-top: 1px solid var(--border); }
  .loading { font-size: 11px; opacity: .5; padding: 6px 0; }

  .file-item { display: flex; align-items: center; gap: 8px; padding: 4px 8px; border-radius: 3px; font-size: 11px; cursor: pointer; }
  .file-item:hover { background: var(--hover); }
  .file-item.no-diff { cursor: default; }
  .file-stat { font-weight: 700; min-width: 14px; text-align: center; flex-shrink: 0; }
  .stat-A { color: var(--added); }
  .stat-M { color: var(--modified); }
  .stat-D { color: var(--deleted); }
  .stat-R { color: var(--modified); }
  .file-name { font-family: var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  .load-more { display: block; width: 100%; padding: 10px; background: transparent; border: none;
               border-top: 1px solid var(--border); color: var(--fg); cursor: pointer; font-size: 12px; opacity: .7; }
  .load-more:hover { background: var(--hover); opacity: 1; }
  .empty { padding: 24px; text-align: center; opacity: .5; font-style: italic; }
</style>
</head>
<body>
<div class="header">Git History</div>
<div id="commits">${rows || '<p class="empty">No commits found.</p>'}</div>
${hasMore ? '<button class="load-more" onclick="loadMore()">Load more commits…</button>' : ''}
<script>
  const vscode = acquireVsCodeApi();

  function toggle(hdr) {
    const commit   = hdr.closest('.commit');
    const filesDiv = commit.querySelector('.commit-files');
    const open     = commit.classList.toggle('open');
    filesDiv.style.display = open ? 'block' : 'none';
    if (open && !filesDiv.dataset.loaded) {
      filesDiv.innerHTML = '<div class="loading">Loading files…</div>';
      vscode.postMessage({ type: 'getFiles', hash: commit.dataset.hash });
    }
  }

  function loadMore() { vscode.postMessage({ type: 'loadMore' }); }

  function openDiff(hash, file, short) {
    vscode.postMessage({ type: 'openDiff', hash, file, short });
  }

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
      .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  }

  window.addEventListener('message', e => {
    const msg = e.data;
    if (msg.type !== 'files') return;

    const commit = document.querySelector('.commit[data-hash="' + msg.hash + '"]');
    if (!commit) return;
    const filesDiv = commit.querySelector('.commit-files');
    filesDiv.dataset.loaded = '1';
    const short = commit.dataset.short;

    if (!msg.files.length) {
      filesDiv.innerHTML = '<div class="loading">No file changes found.</div>';
      return;
    }

    const STATUS_CLASS = { A: 'stat-A', M: 'stat-M', D: 'stat-D', R: 'stat-R' };
    filesDiv.innerHTML = msg.files.map(f => {
      const sc      = STATUS_CLASS[f.status?.charAt(0)] ?? '';
      const canDiff = f.status !== 'D';
      const click   = canDiff ? ' onclick="openDiff(\'' + esc(msg.hash) + '\',\'' + esc(f.file) + '\',\'' + esc(short) + '\')"' : '';
      return '<div class="file-item' + (canDiff ? '' : ' no-diff') + '"' + click + '>'
        + '<span class="file-stat ' + sc + '">' + esc(f.status?.charAt(0) ?? '?') + '</span>'
        + '<span class="file-name">' + esc(f.file) + '</span>'
        + '</div>';
    }).join('');
  });
</script>
</body>
</html>`;
  }
}

// ─── AccountManagerPanel ──────────────────────────────────────────────────────

class AccountManagerPanel {
  static create(extensionUri, authManager) {
    const panel = vscode.window.createWebviewPanel(
      'antigravity.accounts',
      t('accountsTitle'),
      vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true }
    );

    const refresh = () => panel.webview.html = AccountManagerPanel._html(
      authManager.getAccounts(),
      authManager.getActiveAccount()
    );
    refresh();

    panel.webview.onDidReceiveMessage(async msg => {
      switch (msg.type) {
        case 'add':      { await authManager.addAccount(); refresh(); break; }
        case 'activate': { await authManager.setActiveAccount(msg.id); refresh(); break; }
        case 'remove': {
          const ok = await vscode.window.showWarningMessage(
            t('removeAccountConfirm', msg.username, msg.provider),
            { modal: true }, t('removeBtn')
          );
          if (ok === t('removeBtn')) { await authManager.removeAccount(msg.id); refresh(); }
          break;
        }
      }
    });

    authManager.onDidChangeAccount(() => refresh());
  }

  static _html(accounts, activeAccount) {
    const PROV_ICON = { github: '$(github)', gitlab: '$(git-merge)', bitbucket: '$(git-branch)' };

    const cards = accounts.length
      ? accounts.map(a => {
          const isActive = a.id === activeAccount?.id;
          const icon     = PROV_ICON[a.provider] || '$(repo)';
          return /* html */`
          <div class="card ${isActive ? 'card--active' : ''}">
            <div class="card-left">
              <div class="prov-icon">${_esc(icon)}</div>
              <div>
                <div class="username">${_esc(a.username)}</div>
                <div class="meta">${_esc(a.provider)} · ${_esc(a.method.toUpperCase())}</div>
              </div>
            </div>
            <div class="card-right">
              ${isActive
                ? '<span class="badge-active">ACTIVE</span>'
                : `<button class="btn-activate" onclick="activate('${_esc(a.id)}')">Activate</button>`
              }
              <button class="btn-remove" onclick="remove('${_esc(a.id)}','${_esc(a.username)}','${_esc(a.provider)}')">Remove</button>
            </div>
          </div>`;
        }).join('')
      : '<p class="empty">No accounts connected yet.</p>';

    return /* html */`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: var(--vscode-editor-background); color: var(--vscode-editor-foreground);
         font-family: var(--vscode-font-family); font-size: var(--vscode-font-size, 13px); padding: 20px; }
  h2 { font-size: 15px; margin-bottom: 16px; font-weight: 600; }

  .card { display: flex; align-items: center; justify-content: space-between;
          border: 1px solid var(--vscode-panel-border); border-radius: 6px;
          padding: 10px 14px; margin-bottom: 10px; gap: 10px; }
  .card--active { border-color: var(--vscode-button-background); }
  .card-left  { display: flex; align-items: center; gap: 10px; }
  .card-right { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }

  .prov-icon { font-size: 20px; opacity: .8; line-height: 1; min-width: 24px; }
  .username  { font-weight: 600; font-size: 13px; }
  .meta      { font-size: 11px; opacity: .6; margin-top: 2px; }

  .badge-active { background: var(--vscode-button-background); color: var(--vscode-button-foreground);
                  padding: 2px 7px; border-radius: 3px; font-size: 10px; font-weight: 700; }
  .btn-activate { background: transparent; color: inherit; border: 1px solid var(--vscode-panel-border);
                  padding: 3px 10px; cursor: pointer; border-radius: 3px; font-size: 11px; }
  .btn-activate:hover { background: var(--vscode-list-hoverBackground); }
  .btn-remove   { background: transparent; border: 1px solid var(--vscode-inputValidation-errorBorder, #be1100);
                  color: var(--vscode-inputValidation-errorForeground, #f48771);
                  padding: 3px 10px; cursor: pointer; border-radius: 3px; font-size: 11px; }
  .btn-remove:hover { opacity: .8; }

  .btn-add { display: block; width: 100%; margin-top: 14px;
             background: var(--vscode-button-background); color: var(--vscode-button-foreground);
             border: none; padding: 8px; cursor: pointer; border-radius: 4px; font-size: 13px; font-weight: 600; }
  .btn-add:hover { filter: brightness(1.1); }
  .empty { opacity: .5; font-style: italic; padding: 12px 0; }
</style>
</head>
<body>
  <h2>Git Accounts — Antigravity</h2>
  <div id="accounts">${cards}</div>
  <button class="btn-add" onclick="add()">+ Add Account</button>
  <script>
    const vscode = acquireVsCodeApi();
    function add()                         { vscode.postMessage({ type: 'add' }); }
    function activate(id)                  { vscode.postMessage({ type: 'activate', id }); }
    function remove(id, username, provider){ vscode.postMessage({ type: 'remove', id, username, provider }); }
  </script>
</body>
</html>`;
  }
}

// ── Internal helper ───────────────────────────────────────────────────────────

function _esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

module.exports = { StatusBarWidget, StagingAreaPanel, AccountManagerPanel, HistoryPanel };
