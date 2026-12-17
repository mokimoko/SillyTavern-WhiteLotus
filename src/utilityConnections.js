import { getContext } from '../../../../extensions.js';
import { ConnectionManagerRequestService } from '../../../../extensions/shared.js';

export class UtilityConnections extends ConnectionManagerRequestService {
    static getProfile(id) {
        const target = this.getModelTargets().find(item => item.id === id);
        if (!target) return super.getProfile(id);

        // Supply the Model Only route to the host request service without changing
        // the active chat connection or inserting a profile into shared settings.
        return {
            id: target.id,
            name: target.name,
            api: target.api,
            model: target.model,
            proxy: target.proxy,
            'api-url': target['api-url'],
            'custom-api-format': target['custom-api-format'],
            'secret-id': target.secretRef?.id,
        };
    }

    static getModelTargets() {
        return (getContext().extensionSettings.connectionManager?.modelTargets ?? [])
            .filter(item => item.kind === 'tauritavern.modelTarget' && item.mode === 'cc' && item.id && item.model);
    }
}

export function bindUtilityConnectionDropdown(select, getSelected, onChange) {
    const { extensionSettings, eventSource, eventTypes } = getContext();
    if (extensionSettings.disabledExtensions.includes('connection-manager')) {
        throw new Error('Connection Manager is disabled');
    }

    function render() {
        const selected = getSelected();
        select.replaceChildren(new Option('Current model', ''));
        const groups = [
            ['Model Only', UtilityConnections.getModelTargets()],
            ['Connection Profiles', extensionSettings.connectionManager?.profiles ?? []],
        ];
        for (const [label, entries] of groups) {
            const group = document.createElement('optgroup');
            group.label = label;
            for (const item of entries.filter(item => UtilityConnections.isProfileSupported(item))
                .sort((a, b) => a.name.localeCompare(b.name))) {
                group.append(new Option(item.name, item.id));
            }
            if (group.childElementCount) select.append(group);
        }
        if (selected && !Array.from(select.options).some(option => option.value === selected)) {
            select.append(new Option('Saved connection unavailable', selected));
        }
        select.value = selected;
    }

    render();
    select.addEventListener('change', () => onChange(select.value));
    eventSource.on(eventTypes.CONNECTION_PROFILE_DELETED, profile => {
        if (getSelected() === profile.id) onChange('');
        render();
    });
    for (const event of [
        eventTypes.CONNECTION_PROFILE_CREATED, eventTypes.CONNECTION_PROFILE_UPDATED,
        eventTypes.MODEL_TARGET_CREATED, eventTypes.MODEL_TARGET_UPDATED, eventTypes.MODEL_TARGET_DELETED,
    ].filter(Boolean)) eventSource.on(event, render);
}
