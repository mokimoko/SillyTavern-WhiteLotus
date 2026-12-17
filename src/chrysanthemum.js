// Both standalone versions use the same option IDs. The active ST order
// supplies their values, including any choices made before installation.
import { getPresetMetadata, getSemanticVersionFromName, PRESET_IDS } from './presetMetadata.js';

const REQUIRED = [
    '454bd443-964a-48f3-9403-23a0a91e9d59', // Reset Variables
    '146fbe11-374d-4816-a4c9-c1179bd8f207', // Contract
    '4f92b4e3-b573-4266-a3c9-a652a3eb5881', // Turn Start
];
const LENGTHS = new Map([
    ['f2dd1ab1-7a15-4a5b-84b8-1d5918d9ce82', 'Short'],
    ['26f80b03-4017-4936-89f1-973d7354a74c', 'Average'],
    ['0c453355-0863-4d9b-abe7-ba7dd6914549', 'Long'],
    ['b1391cb6-a9df-49f2-aea3-604855d3e9b0', 'Flexible'],
]);
const TOGGLES = new Map([
    ['5ffa6999-84df-43ab-b869-40d5bd2b0de7', 'NSFW On'],
    ['c9fb1457-fefa-4c95-9548-9eeb7089ac93', 'Write for User'],
    ['6e0892a7-1f26-43c7-8d22-9dd29d96d651', 'Bad Bad Stop'],
    ['dc2f6863-75d0-4dbf-9b5d-bb90b1a36c59', 'Guidance'],
    ['295642cb-d146-4e26-bebc-2066e1adfa82', 'Jailbreak'],
]);
export const CHRYS_IDS = new Set([...LENGTHS.keys(), ...TOGGLES.keys()]);

export function detectChrysanthemum(preset, order, name) {
    const metadata = getPresetMetadata(preset);
    if (metadata && metadata.id !== PRESET_IDS.CHRYSANTHEMUM) return null;
    // Tagged derivatives can omit signature prompts. Only expose controls
    // backed by both a real prompt and an entry in the active order.
    const rows = Array.isArray(order) ? order : [];
    if (!metadata && !rows.some(row => row.identifier === REQUIRED[0])) return null;
    const ids = new Set(preset.prompts?.map(p => p.identifier));
    const entries = new Map(rows.filter(row => ids.has(row.identifier)).map(row => [row.identifier, row]));
    const hasSignature = REQUIRED.every(id => entries.has(id));
    if (!metadata && !hasSignature) return null;
    const version = metadata?.version || getSemanticVersionFromName(name) || getSemanticVersionFromName(preset.name);
    return { entries, hasSignature, version, label: version ? 'Chrysanthemum ' + version : 'Chrysanthemum' };
}

export function buildChrysControls(sampler) {
    const options = [...LENGTHS].map(([id, label]) => `<option value="${id}">${label}</option>`).join('');
    const toggles = [...TOGGLES].map(([id, label]) => `
        <div class="wl-control-row">
            <label class="wl-label" for="ch-${id}">${label}</label>
            <label class="wl-toggle">
                <input type="checkbox" id="ch-${id}" data-ch-toggle="${id}">
                <span class="wl-toggle-slider"></span>
            </label>
        </div>`).join('');
    return `<div class="wl-choose-banner wl-choose-banner-chrys">
        <span class="wl-choose-mark" aria-hidden="true">菊</span>
        <div><strong>Choose</strong><span id="ch-summary"></span></div>
    </div>
    <div class="wl-section">
        <div class="wl-section-header">Parameters</div>
        <div class="wl-section-body">
            ${sampler}
            <div class="wl-control-row">
                <label for="ch-length" class="wl-label">Length</label>
                <select id="ch-length" class="wl-select"><option value="" disabled>Choose one</option>${options}</select>
            </div>
        </div>
    </div>
    <div class="wl-section">
        <div class="wl-section-header">Options</div>
        <div class="wl-section-body">${toggles}</div>
    </div>`;
}

export function refreshChrysControls(root, active, paused) {
    const entries = active?.entries;
    const length = root.querySelector('#ch-length');
    const selected = [...LENGTHS.keys()].filter(id => entries?.get(id)?.enabled);
    length.value = selected.length === 1 ? selected[0] : '';
    const hasLength = [...LENGTHS.keys()].some(id => entries?.has(id));
    length.disabled = paused || !hasLength;
    length.closest('.wl-control-row').classList.toggle('wl-hidden', !!entries && !hasLength);
    for (const option of length.options) {
        if (option.value) option.disabled = !entries?.has(option.value);
    }
    for (const input of root.querySelectorAll('[data-ch-toggle]')) {
        const entry = entries?.get(input.dataset.chToggle);
        input.closest('.wl-control-row').classList.toggle('wl-hidden', !!entries && !entry);
        input.disabled = paused || !entry;
        input.checked = !!entry?.enabled;
    }
    const hasToggles = [...TOGGLES.keys()].some(id => entries?.has(id));
    root.querySelector('[data-ch-toggle]').closest('.wl-section').classList.toggle('wl-hidden', !!entries && !hasToggles);
    root.querySelector('#ch-summary').textContent = !entries ? 'Install or select Chrysanthemum to use these controls.'
        : selected.length > 1 ? 'Multiple lengths are active. Choose one to resolve this.'
        : !hasLength && !hasToggles ? 'This preset has no matching length or option prompts.'
        : hasLength && !selected.length ? 'Choose a length for your next reply.'
        : 'Save the preset in SillyTavern to keep changes when switching presets.';
}

export function changeChrysOption(input, active) {
    if (!active || input.disabled) return [];
    const entries = active.entries;
    if (input.id === 'ch-length' && LENGTHS.has(input.value) && entries.has(input.value)) {
        const changed = [];
        for (const id of LENGTHS.keys()) {
            const entry = entries.get(id);
            if (!entry) continue;
            entry.enabled = id === input.value;
            changed.push(id);
        }
        return changed;
    }
    const id = input.dataset.chToggle;
    if (!TOGGLES.has(id) || !entries.has(id)) return [];
    entries.get(id).enabled = input.checked;
    return [id];
}
