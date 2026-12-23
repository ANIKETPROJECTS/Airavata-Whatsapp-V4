import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleUserRound,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  ShieldCheck,
  Trash2,
  UserRoundPlus,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../lib/api';
import { useAuth } from '../../context/AuthContext';

interface UserProfile {
  id: string;
  name: string;
  email: string;
  active: boolean;
  access: Record<string, string[]>;
  createdAt: string;
  updatedAt: string;
}

interface ProfileForm {
  name: string;
  email: string;
  password: string;
  active: boolean;
  access: Record<string, string[]>;
}

interface PermissionSection {
  key: string;
  label: string;
  actions: string[];
}

const PERMISSION_SECTIONS: PermissionSection[] = [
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

const EMPTY_FORM: ProfileForm = {
  name: '',
  email: '',
  password: '',
  active: true,
  access: {},
};

function selectedActionCount(access: Record<string, string[]>, sections: PermissionSection[]): number {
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

export default function UserProfilesTab() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const visiblePermissionSections = PERMISSION_SECTIONS.filter(section =>
    section.key === 'dashboard' || section.key === 'notifications' ||
    !user?.permissions?.length || user.permissions.includes(section.key),
  );
  const [editingProfile, setEditingProfile] = useState<UserProfile | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<ProfileForm>(EMPTY_FORM);
  const [expandedSections, setExpandedSections] = useState<string[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<UserProfile | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!formOpen) return;
    const frame = window.requestAnimationFrame(() => {
      const editor = formRef.current;
      const scrollContainer = editor?.closest<HTMLElement>('.airavata-page-content');
      if (editor && scrollContainer) {
        const editorTop = editor.getBoundingClientRect().top;
        const containerTop = scrollContainer.getBoundingClientRect().top;
        scrollContainer.scrollTo({
          top: scrollContainer.scrollTop + editorTop - containerTop - 16,
          behavior: 'smooth',
        });
      } else {
        editor?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      nameInputRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [formOpen, editingProfile?.id]);

  const profilesQuery = useQuery<{ profiles: UserProfile[]; maxProfiles?: number | null }>({
    queryKey: ['user-profiles'],
    queryFn: () => api.get('/user-profiles'),
  });

  const closeForm = () => {
    setFormOpen(false);
    setEditingProfile(null);
    setForm(EMPTY_FORM);
    setExpandedSections([]);
  };

  const createMutation = useMutation({
    mutationFn: (payload: Omit<ProfileForm, 'active'>) =>
      api.post<{ profile: UserProfile }>('/user-profiles', payload),
    onSuccess: () => {
      toast.success('Staff profile created');
      void queryClient.invalidateQueries({ queryKey: ['user-profiles'] });
      closeForm();
    },
    onError: (error: Error) => toast.error(error.message || 'Could not create this profile'),
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: Omit<ProfileForm, 'password'> & { password?: string } }) =>
      api.put<{ profile: UserProfile }>(`/user-profiles/${id}`, payload),
    onSuccess: () => {
      toast.success('Staff profile updated');
      void queryClient.invalidateQueries({ queryKey: ['user-profiles'] });
      closeForm();
    },
    onError: (error: Error) => toast.error(error.message || 'Could not update this profile'),
  });

  const statusMutation = useMutation({
    mutationFn: ({ id, active }: { id: string; active: boolean }) =>
      api.put<{ profile: UserProfile }>(`/user-profiles/${id}`, { active }),
    onSuccess: ({ profile }) => {
      toast.success(`${profile.name} is now ${profile.active ? 'active' : 'inactive'}`);
      void queryClient.invalidateQueries({ queryKey: ['user-profiles'] });
    },
    onError: (error: Error) => toast.error(error.message || 'Could not change this profile status'),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.delete<{ ok: true }>(`/user-profiles/${id}`),
    onSuccess: () => {
      toast.success('Staff profile removed');
      void queryClient.invalidateQueries({ queryKey: ['user-profiles'] });
      setDeleteTarget(null);
    },
    onError: (error: Error) => toast.error(error.message || 'Could not remove this profile'),
  });

  const beginCreate = () => {
    const maxProfiles = profilesQuery.data?.maxProfiles;
    const currentProfiles = profilesQuery.data?.profiles.length ?? 0;
    if (maxProfiles != null && currentProfiles >= maxProfiles) {
      toast.error('This workspace has reached its staff profile limit. Contact your administrator to increase it or remove a profile.');
      return;
    }
    setEditingProfile(null);
    setForm({ ...EMPTY_FORM, access: { dashboard: ['read'] } });
    setExpandedSections([]);
    setFormOpen(true);
  };

  const beginEdit = (profile: UserProfile) => {
    if (formOpen && editingProfile?.id === profile.id) {
      closeForm();
      return;
    }
    setEditingProfile(profile);
    setForm({
      name: profile.name,
      email: profile.email,
      password: '',
      active: profile.active,
      access: Object.fromEntries(
        Object.entries(profile.access ?? {}).map(([key, actions]) => [key, [...actions]]),
      ),
    });
    setExpandedSections([]);
    setFormOpen(true);
  };

  const toggleSection = (key: string) => {
    setExpandedSections(current =>
      current.includes(key) ? current.filter(section => section !== key) : [...current, key],
    );
  };

  const setAction = (section: PermissionSection, action: string, checked: boolean) => {
    setForm(current => {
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
      const access = { ...current.access };
      if (checked) access[section.key] = [...section.actions];
      else delete access[section.key];
      return { ...current, access };
    });
  };

  const submitForm = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = form.name.trim();
    const email = form.email.trim();
    if (!name || !email || (!editingProfile && !form.password)) {
      toast.error('Enter a name, email address, and password to continue');
      return;
    }
    const allowedSectionKeys = new Set(visiblePermissionSections.map(section => section.key));
    const access = Object.fromEntries(
      Object.entries(form.access)
        .filter(([key]) => allowedSectionKeys.has(key))
        .map(([key, actions]) => [key, [...actions]]),
    );
    if (editingProfile) {
      const payload: Omit<ProfileForm, 'password'> & { password?: string } = {
        name,
        email,
        active: form.active,
        access,
      };
      if (form.password.trim()) payload.password = form.password;
      updateMutation.mutate({ id: editingProfile.id, payload });
    } else {
      createMutation.mutate({ name, email, password: form.password, access });
    }
  };

  const isSaving = createMutation.isPending || updateMutation.isPending;
  const profiles = profilesQuery.data?.profiles ?? [];
  const maxProfiles = profilesQuery.data?.maxProfiles ?? null;
  const atProfileLimit = maxProfiles !== null && profiles.length >= maxProfiles;

  return (
    <div className="space-y-5 p-4 sm:p-6" data-testid="user-profiles-tab">
      <header className="flex flex-col gap-4 border-b border-gray-200 pb-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-gray-900">Staff login profiles</h2>
            <p className="mt-1 max-w-2xl text-sm leading-5 text-gray-500">
              Give each teammate their own sign-in and choose exactly what they can access. Your owner login stays private.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={beginCreate}
          disabled={profilesQuery.isLoading || atProfileLimit}
          title={atProfileLimit ? 'This workspace has reached its staff profile limit' : undefined}
          data-testid="button-add-profile"
          className="inline-flex shrink-0 items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-primary/90 focus:outline-none focus:ring-2 focus:ring-primary/30 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Plus className="h-4 w-4" />
          Add staff profile
        </button>
      </header>

      {formOpen && (
          <form
            ref={formRef}
            id="user-profile-editor"
            onSubmit={submitForm}
            aria-labelledby="user-profile-editor-title"
            className="overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm"
            data-testid="form-user-profile"
          >
            <div className="flex items-start justify-between gap-3 border-b border-gray-100 bg-gray-50/80 px-4 py-4 sm:px-5">
              <div>
                <h3 id="user-profile-editor-title" className="text-sm font-semibold text-gray-900">
                  {editingProfile ? 'Edit staff profile' : 'Create a staff profile'}
                </h3>
                <p className="mt-1 text-xs text-gray-500">
                  {editingProfile ? 'Update their login details and workspace access.' : 'Set up a separate login for a teammate.'}
                </p>
              </div>
              <button
                type="button"
                onClick={closeForm}
                aria-label="Close profile form"
                data-testid="button-close-profile-form"
                className="rounded-md p-1 text-gray-400 transition hover:bg-white hover:text-gray-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-5 p-4 sm:p-5">
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="space-y-1.5">
                <span className="text-xs font-semibold text-gray-700">Full name</span>
                <input
                  ref={nameInputRef}
                  required
                  value={form.name}
                  onChange={event => setForm(current => ({ ...current, name: event.target.value }))}
                  placeholder="e.g. Amina Rahman"
                  autoComplete="name"
                  data-testid="input-profile-name"
                  className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2.5 text-sm text-gray-900 outline-none transition placeholder:text-gray-400 focus:border-primary/50 focus:ring-2 focus:ring-primary/10"
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-semibold text-gray-700">Email address</span>
                <input
                  required
                  type="email"
                  value={form.email}
                  onChange={event => setForm(current => ({ ...current, email: event.target.value }))}
                  placeholder="name@business.com"
                  autoComplete="email"
                  data-testid="input-profile-email"
                  className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2.5 text-sm text-gray-900 outline-none transition placeholder:text-gray-400 focus:border-primary/50 focus:ring-2 focus:ring-primary/10"
                />
              </label>
              <label className="space-y-1.5 sm:col-span-2">
                <span className="text-xs font-semibold text-gray-700">
                  {editingProfile ? 'New password' : 'Temporary password'}
                  {editingProfile && <span className="ml-1 font-normal text-gray-400">(optional — leave blank to keep current)</span>}
                </span>
                <div className="relative">
                  <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
                  <input
                    required={!editingProfile}
                    type="password"
                    value={form.password}
                    onChange={event => setForm(current => ({ ...current, password: event.target.value }))}
                    placeholder={editingProfile ? 'No change to password' : 'Create a password for this login'}
                    autoComplete={editingProfile ? 'new-password' : 'new-password'}
                    data-testid="input-profile-password"
                    className="w-full rounded-lg border border-gray-200 bg-white py-2.5 pl-9 pr-3 text-sm text-gray-900 outline-none transition placeholder:text-gray-400 focus:border-primary/50 focus:ring-2 focus:ring-primary/10"
                  />
                </div>
              </label>
            </div>

            {editingProfile && (
              <label className="flex w-fit cursor-pointer items-center gap-2.5 rounded-lg border border-gray-200 px-3 py-2.5" data-testid="control-profile-active">
                <input
                  type="checkbox"
                  checked={form.active}
                  onChange={event => setForm(current => ({ ...current, active: event.target.checked }))}
                  data-testid="input-profile-active"
                  className="h-4 w-4 rounded accent-primary"
                />
                <span className="text-sm font-medium text-gray-700">Profile is active</span>
                <span className="text-xs text-gray-400">Inactive staff cannot sign in</span>
              </label>
            )}

            <section aria-labelledby="permissions-title" className="space-y-2" data-testid="section-profile-permissions">
              <div className="flex flex-wrap items-end justify-between gap-2">
                <div>
                  <h4 id="permissions-title" className="text-sm font-semibold text-gray-800">Workspace access</h4>
                  <p className="mt-0.5 text-xs text-gray-500">Open a section to choose individual actions.</p>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setForm(current => ({
                      ...current,
                      access: Object.fromEntries(
                        visiblePermissionSections.map(section => [section.key, [...section.actions]]),
                      ),
                    }))}
                    data-testid="button-select-all-permissions"
                    className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50"
                  >
                    Select all
                  </button>
                  <button
                    type="button"
                    onClick={() => setForm(current => ({ ...current, access: { dashboard: ['read'] } }))}
                    data-testid="button-remove-all-permissions"
                    className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50"
                  >
                    Remove all
                  </button>
                  <span className="rounded-full bg-primary/10 px-2.5 py-1 text-xs font-semibold text-primary" data-testid="text-selected-permission-count">
                    {selectedActionCount(form.access, visiblePermissionSections)} selected
                  </span>
                </div>
              </div>
              <div className="divide-y divide-gray-100 overflow-hidden rounded-lg border border-gray-200">
                {visiblePermissionSections.map(section => {
                  const activeActions = form.access[section.key] ?? [];
                  const configurableActions = section.actions.filter(action => action !== 'read');
                  const expanded = expandedSections.includes(section.key);
                  const isDashboard = section.key === 'dashboard';
                  const isReadOnlySection = configurableActions.length === 0 && !isDashboard;
                  const allSelected = isDashboard ||
                    (isReadOnlySection
                      ? activeActions.includes('read')
                      : configurableActions.every(action => activeActions.includes(action)));
                  const someSelected = activeActions.length > 0;
                  return (
                    <div key={section.key} data-testid={`permission-section-${section.key}`}>
                      <div className="flex items-center gap-2 bg-white px-3 py-2.5">
                        <button
                          type="button"
                          onClick={() => toggleSection(section.key)}
                          aria-expanded={expanded}
                          data-testid={`button-expand-${section.key}`}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left"
                        >
                          {expanded
                            ? <ChevronDown className="h-4 w-4 shrink-0 text-gray-400" />
                            : <ChevronRight className="h-4 w-4 shrink-0 text-gray-400" />}
                          <span className="truncate text-sm font-medium text-gray-800">{section.label}</span>
                          {isDashboard ? (
                            <span className="rounded-full bg-green-50 px-2 py-0.5 text-[11px] font-medium text-green-700">
                              Always enabled
                            </span>
                          ) : someSelected && (
                            <span className="rounded-full bg-teal-50 px-2 py-0.5 text-[11px] font-medium text-teal-700">
                              {isReadOnlySection
                                ? 'Access granted'
                                : `${activeActions.filter(action => action !== 'read').length}/${configurableActions.length}`}
                            </span>
                          )}
                        </button>
                        {!isDashboard && <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs font-medium text-gray-500">
                          <input
                            type="checkbox"
                            checked={allSelected}
                            ref={element => {
                              if (element) element.indeterminate = someSelected && !allSelected;
                            }}
                            onChange={event => setSection(section, event.target.checked)}
                            aria-label={`${allSelected ? 'Remove all' : 'Allow all'} ${section.label} permissions`}
                            data-testid={`input-permission-all-${section.key}`}
                            className="h-4 w-4 rounded accent-primary"
                          />
                          {isReadOnlySection ? 'Access' : 'All'}
                        </label>}
                      </div>
                      {expanded && (
                        <div className="flex flex-wrap gap-x-5 gap-y-2 border-t border-gray-100 bg-gray-50/70 px-10 py-3">
                          {isDashboard ? (
                            <span className="text-xs text-gray-500">Dashboard access is included for every staff profile.</span>
                          ) : isReadOnlySection ? (
                            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-gray-600">
                              <input
                                type="checkbox"
                                checked={activeActions.includes('read')}
                                onChange={event => setAction(section, 'read', event.target.checked)}
                                data-testid={`input-permission-${section.key}-access`}
                                className="h-3.5 w-3.5 rounded accent-primary"
                              />
                              <span>Access</span>
                            </label>
                          ) : configurableActions.map(action => (
                            <label key={action} className="inline-flex cursor-pointer items-center gap-2 text-xs text-gray-600">
                              <input
                                type="checkbox"
                                checked={activeActions.includes(action)}
                                onChange={event => setAction(section, action, event.target.checked)}
                                data-testid={`input-permission-${section.key}-${action}`}
                                className="h-3.5 w-3.5 rounded accent-primary"
                              />
                              <span className="capitalize">
                                {section.key === 'contacts' && action === 'edit' ? 'Edit contact details' : action}
                              </span>
                            </label>
                          ))}
                        </div>
                      )}
                      {expanded && section.key === 'contacts' && (
                        <p className="border-t border-gray-100 bg-white px-10 py-2.5 text-xs leading-5 text-gray-500">
                          Edit lets staff change existing contact details from the contact profile. Group and tag assignments use Groups &amp; Tags permissions. Contact creation is not available here.
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
            </div>

            <div className="flex flex-col-reverse gap-2 border-t border-gray-100 bg-gray-50/80 px-4 py-3 sm:flex-row sm:justify-end sm:px-5">
              <button
                type="button"
                onClick={closeForm}
                data-testid="button-cancel-profile"
                className="rounded-lg border border-gray-200 bg-white px-4 py-2 text-sm font-medium text-gray-600 transition hover:bg-gray-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSaving}
                data-testid="button-save-profile"
                className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
                {isSaving ? 'Saving…' : editingProfile ? 'Save changes' : 'Create profile'}
              </button>
            </div>
          </form>
      )}

      <section className="space-y-3" aria-labelledby="profiles-list-title">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 id="profiles-list-title" className="text-sm font-semibold text-gray-900">People with workspace access</h3>
            <p className="mt-0.5 text-xs text-gray-500">These profiles sign in separately from the business owner.</p>
          </div>
          {!profilesQuery.isLoading && !profilesQuery.isError && (
            <span className="rounded-full bg-gray-100 px-2.5 py-1 text-xs font-medium text-gray-500" data-testid="text-profile-count">
              {profiles.length} / {maxProfiles === null ? 'Unlimited' : maxProfiles} profiles
            </span>
          )}
        </div>

        {profilesQuery.isLoading ? (
          <div className="space-y-2" aria-label="Loading staff profiles" data-testid="loading-user-profiles">
            {[0, 1, 2].map(item => (
              <div key={item} className="flex items-center gap-3 rounded-xl border border-gray-100 bg-white p-4">
                <div className="h-10 w-10 animate-pulse rounded-full bg-gray-100" />
                <div className="flex-1 space-y-2">
                  <div className="h-3 w-36 animate-pulse rounded bg-gray-100" />
                  <div className="h-2.5 w-48 max-w-full animate-pulse rounded bg-gray-100" />
                </div>
                <div className="h-7 w-16 animate-pulse rounded-full bg-gray-100" />
              </div>
            ))}
          </div>
        ) : profilesQuery.isError ? (
          <div className="rounded-xl border border-rose-200 bg-rose-50/70 px-4 py-5" role="alert" data-testid="error-user-profiles">
            <p className="text-sm font-semibold text-rose-800">Staff profiles could not be loaded</p>
            <p className="mt-1 text-xs text-rose-700">
              {profilesQuery.error instanceof Error ? profilesQuery.error.message : 'Check your connection and try again.'}
            </p>
            <button
              type="button"
              onClick={() => void profilesQuery.refetch()}
              data-testid="button-retry-user-profiles"
              className="mt-3 rounded-md border border-rose-200 bg-white px-3 py-1.5 text-xs font-semibold text-rose-800 hover:bg-rose-50"
            >
              Try again
            </button>
          </div>
        ) : profiles.length === 0 ? (
          <div className="flex flex-col items-center rounded-xl border border-dashed border-gray-300 bg-gray-50/60 px-5 py-10 text-center" data-testid="empty-user-profiles">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white text-primary shadow-sm ring-1 ring-gray-200">
              <UserRoundPlus className="h-5 w-5" />
            </div>
            <h4 className="mt-3 text-sm font-semibold text-gray-800">Your team starts here</h4>
            <p className="mt-1 max-w-sm text-xs leading-5 text-gray-500">
              Create a separate login for a teammate, then give them only the parts of the workspace they need.
            </p>
            {atProfileLimit && (
              <p className="mt-2 text-xs font-medium text-amber-700" role="status" data-testid="text-profile-limit-reached">
                Your workspace limit is {maxProfiles}. Contact your administrator to increase it.
              </p>
            )}
            <button
              type="button"
              onClick={beginCreate}
              disabled={atProfileLimit}
              data-testid="button-create-first-profile"
              className="mt-4 inline-flex items-center gap-2 rounded-lg bg-primary px-3.5 py-2 text-xs font-semibold text-white hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              Add first profile
            </button>
          </div>
        ) : (
          <div className="overflow-hidden rounded-xl border border-gray-200 bg-white divide-y divide-gray-100" data-testid="list-user-profiles">
            {profiles.map(profile => (
              <article
                key={profile.id}
                className="flex flex-col gap-3 px-4 py-4 transition hover:bg-gray-50/70 sm:flex-row sm:items-center sm:justify-between"
                data-testid={`profile-card-${profile.id}`}
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary">
                    <CircleUserRound className="h-5 w-5" />
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-gray-900" data-testid={`text-profile-name-${profile.id}`}>{profile.name}</p>
                    <p className="truncate text-xs text-gray-500" data-testid={`text-profile-email-${profile.id}`}>{profile.email}</p>
                    <p className="mt-1 text-[11px] text-gray-400" data-testid={`text-profile-access-${profile.id}`}>
                      {selectedActionCount(profile.access ?? {}, visiblePermissionSections)} permissions · Added {new Date(profile.createdAt).toLocaleDateString()}
                    </p>
                  </div>
                </div>
                <div className="flex items-center justify-between gap-3 sm:justify-end">
                  <span
                    data-testid={`status-profile-${profile.id}`}
                    className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${
                      profile.active ? 'bg-teal-50 text-teal-700' : 'bg-gray-100 text-gray-500'
                    }`}
                  >
                    {profile.active ? 'Active' : 'Inactive'}
                  </span>
                  <button
                    type="button"
                    onClick={() => statusMutation.mutate({ id: profile.id, active: !profile.active })}
                    aria-label={`${profile.active ? 'Deactivate' : 'Activate'} ${profile.name}`}
                    data-testid={`button-toggle-profile-status-${profile.id}`}
                    disabled={statusMutation.isPending}
                    className={`rounded-md border px-2.5 py-1.5 text-xs font-medium transition disabled:cursor-wait disabled:opacity-50 ${
                      profile.active
                        ? 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100'
                        : 'border-teal-200 bg-teal-50 text-teal-800 hover:bg-teal-100'
                    }`}
                  >
                    {profile.active ? 'Deactivate' : 'Activate'}
                  </button>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => beginEdit(profile)}
                      aria-label={`Edit ${profile.name}`}
                      title={`Edit ${profile.name}`}
                      aria-expanded={formOpen && editingProfile?.id === profile.id}
                      aria-controls={formOpen && editingProfile?.id === profile.id ? 'user-profile-editor' : undefined}
                      data-testid={`button-edit-profile-${profile.id}`}
                      className="rounded-lg border border-gray-200 bg-white p-2 text-gray-600 transition hover:bg-gray-100 hover:text-gray-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                    >
                      <Pencil className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(profile)}
                      aria-label={`Delete ${profile.name}`}
                      disabled={deleteMutation.isPending}
                      data-testid={`button-delete-profile-${profile.id}`}
                      className="rounded-lg p-2 text-gray-400 transition hover:bg-rose-50 hover:text-rose-600 disabled:opacity-50"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-gray-950/35 p-4"
          role="presentation"
          data-testid="dialog-delete-profile"
          onMouseDown={event => {
            if (event.target === event.currentTarget && !deleteMutation.isPending) setDeleteTarget(null);
          }}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="delete-profile-title"
            className="w-full max-w-md rounded-2xl border border-gray-200 bg-white p-5 shadow-xl"
          >
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-rose-50 text-rose-600">
              <Trash2 className="h-5 w-5" />
            </div>
            <h3 id="delete-profile-title" className="mt-4 text-base font-semibold text-gray-900">Remove this staff profile?</h3>
            <p className="mt-2 text-sm leading-5 text-gray-500">
              <span className="font-medium text-gray-700">{deleteTarget.name}</span> will no longer be able to sign in to this workspace.
              This action cannot be undone.
            </p>
            <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                disabled={deleteMutation.isPending}
                data-testid="button-cancel-delete-profile"
                className="rounded-lg border border-gray-200 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-60"
              >
                Keep profile
              </button>
              <button
                type="button"
                onClick={() => deleteMutation.mutate(deleteTarget.id)}
                disabled={deleteMutation.isPending}
                data-testid="button-confirm-delete-profile"
                className="inline-flex items-center justify-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-700 disabled:opacity-60"
              >
                {deleteMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                Remove profile
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
