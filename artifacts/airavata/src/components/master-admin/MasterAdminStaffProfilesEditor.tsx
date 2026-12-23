import { useState } from 'react';
import { ChevronDown, ChevronRight, KeyRound, Loader2, Pencil, X } from 'lucide-react';
import { toast } from 'sonner';
import { masterApi } from '../../lib/api';
import {
  PERMISSION_SECTIONS,
  selectedActionCount,
  type PermissionSection,
} from '../../lib/workspaceProfilePermissions';

export interface ManagedStaffProfile {
  id: string;
  name: string;
  email: string;
  active: boolean;
  access: Record<string, string[]>;
}

type StaffProfileForm = Omit<ManagedStaffProfile, 'id'> & { password: string };

const initialForm = (profile: ManagedStaffProfile): StaffProfileForm => ({
  name: profile.name,
  email: profile.email,
  password: '',
  active: profile.active,
  access: Object.fromEntries(
    Object.entries(profile.access ?? {}).map(([section, actions]) => [section, [...actions]]),
  ),
});

const actionLabels: Record<string, string> = {
  read: 'Access',
  create: 'Create',
  edit: 'Edit',
  delete: 'Delete',
  send: 'Send',
  upload: 'Upload',
  export: 'Export',
  publish: 'Publish',
};

export function MasterAdminStaffProfilesEditor({
  ownerId,
  profiles,
  onProfileUpdated,
  onEditingChange,
}: {
  ownerId: string;
  profiles: ManagedStaffProfile[];
  onProfileUpdated: (profile: ManagedStaffProfile) => void;
  onEditingChange: (editing: boolean) => void;
}) {
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
  const [form, setForm] = useState<StaffProfileForm | null>(null);
  const [expandedSections, setExpandedSections] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  const stopEditing = () => {
    setEditingProfileId(null);
    setForm(null);
    setExpandedSections([]);
    onEditingChange(false);
  };

  const beginEdit = (profile: ManagedStaffProfile) => {
    setEditingProfileId(profile.id);
    setForm(initialForm(profile));
    setExpandedSections([]);
    onEditingChange(true);
  };

  const updateAction = (section: PermissionSection, action: string, checked: boolean) => {
    setForm(current => {
      if (!current) return current;
      const actions = new Set(current.access[section.key] ?? []);
      if (checked) {
        actions.add(action);
        if (action !== 'read' && section.actions.includes('read')) actions.add('read');
      } else if (action === 'read') {
        actions.clear();
      } else {
        actions.delete(action);
        if (![...actions].some(selected => selected !== 'read')) actions.clear();
      }
      const access = { ...current.access };
      if (actions.size) access[section.key] = [...actions];
      else delete access[section.key];
      return { ...current, access };
    });
  };

  const setSection = (section: PermissionSection, checked: boolean) => {
    if (section.key === 'dashboard') return;
    setForm(current => {
      if (!current) return current;
      const access = { ...current.access };
      if (checked) access[section.key] = [...section.actions];
      else delete access[section.key];
      return { ...current, access };
    });
  };

  const saveProfile = async () => {
    if (!editingProfileId || !form) return;
    const name = form.name.trim();
    const email = form.email.trim();
    if (!name || name.length > 100) {
      toast.error('Enter a staff name of 1 to 100 characters');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      toast.error('Enter a valid email address');
      return;
    }
    if (form.password && (form.password.length < 8 || form.password.length > 128)) {
      toast.error('Password must be between 8 and 128 characters');
      return;
    }

    const payload: {
      name: string;
      email: string;
      active: boolean;
      access: Record<string, string[]>;
      password?: string;
    } = {
      name,
      email,
      active: form.active,
      access: form.access,
    };
    if (form.password) payload.password = form.password;

    setSaving(true);
    try {
      const result = await masterApi.put<{ profile: ManagedStaffProfile }>(
        `/master-admin/users/${encodeURIComponent(ownerId)}/sub-users/${encodeURIComponent(editingProfileId)}`,
        payload,
      );
      onProfileUpdated(result.profile);
      toast.success('Staff profile updated');
      stopEditing();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Unable to update this staff profile');
    } finally {
      setSaving(false);
    }
  };

  const preventEnterSubmit = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') event.preventDefault();
  };

  return (
    <div className="mt-4 space-y-3" data-testid="list-managed-staff-profiles">
      {profiles.map(profile => {
        const assignedSections = Object.entries(profile.access ?? {})
          .filter(([, actions]) => Array.isArray(actions) && actions.length > 0);
        const isEditing = editingProfileId === profile.id;
        return (
          <article
            key={profile.id}
            className="rounded-lg border border-slate-200 bg-white p-3"
            data-testid={`managed-staff-profile-${profile.id}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-semibold text-slate-900">{profile.name || profile.email}</p>
                <p className="text-xs text-slate-500">{profile.email}</p>
              </div>
              <div className="flex items-center gap-2">
                <span className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${profile.active ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
                  {profile.active ? 'Active' : 'Inactive'}
                </span>
                <button
                  type="button"
                  onClick={() => isEditing ? stopEditing() : beginEdit(profile)}
                  disabled={saving || (editingProfileId !== null && !isEditing)}
                  aria-expanded={isEditing}
                  data-testid={`button-edit-staff-profile-${profile.id}`}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isEditing ? <X className="h-3.5 w-3.5" /> : <Pencil className="h-3.5 w-3.5" />}
                  {isEditing ? 'Cancel' : 'Edit'}
                </button>
              </div>
            </div>
            {!isEditing ? (
              <div className="mt-3 divide-y divide-slate-100 rounded-md border border-slate-100">
                {assignedSections.map(([section, actions]) => (
                  <div key={section} className="grid gap-1 px-3 py-2 text-xs sm:grid-cols-[minmax(8rem,0.7fr)_2fr]">
                    <span className="font-semibold text-slate-700">
                      {PERMISSION_SECTIONS.find(item => item.key === section)?.label ?? section}
                    </span>
                    <span className="text-slate-500">{actions.map(action => actionLabels[action] ?? action).join(' · ')}</span>
                  </div>
                ))}
                {!assignedSections.length && <p className="px-3 py-2 text-xs text-slate-500">No section access assigned.</p>}
              </div>
            ) : form && (
              <div className="mt-4 space-y-4 border-t border-slate-100 pt-4" data-testid={`form-edit-staff-profile-${profile.id}`}>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="text-xs font-semibold text-slate-600">
                    Staff name
                    <input
                      value={form.name}
                      onChange={event => setForm(current => current ? { ...current, name: event.target.value.slice(0, 100) } : current)}
                      onKeyDown={preventEnterSubmit}
                      maxLength={100}
                      autoComplete="name"
                      data-testid="input-managed-staff-name"
                      className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-normal text-slate-900"
                    />
                  </label>
                  <label className="text-xs font-semibold text-slate-600">
                    Email address
                    <input
                      type="text"
                      inputMode="email"
                      value={form.email}
                      onChange={event => setForm(current => current ? { ...current, email: event.target.value.slice(0, 254) } : current)}
                      onKeyDown={preventEnterSubmit}
                      maxLength={254}
                      autoComplete="email"
                      data-testid="input-managed-staff-email"
                      className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-normal text-slate-900"
                    />
                  </label>
                  <label className="text-xs font-semibold text-slate-600 sm:col-span-2">
                    New password <span className="font-normal text-slate-400">(optional — leave blank to keep current)</span>
                    <div className="relative">
                      <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                      <input
                        type="password"
                        value={form.password}
                        onChange={event => setForm(current => current ? { ...current, password: event.target.value.slice(0, 128) } : current)}
                        onKeyDown={preventEnterSubmit}
                        maxLength={128}
                        autoComplete="new-password"
                        placeholder="No change to password"
                        data-testid="input-managed-staff-password"
                        className="mt-1 w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-sm font-normal text-slate-900"
                      />
                    </div>
                  </label>
                </div>

                <label className="flex w-fit cursor-pointer items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-700">
                  <input
                    type="checkbox"
                    checked={form.active}
                    onChange={event => setForm(current => current ? { ...current, active: event.target.checked } : current)}
                    data-testid="input-managed-staff-active"
                    className="h-4 w-4 rounded accent-emerald-600"
                  />
                  Profile is active
                </label>

                <section className="space-y-2" aria-label="Staff section and action permissions">
                  <div className="flex flex-wrap items-end justify-between gap-2">
                    <div>
                      <h4 className="text-sm font-semibold text-slate-800">Section access and permissions</h4>
                      <p className="mt-0.5 text-xs text-slate-500">Expand a section to edit individual actions.</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setForm(current => current ? ({
                          ...current,
                          access: Object.fromEntries(
                            PERMISSION_SECTIONS.map(section => [section.key, [...section.actions]]),
                          ),
                        }) : current)}
                        data-testid="button-select-all-staff-permissions"
                        className="rounded-md border border-slate-200 px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                      >
                        Select all
                      </button>
                      <button
                        type="button"
                        onClick={() => setForm(current => current ? { ...current, access: { dashboard: ['read'] } } : current)}
                        data-testid="button-remove-all-staff-permissions"
                        className="rounded-md border border-slate-200 px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                      >
                        Remove all
                      </button>
                      <span className="rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-700" data-testid="text-managed-staff-permission-count">
                        {selectedActionCount(form.access, PERMISSION_SECTIONS)} selected
                      </span>
                    </div>
                  </div>
                  <div className="divide-y divide-slate-100 overflow-hidden rounded-lg border border-slate-200">
                    {PERMISSION_SECTIONS.map(section => {
                      const actions = form.access[section.key] ?? [];
                      const configurableActions = section.actions.filter(action => action !== 'read');
                      const isDashboard = section.key === 'dashboard';
                      const readOnly = configurableActions.length === 0 && !isDashboard;
                      const expanded = expandedSections.includes(section.key);
                      const allSelected = isDashboard || (
                        readOnly
                          ? actions.includes('read')
                          : configurableActions.every(action => actions.includes(action))
                      );
                      const hasSelected = actions.length > 0;
                      return (
                        <div key={section.key} data-testid={`managed-staff-permission-section-${section.key}`}>
                          <div className="flex items-center gap-2 bg-white px-3 py-2.5">
                            <button
                              type="button"
                              onClick={() => setExpandedSections(current => current.includes(section.key)
                                ? current.filter(item => item !== section.key)
                                : [...current, section.key])}
                              aria-expanded={expanded}
                              className="flex min-w-0 flex-1 items-center gap-2 text-left"
                            >
                              {expanded
                                ? <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
                                : <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" />}
                              <span className="truncate text-sm font-medium text-slate-800">{section.label}</span>
                              {isDashboard ? (
                                <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">Always enabled</span>
                              ) : hasSelected && (
                                <span className="rounded-full bg-teal-50 px-2 py-0.5 text-[11px] font-medium text-teal-700">
                                  {readOnly ? 'Access granted' : `${actions.filter(action => action !== 'read').length}/${configurableActions.length}`}
                                </span>
                              )}
                            </button>
                            {!isDashboard && (
                              <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs font-medium text-slate-500">
                                <input
                                  type="checkbox"
                                  checked={allSelected}
                                  ref={element => {
                                    if (element) element.indeterminate = hasSelected && !allSelected;
                                  }}
                                  onChange={event => setSection(section, event.target.checked)}
                                  aria-label={`${allSelected ? 'Remove all' : 'Allow all'} ${section.label} permissions`}
                                  className="h-4 w-4 rounded accent-emerald-600"
                                />
                                {readOnly ? 'Access' : 'All'}
                              </label>
                            )}
                          </div>
                          {expanded && (
                            <div className="flex flex-wrap gap-x-5 gap-y-2 border-t border-slate-100 bg-slate-50/70 px-10 py-3">
                              {isDashboard ? (
                                <span className="text-xs text-slate-500">Dashboard access is included for every staff profile.</span>
                              ) : section.actions.map(action => (
                                <label key={action} className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-600">
                                  <input
                                    type="checkbox"
                                    checked={actions.includes(action)}
                                    onChange={event => updateAction(section, action, event.target.checked)}
                                    className="h-3.5 w-3.5 rounded accent-emerald-600"
                                  />
                                  <span>{actionLabels[action] ?? action}</span>
                                </label>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
                <div className="flex flex-wrap justify-end gap-2 border-t border-slate-100 pt-3">
                  <button
                    type="button"
                    onClick={stopEditing}
                    disabled={saving}
                    data-testid="button-cancel-managed-staff"
                    className="rounded-lg border border-slate-200 px-3 py-2 text-sm font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => void saveProfile()}
                    disabled={saving}
                    data-testid="button-save-managed-staff"
                    className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
                  >
                    {saving && <Loader2 className="h-4 w-4 animate-spin" />}
                    {saving ? 'Saving…' : 'Save staff changes'}
                  </button>
                </div>
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}
