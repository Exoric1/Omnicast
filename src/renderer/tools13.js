'use strict';

/**
 * The 13 extra tool panels. Loaded after app.js as a plain script, so it can
 * reuse the app's helpers (toast, state, $, esc) and the existing file pickers.
 * Everything in a panel calls window.omnicast.t13 and shows plain results.
 */
(function () {
  const bridge = window.omnicast;
  const T = bridge && bridge.t13;
  if (!T) return;

  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  function bytes(n) {
    const v = Number(n) || 0;
    if (window.humanSize) return window.humanSize(v);
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let x = v;
    while (x >= 1024 && i < units.length - 1) {
      x /= 1024;
      i += 1;
    }
    return `${x >= 10 || i === 0 ? Math.round(x) : x.toFixed(1)} ${units[i]}`;
  }
  const base = (p) => String(p || '').split(/[\\/]/).pop();
  const extOf = (p) => {
    const m = /\.([A-Za-z0-9]+)$/.exec(String(p || ''));
    return m ? m[1].toLowerCase() : '';
  };
  const joinPath = (dir, name) => `${String(dir).replace(/[\\/]+$/, '')}${String(dir).includes('\\') ? '\\' : '/'}${name}`;
  const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const notify = (title, body, kind = '') => {
    if (window.toast) window.toast(title, body, kind);
  };
  const openModal = (id) => $(id)?.classList.remove('hidden');
  const closeModal = (id) => $(id)?.classList.add('hidden');
  /** Keep IPC failure text in the log and show one plain sentence to the user. */
  function plainCatch(err) {
    window.omnicast?.reportError?.({ message: `Tools action failed: ${(err && err.message) || err}` })?.catch?.(() => {});
    return { ok: false, error: 'That action could not be finished. Check the file and try again.' };
  }

  // --- settings -----------------------------------------------------------
  const S = {
    folderBatchRecursive: true,
    folderBatchKeepTree: false,
    targetSizeMB: 25,
    targetSizeFormat: 'jpg',
    pasteFormat: 'png',
    pasteStripMeta: true,
    recorderFps: 30,
    recorderGifWidth: 640,
    recorderGifFps: 12,
    audioFormat: 'mp3',
    audioLufs: -16,
    archiveFormat: 'zip',
    archiveExtractBeside: true,
    imageEditorStripMeta: true,
    imageEditorQuality: 90,
    renamerStart: 1,
    renamerPad: 3,
    videoTrimMode: 'auto',
    videoCrf: 20,
    shredPasses: 3,
  };
  const SETTING_BINDINGS = [
    ['set-t13-folder-recursive', 'folderBatchRecursive', 'checkbox'],
    ['set-t13-folder-tree', 'folderBatchKeepTree', 'checkbox'],
    ['set-t13-target-mb', 'targetSizeMB', 'number'],
    ['set-t13-target-format', 'targetSizeFormat', 'select'],
    ['set-t13-paste-format', 'pasteFormat', 'select'],
    ['set-t13-paste-strip', 'pasteStripMeta', 'checkbox'],
    ['set-t13-rec-fps', 'recorderFps', 'number'],
    ['set-t13-gif-width', 'recorderGifWidth', 'number'],
    ['set-t13-gif-fps', 'recorderGifFps', 'number'],
    ['set-t13-audio-format', 'audioFormat', 'select'],
    ['set-t13-audio-lufs', 'audioLufs', 'number'],
    ['set-t13-archive-format', 'archiveFormat', 'select'],
    ['set-t13-archive-beside', 'archiveExtractBeside', 'checkbox'],
    ['set-t13-image-strip', 'imageEditorStripMeta', 'checkbox'],
    ['set-t13-image-quality', 'imageEditorQuality', 'number'],
    ['set-t13-ren-start', 'renamerStart', 'number'],
    ['set-t13-ren-pad', 'renamerPad', 'number'],
    ['set-t13-video-mode', 'videoTrimMode', 'select'],
    ['set-t13-video-crf', 'videoCrf', 'number'],
    ['set-t13-shred-passes', 'shredPasses', 'number'],
  ];

  function fillSettingControls() {
    for (const [id, key, kind] of SETTING_BINDINGS) {
      const el = $(id);
      if (!el) continue;
      if (kind === 'checkbox') el.checked = Boolean(S[key]);
      else el.value = String(S[key]);
    }
  }

  async function loadSettings13() {
    try {
      const data = await T.settings();
      if (data && typeof data === 'object') Object.assign(S, data);
    } catch {
      /* defaults are fine */
    }
    fillSettingControls();
  }

  function wireSettingControls() {
    for (const [id, key, kind] of SETTING_BINDINGS) {
      const el = $(id);
      if (!el) continue;
      el.addEventListener('change', () => {
        let value;
        if (kind === 'checkbox') value = el.checked;
        else if (kind === 'number') value = Number(el.value);
        else value = el.value;
        S[key] = value;
        window.omnicast.setSettings?.({ [key]: value }).catch?.(() => {});
      });
    }
  }

  // --- shared long-run progress -------------------------------------------
  let activeRun = null;
  function setProgress(kind, fraction, text) {
    const bar = $(`t13-${kind}-progress`);
    if (!bar) return;
    bar.classList.remove('hidden');
    const fill = bar.querySelector('i');
    if (fill) fill.style.width = `${Math.round(Math.max(0, Math.min(1, Number(fraction) || 0)) * 100)}%`;
    const label = bar.querySelector('span');
    if (label) label.textContent = text || 'Working…';
  }
  function hideProgress(kind) {
    $(`t13-${kind}-progress`)?.classList.add('hidden');
  }

  T.onToolProgress((p) => {
    if (!activeRun || !p || p.id !== activeRun.id) return;
    setProgress(activeRun.kind, p.fraction, p.text);
  });

  async function runLong(kind, cancelId, startFn) {
    const id = `t13-${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    activeRun = { id, kind };
    const cancel = cancelId ? $(cancelId) : null;
    cancel?.classList.remove('hidden');
    setProgress(kind, 0, 'Starting…');
    try {
      return await startFn(id);
    } catch (err) {
      window.omnicast?.reportError?.({ message: `Tool run failed: ${(err && err.message) || err}` })?.catch?.(() => {});
      return { ok: false, error: 'That action could not be finished. Check the file and try again.' };
    } finally {
      if (activeRun && activeRun.id === id) activeRun = null;
      cancel?.classList.add('hidden');
      hideProgress(kind);
    }
  }
  const cancelActive = () => {
    if (activeRun) T.cancel(activeRun.id).catch(() => {});
  };

  // --- shared list helpers ------------------------------------------------
  const lists = { merge: [], audio: [], archive: [], video: [], shred: [] };

  async function pickPaths() {
    const items = await window.omnicast.pickFiles().catch(() => []);
    return (items || []).map((i) => i.path).filter(Boolean);
  }

  function renderChipList(kind, containerId, countId, label) {
    const box = $(containerId);
    if (!box) return;
    const list = lists[kind];
    box.innerHTML = list
      .map(
        (p, i) =>
          `<span class="kb-item" title="${esc(base(p))}">${esc(base(p))}<button class="kb-remove" data-remove="${kind}:${i}" title="Remove ${esc(base(p))}" aria-label="Remove ${esc(base(p))}">✕</button></span>`
      )
      .join('');
    const count = $(countId);
    if (count) count.textContent = list.length ? `${list.length} ${label}${list.length === 1 ? '' : 's'} chosen` : `No ${label}s chosen.`;
    box.querySelectorAll('[data-remove]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [k, idx] = btn.dataset.remove.split(':');
        lists[k].splice(Number(idx), 1);
        renderChipList(kind, containerId, countId, label);
      });
    });
  }

  function resultRow(ok, text, extra) {
    return `<div class="t13-row ${ok ? 'ok' : 'bad'}"><span>${ok ? 'Done' : 'Failed'}</span><span class="t13-name" title="${esc(text)}">${esc(text)}</span>${
      extra ? `<span class="hint">${esc(extra)}</span>` : ''
    }</div>`;
  }

  function showResult(boxId, html) {
    const box = $(boxId);
    if (box) box.innerHTML = html;
    box?.querySelectorAll('[data-reveal]').forEach((b) =>
      b.addEventListener('click', () => window.omnicast.reveal(b.dataset.reveal).catch(() => {}))
    );
  }
  const revealBtn = (p) => (p ? `<button class="btn ghost small" data-reveal="${esc(p)}">Show file</button>` : '');
  const failBlock = (msg) => `<div class="inspect-warn">${esc(msg || 'Something went wrong.')}</div>`;

  // =========================================================================
  // 1. folder batch convert
  // =========================================================================
  function wireFolder() {
    const targets = ['jpg', 'png', 'webp', 'avif', 'pdf', 'mp3', 'm4a', 'wav', 'mp4', 'mkv', 'gif', 'txt', 'csv', 'docx', 'xlsx'];
    const select = $('t13-folder-target');
    select.innerHTML = targets.map((t) => `<option value="${t}">${t.toUpperCase()}</option>`).join('');
    $('t13-folder-choose').addEventListener('click', async () => {
      const dir = await window.omnicast.pickFolder($('t13-folder-dir').value || state.info?.documentsDir).catch(() => null);
      if (dir) {
        $('t13-folder-dir').value = dir;
        $('t13-folder-hint').textContent = '';
      }
    });
    $('t13-folder-out-choose').addEventListener('click', async () => {
      const dir = await window.omnicast.pickFolder($('t13-folder-out').value || $('t13-folder-dir').value).catch(() => null);
      if (dir) $('t13-folder-out').value = dir;
    });
    $('t13-folder-scan').addEventListener('click', async () => {
      const dir = $('t13-folder-dir').value.trim();
      const target = $('t13-folder-target').value;
      const recursive = $('t13-folder-recursive').checked;
      const res = await T.folderScan({ dir, target, recursive, keepTree: $('t13-folder-keeptree').checked }).catch(plainCatch);
      if (!res.ok) {
        $('t13-folder-hint').textContent = res.error;
        return;
      }
      $('t13-folder-hint').textContent = `${res.files.length} file${res.files.length === 1 ? '' : 's'} can become ${target.toUpperCase()}${
        res.skipped.length ? `, ${res.skipped.length} left alone` : ''
      }.`;
    });
    $('t13-folder-cancel').addEventListener('click', cancelActive);
    $('t13-folder-run').addEventListener('click', async () => {
      const payload = {
        dir: $('t13-folder-dir').value.trim(),
        target: $('t13-folder-target').value,
        outputDir: $('t13-folder-out').value.trim(),
        recursive: $('t13-folder-recursive').checked,
        keepTree: $('t13-folder-keeptree').checked,
        skipExisting: $('t13-folder-skip').checked,
      };
      if (!payload.dir) {
        showResult('t13-folder-result', failBlock('Choose a folder first.'));
        return;
      }
      const res = await runLong('folder', 't13-folder-cancel', (runId) => T.folderRun({ ...payload, runId }));
      if (!res.ok && !res.files?.length) {
        showResult('t13-folder-result', failBlock(res.error));
        return;
      }
      const rows = (res.files || [])
        .map(
          (f) =>
            `<div class="t13-row ${f.ok ? 'ok' : 'bad'}"><span>${f.ok ? 'Done' : 'Failed'}</span><span class="t13-name" title="${esc(f.input)}">${esc(f.name)}</span><span class="hint" title="${esc(f.output || f.error || '')}">${esc(
              f.ok ? base(f.output) : f.error || ''
            )}</span>${f.ok ? revealBtn(f.output) : ''}</div>`
        )
        .join('');
      showResult(
        't13-folder-result',
        `<p class="hint">${res.summary?.done || 0} converted to ${esc(String(res.target || '').toUpperCase())} in ${esc(res.outputDir || '')}${
          res.skipped?.length ? `, ${res.skipped.length} skipped` : ''
        }.</p><div class="t13-list">${rows}</div>${res.cancelled ? failBlock('Stopped at your request.') : ''}`
      );
      notify('Folder batch finished', `${res.summary?.done || 0} file${res.summary?.done === 1 ? '' : 's'} converted.`, res.summary?.done ? 'ok' : 'bad');
      if (window.log) window.log('info', `Folder batch: ${res.summary?.done || 0} converted to ${res.target}.`);
    });
  }
  function openFolder() {
    $('t13-folder-recursive').checked = Boolean(S.folderBatchRecursive);
    $('t13-folder-keeptree').checked = Boolean(S.folderBatchKeepTree);
    $('t13-folder-hint').textContent = '';
    openModal('t13-folder-modal');
  }

  // =========================================================================
  // 2. Explorer / Finder menu
  // =========================================================================
  async function refreshContext() {
    const status = await T.contextStatus().catch(() => null);
    const el = $('t13-context-status');
    if (!status || !status.ok) {
      el.textContent = status?.error || 'The menu state could not be read.';
      return;
    }
    if (status.unsupported) {
      el.textContent = 'This menu entry is only available on Windows and macOS.';
      $('t13-context-install').disabled = true;
      $('t13-context-remove').disabled = true;
      return;
    }
    $('t13-context-install').disabled = false;
    $('t13-context-remove').disabled = false;
    el.textContent = status.registered
      ? 'The "Convert with Omnicast" entry is installed on this computer.'
      : 'The "Convert with Omnicast" entry is not installed yet.';
  }
  function wireContext() {
    $('t13-context-install').addEventListener('click', async () => {
      const res = await T.contextInstall({ enable: true }).catch(plainCatch);
      showResult('t13-context-result', res.ok ? resultRow(true, res.message || 'Menu entry added.') : failBlock(res.error));
      await refreshContext();
    });
    $('t13-context-remove').addEventListener('click', async () => {
      const res = await T.contextInstall({ enable: false }).catch(plainCatch);
      showResult('t13-context-result', res.ok ? resultRow(true, res.message || 'Menu entry removed.') : failBlock(res.error));
      await refreshContext();
    });
  }
  function openContext() {
    $('t13-context-result').innerHTML = '';
    refreshContext();
    openModal('t13-context-modal');
  }

  // incoming files from the context menu (app already running or just opened)
  const incoming = (paths) => {
    if (Array.isArray(paths) && paths.length && window.addPaths) {
      window.addPaths(paths);
      notify('Added from the menu', `${paths.length} item${paths.length === 1 ? '' : 's'} ready to convert.`, 'ok');
    }
  };
  T.onOpenFiles(incoming);

  // =========================================================================
  // 3. target size mode
  // =========================================================================
  function wireTarget() {
    $('t13-target-choose').addEventListener('click', async () => {
      const paths = await pickPaths();
      if (paths[0]) {
        $('t13-target-file').value = paths[0];
        $('t13-target-status').textContent = '';
        $('t13-target-result').innerHTML = '';
        const ext = extOf(paths[0]);
        if (['mp3', 'm4a', 'wav', 'flac', 'ogg'].includes(ext)) $('t13-target-format').value = ext === 'wav' ? 'wav' : ext === 'm4a' ? 'm4a' : 'mp3';
        else if (['mp4', 'mov', 'mkv', 'webm'].includes(ext)) $('t13-target-format').value = 'mp4';
        else if (ext === 'pdf') $('t13-target-format').value = 'pdf';
      }
    });
    $('t13-target-out-choose').addEventListener('click', async () => {
      const dir = await window.omnicast.pickFolder($('t13-target-out').value).catch(() => null);
      if (dir) $('t13-target-out').value = dir;
    });
    $('t13-target-estimate').addEventListener('click', async () => {
      const path = $('t13-target-file').value.trim();
      const targetMB = Number($('t13-target-size').value) || S.targetSizeMB;
      const format = $('t13-target-format').value;
      $('t13-target-status').textContent = 'Estimating…';
      const res = await T.targetEstimate({ path, targetMB, format }).catch(plainCatch);
      if (!res.ok) {
        $('t13-target-status').textContent = res.error;
        return;
      }
      $('t13-target-status').textContent = res.alreadyFits
        ? `Original is ${bytes(res.sourceBytes)}, already under the ${targetMB} MB target.`
        : `Estimated output: ${bytes(res.estimatedBytes)} (source ${bytes(res.sourceBytes)}, target ${targetMB} MB)${
            res.quality ? `, quality about ${res.quality}` : ''
          }${res.bitrateKbps ? `, ${res.bitrateKbps} kbps` : ''}${res.videoKbps ? `, video ${res.videoKbps} kbps` : ''}.`;
    });
    $('t13-target-cancel').addEventListener('click', cancelActive);
    $('t13-target-run').addEventListener('click', async () => {
      const payload = {
        path: $('t13-target-file').value.trim(),
        targetMB: Number($('t13-target-size').value) || S.targetSizeMB,
        format: $('t13-target-format').value,
        outputDir: $('t13-target-out').value.trim(),
      };
      if (!payload.path) {
        showResult('t13-target-result', failBlock('Choose a file first.'));
        return;
      }
      const res = await runLong('target', 't13-target-cancel', (runId) => T.targetRun({ ...payload, runId }));
      if (!res.ok) {
        showResult('t13-target-result', failBlock(res.error));
        return;
      }
      const verdict = res.withinTarget
        ? `Under the ${payload.targetMB} MB target.`
        : `Still over the ${payload.targetMB} MB target by ${bytes(res.actualBytes - res.targetBytes)}.`;
      showResult(
        't13-target-result',
        `<div class="t13-row ${res.withinTarget ? 'ok' : 'bad'}"><span>${res.withinTarget ? 'Done' : 'Over'}</span><span class="t13-name" title="${esc(base(res.output))}">${esc(base(res.output))}</span><span class="hint">${bytes(res.sourceBytes)} to ${bytes(res.actualBytes)}</span>${revealBtn(res.output)}</div><p class="hint">${esc(verdict)} ${esc(res.note || '')}</p>`
      );
      notify('Target size finished', `${base(res.output)}: ${bytes(res.actualBytes)}`, res.withinTarget ? 'ok' : 'bad');
    });
  }
  function openTarget() {
    $('t13-target-size').value = String(S.targetSizeMB);
    $('t13-target-format').value = S.targetSizeFormat;
    $('t13-target-status').textContent = '';
    $('t13-target-result').innerHTML = '';
    openModal('t13-target-modal');
  }

  // =========================================================================
  // 4. paste to convert
  // =========================================================================
  async function pasteNow() {
    const payload = {
      format: $('t13-paste-format').value,
      outputDir: $('t13-paste-out').value.trim(),
      stripMetadata: $('t13-paste-strip').checked,
      quality: 92,
    };
    $('t13-paste-status').textContent = 'Reading the clipboard…';
    const res = await T.paste(payload).catch(plainCatch);
    if (!res.ok) {
      $('t13-paste-status').textContent = res.error;
      showResult('t13-paste-result', '');
      return;
    }
    $('t13-paste-status').textContent = `Saved ${bytes(res.size)}.`;
    const preview = await T.imageRead(res.output).catch(() => null);
    showResult(
      't13-paste-result',
      `${preview?.ok ? `<img class="t13-preview" alt="Converted clipboard image" src="${preview.dataUrl}" />` : ''}<div class="t13-row ok"><span>Done</span><span class="t13-name" title="${esc(res.output)}">${esc(res.output)}</span>${revealBtn(res.output)}</div>`
    );
    notify('Pasted and converted', base(res.output), 'ok');
  }
  function wirePaste() {
    $('t13-paste-out-choose').addEventListener('click', async () => {
      const dir = await window.omnicast.pickFolder($('t13-paste-out').value || state.info?.picturesDir).catch(() => null);
      if (dir) $('t13-paste-out').value = dir;
    });
    $('t13-paste-go').addEventListener('click', pasteNow);
    document.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
      if (String(e.key).toLowerCase() !== 'v') return;
      const tag = (document.activeElement?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      e.preventDefault();
      if ($('t13-paste-modal').classList.contains('hidden')) openPaste();
      setTimeout(pasteNow, 30);
    });
  }
  function openPaste() {
    $('t13-paste-format').value = S.pasteFormat;
    $('t13-paste-strip').checked = Boolean(S.pasteStripMeta);
    $('t13-paste-status').textContent = '';
    $('t13-paste-result').innerHTML = '';
    openModal('t13-paste-modal');
  }

  // =========================================================================
  // 5. merge and split
  // =========================================================================
  function showMergeSub() {
    const mode = $('t13-merge-mode').value;
    document.querySelectorAll('#t13-merge-modal .t13-sub').forEach((el) => el.classList.toggle('hidden', el.dataset.t13Sub !== mode));
  }
  function renderMergeList() {
    renderChipList('merge', 't13-merge-files', 't13-merge-count', 'file');
  }
  function wireMerge() {
    $('t13-merge-mode').addEventListener('change', showMergeSub);
    $('t13-merge-extract').addEventListener('change', () => {
      $('t13-merge-pdf-run').textContent = $('t13-merge-extract').checked ? 'Extract pages' : 'Split PDF';
    });
    $('t13-merge-add').addEventListener('click', async () => {
      const paths = await pickPaths();
      lists.merge = [...new Set([...lists.merge, ...paths])];
      renderMergeList();
    });
    $('t13-merge-clear').addEventListener('click', () => {
      lists.merge = [];
      renderMergeList();
    });
    $('t13-merge-save').addEventListener('click', async () => {
      const out = await window.omnicast
        .pickSave({
          title: 'Save joined file',
          defaultPath: (state.info?.documentsDir || '') + (state.info?.documentsDir?.includes('\\') ? '\\' : '/') + 'joined.pdf',
          filters: [
            { name: 'PDF', extensions: ['pdf'] },
            { name: 'PNG image', extensions: ['png'] },
            { name: 'JPEG image', extensions: ['jpg', 'jpeg'] },
            { name: 'WebP image', extensions: ['webp'] },
          ],
        })
        .catch(() => null);
      if (out) $('t13-merge-out').value = out;
    });
    $('t13-merge-cancel').addEventListener('click', cancelActive);
    $('t13-merge-run').addEventListener('click', async () => {
      const payload = {
        paths: lists.merge,
        output: $('t13-merge-out').value.trim(),
        direction: $('t13-merge-direction').value,
        columns: Number($('t13-merge-cols').value) || 2,
        gap: Number($('t13-merge-gap').value) || 0,
      };
      if (lists.merge.length < 2) {
        showResult('t13-merge-result', failBlock('Add at least two files to join.'));
        return;
      }
      if (!payload.output) {
        showResult('t13-merge-result', failBlock('Choose where to save the joined file.'));
        return;
      }
      const isImage = ['png', 'jpg', 'jpeg', 'webp'].includes(extOf(payload.output));
      const res = isImage
        ? await T.imageMerge(payload).catch(plainCatch)
        : await runLong('merge', 't13-merge-cancel', (runId) => T.mergeFiles({ ...payload, runId }));
      if (!res.ok) {
        showResult('t13-merge-result', failBlock(res.error));
        return;
      }
      const detail = isImage ? `${res.width}x${res.height} from ${res.inputs} images` : `${res.pages} pages from ${res.inputs} files${res.failed?.length ? `, ${res.failed.length} skipped` : ''}`;
      showResult(
        't13-merge-result',
        `<div class="t13-row ok"><span>Done</span><span class="t13-name" title="${esc(res.output)}">${esc(res.output)}</span><span class="hint">${esc(detail)}</span>${revealBtn(res.output)}</div>${
          res.failed?.length ? `<div class="t13-list">${res.failed.map((f) => resultRow(false, base(f.path || f.input || ''), f.error)).join('')}</div>` : ''
        }`
      );
    });

    // PDF split / extract
    $('t13-merge-pdf-choose').addEventListener('click', async () => {
      const paths = await pickPaths();
      const p = paths.find((x) => extOf(x) === 'pdf');
      if (p) $('t13-merge-pdf').value = p;
    });
    $('t13-merge-pdf-out-choose').addEventListener('click', async () => {
      const dir = await window.omnicast.pickFolder($('t13-merge-pdf-out').value).catch(() => null);
      if (dir) $('t13-merge-pdf-out').value = dir;
    });
    $('t13-merge-pdf-run').addEventListener('click', async () => {
      const file = $('t13-merge-pdf').value.trim();
      if (!file) {
        showResult('t13-merge-result', failBlock('Choose a PDF first.'));
        return;
      }
      const dir = $('t13-merge-pdf-out').value.trim() || file.replace(/[\\/][^\\/]*$/, '');
      const ranges = $('t13-merge-range').value.trim();
      if ($('t13-merge-extract').checked) {
        const out = joinPath(dir, `${base(file).replace(/\.pdf$/i, '')}${ranges ? `-pages` : '-all'}.pdf`);
        const res = await bridge.pdfExtract({ path: file, output: out, range: ranges }).catch(plainCatch);
        showResult('t13-merge-result', res.ok ? `<div class="t13-row ok"><span>Done</span><span class="t13-name" title="${esc(res.output)}">${esc(res.output)}</span><span class="hint">${res.pages} pages</span>${revealBtn(res.output)}</div>` : failBlock(res.error));
      } else {
        const res = await bridge.pdfSplit({ path: file, outputDir: dir, ranges }).catch(plainCatch);
        showResult(
          't13-merge-result',
          res.ok
            ? `<p class="hint">${res.written.length} file${res.written.length === 1 ? '' : 's'} written to ${esc(dir)}.</p><div class="t13-list">${res.written.map((w) => resultRow(true, base(w.path), `${w.pages} page${w.pages === 1 ? '' : 's'}`)).join('')}</div>`
            : failBlock(res.error)
        );
      }
    });

    // Image split
    $('t13-merge-img-choose').addEventListener('click', async () => {
      const paths = await pickPaths();
      if (paths[0]) $('t13-merge-img').value = paths[0];
    });
    $('t13-merge-img-out-choose').addEventListener('click', async () => {
      const dir = await window.omnicast.pickFolder($('t13-merge-img-out').value).catch(() => null);
      if (dir) $('t13-merge-img-out').value = dir;
    });
    $('t13-merge-img-run').addEventListener('click', async () => {
      const file = $('t13-merge-img').value.trim();
      if (!file) {
        showResult('t13-merge-result', failBlock('Choose an image first.'));
        return;
      }
      const dir = $('t13-merge-img-out').value.trim() || file.replace(/[\\/][^\\/]*$/, '');
      const res = await T.imageSplit({ path: file, outputDir: dir, rows: Number($('t13-merge-rows').value) || 2, cols: Number($('t13-merge-cols2').value) || 2 }).catch(plainCatch);
      showResult(
        't13-merge-result',
        res.ok
          ? `<p class="hint">${res.written.length} parts written to ${esc(dir)}.</p><div class="t13-list">${res.written.map((w) => resultRow(true, base(w.path), `${w.width}x${w.height}`)).join('')}</div>`
          : failBlock(res.error)
      );
    });
  }
  function openMerge() {
    showMergeSub();
    renderMergeList();
    $('t13-merge-result').innerHTML = '';
    openModal('t13-merge-modal');
  }

  // =========================================================================
  // 6. screen recorder
  // =========================================================================
  const rec = { recorder: null, stream: null, chunks: [], blob: null, path: '', timer: null, startedAt: 0 };

  async function loadRecSources() {
    const select = $('t13-rec-source');
    select.innerHTML = '<option value="">Loading sources…</option>';
    const res = await T.screenSources().catch(() => ({ ok: false, error: 'Screen sources could not be read.' }));
    if (!res.ok || !res.sources?.length) {
      select.innerHTML = `<option value="">${esc(res.error || 'No screen or window found.')}</option>`;
      return;
    }
    select.innerHTML = res.sources.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
  }

  function stopRecorderUI() {
    $('t13-rec-start').classList.remove('hidden');
    $('t13-rec-stop').classList.add('hidden');
    if (rec.timer) {
      clearInterval(rec.timer);
      rec.timer = null;
    }
  }

  async function startRecording() {
    if (rec.recorder) return;
    const id = $('t13-rec-source').value;
    if (!id) {
      $('t13-rec-status').textContent = 'Choose a screen or window first.';
      return;
    }
    try {
      await T.selectSource(id).catch(() => {});
      $('t13-rec-status').textContent = 'Waiting for the screen…';
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            mandatory: {
              chromeMediaSource: 'desktop',
              chromeMediaSourceId: id,
              maxFrameRate: Number(S.recorderFps) || 30,
            },
          },
        });
      } catch {
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      }
      rec.stream = stream;
      rec.chunks = [];
      const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((m) => window.MediaRecorder?.isTypeSupported?.(m)) || '';
      rec.recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      rec.recorder.ondataavailable = (e) => {
        if (e.data && e.data.size) rec.chunks.push(e.data);
      };
      rec.recorder.onstop = async () => {
        try {
          rec.stream?.getTracks().forEach((t) => t.stop());
          const blob = new Blob(rec.chunks, { type: mime || 'video/webm' });
          rec.blob = blob;
          const buf = new Uint8Array(await blob.arrayBuffer());
          const saved = await T.recordSave({ bytes: buf });
          if (!saved.ok) {
            $('t13-rec-status').textContent = saved.error;
            return;
          }
          rec.path = saved.path;
          const url = URL.createObjectURL(blob);
          const video = $('t13-rec-preview');
          video.src = url;
          video.classList.remove('hidden');
          video.onloadedmetadata = () => {
            const d = Number.isFinite(video.duration) ? video.duration : 0;
            $('t13-rec-trim-start').value = '0';
            $('t13-rec-trim-end').value = d ? d.toFixed(2) : '0';
            $('t13-rec-status').textContent = `Recorded ${d ? `${d.toFixed(1)}s, ` : ''}${bytes(saved.size)}. Trim if you like, then export.`;
          };
          showResult('t13-rec-result', '');
        } catch (err) {
          window.omnicast?.reportError?.({ message: `Recording save failed: ${(err && err.message) || err}` })?.catch?.(() => {});
          $('t13-rec-status').textContent = 'The recording could not be saved. Try recording again.';
        }
      };
      rec.recorder.start(500);
      rec.startedAt = Date.now();
      rec.timer = setInterval(() => {
        const s = ((Date.now() - rec.startedAt) / 1000).toFixed(1);
        $('t13-rec-status').textContent = `Recording… ${s}s`;
      }, 200);
      $('t13-rec-start').classList.add('hidden');
      $('t13-rec-stop').classList.remove('hidden');
      $('t13-rec-status').textContent = 'Recording…';
    } catch (err) {
      rec.recorder = null;
      window.omnicast?.reportError?.({ message: `Recording start failed: ${(err && err.message) || err}` })?.catch?.(() => {});
      $('t13-rec-status').textContent = 'Recording could not start. Check the screen recording permission, then try again.';
    }
  }

  function stopRecording() {
    if (!rec.recorder) return;
    const r = rec.recorder;
    rec.recorder = null;
    try {
      r.stop();
    } catch {
      /* already stopped */
    }
    stopRecorderUI();
    $('t13-rec-status').textContent = 'Saving the recording…';
  }

  async function exportRecording(format) {
    if (!rec.path) {
      $('t13-rec-result').innerHTML = failBlock('Record something first.');
      return;
    }
    const dir = $('t13-rec-out').value.trim() || state.info?.videosDir || state.info?.downloadsDir || '';
    const output = dir ? joinPath(dir, `recording-${stamp()}.${format}`) : '';
    const payload = {
      path: rec.path,
      output,
      format,
      trimStart: Number($('t13-rec-trim-start').value) || 0,
      trimEnd: Number($('t13-rec-trim-end').value) || 0,
      gifWidth: Number($('t13-rec-gif-width').value) || S.recorderGifWidth,
      gifFps: Number($('t13-rec-gif-fps').value) || S.recorderGifFps,
    };
    const res = await runLong('rec', 't13-rec-cancel', (runId) => T.recordExport({ ...payload, runId }));
    if (!res.ok) {
      showResult('t13-rec-result', failBlock(res.error));
      return;
    }
    showResult(
      't13-rec-result',
      `<div class="t13-row ok"><span>Done</span><span class="t13-name" title="${esc(res.output)}">${esc(res.output)}</span><span class="hint">${esc(format.toUpperCase())} ${bytes(res.size)}</span>${revealBtn(res.output)}</div>`
    );
    notify('Recording exported', base(res.output), 'ok');
  }

  function wireRecord() {
    $('t13-rec-refresh').addEventListener('click', loadRecSources);
    $('t13-rec-out-choose').addEventListener('click', async () => {
      const dir = await window.omnicast.pickFolder($('t13-rec-out').value || state.info?.videosDir).catch(() => null);
      if (dir) $('t13-rec-out').value = dir;
    });
    $('t13-rec-start').addEventListener('click', startRecording);
    $('t13-rec-stop').addEventListener('click', stopRecording);
    $('t13-rec-cancel').addEventListener('click', cancelActive);
    $('t13-rec-mp4').addEventListener('click', () => exportRecording('mp4'));
    $('t13-rec-gif').addEventListener('click', () => exportRecording('gif'));
  }
  function openRecord() {
    $('t13-rec-gif-width').value = String(S.recorderGifWidth);
    $('t13-rec-gif-fps').value = String(S.recorderGifFps);
    $('t13-rec-result').innerHTML = '';
    $('t13-rec-status').textContent = '';
    loadRecSources();
    openModal('t13-record-modal');
  }

  // =========================================================================
  // 7. audio studio
  // =========================================================================
  function renderAudioList() {
    renderChipList('audio', 't13-audio-files', 't13-audio-count', 'file');
  }
  function wireAudio() {
    $('t13-audio-add').addEventListener('click', async () => {
      const paths = await pickPaths();
      lists.audio = [...new Set([...lists.audio, ...paths])];
      renderAudioList();
    });
    $('t13-audio-clear').addEventListener('click', () => {
      lists.audio = [];
      renderAudioList();
    });
    $('t13-audio-out-choose').addEventListener('click', async () => {
      const dir = await window.omnicast.pickFolder($('t13-audio-out').value).catch(() => null);
      if (dir) $('t13-audio-out').value = dir;
    });
    $('t13-audio-cancel').addEventListener('click', cancelActive);
    $('t13-audio-run').addEventListener('click', async () => {
      const payload = {
        mode: $('t13-audio-mode').value,
        paths: lists.audio,
        format: $('t13-audio-format').value,
        start: Number($('t13-audio-start').value) || 0,
        end: Number($('t13-audio-end').value) || 0,
        normalize: $('t13-audio-normalize').checked,
        lufs: Number($('t13-audio-lufs').value) || S.audioLufs,
        pitch: Number($('t13-audio-pitch').value) || 0,
        tempo: Number($('t13-audio-tempo').value) || 1,
        outputDir: $('t13-audio-out').value.trim(),
      };
      if (!lists.audio.length) {
        showResult('t13-audio-result', failBlock('Add at least one audio or video file.'));
        return;
      }
      const res = await runLong('audio', 't13-audio-cancel', (runId) => T.audio({ ...payload, runId }));
      if (!res.ok) {
        showResult('t13-audio-result', failBlock(res.error));
        return;
      }
      const rows = res.done
        ? res.done.map((d) => `<div class="t13-row ok"><span>Done</span><span class="t13-name" title="${esc(base(d.output))}">${esc(base(d.output))}</span><span class="hint">${bytes(d.size)}</span>${revealBtn(d.output)}</div>`).join('')
        : `<div class="t13-row ok"><span>Done</span><span class="t13-name" title="${esc(base(res.output))}">${esc(base(res.output))}</span><span class="hint">${bytes(res.size)}</span>${revealBtn(res.output)}</div>`;
      showResult('t13-audio-result', `<div class="t13-list">${rows}</div>`);
      notify('Audio studio finished', res.done ? `${res.done.length} files written.` : base(res.output), 'ok');
    });
  }
  function openAudio() {
    $('t13-audio-format').value = S.audioFormat;
    $('t13-audio-lufs').value = String(S.audioLufs);
    if ($('t13-audio-pitch')) $('t13-audio-pitch').value = '0';
    if ($('t13-audio-tempo')) $('t13-audio-tempo').value = '1';
    renderAudioList();
    $('t13-audio-result').innerHTML = '';
    openModal('t13-audio-modal');
  }

  // =========================================================================
  // 8. archive manager
  // =========================================================================
  function renderArchiveList() {
    renderChipList('archive', 't13-arch-paths', 't13-arch-count', 'item');
  }
  function wireArchive() {
    $('t13-arch-add-files').addEventListener('click', async () => {
      const paths = await pickPaths();
      lists.archive = [...new Set([...lists.archive, ...paths])];
      renderArchiveList();
    });
    $('t13-arch-add-folder').addEventListener('click', async () => {
      const dir = await window.omnicast.pickInputFolder().catch(() => null);
      if (dir) {
        lists.archive = [...new Set([...lists.archive, dir])];
        renderArchiveList();
      }
    });
    $('t13-arch-clear').addEventListener('click', () => {
      lists.archive = [];
      renderArchiveList();
    });
    $('t13-arch-format').addEventListener('change', () => {
      const out = $('t13-arch-out');
      if (out.value) out.value = out.value.replace(/\.(zip|7z)$/i, `.${$('t13-arch-format').value}`);
    });
    $('t13-arch-out-choose').addEventListener('click', async () => {
      const format = $('t13-arch-format').value;
      const out = await window.omnicast
        .pickSave({
          title: 'Save archive',
          defaultPath: (state.info?.documentsDir || '') + (state.info?.documentsDir?.includes('\\') ? '\\' : '/') + `archive.${format}`,
          filters: [{ name: format.toUpperCase(), extensions: [format] }],
        })
        .catch(() => null);
      if (out) $('t13-arch-out').value = out;
    });
    $('t13-arch-cancel').addEventListener('click', cancelActive);
    $('t13-arch-create').addEventListener('click', async () => {
      const format = $('t13-arch-format').value;
      let output = $('t13-arch-out').value.trim();
      if (!output) output = joinPath(state.info?.documentsDir || '.', `archive-${stamp()}.${format}`);
      const payload = { paths: lists.archive, output, format, password: $('t13-arch-pass-create').value };
      if (!lists.archive.length) {
        showResult('t13-arch-result', failBlock('Add at least one file or folder to pack.'));
        return;
      }
      const res = await runLong('arch', 't13-arch-cancel', (runId) => T.packArchive({ ...payload, runId }));
      if (!res.ok) {
        showResult('t13-arch-result', failBlock(res.error));
        return;
      }
      showResult(
        't13-arch-result',
        `<div class="t13-row ok"><span>Done</span><span class="t13-name" title="${esc(res.output)}">${esc(res.output)}</span><span class="hint">${esc(String(res.format).toUpperCase())} ${bytes(res.size)}${res.encrypted ? ', password protected' : ''}</span>${revealBtn(res.output)}</div>`
      );
      $('t13-arch-file').value = res.output;
    });

    $('t13-arch-file-choose').addEventListener('click', async () => {
      const paths = await pickPaths();
      if (paths[0]) $('t13-arch-file').value = paths[0];
    });
    $('t13-arch-extract-choose').addEventListener('click', async () => {
      const dir = await window.omnicast.pickFolder($('t13-arch-extract-to').value).catch(() => null);
      if (dir) $('t13-arch-extract-to').value = dir;
    });
    $('t13-arch-list').addEventListener('click', async () => {
      const file = $('t13-arch-file').value.trim();
      const password = $('t13-arch-pass-open').value;
      $('t13-arch-status').textContent = 'Reading the archive…';
      const res = await T.archiveList({ path: file, password }).catch(plainCatch);
      if (!res.ok) {
        $('t13-arch-status').textContent = res.error;
        showResult('t13-arch-result', failBlock(res.error));
        return;
      }
      $('t13-arch-status').textContent = `${res.format.toUpperCase()}, ${res.count} file${res.count === 1 ? '' : 's'}${res.encrypted ? ', encrypted' : ''}.`;
      const rows = res.entries
        .slice(0, 200)
        .map(
          (e) =>
            `<div class="t13-row"><span>${e.dir ? 'Folder' : bytes(e.size)}</span><span class="t13-name" title="${esc(e.path)}">${esc(e.path)}</span>${e.encrypted ? '<span class="hint">locked</span>' : ''}</div>`
        )
        .join('');
      showResult(
        't13-arch-result',
        `<div class="t13-list">${rows}</div>${res.entries.length > 200 ? `<p class="hint">Showing the first 200 of ${res.entries.length} entries.</p>` : ''}`
      );
    });
    $('t13-arch-extract').addEventListener('click', async () => {
      const file = $('t13-arch-file').value.trim();
      const payload = { path: file, outputDir: $('t13-arch-extract-to').value.trim(), password: $('t13-arch-pass-open').value };
      if (!file) {
        showResult('t13-arch-result', failBlock('Choose an archive first.'));
        return;
      }
      const res = await runLong('arch', 't13-arch-cancel', (runId) => T.archiveExtract({ ...payload, runId }));
      if (!res.ok) {
        showResult('t13-arch-result', failBlock(res.error));
        return;
      }
      showResult(
        't13-arch-result',
        `<div class="t13-row ok"><span>Done</span><span class="t13-name" title="${esc(res.outputDir)}">${esc(res.outputDir)}</span><span class="hint">${res.extracted} file${res.extracted === 1 ? '' : 's'} extracted</span><button class="btn ghost small" data-reveal="${esc(res.outputDir)}">Show folder</button></div>`
      );
      notify('Archive extracted', `${res.extracted} files`, 'ok');
    });
  }
  function openArchive() {
    $('t13-arch-format').value = S.archiveFormat;
    $('t13-arch-extract-to').placeholder = S.archiveExtractBeside ? 'A folder beside the archive' : 'Choose a folder';
    renderArchiveList();
    $('t13-arch-result').innerHTML = '';
    $('t13-arch-status').textContent = '';
    openModal('t13-archive-modal');
  }

  // =========================================================================
  // 9. PDF editor
  // =========================================================================
  const pdf = { path: '', info: null, order: [], rotations: {}, drawn: false };

  function renderPdfPages() {
    const box = $('t13-pdfedit-pages');
    box.innerHTML = pdf.order
      .map((original, pos) => {
        const p = pdf.info.pages[original];
        const rot = pdf.rotations[original] || 0;
        return `<div class="t13-row"><span>${pos + 1}.</span><span class="t13-name" title="Page ${original + 1} (${p.width}x${p.height})${rot ? `, turned ${rot}°` : ''}">Page ${original + 1} (${p.width}x${p.height})${rot ? `, turned ${rot}°` : ''}</span>
          <button class="btn ghost small" data-pdf-up="${pos}" ${pos === 0 ? 'disabled' : ''} title="Move earlier">↑</button>
          <button class="btn ghost small" data-pdf-down="${pos}" ${pos === pdf.order.length - 1 ? 'disabled' : ''} title="Move later">↓</button>
          <button class="btn ghost small" data-pdf-rot="${original}" title="Turn 90 degrees">↻</button>
          <button class="btn ghost small" data-pdf-del="${pos}" title="Delete page">✕</button></div>`;
      })
      .join('');
    box.querySelectorAll('[data-pdf-up]').forEach((b) =>
      b.addEventListener('click', () => {
        const i = Number(b.dataset.pdfUp);
        if (i > 0) [pdf.order[i - 1], pdf.order[i]] = [pdf.order[i], pdf.order[i - 1]];
        renderPdfPages();
      })
    );
    box.querySelectorAll('[data-pdf-down]').forEach((b) =>
      b.addEventListener('click', () => {
        const i = Number(b.dataset.pdfDown);
        if (i < pdf.order.length - 1) [pdf.order[i + 1], pdf.order[i]] = [pdf.order[i], pdf.order[i + 1]];
        renderPdfPages();
      })
    );
    box.querySelectorAll('[data-pdf-rot]').forEach((b) =>
      b.addEventListener('click', () => {
        const idx = Number(b.dataset.pdfRot);
        pdf.rotations[idx] = ((Number(pdf.rotations[idx]) || 0) + 90) % 360;
        renderPdfPages();
      })
    );
    box.querySelectorAll('[data-pdf-del]').forEach((b) =>
      b.addEventListener('click', () => {
        const pos = Number(b.dataset.pdfDel);
        if (pdf.order.length <= 1) {
          notify('Keep one page', 'A PDF needs at least one page.', 'bad');
          return;
        }
        pdf.order.splice(pos, 1);
        renderPdfPages();
      })
    );
    const select = $('t13-pdfedit-sig-page');
    const current = select.value;
    select.innerHTML = pdf.order.map((_o, pos) => `<option value="${pos}">Output page ${pos + 1}</option>`).join('');
    if (current && Number(current) < pdf.order.length) select.value = current;
  }

  async function loadPdfForEditor(file) {
    if (!file) return;
    const info = await T.pdfInfo({ path: file }).catch(plainCatch);
    if (!info.ok) {
      $('t13-pdfedit-info').textContent = info.error;
      return;
    }
    pdf.path = file;
    pdf.info = info;
    pdf.order = info.pages.map((p) => p.index);
    pdf.rotations = {};
    $('t13-pdfedit-info').textContent = `${base(file)}: ${info.pages.length} page${info.pages.length === 1 ? '' : 's'}, ${info.fields.length} form field${info.fields.length === 1 ? '' : 's'}, ${bytes(info.size)}.`;
    renderPdfPages();
    const formBox = $('t13-pdfedit-forms');
    if (!info.fields.length) {
      formBox.innerHTML = '<span class="hint">This PDF has no form fields.</span>';
    } else {
      formBox.innerHTML = info.fields
        .map((f, i) => {
          if (/Checkbox/i.test(f.kind) || f.value === 'true' || f.value === 'false') {
            return `<div class="settings-row"><label for="t13-pdff-${i}">${esc(f.name)}</label><input class="input" type="checkbox" id="t13-pdff-${i}" data-pdff="${esc(f.name)}" data-kind="check" ${f.value === 'true' ? 'checked' : ''} /></div>`;
          }
          return `<div class="settings-row"><label for="t13-pdff-${i}">${esc(f.name)}</label><input class="input" type="text" id="t13-pdff-${i}" data-pdff="${esc(f.name)}" data-kind="text" value="${esc(f.value)}" /></div>`;
        })
        .join('');
    }
    $('t13-pdfedit-result').innerHTML = '';
  }

  function wirePdfEditor() {
    $('t13-pdfedit-choose').addEventListener('click', async () => {
      const paths = await pickPaths();
      const file = paths.find((p) => extOf(p) === 'pdf') || paths[0];
      if (file) {
        $('t13-pdfedit-file').value = file;
        await loadPdfForEditor(file);
      }
    });
    $('t13-pdfedit-file').addEventListener('change', () => loadPdfForEditor($('t13-pdfedit-file').value.trim()));

    // signature canvas
    const canvas = $('t13-pdfedit-sig-canvas');
    const ctx = canvas.getContext('2d');
    const clearSigCanvas = () => {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.strokeStyle = '#101828';
      ctx.lineWidth = 2.2;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      pdf.drawn = false;
      ctx.beginPath();
    };
    clearSigCanvas();
    let drawing = false;
    let last = null;
    const point = (e) => {
      const r = canvas.getBoundingClientRect();
      const scaleX = r.width ? canvas.width / r.width : 1;
      const scaleY = r.height ? canvas.height / r.height : 1;
      return { x: (e.clientX - r.left) * scaleX, y: (e.clientY - r.top) * scaleY };
    };
    canvas.addEventListener('pointerdown', (e) => {
      drawing = true;
      pdf.drawn = true;
      last = point(e);
      canvas.setPointerCapture?.(e.pointerId);
      ctx.beginPath();
      ctx.moveTo(last.x, last.y);
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!drawing) return;
      const p = point(e);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      last = p;
    });
    const endDraw = () => {
      drawing = false;
      last = null;
    };
    canvas.addEventListener('pointerup', endDraw);
    canvas.addEventListener('pointercancel', endDraw);
    $('t13-pdfedit-sig-clear').addEventListener('click', clearSigCanvas);
    $('t13-pdfedit-save').addEventListener('click', async () => {
      if (!pdf.path) {
        showResult('t13-pdfedit-result', failBlock('Choose a PDF first.'));
        return;
      }
      const forms = {};
      $('t13-pdfedit-forms')
        .querySelectorAll('[data-pdff]')
        .forEach((el) => {
          forms[el.dataset.pdff] = el.dataset.kind === 'check' ? el.checked : el.value;
        });
      const signatures = [];
      const typed = $('t13-pdfedit-sig-text').value.trim();
      if (pdf.drawn) {
        signatures.push({
          page: Number($('t13-pdfedit-sig-page').value) || 0,
          dataUrl: canvas.toDataURL('image/png'),
          xPct: Number($('t13-pdfedit-sig-x').value) || 0,
          yPct: Number($('t13-pdfedit-sig-y').value) || 0,
          widthPct: Number($('t13-pdfedit-sig-w').value) || 30,
          heightPct: Number($('t13-pdfedit-sig-h').value) || 12,
        });
      } else if (typed) {
        signatures.push({
          page: Number($('t13-pdfedit-sig-page').value) || 0,
          text: typed,
          xPct: Number($('t13-pdfedit-sig-x').value) || 0,
          yPct: Number($('t13-pdfedit-sig-y').value) || 0,
          widthPct: Number($('t13-pdfedit-sig-w').value) || 30,
          heightPct: Number($('t13-pdfedit-sig-h').value) || 12,
        });
      }
      const payload = {
        path: pdf.path,
        order: [...pdf.order],
        rotations: { ...pdf.rotations },
        forms,
        signatures,
        overwrite: $('t13-pdfedit-overwrite').checked,
      };
      const res = await T.pdfSave(payload).catch(plainCatch);
      if (!res.ok) {
        showResult('t13-pdfedit-result', failBlock(res.error));
        return;
      }
      const bits = [`${res.pages} pages`, res.forms.length ? `${res.forms.length} form field${res.forms.length === 1 ? '' : 's'} filled` : '', res.signatures ? `${res.signatures} signature${res.signatures === 1 ? '' : 's'}` : ''].filter(Boolean);
      showResult(
        't13-pdfedit-result',
        `<div class="t13-row ok"><span>${res.overwritten ? 'Saved' : 'Saved as new'}</span><span class="t13-name" title="${esc(res.output)}">${esc(res.output)}</span><span class="hint">${esc(bits.join(', '))}</span>${revealBtn(res.output)}</div>`
      );
      notify('PDF saved', res.output, 'ok');
      if (res.overwritten) await loadPdfForEditor(pdf.path);
    });
  }
  function openPdfEditor() {
    $('t13-pdfedit-result').innerHTML = '';
    renderPdfPages();
    openModal('t13-pdfedit-modal');
  }

  // =========================================================================
  // 10. image editor
  // =========================================================================
  const im = { path: '', info: null, el: null, annotations: [], rotate: 0, drag: null, display: { w: 520, h: 340 } };

  function imgFinalDims() {
    const info = im.info;
    if (!info) return { w: 1, h: 1, crop: null, rotW: 1, rotH: 1 };
    const cl = Math.max(0, Number($('t13-img-crop-l').value) || 0);
    const ct = Math.max(0, Number($('t13-img-crop-t').value) || 0);
    const cwRaw = Number($('t13-img-crop-w').value) || info.width;
    const chRaw = Number($('t13-img-crop-h').value) || info.height;
    const cw = Math.max(1, Math.min(info.width - cl, Math.round(cwRaw)));
    const ch = Math.max(1, Math.min(info.height - ct, Math.round(chRaw)));
    const rot = ((im.rotate % 360) + 360) % 360;
    const rotW = rot % 180 ? ch : cw;
    const rotH = rot % 180 ? cw : ch;
    const rw = Math.round(Number($('t13-img-rw').value) || 0);
    const rh = Math.round(Number($('t13-img-rh').value) || 0);
    let w = rotW;
    let h = rotH;
    if (rw || rh) {
      const scale = Math.min(rw ? rw / rotW : Infinity, rh ? rh / rotH : Infinity);
      if (Number.isFinite(scale) && scale > 0) {
        w = Math.max(1, Math.round(rotW * scale));
        h = Math.max(1, Math.round(rotH * scale));
      }
    }
    return { w, h, crop: { left: cl, top: ct, width: cw, height: ch }, rotW, rotH };
  }

  function drawAnnotation(ctx, a, width, height) {
    const size = Math.max(1, Number(a.size) || 4);
    ctx.strokeStyle = a.color || '#ff3b30';
    ctx.fillStyle = a.color || '#ff3b30';
    ctx.lineWidth = size;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (a.type === 'pen') {
      ctx.beginPath();
      a.points.forEach((p, i) => (i ? ctx.lineTo(p.x * width, p.y * height) : ctx.moveTo(p.x * width, p.y * height)));
      ctx.stroke();
    } else if (a.type === 'rect') {
      ctx.strokeRect(Math.min(a.x1, a.x2) * width, Math.min(a.y1, a.y2) * height, Math.abs(a.x2 - a.x1) * width, Math.abs(a.y2 - a.y1) * height);
    } else if (a.type === 'arrow') {
      const x1 = a.x1 * width;
      const y1 = a.y1 * height;
      const x2 = a.x2 * width;
      const y2 = a.y2 * height;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      const ang = Math.atan2(y2 - y1, x2 - x1);
      const head = Math.max(10, size * 4);
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - head * Math.cos(ang - Math.PI / 6), y2 - head * Math.sin(ang - Math.PI / 6));
      ctx.lineTo(x2 - head * Math.cos(ang + Math.PI / 6), y2 - head * Math.sin(ang + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
    } else if (a.type === 'text') {
      const fontSize = Math.max(12, size * 5);
      ctx.font = `600 ${fontSize}px 'Segoe UI', Helvetica, Arial, sans-serif`;
      ctx.textBaseline = 'alphabetic';
      ctx.lineWidth = 2;
      ctx.strokeStyle = 'rgba(0,0,0,0.45)';
      ctx.strokeText(a.text || '', a.x * width, a.y * height);
      ctx.fillStyle = a.color || '#ff3b30';
      ctx.fillText(a.text || '', a.x * width, a.y * height);
    }
  }

  function renderImagePreview() {
    const canvas = $('t13-img-canvas');
    const ctx = canvas.getContext('2d');
    if (!im.el || !im.info) {
      canvas.width = 520;
      canvas.height = 340;
      ctx.clearRect(0, 0, 520, 340);
      return;
    }
    const dims = imgFinalDims();
    const scale = Math.min(520 / dims.w, 340 / dims.h, 1);
    const cw = Math.max(1, Math.round(dims.w * scale));
    const ch = Math.max(1, Math.round(dims.h * scale));
    canvas.width = cw;
    canvas.height = ch;
    canvas.style.width = '100%';
    canvas.style.height = 'auto';
    ctx.clearRect(0, 0, cw, ch);
    ctx.save();
    ctx.translate(cw / 2, ch / 2);
    ctx.rotate((im.rotate * Math.PI) / 180);
    const c = dims.crop;
    const s = cw / dims.rotW;
    const dw = (im.rotate % 180 ? c.height : c.width) * s;
    const dh = (im.rotate % 180 ? c.width : c.height) * s;
    ctx.drawImage(im.el, c.left, c.top, c.width, c.height, -dw / 2, -dh / 2, dw, dh);
    ctx.restore();
    for (const a of im.annotations) drawAnnotation(ctx, a, cw, ch);
    if (im.drag) drawAnnotation(ctx, im.drag, cw, ch);
    im.display = { w: cw, h: ch };
  }

  function eventPoint(e) {
    const canvas = $('t13-img-canvas');
    const r = canvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width))),
      y: Math.max(0, Math.min(1, (e.clientY - r.top) / Math.max(1, r.height))),
    };
  }

  async function loadImageForEditor(file) {
    if (!file) return;
    const info = await T.imageInfo({ path: file }).catch(plainCatch);
    if (!info.ok) {
      $('t13-img-info').textContent = info.error;
      return;
    }
    $('t13-img-info').textContent = 'Loading the preview…';
    const read = await T.imageRead(file).catch(plainCatch);
    if (!read.ok) {
      $('t13-img-info').textContent = read.error;
      return;
    }
    await new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        im.el = img;
        resolve();
      };
      img.onerror = () => resolve();
      img.src = read.dataUrl;
    });
    if (!im.el) {
      $('t13-img-info').textContent = 'That image could not be shown in the preview.';
      return;
    }
    im.path = file;
    im.info = info;
    im.annotations = [];
    im.rotate = 0;
    $('t13-img-crop-l').value = '0';
    $('t13-img-crop-t').value = '0';
    $('t13-img-crop-w').value = String(info.width);
    $('t13-img-crop-h').value = String(info.height);
    $('t13-img-rw').value = '';
    $('t13-img-rh').value = '';
    $('t13-img-format').value = ['png', 'jpg', 'webp', 'avif'].includes(info.format === 'jpeg' ? 'jpg' : info.format) ? (info.format === 'jpeg' ? 'jpg' : info.format) : 'png';
    $('t13-img-quality').value = String(S.imageEditorQuality);
    $('t13-img-strip').checked = Boolean(S.imageEditorStripMeta);
    $('t13-img-info').textContent = `${base(file)}: ${info.width}x${info.height}, ${bytes(info.size)}${info.hasExif ? ', has camera or location data' : ', no EXIF'}.`;
    $('t13-img-result').innerHTML = '';
    renderImagePreview();
  }

  function wireImageEditor() {
    $('t13-img-choose').addEventListener('click', async () => {
      const paths = await pickPaths();
      if (paths[0]) {
        $('t13-img-file').value = paths[0];
        await loadImageForEditor(paths[0]);
      }
    });
    $('t13-img-file').addEventListener('change', () => loadImageForEditor($('t13-img-file').value.trim()));
    for (const id of ['t13-img-crop-l', 't13-img-crop-t', 't13-img-crop-w', 't13-img-crop-h', 't13-img-rw', 't13-img-rh']) {
      $(id).addEventListener('input', renderImagePreview);
    }
    $('t13-img-rot-l').addEventListener('click', () => {
      im.rotate = (im.rotate + 270) % 360;
      renderImagePreview();
    });
    $('t13-img-rot-r').addEventListener('click', () => {
      im.rotate = (im.rotate + 90) % 360;
      renderImagePreview();
    });
    $('t13-img-undo').addEventListener('click', () => {
      im.annotations.pop();
      renderImagePreview();
    });
    $('t13-img-clear').addEventListener('click', () => {
      im.annotations = [];
      renderImagePreview();
    });

    const canvas = $('t13-img-canvas');
    const color = () => $('t13-img-color').value || '#ff3b30';
    const size = () => Number($('t13-img-size').value) || 4;
    canvas.addEventListener('pointerdown', (e) => {
      if (!im.el) return;
      const tool = $('t13-img-tool').value;
      const p = eventPoint(e);
      if (tool === 'text') {
        const text = $('t13-img-text').value.trim() || 'Note';
        im.annotations.push({ type: 'text', x: p.x, y: p.y, text, color: color(), size: size() });
        renderImagePreview();
        return;
      }
      canvas.setPointerCapture?.(e.pointerId);
      if (tool === 'pen') im.drag = { type: 'pen', points: [p], color: color(), size: size() };
      else im.drag = { type: tool, x1: p.x, y1: p.y, x2: p.x, y2: p.y, color: color(), size: size() };
      renderImagePreview();
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!im.drag) return;
      const p = eventPoint(e);
      if (im.drag.type === 'pen') im.drag.points.push(p);
      else {
        im.drag.x2 = p.x;
        im.drag.y2 = p.y;
      }
      renderImagePreview();
    });
    const finishDrag = () => {
      if (!im.drag) return;
      if (im.drag.type !== 'pen' || im.drag.points.length > 1) im.annotations.push(im.drag);
      im.drag = null;
      renderImagePreview();
    };
    canvas.addEventListener('pointerup', finishDrag);
    canvas.addEventListener('pointercancel', finishDrag);

    $('t13-img-save').addEventListener('click', async () => {
      if (!im.path || !im.info) {
        showResult('t13-img-result', failBlock('Choose an image first.'));
        return;
      }
      const dims = imgFinalDims();
      const payload = {
        path: im.path,
        format: $('t13-img-format').value,
        quality: Number($('t13-img-quality').value) || S.imageEditorQuality,
        rotate: im.rotate,
        crop: dims.crop,
        resizeWidth: Math.round(Number($('t13-img-rw').value) || 0),
        resizeHeight: Math.round(Number($('t13-img-rh').value) || 0),
        annotations: im.annotations.map((a) => ({ ...a, points: a.points ? a.points.map((p) => ({ x: p.x, y: p.y })) : undefined })),
        stripMeta: $('t13-img-strip').checked,
      };
      const res = await T.imageSave(payload).catch(plainCatch);
      if (!res.ok) {
        showResult('t13-img-result', failBlock(res.error));
        return;
      }
      showResult(
        't13-img-result',
        `<div class="t13-row ok"><span>Saved</span><span class="t13-name" title="${esc(res.output)}">${esc(res.output)}</span><span class="hint">${res.width}x${res.height}, ${bytes(res.size)}${res.exifRemoved ? ', metadata stripped' : ''}</span>${revealBtn(res.output)}</div>`
      );
      notify('Image saved', base(res.output), 'ok');
    });
  }
  function openImageEditor() {
    $('t13-img-result').innerHTML = '';
    $('t13-img-strip').checked = Boolean(S.imageEditorStripMeta);
    $('t13-img-quality').value = String(S.imageEditorQuality);
    openModal('t13-imageedit-modal');
    renderImagePreview();
  }

  // =========================================================================
  // 11. batch renamer
  // =========================================================================
  let renameReady = false;
  function renamePayload() {
    return {
      dir: $('t13-ren-dir').value.trim(),
      mode: $('t13-ren-mode').value,
      find: $('t13-ren-find').value,
      replace: $('t13-ren-replace').value,
      prefix: $('t13-ren-prefix').value,
      suffix: $('t13-ren-suffix').value,
      start: Number($('t13-ren-start').value) || 0,
      pad: Number($('t13-ren-pad').value) || 3,
      onlyExt: $('t13-ren-ext').value.trim(),
    };
  }
  function renderRenamePlan(plan) {
    const list = $('t13-ren-list');
    if (!plan.ok) {
      renameReady = false;
      $('t13-ren-apply').disabled = true;
      $('t13-ren-status').textContent = plan.error;
      list.innerHTML = '';
      return;
    }
    $('t13-ren-status').textContent = `${plan.rows.length} file${plan.rows.length === 1 ? '' : 's'}, ${plan.changed} will be renamed.`;
    renameReady = plan.changed > 0;
    $('t13-ren-apply').disabled = !renameReady;
    list.innerHTML = plan.rows
      .map(
        (r) =>
          `<div class="t13-row ${r.status === 'bad' ? 'bad' : ''}"><span class="t13-name" title="${esc(r.from)}">${esc(r.from)}</span><span>→</span><span class="t13-name" title="${esc(r.to)}">${esc(r.to || '(not allowed)')}</span>${
            r.reason ? `<span class="hint">${esc(r.reason)}</span>` : ''
          }</div>`
      )
      .join('');
  }
  function wireRenamer() {
    $('t13-ren-choose').addEventListener('click', async () => {
      const dir = await window.omnicast.pickInputFolder().catch(() => null);
      if (dir) {
        $('t13-ren-dir').value = dir;
        renameReady = false;
        $('t13-ren-apply').disabled = true;
        $('t13-ren-list').innerHTML = '';
      }
    });
    for (const id of ['t13-ren-dir', 't13-ren-mode', 't13-ren-find', 't13-ren-replace', 't13-ren-prefix', 't13-ren-suffix', 't13-ren-start', 't13-ren-pad', 't13-ren-ext']) {
      $(id).addEventListener('input', () => {
        renameReady = false;
        $('t13-ren-apply').disabled = true;
      });
    }
    $('t13-ren-preview').addEventListener('click', async () => {
      const plan = await T.planRename(renamePayload()).catch(plainCatch);
      renderRenamePlan(plan);
    });
    $('t13-ren-apply').addEventListener('click', async () => {
      if (!renameReady) return;
      const res = await T.applyRename(renamePayload()).catch(plainCatch);
      if (!res.ok) {
        $('t13-ren-status').textContent = res.error;
        return;
      }
      notify('Renamed', `${res.count} file${res.count === 1 ? '' : 's'} renamed.`, 'ok');
      const plan = await T.planRename(renamePayload()).catch(() => null);
      if (plan) renderRenamePlan(plan);
      $('t13-ren-status').textContent = `${res.count} file${res.count === 1 ? '' : 's'} renamed.`;
    });
  }
  function openRenamer() {
    $('t13-ren-start').value = String(S.renamerStart);
    $('t13-ren-pad').value = String(S.renamerPad);
    $('t13-ren-status').textContent = '';
    $('t13-ren-list').innerHTML = '';
    renameReady = false;
    $('t13-ren-apply').disabled = true;
    openModal('t13-renamer-modal');
  }

  // =========================================================================
  // 12. video trimmer
  // =========================================================================
  function showVideoSub() {
    const mode = $('t13-vid-mode').value;
    document.querySelectorAll('#t13-video-modal .t13-sub').forEach((el) => el.classList.toggle('hidden', el.dataset.t13Sub !== mode));
  }
  function renderVideoJoinList() {
    renderChipList('video', 't13-vid-files', 't13-vid-count', 'clip');
  }
  async function probeVideoFile(file) {
    if (!file) return;
    const res = await T.videoProbe({ path: file }).catch(plainCatch);
    if (!res.ok) {
      $('t13-vid-info').textContent = res.error;
      return;
    }
    $('t13-vid-info').textContent = `${base(file)}: ${res.duration.toFixed(1)}s, ${res.width}x${res.height}, ${res.videoCodec || 'no video'}${res.hasAudio ? ` + ${res.audioCodec}` : ', silent'}.`;
    if (!Number($('t13-vid-end').value)) $('t13-vid-end').value = res.duration.toFixed(2);
  }
  function wireVideo() {
    $('t13-vid-mode').addEventListener('change', showVideoSub);
    $('t13-vid-choose').addEventListener('click', async () => {
      const paths = await pickPaths();
      if (paths[0]) {
        $('t13-vid-file').value = paths[0];
        $('t13-vid-start').value = '0';
        $('t13-vid-end').value = '';
        await probeVideoFile(paths[0]);
      }
    });
    $('t13-vid-file').addEventListener('change', () => {
      $('t13-vid-start').value = '0';
      $('t13-vid-end').value = '';
      probeVideoFile($('t13-vid-file').value.trim());
    });
    $('t13-vid-out-choose').addEventListener('click', async () => {
      const dir = await window.omnicast.pickFolder($('t13-vid-out').value).catch(() => null);
      if (dir) $('t13-vid-out').value = dir;
    });
    $('t13-vid-cancel').addEventListener('click', cancelActive);
    $('t13-vid-run').addEventListener('click', async () => {
      const file = $('t13-vid-file').value.trim();
      if (!file) {
        showResult('t13-vid-result', failBlock('Choose a video first.'));
        return;
      }
      const payload = {
        path: file,
        start: Number($('t13-vid-start').value) || 0,
        end: Number($('t13-vid-end').value) || 0,
        outputDir: $('t13-vid-out').value.trim(),
        format: $('t13-vid-format').value,
        mode: $('t13-vid-cutmode').value,
        crf: S.videoCrf,
      };
      const res = await runLong('vid', 't13-vid-cancel', (runId) => T.videoTrim({ ...payload, runId }));
      if (!res.ok) {
        showResult('t13-vid-result', failBlock(res.error));
        return;
      }
      const how = res.mode === 'copy' ? 'Stream copy (no re-encode)' : 'Re-encoded';
      showResult(
        't13-vid-result',
        `<div class="t13-row ok"><span>Done</span><span class="t13-name" title="${esc(base(res.output))}">${esc(base(res.output))}</span><span class="hint">${esc(how)}, ${res.duration.toFixed(1)}s, ${bytes(res.size)}</span>${revealBtn(res.output)}</div>`
      );
      notify('Clip trimmed', `${how} in ${base(res.output)}`, 'ok');
    });

    $('t13-vid-add').addEventListener('click', async () => {
      const paths = await pickPaths();
      lists.video = [...new Set([...lists.video, ...paths])];
      renderVideoJoinList();
    });
    $('t13-vid-clear').addEventListener('click', () => {
      lists.video = [];
      renderVideoJoinList();
    });
    $('t13-vid-join-out-choose').addEventListener('click', async () => {
      const dir = await window.omnicast.pickFolder($('t13-vid-join-out').value).catch(() => null);
      if (dir) $('t13-vid-join-out').value = dir;
    });
    $('t13-vid-join-run').addEventListener('click', async () => {
      if (lists.video.length < 2) {
        showResult('t13-vid-result', failBlock('Add at least two clips to join.'));
        return;
      }
      const dir = $('t13-vid-join-out').value.trim() || lists.video[0].replace(/[\\/][^\\/]*$/, '');
      const output = joinPath(dir, `joined-${stamp()}.mp4`);
      const res = await runLong('vid', 't13-vid-cancel', (runId) => T.videoJoin({ paths: lists.video, output, crf: S.videoCrf, runId }));
      if (!res.ok) {
        showResult('t13-vid-result', failBlock(res.error));
        return;
      }
      const how = res.mode === 'copy' ? 'Stream copy (no re-encode)' : 'Re-encoded to a common shape';
      showResult(
        't13-vid-result',
        `<div class="t13-row ok"><span>Done</span><span class="t13-name" title="${esc(base(res.output))}">${esc(base(res.output))}</span><span class="hint">${esc(how)}, ${res.duration.toFixed(1)}s, ${bytes(res.size)}</span>${revealBtn(res.output)}</div>`
      );
      notify('Clips joined', `${how}`, 'ok');
    });
  }
  function openVideo() {
    showVideoSub();
    $('t13-vid-cutmode').value = S.videoTrimMode;
    renderVideoJoinList();
    $('t13-vid-result').innerHTML = '';
    $('t13-vid-status').textContent = '';
    openModal('t13-video-modal');
  }

  // =========================================================================
  // 13a. file shredder
  // =========================================================================
  function renderShredList() {
    renderChipList('shred', 't13-shred-files', 't13-shred-count', 'file');
  }
  let shredArmed = false;
  let shredArmTimer = null;
  function disarmShred() {
    shredArmed = false;
    clearTimeout(shredArmTimer);
    $('t13-shred-run').textContent = 'Shred files';
  }
  function wireShred() {
    $('t13-shred-add').addEventListener('click', async () => {
      const paths = await pickPaths();
      lists.shred = [...new Set([...lists.shred, ...paths])];
      renderShredList();
      disarmShred();
    });
    $('t13-shred-clear').addEventListener('click', () => {
      lists.shred = [];
      renderShredList();
      disarmShred();
    });
    $('t13-shred-cancel').addEventListener('click', cancelActive);
    $('t13-shred-run').addEventListener('click', async () => {
      if (!lists.shred.length) {
        showResult('t13-shred-result', failBlock('Add at least one file to shred.'));
        return;
      }
      if (!shredArmed) {
        shredArmed = true;
        $('t13-shred-run').textContent = 'Click again to shred permanently';
        shredArmTimer = setTimeout(disarmShred, 6000);
        return;
      }
      disarmShred();
      const payload = { paths: [...lists.shred], passes: Number($('t13-shred-passes').value) || S.shredPasses };
      const res = await runLong('shred', 't13-shred-cancel', (runId) => T.shred({ ...payload, runId }));
      const rows = (res.results || []).map((r) =>
        r.ok
          ? `<div class="t13-row ok"><span>Shredded</span><span class="t13-name" title="${esc(base(r.path))}">${esc(base(r.path))}</span><span class="hint">${r.passes} passes, ${bytes(r.bytes)}</span></div>`
          : `<div class="t13-row bad"><span>Failed</span><span class="t13-name" title="${esc(base(r.path))}">${esc(base(r.path))}</span><span class="hint">${esc(r.error)}</span></div>`
      );
      showResult('t13-shred-result', rows.length ? `<div class="t13-list">${rows}</div>` : failBlock(res.error));
      if (res.shredded) {
        lists.shred = (res.results || []).filter((r) => !r.ok).map((r) => r.path);
        renderShredList();
        notify('Files shredded', `${res.shredded} file${res.shredded === 1 ? '' : 's'} overwritten and removed.`, 'ok');
      }
    });
  }
  function openShred() {
    $('t13-shred-passes').value = String(S.shredPasses);
    renderShredList();
    $('t13-shred-result').innerHTML = '';
    disarmShred();
    openModal('t13-shred-modal');
  }

  // =========================================================================
  // 13b. checksum
  // =========================================================================
  let lastHash = null;
  function updateCompare() {
    const el = $('t13-sum-compare-result');
    if (!lastHash) {
      el.textContent = '';
      return;
    }
    const typed = $('t13-sum-compare').value.trim().toLowerCase();
    if (!typed) {
      el.textContent = '';
      return;
    }
    el.textContent = typed === lastHash.hash.toLowerCase() ? 'Matches the published value.' : 'Does not match the published value.';
  }
  function wireChecksum() {
    const choose = async () => {
      const paths = await pickPaths();
      if (paths[0]) $('t13-sum-file').value = paths[0];
    };
    $('t13-sum-choose').addEventListener('click', choose);
    $('t13-sum-run').addEventListener('click', async () => {
      const file = $('t13-sum-file').value.trim();
      if (!file) {
        showResult('t13-sum-result', failBlock('Choose a file first.'));
        return;
      }
      const algorithm = $('t13-sum-algorithm').value;
      $('t13-sum-status').textContent = 'Reading the file…';
      const res = await runLong('checksum', 't13-sum-cancel', (runId) => T.checksum({ path: file, algorithm, runId }));
      $('t13-sum-status').textContent = '';
      if (!res.ok) {
        lastHash = null;
        showResult('t13-sum-result', failBlock(res.error));
        return;
      }
      lastHash = { hash: res.hash, algorithm: res.algorithm, name: res.name };
      showResult(
        't13-sum-result',
        `<p class="hint">${esc(res.name)} (${bytes(res.size)}), ${esc(res.algorithm.toUpperCase())}:</p><div class="t13-hash" id="t13-sum-hash">${esc(res.hash)}</div><div class="modal-actions left"><button class="btn ghost small" id="t13-sum-copy">Copy value</button></div>`
      );
      $('t13-sum-copy')?.addEventListener('click', async () => {
        await T.clipboardWrite(res.hash).catch(() => {});
        $('t13-sum-copy').textContent = 'Copied';
        setTimeout(() => {
          const b = $('t13-sum-copy');
          if (b) b.textContent = 'Copy value';
        }, 1500);
      });
      updateCompare();
    });
    $('t13-sum-compare').addEventListener('input', updateCompare);
  }
  function openChecksum() {
    lastHash = null;
    $('t13-sum-compare').value = '';
    $('t13-sum-compare-result').textContent = '';
    $('t13-sum-status').textContent = '';
    $('t13-sum-result').innerHTML = '';
    openModal('t13-checksum-modal');
  }

  // =========================================================================
  // wiring
  // =========================================================================
  const OPENERS = {
    folder: openFolder,
    context: openContext,
    target: openTarget,
    paste: openPaste,
    merge: openMerge,
    record: openRecord,
    audio: openAudio,
    archive: openArchive,
    pdfedit: openPdfEditor,
    imageedit: openImageEditor,
    renamer: openRenamer,
    video: openVideo,
    shred: openShred,
    checksum: openChecksum,
  };

  function init13() {
    window.omnicast.onToolProgress?.(() => {});
    document.querySelectorAll('[data-t13]').forEach((el) => {
      el.addEventListener('click', () => {
        if (window.closeMenus) window.closeMenus();
        const fn = OPENERS[el.dataset.t13];
        if (fn) fn();
      });
    });
    document.querySelectorAll('[data-t13-close]').forEach((el) => {
      el.addEventListener('click', () => closeModal(el.dataset.t13Close));
    });
    document.querySelectorAll('.modal[id^="t13-"]').forEach((modal) => {
      modal.addEventListener('click', (e) => {
        if (e.target.id === modal.id) modal.classList.add('hidden');
      });
    });
    wireSettingControls();
    wireFolder();
    wireContext();
    wireTarget();
    wirePaste();
    wireMerge();
    wireRecord();
    wireAudio();
    wireArchive();
    wirePdfEditor();
    wireImageEditor();
    wireRenamer();
    wireVideo();
    wireShred();
    wireChecksum();
    loadSettings13();
    window.omnicast.onSettings?.((next) => {
      if (!next || typeof next !== 'object') return;
      let touched = false;
      for (const key of Object.keys(S)) {
        if (key in next) {
          S[key] = next[key];
          touched = true;
        }
      }
      if (touched) fillSettingControls();
    });
  }

  init13();
})();
