// index.js — White Lotus Extension
// Entry point: preset detection, settings init, event wiring, panel toggle
//
// UI sections and module routing are driven by moduleRegistry.js.
// Adding a new toggle/group/tracker to the registry auto-wires it
// into the panel, preset controls, payload counter, and settings.

import { eventSource, event_types, saveSettingsDebounced, main_api } from '../../../../script.js';
import { oai_settings } from '../../../openai.js';
import { ConnectionManagerRequestService } from '../../../extensions/shared.js';

import { ensureSettings, getSettings, getSetting, setSetting } from './src/settings.js';
import {
    initGenerationHooks,
    applyAllSettings,
    applyToggle,
    applyExclusiveGroup,
    applyTrackerToggle,
    getActivePromptOrder,
    setPromptEnabled,
} from './src/presetBridge.js';
import {
    initUtilitiesGen,
    cancelUtilitiesGen,
    isUtilitiesGenRunning,
    triggerManualGen,
    hasActiveTrackers,
    refreshTrackerOverlays,
} from './src/utilitiesGen.js';
import { isTextCompletion, getTextPreset, ensureTextPreset } from './src/textPreset.js';
import { initTextCompletion, clearTextPrompts } from './src/textCompletion.js';
// UI modules (presetDrawer, userSettingsDrawer, personaLore, charDrawer,
// worldInfoDrawer, chatDesign) have moved to the UI Bedazzler extension.

// Module registry — single source of truth for all modules
import {
    TOGGLES, EXCLUSIVE_GROUPS, TRACKERS, INFRA, UI_SECTIONS,
    TRACKER_KEYS,
    getTogglesByCategory, getGroupOptions,
    classifyPromptOrder,
} from './src/moduleRegistry.js';

// Preset installer — bundled White Lotus preset install/update
import {
    installBundledPreset,
    getInstallState,
    BUNDLED_VERSION,
} from './src/presetInstaller.js';

// Sampler presets — quick-switch sampler configurations per model
import { applySamplerPreset, buildSamplerDropdownHTML, getSamplerNote } from './src/samplerPresets.js';
import { createLogger } from './src/debug.js';
import {
    PRESET_IDS,
    getPresetMetadata,
    getSemanticVersionFromName,
} from './src/presetMetadata.js';
import {
    BUNDLED_PB_VERSION,
    getPlumBlossomInstallState,
    installBundledPlumBlossom,
} from './src/plumBlossomInstaller.js';
import {
    PB_ANALYZE_SCENE_PROMPT_ID,
    executePlumAnalysis,
    initPlumAnalysis,
    isPlumSeparateAnalysisEnabled,
} from './src/plumBlossomAnalysis.js';
import {
    buildPlumBlossomControlsHTML,
    refreshPlumBlossomControls,
    wirePlumBlossomControls,
} from './src/plumBlossomControls.js';
import {
    PB_NATIVE_DEBUG_PROMPT_ID,
    initPlumDebugInspector,
    openPlumDebugInspector,
    syncNativePlumDebug,
    updatePlumDebugButton,
} from './src/plumBlossomDebug.js';
import {
    PB_NATIVE_ACTION_PROMPT_IDS,
    syncNativePlumActions,
} from './src/plumBlossomActions.js';
import {
    PRESET_MODES,
    chrysMenuLabel,
    getPresetChoices,
    selectPresetMode,
} from './src/presetModeSwitcher.js';
import {
    initPromptControlOwnership,
    refreshPromptControlOwnership,
} from './src/promptControlOwnership.js';
import {
    buildChrysControls, changeChrysOption, detectChrysanthemum, refreshChrysControls,
} from './src/chrysanthemum.js';
import {
    BUNDLED_CHRYS_VERSION, getChrysanthemumInstallState, installBundledChrysanthemum,
} from './src/chrysanthemumInstaller.js';
import { initPayloadCounter, renderPayloadCounter } from './src/payloadCounter.js';

const { log, logError } = createLogger();

// ============================================================
// State
// ============================================================

let isWhiteLotusActive = false;
let isPlumBlossomActive = false;
let chrys = null;
// Runtime suspend (not persisted): while set, White Lotus / Plum Blossom act as
// if no supported preset is active — generation hooks, separate-gen, and the
// Prompt Manager ownership lock all stand down. The UI Bedazzler "Preset Drawer
// Expanded" flips this on while it's open so the raw preset can be tested
// without WL's runtime taking over prompt blocks, trackers, or scene analysis.
let isSuspended = false;
let isPanelOpen = false;
let isPanelPinned = false;
let detectedVersion = null;
let detectedVariant = null;
let detectedPlumVersion = null;
let modeSwitchInProgress = false;
let panelMode = PRESET_MODES.WHITE_LOTUS;
let lastTextMode = false;
let loadingTextPreset = false;

function refreshPayloadDisplay() {
    renderPayloadCounter(panelMode, panelMode === getActivePresetMode());
}

// ============================================================
// Preset Detection
// ============================================================

/**
 * Detect White Lotus from embedded preset metadata, with signature fallback for
 * legacy 4.2.1 imports that predate the metadata marker.
 *
 * Returns: { active, version, variant }
 */
function detectWhiteLotusPreset() {
    if (isTextCompletion()) {
        const bundle = getTextPreset();
        return { active: !!bundle && !!getSetting('textCompletionEnabled'), version: bundle?.version, variant: 'Text Completion' };
    }
    if (main_api !== 'openai') return { active: false, version: null, variant: null };
    const order = getActivePromptOrder();
    const { state } = classifyPromptOrder(order);
    const metadata = getPresetMetadata({ extensions: oai_settings.extensions });
    const presetName = oai_settings.preset_settings_openai || '';

    const markedWhiteLotus = metadata?.id === PRESET_IDS.WHITE_LOTUS;
    const legacyWhiteLotus = !metadata && (
        state === 'current' || /\bwhite\s+lotus\b/i.test(presetName)
    );

    if (markedWhiteLotus || legacyWhiteLotus) {
        const variantMatch = presetName.match(/\[(?:[^\]]*?)\]\s*\[(.+?)\]/);
        const variant = variantMatch ? variantMatch[1] : null;
        const version = metadata?.version
            || getSemanticVersionFromName(presetName)
            || (state === 'current' ? BUNDLED_VERSION : null);
        return { active: true, version, variant };
    }

    return { active: false, version: null, variant: null };
}

/** Detect a compatible Plum Blossom preset from identity plus state-machine prompts. */
function detectPlumBlossomPreset() {
    if (main_api !== 'openai') return { active: false, version: null };
    const metadata = getPresetMetadata({ extensions: oai_settings.extensions });
    if (metadata && metadata.id !== PRESET_IDS.PLUM_BLOSSOM) {
        return { active: false, version: null };
    }

    const promptIds = new Set((oai_settings.prompts || []).map(prompt => prompt.identifier));
    const requiredIds = ['pb_defaults', 'pb_t_analysis', 'pb_e3_commit', 'pb_turnstart'];
    const compatible = requiredIds.every(id => promptIds.has(id));
    const presetName = oai_settings.preset_settings_openai || '';
    const active = metadata?.id === PRESET_IDS.PLUM_BLOSSOM
        || compatible
        || (!metadata && /\bplum\s+blossom\b/i.test(presetName));
    const version = active
        ? metadata?.version || getSemanticVersionFromName(presetName) || BUNDLED_PB_VERSION
        : null;
    return { active, version };
}

async function enableTextPreset() {
    if (!isTextCompletion() || !getSetting('textCompletionEnabled')) return false;
    if (!getTextPreset()) {
        const first = !loadingTextPreset;
        loadingTextPreset = true;
        try {
            await ensureTextPreset();
        } catch (error) {
            if (first) {
                setSetting('textCompletionEnabled', false);
                logError('Failed to load White Lotus for Text Completion', error);
                toastr.error(error.message, 'White Lotus');
            }
        } finally {
            loadingTextPreset = false;
        }
    }
    if (!isTextCompletion()) return false;
    if (!lastTextMode || !isWhiteLotusActive) refreshPresetDetection();
    return isWhiteLotusActive && !isSuspended && getSetting('textCompletionEnabled');
}

function refreshPresetDetection() {
    const textMode = isTextCompletion();
    const apiChanged = lastTextMode !== textMode;
    lastTextMode = textMode;
    if (apiChanged && !textMode) panelMode = getSetting('panelMode');
    if (textMode && getSetting('textCompletionEnabled') && !getTextPreset() && !loadingTextPreset) {
        void enableTextPreset();
    }
    const wasActive = isWhiteLotusActive;
    const wasPlumActive = isPlumBlossomActive;
    const prevVersion = detectedVersion;
    chrys = main_api === 'openai'
        ? detectChrysanthemum(oai_settings, getActivePromptOrder(), oai_settings.preset_settings_openai)
        : null;
    const detection = detectWhiteLotusPreset();
    isWhiteLotusActive = !chrys && detection.active;
    detectedVersion = detection.version;
    detectedVariant = detection.variant;
    const plumDetection = detectPlumBlossomPreset();
    isPlumBlossomActive = !chrys && plumDetection.active;
    detectedPlumVersion = plumDetection.version;

    // Supported presets follow their matching view. Unrelated presets do not
    // change the user's remembered panel mode.
    const detectedMode = getDetectedPresetMode();
    if (textMode) {
        panelMode = PRESET_MODES.WHITE_LOTUS;
    } else if (detectedMode && panelMode !== detectedMode) {
        panelMode = detectedMode;
        setSetting('panelMode', panelMode);
    }

    if (isWhiteLotusActive && !isSuspended && (!wasActive || apiChanged || detectedVersion !== prevVersion)) {
        applyAllSettings(getSettings());
    }
    if (apiChanged || wasActive !== isWhiteLotusActive) {
        cancelUtilitiesGen();
        refreshTrackerOverlays(isWhiteLotusActive && !isSuspended);
    }

    if (isPlumBlossomActive && !isSuspended) {
        syncNativePlumDebug();
        syncNativePlumActions();
        if ((oai_settings.prompts || []).some(prompt => prompt.identifier === PB_ANALYZE_SCENE_PROMPT_ID)) {
            setPromptEnabled(PB_ANALYZE_SCENE_PROMPT_ID, !getSetting('plumBlossomSeparateAnalysis'));
        }
        syncPromptManagerDOM([PB_ANALYZE_SCENE_PROMPT_ID, PB_NATIVE_DEBUG_PROMPT_ID, ...PB_NATIVE_ACTION_PROMPT_IDS]);
        if (!wasPlumActive) {
            log('Plum Blossom preset detected ✓', detectedPlumVersion ? `v${detectedPlumVersion}` : '');
        }
    } else if (wasPlumActive) {
        log('Plum Blossom preset no longer active');
    }

    updateTriggerButton();
    refreshPromptControlOwnership();

    // Refresh panel UI when open (handles pinned panel on preset switch)
    if (isPanelOpen) {
        refreshPanelUI();
    }
}

// ============================================================
// Trigger Button
// ============================================================

// Build the three static SVG shapes once. Neither the preset name nor
// user-provided prompt content is inserted into this markup.
function petalRing(count, shape) {
    return Array.from({ length: count }, (_, i) =>
        `<g transform="rotate(${i * 360 / count})">${shape}</g>`).join('');
}

const PRESET_FLOWERS = {
    [PRESET_MODES.WHITE_LOTUS]: '<path d="M16 23C10 17 10 10 16 3C22 10 22 17 16 23Z M16 23C9 22 5 15 5 8C8 9 10 10 12 13M16 23C23 22 27 15 27 8C24 9 22 10 20 13M16 23Q5 25 1 14L6 15.5M16 23Q27 25 31 14L26 15.5"/>',
    [PRESET_MODES.PLUM_BLOSSOM]: `<g transform="translate(16 14.7)">
        ${petalRing(5, '<path d="M-3.82 -5.26 C-6.6 -9.75 -4.12 -13.45 0 -13.45 S6.6 -9.75 3.82 -5.26 M0 -1.45V-4.6"/><circle cy="-4.9" r=".94" fill="currentColor" stroke="none"/>')}
        <circle r="1.45"/></g>`,
    [PRESET_MODES.CHRYSANTHEMUM]: `<g transform="translate(16 14)">
        ${petalRing(12, '<path d="M-1.735 -6.475 C-2.27 -9.4 -2.98 -13.37 0 -13.37 S2.27 -9.4 1.735 -6.475"/>')}
        ${petalRing(6, '<path d="M-1.35 -2.34 C-3.1 -4.5 -2.78 -7.05 0 -7.05 S3.1 -4.5 1.35 -2.34"/>')}
        <circle r="1.65"/></g>`,
};

function flowerIcon(className, mode) {
    const stroke = mode === PRESET_MODES.CHRYSANTHEMUM ? 1.03 : 1.15;
    return `<svg class="${className}" viewBox="0 0 32 28" width="20" height="20" fill="none" aria-hidden="true"
                 stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round">
        ${PRESET_FLOWERS[mode]}
    </svg>`;
}

function createTriggerButton() {
    if (document.getElementById('wl-trigger-btn')) return;

    const btn = document.createElement('div');
    btn.id = 'wl-trigger-btn';
    btn.title = 'White Lotus';
    btn.addEventListener('click', () => {
        togglePanel();
    });
    document.body.appendChild(btn);
    updateTriggerButton();
}

function updateTriggerButton() {
    const btn = document.getElementById('wl-trigger-btn');
    if (!btn) return;

    // Keep the same flower while the preset drawer temporarily pauses controls.
    const flower = getDetectedPresetMode() || PRESET_MODES.WHITE_LOTUS;
    if (btn.dataset.wlFlower !== flower) {
        btn.innerHTML = flowerIcon('wl-lotus-icon', flower);
        btn.dataset.wlFlower = flower;
        const headerIcon = document.querySelector('#wl-mode-trigger .wl-mode-flower');
        if (headerIcon) headerIcon.outerHTML = flowerIcon('wl-mode-flower', flower);
    }
    btn.classList.toggle('wl-active', !!getActivePresetMode());
    if (chrys) {
        btn.title = chrys.label + (isSuspended ? ' (Paused)' : ' (Active)');
    } else if (isPlumBlossomActive) {
        btn.title = `Plum Blossom${detectedPlumVersion ? ` ${detectedPlumVersion}` : ''} (Active)`;
    } else if (isWhiteLotusActive) {
        const label = detectedVersion ? `White Lotus ${detectedVersion}` : 'White Lotus';
        const tag = detectedVariant ? ` [${detectedVariant}]` : '';
        btn.title = `${label}${tag} (Active)`;
    } else {
        btn.title = 'White Lotus (Preset not detected)';
    }
}

function getActivePresetMode() {
    return isSuspended ? null : getDetectedPresetMode();
}

function getDetectedPresetMode() {
    if (chrys) return PRESET_MODES.CHRYSANTHEMUM;
    if (isPlumBlossomActive) return PRESET_MODES.PLUM_BLOSSOM;
    if (isWhiteLotusActive) return PRESET_MODES.WHITE_LOTUS;
    return null;
}

/** Suspend / resume White Lotus's runtime takeover without unloading it.
 *  Exposed on window.WhiteLotus for the UI Bedazzler preset drawer. */
function setSuspended(next) {
    const value = !!next;
    if (isSuspended === value) return;
    isSuspended = value;
    if (value) {
        clearTextPrompts();
        refreshTrackerOverlays(false);
        if (isPanelOpen) refreshPanelUI();
    } else {
        refreshPresetDetection();
        if (isWhiteLotusActive) {
            applyAllSettings(getSettings());
            refreshTrackerOverlays(true);
            refreshPayloadDisplay();
        }
    }
    log(value
        ? 'Suspended — preset drawer open; runtime takeover paused'
        : 'Resumed — runtime takeover re-enabled');
    // Drop or restore the read-only ownership lock on Prompt Manager rows live.
    refreshPromptControlOwnership();
    updateTriggerButton();
}

function closeModeMenu(panel) {
    panel.querySelector('#wl-mode-menu').classList.remove('wl-menu-open');
    panel.querySelector('#wl-mode-trigger').setAttribute('aria-expanded', 'false');
}

function switchPreset(panel, target) {
    closeModeMenu(panel);
    if (modeSwitchInProgress || main_api !== 'openai' || isSuspended) return;
    if (!target.name || target.name === oai_settings.preset_settings_openai) {
        panelMode = target.mode;
        setSetting('panelMode', panelMode);
        refreshPanelUI();
        return;
    }
    modeSwitchInProgress = true;
    try {
        if (!selectPresetMode(target)) throw new Error('Preset unavailable');
        // The native OAI_PRESET_CHANGED_AFTER event owns detection and UI refresh.
    } catch (error) {
        logError('Preset mode switch failed:', error);
        toastr.error('Could not switch presets. Select it in Chat Completion and try again.', 'White Lotus');
    } finally {
        modeSwitchInProgress = false;
    }
}

function togglePresetMode(panel) {
    if (main_api !== 'openai' || isSuspended) return;
    const menu = panel.querySelector('#wl-mode-menu');
    if (menu.classList.contains('wl-menu-open')) return closeModeMenu(panel);
    const fragment = document.createDocumentFragment();
    let group = '';
    for (const choice of getPresetChoices()) {
        if (choice.group && choice.group !== group) {
            group = choice.group;
            const heading = document.createElement('div');
            heading.className = 'wl-mode-heading';
            heading.textContent = group;
            fragment.append(heading);
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'wl-panel-menu-item';
        button.title = choice.name || 'Show controls and installation options';
        const label = document.createElement('span');
        label.textContent = choice.label;
        const version = document.createElement('small');
        version.textContent = choice.name ? choice.version || '' : 'View';
        button.append(label, version);
        if (choice.group) button.setAttribute('aria-label', [choice.group, choice.label, choice.version].filter(Boolean).join(' '));
        if (choice.name && choice.name === oai_settings.preset_settings_openai) {
            button.setAttribute('aria-current', 'true');
            button.insertAdjacentHTML('beforeend', '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="m4 12 5 5 11-11"/></svg>');
        }
        button.addEventListener('click', () => {
            switchPreset(panel, choice);
            panel.querySelector('#wl-mode-trigger').focus({ preventScroll: true });
        });
        fragment.append(button);
    }
    menu.replaceChildren(fragment);
    menu.classList.add('wl-menu-open');
    panel.querySelector('#wl-mode-trigger').setAttribute('aria-expanded', 'true');
    const current = menu.querySelector('[aria-current]') || menu.querySelector('button');
    current?.focus({ preventScroll: true });
    current?.scrollIntoView({ block: 'nearest' });
}

// ============================================================
// Installer Button (panel header)
// ============================================================

let installInProgress = false;
const installers = {
    [PRESET_MODES.WHITE_LOTUS]: {
        label: 'White Lotus', state: getInstallState, install: installBundledPreset,
    },
    [PRESET_MODES.PLUM_BLOSSOM]: {
        label: 'Plum Blossom', state: getPlumBlossomInstallState, install: installBundledPlumBlossom,
    },
    [PRESET_MODES.CHRYSANTHEMUM]: {
        label: 'Chrysanthemum', state: getChrysanthemumInstallState, install: installBundledChrysanthemum,
    },
};

/**
 * Update the panel-header installer button label/visibility from install state.
 *   - not installed      → "Install preset"
 *   - update available   → "Update preset"
 *   - up to date         → hidden (nothing to do)
 */
function updateInstallerButton(integrity = null) {
    const btn = document.getElementById('wl-installer-btn');
    if (!btn) return;
    if (main_api !== 'openai' || isSuspended) {
        btn.classList.add('wl-hidden');
        return;
    }

    if (installInProgress) {
        btn.textContent = 'Installing…';
        btn.classList.remove('wl-hidden');
        btn.disabled = true;
        return;
    }
    btn.disabled = false;

    // The button belongs to the mode being viewed, even when the other preset
    // (or an unrelated preset) is currently active in SillyTavern.
    const installer = installers[panelMode];
    const { status, bundledVersion } = integrity || installer.state();
    const presetLabel = installer.label;
    btn.dataset.presetMode = panelMode;

    if (status === 'not_installed') {
        btn.textContent = panelMode === PRESET_MODES.CHRYSANTHEMUM && chrys
            ? 'Install ' + bundledVersion : 'Install Preset';
        btn.title = `Install the bundled ${presetLabel} preset (v${bundledVersion}).`;
        btn.dataset.mode = 'install';
        btn.classList.remove('wl-hidden');
    } else if (status === 'update_available') {
        btn.textContent = 'Update Preset';
        btn.title = `Update the ${presetLabel} preset to v${bundledVersion}.`;
        btn.dataset.mode = 'update';
        btn.classList.remove('wl-hidden');
    } else if (status === 'repair_available') {
        btn.textContent = 'Repair Preset';
        btn.title = `Restore required ${presetLabel} v${bundledVersion} prompt blocks.`;
        btn.dataset.mode = 'repair';
        btn.classList.remove('wl-hidden');
    } else {
        // up to date — nothing to offer
        btn.classList.add('wl-hidden');
    }
}

/** Run an install/update from the panel button. */
async function handleInstallerClick() {
    if (installInProgress || isSuspended || main_api !== 'openai') return;
    const installer = installers[panelMode];
    if (!installer) return;
    installInProgress = true;
    updateInstallerButton();

    try {
        const result = await installer.install({ selectAfterInstall: true });
        const presetLabel = installer.label;
        globalThis.toastr?.success(`${presetLabel} preset ${result.version} installed.`, presetLabel);
        // Re-detect against the freshly installed/selected preset.
        refreshPresetDetection();
    } catch (err) {
        logError('Preset install/update failed:', err);
        globalThis.toastr?.error('Preset install failed. Check the console for details.', installer.label);
    } finally {
        installInProgress = false;
        updateInstallerButton();
    }
}

// ============================================================
// Side Panel
// ============================================================

function createPanel() {
    if (document.getElementById('wl-panel')) return;

    const panel = document.createElement('div');
    panel.id = 'wl-panel';
    panel.innerHTML = buildPanelHTML();
    document.body.appendChild(panel);

    wirePanelEvents(panel);
}

// Full Bleed and custom themes can size the bar and its controls independently.
// The panel slides in from the right, so its current left edge is unreliable.
let panelLayoutObserver;
function positionPanel() {
    const panel = document.getElementById('wl-panel');
    if (!isPanelOpen || !panel) return;
    const left = document.documentElement.clientWidth - panel.getBoundingClientRect().width;
    let bottom = 0;
    for (const id of ['top-bar', 'top-settings-holder']) {
        const bar = document.getElementById(id);
        if (!bar) continue;
        const rect = bar.getBoundingClientRect();
        if (rect.width && rect.height && rect.right > left + 1 && rect.left < document.documentElement.clientWidth
            && rect.bottom > bottom && getComputedStyle(bar).visibility === 'visible') {
            bottom = rect.bottom;
        }
    }
    const inset = Math.ceil(bottom) + 'px';
    if (panel.style.getPropertyValue('--wl-bar-bottom') !== inset) {
        panel.style.setProperty('--wl-bar-bottom', inset);
    }
}

function togglePanel() {
    if (isPanelOpen) return closePanel();
    isPanelOpen = true;
    const panel = document.getElementById('wl-panel');
    const btn = document.getElementById('wl-trigger-btn');
    if (panel) {
        positionPanel();
        panel.classList.add('wl-panel-open');
        window.addEventListener('resize', positionPanel);
        if (typeof ResizeObserver !== 'undefined') {
            panelLayoutObserver ??= new ResizeObserver(positionPanel);
            for (const element of [panel, document.getElementById('top-bar'), document.getElementById('top-settings-holder')]) {
                if (element) panelLayoutObserver.observe(element);
            }
        }
        if (lastTextMode !== isTextCompletion()) refreshPresetDetection();
        else refreshPanelUI();
    }
    if (btn) btn.classList.toggle('wl-btn-hidden', isPanelOpen);
}

function closePanel() {
    panelLayoutObserver?.disconnect();
    window.removeEventListener('resize', positionPanel);
    isPanelOpen = false;
    isPanelPinned = false;
    const panel = document.getElementById('wl-panel');
    const btn = document.getElementById('wl-trigger-btn');
    if (panel) {
        closeModeMenu(panel);
        panel.classList.remove('wl-panel-open');
        const pinBtn = panel.querySelector('#wl-panel-pin');
        if (pinBtn) pinBtn.classList.remove('wl-pinned');
    }
    if (btn) btn.classList.remove('wl-btn-hidden');
}

// ============================================================
// Panel HTML — generated from the module registry
// ============================================================

function buildSelectRow(key, label, options) {
    const optionHTML = Object.entries(options)
        .map(([val, text]) => `<option value="${val}">${text}</option>`)
        .join('');

    return `
        <div class="wl-control-row">
            <label class="wl-label">${label}</label>
            <select class="wl-select" data-key="${key}">${optionHTML}</select>
        </div>
    `;
}

function buildToggleRow(key, label, icon) {
    const iconHtml = icon ? `<i class="fa-solid ${icon} wl-toggle-icon"></i>` : '';
    return `
        <div class="wl-control-row">
            <label class="wl-label">${iconHtml}${label}</label>
            <label class="wl-toggle">
                <input type="checkbox" data-key="${key}">
                <span class="wl-toggle-slider"></span>
            </label>
        </div>
    `;
}

/**
 * Build controls section HTML from a UI_SECTIONS entry.
 * Generates toggle rows and select rows from the registry.
 */
function buildSectionHTML(section) {
    let rows = '';

    // Sampler preset dropdown — first element in Parameters section
    if (section.id === 'parameters') {
        rows += buildSamplerDropdownHTML();
    }

    // Custom prefix (hand-coded controls like tense/pov)
    if (section.prefix) {
        rows += parsePrefixSelects(section.prefix);
    }

    // Exclusive group selects
    if (section.groups) {
        for (const groupKey of section.groups) {
            const group = EXCLUSIVE_GROUPS[groupKey];
            if (!group) continue;
            rows += buildSelectRow(groupKey, group.label, getGroupOptions(groupKey));
            if (groupKey === 'narratorType') {
                rows += '<div class="wl-setting-hint" id="wl-narrator-hint"></div>';
            }
        }
    }

    // Toggle rows — auto-collected by category from TOGGLES + TRACKERS
    if (section.category) {
        const toggles = getTogglesByCategory(section.category);
        for (const toggle of toggles) {
            if (toggle.key === 'mainUserAutonomy') continue;
            rows += buildToggleRow(toggle.key, toggle.label, toggle.icon);
            if (toggle.hint) {
                rows += `<div class="wl-setting-hint">${toggle.hint}</div>`;
            }
        }
    }

    // Explicit toggle list (overrides category collection)
    if (section.toggles) {
        for (const key of section.toggles) {
            const def = TOGGLES[key];
            if (!def) continue;
            rows += buildToggleRow(key, def.label, def.icon);
            if (def.hint) {
                rows += `<div class="wl-setting-hint">${def.hint}</div>`;
            }
        }
    }

    // Custom suffix (e.g. Run Trackers button)
    if (section.suffix) {
        rows += section.suffix;
    }

    const collapsibleClass = section.collapsible ? ' wl-collapsible' : '';
    const collapsedClass = section.collapsed ? ' wl-collapsed' : '';
    const chevronHtml = section.collapsible ? '<span class="wl-section-chevron">▸</span>' : '';

    return `
        <div class="wl-section${collapsibleClass}${collapsedClass}" data-section="${section.id}">
            <div class="wl-section-header">${chevronHtml}${section.label}</div>
            <div class="wl-section-body">${rows}</div>
        </div>`;
}

/**
 * Parse the prefix mini-DSL for non-registry selects (tense, pov).
 * Format: __SELECT:key:Label:val1=Label1,val2=Label2__
 */
function parsePrefixSelects(prefix) {
    let html = '';
    const re = /__SELECT:(\w+):([^:]+):(.+?)__/g;
    let match;
    while ((match = re.exec(prefix)) !== null) {
        const [, key, label, optStr] = match;
        const options = {};
        for (const pair of optStr.split(',')) {
            const [val, text] = pair.split('=');
            options[val] = text;
        }
        html += buildSelectRow(key, label, options);
    }
    return html;
}

function buildWhiteLotusChooseBanner() {
    return `
        <div class="wl-choose-banner wl-choose-banner-lotus">
            <span class="wl-choose-mark" aria-hidden="true">蓮</span>
            <div><strong>Choose</strong><span>Shape White Lotus to fit this story and model.</span></div>
        </div>`;
}

function buildPanelHTML() {
    // Build controls view sections from the registry
    let controlSections = '';
    for (const section of UI_SECTIONS) {
        controlSections += buildSectionHTML(section);
    }

    return `
        <div class="wl-panel-header">
            <div class="wl-panel-title-group">
                <button class="wl-panel-mode-trigger" id="wl-mode-trigger" type="button" aria-controls="wl-mode-menu" aria-expanded="false" title="Choose a Chat Completion preset">
                    ${flowerIcon('wl-mode-flower', getDetectedPresetMode() || PRESET_MODES.WHITE_LOTUS)}
                    <span class="wl-panel-title">White Lotus</span>
                    <svg class="wl-mode-caret" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>
                </button>
                <div class="wl-panel-menu" id="wl-mode-menu" role="group" aria-label="Chat Completion presets"></div>
                <button class="wl-installer-btn wl-hidden" id="wl-installer-btn" type="button" title="Install or update the bundled White Lotus preset"></button>
            </div>
            <div class="wl-panel-header-actions">
                <div class="wl-panel-pin" id="wl-panel-pin" title="Pin panel open"><i class="fa-solid fa-thumbtack"></i></div>
                <div class="wl-panel-gear" id="wl-panel-gear" title="Settings">⚙</div>
                <div class="wl-panel-close" id="wl-panel-close">✕</div>
            </div>
        </div>
        <div class="wl-panel-body">

            <!-- ═══ CONTROLS VIEW ═══ -->
            <div class="wl-view" id="wl-view-controls">

            <!-- Status -->
            <div class="wl-panel-status" id="wl-status">
                <span class="wl-status-dot"></span>
                <span class="wl-status-text">Detecting preset...</span>
            </div>
            <div class="wl-control-row wl-hidden" id="wl-text-row">
                <label class="wl-label" for="wl-text-enabled">Use White Lotus for Text Completion</label>
                <label class="wl-toggle">
                    <input type="checkbox" id="wl-text-enabled" aria-label="Use White Lotus for Text Completion">
                    <span class="wl-toggle-slider"></span>
                </label>
            </div>

            <div id="wl-mode-controls">
                ${buildWhiteLotusChooseBanner()}
                ${controlSections}
            </div>

            <div id="pb-mode-controls" class="wl-hidden">
                ${buildPlumBlossomControlsHTML(buildSamplerDropdownHTML('pb-sampler-preset'))}
            </div>

            <div id="ch-mode-controls" class="wl-hidden">
                ${buildChrysControls(buildSamplerDropdownHTML('ch-sampler-preset'))}
            </div>

            </div><!-- end wl-view-controls -->

            <!-- ═══ SETTINGS VIEW ═══ -->
            <div class="wl-view wl-hidden" id="wl-view-settings">

                <div class="wl-settings-back" id="wl-settings-back">← Back to Controls</div>

                <!-- White Lotus tracker scheduling -->
                <div class="wl-section" id="wl-settings-tracker-gen" data-section="tracker-gen">
                    <div class="wl-section-header">Tracker Generation</div>
                    <div class="wl-section-body">
                        ${buildToggleRow('useSeparateGen', 'Use separate generation')}
                        <div class="wl-setting-hint">Move tracker instructions out of the story prompt and choose when to run them. Run Trackers always makes a separate request.</div>

                        <div class="wl-sep-gen-options" id="wl-sep-gen-options">
                            ${buildSelectRow('utilityAutoRun', 'Auto-run', {
                                every: 'Every message',
                                every_n: 'Every N messages',
                                manual: 'Manual only',
                            })}
                            <div class="wl-control-row wl-autorun-n" id="wl-autorun-n-row">
                                <label class="wl-label">N</label>
                                <input type="number" class="wl-input-number" data-key="utilityAutoRunInterval" min="2" max="10" value="3">
                            </div>
                        </div>
                    </div>
                </div>

                <!-- Plum Blossom analysis scheduling -->
                <div class="wl-section wl-hidden" id="pb-settings-analysis-gen" data-section="analysis-gen">
                    <div class="wl-section-header">Analysis Generation</div>
                    <div class="wl-section-body">
                        ${buildToggleRow('plumBlossomSeparateAnalysis', 'Use separate generation')}
                        <div class="wl-setting-hint">When on, scene analysis runs as a separate AI call instead of inline with narration.</div>

                        <div class="wl-sep-gen-options" id="pb-sep-gen-options">
                            ${buildSelectRow('plumBlossomAnalysisAutoRun', 'Auto-run', {
                                every: 'Every message',
                                every_n: 'Every N messages',
                                manual: 'Manual only',
                            })}
                            <div class="wl-control-row" id="pb-autorun-n-row">
                                <label class="wl-label">N</label>
                                <input type="number" class="wl-input-number" data-key="plumBlossomAnalysisAutoRunInterval" min="2" max="10" value="3">
                            </div>
                            <div class="wl-setting-hint">Manual Run Analysis remains available at any interval.</div>
                        </div>
                    </div>
                </div>

                <!-- Shared sidecar parameters -->
                <div class="wl-section" data-section="gen-params">
                    <div class="wl-section-header">Sidecar Generation</div>
                    <div class="wl-section-body">
                        <div class="wl-control-row">
                            <label class="wl-label">Connection</label>
                            <select class="wl-select" id="wl-utility-profile">
                                <option value="">Current model</option>
                            </select>
                        </div>
                        <div class="wl-setting-hint" id="wl-profile-hint">Use a saved Connection Profile for separate tracker or scene-analysis generation.</div>
                        ${buildSelectRow('utilityScanDepth', 'Scan Depth', {
                            '1': '1 pair',
                            '2': '2 pairs',
                            '3': '3 pairs',
                        })}
                        <div class="wl-control-row">
                            <label class="wl-label">Temperature</label>
                            <input type="number" class="wl-input-number" data-key="utilityTemperature" min="0" max="1.5" step="0.1" value="0.7">
                        </div>
                        <div class="wl-setting-hint">Temperature applies to saved Connection Profiles. “Current model” uses the active SillyTavern sampler settings.</div>
                        <div class="wl-control-row">
                            <label class="wl-label">Max Tokens</label>
                            <input type="number" class="wl-input-number" data-key="utilityMaxTokens" min="500" max="2000" step="100" value="1000">
                        </div>
                    </div>
                </div>

                <!-- Custom Trackers -->
                <div class="wl-section" id="wl-settings-custom-trackers" data-section="custom-trackers">
                    <div class="wl-section-header" style="display:flex;justify-content:space-between;align-items:center;">
                        <span>Custom Trackers</span>
                        <span class="wl-ct-add" id="wl-ct-add" title="Add custom tracker" style="cursor:pointer;font-size:1em;opacity:0.5;line-height:1;">+</span>
                    </div>
                    <div class="wl-section-body" id="wl-ct-list"></div>
                    <div class="wl-setting-hint">User-defined trackers for sep-gen pipeline. Each needs a bracket tag, prompt, and regex for rendering.</div>
                </div>

                <div class="wl-section wl-collapsible wl-collapsed" data-section="preset-integrity">
                    <div class="wl-section-header"><span class="wl-section-chevron">▸</span>Advanced Preset Integrity</div>
                    <div class="wl-section-body">
                        <div class="wl-control-row">
                            <span class="wl-label">Status</span>
                            <span id="wl-integrity-status">Checking…</span>
                        </div>
                        <div class="wl-setting-hint" id="wl-integrity-detail">Compares the preset's embedded version and required White Lotus prompt blocks.</div>
                    </div>
                </div>

                <!-- About -->
                <div class="wl-about-text">White Lotus Extension v0.7.4 · WL ${BUNDLED_VERSION} · PB ${BUNDLED_PB_VERSION} · Chrysanthemum ${BUNDLED_CHRYS_VERSION}</div>

            </div><!-- end wl-view-settings -->

        </div>

        <!-- ═══ PAYLOAD FOOTER ═══ -->
        <div class="wl-panel-footer" id="wl-panel-footer">
            <div class="wl-payload-label">
                <span id="wl-payload-title">Last preset payload</span>
                <span class="wl-payload-badge" id="wl-payload-count">—</span>
            </div>
            <div class="wl-payload-breakdown" id="wl-payload-breakdown"></div>
        </div>
    `;
}

// ============================================================
// Prompt Manager DOM Sync
// When WL toggles a prompt, reflect the change in ST's preset panel.
// ============================================================

/**
 * Get all prompt IDs that could be visually affected by a setting change.
 * Used to sync ST's Prompt Manager list after WL sidebar changes.
 */
function getAffectedPromptIds(key) {
    const ids = [];

    if (key === 'plumBlossomSeparateAnalysis') {
        ids.push(PB_ANALYZE_SCENE_PROMPT_ID);
    } else if (key in TOGGLES) {
        ids.push(...TOGGLES[key].promptIds);
    } else if (key in TRACKERS) {
        ids.push(TRACKERS[key].promptId);
        // Tracker format rules may flip when any tracker toggles
        if (INFRA.trackerFormatRulesId) ids.push(INFRA.trackerFormatRulesId);
    } else if (key in EXCLUSIVE_GROUPS) {
        const group = EXCLUSIVE_GROUPS[key];
        for (const opt of Object.values(group.options)) {
            if (opt.promptId) ids.push(opt.promptId);
        }
        if (group.masterToggleId) ids.push(group.masterToggleId);
        // Include prompt IDs from linked toggles
        if (group.linkedToggles) {
            for (const toggleKey of Object.keys(group.linkedToggles)) {
                const toggle = TOGGLES[toggleKey];
                if (toggle) ids.push(...toggle.promptIds);
            }
        }
    }

    return ids;
}

/**
 * Sync the visual state of prompt entries in ST's Prompt Manager list.
 * Updates the toggle icon and disabled class to match the actual prompt order state.
 */
function syncPromptManagerDOM(identifiers) {
    if (isTextCompletion()) return;
    const order = getActivePromptOrder();

    for (const id of identifiers) {
        const li = document.querySelector(`li[data-pm-identifier="${id}"]`);
        if (!li) continue;

        const orderEntry = order.find(e => e.identifier === id);
        if (!orderEntry) continue;

        const isEnabled = orderEntry.enabled;

        // Toggle disabled class
        li.classList.toggle('completion_prompt_manager_prompt_disabled', !isEnabled);

        // Toggle the icon
        const toggleSpan = li.querySelector('.prompt-manager-toggle-action');
        if (toggleSpan) {
            toggleSpan.classList.toggle('fa-toggle-on', isEnabled);
            toggleSpan.classList.toggle('fa-toggle-off', !isEnabled);
        }
    }
}

// ============================================================
// Immediate Preset Application
// Routes setting changes to the correct preset-control function.
// Uses the registry to determine routing — no hardcoded maps.
// ============================================================

function applySettingToPreset(key, value) {
    if (isSuspended) return;
    if (key === 'plumBlossomSeparateAnalysis') {
        if (!isPlumBlossomActive) return;
        setPromptEnabled(PB_ANALYZE_SCENE_PROMPT_ID, !value);
        return;
    }

    if (!isWhiteLotusActive) return;

    // Simple toggles (tweaks, fixes, tools — including multi-prompt like Kimi)
    if (key in TOGGLES) {
        applyToggle(key, !!value);
        return;
    }

    // Tracker toggles
    if (key in TRACKERS) {
        applyTrackerToggle(key, !!value);
        return;
    }

    // Exclusive groups — includes tense/pov (4.2.0+), NSFW (masterToggleId),
    // length, narrator, diction, genre. All handled generically.
    if (key in EXCLUSIVE_GROUPS) {
        applyExclusiveGroup(key, value);
        return;
    }
}

// ============================================================
// Custom Tracker UI
// ============================================================

/** Generate a short random ID for new custom trackers */
function generateCtId() {
    return Math.random().toString(36).slice(2, 9);
}

/**
 * Render the custom tracker list in the settings panel.
 * Rebuilds the entire list from settings and wires per-card events.
 */
function renderCustomTrackerList() {
    const container = document.getElementById('wl-ct-list');
    if (!container) return;

    const settings = getSettings();
    const trackers = settings.customTrackers || [];

    if (trackers.length === 0) {
        container.innerHTML = '<div style="padding:8px 16px;font-size:0.72em;opacity:0.35;text-align:center;font-style:italic;">No custom trackers</div>';
        return;
    }

    container.innerHTML = trackers.map((ct, i) => `
        <div class="wl-ct-card" data-ct-idx="${i}" data-ct-id="${ct.id}">
            <div class="wl-ct-card-header">
                <span class="wl-ct-chevron">▾</span>
                <span class="wl-ct-name">${ct.label || 'Untitled'}</span>
                <span class="wl-ct-tag">${ct.tag || '—'}</span>
                <label class="wl-toggle wl-ct-toggle">
                    <input type="checkbox" ${ct.enabled ? 'checked' : ''} data-ct-field="enabled">
                    <span class="wl-toggle-slider"></span>
                </label>
            </div>
            <div class="wl-ct-card-body" style="display:none;">
                <div class="wl-ct-field-row">
                    <div class="wl-ct-field" style="flex:1;">
                        <div class="wl-ct-field-label">Label</div>
                        <input class="wl-ct-input" data-ct-field="label" value="${escAttr(ct.label || '')}">
                    </div>
                    <div class="wl-ct-field" style="width:60px;">
                        <div class="wl-ct-field-label">Tag</div>
                        <input class="wl-ct-input" data-ct-field="tag" value="${escAttr(ct.tag || '')}">
                    </div>
                </div>
                <div class="wl-ct-field-row" style="padding:2px 0;">
                    <span style="font-size:0.72em;color:var(--wl-text-muted);">Multi-entry</span>
                    <label class="wl-toggle" style="width:26px;height:13px;">
                        <input type="checkbox" ${ct.multiEntry ? 'checked' : ''} data-ct-field="multiEntry">
                        <span class="wl-toggle-slider"></span>
                    </label>
                </div>
                <div class="wl-ct-field">
                    <div class="wl-ct-field-label">Prompt</div>
                    <textarea class="wl-ct-input wl-ct-textarea wl-ct-textarea-tall" data-ct-field="prompt">${escHtml(ct.prompt || '')}</textarea>
                </div>
                <div class="wl-ct-field">
                    <div class="wl-ct-field-label">Regex find</div>
                    <textarea class="wl-ct-input wl-ct-textarea" data-ct-field="regexFind">${escHtml(ct.regexFind || '')}</textarea>
                </div>
                <div class="wl-ct-field">
                    <div class="wl-ct-field-label">Regex replace</div>
                    <textarea class="wl-ct-input wl-ct-textarea" data-ct-field="regexReplace">${escHtml(ct.regexReplace || '')}</textarea>
                </div>
                <div style="display:flex;justify-content:flex-end;gap:6px;margin-top:6px;padding-top:4px;border-top:1px solid var(--wl-border);">
                    <span class="wl-ct-action wl-ct-delete" data-ct-action="delete">delete</span>
                    <span class="wl-ct-action" data-ct-action="duplicate">duplicate</span>
                </div>
            </div>
        </div>
    `).join('');

    // Wire per-card events
    container.querySelectorAll('.wl-ct-card').forEach(card => {
        const idx = parseInt(card.dataset.ctIdx, 10);

        // Expand/collapse
        card.querySelector('.wl-ct-card-header').addEventListener('click', (e) => {
            if (e.target.closest('.wl-ct-toggle')) return;
            const body = card.querySelector('.wl-ct-card-body');
            const chevron = card.querySelector('.wl-ct-chevron');
            const open = body.style.display !== 'none';
            body.style.display = open ? 'none' : '';
            chevron.classList.toggle('wl-ct-chevron-open', !open);
        });

        // Field changes
        card.querySelectorAll('[data-ct-field]').forEach(input => {
            const field = input.dataset.ctField;
            const event = input.type === 'checkbox' ? 'change' : 'input';
            input.addEventListener(event, () => {
                const s = getSettings();
                const val = input.type === 'checkbox' ? input.checked : input.value;
                s.customTrackers[idx][field] = val;
                if (isWhiteLotusActive && !isSuspended && field === 'enabled') refreshTrackerOverlays(true);
                saveSettingsDebounced();

                // Update collapsed card display
                if (field === 'label') card.querySelector('.wl-ct-name').textContent = val || 'Untitled';
                if (field === 'tag') card.querySelector('.wl-ct-tag').textContent = val || '—';
            });
        });

        // Actions
        card.querySelectorAll('[data-ct-action]').forEach(btn => {
            btn.addEventListener('click', () => {
                const s = getSettings();
                if (btn.dataset.ctAction === 'delete') {
                    s.customTrackers.splice(idx, 1);
                } else if (btn.dataset.ctAction === 'duplicate') {
                    const clone = JSON.parse(JSON.stringify(s.customTrackers[idx]));
                    clone.id = generateCtId();
                    clone.label += ' (copy)';
                    s.customTrackers.splice(idx + 1, 0, clone);
                }
                saveSettingsDebounced();
                renderCustomTrackerList();
                if (isWhiteLotusActive && !isSuspended) refreshTrackerOverlays(true);
            });
        });
    });
}

/** Escape for HTML attributes */
function escAttr(s) {
    return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Escape for HTML content */
function escHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ============================================================
// Panel Event Wiring
// ============================================================

function syncWhiteLotusControls(panel, settings) {
    panel.querySelector('#wl-narrator-hint').textContent = settings.narratorType === 'storyteller'
        ? 'Storyteller can write for your persona.'
        : 'You control your persona’s actions, thoughts and dialogue.';
    const hyper = panel.querySelector('input[data-key="toolHyperMode"]');
    hyper.disabled = !isWhiteLotusActive || isSuspended || !settings.toolBrainstorm;
    hyper.checked = !!settings.toolBrainstorm && !!settings.toolHyperMode;
    hyper.closest('.wl-control-row').title = settings.toolBrainstorm ? '' : 'Enable Brainstorm to use Hyper-Mode.';
    for (const key of ['stMainPrompt', 'stEnhanceDefinitions', 'stAuxiliaryPrompt', 'stJailbreak']) {
        panel.querySelector('input[data-key="' + key + '"]').closest('.wl-control-row')
            .classList.toggle('wl-hidden', isTextCompletion());
    }
}

function wirePanelEvents(panel) {
    panel.querySelector('#wl-text-enabled').addEventListener('change', (event) => {
        if (!isTextCompletion()) return;
        setSetting('textCompletionEnabled', event.target.checked);
        if (!event.target.checked) clearTextPrompts();
        refreshPresetDetection();
    });
    // Close button
    panel.querySelector('#wl-panel-close')?.addEventListener('click', closePanel);

    // Installer button (Install / Update bundled preset)
    panel.querySelector('#wl-installer-btn')?.addEventListener('click', handleInstallerClick);
    updateInstallerButton();

    const modeTrigger = panel.querySelector('#wl-mode-trigger');
    modeTrigger?.addEventListener('click', () => togglePresetMode(panel));
    const menu = panel.querySelector('#wl-mode-menu');
    menu.addEventListener('keydown', event => {
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const items = [...menu.querySelectorAll('button')];
        const offset = event.key === 'ArrowDown' ? 1 : -1;
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
            : (items.indexOf(event.target) + offset + items.length) % items.length;
        items[next]?.focus();
    });

    panel.addEventListener('keydown', event => {
        if (event.key === 'Escape' && panel.querySelector('#wl-mode-menu').classList.contains('wl-menu-open')) {
            closeModeMenu(panel);
            modeTrigger.focus();
        }
    });
    panel.querySelector('#ch-mode-controls').addEventListener('change', event => {
        if (getActivePresetMode() !== PRESET_MODES.CHRYSANTHEMUM || main_api !== 'openai') return;
        const input = event.target;
        if (!input.matches('#ch-length, [data-ch-toggle]')) return;
        chrys = detectChrysanthemum(oai_settings, getActivePromptOrder(), oai_settings.preset_settings_openai);
        const ids = changeChrysOption(input, chrys);
        if (!ids.length) return;
        saveSettingsDebounced();
        syncPromptManagerDOM(ids);
        refreshChrysControls(event.currentTarget, chrys, false);
        refreshPayloadDisplay();
    });

    // Collapsible section headers
    panel.querySelectorAll('.wl-section.wl-collapsible .wl-section-header').forEach(header => {
        header.addEventListener('click', () => {
            const section = header.closest('.wl-section');
            if (section) section.classList.toggle('wl-collapsed');
        });
    });

    // Pin button — toggle pinned state (prevents click-outside close)
    panel.querySelector('#wl-panel-pin')?.addEventListener('click', () => {
        isPanelPinned = !isPanelPinned;
        const pinBtn = panel.querySelector('#wl-panel-pin');
        if (pinBtn) {
            pinBtn.classList.toggle('wl-pinned', isPanelPinned);
            pinBtn.title = isPanelPinned ? 'Unpin panel' : 'Pin panel open';
        }
    });

    // Gear icon — toggle between controls and settings views
    panel.querySelector('#wl-panel-gear')?.addEventListener('click', () => {
        const controls = panel.querySelector('#wl-view-controls');
        const settings = panel.querySelector('#wl-view-settings');
        if (!controls || !settings) return;
        controls.classList.toggle('wl-hidden');
        settings.classList.toggle('wl-hidden');
    });

    // Settings back button
    panel.querySelector('#wl-settings-back')?.addEventListener('click', () => {
        const controls = panel.querySelector('#wl-view-controls');
        const settings = panel.querySelector('#wl-view-settings');
        if (!controls || !settings) return;
        controls.classList.remove('wl-hidden');
        settings.classList.add('wl-hidden');
    });

    // Click outside to close (unless pinned)
    document.addEventListener('click', (e) => {
        if (!isPanelOpen) return;
        const panel = document.getElementById('wl-panel');
        if (panel && !e.target.closest?.('#wl-mode-trigger, #wl-mode-menu')) closeModeMenu(panel);
        if (isPanelPinned) return;
        const btn = document.getElementById('wl-trigger-btn');
        if (panel && !panel.contains(e.target) && btn && !btn.contains(e.target)) {
            closePanel();
        }
    });

    // Select changes — generic handler
    panel.querySelectorAll('.wl-select').forEach(select => {
        if (select.matches('[data-sampler-preset]')) return;
        select.addEventListener('change', (e) => {
            const key = e.target.dataset.key;
            if (!key) return;
            const value = e.target.value;
            setSetting(key, value);
            applySettingToPreset(key, value);
            syncPromptManagerDOM(getAffectedPromptIds(key));

            if (key === 'narratorType') {
                setSetting('mainUserAutonomy', EXCLUSIVE_GROUPS.narratorType.linkedToggles.mainUserAutonomy.includes(value));
                syncWhiteLotusControls(panel, getSettings());
            }

            refreshPayloadDisplay();
            log(`Setting changed: ${key} = ${value}`);
        });
    });

    // Samplers belong to the active API.
    panel.querySelectorAll('[data-sampler-preset]').forEach(sampler => {
        sampler.addEventListener('change', (e) => {
            const presetKey = e.target.value;
            if (!presetKey) return;

            const applied = applySamplerPreset(presetKey);
            if (applied) {
                setSetting(isTextCompletion() ? 'textSamplerPreset' : 'samplerPreset', presetKey);
                panel.querySelectorAll('[data-sampler-preset]').forEach(other => {
                    other.value = presetKey;
                });
                const note = getSamplerNote(presetKey);
                log(`Sampler preset applied: ${presetKey}${note ? ` (${note})` : ''}`);
            }
        });
    });

    // Toggle changes — generic handler
    panel.querySelectorAll('.wl-toggle input[type="checkbox"][data-key]').forEach(checkbox => {
        checkbox.addEventListener('change', (e) => {
            const key = e.target.dataset.key;
            const value = e.target.checked;
            setSetting(key, value);

            if (key === 'toolBrainstorm') {
                const settings = getSettings();
                applySettingToPreset('toolHyperMode', settings.toolHyperMode && value);
                syncPromptManagerDOM(getAffectedPromptIds('toolHyperMode'));
                syncWhiteLotusControls(panel, settings);
            }
            if (key in TRACKERS || key === 'useSeparateGen') {
                cancelUtilitiesGen();
                refreshTrackerOverlays(isWhiteLotusActive && !isSuspended);
            }
            // All remaining toggles are registry-managed modules
            applySettingToPreset(key, value);
            syncPromptManagerDOM(getAffectedPromptIds(key));

            refreshPayloadDisplay();
            log(`Toggle changed: ${key} = ${value}`);
        });
    });

    // Run Trackers button
    const runTrackersBtn = panel.querySelector('#wl-run-trackers');
    if (runTrackersBtn) {
        runTrackersBtn.addEventListener('click', async () => {
            if (!isWhiteLotusActive || isSuspended || isUtilitiesGenRunning()) {
                toastr.warning('Tracker generation is currently unavailable.');
                return;
            }
            if (!hasActiveTrackers()) {
                toastr.info('Enable at least one tracker first.');
                return;
            }
            runTrackersBtn.disabled = true;
            runTrackersBtn.textContent = 'Running...';
            try {
                const success = await triggerManualGen();
                if (success) {
                    toastr.success('Trackers updated.');
                }
                // Failure toasts are handled inside executeUtilitiesGen
            } catch (err) {
                logError('Manual tracker gen failed:', err);
                toastr.error('Tracker generation failed.');
            } finally {
                runTrackersBtn.disabled = !isWhiteLotusActive || isSuspended || isUtilitiesGenRunning();
                runTrackersBtn.textContent = 'Run Trackers';
            }
        });
    }

    const runAnalysisBtn = panel.querySelector('#pb-run-analysis');
    runAnalysisBtn?.addEventListener('click', async () => {
        if (!isPlumBlossomActive) {
            globalThis.toastr?.warning('Plum Blossom preset not detected.');
            return;
        }
        if (!isPlumSeparateAnalysisEnabled()) {
            globalThis.toastr?.info('Enable both Scene Analysis and Separate scene analysis first.');
            return;
        }

        runAnalysisBtn.disabled = true;
        runAnalysisBtn.textContent = 'Running...';
        try {
            const success = await executePlumAnalysis();
            if (success) globalThis.toastr?.success('Scene analysis updated.', 'Plum Blossom');
        } finally {
            runAnalysisBtn.disabled = false;
            runAnalysisBtn.textContent = 'Run Analysis';
        }
    });

    panel.querySelector('#pb-open-debug')?.addEventListener('click', openPlumDebugInspector);

    wirePlumBlossomControls(panel.querySelector('#pb-mode-controls'), {
        syncPromptManager: syncPromptManagerDOM,
        onChanged: refreshPanelUI,
    });

    // Settings view: number inputs
    panel.querySelectorAll('.wl-input-number').forEach(input => {
        input.addEventListener('change', (e) => {
            const key = e.target.dataset.key;
            const value = parseFloat(e.target.value);
            if (!isNaN(value)) {
                setSetting(key, value);
                log(`Setting changed: ${key} = ${value}`);
            }
        });
    });

    // Settings view: useSeparateGen toggle controls sub-option visibility
    const sepGenToggle = panel.querySelector('.wl-toggle input[data-key="useSeparateGen"]');
    if (sepGenToggle) {
        const updateSepGenVisibility = () => {
            const opts = panel.querySelector('#wl-sep-gen-options');
            if (opts) opts.style.display = sepGenToggle.checked ? '' : 'none';

            // Re-apply all tracker toggles with the new mode
            if (!isWhiteLotusActive || isSuspended) return;
            const s = getSettings();
            for (const key of TRACKER_KEYS) {
                applyTrackerToggle(key, !!s[key]);
            }

            // Sync prompt manager DOM for all tracker prompts + format rules
            const trackerIds = TRACKER_KEYS.map(k => TRACKERS[k].promptId);
            if (INFRA.trackerFormatRulesId) trackerIds.push(INFRA.trackerFormatRulesId);
            syncPromptManagerDOM(trackerIds);
        };
        sepGenToggle.addEventListener('change', updateSepGenVisibility);
        updateSepGenVisibility();
    }

    const plumSepGenToggle = panel.querySelector('.wl-toggle input[data-key="plumBlossomSeparateAnalysis"]');
    if (plumSepGenToggle) {
        const updatePlumSepGenVisibility = () => {
            const opts = panel.querySelector('#pb-sep-gen-options');
            if (opts) opts.style.display = plumSepGenToggle.checked ? '' : 'none';
            const runAnalysisBtn = panel.querySelector('#pb-run-analysis');
            if (runAnalysisBtn) {
                runAnalysisBtn.disabled = isSuspended || !isPlumBlossomActive || !isPlumSeparateAnalysisEnabled();
            }
        };
        plumSepGenToggle.addEventListener('change', updatePlumSepGenVisibility);
        updatePlumSepGenVisibility();
    }

    // Settings view: auto-run select controls N row visibility
    const autoRunSelect = panel.querySelector('.wl-select[data-key="utilityAutoRun"]');
    if (autoRunSelect) {
        const updateNVisibility = () => {
            const nRow = panel.querySelector('#wl-autorun-n-row');
            if (nRow) nRow.style.display = autoRunSelect.value === 'every_n' ? '' : 'none';
        };
        autoRunSelect.addEventListener('change', updateNVisibility);
        updateNVisibility();
    }

    const plumAutoRunSelect = panel.querySelector('.wl-select[data-key="plumBlossomAnalysisAutoRun"]');
    if (plumAutoRunSelect) {
        const updatePlumNVisibility = () => {
            const nRow = panel.querySelector('#pb-autorun-n-row');
            if (nRow) nRow.style.display = plumAutoRunSelect.value === 'every_n' ? '' : 'none';
        };
        plumAutoRunSelect.addEventListener('change', updatePlumNVisibility);
        updatePlumNVisibility();
    }

    // Custom tracker: add button
    panel.querySelector('#wl-ct-add')?.addEventListener('click', () => {
        const s = getSettings();
        s.customTrackers.push({
            id: generateCtId(),
            label: '',
            tag: 'CUSTOM',
            prompt: '',
            regexFind: '',
            regexReplace: '',
            multiEntry: false,
            enabled: false,
        });
        saveSettingsDebounced();
        renderCustomTrackerList();
    });

    // Initial render
    renderCustomTrackerList();
}

// ============================================================
// Panel UI Refresh
// ============================================================

function refreshPanelUI() {
    const panel = document.getElementById('wl-panel');
    if (!panel) return;

    const settings = getSettings();

    const viewingPlum = panelMode === PRESET_MODES.PLUM_BLOSSOM;
    const viewingChrys = panelMode === PRESET_MODES.CHRYSANTHEMUM;
    const viewingLotus = panelMode === PRESET_MODES.WHITE_LOTUS;
    const viewedPresetActive = viewingChrys ? !!chrys : viewingPlum ? isPlumBlossomActive : isWhiteLotusActive;
    const label = viewingChrys ? 'Chrysanthemum' : viewingPlum ? 'Plum Blossom' : 'White Lotus';
    closeModeMenu(panel);
    const textMode = isTextCompletion();
    const integrity = textMode ? null : installers[panelMode].state();
    panel.querySelector('#wl-text-row').classList.toggle('wl-hidden', !textMode);
    const textToggle = panel.querySelector('#wl-text-enabled');
    textToggle.checked = !!settings.textCompletionEnabled;
    textToggle.disabled = loadingTextPreset;
    const integrityStatus = panel.querySelector('#wl-integrity-status');
    const integrityDetail = panel.querySelector('#wl-integrity-detail');
    if (textMode && integrityStatus && integrityDetail) {
        integrityStatus.textContent = 'Bundled ' + BUNDLED_VERSION;
        integrityDetail.textContent = 'Text Completion uses the included White Lotus preset with your context and instruct templates.';
    } else if (integrityStatus && integrityDetail) {
        const labels = {
            not_installed: 'Not installed',
            name_conflict: 'Preset name in use',
            update_available: 'Update available',
            repair_available: 'Repair available',
            newer_than_bundled: 'Newer than bundled',
            up_to_date: 'Healthy',
        };
        integrityStatus.textContent = labels[integrity.status] || 'Unknown';
        const installed = integrity.installedVersion ? `Installed ${integrity.installedVersion}. ` : '';
        integrityDetail.textContent = integrity.status === 'name_conflict'
            ? 'A different preset already uses the bundled name. Rename it in Chat Completion to install Chrysanthemum.'
            : viewingChrys && integrity.status === 'not_installed'
                ? installed + 'Install Chrysanthemum ' + BUNDLED_CHRYS_VERSION + ' alongside existing versions.'
                : `${installed}Bundled ${integrity.bundledVersion}. Version identity and required prompt blocks are checked separately.`;
    }

    const title = panel.querySelector('.wl-panel-title');
    const active = viewingChrys && chrys ? chrysMenuLabel(oai_settings.preset_settings_openai, chrys.version) : null;
    const displayName = active?.group === 'Verse' ? 'Verse · ' + active.label : active?.label || label;
    if (title) title.textContent = displayName;
    const modeTrigger = panel.querySelector('#wl-mode-trigger');
    if (modeTrigger) {
        modeTrigger.disabled = main_api !== 'openai' || isSuspended;
        modeTrigger.querySelector('.wl-mode-caret').classList.toggle('wl-hidden', modeTrigger.disabled);
        modeTrigger.title = textMode ? 'Other presets require Chat Completion' : 'Switch Chat Completion preset';
        modeTrigger.setAttribute('aria-label', displayName + ' · ' + modeTrigger.title);
    }

    // Status indicator
    const statusDot = panel.querySelector('.wl-status-dot');
    const statusText = panel.querySelector('.wl-status-text');
    if (statusDot && statusText) {
        statusDot.classList.toggle('wl-status-active', viewedPresetActive);
        if (isSuspended && viewedPresetActive) {
            statusDot.classList.remove('wl-status-active');
            statusText.textContent = 'Paused while the preset drawer is open';
        } else if (textMode) {
            statusText.textContent = loadingTextPreset ? 'Loading White Lotus…'
                : isWhiteLotusActive ? 'White Lotus ' + detectedVersion + ' · Text Completion active · Bundled' : 'Text Completion · White Lotus off';
        } else if (viewingChrys && !chrys && integrity.status === 'not_installed') {
            statusText.textContent = 'Chrysanthemum ' + BUNDLED_CHRYS_VERSION + ' available';
        } else if (viewingChrys && chrys) {
            statusText.textContent = [displayName, chrys.version, 'Active · Installed'].filter(Boolean).join(' ');
        } else if (viewingPlum && isPlumBlossomActive) {
            statusText.textContent = `Plum Blossom${detectedPlumVersion ? ` ${detectedPlumVersion}` : ''} Active`;
        } else if (!viewingPlum && isWhiteLotusActive) {
            const label = detectedVersion ? `White Lotus ${detectedVersion}` : 'White Lotus';
            const tag = detectedVariant ? ` [${detectedVariant}]` : '';
            statusText.textContent = `${label}${tag} Active · Installed`;
        } else {
            statusText.textContent = label + ' Preset Not Active';
        }
    }

    panel.querySelector('#wl-mode-controls')?.classList.toggle('wl-hidden', !viewingLotus);
    panel.querySelector('#pb-mode-controls')?.classList.toggle('wl-hidden', !viewingPlum);
    panel.querySelector('#wl-settings-tracker-gen')?.classList.toggle('wl-hidden', !viewingLotus);
    panel.querySelector('#pb-settings-analysis-gen')?.classList.toggle('wl-hidden', !viewingPlum);
    panel.querySelector('#wl-settings-custom-trackers')?.classList.toggle('wl-hidden', !viewingLotus);
    const chrysControls = panel.querySelector('#ch-mode-controls');
    chrysControls.classList.toggle('wl-hidden', !viewingChrys);
    if (viewingChrys) refreshChrysControls(chrysControls, chrys, isSuspended);
    panel.querySelector('[data-section="gen-params"]').classList.toggle('wl-hidden', viewingChrys);
    panel.classList.toggle('wl-mode-plum', viewingPlum);
    if (viewingPlum) refreshPlumBlossomControls(panel.querySelector('#pb-mode-controls'));

    // Each view is tied only to its own preset. Samplers stay available for any
    // active ST preset, including presets unrelated to either companion.
    const whiteLotusControls = panel.querySelector('#wl-mode-controls');
    whiteLotusControls?.querySelectorAll('.wl-select, .wl-toggle input, .wl-btn').forEach(el => {
        if (el.matches('[data-sampler-preset]')) return;
        el.disabled = !isWhiteLotusActive || isSuspended || (el.id === 'wl-run-trackers' && isUtilitiesGenRunning());
    });
    const pbControls = panel.querySelector('#pb-mode-controls');
    pbControls?.querySelectorAll('.wl-select, .wl-toggle input, .wl-btn').forEach(el => {
        if (el.matches('[data-sampler-preset]')) return;
        el.disabled = !isPlumBlossomActive || isSuspended;
    });

    panel.querySelectorAll('#wl-view-settings .wl-select, #wl-view-settings .wl-toggle input, #wl-view-settings .wl-input-number, #wl-view-settings .wl-btn').forEach(el => {
        el.disabled = !viewedPresetActive || isSuspended;
    });

    // Sync select values
    panel.querySelectorAll('.wl-select').forEach(select => {
        const key = textMode && select.matches('[data-sampler-preset]') ? 'textSamplerPreset' : select.dataset.key;
        if (!key) return;
        select.value = settings[key] ?? '';
    });

    // Sync toggle values
    panel.querySelectorAll('.wl-toggle input[type="checkbox"][data-key]').forEach(checkbox => {
        const key = checkbox.dataset.key;
        checkbox.checked = !!settings[key];
    });

    const runAnalysisBtn = panel.querySelector('#pb-run-analysis');
    if (runAnalysisBtn) {
        runAnalysisBtn.disabled = isSuspended || !isPlumBlossomActive || !isPlumSeparateAnalysisEnabled();
    }
    updatePlumDebugButton(panel, isPlumBlossomActive);

    const profileHint = panel.querySelector('#wl-profile-hint');
    if (profileHint) {
        profileHint.textContent = viewingPlum
            ? 'Use a saved Connection Profile for separate scene analysis. If selected, PB will not silently fall back to the narrative model.'
            : 'Manual and automatic trackers use this connection. A failed profile will stop the request.';
    }

    syncWhiteLotusControls(panel, settings);

    // Sync number inputs
    panel.querySelectorAll('.wl-input-number').forEach(input => {
        const key = input.dataset.key;
        if (key && settings[key] !== undefined) {
            input.value = settings[key];
        }
    });

    // Update conditional visibility
    const sepGenOpts = panel.querySelector('#wl-sep-gen-options');
    if (sepGenOpts) sepGenOpts.style.display = settings.useSeparateGen ? '' : 'none';

    const plumSepGenOpts = panel.querySelector('#pb-sep-gen-options');
    if (plumSepGenOpts) plumSepGenOpts.style.display = settings.plumBlossomSeparateAnalysis ? '' : 'none';

    const nRow = panel.querySelector('#wl-autorun-n-row');
    if (nRow) nRow.style.display = settings.utilityAutoRun === 'every_n' ? '' : 'none';

    const plumNRow = panel.querySelector('#pb-autorun-n-row');
    if (plumNRow) plumNRow.style.display = settings.plumBlossomAnalysisAutoRun === 'every_n' ? '' : 'none';

    if (viewingLotus) renderCustomTrackerList();
    renderPayloadCounter(panelMode, viewedPresetActive && !isSuspended);
    updateInstallerButton(integrity);
}

// ============================================================
// Active Settings Provider
// ============================================================

function getActiveSettings() {
    if (lastTextMode !== isTextCompletion()) refreshPresetDetection();
    if (main_api !== 'openai' || isSuspended) return null; // Text prompts are applied in their own generation hook.
    // Lightweight guard — re-check signatures at generation time in case the
    // active preset changed without OAI_PRESET_CHANGED_AFTER firing.
    if (isWhiteLotusActive) {
        const { state } = classifyPromptOrder(getActivePromptOrder());
        if (state === 'none') {
            log('Active preset no longer matches WL signatures — deactivating');
            isWhiteLotusActive = false;
        }
    }

    if (!isWhiteLotusActive) return null;
    return getSettings();
}

// ============================================================
// Connection Profile Dropdown
// ============================================================

function initConnectionProfileDropdown() {
    const settings = getSettings();

    try {
        ConnectionManagerRequestService.handleDropdown(
            '#wl-utility-profile',
            settings.utilityConnectionProfile || '',
            (profile) => {
                setSetting('utilityConnectionProfile', profile?.id || '');
                log('Utility connection profile changed:', profile?.name || 'Current model');
            },
            () => {},
            () => {},
            (profile) => {
                if (getSetting('utilityConnectionProfile') === profile.id) {
                    setSetting('utilityConnectionProfile', '');
                    log('Utility connection profile deleted — reverted to current model');
                }
            },
        );
        log('Connection profile dropdown initialized');
    } catch (err) {
        log('Connection Manager not available — profile dropdown disabled:', err.message);
        const dropdown = document.getElementById('wl-utility-profile');
        if (dropdown) {
            dropdown.disabled = true;
            dropdown.title = 'Enable Connection Manager extension to use this feature';
        }
        const hint = document.getElementById('wl-profile-hint');
        if (hint) {
            hint.textContent = 'Connection Manager extension is not active. Enable it in Extensions to select a model.';
        }
    }
}

// ============================================================
// Init
// ============================================================

jQuery(async () => {
    log('Initializing...');

    const initialSettings = ensureSettings();
    panelMode = Object.values(PRESET_MODES).includes(initialSettings.panelMode)
        ? initialSettings.panelMode
        : PRESET_MODES.WHITE_LOTUS;

    createTriggerButton();
    createPanel();
    initPromptControlOwnership(() => isTextCompletion() ? null : getActivePresetMode());

    refreshPresetDetection();

    initGenerationHooks(getActiveSettings);
    initUtilitiesGen(() => isWhiteLotusActive && !isSuspended);
    initTextCompletion(enableTextPreset);
    initPlumAnalysis(() => isPlumBlossomActive && !isSuspended);
    initPlumDebugInspector(() => isPlumBlossomActive);

    // Public control surface for the UI Bedazzler preset drawer (optional peer).
    globalThis.WhiteLotus = Object.assign(globalThis.WhiteLotus || {}, {
        suspend: () => setSuspended(true),
        resume: () => setSuspended(false),
        isSuspended: () => isSuspended,
    });

    eventSource.on(event_types.CHAT_CHANGED, () => {
        refreshPresetDetection();
    });

    if (event_types.OAI_PRESET_CHANGED_AFTER) {
        eventSource.on(event_types.OAI_PRESET_CHANGED_AFTER, () => {
            refreshPresetDetection();
        });
    }

    for (const event of [event_types.MAIN_API_CHANGED, event_types.CONNECTION_PROFILE_LOADED, event_types.CUSTOM_CONNECTION_CHANGED]) {
        if (event) eventSource.on(event, () => {
            cancelUtilitiesGen();
            clearTextPrompts();
            refreshPresetDetection();
        });
    }

    initPayloadCounter(getActivePresetMode, refreshPayloadDisplay);
    initConnectionProfileDropdown();
    refreshPanelUI();

    // UI modules (drawer takeovers, Chat Design) now live in UI Bedazzler

    log('Initialized ✓');
});
