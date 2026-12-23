import { FormEvent, useEffect, useMemo, useState } from 'react';
import { useLocation } from 'wouter';
import { ArrowDownAZ, ArrowUpAZ, BarChart3, Bell, CreditCard, FileBarChart, Grid2X2, LayoutDashboard, Link2Off, List, LogOut, PanelLeftClose, PanelLeftOpen, Plus, ReceiptText, Search, ShieldCheck, Trash2, UserRound, Users, X } from 'lucide-react';
import { toast } from 'sonner';
import { masterApi, masterTokenStorage, USER_PROFILE_CHANGED_KEY } from '../lib/api';
import { useFacebookEmbeddedSignup } from '../hooks/use-facebook-embedded-signup';
import { useConfirmDialog } from '../components/ConfirmDialog';
import ManualWhatsAppOnboarding from '../components/master-admin/ManualWhatsAppOnboarding';

const PERMISSIONS = [
  ['dashboard', 'Dashboard'], ['live-chat', 'Live Chat'], ['contacts', 'Contacts'],
  ['create-campaign', 'Create Campaign'], ['campaigns-report', 'Campaigns Report'],
  ['add-template', 'Add Template'], ['manage-templates', 'Manage Templates'],
  ['flow-builder', 'Flow Builder'], ['chatbot', 'Chatbot'], ['integration', 'Integration'],
  ['group', 'Groups'], ['catalogue', 'Catalogue'], ['wa-pay', 'WA Pay'],
  ['credits', 'Credits'], ['manage', 'Manage'], ['profile', 'Profile'],
] as const;

type ManagedUser = {
  id: string; businessName: string; email: string; phone?: string | null; timezone?: string;
  serviceStartDate?: string | null; servicePaidThroughDate?: string | null;
  role: 'admin' | 'client'; active: boolean; permissions: string[]; creditBalance: number;
  maxSubUsers?: number | null; subUserCount?: number;
  subUsers?: ManagedStaffProfile[];
  billingMode: 'unknown' | 'airavata_credits' | 'meta_direct';
  billingModeSetAt?: string | null; billingModeSetBy?: string | null;
  billingModeSetSource?: 'system_default' | 'master_admin';
  aiSmartBotEnabled: boolean; aiSmartBotKnowledge: string; aiSmartBotHasApiKey: boolean; aiSmartBotKnowledgeReady: boolean;
  protectedAccount?: boolean;
  createdAt: string; connection: {
    connected: boolean; wabaId?: string | null; phoneNumberId?: string | null;
    displayPhone?: string | null; onboardingType?: string | null; status?: string | null;
    webhookUrl?: string | null;
  };
};

type ManagedStaffProfile = {
  id: string;
  name: string;
  email: string;
  active: boolean;
  access: Record<string, string[]>;
};

type UserForm = {
  businessName: string; email: string; phone: string; serviceStartDate: string; servicePaidThroughDate: string; password: string;
  role: 'client' | 'admin'; active: boolean; permissions: string[]; maxSubUsers: number | null;
  billingMode: 'unknown' | 'airavata_credits' | 'meta_direct';
  aiSmartBotEnabled: boolean; aiSmartBotKnowledge: string;
};

type ManualMetaCredentials = {
  wabaId: string;
  phoneNumberId: string;
  accessToken: string;
  appId: string;
  appSecret: string;
  webhookVerifyToken: string;
};

type ManualMetaSaveResult = {
  clientId: string;
  webhookUrl: string;
  webhookVerifyToken: string;
  displayPhone?: string | null;
  status?: string | null;
};

const blankManualMetaCredentials: ManualMetaCredentials = {
  wabaId: '',
  phoneNumberId: '',
  accessToken: '',
  appId: '',
  appSecret: '',
  webhookVerifyToken: '',
};

function resolveManagedUserId(value: unknown): string | null {
  let candidate = value;
  if (candidate && typeof candidate === 'object') {
    const record = candidate as Record<string, unknown>;
    candidate = record.id ?? record._id ?? record.userId ?? record.$oid;
    if (candidate && typeof candidate === 'object') {
      const nested = candidate as Record<string, unknown>;
      candidate = nested.$oid ?? nested.id ?? nested._id;
    }
  }
  if (typeof candidate !== 'string') return null;
  const id = candidate.trim();
  return /^[a-f\d]{24}$/i.test(id) ? id : null;
}

type MasterNotification = {
  id: string; userId: string; businessName: string; email: string; severity: 'WARNING' | 'ERROR';
  title: string; message: string; paidThroughDate: string | null; active: boolean;
};

type CreditTransaction = {
  id: string; userId: string; user: { businessName: string; email: string } | null;
  type: string; amount: number; balanceAfter: number; description: string; createdAt: string;
};

type ViewMode = 'list' | 'grid';

const normalizePhoneInput = (value: string) => value.replace(/\D/g, '').slice(0, 10);
const formatDateOnly = (value?: string | null) => value
  ? new Date(`${value}T00:00:00`).toLocaleDateString()
  : 'Not set';
const billingModeLabel = (value?: ManagedUser['billingMode'] | null) => {
  if (value === 'meta_direct') return 'Meta direct';
  if (value === 'airavata_credits') return 'Airavata credits';
  return 'Unknown';
};
const billingModeClass = (value?: ManagedUser['billingMode'] | null) => {
  if (value === 'meta_direct') return 'bg-blue-100 text-blue-700';
  if (value === 'airavata_credits') return 'bg-emerald-100 text-emerald-700';
  return 'bg-slate-100 text-slate-600';
};

function MasterAdminUserDialog({
  selected,
  form,
  setForm,
  connectionMode,
  setConnectionMode,
  manualMetaCredentials,
  setManualMetaCredentials,
  manualMetaSaveResult,
  savingUser,
  onSubmit,
  onClose,
  onCopy,
}: {
  selected: ManagedUser | null;
  form: UserForm;
  setForm: (value: UserForm) => void;
  connectionMode: 'embedded' | 'manual';
  setConnectionMode: (value: 'embedded' | 'manual') => void;
  manualMetaCredentials: ManualMetaCredentials;
  setManualMetaCredentials: (value: ManualMetaCredentials) => void;
  manualMetaSaveResult: ManualMetaSaveResult | null;
  savingUser: boolean;
  onSubmit: (event: FormEvent) => void;
  onClose: () => void;
  onCopy: (value: string, label: string) => void;
}) {
  const inputClass = 'mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm';
  const staffProfiles = selected?.subUsers ?? [];
  const sectionLabels: Record<string, string> = Object.fromEntries(PERMISSIONS);
  sectionLabels['notifications'] = 'Notifications';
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
  const updateCredential = (key: keyof ManualMetaCredentials, value: string) => {
    setManualMetaCredentials({ ...manualMetaCredentials, [key]: value });
  };

  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
    <form onSubmit={onSubmit} className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-2xl bg-white p-6">
      <div className="mb-5 flex items-center justify-between">
        <div>
          <h2 className="text-xl font-bold">{selected ? 'Edit user' : 'Add user'}</h2>
          <p className="mt-1 text-xs text-slate-500">Billing mode controls whether future Meta pricing insights may be shown.</p>
        </div>
        <button type="button" onClick={onClose} data-testid="button-close-user-form"><X /></button>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="text-sm font-medium">Business name<input required minLength={2} maxLength={100} value={form.businessName} onChange={event => setForm({ ...form, businessName: event.target.value.slice(0, 100) })} className={inputClass} /></label>
        <label className="text-sm font-medium">Email<input required type="email" maxLength={254} value={form.email} onChange={event => setForm({ ...form, email: event.target.value })} className={inputClass} /></label>
        <label className="text-sm font-medium">Phone number<input required={!selected} pattern="[0-9]{10}" minLength={10} maxLength={10} inputMode="numeric" type="tel" value={form.phone} onChange={event => setForm({ ...form, phone: normalizePhoneInput(event.target.value) })} className={inputClass} placeholder="9876543210" /></label>
        <label className="text-sm font-medium">Service start date<input required={!selected} type="date" value={form.serviceStartDate} onChange={event => setForm({ ...form, serviceStartDate: event.target.value })} className={inputClass} /></label>
        <label className="text-sm font-medium">Paid through date <span className="font-normal text-slate-500">(optional)</span><input type="date" value={form.servicePaidThroughDate} onChange={event => setForm({ ...form, servicePaidThroughDate: event.target.value })} className={inputClass} /><span className="mt-1 block text-xs font-normal text-slate-500">Leave blank until payment is recorded.</span></label>
        <label className="text-sm font-medium">{selected ? 'New password (optional)' : 'Password'}<input required={!selected} minLength={8} maxLength={128} type="password" value={form.password} onChange={event => setForm({ ...form, password: event.target.value })} className={inputClass} /></label>
        <label className="text-sm font-medium">Role<select value={form.role} onChange={event => setForm({ ...form, role: event.target.value as UserForm['role'] })} className={inputClass}><option value="client">Client</option><option value="admin">Admin</option></select></label>
        <label className="text-sm font-medium">Billing mode<select value={form.billingMode} onChange={event => setForm({ ...form, billingMode: event.target.value as UserForm['billingMode'] })} className={inputClass}><option value="unknown">Unknown</option><option value="airavata_credits">Airavata credits</option><option value="meta_direct">Meta direct / self-billed</option></select></label>
        <label className="mt-6 flex items-center gap-2 text-sm"><input type="checkbox" checked={form.active} onChange={event => setForm({ ...form, active: event.target.checked })} />Account active</label>
      </div>

      <section className="mt-6 rounded-xl border border-sky-200 bg-sky-50 p-4" data-testid="section-whatsapp-connection-choice">
        <h3 className="font-semibold text-slate-900">WhatsApp connection</h3>
        {selected?.connection.connected ? <div className="mt-2 rounded-lg border border-emerald-200 bg-white p-3 text-sm">
          <p className="font-semibold text-emerald-800">Already connected with {selected.protectedAccount ? 'Airavata deployment credentials' : selected.connection.onboardingType === 'manual' ? 'the client’s Meta app' : 'Airavata Embedded Signup'}.</p>
          <p className="mt-1 text-xs leading-5 text-slate-600">To replace a working connection, disconnect it first from Master Admin → Connections. The current connection will remain unchanged while you edit this user.</p>
        </div> : <>
          <p className="mt-1 text-xs leading-5 text-slate-600">Keep Embedded Signup for the shared Airavata Meta app, or enter this client’s own Cloud API credentials here.</p>
          <div className="mt-3 grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="WhatsApp connection method">
            <label className={`flex cursor-pointer gap-2 rounded-lg border bg-white p-3 text-sm ${connectionMode === 'embedded' ? 'border-emerald-500 ring-1 ring-emerald-200' : 'border-slate-200'}`}>
              <input type="radio" name="connectionMode" value="embedded" checked={connectionMode === 'embedded'} onChange={() => { setConnectionMode('embedded'); setManualMetaCredentials(blankManualMetaCredentials); }} data-testid="radio-embedded-signup" />
              <span><strong className="block">Airavata Embedded Signup</strong><span className="text-xs text-slate-500">The client connects from their workspace.</span></span>
            </label>
            <label className={`flex cursor-pointer gap-2 rounded-lg border bg-white p-3 text-sm ${connectionMode === 'manual' ? 'border-emerald-500 ring-1 ring-emerald-200' : 'border-slate-200'}`}>
              <input type="radio" name="connectionMode" value="manual" checked={connectionMode === 'manual'} onChange={() => setConnectionMode('manual')} data-testid="radio-client-meta-app" />
              <span><strong className="block">Client’s own Meta app</strong><span className="text-xs text-slate-500">You enter and verify the credentials.</span></span>
            </label>
          </div>
        </>}

        {!selected?.connection.connected && connectionMode === 'manual' && !manualMetaSaveResult && <div className="mt-4 space-y-3" data-testid="section-client-meta-credentials">
          <p className="text-xs leading-5 text-slate-600">Enter the client’s IDs, system user token, and app credentials. The server verifies the account before saving. Secret values are encrypted and never displayed again.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-xs font-semibold text-slate-600">WhatsApp Business Account ID<input required value={manualMetaCredentials.wabaId} onChange={event => updateCredential('wabaId', event.target.value)} autoComplete="off" data-testid="input-user-meta-waba-id" className={inputClass} /></label>
            <label className="text-xs font-semibold text-slate-600">Phone Number ID<input required value={manualMetaCredentials.phoneNumberId} onChange={event => updateCredential('phoneNumberId', event.target.value)} autoComplete="off" data-testid="input-user-meta-phone-id" className={inputClass} /></label>
            <label className="text-xs font-semibold text-slate-600 sm:col-span-2">System User access token<input required type="password" autoComplete="new-password" value={manualMetaCredentials.accessToken} onChange={event => updateCredential('accessToken', event.target.value)} data-testid="input-user-meta-access-token" className={inputClass} /></label>
            <label className="text-xs font-semibold text-slate-600">Meta App ID<input required value={manualMetaCredentials.appId} onChange={event => updateCredential('appId', event.target.value)} autoComplete="off" data-testid="input-user-meta-app-id" className={inputClass} /></label>
            <label className="text-xs font-semibold text-slate-600">Meta App Secret<input required type="password" autoComplete="new-password" value={manualMetaCredentials.appSecret} onChange={event => updateCredential('appSecret', event.target.value)} data-testid="input-user-meta-app-secret" className={inputClass} /></label>
            <label className="text-xs font-semibold text-slate-600 sm:col-span-2">Existing webhook verification token <span className="font-normal text-slate-400">(optional)</span><input type="password" autoComplete="new-password" value={manualMetaCredentials.webhookVerifyToken} onChange={event => updateCredential('webhookVerifyToken', event.target.value)} data-testid="input-user-meta-webhook-token" className={inputClass} /><span className="mt-1 block font-normal leading-5 text-slate-500">Enter the exact token already configured in Meta. Leave blank to generate one and copy it after saving.</span></label>
          </div>
        </div>}

        {manualMetaSaveResult && <div className="mt-4 space-y-3 rounded-lg border border-emerald-200 bg-white p-3" data-testid="status-user-meta-connection-saved">
          <p className="text-sm font-semibold text-emerald-800">WhatsApp credentials saved and verified.</p>
          <div><p className="text-xs font-semibold text-slate-600">Client webhook callback URL</p><div className="mt-1 flex flex-wrap items-center gap-2"><code className="min-w-0 flex-1 break-all rounded bg-slate-50 p-2 text-xs">{manualMetaSaveResult.webhookUrl}</code><button type="button" onClick={() => void onCopy(manualMetaSaveResult.webhookUrl, 'Callback URL')} data-testid="button-copy-user-webhook-url" className="rounded border px-2 py-1 text-xs font-semibold">Copy URL</button></div></div>
          <div><p className="text-xs font-semibold text-slate-600">Webhook verification token · shown once</p><div className="mt-1 flex flex-wrap items-center gap-2"><code className="min-w-0 flex-1 break-all rounded bg-slate-50 p-2 text-xs">{manualMetaSaveResult.webhookVerifyToken}</code><button type="button" onClick={() => void onCopy(manualMetaSaveResult.webhookVerifyToken, 'Webhook verification token')} data-testid="button-copy-user-webhook-token" className="rounded border px-2 py-1 text-xs font-semibold">Copy token</button></div><p className="mt-1 text-xs leading-5 text-slate-500">Use this callback URL and token in the client’s Meta app webhook configuration. The token will not be shown again after this dialog closes.</p></div>
        </div>}
      </section>

      <div className="mt-6 rounded-xl border border-violet-200 bg-violet-50 p-4">
        <label className="flex items-start gap-3 text-sm font-semibold text-slate-800"><input type="checkbox" checked={form.aiSmartBotEnabled} onChange={event => setForm({ ...form, aiSmartBotEnabled: event.target.checked })} className="mt-0.5" />Enable ATwassup Smart Bot for this user</label>
        <p className="mt-1 text-xs text-slate-600">Keyword chatbot flows take priority. AI handles unmatched text and continues for five minutes after the latest message.</p>
        <label className="mt-3 block text-sm font-medium text-slate-700">Business information for AI<textarea value={form.aiSmartBotKnowledge} onChange={event => setForm({ ...form, aiSmartBotKnowledge: event.target.value.slice(0, 12000) })} maxLength={12000} rows={6} placeholder="Add resort details, policies, FAQs, prices, location, and other approved facts." className="mt-1 w-full resize-y rounded-lg border bg-white px-3 py-2 text-sm" /><span className="mt-1 block text-xs font-normal text-slate-500">{form.aiSmartBotKnowledge.length}/12,000 characters. The model is instructed to answer only from this information.</span></label>
      </div>
      <div className="mt-5">
        <h3 className="mb-2 font-semibold">Section access</h3>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">{PERMISSIONS.map(([value, label]) => <label key={value} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.permissions.includes(value)} onChange={event => setForm({ ...form, permissions: event.target.checked ? [...form.permissions, value] : form.permissions.filter(item => item !== value) })} />{label}</label>)}</div>
      </div>
      <section className="mt-6 rounded-xl border border-slate-200 bg-slate-50 p-4" data-testid="section-user-staff-profiles">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h3 className="font-semibold text-slate-900">Staff profiles and access</h3>
            <p className="mt-1 text-xs leading-5 text-slate-600">
              Review this workspace’s staff logins and their assigned section/action permissions. Staff access is also limited by the Section access above. Lowering the limit preserves existing profiles and blocks new ones until the count is below it.
            </p>
          </div>
          <span className="shrink-0 rounded-full bg-white px-3 py-1 text-xs font-semibold text-slate-700 ring-1 ring-slate-200" data-testid="text-staff-profile-count">
            {staffProfiles.length} / {form.maxSubUsers == null ? 'Unlimited' : form.maxSubUsers}
          </span>
        </div>
        <label className="mt-4 block max-w-xs text-sm font-medium text-slate-700">
          Maximum staff profiles
          <input
            type="number"
            min="0"
            max="5000"
            step="1"
            inputMode="numeric"
            value={form.maxSubUsers ?? ''}
            onChange={event => setForm({
              ...form,
              maxSubUsers: event.target.value === '' ? null : Number(event.target.value),
            })}
            className={inputClass}
            data-testid="input-max-staff-profiles"
          />
          <span className="mt-1 block text-xs font-normal text-slate-500">Leave blank for unlimited. Enter 0 to prevent staff profiles.</span>
        </label>
        {selected ? staffProfiles.length ? (
          <div className="mt-4 space-y-3" data-testid="list-managed-staff-profiles">
            {staffProfiles.map(profile => {
              const assignedSections = Object.entries(profile.access ?? {})
                .filter(([, actions]) => Array.isArray(actions) && actions.length > 0);
              return (
                <article key={profile.id} className="rounded-lg border border-slate-200 bg-white p-3" data-testid={`managed-staff-profile-${profile.id}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-sm font-semibold text-slate-900">{profile.name || profile.email}</p>
                      <p className="text-xs text-slate-500">{profile.email}</p>
                    </div>
                    <span className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${profile.active ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
                      {profile.active ? 'Active' : 'Inactive'}
                    </span>
                  </div>
                  <div className="mt-3 divide-y divide-slate-100 rounded-md border border-slate-100">
                    {assignedSections.map(([section, actions]) => (
                      <div key={section} className="grid gap-1 px-3 py-2 text-xs sm:grid-cols-[minmax(8rem,0.7fr)_2fr]">
                        <span className="font-semibold text-slate-700">{sectionLabels[section] ?? section}</span>
                        <span className="text-slate-500">{actions.map(action => actionLabels[action] ?? action).join(' · ')}</span>
                      </div>
                    ))}
                    {!assignedSections.length && <p className="px-3 py-2 text-xs text-slate-500">No section access assigned.</p>}
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <p className="mt-4 rounded-lg border border-dashed border-slate-300 bg-white px-3 py-4 text-sm text-slate-500" data-testid="empty-managed-staff-profiles">
            This workspace has no staff profiles yet.
          </p>
        ) : (
          <p className="mt-4 rounded-lg border border-dashed border-slate-300 bg-white px-3 py-4 text-sm text-slate-500">
            Save this workspace first. Its staff profiles and permissions will appear here when you edit it.
          </p>
        )}
        {form.maxSubUsers != null && staffProfiles.length > form.maxSubUsers && (
          <p className="mt-3 text-xs font-medium text-amber-700" role="status" data-testid="text-staff-profile-limit-warning">
            Current staff count exceeds this limit. Existing profiles are preserved; no new profiles can be created until the count drops below {form.maxSubUsers}.
          </p>
        )}
      </section>
      <button disabled={savingUser} data-testid="button-save-user" className="mt-6 w-full rounded-lg bg-emerald-600 py-2.5 font-semibold text-white disabled:cursor-not-allowed disabled:opacity-60">{savingUser ? 'Saving…' : manualMetaSaveResult ? 'Done' : 'Save user'}</button>
    </form>
  </div>;
}

function AdminToolbar({
  search,
  onSearch,
  searchPlaceholder,
  filter,
  onFilter,
  filterOptions,
  sort,
  onSort,
  sortOptions,
  viewMode,
  onViewMode,
  showViewToggle = true,
}: {
  search: string;
  onSearch: (value: string) => void;
  searchPlaceholder: string;
  filter: string;
  onFilter: (value: string) => void;
  filterOptions: Array<[string, string]>;
  sort: string;
  onSort: (value: string) => void;
  sortOptions: Array<[string, string]>;
  viewMode: ViewMode;
  onViewMode: (value: ViewMode) => void;
  showViewToggle?: boolean;
}) {
  return <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3 rounded-xl bg-slate-50 border p-3">
    <div className="relative flex-1 min-w-0"><Search className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" /><input value={search} onChange={e => onSearch(e.target.value)} placeholder={searchPlaceholder} className="w-full rounded-lg border bg-white pl-9 pr-3 py-2 text-sm outline-none focus:border-emerald-500" /></div>
    <div className="flex flex-wrap items-center gap-2"><select value={filter} onChange={e => onFilter(e.target.value)} className="rounded-lg border bg-white px-3 py-2 text-sm">{filterOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select><select value={sort} onChange={e => onSort(e.target.value)} className="rounded-lg border bg-white px-3 py-2 text-sm">{sortOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>{showViewToggle && <div className="flex rounded-lg border bg-white p-0.5"><button type="button" onClick={() => onViewMode('list')} title="List view" className={`rounded-md p-1.5 ${viewMode === 'list' ? 'bg-emerald-100 text-emerald-700' : 'text-slate-400'}`}><List className="w-4 h-4" /></button><button type="button" onClick={() => onViewMode('grid')} title="Grid view" className={`rounded-md p-1.5 ${viewMode === 'grid' ? 'bg-emerald-100 text-emerald-700' : 'text-slate-400'}`}><Grid2X2 className="w-4 h-4" /></button></div>}</div>
  </div>;
}

function Pagination({ page, total, onPage }: { page: number; total: number; onPage: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / 10));
  if (total <= 10) return null;
  return <div className="flex items-center justify-between border-t bg-white px-5 py-3 text-sm"><span className="text-slate-500">Showing {(page - 1) * 10 + 1}–{Math.min(page * 10, total)} of {total}</span><div className="flex items-center gap-1"><button disabled={page === 1} onClick={() => onPage(page - 1)} className="rounded-lg border px-3 py-1.5 disabled:opacity-40">Previous</button>{Array.from({ length: pages }, (_, index) => index + 1).slice(Math.max(0, page - 3), Math.min(pages, page + 2)).map(item => <button key={item} onClick={() => onPage(item)} className={`rounded-lg px-3 py-1.5 ${item === page ? 'bg-emerald-600 text-white' : 'border'}`}>{item}</button>)}<button disabled={page === pages} onClick={() => onPage(page + 1)} className="rounded-lg border px-3 py-1.5 disabled:opacity-40">Next</button></div></div>;
}

const blankForm: UserForm = {
  businessName: '', email: '', phone: '', serviceStartDate: '', servicePaidThroughDate: '', password: '', role: 'client', active: true,
  permissions: PERMISSIONS.map(([value]) => value), maxSubUsers: null, billingMode: 'unknown', aiSmartBotEnabled: false, aiSmartBotKnowledge: '',
};

function MasterLogin({ onLogin }: { onLogin: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [, navigate] = useLocation();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const result = await masterApi.post<{ token: string }>('/master-admin/login', { email, password });
      masterTokenStorage.set(result.token);
      onLogin();
      navigate('/MasterAdmin/dashboard');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Unable to sign in');
    } finally { setBusy(false); }
  };
  return (
    <div className="min-h-screen bg-slate-950 flex items-center justify-center px-4">
      <form onSubmit={submit} className="w-full max-w-md rounded-2xl bg-white p-8 shadow-2xl">
        <div className="flex items-center gap-3 mb-7">
          <div className="rounded-xl bg-emerald-100 p-3 text-emerald-700"><ShieldCheck className="w-7 h-7" /></div>
          <div><h1 className="text-2xl font-bold text-slate-900">Master Admin</h1><p className="text-sm text-slate-500">Airavata control center</p></div>
        </div>
         <label className="block text-sm font-medium text-slate-700 mb-1">Email</label>
         <input value={email} onChange={e => setEmail(e.target.value)} type="email" required maxLength={254} autoComplete="email" className="w-full rounded-lg border px-3 py-2.5 mb-4" />
        <label className="block text-sm font-medium text-slate-700 mb-1">Password</label>
         <input value={password} onChange={e => setPassword(e.target.value)} type="password" required minLength={8} maxLength={128} autoComplete="current-password" className="w-full rounded-lg border px-3 py-2.5 mb-6" />
        <button disabled={busy} className="w-full rounded-lg bg-emerald-600 py-2.5 font-semibold text-white hover:bg-emerald-700 disabled:opacity-60">{busy ? 'Signing in…' : 'Sign in securely'}</button>
      </form>
    </div>
  );
}

function DetailedAnalytics({ analytics, range, onRange }: { analytics: any; range: number; onRange: (value: number) => void }) {
  const daily = analytics?.dailyActivity ?? [];
  const maxDaily = Math.max(1, ...daily.map((item: any) => Math.max(item.purchased, item.used, item.adjustments)));
  const breakdown = analytics?.typeBreakdown ?? [];
  const totalBreakdown = Math.max(1, breakdown.reduce((sum: number, item: any) => sum + item.amount, 0));
  return <section className="space-y-6">
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3"><div><h2 className="text-2xl font-bold">Platform analytics</h2><p className="text-sm text-slate-500 mt-1">Detailed account, connection and credit performance.</p></div><select value={range} onChange={e => onRange(Number(e.target.value))} className="rounded-lg border bg-white px-3 py-2 text-sm"><option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option><option value="365">Last 12 months</option></select></div>
    <div className="grid grid-cols-2 xl:grid-cols-4 gap-4">{[['Total users', analytics?.users ?? '—'], ['Active users', analytics?.activeUsers ?? '—'], ['Inactive users', analytics?.inactiveUsers ?? '—'], ['Connected accounts', analytics?.connectedUsers ?? '—']].map(([label, value]) => <div key={label} className="rounded-xl bg-white border p-5"><p className="text-sm text-slate-500">{label}</p><p className="mt-2 text-2xl font-bold">{value}</p></div>)}</div>
    <div className="grid lg:grid-cols-3 gap-6"><section className="lg:col-span-2 rounded-xl bg-white border p-6"><div className="flex items-center justify-between"><div><h3 className="font-bold">Credit activity trend</h3><p className="text-sm text-slate-500 mt-1">Daily movement for the selected period.</p></div><div className="flex gap-3 text-xs"><span className="text-emerald-600">● Added</span><span className="text-blue-600">● Used</span><span className="text-amber-600">● Adjusted</span></div></div><div className="mt-6 h-64 flex items-end gap-1 border-b border-l px-2 pb-1">{daily.length ? daily.map((item: any) => <div key={item.date} className="flex-1 h-full flex items-end gap-0.5 group" title={`${item.date}: added ${item.purchased}, used ${item.used}, adjusted ${item.adjustments}`}><div className="flex-1 bg-emerald-400 rounded-t" style={{ height: `${Math.max(2, item.purchased / maxDaily * 100)}%` }} /><div className="flex-1 bg-blue-400 rounded-t" style={{ height: `${Math.max(2, item.used / maxDaily * 100)}%` }} /><div className="flex-1 bg-amber-400 rounded-t" style={{ height: `${Math.max(2, item.adjustments / maxDaily * 100)}%` }} /></div>) : <div className="w-full self-center text-center text-sm text-slate-400">No activity in this period.</div>}</div><div className="mt-2 flex justify-between text-[11px] text-slate-400"><span>{daily[0]?.date ?? ''}</span><span>{daily[daily.length - 1]?.date ?? ''}</span></div></section><section className="rounded-xl bg-white border p-6"><h3 className="font-bold">Transaction mix</h3><p className="text-sm text-slate-500 mt-1">Amount by transaction type.</p><div className="mt-6 space-y-4">{breakdown.map((item: any) => <div key={item.type}><div className="flex justify-between text-sm mb-1"><span>{item.type}</span><span className="font-semibold">{item.amount.toLocaleString()}</span></div><div className="h-2 rounded-full bg-slate-100 overflow-hidden"><div className="h-full rounded-full bg-emerald-500" style={{ width: `${item.amount / totalBreakdown * 100}%` }} /></div><p className="text-xs text-slate-400 mt-1">{item.transactions} transactions</p></div>)}{!breakdown.length && <p className="text-sm text-slate-400">No transactions in this period.</p>}</div></section></div>
    <div className="grid lg:grid-cols-3 gap-6"><section className="lg:col-span-2 rounded-xl bg-white border overflow-hidden"><div className="p-6 border-b"><h3 className="font-bold">Top users by usage</h3><p className="text-sm text-slate-500 mt-1">Accounts with the highest credit consumption in this period.</p></div><div className="overflow-x-auto"><table className="w-full text-sm"><thead className="bg-slate-50 text-left text-slate-500"><tr><th className="px-6 py-3">Rank</th><th className="px-6 py-3">User</th><th className="px-6 py-3">Used</th><th className="px-6 py-3">Purchased</th><th className="px-6 py-3">Transactions</th></tr></thead><tbody className="divide-y">{(analytics?.topUsers ?? []).map((item: any, index: number) => <tr key={`${item.user}-${index}`}><td className="px-6 py-3 font-bold text-slate-400">#{index + 1}</td><td className="px-6 py-3"><p className="font-medium">{item.user}</p><p className="text-xs text-slate-500">{item.email}</p></td><td className="px-6 py-3 font-semibold">{item.used.toLocaleString()}</td><td className="px-6 py-3">{item.purchased.toLocaleString()}</td><td className="px-6 py-3">{item.transactions}</td></tr>)}</tbody></table>{!analytics?.topUsers?.length && <div className="p-8 text-center text-sm text-slate-400">No user activity in this period.</div>}</div></section><section className="rounded-xl bg-white border p-6"><h3 className="font-bold">Account health</h3><p className="text-sm text-slate-500 mt-1">Current workspace status.</p><div className="mt-5 space-y-5"><div><div className="flex justify-between text-sm"><span>Active accounts</span><span className="font-semibold">{analytics?.activeUsers ?? 0}</span></div><div className="mt-2 h-2 bg-slate-100 rounded-full"><div className="h-full bg-emerald-500 rounded-full" style={{ width: `${analytics?.users ? analytics.activeUsers / analytics.users * 100 : 0}%` }} /></div></div><div><div className="flex justify-between text-sm"><span>Connected accounts</span><span className="font-semibold">{analytics?.connectedUsers ?? 0}</span></div><div className="mt-2 h-2 bg-slate-100 rounded-full"><div className="h-full bg-blue-500 rounded-full" style={{ width: `${analytics?.users ? analytics.connectedUsers / analytics.users * 100 : 0}%` }} /></div></div><div className="grid grid-cols-2 gap-3 pt-2"><div className="rounded-lg bg-emerald-50 p-3"><p className="text-xs text-emerald-700">Purchased</p><p className="text-xl font-bold text-emerald-900">{analytics?.credits?.purchased?.toLocaleString?.() ?? 0}</p></div><div className="rounded-lg bg-blue-50 p-3"><p className="text-xs text-blue-700">Used</p><p className="text-xl font-bold text-blue-900">{analytics?.credits?.used?.toLocaleString?.() ?? 0}</p></div></div></div></section></div>
    <section className="rounded-xl bg-white border overflow-hidden"><div className="p-6 border-b"><h3 className="font-bold">Recent platform activity</h3><p className="text-sm text-slate-500 mt-1">Latest credit events across all accounts.</p></div><div className="divide-y">{(analytics?.recentTransactions ?? []).map((item: any) => <div key={item.id} className="px-6 py-3 flex items-center justify-between gap-4 text-sm"><div><p className="font-medium">{item.user}</p><p className="text-xs text-slate-500">{item.description || item.type} · {new Date(item.createdAt).toLocaleString()}</p></div><span className="font-semibold">{item.amount.toLocaleString()} credits</span></div>)}</div></section>
  </section>;
}

function CreditTransactionsPanel({ users, transactions, visibleTransactions, transactionSearch, setTransactionSearch, transactionFilter, setTransactionFilter, transactionSort, setTransactionSort, transactionView, setTransactionView }: any) {
  const [page, setPage] = useState(1);
  const rows = visibleTransactions.filter((item: any) => !transactionFilter.userId || item.userId === transactionFilter.userId);
  const pageRows = rows.slice((page - 1) * 10, page * 10);
  return <section className="rounded-xl bg-white border overflow-hidden">
    <div className="p-6 border-b flex items-start gap-3"><ReceiptText className="w-6 h-6 text-emerald-600 mt-0.5" /><div><h2 className="text-xl font-bold">Credit transaction details</h2><p className="text-sm text-slate-500 mt-1">A dedicated audit trail for every purchase, deduction, refund and adjustment.</p></div></div>
    <div className="p-5 border-b space-y-3"><AdminToolbar search={transactionSearch} onSearch={setTransactionSearch} searchPlaceholder="Search by user or transaction reason…" filter={transactionFilter.type} onFilter={(value: string) => setTransactionFilter({...transactionFilter, type: value})} filterOptions={[['ALL', 'All types'], ['PURCHASE', 'Purchases'], ['ADJUSTMENT', 'Adjustments'], ['DEDUCTION', 'Deductions'], ['REFUND', 'Refunds']]} sort={transactionSort} onSort={setTransactionSort} sortOptions={[['newest', 'Newest first'], ['amount', 'Highest amount']]} viewMode={transactionView} onViewMode={setTransactionView} /><select value={transactionFilter.userId} onChange={e => setTransactionFilter({...transactionFilter, userId: e.target.value})} className="rounded-lg border px-3 py-2 text-sm"><option value="">All users</option>{users.map((user: any) => <option key={user.id} value={user.id}>{user.businessName}</option>)}</select></div>
    {transactionView === 'list' ? <div className="overflow-x-auto"><table className="w-full text-sm"><thead className="bg-slate-50 text-left text-slate-500"><tr>{['Date', 'User', 'Type', 'Amount', 'Balance after', 'Reason'].map(label => <th key={label} className="px-5 py-3">{label}</th>)}</tr></thead><tbody className="divide-y">{pageRows.map((item: any) => <tr key={item.id}><td className="px-5 py-3 whitespace-nowrap">{new Date(item.createdAt).toLocaleString()}</td><td className="px-5 py-3">{item.user?.businessName ?? 'Deleted user'}</td><td className="px-5 py-3">{item.type}</td><td className="px-5 py-3 font-semibold">{item.amount.toLocaleString()}</td><td className="px-5 py-3">{item.balanceAfter.toLocaleString()}</td><td className="px-5 py-3 text-slate-500">{item.description || '—'}</td></tr>)}</tbody></table>{!rows.length && <div className="p-8 text-center text-sm text-slate-500">No transactions match these filters.</div>}</div> : <div className="grid md:grid-cols-2 xl:grid-cols-3 gap-4 p-5">{pageRows.map((item: any) => <div key={item.id} className="rounded-xl border p-4"><div className="flex justify-between gap-3"><span className="text-xs font-semibold text-slate-500">{item.type}</span><span className="font-bold">{item.amount.toLocaleString()} credits</span></div><p className="mt-3 font-semibold">{item.user?.businessName ?? 'Deleted user'}</p><p className="mt-1 text-xs text-slate-500">{item.description || 'No reason provided'}</p><p className="mt-4 text-xs text-slate-400">{new Date(item.createdAt).toLocaleString()} · Balance {item.balanceAfter.toLocaleString()}</p></div>)}</div>}<Pagination page={page} total={rows.length} onPage={setPage} />
  </section>;
}

function MasterNotificationsPanel({ notifications, users, loading, onRefresh, onEdit }: { notifications: MasterNotification[]; users: ManagedUser[]; loading: boolean; onRefresh: () => void; onEdit: (user: ManagedUser) => void }) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [sort, setSort] = useState('priority');
  const [page, setPage] = useState(1);
  const filteredNotifications = useMemo(() => {
    const query = search.trim().toLowerCase();
    return [...notifications]
      .filter(notification => {
        const matchesSearch = !query || `${notification.businessName} ${notification.email} ${notification.title} ${notification.message}`.toLowerCase().includes(query);
        const matchesFilter = filter === 'all'
          || (filter === 'missing' && !notification.paidThroughDate)
          || (filter === 'expired' && notification.severity === 'ERROR')
          || (filter === 'active' && notification.active)
          || (filter === 'inactive' && !notification.active);
        return matchesSearch && matchesFilter;
      })
      .sort((a, b) => {
        if (sort === 'name') return a.businessName.localeCompare(b.businessName);
        if (sort === 'email') return a.email.localeCompare(b.email);
        if (sort === 'severity') return a.severity === b.severity ? a.businessName.localeCompare(b.businessName) : a.severity === 'ERROR' ? -1 : 1;
        return a.severity === b.severity ? a.businessName.localeCompare(b.businessName) : a.severity === 'ERROR' ? -1 : 1;
      });
  }, [notifications, search, filter, sort]);
  const pageRows = filteredNotifications.slice((page - 1) * 10, page * 10);
  useEffect(() => { setPage(1); }, [search, filter, sort, notifications.length]);

  return <section className="rounded-xl bg-white border overflow-hidden">
    <div className="p-6 border-b flex items-start justify-between gap-4">
      <div className="flex items-start gap-3"><Bell className="w-6 h-6 text-amber-600 mt-0.5" /><div><h2 className="text-xl font-bold">Master Admin notifications</h2><p className="text-sm text-slate-500 mt-1">Payment reminders for accounts whose paid-through date is missing or has expired.</p></div></div>
      <button onClick={onRefresh} className="shrink-0 rounded-lg border px-3 py-2 text-sm font-semibold hover:bg-slate-50">Refresh</button>
    </div>
    {loading ? <div className="p-10 text-center text-slate-500">Checking payment dates…</div> : notifications.length ? <>
      <div className="p-5 border-b"><AdminToolbar search={search} onSearch={setSearch} searchPlaceholder="Search by user, email or notification…" filter={filter} onFilter={setFilter} filterOptions={[['all', 'All alerts'], ['missing', 'Paid date missing'], ['expired', 'Payment expired'], ['active', 'Active accounts'], ['inactive', 'Inactive accounts']]} sort={sort} onSort={setSort} sortOptions={[['priority', 'Priority first'], ['name', 'User name A–Z'], ['email', 'Email A–Z'], ['severity', 'Severity']]} viewMode="list" onViewMode={() => undefined} showViewToggle={false} /></div>
      {pageRows.length ? <div className="divide-y">{pageRows.map(notification => {
        const user = users.find(item => item.id === notification.userId);
        return <div key={notification.id} className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3"><div className={`mt-0.5 rounded-full p-2 ${notification.severity === 'ERROR' ? 'bg-red-100 text-red-600' : 'bg-amber-100 text-amber-700'}`}><Bell className="w-4 h-4" /></div><div><p className="font-semibold">{notification.title}</p><p className="text-sm text-slate-600 mt-1">{notification.message}</p><p className="text-xs text-slate-400 mt-1">{notification.email}{notification.active ? '' : ' · Inactive account'}</p></div></div>
          {user && <button onClick={() => onEdit(user)} className="shrink-0 rounded-lg bg-emerald-600 px-3 py-2 text-sm font-semibold text-white hover:bg-emerald-700">Update user</button>}
        </div>;
      })}</div> : <div className="p-10 text-center"><p className="font-semibold text-slate-700">No notifications match these filters</p><p className="text-sm text-slate-500 mt-1">Try a different search or filter.</p></div>}
      <Pagination page={page} total={filteredNotifications.length} onPage={setPage} />
    </> : <div className="p-10 text-center"><p className="font-semibold text-emerald-700">All payment dates are up to date</p><p className="text-sm text-slate-500 mt-1">No missing or expired paid-through dates were found.</p></div>}
  </section>;
}

export default function MasterAdmin() {
  const [authenticated, setAuthenticated] = useState(Boolean(masterTokenStorage.get()));
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [analytics, setAnalytics] = useState<any>(null);
  const [masterNotifications, setMasterNotifications] = useState<MasterNotification[]>([]);
  const [analyticsRange, setAnalyticsRange] = useState(30);
  const [selected, setSelected] = useState<ManagedUser | null>(null);
  const [report, setReport] = useState<any>(null);
  const [rates, setRates] = useState({ authenticationRate: 1, utilityRate: 1, marketingRate: 1 });
  const [transactions, setTransactions] = useState<CreditTransaction[]>([]);
  const [transactionFilter, setTransactionFilter] = useState({ userId: '', type: 'ALL' });
  const [creditUser, setCreditUser] = useState<ManagedUser | null>(null);
  const [creditForm, setCreditForm] = useState({ direction: 'add', amount: '', description: '' });
  const [directorySearch, setDirectorySearch] = useState('');
  const [directoryFilter, setDirectoryFilter] = useState('all');
  const [directorySort, setDirectorySort] = useState('newest');
  const [directoryView, setDirectoryView] = useState<ViewMode>('list');
  const [userPage, setUserPage] = useState(1);
  const [transactionSearch, setTransactionSearch] = useState('');
  const [transactionSort, setTransactionSort] = useState('newest');
  const [transactionView, setTransactionView] = useState<ViewMode>('list');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [manualOnboardingOpen, setManualOnboardingOpen] = useState(false);
  const [form, setForm] = useState<UserForm>(blankForm);
  const [showForm, setShowForm] = useState(false);
  const [connectionMode, setConnectionMode] = useState<'embedded' | 'manual'>('embedded');
  const [manualMetaCredentials, setManualMetaCredentials] = useState<ManualMetaCredentials>(blankManualMetaCredentials);
  const [manualMetaSaveResult, setManualMetaSaveResult] = useState<ManualMetaSaveResult | null>(null);
  const [savingUser, setSavingUser] = useState(false);
  const [aiKeyUserId, setAiKeyUserId] = useState('');
  const [aiKeyDraft, setAiKeyDraft] = useState('');
  const [loading, setLoading] = useState(false);
  const { confirm, confirmDialog } = useConfirmDialog();
  const [location, navigate] = useLocation();
  const { launch: launchFacebookSignupRaw, isConnecting: isConnectingFacebook } = useFacebookEmbeddedSignup(async () => {
    toast.success('Facebook / WhatsApp connection saved');
    await load();
  });
  const launchFacebookSignup = (targetUserRef: unknown) => {
    const targetUserId = resolveManagedUserId(targetUserRef);
    if (!targetUserId) {
      toast.error('Unable to identify the selected account. Refresh the user list and try again.');
      return;
    }
    const target = users.find((user) => user.id === targetUserId);
    if (!target) {
      toast.error('The selected account is no longer available. Refresh the user list and try again.');
      return;
    }
    if (target?.protectedAccount) {
      toast.error('This protected Master Admin account uses ecosystem WhatsApp credentials');
      return;
    }
    if (!masterTokenStorage.get()) {
      toast.error('Your Master Admin session has expired. Sign in again before connecting this account.');
      return;
    }
    launchFacebookSignupRaw(targetUserId, target.businessName);
  };
  const pathParts = location.split('/').filter(Boolean);
  const reportUserId = pathParts[1] === 'reports' && pathParts[2] ? pathParts[2] : null;
  const page = reportUserId ? 'reports' : (pathParts[1] ?? 'dashboard');
  const activePage = ['dashboard', 'users', 'notifications', 'credits', 'credit-transactions', 'connections', 'reports', 'analytics'].includes(page) ? page : 'dashboard';

  const load = async () => {
    setLoading(true);
    try {
      const [userResult, analyticsResult, notificationResult] = await Promise.all([
        masterApi.get<{ users: ManagedUser[] }>('/master-admin/users'),
        masterApi.get(`/master-admin/analytics?range=${analyticsRange}`),
        masterApi.get<{ notifications: MasterNotification[] }>('/master-admin/notifications'),
      ]);
      setUsers(userResult.users); setAnalytics(analyticsResult); setMasterNotifications(notificationResult.notifications);
      const rateResult = await masterApi.get<typeof rates>('/master-admin/credit-setting');
      setRates({ authenticationRate: rateResult.authenticationRate, utilityRate: rateResult.utilityRate, marketingRate: rateResult.marketingRate });
    } catch { masterTokenStorage.clear(); setAuthenticated(false); }
    finally { setLoading(false); }
  };
  useEffect(() => { if (authenticated) void load(); }, [authenticated, analyticsRange]);
  const loadTransactions = async () => {
    const query = new URLSearchParams();
    if (transactionFilter.userId) query.set('userId', transactionFilter.userId);
    if (transactionFilter.type !== 'ALL') query.set('type', transactionFilter.type);
    const result = await masterApi.get<{ transactions: CreditTransaction[] }>(`/master-admin/credit-transactions?${query.toString()}`);
    setTransactions(result.transactions);
  };
  useEffect(() => {
    if (authenticated && ['credits', 'credit-transactions'].includes(activePage)) void loadTransactions().catch(() => undefined);
  }, [authenticated, activePage, transactionFilter.userId, transactionFilter.type]);

  const openCreate = () => {
    setSelected(null);
    setForm(blankForm);
    setConnectionMode('embedded');
    setManualMetaCredentials(blankManualMetaCredentials);
    setManualMetaSaveResult(null);
    setShowForm(true);
  };
  const openEdit = (user: ManagedUser) => {
    setSelected(user);
    setForm({ businessName: user.businessName, email: user.email, phone: normalizePhoneInput(user.phone ?? '').slice(-10), serviceStartDate: user.serviceStartDate ?? '', servicePaidThroughDate: user.servicePaidThroughDate ?? '', password: '', role: user.role, active: user.active, permissions: user.permissions, maxSubUsers: user.maxSubUsers ?? null, billingMode: user.billingMode ?? 'unknown', aiSmartBotEnabled: user.aiSmartBotEnabled ?? false, aiSmartBotKnowledge: user.aiSmartBotKnowledge ?? '' });
    setConnectionMode(user.connection.onboardingType === 'manual' ? 'manual' : 'embedded');
    setManualMetaCredentials(blankManualMetaCredentials);
    setManualMetaSaveResult(null);
    setShowForm(true);
  };
  const saveUser = async (event: FormEvent) => {
    event.preventDefault();
    if (manualMetaSaveResult) {
      setShowForm(false);
      setManualMetaSaveResult(null);
      setManualMetaCredentials(blankManualMetaCredentials);
      return;
    }
    if (form.businessName.trim().length < 2 || form.businessName.trim().length > 100) {
      toast.error('Business name must be between 2 and 100 characters');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim()) || form.email.trim().length > 254) {
      toast.error('Enter a valid email address');
      return;
    }
    if ((!selected || form.phone) && !/^\d{10}$/.test(form.phone)) {
      toast.error('Phone number must contain exactly 10 digits');
      return;
    }
    if (form.password && (form.password.length < 8 || form.password.length > 128)) {
      toast.error('Password must be between 8 and 128 characters');
      return;
    }
    if (form.aiSmartBotKnowledge.length > 12000) {
      toast.error('Business information must be 12,000 characters or fewer');
      return;
    }
    if (form.maxSubUsers !== null &&
      (!Number.isInteger(form.maxSubUsers) || form.maxSubUsers < 0 || form.maxSubUsers > 5000)) {
      toast.error('Maximum staff profiles must be a whole number from 0 to 5000, or unlimited');
      return;
    }
    if (form.aiSmartBotEnabled && !selected?.aiSmartBotHasApiKey) {
      toast.error('Save this user’s Luna API key before enabling ATwassup Smart Bot');
      return;
    }
    const manualSetupRequested = connectionMode === 'manual' && !selected?.connection.connected;
    if (manualSetupRequested) {
      const { wabaId, phoneNumberId, accessToken, appId, appSecret, webhookVerifyToken } = manualMetaCredentials;
      if (
        !/^\d{5,30}$/.test(wabaId.trim()) ||
        !/^\d{5,30}$/.test(phoneNumberId.trim()) ||
        accessToken.trim().length < 30 ||
        accessToken.trim().length > 4096 ||
        /\s/.test(accessToken.trim()) ||
        !/^\d{5,30}$/.test(appId.trim()) ||
        appSecret.trim().length < 16 ||
        appSecret.trim().length > 256 ||
        (webhookVerifyToken.trim() && (
          webhookVerifyToken.trim().length < 16 ||
          webhookVerifyToken.trim().length > 256 ||
          /\s/.test(webhookVerifyToken.trim())
        ))
      ) {
        toast.error('Check the Meta IDs and credentials. The optional webhook token must be 16–256 characters without spaces.');
        return;
      }
    }
    setSavingUser(true);
    let savedUser = selected;
    let createdDuringSave = false;
    try {
      const body = { ...form, ...(form.password ? {} : { password: undefined }) };
      if (!selected && !form.password) {
        toast.error('Set a password for the new user');
        return;
      }
      if (manualSetupRequested && selected) {
        await masterApi.post(
          `/master-admin/users/${encodeURIComponent(selected.id)}/manual-whatsapp/test`,
          manualMetaCredentials,
        );
      }
      if (selected) {
        await masterApi.put(`/master-admin/users/${selected.id}`, body);
      } else {
        const created = await masterApi.post<{ user: ManagedUser }>('/master-admin/users', body);
        savedUser = created.user;
        createdDuringSave = true;
        setSelected(created.user);
        setForm(current => ({ ...current, password: '' }));
      }
      if (manualSetupRequested && savedUser) {
        const connection = await masterApi.post<ManualMetaSaveResult>(
          `/master-admin/users/${encodeURIComponent(savedUser.id)}/manual-whatsapp`,
          manualMetaCredentials,
        );
        setManualMetaSaveResult(connection);
        setManualMetaCredentials(blankManualMetaCredentials);
        setSelected({
          ...savedUser,
          connection: {
            connected: true,
            onboardingType: 'manual',
            wabaId: manualMetaCredentials.wabaId.trim(),
            phoneNumberId: manualMetaCredentials.phoneNumberId.trim(),
            displayPhone: connection.displayPhone ?? null,
            status: connection.status ?? 'active',
          },
        });
        toast.success('User saved and connected to their WhatsApp account');
        localStorage.setItem(USER_PROFILE_CHANGED_KEY, JSON.stringify({
          userId: savedUser.id,
          changedAt: Date.now(),
        }));
        await load();
        return;
      }
      toast.success(selected ? 'User updated' : 'User created');
      localStorage.setItem(USER_PROFILE_CHANGED_KEY, JSON.stringify({
        userId: savedUser?.id ?? null,
        changedAt: Date.now(),
      }));
      setShowForm(false);
      await load();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save user';
      if (createdDuringSave && savedUser) {
        toast.error(`User created, but WhatsApp setup did not finish: ${message}`);
        await load();
      } else {
        toast.error(message);
      }
    } finally {
      setSavingUser(false);
    }
  };
  const copyManualMetaValue = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(`${label} copied`);
    } catch {
      toast.error('Clipboard access is unavailable. Select and copy the value manually.');
    }
  };
  const saveAiApiKey = async (event: FormEvent) => {
    event.preventDefault();
    if (!aiKeyUserId) { toast.error('Select a user first'); return; }
    if (!aiKeyDraft.trim() || aiKeyDraft.length > 512) {
      toast.error('Enter an API key up to 512 characters');
      return;
    }
    try {
      await masterApi.put(`/master-admin/users/${aiKeyUserId}`, { aiSmartBotApiKey: aiKeyDraft.trim() });
      setAiKeyDraft('');
      toast.success('Tenant API key saved securely');
      await load();
    } catch (error) { toast.error(error instanceof Error ? error.message : 'Unable to save API key'); }
  };
  const removeAiApiKey = async () => {
    if (!aiKeyUserId) { toast.error('Select a user first'); return; }
    try {
      await masterApi.put(`/master-admin/users/${aiKeyUserId}`, { clearAiSmartBotApiKey: true });
      setAiKeyDraft('');
      toast.success('API key removed and Smart Bot disabled for this user');
      await load();
    } catch (error) { toast.error(error instanceof Error ? error.message : 'Unable to remove API key'); }
  };
  const removeUser = async (user: ManagedUser) => {
    if (user.protectedAccount) {
      toast.error('The protected Master Admin account cannot be deleted');
      return;
    }
    if (!await confirm({
      title: 'Delete this user?',
      description: `Delete ${user.businessName}? This also removes their stored WhatsApp connection.`,
      confirmLabel: 'Delete user',
    })) return;
    try { await masterApi.delete(`/master-admin/users/${user.id}`); toast.success('User deleted'); await load(); }
    catch (error) { toast.error(error instanceof Error ? error.message : 'Unable to delete user'); }
  };
  const toggleActive = async (user: ManagedUser) => {
    try { await masterApi.put(`/master-admin/users/${user.id}`, { active: !user.active }); toast.success(user.active ? 'Account deactivated' : 'Account activated'); await load(); }
    catch (error) { toast.error(error instanceof Error ? error.message : 'Unable to update account'); }
  };
  const addCredits = async (user: ManagedUser) => {
    const raw = window.prompt(`Credits to add for ${user.businessName}`, '100');
    const amount = Number(raw);
    if (!Number.isInteger(amount) || amount < 1) return;
    try { await masterApi.post(`/master-admin/users/${user.id}/credits`, { amount }); toast.success('Credits added'); await load(); }
    catch (error) { toast.error(error instanceof Error ? error.message : 'Unable to add credits'); }
  };
  const openCreditEditor = (user: ManagedUser) => {
    setCreditUser(user);
    setCreditForm({ direction: 'add', amount: '', description: '' });
  };
  const submitCreditAdjustment = async (event: FormEvent) => {
    event.preventDefault();
    if (!creditUser) return;
    if (!/^\d+$/.test(creditForm.amount) || Number(creditForm.amount) < 1 || Number(creditForm.amount) > 100000) {
      toast.error('Amount must be a whole number from 1 to 100,000');
      return;
    }
    if (!creditForm.description.trim() || creditForm.description.length > 500) {
      toast.error('Reason is required and must be 500 characters or fewer');
      return;
    }
    try {
      await masterApi.post(`/master-admin/users/${creditUser.id}/credits/adjust`, {
        direction: creditForm.direction,
        amount: Number(creditForm.amount),
        description: creditForm.description,
      });
      toast.success(creditForm.direction === 'add' ? 'Credits added' : 'Credits deducted');
      setCreditUser(null);
      await load();
      await loadTransactions();
    } catch (error) { toast.error(error instanceof Error ? error.message : 'Unable to adjust credits'); }
  };
  const showReport = async (user: ManagedUser) => {
    setSelected(user);
    setReport(null);
    navigate(`/MasterAdmin/reports/${user.id}`);
  };
  const disconnect = async (user: ManagedUser) => {
    if (!await confirm({
      title: 'Disconnect this connection?',
      description: `Disconnect ${user.businessName}’s Facebook/WhatsApp connection?`,
      confirmLabel: 'Disconnect',
    })) return;
    try { await masterApi.post(`/master-admin/users/${user.id}/disconnect`); toast.success('Connection disconnected'); await load(); }
    catch (error) { toast.error(error instanceof Error ? error.message : 'Unable to disconnect'); }
  };
  const saveRates = async () => {
    try {
      await masterApi.put('/master-admin/credit-setting', rates);
      toast.success('Credit rates updated');
    } catch (error) { toast.error(error instanceof Error ? error.message : 'Unable to update rates'); }
  };
  const signOut = () => { masterTokenStorage.clear(); setAuthenticated(false); navigate('/MasterAdmin'); };
  const goTo = (nextPage: string) => navigate(`/MasterAdmin/${nextPage}`);
  const navItems = [
    { id: 'dashboard', label: 'Overview', icon: LayoutDashboard },
    { id: 'users', label: 'User Management', icon: Users },
    { id: 'notifications', label: 'Notifications', icon: Bell },
    { id: 'credits', label: 'Credits & Rates', icon: CreditCard },
    { id: 'credit-transactions', label: 'Credit Transactions', icon: ReceiptText },
    { id: 'connections', label: 'Connections', icon: Link2Off },
    { id: 'reports', label: 'User Reports', icon: FileBarChart },
    { id: 'analytics', label: 'Analytics', icon: BarChart3 },
  ];
  const allVisibleUsers = useMemo(() => {
    const query = directorySearch.trim().toLowerCase();
    return [...users]
      .filter(user => !query || `${user.businessName} ${user.email} ${user.phone ?? ''}`.toLowerCase().includes(query))
      .filter(user => directoryFilter === 'all' || (directoryFilter === 'active' ? user.active : directoryFilter === 'inactive' ? !user.active : directoryFilter === 'connected' ? user.connection.connected : !user.connection.connected))
      .sort((a, b) => {
        if (directorySort === 'name') return a.businessName.localeCompare(b.businessName);
        if (directorySort === 'credits') return b.creditBalance - a.creditBalance;
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      });
  }, [users, directorySearch, directoryFilter, directorySort]);
  const visibleUsers = useMemo(() => allVisibleUsers.slice((userPage - 1) * 10, userPage * 10), [allVisibleUsers, userPage]);
  useEffect(() => { setUserPage(1); }, [directorySearch, directoryFilter, directorySort]);
  const visibleTransactions = useMemo(() => {
    const query = transactionSearch.trim().toLowerCase();
    return [...transactions]
      .filter(item => !query || `${item.user?.businessName ?? ''} ${item.user?.email ?? ''} ${item.description}`.toLowerCase().includes(query))
      .sort((a, b) => transactionSort === 'amount' ? b.amount - a.amount : new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }, [transactions, transactionSearch, transactionSort]);
  useEffect(() => {
    if (!authenticated || !reportUserId) return;
    const user = users.find(item => item.id === reportUserId);
    if (user) setSelected(user);
    void masterApi.get(`/master-admin/users/${reportUserId}/report`)
      .then(setReport)
      .catch(error => toast.error(error instanceof Error ? error.message : 'Unable to load report'));
  }, [authenticated, reportUserId, users]);

  if (!authenticated) return <MasterLogin onLogin={() => setAuthenticated(true)} />;

  return (
    <div className="min-h-screen bg-slate-100 text-slate-900 flex">
      {confirmDialog}
      <aside className={`${sidebarOpen ? 'w-64' : 'w-[76px]'} shrink-0 bg-slate-950 text-white min-h-screen hidden md:flex flex-col transition-[width] duration-200`}>
        <div className="h-20 px-5 flex items-center gap-3 border-b border-slate-800">
          <div className="rounded-xl bg-emerald-500/15 p-2.5 text-emerald-400"><ShieldCheck className="w-6 h-6" /></div>
          {sidebarOpen && <div><p className="font-bold">Airavata</p><p className="text-xs text-slate-400">Master Admin</p></div>}
        </div>
        <nav className="p-3 space-y-1 flex-1">
           {sidebarOpen && <p className="px-3 pt-3 pb-2 text-[11px] uppercase tracking-wider text-slate-500">Control center</p>}
          {navItems.map(item => {
            const Icon = item.icon;
              return <button title={sidebarOpen ? undefined : item.label} key={item.id} onClick={() => goTo(item.id)} className={`w-full flex items-center ${sidebarOpen ? 'gap-3' : 'justify-center'} rounded-lg px-3 py-2.5 text-sm text-left transition ${activePage === item.id ? 'bg-emerald-600 text-white' : 'text-slate-300 hover:bg-slate-800 hover:text-white'}`}><Icon className="w-4 h-4 shrink-0" />{sidebarOpen && <><span className="flex-1">{item.label}</span>{item.id === 'notifications' && masterNotifications.length > 0 && <span className="rounded-full bg-amber-400 px-1.5 py-0.5 text-[10px] font-bold text-slate-950">{masterNotifications.length}</span>}</>}</button>;
          })}
        </nav>
         <div className="p-3 border-t border-slate-800 space-y-1"><button title={sidebarOpen ? 'Collapse sidebar' : 'Expand sidebar'} onClick={() => setSidebarOpen(value => !value)} className={`w-full flex items-center ${sidebarOpen ? 'gap-3' : 'justify-center'} rounded-lg px-3 py-2.5 text-sm text-slate-300 hover:bg-slate-800 hover:text-white`}>{sidebarOpen ? <PanelLeftClose className="w-4 h-4" /> : <PanelLeftOpen className="w-4 h-4" />}{sidebarOpen && 'Collapse sidebar'}</button><button onClick={signOut} className={`w-full flex items-center ${sidebarOpen ? 'gap-3' : 'justify-center'} rounded-lg px-3 py-2.5 text-sm text-slate-300 hover:bg-slate-800 hover:text-white`}><LogOut className="w-4 h-4" />{sidebarOpen && 'Sign out'}</button></div>
      </aside>
      <div className="flex-1 min-w-0">
        <header className="h-20 bg-white border-b px-5 sm:px-8 flex items-center justify-between">
           <div className="flex items-center gap-3"><button onClick={() => setSidebarOpen(value => !value)} className="hidden md:inline-flex rounded-lg border p-2 text-slate-600 hover:bg-slate-50" title={sidebarOpen ? 'Collapse sidebar' : 'Expand sidebar'}>{sidebarOpen ? <PanelLeftClose className="w-4 h-4" /> : <PanelLeftOpen className="w-4 h-4" />}</button><div><p className="text-xs font-semibold uppercase tracking-wider text-emerald-600">Master Admin</p><h1 className="text-xl font-bold">{navItems.find(item => item.id === activePage)?.label}</h1></div></div>
          <button onClick={signOut} className="md:hidden flex items-center gap-2 rounded-lg border px-3 py-2 text-sm"><LogOut className="w-4 h-4" /> Sign out</button>
          <div className="hidden md:flex items-center gap-2 text-sm text-slate-500"><UserRound className="w-4 h-4" /> Full system access</div>
        </header>
         <main className="p-5 sm:p-8 max-w-[1500px] space-y-6">
           {(activePage === 'users' || activePage === 'connections') && <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800"><span className="font-semibold">Protected Master Admin account:</span> the operator account is editable but cannot be deleted or disconnected, and it uses the ecosystem WhatsApp credentials directly.</div>}
           {activePage === 'notifications' && <MasterNotificationsPanel notifications={masterNotifications} users={users} loading={loading} onRefresh={() => void load()} onEdit={openEdit} />}
            {activePage === 'connections' && (manualOnboardingOpen
              ? <ManualWhatsAppOnboarding
                   clients={users.filter(user => !user.protectedAccount)}
                   loading={loading}
                  onSaved={load}
                  onClose={() => setManualOnboardingOpen(false)}
                   onCreateClient={() => { setManualOnboardingOpen(false); goTo('users'); }}
                />
              : <section className="flex flex-col gap-3 rounded-xl border border-emerald-200 bg-white p-5 sm:flex-row sm:items-center sm:justify-between">
                  <div><h2 className="font-semibold text-slate-900">Onboard a client with their own Meta app</h2><p className="mt-1 text-sm text-slate-500">Create the client account in User Management first, then securely attach its WhatsApp credentials here.</p></div>
                  <button type="button" onClick={() => setManualOnboardingOpen(true)} className="shrink-0 rounded-lg bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-700">Start manual onboarding</button>
                </section>
            )}
          {activePage === 'credit-transactions' && <CreditTransactionsPanel users={users} transactions={transactions} visibleTransactions={visibleTransactions} transactionSearch={transactionSearch} setTransactionSearch={setTransactionSearch} transactionFilter={transactionFilter} setTransactionFilter={setTransactionFilter} transactionSort={transactionSort} setTransactionSort={setTransactionSort} transactionView={transactionView} setTransactionView={setTransactionView} />}
          {['users', 'connections', 'reports', 'credits'].includes(activePage) && <Pagination page={userPage} total={allVisibleUsers.length} onPage={setUserPage} />}
          {activePage === 'dashboard' && <>
            <div><h2 className="text-2xl font-bold">Good day, Master Admin</h2><p className="mt-1 text-sm text-slate-500">Here’s what is happening across Airavata.</p></div>
            <div className="grid grid-cols-2 xl:grid-cols-4 gap-4">{[['Total users', analytics?.users ?? '—'], ['Active users', analytics?.activeUsers ?? '—'], ['Connected accounts', analytics?.connectedUsers ?? '—'], ['Credits used', analytics?.credits?.used?.toLocaleString?.() ?? '—']].map(([label, value]) => <div key={label} className="rounded-xl bg-white border p-5"><p className="text-sm text-slate-500">{label}</p><p className="mt-2 text-2xl font-bold">{value}</p></div>)}</div>
            <div className="grid lg:grid-cols-2 gap-6"><section className="rounded-xl bg-white border p-5"><div className="flex items-center gap-3 mb-4"><Users className="w-5 h-5 text-emerald-600" /><div><h2 className="font-bold">User management</h2><p className="text-sm text-slate-500">Create accounts and control access.</p></div></div><button onClick={() => goTo('users')} className="text-sm font-semibold text-emerald-700 hover:underline">Open user management <span aria-hidden>→</span></button></section><section className="rounded-xl bg-white border p-5"><div className="flex items-center gap-3 mb-4"><BarChart3 className="w-5 h-5 text-emerald-600" /><div><h2 className="font-bold">Usage analytics</h2><p className="text-sm text-slate-500">Review platform-wide credit activity.</p></div></div><button onClick={() => goTo('analytics')} className="text-sm font-semibold text-emerald-700 hover:underline">Open analytics <span aria-hidden>→</span></button></section></div>
            <section className="rounded-xl bg-white border overflow-hidden"><div className="p-5 border-b flex items-center justify-between"><div><h2 className="font-bold">Recent credit activity</h2><p className="text-sm text-slate-500">Latest account balance changes across the platform.</p></div><button onClick={() => goTo('credits')} className="text-sm font-semibold text-emerald-700">View all</button></div><div className="divide-y">{(analytics?.recentTransactions ?? []).map((item: any) => <div key={item.id} className="px-5 py-3 flex items-center justify-between text-sm"><div><p className="font-medium">{item.user}</p><p className="text-xs text-slate-500">{item.description || item.type} · {new Date(item.createdAt).toLocaleString()}</p></div><span className={`font-semibold ${item.type === 'ADJUSTMENT' ? 'text-amber-600' : 'text-emerald-600'}`}>{item.type === 'ADJUSTMENT' ? '-' : '+'}{item.amount.toLocaleString()}</span></div>)}{!(analytics?.recentTransactions?.length) && <div className="p-6 text-sm text-slate-500">No credit activity yet.</div>}</div></section>
          </>}
          {activePage === 'credits' && <div className="space-y-6"><section className="rounded-xl bg-white border p-6"><div className="flex items-start gap-3 mb-6"><CreditCard className="w-6 h-6 text-emerald-600 mt-0.5" /><div><h2 className="text-xl font-bold">Credits & rates</h2><p className="text-sm text-slate-500">Configure category rates and adjust individual balances with an audit reason.</p></div></div><div className="grid sm:grid-cols-3 gap-4 max-w-2xl">{([['authenticationRate', 'Authentication'], ['utilityRate', 'Utility'], ['marketingRate', 'Marketing']] as const).map(([key, label]) => <label key={key} className="text-sm font-medium text-slate-700">{label}<input type="number" min="1" max="1000" step="1" inputMode="numeric" value={rates[key]} onChange={e => setRates({...rates, [key]: Math.min(1000, Math.max(1, Number(e.target.value) || 1))})} className="mt-1 block w-full rounded-lg border px-3 py-2" /></label>)}</div><button onClick={saveRates} className="mt-5 rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white">Save category rates</button></section><section className="rounded-xl bg-white border overflow-hidden"><div className="p-5 border-b flex flex-col sm:flex-row sm:items-center justify-between gap-3"><div><h3 className="font-semibold">User balances</h3><p className="text-sm text-slate-500">Add or deduct credits using a documented adjustment.</p></div><button onClick={() => loadTransactions()} className="text-sm text-emerald-700 font-semibold">Refresh history</button></div><div className="divide-y">{users.map(user => <div key={user.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-5 py-4"><div><p className="font-medium">{user.businessName}</p><p className="text-xs text-slate-500">{user.email}</p></div><div className="flex items-center gap-3"><span className="font-semibold">{user.creditBalance.toLocaleString()} credits</span><button onClick={() => openCreditEditor(user)} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white">Adjust credits</button></div></div>)}</div></section><section className="rounded-xl bg-white border overflow-hidden"><div className="p-5 border-b flex flex-col lg:flex-row lg:items-center justify-between gap-3"><div><h3 className="font-semibold">Credit transaction history</h3><p className="text-sm text-slate-500">Every adjustment, purchase and deduction is recorded here.</p></div><div className="flex gap-2"><select value={transactionFilter.userId} onChange={e => setTransactionFilter({...transactionFilter, userId: e.target.value})} className="rounded-lg border px-3 py-2 text-sm"><option value="">All users</option>{users.map(user => <option key={user.id} value={user.id}>{user.businessName}</option>)}</select><select value={transactionFilter.type} onChange={e => setTransactionFilter({...transactionFilter, type: e.target.value})} className="rounded-lg border px-3 py-2 text-sm"><option value="ALL">All types</option><option value="PURCHASE">Added</option><option value="ADJUSTMENT">Adjusted</option><option value="DEDUCTION">Used</option><option value="REFUND">Refunded</option></select></div></div><div className="overflow-x-auto"><table className="w-full text-sm"><thead className="bg-slate-50 text-left text-slate-500"><tr><th className="px-5 py-3">Date</th><th className="px-5 py-3">User</th><th className="px-5 py-3">Type</th><th className="px-5 py-3">Amount</th><th className="px-5 py-3">Balance after</th><th className="px-5 py-3">Reason</th></tr></thead><tbody className="divide-y">{transactions.map(item => <tr key={item.id}><td className="px-5 py-3 whitespace-nowrap">{new Date(item.createdAt).toLocaleString()}</td><td className="px-5 py-3">{item.user?.businessName ?? 'Deleted user'}</td><td className="px-5 py-3">{item.type}</td><td className="px-5 py-3 font-semibold">{item.amount.toLocaleString()}</td><td className="px-5 py-3">{item.balanceAfter.toLocaleString()}</td><td className="px-5 py-3 text-slate-500">{item.description}</td></tr>)}</tbody></table>{!transactions.length && <div className="p-8 text-center text-sm text-slate-500">No transactions match these filters.</div>}</div></section></div>}
          {activePage === 'users' && (
            <section className="rounded-xl bg-white border overflow-hidden">
              <div className="p-6 border-b flex items-center justify-between">
                <div><h2 className="text-xl font-bold">User accounts</h2><p className="text-sm text-slate-500 mt-1">Manage identities, service dates, status, roles, passwords and section access.</p></div>
                <button onClick={openCreate} className="flex items-center gap-2 rounded-lg bg-emerald-600 text-white px-4 py-2 text-sm font-semibold"><Plus className="w-4 h-4" /> Add user</button>
              </div>
              <div className="p-5 border-b"><AdminToolbar search={directorySearch} onSearch={setDirectorySearch} searchPlaceholder="Search users by name, email or phone…" filter={directoryFilter} onFilter={setDirectoryFilter} filterOptions={[['all', 'All users'], ['active', 'Active'], ['inactive', 'Inactive'], ['connected', 'Connected'], ['unconnected', 'Not connected']]} sort={directorySort} onSort={setDirectorySort} sortOptions={[['newest', 'Newest first'], ['name', 'Name A–Z'], ['credits', 'Highest balance']]} viewMode={directoryView} onViewMode={setDirectoryView} /></div>
              {loading ? <div className="p-10 text-center text-slate-500">Loading users…</div> : directoryView === 'list' ? (
                  <div className="overflow-x-auto"><table className="w-full text-sm"><thead className="bg-slate-50 text-left text-slate-500"><tr>{['User', 'Webhook callback URL', 'Service start', 'Paid through', 'Status', 'Access', 'Billing Mode', 'Balance', 'Actions'].map(x => <th key={x} className="px-4 py-3 font-medium">{x}</th>)}</tr></thead><tbody className="divide-y">{visibleUsers.map(user => <tr key={user.id} className="hover:bg-slate-50"><td className="px-4 py-4"><div className="font-semibold">{user.businessName}</div><div className="text-xs text-slate-500">{user.email}</div></td><td className="px-4 py-4 min-w-64 max-w-80">{user.connection.connected ? user.connection.webhookUrl ? <div className="flex items-start gap-2"><code className="block max-w-64 truncate text-[11px] text-slate-600" title={user.connection.webhookUrl}>{user.connection.webhookUrl}</code><button type="button" onClick={() => void copyManualMetaValue(user.connection.webhookUrl!, 'Webhook callback URL')} className="shrink-0 rounded border px-2 py-1 text-xs font-semibold hover:bg-slate-100">Copy</button></div> : <span className="text-xs text-amber-700" title="Configure a valid HTTPS BASE_URL on the API server">Unavailable</span> : <span className="text-xs text-slate-400">Not connected</span>}</td><td className="px-4 py-4 whitespace-nowrap text-slate-600">{formatDateOnly(user.serviceStartDate)}</td><td className={`px-4 py-4 whitespace-nowrap ${!user.servicePaidThroughDate ? 'text-amber-700' : 'text-slate-600'}`}>{formatDateOnly(user.servicePaidThroughDate)}</td><td className="px-4 py-4"><button onClick={() => toggleActive(user)} className={`rounded-full px-2.5 py-1 text-xs font-semibold ${user.active ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'}`}>{user.active ? 'Active' : 'Inactive'}</button></td><td className="px-4 py-4"><span className="text-xs text-slate-600">{user.permissions.length} sections</span></td><td className="px-4 py-4 whitespace-nowrap"><span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${billingModeClass(user.billingMode)}`}>{billingModeLabel(user.billingMode)}</span></td><td className="px-4 py-4 font-semibold">{user.creditBalance.toLocaleString()}</td><td className="px-4 py-4"><div className="flex flex-wrap gap-1.5"><button onClick={() => openEdit(user)} className="rounded border px-2 py-1 hover:bg-slate-100">Edit</button><button onClick={() => removeUser(user)} className="rounded border px-2 py-1 text-red-600 hover:bg-red-50"><Trash2 className="w-4 h-4" /></button></div></td></tr>)}</tbody></table>{!visibleUsers.length && <div className="p-8 text-center text-sm text-slate-500">No users match these filters.</div>}</div>
              ) : (
                  <div className="grid sm:grid-cols-2 xl:grid-cols-3 gap-4 p-5">{visibleUsers.map(user => <div key={user.id} className="rounded-xl border p-4"><div className="flex items-start justify-between gap-3"><div><p className="font-semibold">{user.businessName}</p><p className="text-xs text-slate-500 mt-1">{user.email}</p></div><span className={`rounded-full px-2 py-1 text-[11px] font-semibold ${user.active ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'}`}>{user.active ? 'Active' : 'Inactive'}</span></div>{user.connection.connected && <div className="mt-4 rounded-lg bg-slate-50 p-3"><p className="text-xs font-semibold text-slate-500">Webhook callback URL</p>{user.connection.webhookUrl ? <div className="mt-1 flex items-start gap-2"><code className="min-w-0 flex-1 break-all text-[11px] text-slate-600">{user.connection.webhookUrl}</code><button type="button" onClick={() => void copyManualMetaValue(user.connection.webhookUrl!, 'Webhook callback URL')} className="shrink-0 rounded border bg-white px-2 py-1 text-xs font-semibold">Copy</button></div> : <p className="mt-1 text-xs text-amber-700">Unavailable: check the server’s public URL setting.</p>}</div>}<div className="mt-5 grid grid-cols-3 gap-3 text-sm"><div><p className="text-xs text-slate-500">Service start</p><p className="font-semibold">{formatDateOnly(user.serviceStartDate)}</p></div><div><p className="text-xs text-slate-500">Paid through</p><p className={`font-semibold ${!user.servicePaidThroughDate ? 'text-amber-700' : ''}`}>{formatDateOnly(user.servicePaidThroughDate)}</p></div><div><p className="text-xs text-slate-500">Balance</p><p className="font-semibold">{user.creditBalance.toLocaleString()}</p></div></div><div className="mt-4 flex items-center justify-between gap-3"><span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${billingModeClass(user.billingMode)}`}>{billingModeLabel(user.billingMode)}</span><span className="text-xs text-slate-500">{user.permissions.length} sections</span></div><div className="mt-4 flex gap-2"><button onClick={() => openEdit(user)} className="flex-1 rounded-lg border px-2 py-1.5 text-sm">Edit</button><button onClick={() => toggleActive(user)} className="flex-1 rounded-lg border px-2 py-1.5 text-sm">{user.active ? 'Deactivate' : 'Activate'}</button></div></div>)}{!visibleUsers.length && <div className="col-span-full p-8 text-center text-sm text-slate-500">No users match these filters.</div>}</div>
              )}
            </section>
          )}
          {activePage === 'users' && <section className="rounded-xl bg-white border p-6">
            <div className="mb-4">
              <h2 className="text-lg font-bold">Tenant GPT-6 Luna API keys</h2>
              <p className="mt-1 text-sm text-slate-500">Save a separate key for each user. Keys are encrypted on the server and never shown again. Business information is uploaded to that user’s OpenAI knowledge store.</p>
            </div>
            <form onSubmit={saveAiApiKey} className="grid gap-4 md:grid-cols-[1fr_1fr_auto] md:items-end">
              <label className="text-sm font-medium">User
                <select required value={aiKeyUserId} onChange={e => setAiKeyUserId(e.target.value)} className="mt-1 w-full rounded-lg border bg-white px-3 py-2">
                  <option value="">Select a user</option>
                  {users.map(user => <option key={user.id} value={user.id}>{user.businessName} {user.aiSmartBotHasApiKey ? '· key saved' : '· no key'}</option>)}
                </select>
              </label>
              <label className="text-sm font-medium">API key
                <input required type="password" autoComplete="new-password" value={aiKeyDraft} onChange={e => setAiKeyDraft(e.target.value.slice(0, 512))} maxLength={512} placeholder="Paste or replace this user’s key" className="mt-1 w-full rounded-lg border px-3 py-2" />
              </label>
              <button disabled={!aiKeyUserId || !aiKeyDraft.trim()} className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">Save key</button>
            </form>
            {users.find(user => user.id === aiKeyUserId) && <p className="mt-3 text-xs text-slate-600">
              {users.find(user => user.id === aiKeyUserId)?.aiSmartBotKnowledgeReady
                ? 'Business information is indexed for this user.'
                : users.find(user => user.id === aiKeyUserId)?.aiSmartBotHasApiKey
                  ? 'Key is saved. Add or save business information to index it.'
                  : 'Save a key and business information before enabling Smart Bot.'}
            </p>}
            {users.find(user => user.id === aiKeyUserId)?.aiSmartBotHasApiKey && <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
              <span>A key is saved for this user. Saving a new one replaces it.</span>
              <button type="button" onClick={removeAiApiKey} className="rounded-md border border-red-200 px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50">Remove key and disable bot</button>
            </div>}
          </section>}
          {activePage === 'connections' && <section className="rounded-xl bg-white border overflow-hidden">
            <div className="p-6 border-b"><h2 className="text-xl font-bold">Facebook & WhatsApp connections</h2><p className="text-sm text-slate-500 mt-1">Connect, reconnect, inspect and disconnect any user account. Meta credentials remain encrypted and hidden.</p></div>
            <div className="p-5 border-b"><AdminToolbar search={directorySearch} onSearch={setDirectorySearch} searchPlaceholder="Search connection owners…" filter={directoryFilter} onFilter={setDirectoryFilter} filterOptions={[['all', 'All users'], ['connected', 'Connected'], ['unconnected', 'Not connected'], ['active', 'Active accounts'], ['inactive', 'Inactive accounts']]} sort={directorySort} onSort={setDirectorySort} sortOptions={[['newest', 'Newest first'], ['name', 'Name A–Z'], ['credits', 'Highest balance']]} viewMode={directoryView} onViewMode={setDirectoryView} /></div>
            <div className={directoryView === 'grid' ? 'grid md:grid-cols-2 gap-4 p-5' : 'divide-y'}>
              {visibleUsers.map(user => <div key={user.id} className={`p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 ${directoryView === 'grid' ? 'rounded-xl border' : ''}`}>
                <div className="flex items-center gap-3">
                  <div className={`rounded-lg p-2 ${user.connection.connected ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-400'}`}><Link2Off className="w-5 h-5" /></div>
                  <div><p className="font-semibold">{user.businessName}</p><p className="text-xs text-slate-500">{user.email}</p><p className={`text-xs mt-1 ${user.connection.connected ? 'text-emerald-600' : 'text-slate-400'}`}>{user.connection.connected ? `Connected · ${user.connection.phoneNumberId ?? 'Phone ID unavailable'}${user.connection.onboardingType === 'manual' ? ' · Manual Meta app' : ''}` : 'Not connected'}</p>{user.connection.connected && <p className="text-[11px] text-slate-400 mt-1">WABA: {user.connection.wabaId ?? 'Unavailable'}</p>}</div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {user.connection.onboardingType === 'manual'
                    ? <span className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-medium text-slate-600">Managed manually above</span>
                    : <button disabled={isConnectingFacebook} onClick={() => launchFacebookSignup(user.id)} className="rounded-lg bg-emerald-600 px-3 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-60">{isConnectingFacebook ? 'Connecting…' : user.connection.connected ? 'Reconnect Facebook' : 'Connect Facebook'}</button>}
                  {user.connection.connected && <button onClick={() => disconnect(user)} className="rounded-lg border border-amber-200 px-3 py-2 text-sm text-amber-700 hover:bg-amber-50">Disconnect</button>}
                </div>
              </div>)}
            </div>
            {!visibleUsers.length && <div className="p-8 text-center text-sm text-slate-500">No connections match these filters.</div>}
          </section>}
          {activePage === 'reports' && !reportUserId && <section className="rounded-xl bg-white border overflow-hidden"><div className="p-6 border-b"><h2 className="text-xl font-bold">User reports</h2><p className="text-sm text-slate-500 mt-1">Each account has a dedicated report with detailed usage, balances and transaction history.</p></div><div className="p-5 border-b"><AdminToolbar search={directorySearch} onSearch={setDirectorySearch} searchPlaceholder="Search reports by user name or email…" filter={directoryFilter} onFilter={setDirectoryFilter} filterOptions={[['all', 'All users'], ['active', 'Active accounts'], ['inactive', 'Inactive accounts'], ['connected', 'Connected'], ['unconnected', 'Not connected']]} sort={directorySort} onSort={setDirectorySort} sortOptions={[['newest', 'Newest first'], ['name', 'Name A–Z'], ['credits', 'Highest balance']]} viewMode={directoryView} onViewMode={setDirectoryView} /></div><div className={directoryView === 'grid' ? 'grid md:grid-cols-2 gap-4 p-5' : 'divide-y'}>{visibleUsers.map(user => <div key={user.id} className={`p-5 flex items-center justify-between gap-4 ${directoryView === 'grid' ? 'rounded-xl border' : ''}`}><div><p className="font-semibold">{user.businessName}</p><p className="text-xs text-slate-500">{user.email} · Started {new Date(user.createdAt).toLocaleDateString()}</p><p className="text-xs text-slate-400 mt-1">{user.creditBalance.toLocaleString()} current credits · {user.active ? 'Active account' : 'Inactive account'}</p></div><button onClick={() => showReport(user)} className="shrink-0 rounded-lg bg-emerald-600 px-3 py-2 text-sm font-semibold text-white hover:bg-emerald-700">Open detailed report</button></div>)}</div>{!visibleUsers.length && <div className="p-8 text-center text-sm text-slate-500">No reports match these filters.</div>}</section>}
          {activePage === 'reports' && reportUserId && <section className="space-y-6">{!report && <div className="rounded-xl bg-white border p-10 text-center text-slate-500">Loading detailed report…</div>}{report && <><button onClick={() => goTo('reports')} className="text-sm font-semibold text-emerald-700 hover:underline">← Back to all reports</button><div className="rounded-xl bg-white border p-6 flex flex-col lg:flex-row lg:items-start justify-between gap-5"><div><p className="text-xs uppercase tracking-wider text-emerald-600 font-semibold">Account report</p><h2 className="text-2xl font-bold mt-1">{report.user.businessName}</h2><p className="text-sm text-slate-500 mt-1">{report.user.email} · Joined {new Date(report.user.createdAt).toLocaleDateString()}</p></div><div className="flex gap-2"><span className={`rounded-full px-3 py-1 text-xs font-semibold ${report.user.active ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'}`}>{report.user.active ? 'Active' : 'Inactive'}</span><span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-600">{report.user.role}</span></div></div><div className="grid grid-cols-2 lg:grid-cols-5 gap-4">{[['Current balance', report.user.creditBalance], ['Used today', report.usage.dayUsed], ['Used this week', report.usage.weekUsed], ['Used this month', report.usage.monthUsed], ['Total purchased', report.usage.totalPurchased]].map(([label, value]) => <div key={label} className="rounded-xl bg-white border p-5"><p className="text-sm text-slate-500">{label}</p><p className="mt-2 text-2xl font-bold">{Number(value).toLocaleString()}</p><p className="text-xs text-slate-400 mt-1">credits</p></div>)}</div><div className="grid lg:grid-cols-3 gap-6"><section className="lg:col-span-2 rounded-xl bg-white border overflow-hidden"><div className="p-5 border-b"><h3 className="font-bold">Credit activity</h3><p className="text-sm text-slate-500 mt-1">{report.usage.totalTransactions} total transactions recorded for this account.</p></div><div className="overflow-x-auto"><table className="w-full text-sm"><thead className="bg-slate-50 text-left text-slate-500"><tr><th className="px-5 py-3">Date</th><th className="px-5 py-3">Type</th><th className="px-5 py-3">Amount</th><th className="px-5 py-3">Balance after</th><th className="px-5 py-3">Description</th></tr></thead><tbody className="divide-y">{report.transactions.map((item: any) => <tr key={item.id}><td className="px-5 py-3 whitespace-nowrap">{new Date(item.createdAt).toLocaleString()}</td><td className="px-5 py-3">{item.type}</td><td className="px-5 py-3 font-semibold">{item.amount.toLocaleString()}</td><td className="px-5 py-3">{item.balanceAfter.toLocaleString()}</td><td className="px-5 py-3 text-slate-500">{item.description || '—'}</td></tr>)}</tbody></table>{!report.transactions.length && <div className="p-8 text-center text-sm text-slate-500">No transactions recorded.</div>}</div></section><section className="rounded-xl bg-white border p-5"><h3 className="font-bold">Account details</h3><div className="mt-4 space-y-4 text-sm"><div className="flex justify-between gap-3"><span className="text-slate-500">Connection</span><span className={report.user.metaWabaConnected ? 'text-emerald-600 font-semibold' : 'text-slate-500'}>{report.user.metaWabaConnected ? 'Connected' : 'Not connected'}</span></div><div className="flex justify-between gap-3"><span className="text-slate-500">Total used</span><span className="font-semibold">{Number(report.usage.totalUsed).toLocaleString()} credits</span></div><div className="flex justify-between gap-3"><span className="text-slate-500">Transactions</span><span className="font-semibold">{report.usage.totalTransactions}</span></div><div className="flex justify-between gap-3"><span className="text-slate-500">Report period</span><span className="font-semibold">Last 30 days</span></div></div><button onClick={() => openCreditEditor(users.find(user => user.id === reportUserId) ?? selected as ManagedUser)} className="mt-6 w-full rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white">Adjust user credits</button></section></div></>}</section>}
          {activePage === 'analytics' && <DetailedAnalytics analytics={analytics} range={analyticsRange} onRange={setAnalyticsRange} />}
        </main>
      </div>
      {creditUser && <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"><form onSubmit={submitCreditAdjustment} className="bg-white rounded-2xl w-full max-w-md p-6 shadow-2xl"><div className="flex items-start justify-between mb-5"><div><h2 className="text-xl font-bold">Adjust credits</h2><p className="text-sm text-slate-500 mt-1">{creditUser.businessName} · {creditUser.creditBalance.toLocaleString()} current credits</p></div><button type="button" onClick={() => setCreditUser(null)}><X /></button></div><div className="grid grid-cols-2 gap-3 mb-4"><button type="button" onClick={() => setCreditForm({...creditForm, direction: 'add'})} className={`rounded-lg border px-3 py-2 text-sm font-semibold ${creditForm.direction === 'add' ? 'border-emerald-600 bg-emerald-50 text-emerald-700' : ''}`}>Add credits</button><button type="button" onClick={() => setCreditForm({...creditForm, direction: 'deduct'})} className={`rounded-lg border px-3 py-2 text-sm font-semibold ${creditForm.direction === 'deduct' ? 'border-amber-500 bg-amber-50 text-amber-700' : ''}`}>Deduct credits</button></div><label className="block text-sm font-medium">Amount<input required min="1" max="100000" step="1" inputMode="numeric" type="number" value={creditForm.amount} onChange={e => setCreditForm({...creditForm, amount: e.target.value.replace(/\D/g, '').slice(0, 6)})} className="mt-1 w-full rounded-lg border px-3 py-2" placeholder="e.g. 100" /></label><label className="block text-sm font-medium mt-4">Reason<input required maxLength={500} value={creditForm.description} onChange={e => setCreditForm({...creditForm, description: e.target.value})} className="mt-1 w-full rounded-lg border px-3 py-2" placeholder="e.g. Monthly plan allocation" /></label><p className="mt-3 text-xs text-slate-500">This adjustment will be recorded in the credit transaction history.</p><button className={`mt-5 w-full rounded-lg py-2.5 font-semibold text-white ${creditForm.direction === 'add' ? 'bg-emerald-600' : 'bg-amber-600'}`}>{creditForm.direction === 'add' ? 'Add credits' : 'Deduct credits'}</button></form></div>}
          {showForm && <MasterAdminUserDialog
            selected={selected}
            form={form}
            setForm={setForm}
            connectionMode={connectionMode}
            setConnectionMode={setConnectionMode}
            manualMetaCredentials={manualMetaCredentials}
            setManualMetaCredentials={setManualMetaCredentials}
            manualMetaSaveResult={manualMetaSaveResult}
            savingUser={savingUser}
            onSubmit={saveUser}
            onClose={() => {
              setShowForm(false);
              setManualMetaCredentials(blankManualMetaCredentials);
              setManualMetaSaveResult(null);
            }}
            onCopy={copyManualMetaValue}
          />}
    </div>
  );
}