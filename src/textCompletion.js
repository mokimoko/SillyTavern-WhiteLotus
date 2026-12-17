// Keep the user's context/instruct templates in charge of story fields, roles and token budgeting.
import {
    eventSource, event_types, extension_prompts, extension_prompt_types as POSITION,
    extension_prompt_roles as ROLE, setExtensionPrompt, substituteParams, chat,
} from '../../../../../script.js';
import { power_user } from '../../../../power-user.js';
import { getTextPreset, isTextCompletion, TEXT_IDS } from './textPreset.js';
import { TOGGLES } from './moduleRegistry.js';
import { getSettings } from './settings.js';
import { applyAllSettings } from './presetBridge.js';
import { getTrackerContext } from './utilitiesGen.js';
import { measureTextPayload } from './payloadCounter.js';
import { createLogger } from './debug.js';

const { logError } = createLogger('Text Completion');
const narrative = new Set(['normal', 'swipe', 'regenerate', 'continue']);
const keys = new Set();
let pending = null;
let revision = 0;

export function clearTextPrompts() {
    revision++;
    pending = null;
    for (const key of keys) delete extension_prompts[key];
    keys.clear();
}

// ST moves depth zero in front of a continued reply. Keep the user wrapper
// around the actual player turn, even if several NPCs have spoken since.
function continuedTurn() {
    let depth = 0;
    for (let i = chat.length - 1; i >= 0; i--) {
        if (chat[i].is_system) continue;
        depth++;
        if (chat[i].is_user) return depth > 1 ? depth : null;
    }
    return null;
}

function buildTextPlan(bundle, type, settings) {
    const continuing = type === 'continue';
    const userDepth = continuing ? continuedTurn() : 1;
    const [ask, answer] = TOGGLES.fixKimiWrangling.promptIds;
    const blocks = [];
    for (const { entry, prompt, section } of bundle.layout) {
        if (!entry.enabled) continue;
        const id = prompt.identifier;
        if (id === TEXT_IDS.random && !settings.toolVariety) continue;
        if (!userDepth && id === TEXT_IDS.userStart) continue;

        // Setup blocks can set variables without emitting text. Expand once in preset order.
        let content = substituteParams(prompt.content).trim();
        let depth = prompt.injection_position === 1 ? prompt.injection_depth : 0;
        let role = ROLE[prompt.role?.toUpperCase()] ?? ROLE.SYSTEM;
        if (id === TEXT_IDS.userStart) depth = userDepth;
        if (id === TEXT_IDS.logsEnd) depth = Math.max(depth, userDepth || 0);
        if (id === TEXT_IDS.userEnd && continuing) {
            if (userDepth) depth = userDepth - 1;
            else content = content.replace('</most_recent_message>', '').trim();
        }
        // ST sorts same-depth roles independently, then reverses them. In TC
        // keep this example together after the closing user tag in one block.
        if (id === ask || id === answer) {
            role = ROLE.SYSTEM;
            content = (id === ask ? 'User: ' : 'Assistant: ') + content;
        }
        if (!content) continue;
        blocks.push({ identifier: id, content, section, depth, role });
    }
    return blocks;
}

function inject(blocks, state) {
    const template = power_user.context?.story_string ?? '';
    const hasBefore = /{{{?~?\s*anchorBefore\s*~?}}/.test(template);
    const hasAfter = /{{{?~?\s*anchorAfter\s*~?}}/.test(template);
    const groups = new Map();
    function add(position, depth, role, text) {
        const key = 'white_lotus_tc_' + position + '_' + depth + '_' + role;
        if (!groups.has(key)) groups.set(key, { position, depth, role, lines: [] });
        groups.get(key).lines.push(text);
    }

    if (state) {
        // Tracker output is data. Do not expand model-authored macros in ST's prompt pass.
        const stateDepth = blocks.find(block => block.identifier === TEXT_IDS.userStart)?.depth ?? 1;
        add(POSITION.IN_CHAT, stateDepth, ROLE.SYSTEM, state.replaceAll('{{', '{ {'));
    }
    const fallbackDepth = Math.max(11, Math.min(chat.length, 100),
        (blocks.find(b => b.identifier === TEXT_IDS.logsEnd)?.depth || 0) + 1);
    for (const block of blocks) {
        const { section, depth, role, content } = block;
        if (section === 'history') {
            add(POSITION.IN_CHAT, depth, role, content);
        } else if (section === 'before' && hasBefore) {
            add(POSITION.BEFORE_PROMPT, 0, role, content);
        } else if (hasAfter) {
            add(POSITION.IN_PROMPT, 0, role, content);
        } else if (hasBefore) {
            add(POSITION.BEFORE_PROMPT, 0, role, content);
        } else {
            // Older custom templates can omit both anchors. ST still budgets in-chat injections.
            add(POSITION.IN_CHAT, fallbackDepth, role, content);
        }
    }

    for (const [key, { position, depth, role, lines }] of groups) {
        keys.add(key);
        setExtensionPrompt(key, lines.join('\n'), position, depth, false, role);
    }
}

export function initTextCompletion(ensureActive) {
    eventSource.on(event_types.GENERATION_AFTER_COMMANDS, async (type, _options, dryRun) => {
        clearTextPrompts();
        if (!isTextCompletion() || dryRun || !narrative.has(type || 'normal')) return;
        const ticket = revision;
        if (!await ensureActive() || ticket !== revision || !isTextCompletion()) return;
        try {
            const settings = getSettings();
            applyAllSettings(settings);
            const blocks = buildTextPlan(getTextPreset(), type, settings);
            inject(blocks, getTrackerContext());
            pending = blocks;
        } catch (error) {
            clearTextPrompts();
            logError('Could not build the White Lotus text prompt', error);
            toastr.error('White Lotus could not prepare this Text Completion request.', 'White Lotus');
        }
    });

    // Raw tracker generation also combines text prompts. Only consume the main story's request.
    eventSource.on(event_types.GENERATE_AFTER_DATA, (data, dryRun) => {
        if (!pending || dryRun || !isTextCompletion() || typeof data?.prompt !== 'string') return;
        const blocks = pending;
        clearTextPrompts();
        void measureTextPayload(blocks, data.prompt);
    });

    for (const event of [event_types.GENERATION_STOPPED, event_types.GENERATION_ENDED,
        event_types.CHAT_CHANGED, event_types.MAIN_API_CHANGED, event_types.CONNECTION_PROFILE_LOADED]) {
        if (event) eventSource.on(event, clearTextPrompts);
    }
}
