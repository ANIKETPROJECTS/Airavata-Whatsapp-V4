export interface PermissionSection {
  key: string;
  label: string;
  actions: string[];
}

export const PERMISSION_SECTIONS: PermissionSection[] = [
  { key: 'dashboard', label: 'Dashboard', actions: ['read'] },
  { key: 'live-chat', label: 'Live Chat', actions: ['read', 'edit', 'send', 'upload', 'delete'] },
  { key: 'contacts', label: 'Contacts', actions: ['read', 'edit', 'delete', 'upload', 'export'] },
  { key: 'create-campaign', label: 'Create Campaign', actions: ['read', 'create', 'send', 'upload'] },
  { key: 'campaigns-report', label: 'Campaign Reports', actions: ['read', 'delete', 'export'] },
  { key: 'add-template', label: 'Add Template', actions: ['read', 'create', 'send', 'upload'] },
  { key: 'manage-templates', label: 'Manage Templates', actions: ['read', 'delete'] },
  { key: 'flow-builder', label: 'Flow Builder', actions: ['read', 'create', 'edit', 'delete', 'publish', 'send', 'export'] },
  { key: 'chatbot', label: 'Chatbot', actions: ['read', 'create', 'edit', 'delete', 'publish', 'upload', 'export'] },
  { key: 'integration', label: 'Integration', actions: ['read', 'create', 'delete'] },
  { key: 'group', label: 'Contact Groups & Tags', actions: ['read', 'create', 'edit', 'delete'] },
  { key: 'catalogue', label: 'Catalogue', actions: ['read', 'create', 'edit', 'delete'] },
  { key: 'wa-pay', label: 'WhatsApp Pay', actions: ['read', 'create', 'edit'] },
  { key: 'manage', label: 'Manage Workspace', actions: ['read', 'create', 'edit', 'delete'] },
  { key: 'credits', label: 'Credits', actions: ['read'] },
  { key: 'notifications', label: 'Notifications', actions: ['read', 'edit'] },
];

export function selectedActionCount(
  access: Record<string, string[]>,
  sections: PermissionSection[],
): number {
  return sections.reduce((total, section) => {
    if (section.key === 'dashboard') return total;
    const configurableActions = section.actions.filter(action => action !== 'read');
    const selectedActions = access[section.key] ?? [];
    return total + (
      configurableActions.length > 0
        ? selectedActions.filter(action => action !== 'read').length
        : selectedActions.includes('read') ? 1 : 0
    );
  }, 0);
}
