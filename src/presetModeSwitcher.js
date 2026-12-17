// Finds and selects the installed preset belonging to each companion mode.

import { detectChrysanthemum } from './chrysanthemum.js';
import { oai_settings, openai_setting_names, openai_settings } from '../../../../openai.js';
import { classifyPromptOrder } from './moduleRegistry.js';
import {
    PRESET_IDS, PRESET_NAMES, compareSemanticVersions, getPresetMetadata,
    getSemanticVersionFromName, presetNamesEqual,
} from './presetMetadata.js';

export const PRESET_MODES = PRESET_IDS;

const PB_REQUIRED_IDS = ['pb_defaults', 'pb_t_analysis', 'pb_e3_commit', 'pb_turnstart'];

export function getPromptOrder(preset) {
    if (!Array.isArray(preset?.prompt_order)) return [];
    const globalOrder = preset.prompt_order.find(group => Number(group.character_id) === 100001)?.order;
    if (globalOrder?.length) return globalOrder;
    return preset.prompt_order.reduce((best, item) =>
        (item?.order?.length ?? 0) > (best?.order?.length ?? 0) ? item : best,
    { order: [] }).order || [];
}

function matchesMode(preset, mode, name) {
    const metadata = getPresetMetadata(preset);
    if (metadata?.id === mode) return true;
    if (metadata) return false;

    if (mode === PRESET_MODES.WHITE_LOTUS) {
        return classifyPromptOrder(getPromptOrder(preset)).state === 'current'
            || /white\s+lotus/i.test(String(name || ''));
    }

    const ids = new Set((preset?.prompts || []).map(prompt => prompt.identifier));
    return PB_REQUIRED_IDS.every(id => ids.has(id))
        || /\bplum\s+blossom\b/i.test(String(name || ''));
}

// Called only after prompt ID detection. Keep the original host name for switching.
export function chrysMenuLabel(name, version) {
    const saved = String(name || 'Chrysanthemum').trim();
    const base = version ? saved.replace(version, '').trim().replace(/\s+v$/i, '') : saved;
    if (/^[^\p{L}\p{N}]*chrysanthemum[^\p{L}\p{N}]*$/iu.test(base.normalize('NFKC'))) {
        return { group: '', label: 'Chrysanthemum' };
    }
    const verse = base.match(/^verse\s+preset(?:\s*[:–—-]\s*|\s+)(.+)$/i);
    return verse ? { group: 'Verse', label: verse[1] } : { group: 'Other', label: base || saved };
}

// Discover the choices only when the title is clicked. Resolve all names in
// one pass and keep each Chrysanthemum import independently selectable.
export function getPresetChoices() {
    const stored = [];
    const chrys = [];
    for (const [name, value] of Object.entries(openai_setting_names || {})) {
        const index = Number(value);
        const preset = openai_settings?.[index];
        if (!preset) continue;
        const target = { name, index, preset, metadata: getPresetMetadata(preset) };
        const detected = detectChrysanthemum(preset, getPromptOrder(preset), name);
        if (detected) {
            chrys.push({
                ...target, mode: PRESET_MODES.CHRYSANTHEMUM, version: detected.version,
                ...chrysMenuLabel(name, detected.version),
            });
        } else stored.push(target);
    }
    const choices = [
        [PRESET_MODES.WHITE_LOTUS, 'White Lotus', PRESET_NAMES.WHITE_LOTUS],
        [PRESET_MODES.PLUM_BLOSSOM, 'Plum Blossom', PRESET_NAMES.PLUM_BLOSSOM],
    ].map(([mode, label, canonical]) => {
        const options = stored.filter(item => matchesMode(item.preset, mode, item.name));
        const target = options.find(item => item.name === oai_settings.preset_settings_openai)
            || options.find(item => presetNamesEqual(item.name, canonical))
            || options.find(item => item.metadata?.id === mode)
            || options[0];
        const version = target?.metadata?.version || getSemanticVersionFromName(target?.name);
        return { mode, label, version, ...target };
    });
    if (!chrys.length) choices.push({ mode: PRESET_MODES.CHRYSANTHEMUM, label: 'Chrysanthemum' });
    const groups = ['', 'Verse', 'Other'];
    chrys.sort((a, b) => groups.indexOf(a.group) - groups.indexOf(b.group)
        || a.label.localeCompare(b.label)
        || compareSemanticVersions(b.version || '0.0.0', a.version || '0.0.0'));
    const seen = new Set();
    for (const item of chrys) {
        const key = JSON.stringify([item.group, item.label, item.version]);
        if (seen.has(key)) item.label = item.name;
        seen.add(key);
        choices.push(item);
    }
    return choices;
}

/** Select a stored preset through ST's native dropdown lifecycle. */
export function selectPresetMode(target) {
    const select = document.querySelector('#settings_preset_openai');
    if (!select || !target?.name || Number(openai_setting_names[target.name]) !== target.index) return false;
    if (![...select.options].some(option => option.value === String(target.index))) return false;
    select.value = String(target.index);

    const jquery = globalThis.jQuery || globalThis.$;
    if (typeof jquery === 'function') {
        jquery(select).trigger('change');
    } else {
        select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
}
