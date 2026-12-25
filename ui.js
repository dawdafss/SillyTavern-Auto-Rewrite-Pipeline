import { createFeedbackLibraryUI, renderMarkdown } from './feedback-library-ui.js?v=4.6.0';

function duration(ms) {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    return `${seconds}秒`;
}

const setText = (node, text) => {
    const next = String(text ?? '');
    if (node && node.textContent !== next) node.textContent = next;
};

const setHidden = (node, flag) => {
    const next = Boolean(flag);
    if (node && node.hidden !== next) node.hidden = next;
};

const setDisabled = (node, flag) => {
    const next = Boolean(flag);
    if (node && node.disabled !== next) node.disabled = next;
};

function createFloatingMenu() {
    const menu = document.createElement('div');
    menu.className = 'auto-rewrite-menu';
    menu.setAttribute('popover', 'manual');
    menu.setAttribute('role', 'listbox');
    menu.hidden = true;
    menu.innerHTML = `<div class="auto-rewrite-menu-search" hidden><i class="fa-solid fa-magnifying-glass" aria-hidden="true"></i><input type="search" placeholder="输入关键字筛选…" autocomplete="off" spellcheck="false" aria-label="筛选列表"></div><div class="auto-rewrite-menu-list"></div><p class="auto-rewrite-menu-empty" hidden>没有匹配项</p>`;
    const searchWrap = menu.querySelector('.auto-rewrite-menu-search');
    const searchInput = menu.querySelector('.auto-rewrite-menu-search input');
    const list = menu.querySelector('.auto-rewrite-menu-list');
    const empty = menu.querySelector('.auto-rewrite-menu-empty');

    let state = null;
    let closeTimer = null;

    const finishClose = () => {
        if ('hidePopover' in menu && menu.matches(':popover-open')) {
            try { menu.hidePopover(); } catch {}
        }
        menu.hidden = true;
        menu.classList.remove('is-closing');
        menu.remove();
    };

    const close = immediate => {
        if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
        if (!state) { finishClose(); return; }
        const prevAnchor = state.anchor;
        state = null;
        prevAnchor.setAttribute('aria-expanded', 'false');
        if (immediate) { finishClose(); return; }
        menu.classList.add('is-closing');
        closeTimer = setTimeout(() => { closeTimer = null; if (!state) finishClose(); }, 130);
    };

    const position = box => {
        const rect = box.getBoundingClientRect();
        const pad = 12;
        const width = Math.min(Math.max(rect.width, 280), window.innerWidth - pad * 2);
        const left = Math.max(pad, Math.min(rect.left, window.innerWidth - width - pad));
        const below = window.innerHeight - rect.bottom - pad - 6;
        const above = rect.top - pad - 6;
        const placeAbove = below < 72 && above > below;
        const avail = Math.max(0, placeAbove ? above : below);
        const maxHeight = Math.min(340, Math.max(88, avail));
        menu.style.width = `${Math.round(width)}px`;
        menu.style.left = `${Math.round(left)}px`;
        list.style.maxHeight = `${Math.round(maxHeight - (searchWrap.hidden ? 10 : 48))}px`;
        if (placeAbove) {
            menu.style.top = 'auto';
            menu.style.bottom = `${Math.round(window.innerHeight - rect.top + 6)}px`;
            menu.dataset.side = 'top';
        } else {
            menu.style.bottom = 'auto';
            menu.style.top = `${Math.round(rect.bottom + 6)}px`;
            menu.dataset.side = 'bottom';
        }
    };

    const setHighlight = (btn, ensureVisible = false) => {
        for (const el of list.querySelectorAll('.auto-rewrite-menu-item.is-active')) el.classList.remove('is-active');
        if (!btn) return;
        btn.classList.add('is-active');
        if (!ensureVisible) return;
        const top = btn.offsetTop - list.offsetTop;
        const bottom = top + btn.offsetHeight;
        if (top < list.scrollTop) list.scrollTop = top - 4;
        else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight + 4;
    };

    const pickItem = value => {
        const pick = state?.onPick;
        close();
        pick?.(value);
    };

    const renderItems = (query = '') => {
        if (!state) return;
        const q = query.trim().toLowerCase();
        const filtered = q
            ? state.items.filter(item => `${item.label} ${item.tag || ''} ${item.sub || ''}`.toLowerCase().includes(q))
            : state.items;
        list.replaceChildren(...filtered.map(item => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'auto-rewrite-menu-item';
            btn.setAttribute('role', 'option');
            btn.dataset.value = item.value;
            const active = String(item.value) === String(state.value);
            btn.setAttribute('aria-selected', String(active));
            if (item.disabled) btn.disabled = true;

            const main = document.createElement('span');
            main.className = 'auto-rewrite-menu-text';
            const title = document.createElement('span');
            title.className = 'auto-rewrite-menu-label';
            title.textContent = item.label;
            title.title = item.label;
            main.append(title);
            if (item.sub && item.sub !== item.label) {
                const sub = document.createElement('small');
                sub.className = 'auto-rewrite-menu-sub';
                sub.textContent = item.sub;
                main.append(sub);
            }
            btn.append(main);
            if (item.tag) {
                const tag = document.createElement('span');
                tag.className = 'auto-rewrite-menu-tag';
                tag.textContent = item.tag;
                btn.append(tag);
            }
            const check = document.createElement('i');
            check.className = 'fa-solid fa-check auto-rewrite-menu-check';
            check.setAttribute('aria-hidden', 'true');
            btn.append(check);
            btn.addEventListener('pointerenter', () => { if (!btn.disabled) setHighlight(btn, false); });
            btn.addEventListener('click', () => pickItem(item.value));
            return btn;
        }));
        empty.hidden = filtered.length > 0;
        const initial = list.querySelector('[aria-selected="true"]') ?? list.querySelector('.auto-rewrite-menu-item:not(:disabled)');
        setHighlight(initial);
    };

    searchInput.addEventListener('input', () => renderItems(searchInput.value));

    const open = ({ anchor, box = anchor, items, value, onPick, focusSearch = true, keepOpen = false }) => {
        if (state?.anchor === anchor) { if (!keepOpen) close(); return; }
        close(true);
        if (!items.length) return;
        state = { anchor, box, items, value, onPick };
        anchor.setAttribute('aria-expanded', 'true');
        const host = anchor.closest('dialog') ?? document.body;
        host.append(menu);
        menu.classList.remove('is-closing');
        searchWrap.hidden = items.length < 7;
        searchInput.placeholder = `搜索 ${items.filter(i => !i.disabled).length} 个选项…`;
        searchInput.value = '';
        renderItems('');
        menu.hidden = false;
        if ('showPopover' in menu) {
            try { menu.showPopover(); } catch {}
        }
        position(box);
        const selected = list.querySelector('[aria-selected="true"]');
        if (selected) list.scrollTop = Math.max(0, selected.offsetTop - list.offsetTop - list.clientHeight / 2 + selected.offsetHeight / 2);
        if (focusSearch && !searchWrap.hidden && window.innerWidth > 640) searchInput.focus({ preventScroll: true });
    };

    const update = ({ anchor, items, value }) => {
        if (state?.anchor !== anchor || JSON.stringify([state.items, state.value]) === JSON.stringify([items, value])) return;
        const highlighted = list.querySelector('.is-active')?.dataset.value;
        const scroll = list.scrollTop;
        state.items = items; state.value = value;
        searchWrap.hidden = items.length < 7;
        searchInput.placeholder = `搜索 ${items.filter(i => !i.disabled).length} 个选项…`;
        renderItems(searchInput.value);
        const previous = [...list.querySelectorAll('.auto-rewrite-menu-item:not(:disabled)')]
            .find(item => item.dataset.value === highlighted);
        if (previous) setHighlight(previous);
        list.scrollTop = scroll;
        position(state.box);
    };

    const handlePointerDown = event => {
        if (!state) return;
        const target = event.target;
        if (target instanceof Node && (menu.contains(target) || state.anchor.contains(target) || state.box.contains(target))) return;
        close();
    };
    const handleKeyDown = event => {
        if (!state) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            const anchor = state.anchor;
            close();
            anchor.focus({ preventScroll: true });
            return;
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const opts = [...list.querySelectorAll('.auto-rewrite-menu-item:not(:disabled)')];
            if (!opts.length) return;
            const idx = opts.findIndex(el => el.classList.contains('is-active'));
            const step = event.key === 'ArrowDown' ? 1 : -1;
            const next = idx === -1 ? (step > 0 ? 0 : opts.length - 1) : (idx + step + opts.length) % opts.length;
            setHighlight(opts[next], true);
            return;
        }
        if (event.key === 'Enter' && (event.target === searchInput || menu.contains(event.target))) {
            const active = list.querySelector('.auto-rewrite-menu-item.is-active:not(:disabled)');
            if (!active) return;
            event.preventDefault();
            event.stopPropagation();
            pickItem(active.dataset.value ?? '');
        }
    };
    const handleViewportChange = event => {
        if (!state) return;
        if (event?.type === 'scroll' && event.target instanceof Node && menu.contains(event.target)) return;
        close(true);
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleViewportChange);
    document.addEventListener('scroll', handleViewportChange, true);

    return {
        open,
        update,
        close: () => close(false),
        isOpen: () => Boolean(state),
        isOpenFor: anchor => state?.anchor === anchor,
        destroy() {
            close(true);
            document.removeEventListener('pointerdown', handlePointerDown, true);
            document.removeEventListener('keydown', handleKeyDown, true);
            window.removeEventListener('resize', handleViewportChange);
            document.removeEventListener('scroll', handleViewportChange, true);
        },
    };
}

function setDropdownButton(btn, items, value) {
    const matched = items.find(i => String(i.value) === String(value)) ?? items[0];
    setText(btn.querySelector('[data-btn-label]'), matched?.label || '');
    const tagEl = btn.querySelector('[data-btn-tag]');
    const tag = matched?.tag || '';
    setHidden(tagEl, !tag);
    setText(tagEl, tag);
    const nextItemsJson = JSON.stringify(items);
    if (btn.dataset.items !== nextItemsJson) btn.dataset.items = nextItemsJson;
    btn.dataset.value = String(value);
}

const MODE_OPTIONS = [
    { value: 'pipeline', label: '流水线预生成（1次请求 · 1倍等待）', tag: '推荐', sub: '本轮修订正文 + 后台隐藏预演下一轮初稿' },
    { value: 'serial', label: '经典串行双轮（2次请求 · 同楼翻页）', tag: '原版', sub: '首轮生成完后再发起第2次请求重写' },
];

const THEME_OPTIONS = [
    { value: 'dark', label: '夜间深色（高对比护眼 · 默认）', tag: '夜间', sub: '清晰亮白文字 + 深邃磨砂暗底，适合暗光环境' },
    { value: 'light', label: '日间明亮（清爽白昼 · 高清易读）', tag: '日间', sub: '暖白纸感底色 + 深墨高对比文字，彻底告别暗沉看不清' },
    { value: 'auto', label: '跟随酒馆 / 系统亮暗（自动感应）', tag: '自动', sub: '自动识别当前酒馆主题底色明暗切换日间或夜间' },
];

function detectSillyTavernIsLight() {
    if (typeof document === 'undefined') return false;
    try {
        const raw = getComputedStyle(document.documentElement).getPropertyValue('--SmartThemeBodyColor').trim()
            || (document.body ? getComputedStyle(document.body).color : '');
        const rgb = raw.match(/rgba?\(\s*(\d+)\s*[, ]\s*(\d+)\s*[, ]\s*(\d+)/i);
        if (rgb) {
            const lum = 0.299 * Number(rgb[1]) + 0.587 * Number(rgb[2]) + 0.114 * Number(rgb[3]);
            return lum < 128;
        }
        const hex = raw.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
        if (hex) {
            let h = hex[1];
            if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
            const r = parseInt(h.slice(0, 2), 16);
            const g = parseInt(h.slice(2, 4), 16);
            const b = parseInt(h.slice(4, 6), 16);
            return (0.299 * r + 0.587 * g + 0.114 * b) < 128;
        }
    } catch {}
    return Boolean(globalThis.matchMedia?.('(prefers-color-scheme: light)').matches);
}

const TOOLBAR_MODE_OPTIONS = [
    { value: 'inline', label: '楼层底部内嵌栏（跟随最新消息底部）', tag: '默认', sub: '嵌入最新回复底部，也可点右侧图标切为悬浮窗' },
    { value: 'floating', label: '自由拖动悬浮窗（独立悬浮球 · 防遮挡）', tag: '手机推荐', sub: '悬浮在屏幕任意位置，不与前端状态栏卡片重叠' },
];

const DRAFT_WORDS_OPTIONS = [
    { value: '1500', label: '充实长文（不少于 1500～2200 字）', tag: '推荐', sub: '完整展开对话、动作神态与心理细节，拒绝简略大纲' },
    { value: '2500', label: '超长细写（不少于 2500～3500 字）', tag: '长文', sub: '适合大长篇预设，自动将长度下限抬升至 8192+' },
    { value: 'match', label: '与正式正文等长（1:1 对齐上文篇幅）', tag: '自适应', sub: '按本轮正式正文的实际体量同等规模起草' },
    { value: '800', label: '标准篇幅（不少于 800～1200 字）', tag: '轻量', sub: '省流快速预演，保留完整互动骨架与台词' },
];

const MAX_TOKENS_OPTIONS = [
    { value: '0', label: '跟随酒馆当前预设（不额外调整）', tag: '' },
    { value: '4096', label: '最低保障 4096 Tokens', tag: '基础' },
    { value: '6144', label: '最低保障 6144 Tokens（DeepSeek 适用）', tag: '推荐', sub: 'Gemini / Claude 高思考模型会自动抬升至 12288 防思考占满' },
    { value: '8192', label: '最低保障 8192 Tokens（长文 / DeepSeek 上限）', tag: '长文' },
    { value: '12288', label: '最低保障 12288 Tokens（高思考模型起步）', tag: '超长' },
    { value: '16384', label: '最低保障 16384 Tokens', tag: '极长' },
    { value: '24576', label: '最低保障 24576 Tokens（Gemini / Claude 深度思考）', tag: '思考专用' },
];

export function createRewriteUI({
    getSettings, getView, getUpdateState, onCheckUpdate, onPerformUpdate,
    onVersions, getRouting, onRoute, onRefreshModels,
    onMainProfile, onMainModel, onRefreshMainModels, onAuto, onQuickChange,
    onLibraryChange, onRewrite, onJump, onSaveNextDraft, onMutation,
}) {
    let settingsLauncher, settingsEntry, bar, floatWidget, dialog, inspectorDialog, observer, frame, poll, clock, shown;
    let lastRowScale = 1;
    let isDraggingFloat = false;

    const toolbarObserver = new ResizeObserver(() => {
        if (!bar?.parentElement || bar.hidden) return;
        const row = bar.firstElementChild;
        if (!row) return;
        const style = getComputedStyle(bar);
        const available = bar.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        if (available > 0 && row.offsetWidth > 0) {
            const nextScale = Math.round(Math.min(1, available / row.offsetWidth) * 1000) / 1000;
            if (Math.abs(nextScale - lastRowScale) > 0.012) {
                lastRowScale = nextScale;
                row.style.setProperty('--rewrite-row-scale', String(nextScale));
            }
        }
    });

    let inlineNetworkLabel;
    let disposed = false;
    const forms = new Set();
    const requests = new Map();
    let formSequence = 0;
    const menu = createFloatingMenu();

    const refresh = () => {
        if (disposed || frame || document.hidden) return;
        frame = requestAnimationFrame(() => { frame = null; render(); });
    };
    const onVisibility = () => {
        if (frame) { cancelAnimationFrame(frame); frame = null; }
        if (!document.hidden) refresh();
    };
    const resolveEffectiveTheme = (pref = getSettings()?.uiTheme) => {
        if (pref === 'light') return 'light';
        if (pref === 'auto') return detectSillyTavernIsLight() ? 'light' : 'dark';
        return 'dark';
    };

    const syncThemeButtons = effective => {
        if (typeof document === 'undefined') return;
        const isLight = effective === 'light';
        const iconClass = isLight ? 'fa-solid fa-moon' : 'fa-solid fa-sun';
        const nextLabel = isLight ? '夜间' : '日间';
        const tip = isLight ? '当前为日间明亮主题 · 点击切换为夜间深色' : '当前为夜间深色主题 · 点击切换为日间明亮';
        for (const btn of document.querySelectorAll('[data-theme-toggle]')) {
            const icon = btn.querySelector('i');
            if (icon && icon.className !== iconClass) icon.className = iconClass;
            const span = btn.querySelector('[data-theme-toggle-label]');
            if (span) setText(span, nextLabel);
            if (btn.title !== tip) btn.title = tip;
            btn.dataset.effectiveTheme = effective;
        }
    };

    const applyThemeToRoot = () => {
        if (typeof document === 'undefined') return 'dark';
        const effective = resolveEffectiveTheme(getSettings()?.uiTheme);
        if (document.documentElement.dataset.arTheme !== effective) {
            document.documentElement.dataset.arTheme = effective;
        }
        syncThemeButtons(effective);
        return effective;
    };

    const toggleThemeQuick = () => {
        const current = resolveEffectiveTheme(getSettings()?.uiTheme);
        const next = current === 'light' ? 'dark' : 'light';
        onRoute({ uiTheme: next });
        applyThemeToRoot();
        sync();
        refresh();
    };

    const library = createFeedbackLibraryUI({
        getSettings, createMenu: createFloatingMenu,
        onChange: () => { onLibraryChange(); sync(); refresh(); },
        onOpen: shell => { menu.close(); if (shell) requestAnimationFrame(() => applyThemeToRoot()); },
        onToggleTheme: toggleThemeQuick,
    });
    document.addEventListener('visibilitychange', onVisibility);

    const abortForm = (root, role) => {
        const prefix = `${root.dataset.formId}:${role ? `${role}` : ''}`;
        for (const [key, req] of requests) {
            if (key.startsWith(prefix)) { req.abort(); requests.delete(key); }
        }
    };
    const triggerRefresh = async (root, role, msgKey, fetcher) => {
        const key = `${root.dataset.formId}:${role}`;
        requests.get(key)?.abort();
        const request = new AbortController();
        const timeout = setTimeout(() => request.abort(), 20000);
        requests.set(key, request);
        root.dataset[msgKey] = '正在读取模型列表…'; sync();
        try {
            await fetcher(request.signal);
            if (requests.get(key) === request) delete root.dataset[msgKey];
        } catch (error) {
            if (requests.get(key) === request) root.dataset[msgKey] = request.signal.aborted
                ? '读取已取消或超时，可以手动填写型号' : error.message;
        } finally {
            clearTimeout(timeout);
            if (requests.get(key) === request) requests.delete(key);
            sync();
        }
    };

    const controls = () => {
        const root = document.createElement('div');
        root.className = 'auto-rewrite-controls';
        const seq = ++formSequence;
        root.dataset.formId = String(seq);
        root.innerHTML = `<section class="auto-rewrite-update-card" data-update-card data-state="idle" aria-label="插件版本与在线更新">
                <div class="auto-rewrite-update-info">
                    <span class="auto-rewrite-update-icon" data-update-icon><i class="fa-solid fa-code-branch" aria-hidden="true"></i></span>
                    <div class="auto-rewrite-update-text">
                        <div class="auto-rewrite-update-title">
                            <b data-update-headline>正文重写 · 流水线版</b>
                            <span class="auto-rewrite-version-pill" data-version-pill>v4.6.0</span>
                            <span class="auto-rewrite-update-new-pill" data-remote-pill hidden></span>
                        </div>
                        <small data-update-message>正在检查版本状态…</small>
                    </div>
                </div>
                <div class="auto-rewrite-update-actions">
                    <button type="button" class="auto-rewrite-update-primary" data-do-update hidden><i class="fa-solid fa-cloud-arrow-down" aria-hidden="true"></i><span>一键更新</span></button>
                    <a class="auto-rewrite-update-link is-zip" data-zip-link href="https://github.com/dawdafss/SillyTavern-Auto-Rewrite-Pipeline/archive/refs/heads/main.zip" target="_blank" rel="noopener noreferrer" hidden><i class="fa-solid fa-file-zipper" aria-hidden="true"></i><span>下载最新ZIP</span></a>
                    <button type="button" class="auto-rewrite-icon-button" data-check-update title="检查是否有新版本" aria-label="检查更新"><i class="fa-solid fa-arrows-rotate" aria-hidden="true"></i></button>
                    <a class="auto-rewrite-update-link is-icon" data-repo-link href="https://github.com/dawdafss/SillyTavern-Auto-Rewrite-Pipeline" target="_blank" rel="noopener noreferrer" title="打开 GitHub 仓库主页" aria-label="GitHub 仓库"><i class="fa-brands fa-github" aria-hidden="true"></i></a>
                </div>
            </section>
            <label class="auto-rewrite-setting-toggle"><span><b data-auto-title>开启流水线预生成重写</b></span><input type="checkbox" data-auto></label>
            <section class="auto-rewrite-preset-card auto-rewrite-pipeline-card" aria-label="运行模式与流水线配置">
                <div class="auto-rewrite-pipeline-head">
                    <h4><i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i>界面与流水线配置</h4>
                    <span class="auto-rewrite-model-badge is-accent" data-mode-badge>单次请求 · 1倍等待</span>
                </div>
                <div class="auto-rewrite-preset-grid">
                    <div class="auto-rewrite-preset-field is-full">
                        <span><i class="fa-solid fa-diagram-project" aria-hidden="true"></i>重写机制</span>
                        <button type="button" data-mode-select class="auto-rewrite-select-btn" aria-label="重写运行模式" aria-haspopup="listbox" aria-expanded="false">
                            <span class="auto-rewrite-select-text" data-btn-label></span><span class="auto-rewrite-select-tag" data-btn-tag hidden></span><i class="fa-solid fa-chevron-down auto-rewrite-caret" aria-hidden="true"></i>
                        </button>
                    </div>
                    <div class="auto-rewrite-preset-field">
                        <span><i class="fa-solid fa-circle-half-stroke" aria-hidden="true"></i>界面主题配色</span>
                        <button type="button" data-ui-theme class="auto-rewrite-select-btn" aria-label="插件界面日夜主题配色" aria-haspopup="listbox" aria-expanded="false">
                            <span class="auto-rewrite-select-text" data-btn-label></span><span class="auto-rewrite-select-tag" data-btn-tag hidden></span><i class="fa-solid fa-chevron-down auto-rewrite-caret" aria-hidden="true"></i>
                        </button>
                    </div>
                    <div class="auto-rewrite-preset-field">
                        <span><i class="fa-solid fa-window-restore" aria-hidden="true"></i>操作栏显示位置</span>
                        <button type="button" data-toolbar-mode class="auto-rewrite-select-btn" aria-label="操作栏显示形态" aria-haspopup="listbox" aria-expanded="false">
                            <span class="auto-rewrite-select-text" data-btn-label></span><span class="auto-rewrite-select-tag" data-btn-tag hidden></span><i class="fa-solid fa-chevron-down auto-rewrite-caret" aria-hidden="true"></i>
                        </button>
                    </div>
                    <div class="auto-rewrite-preset-field" data-draft-words-field>
                        <span><i class="fa-solid fa-pen-ruler" aria-hidden="true"></i>预演草稿目标字数</span>
                        <button type="button" data-draft-words class="auto-rewrite-select-btn" aria-label="下轮预演草稿目标字数" aria-haspopup="listbox" aria-expanded="false">
                            <span class="auto-rewrite-select-text" data-btn-label></span><span class="auto-rewrite-select-tag" data-btn-tag hidden></span><i class="fa-solid fa-chevron-down auto-rewrite-caret" aria-hidden="true"></i>
                        </button>
                    </div>
                    <div class="auto-rewrite-preset-field" data-tokens-field>
                        <span><i class="fa-solid fa-gauge-high" aria-hidden="true"></i>单次输出长度保障</span>
                        <button type="button" data-tokens-select class="auto-rewrite-select-btn" aria-label="输出长度最低保障" aria-haspopup="listbox" aria-expanded="false">
                            <span class="auto-rewrite-select-text" data-btn-label></span><span class="auto-rewrite-select-tag" data-btn-tag hidden></span><i class="fa-solid fa-chevron-down auto-rewrite-caret" aria-hidden="true"></i>
                        </button>
                    </div>
                </div>
                <div class="auto-rewrite-pipeline-switches" data-pipeline-options>
                    <label class="auto-rewrite-sub-toggle">
                        <div>
                            <b>修订前附带隐藏审稿核对</b>
                            <small>先在隐藏块内核对玩家真实输入偏差并挑出初稿 AI 味，再流式输出正式正文</small>
                        </div>
                        <input type="checkbox" data-pipeline-audit>
                    </label>
                </div>
            </section>
            <div data-feedback-library-placeholder></div>
            <details open class="auto-rewrite-model-card" aria-label="模型与 API 设置">
                <summary class="auto-rewrite-disclosure"><b>模型设置</b><span data-route-summary></span></summary>
                <div class="auto-rewrite-route-group" data-group="main">
                    <div class="auto-rewrite-route-title"><span class="auto-rewrite-role-tag">聊天与流水线主模型（全局）</span></div>
                    <div class="auto-rewrite-route-fields">
                        <div class="auto-rewrite-label"><span>API 配置</span><button type="button" class="auto-rewrite-select-btn" data-main-profile aria-haspopup="listbox" aria-expanded="false" aria-label="主 API 连接配置"><span class="auto-rewrite-select-text" data-btn-label></span><span class="auto-rewrite-select-tag" data-btn-tag hidden></span><i class="fa-solid fa-chevron-down auto-rewrite-caret" aria-hidden="true"></i></button></div>
                        <div class="auto-rewrite-label"><span>模型型号</span><div class="auto-rewrite-combo"><input type="text" autocomplete="off" spellcheck="false" data-main-model aria-label="主 API 模型型号"><button type="button" class="auto-rewrite-combo-btn auto-rewrite-picker-btn" data-main-picker aria-haspopup="listbox" aria-expanded="false" title="从列表选择主模型" aria-label="展开主模型列表"><i class="fa-solid fa-chevron-down" aria-hidden="true"></i></button><button type="button" class="auto-rewrite-combo-btn" data-refresh-main title="读取主 API 的模型列表" aria-label="刷新主 API 模型列表"><i class="fa-solid fa-rotate" aria-hidden="true"></i></button></div></div>
                    </div>
                    <p class="auto-rewrite-model-hint" data-main-hint hidden></p>
                </div>
                <div class="auto-rewrite-route-group" data-group="rewrite">
                    <div class="auto-rewrite-route-title"><span class="auto-rewrite-role-tag is-accent" data-rewrite-role-tag>手动单楼精修 / 串行重写专用</span></div>
                    <div class="auto-rewrite-route-fields">
                        <div class="auto-rewrite-label"><span>API 配置</span><button type="button" class="auto-rewrite-select-btn" data-profile aria-haspopup="listbox" aria-expanded="false" aria-label="重写使用的 API 配置"><span class="auto-rewrite-select-text" data-btn-label></span><span class="auto-rewrite-select-tag" data-btn-tag hidden></span><i class="fa-solid fa-chevron-down auto-rewrite-caret" aria-hidden="true"></i></button></div>
                        <div class="auto-rewrite-label"><span>模型型号</span><div class="auto-rewrite-combo"><input type="text" autocomplete="off" spellcheck="false" data-model aria-label="重写模型型号"><button type="button" class="auto-rewrite-combo-btn auto-rewrite-picker-btn" data-model-picker aria-haspopup="listbox" aria-expanded="false" title="从列表选择重写模型" aria-label="展开重写模型列表"><i class="fa-solid fa-chevron-down" aria-hidden="true"></i></button><button type="button" class="auto-rewrite-combo-btn" data-refresh-models title="读取重写 API 的模型列表" aria-label="刷新重写模型列表"><i class="fa-solid fa-rotate" aria-hidden="true"></i></button></div></div>
                    </div>
                    <p class="auto-rewrite-model-hint" data-model-hint></p>
                </div>
            </details>
            <p class="auto-rewrite-status" data-status role="status"></p>`;

        root.querySelector('[data-check-update]').addEventListener('click', () => { void onCheckUpdate?.(true); });
        root.querySelector('[data-do-update]').addEventListener('click', () => { void onPerformUpdate?.(); });
        root.querySelector('[data-auto]').addEventListener('change', event => { onAuto(event.target.checked); sync(); refresh(); });
        root.querySelector('[data-pipeline-audit]').addEventListener('change', event => {
            onRoute({ pipelineAudit: event.target.checked }); sync(); refresh();
        });
        root.querySelector('[data-feedback-library-placeholder]').replaceWith(library.summary());

        const openBtnMenu = (btn, onPick, box = btn, opts = {}) => {
            if (btn.disabled) return;
            const items = JSON.parse(btn.dataset.items || '[]');
            menu.open({ anchor: btn, box, items, value: btn.dataset.value || '', onPick, ...opts });
        };

        const uiThemeBtn = root.querySelector('[data-ui-theme]');
        uiThemeBtn.addEventListener('click', () => openBtnMenu(uiThemeBtn, value => {
            onRoute({ uiTheme: value }); applyThemeToRoot(); sync(); refresh();
        }));

        const toolbarModeBtn = root.querySelector('[data-toolbar-mode]');
        toolbarModeBtn.addEventListener('click', () => openBtnMenu(toolbarModeBtn, value => {
            onRoute({ toolbarMode: value }); sync(); refresh();
        }));

        const modeBtn = root.querySelector('[data-mode-select]');
        modeBtn.addEventListener('click', () => openBtnMenu(modeBtn, value => {
            onRoute({ mode: value }); sync(); refresh();
        }));

        const draftWordsBtn = root.querySelector('[data-draft-words]');
        draftWordsBtn.addEventListener('click', () => openBtnMenu(draftWordsBtn, value => {
            const patch = { draftWordCount: value };
            if (value === '2500' && (getSettings().minMaxTokens || 0) > 0 && getSettings().minMaxTokens < 8192) {
                patch.minMaxTokens = 8192;
            }
            onRoute(patch); sync(); refresh();
        }));

        const tokensBtn = root.querySelector('[data-tokens-select]');
        tokensBtn.addEventListener('click', () => openBtnMenu(tokensBtn, value => {
            onRoute({ minMaxTokens: Number(value) || 0 }); sync(); refresh();
        }));

        const mainProfileBtn = root.querySelector('[data-main-profile]');
        mainProfileBtn.addEventListener('click', () => openBtnMenu(mainProfileBtn, id => {
            abortForm(root, 'main');
            delete root.dataset.mainModelsMessage;
            onMainProfile(id);
        }));

        const mainModelInput = root.querySelector('[data-main-model]');
        const mainPickerBtn = root.querySelector('[data-main-picker]');
        const mainCombo = mainModelInput.closest('.auto-rewrite-combo');
        const commitMainModel = value => {
            const next = String(value ?? '').trim();
            if (!next || next === getRouting().mainModel) return;
            onMainModel(next);
        };
        const openMainModels = (opts = {}) => {
            openBtnMenu(mainPickerBtn, val => {
                if (!val) return;
                mainModelInput.value = val;
                commitMainModel(val);
            }, mainCombo, opts);
            const route = getRouting();
            if (menu.isOpenFor(mainPickerBtn) && route.mainCanFetch && !route.mainCatalogLoaded
                && !requests.has(`${root.dataset.formId}:main`)) {
                void triggerRefresh(root, 'main', 'mainModelsMessage', onRefreshMainModels);
            }
        };
        mainModelInput.addEventListener('click', () => {
            if (!mainPickerBtn.hidden && !mainPickerBtn.disabled) openMainModels({ keepOpen: true });
        });
        mainModelInput.addEventListener('change', () => commitMainModel(mainModelInput.value));
        mainModelInput.addEventListener('keydown', event => {
            if (event.key === 'ArrowDown' && !mainPickerBtn.hidden && !mainPickerBtn.disabled) {
                event.preventDefault();
                openMainModels();
                return;
            }
            if (event.key !== 'Enter') return;
            event.preventDefault();
            commitMainModel(mainModelInput.value);
        });
        mainPickerBtn.addEventListener('click', () => openMainModels());
        root.querySelector('[data-refresh-main]').addEventListener('click', () => triggerRefresh(root, 'main', 'mainModelsMessage', onRefreshMainModels));

        const profileBtn = root.querySelector('[data-profile]');
        profileBtn.addEventListener('click', () => openBtnMenu(profileBtn, id => {
            abortForm(root, 'rewrite');
            delete root.dataset.modelsMessage;
            onRoute({ profileId: id, model: '' }); sync(); refresh();
        }));

        const rewriteModelInput = root.querySelector('[data-model]');
        const rewritePickerBtn = root.querySelector('[data-model-picker]');
        const rewriteCombo = rewriteModelInput.closest('.auto-rewrite-combo');
        const openRewriteModels = (opts = {}) => {
            openBtnMenu(rewritePickerBtn, val => {
                rewriteModelInput.value = val;
                onRoute({ model: val }); sync();
            }, rewriteCombo, opts);
            const route = getRouting();
            if (menu.isOpenFor(rewritePickerBtn) && route.canFetch && !route.catalogLoaded
                && !requests.has(`${root.dataset.formId}:rewrite`)) {
                void triggerRefresh(root, 'rewrite', 'modelsMessage', onRefreshModels);
            }
        };
        rewriteModelInput.addEventListener('click', () => {
            if (!rewritePickerBtn.hidden && !rewritePickerBtn.disabled) openRewriteModels({ keepOpen: true });
        });
        rewriteModelInput.addEventListener('input', event => {
            onRoute({ model: event.target.value }); sync();
        });
        rewriteModelInput.addEventListener('keydown', event => {
            if (event.key === 'ArrowDown' && !rewritePickerBtn.hidden && !rewritePickerBtn.disabled) {
                event.preventDefault();
                openRewriteModels();
            }
        });
        rewritePickerBtn.addEventListener('click', () => openRewriteModels());
        root.querySelector('[data-refresh-models]').addEventListener('click', () => triggerRefresh(root, 'rewrite', 'modelsMessage', onRefreshModels));
        forms.add(root);
        return root;
    };

    /**
     * Heavy form/settings sync — ONLY invoked when settings/routing/update state changes or dialog opens.
     * NEVER called inside high-frequency render() ticks!
     */
    const sync = () => {
        if (disposed) return;
        applyThemeToRoot();
        const settings = getSettings();
        const upd = getUpdateState?.() ?? { currentVersion: '4.6.0', status: 'idle', hasUpdate: false, message: '' };
        const isPipeline = settings.mode === 'pipeline';

        if (settingsEntry) {
            setText(settingsEntry.querySelector('[data-entry-version]'), `v${upd.currentVersion}`);
            setHidden(settingsEntry.querySelector('[data-entry-update-dot]'), !upd.hasUpdate);
        }
        if (settingsLauncher) {
            settingsLauncher.dataset.auto = String(settings.auto);
            settingsLauncher.title = `正文重写设置 · ${isPipeline ? '流水线预生成' : '自动重写'}${settings.auto ? '已开启' : '已关闭'}`;
        }

        // Skip expensive getRouting() + structuredClone + library.sync() when no Settings dialog is open!
        if (!forms.size && !dialog) return;

        const route = getRouting();
        const viewState = getView();
        const busy = viewState.busy || viewState.pipelineBusy;
        library.sync();

        if (dialog) {
            setText(dialog.querySelector('[data-dialog-version]'), `v${upd.currentVersion}`);
        }

        for (const root of forms) {
            const uCard = root.querySelector('[data-update-card]');
            if (uCard) {
                uCard.dataset.state = upd.status || 'idle';
                setText(uCard.querySelector('[data-version-pill]'), `v${upd.currentVersion}`);
                const remotePill = uCard.querySelector('[data-remote-pill]');
                const showRemote = Boolean(upd.hasUpdate && upd.remoteVersion);
                setHidden(remotePill, !showRemote);
                if (showRemote) setText(remotePill, `→ v${String(upd.remoteVersion).replace(/^v/i, '')}`);
                setText(uCard.querySelector('[data-update-headline]'), upd.hasUpdate
                    ? '发现新版本可用'
                    : (upd.status === 'updated' ? '更新已完成' : '插件版本状态'));
                setText(uCard.querySelector('[data-update-message]'), upd.message || '');
                const iconEl = uCard.querySelector('[data-update-icon] i');
                const spinning = upd.status === 'checking' || upd.status === 'updating';
                iconEl.className = spinning
                    ? 'fa-solid fa-arrows-rotate fa-spin'
                    : upd.hasUpdate
                        ? 'fa-solid fa-circle-arrow-up'
                        : (upd.status === 'up_to_date' || upd.status === 'updated')
                            ? 'fa-solid fa-circle-check'
                            : upd.status === 'error'
                                ? 'fa-solid fa-triangle-exclamation'
                                : 'fa-solid fa-code-branch';
                const doUpdateBtn = uCard.querySelector('[data-do-update]');
                setHidden(doUpdateBtn, !(upd.hasUpdate && upd.gitAvailable !== false) && upd.status !== 'updating');
                setDisabled(doUpdateBtn, spinning || busy);
                setText(doUpdateBtn.querySelector('span'), upd.status === 'updating' ? '正在更新…' : '一键更新');
                const zipLink = uCard.querySelector('[data-zip-link]');
                setHidden(zipLink, !upd.showZipFallback);
                if (upd.zipUrl) zipLink.href = upd.zipUrl;
                const repoLink = uCard.querySelector('[data-repo-link]');
                if (upd.repoUrl) repoLink.href = upd.repoUrl;
                const checkBtn = uCard.querySelector('[data-check-update]');
                setDisabled(checkBtn, spinning);
                checkBtn.querySelector('i').classList.toggle('fa-spin', upd.status === 'checking');
            }

            const seq = root.dataset.formId;
            root.querySelector('[data-auto]').checked = settings.auto;
            setText(root.querySelector('[data-auto-title]'), isPipeline
                ? '开启流水线预生成重写（每楼 1 次请求完成修订与下轮预演）'
                : '首轮完成后自动重写（每楼 2 次请求串行重写）');

            const uiThemeBtn = root.querySelector('[data-ui-theme]');
            setDropdownButton(uiThemeBtn, THEME_OPTIONS, settings.uiTheme || 'dark');

            const toolbarModeBtn = root.querySelector('[data-toolbar-mode]');
            setDropdownButton(toolbarModeBtn, TOOLBAR_MODE_OPTIONS, settings.toolbarMode || 'inline');

            const modeBtn = root.querySelector('[data-mode-select]');
            setDropdownButton(modeBtn, MODE_OPTIONS, settings.mode || 'pipeline');
            setDisabled(modeBtn, busy);

            const draftWordsBtn = root.querySelector('[data-draft-words]');
            setDropdownButton(draftWordsBtn, DRAFT_WORDS_OPTIONS, String(settings.draftWordCount || '1500'));
            setDisabled(draftWordsBtn, busy || !isPipeline);
            setHidden(root.querySelector('[data-draft-words-field]'), !isPipeline);

            const tokensBtn = root.querySelector('[data-tokens-select]');
            setDropdownButton(tokensBtn, MAX_TOKENS_OPTIONS, String(settings.minMaxTokens || 0));
            setDisabled(tokensBtn, busy || !isPipeline);

            setHidden(root.querySelector('[data-tokens-field]'), !isPipeline);
            setHidden(root.querySelector('[data-pipeline-options]'), !isPipeline);
            root.querySelector('[data-pipeline-audit]').checked = settings.pipelineAudit !== false;
            setDisabled(root.querySelector('[data-pipeline-audit]'), busy);
            setText(root.querySelector('[data-mode-badge]'), isPipeline ? '单次请求 · 1倍等待' : '双次请求 · 原版同楼');
            setText(root.querySelector('[data-rewrite-role-tag]'), isPipeline
                ? '手动单楼重写专用（点「重写正文」时生效）'
                : '重写专用（第 2 轮请求生效）');
            setText(root.querySelector('[data-status]'), viewState.status);

            // Main API group
            const mainProfileBtn = root.querySelector('[data-main-profile]');
            const mainEntries = [
                { value: '', label: '当前手动连接（未选配置）', tag: '' },
                ...route.mainProfiles.map(p => ({ value: p.id, label: p.name, tag: p.api })),
            ];
            if (route.mainProfileId && !mainEntries.some(e => e.value === route.mainProfileId)) {
                mainEntries.push({ value: route.mainProfileId, label: '当前配置', tag: '' });
            }
            setDropdownButton(mainProfileBtn, mainEntries, route.mainProfileId);
            setDisabled(mainProfileBtn, busy || !route.mainCanProfile);

            const mainModel = root.querySelector('[data-main-model]');
            if (document.activeElement !== mainModel) mainModel.value = route.mainModel;
            mainModel.title = route.mainModel || '选择或输入主模型名称';
            mainModel.placeholder = route.supported ? '选择或输入主模型名称' : '仅聊天补全 API 支持切换主模型';
            setDisabled(mainModel, busy || !route.mainCanModel);
            const mainPicker = root.querySelector('[data-main-picker]');
            const mainModelItems = route.mainModels.map(m => ({ value: m.id, label: m.id, sub: m.label !== m.id ? m.label : '' }));
            const mainLoading = requests.has(`${seq}:main`);
            if (mainLoading) mainModelItems.push({ value: '__auto_rewrite_loading__', label: '正在读取此 API 的模型…', disabled: true });
            else if (!route.mainCatalogLoaded && root.dataset.mainModelsMessage) mainModelItems.push({ value: '__auto_rewrite_status__', label: root.dataset.mainModelsMessage, disabled: true });
            else if (!mainModelItems.length && route.mainCanFetch) mainModelItems.push({ value: '__auto_rewrite_empty__', label: '打开后自动读取模型列表', disabled: true });
            mainPicker.dataset.items = JSON.stringify(mainModelItems);
            mainPicker.dataset.value = route.mainModel;
            setHidden(mainPicker, mainModelItems.length === 0);
            setDisabled(mainPicker, busy || !route.mainCanModel || mainModelItems.length === 0);
            if (menu.isOpenFor(mainProfileBtn) && mainProfileBtn.disabled) menu.close();
            if (menu.isOpenFor(mainPicker) && mainPicker.disabled) menu.close();
            menu.update({ anchor: mainPicker, items: mainModelItems, value: route.mainModel });

            const mainRefreshBtn = root.querySelector('[data-refresh-main]');
            setDisabled(mainRefreshBtn, busy || !route.mainCanFetch || mainLoading);
            mainRefreshBtn.classList.toggle('is-loading', mainLoading);
            mainRefreshBtn.querySelector('i').classList.toggle('fa-spin', mainLoading);
            const mainHint = root.querySelector('[data-main-hint]');
            const mainHintText = root.dataset.mainModelsMessage || (!route.mainCanProfile ? '未检测到连接管理扩展，请直接填写模型或前往酒馆 API 面板调整。' : '');
            setHidden(mainHint, !mainHintText);
            setText(mainHint, mainHintText);

            // Rewrite group
            const profileBtn = root.querySelector('[data-profile]');
            const rewriteEntries = [
                { value: '', label: '沿用当前 API', tag: '' },
                ...route.profiles.map(p => ({ value: p.id, label: p.name, tag: p.api })),
            ];
            if (settings.profileId && !rewriteEntries.some(e => e.value === settings.profileId)) {
                rewriteEntries.push({ value: settings.profileId, label: '配置已删除 · 请重新选择', tag: '' });
            }
            setDropdownButton(profileBtn, rewriteEntries, settings.profileId);
            setDisabled(profileBtn, busy);

            const model = root.querySelector('[data-model]');
            if (document.activeElement !== model) model.value = settings.model;
            model.title = settings.model || route.model || '沿用默认型号，或输入模型名称';
            model.placeholder = route.model ? `默认：${route.model}` : '沿用默认型号，或输入模型名称';
            setDisabled(model, busy || !route.supported);
            const rewritePicker = root.querySelector('[data-model-picker]');
            const rewriteLoading = requests.has(`${seq}:rewrite`);
            const rewriteModelItems = route.models.length || route.canFetch
                ? [{ value: '', label: '沿用默认模型（不单独指定）', sub: '' }, ...route.models.map(m => ({ value: m.id, label: m.id, sub: m.label !== m.id ? m.label : '' }))]
                : [];
            if (rewriteLoading) rewriteModelItems.push({ value: '__auto_rewrite_loading__', label: '正在读取此 API 的模型…', disabled: true });
            else if (!route.catalogLoaded && root.dataset.modelsMessage) rewriteModelItems.push({ value: '__auto_rewrite_status__', label: root.dataset.modelsMessage, disabled: true });
            rewritePicker.dataset.items = JSON.stringify(rewriteModelItems);
            rewritePicker.dataset.value = settings.model;
            setHidden(rewritePicker, rewriteModelItems.length === 0);
            setDisabled(rewritePicker, busy || !route.supported || rewriteModelItems.length === 0);
            if (menu.isOpenFor(profileBtn) && profileBtn.disabled) menu.close();
            if (menu.isOpenFor(rewritePicker) && rewritePicker.disabled) menu.close();
            menu.update({ anchor: rewritePicker, items: rewriteModelItems, value: settings.model });

            const rewriteRefreshBtn = root.querySelector('[data-refresh-models]');
            setDisabled(rewriteRefreshBtn, busy || !route.supported || rewriteLoading);
            rewriteRefreshBtn.classList.toggle('is-loading', rewriteLoading);
            rewriteRefreshBtn.querySelector('i').classList.toggle('fa-spin', rewriteLoading);
            setText(root.querySelector('[data-model-hint]'), route.error || (!route.supported
                ? '模型选择支持聊天补全 API；未指定时仍沿用当前连接。'
                : root.dataset.modelsMessage || ''));
            setText(root.querySelector('[data-route-summary]'), isPipeline
                ? (route.mainModel || '使用全局主模型')
                : (route.error || settings.model || route.model || '跟随当前模型'));
        }
    };

    const openInspector = () => {
        const viewState = getView();
        const reply = viewState.reply;
        if (!reply || viewState.busy || viewState.pipelineBusy) return;
        if (inspectorDialog) { inspectorDialog.focus(); return; }

        const record = viewState.pipelineRecord ?? {};
        let currentTab = 'next';
        let editMode = false;
        let draftBuffer = record.nextDraft || '';

        const modal = document.createElement('dialog');
        modal.className = 'auto-rewrite-dialog auto-rewrite-inspector-dialog';
        modal.setAttribute('aria-label', '流水线预演与审稿检视');
        modal.innerHTML = `<div class="auto-rewrite-dialog-heading">
                <div>
                    <small>PIPELINE INSPECTOR</small>
                    <h3>流水线预演与审稿检视 <span class="auto-rewrite-model-badge is-accent">第 ${reply.index + 1} 楼 · 第 ${reply.swipeId + 1} 版</span></h3>
                </div>
                <div class="auto-rewrite-dialog-head-actions">
                    <button type="button" class="auto-rewrite-theme-btn" data-theme-toggle aria-label="切换日夜主题"><i class="fa-solid fa-sun" aria-hidden="true"></i><span data-theme-toggle-label>日间</span></button>
                    <button type="button" class="auto-rewrite-icon-button" data-close aria-label="关闭检视器"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
                </div>
            </div>
            <div class="auto-rewrite-inspector-tabs" role="tablist">
                <button type="button" role="tab" data-tab="next" aria-selected="true"><i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i><span>下轮预测初稿</span><small data-next-count></small></button>
                <button type="button" role="tab" data-tab="used" aria-selected="false"><i class="fa-solid fa-code-compare" aria-hidden="true"></i><span>本楼修订前原稿</span></button>
                <button type="button" role="tab" data-tab="audit" aria-selected="false"><i class="fa-solid fa-magnifying-glass-chart" aria-hidden="true"></i><span>本楼审稿记录</span></button>
            </div>
            <div class="auto-rewrite-inspector-banner" data-banner></div>
            <div class="auto-rewrite-inspector-body">
                <div class="ar-md-preview-box ar-live-view auto-rewrite-inspector-preview" data-preview></div>
                <textarea class="text_pole auto-rewrite-inspector-editor" data-editor rows="12" spellcheck="false" placeholder="在此编写或微调下一楼的预演初稿…（第一行可写【预测下轮用户动向】：…，换行写【下轮正文初稿】：…）" hidden></textarea>
            </div>
            <div class="auto-rewrite-inspector-footer" data-footer>
                <div class="auto-rewrite-inspector-left">
                    <button type="button" data-clear-draft><i class="fa-regular fa-trash-can" aria-hidden="true"></i><span>清空草稿（下轮走冷启动）</span></button>
                </div>
                <div class="auto-rewrite-inspector-right">
                    <button type="button" data-toggle-edit><i class="fa-solid fa-pen-to-square" aria-hidden="true"></i><span data-edit-label>微调草稿</span></button>
                    <button type="button" class="is-primary" data-save-draft hidden><i class="fa-solid fa-check" aria-hidden="true"></i><span>保存草稿</span></button>
                </div>
            </div>`;

        const bannerEl = modal.querySelector('[data-banner]');
        const previewEl = modal.querySelector('[data-preview]');
        const editorEl = modal.querySelector('[data-editor]');
        const footerEl = modal.querySelector('[data-footer]');
        const saveBtn = modal.querySelector('[data-save-draft]');
        const clearBtn = modal.querySelector('[data-clear-draft]');
        const editBtn = modal.querySelector('[data-toggle-edit]');
        const editLabel = modal.querySelector('[data-edit-label]');
        const nextCountEl = modal.querySelector('[data-next-count]');

        const renderInspector = () => {
            const liveRecord = getView().pipelineRecord ?? {};
            const savedNext = liveRecord.nextDraft || '';
            const usedText = liveRecord.usedDraft || '';
            const auditText = liveRecord.audit || '';
            setText(nextCountEl, savedNext ? `${savedNext.length}字` : '空');

            for (const tabBtn of modal.querySelectorAll('[data-tab]')) {
                tabBtn.setAttribute('aria-selected', String(tabBtn.dataset.tab === currentTab));
            }

            if (currentTab === 'next') {
                setHidden(footerEl, false);
                if (savedNext) {
                    bannerEl.dataset.tone = liveRecord.nextDraftTruncated ? 'warn' : 'ready';
                    setText(bannerEl, liveRecord.nextDraftTruncated
                        ? '⚠️ 下轮预测初稿末尾曾受输出长度限制截断；下一楼发送后仍会自动衔接修订，建议在设置中调高「单次输出长度保障（8192+）」。'
                        : '🟢 热流水线已就绪：当你发送下一条回复后，AI 将对照你的真实输入与修改意见仓库，直接在这份预测初稿基础上修订出正式正文。');
                } else {
                    bannerEl.dataset.tone = 'idle';
                    setText(bannerEl, '⚪ 当前暂无下轮预测初稿：下一楼将按冷启动模式生成（并自动重新建立后续预演流水线），你也可以手动粘贴一份初稿供下轮修订。');
                }
                setHidden(previewEl, editMode);
                setHidden(editorEl, !editMode);
                if (editMode) {
                    if (editorEl.value !== draftBuffer) editorEl.value = draftBuffer;
                    setText(editLabel, '取消编辑');
                    setHidden(saveBtn, false);
                } else {
                    draftBuffer = savedNext;
                    previewEl.innerHTML = savedNext.trim()
                        ? renderMarkdown(savedNext)
                        : '<p class="ar-md-empty">当前没有保存下轮预测初稿，点击右下角「手动录入」可自行填写。</p>';
                    setText(editLabel, savedNext ? '微调草稿' : '手动录入');
                    setHidden(saveBtn, true);
                }
                setDisabled(clearBtn, !savedNext && !editMode);
            } else if (currentTab === 'used') {
                setHidden(footerEl, true);
                setHidden(previewEl, false);
                setHidden(editorEl, true);
                bannerEl.dataset.tone = usedText ? 'info' : 'idle';
                setText(bannerEl, usedText
                    ? '📖 以下为上一楼预先起草、供本楼修订参考的预测原稿（对照聊天窗中的本楼正式正文，即可直观看到修订前后的变化）：'
                    : (liveRecord.coldStart ? 'ℹ️ 本楼为流水线首轮冷启动生成，没有引用上一楼的预测初稿。' : 'ℹ️ 本楼没有记录修订前引用的预测初稿。'));
                previewEl.innerHTML = usedText.trim()
                    ? renderMarkdown(usedText)
                    : '<p class="ar-md-empty">本楼无上一轮预演原稿记录</p>';
            } else {
                setHidden(footerEl, true);
                setHidden(previewEl, false);
                setHidden(editorEl, true);
                bannerEl.dataset.tone = auditText ? 'info' : 'idle';
                setText(bannerEl, auditText
                    ? '🔍 以下为本楼输出正式正文前，AI 在隐藏块内完成的真实输入偏差核对与审稿排雷分析：'
                    : 'ℹ️ 本楼未生成或未启用隐藏审稿分析块。');
                previewEl.innerHTML = auditText.trim()
                    ? renderMarkdown(auditText)
                    : '<p class="ar-md-empty">暂无本楼审稿分析记录</p>';
            }
        };

        for (const tabBtn of modal.querySelectorAll('[data-tab]')) {
            tabBtn.addEventListener('click', () => {
                currentTab = tabBtn.dataset.tab;
                editMode = false;
                renderInspector();
            });
        }
        editorEl.addEventListener('input', () => { draftBuffer = editorEl.value; });
        editBtn.addEventListener('click', () => {
            editMode = !editMode;
            if (editMode) {
                draftBuffer = (getView().pipelineRecord?.nextDraft) || '';
                renderInspector();
                editorEl.focus();
            } else {
                renderInspector();
            }
        });
        saveBtn.addEventListener('click', async () => {
            await onSaveNextDraft?.(reply, draftBuffer);
            editMode = false;
            renderInspector();
        });
        clearBtn.addEventListener('click', async () => {
            draftBuffer = '';
            editMode = false;
            await onSaveNextDraft?.(reply, '');
            renderInspector();
        });
        modal.querySelector('[data-theme-toggle]').addEventListener('click', toggleThemeQuick);
        modal.querySelector('[data-close]').addEventListener('click', () => modal.close());

        let backdropPressed = false;
        const isBackdrop = event => {
            if (event.target !== modal) return false;
            const bounds = modal.getBoundingClientRect();
            return event.clientX < bounds.left || event.clientX > bounds.right
                || event.clientY < bounds.top || event.clientY > bounds.bottom;
        };
        modal.addEventListener('pointerdown', event => { backdropPressed = event.button === 0 && isBackdrop(event); });
        modal.addEventListener('pointercancel', () => { backdropPressed = false; });
        modal.addEventListener('click', event => {
            const dismiss = backdropPressed && isBackdrop(event);
            backdropPressed = false;
            if (dismiss) modal.close();
        });
        modal.addEventListener('close', () => {
            modal.remove();
            if (inspectorDialog === modal) inspectorDialog = null;
        });

        inspectorDialog = modal;
        document.body.append(modal);
        applyThemeToRoot();
        renderInspector();
        modal.showModal();
    };

    const openSettings = () => {
        if (dialog) { dialog.focus(); return; }
        dialog = document.createElement('dialog');
        dialog.className = 'auto-rewrite-dialog';
        dialog.id = 'auto-rewrite-settings-dialog';
        dialog.setAttribute('aria-label', '正文重写设置');
        const heading = document.createElement('div');
        heading.className = 'auto-rewrite-dialog-heading';
        heading.innerHTML = '<div><small>PIPELINE &amp; REWRITE</small><h3 class="auto-rewrite-heading-row"><span>正文重写设置</span><span class="auto-rewrite-version-pill" data-dialog-version>v4.6.0</span></h3></div><div class="auto-rewrite-dialog-head-actions"><button type="button" class="auto-rewrite-theme-btn" data-theme-toggle aria-label="切换日夜主题"><i class="fa-solid fa-sun" aria-hidden="true"></i><span data-theme-toggle-label>日间</span></button><button type="button" class="auto-rewrite-icon-button" data-close-settings aria-label="关闭设置"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button></div>';
        const form = controls();
        const activeDialog = dialog;
        let backdropPressed = false;
        const isBackdrop = event => {
            if (event.target !== activeDialog) return false;
            const bounds = activeDialog.getBoundingClientRect();
            return event.clientX < bounds.left || event.clientX > bounds.right
                || event.clientY < bounds.top || event.clientY > bounds.bottom;
        };
        activeDialog.addEventListener('pointerdown', event => { backdropPressed = event.button === 0 && isBackdrop(event); });
        activeDialog.addEventListener('pointercancel', () => { backdropPressed = false; });
        activeDialog.addEventListener('click', event => {
            const dismiss = backdropPressed && isBackdrop(event);
            backdropPressed = false;
            if (dismiss) activeDialog.close();
        });
        heading.querySelector('[data-theme-toggle]').addEventListener('click', toggleThemeQuick);
        heading.querySelector('[data-close-settings]').addEventListener('click', () => dialog?.close());
        dialog.append(heading, form);
        dialog.addEventListener('cancel', event => { if (menu.isOpen()) { event.preventDefault(); menu.close(); } });
        dialog.addEventListener('close', () => {
            menu.close(); abortForm(form); forms.delete(form); activeDialog.remove();
            if (dialog === activeDialog) {
                dialog = null;
                settingsLauncher?.setAttribute('aria-expanded', 'false');
                settingsEntry?.querySelector('button').setAttribute('aria-expanded', 'false');
            }
        });
        document.body.append(dialog);
        sync();
        refresh();
        dialog.showModal();
        void onCheckUpdate?.(false);
        settingsLauncher?.setAttribute('aria-expanded', 'true');
        settingsEntry?.querySelector('button').setAttribute('aria-expanded', 'true');
    };

    const wireSharedControlEvents = root => {
        const quickInput = root.querySelector('[data-quick-input]');
        const resizeQuickInput = () => {
            quickInput.style.height = 'auto';
            const nextHeight = Math.min(quickInput.scrollHeight + 2, 108);
            quickInput.style.height = `${nextHeight}px`;
            quickInput.style.overflowY = quickInput.scrollHeight + 2 > 108 ? 'auto' : 'hidden';
        };
        root.querySelector('[data-rewrite]').addEventListener('click', () => onRewrite(shown?.reply));
        root.querySelector('[data-pipeline-inspect]').addEventListener('click', openInspector);
        root.querySelector('[data-quick-toggle]').addEventListener('click', () => {
            const nextOpen = !shown?.quick?.open;
            onQuickChange?.({ open: nextOpen });
            if (nextOpen) requestAnimationFrame(() => { resizeQuickInput(); quickInput.focus(); });
        });
        quickInput.addEventListener('input', () => {
            resizeQuickInput();
            onQuickChange?.({ text: quickInput.value });
        });
        quickInput.addEventListener('keydown', event => {
            event.stopPropagation();
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                event.preventDefault();
                const runBtn = root.querySelector('[data-quick-run]');
                if (!runBtn.disabled) onRewrite(shown?.reply);
            } else if (event.key === 'Escape') {
                event.preventDefault();
                onQuickChange?.({ open: false });
            }
        });
        root.querySelector('[data-quick-mode]').addEventListener('click', () => {
            const nextMode = shown?.quick?.mode === 'replace' ? 'append' : 'replace';
            onQuickChange?.({ mode: nextMode });
        });
        root.querySelector('[data-quick-run]').addEventListener('click', () => onRewrite(shown?.reply));
        root.querySelector('[data-jump]').addEventListener('click', () => {
            if (shown?.busy) void onVersions();
            else onJump(shown?.reply, shown?.link?.target);
        });
        root.querySelector('[data-auto]').addEventListener('change', event => { onAuto(event.target.checked); sync(); refresh(); });
        root.querySelector('[data-settings]').addEventListener('click', openSettings);
    };

    const makeBar = () => {
        const root = document.createElement('div');
        root.className = 'auto-rewrite-actions';
        root.setAttribute('role', 'group');
        root.setAttribute('aria-label', '正文重写');
        root.innerHTML = `<div class="auto-rewrite-row"><div class="auto-rewrite-main">
            <button type="button" class="auto-rewrite-primary" data-rewrite><i class="fa-solid fa-pen-nib" aria-hidden="true"></i><span data-rewrite-label>重写正文</span></button>
            <button type="button" class="auto-rewrite-quick-trigger" data-quick-toggle aria-expanded="false" title="展开或收起即时修改意见（可立即重修本楼，或留给下一楼流水线修订）"><i class="fa-solid fa-comment-dots" aria-hidden="true"></i><span>即时意见</span><span class="auto-rewrite-quick-dot" data-quick-dot hidden></span></button>
            <button type="button" class="auto-rewrite-inspect-btn" data-pipeline-inspect hidden><i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i><span data-inspect-label>预演稿</span><span class="auto-rewrite-pipe-dot" data-pipe-dot></span></button>
            <div class="auto-rewrite-meta" hidden>
                <i class="fa-solid fa-circle-notch auto-rewrite-indicator" aria-hidden="true" hidden></i>
                <span data-caption role="status"></span><span class="auto-rewrite-time" data-time></span>
            </div>
            <button type="button" data-jump><i class="fa-solid fa-clock-rotate-left" aria-hidden="true"></i><span data-jump-label>查看原稿</span></button>
        </div>
        <div class="auto-rewrite-buttons">
            <label class="auto-rewrite-quick-toggle" data-auto-wrap title="开启后每轮单次请求自动完成本轮修订与下轮初稿后台预演"><input type="checkbox" role="switch" aria-label="流水线重写" data-auto><span data-auto-label>流水线</span></label>
            <button type="button" class="auto-rewrite-icon-button" data-to-float title="切换为自由拖动悬浮窗（防遮挡 / 手机推荐）" aria-label="切换为悬浮窗"><i class="fa-solid fa-up-right-from-square" aria-hidden="true"></i></button>
            <button type="button" class="auto-rewrite-icon-button auto-rewrite-gear-btn" data-settings title="重写设置" aria-label="重写设置" aria-haspopup="dialog"><i class="fa-solid fa-sliders" aria-hidden="true"></i><span class="auto-rewrite-gear-dot" data-gear-update-dot hidden></span></button>
        </div></div>
        <div class="auto-rewrite-quick-box" data-quick-box hidden>
            <textarea class="auto-rewrite-quick-input" rows="1" placeholder="输入即时修改意见…" aria-label="即时修改意见" data-quick-input></textarea>
            <button type="button" class="auto-rewrite-quick-mode" data-quick-mode data-mode="append" title="点击切换：追加 / 仅用">追加</button>
            <button type="button" class="auto-rewrite-primary auto-rewrite-quick-run" data-quick-run title="按当前即时修改意见立即单楼重写"><i class="fa-solid fa-play" aria-hidden="true"></i><span>重修本楼</span></button>
        </div>`;
        wireSharedControlEvents(root);
        root.querySelector('[data-to-float]').addEventListener('click', () => {
            onRoute({ toolbarMode: 'floating', floatExpanded: true });
            sync();
            refresh();
        });
        return root;
    };

    const clampFloatPosition = (el, pos) => {
        const pad = 8;
        const vw = window.innerWidth || 360;
        const vh = window.innerHeight || 640;
        const rect = el.getBoundingClientRect();
        const w = rect.width || 120;
        const h = rect.height || 44;
        const defaultX = Math.max(pad, vw - w - 14);
        const defaultY = Math.max(pad, vh - h - 98);
        const rawX = Number.isFinite(pos?.x) ? pos.x : defaultX;
        const rawY = Number.isFinite(pos?.y) ? pos.y : defaultY;
        const x = Math.max(pad, Math.min(rawX, Math.max(pad, vw - w - pad)));
        const y = Math.max(pad, Math.min(rawY, Math.max(pad, vh - h - pad)));
        el.style.left = `${Math.round(x)}px`;
        el.style.top = `${Math.round(y)}px`;
        el.style.right = 'auto';
        el.style.bottom = 'auto';
        return { x: Math.round(x), y: Math.round(y) };
    };

    const makeFloatingWidget = () => {
        const root = document.createElement('aside');
        root.className = 'auto-rewrite-float';
        root.setAttribute('aria-label', '正文重写悬浮窗');
        root.innerHTML = `<button type="button" class="auto-rewrite-float-pill" data-float-pill title="点击展开流水线重写面板（按住可自由拖动）">
                <i class="fa-solid fa-wand-magic-sparkles auto-rewrite-float-wand" data-pill-icon aria-hidden="true"></i>
                <span class="auto-rewrite-float-pill-text" data-pill-text>流水线</span>
                <span class="auto-rewrite-pipe-dot" data-pill-dot data-state="empty"></span>
                <span class="auto-rewrite-gear-dot" data-pill-upd hidden></span>
            </button>
            <div class="auto-rewrite-float-panel" data-float-panel hidden>
                <header class="auto-rewrite-float-header" data-float-drag-handle title="按住顶部可自由拖动悬浮窗">
                    <div class="auto-rewrite-float-title">
                        <i class="fa-solid fa-grip-dots-vertical fa-grip-vertical auto-rewrite-float-grip" aria-hidden="true"></i>
                        <b>流水线重写</b>
                        <div class="auto-rewrite-meta" hidden>
                            <i class="fa-solid fa-circle-notch auto-rewrite-indicator" aria-hidden="true" hidden></i>
                            <span data-caption role="status"></span><span class="auto-rewrite-time" data-time></span>
                        </div>
                    </div>
                    <div class="auto-rewrite-float-head-btns">
                        <button type="button" class="auto-rewrite-icon-button" data-theme-toggle title="切换日间明亮 / 夜间深色主题" aria-label="切换日夜主题"><i class="fa-solid fa-sun" aria-hidden="true"></i></button>
                        <button type="button" class="auto-rewrite-icon-button" data-to-inline title="嵌回消息楼层底部" aria-label="嵌回楼层底部"><i class="fa-solid fa-down-left-and-up-right-to-center" aria-hidden="true"></i></button>
                        <button type="button" class="auto-rewrite-icon-button auto-rewrite-gear-btn" data-settings title="重写设置" aria-label="重写设置"><i class="fa-solid fa-sliders" aria-hidden="true"></i><span class="auto-rewrite-gear-dot" data-gear-update-dot hidden></span></button>
                        <button type="button" class="auto-rewrite-icon-button" data-float-collapse title="收起为迷你悬浮球" aria-label="收起悬浮窗"><i class="fa-solid fa-chevron-down" aria-hidden="true"></i></button>
                    </div>
                </header>
                <div class="auto-rewrite-float-grid">
                    <button type="button" class="auto-rewrite-primary" data-rewrite><i class="fa-solid fa-pen-nib" aria-hidden="true"></i><span data-rewrite-label>重写正文</span></button>
                    <button type="button" class="auto-rewrite-inspect-btn" data-pipeline-inspect><i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i><span data-inspect-label>预演稿</span><span class="auto-rewrite-pipe-dot" data-pipe-dot></span></button>
                    <button type="button" class="auto-rewrite-quick-trigger" data-quick-toggle aria-expanded="false"><i class="fa-solid fa-comment-dots" aria-hidden="true"></i><span>即时意见</span><span class="auto-rewrite-quick-dot" data-quick-dot hidden></span></button>
                    <button type="button" data-jump hidden><i class="fa-solid fa-clock-rotate-left" aria-hidden="true"></i><span data-jump-label>查看原稿</span></button>
                </div>
                <div class="auto-rewrite-quick-box is-in-float" data-quick-box hidden>
                    <textarea class="auto-rewrite-quick-input" rows="2" placeholder="输入即时意见…（点下方重修本楼，或留着发下一条消息带入下轮）" aria-label="即时修改意见" data-quick-input></textarea>
                    <div class="auto-rewrite-float-quick-actions">
                        <button type="button" class="auto-rewrite-quick-mode" data-quick-mode data-mode="append">追加模式</button>
                        <button type="button" class="auto-rewrite-primary auto-rewrite-quick-run" data-quick-run><i class="fa-solid fa-play" aria-hidden="true"></i><span>立即重修本楼</span></button>
                    </div>
                </div>
                <footer class="auto-rewrite-float-footer">
                    <small data-float-floor>当前最新回复</small>
                    <label class="auto-rewrite-quick-toggle" data-auto-wrap><input type="checkbox" role="switch" aria-label="流水线重写" data-auto><span data-auto-label>流水线</span></label>
                </footer>
            </div>`;

        wireSharedControlEvents(root);

        root.querySelector('[data-theme-toggle]').addEventListener('click', toggleThemeQuick);
        root.querySelector('[data-to-inline]').addEventListener('click', () => {
            onRoute({ toolbarMode: 'inline' });
            sync();
            refresh();
        });
        root.querySelector('[data-float-collapse]').addEventListener('click', () => {
            onRoute({ floatExpanded: false });
            refresh();
            requestAnimationFrame(() => clampFloatPosition(root, getSettings().floatPos));
        });

        // Unified smooth drag controller for both collapsed pill & expanded header
        const bindDrag = (handle, onTap) => {
            let dragState = null;
            handle.addEventListener('pointerdown', event => {
                if (event.button !== 0 && event.pointerType === 'mouse') return;
                if (event.target instanceof Element && event.target.closest('.auto-rewrite-float-head-btns')) return;
                const rect = root.getBoundingClientRect();
                dragState = {
                    id: event.pointerId,
                    startX: event.clientX,
                    startY: event.clientY,
                    originLeft: rect.left,
                    originTop: rect.top,
                    moved: false,
                };
                try { handle.setPointerCapture(event.pointerId); } catch {}
            });
            handle.addEventListener('pointermove', event => {
                if (!dragState || event.pointerId !== dragState.id) return;
                const dx = event.clientX - dragState.startX;
                const dy = event.clientY - dragState.startY;
                if (!dragState.moved && Math.hypot(dx, dy) > 6) {
                    dragState.moved = true;
                    isDraggingFloat = true;
                    root.classList.add('is-dragging');
                }
                if (dragState.moved) {
                    event.preventDefault();
                    clampFloatPosition(root, {
                        x: dragState.originLeft + dx,
                        y: dragState.originTop + dy,
                    });
                }
            });
            const finishDrag = event => {
                if (!dragState || event.pointerId !== dragState.id) return;
                const wasMoved = dragState.moved;
                dragState = null;
                isDraggingFloat = false;
                root.classList.remove('is-dragging');
                try { handle.releasePointerCapture(event.pointerId); } catch {}
                if (wasMoved) {
                    const rect = root.getBoundingClientRect();
                    const saved = clampFloatPosition(root, { x: rect.left, y: rect.top });
                    onRoute({ floatPos: saved });
                } else if (onTap) {
                    onTap();
                }
            };
            handle.addEventListener('pointerup', finishDrag);
            handle.addEventListener('pointercancel', finishDrag);
        };

        bindDrag(root.querySelector('[data-float-pill]'), () => {
            onRoute({ floatExpanded: true });
            refresh();
            requestAnimationFrame(() => clampFloatPosition(root, getSettings().floatPos));
        });
        bindDrag(root.querySelector('[data-float-drag-handle]'), null);

        return root;
    };

    const populateControlSurface = (surface, view, isFloatSurface = false) => {
        const settings = getSettings();
        const activeWorking = Boolean(view.busy || view.pipelineBusy);
        const isPipeline = view.mode === 'pipeline';
        const pRec = view.pipelineRecord;
        const hasReply = Boolean(view.reply);
        const hasPipelineData = Boolean(pRec && (pRec.nextDraft || pRec.usedDraft || pRec.audit));
        const wasPipelineRevised = Boolean(pRec && !pRec.coldStart && pRec.usedDraft);
        const hasNextDraft = Boolean(pRec?.nextDraft);

        if (surface.dataset.busy !== String(activeWorking)) surface.dataset.busy = String(activeWorking);

        const button = surface.querySelector('[data-rewrite]');
        setHidden(button, !isFloatSurface && activeWorking);
        setDisabled(button, !hasReply || activeWorking || view.waiting || !view.canRewrite);
        setText(surface.querySelector('[data-rewrite-label]'), view.link ? '再写一版' : (wasPipelineRevised ? '单楼重修' : '重写正文'));
        button.classList.toggle('auto-rewrite-primary', !view.link && !wasPipelineRevised);
        button.title = !hasReply
            ? '当前暂无可重写的角色回复'
            : view.waiting
                ? '等待保存完成后自动开始重写'
                : ((view.blocker && view.blocker !== '正在保存聊天')
                    ? view.blocker
                    : view.composerBusy
                        ? '请先发送或清空输入框中的草稿与附件'
                        : `保留当前第 ${view.reply.swipeId + 1} 版的核心剧情不变，仅针对台词、心理与 AI 味精修一版`);

        const inspectBtn = surface.querySelector('[data-pipeline-inspect]');
        const pipeDot = surface.querySelector('[data-pipe-dot]');
        setHidden(inspectBtn, !isFloatSurface && (activeWorking || (!isPipeline && !hasPipelineData)));
        if (isFloatSurface) setDisabled(inspectBtn, !hasReply || activeWorking);
        const dotState = hasNextDraft ? (pRec.nextDraftTruncated ? 'truncated' : 'ready') : 'empty';
        if (pipeDot.dataset.state !== dotState) pipeDot.dataset.state = dotState;
        const inspectText = isFloatSurface && hasNextDraft
            ? `预演稿 · ${pRec.nextDraft.length}字`
            : '预演稿';
        setText(surface.querySelector('[data-inspect-label]'), inspectText);
        inspectBtn.title = hasNextDraft
            ? (pRec.nextDraftTruncated
                ? `下轮预测初稿已保存（${pRec.nextDraft.length}字，末尾截断）· 点击查看或微调`
                : `下轮预测初稿已就绪（${pRec.nextDraft.length}字）· 点击检视、对比原稿或微调`)
            : '点击查看流水线审稿详情，或手动录入下一楼预测初稿';

        const transportLabel = view.receiving && view.canBrowse
            ? document.querySelector('#generation_network_status:not([hidden]) > [role="status"]') : null;
        const networkLabel = transportLabel !== view.networkLabelAtStart ? transportLabel : null;
        if (!isFloatSurface && networkLabel !== inlineNetworkLabel) {
            inlineNetworkLabel?.classList.remove('auto-rewrite-inline-network');
            networkLabel?.classList.add('auto-rewrite-inline-network');
            inlineNetworkLabel = networkLabel;
        }
        const networkPhase = networkLabel?.textContent;
        const phase = networkPhase === '请求已发出，等待上游响应' ? '等待模型响应' : networkPhase;

        let idleBadge = '';
        if (view.link?.original) idleBadge = '原稿';
        else if (view.stopped && !hasNextDraft) idleBadge = '已停止，正文已保留';
        else if (view.link) idleBadge = '重写稿';
        else if (pRec) {
            if (wasPipelineRevised && hasNextDraft) idleBadge = pRec.nextDraftTruncated ? '已修订 · 下轮截断' : '已修订 · 下轮已预演';
            else if (wasPipelineRevised) idleBadge = '已修订';
            else if (hasNextDraft) idleBadge = pRec.nextDraftTruncated ? '首楼 · 下轮截断' : '首楼 · 下轮已预演';
        }

        const pipelineLiveCaption = view.pipelinePhase === 'audit'
            ? '正在核对输入与审稿排雷…'
            : view.pipelinePhase === 'draft'
                ? '正文已就绪 · 后台预演下轮…'
                : (view.pipelinePhase === 'prose' || view.pipelinePhase === 'prose_unclosed_audit')
                    ? (view.pipelineColdStart ? '正在输出首楼正文…' : '正在输出修订正文…')
                    : '正在请求流水线生成…';

        const caption = view.pipelineBusy
            ? pipelineLiveCaption
            : view.busy
                ? phase ? `重写 · ${phase}` : view.receiving ? '正在重写' : view.status
                : view.waiting
                    ? (view.waitingReason === '正在保存聊天' ? '等待保存完成，随后自动重写…' : '等待当前操作完成，随后自动重写…')
                    : (view.blocker || idleBadge);

        const meta = surface.querySelector('.auto-rewrite-meta');
        setHidden(meta, !caption);
        const passiveVal = String(!activeWorking && !view.waiting && !view.blocker && !view.stopped);
        if (meta.dataset.passive !== passiveVal) meta.dataset.passive = passiveVal;
        setHidden(meta.querySelector('.auto-rewrite-indicator'), (!activeWorking && !view.waiting) || view.cancelled || view.stopping);
        setText(meta.querySelector('[data-caption]'), caption);

        const timing = view.timing;
        const time = surface.querySelector('[data-time]');
        const elapsed = timing ? duration((timing.finishedAt ?? Date.now()) - timing.rewriteStartedAt) : '';
        setHidden(time, !activeWorking || !elapsed);
        setText(time, elapsed);

        const jump = surface.querySelector('[data-jump]');
        setHidden(jump, view.pipelineBusy ? true : (view.busy ? !view.canBrowse : !view.link));
        setDisabled(jump, !view.busy && !view.idle);
        setText(surface.querySelector('[data-jump-label]'), view.busy ? '版本' : view.link?.label ?? '查看原稿');
        const jumpIcon = jump.querySelector('i');
        const wantJumpIcon = `fa-solid ${view.busy ? 'fa-book-open' : 'fa-clock-rotate-left'}`;
        if (jumpIcon.className !== wantJumpIcon) jumpIcon.className = wantJumpIcon;

        const updNow = getUpdateState?.();
        const gearBtn = surface.querySelector('[data-settings]');
        const gearDot = surface.querySelector('[data-gear-update-dot]');
        setHidden(gearDot, !updNow?.hasUpdate);
        if (gearBtn) {
            gearBtn.title = updNow?.hasUpdate
                ? `重写设置（v${updNow.currentVersion} → 发现新版本，点击打开一键更新）`
                : `重写设置（当前版本 v${updNow?.currentVersion || '4.6.0'}）`;
        }

        const autoToggle = surface.querySelector('[data-auto]');
        if (autoToggle.checked !== Boolean(settings.auto)) autoToggle.checked = Boolean(settings.auto);
        setText(surface.querySelector('[data-auto-label]'), isPipeline ? '流水线' : '自动重写');

        const quick = view.quick ?? { text: '', mode: 'append', open: false };
        const quickOpen = Boolean(quick.open) && !activeWorking;
        const hasQuickText = Boolean(quick.text.trim());
        if (surface.dataset.quickOpen !== String(quickOpen)) surface.dataset.quickOpen = String(quickOpen);
        const quickToggle = surface.querySelector('[data-quick-toggle]');
        setHidden(quickToggle, !isFloatSurface && activeWorking);
        if (isFloatSurface) setDisabled(quickToggle, activeWorking);
        quickToggle.setAttribute('aria-expanded', String(quickOpen));
        quickToggle.classList.toggle('is-active', quickOpen || hasQuickText);
        setHidden(surface.querySelector('[data-quick-dot]'), !hasQuickText);
        setHidden(surface.querySelector('[data-quick-box]'), !quickOpen);

        const quickInput = surface.querySelector('[data-quick-input]');
        if (quickInput.value !== quick.text) {
            quickInput.value = quick.text;
            quickInput.style.height = 'auto';
            const nextHeight = Math.min(quickInput.scrollHeight + 2, 108);
            quickInput.style.height = `${nextHeight}px`;
            quickInput.style.overflowY = quickInput.scrollHeight + 2 > 108 ? 'auto' : 'hidden';
        }
        setDisabled(quickInput, activeWorking);
        const quickModeBtn = surface.querySelector('[data-quick-mode]');
        const isReplace = quick.mode === 'replace';
        if (quickModeBtn.dataset.mode !== (isReplace ? 'replace' : 'append')) {
            quickModeBtn.dataset.mode = isReplace ? 'replace' : 'append';
        }
        setText(quickModeBtn, isFloatSurface ? (isReplace ? '仅用本条' : '追加模式') : (isReplace ? '仅用' : '追加'));
        setDisabled(quickModeBtn, activeWorking);

        const quickRunBtn = surface.querySelector('[data-quick-run]');
        const needText = isReplace && !hasQuickText;
        setDisabled(quickRunBtn, !hasReply || activeWorking || view.waiting || !view.canRewrite || needText);

        if (isFloatSurface) {
            const floorEl = surface.querySelector('[data-float-floor]');
            setText(floorEl, hasReply
                ? `作用目标：第 ${view.reply.index + 1} 楼（第 ${view.reply.swipeId + 1} 版）`
                : '当前暂无角色回复楼层');

            // Collapsed floating pill status summary
            const pillIcon = surface.querySelector('[data-pill-icon]');
            pillIcon.classList.toggle('fa-spin', activeWorking);
            const pillDot = surface.querySelector('[data-pill-dot]');
            if (pillDot.dataset.state !== (activeWorking ? 'busy' : dotState)) {
                pillDot.dataset.state = activeWorking ? 'busy' : dotState;
            }
            setHidden(surface.querySelector('[data-pill-upd]'), !updNow?.hasUpdate);
            const pillText = activeWorking
                ? (view.pipelinePhase === 'draft' ? `预演中 ${elapsed}` : `生成中 ${elapsed}`).trim()
                : (!settings.auto ? '已关' : hasNextDraft ? '预演就绪' : (isPipeline ? '流水线' : '重写'));
            setText(surface.querySelector('[data-pill-text]'), pillText);
        }
    };

    /**
     * Lightweight, zero-allocation UI render — updates ONLY the active toolbar or floating widget.
     */
    function render() {
        if (disposed) return;
        const view = getView();
        shown = view;
        const activeWorking = Boolean(view.busy || view.pipelineBusy);
        const useFloating = view.toolbarMode === 'floating';

        if (forms.size > 0) {
            for (const root of forms) setText(root.querySelector('[data-status]'), view.status);
        }

        if (useFloating) {
            // Detach inline bar cleanly so #chat > .mes stays 100% untouched!
            if (bar?.parentElement) bar.remove();
            inlineNetworkLabel?.classList.remove('auto-rewrite-inline-network');
            inlineNetworkLabel = null;

            const shouldShowFloat = Boolean(view.reply || activeWorking || document.getElementById('chat'));
            if (!shouldShowFloat) {
                if (floatWidget?.parentElement) floatWidget.remove();
            } else {
                if (!floatWidget) floatWidget = makeFloatingWidget();
                const justMounted = !floatWidget.isConnected;
                if (justMounted) { document.body.append(floatWidget); applyThemeToRoot(); }

                const expanded = Boolean(view.floatExpanded);
                floatWidget.dataset.expanded = String(expanded);
                setHidden(floatWidget.querySelector('[data-float-pill]'), expanded);
                setHidden(floatWidget.querySelector('[data-float-panel]'), !expanded);

                populateControlSurface(floatWidget, view, true);
                if (justMounted && !isDraggingFloat) {
                    clampFloatPosition(floatWidget, view.floatPos);
                }
            }
        } else {
            // Inline message-footer mode: remove floating widget if present
            if (floatWidget?.parentElement) floatWidget.remove();

            const host = view.reply && document.querySelector(`#chat > .mes[mesid="${view.reply.index}"]`);
            if (bar?.parentElement && bar.parentElement !== host) {
                bar.remove();
            }
            if (!host) {
                inlineNetworkLabel?.classList.remove('auto-rewrite-inline-network');
                inlineNetworkLabel = null;
                if (clock) { clearInterval(clock); clock = null; }
                return;
            }
            if (!bar) {
                bar = makeBar();
                toolbarObserver.observe(bar);
                toolbarObserver.observe(bar.firstElementChild);
            }
            if (bar.parentElement !== host) {
                host.append(bar);
            }
            populateControlSurface(bar, view, false);
        }

        if (activeWorking && !clock) clock = setInterval(refresh, 1000);
        if (!activeWorking && clock) { clearInterval(clock); clock = null; }
        if (!view.idle && !activeWorking && !poll) poll = setTimeout(() => { poll = null; refresh(); }, 250);
    }

    const handleWindowResize = () => {
        if (floatWidget?.isConnected && !isDraggingFloat) {
            clampFloatPosition(floatWidget, getSettings().floatPos);
        }
    };
    window.addEventListener('resize', handleWindowResize);

    function install() {
        const settingsTarget = document.querySelector('#extensions_settings2') ?? document.querySelector('#extensions_settings');
        if (!settingsEntry && settingsTarget) {
            settingsEntry = document.createElement('div');
            settingsEntry.id = 'auto-rewrite-settings-entry';
            settingsEntry.className = 'extension_container auto-rewrite-entry';
            settingsEntry.innerHTML = '<span class="auto-rewrite-entry-icon"><i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i></span><span class="auto-rewrite-entry-title">正文重写 · 流水线 <small class="auto-rewrite-entry-ver" data-entry-version>v4.6.0</small></span><button type="button" class="menu_button auto-rewrite-entry-button" aria-label="打开正文重写设置" aria-haspopup="dialog" aria-expanded="false" aria-controls="auto-rewrite-settings-dialog"><span class="auto-rewrite-entry-upd" data-entry-update-dot hidden>有更新</span><i class="fa-solid fa-sliders" aria-hidden="true"></i><span>设置</span></button>';
            settingsEntry.querySelector('button').addEventListener('click', openSettings);
            settingsTarget.append(settingsEntry);
        }
        const toolsMenu = document.getElementById('extensionsMenu');
        if (!settingsLauncher && toolsMenu) {
            settingsLauncher = document.createElement('button');
            settingsLauncher.type = 'button';
            settingsLauncher.id = 'auto-rewrite-settings-menu';
            settingsLauncher.className = 'list-group-item flex-container flexGap5';
            settingsLauncher.setAttribute('aria-label', '打开正文重写设置');
            settingsLauncher.setAttribute('aria-haspopup', 'dialog');
            settingsLauncher.setAttribute('aria-expanded', 'false');
            settingsLauncher.setAttribute('aria-controls', 'auto-rewrite-settings-dialog');
            settingsLauncher.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles extensionsMenuExtensionButton" aria-hidden="true"></i><span>流水线重写设置</span>';
            settingsLauncher.addEventListener('click', openSettings);
            toolsMenu.append(settingsLauncher);
        }
        const chat = document.getElementById('chat');
        if (!observer && chat) {
            // CRITICAL PERFORMANCE RULE: Observe ONLY top-level #chat direct childList (floor added/deleted),
            // NEVER subtree:true! This completely eliminates DOM self-refresh loops and TauriTavern CPU/RAM spikes.
            observer = new MutationObserver(() => {
                onMutation();
                refresh();
            });
            observer.observe(chat, { childList: true });
        }
        sync();
        refresh();
    }

    return {
        install, refresh, sync, openSettings, openInspector, openLibrary: library.open,
        dispose() {
            disposed = true;
            library.dispose();
            document.removeEventListener('visibilitychange', onVisibility);
            window.removeEventListener('resize', handleWindowResize);
            observer?.disconnect();
            toolbarObserver.disconnect();
            if (frame) cancelAnimationFrame(frame);
            clearTimeout(poll); clearInterval(clock);
            menu.destroy();
            for (const request of requests.values()) request.abort();
            requests.clear();
            inlineNetworkLabel?.classList.remove('auto-rewrite-inline-network');
            inspectorDialog?.close();
            dialog?.close();
            settingsLauncher?.remove();
            settingsEntry?.remove();
            bar?.remove();
            floatWidget?.remove();
            delete document.documentElement.dataset.arTheme;
            forms.clear();
        },
    };
}
