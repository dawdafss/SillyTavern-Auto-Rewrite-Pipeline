import * as core from '../../../../script.js';
import { getContext } from '../../../extensions.js';

export const PIPELINE_KEY = 'auto_rewrite_pipeline';
export const PIPELINE_PROMPT_KEY = 'auto_rewrite_pipeline_directive';
export const AUDIT_MARKER = '__AR_AUDIT__';
export const NEXT_DRAFT_MARKER = '__AR_NEXT_DRAFT__';

const MIN_USABLE_DRAFT_CHARS = 80;
const MVU_CODE_PATTERN = /<UpdateVariable\b[\s\S]*?<\/UpdateVariable\s*>|<JSONPatch\b[\s\S]*?<\/JSONPatch\s*>|_\.(?:set|add|assign|insert|remove|delete)\s*\([^;\n]*\)?;?/gi;

/**
 * Extract balanced <details>...<summary>MARKER</summary>...</details> blocks
 * so nested <details> (such as preset status bars) never terminate extraction early.
 */
function extractMarkedDetails(input, marker) {
    let text = String(input ?? '');
    const extracted = [];
    let truncated = false;
    let found = false;

    const headerRegex = new RegExp(
        `<details\\b[^>]*>\\s*<summary\\b[^>]*>\\s*${marker}\\s*<\\/summary\\s*>`,
        'i',
    );

    while (true) {
        const match = headerRegex.exec(text);
        if (!match) break;
        found = true;
        const blockStart = match.index;
        const contentStart = blockStart + match[0].length;
        const tagScanner = /<\/?details\b[^>]*>/gi;
        tagScanner.lastIndex = contentStart;

        let depth = 1;
        let contentEnd = text.length;
        let blockEnd = text.length;
        let closed = false;

        let token;
        while ((token = tagScanner.exec(text)) !== null) {
            if (token[0].startsWith('</')) {
                depth -= 1;
                if (depth === 0) {
                    contentEnd = token.index;
                    blockEnd = token.index + token[0].length;
                    closed = true;
                    break;
                }
            } else if (!token[0].endsWith('/>')) {
                depth += 1;
            }
        }

        if (!closed) truncated = true;
        extracted.push(text.slice(contentStart, contentEnd).trim());
        text = text.slice(0, blockStart) + text.slice(blockEnd);
    }

    return { text, content: extracted.filter(Boolean).join('\n\n').trim(), found, truncated };
}

/**
 * Fallback extractor in case a model emits raw XML tags like <next_draft> or <ar_audit>.
 */
function extractFallbackXml(input, tagNames) {
    let text = String(input ?? '');
    const extracted = [];
    let truncated = false;
    let found = false;
    const alternation = tagNames.join('|');
    const closedRe = new RegExp(`<(${alternation})\\b[^>]*>([\\s\\S]*?)<\\/\\1\\s*>`, 'gi');
    text = text.replace(closedRe, (_, _tag, inner) => {
        found = true;
        if (inner?.trim()) extracted.push(inner.trim());
        return '';
    });
    const openTailRe = new RegExp(`<(?:${alternation})\\b[^>]*>([\\s\\S]*)$`, 'i');
    const tailMatch = openTailRe.exec(text);
    if (tailMatch) {
        found = true;
        truncated = true;
        if (tailMatch[1]?.trim()) extracted.push(tailMatch[1].trim());
        text = text.slice(0, tailMatch.index);
    }
    return { text, content: extracted.join('\n\n').trim(), found, truncated };
}

/**
 * Sanitize predicted next-turn draft so accidental variable update blocks cannot
 * pollute MVU or carry stray wrapper artifacts into the next turn.
 */
export function sanitizeNextDraft(rawDraft) {
    if (typeof rawDraft !== 'string') return '';
    return rawDraft
        .replace(MVU_CODE_PATTERN, '')
        .replace(/<\/?(?:next_draft|ar_next_draft)\b[^>]*>/gi, '')
        .trim();
}

/**
 * Strip audit & predicted next-turn draft blocks from raw model output,
 * returning purified formal prose for chat display/history plus structured metadata.
 */
export function extractPipelineBlocks(rawText) {
    let working = String(rawText ?? '');

    const detailsAudit = extractMarkedDetails(working, AUDIT_MARKER);
    working = detailsAudit.text;
    const xmlAudit = extractFallbackXml(working, ['ar_audit', 'pipeline_audit']);
    working = xmlAudit.text;

    const detailsDraft = extractMarkedDetails(working, NEXT_DRAFT_MARKER);
    working = detailsDraft.text;
    const xmlDraft = extractFallbackXml(working, ['next_draft', 'ar_next_draft']);
    working = xmlDraft.text;

    // Strip any incomplete trailing stealth opening tag if generation stopped mid-tag.
    working = working
        .replace(/<details\b[^>]*ar-pipeline-stealth[\s\S]*$/i, '')
        .replace(/<details\b[^>]*>\s*<summary\b[^>]*>\s*__AR_(?:AUDIT|NEXT_DRAFT)[\s\S]*$/i, '')
        .replace(/<(?:next_draft|ar_next_draft|ar_audit|pipeline_audit)\b[\s\S]*$/i, '');

    const cleanText = working.replace(/^\s*\n+/, '').replace(/\n{3,}$/, '\n\n').trim();
    const audit = [detailsAudit.content, xmlAudit.content].filter(Boolean).join('\n\n').trim();
    const rawNextDraft = [detailsDraft.content, xmlDraft.content].filter(Boolean).join('\n\n').trim();
    const nextDraft = sanitizeNextDraft(rawNextDraft);
    const hadAudit = detailsAudit.found || xmlAudit.found;
    const hadNextDraft = detailsDraft.found || xmlDraft.found;
    const nextDraftTruncated = Boolean(
        hadNextDraft && (detailsDraft.truncated || xmlDraft.truncated),
    );

    return {
        cleanText,
        audit,
        nextDraft,
        usableNextDraft: nextDraft.length >= MIN_USABLE_DRAFT_CHARS ? nextDraft : '',
        nextDraftTruncated,
        auditTruncated: Boolean(hadAudit && (detailsAudit.truncated || xmlAudit.truncated)),
        hadAudit,
        hadNextDraft,
    };
}

/**
 * Check whether a text string still contains unstripped pipeline stealth blocks.
 */
export function hasUnstrippedPipelineTags(text) {
    if (typeof text !== 'string' || !text) return false;
    return text.includes(AUDIT_MARKER)
        || text.includes(NEXT_DRAFT_MARKER)
        || /<(?:next_draft|ar_next_draft|ar_audit|pipeline_audit)\b/i.test(text)
        || /ar-pipeline-stealth/i.test(text);
}

/**
 * Detect live streaming stage from raw cumulative text:
 * - 'audit': currently inside __AR_AUDIT__ before formal prose begins
 * - 'draft': formal prose completed, currently streaming __AR_NEXT_DRAFT__ in background
 * - 'prose': streaming formal visible prose
 */
export function detectStreamingPhase(rawText) {
    const text = String(rawText ?? '');
    if (!text.trim()) return 'waiting';

    if (text.includes(NEXT_DRAFT_MARKER) || /<(?:next_draft|ar_next_draft)\b/i.test(text)) {
        return 'draft';
    }

    if (text.includes(AUDIT_MARKER) || /<(?:ar_audit|pipeline_audit)\b/i.test(text)) {
        const probe = extractPipelineBlocks(text);
        if (!probe.cleanText) return 'audit';
    }

    if (/^\s*<details\b[^>]*ar-pipeline-stealth/i.test(text)) {
        const probe = extractPipelineBlocks(text);
        if (!probe.cleanText) return 'audit';
    }

    return 'prose';
}

/**
 * Adapt serial-mode feedback entries for single-pass pipeline execution by removing
 * conflicting <pre>1500字...</pre> wrapper instructions and clarifying target scope.
 */
export function adaptFeedbackForPipeline(rawFeedback) {
    if (typeof rawFeedback !== 'string' || !rawFeedback.trim()) return '';
    return rawFeedback
        .replace(/上一轮正文我不太满意，请重新认真写一遍。?/g, '请以严苛的审稿标准审视本轮预演初稿，针对性地重塑并打磨出高质量正式正文。')
        .replace(/上一轮正文我不太满意，请认真重写一遍。?/g, '请以严苛的审稿标准审视本轮预演初稿，针对性地重塑并打磨出高质量正式正文。')
        .replace(/^[^\n]*使用\s*<prex?>[\s\S]*?标签包裹[^\n]*$/gim, '')
        .replace(/^[^\n]*在\s*<content>\s*之前先进行[^\n]*$/gim, '')
        .replace(/^[^\n]*先谈谈你的(?:分析|理解)[^\n]*$/gim, '')
        .replace(/^[^\n]*然后直接输出完整的新正文[^\n]*$/gim, '')
        .replace(/^[^\n]*直接输出完整的新正文，不要输出审稿分析[^\n]*$/gim, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Build the single-request pipeline directive injected via setExtensionPrompt(IN_CHAT, depth=0).
 */
export function buildPipelineDirective({
    prevDraft = '',
    prevTruncated = false,
    feedback = '',
    includeAudit = true,
    coldStartAudit = true,
    hasUserMessage = true,
    hasMvu = false,
} = {}) {
    const adaptedFeedback = adaptFeedbackForPipeline(feedback);
    const hasDraft = Boolean(prevDraft && prevDraft.trim());
    const mvuRule = hasMvu
        ? '\n- 【MVU 变量隔离铁律】：本轮正式正文的变量更新块（如 `<UpdateVariable>` / `<JSONPatch>`）必须紧贴在**本轮正式正文末尾**（进入下轮预演块之前）；**严禁**在下轮预演块（`' + NEXT_DRAFT_MARKER + '`）内部编写任何变量更新标签或脚本指令，以免提前污染本轮变量状态。'
        : '\n- 【状态隔离】：严禁在下轮预演块内部输出任何变量修改标签（如 `<UpdateVariable>` / `<JSONPatch>`）或总结指令。';

    if (hasDraft) {
        const auditStep = includeAudit
            ? `### 第一阶段：输入核对与审稿排雷（隐藏块，不展示给读者）
最先输出 \`<details class="ar-pipeline-stealth"><summary>${AUDIT_MARKER}</summary>\`，在内部用 250～500 字简明完成以下核对后闭合 \`</details>\`：
1. **对齐用户最新真实输入**：${hasUserMessage ? '将紧邻的上一条用户真实消息与 `<predicted_draft>` 中假设的用户动向进行比对' : '结合当前最新剧情上下文审视 `<predicted_draft>`'}：
   - **走向吻合**：将 \`<predicted_draft>\` 作为初稿，按下方 \`<rewrite_feedback_rules>\` 挑出其中不自然、套路化、台词像辩论、细节机械过度、人物标签化或无依据媚 {{user}} 的毛病；
   - **局部偏差**：保留初稿中合理的场景氛围、配角状态与人物情绪底色，按用户真实言行重排交互逻辑并挑出初稿文风问题；
   - **完全偏离 / 突发转折**：**立即作废 \`<predicted_draft>\` 中冲突的预设情节，严禁残留任何未发生的动作、台词或既成事实**，直接针对用户的真实输入做本轮排雷构思。
2. **明确本轮改法**：用 2～3 句话定下本轮正式正文的具体改进落点。

### 第二阶段：输出修订后的本轮正式正文（直接展示给读者）
紧接在审稿块 \`</details>\` 之后换行，直接输出经过修订打磨的**本轮完整正式正文**。`
            : `### 第一阶段：输出修订后的本轮正式正文（直接展示给读者）
先在内部对照${hasUserMessage ? '上一条用户真实输入' : '最新上下文'}与下方 \`<rewrite_feedback_rules>\` 审视 \`<predicted_draft>\`（若走向吻合则精修去 AI 味；若局部偏差则按真实输入调整互动；若用户彻底改变走向则果断作废冲突初稿、严禁残留未发生事实），直接输出修订后的**本轮完整正式正文**。`;

        const nextStepTitle = includeAudit ? '第三阶段' : '第二阶段';
        const truncatedNote = prevTruncated
            ? '\n（注：这份预演初稿末尾曾因长度限制未完全收尾，后半段剧情请自然衔接延展。）'
            : '';

        return `<pipeline_rewrite_directive>
【流水线审稿重写与下轮预演协议】
注意：聊天历史中的上一轮角色回复已正式定稿，切勿重复复述上一轮已发生的内容。你在上一轮结束时曾为**本轮**预先起草过一份预测初稿（见下方 \`<predicted_draft>\`）。请在**同一次回复**中严格按顺序完成以下阶段：

${auditStep}
- 严格遵循当前写作预设、角色设定与 \`<rewrite_feedback_rules>\` 中的写作标准；
- 行文自然连贯，绝不在正文中提及“预测稿”“初稿”“审稿”等元信息；
- 若当前预设或角色卡要求本轮输出状态栏或变量更新块，请正常放在本轮正式正文的末尾。

### ${nextStepTitle}：后台预演下一轮初稿（隐藏块，供下一轮修订使用）
在本轮正式正文（含本轮状态栏/变量块）完全结束后，换行输出 \`<details class="ar-pipeline-stealth"><summary>${NEXT_DRAFT_MARKER}</summary>\`，在内部预演**下一轮**剧情，最后闭合 \`</details>\`：
1. 第一行写 \`【预测下轮用户动向】：……\`（顺应本轮结尾情境，推演 {{user}} 最自然、最可能的下一步反应或情境推进，不替 {{user}} 做违背人设的越权决定）；
2. 换行写 \`【下轮正文初稿】：\`，完整写出下一轮的角色回应与剧情初稿（篇幅与正常单轮正文相当，只写纯正文草稿，不必在预演块内重复附带状态栏或折叠面板）。${mvuRule}

<predicted_draft>${truncatedNote}
${prevDraft.trim()}
</predicted_draft>
${adaptedFeedback ? `\n<rewrite_feedback_rules>\n${adaptedFeedback}\n</rewrite_feedback_rules>` : ''}
</pipeline_rewrite_directive>`;
    }

    // Cold Start (Turn 1 or no predicted draft from previous turn)
    const coldAuditStep = coldStartAudit && adaptedFeedback
        ? `### 第一阶段：动笔前排雷构思（隐藏块，不展示给读者）
最先输出 \`<details class="ar-pipeline-stealth"><summary>${AUDIT_MARKER}</summary>\`，对照下方 \`<rewrite_feedback_rules>\` 用 200～400 字快速梳理本轮人物此刻真实的处境、动机与交流目的，避开脸谱化、辩论式台词、媚 {{user}} 与过度机械细节，随后闭合 \`</details>\`。

### 第二阶段：输出本轮正式正文（直接展示给读者）
紧接在 \`</details>\` 之后换行，直接输出**本轮完整正式正文**（若当前预设或角色卡要求状态栏或变量更新块，正常置于本轮正式正文末尾）。`
        : `### 第一阶段：输出本轮正式正文（直接展示给读者）
严格遵循当前写作预设${adaptedFeedback ? '与下方 `<rewrite_feedback_rules>` 的写作要求' : ''}，直接输出**本轮完整正式正文**（若当前预设或角色卡要求状态栏或变量更新块，正常置于本轮正式正文末尾）。`;

    const coldNextStepTitle = coldStartAudit && adaptedFeedback ? '第三阶段' : '第二阶段';

    return `<pipeline_rewrite_directive>
【流水线首轮生成与下轮预演协议】
当前为流水线启动轮（无上一轮预演草稿）。请在**同一次回复**中严格按顺序完成以下阶段：

${coldAuditStep}

### ${coldNextStepTitle}：后台预演下一轮初稿（隐藏块，供下一轮审稿重写使用）
在本轮正式正文（含本轮状态栏/变量块）完全结束后，换行输出 \`<details class="ar-pipeline-stealth"><summary>${NEXT_DRAFT_MARKER}</summary>\`，在内部预演**下一轮**剧情，最后闭合 \`</details>\`：
1. 第一行写 \`【预测下轮用户动向】：……\`（顺应本轮结尾情境，推演 {{user}} 最自然、最可能的下一步反应或情境推进）；
2. 换行写 \`【下轮正文初稿】：\`，完整写出下一轮的角色回应与剧情初稿（篇幅与正常单轮正文相当，只写纯正文草稿，不必重复附带状态栏）。${mvuRule}
${adaptedFeedback ? `\n<rewrite_feedback_rules>\n${adaptedFeedback}\n</rewrite_feedback_rules>` : ''}
</pipeline_rewrite_directive>`;
}

/**
 * Extra tail appended when the user manually clicks "重写正文" on a single floor while
 * Pipeline Mode is active, so the newly rewritten swipe also primes the next turn's draft.
 */
export function buildManualPipelineTail({ hasMvu = false } = {}) {
    return `\n\n【流水线衔接附加要求】
当你输出完本轮重写后的完整新正文（及本轮所需的变量更新块/状态栏）后，请在最末尾换行输出 \`<details class="ar-pipeline-stealth"><summary>${NEXT_DRAFT_MARKER}</summary>\`，按新正文结尾的剧情走向预演下一轮初稿（含一行 \`【预测下轮用户动向】：……\` 与完整的 \`【下轮正文初稿】：……\`${hasMvu ? '，严禁在预演块内包含任何变量更新标签' : ''}），最后闭合 \`</details>\`，以便下一轮继续无缝衔接流水线修订。`;
}

/**
 * Read pipeline metadata for a given message and swipe index.
 */
export function getPipelineRecord(message, swipeId = message?.swipe_id ?? 0) {
    if (!message || typeof message !== 'object') return null;
    const fromSwipe = message.swipe_info?.[swipeId]?.extra?.[PIPELINE_KEY];
    if (fromSwipe && typeof fromSwipe === 'object') return fromSwipe;
    const direct = message.extra?.[PIPELINE_KEY];
    if (direct && typeof direct === 'object' && (direct.swipeId == null || direct.swipeId === swipeId)) {
        return direct;
    }
    return null;
}

/**
 * Write pipeline metadata to both swipe_info[swipeId].extra and (if active swipe) message.extra.
 */
export function setPipelineRecord(message, record, swipeId = message?.swipe_id ?? 0) {
    if (!message || typeof message !== 'object') return null;
    const activeSwipe = message.swipe_id ?? 0;
    const normalized = record ? { ...structuredClone(record), swipeId } : null;

    if (Array.isArray(message.swipes) || Array.isArray(message.swipe_info)) {
        message.swipe_info ??= [];
        if (!message.swipe_info[swipeId] || typeof message.swipe_info[swipeId] !== 'object') {
            message.swipe_info[swipeId] = {
                send_date: message.send_date,
                gen_started: message.gen_started,
                gen_finished: message.gen_finished,
                extra: structuredClone(message.extra ?? {}),
            };
        }
        message.swipe_info[swipeId].extra ??= {};
        if (normalized) message.swipe_info[swipeId].extra[PIPELINE_KEY] = structuredClone(normalized);
        else delete message.swipe_info[swipeId].extra[PIPELINE_KEY];
    }

    if (swipeId === activeSwipe) {
        message.extra ??= {};
        if (normalized) message.extra[PIPELINE_KEY] = structuredClone(normalized);
        else delete message.extra[PIPELINE_KEY];
    }
    return normalized;
}

/**
 * Keep message.extra[PIPELINE_KEY] synchronized when user swipes left/right across existing versions.
 */
export function syncPipelineSwipe(message) {
    if (!message || typeof message !== 'object') return false;
    const swipeId = message.swipe_id ?? 0;
    const swipeRecord = message.swipe_info?.[swipeId]?.extra?.[PIPELINE_KEY];
    message.extra ??= {};
    if (swipeRecord) {
        message.extra[PIPELINE_KEY] = structuredClone({ ...swipeRecord, swipeId });
        return true;
    }
    if (message.extra[PIPELINE_KEY] && message.extra[PIPELINE_KEY].swipeId !== swipeId) {
        delete message.extra[PIPELINE_KEY];
        return true;
    }
    return false;
}

/**
 * Allow the user to manually edit or clear the predicted next-turn draft from the UI inspector.
 */
export function updateMessageNextDraft(message, nextDraftText) {
    if (!message || typeof message !== 'object') return null;
    const swipeId = message.swipe_id ?? 0;
    const existing = getPipelineRecord(message, swipeId) ?? {
        mode: 'pipeline',
        coldStart: false,
        usedDraft: '',
        audit: '',
    };
    const cleaned = sanitizeNextDraft(String(nextDraftText ?? ''));
    return setPipelineRecord(message, {
        ...existing,
        nextDraft: cleaned,
        nextDraftTruncated: false,
        manuallyEdited: true,
        updatedAt: Date.now(),
    }, swipeId);
}

/**
 * Resolve which previous AI message supplies <predicted_draft> and which user message
 * represents the current turn's real player input across normal, swipe, and regenerate runs.
 */
export function resolvePipelineTurnContext(ctx, generationType) {
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const lastIdx = chat.length - 1;
    const lastMsg = lastIdx >= 0 ? chat[lastIdx] : null;
    const isRegenOrSwipe = (generationType === 'swipe' || generationType === 'regenerate')
        && Boolean(lastMsg && !lastMsg.is_user && !lastMsg.is_system);

    const cutoff = isRegenOrSwipe ? lastIdx : chat.length;
    const targetAiIndex = isRegenOrSwipe ? lastIdx : chat.length;

    let userIndex = -1;
    let userMessage = null;
    let prevAiIndex = -1;
    let prevAiMessage = null;

    for (let i = cutoff - 1; i >= 0; i--) {
        const msg = chat[i];
        if (!msg || msg.is_system) continue;
        if (msg.is_user) {
            userIndex = i;
            userMessage = msg;
            for (let j = i - 1; j >= 0; j--) {
                const candidate = chat[j];
                if (candidate && !candidate.is_user && !candidate.is_system) {
                    prevAiIndex = j;
                    prevAiMessage = candidate;
                    break;
                }
            }
            break;
        } else {
            // Consecutive AI generation without an intervening user message
            prevAiIndex = i;
            prevAiMessage = msg;
            break;
        }
    }

    const prevRecord = prevAiMessage ? getPipelineRecord(prevAiMessage) : null;
    const prevDraft = prevRecord?.nextDraft?.trim() || '';
    const prevTruncated = Boolean(prevRecord?.nextDraftTruncated);

    return {
        isRegenOrSwipe,
        targetAiIndex,
        userIndex,
        userMessage,
        prevAiIndex,
        prevAiMessage,
        prevRecord,
        prevDraft,
        prevTruncated,
        hasPredictedDraft: Boolean(prevDraft),
    };
}

/**
 * Inject or clear the IN_CHAT pipeline prompt on SillyTavern's context.
 */
export function armPipelinePrompt(ctx, directive) {
    if (typeof ctx?.setExtensionPrompt === 'function') {
        ctx.setExtensionPrompt(
            PIPELINE_PROMPT_KEY,
            directive,
            core.extension_prompt_types?.IN_CHAT ?? 1,
            0,
            false,
            core.extension_prompt_roles?.SYSTEM ?? 0,
        );
        return true;
    }
    return false;
}

export function clearPipelinePrompt(ctx = getContext()) {
    if (ctx?.extensionPrompts && Object.hasOwn(ctx.extensionPrompts, PIPELINE_PROMPT_KEY)) {
        delete ctx.extensionPrompts[PIPELINE_PROMPT_KEY];
    }
    if (typeof ctx?.setExtensionPrompt === 'function') {
        try {
            ctx.setExtensionPrompt(
                PIPELINE_PROMPT_KEY,
                '',
                core.extension_prompt_types?.IN_CHAT ?? 1,
                0,
                false,
                core.extension_prompt_roles?.SYSTEM ?? 0,
            );
            if (ctx?.extensionPrompts) delete ctx.extensionPrompts[PIPELINE_PROMPT_KEY];
        } catch { /* Ignore cleanup errors during teardown. */ }
    }
}

/**
 * Optionally boost per-request max_tokens so "formal prose + next_draft" does not truncate.
 */
export function applyPipelineMaxTokens(requestData, minMaxTokens) {
    const floor = Number(minMaxTokens) || 0;
    if (!requestData || typeof requestData !== 'object' || floor <= 0) return;
    if (typeof requestData.max_tokens === 'number' && requestData.max_tokens > 0 && requestData.max_tokens < floor) {
        requestData.max_tokens = floor;
    }
    if (typeof requestData.max_completion_tokens === 'number'
        && requestData.max_completion_tokens > 0
        && requestData.max_completion_tokens < floor) {
        requestData.max_completion_tokens = floor;
    }
}

/**
 * Decorate the active streaming DOM message block with data-ar-phase="audit|prose|draft"
 * so CSS shows a subtle audit badge before prose arrives and hides any unclosed tags.
 */
export function applyLivePipelineDom(mesIndex, phase) {
    if (!Number.isInteger(mesIndex) || mesIndex < 0 || typeof document === 'undefined') return;
    for (const node of document.querySelectorAll('#chat > .mes[data-ar-phase]')) {
        if (Number(node.getAttribute('mesid')) !== mesIndex) node.removeAttribute('data-ar-phase');
    }
    const host = document.querySelector(`#chat > .mes[mesid="${mesIndex}"]`);
    if (!host) return;
    if (phase && phase !== 'done') host.setAttribute('data-ar-phase', phase);
    else host.removeAttribute('data-ar-phase');
}

export function clearLivePipelineDom() {
    if (typeof document === 'undefined') return;
    for (const node of document.querySelectorAll('#chat > .mes[data-ar-phase]')) {
        node.removeAttribute('data-ar-phase');
    }
}

/**
 * Re-render a single cleaned message block in SillyTavern without scrolling or losing state.
 */
export function rerenderCleanedMessage(ctx, mesIndex, message) {
    if (!Number.isInteger(mesIndex) || mesIndex < 0 || !message) return;
    const updater = ctx?.updateMessageBlock ?? core?.updateMessageBlock;
    if (typeof updater === 'function') {
        updater(mesIndex, message, { rerenderMessage: true });
    } else if (typeof ctx?.addOneMessage === 'function') {
        ctx.addOneMessage(message, { type: 'swipe', forceId: mesIndex, scroll: false });
    }
}

/**
 * Finalize a completed or stopped pipeline turn: physically strip __AR_AUDIT__ and
 * __AR_NEXT_DRAFT__ from message.mes & swipes[swipeId], archive metadata per swipe,
 * and refresh the message DOM.
 */
export function settlePipelineMessage(ctx, mesIndex, job, { stopped = false, rerender = true } = {}) {
    const message = ctx?.chat?.[mesIndex];
    if (!message || message.is_user || message.is_system) return null;

    const swipeId = message.swipe_id ?? 0;
    const rawSource = typeof message.mes === 'string' ? message.mes : (message.swipes?.[swipeId] ?? '');
    const parsed = extractPipelineBlocks(rawSource);

    // If neither tags were present nor an active job owned this message, do not overwrite unrelated messages.
    if (!job && !parsed.hadAudit && !parsed.hadNextDraft) return null;

    const existing = getPipelineRecord(message, swipeId);
    let finalProse = parsed.cleanText;
    if (!finalProse && stopped && parsed.hadAudit) {
        finalProse = '（已在审稿排雷阶段停止生成，可点击「重写正文」或重新生成本楼）';
    }

    if (finalProse || parsed.hadAudit || parsed.hadNextDraft) {
        message.mes = finalProse;
        if (Array.isArray(message.swipes)) {
            message.swipes[swipeId] = finalProse;
        }
    }

    const timing = job?.timing
        ? { ...job.timing, finishedAt: job.timing.finishedAt ?? Date.now() }
        : existing?.timing;

    const record = setPipelineRecord(message, {
        id: job?.id ?? existing?.id ?? `pipe-${Date.now().toString(36)}`,
        mode: 'pipeline',
        coldStart: job ? Boolean(job.coldStart) : Boolean(existing?.coldStart),
        usedDraft: job?.usedDraft || existing?.usedDraft || '',
        usedDraftTruncated: Boolean(job?.usedDraftTruncated ?? existing?.usedDraftTruncated),
        audit: parsed.audit || existing?.audit || '',
        nextDraft: parsed.usableNextDraft || (parsed.hadNextDraft ? '' : (existing?.nextDraft || '')),
        nextDraftPartial: !parsed.usableNextDraft && parsed.nextDraft ? parsed.nextDraft : '',
        nextDraftTruncated: Boolean(parsed.usableNextDraft && (parsed.nextDraftTruncated || stopped)),
        stopped: Boolean(stopped || existing?.stopped),
        timing,
        updatedAt: Date.now(),
    }, swipeId);

    if (rerender && (parsed.hadAudit || parsed.hadNextDraft)) {
        rerenderCleanedMessage(ctx, mesIndex, message);
    }

    return { parsed, record, mesIndex, swipeId };
}
