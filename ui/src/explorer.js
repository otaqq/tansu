/**
 * <tansu-explorer>: folder tree, grid of files, upload by button or drag and drop, preview and file info.
 *
 * Attributes
 *   endpoint    base URL of the API (required)
 *   owner       sent as the `owner` query parameter
 *   csrf-token  sent as X-CSRF-TOKEN; defaults to <meta name="csrf-token">
 *   path        the folder to show; updated as the user moves around
 *   selectable  shows a "Choose" button; choosing fires `tansu-select`
 *   optimize    first choice of image optimization when the server offers it: a preset key, "custom" or "none"
 *               (else the server's default)
 *   lang        language of the UI (else the closest [lang], else the document's)
 *   path-prefix when set (may be empty), the details show this + the file's path under the name, with a button
 *               that copies it (the path the host app expects in a CSV, a template, ...); a trailing / is dropped
 *
 * Events (bubble, composed)
 *   tansu-select  detail: { file }                 a file was chosen (selectable only)
 *   tansu-change  detail: { action, path, item }   something was created, uploaded, renamed or deleted
 *   tansu-error   detail: { error }                an operation failed (the message is also shown)
 */
import { TansuClient, TansuError } from './api.js';
import { adoptStyles, h, replace } from './dom.js';
import { ICONS, icon, iconButton, iconLink } from './icons.js';
import { formatDate, formatSize, languageOf, translator } from './i18n.js';
import { fileGroup, fileSizeLimit, initialOptimize, labelOf, optimizeFields } from './optimize.js';
import { limitsSummary, quotaState } from './quota.js';
import { explorerStyles } from './styles.js';

/** The icon of a file that has no thumbnail, by its group. */
function fileIcon(type) {
  const group = fileGroup(type);
  return icon(group === 'video' ? ICONS.video : type === 'application/pdf' ? ICONS.document : ICONS.file);
}

function parentOf(path) {
  const parent = path.slice(0, path.lastIndexOf('/'));
  return parent === '' ? '/' : parent;
}

function joinPath(folder, name) {
  return `${folder === '/' ? '' : folder}/${name}`;
}

/**
 * Copies text to the clipboard. The Clipboard API needs a secure context (https or localhost), so over plain http
 * it falls back to selecting a hidden textarea and execCommand('copy'). Returns whether it was copied.
 */
async function copyText(value) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Denied: try the fallback
    }
  }
  const area = h('textarea', { readonly: true, style: 'position:fixed;top:0;left:0;opacity:0' }, value);
  document.body.append(area);
  area.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

export class TansuExplorer extends HTMLElement {
  static observedAttributes = ['endpoint', 'owner', 'csrf-token', 'path', 'selectable', 'optimize', 'lang', 'path-prefix'];

  #client = null;
  #info = null;
  #tree = null;
  #listing = null;
  #path = '/';
  #selected = null;
  #uploads = [];
  /** Editing state of the selected text file: { path, text, loading, saving, dirty, saved, error }, or null */
  #editor = null;
  /** State of the optimize controls (see optimize.js); undefined until the info is loaded */
  #optimize = undefined;
  #status = null;
  #loading = false;
  #dragDepth = 0;
  #connected = false;
  #els = {};

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    adoptStyles(this.shadowRoot, explorerStyles);
  }

  /** The folder shown. */
  get path() {
    return this.#path;
  }

  set path(value) {
    this.setAttribute('path', value);
  }

  /** The selected file or folder, or null. */
  get selected() {
    return this.#selected;
  }

  /** The API client, for hosts that want to call the API themselves. */
  get client() {
    return this.#client;
  }

  connectedCallback() {
    this.#connected = true;
    if (!this.#els.layout) this.#build();
    this.#reconnect();
  }

  disconnectedCallback() {
    this.#connected = false;
  }

  attributeChangedCallback(name, oldValue, newValue) {
    if (!this.#connected || oldValue === newValue) return;
    if (name === 'path') {
      if (newValue && newValue !== this.#path) this.open(newValue);
    } else if (name === 'lang') {
      this.#build();
      this.#render();
    } else if (name === 'selectable' || name === 'path-prefix') {
      this.#renderDetails();
    } else if (name === 'optimize') {
      if (this.#info) this.#optimize = initialOptimize(this.#info.optimize, newValue);
      this.#renderOptimize();
    } else {
      this.#reconnect();
    }
  }

  /** Shows a folder. */
  async open(path) {
    this.#path = path || '/';
    this.#selected = null;
    if (this.getAttribute('path') !== this.#path) this.setAttribute('path', this.#path);
    await this.#loadFolder();
  }

  /** Loads everything again from the server. */
  async refresh() {
    await Promise.all([this.#loadInfo(), this.#loadTree(), this.#loadFolder()]);
  }

  get #t() {
    return translator(languageOf(this));
  }

  get #lang() {
    return languageOf(this);
  }

  get #canManage() {
    return Boolean(this.#info?.can?.manage);
  }

  /** The owner's quota is used up: nothing more can be uploaded. */
  get #full() {
    return Boolean(this.#info && quotaState(this.#info)?.full);
  }

  #reconnect() {
    const endpoint = this.getAttribute('endpoint');
    if (!endpoint) return;
    const csrfToken = this.getAttribute('csrf-token') ?? document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') ?? '';
    this.#client = new TansuClient({ endpoint, owner: this.getAttribute('owner') || '', csrfToken });
    this.#path = this.getAttribute('path') || '/';
    this.#selected = null;
    this.#optimize = undefined;
    this.refresh();
  }

  // Answers to an older client (endpoint or owner changed since) or for another folder are dropped,
  // so a slow response cannot overwrite a newer one.
  async #loadInfo() {
    const client = this.#client;
    try {
      const info = await client.info();
      if (client !== this.#client) return;
      this.#info = info;
      // Keep what the person chose while the info reloads after uploads
      if (this.#optimize === undefined) this.#optimize = initialOptimize(info.optimize, this.getAttribute('optimize'));
    } catch (error) {
      if (client !== this.#client) return;
      this.#fail(error);
    }
    this.#renderToolbar();
    this.#renderOptimize();
    this.#renderUsage();
    this.#renderDetails();
  }

  async #loadTree() {
    const client = this.#client;
    try {
      const { root } = await client.tree();
      if (client !== this.#client) return;
      this.#tree = root;
    } catch (error) {
      if (client !== this.#client) return;
      this.#tree = null;
      this.#fail(error);
    }
    this.#renderTree();
  }

  async #loadFolder() {
    const client = this.#client;
    const path = this.#path;
    const stale = () => client !== this.#client || path !== this.#path;
    this.#loading = true;
    this.#renderGrid();
    try {
      const listing = await client.folder(path);
      if (stale()) return;
      this.#listing = listing;
    } catch (error) {
      if (stale()) return;
      if (error instanceof TansuError && error.code === 'not_found' && this.#path !== '/') {
        this.#path = '/';
        this.setAttribute('path', '/');
        this.#loading = false;
        return this.#loadFolder();
      }
      this.#listing = null;
      this.#fail(error);
    }
    this.#loading = false;
    if (this.#selected && !this.#items().some((item) => item.path === this.#selected.path)) this.#selected = null;
    this.#render();
  }

  #items() {
    return this.#listing ? [...this.#listing.folders, ...this.#listing.files] : [];
  }

  #build() {
    const t = this.#t;
    const input = h('input', { type: 'file', multiple: true, hidden: true, onchange: (event) => {
      this.#upload([...event.target.files]);
      event.target.value = '';
    } });
    this.#els = {
      input,
      tree: h('nav', { class: 'tree', part: 'tree', 'aria-label': t('root') }),
      crumbs: h('div', { class: 'crumbs' }),
      buttons: h('div', { class: 'actions' }),
      limits: h('p', { class: 'limits', part: 'limits', hidden: true }),
      optimize: h('div', { class: 'optimize', part: 'optimize', hidden: true }),
      grid: h('div', { class: 'grid', part: 'grid', role: 'listbox', 'aria-label': t('root') }),
      uploads: h('ul', { class: 'uploads', part: 'uploads' }),
      status: h('div', { class: 'status', role: 'status', 'aria-live': 'polite' }),
      usage: h('div', { class: 'usage', part: 'usage' }),
      details: h('aside', { class: 'details', part: 'details' }),
      resizer: h('div', {
        class: 'resizer', part: 'resizer', role: 'separator', 'aria-orientation': 'vertical',
        'aria-label': t('resize'), onpointerdown: (event) => this.#startResize(event),
      }),
      drop: h('div', { class: 'drop', hidden: true }, t('dropHere')),
      dialog: h('dialog', { part: 'dialog' }),
    };
    const main = h('div', { class: 'main' },
      h('div', { class: 'toolbar', part: 'toolbar' }, this.#els.crumbs, this.#els.buttons),
      this.#els.limits,
      this.#els.optimize,
      this.#els.grid, this.#els.uploads, this.#els.status, this.#els.usage, this.#els.drop);
    main.addEventListener('dragenter', (event) => this.#onDrag(event, 1));
    main.addEventListener('dragleave', (event) => this.#onDrag(event, -1));
    main.addEventListener('dragover', (event) => {
      if (this.#canManage && event.dataTransfer?.types.includes('Files')) event.preventDefault();
    });
    main.addEventListener('drop', (event) => {
      if (!this.#canManage) return;
      event.preventDefault();
      this.#dragDepth = 0;
      this.#els.drop.hidden = true;
      if (this.#full) {
        this.#status = this.#fullMessage();
        this.#renderStatus();
        return;
      }
      this.#upload([...(event.dataTransfer?.files || [])]);
    });
    this.#els.layout = h('div', { class: 'layout', part: 'layout' }, this.#els.tree, main, this.#els.resizer, this.#els.details);
    replace(this.shadowRoot, this.#els.layout, input, this.#els.dialog);
  }

  /** Drags the divider between the file area and the details/preview: the preview grows and the file area shrinks. */
  #startResize(event) {
    event.preventDefault();
    const layout = this.#els.layout;
    const resizer = this.#els.resizer;
    const right = this.#els.details.getBoundingClientRect().right;
    const max = layout.getBoundingClientRect().width * 0.6;
    const onMove = (move) => {
      const width = Math.max(160, Math.min(max, right - move.clientX));
      layout.style.setProperty('--details-w', `${width}px`);
    };
    const onUp = () => {
      resizer.removeEventListener('pointermove', onMove);
      resizer.removeEventListener('pointerup', onUp);
      try { resizer.releasePointerCapture(event.pointerId); } catch { /* was not captured */ }
    };
    try { resizer.setPointerCapture(event.pointerId); } catch { /* capture unsupported */ }
    resizer.addEventListener('pointermove', onMove);
    resizer.addEventListener('pointerup', onUp);
  }

  #onDrag(event, step) {
    if (!this.#canManage || !event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    this.#dragDepth = Math.max(0, this.#dragDepth + step);
    this.#els.drop.hidden = this.#dragDepth === 0;
  }

  #render() {
    this.#renderTree();
    this.#renderToolbar();
    this.#renderOptimize();
    this.#renderGrid();
    this.#renderDetails();
    this.#renderUploads();
    this.#renderUsage();
    this.#renderStatus();
  }

  #renderTree() {
    const t = this.#t;
    const node = (folder) => h('li', {},
      h('button', {
        type: 'button',
        'aria-current': folder.path === this.#path ? 'true' : 'false',
        title: folder.path,
        onclick: () => this.open(folder.path),
      }, folder.path === '/' ? t('root') : folder.name),
      folder.folders.length ? h('ul', {}, folder.folders.map(node)) : null);
    replace(this.#els.tree, this.#tree ? h('ul', {}, node(this.#tree)) : null);
  }

  #renderToolbar() {
    const t = this.#t;
    const segments = this.#path === '/' ? [] : this.#path.slice(1).split('/');
    const crumbs = [h('button', { type: 'button', onclick: () => this.open('/') }, t('root'))];
    segments.forEach((name, index) => {
      const path = `/${segments.slice(0, index + 1).join('/')}`;
      crumbs.push(h('span', { 'aria-hidden': 'true' }, '/'));
      crumbs.push(index === segments.length - 1
        ? h('strong', { 'aria-current': 'page' }, name)
        : h('button', { type: 'button', onclick: () => this.open(path) }, name));
    });
    replace(this.#els.crumbs, crumbs);

    if (this.#info) {
      this.#els.input.accept = this.#info.accept
        .flatMap((type) => [type.type, ...type.extensions.map((extension) => `.${extension}`)]).join(',');
    }
    const full = this.#full;
    replace(this.#els.buttons, this.#canManage ? [
      iconButton('folderPlus', t('newFolder'), { onclick: () => this.#createFolder() }),
      iconButton('upload', t('upload'), {
        class: 'primary',
        disabled: full,
        title: full ? this.#fullMessage() : t('upload'),
        onclick: () => this.#els.input.click(),
      }),
    ] : null);
    this.#renderLimits();
  }

  /** The largest file (per group) and the accepted types, next to the upload button. */
  #renderLimits() {
    const element = this.#els.limits;
    element.hidden = !this.#info || !this.#canManage;
    if (element.hidden) {
      replace(element);
      return;
    }
    const t = this.#t;
    const lang = this.#lang;
    const { sizes, types } = limitsSummary(this.#info);
    const parts = sizes.map(({ group, max }) => {
      const size = formatSize(max, lang);
      if (!group) return t('limits.one', { max: size });
      const label = t(`limits.${group}`, { max: size });
      // A custom group has no label of its own: name it generically rather than show the raw key
      return label === `limits.${group}` ? t('limits.group', { group, max: size }) : label;
    });
    replace(element, [...parts, types.join(', ')].join(' · '));
  }

  #fullMessage() {
    const t = this.#t;
    const lang = this.#lang;
    const { usage, limits } = this.#info;
    const state = quotaState(this.#info);
    return state?.reason === 'files'
      ? t('quotaFull.files', { files: usage.files, maxFiles: limits.files })
      : t('quotaFull.size', { size: formatSize(usage.size, lang), total: formatSize(limits.total_size, lang) });
  }

  /** The optimize controls above the grid: a choice (original / presets / custom), custom values and a hint. */
  #renderOptimize() {
    const t = this.#t;
    const state = this.#optimize;
    const offer = this.#info?.optimize;
    const element = this.#els.optimize;
    element.hidden = !state || !this.#canManage;
    if (element.hidden) {
      replace(element);
      return;
    }
    const lang = this.#lang;
    const describe = (preset) => [
      preset.max_width !== null || preset.max_height !== null ? t('optimizeSize', { width: preset.max_width ?? '–', height: preset.max_height ?? '–' }) : null,
      preset.quality !== null ? t('optimizeQuality', { quality: preset.quality }) : null,
    ].filter(Boolean).join(' · ');
    const select = h('select', {
      'aria-label': t('optimize'),
      onchange: (event) => {
        state.choice = event.target.value;
        this.#renderOptimize();
      },
    },
    h('option', { value: 'none' }, t('optimizeNone')),
    offer.presets.map((preset) => h('option', { value: preset.key }, `${labelOf(preset.label, lang)} (${describe(preset)})`)),
    offer.custom ? h('option', { value: 'custom' }, t('optimizeCustom')) : null);
    select.value = state.choice;

    const hintText = h('p', { class: 'optimize-hint', id: 'tansu-optimize-hint', hidden: true }, t('optimizeHint'));
    const hint = h('button', {
      type: 'button',
      class: 'hint',
      title: t('optimizeHint'),
      'aria-label': t('optimizeHintLabel'),
      'aria-expanded': 'false',
      'aria-controls': 'tansu-optimize-hint',
      onclick: (event) => {
        hintText.hidden = !hintText.hidden;
        event.currentTarget.setAttribute('aria-expanded', String(!hintText.hidden));
      },
    }, '?');

    const custom = state.choice === 'custom' && offer.custom ? this.#customInputs(state.custom, offer.custom) : null;
    replace(element, h('label', { class: 'choice' }, h('span', {}, t('optimize')), select), hint, custom, hintText);
  }

  #customInputs(values, ranges) {
    const t = this.#t;
    const number = (key, field, label) => {
      const range = ranges[field];
      return h('input', {
        type: 'number',
        min: range.min,
        max: range.max,
        step: 1,
        value: values[key],
        'aria-label': label,
        disabled: !values[key === 'quality' ? 'compress' : 'resize'],
        onchange: (event) => {
          const value = Number(event.target.value);
          if (Number.isInteger(value) && value >= range.min && value <= range.max) values[key] = value;
          else event.target.value = values[key];
        },
      });
    };
    const width = number('maxWidth', 'max_width', t('width'));
    const height = number('maxHeight', 'max_height', t('height'));
    const quality = number('quality', 'quality', t('quality'));
    const toggle = (key, inputs, label) => h('label', {}, h('input', {
      type: 'checkbox',
      checked: values[key],
      onchange: (event) => {
        values[key] = event.target.checked;
        for (const input of inputs) input.disabled = !values[key];
      },
    }), label);
    return h('div', { class: 'custom' },
      h('span', { class: 'field' }, toggle('resize', [width, height], t('resize')), width, h('span', { 'aria-hidden': 'true' }, '×'), height, h('span', {}, 'px')),
      h('span', { class: 'field' }, toggle('compress', [quality], t('compress')), quality, h('span', {}, '%')));
  }

  #renderGrid() {
    const t = this.#t;
    if (this.#loading && !this.#listing) {
      replace(this.#els.grid, h('p', { class: 'message' }, t('loading')));
      return;
    }
    const items = this.#items();
    if (!items.length) {
      replace(this.#els.grid, h('p', { class: 'message' }, this.#listing ? t('empty') : ''));
      return;
    }
    replace(this.#els.grid, items.map((item) => {
      const isFolder = !('size' in item);
      const thumb = isFolder
        ? icon(ICONS.folder)
        : item.type.startsWith('image/')
          ? h('img', { src: item.url, alt: '', loading: 'lazy', decoding: 'async' })
          : fileIcon(item.type);
      const tile = h('button', {
        type: 'button',
        class: 'tile',
        part: 'tile',
        role: 'option',
        title: item.name,
        'aria-selected': this.#selected?.path === item.path ? 'true' : 'false',
        dataset: { path: item.path },
        onclick: () => this.#select(item),
        ondblclick: () => this.#activate(item),
        onkeydown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            this.#activate(item);
          } else if (event.key === 'Delete' && this.#canManage) {
            this.#delete(item);
          } else if (event.key === 'F2' && this.#canManage) {
            this.#rename(item);
          }
        },
      }, h('span', { class: 'thumb' }, thumb), h('span', { class: 'name' }, item.name));
      return tile;
    }));
  }

  #renderDetails() {
    const t = this.#t;
    const item = this.#selected;
    if (!item) {
      replace(this.#els.details, h('p', { class: 'hint' }, t('nothingSelected')));
      return;
    }
    const isFolder = !('size' in item);
    const manage = this.#canManage ? [
      iconButton('pencil', t('rename'), { onclick: () => this.#rename(item) }),
      iconButton('trash', t('delete'), { class: 'danger', onclick: () => this.#delete(item) }),
    ] : [];
    if (isFolder) {
      replace(this.#els.details,
        h('div', { class: 'preview' }, icon(ICONS.folder)),
        h('h3', {}, item.name),
        h('div', { class: 'actions' }, iconButton('open', t('open'), { onclick: () => this.open(item.path) }), manage));
      return;
    }
    const mode = this.#previewMode(item.type);
    if (mode === 'text') {
      this.#renderTextDetails(item, manage);
      return;
    }
    const lang = this.#lang;
    const preview = mode === 'image'
      ? h('img', { src: item.url, alt: item.name })
      : mode === 'video'
        ? h('video', { src: item.url, controls: true, preload: 'metadata', 'aria-label': item.name })
        : fileIcon(item.type);
    replace(this.#els.details,
      h('div', { class: 'preview', part: 'preview' }, preview),
      h('h3', {}, item.name),
      this.#filePath(item),
      this.#fileMeta(item),
      h('div', { class: 'actions' },
        this.hasAttribute('selectable') ? iconButton('check', t('choose'), { class: 'primary', onclick: () => this.#choose(item) }) : null,
        mode === 'none' ? null : iconLink('open', mode === 'link' ? t('openInNewTab') : t('open'), { href: item.url, target: '_blank', rel: 'noopener', part: 'link' }),
        iconLink('download', t('download'), { href: item.url, download: item.name, part: 'download' }),
        manage));
  }

  /** The preview mode of a type, from the server's accept list, falling back to the media group. */
  #previewMode(type) {
    const found = this.#info?.accept?.find((entry) => entry.type === type);
    if (found?.preview) return found.preview;
    const group = fileGroup(type);
    return group === 'image' ? 'image' : group === 'video' ? 'video' : 'link';
  }

  /** The size / type / modified list shown for a file. */
  #fileMeta(item) {
    const t = this.#t;
    const lang = this.#lang;
    return h('dl', {},
      h('dt', {}, t('size')), h('dd', {}, formatSize(item.size, lang)),
      h('dt', {}, t('type')), h('dd', {}, item.type),
      h('dt', {}, t('modified')), h('dd', {}, formatDate(item.modified, lang)));
  }

  /** Under the name, when path-prefix is set: the path the host expects (path-prefix + the file's path) and a button that copies it. */
  #filePath(item) {
    if (!this.hasAttribute('path-prefix')) return null;
    const t = this.#t;
    const value = this.getAttribute('path-prefix').replace(/\/+$/, '') + item.path;
    const status = h('span', { class: 'copy-status', role: 'status' });
    const copy = iconButton('copy', t('copy'), {
      class: 'copy',
      onclick: async () => {
        status.textContent = (await copyText(value)) ? t('copied') : t('copyFailed');
      },
    });
    return h('p', { class: 'copy-path' }, h('code', { part: 'path' }, value), copy, status);
  }

  /** Details of a text file: an in-place editor when the file can be managed, otherwise a read-only view. */
  #renderTextDetails(item, manage) {
    const t = this.#t;
    if (!this.#editor || this.#editor.path !== item.path) {
      this.#editor = { path: item.path, text: '', loading: true, saving: false, dirty: false, saved: false, error: null };
      this.#loadEditor(item);
    }
    const editor = this.#editor;
    const canManage = this.#canManage;
    const status = h('span', { class: 'editor-status', role: 'status' },
      editor.error ? this.#message(editor.error) : editor.saving ? t('saving') : editor.saved && !editor.dirty ? t('saved') : '');
    const save = canManage
      ? iconButton('check', t('save'), { class: 'primary', disabled: !editor.dirty || editor.saving || editor.loading ? true : null, onclick: () => this.#saveEditor(item) })
      : null;
    const textarea = h('textarea', {
      class: 'editor',
      part: 'editor',
      spellcheck: 'false',
      wrap: 'off',
      'aria-label': item.name,
      readonly: canManage ? null : true,
      disabled: editor.loading ? true : null,
      oninput: (event) => {
        editor.text = event.target.value;
        editor.dirty = true;
        editor.saved = false;
        editor.error = null;
        if (save) save.disabled = false;
        status.textContent = '';
      },
    }, editor.loading ? '' : editor.text);
    replace(this.#els.details,
      h('div', { class: 'preview editor-preview', part: 'preview' }, editor.loading ? h('p', { class: 'hint' }, t('loading')) : textarea),
      h('h3', {}, item.name),
      this.#filePath(item),
      this.#fileMeta(item),
      h('div', { class: 'actions' },
        save,
        status,
        iconLink('open', t('openInNewTab'), { href: item.url, target: '_blank', rel: 'noopener', part: 'link' }),
        manage));
  }

  async #loadEditor(item) {
    try {
      const text = await this.#client.text(item.url);
      if (this.#editor?.path !== item.path) return;
      this.#editor.text = text;
      this.#editor.loading = false;
    } catch (error) {
      if (this.#editor?.path !== item.path) return;
      this.#editor.loading = false;
      this.#editor.error = error;
    }
    if (this.#selected?.path === item.path) this.#renderDetails();
  }

  async #saveEditor(item) {
    if (!this.#editor || this.#editor.saving || this.#editor.loading) return;
    this.#editor.saving = true;
    this.#editor.error = null;
    this.#renderDetails();
    const saved = await this.#run(() => this.#client.updateFile(item.path, this.#editor.text));
    if (!this.#editor || this.#editor.path !== item.path) return;
    this.#editor.saving = false;
    if (!saved) {
      this.#renderDetails();
      return;
    }
    this.#editor.dirty = false;
    this.#editor.saved = true;
    this.#changed('file-edited', item.path, saved);
    this.#selected = saved;
    await Promise.all([this.#loadInfo(), this.#loadFolder()]);
  }

  #renderUploads() {
    const t = this.#t;
    replace(this.#els.uploads, this.#uploads.map((upload) => h('li', {},
      h('span', {}, upload.name),
      h('span', { class: upload.error ? 'error' : '' }, upload.error ? this.#message(upload.error, upload.max) : upload.done ? t('uploaded') : `${Math.round(upload.progress * 100)}%`),
      upload.done || upload.error ? null : h('progress', { max: 1, value: upload.progress }),
      // Optimization was asked for but not done: stays until the person closes it
      upload.warning ? h('div', { class: 'warning', role: 'alert' },
        h('span', {}, this.#skipped(upload.warning)),
        h('button', {
          type: 'button',
          class: 'dismiss',
          'aria-label': t('close'),
          onclick: () => {
            this.#uploads = this.#uploads.filter((other) => other !== upload);
            this.#renderUploads();
          },
        }, '×')) : null)));
  }

  #skipped(reason) {
    const t = this.#t;
    const key = `skipped.${reason}`;
    const text = t(key);
    return text === key ? t('skipped.other', { reason }) : text;
  }

  #renderUsage() {
    const info = this.#info;
    if (!info) {
      replace(this.#els.usage);
      return;
    }
    const t = this.#t;
    const lang = this.#lang;
    const { usage, limits } = info;
    const state = quotaState(info);
    if (!state) {
      replace(this.#els.usage, t('usageNoLimit', { size: formatSize(usage.size, lang), files: usage.files }));
      return;
    }
    const percent = Math.round(state.fraction * 100);
    replace(this.#els.usage,
      h('div', {
        class: `meter ${state.level}`,
        part: 'meter',
        role: 'meter',
        'aria-label': t('usageLabel'),
        'aria-valuemin': 0,
        'aria-valuemax': 100,
        'aria-valuenow': percent,
      }, h('span', { style: `width: ${percent}%` })),
      h('span', {}, t('usage', {
        size: formatSize(usage.size, lang),
        total: limits.total_size === null ? '∞' : formatSize(limits.total_size, lang),
        files: usage.files,
        maxFiles: limits.files === null ? '∞' : limits.files,
      })),
      state.full && this.#canManage ? h('span', { class: 'quota-full' }, this.#fullMessage()) : null);
  }

  #renderStatus() {
    replace(this.#els.status, this.#status ? h('span', { class: 'error' }, this.#status) : null);
  }

  #select(item) {
    this.#selected = item;
    for (const tile of this.#els.grid.querySelectorAll('.tile')) {
      tile.setAttribute('aria-selected', tile.dataset.path === item.path ? 'true' : 'false');
    }
    this.#renderDetails();
  }

  #activate(item) {
    if (!('size' in item)) {
      this.open(item.path);
    } else if (this.hasAttribute('selectable')) {
      this.#choose(item);
    } else {
      this.#select(item);
    }
  }

  #choose(file) {
    this.dispatchEvent(new CustomEvent('tansu-select', { detail: { file }, bubbles: true, composed: true }));
  }

  #changed(action, path, item = null) {
    this.dispatchEvent(new CustomEvent('tansu-change', { detail: { action, path, item }, bubbles: true, composed: true }));
  }

  #message(error, max = null) {
    const t = this.#t;
    if (!(error instanceof TansuError)) return t('error.other', { message: String(error?.message || error) });
    const key = `error.${error.code}`;
    const text = t(key, {
      message: error.message,
      max: this.#info ? formatSize(max ?? this.#info.limits.file_size, this.#lang) : '',
      types: this.#info ? this.#info.accept.map((type) => type.extensions[0].toUpperCase()).join(', ') : '',
    });
    return text === key ? t('error.other', { message: error.message }) : text;
  }

  #fail(error) {
    this.#status = this.#message(error);
    this.#renderStatus();
    this.dispatchEvent(new CustomEvent('tansu-error', { detail: { error }, bubbles: true, composed: true }));
  }

  async #run(action) {
    this.#status = null;
    this.#renderStatus();
    try {
      return await action();
    } catch (error) {
      this.#fail(error);
      return undefined;
    }
  }

  async #createFolder() {
    const name = await this.#ask(this.#t('newFolder'), this.#t('folderName'), '');
    if (name === null) return;
    const folder = await this.#run(() => this.#client.createFolder(this.#path, name));
    if (!folder) return;
    this.#changed('folder-created', folder.path, folder);
    await Promise.all([this.#loadTree(), this.#loadFolder()]);
  }

  async #rename(item) {
    const isFolder = !('size' in item);
    const extension = isFolder ? '' : item.name.slice(item.name.lastIndexOf('.'));
    const current = isFolder || !item.name.includes('.') ? item.name : item.name.slice(0, -extension.length);
    const name = await this.#ask(this.#t('rename'), this.#t('newName'), current, isFolder ? '' : extension);
    if (name === null || name === current) return;
    const renamed = await this.#run(() => (isFolder ? this.#client.renameFolder(item.path, name) : this.#client.renameFile(item.path, name)));
    if (!renamed) return;
    this.#changed(isFolder ? 'folder-renamed' : 'file-renamed', item.path, renamed);
    this.#selected = renamed;
    await Promise.all(isFolder ? [this.#loadTree(), this.#loadFolder()] : [this.#loadFolder()]);
  }

  async #delete(item) {
    const isFolder = !('size' in item);
    const t = this.#t;
    if (!(await this.#confirm(t(isFolder ? 'confirmDeleteFolder' : 'confirmDeleteFile', { name: item.name })))) return;
    const done = await this.#run(async () => {
      await (isFolder ? this.#client.deleteFolder(item.path) : this.#client.deleteFile(item.path));
      return true;
    });
    if (!done) return;
    this.#changed(isFolder ? 'folder-deleted' : 'file-deleted', item.path);
    this.#selected = null;
    await Promise.all([this.#loadInfo(), isFolder ? this.#loadTree() : null, this.#loadFolder()]);
  }

  /** Uploads files one after another into the current folder. */
  async #upload(files) {
    if (!files.length || !this.#canManage || this.#full) return;
    const folder = this.#path;
    const queue = files.map((file) => ({ file, name: file.name, progress: 0, done: false, error: null, max: null, warning: null }));
    const fields = optimizeFields(this.#optimize);
    this.#uploads = [...this.#uploads.filter((upload) => (!upload.done && !upload.error) || upload.warning), ...queue];
    this.#status = null;
    this.#render();
    for (const upload of queue) {
      upload.max = this.#info ? fileSizeLimit(this.#info, upload.file) : null;
      upload.error = this.#precheck(upload.file);
      if (upload.error) {
        this.#renderUploads();
        continue;
      }
      try {
        const stored = await this.#client.upload(folder, upload.file, {
          fields,
          onProgress: (fraction) => {
            upload.progress = fraction;
            this.#renderUploads();
          },
        });
        upload.done = true;
        upload.progress = 1;
        upload.warning = stored.optimization_skipped || null;
        this.#changed('file-uploaded', stored.path, stored);
      } catch (error) {
        upload.error = error;
        this.dispatchEvent(new CustomEvent('tansu-error', { detail: { error }, bubbles: true, composed: true }));
      }
      this.#renderUploads();
    }
    await Promise.all([this.#loadInfo(), folder === this.#path ? this.#loadFolder() : null]);
    setTimeout(() => {
      this.#uploads = this.#uploads.filter((upload) => !upload.done || upload.warning);
      this.#renderUploads();
    }, 3000);
  }

  /** Checks size and type before sending; the server checks again by content. */
  #precheck(file) {
    if (!this.#info) return null;
    if (file.size > fileSizeLimit(this.#info, file)) return new TansuError('file_too_large', 'The file is too large.');
    const extension = file.name.includes('.') ? file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase() : '';
    const accepted = this.#info.accept.some((type) => type.type === file.type || type.extensions.includes(extension));
    return accepted ? null : new TansuError('type_not_allowed', 'This type of file is not allowed.');
  }

  /** Asks for a name in a modal dialog; resolves to the text, or null when cancelled. */
  #ask(title, label, value, suffix = '') {
    const t = this.#t;
    const input = h('input', { type: 'text', required: true, value, 'aria-label': label });
    input.value = value;
    return this.#dialog((close) => h('form', { method: 'dialog', onsubmit: (event) => {
      event.preventDefault();
      if (input.value.trim()) close(input.value.trim());
    } },
    h('strong', {}, title),
    h('label', {}, label),
    suffix ? h('div', { class: 'actions', style: 'justify-content: stretch; align-items: center; flex-wrap: nowrap' }, input, h('span', {}, suffix)) : input,
    h('div', { class: 'actions' },
      h('button', { type: 'button', onclick: () => close(null) }, t('cancel')),
      h('button', { type: 'submit', class: 'primary' }, t('ok')))), input);
  }

  #confirm(message) {
    const t = this.#t;
    let ok;
    const view = (close) => h('form', { method: 'dialog', onsubmit: (event) => {
      event.preventDefault();
      close(true);
    } },
    h('p', { style: 'margin: 0' }, message),
    h('div', { class: 'actions' },
      h('button', { type: 'button', onclick: () => close(false) }, t('cancel')),
      ok = h('button', { type: 'submit', class: 'primary' }, t('delete'))));
    return this.#dialog(view, () => ok).then(Boolean);
  }

  #dialog(view, focus) {
    const dialog = this.#els.dialog;
    return new Promise((resolve) => {
      let settled = false;
      const close = (value) => {
        if (settled) return;
        settled = true;
        dialog.close();
        resolve(value);
      };
      replace(dialog, view(close));
      dialog.addEventListener('close', () => close(null), { once: true });
      dialog.showModal();
      const target = typeof focus === 'function' ? focus() : focus;
      target?.focus();
      target?.select?.();
    });
  }
}
