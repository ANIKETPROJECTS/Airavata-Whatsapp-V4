import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Activity, ArrowRight, BarChart3, Bot, CheckCircle2, ChevronRight,
  CircleAlert, MessageCircle, MessageSquareReply, Send, Users, XCircle, Zap,
} from 'lucide-react';
import { api } from '@/lib/api';
import {
  getGetDailyMessagingUsageQueryKey,
  useGetDailyMessagingUsage,
  type DailyMessagingUsage,
} from '@workspace/api-client-react';
import { useAuth } from '@/context/AuthContext';
import { useFacebookEmbeddedSignup } from '@/hooks/use-facebook-embedded-signup';
import { toast } from 'sonner';
import facebookIcon from '@assets/facebook_(1)_1787158279371.png';
import verifiedIcon from '@assets/social-media_1787158389051.png';
import sentCardIcon from '@assets/send_(1)_1787159297533.png';
import messageCardIcon from '@assets/message_1787158795063.png';
import viewCardIcon from '@assets/view_1787158851964.png';
import reportCardIcon from '@assets/report_1787158875535.png';

interface CampaignStats {
  totalSent: number;
  totalDelivered: number;
  totalRead: number;
  totalFailed: number;
  totalReceived: number;
  campaignCount: number;
}

interface MessageStatsResponse {
  stats: Omit<CampaignStats, 'campaignCount'>;
  source?: {
    sent: 'META' | 'MONGODB';
    delivered: 'META' | 'MONGODB';
    read: 'MONGODB';
    failed: 'MONGODB';
    received: 'META' | 'MONGODB';
  };
  metaWindow?: {
    start: number;
    end: number;
    lookbackDays: number;
  } | null;
}

interface Campaign {
  id: string;
  name: string;
  templateName: string | null;
  status: string;
  stats: { totalRecipients?: number; sent: number; delivered: number; read: number; failed: number };
  createdAt: string;
}

interface PhoneNumber {
  id: string;
  number: string;
  quality: string;
  messagingTier: string;
  status: string;
}

interface WhatsAppOnboardingStatus {
  connected: boolean;
  state: string;
  status: string | null;
  quality: string | null;
  tier: string | null;
  platformType: string | null;
  message?: string;
  errorCode?: number;
  phoneNumberId?: string | null;
}

interface TemplateRecord {
  id: string;
  name: string;
  status: string;
  category?: string;
  language?: string;
  createdAt?: string;
}

interface Conversation {
  id: string;
  contactName: string;
  lastMessage: string;
  lastMessageAt: string;
  unread: number;
  status: string;
}

interface ContactsSummary {
  total: number;
}

interface CreditTransaction {
  id: string;
  type: 'PURCHASE' | 'DEDUCTION' | 'REFUND' | 'ADJUSTMENT';
  amount: number;
  balanceAfter: number;
  description?: string | null;
  createdAt: string;
}

interface ChatbotFlow {
  id: string;
  name: string;
  status: string;
  updatedAt: string;
  analytics?: {
    triggered?: number;
    completed?: number;
    dropped?: number;
    responses?: number;
    completionRate?: number;
  };
}

interface FacebookRecoveryStatus {
  credentialStored: boolean;
  credentialReadable: boolean;
  legacyCredentialFound: boolean;
  legacyCredentialReadable: boolean;
  canRestoreLegacy: boolean;
}

interface FacebookConnectionStatus {
  connected: boolean;
  wabaId?: string | null;
  credentialStored: boolean;
  credentialReadable: boolean;
  isProtectedMasterAdmin?: boolean;
}

const fmt = (value: number) => value.toLocaleString();
const fmtCompact = (value: number) => value >= 1000
  ? `${(value / 1000).toFixed(value % 1000 === 0 ? 0 : 1)}k`
  : String(value);
const formatMessagingTier = (tier: string) => {
  const normalized = tier.trim().toUpperCase();
  if (!normalized || normalized === '—') return '—';
  if (normalized === 'TIER_UNLIMITED') return 'Unlimited';
  const value = normalized.replace(/^TIER_/, '');
  if (/^\d+K$/.test(value)) return (Number(value.slice(0, -1)) * 1000).toLocaleString();
  if (/^\d+$/.test(value)) return Number(value).toLocaleString();
  return tier;
};
const pct = (value: number, total: number) => total > 0 ? `${Math.round((value / total) * 100)}%` : '—';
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
const formatConversationTime = (value: string) => value
  ? new Date(value).toLocaleString([], { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
  : '—';
const creditTransactionLabel = (transaction: CreditTransaction) => {
  const description = transaction.description?.toLowerCase() ?? '';
  if (description.includes('campaign')) return 'Campaign';
  if (description.includes('template')) return 'Template';
  if (description.includes('message')) return 'Message';
  if (transaction.type === 'DEDUCTION') return 'Credit debit';
  if (transaction.type === 'REFUND') return 'Refund';
  if (transaction.type === 'PURCHASE') return 'Credit purchase';
  return 'Adjustment';
};
const campaignTargeted = (campaign: Campaign) => campaign.stats.totalRecipients ?? campaign.stats.sent + campaign.stats.failed;
const campaignCompletion = (campaign: Campaign) => pct(campaign.stats.sent, campaignTargeted(campaign));
const campaignSuccess = (campaign: Campaign) => {
  const targeted = campaignTargeted(campaign);
  return pct(Math.min(campaign.stats.delivered, targeted), targeted);
};

function MetricCard({
  label,
  value,
  detail,
  icon: Icon,
  iconSrc,
  hideIcon,
  large,
  tone,
}: {
  label: string;
  value: string;
  detail: string;
  icon: typeof Send;
  iconSrc?: string;
  large?: boolean;
  tone: 'blue' | 'green' | 'violet' | 'red' | 'amber' | 'teal';
}) {
  const tones = {
    blue: 'bg-blue-50 text-blue-600 border-blue-100',
    green: 'bg-green-50 text-green-600 border-green-100',
    violet: 'bg-violet-50 text-violet-600 border-violet-100',
    red: 'bg-red-50 text-red-600 border-red-100',
    amber: 'bg-amber-50 text-amber-600 border-amber-100',
    teal: 'bg-teal-50 text-teal-600 border-teal-100',
  };
  return (
    <div className="rounded-none border border-gray-200 bg-white p-4 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className={large ? 'text-sm font-semibold text-gray-800' : 'text-xs font-medium text-gray-800'}>{label}</p>
          <p className={large ? 'mt-2 text-3xl font-bold tracking-tight text-black' : 'mt-2 text-2xl font-bold tracking-tight text-black'}>{value}</p>
        </div>
        {hideIcon ? null : iconSrc ? (
          <img src={iconSrc} alt="" className="h-8 w-8 shrink-0 object-contain" />
        ) : (
          <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border ${tones[tone]}`}>
            <Icon className="h-4.5 w-4.5" />
          </div>
        )}
      </div>
      {detail && <p className={large ? 'mt-3 text-xs text-gray-800' : 'mt-3 text-[11px] text-gray-800'}>{detail}</p>}
    </div>
  );
}

function SectionHeading({
  eyebrow,
  title,
  href,
  action,
}: {
  eyebrow?: string;
  title: string;
  href?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="mb-4 flex items-end justify-between gap-3">
      <div>
        {eyebrow && <p className="mb-1 text-[10px] font-bold uppercase tracking-[0.16em] text-primary">{eyebrow}</p>}
        <h2 className="text-base font-bold text-black">{title}</h2>
      </div>
      {action ?? (href && (
        <a href={href} className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline">
          View all <ArrowRight className="h-3.5 w-3.5" />
        </a>
      ))}
    </div>
  );
}

function StatusPill({ status, large = false }: { status: string; large?: boolean }) {
  const normalized = status.toUpperCase();
  const style = ['COMPLETED', 'APPROVED', 'PUBLISHED'].includes(normalized)
    ? 'bg-green-500 text-white'
    : ['REJECTED', 'FAILED', 'ERROR'].includes(normalized)
      ? 'bg-red-500 text-white'
      : 'bg-amber-400 text-white';
  return <span className={`rounded-full px-2.5 py-1 ${large ? 'text-xs' : 'text-[10px]'} font-semibold ${style}`}>{status.toLowerCase().replace(/^\w/, c => c.toUpperCase())}</span>;
}

export default function Dashboard() {
  const { user, refreshUser } = useAuth();
  const isMetaDirect = user?.billingMode === 'meta_direct';
  const refreshAfterFacebookSignup = useCallback(() => {
    void refreshUser();
  }, [refreshUser]);
  const { launch: launchFbSignup, isConnecting: fbConnecting } = useFacebookEmbeddedSignup(refreshAfterFacebookSignup);
  const [restoringFacebookConnection, setRestoringFacebookConnection] = useState(false);
  const [retryingWhatsAppSetup, setRetryingWhatsAppSetup] = useState(false);
  const { data: recoveryStatus } = useQuery<FacebookRecoveryStatus>({
    queryKey: ['facebook-recovery-status', user?.id],
    queryFn: () => api.get('/integration/facebook/recovery-status'),
    enabled: Boolean(user && !user.metaWabaConnected && !user.isProtectedMasterAdmin),
    refetchOnWindowFocus: true,
  });
  const { data: facebookStatus } = useQuery<FacebookConnectionStatus>({
    queryKey: ['facebook-connection-status', user?.id],
    queryFn: () => api.get('/integration/facebook/status'),
    enabled: Boolean(user && user.metaWabaConnected && !user.isProtectedMasterAdmin),
    refetchOnWindowFocus: true,
  });
  const { data: waSetupStatus, refetch: refetchWaSetupStatus } = useQuery<WhatsAppOnboardingStatus>({
    queryKey: ['whatsapp-onboarding-status', user?.id],
    queryFn: () => api.get('/whatsapp/status'),
    enabled: Boolean(user && !user.isProtectedMasterAdmin),
    refetchInterval: (query) => query.state.data?.connected ? 60_000 : 15_000,
  });
  const webhookRepairAttempted = useRef<string | null>(null);

  useEffect(() => {
    if (
      !user?.id ||
      user.isProtectedMasterAdmin ||
      !facebookStatus?.credentialReadable
    ) {
      return;
    }

    const repairKey = `${user.id}:${facebookStatus.wabaId ?? 'tenant'}`;
    if (webhookRepairAttempted.current === repairKey) return;
    webhookRepairAttempted.current = repairKey;

    void api
      .post<{ ok: boolean; subscribed: boolean }>(
        '/integration/facebook/repair-webhook-subscription',
        {},
      )
      .catch(() => {
        toast.error('Unable to confirm inbound WhatsApp delivery. Please reconnect Facebook if messages are still missing.');
      });
  }, [facebookStatus, user?.id, user?.isProtectedMasterAdmin]);

  const handleRestoreFacebookConnection = async () => {
    setRestoringFacebookConnection(true);
    try {
      await api.post('/integration/facebook/restore-legacy', {});
      toast.success('Saved Facebook connection restored.');
      await refreshUser();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Unable to restore the saved Facebook connection');
    } finally {
      setRestoringFacebookConnection(false);
    }
  };

  const retryWhatsAppSetup = async () => {
    setRetryingWhatsAppSetup(true);
    try {
      const result = await api.post<{ ok: boolean; message?: string }>('/whatsapp/retry-onboarding', {});
      if (result.ok) toast.success('WhatsApp setup completed.');
      else toast.message(result.message || 'WhatsApp setup is still processing.');
      await refetchWaSetupStatus();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Unable to retry WhatsApp setup');
    } finally {
      setRetryingWhatsAppSetup(false);
    }
  };

  useEffect(() => {
    void refreshUser();
    const onFocus = () => void refreshUser();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refreshUser]);

  const { data: phoneData, isLoading: phoneLoading } = useQuery<{ numbers: PhoneNumber[] }>({
    queryKey: ['dashboard-phonenumbers'],
    queryFn: () => api.get('/phonenumbers'),
    enabled: Boolean(
      user?.metaWabaConnected ||
      facebookStatus?.connected ||
      (facebookStatus?.credentialStored && facebookStatus.credentialReadable),
    ),
    retry: false,
    refetchInterval: 60_000,
  });
  const { data: statsData, isLoading: statsLoading } = useQuery<MessageStatsResponse>({
    queryKey: ['messages-stats'],
    queryFn: () => api.get('/messages/stats/summary'),
    refetchInterval: 30_000,
  });
  const { data: campaignsData, isLoading: campaignsLoading } = useQuery<{ campaigns: Campaign[] }>({
    queryKey: ['campaigns'],
    queryFn: () => api.get('/campaigns'),
    refetchInterval: 30_000,
  });
  const { data: templatesData, isLoading: templatesLoading } = useQuery<{ templates: TemplateRecord[] }>({
    queryKey: ['templates'],
    queryFn: () => api.get('/templates'),
    refetchInterval: 60_000,
  });
  const { data: conversationsData, isLoading: conversationsLoading } = useQuery<{ conversations: Conversation[] }>({
    queryKey: ['dashboard-conversations'],
    queryFn: () => api.get('/conversations'),
    refetchInterval: 30_000,
  });
  const { data: contactsData, isLoading: contactsLoading } = useQuery<ContactsSummary>({
    queryKey: ['dashboard-contacts-summary'],
    queryFn: () => api.get('/contacts?limit=1'),
    refetchInterval: 60_000,
  });
  const { data: flowsData, isLoading: flowsLoading } = useQuery<{ flows: ChatbotFlow[] }>({
    queryKey: ['dashboard-chatbot-flows'],
    queryFn: () => api.get('/chatbot/flows'),
    refetchInterval: 60_000,
  });
  const { data: billingData, isLoading: billingLoading } = useQuery<{ balance: number; transactions: CreditTransaction[] }>({
    queryKey: ['dashboard-billing'],
    queryFn: () => api.get('/billing'),
    enabled: !isMetaDirect,
    refetchInterval: 30_000,
  });

  const stats = statsData?.stats;
  const campaigns = campaignsData?.campaigns ?? [];
  const templates = templatesData?.templates ?? [];
  const conversations = conversationsData?.conversations ?? [];
  const flows = flowsData?.flows ?? [];
  const creditTransactions = billingData?.transactions ?? [];
  const connectedPhone = phoneData?.numbers?.find(
    (phone) => phone.status.trim().toUpperCase() === 'CONNECTED',
  ) ?? phoneData?.numbers?.[0];
  const isWhatsAppConnected = Boolean(user?.metaWabaConnected || facebookStatus?.connected || connectedPhone);
  const {
    data: dailyUsage,
    isLoading: dailyUsageLoading,
    isError: dailyUsageError,
  } = useGetDailyMessagingUsage({
    query: {
      queryKey: getGetDailyMessagingUsageQueryKey(),
      enabled: isWhatsAppConnected,
      refetchInterval: 30_000,
      retry: false,
    },
  });
  const contactTotal = contactsData?.total ?? 0;
  const dailyUsageProgress = dailyUsage?.limitStatus === 'LIMITED' && dailyUsage.metaLimit
    ? Math.min(100, (dailyUsage.usedUniqueContactsToday / dailyUsage.metaLimit) * 100)
    : 0;

  const activeChats = conversations.filter(c => c.status.toLowerCase() === 'open').length;
  const customerReplies = conversations.reduce((sum, c) => sum + (c.unread ?? 0), 0);
  const approvedTemplates = templates.filter(t => t.status.toUpperCase() === 'APPROVED').length;
  const pendingTemplates = templates.filter(t => ['PENDING', 'IN_REVIEW', 'SUBMITTED'].includes(t.status.toUpperCase())).length;
  const failedTemplates = templates.filter(t => ['FAILED', 'REJECTED', 'ERROR'].includes(t.status.toUpperCase())).length;
  const activeCampaigns = campaigns.filter(c => ['SENDING', 'SCHEDULED'].includes(c.status.toUpperCase())).length;
  const runningCampaigns = campaigns.filter(c => ['SENDING', 'RUNNING', 'IN_PROGRESS'].includes(c.status.toUpperCase())).length;
  const scheduledCampaigns = campaigns.filter(c => c.status.toUpperCase() === 'SCHEDULED').length;
  const failedCampaigns = campaigns.filter(c => ['FAILED', 'REJECTED', 'ERROR'].includes(c.status.toUpperCase())).length;
  const liveChatbots = flows.filter(f => f.status.toUpperCase() === 'PUBLISHED').length;
  const draftChatbots = flows.filter(f => ['DRAFT', 'INACTIVE', 'PAUSED'].includes(f.status.toUpperCase())).length;
  const failedChatbots = flows.filter(f => ['FAILED', 'ERROR', 'REJECTED'].includes(f.status.toUpperCase())).length;
  const recentCampaigns = campaigns.slice(0, 8);
  const recentTemplates = templates.slice(0, 7);
  const recentConversations = conversations.slice(0, 10);
  const recentFlows = flows.slice(0, 7);
  const totalFlowTriggered = flows.reduce((sum, flow) => sum + (flow.analytics?.triggered ?? 0), 0);
  const totalFlowCompleted = flows.reduce((sum, flow) => sum + (flow.analytics?.completed ?? 0), 0);
  const totalFlowDropped = flows.reduce(
    (sum, flow) => sum + (flow.analytics?.dropped ?? Math.max(0, (flow.analytics?.triggered ?? 0) - (flow.analytics?.completed ?? 0))),
    0,
  );
  const flowCompletionRate = totalFlowTriggered > 0
    ? `${Math.round((totalFlowCompleted / totalFlowTriggered) * 100)}%`
    : '0%';

  const deliveryRate = pct(stats?.totalDelivered ?? 0, stats?.totalSent ?? 0);
  const readRate = pct(stats?.totalRead ?? 0, stats?.totalDelivered ?? 0);
  const failureRate = pct(stats?.totalFailed ?? 0, stats?.totalSent ?? 0);
  const metaLookbackLabel = `last ${statsData?.metaWindow?.lookbackDays ?? 365} days`;

  const isLoading = statsLoading || campaignsLoading;

  return (
    <div className="h-full overflow-y-auto bg-white text-black">
      <div className="mx-auto max-w-[1440px] space-y-6 p-5 lg:p-7">
        <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-start">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-[0.18em] text-primary">Workspace overview</p>
            <h1 className="mt-1 text-2xl font-bold tracking-tight text-black">Good to see you, {user?.businessName ?? 'there'}</h1>
            <p className="mt-1 text-sm text-gray-800">A clear view of your WhatsApp activity and automation health.</p>
          </div>
          <div className="flex items-center gap-3">
            {user?.isProtectedMasterAdmin ? (
              <div className="inline-flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm font-semibold text-emerald-800">
                <span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />
                Ecosystem WhatsApp connected
              </div>
            ) : isWhatsAppConnected ? (
              <button
                onClick={() => launchFbSignup()}
                disabled={fbConnecting}
                className="inline-flex items-center gap-2.5 border border-blue-100 bg-white px-4 py-2.5 text-sm font-semibold text-black shadow-sm hover:bg-blue-50 disabled:opacity-60"
              >
                <img src={facebookIcon} alt="Facebook" className="h-7 w-7 object-contain" />
                <img src={verifiedIcon} alt="Verified" className="h-7 w-7 object-contain" />
                <span>{fbConnecting ? 'Connecting…' : 'Reconnect Facebook'}</span>
              </button>
            ) : (
              <button
                onClick={() => launchFbSignup()}
                disabled={fbConnecting}
                className="inline-flex items-center gap-2.5 border border-blue-100 bg-white px-4 py-2.5 text-sm font-semibold text-black shadow-sm hover:bg-blue-50 disabled:opacity-60"
              >
                <img src={facebookIcon} alt="Facebook" className="h-7 w-7 object-contain" />
                <span>{fbConnecting ? 'Connecting…' : 'Connect Facebook'}</span>
              </button>
            )}
          </div>
        </div>

        {!isWhatsAppConnected &&
          !user?.isProtectedMasterAdmin &&
          recoveryStatus?.legacyCredentialFound &&
          !recoveryStatus.credentialStored && (
            <div className="flex flex-col justify-between gap-4 border border-blue-200 bg-blue-50 px-5 py-4 sm:flex-row sm:items-center">
              <div>
                <p className="text-sm font-semibold text-black">A saved Facebook connection was found</p>
                <p className="mt-1 text-sm text-gray-700">
                  {recoveryStatus.canRestoreLegacy
                    ? 'You can restore it without reconnecting or changing your workspace data.'
                    : 'It cannot be restored securely. Reconnect through Facebook; the saved connection will stay in place until signup succeeds.'}
                </p>
              </div>
              {recoveryStatus.canRestoreLegacy && (
                <button
                  onClick={() => void handleRestoreFacebookConnection()}
                  disabled={restoringFacebookConnection || fbConnecting}
                  className="shrink-0 border border-blue-700 bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-800 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {restoringFacebookConnection ? 'Restoring…' : 'Restore saved connection'}
                </button>
              )}
            </div>
          )}

        {(isWhatsAppConnected || waSetupStatus) && (
          <div className={`flex flex-wrap items-center justify-between gap-4 rounded-none border bg-white px-5 py-4 shadow-sm ${waSetupStatus?.state === 'action_required' || waSetupStatus?.state === 'failed' ? 'border-red-200' : waSetupStatus?.connected ? 'border-green-200' : 'border-amber-200'}`}>
            <div className="flex items-center gap-3">
              <span className={`h-2.5 w-2.5 rounded-full ring-4 ${waSetupStatus?.connected ? 'bg-green-500 ring-green-100' : waSetupStatus?.state === 'action_required' || waSetupStatus?.state === 'failed' ? 'bg-red-500 ring-red-100' : 'animate-pulse bg-amber-500 ring-amber-100'}`} />
              <div>
                <p className="text-xs text-gray-800">WhatsApp connection</p>
                <p className="text-sm font-bold text-black">{user?.isProtectedMasterAdmin ? 'Connected' : waSetupStatus?.connected ? 'Connected' : waSetupStatus?.state === 'action_required' ? 'Action required' : waSetupStatus?.state === 'failed' ? 'Setup failed' : waSetupStatus?.state === 'signup_complete' ? 'Registration pending' : waSetupStatus?.state === 'registering' ? 'Registering number…' : waSetupStatus?.state === 'subscribing' ? 'Subscribing app…' : phoneLoading ? 'Checking status…' : connectedPhone?.status || 'Setup pending'}</p>
                {!waSetupStatus?.connected && waSetupStatus?.message ? <p className="mt-1 max-w-xl text-xs text-gray-600">{waSetupStatus.message}</p> : null}
              </div>
            </div>
            <div className="flex gap-6 text-xs">
              <div><p className="text-gray-800">Quality</p><p className="mt-1 font-semibold text-black">{waSetupStatus?.quality || connectedPhone?.quality || '—'}</p></div>
              <div><p className="text-gray-800">Messaging tier</p><p className="mt-1 font-semibold text-black">{formatMessagingTier(waSetupStatus?.tier || connectedPhone?.messagingTier || '—')}</p></div>
              <div><p className="text-gray-800">Number</p><p className="mt-1 font-semibold text-black">{connectedPhone?.number || waSetupStatus?.phoneNumberId || '—'}</p></div>
              {!waSetupStatus?.connected && !user?.isProtectedMasterAdmin && (
                waSetupStatus?.errorCode === 190 || waSetupStatus?.errorCode === 102
                  ? <button onClick={() => launchFbSignup()} disabled={fbConnecting} className="rounded-md bg-red-600 px-3 py-2 font-semibold text-white disabled:opacity-60">{fbConnecting ? 'Connecting…' : 'Reconnect Facebook'}</button>
                  : <button onClick={() => void retryWhatsAppSetup()} disabled={retryingWhatsAppSetup || fbConnecting} className="rounded-md bg-amber-500 px-3 py-2 font-semibold text-white disabled:opacity-60">{retryingWhatsAppSetup ? 'Retrying…' : 'Retry setup'}</button>
              )}
            </div>
          </div>
        )}

        <section>
          <SectionHeading eyebrow="Messaging performance" title="Delivery overview" href="/campaigns-report" />
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-5">
            <MetricCard
              label="Sent"
              value={isLoading ? '—' : fmt(stats?.totalSent ?? 0)}
              detail={statsData?.source?.sent === 'META' ? `Meta total · ${metaLookbackLabel}` : 'MongoDB message records'}
              icon={Send}
              iconSrc={sentCardIcon}
              large
              tone="blue"
            />
            <MetricCard
              label="Delivered"
              value={isLoading ? '—' : fmt(stats?.totalDelivered ?? 0)}
              detail={`${deliveryRate} delivery rate · ${statsData?.source?.delivered === 'META' ? 'Meta total' : 'MongoDB status'}`}
              icon={CheckCircle2}
              iconSrc={messageCardIcon}
              large
              tone="green"
            />
            <MetricCard
              label="Received"
              value={isLoading ? '—' : fmt(stats?.totalReceived ?? 0)}
               detail={statsData?.source?.received === 'META' ? `Meta total · ${metaLookbackLabel}` : 'MongoDB inbound records'}
              icon={MessageSquareReply}
              large
              tone="teal"
            />
            <MetricCard label="Read" value={isLoading ? '—' : fmt(stats?.totalRead ?? 0)} detail={`${readRate} of delivered messages · webhook status`} icon={MessageCircle} iconSrc={viewCardIcon} large tone="violet" />
            <MetricCard label="Failed" value={isLoading ? '—' : fmt(stats?.totalFailed ?? 0)} detail={`${failureRate} failure rate · webhook status`} icon={XCircle} iconSrc={reportCardIcon} large tone="red" />
          </div>
        </section>

        <section>
          <SectionHeading eyebrow="Customer activity" title="Conversation health" href="/live-chat" />
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
            <MetricCard label="Total contacts" value={contactsLoading ? '—' : fmt(contactTotal)} detail="Contacts in your workspace" icon={Users} hideIcon large tone="blue" />
            <MetricCard label="Active chats" value={conversationsLoading ? '—' : fmt(activeChats)} detail="Chats needing attention" icon={MessageCircle} hideIcon large tone="teal" />
            <MetricCard label="Customer replies" value={conversationsLoading ? '—' : fmt(customerReplies)} detail="Unread inbound messages" icon={MessageSquareReply} hideIcon large tone="amber" />
            <MetricCard label="Total conversations" value={conversationsLoading ? '—' : fmt(conversations.length)} detail="Contacts with message history" icon={Users} hideIcon large tone="blue" />
            <MetricCard label="Campaigns run" value={fmt(stats?.campaignCount ?? campaigns.length)} detail="All-time campaign count" icon={BarChart3} hideIcon large tone="violet" />
          </div>
        </section>

        <section>
          <SectionHeading eyebrow="Recent activity" title="Campaign performance" href="/campaigns-report" />
          <div className="rounded-none border border-gray-200 bg-white p-5 shadow-sm">
            {campaignsLoading ? <div className="h-40 animate-pulse bg-gray-50" /> : recentCampaigns.length === 0 ? (
              <div className="flex min-h-40 flex-col items-center justify-center border border-dashed border-gray-200 text-center">
                <BarChart3 className="h-6 w-6 text-gray-300" />
                <p className="mt-2 text-sm font-semibold text-gray-800">No campaigns yet</p>
                <a href="/create-campaign" className="mt-1 text-sm text-primary hover:underline">Create your first campaign</a>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[1080px] table-fixed text-[15px]">
                <colgroup>
                  <col className="w-[16%]" />
                  <col className="w-[12%]" />
                  <col className="w-[8%]" />
                  <col className="w-[8%]" />
                  <col className="w-[10%]" />
                  <col className="w-[8%]" />
                  <col className="w-[8%]" />
                  <col className="w-[10%]" />
                  <col className="w-[10%]" />
                  <col className="w-[10%]" />
                </colgroup>
                <thead className="border-b border-gray-200 text-xs uppercase tracking-wide text-gray-500">
                  <tr>
                    <th className="pb-3 text-center font-semibold">Campaign</th>
                    <th className="pb-3 text-center font-semibold">Date</th>
                    <th className="pb-3 text-center font-semibold">Targeted</th>
                    <th className="pb-3 text-center font-semibold">Sent</th>
                    <th className="pb-3 text-center font-semibold">Delivered</th>
                    <th className="pb-3 text-center font-semibold">Read</th>
                    <th className="pb-3 text-center font-semibold">Failed</th>
                    <th className="pb-3 text-center font-semibold">Completed</th>
                    <th className="pb-3 text-center font-semibold">Success ratio</th>
                    <th className="pb-3 text-center font-semibold">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {recentCampaigns.map(c => (
                    <tr key={c.id}>
                      <td className="max-w-[220px] truncate py-4 pr-4 text-center font-semibold text-black">{c.name}</td>
                      <td className="whitespace-nowrap py-4 text-center text-gray-800">{new Date(c.createdAt).toLocaleDateString()}</td>
                      <td className="py-4 text-center font-semibold text-black">{fmtCompact(campaignTargeted(c))}</td>
                      <td className="py-4 text-center text-gray-800">{fmtCompact(c.stats.sent)}</td>
                      <td className="py-4 text-center text-gray-800">{fmtCompact(c.stats.delivered)}</td>
                      <td className="py-4 text-center text-gray-800">{fmtCompact(c.stats.read)}</td>
                      <td className="py-4 text-center font-semibold text-red-700">{fmtCompact(c.stats.failed)}</td>
                      <td className="py-4 text-center font-semibold text-black">{campaignCompletion(c)}</td>
                      <td className="py-4 text-center font-semibold text-black">{campaignSuccess(c)}</td>
                      <td className="py-4 text-center"><StatusPill status={c.status} large /></td>
                    </tr>
                  ))}
                </tbody>
                </table>
              </div>
            )}
          </div>
        </section>

        <section>
          <SectionHeading eyebrow="Live chat" title="Latest customer replies" href="/live-chat" />
          <div className="rounded-none border border-gray-200 bg-white p-5 shadow-sm">
            {conversationsLoading ? <div className="h-40 animate-pulse bg-gray-50" /> : recentConversations.length === 0 ? (
              <div className="flex min-h-40 items-center justify-center border border-dashed border-gray-200 text-sm text-gray-800">No conversation activity yet</div>
            ) : (
              <div className="grid gap-x-8 divide-y divide-gray-100 md:grid-cols-2 md:divide-y-0">
                {recentConversations.map(c => (
                  <div key={c.id} className="flex items-center gap-4 border-b border-gray-100 py-4">
                    <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-primary/10 text-base font-bold text-primary">{c.contactName.slice(0, 1).toUpperCase()}</div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <p className="truncate text-base font-semibold text-black">{c.contactName}</p>
                        {c.unread > 0 && <span className="bg-primary px-2.5 py-1 text-sm font-bold text-white">{c.unread}</span>}
                      </div>
                      <p className="mt-1 truncate text-base text-gray-800">{c.lastMessage || 'No message preview'}</p>
                      <p className="mt-1 text-sm font-medium text-gray-600">{formatConversationTime(c.lastMessageAt)}</p>
                    </div>
                    <a
                      href={`/live-chat?conversationId=${encodeURIComponent(c.id)}`}
                      aria-label={`Open chat with ${c.contactName}`}
                      className="flex h-9 w-9 shrink-0 items-center justify-center text-gray-900 transition-colors hover:bg-gray-100"
                    >
                      <ChevronRight className="h-6 w-6 stroke-[2.5]" />
                    </a>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        <section>
          <SectionHeading eyebrow="Automation workspace" title="Templates, campaigns and chatbots" />
          <div className="grid gap-4 lg:grid-cols-3">
            <ResourceCard
              title="Templates"
              total={templates.length}
              href="/manage-templates"
              details={[
                { label: 'Applied', value: approvedTemplates, tone: 'green' },
                { label: 'Pending', value: pendingTemplates, tone: 'amber' },
                { label: 'Failed', value: failedTemplates, tone: 'red' },
              ]}
            >
              {templatesLoading ? <div className="h-16 animate-pulse rounded-lg bg-gray-50" /> : recentTemplates.length === 0 ? <EmptyResource text="No templates created yet" href="/add-template" action="Add template" /> : recentTemplates.slice(0, 7).map(t => <ResourceRow key={t.id} name={t.name} meta={t.category || 'WhatsApp template'} status={t.status} />)}
            </ResourceCard>
            <ResourceCard
              title="Campaigns"
              total={campaigns.length}
              href="/campaigns-report"
              details={[
                { label: 'Running', value: runningCampaigns, tone: 'blue' },
                { label: 'Scheduled', value: scheduledCampaigns, tone: 'amber' },
                { label: 'Failed', value: failedCampaigns, tone: 'red' },
              ]}
            >
              {campaignsLoading ? <div className="h-16 animate-pulse rounded-lg bg-gray-50" /> : recentCampaigns.length === 0 ? <EmptyResource text="No campaigns created yet" href="/create-campaign" action="Create campaign" /> : recentCampaigns.slice(0, 7).map(c => <ResourceRow key={c.id} name={c.name} status={c.status} />)}
            </ResourceCard>
            <ResourceCard
              title="Chatbots"
              total={flows.length}
              href="/chatbot"
              details={[
                { label: 'Published', value: liveChatbots, tone: 'green' },
                { label: 'Draft', value: draftChatbots, tone: 'violet' },
                { label: 'Failed', value: failedChatbots, tone: 'red' },
              ]}
            >
              {flowsLoading ? <div className="h-16 animate-pulse rounded-lg bg-gray-50" /> : recentFlows.length === 0 ? <EmptyResource text="No chatbot flows created yet" href="/chatbot" action="Build a chatbot" /> : recentFlows.slice(0, 7).map(f => <ResourceRow key={f.id} name={f.name} status={f.status} />)}
            </ResourceCard>
          </div>
        </section>

        <section>
          <SectionHeading eyebrow="Automation analytics" title="Flow performance and responses" href="/chatbot" />
          <div className="rounded-none border border-gray-200 bg-white p-5 shadow-sm">
            {flowsLoading ? (
              <div className="h-32 animate-pulse bg-gray-50" />
            ) : flows.length === 0 ? (
              <div className="flex min-h-32 flex-col items-center justify-center border border-dashed border-gray-200 text-center">
                <p className="text-sm font-semibold text-gray-800">No chatbot flow data yet</p>
                <a href="/chatbot" className="mt-1 text-sm text-primary hover:underline">Build your first flow</a>
              </div>
            ) : (
              <>
                <div className="mb-5 grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-5">
                  <MetricCard label="Triggered" value={fmt(totalFlowTriggered)} detail="Flow starts" icon={Bot} hideIcon large tone="violet" />
                  <MetricCard label="Completed" value={fmt(totalFlowCompleted)} detail="Successful completions" icon={CheckCircle2} hideIcon large tone="green" />
                  <MetricCard label="Dropped" value={fmt(totalFlowDropped)} detail="Started but not completed" icon={CircleAlert} hideIcon large tone="amber" />
                  <MetricCard label="Responses" value={fmt(totalFlowCompleted)} detail="Stored flow responses" icon={MessageSquareReply} hideIcon large tone="blue" />
                  <MetricCard label="Completion rate" value={flowCompletionRate} detail="Completed of triggered" icon={Activity} hideIcon large tone="teal" />
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[760px] text-[15px]">
                    <thead className="border-b border-gray-100 text-xs uppercase tracking-wide text-gray-500">
                    <tr>
                      <th className="pb-3 text-left font-semibold">Flow</th>
                      <th className="pb-3 text-center font-semibold">Status</th>
                      <th className="pb-3 text-center font-semibold">Triggered</th>
                      <th className="pb-3 text-center font-semibold">Completed</th>
                      <th className="pb-3 text-center font-semibold">Dropped</th>
                      <th className="pb-3 text-center font-semibold">Responses</th>
                      <th className="pb-3 text-center font-semibold">Completion</th>
                    </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {flows.slice(0, 8).map(flow => {
                      const triggered = flow.analytics?.triggered ?? 0;
                      const completed = flow.analytics?.completed ?? 0;
                      const dropped = flow.analytics?.dropped ?? Math.max(0, triggered - completed);
                      const responses = flow.analytics?.responses ?? completed;
                      return (
                        <tr key={flow.id}>
                          <td className="max-w-[220px] truncate py-4 pr-3 font-semibold text-gray-800">{flow.name}</td>
                          <td className="py-4 text-center"><StatusPill status={flow.status} large /></td>
                          <td className="py-4 text-center text-gray-800">{fmtCompact(triggered)}</td>
                          <td className="py-4 text-center text-gray-800">{fmtCompact(completed)}</td>
                          <td className="py-4 text-center text-gray-800">{fmtCompact(dropped)}</td>
                          <td className="py-4 text-center text-gray-800">{fmtCompact(responses)}</td>
                          <td className="py-4 text-center font-semibold text-gray-800">{flow.analytics?.completionRate ?? (triggered > 0 ? Math.round((completed / triggered) * 100) : 0)}%</td>
                        </tr>
                      );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </section>

        <section>
          <SectionHeading eyebrow="Account usage" title="Today's WhatsApp usage" />
          <div className="rounded-none border border-gray-200 bg-white p-5 shadow-sm">
            {dailyUsageLoading ? (
              <div className="h-20 animate-pulse bg-gray-50" />
            ) : dailyUsageError ? (
              <p className="text-sm text-red-700">Unable to load today's WhatsApp usage.</p>
            ) : dailyUsage ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-end justify-between gap-3">
                  <div>
                    <p className="text-sm font-semibold text-gray-700">Unique contacts messaged today</p>
                    <p className="mt-1 text-3xl font-bold tracking-tight text-black">
                      {fmt(dailyUsage.usedUniqueContactsToday)}
                      {dailyUsage.limitStatus === 'LIMITED' && dailyUsage.metaLimit !== null
                        ? <span className="ml-2 text-base font-medium text-gray-500">/ {fmt(dailyUsage.metaLimit)}</span>
                        : null}
                    </p>
                  </div>
                  <div className="text-sm text-gray-600">
                    {dailyUsage.limitStatus === 'LIMITED' && dailyUsage.safetyCap !== null ? (
                      <span>Campaign safety pause at {fmt(dailyUsage.safetyCap)} contacts ({dailyUsage.safetyPercent}% of Meta limit)</span>
                    ) : dailyUsage.limitStatus === 'UNLIMITED' ? (
                      <span>WhatsApp messaging tier: Unlimited</span>
                    ) : (
                      <span>Meta messaging limit is currently unavailable</span>
                    )}
                  </div>
                </div>
                {dailyUsage.limitStatus === 'LIMITED' && dailyUsage.metaLimit ? (
                  <div
                    role="progressbar"
                    aria-label="Today's unique contacts compared with the Meta messaging limit"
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
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500">
                  <span>
                    {dailyUsage.limitStatus === 'LIMITED' && dailyUsage.remainingBeforePause !== null
                      ? `${fmt(dailyUsage.remainingBeforePause)} contacts until the safety pause`
                      : 'Usage is counted by unique contacts with a sent, delivered, or read message'}
                  </span>
                  <span>Daily reset: {formatUsageReset(dailyUsage.resetAt, dailyUsage.timezone)} ({dailyUsage.timezone})</span>
                </div>
                {dailyUsage.remainingBeforePause === 0 ? (
                  <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm font-medium text-amber-800">
                    Campaign sends are paused at the safety cap and will resume after the daily reset.
                  </p>
                ) : null}
              </div>
            ) : (
              <p className="text-sm text-gray-600">Connect WhatsApp to view today's messaging usage.</p>
            )}
          </div>
        </section>

        <section>
          <SectionHeading eyebrow="Account usage" title="Messaging health" />
          <div className="rounded-none border border-gray-200 bg-white p-5 shadow-sm">
            <div className="grid gap-5 sm:grid-cols-3">
              <HealthItem
                label="Delivery rate"
                value={deliveryRate}
                progress={stats?.totalSent ? (stats.totalDelivered / stats.totalSent) * 100 : 0}
                tone="green"
              />
              <HealthItem
                label="Read rate"
                value={readRate}
                progress={stats?.totalDelivered ? (stats.totalRead / stats.totalDelivered) * 100 : 0}
                tone="violet"
              />
              <HealthItem
                label="Failure rate"
                value={failureRate}
                progress={stats?.totalSent ? (stats.totalFailed / stats.totalSent) * 100 : 0}
                tone="red"
              />
            </div>
          </div>
        </section>

        {!isMetaDirect && <section>
          <SectionHeading eyebrow="Credits" title="Available balance" href="/wa-pay" />
          <div className="rounded-none border border-gray-200 bg-white p-5 shadow-sm">
            <div className="flex flex-col justify-between gap-5 border-b border-gray-200 pb-5 sm:flex-row sm:items-center">
              <div>
                <p className="text-sm font-semibold text-gray-800">Current balance</p>
                <p className="mt-2 text-4xl font-bold tracking-tight text-black">{fmt(billingData?.balance ?? user?.creditBalance ?? 0)}</p>
                <p className="mt-1 text-sm text-gray-800">credits available for outbound messaging</p>
              </div>
              <a href="/wa-pay" className="inline-flex w-fit rounded-full bg-green-500 px-5 py-2.5 text-sm font-semibold text-white hover:bg-green-600">Manage balance</a>
            </div>
            <div className="mt-5">
              <div className="mb-3 flex items-center justify-between">
                <h3 className="text-base font-bold text-black">Recent credit activity</h3>
                <span className="text-sm text-gray-600">Latest 10 transactions</span>
              </div>
              {billingLoading ? <div className="h-32 animate-pulse bg-gray-50" /> : creditTransactions.length === 0 ? (
                <div className="flex min-h-32 items-center justify-center border border-dashed border-gray-200 text-sm text-gray-800">No credit transactions yet</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[760px] text-[15px]">
                    <thead className="border-b border-gray-200 text-xs uppercase tracking-wide text-gray-500">
                      <tr>
                        <th className="pb-3 text-left font-semibold">Activity</th>
                        <th className="pb-3 text-left font-semibold">Description</th>
                        <th className="pb-3 text-center font-semibold">Credits</th>
                        <th className="pb-3 text-center font-semibold">Balance after</th>
                        <th className="pb-3 text-right font-semibold">Date and time</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {creditTransactions.slice(0, 10).map(transaction => {
                        const positive = transaction.amount >= 0;
                        return (
                          <tr key={transaction.id}>
                            <td className="py-4 font-semibold text-black">{creditTransactionLabel(transaction)}</td>
                            <td className="max-w-[300px] truncate py-4 text-gray-800">{transaction.description || 'Credit balance adjustment'}</td>
                            <td className={`py-4 text-center font-bold ${positive ? 'text-green-600' : 'text-red-600'}`}>
                              {positive ? '+' : ''}{fmtCompact(transaction.amount)}
                            </td>
                            <td className="py-4 text-center font-semibold text-black">{fmtCompact(transaction.balanceAfter)}</td>
                            <td className="whitespace-nowrap py-4 text-right text-sm text-gray-700">{formatConversationTime(transaction.createdAt)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </section>}
      </div>
    </div>
  );
}

function ResourceCard({ title, total, href, details, children }: {
  title: string;
  total: number;
  href: string;
  details: { label: string; value: number; tone: 'green' | 'blue' | 'violet' | 'amber' | 'red' }[];
  children: React.ReactNode;
}) {
  const colors = {
    green: 'text-green-600',
    blue: 'text-blue-600',
    violet: 'text-violet-600',
    amber: 'text-amber-600',
    red: 'text-red-600',
  };
  return (
    <div className="rounded-none border border-gray-200 bg-white p-5 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div><h3 className="text-base font-bold text-black">{title}</h3><p className="mt-0.5 text-sm text-gray-800">{fmt(total)} total</p></div>
        <a href={href} aria-label={`View ${title}`} className="text-gray-900 hover:text-primary"><ArrowRight className="h-5 w-5" /></a>
      </div>
      <div className="mt-5 grid grid-cols-3 divide-x divide-gray-200 border-y border-gray-100 py-4 text-center">
        {details.map(detail => (
          <div key={detail.label} className="flex w-full min-w-0 flex-col items-center px-2 text-center">
            <p className={`text-3xl font-bold leading-none ${colors[detail.tone]}`}>{fmtCompact(detail.value)}</p>
            <p className="mt-2 text-sm font-semibold text-gray-800">{detail.label}</p>
          </div>
        ))}
      </div>
      <div className="mt-3 space-y-1">{children}</div>
    </div>
  );
}

function ResourceRow({ name, meta, status }: { name: string; meta?: string; status: string }) {
  return <div className="flex items-center justify-between gap-3 border-t border-gray-100 py-3"><div className="min-w-0"><p className="truncate text-sm font-semibold text-black">{name}</p>{meta && <p className="mt-1 text-xs text-gray-800">{meta}</p>}</div><StatusPill status={status} large /></div>;
}

function EmptyResource({ text, href, action }: { text: string; href: string; action: string }) {
  return <div className="border-t border-dashed border-gray-200 py-4"><p className="text-[11px] text-gray-800">{text}</p><a href={href} className="mt-1 inline-block text-[11px] font-semibold text-primary hover:underline">{action} <ArrowRight className="inline h-3 w-3" /></a></div>;
}

function HealthItem({ label, value, progress, tone }: { label: string; value: string; progress: number; tone: 'green' | 'violet' | 'red' }) {
  const color = { green: 'bg-green-500', violet: 'bg-violet-500', red: 'bg-red-500' }[tone];
  return <div><div className="flex items-center justify-between text-sm"><span className="font-semibold text-gray-800">{label}</span><span className="text-xl font-bold text-black">{value}</span></div><div className="mt-3 h-2 overflow-hidden rounded-full bg-gray-100"><div className={`h-full rounded-full ${color}`} style={{ width: `${Math.min(100, Math.max(0, progress))}%` }} /></div></div>;
}