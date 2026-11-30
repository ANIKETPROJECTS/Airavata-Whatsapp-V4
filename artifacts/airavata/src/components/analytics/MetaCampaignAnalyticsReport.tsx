import { useMemo } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  ArrowDownLeft,
  ArrowUpRight,
  BadgeDollarSign,
  Download,
  FileChartColumn,
  Printer,
  Send,
  ShieldCheck,
  WalletCards,
} from 'lucide-react';

export type MetaCampaignAnalyticsInsights = {
  sent: number;
  delivered: number;
  received: number;
  totalMessages: number;
  totalCharges: number;
  currency: string | null;
  chargesAvailable: boolean;
  chargesUnavailableReason?: string | null;
  creditLineUnavailableReason?: string | null;
  creditLine?: {
    balance: number;
    available: number;
    maximum: number | null;
    currency: string | null;
  } | null;
  categories: Array<{
    category: string;
    pricingType: string | null;
    messages: number;
    charges: number;
    currency: string | null;
  }>;
  daily: Array<{
    start: number;
    end: number;
    sent: number;
    delivered: number;
    received: number;
    messages: number;
    charges: number;
  }>;
  start: number;
  end: number;
  rangeDays: number;
};

export type MetaCampaignAnalyticsReportProps = {
  insights: MetaCampaignAnalyticsInsights;
  showPricing: boolean;
};

const chartColors = {
  sent: '#3acd32',
  delivered: '#278c2b',
  received: '#c89a53',
  category: '#3acd32',
  grid: '#e8ece5',
  text: '#758078',
};

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const formatNumber = (value: number) => numberFormat.format(value);
const prettyLabel = (value: string) =>
  value.toLowerCase().replace(/_/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
const formatCharge = (value: number, currency: string | null) =>
  currency ? `${currency} ${value.toFixed(2)}` : '—';
const formatDate = (epoch: number, options: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }) =>
  new Date(epoch * 1000).toLocaleDateString(undefined, options);
const csvCell = (value: string | number) => `"${String(value).replace(/"/g, '""')}"`;

function downloadCsv(filename: string, rows: Array<Array<string | number>>) {
  const contents = rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
  const blob = new Blob([`\uFEFF${contents}`], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function ChartTooltip({ active, payload, label }: {
  active?: boolean;
  payload?: Array<{ color?: string; name?: string; value?: number }>;
  label?: string;
}) {
  if (!active || !payload?.length) return null;
  return (
    <div className="min-w-36 border border-[#dce4da] bg-[#fffefa] px-3 py-2.5 shadow-lg">
      <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-gray-700">{label}</p>
      {payload.map((item) => (
        <div key={item.name} className="flex items-center gap-2 py-0.5 text-xs">
          <span className="h-2 w-2 rounded-full" style={{ backgroundColor: item.color }} />
          <span className="text-gray-700">{item.name}</span>
          <strong className="ml-auto pl-3 font-semibold tabular-nums text-black">
            {formatNumber(item.value ?? 0)}
          </strong>
        </div>
      ))}
    </div>
  );
}

export function MetaCampaignAnalyticsReport({ insights, showPricing }: MetaCampaignAnalyticsReportProps) {
  const deliveryRate = insights.sent > 0 ? (insights.delivered / insights.sent) * 100 : null;
  const dateRange = `${formatDate(insights.start, { month: 'short', day: 'numeric', year: 'numeric' })} – ${formatDate(insights.end, { month: 'short', day: 'numeric', year: 'numeric' })}`;
  const dailyData = useMemo(() => [...insights.daily]
    .sort((a, b) => a.start - b.start)
    .map((day) => ({ ...day, dateLabel: formatDate(day.start) })), [insights.daily]);
  const categoryData = useMemo(() => [...insights.categories]
    .sort((a, b) => b.messages - a.messages)
    .map((item) => ({
      ...item,
      label: `${prettyLabel(item.category)}${item.pricingType ? ` · ${prettyLabel(item.pricingType)}` : ''}`,
    })), [insights.categories]);

  const exportDaily = () => downloadCsv('meta-waba-daily-activity.csv', [
    ['Date', 'Sent', 'Delivered', 'Received', 'Priced messages', 'Approx. charges'],
    ...dailyData.map((day) => [
      new Date(day.start * 1000).toISOString(),
      day.sent,
      day.delivered,
      day.received,
      day.messages,
      insights.chargesAvailable ? day.charges : '',
    ]),
  ]);
  const exportCategories = () => downloadCsv('meta-waba-pricing-categories.csv', [
    ['Category', 'Pricing type', 'Messages', 'Approx. charges', 'Currency'],
    ...categoryData.map((item) => [
      item.category,
      item.pricingType ?? '',
      item.messages,
      insights.chargesAvailable ? item.charges : '',
      item.currency ?? insights.currency ?? '',
    ]),
  ]);
  const exportSummary = () => downloadCsv('meta-waba-account-summary.csv', [
    ['Metric', 'Value', 'Scope'],
    ['Date range', dateRange, 'Meta WABA / account'],
    ['Messages sent', insights.sent, 'Meta WABA / account'],
    ['Messages delivered', insights.delivered, 'Meta WABA / account'],
    ['Messages received', insights.received, 'Meta WABA / account'],
    ...(showPricing ? [
      ['Priced messages', insights.totalMessages, 'Meta WABA / account'],
      ['Approximate charges', insights.chargesAvailable ? insights.totalCharges : 'Unavailable', 'Meta WABA / account'],
      ['Currency', insights.currency ?? 'Not supplied', 'Meta WABA / account'],
    ] as Array<Array<string | number>> : []),
    [],
    showPricing
      ? ['Daily date', 'Sent', 'Delivered', 'Received', 'Priced messages', 'Approx. charges']
      : ['Daily date', 'Sent', 'Delivered', 'Received'],
    ...dailyData.map((day) => [
      new Date(day.start * 1000).toISOString(),
      day.sent,
      day.delivered,
      day.received,
      ...(showPricing ? [day.messages, insights.chargesAvailable ? day.charges : ''] : []),
    ]),
    ...(showPricing ? [
      [],
      ['Category', 'Pricing type', 'Messages', 'Approx. charges', 'Currency'],
      ...categoryData.map((item) => [
        item.category,
        item.pricingType ?? '',
        item.messages,
        insights.chargesAvailable ? item.charges : '',
        item.currency ?? insights.currency ?? '',
      ]),
    ] as Array<Array<string | number>> : []),
  ]);

  const hasMessaging = insights.sent > 0 || insights.delivered > 0 || insights.received > 0;
  const recommendations = [
    insights.sent !== insights.delivered
      ? insights.sent > insights.delivered
        ? `Meta reported ${formatNumber(insights.sent)} sent and ${formatNumber(insights.delivered)} delivered for this date range (${formatNumber(insights.sent - insights.delivered)} fewer delivered; ${deliveryRate?.toFixed(1)}%). These are account-level totals, not matched per-message statuses.`
        : `Meta reported ${formatNumber(insights.delivered)} delivered and ${formatNumber(insights.sent)} sent for this date range. Account-level totals can differ when delivery updates fall outside the selected period.`
      : null,
    showPricing && !insights.chargesAvailable
      ? insights.chargesUnavailableReason || 'Meta did not provide charge data for this period. Use Meta billing or invoice records for cost reconciliation.'
      : null,
  ].filter((item): item is string => Boolean(item));

  return (
    <section className="meta-analytics-report w-full min-w-0 space-y-5 text-gray-900">
      <header className="relative overflow-hidden border border-[#dce5da] bg-[#f5f7f0] px-5 py-6 sm:px-8 sm:py-7">
        <div aria-hidden="true" className="absolute -right-10 -top-16 h-56 w-56 rounded-full border-[1px] border-[#d5e1d2] opacity-70" />
        <div aria-hidden="true" className="absolute -right-1 -top-7 h-40 w-40 rounded-full border-[1px] border-[#d5e1d2] opacity-70" />
        <div className="relative flex flex-col justify-between gap-5 sm:flex-row sm:items-end">
          <div className="max-w-2xl">
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 border border-[#d4e1d2] bg-[#edf4ea] px-2.5 py-1 text-[10px] font-bold uppercase tracking-[0.13em] text-gray-900">
                <span className="h-1.5 w-1.5 rounded-full bg-[#3acd32]" />
                Meta WABA analytics
              </span>
              <span className="text-xs font-medium text-gray-600">Account-level · Meta-reported</span>
            </div>
            <h2 className="text-2xl font-semibold tracking-[-0.04em] text-black sm:text-[30px]">
              Messaging performance
            </h2>
            <p className="mt-2 max-w-xl text-sm leading-6 text-gray-700">
              A clear view of WhatsApp messaging activity reported for your business account.
              {showPricing ? ' Pricing details appear when Meta provides them.' : ''}
            </p>
            <p className="mt-3 flex items-center gap-2 text-xs font-medium text-gray-700">
              <span className="inline-block h-px w-5 bg-[#3acd32]" />
              {dateRange}
              <span className="text-gray-500">/</span>
              Last {insights.rangeDays} days
            </p>
          </div>
          <div className="relative flex flex-wrap gap-2 print:hidden">
            <button
              type="button"
              onClick={exportSummary}
              className="inline-flex min-h-10 items-center gap-2 border border-[#3acd32] bg-[#fffefa] px-3.5 text-xs font-semibold text-gray-900 transition-colors hover:bg-[#f0ffef] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3acd32]"
              aria-label="Download Meta account analytics as CSV"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              Export CSV
            </button>
            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex min-h-10 items-center gap-2 border border-[#3acd32] bg-[#3acd32] px-3.5 text-xs font-semibold text-[#102710] transition-colors hover:bg-[#2fa728] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#238c22]"
              aria-label="Print Meta account analytics report"
            >
              <Printer className="h-3.5 w-3.5" aria-hidden="true" />
              Print report
            </button>
          </div>
        </div>
      </header>

      <div className="flex items-start gap-3 border-l-[3px] border-[#3acd32] bg-[#f8faf5] px-4 py-3.5 text-xs leading-5 text-gray-700">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#2fa728]" aria-hidden="true" />
        <p>
          These totals are reported at the <strong className="font-semibold text-black">Meta WABA/account level</strong>.
          They are not attributed to individual campaigns and may not match campaign-level send records.
        </p>
      </div>

      <section aria-labelledby="meta-summary-title" className="border border-[#e0e6dc] bg-[#fffefa]">
        <div className="flex items-end justify-between gap-3 border-b border-[#e8ece5] px-5 py-4 sm:px-6">
          <div>
          <p className="text-[10px] font-bold uppercase tracking-[0.15em] text-gray-700">At a glance</p>
          <h3 id="meta-summary-title" className="mt-1 text-base font-semibold tracking-tight text-black">Account totals</h3>
          </div>
          <span className="hidden text-[11px] text-gray-700 sm:block">Values for the selected period</span>
        </div>
        <div className={`grid grid-cols-2 divide-x divide-y divide-[#e8ece5] sm:grid-cols-3 ${showPricing ? 'lg:grid-cols-6' : 'lg:grid-cols-3'} lg:divide-y-0`}>
          <Metric label="Sent" value={formatNumber(insights.sent)} icon={<Send />} tint="green" />
          <Metric
            label="Delivered"
            value={formatNumber(insights.delivered)}
            detail={deliveryRate === null ? 'Rate unavailable' : `${deliveryRate.toFixed(1)}% of sent`}
            icon={<ArrowUpRight />}
            tint="sage"
          />
          <Metric label="Received" value={formatNumber(insights.received)} icon={<ArrowDownLeft />} tint="gold" />
          {showPricing ? (
            <>
              <Metric label="Priced messages" value={formatNumber(insights.totalMessages)} detail="Meta pricing analytics" icon={<FileChartColumn />} tint="stone" />
              <Metric
                label="Approx. charges"
                value={insights.chargesAvailable ? formatCharge(insights.totalCharges, insights.currency) : 'Unavailable'}
                detail={insights.chargesAvailable ? 'Reported by Meta' : 'Not provided for partner-billed accounts'}
                icon={<BadgeDollarSign />}
                tint="gold"
              />
              <Metric
                label="Available Meta credits"
                value={insights.creditLine
                  ? formatCharge(insights.creditLine.available, insights.creditLine.currency)
                  : 'Unavailable'}
                detail={insights.creditLine
                  ? insights.creditLine.maximum === null
                    ? 'Available on WhatsApp credit line'
                    : `of ${formatCharge(insights.creditLine.maximum, insights.creditLine.currency)} limit`
                  : 'Meta permission required'}
                icon={<WalletCards />}
                tint="sage"
              />
            </>
          ) : null}
        </div>
        {showPricing && !insights.creditLine ? (
          <p className="border-t border-[#e8ece5] px-5 py-3 text-xs leading-5 text-gray-700">
            {insights.creditLineUnavailableReason ?? 'Meta did not return an accessible credit line.'}
            {' '}To enable this, request <code>business_management</code> Advanced Access in Meta App Review, add it to the app’s Login for Business configuration alongside <code>whatsapp_business_management</code>, <code>whatsapp_business_messaging</code>, and <code>public_profile</code>, then have each client reconnect WhatsApp.
          </p>
        ) : null}
      </section>

      <section aria-labelledby="meta-executive-summary" className="grid gap-0 border border-[#dce5da] bg-[#f5f7f0] md:grid-cols-[210px_1fr]">
        <div className="border-b border-[#dce5da] px-5 py-5 md:border-b-0 md:border-r sm:px-6">
          <p className="text-[10px] font-bold uppercase tracking-[0.15em] text-gray-700">Readout</p>
          <h3 id="meta-executive-summary" className="mt-2 text-lg font-semibold leading-tight tracking-[-0.03em] text-gray-900">
            Executive summary
          </h3>
          <p className="mt-2 text-xs leading-5 text-gray-700">A factual snapshot, without campaign attribution.</p>
        </div>
        <div className="space-y-3 px-5 py-5 sm:px-6">
          <p className="text-sm leading-6 text-gray-800">
            Meta reported <strong className="font-semibold text-black">{formatNumber(insights.sent)} sent</strong>,
            {' '}<strong className="font-semibold text-black">{formatNumber(insights.delivered)} delivered</strong>,
            {' '}and <strong className="font-semibold text-black">{formatNumber(insights.received)} received</strong>
            {' '}messages across this WABA in the selected {insights.rangeDays}-day period.
            {deliveryRate !== null ? <> The reported delivery-to-sent ratio is <strong className="font-semibold text-black">{deliveryRate.toFixed(1)}%</strong>.</> : null}
          </p>
          <p className="text-xs leading-5 text-gray-700">
            {insights.chargesAvailable
              ? `Pricing analytics include ${formatNumber(insights.totalMessages)} priced messages and approximately ${formatCharge(insights.totalCharges, insights.currency)} in charges.`
              : `Meta returned ${formatNumber(insights.totalMessages)} priced messages; charge amounts are unavailable for this period.`}
          </p>
          {!hasMessaging && (
            <p className="border-t border-[#dce5da] pt-3 text-xs leading-5 text-gray-700">
              No sent, delivered, or received messaging activity was reported for this range.
            </p>
          )}
        </div>
      </section>

      <section aria-labelledby="daily-activity-title" className="border border-[#e0e6dc] bg-[#fffefa]">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#e8ece5] px-5 py-4 sm:px-6">
          <div>
            <p className="text-[10px] font-bold uppercase tracking-[0.15em] text-gray-700">01 / Activity</p>
            <h3 id="daily-activity-title" className="mt-1 text-base font-semibold tracking-tight text-black">Daily messaging activity</h3>
            <p className="mt-1 text-xs leading-5 text-gray-700">Sent, delivered, and received totals each day · Meta WABA-level</p>
          </div>
          {dailyData.length > 0 && <ExportButton onClick={exportDaily} label="Export daily activity data as CSV" />}
        </div>
        <div className="px-3 pb-4 pt-5 sm:px-5">
          {dailyData.length ? (
            <div className="h-[250px] w-full sm:h-[280px]" role="img" aria-label="Area chart of Meta WABA daily sent, delivered, and received messages">
              <ResponsiveContainer width="100%" height="100%" debounce={0}>
                <AreaChart data={dailyData} margin={{ top: 6, right: 12, left: -18, bottom: 0 }}>
                  <defs>
                    <linearGradient id="metaSentFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={chartColors.sent} stopOpacity={0.22} />
                      <stop offset="100%" stopColor={chartColors.sent} stopOpacity={0.015} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid vertical={false} stroke={chartColors.grid} strokeDasharray="3 5" />
                  <XAxis dataKey="dateLabel" tick={{ fill: chartColors.text, fontSize: 11 }} tickLine={false} axisLine={false} minTickGap={24} />
                  <YAxis tick={{ fill: chartColors.text, fontSize: 11 }} tickLine={false} axisLine={false} tickFormatter={formatNumber} width={48} />
                  <Tooltip content={<ChartTooltip />} cursor={{ fill: '#f1f4ee', stroke: 'none' }} />
                  <Area name="Sent" dataKey="sent" type="monotone" stroke={chartColors.sent} strokeWidth={2.5} fill="url(#metaSentFill)" activeDot={{ r: 4, fill: chartColors.sent, stroke: '#fffefa', strokeWidth: 2 }} isAnimationActive={false} />
                  <Area name="Delivered" dataKey="delivered" type="monotone" stroke={chartColors.delivered} strokeWidth={2} fill="transparent" activeDot={{ r: 4, fill: chartColors.delivered, stroke: '#fffefa', strokeWidth: 2 }} isAnimationActive={false} />
                  <Area name="Received" dataKey="received" type="monotone" stroke={chartColors.received} strokeWidth={2} fill="transparent" activeDot={{ r: 4, fill: chartColors.received, stroke: '#fffefa', strokeWidth: 2 }} isAnimationActive={false} />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <EmptyChart title="Daily activity is not available" detail="There are no daily data points to chart for this range." />
          )}
          <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2 border-t border-[#edf0e9] pt-3 text-[11px] text-gray-700" aria-label="Chart legend">
            <LegendItem color={chartColors.sent} label="Sent" />
            <LegendItem color={chartColors.delivered} label="Delivered" />
            <LegendItem color={chartColors.received} label="Received" />
          </div>
        </div>
      </section>

      {showPricing ? <section aria-labelledby="pricing-title" className="border border-[#e0e6dc] bg-[#fffefa]">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#e8ece5] px-5 py-4 sm:px-6">
          <div>
            <p className="text-[10px] font-bold uppercase tracking-[0.15em] text-gray-700">02 / Pricing</p>
            <h3 id="pricing-title" className="mt-1 text-base font-semibold tracking-tight text-black">Priced messages by category</h3>
            <p className="mt-1 text-xs leading-5 text-gray-700">Message volume grouped by Meta pricing category and type</p>
          </div>
          {categoryData.length > 0 && <ExportButton onClick={exportCategories} label="Export pricing category data as CSV" />}
        </div>
        {categoryData.length ? (
          <div className="grid lg:grid-cols-[minmax(0,1fr)_minmax(300px,0.82fr)]">
            <div className="min-w-0 px-3 py-5 sm:px-5">
              <div className="h-[230px] w-full" role="img" aria-label="Bar chart of priced Meta messages by category and pricing type">
                <ResponsiveContainer width="100%" height="100%" debounce={0}>
                  <BarChart data={categoryData} layout="vertical" margin={{ top: 0, right: 20, left: 4, bottom: 0 }}>
                    <CartesianGrid horizontal={false} stroke={chartColors.grid} strokeDasharray="3 5" />
                    <XAxis type="number" tick={{ fill: chartColors.text, fontSize: 10 }} tickLine={false} axisLine={false} tickFormatter={formatNumber} />
                    <YAxis type="category" dataKey="label" width={116} tick={{ fill: '#5f6d62', fontSize: 10 }} tickLine={false} axisLine={false} />
                    <Tooltip content={<ChartTooltip />} cursor={{ fill: '#f2f5ef', stroke: 'none' }} />
                    <Bar name="Priced messages" dataKey="messages" fill={chartColors.category} fillOpacity={0.87} radius={[0, 3, 3, 0]} isAnimationActive={false} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
            <div className="border-t border-[#e8ece5] lg:border-l lg:border-t-0">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[390px] text-left text-xs">
                  <caption className="sr-only">Meta WABA pricing category totals</caption>
                  <thead className="bg-[#f7f8f4] text-[10px] uppercase tracking-[0.1em] text-gray-700">
                    <tr>
                      <th scope="col" className="px-4 py-3 font-semibold">Category</th>
                      <th scope="col" className="px-3 py-3 text-right font-semibold">Messages</th>
                      <th scope="col" className="px-4 py-3 text-right font-semibold">Approx. charges</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#edf0e9]">
                    {categoryData.map((item) => (
                      <tr key={`${item.category}-${item.pricingType ?? 'unknown'}`}>
                        <th scope="row" className="px-4 py-3.5 text-left font-semibold text-black">
                          <span className="block">{prettyLabel(item.category)}</span>
                          {item.pricingType && <span className="mt-1 block text-[10px] font-normal text-gray-700">{prettyLabel(item.pricingType)}</span>}
                        </th>
                        <td className="px-3 py-3.5 text-right tabular-nums text-gray-800">{formatNumber(item.messages)}</td>
                        <td className="px-4 py-3.5 text-right font-medium tabular-nums text-black">
                          {insights.chargesAvailable ? formatCharge(item.charges, item.currency || insights.currency) : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        ) : (
          <div className="px-5 py-8">
            <EmptyChart title="No pricing category data" detail="Meta returned no category-level priced message data for this period." compact />
          </div>
        )}
      </section> : null}

      {recommendations.length > 0 && (
        <section aria-labelledby="meta-recommendations-title" className="border border-[#e4e2d5] bg-[#fbfaf5]">
          <div className="border-b border-[#e9e6d9] px-5 py-4 sm:px-6">
            <p className="text-[10px] font-bold uppercase tracking-[0.15em] text-gray-700">Account notes</p>
            <h3 id="meta-recommendations-title" className="mt-1 text-base font-semibold tracking-tight text-black">Reporting notes</h3>
          </div>
          <ul className="divide-y divide-[#eeecdf]">
            {recommendations.map((recommendation) => (
              <li key={recommendation} className="flex gap-3 px-5 py-4 text-sm leading-6 text-gray-800 sm:px-6">
                <span aria-hidden="true" className="mt-[9px] h-1.5 w-1.5 shrink-0 rounded-full bg-[#b4955a]" />
                {recommendation}
              </li>
            ))}
          </ul>
        </section>
      )}

      <footer className="flex flex-col gap-1 border-t border-[#e2e7df] py-4 text-[11px] leading-5 text-gray-700 sm:flex-row sm:justify-between">
        <span>Source: Meta WhatsApp Business Account analytics{showPricing ? ' and pricing analytics' : ''}.</span>
        {showPricing ? <span>Charges are approximate and may differ from the final Meta invoice.</span> : null}
      </footer>
    </section>
  );
}

function Metric({ label, value, detail, icon, tint }: {
  label: string;
  value: string;
  detail?: string;
  icon: React.ReactNode;
  tint: 'green' | 'sage' | 'gold' | 'stone';
}) {
  const tintClasses = {
    green: 'bg-[#eaf9e8] text-[#2fa728]',
    sage: 'bg-[#eaf9e8] text-[#278c2b]',
    gold: 'bg-[#f7f1e4] text-[#a17c3d]',
    stone: 'bg-[#f0f1ec] text-[#7a8378]',
  }[tint];
  return (
    <div className="min-w-0 px-4 py-4 sm:px-5 sm:py-5">
      <div className="flex items-start justify-between gap-3">
        <p className="text-[11px] font-semibold leading-4 text-gray-700">{label}</p>
        <span className={`flex h-7 w-7 shrink-0 items-center justify-center ${tintClasses}`} aria-hidden="true">
          {icon}
        </span>
      </div>
      <p className="mt-3 break-words text-[22px] font-semibold leading-tight tracking-[-0.045em] tabular-nums text-black sm:text-[25px]">{value}</p>
      {detail && <p className="mt-1.5 text-[10px] leading-4 text-gray-700">{detail}</p>}
    </div>
  );
}

function ExportButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className="print:hidden inline-flex h-8 items-center gap-1.5 border border-[#dfe6dc] bg-[#fffefa] px-2.5 text-[10px] font-semibold text-gray-800 transition-colors hover:border-[#3acd32] hover:bg-[#f0ffef] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3acd32]"
    >
      <Download className="h-3 w-3" aria-hidden="true" />
      CSV
    </button>
  );
}

function LegendItem({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-2">
      <span className="h-2 w-2 rounded-full" style={{ backgroundColor: color }} />
      {label}
    </span>
  );
}

function EmptyChart({ title, detail, compact = false }: { title: string; detail: string; compact?: boolean }) {
  return (
    <div className={`flex ${compact ? 'min-h-24' : 'h-[250px]'} flex-col items-center justify-center border border-dashed border-[#dfe6dc] bg-[#fafbf8] px-5 text-center`}>
      <FileChartColumn className="h-5 w-5 text-[#3acd32]" aria-hidden="true" />
      <p className="mt-2 text-xs font-semibold text-black">{title}</p>
      <p className="mt-1 max-w-sm text-[11px] leading-5 text-gray-700">{detail}</p>
    </div>
  );
}

export default MetaCampaignAnalyticsReport;
