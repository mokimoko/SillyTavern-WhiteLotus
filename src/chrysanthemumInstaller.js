// Managed bundles have a stable name. Recognize versioned standalone imports
// too, without replacing a user's separate 2.0.0 or renamed copy.
import { openai_settings, openai_setting_names } from '../../../../openai.js';
import { CHRYS_IDS, detectChrysanthemum } from './chrysanthemum.js';
import { getPromptOrder } from './presetModeSwitcher.js';
import { savePreset } from './presetInstaller.js';
import {
    PRESET_IDS, PRESET_NAMES, PRESET_SCHEMA_VERSION, getPresetMetadata,
    compareSemanticVersions, presetNamesEqual,
} from './presetMetadata.js';

export const BUNDLED_CHRYS_VERSION = '3.0.0';
const NAME = PRESET_NAMES.CHRYSANTHEMUM;
const ASSET = new URL('../preset/chrysanthemum-latest.json', import.meta.url);
let installing = null;

function isComplete(detected) {
    return detected?.hasSignature && detected.entries.has('chatHistory')
        && Array.from(CHRYS_IDS).every(id => detected.entries.has(id));
}

function inspect(preset, name) {
    const metadata = getPresetMetadata(preset);
    const managed = metadata?.id === PRESET_IDS.CHRYSANTHEMUM;
    const canonical = presetNamesEqual(name, NAME);
    const detected = detectChrysanthemum(preset, getPromptOrder(preset), name);
    if (!managed && !detected) return canonical ? { status: 'name_conflict' } : null;
    const complete = isComplete(detected);
    const installedVersion = metadata?.version || detected?.version || null;
    const comparison = installedVersion
        ? compareSemanticVersions(installedVersion, BUNDLED_CHRYS_VERSION) : (complete ? 0 : -1);
    let status = 'up_to_date';
    if (comparison > 0 || metadata?.schema > PRESET_SCHEMA_VERSION) status = 'newer_than_bundled';
    else if (comparison < 0) status = managed && canonical ? 'update_available' : 'not_installed';
    else if (!complete) status = managed && canonical ? 'repair_available' : 'not_installed';
    if (canonical && status === 'not_installed') status = 'name_conflict';
    return { status, installedVersion };
}

export function getChrysanthemumInstallState() {
    let best = { status: 'not_installed', installedVersion: null };
    for (const [name, index] of Object.entries(openai_setting_names || {})) {
        const preset = openai_settings?.[index];
        if (!preset) continue;
        const candidate = inspect(preset, name);
        if (!candidate) continue;
        if (presetNamesEqual(name, NAME)) {
            best = candidate;
            break;
        }
        if (best.status === 'not_installed' || candidate.status === 'newer_than_bundled') best = candidate;
    }
    return { ...best, bundledVersion: BUNDLED_CHRYS_VERSION };
}

async function install(selectAfterInstall) {
    const response = await fetch(ASSET.href, { cache: 'no-store' });
    if (!response.ok) throw new Error('Could not load bundled Chrysanthemum.');
    const preset = await response.json();
    const metadata = getPresetMetadata(preset);
    const order = getPromptOrder(preset);
    if (metadata?.id !== PRESET_IDS.CHRYSANTHEMUM || metadata.version !== BUNDLED_CHRYS_VERSION
        || metadata.schema !== PRESET_SCHEMA_VERSION || !presetNamesEqual(preset.name, NAME)
        || !isComplete(detectChrysanthemum(preset, order, NAME))
        || order.some(row => !preset.prompts.some(p => p.identifier === row.identifier))) {
        throw new Error('The bundled Chrysanthemum preset is incomplete.');
    }
    const { status } = getChrysanthemumInstallState();
    if (!['not_installed', 'update_available', 'repair_available'].includes(status)) {
        throw new Error('Chrysanthemum installation is no longer needed or its name is taken.');
    }
    const name = await savePreset(NAME, preset, selectAfterInstall);
    return { name, version: BUNDLED_CHRYS_VERSION, promptCount: preset.prompts.length };
}

export function installBundledChrysanthemum({ selectAfterInstall = true } = {}) {
    if (!installing) installing = install(selectAfterInstall).finally(() => { installing = null; });
    return installing;
}
