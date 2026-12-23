import { getContext } from '../../../extensions.js';

export const CURRENT_VERSION = '4.5.0';
export const REPO_OWNER = 'dawdafss';
export const REPO_NAME = 'SillyTavern-Auto-Rewrite-Pipeline';
export const REPO_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}`;
export const RAW_MANIFEST_URL = `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/main/manifest.json`;
export const FALLBACK_ZIP_URL = `${REPO_URL}/archive/refs/heads/main.zip`;

const CHECK_TTL_MS = 15 * 60 * 1000;

/**
 * Compare two semantic version strings (e.g. "4.2.1" vs "4.2.0").
 * Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function compareSemver(a, b) {
    const parse = v => String(v ?? '')
        .trim()
        .replace(/^v/i, '')
        .split(/[.-]/)
        .map(part => (/^\d+$/.test(part) ? Number(part) : 0));
    const pa = parse(a);
    const pb = parse(b);
    const len = Math.max(pa.length, pb.length, 3);
    for (let i = 0; i < len; i++) {
        const na = pa[i] ?? 0;
        const nb = pb[i] ?? 0;
        if (na > nb) return 1;
        if (na < nb) return -1;
    }
    return 0;
}

/**
 * Detect actual extension folder name on disk from ESM module URL so both
 * "SillyTavern-Auto-Rewrite-Pipeline" and custom folder names update accurately.
 */
export function detectExtensionFolder(metaUrl = import.meta.url) {
    try {
        const pathname = decodeURIComponent(new URL('./', metaUrl).pathname).replace(/\/+$/, '');
        const segments = pathname.split('/').filter(Boolean);
        return segments.at(-1) || REPO_NAME;
    } catch {
        return REPO_NAME;
    }
}

export function createExtensionUpdater({ onChange } = {}) {
    const folderName = detectExtensionFolder();
    let cachedScope = null;
    let lastCheckedAt = 0;
    let inflightCheck = null;
    let updating = false;

    let state = {
        currentVersion: CURRENT_VERSION,
        remoteVersion: '',
        commitHash: '',
        branch: '',
        status: 'idle', // 'idle' | 'checking' | 'up_to_date' | 'update_available' | 'updating' | 'updated' | 'error'
        hasUpdate: false,
        gitAvailable: null,
        message: '打开设置时将自动检测是否有新版本',
        showZipFallback: false,
        repoUrl: REPO_URL,
        zipUrl: FALLBACK_ZIP_URL,
    };

    const notify = patch => {
        state = { ...state, ...patch };
        onChange?.(state);
        return state;
    };

    async function resolveGlobalScope(headers) {
        if (typeof cachedScope === 'boolean') return cachedScope;
        try {
            const res = await fetch('/api/extensions/discover', { method: 'GET', headers });
            if (res.ok) {
                const list = await res.json();
                if (Array.isArray(list)) {
                    const hit = list.find(item => item?.name === `third-party/${folderName}` || item?.name === folderName);
                    if (hit) {
                        cachedScope = hit.type === 'global';
                        return cachedScope;
                    }
                }
            }
        } catch { /* fallback below */ }
        return null;
    }

    async function fetchBackendGitVersion(headers, scopeHint) {
        const scopes = typeof scopeHint === 'boolean' ? [scopeHint, !scopeHint] : [false, true];
        let lastErr = '';
        for (const isGlobal of scopes) {
            try {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 9000);
                const res = await fetch('/api/extensions/version', {
                    method: 'POST',
                    headers,
                    signal: controller.signal,
                    body: JSON.stringify({ extensionName: folderName, global: isGlobal }),
                });
                clearTimeout(timer);
                if (res.ok) {
                    const data = await res.json();
                    if (data && typeof data === 'object') {
                        cachedScope = isGlobal;
                        return { ok: true, data, isGlobal };
                    }
                } else {
                    const errText = await res.text().catch(() => '');
                    if (errText) lastErr = errText;
                }
            } catch (err) {
                lastErr = err?.message || '';
            }
        }
        return { ok: false, error: lastErr };
    }

    async function fetchRemoteManifestVersion() {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        try {
            const res = await fetch(`${RAW_MANIFEST_URL}?t=${Date.now()}`, {
                method: 'GET',
                cache: 'no-store',
                signal: controller.signal,
            });
            if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
            const data = await res.json();
            return {
                ok: typeof data?.version === 'string',
                version: String(data?.version ?? '').trim(),
                description: String(data?.description ?? '').trim(),
            };
        } catch (err) {
            return { ok: false, error: err?.message || '网络超时' };
        } finally {
            clearTimeout(timer);
        }
    }

    async function check({ force = false } = {}) {
        if (updating) return state;
        if (inflightCheck) return inflightCheck;
        if (!force && lastCheckedAt > 0 && Date.now() - lastCheckedAt < CHECK_TTL_MS && state.status !== 'idle') {
            return state;
        }

        notify({ status: 'checking', message: '正在连接 GitHub 检测新版本…', showZipFallback: false });

        inflightCheck = (async () => {
            try {
                const headers = getContext()?.getRequestHeaders?.() ?? { 'Content-Type': 'application/json' };
                const scopeHint = await resolveGlobalScope(headers);
                const [manifestRes, gitRes] = await Promise.all([
                    fetchRemoteManifestVersion(),
                    fetchBackendGitVersion(headers, scopeHint),
                ]);

                lastCheckedAt = Date.now();
                const remoteVersion = manifestRes.ok ? manifestRes.version : '';
                const semverNewer = Boolean(remoteVersion && compareSemver(remoteVersion, CURRENT_VERSION) > 0);
                const gitOutdated = Boolean(gitRes.ok && gitRes.data.isUpToDate === false);
                const commitHash = gitRes.ok && typeof gitRes.data.currentCommitHash === 'string'
                    ? gitRes.data.currentCommitHash.slice(0, 7)
                    : '';
                const branch = gitRes.ok && typeof gitRes.data.currentBranchName === 'string'
                    ? gitRes.data.currentBranchName
                    : '';

                if (!manifestRes.ok && !gitRes.ok) {
                    return notify({
                        status: 'error',
                        hasUpdate: false,
                        gitAvailable: false,
                        message: '暂时无法连接 GitHub 检查更新（可检查代理网络，或直接打开仓库查看）',
                        showZipFallback: true,
                    });
                }

                if (semverNewer || gitOutdated) {
                    const targetLabel = semverNewer
                        ? `v${remoteVersion}`
                        : (remoteVersion ? `v${remoteVersion}（含新提交）` : '远端最新提交');
                    return notify({
                        status: 'update_available',
                        hasUpdate: true,
                        remoteVersion: remoteVersion || CURRENT_VERSION,
                        commitHash,
                        branch,
                        gitAvailable: gitRes.ok,
                        showZipFallback: !gitRes.ok,
                        message: gitRes.ok
                            ? `发现可用更新 ${targetLabel}，点击右侧按钮即可一键拉取更新`
                            : `发现新版本 ${targetLabel}（当前为本地安装或后端未连上 Git，可下载最新 ZIP 覆盖）`,
                    });
                }

                return notify({
                    status: 'up_to_date',
                    hasUpdate: false,
                    remoteVersion: remoteVersion || CURRENT_VERSION,
                    commitHash,
                    branch,
                    gitAvailable: gitRes.ok,
                    showZipFallback: false,
                    message: commitHash
                        ? `已是最新版本（${branch ? `${branch} · ` : ''}${commitHash}）`
                        : '已是最新版本',
                });
            } finally {
                inflightCheck = null;
            }
        })();

        return inflightCheck;
    }

    async function updateNow() {
        if (updating) return state;
        updating = true;
        notify({ status: 'updating', message: '正在通过酒馆后端从 GitHub 拉取最新代码…', showZipFallback: false });

        try {
            const headers = getContext()?.getRequestHeaders?.() ?? { 'Content-Type': 'application/json' };
            const scopeHint = await resolveGlobalScope(headers);
            const scopes = typeof scopeHint === 'boolean' ? [scopeHint, !scopeHint] : [false, true];
            let lastErr = '';

            for (const isGlobal of scopes) {
                try {
                    const res = await fetch('/api/extensions/update', {
                        method: 'POST',
                        headers,
                        body: JSON.stringify({ extensionName: folderName, global: isGlobal }),
                    });
                    if (res.ok) {
                        const data = await res.json().catch(() => ({}));
                        cachedScope = isGlobal;
                        const shortHash = typeof data?.shortCommitHash === 'string' ? ` (${data.shortCommitHash})` : '';
                        notify({
                            status: 'updated',
                            hasUpdate: false,
                            message: `更新成功${shortHash}！正在自动刷新页面以加载新版本…`,
                            showZipFallback: false,
                        });
                        globalThis.toastr?.success('正文重写插件更新成功，即将自动刷新页面…');
                        setTimeout(() => globalThis.location?.reload?.(), 1100);
                        return state;
                    }
                    const text = await res.text().catch(() => '');
                    if (text) lastErr = text;
                } catch (err) {
                    lastErr = err?.message || '';
                }
            }

            return notify({
                status: 'error',
                message: `酒馆后端自动拉取未成功（可能是手动解压安装或后端未走代理${lastErr ? `：${lastErr.slice(0, 60)}` : ''}），请点右侧下载最新 ZIP 覆盖。`,
                showZipFallback: true,
            });
        } finally {
            updating = false;
        }
    }

    return {
        getState: () => state,
        check,
        updateNow,
    };
}
