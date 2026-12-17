// src/settings.js
// Settings management for White Lotus extension
// Handles: defaults, per-character profiles, persistence
//
// Module defaults (toggles, groups, trackers) come from moduleRegistry.js.
// Infrastructure defaults (gen params, interface toggles) are defined here.

import { extension_settings } from '../../../../extensions.js';
import { saveSettingsDebounced } from '../../../../../script.js';
import { buildModuleDefaults } from './moduleRegistry.js';
import { createLogger } from './debug.js';

export const MODULE_NAME = 'WhiteLotus';

const { log } = createLogger();

// ============================================================
// Default Settings
// ============================================================

/** Infrastructure defaults — settings NOT managed by the module registry */
const INFRA_DEFAULTS = {
    // NOTE: tense & pov defaults now come from the module registry
    // (EXCLUSIVE_GROUPS) via buildModuleDefaults(), since preset 4.2.0 turned
    // them into normal exclusive groups.

    // --- Sampler ---
    samplerPreset: '',       // key from SAMPLER_PRESETS (empty = none selected)
    textSamplerPreset: '',
    textCompletionEnabled: false,

    // --- Panel ---
    // The selected companion view persists when an unrelated ST preset is active.
    panelMode: 'white-lotus',

    // --- Utilities Settings ---
    useSeparateGen: false,
    utilityScanDepth: 2,
    utilityAutoRun: 'manual',
    utilityAutoRunInterval: 3,
    utilityConnectionProfile: '',
    utilityMaxTokens: 2000,
    utilityTemperature: 0.7,

    // --- Plum Blossom ---
    // Kept off by default so the preset remains standalone-first.
    plumBlossomSeparateAnalysis: false,
    plumBlossomAnalysisAutoRun: 'manual',
    plumBlossomAnalysisAutoRunInterval: 3,

    // --- Custom Trackers ---
    customTrackers: [],  // Array of { id, label, tag, prompt, regexFind, regexReplace, multiEntry, enabled }

    // --- Interface (moved to UI Bedazzler) ---
    // presetDrawerTakeover, userSettingsDrawerTakeover, personaDrawerTakeover,
    // charDrawerTakeover, worldInfoDrawerTakeover, personaDesigns, chatDesign,
    // profiles, activeProfile — all managed by UIBedazzler extension now
};

/** Combined defaults: module registry + infrastructure */
const DEFAULT_SETTINGS = {
    ...buildModuleDefaults(),
    ...INFRA_DEFAULTS,
};

// ============================================================
// Settings Access
// ============================================================

/**
 * Ensure settings structure exists, applying defaults for missing keys.
 */
export function ensureSettings() {
    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = {};
    }
    const s = extension_settings[MODULE_NAME];

    for (const [key, defaultVal] of DEFAULT_ENTRIES) {
        if (!(key in s)) {
            s[key] = typeof defaultVal === 'object' && defaultVal !== null
                ? JSON.parse(JSON.stringify(defaultVal))
                : defaultVal;
        }
    }

    initializedSettings = s;
    return s;
}

// Reapply defaults only when ST replaces the settings object.
const DEFAULT_ENTRIES = Object.entries(DEFAULT_SETTINGS);
let initializedSettings = null;

export function getSettings() {
    const current = extension_settings[MODULE_NAME];
    return current && current === initializedSettings ? current : ensureSettings();
}

/**
 * Get a single setting value.
 */
export function getSetting(key) {
    const s = getSettings();
    return s[key];
}

/**
 * Set a single setting value and persist.
 */
export function setSetting(key, value) {
    const s = getSettings();
    s[key] = value;
    saveSettingsDebounced();
}
