import * as core from '../../../../script.js';
import { getContext } from '../../../extensions.js';

export const PIPELINE_KEY = 'auto_rewrite_pipeline';
export const PIPELINE_PROMPT_KEY = 'auto_rewrite_pipeline_directive';
export const AUDIT_MARKER = '__AR_AUDIT__';
export const NEXT_DRAFT_MARKER = '__AR_NEXT_DRAFT__';

const MIN_USABLE_DRAFT_CHARS = 80;
const STATE_MUTATION_PATTERN = /<UpdateVariable\b[\s\S]*?<\/UpdateVariable\s*>|<JSONPatch\b[\s\S]*?<\/JSONPatch\s*>|<tableEdit\b[\s\S]*?<\/tableEdit\s*>|<memoryEdit\b[\s\S]*?<\/memoryEdit\s*>|_\.(?:set|add|assign|insert|remove|delete)\s*\([^;\n]*\)?;?/gi;

/**
 * Extract balanced <details>...<summary>MARKER</summary>...</details> blocks
 * so nested <details> (such as preset status bars) never terminate extraction early.
 */
function extractMarkedDetails(input, marker, { requireClosed = false } = {}) {
    let text = String(input ?? '');
    const extracted = [];
    let truncated = false;
    let found = false;

    const headerRegex = new RegExp(
        `<details\\b[^>]*>\\s*<summary\\b[^>]*>\\s*${marker}\\s*<\\/summary\\s*>`,
        'i',
    );

    let searchFrom = 0;
    while (searchFrom < text.length) {
        const slice = text.slice(searchFrom);
        const match = headerRegex.exec(slice);
        if (!match) break;

        const blockStart = searchFrom + match.index;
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

        // Guard against unclosed top blocks swallowing the entire message prose:
        // Strip ONLY the broken opening <details><summary>MARKER</summary> header so the prose renders cleanly!
        if (!closed && requireClosed) {
            text = text.slice(0, blockStart) + text.slice(contentStart);
            searchFrom = blockStart;
            continue;
        }

        found = true;
        if (!closed) truncated = true;
        extracted.push(text.slice(contentStart, contentEnd).trim());
        text = text.slice(0, blockStart) + text.slice(blockEnd);
    }

    return { text, content: extracted.filter(Boolean).join('\n\n').trim(), found, truncated };
}

/**
 * Fallback extractor for XML tags like <next_draft>, <ar_next_draft>, <ar_audit>.
 */
function extractFallbackXml(input, tagNames, { allowUnclosedTail = true } = {}) {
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
    if (allowUnclosedTail) {
        const openTailRe = new RegExp(`<(?:${alternation})\\b[^>]*>([\\s\\S]*)$`, 'i');
        const tailMatch = openTailRe.exec(text);
        if (tailMatch) {
            found = true;
            truncated = true;
            if (tailMatch[1]?.trim()) extracted.push(tailMatch[1].trim());
            text = text.slice(0, tailMatch.index);
        }
    }
    return { text, content: extracted.join('\n\n').trim(), found, truncated };
}

/**
 * Strip stray <pre>...</pre> / <prex>...</prex> meta-critique blocks emitted during manual single-floor rewrites
 * when they look like rewrite analysis rather than story prose.
 */
export function stripManualCritiquePreBlocks(input) {
    let text = String(input ?? '');
    const extractedCritique = [];
    // Handle well-formed <pre>...</pre> or <prex>...</prex> at the start of the response
    text = text.replace(/^\s*<(prex?)\b[^>]*>([\s\S]*?)<\/\1\s*>\s*/i, (full, _tag, inner) => {
        const rest = text.slice(full.length).trim();
        if (!rest) return full; // Never strip if nothing remains after it!
        extractedCritique.push(inner.trim());
        return '';
    });
    // Also handle the legacy typo <pre>...<pre> (double opening tag used as closing tag!)
    text = text.replace(/^\s*<pre>\s*([\s\S]*?)\s*<pre>\s*/i, (full, inner) => {
        const rest = text.slice(full.length).trim();
        if (!rest) return full;
        extractedCritique.push(inner.trim());
        return '';
    });
    return { cleanText: text.trim(), critique: extractedCritique.join('\n\n').trim() };
}

/**
 * Sanitize predicted next-turn draft so accidental MVU variable commands or database tableEdit
 * tags cannot prematurely pollute state or carry stray wrapper tags into the next turn.
 */
export function sanitizeNextDraft(rawDraft) {
    if (typeof rawDraft !== 'string') return '';
    return rawDraft
        .replace(STATE_MUTATION_PATTERN, '')
        .replace(/<\/?(?:next_draft|ar_next_draft|content)\b[^>]*>/gi, '')
        .trim();
}

/**
 * Rescue formal prose if a confused model placed the current turn's prose inside
 * the stealth block (leaving outer cleanText empty).
 */
function rescueSwallowedProse({ rawText, cleanText, audit, nextDraft }) {
    if (cleanText.trim().length >= 20 || String(rawText ?? '').trim().length < 20) {
        return { cleanText, audit, nextDraft, rescued: false };
    }

    // Case 1: Model wrapped everything inside __AR_NEXT_DRAFT__
    if (nextDraft) {
        const splitMarker = /(?:\n|^)\s*(?:【?\s*预测下轮(?:用户|玩家)?动向\s*】?|【?\s*下轮预测\s*】?)/;
        const markerMatch = splitMarker.exec(nextDraft);
        if (markerMatch && markerMatch.index >= 40) {
            // Model put formal prose first, then 【预测下轮用户动向】 inside the same block!
            const rescuedProse = nextDraft.slice(0, markerMatch.index).trim();
            const remainingDraft = nextDraft.slice(markerMatch.index).trim();
            return { cleanText: rescuedProse, audit, nextDraft: remainingDraft, rescued: true };
        }
        // Entire block is the only prose generated (e.g. model misread Cold Start as "put reply in block"):
        // unwrap it as visible prose (stripping prediction headers if any) rather than showing an empty message!
        const unwrapped = nextDraft
            .replace(/^\s*【?\s*预测下轮[^】\n]*】?[：:]?[^\n]*\n+/i, '')
            .replace(/^\s*【?\s*下轮正文初稿\s*】?[：:]?\s*/i, '')
            .trim();
        if (unwrapped) {
            return { cleanText: unwrapped, audit, nextDraft: '', rescued: true };
        }
    }

    // Case 2: Unclosed audit block swallowed the prose
    if (audit) {
        const markerMatch = /(?:\n|^)\s*(?:===+\s*正式正文\s*===+|【\s*正式正文\s*】)/.exec(audit);
        if (markerMatch) {
            const realAudit = audit.slice(0, markerMatch.index).trim();
            const rescuedProse = audit.slice(markerMatch.index + markerMatch[0].length).trim();
            if (rescuedProse) return { cleanText: rescuedProse, audit: realAudit, nextDraft, rescued: true };
        }
        return { cleanText: audit, audit: '', nextDraft, rescued: true };
    }

    return { cleanText, audit, nextDraft, rescued: false };
}

/**
 * Strip audit & predicted next-turn draft blocks from raw model output,
 * returning purified formal prose for chat display/history plus structured metadata.
 * Guaranteed non-destructive: never blanks out a non-empty reply.
 */
export function extractPipelineBlocks(rawText, { isStopped = false } = {}) {
    let working = String(rawText ?? '');

    // Audit blocks MUST be closed (unless currently stopped mid-audit before prose) so an unclosed
    // top tag can never swallow all subsequent formal prose!
    const detailsAudit = extractMarkedDetails(working, AUDIT_MARKER, { requireClosed: !isStopped });
    working = detailsAudit.text;
    const xmlAudit = extractFallbackXml(working, ['ar_audit', 'pipeline_audit'], { allowUnclosedTail: isStopped });
    working = xmlAudit.text;

    const detailsDraft = extractMarkedDetails(working, NEXT_DRAFT_MARKER, { requireClosed: false });
    working = detailsDraft.text;
    const xmlDraft = extractFallbackXml(working, ['next_draft', 'ar_next_draft'], { allowUnclosedTail: true });
    working = xmlDraft.text;

    // Strip ONLY a genuinely incomplete (< 160 chars) trailing stealth opening tag stub at EOF if stopped mid-tag.
    working = working
        .replace(/<details\b[^>]*ar-pipeline-stealth[^>]{0,120}$/i, '')
        .replace(/<details\b[^>]*>\s*<summary\b[^>]*>\s*__AR_(?:AUDIT|NEXT_DRAFT)[^<]{0,60}$/i, '')
        .replace(/<(?:next_draft|ar_next_draft|ar_audit|pipeline_audit)\b[^>]{0,80}$/i, '');

    let cleanText = working.replace(/^\s*\n+/, '').replace(/\n{3,}$/, '\n\n').trim();
    let audit = [detailsAudit.content, xmlAudit.content].filter(Boolean).join('\n\n').trim();
    const rawNextDraft = [detailsDraft.content, xmlDraft.content].filter(Boolean).join('\n\n').trim();
    let nextDraft = sanitizeNextDraft(rawNextDraft);

    const hadAudit = detailsAudit.found || xmlAudit.found;
    const hadNextDraft = detailsDraft.found || xmlDraft.found;

    // Apply Ironclad Anti-Swallow Rescue if outer cleanText ended up empty on a non-stopped complete reply!
    if (!isStopped && !cleanText && (nextDraft || audit)) {
        const rescued = rescueSwallowedProse({ rawText, cleanText, audit, nextDraft });
        cleanText = rescued.cleanText;
        audit = rescued.audit;
        nextDraft = rescued.nextDraft;
    }

    const nextDraftTruncated = Boolean(
        nextDraft && hadNextDraft && (detailsDraft.truncated || xmlDraft.truncated),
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
 * - 'audit': currently inside __AR_AUDIT__ / <ar_audit> before formal prose begins
 * - 'draft': formal prose completed, currently streaming __AR_NEXT_DRAFT__ in background
 * - 'prose': streaming formal visible prose
 */
/**
 * Ultra-lightweight O(1) streaming phase check (zero heavy regex allocations during token stream!).
 * Includes a 700-char safety valve so if a model forgets </details> on __AR_AUDIT__, it flips to 'prose'.
 */
export function detectStreamingPhase(rawText) {
    const text = String(rawText ?? '');
    if (!text) return 'waiting';

    if (text.includes(NEXT_DRAFT_MARKER) || text.includes('<next_draft') || text.includes('<ar_next_draft')) {
        return 'draft';
    }

    const auditIdx = text.indexOf(AUDIT_MARKER);
    if (auditIdx !== -1 && auditIdx < 160) {
        const closeIdx = text.indexOf('</details>', auditIdx);
        if (closeIdx === -1) {
            return text.length < 750 ? 'audit' : 'prose_unclosed_audit';
        }
        // Check if any non-whitespace character has arrived after </details>
        for (let i = closeIdx + 10; i < text.length; i++) {
            const code = text.charCodeAt(i);
            if (code > 32) return 'prose';
        }
        return 'audit';
    }

    return text.trim() ? 'prose' : 'waiting';
}

/**
 * Describe target word-count requirement for the predicted next-turn draft.
 */
export function buildDraftLengthSpec(draftWordCount = '1500') {
    const mode = String(draftWordCount || '1500');
    if (mode === '800') {
        return '字数不少于 **800～1200 字**，必须展开完整的对话、动作神态与心理描写，严禁缩写成简短摘要或剧情大纲';
    }
    if (mode === '2500') {
        return '字数不少于 **2500～3500 字**（超长细写体量），必须像正式精修成稿一样充分铺开环境氛围、细腻动作互动、多轮完整对话与深层心理刻画，**绝对禁止写成几百字的简略大纲、概括梗概或提纲**';
    }
    if (mode === 'match') {
        return '篇幅体量必须与本轮正式正文严格等长（1:1 同等字数规模），必须以完整成稿的细腻度写出具体对话、动作与心理，**严禁偷懒压缩成简略梗概或大纲**';
    }
    // Default '1500'
    return '字数硬性要求不少于 **1500～2200 字**（充实长文成稿体量），必须按正式正文的细腻标准完整展开场景互动、神态动作、多轮自然台词与具体心理活动，**严禁偷懒缩写成几百字的剧情梗概、摘要或大纲**';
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
 * Wrap manual single-floor rewrite ("单楼重修") feedback so it preserves the current floor's
 * core plot events (instead of inventing an unrelated story) AND puts any analysis inside
 * a hidden stealth block instead of dumping 1500 words of visible <pre> code box into chat!
 */
export function wrapManualRewriteFeedback(rawFeedback, { primeNextDraft = false, hasMvu = false, draftWordCount = '1500' } = {}) {
    const cleanedRules = adaptFeedbackForPipeline(rawFeedback);
    const tail = primeNextDraft ? buildManualPipelineTail({ hasMvu, draftWordCount }) : '';
    return `【单楼同剧情精修指令】
请对紧邻的上一条助手回复（即当前楼层原稿）进行**精修重写**：
1. **玩家设定主权最高（严禁逆反世界书与预设）**：上下文中的**角色卡人设、已激活的世界书（World Info）条目、以及当前写作预设的文风/尺度/排版要求**拥有最高创作主权！下方的 \`<rewrite_feedback_rules>\` 仅用于剔除“设定未要求、纯属模型偷懒产生的 AI 机械套话”。凡是角色卡、世界书或预设明确设定或鼓励的内容（例如：特定的痴迷/倒贴/高欲望发情设定、慢镜头动作分解文风、特定状态栏等），必须 100% 忠实保留并写得更有张力，绝不可用通用审稿规则去压制玩家自己的设定！（仅【本轮即时修改意见】可临时覆盖）
2. **保留原稿核心剧情骨架**：除非【本轮即时修改意见】明确要求改走向，否则保留原稿已发生的核心事件、互动结果与场景推进，不要推倒重编无关剧情。
3. **输出格式铁律（严禁裸露分析框）**：
   - 如需先做简短剖析，**必须且只能**包裹在隐藏块 \`<details class="ar-pipeline-stealth"><summary>${AUDIT_MARKER}</summary>（300字以内简明找病灶）</details>\` 中，**严禁使用 \`<pre>\` 标签或在正文中输出任何审稿分析、重写计划**！
   - 隐藏块闭合后（或直接从首字起），直接输出精修后的**本轮完整新正文**（原预设要求的状态栏或变量/填表块正常保留在新正文末尾）。
${cleanedRules ? `\n<rewrite_feedback_rules>\n${cleanedRules}\n</rewrite_feedback_rules>` : ''}${tail}`;
}

/**
 * Detect whether the active preset's prompt messages enforce <content>...</content> wrapping.
 */
export function detectContentTagPreset(messages) {
    if (!Array.isArray(messages)) return false;
    for (let i = Math.max(0, messages.length - 6); i < messages.length; i++) {
        const content = typeof messages[i]?.content === 'string' ? messages[i].content : '';
        if (/<content>|<\/content>/i.test(content)) return true;
    }
    return false;
}

/**
 * Build the single-request pipeline directive.
 * NOTE: Top audit block uses closed <details> ONLY when includeAudit is true on Hot Loop;
 * Cold Start NEVER puts a stealth block at the top so Floor 1 prose always streams from char 1!
 */
export function buildPipelineDirective({
    prevDraft = '',
    prevTruncated = false,
    feedback = '',
    includeAudit = true,
    hasUserMessage = true,
    hasMvu = false,
    usesContentTag = false,
    draftWordCount = '1500',
} = {}) {
    const adaptedFeedback = adaptFeedbackForPipeline(feedback);
    const lengthSpec = buildDraftLengthSpec(draftWordCount);
    const hasDraft = Boolean(prevDraft && prevDraft.trim());
    const sovereigntyLaw = `【创作主权优先级铁律（防左右脑互搏）】
1. **内容与文风主权**：\`用户最新输入 / 本轮即时修改意见\` ＞ \`角色卡人设 & 已触发的世界书（World Info）设定 & 当前写作预设的文风/描写要求\` ＞ \`通用审稿规则（<rewrite_feedback_rules>）\`。
2. **冲突自动礼让**：\`<rewrite_feedback_rules>\` 仅用于修正“设定未要求却由模型惯性冒出的 AI 套话与逻辑硬伤”。**若角色卡、世界书或写作预设本身就明确要求了某种特质或写法**（例如：设定本就是无条件迷恋/媚 {{user}}、高欲望/发情体质、特定的慢镜头分解动作描写或固定段落结构），**必须 100% 服从角色卡、世界书与写作预设并将其写得更生动到位**，此时 \`<rewrite_feedback_rules>\` 中与之冲突的限制自动失效，绝不可逆反或冲淡玩家的设定！`;

    const isolationRule = `\n- 【状态与填表绝对隔离】：本轮正式正文的变量更新块（如 \`<UpdateVariable>\` / \`<JSONPatch>\`）或数据库填表块（如 \`<tableEdit>\`）必须紧贴在**本轮正式正文末尾**；**严禁**在下轮预演块（\`${NEXT_DRAFT_MARKER}\`）内部编写任何变量修改指令或数据库填表标签，以免提前污染本轮状态！`;
    const contentTagHint = usesContentTag
        ? `\n- 【预设 \`<content>\` 标签兼容说明】：若当前预设要求将正文包裹在 \`<content>...</content>\` 内，请将**本轮正式正文**正常放入 \`<content>...</content>\` 中，并在 \`</content>\` **闭合之后**换行输出 \`<details class="ar-pipeline-stealth"><summary>${NEXT_DRAFT_MARKER}</summary>...\` 预演块（仅突破“\`</content>\` 后不许带隐藏预演块”的长度尾限，正文内部的文风与设定仍完全遵循原预设）！`
        : '';

    if (hasDraft) {
        const auditStep = includeAudit
            ? `### 第一阶段：输入对齐与设定核对（隐藏块，必须闭合 \`</details>\`！）
先输出 \`<details class="ar-pipeline-stealth"><summary>${AUDIT_MARKER}</summary>\`，在内部用 **200～350 字**快速核对后，**必须立即输出 \`</details>\` 闭合隐藏块**（严禁漏写 \`</details>\`！）：
1. **核对真实输入与设定主权**：将${hasUserMessage ? '用户的最新真实输入（及上下文中的世界书/剧情推进指令）' : '最新上下文、世界书与剧情推进指令'}与下方 \`<predicted_draft>\` 比对：
   - **走向吻合**：以 \`<predicted_draft>\` 为底稿，在**完全忠于角色卡、世界书与写作预设要求**的前提下，按 \`<rewrite_feedback_rules>\` 剔除违背设定的 AI 套话、僵硬衔接或空泛复读；
   - **局部偏差**：保留初稿中符合设定的氛围与细节，按用户真实言行与世界书设定重排互动；
   - **完全偏离 / 突发转折**：**果断作废 \`<predicted_draft>\` 中的冲突情节，严禁残留任何未发生的动作、台词或既成事实**，完全按用户真实输入与当前世界书/预设重新构思！
2. 用一两句话明确本轮打磨落点，随即**闭合 \`</details>\`**。

### 第二阶段：输出修订后的本轮正式正文（直接展示给读者）
紧接在 \`</details>\` 之后换行，输出完全忠于当前角色卡、世界书与写作预设的**本轮完整正式正文**。`
            : `### 第一阶段：输出修订后的本轮正式正文（直接展示给读者）
在**100% 忠于当前角色卡、世界书与写作预设文风**的前提下，对照${hasUserMessage ? '用户的最新真实输入（及上下文中的剧情推进指令）' : '最新上下文'}与 \`<rewrite_feedback_rules>\` 审视修订下方 \`<predicted_draft>\`（若用户或剧情推进改变了走向则果断作废冲突初稿、严禁残留未发生事实），直接输出**本轮完整正式正文**。`;

        const nextStepTitle = includeAudit ? '第三阶段' : '第二阶段';
        const truncatedNote = prevTruncated
            ? '\n（注：这份预演初稿末尾曾因长度限制未完全收尾，后半段剧情请按当前设定自然延展。）'
            : '';

        return `<pipeline_rewrite_directive>
【流水线审稿修订与下轮预演协议】
${sovereigntyLaw}

注意：历史记录中的上一轮角色回复已定稿，切勿重复上一轮已发生的内容。下方 \`<predicted_draft>\` 是上一轮预先为**本轮**起草的初稿。请在**同一次回复**中按顺序完成以下阶段：

${auditStep}
- 行文自然连贯，绝不在正文中提及“初稿”“预测”“修订”等元信息。${contentTagHint}

### ${nextStepTitle}：后台预演下一轮初稿（必写隐藏块，完全依据当前世界书与预设推演）
在本轮正式正文完全结束后，**必须**换行输出 \`<details class="ar-pipeline-stealth"><summary>${NEXT_DRAFT_MARKER}</summary>\`，**严格顺应当前角色卡、已触发世界书与写作预设的风格设定**预演**下一轮**内容，最后闭合 \`</details>\`：
1. 第一行写 \`【预测下轮用户动向】：……\`（顺应本轮结尾情境推演 {{user}} 最可能的下一步反应或剧情推进）；
2. 换行写 \`【下轮正文初稿】：\`，完整写出符合当前世界书与预设风格的下一轮剧情初稿（${lengthSpec}；只写纯正文草稿，不重复附带状态栏）。${isolationRule}

<predicted_draft>${truncatedNote}
${prevDraft.trim()}
</predicted_draft>
${adaptedFeedback ? `\n<rewrite_feedback_rules>\n${adaptedFeedback}\n</rewrite_feedback_rules>` : ''}
</pipeline_rewrite_directive>`;
    }

    // Cold Start
    return `<pipeline_rewrite_directive>
【流水线启动轮与下轮预演协议】
${sovereigntyLaw}

当前为流水线启动轮（上一楼无预演草稿）。请在**同一次回复**中严格按顺序完成以下**两个阶段**（切勿把本轮正式正文放进预演块，也不可省略第二阶段预演块！）：

### 第一阶段：直接输出本轮正式正文（展示给读者）
**100% 遵循当前角色卡、已激活的世界书与写作预设要求**（并参考 \`<rewrite_feedback_rules>\` 避开与设定无关的 AI 陈词滥调），**直接输出本轮完整正式正文**（若预设要求思维链、状态栏或变量/填表块，按预设原格式正常输出）。${contentTagHint}

### 第二阶段：后台预演下一轮初稿（必写隐藏块，完全依据当前世界书与预设推演）
在本轮正式正文完全结束后，**必须**在最末尾换行输出 \`<details class="ar-pipeline-stealth"><summary>${NEXT_DRAFT_MARKER}</summary>\`，**严格按照当前角色卡、世界书与写作预设的风格设定**预演**下一轮**初稿，最后闭合 \`</details>\`：
1. 第一行写 \`【预测下轮用户动向】：……\`（顺应本轮结尾推演 {{user}} 下一步最可能的反应或情境推进）；
2. 换行写 \`【下轮正文初稿】：\`，完整写出符合当前世界书与预设风格的**下一轮**剧情初稿（${lengthSpec}；只写纯正文草稿，不重复写状态栏）。${isolationRule}
${adaptedFeedback ? `\n<rewrite_feedback_rules>\n${adaptedFeedback}\n</rewrite_feedback_rules>` : ''}
</pipeline_rewrite_directive>`;
}

/**
 * Extra tail appended when manually clicking "单楼重修 / 重写正文" while Pipeline Mode is active.
 */
export function buildManualPipelineTail({ hasMvu = false, draftWordCount = '1500' } = {}) {
    const lengthSpec = buildDraftLengthSpec(draftWordCount);
    return `\n4. **无缝衔接下轮预演**：在本轮精修新正文完全结束后，请在最末尾换行输出 \`<details class="ar-pipeline-stealth"><summary>${NEXT_DRAFT_MARKER}</summary>\`，按新正文结尾走向预演下一轮初稿（含一行 \`【预测下轮用户动向】：……\` 与完整的 \`【下轮正文初稿】：……\`，要求${lengthSpec}${hasMvu ? '，严禁在预演块内写任何变量更新或填表标签' : ''}），最后闭合 \`</details>\`。`;
}

/**
 * Inject directive directly into the assembled Chat Completion messages array right before
 * any trailing assistant prefill (so bottom preset restrictions cannot override it AND assistant prefill stays intact!).
 */
export function injectIntoChatCompletionMessages(messages, directiveOpts) {
    if (!Array.isArray(messages) || !messages.length) return false;
    const usesContentTag = detectContentTagPreset(messages);
    const directive = buildPipelineDirective({ ...directiveOpts, usesContentTag });

    // Remove any earlier IN_CHAT duplicate if already present so we never double-inject
    for (let i = messages.length - 1; i >= 0; i--) {
        if (typeof messages[i]?.content === 'string' && messages[i].content.includes('<pipeline_rewrite_directive>')) {
            messages.splice(i, 1);
        }
    }

    // Find insertion slot: right BEFORE any trailing assistant prefill message(s),
    // so preset jailbreak/prefill ("<thinking>\n" or "<content>") still sits at the very end!
    let insertIdx = messages.length;
    while (insertIdx > 0 && messages[insertIdx - 1]?.role === 'assistant') {
        insertIdx -= 1;
    }

    messages.splice(insertIdx, 0, {
        role: 'system',
        content: directive,
    });
    return true;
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
 * represents the current turn's real player input across normal, swipe, and regenerate runs
 * (including when enabling the plugin mid-conversation at Floor 20+!).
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
 * Inject or clear fallback IN_CHAT prompt (used for non-CC backends; removed during quiet requests).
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
export function applyPipelineMaxTokens(requestData, minMaxTokens, draftWordCount = '1500') {
    let floor = Number(minMaxTokens) || 0;
    if (floor > 0 && String(draftWordCount) === '2500' && floor < 8192) {
        floor = 8192;
    }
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

export function keepUnclosedAuditOpen(mesIndex) {
    if (!Number.isInteger(mesIndex) || mesIndex < 0 || typeof document === 'undefined') return;
    const host = document.querySelector(`#chat > .mes[mesid="${mesIndex}"]`);
    if (!host) return;
    for (const det of host.querySelectorAll('.mes_text details.ar-pipeline-stealth:not([open]), .mes_text details.custom-ar-pipeline-stealth:not([open])')) {
        det.open = true;
    }
}

export function applyLivePipelineDom(mesIndex, phase) {
    if (!Number.isInteger(mesIndex) || mesIndex < 0 || typeof document === 'undefined') return;
    for (const node of document.querySelectorAll('#chat > .mes[data-ar-phase]')) {
        if (Number(node.getAttribute('mesid')) !== mesIndex) node.removeAttribute('data-ar-phase');
    }
    const host = document.querySelector(`#chat > .mes[mesid="${mesIndex}"]`);
    if (!host) return;
    if (phase && phase !== 'done') {
        host.setAttribute('data-ar-phase', phase);
        if (phase === 'prose_unclosed_audit') keepUnclosedAuditOpen(mesIndex);
    } else {
        host.removeAttribute('data-ar-phase');
    }
}

export function clearLivePipelineDom() {
    if (typeof document === 'undefined') return;
    for (const node of document.querySelectorAll('#chat > .mes[data-ar-phase]')) {
        node.removeAttribute('data-ar-phase');
    }
}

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
 * Finalize a completed or stopped pipeline turn.
 * Supports recovering <next_draft> from job.lastStreamedRawText even if a preset's permanent
 * <content> extraction regex already stripped everything after </content> from message.mes!
 */
/**
 * Prune obsolete pipeline draft/audit caches from older historical floors (keeping only the
 * most recent `keepAiFloors` AI messages) so 100+ floor chats stay feather-light in RAM & disk!
 */
export function pruneOldPipelineMetadata(ctx, keepAiFloors = 4) {
    const chat = ctx?.chat;
    if (!Array.isArray(chat) || chat.length <= keepAiFloors * 2) return 0;
    let seenRecentAi = 0;
    let prunedCount = 0;
    for (let i = chat.length - 1; i >= 0; i--) {
        const msg = chat[i];
        if (!msg || msg.is_user || msg.is_system) continue;
        seenRecentAi += 1;
        if (seenRecentAi <= keepAiFloors) continue;
        if (msg.extra && Object.hasOwn(msg.extra, PIPELINE_KEY)) {
            delete msg.extra[PIPELINE_KEY];
            prunedCount += 1;
        }
        if (Array.isArray(msg.swipe_info)) {
            for (const entry of msg.swipe_info) {
                if (entry?.extra && Object.hasOwn(entry.extra, PIPELINE_KEY)) {
                    delete entry.extra[PIPELINE_KEY];
                    prunedCount += 1;
                }
            }
        }
    }
    return prunedCount;
}

export function settlePipelineMessage(ctx, mesIndex, job, { stopped = false, rerender = true } = {}) {
    const message = ctx?.chat?.[mesIndex];
    if (!message || message.is_user || message.is_system) return null;

    const swipeId = message.swipe_id ?? 0;
    const currentMes = typeof message.mes === 'string' ? message.mes : (message.swipes?.[swipeId] ?? '');
    const parsedFromMes = extractPipelineBlocks(currentMes, { isStopped: stopped });

    // If a preset's permanent AI_OUTPUT regex (e.g. <content> extractor) already stripped
    // __AR_NEXT_DRAFT__ from message.mes before us, recover nextDraft & audit from raw stream buffer!
    let recoveredDraft = parsedFromMes.usableNextDraft;
    let recoveredAudit = parsedFromMes.audit;
    let recoveredTruncated = parsedFromMes.nextDraftTruncated;
    let hadStreamDraft = parsedFromMes.hadNextDraft;

    if (!recoveredDraft && job?.lastStreamedRawText && hasUnstrippedPipelineTags(job.lastStreamedRawText)) {
        const parsedFromStream = extractPipelineBlocks(job.lastStreamedRawText, { isStopped: stopped });
        if (parsedFromStream.usableNextDraft) {
            recoveredDraft = parsedFromStream.usableNextDraft;
            recoveredTruncated = parsedFromStream.nextDraftTruncated;
            hadStreamDraft = true;
        }
        if (!recoveredAudit && parsedFromStream.audit) {
            recoveredAudit = parsedFromStream.audit;
        }
    }

    if (!job && !parsedFromMes.hadAudit && !parsedFromMes.hadNextDraft) return null;

    const existing = getPipelineRecord(message, swipeId);
    let finalProse = parsedFromMes.cleanText;

    // Ironclad non-destructive protection: NEVER wipe out existing non-empty formal prose!
    if (!finalProse && stopped && parsedFromMes.hadAudit) {
        finalProse = '（已在审稿排雷阶段停止生成，可点击「单楼重修」或重新生成本楼）';
    }
    if (finalProse && (parsedFromMes.hadAudit || parsedFromMes.hadNextDraft || finalProse !== currentMes)) {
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
        audit: recoveredAudit || existing?.audit || '',
        nextDraft: recoveredDraft || (hadStreamDraft ? '' : (existing?.nextDraft || '')),
        nextDraftTruncated: Boolean(recoveredDraft && (recoveredTruncated || stopped)),
        stopped: Boolean(stopped || existing?.stopped),
        timing,
        updatedAt: Date.now(),
    }, swipeId);

    if (rerender && (parsedFromMes.hadAudit || parsedFromMes.hadNextDraft)) {
        rerenderCleanedMessage(ctx, mesIndex, message);
    }

    pruneOldPipelineMetadata(ctx, 4);
    return { parsed: parsedFromMes, record, mesIndex, swipeId };
}
