import { FormEvent, useState } from 'react';
import { AlertCircle, Check, CheckCircle2, Clipboard, KeyRound, LoaderCircle, LockKeyhole, Phone, RefreshCw, ShieldCheck, X } from 'lucide-react';
import { masterApi } from '../../lib/api';

export type ManualWhatsAppClient = {
  id: string;
  businessName: string;
  email: string;
  active: boolean;
  connection: {
    connected: boolean;
    wabaId?: string | null;
    phoneNumberId?: string | null;
    displayPhone?: string | null;
    onboardingType?: string | null;
    status?: string | null;
  };
};

type Credentials = {
  wabaId: string;
  phoneNumberId: string;
  accessToken: string;
  appId: string;
  appSecret: string;
};

type TestResult = {
  valid: boolean;
  displayPhone: string;
  status: string;
  nameStatus: string;
  platformType: string;
};

type SaveResult = {
  clientId: string;
  webhookUrl: string;
  webhookVerifyToken: string;
  displayPhone: string;
  status: string;
};

type HealthResult = {
  status: string;
  qualityRating: string;
  platformType: string;
};

const emptyCredentials: Credentials = {
  wabaId: '',
  phoneNumberId: '',
  accessToken: '',
  appId: '',
  appSecret: '',
};

const inputClass = 'mt-1.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-800 outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100 disabled:bg-slate-50';
const labelClass = 'block text-xs font-semibold tracking-wide text-slate-600';

function InlineError({ children }: { children: string }) {
  return <div role="alert" data-testid="status-manual-error" className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-sm text-rose-800">
    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /> <span>{children}</span>
  </div>;
}

export default function ManualWhatsAppOnboarding({
  clients,
  loading = false,
  onSaved,
  onClose,
  onCreateClient,
}: {
  clients: ManualWhatsAppClient[];
  loading?: boolean;
  onSaved: () => void | Promise<void>;
  onClose: () => void;
  onCreateClient?: () => void;
}) {
  const [clientId, setClientId] = useState('');
  const [credentials, setCredentials] = useState<Credentials>(emptyCredentials);
  const [busy, setBusy] = useState<'test' | 'save' | 'health' | 'rotate' | 'register' | null>(null);
  const [error, setError] = useState('');
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [savedResult, setSavedResult] = useState<SaveResult | null>(null);
  const [health, setHealth] = useState<HealthResult | null>(null);
  const [copied, setCopied] = useState<'url' | 'token' | null>(null);
  const [rotateToken, setRotateToken] = useState('');
  const [pin, setPin] = useState('');
  const selectedClient = clients.find(client => client.id === clientId);
  const manualConnected = Boolean(selectedClient?.connection.connected &&
    selectedClient.connection.onboardingType?.toLowerCase().startsWith('manual'));
  const otherConnectionExists = Boolean(selectedClient?.connection.connected && !manualConnected);

  const clearCredentials = () => {
    setCredentials(emptyCredentials);
    setRotateToken('');
    setPin('');
  };

  const close = () => {
    clearCredentials();
    setError('');
    onClose();
  };

  const updateCredential = (key: keyof Credentials, value: string) => {
    setCredentials(current => ({ ...current, [key]: value }));
    setError('');
    setTestResult(null);
  };

  const submitWithCredentials = async (kind: 'test' | 'save') => {
    if (!clientId) {
      setError('Choose an existing client before continuing.');
      return;
    }
    const missing = Object.values(credentials).some(value => !value.trim());
    if (missing) {
      setError('Complete each Meta credential field before continuing.');
      return;
    }
    setBusy(kind);
    setError('');
    setTestResult(null);
    try {
      const path = `/master-admin/users/${encodeURIComponent(clientId)}/manual-whatsapp`;
      if (kind === 'test') {
        const result = await masterApi.post<TestResult>(`${path}/test`, credentials);
        setTestResult(result);
        if (!result.valid) setError('Meta could not verify these credentials. Check the IDs, app details and token, then test again.');
      } else {
        const result = await masterApi.post<SaveResult>(path, credentials);
        setSavedResult(result);
        clearCredentials();
        setTestResult(null);
        await onSaved();
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : `Unable to ${kind === 'test' ? 'test' : 'save'} this connection. Try again.`);
    } finally {
      setBusy(null);
    }
  };

  const loadHealth = async () => {
    if (!clientId) return;
    setBusy('health');
    setError('');
    try {
      const result = await masterApi.get<HealthResult>(`/master-admin/users/${encodeURIComponent(clientId)}/manual-whatsapp/health`);
      setHealth(result);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Unable to retrieve connection health.');
    } finally {
      setBusy(null);
    }
  };

  const rotate = async (event: FormEvent) => {
    event.preventDefault();
    if (!clientId || !rotateToken.trim()) return;
    setBusy('rotate');
    setError('');
    try {
      await masterApi.post<{ ok: boolean }>(`/master-admin/users/${encodeURIComponent(clientId)}/manual-whatsapp/rotate-token`, { accessToken: rotateToken });
      setRotateToken('');
      setError('');
      setHealth(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Unable to rotate the access token.');
    } finally {
      setBusy(null);
    }
  };

  const registerNumber = async (event: FormEvent) => {
    event.preventDefault();
    if (!clientId || !pin.trim()) return;
    setBusy('register');
    setError('');
    try {
      await masterApi.post<{ ok: boolean }>(`/master-admin/users/${encodeURIComponent(clientId)}/manual-whatsapp/register-number`, { pin });
      setPin('');
      await loadHealth();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Unable to register this number.');
    } finally {
      setBusy(null);
    }
  };

  const copyValue = async (value: string, key: 'url' | 'token') => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
      window.setTimeout(() => setCopied(current => current === key ? null : current), 1800);
    } catch {
      setError('Clipboard access is unavailable. Select and copy the value manually.');
    }
  };

  return <section aria-labelledby="manual-wa-title" data-testid="panel-manual-whatsapp" className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
    <header className="flex items-start justify-between gap-4 border-b border-slate-100 bg-[#f8faf7] px-5 py-5 sm:px-6">
      <div className="flex items-start gap-3">
        <div className="rounded-lg border border-emerald-100 bg-emerald-50 p-2.5 text-emerald-800"><LockKeyhole className="h-5 w-5" /></div>
        <div>
          <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-emerald-800">Manual setup</p>
          <h2 id="manual-wa-title" className="mt-1 text-lg font-semibold tracking-tight text-slate-900">Connect with Meta credentials</h2>
          <p className="mt-1 max-w-xl text-sm leading-5 text-slate-500">Attach an existing WhatsApp Business account to its client workspace. Credentials are sent securely and never shown again after save.</p>
        </div>
      </div>
      <button type="button" onClick={close} data-testid="button-close-manual-whatsapp" aria-label="Close manual setup" className="rounded-md p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700">
        <X className="h-4 w-4" />
      </button>
    </header>

    <div className="space-y-5 p-5 sm:p-6">
      {savedResult ? <div className="space-y-5" data-testid="state-manual-success">
        <div className="flex gap-3 rounded-lg border border-emerald-200 bg-emerald-50 p-4">
          <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700" />
          <div><p className="font-semibold text-emerald-950">WhatsApp connection saved</p><p className="mt-1 text-sm text-emerald-900/80">{savedResult.displayPhone || 'Phone number connected'} · {savedResult.status}</p></div>
        </div>
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-4">
          <div className="flex items-start gap-3">
            <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-amber-800" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-amber-950">Webhook verify token · shown once</p>
              <p className="mt-1 text-xs leading-5 text-amber-900/75">Copy this token now and store it in the client’s Meta webhook configuration. It will not be displayed again.</p>
              <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                <code data-testid="text-webhook-verify-token" className="min-w-0 flex-1 break-all rounded-md border border-amber-200 bg-white/80 px-3 py-2 font-mono text-xs text-slate-800">{savedResult.webhookVerifyToken}</code>
                <button type="button" onClick={() => void copyValue(savedResult.webhookVerifyToken, 'token')} data-testid="button-copy-webhook-token" className="inline-flex items-center justify-center gap-2 rounded-md border border-amber-300 bg-white px-3 py-2 text-xs font-semibold text-amber-950 hover:bg-amber-100">
                  {copied === 'token' ? <Check className="h-3.5 w-3.5" /> : <Clipboard className="h-3.5 w-3.5" />}{copied === 'token' ? 'Copied' : 'Copy token'}
                </button>
              </div>
              <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                <span data-testid="text-webhook-url" className="min-w-0 flex-1 break-all rounded-md border border-amber-200/80 bg-white/60 px-3 py-2 font-mono text-[11px] text-slate-600">{savedResult.webhookUrl}</span>
                <button type="button" onClick={() => void copyValue(savedResult.webhookUrl, 'url')} data-testid="button-copy-webhook-url" className="inline-flex items-center justify-center gap-2 rounded-md border border-amber-300 bg-white px-3 py-2 text-xs font-semibold text-amber-950 hover:bg-amber-100">
                  {copied === 'url' ? <Check className="h-3.5 w-3.5" /> : <Clipboard className="h-3.5 w-3.5" />}{copied === 'url' ? 'Copied' : 'Copy URL'}
                </button>
              </div>
            </div>
          </div>
        </div>
        <button type="button" onClick={close} data-testid="button-finish-manual-whatsapp" className="w-full rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 sm:w-auto">Done</button>
      </div> : <>
        <div>
          <label htmlFor="manual-client" className={labelClass}>Existing client <span className="text-rose-600">*</span></label>
          <select id="manual-client" value={clientId} onChange={event => { setClientId(event.target.value); setError(''); setHealth(null); setTestResult(null); }} disabled={busy !== null || loading} data-testid="select-manual-client" className={inputClass}>
            <option value="">{loading ? 'Loading client workspaces…' : 'Select a client workspace'}</option>
            {clients.map(client => {
              const connectionLabel = client.connection.connected
                ? (client.connection.onboardingType?.toLowerCase().startsWith('manual')
                  ? 'Manual connection'
                  : 'Already connected · disconnect first')
                : client.active ? 'Available' : 'Inactive';
              return <option key={client.id} value={client.id}>{client.businessName} · {client.email} · {connectionLabel}</option>;
            })}
          </select>
          {!loading && !clients.length && <div data-testid="text-no-manual-clients" className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950">
            <p className="font-semibold">No client accounts are available in this preview.</p>
            <p className="mt-1 text-xs leading-5 text-amber-900/80">Create a client in User Management, or open Master Admin on your live server. The preview may show a different client list.</p>
            {onCreateClient && <button type="button" onClick={onCreateClient} data-testid="button-open-user-management" className="mt-2 rounded-md border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold hover:bg-amber-100">Open User Management</button>}
          </div>}
          {selectedClient && <div data-testid="text-selected-manual-client" className="mt-2 flex items-center justify-between gap-3 rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-600"><span>{selectedClient.businessName} <span className="text-slate-400">/</span> {selectedClient.email}</span><span className={`rounded-full px-2 py-1 font-semibold ${selectedClient.active ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'}`}>{selectedClient.active ? 'Active' : 'Inactive'}</span></div>}
        </div>

        {otherConnectionExists && <div data-testid="status-existing-connection" className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
          <p className="font-semibold">This client already has a WhatsApp connection.</p>
          <p className="mt-1 text-xs leading-5 text-amber-900/80">To replace it with manual credentials, close this panel, disconnect the current connection from the Connections list, then reopen manual setup.</p>
          <button type="button" onClick={onClose} data-testid="button-return-to-connections" className="mt-3 rounded-md border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold hover:bg-amber-100">Return to Connections</button>
        </div>}

        {manualConnected ? <div className="space-y-4 rounded-lg border border-slate-200 bg-slate-50/70 p-4" data-testid="section-manual-connection-actions">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div><p className="text-sm font-semibold text-slate-900">Manual connection actions</p><p className="mt-1 text-xs text-slate-500">Inspect the account or update its connection credentials.</p></div>
            <button type="button" onClick={() => void loadHealth()} disabled={busy !== null} data-testid="button-check-manual-health" className="inline-flex items-center justify-center gap-2 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50">
              {busy === 'health' ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}Refresh health
            </button>
          </div>
          {health && <div data-testid="status-manual-health" className="grid grid-cols-3 gap-2 rounded-md border border-slate-200 bg-white p-3 text-xs">
            {[['Connection', health.status], ['Quality', health.qualityRating], ['Platform', health.platformType]].map(([label, value]) => <div key={label}><p className="text-slate-400">{label}</p><p className="mt-1 truncate font-semibold text-slate-800">{value || '—'}</p></div>)}
          </div>}
          <form onSubmit={rotate} className="grid gap-2 sm:grid-cols-[1fr_auto]">
            <label className={labelClass}>Replacement access token<input value={rotateToken} onChange={event => setRotateToken(event.target.value)} type="password" autoComplete="new-password" placeholder="Paste replacement token" disabled={busy !== null} data-testid="input-rotate-access-token" className={inputClass} /></label>
            <button type="submit" disabled={!rotateToken.trim() || busy !== null} data-testid="button-rotate-access-token" className="self-end rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50">{busy === 'rotate' ? 'Updating…' : 'Rotate token'}</button>
          </form>
          <form onSubmit={registerNumber} className="grid gap-2 sm:grid-cols-[1fr_auto]">
            <label className={labelClass}>Registration PIN<input value={pin} onChange={event => setPin(event.target.value)} type="password" inputMode="numeric" autoComplete="off" placeholder="Enter Meta registration PIN" disabled={busy !== null} data-testid="input-register-pin" className={inputClass} /></label>
            <button type="submit" disabled={!pin.trim() || busy !== null} data-testid="button-register-number" className="self-end rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50">{busy === 'register' ? 'Registering…' : 'Register number'}</button>
          </form>
        </div> : null}

        {!manualConnected && !otherConnectionExists && <div className="space-y-4" data-testid="section-manual-credentials">
          <div className="flex items-center gap-2 border-b border-slate-100 pb-2"><ShieldCheck className="h-4 w-4 text-emerald-700" /><h3 className="text-sm font-semibold text-slate-900">Meta account credentials</h3><span className="ml-auto text-[10px] font-medium uppercase tracking-wider text-slate-400">All fields required</span></div>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className={labelClass}>WhatsApp Business Account ID<input value={credentials.wabaId} onChange={event => updateCredential('wabaId', event.target.value)} autoComplete="off" placeholder="For example, 1029384756" disabled={busy !== null} data-testid="input-manual-waba-id" className={inputClass} /></label>
            <label className={labelClass}>Phone number ID<input value={credentials.phoneNumberId} onChange={event => updateCredential('phoneNumberId', event.target.value)} autoComplete="off" placeholder="Meta phone number ID" disabled={busy !== null} data-testid="input-manual-phone-number-id" className={inputClass} /></label>
            <label className={`${labelClass} sm:col-span-2`}>System user access token<input value={credentials.accessToken} onChange={event => updateCredential('accessToken', event.target.value)} type="password" autoComplete="new-password" placeholder="Paste a long-lived system user token" disabled={busy !== null} data-testid="input-manual-access-token" className={inputClass} /><span className="mt-1 block font-normal tracking-normal text-slate-400">Used only to verify and save this connection. It is never rendered after save.</span></label>
            <label className={labelClass}>Meta app ID<input value={credentials.appId} onChange={event => updateCredential('appId', event.target.value)} autoComplete="off" placeholder="Meta app ID" disabled={busy !== null} data-testid="input-manual-app-id" className={inputClass} /></label>
            <label className={labelClass}>Meta app secret<input value={credentials.appSecret} onChange={event => updateCredential('appSecret', event.target.value)} type="password" autoComplete="new-password" placeholder="Meta app secret" disabled={busy !== null} data-testid="input-manual-app-secret" className={inputClass} /></label>
          </div>
        </div>}

        {error && <InlineError>{error}</InlineError>}
        {testResult?.valid && <div role="status" data-testid="status-manual-test-success" className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-900">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /><span><strong>Credentials verified.</strong> {testResult.displayPhone} · {testResult.status} · {testResult.nameStatus} · {testResult.platformType}</span>
        </div>}
        {busy === 'test' && <div data-testid="status-manual-testing" className="flex items-center gap-2 text-xs text-slate-500"><LoaderCircle className="h-3.5 w-3.5 animate-spin" />Checking credentials with Meta…</div>}

        {!manualConnected && !otherConnectionExists && <div className="flex flex-col-reverse gap-2 border-t border-slate-100 pt-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="flex items-center gap-1.5 text-[11px] text-slate-400"><LockKeyhole className="h-3 w-3" />Sensitive values are not retained after save.</p>
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <button type="button" onClick={() => void submitWithCredentials('test')} disabled={busy !== null || !clientId || !Object.values(credentials).every(value => value.trim())} data-testid="button-test-manual-credentials" className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50">
              {busy === 'test' ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}Test credentials
            </button>
            <button type="button" onClick={() => void submitWithCredentials('save')} disabled={busy !== null || !clientId || !Object.values(credentials).every(value => value.trim())} data-testid="button-save-manual-connection" className="inline-flex items-center justify-center gap-2 rounded-lg bg-emerald-700 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50">
              {busy === 'save' ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Phone className="h-4 w-4" />}{busy === 'save' ? 'Saving connection…' : 'Save connection'}
            </button>
          </div>
        </div>}
      </>}
    </div>
  </section>;
}
