import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Download, Loader2, MessageCircle, RefreshCw, Users } from 'lucide-react';
import { useLocation } from 'wouter';
import { api } from '@/lib/api';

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
  campaigns: CampaignAnalytics[];
}

function TablePagination({
  page,
  pageSize,
  totalItems,
  itemLabel,
  onPageChange,
}: {
  page: number;
  pageSize: number;
  totalItems: number;
  itemLabel: string;
  onPageChange: (page: number) => void;
}) {
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  if (totalItems <= pageSize) return null;

  const firstItem = (page - 1) * pageSize + 1;
  const lastItem = Math.min(page * pageSize, totalItems);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t px-5 py-3">
      <span className="text-xs text-gray-500">
        Showing {firstItem}–{lastItem} of {totalItems} {itemLabel}
      </span>
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-label={`Previous ${itemLabel} page`}
          onClick={() => onPageChange(Math.max(1, page - 1))}
          disabled={page <= 1}
          className="rounded-md border border-gray-200 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40"
        >
          Previous
        </button>
        <span className="min-w-20 text-center text-xs text-gray-500">
          Page {page} of {totalPages}
        </span>
        <button
          type="button"
          aria-label={`Next ${itemLabel} page`}
          onClick={() => onPageChange(Math.min(totalPages, page + 1))}
          disabled={page >= totalPages}
          className="rounded-md border border-gray-200 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40"
        >
          Next
        </button>
      </div>
    </div>
  );
}

export default function DeepCampaignAnalytics() {
  const [, navigate] = useLocation();
  const [range, setRange] = useState<RangeDays>(30);
  const [campaignId, setCampaignId] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [campaignPage, setCampaignPage] = useState(1);
  const [responderPage, setResponderPage] = useState(1);
  const campaignPageSize = 10;
  const responderPageSize = 20;
  const analyticsQuery = useQuery<AnalyticsResponse>({
    queryKey: ['campaign-deep-analytics', range],
    queryFn: () => api.get(`/campaigns/deep-analytics?range=${range}`),
    retry: 1,
    refetchOnWindowFocus: true,
    refetchOnMount: 'always',
  });
  const campaigns = analyticsQuery.data?.campaigns ?? [];
  const campaignTotalPages = Math.max(1, Math.ceil(campaigns.length / campaignPageSize));
  const campaignPageItems = campaigns.slice(
    (campaignPage - 1) * campaignPageSize,
    campaignPage * campaignPageSize,
  );
  const selectedCampaign = useMemo(
    () => campaigns.find((campaign) => campaign.id === campaignId) ?? campaigns[0] ?? null,
    [campaigns, campaignId],
  );
  const responders = selectedCampaign?.responders ?? [];
  const selectable = responders.filter((responder) => responder.retargetable);
  const picked = selectedIds.filter((id) => selectable.some((responder) => responder.contactId === id));
  const responderTotalPages = Math.max(1, Math.ceil(responders.length / responderPageSize));
  const responderPageItems = responders.slice(
    (responderPage - 1) * responderPageSize,
    responderPage * responderPageSize,
  );
  const selectableOnPage = responderPageItems.filter((responder) => responder.retargetable);
  const pickedOnPageCount = selectableOnPage.filter((responder) => picked.includes(responder.contactId)).length;

  useEffect(() => {
    setCampaignPage((current) => Math.min(current, campaignTotalPages));
  }, [campaignTotalPages]);

  useEffect(() => {
    setResponderPage((current) => Math.min(current, responderTotalPages));
  }, [responderTotalPages]);

  const toggleResponder = (id: string) => {
    setSelectedIds((current) => current.includes(id)
      ? current.filter((contactId) => contactId !== id)
      : [...current, id]);
  };

  const openRetarget = () => {
    if (!picked.length) return;
    navigate(`/create-campaign?contactIds=${encodeURIComponent(picked.join(','))}`);
  };

  const downloadReplyNumbers = () => {
    if (!selectedCampaign || responders.length === 0) return;

    const csv = `\uFEFFPhone Number\r\n${responders
      .map((responder) => `"${responder.phone.replaceAll('"', '""')}"`)
      .join('\r\n')}\r\n`;
    const file = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    const safeCampaignName = selectedCampaign.name
      .normalize('NFKD')
      .replace(/[^\w.-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'campaign';
    link.href = url;
    link.download = `${safeCampaignName}-reply-numbers-${range}d-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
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
          <select value={range} onChange={(event) => {
            setRange(Number(event.target.value) as RangeDays);
            setCampaignPage(1);
            setResponderPage(1);
            setCampaignId('');
            setSelectedIds([]);
          }} className="rounded-lg border bg-white px-3 py-2">
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
          </select>
        </label>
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
                {campaignPageItems.map((campaign) => (
                  <tr key={campaign.id} onClick={() => { setCampaignId(campaign.id); setResponderPage(1); setSelectedIds([]); }} className={`cursor-pointer hover:bg-gray-50 ${selectedCampaign?.id === campaign.id ? 'bg-blue-50/50' : ''}`}>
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
            <TablePagination
              page={campaignPage}
              pageSize={campaignPageSize}
              totalItems={campaigns.length}
              itemLabel="campaigns"
              onPageChange={setCampaignPage}
            />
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
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={downloadReplyNumbers}
                disabled={!responders.length}
                className="inline-flex items-center gap-2 rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-semibold text-gray-800 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Download className="h-4 w-4" />
                Download reply numbers
              </button>
              <button type="button" onClick={openRetarget} disabled={!picked.length} className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50">
                Create campaign for {picked.length} selected
              </button>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[600px] text-left text-sm">
              <thead className="bg-gray-50 text-xs uppercase text-gray-500"><tr><th className="px-5 py-3"><input aria-label="Select all retargetable contacts on this page" type="checkbox" checked={selectableOnPage.length > 0 && pickedOnPageCount === selectableOnPage.length} onChange={(event) => {
                const pageIds = new Set(selectableOnPage.map((item) => item.contactId));
                setSelectedIds((current) => event.target.checked
                  ? [...new Set([...current, ...pageIds])]
                  : current.filter((id) => !pageIds.has(id)));
              }} /></th><th className="px-4 py-3">Contact</th><th className="px-4 py-3">Phone</th><th className="px-4 py-3">Replied</th></tr></thead>
              <tbody className="divide-y">
                {responderPageItems.map((responder) => (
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
            <TablePagination
              page={responderPage}
              pageSize={responderPageSize}
              totalItems={responders.length}
              itemLabel="responders"
              onPageChange={setResponderPage}
            />
          </div>
        </section>
      )}
    </div>
  );
}
