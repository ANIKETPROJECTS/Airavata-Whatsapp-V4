/**
 * Module 8: Campaigns Report — wired to real campaign data from MongoDB.
 */

import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, BarChart3, Users, CheckCircle2, MessageSquare, Download, Eye, Loader2, Copy, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import MetaInsightsPanel from '@/components/MetaInsightsPanel';
import DeepCampaignAnalytics from '@/components/DeepCampaignAnalytics';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { canPerformAction, useAuth } from '@/context/AuthContext';
import type { DailyMessagingUsage } from '@workspace/api-client-react';
import { useLocation, useRoute } from 'wouter';

// ── Types ─────────────────────────────────────────────────────────────────────

interface Campaign {
  id: string;
  name: string;
  templateName: string | null;
  status: string;
  stats: {
    totalRecipients: number;
    sent: number;
    delivered: number;
    read: number;
    failed: number;
  };
  creditCost: number;
  createdAt: string;
}

interface CampaignMessageDetail {
  id: string;
  phoneNumber: string;
  contactName: string | null;
  status: string;
  messageId: string | null;
  updatedAt: string;
  errorCode: string | null;
  errorReason: string | null;
  errorDetails: string | null;
  request: unknown;
  response: unknown;
}

interface CampaignRecipientRecord {
  status: string;
  contactId: string | { phone?: string | null } | null;
}

interface CampaignDetailResponse {
  campaign: Campaign;
  statusTotals?: {
    totalRecords: number;
    sent: number;
    delivered: number;
    read: number;
    failed: number;
    reserved?: number;
    sending?: number;
    skipped?: number;
    statusCounts?: Record<string, number>;
  };
  recipientProgress?: {
    queued: number;
    active: number;
    waiting: number;
    completed: number;
    failed: number;
    skipped: number;
    optedOut: number;
    safetyPausedCount: number;
    resumesAt: string | null;
  };
  messageDetails: CampaignMessageDetail[];
  messageDetailsPagination?: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
    status: string;
  };
  apiRequest: {
    templateName: string | null;
    language: string | null;
    variables: Record<string, unknown>;
    phoneNumbers: string[];
    payloads: unknown[];
  };
  rawResponses: Array<{
    phoneNumber: string;
    messageId: string | null;
    status: string;
    response: unknown;
  }>;
}

interface CampaignPagePayload {
  phoneNumber: string;
  messageId: string | null;
  status: string;
  request: unknown;
  response: unknown;
}

function sanitizeWhatsAppDiagnostic(value?: string | null) {
  if (!value?.trim()) return undefined;
  return value
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\bEA[A-Za-z0-9]{20,}\b/g, '[token redacted]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email redacted]')
    .replace(/\+?\d[\d\s().-]{7,}\d/g, '[phone redacted]')
    .slice(0, 500);
}

const formatUsageReset = (value: string, timezone: string) => {
  try {
    return new Intl.DateTimeFormat('en', {
      timeZone: timezone,
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(new Date(value));
  } catch {
    return `midnight (${timezone})`;
  }
};

// ── Component ─────────────────────────────────────────────────────────────────

export default function CampaignsReport() {
  const { user } = useAuth();
  const canDeleteCampaigns = canPerformAction(user, 'campaigns-report', 'delete');
  const canExportCampaigns = canPerformAction(user, 'campaigns-report', 'export');
  const isMetaDirect = user?.billingMode === 'meta_direct';
  const [isCampaignDetailRoute, campaignRouteParams] = useRoute<{ campaignId: string }>('/campaigns-report/:campaignId');
  const campaignIdFromRoute = isCampaignDetailRoute ? campaignRouteParams.campaignId : null;
  const [, navigate] = useLocation();
  const [activeTab, setActiveTab] = useState('overview');
  const [isDownloadingRemainingNumbers, setIsDownloadingRemainingNumbers] = useState(false);
  const [isDownloadingCampaignMessages, setIsDownloadingCampaignMessages] = useState(false);
  const [campaignDetailPage, setCampaignDetailPage] = useState(1);
  const [campaignDetailStatus, setCampaignDetailStatus] = useState('ALL');
  const [showPagePayloads, setShowPagePayloads] = useState(false);
  const queryClient = useQueryClient();
  const loggedCampaignFailures = useRef(new Set<string>());

  const { data, isLoading } = useQuery<{ campaigns: Campaign[] }>({
    queryKey: ['campaigns'],
    queryFn: () => api.get('/campaigns'),
    refetchInterval: 15_000,
  });

  const {
    data: dailyUsage,
    isLoading: dailyUsageLoading,
    isError: dailyUsageError,
  } = useQuery<DailyMessagingUsage>({
    queryKey: ['daily-messaging-usage'],
    queryFn: () => api.get<DailyMessagingUsage>('/messaging-usage/today'),
    refetchInterval: 30_000,
    retry: false,
  });

  const { data: campaignDetailData, isLoading: campaignDetailLoading } = useQuery<CampaignDetailResponse>({
    queryKey: ['campaign-detail', campaignIdFromRoute, campaignDetailPage, campaignDetailStatus],
    queryFn: () => api.get(
      `/campaigns/${campaignIdFromRoute}?page=${campaignDetailPage}&status=${encodeURIComponent(campaignDetailStatus)}`,
    ),
    enabled: Boolean(campaignIdFromRoute),
    refetchInterval: campaignIdFromRoute && campaignDetailPage === 1 ? 10_000 : false,
  });

  const { data: pagePayloadsData, isFetching: pagePayloadsLoading } = useQuery<{ payloads: CampaignPagePayload[] }>({
    queryKey: ['campaign-detail-payloads', campaignIdFromRoute, campaignDetailPage, campaignDetailStatus],
    queryFn: () => api.get(
      `/campaigns/${campaignIdFromRoute}/payloads?page=${campaignDetailPage}&status=${encodeURIComponent(campaignDetailStatus)}`,
    ),
    enabled: Boolean(campaignIdFromRoute && showPagePayloads),
    retry: false,
  });

  const campaigns = data?.campaigns ?? [];
  const selectedCampaign =
    campaigns.find(campaign => campaign.id === campaignIdFromRoute) ??
    campaignDetailData?.campaign ??
    null;

  useEffect(() => {
    if (isCampaignDetailRoute) setActiveTab('overview');
  }, [isCampaignDetailRoute]);

  useEffect(() => {
    setCampaignDetailPage(1);
    setCampaignDetailStatus('ALL');
    setShowPagePayloads(false);
  }, [campaignIdFromRoute]);

  const deleteCampaignMutation = useMutation({
    mutationFn: (campaignId: string) => api.delete(`/campaigns/${campaignId}`),
    onSuccess: () => {
      toast.success('Failed campaign deleted.');
      const deletedId = campaignIdFromRoute;
      if (isCampaignDetailRoute) navigate('/campaigns-report');
      queryClient.invalidateQueries({ queryKey: ['campaigns'] });
      queryClient.invalidateQueries({ queryKey: ['campaigns-stats'] });
      if (deletedId) {
        queryClient.removeQueries({ queryKey: ['campaign-detail', deletedId] });
      }
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const pagePayloads = pagePayloadsData?.payloads ?? [];
  const recordedRequestPayloads = pagePayloads.map(payload => payload.request).filter(Boolean);
  const recordedRawResponses = pagePayloads.map(payload => ({
    phoneNumber: payload.phoneNumber,
    messageId: payload.messageId,
    status: payload.status,
    response: payload.response,
  }));
  const detailPagination = campaignDetailData?.messageDetailsPagination;
  const totalDetailPages = detailPagination?.totalPages ?? 1;

  useEffect(() => {
    if (!selectedCampaign || !campaignDetailData) return;
    for (const row of campaignDetailData.messageDetails) {
      if (row.status.toUpperCase() !== 'FAILED') continue;
      const diagnosticKey = [
        selectedCampaign.id,
        row.id,
        row.errorCode ?? '',
        row.errorReason ?? '',
        row.errorDetails ?? '',
      ].join(':');
      if (loggedCampaignFailures.current.has(diagnosticKey)) continue;
      loggedCampaignFailures.current.add(diagnosticKey);
      console.error('[WhatsApp delivery failure]', {
        source: 'campaign-report',
        campaignId: selectedCampaign.id,
        messageId: row.messageId ?? row.id,
        status: row.status,
        occurredAt: row.updatedAt,
        ...(row.errorCode ? { metaErrorCode: row.errorCode } : {}),
        ...(sanitizeWhatsAppDiagnostic(row.errorReason)
          ? { metaErrorTitle: sanitizeWhatsAppDiagnostic(row.errorReason) }
          : {}),
        ...(sanitizeWhatsAppDiagnostic(row.errorDetails)
          ? { metaErrorDetails: sanitizeWhatsAppDiagnostic(row.errorDetails) }
          : {}),
      });
    }
  }, [campaignDetailData?.messageDetails, selectedCampaign]);

  const stats = campaigns.reduce(
    (totals, campaign) => ({
      totalSent: totals.totalSent + (campaign.stats.sent ?? 0),
      totalDelivered: totals.totalDelivered + (campaign.stats.delivered ?? 0),
      totalRead: totals.totalRead + (campaign.stats.read ?? 0),
      totalFailed: totals.totalFailed + (campaign.stats.failed ?? 0),
      campaignCount: totals.campaignCount + 1,
    }),
    { totalSent: 0, totalDelivered: 0, totalRead: 0, totalFailed: 0, campaignCount: 0 },
  );
  const dailyUsageProgress = dailyUsage?.limitStatus === 'LIMITED' && dailyUsage.metaLimit
    ? Math.min(100, (dailyUsage.usedUniqueContactsToday / dailyUsage.metaLimit) * 100)
    : 0;

  const avgDelivery =
    stats && stats.totalSent > 0
      ? ((stats.totalDelivered / stats.totalSent) * 100).toFixed(1) + '%'
      : '—';
  const avgRead =
    stats && stats.totalSent > 0
      ? ((stats.totalRead / stats.totalSent) * 100).toFixed(1) + '%'
      : '—';

  const statusColor = (status: string) => {
    switch (status.toUpperCase()) {
      case 'COMPLETED': return 'bg-green-100 text-green-700';
      case 'PREPARING': return 'bg-amber-100 text-amber-700';
      case 'SENDING': return 'bg-blue-100 text-blue-700';
      case 'SCHEDULED': return 'bg-yellow-100 text-yellow-700';
      case 'FAILED': return 'bg-red-100 text-red-700';
      case 'SENT': return 'bg-blue-100 text-blue-700';
      case 'DELIVERED': return 'bg-green-100 text-green-700';
      case 'READ': return 'bg-emerald-100 text-emerald-700';
      case 'QUEUED':
      case 'RESERVED': return 'bg-blue-100 text-blue-700';
      default: return 'bg-gray-100 text-gray-600';
    }
  };

  const campaignDisplayStatus = (campaign: Campaign) => {
    const normalized = campaign.status.toUpperCase();
    const sent = campaign.stats.sent ?? 0;
    const failed = campaign.stats.failed ?? 0;

    if (normalized === 'PREPARING') {
      return {
        label: 'Preparing recipients',
        className: statusColor(campaign.status),
      };
    }

    // COMPLETED means the send loop finished, not that every recipient
    // succeeded. Make a partial failure visible instead of hiding it.
    if (failed > 0 && sent > 0 && ['COMPLETED', 'FAILED'].includes(normalized)) {
      return {
        label: 'Completed with failures',
        className: 'bg-amber-100 text-amber-700',
      };
    }

    if (failed > 0 && sent === 0) {
      return {
        label: 'Failed',
        className: 'bg-red-100 text-red-700',
      };
    }

    return {
      label: campaign.status.charAt(0) + campaign.status.slice(1).toLowerCase(),
      className: statusColor(campaign.status),
    };
  };

  const isFailedCampaign = (campaign: Campaign) =>
    campaign.status.toUpperCase() === 'FAILED';

  const handleDeleteCampaign = (campaign: Campaign) => {
    if (!isFailedCampaign(campaign) || deleteCampaignMutation.isPending) return;
    const confirmed = window.confirm(
      `Delete the failed campaign "${campaign.name}"? This removes its report and send records but keeps your contacts.`,
    );
    if (confirmed) {
      deleteCampaignMutation.mutate(campaign.id);
    }
  };

  const openCampaignDetails = (campaign: Campaign) => {
    setCampaignDetailPage(1);
    setCampaignDetailStatus('ALL');
    setShowPagePayloads(false);
    setActiveTab('overview');
    navigate(`/campaigns-report/${encodeURIComponent(campaign.id)}`);
  };

  const fmt = (n?: number) => (n ?? 0).toLocaleString();
  const rate = (value: number, total: number) =>
    total > 0 ? `${((value / total) * 100).toFixed(1)}%` : '0.0%';
  const formatJson = (value: unknown) => JSON.stringify(value ?? {}, null, 2);
  const copyJson = async (label: string, value: unknown) => {
    try {
      await navigator.clipboard.writeText(formatJson(value));
      toast.success(`${label} copied.`);
    } catch {
      toast.error(`Unable to copy ${label.toLowerCase()}.`);
    }
  };
  const saveBlob = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleExport = () => {
    if (campaigns.length === 0) {
      toast.info('There are no campaigns to export yet.');
      return;
    }

    const csvCell = (value: string | number) =>
      `"${String(value).replace(/"/g, '""')}"`;
    const headers = [
      'Campaign Name',
      'Template',
      'Date',
      'Sent',
      'Delivered',
      'Delivery Rate',
      'Read',
      'Read Rate',
      'Failed',
      'Status',
    ];
    const rows = campaigns.map(campaign => {
      const sent = campaign.stats.sent ?? 0;
      const delivered = campaign.stats.delivered ?? 0;
      const read = campaign.stats.read ?? 0;
      const failed = campaign.stats.failed ?? 0;

      return [
        campaign.name,
        campaign.templateName ?? '',
        new Date(campaign.createdAt).toISOString(),
        sent,
        delivered,
        rate(delivered, sent),
        read,
        rate(read, sent),
        failed,
        campaignDisplayStatus(campaign).label,
      ];
    });

    const csv = [
      headers,
      ...rows,
    ].map(row => row.map(value => csvCell(value)).join(',')).join('\r\n');
    const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `campaigns-report-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    toast.success(`Exported ${campaigns.length} campaign${campaigns.length === 1 ? '' : 's'}.`);
  };

  const handleMessageExport = async () => {
    if (!selectedCampaign || isDownloadingCampaignMessages) return;
    setIsDownloadingCampaignMessages(true);
    try {
      const statusQuery = campaignDetailStatus === 'ALL'
        ? ''
        : `?status=${encodeURIComponent(campaignDetailStatus)}`;
      const { blob, filename } = await api.download(
        `/campaigns/${selectedCampaign.id}/export${statusQuery}`,
      );
      const fallback = `${(selectedCampaign.name ?? 'campaign').replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-messages.csv`;
      saveBlob(blob, filename ?? fallback);
      toast.success('Campaign message export downloaded.');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Unable to download campaign messages.');
    } finally {
      setIsDownloadingCampaignMessages(false);
    }
  };

  const handleRemainingNumbersExport = async () => {
    if (!selectedCampaign || isDownloadingRemainingNumbers) return;
    setIsDownloadingRemainingNumbers(true);
    try {
      const { blob, filename } = await api.download(
        `/campaigns/${selectedCampaign.id}/remaining-numbers/export`,
      );
      const fallback = `${(selectedCampaign.name || 'campaign').replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-remaining-numbers.csv`;
      saveBlob(blob, filename ?? fallback);
      toast.success('Remaining recipient numbers downloaded.');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Unable to download remaining recipient numbers.');
    } finally {
      setIsDownloadingRemainingNumbers(false);
    }
  };

  return (
    <div className="campaigns-report-page w-full min-w-0 p-6 max-w-7xl mx-auto space-y-6">
      {!isCampaignDetailRoute && <div className="campaigns-report-title flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Campaigns Report</h1>
          <p className="text-sm text-gray-500">Meta totals above are account-level; campaign results below are Airavata records.</p>
        </div>
        {canExportCampaigns && activeTab === 'overview' && <button
          onClick={handleExport}
          className="px-4 py-2 border bg-white rounded-lg text-sm font-medium text-gray-700 hover:bg-gray-50 flex items-center gap-2"
        >
          <Download className="w-4 h-4" /> Export
        </button>}
      </div>}

      <Tabs value={activeTab} onValueChange={setActiveTab} className="campaigns-report-tabs space-y-6">
        {!isCampaignDetailRoute && (
          <TabsList className="campaigns-report-tab-list h-auto rounded-none border-b border-[#e0e6dc] bg-transparent p-0 text-gray-700">
            <TabsTrigger value="overview" className="rounded-none border-b-2 border-transparent px-4 py-2.5 data-[state=active]:border-[#3acd32] data-[state=active]:bg-transparent data-[state=active]:text-black data-[state=active]:shadow-none">Overview</TabsTrigger>
            <TabsTrigger value="deep-analytics" className="rounded-none border-b-2 border-transparent px-4 py-2.5 data-[state=active]:border-[#3acd32] data-[state=active]:bg-transparent data-[state=active]:text-black data-[state=active]:shadow-none">Deep Analytics</TabsTrigger>
          </TabsList>
        )}
        <TabsContent value="overview" className="campaigns-report-overview mt-0 space-y-6">
      {!isCampaignDetailRoute && (
        <>
      {/* Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white p-5 rounded-xl border flex items-center gap-4">
          <div className="w-12 h-12 rounded-full bg-blue-100 flex items-center justify-center">
            <BarChart3 className="w-6 h-6 text-blue-600" />
          </div>
          <div>
            <p className="text-sm text-gray-500 font-medium">Total Campaigns</p>
            <h3 className="text-2xl font-bold text-gray-900">{stats?.campaignCount ?? campaigns.length}</h3>
          </div>
        </div>
        <div className="bg-white p-5 rounded-xl border flex items-center gap-4">
          <div className="w-12 h-12 rounded-full bg-purple-100 flex items-center justify-center">
            <Users className="w-6 h-6 text-purple-600" />
          </div>
          <div>
            <p className="text-sm text-gray-500 font-medium">Total Sent</p>
            <h3 className="text-2xl font-bold text-gray-900">{(stats?.totalSent ?? 0).toLocaleString()}</h3>
          </div>
        </div>
        <div className="bg-white p-5 rounded-xl border flex items-center gap-4">
          <div className="w-12 h-12 rounded-full bg-green-100 flex items-center justify-center">
            <CheckCircle2 className="w-6 h-6 text-green-600" />
          </div>
          <div>
            <p className="text-sm text-gray-500 font-medium">Avg. Delivery Rate</p>
            <h3 className="text-2xl font-bold text-gray-900">{avgDelivery}</h3>
          </div>
        </div>
        <div className="bg-white p-5 rounded-xl border flex items-center gap-4">
          <div className="w-12 h-12 rounded-full bg-emerald-100 flex items-center justify-center">
            <MessageSquare className="w-6 h-6 text-emerald-600" />
          </div>
          <div>
            <p className="text-sm text-gray-500 font-medium">Avg. Read Rate</p>
            <h3 className="text-2xl font-bold text-gray-900">{avgRead}</h3>
          </div>
        </div>
      </div>

      <section aria-labelledby="meta-rate-card-title" className="rounded-xl border bg-white p-5">
        <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 id="meta-rate-card-title" className="text-lg font-bold text-gray-900">Meta message rates</h2>
            <p className="text-sm text-gray-500">India rate card · INR per delivered message · effective Oct 1, 2026</p>
          </div>
          <a
            href="https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing"
            target="_blank"
            rel="noreferrer"
            className="text-xs font-semibold text-[#278c2b] underline underline-offset-2"
          >
            Meta rate source
          </a>
        </div>
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          {[
            ['Utility', '₹0.115'],
            ['Marketing', '₹0.8631'],
            ['Authentication', '₹0.115'],
            ['Authentication international', '₹2.4971'],
          ].map(([category, rate]) => (
            <div key={category} className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-3">
              <p className="text-xs font-medium text-gray-500">{category}</p>
              <p className="mt-1 text-xl font-bold tabular-nums text-gray-900">{rate}</p>
              <p className="text-[11px] text-gray-500">per delivered message</p>
            </div>
          ))}
        </div>
        <p className="mt-3 text-xs leading-5 text-gray-500">
          These are Meta’s published India list rates, not your BSP invoice. The recipient’s market and eligibility for free message windows can change the amount; eligible free messages are ₹0.
        </p>
      </section>

      <section className="rounded-xl border bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold text-gray-900">Today’s WhatsApp usage</h2>
            <p className="text-sm text-gray-500">Unique contacts messaged today</p>
          </div>
          {dailyUsageLoading ? (
            <Loader2 className="h-5 w-5 animate-spin text-gray-400" aria-label="Loading usage" />
          ) : dailyUsageError ? (
            <p className="text-sm text-red-700">Unable to load today’s WhatsApp usage.</p>
          ) : dailyUsage ? (
            <div className="text-right">
              <p className="text-3xl font-bold tracking-tight text-gray-900">
                {dailyUsage.usedUniqueContactsToday.toLocaleString()}
                {dailyUsage.limitStatus === 'LIMITED' && dailyUsage.metaLimit !== null
                  ? <span className="ml-2 text-base font-medium text-gray-500">/ {dailyUsage.metaLimit.toLocaleString()}</span>
                  : null}
              </p>
              <p className="text-sm text-gray-600">
                {dailyUsage.limitStatus === 'LIMITED' && dailyUsage.safetyCap !== null
                  ? `Campaign safety pause at ${dailyUsage.safetyCap.toLocaleString()} contacts (${dailyUsage.safetyPercent}% of Meta limit)`
                  : dailyUsage.limitStatus === 'UNLIMITED'
                    ? 'WhatsApp messaging tier: Unlimited'
                    : 'Meta messaging limit is currently unavailable'}
              </p>
            </div>
          ) : null}
        </div>

        {dailyUsage && dailyUsage.limitStatus === 'LIMITED' && dailyUsage.metaLimit ? (
          <div
            role="progressbar"
            aria-label="Today’s unique contacts compared with the Meta messaging limit"
            aria-valuemin={0}
            aria-valuemax={dailyUsage.metaLimit}
            aria-valuenow={Math.min(dailyUsage.usedUniqueContactsToday, dailyUsage.metaLimit)}
            className="h-2 overflow-hidden rounded-full bg-gray-100"
          >
            <div
              className={`h-full rounded-full transition-all ${dailyUsage.remainingBeforePause === 0 ? 'bg-amber-500' : 'bg-green-500'}`}
              style={{ width: `${dailyUsageProgress}%` }}
            />
          </div>
        ) : null}

        {dailyUsage ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500">
              <span>
                {dailyUsage.limitStatus === 'LIMITED' && dailyUsage.remainingBeforePause !== null
                  ? `${dailyUsage.remainingBeforePause.toLocaleString()} contacts until the safety pause`
                  : 'Usage counts unique contacts with a sent, delivered, or read message'}
              </span>
              <span>Daily reset: {formatUsageReset(dailyUsage.resetAt, dailyUsage.timezone)} ({dailyUsage.timezone})</span>
            </div>
            {dailyUsage.remainingBeforePause === 0 ? (
              <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm font-medium text-amber-800">
                Campaign sends are paused at the safety cap and will resume after the daily reset.
              </p>
            ) : null}
          </>
        ) : null}
      </section>

      {/* Main Table */}
      <div className="bg-white rounded-xl border overflow-hidden">
        {isLoading ? (
          <div className="flex justify-center items-center h-48 text-gray-400">
            <Loader2 className="w-6 h-6 animate-spin" />
          </div>
        ) : campaigns.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-48 text-gray-400 gap-2">
            <BarChart3 className="w-10 h-10" />
            <p className="font-medium text-gray-600">No campaigns yet</p>
            <p className="text-sm">Create and launch your first campaign to see results here.</p>
          </div>
        ) : (
          <div className="max-w-full overflow-x-auto">
            <table className="w-full min-w-[900px] text-left text-sm">
              <thead className="bg-gray-50 text-gray-600 border-b">
                <tr>
                  <th className="px-5 py-3 font-medium">Campaign Name</th>
                  <th className="px-5 py-3 font-medium">Template</th>
                  <th className="px-5 py-3 font-medium">Date</th>
                  <th className="px-5 py-3 font-medium">Sent</th>
                  <th className="px-5 py-3 font-medium">Delivered</th>
                  <th className="px-5 py-3 font-medium">Read</th>
                  <th className="px-5 py-3 font-medium">Failed</th>
                  <th className="px-5 py-3 font-medium whitespace-nowrap">Status</th>
                  <th className="px-5 py-3 font-medium w-12"></th>
                </tr>
              </thead>
              <tbody className="divide-y text-gray-900">
                {campaigns.map(camp => (
                  <tr
                    key={camp.id}
                    className="hover:bg-gray-50 cursor-pointer"
                    onClick={() => openCampaignDetails(camp)}
                  >
                    <td className="px-5 py-4 font-medium">{camp.name}</td>
                    <td className="px-5 py-4 text-gray-600">{camp.templateName ?? '—'}</td>
                    <td className="px-5 py-4 text-gray-600">
                      {new Date(camp.createdAt).toLocaleDateString()}
                    </td>
                    <td className="px-5 py-4">{fmt(camp.stats.sent)}</td>
                    <td className="px-5 py-4">{fmt(camp.stats.delivered)}</td>
                    <td className="px-5 py-4">{fmt(camp.stats.read)}</td>
                    <td className="px-5 py-4">{fmt(camp.stats.failed)}</td>
                    <td className="px-5 py-4 whitespace-nowrap">
                      <span className={`inline-flex items-center justify-center whitespace-nowrap px-2.5 py-1 rounded-full text-xs font-medium ${campaignDisplayStatus(camp).className}`}>
                        {campaignDisplayStatus(camp).label}
                      </span>
                    </td>
                    <td className="px-5 py-4">
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          openCampaignDetails(camp);
                        }}
                        className="p-1.5 text-gray-400 hover:text-primary hover:bg-primary/10 rounded-md"
                        aria-label={`View ${camp.name}`}
                      >
                        <Eye className="w-4 h-4" />
                      </button>
                      {isFailedCampaign(camp) && canDeleteCampaigns && (
                        <button
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation();
                            handleDeleteCampaign(camp);
                          }}
                          className="ml-1 p-1.5 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-md"
                          aria-label={`Delete failed campaign ${camp.name}`}
                          title="Delete failed campaign"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
        </>
      )}

      {/* Campaign Detail View */}
      {isCampaignDetailRoute && !selectedCampaign && (
        <div className="flex min-h-64 flex-col items-center justify-center gap-3 rounded-xl border bg-white p-8 text-center">
          {campaignDetailLoading ? (
            <>
              <Loader2 className="h-6 w-6 animate-spin text-gray-400" />
              <p className="text-sm text-gray-500">Loading campaign details…</p>
            </>
          ) : (
            <>
              <p className="text-sm text-gray-600">This campaign could not be found.</p>
              <button
                type="button"
                onClick={() => navigate('/campaigns-report')}
                className="inline-flex items-center gap-2 text-sm font-semibold text-primary hover:underline"
              >
                <ArrowLeft className="h-4 w-4" />
                Back to campaigns
              </button>
            </>
          )}
        </div>
      )}
      {isCampaignDetailRoute && selectedCampaign && (
        <div className="space-y-6">
            <div className="flex items-center justify-between gap-4 border-b border-gray-200 bg-white px-1 py-4">
              <div>
                <button
                  type="button"
                  onClick={() => navigate('/campaigns-report')}
                  className="mb-2 inline-flex items-center gap-2 text-sm font-medium text-gray-600 hover:text-gray-900"
                  aria-label="Back to campaigns report"
                >
                  <ArrowLeft className="h-4 w-4" />
                  Campaigns Report
                </button>
                <p className="text-xs font-semibold uppercase tracking-[0.16em] text-primary">Campaign details</p>
                <h2 className="mt-1 text-xl font-bold text-gray-900">{selectedCampaign.name}</h2>
              </div>
              <div className="flex items-center gap-2">
                {canExportCampaigns && <button
                  type="button"
                  onClick={handleMessageExport}
                    disabled={isDownloadingCampaignMessages}
                    className="inline-flex items-center gap-2 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                >
                    {isDownloadingCampaignMessages ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                    {isDownloadingCampaignMessages ? 'Preparing…' : 'Download'}
                </button>}
                {isFailedCampaign(selectedCampaign) && canDeleteCampaigns && (
                  <button
                    type="button"
                    onClick={() => handleDeleteCampaign(selectedCampaign)}
                    disabled={deleteCampaignMutation.isPending}
                    className="inline-flex items-center gap-2 rounded-lg border border-red-200 bg-white px-3 py-2 text-sm font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
                  >
                    <Trash2 className="h-4 w-4" />
                    {deleteCampaignMutation.isPending ? 'Deleting…' : 'Delete'}
                  </button>
                )}
              </div>
            </div>

            <div className="space-y-6">
              <section>
                <div className="mb-3 flex items-center justify-between">
                  <div>
                    <h3 className="text-base font-bold text-gray-900">Campaign summary</h3>
                    <p className="mt-1 text-sm text-gray-500">The send overview and delivery outcome for this campaign.</p>
                  </div>
                  <span className={`rounded-full px-3 py-1 text-xs font-semibold ${campaignDisplayStatus(selectedCampaign).className}`}>
                    {campaignDisplayStatus(selectedCampaign).label}
                  </span>
                </div>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-9">
                  {[
                    ['Template name', selectedCampaign.templateName ?? '—'],
                    ['Campaign ID', selectedCampaign.id],
                    ['Date & time', new Date(selectedCampaign.createdAt).toLocaleString()],
                    ['Total messages', fmt(campaignDetailData?.campaign.stats.totalRecipients ?? selectedCampaign.stats.totalRecipients)],
                    ['Sent', fmt(campaignDetailData?.campaign.stats.sent ?? selectedCampaign.stats.sent)],
                    ['Delivered', fmt(campaignDetailData?.campaign.stats.delivered ?? selectedCampaign.stats.delivered)],
                    ['Read', fmt(campaignDetailData?.campaign.stats.read ?? selectedCampaign.stats.read)],
                    ['Failed', fmt(campaignDetailData?.campaign.stats.failed ?? selectedCampaign.stats.failed)],
                    [
                      'Remaining to send',
                      fmt((campaignDetailData?.recipientProgress?.queued ?? 0) + (campaignDetailData?.recipientProgress?.active ?? 0)),
                    ],
                  ].map(([label, value]) => (
                    <div
                      key={label}
                      data-testid={`metric-campaign-${String(label).toLowerCase().replace(/\s+/g, '-')}`}
                      className="min-w-0 rounded-lg border border-gray-200 bg-gray-50 p-3"
                    >
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">{label}</p>
                      <p className="mt-1 truncate text-sm font-bold text-gray-900" title={value}>{value}</p>
                    </div>
                  ))}
                </div>
                {(campaignDetailData?.recipientProgress?.safetyPausedCount ?? 0) > 0 && (
                  <div
                    className="mt-3 flex flex-col gap-3 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900 sm:flex-row sm:items-center sm:justify-between"
                    data-testid={`status-campaign-cap-pause-${selectedCampaign.id}`}
                  >
                    <p>
                      Daily messaging cap reached. {fmt(campaignDetailData?.recipientProgress?.queued)} recipients are still queued
                      {campaignDetailData?.recipientProgress?.resumesAt
                        ? ` and are scheduled to resume after ${new Date(campaignDetailData.recipientProgress.resumesAt).toLocaleString()}.`
                        : ' and will resume after the daily reset.'}
                      {' '}The remaining count excludes recipients already sent or marked failed.
                    </p>
                    {canExportCampaigns && <button
                      type="button"
                      onClick={handleRemainingNumbersExport}
                      disabled={isDownloadingRemainingNumbers}
                      data-testid={`button-download-remaining-numbers-${selectedCampaign.id}`}
                      className="inline-flex shrink-0 items-center justify-center gap-2 rounded-lg border border-amber-300 bg-white px-3 py-2 text-sm font-semibold text-amber-900 hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      <Download className="h-4 w-4" />
                      {isDownloadingRemainingNumbers ? 'Preparing…' : 'Download remaining numbers'}
                    </button>}
                  </div>
                )}
              </section>

              {campaignDetailLoading && !campaignDetailData ? (
                <div className="flex min-h-48 items-center justify-center gap-3 text-gray-400">
                  <Loader2 className="h-7 w-7 animate-spin" />
                  <span>Loading the first 50 message records…</span>
                </div>
              ) : (
                <>
                  {/* Request sent to Meta */}
                  <section className="rounded-xl border border-gray-200">
                    <div className="border-b border-gray-200 px-4 py-4 sm:px-5">
                      <h3 className="text-base font-bold text-gray-900">API request sent to Meta</h3>
                      <p className="mt-1 text-sm text-gray-500">Template, recipients, variables, and the recorded request payloads.</p>
                    </div>
                    <div className="grid gap-4 p-4 lg:grid-cols-3 sm:p-5">
                      <div>
                        <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-500">Template</p>
                        <div className="rounded-lg bg-gray-50 p-3 text-sm text-gray-800">
                          <p className="font-semibold">{campaignDetailData?.apiRequest?.templateName ?? selectedCampaign.templateName ?? '—'}</p>
                          <p className="mt-1 text-xs text-gray-500">Language: {campaignDetailData?.apiRequest?.language ?? '—'}</p>
                        </div>
                      </div>
                      <div>
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">Phone numbers</p>
                          <p className="text-[10px] text-gray-400">
                            Page {detailPagination?.page ?? campaignDetailPage} · {detailPagination?.total ?? 0} total
                          </p>
                        </div>
                        <div className="max-h-32 overflow-y-auto rounded-lg bg-gray-50 p-3 font-mono text-xs text-gray-700">
                          {campaignDetailData?.apiRequest?.phoneNumbers.length
                            ? campaignDetailData.apiRequest.phoneNumbers.map(phone => <div key={phone}>{phone}</div>)
                            : 'No send records available'}
                        </div>
                      </div>
                      <div>
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">Variables used</p>
                          <button
                            type="button"
                            onClick={() => copyJson('Variables', campaignDetailData?.apiRequest?.variables ?? {})}
                            className="inline-flex items-center gap-1 rounded-md p-1 text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-700"
                            aria-label="Copy variables used"
                            title="Copy variables used"
                          >
                            <Copy className="h-3.5 w-3.5" />
                          </button>
                        </div>
                        <pre className="max-h-32 overflow-auto rounded-lg bg-gray-950 p-3 text-xs text-green-300">{formatJson(campaignDetailData?.apiRequest?.variables ?? {})}</pre>
                      </div>
                    </div>
                    <div className="border-t border-gray-200 p-4 sm:p-5">
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">Recorded Meta payloads</p>
                        <div className="flex items-center gap-1">
                          {!showPagePayloads && (
                            <button
                              type="button"
                              onClick={() => setShowPagePayloads(true)}
                              className="rounded-md border border-gray-200 px-2 py-1 text-xs font-medium text-gray-600 hover:bg-gray-50"
                            >
                              Load payloads for this page
                            </button>
                          )}
                          {showPagePayloads && pagePayloadsLoading && <Loader2 className="h-4 w-4 animate-spin text-gray-400" />}
                          <button
                            type="button"
                            onClick={() => copyJson('Recorded Meta payloads', recordedRequestPayloads)}
                            disabled={!recordedRequestPayloads.length}
                            className="inline-flex items-center gap-1 rounded-md p-1 text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-700 disabled:opacity-40"
                            aria-label="Copy recorded Meta payloads for this page"
                            title="Copy recorded Meta payloads for this page"
                          >
                            <Copy className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                      {recordedRequestPayloads.length ? (
                        <pre className="max-h-64 overflow-auto rounded-lg bg-gray-950 p-4 text-xs leading-5 text-green-300">{formatJson(recordedRequestPayloads)}</pre>
                      ) : showPagePayloads && !pagePayloadsLoading ? (
                        <p className="rounded-lg bg-gray-50 p-4 text-sm text-gray-500">No request payloads were recorded for this page.</p>
                      ) : (
                        <p className="rounded-lg bg-gray-50 p-4 text-sm text-gray-500">Payloads load only when requested.</p>
                      )}
                    </div>
                  </section>

                  {/* Raw responses */}
                  <section className="rounded-xl border border-gray-200">
                    <div className="border-b border-gray-200 px-4 py-4 sm:px-5">
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <h3 className="text-base font-bold text-gray-900">Raw response received from Meta</h3>
                          <p className="mt-1 text-sm text-gray-500">The provider response captured for each send attempt.</p>
                        </div>
                        {canExportCampaigns && <button
                          type="button"
                          onClick={() => copyJson('Raw Meta responses', recordedRawResponses)}
                          disabled={!recordedRawResponses.length}
                          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-gray-200 p-1.5 text-gray-500 transition-colors hover:bg-gray-50 hover:text-gray-800"
                          aria-label="Copy raw Meta responses for this page"
                          title="Copy raw Meta responses for this page"
                        >
                          <Copy className="h-4 w-4" />
                        </button>}
                      </div>
                    </div>
                    <div className="p-4 sm:p-5">
                      {recordedRawResponses.length ? (
                        <pre className="max-h-72 overflow-auto rounded-lg bg-gray-950 p-4 text-xs leading-5 text-sky-300">{formatJson(recordedRawResponses)}</pre>
                      ) : showPagePayloads && pagePayloadsLoading ? (
                        <p className="rounded-lg bg-gray-50 p-4 text-sm text-gray-500">Loading this page's recorded responses…</p>
                      ) : (
                        <p className="rounded-lg bg-gray-50 p-4 text-sm text-gray-500">Load this page's payloads to view recorded responses.</p>
                      )}
                    </div>
                  </section>

                  {/* Individual message table */}
                  <section className="rounded-xl border border-gray-200">
                    <div className="flex flex-col gap-3 border-b border-gray-200 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
                      <div>
                        <h3 className="text-base font-bold text-gray-900">Individual message details</h3>
                        <p className="mt-1 text-sm text-gray-500">
                          Showing {campaignDetailData?.messageDetails.length ?? 0} of {detailPagination?.total ?? 0} records
                          {campaignDetailStatus !== 'ALL' ? ` · ${campaignDetailStatus.toLowerCase()}` : ''}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <label className="text-xs font-medium text-gray-600" htmlFor="campaign-detail-status">Status</label>
                        <select
                          id="campaign-detail-status"
                          data-testid="select-campaign-detail-status"
                          value={campaignDetailStatus}
                          onChange={(event) => {
                            setShowPagePayloads(false);
                            setCampaignDetailPage(1);
                            setCampaignDetailStatus(event.target.value);
                          }}
                          className="rounded-md border border-gray-200 bg-white px-2.5 py-2 text-sm text-gray-700"
                        >
                          {['ALL', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'RESERVED', 'SENDING', 'SKIPPED'].map(status => (
                            <option key={status} value={status}>{status === 'ALL' ? 'All statuses' : status}</option>
                          ))}
                        </select>
                        <div className="flex items-center gap-1 rounded-md border border-gray-200 px-1 py-1">
                          <button
                            type="button"
                            data-testid="button-campaign-detail-previous-top"
                            aria-label="Previous message details page"
                            onClick={() => {
                              setShowPagePayloads(false);
                              setCampaignDetailPage(current => Math.max(1, current - 1));
                            }}
                            disabled={campaignDetailPage <= 1 || campaignDetailLoading}
                            className="rounded px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            Previous
                          </button>
                          <span className="min-w-[5.5rem] text-center text-xs text-gray-500" data-testid="text-campaign-detail-page-top">
                            {detailPagination?.page ?? campaignDetailPage} / {totalDetailPages}
                          </span>
                          <button
                            type="button"
                            data-testid="button-campaign-detail-next-top"
                            aria-label="Next message details page"
                            onClick={() => {
                              setShowPagePayloads(false);
                              setCampaignDetailPage(current => Math.min(totalDetailPages, current + 1));
                            }}
                            disabled={campaignDetailPage >= totalDetailPages || campaignDetailLoading}
                            className="rounded px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            Next
                          </button>
                        </div>
                        {canExportCampaigns && <button
                          type="button"
                          data-testid="button-campaign-detail-download"
                          onClick={handleMessageExport}
                          disabled={isDownloadingCampaignMessages}
                          className="inline-flex w-fit items-center gap-2 rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50"
                        >
                          {isDownloadingCampaignMessages ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                          Download full file
                        </button>}
                      </div>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[980px] text-left text-sm">
                        <thead className="bg-gray-50 text-xs uppercase tracking-wide text-gray-500">
                          <tr>
                            <th className="px-4 py-3 font-semibold">Phone Number</th>
                            <th className="px-4 py-3 font-semibold">Status</th>
                            <th className="px-4 py-3 font-semibold">Message ID</th>
                            <th className="px-4 py-3 font-semibold">Updated timestamp</th>
                            <th className="px-4 py-3 font-semibold">Error Code</th>
                            <th className="px-4 py-3 font-semibold">Error reason</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-100">
                          {(campaignDetailData?.messageDetails ?? []).map(row => (
                            <tr key={row.id} className="align-top">
                              <td className="whitespace-nowrap px-4 py-3 font-medium text-gray-900">{row.phoneNumber}</td>
                              <td className="px-4 py-3">
                                <span className={`rounded-full px-2 py-1 text-xs font-semibold ${statusColor(row.status)}`}>{row.status.replace('_', ' ')}</span>
                              </td>
                              <td className="max-w-[220px] truncate px-4 py-3 font-mono text-xs text-gray-600" title={row.messageId ?? ''}>{row.messageId ?? '—'}</td>
                              <td className="whitespace-nowrap px-4 py-3 text-gray-600">{row.updatedAt ? new Date(row.updatedAt).toLocaleString() : '—'}</td>
                              <td className="px-4 py-3 font-mono text-xs font-semibold text-red-700">{row.errorCode ?? '—'}</td>
                             <td className="max-w-[360px] px-4 py-3 text-xs text-gray-600">
                               <div>{row.errorReason ?? '—'}</div>
                               {row.errorDetails && <div className="mt-1 text-gray-500">{row.errorDetails}</div>}
                             </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      {!campaignDetailData?.messageDetails.length && (
                        <p className="p-6 text-center text-sm text-gray-500">No individual message records are available for this campaign.</p>
                      )}
                    </div>
                    <div className="flex items-center justify-between border-t border-gray-100 px-4 py-3">
                      <p className="text-xs text-gray-500">
                        Page {detailPagination?.page ?? campaignDetailPage} of {totalDetailPages}
                      </p>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          data-testid="button-campaign-detail-previous-bottom"
                          onClick={() => {
                            setShowPagePayloads(false);
                            setCampaignDetailPage(current => Math.max(1, current - 1));
                          }}
                          disabled={campaignDetailPage <= 1 || campaignDetailLoading}
                          className="rounded-md border border-gray-200 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-40"
                        >
                          Previous
                        </button>
                        <button
                          type="button"
                          data-testid="button-campaign-detail-next-bottom"
                          onClick={() => {
                            setShowPagePayloads(false);
                            setCampaignDetailPage(current => Math.min(totalDetailPages, current + 1));
                          }}
                          disabled={campaignDetailPage >= totalDetailPages || campaignDetailLoading}
                          className="rounded-md border border-gray-200 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-40"
                        >
                          Next
                        </button>
                      </div>
                    </div>
                  </section>
                </>
              )}
            </div>
        </div>
      )}
        </TabsContent>
        {!isCampaignDetailRoute && (
          <TabsContent value="deep-analytics" className="campaigns-report-deep mt-0 space-y-6">
            <MetaInsightsPanel />
            <DeepCampaignAnalytics />
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
