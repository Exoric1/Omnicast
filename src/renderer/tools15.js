'use strict';

/**
 * The tools added in 1.5.2: OCR, watch folders, subtitle burning, the music
 * tag editor and image cleanup. Loaded after app.js and tools13.js as a plain
 * script. Everything calls window.omnicast.t15 and shows plain results.
 */
(function () {
  const bridge = window.omnicast;
  const T = bridge && bridge.t15;
  if (!T) return;
  const T13 = bridge.t13 || {};

  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const base = (p) => String(p || '').split(/[\\/]/).pop();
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

  async function pickPaths() {
    const items = await window.omnicast.pickFiles().catch(() => []);
    return (items || []).map((i) => i.path).filter(Boolean);
  }
  async function pickFolder(current) {
    return window.omnicast.pickFolder(current || '').catch(() => null);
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

  // --- shared long-run progress -------------------------------------------
  let activeRun = null;
  function setProgress(kind, fraction, text) {
    const bar = $(`t15-${kind}-progress`);
    if (!bar) return;
    bar.classList.remove('hidden');
    const fill = bar.querySelector('i');
    if (fill) fill.style.width = `${Math.round(Math.max(0, Math.min(1, Number(fraction) || 0)) * 100)}%`;
    const label = bar.querySelector('span');
    if (label) label.textContent = text || 'Working…';
  }
  function hideProgress(kind) {
    $(`t15-${kind}-progress`)?.classList.add('hidden');
  }
  T.onToolProgress?.((p) => {
    if (!activeRun || !p || p.id !== activeRun.id) return;
    setProgress(activeRun.kind, p.fraction, p.text);
  });
  async function runLong(kind, cancelId, startFn) {
    const id = `t15-${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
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

  function renderChipList(list, containerId, countId, label) {
    const box = $(containerId);
    if (!box) return;
    box.innerHTML = list
      .map(
        (p, i) =>
          `<span class="kb-item" title="${esc(base(p))}">${esc(base(p))}<button class="kb-remove" data-remove="${i}" title="Remove ${esc(base(p))}" aria-label="Remove ${esc(base(p))}">✕</button></span>`
      )
      .join('');
    const count = $(countId);
    if (count) count.textContent = list.length ? `${list.length} ${label}${list.length === 1 ? '' : 's'} chosen` : `No ${label}s chosen.`;
    box.querySelectorAll('[data-remove]').forEach((btn) => {
      btn.addEventListener('click', () => {
        list.splice(Number(btn.dataset.remove), 1);
        renderChipList(list, containerId, countId, label);
      });
    });
  }

  // =========================================================================
  // 14. OCR
  // =========================================================================
  const ocrFiles = [];

  function wireOcr() {
    $('t15-ocr-add').addEventListener('click', async () => {
      const paths = await pickPaths();
      for (const p of paths) if (!ocrFiles.includes(p)) ocrFiles.push(p);
      renderChipList(ocrFiles, 't15-ocr-files', 't15-ocr-count', 'file');
    });
    $('t15-ocr-clear').addEventListener('click', () => {
      ocrFiles.length = 0;
      renderChipList(ocrFiles, 't15-ocr-files', 't15-ocr-count', 'file');
      showResult('t15-ocr-result', '');
    });
    $('t15-ocr-out-choose').addEventListener('click', async () => {
      const dir = await pickFolder($('t15-ocr-out').value.trim());
      if (dir) $('t15-ocr-out').value = dir;
    });
    $('t15-ocr-cancel').addEventListener('click', cancelActive);
    $('t15-ocr-run').addEventListener('click', async () => {
      if (!ocrFiles.length) {
        showResult('t15-ocr-result', failBlock('Add at least one picture or PDF first.'));
        return;
      }
      const payload = {
        paths: [...ocrFiles],
        format: $('t15-ocr-format').value,
        outputDir: $('t15-ocr-out').value.trim(),
      };
      const res = await runLong('ocr', 't15-ocr-cancel', (runId) => T.ocr({ ...payload, runId }));
      if (!res || res.error === 'Stopped at your request.') {
        showResult('t15-ocr-result', failBlock('Stopped at your request.'));
        return;
      }
      const results = res.results || [];
      const rows = results
        .map((r, i) =>
          r.ok
            ? `<div class="t13-row ok"><span>Read</span><span class="t13-name" title="${esc(r.name)}">${esc(r.name)}</span><span class="hint">${esc(
                `${r.pages || 1} page${(r.pages || 1) === 1 ? '' : 's'}, ${r.confidence || 0}% confidence, ${bytes(r.bytes)}`
              )}</span>${revealBtn(r.output)}<button class="btn ghost small" data-ocr-copy="${i}">Copy text</button></div>${
                r.text ? `<details class="t15-details"><summary>Show text from ${esc(r.name)}</summary><pre class="t15-text">${esc(r.text)}</pre></details>` : ''
              }`
            : `<div class="t13-row bad"><span>Could not read</span><span class="t13-name" title="${esc(r.name)}">${esc(r.name)}</span><span class="hint">${esc(r.error || 'No readable text.')}</span></div>`
        )
        .join('');
      const summary = res.ok
        ? `<p class="hint">${res.done} file${res.done === 1 ? '' : 's'} read${res.failed ? `, ${res.failed} failed` : ''}. Saved as .${esc(res.format || 'txt')}.</p>`
        : '';
      showResult(
        't15-ocr-result',
        results.length ? `${summary}<div class="t13-list">${rows}</div>` : failBlock(res.error || 'No text was read.')
      );
      if (res.ok) {
        $('t15-ocr-result')
          .querySelectorAll('[data-ocr-copy]')
          .forEach((btn) =>
            btn.addEventListener('click', async () => {
              const item = results[Number(btn.dataset.ocrCopy)];
              if (!item) return;
              await (T13.clipboardWrite ? T13.clipboardWrite(item.fullText || item.text || '') : Promise.resolve()).catch(() => {});
              btn.textContent = 'Copied';
              setTimeout(() => {
                if (btn.isConnected) btn.textContent = 'Copy text';
              }, 1500);
            })
          );
        notify('OCR finished', `${res.done} file${res.done === 1 ? '' : 's'} read into text.`, 'ok');
      }
    });
  }
  function openOcr() {
    renderChipList(ocrFiles, 't15-ocr-files', 't15-ocr-count', 'file');
    showResult('t15-ocr-result', '');
    openModal('t15-ocr-modal');
  }

  // =========================================================================
  // 15. Watch folders
  // =========================================================================
  let watchData = { running: false, folders: [], presets: [], log: [] };

  function renderWatch() {
    const presetSelect = $('t15-watch-preset');
    const previous = presetSelect.value;
    const list = watchData.presets || [];
    presetSelect.innerHTML = list.length
      ? list
          .map(
            (p) =>
              `<option value="${esc(p.id)}">${esc(p.name)} → ${esc(String(p.target || '').toUpperCase())}${p.builtin ? ' (built in)' : ''}</option>`
          )
          .join('')
      : '<option value="">No presets yet</option>';
    if (previous && list.some((p) => p.id === previous)) presetSelect.value = previous;
    $('t15-watch-hint').textContent = list.length ? '' : 'Save a preset in the main window first, then come back here.';

    const folders = watchData.folders || [];
    const box = $('t15-watch-folders');
    box.innerHTML = folders.length
      ? folders
          .map(
            (f) =>
              `<div class="t13-row ${watchData.running ? 'ok' : ''}"><span>${watchData.running ? 'Watching' : 'Paused'}</span><span class="t13-name" title="${esc(f.dir)}">${esc(
                f.dir
              )}</span><span class="hint">Preset ${esc(f.presetName || f.presetId)} → ${esc(f.outputDir || '')}</span><button class="btn ghost small" data-watch-remove="${esc(
                f.id
              )}">Remove</button></div>`
          )
          .join('')
      : '<p class="hint">No folders watched yet.</p>';
    box.querySelectorAll('[data-watch-remove]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const res = await T.watchRemove({ id: btn.dataset.watchRemove }).catch(plainCatch);
        if (res && res.ok) watchData = res;
        else $('t15-watch-hint').textContent = (res && res.error) || 'The folder could not be removed.';
        renderWatch();
      })
    );

    $('t15-watch-start').disabled = watchData.running || !folders.length;
    $('t15-watch-stop').disabled = !watchData.running;
    $('t15-watch-status').textContent = watchData.running
      ? `Watching ${folders.length} folder${folders.length === 1 ? '' : 's'}. New files are converted as they arrive.`
      : folders.length
        ? 'Watching is stopped.'
        : 'Add a folder to start watching.';

    const entries = [...(watchData.log || [])].reverse();
    const logBox = $('t15-watch-log');
    logBox.innerHTML = entries.length
      ? entries
          .map((l) =>
            l.ok
              ? `<div class="t13-row ok"><span>Converted</span><span class="t13-name" title="${esc(l.input || '')}">${esc(l.name || '')}</span><span class="hint">${esc(
                  String(l.target || '').toUpperCase()
                )} via ${esc(l.preset || 'preset')}${l.at ? ` · ${new Date(l.at).toLocaleTimeString()}` : ''}</span>${revealBtn(l.output)}</div>`
              : `<div class="t13-row bad"><span>Failed</span><span class="t13-name" title="${esc(l.input || '')}">${esc(l.name || base(l.folder || ''))}</span><span class="hint">${esc(
                  l.error || 'Could not convert.'
                )}</span></div>`
          )
          .join('')
      : '<p class="hint">No files converted yet.</p>';
  }

  async function refreshWatch() {
    const res = await T.watchList().catch(() => null);
    if (res && res.ok) {
      watchData = res;
      renderWatch();
    }
  }

  function wireWatch() {
    $('t15-watch-dir-choose').addEventListener('click', async () => {
      const dir = await pickFolder($('t15-watch-dir').value.trim());
      if (dir) $('t15-watch-dir').value = dir;
    });
    $('t15-watch-out-choose').addEventListener('click', async () => {
      const dir = await pickFolder($('t15-watch-out').value.trim());
      if (dir) $('t15-watch-out').value = dir;
    });
    $('t15-watch-add').addEventListener('click', async () => {
      const payload = {
        dir: $('t15-watch-dir').value.trim(),
        presetId: $('t15-watch-preset').value,
        outputDir: $('t15-watch-out').value.trim(),
      };
      if (!payload.dir) {
        $('t15-watch-hint').textContent = 'Choose a folder first.';
        return;
      }
      if (!payload.presetId) {
        $('t15-watch-hint').textContent = 'Choose a preset first.';
        return;
      }
      const res = await T.watchAdd(payload).catch(plainCatch);
      if (!res || !res.ok) {
        $('t15-watch-hint').textContent = (res && res.error) || 'The folder could not be added.';
        return;
      }
      watchData = res;
      $('t15-watch-hint').textContent = 'Folder added.';
      $('t15-watch-dir').value = '';
      $('t15-watch-out').value = '';
      renderWatch();
    });
    $('t15-watch-start').addEventListener('click', async () => {
      const res = await T.watchStart().catch(plainCatch);
      if (res && res.ok) watchData = res;
      else $('t15-watch-hint').textContent = (res && res.error) || 'Watching could not start.';
      renderWatch();
      notify('Watch folders', watchData.running ? 'Watching for new files.' : 'Watching did not start.', watchData.running ? 'ok' : 'bad');
    });
    $('t15-watch-stop').addEventListener('click', async () => {
      const res = await T.watchStop().catch(plainCatch);
      if (res && res.ok) watchData = res;
      renderWatch();
      notify('Watch folders', 'Watching stopped.', 'ok');
    });
    $('t15-watch-clearlog').addEventListener('click', async () => {
      const res = await T.watchClearLog().catch(() => null);
      if (res && res.ok) watchData = res;
      renderWatch();
    });
    setInterval(() => {
      const modal = $('t15-watch-modal');
      if (modal && !modal.classList.contains('hidden')) refreshWatch();
    }, 1500);
  }
  function openWatch() {
    renderWatch();
    refreshWatch();
    openModal('t15-watch-modal');
  }

  // =========================================================================
  // 16. Burn subtitles
  // =========================================================================
  function wireSubs() {
    $('t15-subs-video-choose').addEventListener('click', async () => {
      const paths = await pickPaths();
      if (paths[0]) $('t15-subs-video').value = paths[0];
    });
    $('t15-subs-file-choose').addEventListener('click', async () => {
      const paths = await pickPaths();
      if (paths[0]) $('t15-subs-file').value = paths[0];
    });
    $('t15-subs-out-choose').addEventListener('click', async () => {
      const dir = await pickFolder($('t15-subs-out').value.trim());
      if (dir) $('t15-subs-out').value = dir;
    });
    $('t15-subs-cancel').addEventListener('click', cancelActive);
    $('t15-subs-run').addEventListener('click', async () => {
      const video = $('t15-subs-video').value.trim();
      const subtitle = $('t15-subs-file').value.trim();
      if (!video) {
        showResult('t15-subs-result', failBlock('Choose a video first.'));
        return;
      }
      if (!subtitle) {
        showResult('t15-subs-result', failBlock('Choose a subtitle file (.srt, .vtt or .ass) first.'));
        return;
      }
      const payload = {
        path: video,
        subtitle,
        fontName: $('t15-subs-font').value.trim() || 'Arial',
        fontSize: Number($('t15-subs-size').value) || 24,
        outputDir: $('t15-subs-out').value.trim(),
      };
      const res = await runLong('subs', 't15-subs-cancel', (runId) => T.burnSubs({ ...payload, runId }));
      if (!res || !res.ok) {
        showResult('t15-subs-result', failBlock((res && res.error) || 'The subtitles could not be burned into that video.'));
        return;
      }
      showResult(
        't15-subs-result',
        `<div class="t13-row ok"><span>Done</span><span class="t13-name" title="${esc(base(res.output))}">${esc(base(res.output))}</span><span class="hint">${esc(
          `${res.font} ${res.fontSize}, ${(Number(res.duration) || 0).toFixed(1)}s, ${bytes(res.bytes)}`
        )}</span>${revealBtn(res.output)}</div><p class="hint">The subtitles are now part of the picture. The sound was copied without re-encoding.</p>`
      );
      notify('Subtitles burned in', base(res.output), 'ok');
    });
  }
  function openSubs() {
    showResult('t15-subs-result', '');
    openModal('t15-subs-modal');
  }

  // =========================================================================
  // 17. Music tag editor
  // =========================================================================
  let tagState = { path: '', cover: null, coverPath: '', removeCover: false, editable: false, hasCover: false, coverEditable: false };

  function renderTagCover() {
    const img = $('t15-tags-cover');
    const hint = $('t15-tags-cover-hint');
    const previewSrc = tagState.coverPath ? tagState.coverPreview || '' : tagState.removeCover ? '' : tagState.cover || '';
    if (previewSrc) {
      img.src = previewSrc;
      img.classList.remove('hidden');
    } else {
      img.removeAttribute('src');
      img.classList.add('hidden');
    }
    if (tagState.coverPath) hint.textContent = `New cover chosen: ${base(tagState.coverPath)}. It is saved when you press Save tags.`;
    else if (tagState.removeCover) hint.textContent = 'The cover art will be removed when you save.';
    else if (tagState.cover) hint.textContent = 'Current cover art.';
    else hint.textContent = 'No cover art.';
    $('t15-tags-cover-choose').disabled = !tagState.editable || !tagState.coverEditable;
    $('t15-tags-cover-remove').disabled = !tagState.editable || !tagState.coverEditable || (!tagState.hasCover && !tagState.coverPath);
  }

  async function loadTags(file) {
    const info = $('t15-tags-info');
    showResult('t15-tags-result', '');
    $('t15-tags-status').textContent = '';
    if (!file) {
      info.textContent = 'No music file chosen.';
      return;
    }
    info.textContent = 'Reading tags…';
    const res = await T.musicRead({ path: file }).catch(plainCatch);
    if (!res || !res.ok) {
      info.textContent = (res && res.error) || 'That file could not be read.';
      tagState = { path: file, cover: null, coverPath: '', removeCover: false, editable: false, hasCover: false, coverEditable: false };
      $('t15-tags-save').disabled = true;
      renderTagCover();
      return;
    }
    tagState = {
      path: file,
      cover: res.cover || null,
      coverPath: '',
      coverPreview: '',
      removeCover: false,
      editable: Boolean(res.editable),
      hasCover: Boolean(res.hasCover),
      coverEditable: Boolean(res.coverEditable),
    };
    const tags = res.tags || {};
    $('t15-tags-title').value = tags.title || '';
    $('t15-tags-artist').value = tags.artist || '';
    $('t15-tags-album').value = tags.album || '';
    $('t15-tags-track').value = tags.track || '';
    $('t15-tags-year').value = tags.year || '';
    info.textContent = `${res.name}: ${String(res.format || '').toUpperCase()}, ${(Number(res.duration) || 0).toFixed(1)}s, ${res.codec || 'audio'}${
      res.bitrate ? `, ${Math.round(res.bitrate / 1000)} kbps` : ''
    }, ${bytes(res.size)}.${res.editable ? '' : ' This format cannot store tags.'}${
      res.editable && !res.coverEditable ? ' Cover art is available in MP3, M4A and FLAC only.' : ''
    }`;
    $('t15-tags-save').disabled = !res.editable;
    renderTagCover();
  }

  function wireTags() {
    $('t15-tags-choose').addEventListener('click', async () => {
      const paths = await pickPaths();
      if (paths[0]) {
        $('t15-tags-file').value = paths[0];
        await loadTags(paths[0]);
      }
    });
    $('t15-tags-file').addEventListener('change', () => loadTags($('t15-tags-file').value.trim()));
    $('t15-tags-cover-choose').addEventListener('click', async () => {
      const paths = await pickPaths();
      if (!paths[0]) return;
      const read = T13.imageRead ? await T13.imageRead(paths[0]).catch(() => null) : null;
      if (!read || !read.ok) {
        $('t15-tags-cover-hint').textContent = 'That picture could not be opened. Choose a JPEG, PNG or WebP image.';
        return;
      }
      tagState.coverPath = paths[0];
      tagState.coverPreview = read.dataUrl;
      tagState.removeCover = false;
      renderTagCover();
    });
    $('t15-tags-cover-remove').addEventListener('click', () => {
      tagState.removeCover = true;
      tagState.coverPath = '';
      tagState.coverPreview = '';
      renderTagCover();
    });
    $('t15-tags-save').addEventListener('click', async () => {
      const file = $('t15-tags-file').value.trim();
      if (!file) {
        showResult('t15-tags-result', failBlock('Choose a music file first.'));
        return;
      }
      const payload = {
        path: file,
        tags: {
          title: $('t15-tags-title').value,
          artist: $('t15-tags-artist').value,
          album: $('t15-tags-album').value,
          track: $('t15-tags-track').value,
          year: $('t15-tags-year').value,
        },
      };
      if (tagState.coverPath) payload.coverPath = tagState.coverPath;
      if (tagState.removeCover && !tagState.coverPath) payload.removeCover = true;
      $('t15-tags-status').textContent = 'Saving…';
      const res = await T.musicSave(payload).catch(plainCatch);
      $('t15-tags-status').textContent = '';
      if (!res || !res.ok) {
        showResult('t15-tags-result', failBlock((res && res.error) || 'The tags could not be saved.'));
        return;
      }
      tagState.cover = res.cover || null;
      tagState.coverPath = '';
      tagState.coverPreview = '';
      tagState.removeCover = false;
      tagState.hasCover = Boolean(res.hasCover);
      showResult(
        't15-tags-result',
        `<div class="t13-row ok"><span>Saved</span><span class="t13-name" title="${esc(base(res.path))}">${esc(base(res.path))}</span><span class="hint">Tags saved; the audio was copied, not re-encoded.</span></div>`
      );
      renderTagCover();
      notify('Tags saved', `${base(res.path)}: audio copied, not re-encoded.`, 'ok');
    });
  }
  function openTags() {
    showResult('t15-tags-result', '');
    $('t15-tags-status').textContent = '';
    renderTagCover();
    openModal('t15-tags-modal');
  }

  // =========================================================================
  // 18. Image cleanup
  // =========================================================================
  async function loadCleanupInfo(file) {
    const info = $('t15-clean-info');
    showResult('t15-clean-result', '');
    if (!file) {
      info.textContent = 'No picture chosen.';
      return;
    }
    info.textContent = 'Reading the picture…';
    const res = (T13.imageInfo ? await T13.imageInfo({ path: file }).catch(() => null) : null) || null;
    if (!res || !res.ok) {
      info.textContent = (res && res.error) || 'That picture could not be read.';
      return;
    }
    info.textContent = `${base(file)}: ${res.width}×${res.height}, ${String(res.format || '').toUpperCase()}, ${bytes(res.size)}.`;
  }

  async function openCleanupFor(file) {
    if (file) {
      $('t15-clean-file').value = file;
      await loadCleanupInfo(file);
    } else {
      await loadCleanupInfo($('t15-clean-file').value.trim());
    }
    showResult('t15-clean-result', '');
    openModal('t15-cleanup-modal');
  }

  function wireCleanup() {
    $('t15-clean-choose').addEventListener('click', async () => {
      const paths = await pickPaths();
      if (paths[0]) {
        $('t15-clean-file').value = paths[0];
        await loadCleanupInfo(paths[0]);
      }
    });
    $('t15-clean-file').addEventListener('change', () => loadCleanupInfo($('t15-clean-file').value.trim()));
    $('t15-clean-out-choose').addEventListener('click', async () => {
      const dir = await pickFolder($('t15-clean-out').value.trim());
      if (dir) $('t15-clean-out').value = dir;
    });
    $('t15-clean-cancel').addEventListener('click', cancelActive);
    $('t15-clean-run').addEventListener('click', async () => {
      const file = $('t15-clean-file').value.trim();
      if (!file) {
        showResult('t15-clean-result', failBlock('Choose a picture first.'));
        return;
      }
      const removeBackground = $('t15-clean-removebg').checked;
      const scale = Number($('t15-clean-scale').value) || 1;
      const sharpen = $('t15-clean-sharpen').checked;
      const optimizePng = Boolean($('t15-clean-optimize') && $('t15-clean-optimize').checked);
      if (!removeBackground && scale === 1 && !optimizePng) {
        showResult('t15-clean-result', failBlock('Turn on Remove the background, pick an Upscale size, or turn on Shrink PNG first.'));
        return;
      }
      const payload = {
        path: file,
        removeBackground,
        optimizePng,
        tolerance: Number($('t15-clean-tolerance').value),
        scale,
        sharpen,
        format: $('t15-clean-format').value,
        background: $('t15-clean-bg').value,
        outputDir: $('t15-clean-out').value.trim(),
      };
      const res = await runLong('clean', 't15-clean-cancel', (runId) => T.imageCleanup({ ...payload, runId }));
      if (!res || !res.ok) {
        showResult('t15-clean-result', failBlock((res && res.error) || 'That picture could not be cleaned up.'));
        return;
      }
      const how = [];
      if (res.removeBackground) how.push(`${res.removedPixels} background pixels cleared`);
      if (res.scale > 1) how.push(`${res.scale}× upscale`);
      if (res.optimizePng) how.push(res.sizeBefore ? `PNG shrunk from ${bytes(res.sizeBefore)} to ${bytes(res.bytes)} without quality loss` : 'PNG shrunk without quality loss');
      showResult(
        't15-clean-result',
        `<div class="t13-row ok"><span>Done</span><span class="t13-name" title="${esc(base(res.output))}">${esc(base(res.output))}</span><span class="hint">${esc(
          `${res.sourceWidth}×${res.sourceHeight} → ${res.width}×${res.height}, ${bytes(res.bytes)}`
        )}</span>${revealBtn(res.output)}</div>${how.length ? `<p class="hint">${esc(how.join(', '))}.</p>` : ''}${
          res.note ? `<p class="hint">${esc(res.note)}</p>` : ''
        }<img id="t15-clean-preview" class="t13-preview" alt="Cleaned picture preview" />`
      );
      if (T13.imageRead) {
        const preview = await T13.imageRead(res.output).catch(() => null);
        const img = $('t15-clean-preview');
        if (preview && preview.ok && img) img.src = preview.dataUrl;
      }
      notify('Image cleaned up', base(res.output), 'ok');
    });

    // The image editor offers a direct way into cleanup for the open picture.
    const jump = $('t13-img-cleanup');
    if (jump) {
      jump.addEventListener('click', async () => {
        const file = $('t13-img-file')?.value.trim() || '';
        closeModal('t13-imageedit-modal');
        await openCleanupFor(file);
      });
    }
  }
  async function openCleanup() {
    openCleanupFor('');
  }

  // =========================================================================
  // wiring
  // =========================================================================
  const OPENERS = {
    ocr: openOcr,
    watch: openWatch,
    subs: openSubs,
    tags: openTags,
    cleanup: openCleanup,
  };

  function init15() {
    document.querySelectorAll('[data-t15]').forEach((el) => {
      el.addEventListener('click', () => {
        if (window.closeMenus) window.closeMenus();
        const fn = OPENERS[el.dataset.t15];
        if (fn) fn();
      });
    });
    document.querySelectorAll('[data-t15-close]').forEach((el) => {
      el.addEventListener('click', () => closeModal(el.dataset.t15Close));
    });
    document.querySelectorAll('.modal[id^="t15-"]').forEach((modal) => {
      modal.addEventListener('click', (e) => {
        if (e.target.id === modal.id) modal.classList.add('hidden');
      });
    });
    wireOcr();
    wireWatch();
    wireSubs();
    wireTags();
    wireCleanup();
  }

  init15();
})();
