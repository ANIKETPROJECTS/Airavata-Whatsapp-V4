import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/context/AuthContext';
import {
  MetaCampaignAnalyticsReport,
  type MetaCampaignAnalyticsInsights,
} from '@/components/analytics/MetaCampaignAnalyticsReport';

type RangeDays = 7 | 30;

const formatRefreshedAt = (timestamp: number) => new Date(timestamp).toLocaleString([], {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

export default function MetaInsightsPanel() {
  const { user } = useAuth();
  const [rangeDays, setRangeDays] = useState<RangeDays>(7);
  const visible = Boolean(
    user?.metaWabaConnected ||
    user?.billingMode === 'meta_direct' ||
    user?.isProtectedMasterAdmin,
  );

  const insightsQuery = useQuery<{ insights: MetaCampaignAnalyticsInsights }>({
    queryKey: ['meta-billing-insights-v2', rangeDays],
    queryFn: () => api.get(`/meta/billing-insights?range=${rangeDays}`),
    enabled: visible,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
  });

  if (!visible) return null;
  const insights = insightsQuery.data?.insights;

  return (
    <section className="meta-insights-print-area w-full min-w-0 space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-4 print:hidden">
        <div>
          <p className="mb-1 text-[10px] font-bold uppercase tracking-[0.16em] text-[#3acd32]">Meta Partner Insights</p>
          <h2 className="text-lg font-bold text-black">Meta account analytics</h2>
          <p className="mt-1 text-sm text-gray-600">
            WABA-level activity and pricing data from Meta when available.
          </p>
          {insightsQuery.dataUpdatedAt ? (
            <p className="mt-2 text-xs text-gray-500">Last refreshed {formatRefreshedAt(insightsQuery.dataUpdatedAt)}</p>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-2 text-sm font-semibold text-gray-700">
            Date range
            <select
              value={rangeDays}
              onChange={(event) => setRangeDays(Number(event.target.value) as RangeDays)}
              className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#3acd32]"
            >
              <option value={7}>Last 7 days</option>
              <option value={30}>Last 30 days</option>
            </select>
          </label>
          <button
            type="button"
            onClick={() => void insightsQuery.refetch()}
            disabled={insightsQuery.isFetching}
            className="inline-flex items-center gap-2 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-semibold text-gray-700 hover:border-[#3acd32] hover:bg-[#f0ffef] disabled:opacity-60"
          >
            <RefreshCw className={`h-4 w-4 ${insightsQuery.isFetching ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {insightsQuery.isLoading ? (
        <div className="h-64 animate-pulse rounded-xl border bg-gray-50" />
      ) : insightsQuery.isError && !insights ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900">
          <p className="font-semibold">Meta analytics are unavailable for this account.</p>
          <p className="mt-1">
            {insightsQuery.error instanceof Error
              ? insightsQuery.error.message
              : 'Check the WhatsApp connection and Meta permissions, then refresh.'}
          </p>
        </div>
      ) : insights ? (
        <>
          <MetaCampaignAnalyticsReport insights={insights} showPricing />
          {insightsQuery.isError ? (
            <p className="text-xs text-amber-800">Refresh failed; showing the last successfully loaded Meta report.</p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
