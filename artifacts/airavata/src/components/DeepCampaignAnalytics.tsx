import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, Loader2, MessageCircle, RefreshCw, Users } from 'lucide-react';
import { useLocation } from 'wouter';
import { api } from '@/lib/api';
import { useAuth } from '@/context/AuthContext';

type RangeDays = 7 | 30;

interface Responder {
  contactId: string;
  name?: string | null;
  phone: string;
  repliedAt: string;
  retargetable: boolean;
}

interface CampaignAnalytics {
  id: string;
  name: string;
  status: string;
  sent: number;
  delivered: number;
  read: number;
  recipients: number;
  replies: number;
  replyRate: number | null;
  spendEstimate: number | null;
  spendEstimateUnavailableReason: string;
  responders: Responder[];
}

interface AnalyticsResponse {
  rangeDays: number;
  start: string;
  end: string;
  invoice: { status: string; message: string; billingHubUrl: string };
  campaigns: CampaignAnalytics[];
}

interface MetaInsights {
  totalCharges?: number;
  currency?: string | null;
  chargesAvailable?: boolean;
  chargesUnavailableReason?: string | null;
  creditLine?: {
    balance: number;
    available: number;
    maximum: number | null;
    currency: string | null;
  } | null;
}

const money = (amount: number, currency?: string | null) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency: currency || 'USD' }).format(amount);
const chargeLabel = (amount: number, currency?: string | null) =>
  currency ? money(amount, currency) : `${amount.toLocaleString()} (currency not reported)`;

export default function DeepCampaignAnalytics() {
  const { user } = useAuth();
  const [, navigate] = useLocation();
  const [range, setRange] = useState<RangeDays>(30);
  const [campaignId, setCampaignId] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const metaVisible = Boolean(user?.metaWabaConnected || user?.billingMode === 'meta_direct' || user?.isProtectedMasterAdmin);

  const analyticsQuery = useQuery<AnalyticsResponse>({
    queryKey: ['campaign-deep-analytics', range],
    queryFn: () => api.get(`/campaigns/deep-analytics?range=${range}`),
    retry: 1,
    refetchOnWindowFocus: true,
    refetchOnMount: 'always',
  });
  const metaQuery = useQuery<{ insights: MetaInsights }>({
    queryKey: ['meta-billing-insights-v2', range],
    queryFn: () => api.get(`/meta/billing-insights?range=${range}`),
    enabled: metaVisible,
    staleTime: 0,
    refetchOnMount: 'always',
  });

  const campaigns = analyticsQuery.data?.campaigns ?? [];
  const selectedCampaign = useMemo(
    () => campaigns.find((campaign) => campaign.id === campaignId) ?? campaigns[0] ?? null,
    [campaigns, campaignId],
  );
  const responders = selectedCampaign?.responders ?? [];
  const selectable = responders.filter((responder) => responder.retargetable);
  const picked = selectedIds.filter((id) => selectable.some((responder) => responder.contactId === id));
  const meta = metaQuery.data?.insights;

  const toggleResponder = (id: string) => {
    setSelectedIds((current) => current.includes(id)
      ? current.filter((contactId) => contactId !== id)
      : [...current, id]);
  };

  const openRetarget = () => {
    if (!picked.length) return;
    navigate(`/create-campaign?contactIds=${encodeURIComponent(picked.join(','))}`);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="text-lg font-bold text-gray-900">Deep campaign analytics</h2>
          <p className="mt-1 text-sm text-gray-600">Replies are matched to the latest campaign message sent to that contact, within 24 hours.</p>
        </div>
        <label className="flex items-center gap-2 text-sm font-medium text-gray-700">
          Date range
          <select value={range} onChange={(event) => { setRange(Number(event.target.value) as RangeDays); setSelectedIds([]); }} className="rounded-lg border bg-white px-3 py-2">
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
          </select>
        </label>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <section className="rounded-xl border bg-white p-5">
          <p className="text-sm font-medium text-gray-600">Meta WhatsApp charges</p>
          {metaQuery.isLoading ? <Loader2 className="mt-3 h-5 w-5 animate-spin text-gray-500" /> :
            meta?.chargesAvailable ? (
              <p className="mt-2 text-2xl font-bold text-gray-900">{chargeLabel(meta.totalCharges ?? 0, meta.currency)}</p>
            ) : (
              <p className="mt-2 text-sm text-gray-700">
                {meta?.chargesUnavailableReason ?? 'Charge details are not available for this account or period.'}
              </p>
            )}
          <p className="mt-2 text-xs text-gray-500">
            {meta?.chargesAvailable
              ? 'Meta reports these charges at the WhatsApp account level, not by campaign.'
              : 'Campaign charges are not estimated when Meta does not return a cost amount.'}
          </p>
        </section>
        <section className="rounded-xl border bg-white p-5">
          <p className="text-sm font-medium text-gray-600">Meta credit balance</p>
          {metaQuery.isLoading ? (
            <Loader2 className="mt-3 h-5 w-5 animate-spin text-gray-500" />
          ) : meta?.creditLine ? (
            <>
              <p className="mt-2 text-xl font-bold text-gray-900">
                {chargeLabel(meta.creditLine.available, meta.creditLine.currency)} available
              </p>
              <p className="mt-1 text-xs text-gray-600">
                {chargeLabel(meta.creditLine.balance, meta.creditLine.currency)} used
                {meta.creditLine.maximum !== null
                  ? ` of ${chargeLabel(meta.creditLine.maximum, meta.creditLine.currency)}`
                  : ''}
              </p>
            </>
          ) : (
            <>
              <p className="mt-2 text-lg font-bold text-gray-900">No credit line returned</p>
              <p className="mt-1 text-xs text-gray-600">Meta does not provide prepaid wallet funds or invoice payment status in pricing analytics.</p>
            </>
          )}
          <a className="mt-3 inline-flex items-center gap-1 text-sm font-semibold text-blue-700 hover:underline" href={analyticsQuery.data?.invoice.billingHubUrl ?? 'https://business.facebook.com/billing_hub/accounts/'} target="_blank" rel="noreferrer">
            View Meta Billing Hub <ArrowUpRight className="h-4 w-4" />
          </a>
        </section>
      </div>

      <section className="overflow-hidden rounded-xl border bg-white">
        <div className="border-b p-5">
          <h3 className="font-semibold text-gray-900">Campaign performance and replies</h3>
          <p className="mt-1 text-sm text-gray-600">Campaign costs are left unattributed rather than estimated from account-wide charges.</p>
        </div>
        {analyticsQuery.isLoading ? (
          <div className="flex items-center gap-2 p-6 text-sm text-gray-600"><Loader2 className="h-4 w-4 animate-spin" /> Loading analytics…</div>
        ) : analyticsQuery.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-3 p-6 text-sm text-red-700">
            <p>{analyticsQuery.error instanceof Error ? analyticsQuery.error.message : 'Could not load campaign analytics.'}</p>
            <button type="button" onClick={() => void analyticsQuery.refetch()} disabled={analyticsQuery.isFetching} className="inline-flex items-center gap-2 rounded-md border px-3 py-2 font-medium text-gray-800 disabled:opacity-60">
              <RefreshCw className={`h-4 w-4 ${analyticsQuery.isFetching ? 'animate-spin' : ''}`} />
              Retry
            </button>
          </div>
        ) : campaigns.length === 0 ? (
          <p className="p-6 text-sm text-gray-600">No campaign sends were found in this period.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-left text-sm">
              <thead className="bg-gray-50 text-xs uppercase text-gray-500">
                <tr><th className="px-5 py-3">Campaign</th><th className="px-4 py-3">Sent</th><th className="px-4 py-3">Delivered</th><th className="px-4 py-3">Read</th><th className="px-4 py-3">Unique replies</th><th className="px-4 py-3">Reply rate</th><th className="px-4 py-3">Meta cost</th></tr>
              </thead>
              <tbody className="divide-y">
                {campaigns.map((campaign) => (
                  <tr key={campaign.id} onClick={() => { setCampaignId(campaign.id); setSelectedIds([]); }} className={`cursor-pointer hover:bg-gray-50 ${selectedCampaign?.id === campaign.id ? 'bg-blue-50/50' : ''}`}>
                    <td className="px-5 py-3 font-medium text-gray-900">{campaign.name}</td>
                    <td className="px-4 py-3 text-gray-700">{campaign.sent.toLocaleString()}</td>
                    <td className="px-4 py-3 text-gray-700">{campaign.delivered.toLocaleString()}</td>
                    <td className="px-4 py-3 text-gray-700">{campaign.read.toLocaleString()}</td>
                    <td className="px-4 py-3 text-gray-700">{campaign.replies.toLocaleString()}</td>
                    <td className="px-4 py-3 text-gray-700">{campaign.replyRate === null ? '—' : `${campaign.replyRate}%`}</td>
                    <td className="px-4 py-3 text-gray-600" title={campaign.spendEstimateUnavailableReason}>Unavailable</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {selectedCampaign && (
        <section className="overflow-hidden rounded-xl border bg-white">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b p-5">
            <div>
              <h3 className="font-semibold text-gray-900"><MessageCircle className="mr-2 inline h-4 w-4" />Responders: {selectedCampaign.name}</h3>
              <p className="mt-1 text-sm text-gray-600"><Users className="mr-1 inline h-4 w-4" />{responders.length} unique contacts replied within 24 hours.</p>
            </div>
            <button type="button" onClick={openRetarget} disabled={!picked.length} className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50">
              Create campaign for {picked.length} selected
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[600px] text-left text-sm">
              <thead className="bg-gray-50 text-xs uppercase text-gray-500"><tr><th className="px-5 py-3"><input aria-label="Select all retargetable contacts" type="checkbox" checked={selectable.length > 0 && picked.length === selectable.length} onChange={(event) => setSelectedIds(event.target.checked ? selectable.map((item) => item.contactId) : [])} /></th><th className="px-4 py-3">Contact</th><th className="px-4 py-3">Phone</th><th className="px-4 py-3">Replied</th></tr></thead>
              <tbody className="divide-y">
                {responders.map((responder) => (
                  <tr key={responder.contactId}>
                    <td className="px-5 py-3"><input aria-label={`Select ${responder.name || responder.phone}`} type="checkbox" disabled={!responder.retargetable} checked={picked.includes(responder.contactId)} onChange={() => toggleResponder(responder.contactId)} /></td>
                    <td className="px-4 py-3 font-medium text-gray-900">{responder.name || '—'}</td>
                    <td className="px-4 py-3 text-gray-700">{responder.phone}</td>
                    <td className="px-4 py-3 text-gray-600">{new Date(responder.repliedAt).toLocaleString()}</td>
                  </tr>
                ))}
                {!responders.length && <tr><td colSpan={4} className="p-6 text-center text-gray-500">No replies attributed to this campaign.</td></tr>}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
