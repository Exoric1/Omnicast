'use strict';

/**
 * The extra engine tools: Metadata editor (ExifTool), PDF repair and check
 * (qpdf), PDF studio (pdfcpu) and Text or Markdown to PDF (Typst). Loaded after
 * app.js as a plain script, the same way as tools13.js and tools15.js.
 */
(function () {
  const bridge = window.omnicast;
  const X = bridge && bridge.extras;
  if (!X) return;

  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const base = (p) => String(p || '').split(/[\\/]/).pop();
  const bytes = (n) => (window.humanSize ? window.humanSize(Number(n) || 0) : `${Number(n) || 0} B`);
  const notify = (title, body, kind = '') => {
    if (window.toast) window.toast(title, body, kind);
  };
  const openModal = (id) => $(id)?.classList.remove('hidden');
  const closeModal = (id) => $(id)?.classList.add('hidden');

  async function pickPaths() {
    const items = await window.omnicast.pickFiles().catch(() => []);
    return (items || []).map((i) => i.path).filter(Boolean);
  }

  const revealBtn = (p) => (p ? `<button class="btn ghost small" data-reveal="${esc(p)}">Show file</button>` : '');
  const failBlock = (msg) => `<div class="inspect-warn">${esc(msg || 'Something went wrong.')}</div>`;
  function showResult(boxId, html) {
    const box = $(boxId);
    if (box) box.innerHTML = html;
    box?.querySelectorAll('[data-reveal]').forEach((b) =>
      b.addEventListener('click', () => window.omnicast.reveal(b.dataset.reveal).catch(() => {}))
    );
  }
  const okRow = (what, file, hint, reveal) =>
    `<div class="t13-row ok"><span>${esc(what)}</span><span class="t13-name" title="${esc(base(file))}">${esc(base(file))}</span><span class="hint">${esc(hint || '')}</span>${revealBtn(reveal || file)}</div>`;

  // =========================================================================
  // Metadata editor (ExifTool)
  // =========================================================================
  const metaState = { path: '', loaded: null };

  function renderMetaGroups(groups) {
    const box = $('x-meta-groups');
    if (!box) return;
    if (!groups || !groups.length) {
      box.innerHTML = '<p class="hint">This file has no readable metadata.</p>';
      return;
    }
    box.innerHTML = groups
      .map(
        (g) =>
          `<p class="hint x-meta-head">${esc(g.label)}</p><div class="x-kv">${g.items
            .map((i) => `<div><span class="hint">${esc(i.tag)}</span><span>${esc(i.value)}</span></div>`)
            .join('')}</div>`
      )
      .join('');
  }

  function setMetaFields(fields) {
    const f = fields || {};
    $('x-meta-title').value = f.title || '';
    $('x-meta-author').value = f.author || '';
    $('x-meta-description').value = f.description || '';
    $('x-meta-keywords').value = f.keywords || '';
    $('x-meta-date').value = f.dateTaken || '';
    $('x-meta-lat').value = f.latitude === null || f.latitude === undefined ? '' : String(f.latitude);
    $('x-meta-lon').value = f.longitude === null || f.longitude === undefined ? '' : String(f.longitude);
  }

  function readMetaForm() {
    return {
      title: $('x-meta-title').value.trim(),
      author: $('x-meta-author').value.trim(),
      description: $('x-meta-description').value.trim(),
      keywords: $('x-meta-keywords').value.trim(),
      dateTaken: $('x-meta-date').value.trim(),
      latitude: $('x-meta-lat').value.trim(),
      longitude: $('x-meta-lon').value.trim(),
    };
  }

  function resetMeta() {
    metaState.path = '';
    metaState.loaded = null;
    $('x-meta-file').value = '';
    $('x-meta-info').textContent = 'No file chosen.';
    $('x-meta-summary').textContent = '';
    $('x-meta-groups').innerHTML = '';
    setMetaFields({});
    showResult('x-meta-result', '');
  }

  async function loadMeta(file) {
    showResult('x-meta-result', '');
    if (!file) {
      $('x-meta-info').textContent = 'No file chosen.';
      return;
    }
    $('x-meta-info').textContent = 'Reading metadata…';
    const res = await X.metaRead({ path: file }).catch(() => null);
    if (!res || res.ok === false) {
      metaState.path = '';
      metaState.loaded = null;
      $('x-meta-info').textContent = (res && res.error) || 'That file could not be read.';
      $('x-meta-summary').textContent = '';
      $('x-meta-groups').innerHTML = '';
      return;
    }
    metaState.path = file;
    metaState.loaded = res.fields || {};
    $('x-meta-info').textContent = `${res.name}: ${res.kind}${res.fileType ? ` (${res.fileType})` : ''}.`;
    $('x-meta-summary').textContent = (res.summary || []).join(' · ');
    setMetaFields(metaState.loaded);
    renderMetaGroups(res.groups || []);
  }

  function wireMeta() {
    $('x-meta-choose').addEventListener('click', async () => {
      const paths = await pickPaths();
      if (paths[0]) {
        $('x-meta-file').value = paths[0];
        await loadMeta(paths[0]);
      }
    });
    $('x-meta-file').addEventListener('change', () => loadMeta($('x-meta-file').value.trim()));
    $('x-meta-save').addEventListener('click', async () => {
      const file = $('x-meta-file').value.trim();
      if (!file || !metaState.path) {
        showResult('x-meta-result', failBlock('Choose a photo, video or PDF first.'));
        return;
      }
      const now = readMetaForm();
      const old = metaState.loaded || {};
      const changed = {};
      let count = 0;
      for (const key of Object.keys(now)) {
        const before = old[key] === null || old[key] === undefined ? '' : String(old[key]);
        if (now[key] !== before) {
          changed[key] = now[key];
          count += 1;
        }
      }
      if (!count) {
        showResult('x-meta-result', failBlock('Change at least one field before saving.'));
        return;
      }
      $('x-meta-save').disabled = true;
      const res = await X.metaSave({ path: file, fields: changed }).catch(() => null);
      $('x-meta-save').disabled = false;
      if (!res || res.ok === false) {
        showResult('x-meta-result', failBlock((res && res.error) || 'The metadata could not be saved.'));
        return;
      }
      showResult('x-meta-result', okRow('Saved', res.path, 'Metadata written to the file.', res.path));
      notify('Metadata saved', base(res.path), 'ok');
      await loadMeta(file);
    });
    $('x-meta-strip').addEventListener('click', async () => {
      const file = $('x-meta-file').value.trim();
      if (!file) {
        showResult('x-meta-result', failBlock('Choose a photo, video or PDF first.'));
        return;
      }
      $('x-meta-strip').disabled = true;
      const res = await X.metaStrip({ path: file }).catch(() => null);
      $('x-meta-strip').disabled = false;
      if (!res || res.ok === false) {
        showResult('x-meta-result', failBlock((res && res.error) || 'The metadata could not be removed.'));
        return;
      }
      showResult(
        'x-meta-result',
        `${okRow('Clean copy', res.output, bytes(res.bytes), res.output)}<p class="hint">${esc(res.note || 'The original file was not changed.')}</p>`
      );
      notify('Clean copy written', base(res.output), 'ok');
    });
  }

  // =========================================================================
  // PDF repair and check (qpdf)
  // =========================================================================
  function structFile() {
    const file = $('x-struct-file').value.trim();
    if (!file) showResult('x-struct-result', failBlock('Choose a PDF first.'));
    return file;
  }
  function showStructResult(res, okText, fallback) {
    if (!res || res.ok === false) {
      showResult('x-struct-result', failBlock((res && res.error) || fallback));
      return;
    }
    showResult(
      'x-struct-result',
      `${okRow(okText, res.output, `${bytes(res.bytes)}${res.note ? ` · ${res.note}` : ''}`, res.output)}`
    );
    notify(okText, base(res.output), 'ok');
  }

  function wireStruct() {
    const load = () => {
      const file = $('x-struct-file').value.trim();
      $('x-struct-info').textContent = file ? `${base(file)}` : 'No PDF chosen.';
      showResult('x-struct-result', '');
    };
    $('x-struct-choose').addEventListener('click', async () => {
      const paths = await pickPaths();
      if (paths[0]) {
        $('x-struct-file').value = paths[0];
        load();
      }
    });
    $('x-struct-file').addEventListener('change', load);
    $('x-struct-check').addEventListener('click', async () => {
      const file = structFile();
      if (!file) return;
      $('x-struct-check').disabled = true;
      const res = await X.pdfCheck({ path: file }).catch(() => null);
      $('x-struct-check').disabled = false;
      if (!res || res.ok === false) {
        showResult('x-struct-result', failBlock((res && res.error) || 'That PDF could not be checked.'));
        return;
      }
      const verdict = res.healthy
        ? 'qpdf found no problems with this PDF.'
        : res.warnings
          ? 'qpdf found warnings. Repair a copy if pages look wrong.'
          : 'qpdf found errors. Repair a copy to rebuild the file.';
      showResult(
        'x-struct-result',
        `<div class="${res.healthy ? 't13-row ok' : 'inspect-warn'}"><span>${res.healthy ? 'Healthy' : 'Needs attention'}</span><span>${esc(verdict)}</span></div><pre class="x-report">${esc(res.report || '')}</pre>`
      );
    });
    $('x-struct-repair').addEventListener('click', async () => {
      const file = structFile();
      if (!file) return;
      $('x-struct-repair').disabled = true;
      const res = await X.pdfRepair({ path: file }).catch(() => null);
      $('x-struct-repair').disabled = false;
      showStructResult(res, 'Repaired', 'That PDF could not be repaired.');
    });
    $('x-struct-linearize').addEventListener('click', async () => {
      const file = structFile();
      if (!file) return;
      $('x-struct-linearize').disabled = true;
      const res = await X.pdfLinearize({ path: file }).catch(() => null);
      $('x-struct-linearize').disabled = false;
      showStructResult(res, 'Linearized', 'That PDF could not be linearized.');
    });
    $('x-struct-unlock').addEventListener('click', async () => {
      const file = structFile();
      if (!file) return;
      $('x-struct-unlock').disabled = true;
      const res = await X.pdfUnlock({ path: file, password: $('x-struct-password').value }).catch(() => null);
      $('x-struct-unlock').disabled = false;
      showStructResult(res, 'Unlocked', 'The password could not be removed.');
    });
  }

  // =========================================================================
  // PDF studio (pdfcpu)
  // =========================================================================
  const studio = { path: '', merge: [] };

  function renderStudioMerge() {
    const box = $('x-studio-merge-files');
    if (!box) return;
    box.innerHTML = studio.merge
      .map(
        (p, i) =>
          `<span class="kb-item" title="${esc(base(p))}">${esc(base(p))}<button class="kb-remove" data-remove="${i}" title="Remove ${esc(base(p))}" aria-label="Remove ${esc(base(p))}">✕</button></span>`
      )
      .join('');
    const count = $('x-studio-merge-count');
    if (count) count.textContent = studio.merge.length ? `${studio.merge.length} PDFs chosen` : 'No PDFs chosen.';
    box.querySelectorAll('[data-remove]').forEach((btn) =>
      btn.addEventListener('click', () => {
        studio.merge.splice(Number(btn.dataset.remove), 1);
        renderStudioMerge();
      })
    );
  }

  function studioFile(needMerge) {
    if (needMerge) {
      if (studio.merge.length < 2) {
        showResult('x-studio-result', failBlock('Add at least two PDF files to merge.'));
        return '';
      }
      return studio.merge[0];
    }
    const file = $('x-studio-file').value.trim();
    if (!file) showResult('x-studio-result', failBlock('Choose a PDF first.'));
    return file;
  }

  function studioFail(res, fallback) {
    showResult('x-studio-result', failBlock((res && res.error) || fallback));
  }

  function studioDone(res, what, extra) {
    showResult(
      'x-studio-result',
      `${okRow(what, res.output || res.file || res.outputDir, extra || (res.bytes ? bytes(res.bytes) : ''), res.output || res.file)}`
    );
    notify(what, base(res.output || res.file || res.outputDir), 'ok');
  }

  function wireStudio() {
    const load = () => {
      studio.path = $('x-studio-file').value.trim();
      $('x-studio-info').textContent = studio.path ? base(studio.path) : 'No PDF chosen.';
      showResult('x-studio-result', '');
    };
    $('x-studio-choose').addEventListener('click', async () => {
      const paths = await pickPaths();
      if (paths[0]) {
        $('x-studio-file').value = paths[0];
        load();
      }
    });
    $('x-studio-file').addEventListener('change', load);

    const mark = (kind, btnId) => {
      $(btnId).addEventListener('click', async () => {
        const file = studioFile(false);
        if (!file) return;
        const text = $('x-studio-text').value.trim();
        if (!text) {
          showResult('x-studio-result', failBlock(kind === 'stamp' ? 'Type the stamp text first.' : 'Type the watermark text first.'));
          return;
        }
        $(btnId).disabled = true;
        const res = await X.pdfMark({ path: file, text, kind }).catch(() => null);
        $(btnId).disabled = false;
        if (!res || res.ok === false) return studioFail(res, 'That PDF could not be marked.');
        studioDone(res, kind === 'stamp' ? 'Stamped' : 'Watermarked');
      });
    };
    mark('watermark', 'x-studio-wm');
    mark('stamp', 'x-studio-st');

    $('x-studio-lock').addEventListener('click', async () => {
      const file = studioFile(false);
      if (!file) return;
      $('x-studio-lock').disabled = true;
      const res = await X
        .pdfLock({
          path: file,
          userPassword: $('x-studio-userpw').value,
          ownerPassword: $('x-studio-ownerpw').value,
        })
        .catch(() => null);
      $('x-studio-lock').disabled = false;
      if (!res || res.ok === false) return studioFail(res, 'That PDF could not be locked.');
      studioDone(res, 'Locked', `${bytes(res.bytes)} · ${res.note || 'Keep the password safe.'}`);
    });

    $('x-studio-unlock').addEventListener('click', async () => {
      const file = studioFile(false);
      if (!file) return;
      $('x-studio-unlock').disabled = true;
      const res = await X.pdfUnlockPdfcpu({ path: file, password: $('x-studio-unpw').value }).catch(() => null);
      $('x-studio-unlock').disabled = false;
      if (!res || res.ok === false) return studioFail(res, 'That PDF could not be unlocked.');
      studioDone(res, 'Unlocked');
    });

    $('x-studio-bm-export').addEventListener('click', async () => {
      const file = studioFile(false);
      if (!file) return;
      $('x-studio-bm-export').disabled = true;
      const res = await X.pdfBookmarks({ path: file, action: 'export' }).catch(() => null);
      $('x-studio-bm-export').disabled = false;
      if (!res || res.ok === false) return studioFail(res, 'The bookmarks could not be exported.');
      studioDone(res, 'Bookmarks exported', bytes(res.bytes));
    });

    $('x-studio-bm-import').addEventListener('click', async () => {
      const file = studioFile(false);
      if (!file) return;
      const paths = await pickPaths();
      if (!paths[0]) return;
      $('x-studio-bm-import').disabled = true;
      const res = await X.pdfBookmarks({ path: file, action: 'import', file: paths[0] }).catch(() => null);
      $('x-studio-bm-import').disabled = false;
      if (!res || res.ok === false) return studioFail(res, 'The bookmarks could not be imported.');
      studioDone(res, 'Bookmarks imported');
    });

    $('x-studio-split').addEventListener('click', async () => {
      const file = studioFile(false);
      if (!file) return;
      $('x-studio-split').disabled = true;
      const res = await X.pdfSplit({ path: file, span: Number($('x-studio-span').value) || 1 }).catch(() => null);
      $('x-studio-split').disabled = false;
      if (!res || res.ok === false) return studioFail(res, 'That PDF could not be split.');
      showResult(
        'x-studio-result',
        `${okRow('Split', res.outputDir, `${res.count} PDF${res.count === 1 ? '' : 's'} written`, res.outputs && res.outputs[0])}`
      );
      notify('PDF split', `${res.count} files written.`, 'ok');
    });

    $('x-studio-merge-add').addEventListener('click', async () => {
      const paths = await pickPaths();
      for (const p of paths) if (!studio.merge.includes(p)) studio.merge.push(p);
      renderStudioMerge();
    });
    $('x-studio-merge-clear').addEventListener('click', () => {
      studio.merge.length = 0;
      renderStudioMerge();
    });
    $('x-studio-merge-run').addEventListener('click', async () => {
      if (studio.merge.length < 2) {
        showResult('x-studio-result', failBlock('Add at least two PDF files to merge.'));
        return;
      }
      $('x-studio-merge-run').disabled = true;
      const res = await X.pdfMerge({ paths: [...studio.merge] }).catch(() => null);
      $('x-studio-merge-run').disabled = false;
      if (!res || res.ok === false) return studioFail(res, 'The PDFs could not be merged.');
      studioDone(res, 'Merged', `${res.count} PDFs · ${bytes(res.bytes)}`);
    });
  }

  // =========================================================================
  // Text or Markdown to PDF (Typst)
  // =========================================================================
  function wireTypst() {
    $('x-typst-choose').addEventListener('click', async () => {
      const paths = await pickPaths();
      if (paths[0]) $('x-typst-file').value = paths[0];
    });
    $('x-typst-run').addEventListener('click', async () => {
      const file = $('x-typst-file').value.trim();
      if (!file) {
        showResult('x-typst-result', failBlock('Choose a .txt or .md file first.'));
        return;
      }
      $('x-typst-run').disabled = true;
      const res = await X.textToPdf({ path: file, style: $('x-typst-style').value }).catch(() => null);
      $('x-typst-run').disabled = false;
      if (!res || res.ok === false) {
        showResult('x-typst-result', failBlock((res && res.error) || 'That file could not be made into a PDF.'));
        return;
      }
      showResult('x-typst-result', okRow('Made PDF', res.output, bytes(res.bytes), res.output));
      notify('PDF written', base(res.output), 'ok');
    });
  }

  // =========================================================================
  // wiring
  // =========================================================================
  const OPENERS = {
    meta: () => {
      resetMeta();
      openModal('x-meta-modal');
    },
    pdfstruct: () => {
      showResult('x-struct-result', '');
      $('x-struct-info').textContent = $('x-struct-file').value.trim() ? base($('x-struct-file').value.trim()) : 'No PDF chosen.';
      openModal('x-pdfstruct-modal');
    },
    pdfstudio: () => {
      showResult('x-studio-result', '');
      renderStudioMerge();
      openModal('x-pdfstudio-modal');
    },
    typst: () => {
      showResult('x-typst-result', '');
      openModal('x-typst-modal');
    },
  };

  function initExtras() {
    document.querySelectorAll('[data-x]').forEach((el) => {
      el.addEventListener('click', () => {
        if (window.closeMenus) window.closeMenus();
        const fn = OPENERS[el.dataset.x];
        if (fn) fn();
      });
    });
    document.querySelectorAll('[data-x-close]').forEach((el) => {
      el.addEventListener('click', () => closeModal(el.dataset.xClose));
    });
    document.querySelectorAll('.modal[id^="x-"]').forEach((modal) => {
      modal.addEventListener('click', (e) => {
        if (e.target.id === modal.id) modal.classList.add('hidden');
      });
    });
    wireMeta();
    wireStruct();
    wireStudio();
    wireTypst();
  }

  initExtras();
})();
