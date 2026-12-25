import * as core from '../../../../script.js';
import { getContext } from '../../../extensions.js';

export const PIPELINE_KEY = 'auto_rewrite_pipeline';
export const PIPELINE_PROMPT_KEY = 'auto_rewrite_pipeline_directive';
export const PIPELINE_SENTINEL_KEY = 'auto_rewrite_pipeline_sentinel';
export const MAIN_TURN_SENTINEL = '[[__AR_MAIN_TURN_SENTINEL__]]';
export const AUDIT_MARKER = '__AR_AUDIT__';
export const NEXT_DRAFT_MARKER = '__AR_NEXT_DRAFT__';

const MIN_USABLE_DRAFT_CHARS = 80;
const STATE_MUTATION_PATTERN = /<UpdateVariable\b[\s\S]*?<\/UpdateVariable\s*>|<JSONPatch\b[\s\S]*?<\/JSONPatch\s*>|<tableEdit\b[\s\S]*?<\/tableEdit\s*>|<memoryEdit\b[\s\S]*?<\/memoryEdit\s*>|_\.(?:set|add|assign|insert|remove|delete)\s*\([^;\n]*\)?;?/gi;
const THINK_TAG_NAMES = 'think|thinking|thought|reasoning|reflection|judgment';

function hasPipelineMarkerMention(str) {
    return /__AR_(?:AUDIT|NEXT_DRAFT)__|ar-pipeline-stealth|<(?:next_draft|ar_next_draft|ar_audit|pipeline_audit)\b/i.test(str);
}

function scrubPipelineTagsInThinkingChunk(chunk) {
    if (!chunk || !hasPipelineMarkerMention(chunk)) return chunk;
    return chunk
        .replace(/<details\b[^>]*>\s*<summary\b[^>]*>\s*(__AR_AUDIT__|__AR_NEXT_DRAFT__)\s*<\/summary\s*>/gi, '[$1]')
        .replace(/<\/details\s*>/gi, '[/details]')
        .replace(/<\/?(?:next_draft|ar_next_draft|ar_audit|pipeline_audit)\b[^>]*>/gi, '[pipeline_tag]');
}

/**
 * Neutralize stray mentions/quotes of __AR_AUDIT__ / __AR_NEXT_DRAFT__ inside:
 * 1) Single-line backtick quotes or mid-line prose planning notes (e.g. "第三步输出 `<details...>`")
 * 2) Raw XML thinking chains (<thinking>...</thinking>, <think>...</think>, <judgment>...</judgment>, etc.)
 * 3) Preset-converted CoT <details> containers (e.g. 双马尾 JUDGMENT <details class="cot"><summary>...JUDGMENT...</summary>...</details>)
 *    while keeping outer CoT <details> 100% tag-balanced so formal story prose is NEVER swallowed!
 */
export function neutralizeThinkingPipelineMentions(rawInput) {
    let text = String(rawInput ?? '');
    if (!text || !hasPipelineMarkerMention(text)) return text;

    // Step 1: Neutralize inline / mid-line mentions where <details...><summary>__AR_...__</summary>
    // is preceded on the same line by non-whitespace, non-'>' characters (such as backticks, list bullets, quotes, or Chinese/English words).
    text = text.replace(
        /(^|\n)([^\n]*?[^\s>\n][ \t]*)<details\b[^>]*>\s*<summary\b[^>]*>\s*(__AR_AUDIT__|__AR_NEXT_DRAFT__)\s*<\/summary\s*>([^\n]*)/gi,
        (_full, prefixNl, before, marker, after) => {
            const cleanedAfter = after.replace(/<\/details\s*>/i, '[/details]');
            return `${prefixNl}${before}[${marker}]${cleanedAfter}`;
        },
    );
    text = text.replace(
        /(^|\n)([^\n]*?[^\s>\n][ \t]*)<(next_draft|ar_next_draft|ar_audit|pipeline_audit)\b[^>]*>([^\n]*)/gi,
        (_full, prefixNl, before, tag, after) => {
            const closeRe = new RegExp(`<\\/${tag}\\s*>`, 'i');
            return `${prefixNl}${before}[${tag}]${after.replace(closeRe, `[/${tag}]`)}`;
        },
    );

    // Step 2: Neutralize any standalone-line pipeline tags inside closed XML thinking blocks (<thinking>...</thinking>, etc.)
    const closedThinkRe = new RegExp(`<(${THINK_TAG_NAMES})\\b([^>]*)>([\\s\\S]*?)<\\/\\1\\s*>`, 'gi');
    text = text.replace(closedThinkRe, (full, tag, attrs, inner) => {
        if (!hasPipelineMarkerMention(inner)) return full;
        return `<${tag}${attrs}>${scrubPipelineTagsInThinkingChunk(inner)}</${tag}>`;
    });

    // Step 2b: Handle unclosed leading thinking tag if generation truncated/errored mid-thinking (or forgot </thinking> before <content>)
    const openThinkRe = new RegExp(`<(${THINK_TAG_NAMES})\\b([^>]*)>([\\s\\S]*)$`, 'i');
    const openMatch = openThinkRe.exec(text);
    if (openMatch && !new RegExp(`<\\/${openMatch[1]}\\s*>`, 'i').test(openMatch[3]) && hasPipelineMarkerMention(openMatch[3])) {
        const head = text.slice(0, openMatch.index);
        const tagOpen = `<${openMatch[1]}${openMatch[2]}>`;
        const contentSplit = openMatch[3].search(/<content\b/i);
        if (contentSplit === -1) {
            text = head + tagOpen + scrubPipelineTagsInThinkingChunk(openMatch[3]);
        } else {
            text = head + tagOpen
                + scrubPipelineTagsInThinkingChunk(openMatch[3].slice(0, contentSplit))
                + openMatch[3].slice(contentSplit);
        }
    }

    // Step 3: Neutralize pipeline <details> headers illegally nested inside an open non-pipeline <details>
    // (such as 双马尾 5.6.7's permanent AI_OUTPUT regex converting <thinking> into <details><summary>JUDGMENT</summary>...</details>).
    const tokenRe = /<details\b[^>]*>(?:\s*<summary\b[^>]*>([\s\S]*?)<\/summary\s*>)?|<\/details\s*>/gi;
    const tokens = [];
    let tok;
    while ((tok = tokenRe.exec(text)) !== null) {
        const raw = tok[0];
        const isClose = raw.startsWith('</');
        const summary = isClose ? '' : String(tok[1] ?? '').trim();
        const isPipeline = !isClose && (summary === AUDIT_MARKER || summary === NEXT_DRAFT_MARKER);
        tokens.push({
            index: tok.index,
            end: tok.index + raw.length,
            raw,
            isClose,
            isPipeline,
            summary,
        });
    }

    if (tokens.length >= 2) {
        const edits = [];
        let nonPipelineDepth = 0;
        for (let i = 0; i < tokens.length; i++) {
            const t = tokens[i];
            if (!t.isClose) {
                if (!t.isPipeline) {
                    nonPipelineDepth += 1;
                } else if (nonPipelineDepth > 0) {
                    // This pipeline <details> is nested INSIDE an open non-pipeline <details> (e.g. JUDGMENT)!
                    // Count consecutive/available closes before the next top-level open to see if the model also wrote a matching </details> for this quote.
                    let closesBeforeNextOpen = 0;
                    let firstCloseTok = null;
                    for (let j = i + 1; j < tokens.length; j++) {
                        if (tokens[j].isClose) {
                            closesBeforeNextOpen += 1;
                            if (!firstCloseTok) firstCloseTok = tokens[j];
                        } else {
                            break;
                        }
                    }
                    edits.push({ start: t.index, end: t.end, replacement: `[${t.summary}]` });
                    if (closesBeforeNextOpen >= nonPipelineDepth + 1 && firstCloseTok) {
                        edits.push({ start: firstCloseTok.index, end: firstCloseTok.end, replacement: '[/details]' });
                        // Advance past firstCloseTok so nonPipelineDepth stays accurate
                        const closeIdx = tokens.indexOf(firstCloseTok);
                        if (closeIdx === i + 1) i = closeIdx;
                    }
                }
            } else if (nonPipelineDepth > 0) {
                nonPipelineDepth -= 1;
            }
        }
        if (edits.length) {
            edits.sort((a, b) => b.start - a.start);
            for (const e of edits) {
                text = text.slice(0, e.start) + e.replacement + text.slice(e.end);
            }
        }
    }

    return text;
}

/**
 * Measure approximate character count of visible formal story prose
 * (excluding <thinking> blocks, <details> blocks like JUDGMENT/stealth, and HTML tags).
 */
export function measureVisibleStoryProse(input) {
    let s = String(input ?? '');
    if (!s) return 0;
    const closedThinkRe = new RegExp(`<(${THINK_TAG_NAMES})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`, 'gi');
    s = s.replace(closedThinkRe, '');
    const openThinkRe = new RegExp(`<(${THINK_TAG_NAMES})\\b[^>]*>[\\s\\S]*$`, 'i');
    if (!/<content\b/i.test(s)) {
        s = s.replace(openThinkRe, '');
    }
    // Strip balanced <details>...</details> blocks (such as JUDGMENT CoT or status folds)
    let prev;
    do {
        prev = s;
        s = s.replace(/<details\b[^>]*>(?:(?!<details\b)[\s\S])*?<\/details\s*>/gi, '');
    } while (s !== prev);
    s = s.replace(/<[^>]+>/g, '').replace(/\s+/g, '');
    return s.length;
}

/**
 * Extract balanced <details>...<summary>MARKER</summary>...</details> blocks
 * with duplicate-header recovery so an unclosed orphan header never swallows formal prose.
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
    const sameMarkerAtPosRegex = new RegExp(
        `^<details\\b[^>]*>\\s*<summary\\b[^>]*>\\s*${marker}\\s*<\\/summary\\s*>`,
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
        let supersededByLaterSameMarker = false;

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
                // If we encounter ANOTHER identical pipeline marker header while the earlier one was still open,
                // the earlier one was an unclosed orphan mention! Strip only the earlier broken header and jump to the real one!
                if (sameMarkerAtPosRegex.test(text.slice(token.index))) {
                    supersededByLaterSameMarker = true;
                    break;
                }
                depth += 1;
            }
        }

        if (supersededByLaterSameMarker) {
            text = text.slice(0, blockStart) + text.slice(contentStart);
            searchFrom = blockStart;
            continue;
        }

        // Guard against unclosed top blocks swallowing the entire message prose:
        if (!closed && requireClosed) {
            text = text.slice(0, blockStart) + text.slice(contentStart);
            searchFrom = blockStart;
            continue;
        }

        // Extra guard for unclosed NEXT_DRAFT_MARKER placed prematurely before </content> or </thinking>:
        if (!closed && marker === NEXT_DRAFT_MARKER) {
            const innerSlice = text.slice(contentStart, contentEnd);
            if (/<\/(?:content|thinking|think|thought|judgment)\s*>/i.test(innerSlice)
                && measureVisibleStoryProse(text.slice(0, blockStart)) < 40) {
                text = text.slice(0, blockStart) + text.slice(contentStart);
                searchFrom = blockStart;
                continue;
            }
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
        // Match ONLY the LAST unclosed tail tag so an earlier stray mention cannot swallow formal prose
        const allOpenRe = new RegExp(`<(?:${alternation})\\b[^>]*>`, 'gi');
        let lastOpen = null;
        let m;
        while ((m = allOpenRe.exec(text)) !== null) {
            lastOpen = m;
        }
        if (lastOpen) {
            const tailInner = text.slice(lastOpen.index + lastOpen[0].length);
            if (!/<\/(?:content|thinking|think|thought|judgment)\s*>/i.test(tailInner)) {
                found = true;
                truncated = true;
                if (tailInner.trim()) extracted.push(tailInner.trim());
                text = text.slice(0, lastOpen.index);
            }
        }
    }
    return { text, content: extracted.join('\n\n').trim(), found, truncated };
}

/**
 * Strip stray <pre>...</pre> / <prex>...</prex> meta-critique blocks emitted during manual single-floor rewrites.
 */
export function stripManualCritiquePreBlocks(input) {
    let text = String(input ?? '');
    const extractedCritique = [];
    text = text.replace(/^\s*<(prex?)\b[^>]*>([\s\S]*?)<\/\1\s*>\s*/i, (full, _tag, inner) => {
        const rest = text.slice(full.length).trim();
        if (!rest) return full;
        extractedCritique.push(inner.trim());
        return '';
    });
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
 * the stealth block (leaving outer cleanText empty OR leaving only a thinking chain with zero prose).
 */
function rescueSwallowedProse({ rawText, cleanText, audit, nextDraft }) {
    const visibleProse = measureVisibleStoryProse(cleanText);
    if (visibleProse >= 30 || String(rawText ?? '').trim().length < 20) {
        return { cleanText, audit, nextDraft, rescued: false };
    }

    const prefixThinking = cleanText.trim();
    const joinWithPrefix = prose => (prefixThinking ? `${prefixThinking}\n\n${prose}` : prose);

    if (nextDraft) {
        const splitMarker = /(?:\n|^)\s*(?:【?\s*预测下轮(?:用户|玩家)?动向\s*】?|【?\s*下轮预测\s*】?)/;
        const markerMatch = splitMarker.exec(nextDraft);
        if (markerMatch && markerMatch.index >= 40) {
            const rescuedProse = nextDraft.slice(0, markerMatch.index).trim();
            const remainingDraft = nextDraft.slice(markerMatch.index).trim();
            return { cleanText: joinWithPrefix(rescuedProse), audit, nextDraft: remainingDraft, rescued: true };
        }
        if (!prefixThinking) {
            const unwrapped = nextDraft
                .replace(/^\s*【?\s*预测下轮[^】\n]*】?[：:]?[^\n]*\n+/i, '')
                .replace(/^\s*【?\s*下轮正文初稿\s*】?[：:]?\s*/i, '')
                .trim();
            if (unwrapped) {
                return { cleanText: unwrapped, audit, nextDraft: '', rescued: true };
            }
        }
    }

    if (audit && !prefixThinking) {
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
 * Guaranteed non-destructive: immune to CoT/thinking mentions and never wipes formal prose.
 */
export function extractPipelineBlocks(rawText, { isStopped = false } = {}) {
    let working = neutralizeThinkingPipelineMentions(String(rawText ?? ''));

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

    // Apply Ironclad Anti-Swallow Rescue if outer cleanText has no visible story prose (empty or thinking-only)!
    if (!isStopped && measureVisibleStoryProse(cleanText) < 30 && (nextDraft || audit)) {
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
 * Find the offset after any leading <thinking> / <think> / <thought> / <judgment> block
 * (or -1 if currently still inside an unclosed thinking block) so mentions inside CoT
 * never trick live streaming phase detection!
 */
function findPostThinkingOffset(text) {
    const openMatch = /^\s*<(think|thinking|thought|reasoning|reflection|judgment)\b[^>]*>/i.exec(text);
    if (!openMatch) return 0;
    const tag = openMatch[1];
    const closeRe = new RegExp(`<\\/${tag}\\s*>`, 'ig');
    closeRe.lastIndex = openMatch[0].length;
    const closeMatch = closeRe.exec(text);
    if (!closeMatch) return -1; // Still streaming inside <thinking>!
    return closeMatch.index + closeMatch[0].length;
}

/**
 * Ultra-lightweight streaming phase check (CoT-aware + 750-char unclosed-audit safety valve).
 */
export function detectStreamingPhase(rawText) {
    const text = String(rawText ?? '');
    if (!text) return 'waiting';

    const postThinkOffset = findPostThinkingOffset(text);
    if (postThinkOffset === -1) {
        return 'prose'; // Currently streaming native thinking chain
    }

    const body = postThinkOffset > 0 ? text.slice(postThinkOffset) : text;

    // Only recognize __AR_NEXT_DRAFT__ when it starts as a real block after some formal prose
    const lastDraftIdx = body.lastIndexOf(NEXT_DRAFT_MARKER);
    if (lastDraftIdx > 60 || body.includes('<next_draft') || body.includes('<ar_next_draft')) {
        const lineStart = body.lastIndexOf('\n', lastDraftIdx);
        const prefix = body.slice(lineStart + 1, lastDraftIdx);
        if (/<details\b/i.test(prefix) || body.includes('<next_draft') || body.includes('<ar_next_draft')) {
            return 'draft';
        }
    }

    const auditIdx = body.indexOf(AUDIT_MARKER);
    if (auditIdx !== -1 && auditIdx < 160) {
        const closeIdx = body.indexOf('</details>', auditIdx);
        if (closeIdx === -1) {
            return body.length < 750 ? 'audit' : 'prose_unclosed_audit';
        }
        for (let i = closeIdx + 10; i < body.length; i++) {
            if (body.charCodeAt(i) > 32) return 'prose';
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
    return '字数硬性要求不少于 **1500～2200 字**（充实长文成稿体量），必须按正式正文的细腻标准完整展开场景互动、神态动作、多轮自然台词与具体心理活动，**严禁偷懒缩写成几百字的剧情梗概、摘要或大纲**';
}

/**
 * Adapt serial-mode feedback entries for single-pass pipeline execution.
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
 * Wrap manual single-floor rewrite ("单楼重修") feedback.
 */
export function wrapManualRewriteFeedback(rawFeedback, { primeNextDraft = false, hasMvu = false, draftWordCount = '1500' } = {}) {
    const cleanedRules = adaptFeedbackForPipeline(rawFeedback);
    const tail = primeNextDraft ? buildManualPipelineTail({ hasMvu, draftWordCount }) : '';
    return `【单楼同剧情精修指令】
请对紧邻的上一条助手回复（即当前楼层原稿）进行**精修重写**：
1. **玩家设定主权最高（严禁逆反世界书与预设）**：上下文中的**角色卡人设、已激活的世界书（World Info）条目、以及当前写作预设的文风/尺度/排版要求**拥有最高创作主权！下方的 \`<rewrite_feedback_rules>\` 仅用于剔除“设定未要求、纯属模型偷懒产生的 AI 机械套话”。凡是角色卡、世界书或预设明确设定或鼓励的内容（例如：特定的痴迷/倒贴/高欲望发情设定、慢镜头动作分解文风、特定状态栏等），必须 100% 忠实保留并写得更有张力，绝不可用通用审稿规则去压制玩家自己的设定！（仅【本轮即时修改意见】可临时覆盖）
2. **保留原稿核心剧情骨架**：除非【本轮即时修改意见】明确要求改走向，否则保留原稿已发生的核心事件、互动结果与场景推进，不要推倒重编无关剧情。
3. **输出格式铁律（严禁裸露分析框 & 防标签污染思维链）**：
   - 若当前模型或预设自带思维链（如 \`<thinking>\`），直接在原有思维链内简短构思（严禁在思维链内提前默写全文，也严禁在思维链内打出 \`<details>\` 或 \`${AUDIT_MARKER}\` / \`${NEXT_DRAFT_MARKER}\` 标签字样！）；若无自带思维链且需做简短剖析，必须包裹在 \`<details class="ar-pipeline-stealth"><summary>${AUDIT_MARKER}</summary>（250字以内找病灶）</details>\` 中，**严禁使用 \`<pre>\` 标签裸露审稿分析**！
   - 随后直接输出精修后的**本轮完整新正文**（原预设要求的状态栏、数据库 \`<tableEdit>\` 填表块或变量块正常紧跟在本轮新正文末尾）。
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
 * Detect whether the active preset already enforces a CoT / Thinking block (e.g. 双马尾 <thinking> / JUDGMENT prefill).
 * When true, folding input-alignment into the existing CoT eliminates double-thinking timeouts and tag collisions!
 */
export function detectThinkingPreset(messages) {
    if (!Array.isArray(messages)) return false;
    for (let i = Math.max(0, messages.length - 8); i < messages.length; i++) {
        const msg = messages[i];
        const content = typeof msg?.content === 'string' ? msg.content : '';
        if (msg?.role === 'assistant' && /<(?:think|thinking|thought|reasoning|judgment)\b/i.test(content)) {
            return true;
        }
        if (/<(?:thinking|thought|judgment)>|<\/(?:thinking|thought|judgment)>/i.test(content)) {
            return true;
        }
    }
    return false;
}

/**
 * Build the single-request pipeline directive.
 */
export function buildPipelineDirective({
    prevDraft = '',
    prevTruncated = false,
    feedback = '',
    includeAudit = true,
    hasUserMessage = true,
    hasMvu = false,
    usesContentTag = false,
    usesThinkingTag = false,
    draftWordCount = '1500',
} = {}) {
    const adaptedFeedback = adaptFeedbackForPipeline(feedback);
    const lengthSpec = buildDraftLengthSpec(draftWordCount);
    const hasDraft = Boolean(prevDraft && prevDraft.trim());
    const sovereigntyLaw = `【创作主权优先级铁律（防左右脑互搏）】
1. **内容与文风主权**：\`用户最新输入 / 本轮即时修改意见\` ＞ \`角色卡人设 & 已触发的世界书（World Info）设定 & 当前写作预设的文风/描写要求\` ＞ \`通用审稿规则（<rewrite_feedback_rules>）\`。
2. **冲突自动礼让**：\`<rewrite_feedback_rules>\` 仅用于修正“设定未要求却由模型惯性冒出的 AI 套话与逻辑硬伤”。**若角色卡、世界书或写作预设本身就明确要求了某种特质或写法**（例如：设定本就是无条件迷恋/媚 {{user}}、高欲望/发情体质、特定的慢镜头分解动作描写或固定段落结构），**必须 100% 服从角色卡、世界书与写作预设并将其写得更生动到位**，此时 \`<rewrite_feedback_rules>\` 中与之冲突的限制自动失效，绝不可逆反或冲淡玩家的设定！`;

    const cotGuardRule = `\n- 【思维链精简与标签隔离铁律（极重要）】：若当前模型或预设启用了思维链（如 \`<thinking>\`），思维链内**只做简明扼要的要点构思（切勿在思维链里提前默写全文草稿，把字数预算与时间留给正式正文，防止长文超时 503 或截断）**；且**绝对禁止在思维链内部写出任何 \`<details>\` 标签或 \`${AUDIT_MARKER}\`、\`${NEXT_DRAFT_MARKER}\` 字样**（思维链内提及请一律用中文简称“预演部分”）！`;
    const isolationRule = `\n- 【数据库剧情推进 / 填表 / 变量绝对隔离】：本轮正式正文的变量更新块（如 \`<UpdateVariable>\` / \`<JSONPatch>\`）、数据库填表块（如 \`<tableEdit>\`）或剧情推进标签，必须紧贴在**本轮正式正文末尾**（即下轮预演块之前）输出，只记录本轮已发生的剧情；**严禁**在下轮预演块（\`${NEXT_DRAFT_MARKER}\`）内部编写任何变量修改或数据库填表标签！`;
    const contentTagHint = usesContentTag
        ? `\n- 【预设 \`<content>\` 标签兼容说明】：若当前预设要求将正文包裹在 \`<content>...</content>\` 内，请将**本轮正式正文**正常放入 \`<content>...</content>\` 中，并在 \`</content>\` **闭合之后**（以及本轮状态栏/填表块结束后）另起新行顶格输出预演隐藏块！`
        : '';

    if (hasDraft) {
        const useSeparateAuditBlock = includeAudit && !usesThinkingTag;
        const auditStep = useSeparateAuditBlock
            ? `### 第一阶段：输入对齐与设定核对（隐藏块，必须顶格单独成行并闭合 \`</details>\`！）
先单独成行输出 \`<details class="ar-pipeline-stealth"><summary>${AUDIT_MARKER}</summary>\`，在内部用 **180～300 字**快速核对后，**必须立即输出 \`</details>\` 闭合隐藏块**：
1. **核对真实输入与设定主权**：将${hasUserMessage ? '用户的最新真实输入（及上下文中的世界书/数据库剧情推进指令）' : '最新上下文、世界书与数据库剧情推进指令'}与下方 \`<predicted_draft>\` 比对：
   - **走向吻合**：以 \`<predicted_draft>\` 为底稿，在**完全忠于角色卡、世界书与写作预设要求**的前提下，按 \`<rewrite_feedback_rules>\` 剔除违背设定的 AI 套话、僵硬衔接或空泛复读；
   - **局部偏差**：保留初稿中符合设定的氛围与细节，按用户真实言行与世界书设定重排互动；
   - **完全偏离 / 突发转折**：**果断作废 \`<predicted_draft>\` 中的冲突情节，严禁残留任何未发生的动作、台词或既成事实**，完全按用户真实输入与当前世界书/预设重新构思！
2. 用一两句话明确本轮打磨落点，随即**闭合 \`</details>\`**。

### 第二阶段：输出修订后的本轮正式正文（直接展示给读者）
紧接在 \`</details>\` 之后换行，输出完全忠于当前角色卡、世界书与写作预设的**本轮完整正式正文**。`
            : `### 第一阶段：对照真实输入修订并输出本轮正式正文（直接展示给读者）
${usesThinkingTag && includeAudit ? '（请在预设原有的思维链中顺带用两三句话快速核对玩家真实输入/数据库剧情推进与下方 `<predicted_draft>` 的偏差，无需额外输出审稿 `<details>` 块！）\n' : ''}在**100% 忠于当前角色卡、世界书与写作预设文风**的前提下，对照${hasUserMessage ? '用户的最新真实输入（及上下文中的数据库剧情推进指令）' : '最新上下文与剧情推进指令'}与 \`<rewrite_feedback_rules>\` 审视修订下方 \`<predicted_draft>\`（走向吻合则深度去 AI 味打磨；局部偏差则重排互动；若用户或剧情推进改变了走向则**果断作废冲突初稿、严禁残留未发生事实**），按预设原格式输出**本轮完整正式正文**。`;

        const nextStepTitle = useSeparateAuditBlock ? '第三阶段' : '第二阶段';
        const truncatedNote = prevTruncated
            ? '\n（注：这份预演初稿末尾曾因长度限制未完全收尾，后半段剧情请按当前设定自然延展。）'
            : '';

        return `<pipeline_rewrite_directive>
【流水线审稿修订与下轮预演协议】
${sovereigntyLaw}

注意：历史记录中的上一轮角色回复已定稿，切勿重复上一轮已发生的内容。下方 \`<predicted_draft>\` 是上一轮预先为**本轮**起草的初稿。请在**同一次回复**中按顺序完成以下阶段：

${auditStep}
- 行文自然连贯，绝不在正文中提及“初稿”“预测”“修订”等元信息。${cotGuardRule}${contentTagHint}

### ${nextStepTitle}：后台预演下一轮初稿（必写隐藏块，必须另起新行顶格输出）
在本轮正式正文（及本轮状态栏/填表块）完全结束后，**必须另起新行顶格**输出 \`<details class="ar-pipeline-stealth"><summary>${NEXT_DRAFT_MARKER}</summary>\`，**严格顺应当前角色卡、已触发世界书与写作预设的风格设定**预演**下一轮**内容，最后闭合 \`</details>\`：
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
**100% 遵循当前角色卡、已激活的世界书与写作预设要求**（并参考 \`<rewrite_feedback_rules>\` 避开与设定无关的 AI 陈词滥调），**直接输出本轮完整正式正文**（若预设要求思维链、状态栏或数据库填表/变量块，按预设原格式正常输出）。${cotGuardRule}${contentTagHint}

### 第二阶段：后台预演下一轮初稿（必写隐藏块，必须另起新行顶格输出）
在本轮正式正文（及本轮状态栏/填表块）完全结束后，**必须另起新行顶格**输出 \`<details class="ar-pipeline-stealth"><summary>${NEXT_DRAFT_MARKER}</summary>\`，**严格按照当前角色卡、世界书与写作预设的风格设定**预演**下一轮**初稿，最后闭合 \`</details>\`：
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
    return `\n4. **无缝衔接下轮预演**：在本轮精修新正文完全结束后，请另起新行顶格输出 \`<details class="ar-pipeline-stealth"><summary>${NEXT_DRAFT_MARKER}</summary>\`，按新正文结尾走向预演下一轮初稿（含一行 \`【预测下轮用户动向】：……\` 与完整的 \`【下轮正文初稿】：……\`，要求${lengthSpec}${hasMvu ? '，严禁在预演块内写任何变量更新或填表标签' : ''}），最后闭合 \`</details>\`。`;
}

/**
 * Consume MAIN_TURN_SENTINEL from assembled Chat Completion messages (works with or without squash_system_messages).
 * Returns true ONLY if the sentinel was present (proving this is the real main story turn and NOT a generateRaw plugin sub-request!).
 */
export function consumeMainTurnSentinel(messages) {
    if (!Array.isArray(messages) || !messages.length) return false;
    let found = false;
    for (let i = messages.length - 1; i >= 0; i--) {
        const content = messages[i]?.content;
        if (typeof content === 'string' && content.includes(MAIN_TURN_SENTINEL)) {
            found = true;
            const cleaned = content
                .replace(MAIN_TURN_SENTINEL, '')
                .replace(/\n{3,}/g, '\n\n')
                .trim();
            if (!cleaned) {
                messages.splice(i, 1);
            } else {
                messages[i].content = cleaned;
            }
        }
    }
    return found;
}

/**
 * Inject directive directly into the assembled Chat Completion messages array right before
 * any trailing assistant prefill. Automatically detects <content> and <thinking> presets!
 */
export function injectIntoChatCompletionMessages(messages, directiveOpts) {
    if (!Array.isArray(messages) || !messages.length) return false;
    const usesContentTag = detectContentTagPreset(messages);
    const usesThinkingTag = detectThinkingPreset(messages);
    const directive = buildPipelineDirective({ ...directiveOpts, usesContentTag, usesThinkingTag });

    for (let i = messages.length - 1; i >= 0; i--) {
        if (typeof messages[i]?.content === 'string' && messages[i].content.includes('<pipeline_rewrite_directive>')) {
            messages.splice(i, 1);
        }
    }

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
 * Arm lightweight main-turn sentinel in extensionPrompts so CHAT_COMPLETION_PROMPT_READY
 * can distinguish SillyTavern's real main story turn from generateRaw() plugin sub-requests
 * (such as st-memory-enhancement Database Plot Progression, independent Table Fill, or TavernHelper).
 */
export function armPipelineSentinel(ctx) {
    if (typeof ctx?.setExtensionPrompt === 'function') {
        ctx.setExtensionPrompt(
            PIPELINE_SENTINEL_KEY,
            MAIN_TURN_SENTINEL,
            core.extension_prompt_types?.IN_CHAT ?? 1,
            0,
            false,
            core.extension_prompt_roles?.SYSTEM ?? 0,
        );
        return true;
    }
    return false;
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
    for (const key of [PIPELINE_PROMPT_KEY, PIPELINE_SENTINEL_KEY]) {
        if (ctx?.extensionPrompts && Object.hasOwn(ctx.extensionPrompts, key)) {
            delete ctx.extensionPrompts[key];
        }
        if (typeof ctx?.setExtensionPrompt === 'function') {
            try {
                ctx.setExtensionPrompt(
                    key,
                    '',
                    core.extension_prompt_types?.IN_CHAT ?? 1,
                    0,
                    false,
                    core.extension_prompt_roles?.SYSTEM ?? 0,
                );
                if (ctx?.extensionPrompts) delete ctx.extensionPrompts[key];
            } catch { /* Ignore cleanup errors during teardown. */ }
        }
    }
}

/**
 * Detect whether requestData targets a high-thinking model (such as Gemini 2.5/3/4 or Claude Thinking)
 * whose max_tokens / maxOutputTokens budget is shared between thinking tokens and visible output,
 * while excluding DeepSeek official chat endpoints that cap max_tokens at 8192.
 */
function isSharedBudgetThinkingRequest(requestData) {
    if (!requestData || typeof requestData !== 'object') return false;
    const model = String(requestData.model ?? '').toLowerCase();
    if (model.includes('deepseek') && !model.includes('r1') && !model.includes('reasoner')) {
        return false; // Keep 8192 ceiling safe for official DeepSeek V3/flash endpoints
    }
    if (/gemini-(?:2\.5|3|4)|claude-.*thinking/i.test(model)) return true;
    if (requestData.thinking || requestData.thinkingConfig || requestData.thinking_config) return true;
    if (requestData.reasoning_effort && !model.includes('deepseek')) return true;
    return false;
}

/**
 * Boost per-request max_tokens so "(Thinking) + formal prose + next_draft" does not starve or truncate.
 */
export function applyPipelineMaxTokens(requestData, minMaxTokens, draftWordCount = '1500') {
    let floor = Number(minMaxTokens) || 0;
    if (!requestData || typeof requestData !== 'object' || floor <= 0) return;

    if (String(draftWordCount) === '2500' && floor < 8192) {
        floor = 8192;
    }
    // On Gemini 2.5/3/4 & Claude Thinking models, 5000~6000 thinking tokens alone can exhaust a 6144 cap!
    if (floor < 12288 && isSharedBudgetThinkingRequest(requestData)) {
        floor = 12288;
    }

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
    const neutralizedOriginal = neutralizeThinkingPipelineMentions(currentMes);
    const proseBefore = measureVisibleStoryProse(neutralizedOriginal);
    const parsedFromMes = extractPipelineBlocks(currentMes, { isStopped: stopped });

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

    if (!job && !parsedFromMes.hadAudit && !parsedFromMes.hadNextDraft && neutralizedOriginal === currentMes) {
        return null;
    }

    const existing = getPipelineRecord(message, swipeId);
    let finalProse = parsedFromMes.cleanText;

    // Ironclad Prose-Loss Circuit Breaker:
    // If currentMes clearly contained story prose (>= 80 visible prose chars outside CoT/JUDGMENT),
    // NEVER allow finalProse to drop down to < 30 visible prose chars (e.g. thinking-only stub)!
    const proseAfter = measureVisibleStoryProse(finalProse);
    if (proseBefore >= 80 && proseAfter < 30) {
        console.warn('[Auto Rewrite Pipeline] Prose-loss circuit breaker triggered; preserving full formal prose.');
        // Strip only a genuine trailing __AR_NEXT_DRAFT__ after the last 40% of neutralizedOriginal if present
        const lastDraftHeader = /<details\b[^>]*>\s*<summary\b[^>]*>\s*__AR_NEXT_DRAFT__\s*<\/summary\s*>/gi;
        let lastHit = null;
        let m;
        while ((m = lastDraftHeader.exec(neutralizedOriginal)) !== null) {
            lastHit = m;
        }
        if (lastHit && measureVisibleStoryProse(neutralizedOriginal.slice(0, lastHit.index)) >= 80) {
            finalProse = neutralizedOriginal.slice(0, lastHit.index).trim();
        } else {
            finalProse = neutralizedOriginal.trim();
        }
    }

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

    if (rerender && (parsedFromMes.hadAudit || parsedFromMes.hadNextDraft || finalProse !== currentMes)) {
        rerenderCleanedMessage(ctx, mesIndex, message);
    }

    pruneOldPipelineMetadata(ctx, 4);
    return { parsed: parsedFromMes, record, mesIndex, swipeId };
}
