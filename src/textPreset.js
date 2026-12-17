// Text Completion uses an in-memory order. Never edit the inactive Chat Completion preset.
import { main_api } from '../../../../../script.js';
import { loadBundledPreset } from './presetInstaller.js';
import { classifyPromptOrder } from './moduleRegistry.js';
import { getPresetMetadata, PRESET_IDS } from './presetMetadata.js';

// These IDs survive edits to the wrapper text and tag names.
export const TEXT_IDS = {
    lore: 'c13af72e-13d4-4f77-9963-e8ce1c181c23',
    examplesEnd: 'b40fddaf-1a08-40e2-aa54-50b92d148a66',
    logsEnd: 'e4d053d5-05b9-4ae5-a4bf-2ca9964eddde',
    userStart: 'b2ff6e81-ac2b-4c03-b8c6-4d79adda2301',
    userEnd: 'aba6fa2a-51fa-4030-88e7-617c1b4f6756',
    random: 'd6154696-9dbf-40e5-8622-38e4335cd44b',
};

let bundle = null;
let loading = null;

export const isTextCompletion = () => main_api === 'textgenerationwebui';
export const getTextPreset = () => bundle;

export async function ensureTextPreset() {
    if (bundle) return bundle;
    if (!loading) {
        loading = loadBundledPreset().then(({ preset }) => {
            const metadata = getPresetMetadata(preset);
            const order = preset.prompt_order.reduce((best, group) =>
                group.order?.length > best.length ? group.order : best, []);
            const prompts = new Map(preset.prompts.map(p => [p.identifier, p]));
            if (metadata?.id !== PRESET_IDS.WHITE_LOTUS || classifyPromptOrder(order).state !== 'current'
                || !order.some(p => p.identifier === 'chatHistory')
                || order.some(p => !prompts.has(p.identifier))
                || Object.values(TEXT_IDS).some(id => !order.some(p => p.identifier === id))) {
                throw new Error('The bundled White Lotus preset is incomplete. Update the extension and retry.');
            }
            // Cache placement separately from the mutable toggle order. Only the native
            // story-field region is replaced by the user's Text Completion template.
            const start = order.findIndex(p => p.identifier === TEXT_IDS.lore);
            const end = order.findIndex(p => p.identifier === TEXT_IDS.examplesEnd);
            const history = order.findIndex(p => p.identifier === 'chatHistory');
            if (start < 0 || end <= start || history <= end) {
                throw new Error('White Lotus could not locate the story fields in the bundled preset.');
            }
            const layout = order.flatMap((entry, index) => {
                const prompt = prompts.get(entry.identifier);
                if (prompt.marker || !prompt.content?.trim() || (index >= start && index <= end)) return [];
                const section = index > history || prompt.injection_position === 1
                    ? 'history' : index < start ? 'before' : 'after';
                return [{ entry, prompt, section }];
            });
            bundle = { order, prompts, layout, version: metadata.version };
            return bundle;
        }).finally(() => { loading = null; });
    }
    return loading;
}
