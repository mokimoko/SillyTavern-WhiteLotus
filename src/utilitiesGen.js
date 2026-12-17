// src/utilitiesGen.js
// Shared utilities generation pipeline for White Lotus trackers.
//
// Architecture (session 18 rearchitect):
// - Sep-gen mode: tracker data stored in chat_metadata, displayed via DOM overlays.
//   Never touches msg.mes. Never calls reloadCurrentChat (the root cause of chat wipe).
//   Uses saveChatConditional only for metadata persistence (safe — no reload race).
// - Preset mode: LLM writes tags inline in msg.mes, regex styles them. Unchanged.
//
// All tracker definitions (tags, fallbacks, multiEntry) come from moduleRegistry.js.
// Overlay HTML builders live in trackerRenderers.js.

import {
    eventSource, event_types, chat_metadata, saveChatConditional,
    generateRaw,
} from '../../../../../script.js';
import { getContext } from '../../../../extensions.js';
import { ConnectionManagerRequestService } from '../../../../extensions/shared.js';
import { getSetting, getSettings } from './settings.js';
import { findPrompt } from './presetBridge.js';
import { isTextCompletion } from './textPreset.js';
import { TRACKERS, TRACKER_KEYS, ALL_BRACKET_TAGS, INFRA } from './moduleRegistry.js';
import { buildCombinedOverlay, OVERLAY_CLASS } from './trackerRenderers.js';
import { createLogger } from './debug.js';
import { acquireGenerationLock } from './generationLock.js';

const { log, logWarn, logError } = createLogger('Utilities');

// ============================================================
// Constants
// ============================================================

/** Legacy HTML comment markers — kept for cleaning old messages only */
const TRACKER_BLOCK_RE = /<!--WL_TRACKER_START-->[\s\S]*?<!--WL_TRACKER_END-->/g;

// ============================================================
// Custom Tracker Helpers
// ============================================================

/**
 * Get enabled custom tracker definitions from settings.
 * @returns {object[]} Array of custom tracker defs with valid tag + prompt
 */
function getActiveCustomTrackers() {
    const settings = getSettings();
    return (settings.customTrackers || []).filter(ct => ct.enabled && ct.tag && ct.prompt);
}

/**
 * Get ALL custom tracker defs (enabled or not) — for state management.
 */
function getAllCustomTrackers() {
    const settings = getSettings();
    return settings.customTrackers || [];
}

/** Setting key for a custom tracker: 'custom_{id}' */
function customKey(ct) {
    return `custom_${ct.id}`;
}

function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getEffectiveBracketTagPattern(excludedTag = null) {
    return getEffectiveBracketTags()
        .filter(tag => tag !== excludedTag)
        .map(escapeRegExp)
        .join('|');
}

/**
 * Get all effective tracker keys (built-in + custom).
 * Used everywhere TRACKER_KEYS was used before.
 */
function getEffectiveKeys() {
    return [...TRACKER_KEYS, ...getAllCustomTrackers().map(customKey)];
}

/**
 * Get the tracker definition for a key (built-in or custom).
 * @param {string} key - e.g. 'trackerLotusBoard' or 'custom_abc123'
 * @returns {object|null} Tracker-like definition
 */
function getTrackerDef(key) {
    if (TRACKERS[key]) return TRACKERS[key];
    if (key.startsWith('custom_')) {
        const id = key.slice(7);
        const ct = getAllCustomTrackers().find(c => c.id === id);
        if (ct) return { label: ct.label, bracketTag: ct.tag, multiEntry: ct.multiEntry || false, isCustom: true, ...ct };
    }
    return null;
}

/**
 * Check if a tracker key is active (enabled in settings).
 * Built-in trackers check settings[key], custom trackers check the enabled flag.
 */
function isTrackerActive(key) {
    if (TRACKERS[key]) return !!getSettings()[key];
    if (key.startsWith('custom_')) {
        const id = key.slice(7);
        return getActiveCustomTrackers().some(ct => ct.id === id);
    }
    return false;
}

/**
 * Get all bracket tags (built-in + active custom).
 */
function getEffectiveBracketTags() {
    return [...ALL_BRACKET_TAGS, ...getActiveCustomTrackers().map(ct => ct.tag)];
}

// ============================================================
// State
// ============================================================

/** Latest parsed tracker data, persists across messages.
 *  Keyed by tracker setting key (e.g. 'trackerLotusBoard', 'custom_abc123'). */
let latestTrackerState = Object.fromEntries(TRACKER_KEYS.map(k => [k, null]));

/** Tracks how many messages since last utility gen (for every_n mode) */
let messagesSinceLastGen = 0;

// The run owns its target, cancellation signal and UI lock until it finishes.
let activeRun = null;
let runtimeActive = () => true;
let storyType = 'normal';
let inlineKeys = new Set();

/** Debounce handles for ephemeral overlay rendering during chat hydration. */
let fullOverlayRenderTimer = null;
let incrementalOverlayRenderTimer = null;
const pendingOverlayMessageIds = new Set();

// ============================================================
// Public API
// ============================================================

/**
 * Get the latest tracker state (for injection into context).
 */
export function getLatestTrackerState() {
    return latestTrackerState;
}

/**
 * Reset tracker state (e.g. on chat change).
 */
export function resetTrackerState() {
    cancelScheduledOverlayRenders();
    cancelUtilitiesGen();
    messagesSinceLastGen = 0;
    storyType = 'normal';
    // Load latest state from chat_metadata if available
    loadTrackerStateFromMetadata();

    log('Tracker state reset');
}

/**
 * Manual runs only need an enabled tracker. MESSAGE_RECEIVED gates automatic runs.
 */
export function hasActiveTrackers() {
    const s = getSettings();
    const builtInActive = TRACKER_KEYS.some(key => s[key]);
    const customActive = getActiveCustomTrackers().length > 0;
    return builtInActive || customActive;
}

// ============================================================
// Metadata Storage (Summarizer-style)
// ============================================================

/**
 * Get or initialize the whiteLotus metadata namespace on chat_metadata.
 * @returns {object} The whiteLotus metadata object
 */
function getMetadata() {
    // Use the directly imported chat_metadata (live global reference)
    // rather than getContext().chat_metadata, which may not expose it.
    if (!chat_metadata || typeof chat_metadata !== 'object') {
        log('getMetadata: chat_metadata not available (no active chat?)');
        return null;
    }

    if (!chat_metadata.whiteLotus) {
        chat_metadata.whiteLotus = { trackerHistory: [] };
    }
    if (!chat_metadata.whiteLotus.trackerHistory) {
        chat_metadata.whiteLotus.trackerHistory = [];
    }
    return chat_metadata.whiteLotus;
}

/**
 * Reconstruct a complete state snapshot from swipe-valid history entries.
 * Older versions stored partial entries, so unresolved keys keep walking
 * backward until a value (including an explicit null) is found.
 */
function getAccumulatedTrackerState(beforeMessageIndex = Infinity) {
    const keys = getEffectiveKeys();
    const state = Object.fromEntries(keys.map(key => [key, null]));
    const unresolved = new Set(keys);
    const meta = getMetadata();
    if (!meta || meta.trackerHistory.length === 0) return state;

    const chatLog = getContext().chat;
    const candidates = meta.trackerHistory
        .filter(entry => entry.messageIndex < beforeMessageIndex)
        .sort((a, b) => (b.messageIndex - a.messageIndex) || ((b.timestamp || 0) - (a.timestamp || 0)));

    for (const entry of candidates) {
        const activeSwipeId = chatLog?.[entry.messageIndex]?.swipe_id ?? 0;
        if (!chatLog?.[entry.messageIndex] || (entry.swipeId ?? 0) !== activeSwipeId || !entry.data) continue;

        for (const key of [...unresolved]) {
            if (!Object.prototype.hasOwnProperty.call(entry.data, key)) continue;
            state[key] = entry.data[key] || null;
            unresolved.delete(key);
        }
        if (unresolved.size === 0) break;
    }

    return state;
}

// Read only complete inline tags newer than the latest active snapshot. Bound
// the scan on long chats and never write inline results back into the message.
function resolveState(before = Infinity) {
    const state = getAccumulatedTrackerState(before);
    const inline = new Set();
    const messages = getContext().chat || [];
    const end = Math.min(before, messages.length);
    if (!end || !hasActiveTrackers()) return { state, inline };
    let floor = Math.max(0, end - 50);
    for (const entry of getMetadata()?.trackerHistory || []) {
        const msg = messages[entry.messageIndex];
        if (msg && entry.messageIndex < end && (msg.swipe_id ?? 0) === (entry.swipeId ?? 0)) {
            floor = Math.max(floor, entry.messageIndex + 1);
        }
    }
    const remaining = new Map();
    for (const key of getEffectiveKeys().filter(isTrackerActive)) {
        const def = getTrackerDef(key);
        const tag = escapeRegExp(def.bracketTag);
        const re = new RegExp('\\[' + tag + '(?:\\||\\])[^]*?\\[/' + tag + '\\]', 'gi');
        remaining.set(key, { re, multi: def.multiEntry });
    }
    for (let i = end - 1; i >= floor && remaining.size; i--) {
        const message = messages[i];
        if (!message || message.is_user || message.is_system || !message.mes?.includes('[/')) continue;
        for (const [key, { re, multi }] of remaining) {
            const matches = message.mes.match(re);
            if (!matches) continue;
            state[key] = multi ? matches.join('\n') : matches.at(-1);
            inline.add(key);
            remaining.delete(key);
        }
    }
    return { state, inline };
}

function loadTrackerStateFromMetadata() {
    const { state, inline } = resolveState();
    latestTrackerState = state;
    inlineKeys = inline;
}

function currentTarget(run) {
    const context = getContext();
    return activeRun === run && !run.controller.signal.aborted && runtimeActive()
        && chat_metadata === run.metadata && context.chatId === run.chatId
        && context.chat?.[run.messageIndex] === run.message
        && (run.message.swipe_id ?? 0) === run.swipeId
        && run.message.mes === run.text;
}

async function storeTrackerResult(run, parsed, data, persist) {
    if (!currentTarget(run)) return null;
    const { messageIndex, swipeId } = run;
    const meta = getMetadata();
    if (!meta) return null;
    if (!parsed || !Object.values(parsed).some(Boolean)) {
        log('storeTrackerResult: no parsed data to store');
        return null;
    }

    // Replace existing entry for this messageIndex+swipeId (don't accumulate across swipes)
    meta.trackerHistory = meta.trackerHistory.filter(
        e => !(e.messageIndex === messageIndex && (e.swipeId ?? 0) === swipeId),
    );

    // Push new entry
    const entry = {
        messageIndex,
        swipeId,
        timestamp: Date.now(),
        data,
    };
    meta.trackerHistory.push(entry);

    latestTrackerState = data;
    inlineKeys = new Set();

    // Trim history if it gets too long (keep last 50 entries)
    if (meta.trackerHistory.length > 50) {
        meta.trackerHistory = meta.trackerHistory.slice(-50);
    }

    // Automatic runs are inside MESSAGE_RECEIVED; ST saves after the event.
    // Manual runs have no enclosing save and persist explicitly here.
    if (persist) {
        try {
            await saveChatConditional();
        } catch (err) {
            logError('Failed to save chat metadata:', err);
            if (currentTarget(run)) toastr.warning('Tracker data is visible but could not be saved.', 'White Lotus');
            return null;
        }
    }
    log(`Stored tracker data for message ${messageIndex} swipe ${swipeId} (${Object.keys(data).length} trackers, history size: ${meta.trackerHistory.length})`);
    return entry;
}

// ============================================================
// DOM Overlay Rendering
// ============================================================

/**
 * Render tracker overlay for a single history entry.
 * Finds the message div by mesid and inserts styled HTML after .mes_text.
 * Only renders if the entry's swipeId matches the message's active swipe.
 *
 * @param {object} entry - A trackerHistory entry { messageIndex, swipeId, timestamp, data }
 */
function renderTrackerOverlay(entry) {
    const $msg = $(`#chat .mes[mesid="${entry.messageIndex}"]`);
    if ($msg.length === 0) return false;

    // Only render for the currently active swipe
    const context = getContext();
    const msg = context.chat?.[entry.messageIndex];
    const activeSwipeId = msg?.swipe_id ?? 0;
    const entrySwipeId = entry.swipeId ?? 0;
    if (entrySwipeId !== activeSwipeId) return false;

    // Skip if overlay already exists for this message
    const existingWrapper = $msg.find(`.${OVERLAY_CLASS}-wrapper[data-wl-tracker-group]`);
    if (existingWrapper.length > 0) return false;

    const html = buildCombinedOverlay(entry.data);
    if (!html) return false;

    $msg.find('.mes_text').after(html);
    return true;
}

/**
 * Render all tracker overlays from history.
 * Called on CHAT_CHANGED / MESSAGE_RENDERED to rebuild ephemeral DOM elements.
 */
function renderAllTrackerOverlays() {
    clearAllOverlays();
    renderMissingTrackerOverlays();
}

/** Render only overlays that are not already present in the current DOM. */
function renderMissingTrackerOverlays() {
    const meta = getMetadata();
    if (!meta || meta.trackerHistory.length === 0) return;

    let rendered = 0;
    for (const entry of meta.trackerHistory) {
        if (renderTrackerOverlay(entry)) rendered++;
    }

    if (rendered > 0) {
        log(`Rendered ${rendered} tracker overlay(s) from history`);
    }
}

/**
 * Remove all tracker overlay DOM elements.
 */
function clearAllOverlays() {
    $(`.${OVERLAY_CLASS}-wrapper[data-wl-tracker-group]`).remove();
}

function renderTrackerOverlayForMessage(messageIndex) {
    const numericId = Number(messageIndex);
    if (!Number.isInteger(numericId)) return false;

    const meta = getMetadata();
    const activeSwipeId = getContext().chat?.[numericId]?.swipe_id ?? 0;
    const entry = meta?.trackerHistory.find(
        item => item.messageIndex === numericId && (item.swipeId ?? 0) === activeSwipeId,
    );
    return entry ? renderTrackerOverlay(entry) : false;
}

function cancelScheduledOverlayRenders() {
    if (fullOverlayRenderTimer !== null) clearTimeout(fullOverlayRenderTimer);
    if (incrementalOverlayRenderTimer !== null) clearTimeout(incrementalOverlayRenderTimer);
    fullOverlayRenderTimer = null;
    incrementalOverlayRenderTimer = null;
    pendingOverlayMessageIds.clear();
}

function scheduleFullOverlayRender(isActiveCheck, delay = 200) {
    cancelScheduledOverlayRenders();
    fullOverlayRenderTimer = setTimeout(() => {
        fullOverlayRenderTimer = null;
        if (isActiveCheck()) renderAllTrackerOverlays();
    }, delay);
}

function scheduleMessageOverlayRender(messageIndex, isActiveCheck, delay = 0) {
    if (fullOverlayRenderTimer !== null) return;
    const numericId = Number(messageIndex);
    if (!Number.isInteger(numericId)) return;
    pendingOverlayMessageIds.add(numericId);
    if (incrementalOverlayRenderTimer !== null) return;
    incrementalOverlayRenderTimer = setTimeout(() => {
        incrementalOverlayRenderTimer = null;
        const messageIds = [...pendingOverlayMessageIds];
        pendingOverlayMessageIds.clear();
        if (!isActiveCheck()) return;
        for (const id of messageIds) renderTrackerOverlayForMessage(id);
    }, delay);
}

// ============================================================
// Prompt Builder
// ============================================================

/**
 * Gather the last N messages from chat for context.
 * @param {number} depth - How many message pairs to include
 * @returns {string} Formatted recent conversation
 */
function getRecentMessages(depth = 3) {
    const context = getContext();
    const chatLog = context.chat;
    if (!chatLog || chatLog.length === 0) return '';

    const count = Math.min(depth * 2, chatLog.length);
    const recent = chatLog.slice(-count);

    return recent.map(msg => {
        if (msg.is_system) return '';
        const name = msg.is_user ? (context.name1 || 'User') : (context.name2 || 'Character');
        // Strip legacy tracker blocks if present in older messages
        const cleanMes = (msg.mes || '').replace(TRACKER_BLOCK_RE, '').trim();
        return `${name}: ${cleanMes}`;
    }).filter(Boolean).join('\n\n');
}

/**
 * Build the previous tracker state string for the prompt.
 * Iterates all trackers from the registry.
 */
function getPreviousStateString(state) {
    const parts = [];
    for (const key of getEffectiveKeys()) {
        if (state[key] && isTrackerActive(key)) {
            parts.push('Previous ' + getTrackerDef(key).label + ' state:\n' + state[key]);
        }
    }
    return parts.join('\n\n');
}

// Preset Prompt Helpers
// ============================================================

/**
 * Get tracker prompt content — pulls from the preset first, falls back to registry.
 * Replaces {{char}} and {{user}} macros with actual names.
 * @param {string} settingKey - e.g. 'trackerLotusBoard'
 * @param {string} charName
 * @param {string} userName
 * @returns {string} Prompt content with macros resolved
 */
function getTrackerPromptContent(settingKey, charName, userName) {
    const tracker = TRACKERS[settingKey];
    if (!tracker) return '';

    let content = null;

    // Try preset prompt (single source of truth)
    const prompt = findPrompt(tracker.promptId);
    if (prompt?.content) {
        content = prompt.content;
        log(`Using preset prompt for ${settingKey}`);
    }

    if (!content) {
        logWarn(`Preset prompt not found for ${settingKey} (${tracker.promptId}) — skipping tracker`);
        return '';
    }

    return content
        .replace(/\{\{char\}\}/gi, charName)
        .replace(/\{\{user\}\}/gi, userName);
}

/**
 * Build the full generateRaw prompt.
 * Pulls tracker instructions from the preset prompts (single source of truth).
 * Only includes instructions for active tracker modules.
 *
 * Structure (kept minimal to avoid confusing small models):
 *   1. Role + conversation context
 *   2. Tracker instructions (what to output)
 *   3. Previous state (if any)
 *   4. Output rules
 */
function buildUtilityPrompt(previous) {
    const settings = getSettings();
    const context = getContext();
    const charName = context.name2 || 'Character';
    const userName = context.name1 || 'User';

    const recentChat = getRecentMessages(settings.utilityScanDepth || 2);
    const previousState = getPreviousStateString(previous);

    // Build the allowlist of tags valid for THIS response (only active trackers)
    const activeBuiltInTags = TRACKER_KEYS
        .filter(k => settings[k])
        .map(k => TRACKERS[k].bracketTag);
    const activeCustomTags = getActiveCustomTrackers().map(ct => ct.tag);
    const allActiveTags = [...activeBuiltInTags, ...activeCustomTags];
    const tagList = allActiveTags.map(t => `[${t}]`).join(', ');

    // ---- Section 1: Role + Context ----
    let prompt = `You are a data extraction system. Read the following roleplay conversation and output ONLY structured tracker data. Do not write narrative, dialogue, or commentary.

<conversation>
${recentChat}
</conversation>

`;

    // ---- Section 2: Tracker Instructions ----
    prompt += `<trackers>
`;

    // Include shared format rules only when built-in trackers are active
    const hasActiveBuiltIn = TRACKER_KEYS.some(k => settings[k]);
    if (hasActiveBuiltIn) {
        const rulesId = INFRA.trackerFormatRulesId;
        if (rulesId) {
            const rulesPrompt = findPrompt(rulesId);
            if (rulesPrompt?.content) {
                const rulesContent = rulesPrompt.content
                    .replace(/^- (?:Placement:|Place tracker blocks)[^\n]*\n?/gm, '')
                    .replace(/\{\{\/\/.*?\}\}/g, '')
                    .replace(/\{\{trim\}\}/gi, '')
                    .trim();
                if (rulesContent) {
                    prompt += rulesContent + '\n\n';
                }
            }
        }

        // Built-in tracker definitions from preset
        for (const key of TRACKER_KEYS) {
            if (settings[key]) {
                prompt += getTrackerPromptContent(key, charName, userName) + '\n\n';
            }
        }
    }

    // Custom tracker definitions
    for (const ct of getActiveCustomTrackers()) {
        const ctPrompt = ct.prompt
            .replace(/\{\{char\}\}/gi, charName)
            .replace(/\{\{user\}\}/gi, userName);
        prompt += `${ctPrompt}

Output format for this tracker — the wrapper tags MUST appear exactly as shown, each on its own line, with the tracker content between them:
[${ct.tag}]
(content as specified above)
[/${ct.tag}]

`;
    }

    prompt += `</trackers>

`;

    // ---- Section 3: Previous State ----
    if (previousState) {
        prompt += `<previous_state>
${previousState}
</previous_state>

`;
    }

    // ---- Section 4: Output Rules ----
    prompt += `Output ONLY the following tags: ${tagList}
No other text. No narrative. No explanation. Begin:`;

    return prompt;
}

// ============================================================
// Response Parsing
// ============================================================

/**
 * Extract a bracket-tagged section from the response.
 * Matches [TAG|pipe|data]...[/TAG] (pipe-in-tag) or [TAG]content[/TAG] (simple wrapper).
 * Returns the FULL block including tags.
 * Falls back to grabbing from open tag to next section or end-of-string
 * if the response was truncated (no closing tag).
 * @param {string} text - Raw LLM response
 * @param {string} tag - Tag name (e.g. 'LOTUS', 'TEMPORAL')
 * @returns {string|null} Full tagged block, or null if not found
 */
function extractSection(text, tag) {
    const escapedTag = escapeRegExp(tag);
    // Strict match: opening tag through closing tag
    const re = new RegExp(`\\[${escapedTag}[|\\]][\\s\\S]*?\\[/${escapedTag}\\]`, 'i');
    const match = text.match(re);
    if (match) return match[0].trim();

    // Fallback for truncated responses
    const allTags = getEffectiveBracketTagPattern();
    const fallbackRe = new RegExp(`\\[${escapedTag}[|\\]][\\s\\S]*?(?=\\[(?:${allTags})[|\\]]|$)`, 'i');
    const fallbackMatch = text.match(fallbackRe);
    if (fallbackMatch && fallbackMatch[0].trim()) {
        log(`extractSection('${tag}'): used truncation fallback — response may have hit token limit`);
        return fallbackMatch[0].trim();
    }

    return null;
}

/**
 * Extract ALL occurrences of a bracket tag (for multi-entry tags like [RPS|...]).
 * Returns full blocks including tags.
 * @param {string} text - Raw LLM response
 * @param {string} tag - Tag name (e.g. 'RPS')
 * @returns {string[]|null} Array of full block strings, or null if none found
 */
function extractAllSections(text, tag) {
    const escapedTag = escapeRegExp(tag);
    // Strict: with closing tags
    const re = new RegExp(`\\[${escapedTag}[|\\]][\\s\\S]*?\\[/${escapedTag}\\]`, 'gi');
    const matches = [...text.matchAll(re)].map(m => m[0].trim());
    if (matches.length > 0) return matches;

    // Fallback: opening tags only (truncated response)
    const fallbackRe = new RegExp(`\\[${escapedTag}[|\\]][^\\[]*`, 'gi');
    const fallbackMatches = [...text.matchAll(fallbackRe)].map(m => m[0].trim()).filter(Boolean);
    if (fallbackMatches.length > 0) {
        log(`extractAllSections('${tag}'): used truncation fallback`);
        return fallbackMatches;
    }
    return null;
}

/**
 * Parse the full utility gen response into tracker sections.
 * Iterates all trackers from the registry — uses multiEntry flag to choose
 * between single-block and multi-block extraction.
 * @param {string} rawResponse - Raw generateRaw response
 * @returns {object} Parsed sections keyed by tracker setting key
 */
function parseUtilityResponse(rawResponse) {
    const allKeys = getEffectiveKeys();
    const parsed = Object.fromEntries(allKeys.map(k => [k, null]));

    // Built-in trackers — only parse ACTIVE ones, otherwise we'd accept
    // tracker blocks the model produced uninvited (e.g. TEMPORAL appearing
    // when the user only had Status Board + custom enabled).
    for (const [key, tracker] of Object.entries(TRACKERS)) {
        if (!isTrackerActive(key)) continue;
        if (tracker.multiEntry) {
            const lines = extractAllSections(rawResponse, tracker.bracketTag);
            if (lines) parsed[key] = lines.join('\n');
        } else {
            parsed[key] = extractSection(rawResponse, tracker.bracketTag);
        }
    }

    // Custom trackers — extract by their user-defined tag
    for (const ct of getActiveCustomTrackers()) {
        const k = customKey(ct);
        const escapedTag = escapeRegExp(ct.tag);
        if (ct.multiEntry) {
            const lines = extractAllSections(rawResponse, ct.tag);
            if (lines) parsed[k] = lines.join('\n');
        } else {
            // Custom tags: try bracket-style wrapper [TAG]...[/TAG] first
            const re = new RegExp(`\\[${escapedTag}\\]([\\s\\S]*?)\\[/${escapedTag}\\]`, 'i');
            const match = rawResponse.match(re);
            if (match) {
                parsed[k] = match[0].trim();
            } else {
                // Pipe-style fallback: [TAG|content][/TAG]
                // Models often collapse into this shape because every built-in
                // tracker in the prompt uses [TAG|val|val] format.
                const pipeRe = new RegExp(`\\[${escapedTag}\\|[\\s\\S]*?\\]\\s*\\[/${escapedTag}\\]`, 'i');
                const pipeMatch = rawResponse.match(pipeRe);
                if (pipeMatch) {
                    parsed[k] = pipeMatch[0].trim();
                    log(`parseUtilityResponse: custom tracker '${ct.label}' captured pipe-style wrapper`);
                } else {
                    // Fallback 1: missing opening tag — LLM forgot [TAG] but kept [/TAG]
                    const missingOpenRe = new RegExp(`(?:\\[/(?:${getEffectiveBracketTagPattern(ct.tag)})\\]|^)([\\s\\S]*?)\\[/${escapedTag}\\]`, 'i');
                    const om = rawResponse.match(missingOpenRe);
                    if (om && om[1] && om[1].trim()) {
                        parsed[k] = `[${ct.tag}]${om[1].trim()}[/${ct.tag}]`;
                        log(`parseUtilityResponse: custom tracker '${ct.label}' recovered missing opening tag`);
                    } else {
                        // Fallback 2: missing closing tag — opening present, no closer
                        const fallbackRe = new RegExp(`\\[${escapedTag}\\][\\s\\S]*?(?=\\[(?:${getEffectiveBracketTagPattern()})[|\\]]|$)`, 'i');
                        const fm = rawResponse.match(fallbackRe);
                        if (fm && fm[0].trim()) {
                            parsed[k] = fm[0].trim();
                            log(`parseUtilityResponse: custom tracker '${ct.label}' used truncation fallback`);
                        } else {
                            // Fallback 3: mangled opening tag — model merged the tag
                            // with its first content line, e.g. "[SPARK: 25|Flickering"
                            // or "[SPARK 25|...". Capture from the tag name (keeping it,
                            // since the user's content format may start with "TAG:")
                            // to the next known tag or end-of-string, then normalize
                            // into a clean [TAG]...[/TAG] wrapper.
                            const mangledRe = new RegExp(`\\[(${escapedTag}[\\s:|][\\s\\S]*?)(?=\\[(?:${getEffectiveBracketTagPattern()})[|\\]:]|$)`, 'i');
                            const mm = rawResponse.match(mangledRe);
                            if (mm && mm[1] && mm[1].trim()) {
                                const inner = mm[1].trim().replace(/\]+$/, '').trim();
                                parsed[k] = `[${ct.tag}]\n${inner}\n[/${ct.tag}]`;
                                log(`parseUtilityResponse: custom tracker '${ct.label}' recovered mangled opening tag`);
                            }
                        }
                    }
                }
            }
        }
    }

    return parsed;
}

// ============================================================
// Context Injection (CHAT_COMPLETION_PROMPT_READY)
// ============================================================

/**
 * Handle CHAT_COMPLETION_PROMPT_READY for context injection.
 *
 * New architecture (session 18):
 * - Sep-gen mode: No tracker data in msg.mes → nothing to strip.
 *   Inject a formatted natural-language state summary.
 * - Preset mode: Tags are in msg.mes (LLM wrote them) → leave them.
 *   They provide useful continuity for the LLM.
 *   Optionally inject latest state to reinforce current values.
 * - Both modes: Strip legacy <!--WL_TRACKER_START--> blocks if found.
 *
 * @param {object} eventData - { chat: Array, dryRun: boolean }
 */
function onPromptReady(eventData) {
    if (eventData.dryRun) return;

    const chatMessages = eventData.chat;
    if (!Array.isArray(chatMessages)) return;

    // Strip legacy tracker wrapper blocks if any exist from old sessions
    let stripped = 0;
    for (const msg of chatMessages) {
        if (msg.content && typeof msg.content === 'string') {
            TRACKER_BLOCK_RE.lastIndex = 0;
            if (TRACKER_BLOCK_RE.test(msg.content)) {
                msg.content = msg.content.replace(TRACKER_BLOCK_RE, '').trimEnd();
                stripped++;
            }
        }
    }
    if (stripped > 0) {
        log(`Stripped ${stripped} legacy tracker wrapper block(s)`);
    }

    const stateStr = getTrackerContext();

    if (!stateStr) return;

    // Insert before the last user message
    let insertIdx = chatMessages.length;
    for (let i = chatMessages.length - 1; i >= 0; i--) {
        if (chatMessages[i].role === 'user') {
            insertIdx = i;
            break;
        }
    }

    chatMessages.splice(insertIdx, 0, {
        role: 'system',
        content: stateStr,
    });

    log('Injected tracker state into context');
}

/**
 * Build a raw bracket-tag state injection for preset mode.
 * The main LLM generates and reads these tags, so we send them as-is.
 */
function buildRawStateInjection() {
    const parts = [];
    for (const key of getEffectiveKeys()) {
        if (!inlineKeys.has(key) && isTrackerActive(key) && latestTrackerState[key]) parts.push(latestTrackerState[key]);
    }
    if (parts.length === 0) return null;
    return `[Current tracker state — use this to maintain continuity]\n${parts.join('\n')}`;
}

/**
 * Build a natural-language state injection for sep-gen mode.
 * The main LLM doesn't generate tracker tags — it just needs to understand
 * the current scene state in plain language. More token-efficient and model-friendly.
 */
function buildFormattedStateInjection() {
    const parts = [];
    const context = getContext();
    const charName = context.name2 || 'Character';

    // Temporal — scene environment
    const temporal = latestTrackerState.trackerTemporal;
    if (temporal && isTrackerActive('trackerTemporal')) {
        const m = temporal.match(/\[TEMPORAL\|([^|]+)\|([^|]+)\|([^\]]+)\]/i);
        if (m) {
            parts.push(`Time: ${m[1].trim()}, Weather: ${m[2].trim()}, Location: ${m[3].trim()}`);
        }
    }

    // Status Board — per-character status (multiEntry)
    const lotus = latestTrackerState.trackerLotusBoard;
    if (lotus && isTrackerActive('trackerLotusBoard')) {
        const re = /\[LOTUS\|([^|]+?)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([\s\S]*?)\]\s*\[\/LOTUS\]/gi;
        const charParts = [];
        let lm;
        while ((lm = re.exec(lotus)) !== null) {
            const name = lm[1].trim();
            charParts.push(
                `${name} — HP: ${lm[2]}, Hunger: ${lm[3]}, Energy: ${lm[4]}, Hygiene: ${lm[5]}, Arousal: ${lm[6]}. ` +
                `Mood: ${lm[7].trim()}. Location: ${lm[8].trim()}. Attire: ${lm[9].trim()}.`,
            );
        }
        if (charParts.length > 0) {
            parts.push(`Character statuses:\n${charParts.join('\n')}`);
        }
    }

    // Relationships — per-character
    const rps = latestTrackerState.trackerRelationship;
    if (rps && isTrackerActive('trackerRelationship')) {
        const re = /\[RPS\|([^|]+)\|(\d+)\|(\d+)\|(\d+)\|(\d+)\|(\d+)\]/gi;
        const relParts = [];
        let rm;
        while ((rm = re.exec(rps)) !== null) {
            const name = rm[1].trim();
            relParts.push(
                `${name} — Hostility: ${rm[2]}/10, Interest: ${rm[3]}/10, Obligation: ${rm[4]}/10, Trust: ${rm[5]}/10, Attraction: ${rm[6]}/10`,
            );
        }
        if (relParts.length > 0) {
            parts.push(`Relationships with ${charName}:\n${relParts.join('\n')}`);
        }
    }

    // Custom trackers — raw passthrough (we don't know their field structure)
    for (const ct of getActiveCustomTrackers()) {
        const k = customKey(ct);
        if (latestTrackerState[k]) {
            // Strip wrapper tags for a cleaner injection
            let inner = latestTrackerState[k];
            const escapedTag = escapeRegExp(ct.tag);
            const stripRe = new RegExp(`\\[${escapedTag}\\]([\\s\\S]*?)\\[/${escapedTag}\\]`, 'i');
            const sm = inner.match(stripRe);
            if (sm) inner = sm[1].trim();
            parts.push(`${ct.label}: ${inner}`);
        }
    }

    if (parts.length === 0) return null;

    return `[Current scene state — reference for continuity, do not reproduce these tags]\n${parts.join('\n')}`;
}

export function getTrackerContext() {
    if (!hasActiveTrackers()) return null;
    return getSetting('useSeparateGen') ? buildFormattedStateInjection() : buildRawStateInjection();
}

export function refreshTrackerOverlays(active) {
    cancelScheduledOverlayRenders();
    if (active) {
        loadTrackerStateFromMetadata();
        renderAllTrackerOverlays();
    } else {
        cancelUtilitiesGen();
        clearAllOverlays();
    }
}

// ============================================================
// Generation Pipeline
// ============================================================

/**
 * Run the utilities generation pipeline.
 * Called after main generation completes.
 * Includes Summarizer-style safety guards against race conditions.
 */
async function runUtilitiesGen() {
    if (activeRun) {
        log('Skipping — already generating');
        return;
    }

    if (!hasActiveTrackers()) return;

    // Don't run on a fresh chat — wait until the user has sent at least one message.
    // The greeting alone doesn't give trackers enough context to evaluate.
    const context = getContext();
    const chatLog = context.chat;
    if (chatLog && !chatLog.some(m => m.is_user)) {
        log('Skipping — no user messages yet (new chat)');
        return;
    }

    const settings = getSettings();

    // Check auto-run policy
    if (settings.utilityAutoRun === 'manual') {
        return;
    }

    if (settings.utilityAutoRun === 'every_n') {
        messagesSinceLastGen++;
        if (messagesSinceLastGen < (settings.utilityAutoRunInterval || 3)) {
            return;
        }
    }

    // Check if a VerseManager agent run is active
    if (window?.VerseManager?.agents?.isAgentRunActive?.()) {
        log('Skipping — VM agent run active');
        return;
    }

    await executeUtilitiesGen({ persistResult: false });
}

/**
 * Execute the utilities gen (can be called manually or automatically).
 */
export async function executeUtilitiesGen({ persistResult = true } = {}) {
    if (activeRun || !runtimeActive() || !hasActiveTrackers()) return false;
    const context = getContext();
    const messageIndex = context.chat?.findLastIndex(msg => !msg.is_user && !msg.is_system) ?? -1;
    if (messageIndex < 0 || !chat_metadata) {
        if (persistResult) toastr.info('Wait for an assistant reply before running trackers.', 'White Lotus');
        return false;
    }
    const message = context.chat[messageIndex];
    const run = {
        messageIndex, message, swipeId: message.swipe_id ?? 0, text: message.mes,
        chatId: context.chatId, metadata: chat_metadata, controller: new AbortController(),
    };
    activeRun = run;
    messagesSinceLastGen = 0;
    run.release = acquireGenerationLock(cancelUtilitiesGen);
    const settings = getSettings();
    const profileId = settings.utilityConnectionProfile;
    let source = profileId ? 'Saved tracker profile' : 'Current model';
    try {
        const previous = resolveState(messageIndex).state;
        const existing = getMetadata()?.trackerHistory.find(entry =>
            entry.messageIndex === messageIndex && (entry.swipeId ?? 0) === run.swipeId);
        const prompt = buildUtilityPrompt(previous);
        let result;
        if (profileId) {
            const profile = ConnectionManagerRequestService.getProfile?.(profileId);
            if (profile?.name) source = 'Tracker profile “' + profile.name + '”';
            const response = await ConnectionManagerRequestService.sendRequest(
                profileId,
                [{ role: 'user', content: prompt }, { role: 'assistant', content: '[' }],
                settings.utilityMaxTokens || 2000,
                { extractData: true, stream: false, includePreset: false, signal: run.controller.signal },
                { temperature: settings.utilityTemperature ?? 0.7 },
            );
            result = response?.content?.trim();
            if (result && !result.startsWith('[')) result = '[' + result;
        } else {
            result = await generateRaw({
                prompt, instructOverride: !isTextCompletion(), quietToLoud: false,
                systemPrompt: '', responseLength: settings.utilityMaxTokens || 2000, trimNames: true,
            });
        }
        if (!currentTarget(run)) return false;
        if (typeof result !== 'string' || !result.trim()) throw new Error('Empty model response.');
        const first = result.indexOf('[');
        const last = result.lastIndexOf(']');
        const parsed = parseUtilityResponse(first >= 0 && last > first ? result.slice(first, last + 1) : result);
        if (!Object.values(parsed).some(Boolean)) {
            toastr.info('No tracker tags were found. The previous state was kept.', 'White Lotus');
            return false;
        }

        // A rerun may retain missing fields from this exact swipe only.
        const data = Object.fromEntries(getEffectiveKeys().map(key =>
            [key, parsed[key] || existing?.data?.[key] || previous[key] || null]));
        const entry = await storeTrackerResult(run, parsed, data, persistResult);
        if (!entry || !currentTarget(run)) return false;
        $('#chat .mes[mesid="' + messageIndex + '"] .' + OVERLAY_CLASS + '-wrapper[data-wl-tracker-group]').remove();
        renderTrackerOverlay(entry);
        return true;
    } catch (error) {
        if (!currentTarget(run)) return false;
        logError('Tracker request failed:', error);
        const detail = profileId ? ' No other connection was tried.' : '';
        toastr.error(source + ' failed. ' + (error.message || 'Unknown error') + detail,
            'White Lotus', { escapeHtml: true });
        return false;
    } finally {
        finishRun(run);
    }
}

function finishRun(run) {
    if (activeRun !== run) return;
    activeRun = null;
    run.release();
}

export function triggerManualGen() {
    return executeUtilitiesGen();
}

export function cancelUtilitiesGen() {
    const run = activeRun;
    if (!run) return;
    run.controller.abort();
    finishRun(run);
}

export function isUtilitiesGenRunning() {
    return !!activeRun;
}

// ============================================================
// Initialization
// ============================================================

export function initUtilitiesGen(isActiveCheck) {
    runtimeActive = isActiveCheck;
    eventSource.on(event_types.GENERATION_AFTER_COMMANDS, (type, options, dryRun) => {
        if (dryRun || !isActiveCheck() || !hasActiveTrackers()) return;
        storyType = type || 'normal';
        if (storyType === 'swipe' || storyType === 'regenerate') {
            const messages = getContext().chat;
            const last = messages?.at(-1);
            if (last && !last.is_system && !last.is_user) {
                const prior = resolveState(messages.length - 1);
                latestTrackerState = prior.state;
                inlineKeys = prior.inline;
            }
        }
    });
    eventSource.on(event_types.GENERATION_STOPPED, () => {
        if (isActiveCheck() && (storyType === 'swipe' || storyType === 'regenerate')) loadTrackerStateFromMetadata();
    });

    // After main generation completes
    eventSource.on(event_types.MESSAGE_RECEIVED, async (messageId, type) => {
        if (!isActiveCheck()) return;

        const settings = getSettings();

        if (type === 'first_message' || !hasActiveTrackers()) return;
        if (settings.useSeparateGen) {
            // ST awaits this event. Metadata is mutated here and persisted by
            // the normal post-message save after the sidecar completes.
            await runUtilitiesGen();
        } else {
            loadTrackerStateFromMetadata();
        }
    });

    // Rebuild overlays when chat renders (ephemeral DOM elements)
    eventSource.on(event_types.CHAT_CHANGED, () => {
        if (!isActiveCheck()) {
            cancelUtilitiesGen();
            cancelScheduledOverlayRenders();
            messagesSinceLastGen = 0;
            latestTrackerState = {};
            inlineKeys.clear();
            return;
        }
        resetTrackerState();
        scheduleFullOverlayRender(isActiveCheck);
    });

    // Swipe awareness: when user navigates to a different swipe,
    // refresh the overlay and update latestTrackerState for the active swipe.
    if (event_types.MESSAGE_SWIPED) {
        eventSource.on(event_types.MESSAGE_SWIPED, (mesId) => {
            if (!isActiveCheck()) return;

            const numericId = Number(mesId);
            log(`Swipe detected on message ${numericId}`);

            // Clear the overlay for the swiped message
            $(`#chat .mes[mesid="${numericId}"] .${OVERLAY_CLASS}-wrapper[data-wl-tracker-group]`).remove();

            if (activeRun && !currentTarget(activeRun)) cancelUtilitiesGen();
            loadTrackerStateFromMetadata();
            renderTrackerOverlayForMessage(numericId);
        });
    }

    const rendered = event_types.CHARACTER_MESSAGE_RENDERED || event_types.MESSAGE_RENDERED;
    if (rendered) {
        eventSource.on(rendered, (messageIndex) => {
            if (!isActiveCheck() || !chat_metadata?.whiteLotus?.trackerHistory?.length) return;
            scheduleMessageOverlayRender(messageIndex, isActiveCheck);
        });
    }

    // Context injection before sending to main LLM
    eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, (eventData) => {
        if (isTextCompletion() || !isActiveCheck()) return;
        onPromptReady(eventData);
    });

    log('Utilities gen pipeline initialized (rearchitected — metadata + DOM overlay mode)');
}
