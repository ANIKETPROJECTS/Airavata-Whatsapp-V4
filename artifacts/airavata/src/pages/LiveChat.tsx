/**
 * Module 7: Live Chat — wired to real conversation & message data.
 * Polls for new messages every 5 seconds so incoming WhatsApp replies appear live.
 * Supports emoji picker and media attachments (image, document, video, audio).
 */

import { useState, useEffect, useRef, useCallback, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Search, MessageSquare,
  Send, CheckCheck, Loader2,
  FileText, Image, Film, Music, X, FileImage, Mic,
  UserRound, Phone, Mail, Tag, UsersRound, Save, ChevronDown, Plus, Megaphone,
  Check, Clock3, CircleAlert, Trash2,
} from 'lucide-react';
import { useLocation, useSearch } from 'wouter';
import { toast } from 'sonner';
import Picker from '@emoji-mart/react';
import data from '@emoji-mart/data';
import calendarFilterIcon from '@assets/calendar_(3)_1790920047278.png';
import happinessIcon from '@assets/happiness_1790885485484.png';
import chatIcon from '@assets/chat_(1)_1790885069320.png';
import letterIcon from '@assets/letter_1790885182957.png';
import paperclipIcon from '@assets/attach-paperclip-symbol_(1)_1790885236833.png';
import sendIcon from '@assets/send_(1)_1790885629920.png';
import profileIcon from '@assets/user_(1)_1790918538827.png';
import { api } from '@/lib/api';
import { canAccessSection, canPerformAction, useAuth } from '@/context/AuthContext';
import { Calendar as DatePicker } from '@/components/ui/calendar';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { DateRange } from 'react-day-picker';

// ── Types ─────────────────────────────────────────────────────────────────────

type ConversationTab = 'Sent' | 'Open' | 'Closed';
type ConversationTabState = 'SENT' | 'OPEN' | 'CLOSED' | 'OTHER';

interface Conversation {
  id: string;
  contactId: string;
  contactName: string;
  contactPhone: string;
  lastMessage: string;
  lastMessageAt: string;
  unread: number;
  status: string;
  windowOpen: boolean;
  tabState: ConversationTabState;
}

interface ConversationPage {
  conversations: Conversation[];
  total: number;
  tabCounts: { Sent: number; Open: number; Closed: number };
  nextCursor: { beforeAt: string; beforeId: string } | null;
}

interface Message {
  id: string;
  direction: 'INBOUND' | 'OUTBOUND';
  body: string;
  mediaType?: 'image' | 'video' | 'audio' | 'document';
  mediaId?: string | null;
  mediaUrl?: string | null;
  mediaFilename?: string;
  flowData?: Record<string, unknown> | null;
  flowId?: string | null;
  status: string;
  createdAt: string;
  sentAt?: string | null;
  deliveredAt?: string | null;
  readAt?: string | null;
  sentByName?: string | null;
  whatsappMessageId?: string | null;
  failureReason?: string | null;
  metaErrorCode?: number | null;
  metaErrorTitle?: string | null;
  metaErrorDetails?: string | null;
}

interface MessagePage {
  messages: Message[];
  nextCursor: { beforeAt: string; beforeId: string } | null;
}
interface AttachmentFile {
  file: File;
  previewUrl: string | null; // only for images
}

const MAX_IMAGE_FILE_SIZE_BYTES = 5 * 1024 * 1024;
const MAX_MEDIA_FILE_SIZE_BYTES = 16 * 1024 * 1024;

function sanitizeWhatsAppDiagnostic(value?: string | null) {
  if (!value?.trim()) return undefined;
  return value
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\bEA[A-Za-z0-9]{20,}\b/g, '[token redacted]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email redacted]')
    .replace(/\+?\d[\d\s().-]{7,}\d/g, '[phone redacted]')
    .slice(0, 500);
}

const getMediaFileLimitBytes = (file: File) =>
  file.type.toLowerCase().startsWith('image/')
    ? MAX_IMAGE_FILE_SIZE_BYTES
    : MAX_MEDIA_FILE_SIZE_BYTES;

const exceedsMediaFileLimit = (file: File) =>
  file.size > getMediaFileLimitBytes(file);

interface ProfileTag {
  id: string;
  name: string;
  color: string;
}

interface ProfileGroup {
  id: string;
  name: string;
  memberCount?: number;
}

interface ContactProfile {
  id: string;
  name: string;
  phone: string;
  email?: string | null;
  attributes?: Record<string, unknown>;
  status: string;
  chatState?: string;
  tags: ProfileTag[];
  group: ProfileGroup | null;
  groups?: ProfileGroup[];
}

interface ContactCampaign {
  id: string;
  name: string;
  templateName?: string | null;
  status: string;
  recipientStatus: string;
  sentAt?: string | null;
  deliveredAt?: string | null;
  readAt?: string | null;
  createdAt: string;
}

interface TemplateRecord {
  id: string;
  name: string;
  category: string;
  language: string;
  body: string;
  status: string;
}

interface CannedMessageRecord {
  id: string;
  name: string;
  message: string;
  type: string;
}

function extractTemplateVars(body: string): number[] {
  const matches = [...body.matchAll(/\{\{(\d+)\}\}/g)];
  return [...new Set(matches.map(match => parseInt(match[1]!, 10)))].sort((a, b) => a - b);
}

function fillTemplatePreview(body: string, values: string[]): string {
  return body.replace(/\{\{(\d+)\}\}/g, (_, index) => {
    const value = values[parseInt(index, 10) - 1];
    return value?.trim() ? value.trim() : `[Enter value ${index}]`;
  });
}

function ContactAvatar({ className = '' }: { className?: string }) {
  return (
    <div className={`flex shrink-0 items-center justify-center rounded-full border-2 border-[#3acd32] bg-white ${className}`}>
      <svg viewBox="0 0 24 24" className="h-[80%] w-[80%] fill-[#3acd32]" aria-hidden="true">
        <circle cx="12" cy="7" r="4.2" />
        <path d="M3.5 20.5c.4-4.5 3.7-7.4 8.5-7.4s8.1 2.9 8.5 7.4c-2.3 1.8-5.2 2.7-8.5 2.7s-6.2-.9-8.5-2.7Z" />
      </svg>
    </div>
  );
}

function LiveChatTemplateDialog({
  contactId,
  contactPhone,
  onClose,
  onSent,
}: {
  contactId: string;
  contactPhone: string;
  onClose: () => void;
  onSent: () => Promise<void>;
}) {
  const { data, isLoading } = useQuery<{ templates: TemplateRecord[] }>({
    queryKey: ['templates'],
    queryFn: () => api.get('/templates'),
  });
  const approvedTemplates = (data?.templates ?? []).filter(
    template => template.status.toUpperCase() === 'APPROVED',
  );
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [varValues, setVarValues] = useState<string[]>([]);
  const [otpCode, setOtpCode] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedTemplate = approvedTemplates.find(template => template.id === selectedTemplateId) ?? null;
  const isAuth = selectedTemplate?.category.toUpperCase() === 'AUTHENTICATION';
  const varIndices = selectedTemplate && !isAuth ? extractTemplateVars(selectedTemplate.body) : [];

  useEffect(() => {
    const nextTemplate = approvedTemplates[0];
    if (!selectedTemplateId && nextTemplate) {
      setSelectedTemplateId(nextTemplate.id);
    }
  }, [approvedTemplates, selectedTemplateId]);

  useEffect(() => {
    if (!selectedTemplate) {
      setVarValues([]);
      setOtpCode('');
      return;
    }
    setVarValues(varIndices.map(() => ''));
    setOtpCode(isAuth ? String(Math.floor(100000 + Math.random() * 900000)) : '');
    setError(null);
  }, [selectedTemplateId, isAuth, selectedTemplate, varIndices.length]);

  const handleTemplateChange = (templateId: string) => {
    setSelectedTemplateId(templateId);
    setError(null);
  };

  const handleSend = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedTemplate) {
      setError('Select an approved template to continue.');
      return;
    }
    if (isAuth) {
      if (!otpCode.trim()) {
        setError('Enter the OTP code to send.');
        return;
      }
    } else {
      for (let index = 0; index < varIndices.length; index++) {
        if (!varValues[index]?.trim()) {
          setError(`Fill in variable {{${varIndices[index]}}}.`);
          return;
        }
      }
    }

    setSending(true);
    setError(null);
    try {
      await api.post('/templates/send-test', {
        templateId: selectedTemplate.id,
        to: contactPhone,
        contactId,
        variables: isAuth ? [otpCode.trim()] : varValues.map(value => value.trim()),
      });
      await onSent();
      toast.success('Template message sent!');
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Template send failed. Please try again.');
    } finally {
      setSending(false);
    }
  };

  const preview = selectedTemplate
    ? isAuth
      ? `Your OTP code is ${otpCode.trim() || '______'}. Tap "Copy Code" to copy it.`
      : fillTemplatePreview(selectedTemplate.body, varValues)
    : '';

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-4"
        onClick={event => event.stopPropagation()}
      >
        <div className="flex justify-between items-start">
          <div>
            <h2 className="text-lg font-semibold text-gray-900">Send Template Message</h2>
            <p className="text-sm text-gray-500 mt-0.5">Re-engage this customer outside the 24-hour window.</p>
          </div>
          <button onClick={onClose} className="p-1 hover:bg-gray-100 rounded-lg" aria-label="Close">
            <X className="w-5 h-5 text-gray-500" />
          </button>
        </div>

        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">
            {error}
          </div>
        )}

        {isLoading ? (
          <div className="flex items-center justify-center py-10 text-gray-400">
            <Loader2 className="w-5 h-5 animate-spin" />
            <span className="ml-2 text-sm">Loading approved templates...</span>
          </div>
        ) : approvedTemplates.length === 0 ? (
          <div className="rounded-lg border border-orange-200 bg-orange-50 px-3 py-4 text-sm text-orange-800">
            No approved templates are available. Create and approve a template before sending.
          </div>
        ) : (
          <>
            <div className="space-y-1.5">
              <label className="text-sm font-medium text-gray-700" htmlFor="live-chat-template">
                Approved template
              </label>
              <select
                id="live-chat-template"
                value={selectedTemplateId}
                onChange={event => handleTemplateChange(event.target.value)}
                className="w-full px-3 py-2 border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
              >
                {approvedTemplates.map(template => (
                  <option key={template.id} value={template.id}>
                    {template.name} ({template.category})
                  </option>
                ))}
              </select>
            </div>

            {selectedTemplate && (
              <div className="bg-[#efeae2] rounded-lg p-3">
                <div className="bg-white rounded-lg p-3 shadow-sm text-sm text-gray-800 whitespace-pre-wrap">
                  {preview}
                </div>
              </div>
            )}

            <form onSubmit={handleSend} className="space-y-3">
              {isAuth && (
                <div className="space-y-1.5">
                  <label className="text-sm font-medium text-gray-700" htmlFor="live-chat-otp">
                    OTP / verification code
                  </label>
                  <input
                    id="live-chat-otp"
                    type="text"
                    value={otpCode}
                    onChange={event => setOtpCode(event.target.value)}
                    placeholder="e.g. 483921"
                    className="w-full px-3 py-2 border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary font-mono tracking-widest"
                  />
                </div>
              )}

              {!isAuth && varIndices.length > 0 && (
                <div className="space-y-2">
                  <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Fill in variables</p>
                  {varIndices.map((index, position) => (
                    <div key={index} className="flex items-center gap-2">
                      <span className="text-xs font-mono bg-gray-100 px-2 py-1 rounded shrink-0 text-gray-600">
                        Variable {index}
                      </span>
                      <input
                        type="text"
                        value={varValues[position] ?? ''}
                        onChange={event => {
                          const next = [...varValues];
                          next[position] = event.target.value;
                          setVarValues(next);
                          setError(null);
                        }}
                        placeholder={`Enter value for variable ${index}`}
                        className="flex-1 px-3 py-1.5 border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
                      />
                    </div>
                  ))}
                </div>
              )}

              <div className="space-y-1.5">
                <label className="text-sm font-medium text-gray-700" htmlFor="live-chat-recipient">
                  Recipient
                </label>
                <input
                  id="live-chat-recipient"
                  type="text"
                  value={contactPhone}
                  readOnly
                  className="w-full px-3 py-2 border rounded-lg text-sm bg-gray-50 text-gray-600 cursor-not-allowed"
                />
                <p className="text-xs text-gray-500">Locked to the current conversation contact.</p>
              </div>

              <div className="flex justify-end gap-3 pt-1">
                <button type="button" onClick={onClose} className="px-4 py-2 border rounded-lg text-sm font-medium text-gray-700 hover:bg-gray-50">
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={sending || !selectedTemplate}
                  className="flex items-center gap-2 px-4 py-2 bg-primary text-white text-sm font-medium rounded-lg hover:bg-primary/90 disabled:opacity-60"
                >
                  {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                  Send
                </button>
              </div>
            </form>
          </>
        )}
      </div>
    </div>
  );
}

// ── Media renderer ────────────────────────────────────────────────────────────

function MediaBubble({ mediaType, mediaId, mediaUrl, filename }: {
  mediaType: string;
  mediaId?: string | null;
  mediaUrl?: string | null;
  filename?: string;
}) {
  const [imagePreviewOpen, setImagePreviewOpen] = useState(false);
  const imageButtonRef = useRef<HTMLButtonElement>(null);
  const previewCloseButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!imagePreviewOpen) return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setImagePreviewOpen(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    previewCloseButtonRef.current?.focus();

    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', handleKeyDown);
      imageButtonRef.current?.focus();
    };
  }, [imagePreviewOpen]);

  // Prefer the authenticated Meta proxy for tenant media IDs; use a public source URL otherwise.
  const sourceUrl = mediaId
    ? `${import.meta.env.BASE_URL}api/media/proxy?mediaId=${encodeURIComponent(mediaId)}`
    : mediaUrl && /^https?:\/\//i.test(mediaUrl)
      ? mediaUrl
      : null;

  if (mediaType === 'image') {
    return sourceUrl ? (
      <>
        <button
          ref={imageButtonRef}
          type="button"
          onClick={() => setImagePreviewOpen(true)}
          aria-label={`Open image preview${filename ? `: ${filename}` : ''}`}
          className="block cursor-zoom-in border-0 bg-transparent p-0 text-left"
        >
          <img
            src={sourceUrl}
            alt={filename ?? 'image'}
            className="max-w-[260px] max-h-[260px] rounded-lg object-contain"
          />
        </button>
        {imagePreviewOpen && createPortal(
          <div
            className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/95 p-4"
            role="presentation"
            onClick={event => {
              if (event.target === event.currentTarget) setImagePreviewOpen(false);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={`Image preview${filename ? `: ${filename}` : ''}`}
              className="relative flex h-full w-full items-center justify-center"
              onClick={event => {
                if (event.target === event.currentTarget) setImagePreviewOpen(false);
              }}
            >
              <button
                ref={previewCloseButtonRef}
                type="button"
                onClick={() => setImagePreviewOpen(false)}
                aria-label="Close image preview"
                className="absolute right-2 top-2 z-10 flex h-11 w-11 items-center justify-center rounded-full bg-white/15 text-white shadow-lg transition-colors hover:bg-white/25 focus:outline-none focus:ring-2 focus:ring-white"
              >
                <X className="h-6 w-6" />
              </button>
              <img
                src={sourceUrl}
                alt={filename ?? 'image preview'}
                className="max-h-full max-w-full object-contain"
              />
            </div>
          </div>,
          document.body,
        )}
      </>
    ) : (
      <div className="flex items-center gap-2 px-1 py-0.5 text-gray-500">
        <Image className="w-5 h-5 shrink-0" />
        <span className="text-xs truncate max-w-[180px]">{filename ?? 'image'}</span>
      </div>
    );
  }

  if (mediaType === 'video') {
    return sourceUrl ? (
      <video
        src={sourceUrl}
        controls
        className="max-w-[280px] max-h-[200px] rounded-lg"
      />
    ) : (
      <div className="flex items-center gap-2 px-1 py-0.5 text-gray-500">
        <Film className="w-5 h-5 shrink-0" />
        <span className="text-xs truncate max-w-[180px]">{filename ?? 'video'}</span>
      </div>
    );
  }

  if (mediaType === 'audio') {
    return sourceUrl ? (
      <audio src={sourceUrl} controls className="max-w-[260px]" />
    ) : (
      <div className="flex items-center gap-2 px-1 py-0.5 text-gray-500">
        <Music className="w-5 h-5 shrink-0" />
        <span className="text-xs truncate max-w-[180px]">{filename ?? 'audio'}</span>
      </div>
    );
  }

  // document / fallback — show a download link when possible
  return (
    <div className="flex items-center gap-2 px-1 py-0.5">
      <FileText className="w-5 h-5 shrink-0 text-gray-500" />
      {sourceUrl ? (
        <a
          href={sourceUrl}
          download={filename ?? 'document'}
          target="_blank"
          rel="noreferrer"
          className="text-xs underline text-blue-600 truncate max-w-[180px]"
        >
          {filename ?? 'document'}
        </a>
      ) : (
        <span className="text-xs text-gray-500 truncate max-w-[180px]">{filename ?? mediaType}</span>
      )}
    </div>
  );
}

// ── Flow submission bubble ────────────────────────────────────────────────────

function FlowDataBubble({ data }: { data: Record<string, unknown> }) {
  // Skip internal Meta fields
  const SKIP = new Set(['flow_token', 'version', 'source']);
  const entries = Object.entries(data).filter(([k]) => !SKIP.has(k));

  function formatKey(k: string) {
    return k.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  }
  function formatVal(v: unknown): string {
    if (v === null || v === undefined) return '—';
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  }

  return (
    <div className="min-w-[200px]">
      <div className="flex items-center gap-1.5 mb-2">
        <span className="text-base">📋</span>
        <span className="text-xs font-semibold text-gray-700">Form submitted</span>
      </div>
      {entries.length === 0 ? (
        <p className="text-xs text-gray-400 italic">No fields captured</p>
      ) : (
        <div className="space-y-1.5">
          {entries.map(([k, v]) => (
            <div key={k} className="flex flex-col">
              <span className="text-[10px] font-medium text-gray-400 uppercase tracking-wide">{formatKey(k)}</span>
              <span className="text-sm text-gray-800 break-words">{formatVal(v)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ContactProfilePanel({
  contactId,
  contactPhone,
  lastActiveAt,
  windowOpen,
  conversationStatus,
  onClose,
}: {
  contactId: string;
  contactPhone: string;
  lastActiveAt: string;
  windowOpen: boolean;
  conversationStatus: string;
  onClose: () => void;
}) {
  const { user } = useAuth();
  const canEditContact = canPerformAction(user, 'live-chat', 'edit');
  const canEditGroupTags = canEditContact && canPerformAction(user, 'group', 'edit');
  const canCreateTags = canEditGroupTags && canPerformAction(user, 'group', 'create');
  const canReadGroupTags = canAccessSection(user, 'group');
  const qc = useQueryClient();
  const [draftName, setDraftName] = useState('');
  const [draftEmail, setDraftEmail] = useState('');
  const [draftAttributes, setDraftAttributes] = useState<Array<{ key: string; value: string }>>([]);
  const [draftTags, setDraftTags] = useState<string[]>([]);
  const [draftGroupIds, setDraftGroupIds] = useState<string[]>([]);
  const [newTagName, setNewTagName] = useState('');
  const [showNewTag, setShowNewTag] = useState(false);
  const [showDetails, setShowDetails] = useState(true);
  const [showCampaigns, setShowCampaigns] = useState(true);
  const [showTags, setShowTags] = useState(true);
  const [showGroups, setShowGroups] = useState(true);

  const { data: contactData, isLoading: contactLoading } = useQuery<{
    contacts: ContactProfile[];
  }>({
    queryKey: ['contact-profile', contactId],
    queryFn: () => api.get(`/contacts?search=${encodeURIComponent(contactPhone)}&limit=100`),
    enabled: Boolean(contactId && contactPhone),
  });

  const { data: tagsData } = useQuery<{ tags: ProfileTag[] }>({
    queryKey: ['tags'],
    queryFn: () => api.get('/tags'),
    enabled: canReadGroupTags,
  });

  const { data: groupsData } = useQuery<{ groups: ProfileGroup[] }>({
    queryKey: ['groups'],
    queryFn: () => api.get('/groups'),
    enabled: canReadGroupTags,
  });

  const { data: campaignData, isLoading: campaignsLoading } = useQuery<{
    campaigns: ContactCampaign[];
  }>({
    queryKey: ['contact-campaigns', contactId],
    queryFn: () => api.get(`/contacts/${contactId}/campaigns`),
    enabled: Boolean(contactId),
  });

  const contact = contactData?.contacts.find(item => item.id === contactId) ?? null;
  const tags = tagsData?.tags ?? [];
  const groups = groupsData?.groups ?? [];
  const campaigns = campaignData?.campaigns ?? [];

  useEffect(() => {
    if (!contact) return;
    setDraftName(contact.name);
    setDraftEmail(contact.email ?? '');
    setDraftAttributes(Object.entries(contact.attributes ?? {}).map(([key, value]) => ({
      key,
      value: typeof value === 'string' ? value : JSON.stringify(value),
    })));
    setDraftTags(contact.tags.map(tag => tag.id));
    setDraftGroupIds((contact.groups ?? (contact.group ? [contact.group] : [])).map(group => group.id));
  }, [contact?.id, contact?.name, contact?.email, contact?.attributes, contact?.group?.id, contact?.groups, contact?.tags]);

  const saveMutation = useMutation({
    mutationFn: () =>
      api.put(`/conversations/${contactId}/profile`, {
        name: draftName.trim(),
        email: draftEmail.trim(),
        attributes: Object.fromEntries(
          draftAttributes
            .map(attribute => [attribute.key.trim(), attribute.value.trim()] as const)
            .filter(([key]) => key),
        ),
        ...(canEditGroupTags ? { tags: draftTags, groupIds: draftGroupIds } : {}),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['contact-profile', contactId] });
      qc.invalidateQueries({ queryKey: ['contacts'] });
      qc.invalidateQueries({ queryKey: ['conversations'] });
      toast.success('Customer profile updated');
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const createTagMutation = useMutation({
    mutationFn: () => api.post<{ tag: ProfileTag }>('/tags', {
      name: newTagName.trim(),
      color: '#16a34a',
    }),
    onSuccess: (result) => {
      qc.invalidateQueries({ queryKey: ['tags'] });
      qc.invalidateQueries({ queryKey: ['manage-tags'] });
      setDraftTags(current => [...current, result.tag.id]);
      setNewTagName('');
      setShowNewTag(false);
      toast.success('Tag created and assigned');
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const toggleTag = (tagId: string) => {
    setDraftTags(current =>
      current.includes(tagId) ? current.filter(id => id !== tagId) : [...current, tagId],
    );
  };

  if (contactLoading) {
    return (
      <aside className="w-[clamp(22rem,29vw,28rem)] border-l bg-white shrink-0 flex flex-col min-h-0">
        <div className="px-4 py-3 border-b flex justify-end">
          <button
            type="button"
            onClick={onClose}
            aria-label="Close customer profile"
            title="Close customer profile"
            className="p-1.5 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="flex-1 flex items-center justify-center text-gray-400">
          <Loader2 className="w-5 h-5 animate-spin" />
        </div>
      </aside>
    );
  }

  if (!contact) {
    return (
      <aside className="w-[clamp(22rem,29vw,28rem)] border-l bg-white shrink-0 flex flex-col min-h-0">
        <div className="px-4 py-3 border-b flex justify-end">
          <button
            type="button"
            onClick={onClose}
            aria-label="Close customer profile"
            title="Close customer profile"
            className="p-1.5 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        <p className="p-5 text-sm text-gray-500">Customer profile is not available for this conversation.</p>
      </aside>
    );
  }

  const displayName = contact.name === contact.phone ? '' : contact.name;
  const formatLastActive = (iso: string) => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return 'Unknown';
    return date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  };
  const formatCampaignDate = (iso?: string | null) => {
    if (!iso) return 'Not available';
    const date = new Date(iso);
    return Number.isNaN(date.getTime())
      ? 'Not available'
      : date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  };
  const recipientStatus = (status: string) => {
    const normalized = status.toUpperCase();
    if (normalized === 'READ') return { label: 'Read', className: 'bg-green-100 text-green-700', icon: <Check className="w-3 h-3" /> };
    if (normalized === 'DELIVERED') return { label: 'Delivered', className: 'bg-blue-100 text-blue-700', icon: <Check className="w-3 h-3" /> };
    if (normalized === 'FAILED') return { label: 'Failed', className: 'bg-red-100 text-red-700', icon: <CircleAlert className="w-3 h-3" /> };
    if (normalized === 'SENT') return { label: 'Sent', className: 'bg-indigo-100 text-indigo-700', icon: <Check className="w-3 h-3" /> };
    return { label: 'Not read', className: 'bg-gray-100 text-gray-600', icon: <Clock3 className="w-3 h-3" /> };
  };

  return (
    <aside className="w-[clamp(22rem,29vw,28rem)] border-l bg-white shrink-0 flex flex-col min-h-0">
      <div className="px-5 py-4 border-b flex items-center justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-gray-400">Chat profile</p>
          <h3 className="text-base font-semibold text-gray-900 mt-0.5">Customer details</h3>
        </div>
         <div className="flex items-center gap-1">
           <UserRound className="w-5 h-5 text-primary" />
           <button
             type="button"
             onClick={onClose}
             aria-label="Close customer profile"
             title="Close customer profile"
             className="p-1.5 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors"
           >
             <X className="w-5 h-5" />
           </button>
         </div>
      </div>

      <div className="flex-1 overflow-y-auto">
        <div className="px-5 py-5 bg-white border-b text-center">
          <div className="w-16 h-16 mx-auto rounded-full border border-primary/25 bg-white text-primary flex items-center justify-center text-2xl font-bold">
            {contact.name.charAt(0).toUpperCase()}
          </div>
          <h4 className="mt-3 font-semibold text-gray-900 truncate">{displayName || 'Unnamed contact'}</h4>
          <p className="mt-1 text-xs text-gray-500 flex items-center justify-center gap-1">
            <Phone className="w-3 h-3" /> {contact.phone}
          </p>
          <span className={`inline-flex mt-3 px-2 py-1 rounded-full text-xs font-medium ${
            contact.status === 'blocked' ? 'bg-red-100 text-red-700' : 'bg-green-100 text-green-700'
          }`}>
            {contact.status === 'blocked' ? 'Blocked' : 'Active customer'}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-3 px-5 py-4 border-b">
          <div>
            <p className="text-xs uppercase tracking-wide text-gray-400">Last active</p>
            <p className="text-xs font-medium text-gray-700 mt-1">{formatLastActive(lastActiveAt)}</p>
          </div>
          <div>
            <p className="text-xs uppercase tracking-wide text-gray-400">Conversation</p>
            <p className="text-xs font-medium text-gray-700 mt-1">{conversationStatus}</p>
          </div>
          <div>
            <p className="text-xs uppercase tracking-wide text-gray-400">Session window</p>
            <p className={`text-xs font-medium mt-1 ${windowOpen ? 'text-green-600' : 'text-orange-600'}`}>
              {windowOpen ? 'Open' : 'Closed'}
            </p>
          </div>
          <div>
            <p className="text-xs uppercase tracking-wide text-gray-400">Tags</p>
            <p className="text-xs font-medium text-gray-700 mt-1">{draftTags.length}</p>
          </div>
        </div>

        <div className="border-b">
          <button
            onClick={() => setShowDetails(value => !value)}
            className="w-full px-5 py-3 flex items-center justify-between text-left hover:bg-gray-50"
          >
            <span className="text-sm font-semibold text-gray-800">Attributes</span>
            <ChevronDown className={`w-4 h-4 text-gray-400 transition-transform ${showDetails ? 'rotate-180' : ''}`} />
          </button>
          {showDetails && (
            <div className="px-5 pb-4 space-y-3">
              <label className="block">
                <span className="text-xs font-medium text-gray-500">Name</span>
                <input
                  value={draftName}
                  onChange={event => setDraftName(event.target.value)}
                  readOnly={!canEditContact}
                  placeholder="Add customer name"
                  className="mt-1 w-full px-3 py-2 text-sm border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                />
              </label>
              <label className="block">
                <span className="text-xs font-medium text-gray-500 flex items-center gap-1">
                  <Mail className="w-3 h-3" /> Email
                </span>
                <input
                  type="email"
                  value={draftEmail}
                  onChange={event => setDraftEmail(event.target.value)}
                  readOnly={!canEditContact}
                  placeholder="Add an email address"
                  className="mt-1 w-full px-3 py-2 text-sm border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                />
              </label>
              <div className="pt-1">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-medium text-gray-500">Custom attributes</span>
                  {canEditContact && <button
                    type="button"
                    onClick={() => setDraftAttributes(current => [...current, { key: '', value: '' }])}
                    className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:text-primary/80"
                  >
                    <Plus className="w-3 h-3" /> Add attribute
                  </button>}
                </div>
                {draftAttributes.length === 0 ? (
                  <p className="text-xs text-gray-400">Add details such as company, city, plan, or birthday.</p>
                ) : (
                  <div className="space-y-2">
                    {draftAttributes.map((attribute, index) => (
                      <div key={`${index}-${attribute.key}`} className="flex items-center gap-1.5">
                        <input
                          value={attribute.key}
                          onChange={event => setDraftAttributes(current => current.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, key: event.target.value } : item,
                          ))}
                          readOnly={!canEditContact}
                          placeholder="Attribute name"
                          className="min-w-0 w-[42%] px-2.5 py-2 text-xs border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                        />
                        <input
                          value={attribute.value}
                          onChange={event => setDraftAttributes(current => current.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, value: event.target.value } : item,
                          ))}
                          readOnly={!canEditContact}
                          placeholder="Value"
                          className="min-w-0 flex-1 px-2.5 py-2 text-xs border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                        />
                        {canEditContact && <button
                          type="button"
                          onClick={() => setDraftAttributes(current => current.filter((_, itemIndex) => itemIndex !== index))}
                          className="p-1.5 text-gray-400 hover:text-red-500"
                          title="Remove attribute"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="border-b">
          <button
            onClick={() => setShowCampaigns(value => !value)}
            className="w-full px-5 py-3 flex items-center justify-between text-left hover:bg-gray-50"
          >
            <span className="text-sm font-semibold text-gray-800 flex items-center gap-2">
              <Megaphone className="w-4 h-4 text-gray-400" /> Campaigns
              {campaigns.length > 0 && (
                <span className="text-xs rounded-full bg-primary/10 text-primary px-1.5 py-0.5">{campaigns.length}</span>
              )}
            </span>
            <ChevronDown className={`w-4 h-4 text-gray-400 transition-transform ${showCampaigns ? 'rotate-180' : ''}`} />
          </button>
          {showCampaigns && (
            <div className="px-5 pb-4">
              {campaignsLoading ? (
                <div className="flex justify-center py-3"><Loader2 className="w-4 h-4 animate-spin text-gray-400" /></div>
              ) : campaigns.length === 0 ? (
                <p className="text-xs text-gray-400 py-1">No campaigns have run for this contact.</p>
              ) : (
                <div>
                  {campaigns.map(campaign => {
                    const status = recipientStatus(campaign.recipientStatus);
                    return (
                      <div key={campaign.id} className="border-b border-gray-100 py-3 first:pt-0 last:border-0">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-xs font-semibold text-gray-800 truncate">{campaign.name}</p>
                            {campaign.templateName && (
                              <p className="text-xs text-gray-400 truncate mt-0.5">{campaign.templateName}</p>
                            )}
                          </div>
                          <span className={`shrink-0 inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-xs font-medium ${status.className}`}>
                            {status.icon}{status.label}
                          </span>
                        </div>
                        <p className="text-xs text-gray-400 mt-2">
                          Campaign: {campaign.status.toLowerCase()} · Last update: {formatCampaignDate(campaign.readAt ?? campaign.deliveredAt ?? campaign.sentAt ?? campaign.createdAt)}
                        </p>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="border-b">
          <button
            onClick={() => setShowTags(value => !value)}
            className="w-full px-5 py-3 flex items-center justify-between text-left hover:bg-gray-50"
          >
            <span className="text-sm font-semibold text-gray-800 flex items-center gap-2">
              <Tag className="w-4 h-4 text-gray-400" /> Tags
            </span>
            <ChevronDown className={`w-4 h-4 text-gray-400 transition-transform ${showTags ? 'rotate-180' : ''}`} />
          </button>
          {showTags && (
            <div className="px-5 pb-4">
              {!canEditGroupTags && (
                <p className="mb-3 text-xs text-gray-500">
                  {contact.tags.map(tag => tag.name).join(', ') || 'No tags assigned'}
                </p>
              )}
              {canEditGroupTags && <>
              <div className="flex flex-wrap gap-1.5 mb-3">
                {draftTags.length === 0 ? (
                  <span className="text-xs text-gray-400">No tags added</span>
                ) : (
                  draftTags.map(tagId => {
                    const tag = tags.find(item => item.id === tagId);
                    if (!tag) return null;
                    return (
                      <button
                        key={tag.id}
                        onClick={() => toggleTag(tag.id)}
                        disabled={!canEditContact}
                        className="px-2 py-1 rounded-full text-xs font-medium"
                        style={{ backgroundColor: `${tag.color}20`, color: tag.color }}
                        title="Remove tag"
                      >
                        {tag.name} ×
                      </button>
                    );
                  })
                )}
              </div>
              {canCreateTags && showNewTag && (
                <div className="flex gap-2 mb-3">
                  <input
                    value={newTagName}
                    onChange={event => setNewTagName(event.target.value)}
                    placeholder="New tag name"
                    autoFocus
                    className="min-w-0 flex-1 px-2.5 py-1.5 text-xs border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                    onKeyDown={event => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        if (newTagName.trim()) createTagMutation.mutate();
                      }
                    }}
                  />
                  <button
                    onClick={() => {
                      if (newTagName.trim()) createTagMutation.mutate();
                    }}
                    disabled={createTagMutation.isPending || !newTagName.trim()}
                    className="px-2.5 py-1.5 rounded-lg bg-primary text-white text-xs disabled:opacity-50"
                  >
                    {createTagMutation.isPending ? <Loader2 className="w-3 h-3 animate-spin" /> : 'Add'}
                  </button>
                </div>
              )}
              {canCreateTags && <button
                onClick={() => setShowNewTag(value => !value)}
                className="mb-3 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                <Plus className="w-3 h-3" /> Create tag
              </button>}
              {tags.length > 0 ? (
                <div className="max-h-28 overflow-y-auto space-y-1">
                  {tags.map(tag => (
                    <label key={tag.id} className="flex items-center gap-2 text-xs text-gray-600 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={draftTags.includes(tag.id)}
                        onChange={() => toggleTag(tag.id)}
                        disabled={!canEditContact}
                        className="rounded border-gray-300 text-primary focus:ring-primary"
                      />
                      <span className="w-2 h-2 rounded-full" style={{ backgroundColor: tag.color }} />
                      {tag.name}
                    </label>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-gray-400">Create tags from Contacts to organize customers.</p>
              )}
              </>}
            </div>
          )}
        </div>

        <div className="border-b">
          <button
            onClick={() => setShowGroups(value => !value)}
            className="w-full px-5 py-3 flex items-center justify-between text-left hover:bg-gray-50"
          >
            <span className="text-sm font-semibold text-gray-800 flex items-center gap-2">
              <UsersRound className="w-4 h-4 text-gray-400" /> Group
            </span>
            <ChevronDown className={`w-4 h-4 text-gray-400 transition-transform ${showGroups ? 'rotate-180' : ''}`} />
          </button>
          {showGroups && (
            <div className="px-5 pb-4">
              {!canEditGroupTags ? (
                <p className="text-xs text-gray-500">
                  {(contact.groups ?? (contact.group ? [contact.group] : [])).map(group => group.name).join(', ') || 'No groups assigned'}
                </p>
              ) : groups.length > 0 ? (
                <div className="max-h-36 overflow-y-auto space-y-1.5">
                  {groups.map(group => (
                    <label key={group.id} className="flex items-center gap-2 text-xs text-gray-600 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={draftGroupIds.includes(group.id)}
                        onChange={() => setDraftGroupIds(current =>
                          current.includes(group.id)
                            ? current.filter(id => id !== group.id)
                            : [...current, group.id],
                        )}
                        disabled={!canEditContact}
                        className="rounded border-gray-300 text-primary focus:ring-primary"
                      />
                      <span className="flex-1">{group.name}</span>
                      {group.memberCount !== undefined && (
                        <span className="text-xs text-gray-400">{group.memberCount}</span>
                      )}
                    </label>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-gray-400">Create groups from Contacts to organize customers.</p>
              )}
              {draftGroupIds.length > 0 && (
                <p className="text-xs text-gray-400 mt-2">{draftGroupIds.length} group(s) assigned</p>
              )}
            </div>
          )}
        </div>
      </div>

      {canEditContact && <div className="p-4 border-t bg-white">
        <button
          onClick={() => saveMutation.mutate()}
          disabled={saveMutation.isPending || !draftName.trim()}
          className="w-full flex items-center justify-center gap-2 px-3 py-2 bg-primary text-white text-sm font-medium rounded-lg hover:bg-primary/90 disabled:opacity-60"
        >
          {saveMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          Save profile
        </button>
      </div>}
    </aside>
  );
}

// ── Main Component ────────────────────────────────────────────────────────────

export default function LiveChat() {
  const qc = useQueryClient();
  const { user } = useAuth();
  const canSendMessages = canPerformAction(user, 'live-chat', 'send');
  const canUploadMedia = canPerformAction(user, 'live-chat', 'upload');
  const canDeleteConversations = canPerformAction(user, 'live-chat', 'delete');
  const canReadTemplates = canPerformAction(user, 'manage-templates', 'read');
  const [, setLocation] = useLocation();
  const searchParams = useSearch();
  const requestedConversationId = new URLSearchParams(searchParams).get('conversationId');
  const [activeTab, setActiveTab] = useState<ConversationTab>('Sent');
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [activeConversation, setActiveConversation] = useState<Conversation | null>(null);
  const [messageInput, setMessageInput] = useState('');
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [chatDateRange, setChatDateRange] = useState<DateRange>();
  const [showDateFilter, setShowDateFilter] = useState(false);
  const [dateDraftRange, setDateDraftRange] = useState<DateRange>();
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [showAttachMenu, setShowAttachMenu] = useState(false);
  const [showTemplateDialog, setShowTemplateDialog] = useState(false);
  const [showCannedMessages, setShowCannedMessages] = useState(false);
  const [cannedSearch, setCannedSearch] = useState('');
  const [selectedConversationIds, setSelectedConversationIds] = useState<Set<string>>(new Set());
  const [attachment, setAttachment] = useState<AttachmentFile | null>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const activeConvIdRef = useRef(activeConvId);
  activeConvIdRef.current = activeConvId;
  const initialPositionedConversationRef = useRef<string | null>(null);
  const previousRenderedMessagesRef = useRef<{ conversationId: string | null; count: number; latestId: string | null }>({
    conversationId: null,
    count: 0,
    latestId: null,
  });
  const shouldStickToBottomRef = useRef(true);
  const loadingOlderMessagesRef = useRef(false);
  const pendingOlderScrollRestoreRef = useRef<{
    conversationId: string;
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const emojiPickerRef = useRef<HTMLDivElement>(null);
  const cannedMessagesRef = useRef<HTMLDivElement>(null);
  const attachMenuRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  // Close pickers when clicking outside
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (emojiPickerRef.current && !emojiPickerRef.current.contains(e.target as Node)) {
        setShowEmojiPicker(false);
      }
      if (attachMenuRef.current && !attachMenuRef.current.contains(e.target as Node)) {
        setShowAttachMenu(false);
      }
      if (cannedMessagesRef.current && !cannedMessagesRef.current.contains(e.target as Node)) {
        setShowCannedMessages(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const { data: cannedData, isLoading: cannedLoading } = useQuery<{ messages: CannedMessageRecord[] }>({
    queryKey: ['canned-messages'],
    queryFn: () => api.get('/canned-messages'),
  });
  const cannedMessages = (cannedData?.messages ?? [])
    .filter(template => {
      const term = cannedSearch.trim().toLowerCase();
      return !term || template.name.toLowerCase().includes(term) || template.message.toLowerCase().includes(term);
    });

  // ── Conversations list (50 per cursor page; refreshes the loaded pages) ──
  const dateFrom = chatDateRange?.from
    ? (() => {
        const date = new Date(chatDateRange.from);
        date.setHours(0, 0, 0, 0);
        return date.toISOString();
      })()
    : '';
  const dateTo = chatDateRange?.to
    ? (() => {
        const date = new Date(chatDateRange.to);
        date.setHours(23, 59, 59, 999);
        return date.toISOString();
      })()
    : '';
  const [extraConversationPages, setExtraConversationPages] = useState<ConversationPage[]>([]);
  const [loadingConversationPage, setLoadingConversationPage] = useState(false);
  useEffect(() => {
    setExtraConversationPages([]);
  }, [activeTab, debouncedSearch, dateFrom, dateTo]);
  const conversationParams = new URLSearchParams({
    limit: '50',
    tab: activeTab.toUpperCase(),
    ...(debouncedSearch ? { search: debouncedSearch } : {}),
    ...(dateFrom ? { from: dateFrom } : {}), ...(dateTo ? { to: dateTo } : {}),
  });
  const firstConversationPage = useQuery<ConversationPage>({
    queryKey: ['conversations', activeTab, debouncedSearch, dateFrom, dateTo],
    queryFn: () => api.get(`/conversations?${conversationParams}`),
    refetchInterval: 30_000,
  });
  const requestedConversationQuery = useQuery<ConversationPage>({
    queryKey: ['conversation-direct', requestedConversationId],
    queryFn: () => api.get(`/conversations?limit=1&contactId=${encodeURIComponent(requestedConversationId!)}`),
    enabled: Boolean(requestedConversationId),
  });
  const conversationPages = firstConversationPage.data ? [firstConversationPage.data, ...extraConversationPages] : [];
  const nextConversationCursor = conversationPages.at(-1)?.nextCursor;
  const pageIdentity = conversationParams.toString();
  const pageIdentityRef = useRef(pageIdentity);
  pageIdentityRef.current = pageIdentity;
  const conversationsQuery = {
    isLoading: firstConversationPage.isLoading,
    isFetchingNextPage: loadingConversationPage,
    hasNextPage: Boolean(nextConversationCursor),
    fetchNextPage: async () => {
      if (!nextConversationCursor || loadingConversationPage) return;
      setLoadingConversationPage(true);
      const identity = pageIdentity;
      try {
        const params = new URLSearchParams(conversationParams);
        params.set('beforeAt', nextConversationCursor.beforeAt);
        params.set('beforeId', nextConversationCursor.beforeId);
        const page = await api.get<ConversationPage>(`/conversations?${params}`);
        if (pageIdentityRef.current === identity) setExtraConversationPages(current => [...current, page]);
      } catch (err) { toast.error(err instanceof Error ? err.message : 'Unable to load conversations'); }
      finally { setLoadingConversationPage(false); }
    },
  };
  // Keep the fresh first-page version when a contact also occurs in an older page.
  const seenConversations = new Set<string>();
  const conversations = [
    ...(requestedConversationQuery.data?.conversations ?? []),
    ...conversationPages.flatMap(page => page.conversations),
  ].filter(c => {
    if (seenConversations.has(c.id)) return false;
    seenConversations.add(c.id);
    return true;
  });
  const activeConv = conversations.find(c => c.id === activeConvId) ??
    (activeConversation?.id === activeConvId ? activeConversation : null);
  const tabCounts = conversationPages[0]?.tabCounts ?? { Sent: 0, Open: 0, Closed: 0 };
  const conversationTotal = conversationPages[0]?.total ?? 0;
  const deleteConversationsMutation = useMutation({
    mutationFn: (contactIds: string[]) =>
      api.post('/conversations/bulk-delete', { contactIds }) as Promise<{ deleted: number }>,
    onSuccess: async (result) => {
      setSelectedConversationIds(new Set());
      setActiveConvId(null);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['conversations'] }),
        qc.invalidateQueries({ queryKey: ['messages'] }),
      ]);
      toast.success(`Removed ${result.deleted} conversation${result.deleted === 1 ? '' : 's'} from Live Chat`);
    },
    onError: (err: Error) => toast.error(err.message),
  });

  // Open a shortcut target once, then clear the query so normal tabs can take over.
  useEffect(() => {
    if (requestedConversationId) {
      const requestedConversation = conversations.find(c => c.id === requestedConversationId);
      if (!requestedConversation) return;
      setActiveConvId(requestedConversation.id);
      setActiveConversation(requestedConversation);
      const tab = requestedConversation.tabState === 'SENT'
        ? 'Sent'
        : requestedConversation.tabState === 'CLOSED'
          ? 'Closed'
          : 'Open';
      setActiveTab(tab);
      setLocation('/live-chat', { replace: true });
    } else if (!activeConvId && conversations.length > 0) {
      setActiveConvId(conversations[0]!.id);
      setActiveConversation(conversations[0]!);
    } else if (activeConvId) {
      const refreshed = conversations.find(c => c.id === activeConvId);
      if (refreshed) setActiveConversation(refreshed);
    }
  }, [conversations, activeConvId, requestedConversationId, setLocation]);

  // ── Messages for active conversation (poll every 5s) ─────────────────────

  const [olderMessages, setOlderMessages] = useState<Message[]>([]);
  const [olderCursor, setOlderCursor] = useState<{ beforeAt: string; beforeId: string } | null>(null);
  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const { data: msgsData, isLoading: msgsLoading } = useQuery<MessagePage>({
    queryKey: ['messages', activeConvId],
    queryFn: () => api.get(`/conversations/${activeConvId}/messages?limit=50`),
    enabled: !!activeConvId,
    refetchInterval: 10_000,
  });

  const messages = msgsData?.messages ?? [];
  const latestMessageId = messages[messages.length - 1]?.id;
  const displayMessages = [...olderMessages, ...messages];
  const loggedMessageFailures = useRef(new Set<string>());

  useEffect(() => {
    for (const message of messages) {
      if (message.direction !== 'OUTBOUND' || message.status.toUpperCase() !== 'FAILED') continue;
      const diagnosticKey = [
        activeConvId ?? '',
        message.id,
        message.metaErrorCode ?? '',
        message.metaErrorTitle ?? message.failureReason ?? '',
        message.metaErrorDetails ?? '',
      ].join(':');
      if (loggedMessageFailures.current.has(diagnosticKey)) continue;
      loggedMessageFailures.current.add(diagnosticKey);
      console.error('[WhatsApp delivery failure]', {
        source: 'live-chat',
        messageId: message.whatsappMessageId ?? message.id,
        status: message.status,
        occurredAt: message.createdAt,
        ...(message.metaErrorCode != null ? { metaErrorCode: message.metaErrorCode } : {}),
        ...(sanitizeWhatsAppDiagnostic(message.metaErrorTitle ?? message.failureReason)
          ? { metaErrorTitle: sanitizeWhatsAppDiagnostic(message.metaErrorTitle ?? message.failureReason) }
          : {}),
        ...(sanitizeWhatsAppDiagnostic(message.metaErrorDetails)
          ? { metaErrorDetails: sanitizeWhatsAppDiagnostic(message.metaErrorDetails) }
          : {}),
      });
    }
  }, [activeConvId, messages]);

  useLayoutEffect(() => {
    setOlderMessages([]);
    setOlderCursor(null);
    setHasOlderMessages(false);
    pendingOlderScrollRestoreRef.current = null;
  }, [activeConvId]);

  useEffect(() => {
    setOlderCursor(msgsData?.nextCursor ?? null);
    setHasOlderMessages(Boolean(msgsData?.nextCursor));
  }, [activeConvId, msgsData?.nextCursor?.beforeAt, msgsData?.nextCursor?.beforeId]);

  const loadOlderMessages = async () => {
    if (!activeConvId || !olderCursor || loadingOlderMessagesRef.current) return;
    const conversationId = activeConvId;
    const scrollContainer = messagesContainerRef.current;
    const previousScrollHeight = scrollContainer?.scrollHeight ?? 0;
    const previousScrollTop = scrollContainer?.scrollTop ?? 0;
    loadingOlderMessagesRef.current = true;
    setLoadingOlderMessages(true);
    try {
      const params = new URLSearchParams({
        limit: '50',
        beforeAt: olderCursor.beforeAt,
        beforeId: olderCursor.beforeId,
      });
      const page = await api.get<MessagePage>(`/conversations/${conversationId}/messages?${params}`);
      if (activeConvIdRef.current !== conversationId) return;
      pendingOlderScrollRestoreRef.current = {
        conversationId,
        scrollHeight: previousScrollHeight,
        scrollTop: previousScrollTop,
      };
      setOlderMessages(current => [...page.messages, ...current]);
      setOlderCursor(page.nextCursor);
      setHasOlderMessages(Boolean(page.nextCursor));
    } catch (error) {
      if (activeConvIdRef.current === conversationId) {
        toast.error(error instanceof Error ? error.message : 'Unable to load older messages');
      }
    } finally {
      loadingOlderMessagesRef.current = false;
      setLoadingOlderMessages(false);
    }
  };

  // Keep the viewport anchored when older pages are prepended.
  useLayoutEffect(() => {
    const pendingRestore = pendingOlderScrollRestoreRef.current;
    const container = messagesContainerRef.current;
    if (!pendingRestore || !container) return;
    if (pendingRestore.conversationId !== activeConvId) {
      pendingOlderScrollRestoreRef.current = null;
      return;
    }
    container.scrollTop =
      pendingRestore.scrollTop + (container.scrollHeight - pendingRestore.scrollHeight);
    pendingOlderScrollRestoreRef.current = null;
  }, [activeConvId, olderMessages]);

  // Jump to the newest message before the first paint; only follow new messages
  // when the user is already at the bottom of the chat.
  useLayoutEffect(() => {
    const container = messagesContainerRef.current;
    if (!container || !activeConvId || msgsLoading) return;

    const previous = previousRenderedMessagesRef.current;
    const latestId = messages[messages.length - 1]?.id ?? null;
    const isNewConversation = initialPositionedConversationRef.current !== activeConvId;

    if (isNewConversation) {
      initialPositionedConversationRef.current = activeConvId;
      shouldStickToBottomRef.current = true;
      container.scrollTop = container.scrollHeight;
    } else {
      const newestMessageChanged =
        previous.conversationId === activeConvId &&
        (previous.count !== messages.length || previous.latestId !== latestId);
      if (newestMessageChanged && shouldStickToBottomRef.current) {
        container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
      }
    }

    previousRenderedMessagesRef.current = {
      conversationId: activeConvId,
      count: messages.length,
      latestId,
    };
  }, [activeConvId, latestMessageId, messages.length, msgsLoading]);

  const handleMessagesScroll = () => {
    const container = messagesContainerRef.current;
    if (!container) return;
    const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    shouldStickToBottomRef.current = distanceFromBottom < 96;
    if (container.scrollTop <= 80 && hasOlderMessages) {
      void loadOlderMessages();
    }
  };

  // Opening a chat marks the inbound messages currently visible in it as read.
  // The latest-message dependency also keeps an actively viewed chat read when
  // a new WhatsApp message arrives during polling.
  useEffect(() => {
    if (!activeConvId) return;
    api.post(`/conversations/${activeConvId}/read`)
      .then(() => qc.invalidateQueries({ queryKey: ['conversations'] }))
      .catch(() => {
        // A transient refresh failure should not interrupt the chat UI.
      });
  }, [activeConvId, latestMessageId, qc]);

  // ── Send text message mutation ────────────────────────────────────────────

  const sendMutation = useMutation({
    mutationFn: (body: string) =>
      api.post(`/conversations/${activeConvId}/messages`, { body }),
    onSuccess: () => {
      setMessageInput('');
      qc.invalidateQueries({ queryKey: ['messages', activeConvId] });
      qc.invalidateQueries({ queryKey: ['conversations'] });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  // ── Send media mutation ───────────────────────────────────────────────────

  const sendMediaMutation = useMutation({
    mutationFn: async ({ file, caption }: { file: File; caption: string }) => {
      const form = new FormData();
      form.append('file', file);
      if (caption) form.append('caption', caption);

      const res = await fetch(`${import.meta.env.BASE_URL}api/conversations/${activeConvId}/media`, {
        method: 'POST',
        credentials: 'include',
        body: form,
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({ error: 'Upload failed' }))) as { error?: string };
        throw new Error(err.error ?? 'Upload failed');
      }
      return res.json();
    },
    onSuccess: () => {
      setMessageInput('');
      setAttachment(prev => {
        if (prev?.previewUrl) URL.revokeObjectURL(prev.previewUrl);
        return null;
      });
      qc.invalidateQueries({ queryKey: ['messages', activeConvId] });
      qc.invalidateQueries({ queryKey: ['conversations'] });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const isPending = sendMutation.isPending || sendMediaMutation.isPending;

  const handleTemplateSent = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ['messages', activeConvId] }),
      qc.invalidateQueries({ queryKey: ['conversations'] }),
    ]);
  };

  // ── Handlers ──────────────────────────────────────────────────────────────

  const handleSend = useCallback(() => {
    if (isPending || !activeConvId) return;
    if (attachment) {
      if (exceedsMediaFileLimit(attachment.file)) return;
      sendMediaMutation.mutate({ file: attachment.file, caption: messageInput.trim() });
    } else if (messageInput.trim()) {
      sendMutation.mutate(messageInput.trim());
    }
  }, [attachment, messageInput, activeConvId, isPending, sendMutation, sendMediaMutation]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleEmojiSelect = (emoji: { native: string }) => {
    const ta = textareaRef.current;
    if (!ta) {
      setMessageInput(prev => prev + emoji.native);
      return;
    }
    const start = ta.selectionStart ?? messageInput.length;
    const end = ta.selectionEnd ?? messageInput.length;
    const next = messageInput.slice(0, start) + emoji.native + messageInput.slice(end);
    setMessageInput(next);
    // Restore cursor after React re-render
    requestAnimationFrame(() => {
      ta.focus();
      const pos = start + emoji.native.length;
      ta.setSelectionRange(pos, pos);
    });
    setShowEmojiPicker(false);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const isImage = file.type.startsWith('image/');
    setAttachment({
      file,
      previewUrl: isImage ? URL.createObjectURL(file) : null,
    });
    e.target.value = '';
  };

  const openFilePicker = (accept: string) => {
    if (fileInputRef.current) {
      fileInputRef.current.accept = accept;
      fileInputRef.current.click();
    }
    setShowAttachMenu(false);
  };

  const clearAttachment = () => {
    setAttachment(prev => {
      if (prev?.previewUrl) URL.revokeObjectURL(prev.previewUrl);
      return null;
    });
  };

  // Filtering is server-side so only the active page reaches the browser.
  const dateFilterActive = Boolean(chatDateRange?.from || chatDateRange?.to);
  const filtered = conversations;
  const conversationTotals = tabCounts;

  const tabs: ConversationTab[] = ['Sent', 'Open', 'Closed'];
  const visibleIds = filtered.map(conversation => conversation.contactId);
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every(id => selectedConversationIds.has(id));

  const toggleConversationSelection = (contactId: string) => {
    setSelectedConversationIds(current => {
      const next = new Set(current);
      if (next.has(contactId)) next.delete(contactId);
      else next.add(contactId);
      return next;
    });
  };

  const handleDeleteSelected = () => {
    const contactIds = [...selectedConversationIds];
    if (!contactIds.length) return;
    const confirmed = window.confirm(
      `Permanently delete the chat history for ${contactIds.length} selected conversation${contactIds.length === 1 ? '' : 's'} and remove their contact records from Airavata? This cannot be undone. Messages will still exist in WhatsApp.`,
    );
    if (confirmed) deleteConversationsMutation.mutate(contactIds);
  };

  const getLocalDayKey = (value: string | Date) => {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return 'invalid';
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  };

  const formatMessageTime = (iso: string) => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime())
      ? '—'
      : date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true });
  };

  const formatConversationTime = (iso: string) => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '—';
    if (getLocalDayKey(date) === getLocalDayKey(new Date())) return formatMessageTime(iso);
    return date.toLocaleDateString([], {
      month: 'short',
      day: 'numeric',
      ...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}),
    });
  };

  const getMessageTimestamp = (message: Message) =>
    message.direction === 'OUTBOUND' ? message.sentAt ?? message.createdAt : message.createdAt;

  const formatMessageDay = (iso: string) => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return 'Unknown date';
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    if (getLocalDayKey(date) === getLocalDayKey(today)) return 'Today';
    if (getLocalDayKey(date) === getLocalDayKey(yesterday)) return 'Yesterday';
    return date.toLocaleDateString([], {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
      ...(date.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}),
    });
  };

  const formatShortDate = (date: Date) =>
    date.toLocaleDateString([], {
      month: 'short',
      day: 'numeric',
      ...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}),
    });

  const formatDateRange = (range?: DateRange) => {
    if (!range?.from) return 'Choose a date or range';
    if (!range.to || getLocalDayKey(range.from) === getLocalDayKey(range.to)) {
      return formatShortDate(range.from);
    }
    return `${formatShortDate(range.from)} – ${formatShortDate(range.to)}`;
  };

  const renderMessageStatus = (message: Message) => {
    const status = message.status?.toUpperCase();
    const statusAt =
      status === 'READ' ? message.readAt
        : status === 'DELIVERED' ? message.deliveredAt
          : status === 'SENT' ? message.sentAt
            : null;
    const statusLabel =
      status === 'QUEUED' ? 'Queued'
        : status === 'SENT' ? 'Sent'
          : status === 'DELIVERED' ? 'Delivered'
            : status === 'READ' ? 'Read'
              : status === 'FAILED' ? 'Failed to send'
                : 'Message status';
    const title = statusAt ? `${statusLabel} · ${formatMessageTime(statusAt)}` : statusLabel;

    if (status === 'QUEUED') {
      return (
        <span title={title} aria-label={title} role="img">
          <Clock3 className="w-3.5 h-3.5 text-gray-400" />
        </span>
      );
    }
    if (status === 'FAILED') {
      return (
        <span title={title} aria-label={title} role="img">
          <CircleAlert className="w-3.5 h-3.5 text-red-600" />
        </span>
      );
    }
    if (status === 'DELIVERED' || status === 'READ') {
      return (
        <span title={title} aria-label={title} role="img" className="inline-flex h-4 w-4 shrink-0 items-center justify-center overflow-visible leading-none">
          <CheckCheck className={`h-4 w-4 shrink-0 ${status === 'READ' ? 'text-blue-600' : 'text-gray-500'}`} strokeWidth={1.8} />
        </span>
      );
    }
    return (
      <span title={title} aria-label={title} role="img" className="inline-flex h-4 w-4 shrink-0 items-center justify-center overflow-visible leading-none">
        <Check className="h-4 w-4 shrink-0 text-gray-500" strokeWidth={1.8} />
      </span>
    );
  };

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="live-chat-page h-[calc(100vh-3.5rem)] flex bg-white overflow-hidden">
      {/* Left Panel: Conversation List */}
      <div className="w-[clamp(20rem,34vw,25rem)] border-r border-gray-200 flex flex-col bg-white shrink-0">
        <div className="p-5 border-b border-gray-200 space-y-4">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="w-5 h-5 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                id="live-chat-conversation-search"
                name="conversationSearch"
                type="text"
                placeholder="Search conversations..."
                value={search}
                onChange={e => setSearch(e.target.value)}
                className="w-full pl-10 pr-4 py-2.5 text-base bg-white border border-gray-200 rounded-none focus:ring-2 focus:ring-primary/20 focus:border-primary outline-none transition-all"
              />
            </div>
            <Popover
              open={showDateFilter}
              onOpenChange={open => {
                if (open) setDateDraftRange(chatDateRange);
                setShowDateFilter(open);
              }}
            >
              <PopoverTrigger asChild>
                <button
                  type="button"
                  aria-label="Filter chats by date"
                  title={dateFilterActive ? formatDateRange(chatDateRange) : 'Filter chats by date'}
                  className="relative rounded-md bg-transparent p-2 text-primary transition-opacity hover:bg-transparent hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                >
                  <span
                    aria-hidden="true"
                    className="block h-7 w-7 bg-current"
                    style={{
                      maskImage: `url("${calendarFilterIcon}")`,
                      WebkitMaskImage: `url("${calendarFilterIcon}")`,
                      maskRepeat: 'no-repeat',
                      WebkitMaskRepeat: 'no-repeat',
                      maskPosition: 'center',
                      WebkitMaskPosition: 'center',
                      maskSize: 'contain',
                      WebkitMaskSize: 'contain',
                    }}
                  />
                  {dateFilterActive && (
                    <span className="absolute right-1 top-1 h-2 w-2 rounded-full border border-white bg-primary" />
                  )}
                </button>
              </PopoverTrigger>
              <PopoverContent
                align="end"
                collisionPadding={8}
                className="w-[360px] max-w-[calc(100vw-1rem)] p-0 border-gray-200 shadow-xl"
              >
                <div className="border-b border-gray-100 px-4 py-3">
                  <p className="text-base font-semibold text-gray-900">Filter by date</p>
                  <p className="mt-1 text-sm text-gray-500">Choose one date or select a start and end date.</p>
                </div>
                <DatePicker
                  mode="range"
                  selected={dateDraftRange}
                  onSelect={setDateDraftRange}
                  numberOfMonths={1}
                  className="mx-auto w-full [--cell-size:2.5rem]"
                  style={{ width: '100%' }}
                />
                <div className="flex items-center justify-between gap-3 border-t border-gray-100 px-4 py-3">
                  <span className="min-w-0 truncate text-sm text-gray-500">
                    {formatDateRange(dateDraftRange)}
                  </span>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setDateDraftRange(undefined);
                        setChatDateRange(undefined);
                        setShowDateFilter(false);
                      }}
                      className="rounded-lg px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-100"
                    >
                      Clear
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setChatDateRange(dateDraftRange?.from
                          ? { from: dateDraftRange.from, to: dateDraftRange.to ?? dateDraftRange.from }
                          : undefined);
                        setShowDateFilter(false);
                      }}
                      disabled={!dateDraftRange?.from}
                      className="rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-white hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Apply
                    </button>
                  </div>
                </div>
              </PopoverContent>
            </Popover>
          </div>
          <div className="grid grid-cols-3 gap-2 pb-1">
            {tabs.map(tab => (
              <button
                type="button"
                key={tab}
                onClick={() => setActiveTab(tab)}
                aria-pressed={activeTab === tab}
                className={`flex w-full min-w-0 items-center justify-center gap-2 border-b-2 px-2 py-1.5 font-sans text-sm leading-5 text-black whitespace-nowrap transition-colors ${
                  activeTab === tab
                    ? 'border-[#3acd32] font-semibold'
                    : 'border-transparent font-medium'
                }`}
              >
                <span>{tab}</span>
                <span className="text-sm font-semibold tabular-nums">
                  ({conversationTotals[tab]})
                </span>
              </button>
            ))}
          </div>
          <div className="flex items-center justify-between gap-2 text-sm text-gray-500">
            <span>
              Showing {filtered.length} of {conversationTotal} {conversationTotal === 1 ? 'conversation' : 'conversations'}
              {search || dateFilterActive ? ' matching the current filters' : ' in Live Chat'}
            </span>
            {conversationsQuery.isFetchingNextPage && <Loader2 className="h-4 w-4 animate-spin" />}
          </div>
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setSelectedConversationIds(current => {
                const next = new Set(current);
                if (allVisibleSelected) visibleIds.forEach(id => next.delete(id));
                else visibleIds.forEach(id => next.add(id));
                return next;
              })}
              disabled={visibleIds.length === 0}
              className="text-sm font-medium text-gray-600 underline-offset-2 hover:underline disabled:cursor-not-allowed disabled:opacity-50"
            >
              {allVisibleSelected ? 'Deselect visible' : 'Select visible'}
            </button>
            {canDeleteConversations && selectedConversationIds.size > 0 && (
              <button
                type="button"
                onClick={handleDeleteSelected}
                disabled={deleteConversationsMutation.isPending}
                className="inline-flex items-center gap-1.5 rounded-md border border-red-200 px-2.5 py-1.5 text-sm font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
              >
                {deleteConversationsMutation.isPending
                  ? <Loader2 className="h-4 w-4 animate-spin" />
                  : <Trash2 className="h-4 w-4" />}
                Delete selected ({selectedConversationIds.size})
              </button>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden">
          {conversationsQuery.isLoading ? (
            <div className="flex items-center justify-center h-32 text-gray-400">
              <Loader2 className="w-5 h-5 animate-spin" />
            </div>
          ) : filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-48 text-gray-400 gap-2">
              <MessageSquare className="w-8 h-8" />
              <p className="text-base font-medium">
                {search || dateFilterActive
                  ? 'No conversations match these filters'
                  : activeTab === 'Sent'
                    ? 'No sent templates yet'
                  : activeTab === 'Closed'
                    ? 'No closed chats yet'
                    : activeTab === 'Open'
                      ? 'No open chats yet'
                      : 'No conversations yet'}
              </p>
              <p className="text-sm text-center px-4">
                {search || dateFilterActive
                  ? 'Try clearing the search or date filter.'
                  : activeTab === 'Sent'
                    ? 'Sent templates waiting for a reply will appear here.'
                  : activeTab === 'Closed'
                    ? 'Chats with an expired 24-hour window will appear here.'
                    : 'Messages will appear here when customers contact you via WhatsApp.'}
              </p>
            </div>
          ) : (
            filtered.map(conv => (
              <div
                key={conv.id}
                className={`mx-2 mb-1 flex w-[calc(100%-1rem)] items-center gap-3 border-b border-gray-200 last:border-b-0 p-3 transition-colors duration-150 ${
                  activeConvId === conv.id
                    ? 'bg-gray-100'
                    : 'hover:bg-gray-50'
                }`}
              >
                <input
                  type="checkbox"
                  checked={selectedConversationIds.has(conv.contactId)}
                  onChange={() => toggleConversationSelection(conv.contactId)}
                  aria-label={`Select conversation with ${conv.contactName} ${conv.contactPhone}`}
                  className="h-4 w-4 shrink-0 accent-red-600"
                />
                <button
                  type="button"
                  onClick={() => {
                    if (requestedConversationId && conv.id !== requestedConversationId) {
                      setLocation('/live-chat');
                    }
                    setActiveConvId(conv.id);
                    setActiveConversation(conv);
                  }}
                  className="flex min-w-0 flex-1 gap-3.5 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-400"
                >
                  <div className="relative shrink-0">
                    <ContactAvatar className="h-12 w-12" />
                    {conv.unread > 0 && (
                      <div className="absolute -top-1 -right-1 min-w-5 h-5 px-1 bg-primary text-white text-xs font-bold flex items-center justify-center rounded-full border-2 border-white">
                        {conv.unread > 99 ? '99+' : conv.unread}
                      </div>
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <span className="font-semibold text-gray-900 text-base truncate">{conv.contactName}</span>
                      <span className="text-xs text-gray-500 shrink-0">{formatConversationTime(conv.lastMessageAt)}</span>
                    </div>
                    <p className="text-sm text-gray-500 truncate">{conv.contactPhone}</p>
                    <p className="mt-1 text-sm text-gray-600 truncate">{conv.lastMessage || '—'}</p>
                  </div>
                </button>
              </div>
            ))
          )}
          {conversationsQuery.hasNextPage && (
            <button
              type="button"
              onClick={() => void conversationsQuery.fetchNextPage()}
              disabled={conversationsQuery.isFetchingNextPage}
              className="mx-auto my-3 flex items-center gap-2 rounded-md border px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-50"
            >
              {conversationsQuery.isFetchingNextPage && <Loader2 className="h-4 w-4 animate-spin" />}
              Load more conversations
            </button>
          )}
        </div>
      </div>

      {/* Middle Panel: Active Chat */}
      {activeConv ? (
        <div className="flex-1 flex flex-col min-w-0">
          {showTemplateDialog && canSendMessages && canReadTemplates && (
            <LiveChatTemplateDialog
              contactId={activeConv.contactId}
              contactPhone={activeConv.contactPhone}
              onClose={() => setShowTemplateDialog(false)}
              onSent={handleTemplateSent}
            />
          )}
          {/* Chat Header */}
          <div className="min-h-20 px-6 border-b border-gray-200 flex items-center justify-between gap-4 shrink-0 bg-white">
            <div className="flex items-center gap-3">
              <ContactAvatar className="h-12 w-12" />
              <div>
                <h2 className="text-lg font-semibold text-gray-900">{activeConv.contactName}</h2>
                <div className="flex flex-wrap items-center gap-2 text-sm text-gray-500">
                  <span>{activeConv.contactPhone}</span>
                  <span>•</span>
                  {activeConv.windowOpen ? (
                    <span className="text-green-600 flex items-center gap-1">
                      <div className="w-1.5 h-1.5 rounded-full bg-green-500"></div>
                      24h Window Open
                    </span>
                  ) : (
                    <span className="text-red-500 flex items-center gap-1">
                      <div className="w-1.5 h-1.5 rounded-full bg-red-500"></div>
                      24h Window Closed
                    </span>
                  )}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setRightPanelOpen(!rightPanelOpen)}
                aria-label={rightPanelOpen ? 'Hide customer profile' : 'Show customer profile'}
                title={rightPanelOpen ? 'Hide customer profile' : 'Show customer profile'}
                className="inline-flex items-center gap-2 rounded-md bg-transparent px-3 py-2 text-[15px] font-medium text-gray-900 transition-colors hover:bg-gray-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-400"
              >
                <img src={profileIcon} alt="" aria-hidden="true" className="h-7 w-7 object-contain brightness-0" />
                <span>Profile</span>
              </button>
            </div>
          </div>

          {/* Messages Area */}
          <div
            ref={messagesContainerRef}
            onScroll={handleMessagesScroll}
            className="flex-1 overflow-y-auto p-6 lg:p-8 bg-[var(--whatsapp-chat-bg)]"
          >
            {msgsLoading ? (
              <div className="flex justify-center items-center h-full">
                <Loader2 className="w-6 h-6 animate-spin text-gray-400" />
              </div>
            ) : messages.length === 0 ? (
              <div className="flex justify-center items-center h-full text-gray-400 text-sm">
                No messages yet
              </div>
            ) : (
              <div className="space-y-5 max-w-4xl mx-auto">
                {hasOlderMessages && loadingOlderMessages && (
                  <div className="flex justify-center py-1" aria-label="Loading older messages">
                    <Loader2 className="h-4 w-4 animate-spin text-gray-400" />
                  </div>
                )}
                {displayMessages.map((msg, index) => {
                  const messageTime = getMessageTimestamp(msg);
                  const bodyIsMediaPlaceholder =
                    Boolean(msg.mediaType) &&
                    /^\[(image|video|document|audio)\]$/i.test(msg.body.trim());
                  const previousMessage = displayMessages[index - 1];
                  const previousMessageTime = previousMessage
                    ? getMessageTimestamp(previousMessage)
                    : undefined;
                  const showDateDivider =
                    !previousMessageTime ||
                    getLocalDayKey(previousMessageTime) !== getLocalDayKey(messageTime);
                  return (
                    <div
                      key={msg.id}
                      className={`flex flex-col gap-3 ${msg.direction === 'OUTBOUND' ? 'items-end' : 'items-start'}`}
                    >
                      {showDateDivider && (
                        <div className="flex w-full justify-center">
                          <span className="rounded-full border border-gray-200 bg-gray-50 px-4 py-1.5 text-sm font-medium text-gray-600">
                            {formatMessageDay(messageTime)}
                          </span>
                        </div>
                      )}
                      <div
                        className={`max-w-[82%] rounded-2xl px-4 py-3 shadow-sm ${
                          msg.direction === 'OUTBOUND'
                            ? 'bg-[var(--whatsapp-outgoing-bg)] rounded-tr-md text-gray-900'
                            : 'bg-[var(--whatsapp-incoming-bg)] border border-gray-200 rounded-tl-md text-gray-900'
                        }`}
                      >
                        {msg.flowData && Object.keys(msg.flowData).length > 0 ? (
                          <FlowDataBubble data={msg.flowData} />
                        ) : msg.mediaType ? (
                          <>
                            <MediaBubble
                              mediaType={msg.mediaType}
                              mediaId={msg.mediaId}
                              mediaUrl={msg.mediaUrl}
                              filename={msg.mediaFilename}
                            />
                            {msg.body && !bodyIsMediaPlaceholder && (
                              <p className="text-base whitespace-pre-wrap mt-1 text-gray-600 italic">{msg.body}</p>
                            )}
                          </>
                        ) : (
                          msg.body && (
                            <p className="text-base leading-7 whitespace-pre-wrap">{msg.body}</p>
                          )
                        )}
                        <div className="flex min-h-5 items-center justify-end gap-1.5 whitespace-nowrap mt-1.5">
                          {msg.direction === 'OUTBOUND' && msg.sentByName && (
                            <span className="mr-auto text-[10px] text-gray-500" data-testid={`text-message-sender-${msg.id}`}>
                              Sent by {msg.sentByName}
                            </span>
                          )}
                          <span className="text-xs text-gray-500">{formatMessageTime(messageTime)}</span>
                          {msg.direction === 'OUTBOUND' && renderMessageStatus(msg)}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Message Input */}
          <div className="p-4 bg-white border-t border-gray-200 shrink-0">
            {activeConv.windowOpen ? (
              <div className="w-full max-w-none min-w-0 mx-auto space-y-2">
                {/* Attachment preview strip */}
                {attachment && (
                  <div className="flex items-center gap-3 bg-white border rounded-lg px-3 py-2 shadow-sm">
                    {attachment.previewUrl ? (
                      <img
                        src={attachment.previewUrl}
                        alt="preview"
                        className="w-12 h-12 object-cover rounded"
                      />
                    ) : (
                      <div className="w-12 h-12 bg-gray-100 rounded flex items-center justify-center">
                        {attachment.file.type.toLowerCase().startsWith('video/') ? (
                          <Film className="w-6 h-6 text-gray-400" />
                        ) : (
                          <FileText className="w-6 h-6 text-gray-400" />
                        )}
                      </div>
                    )}
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-gray-800 truncate">{attachment.file.name}</p>
                      <p className={`text-xs ${
                        exceedsMediaFileLimit(attachment.file) ? 'text-red-600' : 'text-gray-500'
                      }`}>
                        {attachment.file.size >= 1024 * 1024
                          ? `${(attachment.file.size / (1024 * 1024)).toFixed(1)} MB`
                          : `${(attachment.file.size / 1024).toFixed(0)} KB`}
                        {attachment.file.type.toLowerCase().startsWith('video/')
                          ? ' · Video limit: 16 MB'
                          : attachment.file.type.toLowerCase().startsWith('image/')
                            ? ' · Image limit: 5 MB'
                            : ' · Upload limit: 16 MB'}
                      </p>
                      {exceedsMediaFileLimit(attachment.file) && (
                        <p className="mt-1 text-xs font-medium text-red-600">
                          {attachment.file.type.toLowerCase().startsWith('image/')
                            ? 'WhatsApp images must be 5 MB or smaller. Choose a smaller image before sending.'
                            : 'This file is over the 16 MB limit. Choose a smaller file before sending.'}
                        </p>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={clearAttachment}
                      className="p-1 rounded-full hover:bg-gray-100 text-gray-400 hover:text-gray-600"
                      aria-label="Remove attachment"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                )}

                {/* Input row */}
                <div className="relative flex w-full min-w-0 items-center gap-3 py-2">
                  <div className="flex shrink-0 items-center gap-1">
                    {/* Emoji button */}
                    <div className="relative" ref={emojiPickerRef}>
                      <button
                        onClick={() => setShowEmojiPicker(p => !p)}
                        className="rounded-md bg-transparent p-1.5 text-black focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#3acd32]"
                        title="Emoji"
                        aria-label="Open emoji picker"
                      >
                        <img src={happinessIcon} alt="" aria-hidden="true" className="h-6 w-6 object-contain" />
                      </button>
                      {showEmojiPicker && (
                        <div className="absolute bottom-10 left-0 z-50 shadow-xl rounded-xl overflow-hidden">
                          <Picker
                            data={data}
                            onEmojiSelect={handleEmojiSelect}
                            theme="light"
                            previewPosition="none"
                            skinTonePosition="none"
                          />
                        </div>
                      )}
                    </div>

                    {/* Canned message picker */}
                    <div className="relative" ref={cannedMessagesRef}>
                      <button
                        onClick={() => {
                          setShowCannedMessages(value => !value);
                          setShowEmojiPicker(false);
                          setShowAttachMenu(false);
                        }}
                        className="rounded-md bg-transparent p-1.5 text-black focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#3acd32]"
                        title="Canned messages"
                        aria-label="Open quick replies"
                      >
                        <img src={chatIcon} alt="" aria-hidden="true" className="h-6 w-6 object-contain" />
                      </button>
                      {showCannedMessages && (
                        <div className="absolute bottom-12 left-0 z-50 w-80 max-w-[calc(100vw-2rem)] bg-white rounded-xl shadow-xl border border-gray-100 overflow-hidden">
                          <div className="p-3 border-b">
                            <p className="text-sm font-semibold text-gray-800">Quick replies</p>
                            <p className="text-[11px] text-gray-400 mt-0.5">Choose a predefined canned message from Manage.</p>
                            <input
                              value={cannedSearch}
                              onChange={event => setCannedSearch(event.target.value)}
                              placeholder="Search quick replies..."
                              autoFocus
                              className="w-full mt-2 px-2.5 py-2 text-xs border rounded-lg outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                            />
                          </div>
                          <div className="max-h-64 overflow-y-auto p-1.5">
                            {cannedLoading ? (
                              <div className="flex justify-center py-5"><Loader2 className="w-4 h-4 animate-spin text-gray-400" /></div>
                            ) : cannedMessages.length === 0 ? (
                              <p className="px-3 py-5 text-xs text-center text-gray-400">No canned messages found. Add one from Manage.</p>
                            ) : (
                              cannedMessages.map(cannedMessage => (
                                <button
                                  key={cannedMessage.id}
                                  type="button"
                                  onClick={() => {
                                    setMessageInput(current => current.trim() ? `${current.trim()}\n${cannedMessage.message}` : cannedMessage.message);
                                    setShowCannedMessages(false);
                                    setCannedSearch('');
                                    requestAnimationFrame(() => textareaRef.current?.focus());
                                  }}
                                  className="w-full text-left px-3 py-2.5 rounded-lg hover:bg-gray-50 transition-colors"
                                >
                                  <p className="text-xs font-semibold text-gray-800 truncate">{cannedMessage.name}</p>
                                  <p className="text-[11px] text-gray-500 mt-1 line-clamp-2">{cannedMessage.message}</p>
                                </button>
                              ))
                            )}
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Direct WhatsApp template sender */}
                    {canSendMessages && canReadTemplates && <button
                      onClick={() => {
                        setShowTemplateDialog(true);
                        setShowCannedMessages(false);
                        setShowEmojiPicker(false);
                        setShowAttachMenu(false);
                      }}
                      className="rounded-md bg-transparent p-1.5 text-black focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#3acd32]"
                      title="Send template"
                      aria-label="Send template"
                    >
                      <img src={letterIcon} alt="" aria-hidden="true" className="h-6 w-6 object-contain" />
                    </button>}

                    {/* Attachment button + popup menu */}
                    {canUploadMedia && (
                    <div className="relative" ref={attachMenuRef}>
                      <button
                        onClick={() => setShowAttachMenu(p => !p)}
                    className="rounded-md bg-transparent p-1.5 text-black focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#3acd32]"
                        title="Attach"
                        aria-label="Attach a file"
                      >
                        <img src={paperclipIcon} alt="" aria-hidden="true" className="h-6 w-6 object-contain" />
                      </button>

                      {showAttachMenu && (
                        <div className="absolute bottom-12 left-0 z-50 bg-white rounded-2xl shadow-xl border border-gray-100 py-2 w-52 overflow-hidden">
                          {[
                            { label: 'Document', icon: FileText, color: 'bg-indigo-500', accept: '.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip' },
                            { label: 'Photos & videos', icon: FileImage, color: 'bg-violet-500', accept: 'image/*,video/*' },
                            { label: 'Audio', icon: Mic, color: 'bg-orange-400', accept: 'audio/*' },
                          ].map(({ label, icon: Icon, color, accept }) => (
                            <button
                              key={label}
                              onClick={() => openFilePicker(accept)}
                              className="w-full flex items-center gap-3 px-4 py-3 hover:bg-gray-50 transition-colors text-left"
                            >
                              <span className={`w-9 h-9 rounded-full flex items-center justify-center ${color} shrink-0`}>
                                <Icon className="w-4 h-4 text-white" />
                              </span>
                              <span className="text-sm font-medium text-gray-700">{label}</span>
                            </button>
                          ))}
                        </div>
                      )}

                      <input
                        ref={fileInputRef}
                        type="file"
                        className="hidden"
                        onChange={handleFileChange}
                      />
                    </div>
                    )}
                  </div>

                  <textarea
                    id="live-chat-message-composer"
                    name="message"
                    ref={textareaRef}
                    value={messageInput}
                    onChange={e => setMessageInput(e.target.value)}
                    onKeyDown={handleKeyDown}
                    disabled={!canSendMessages}
                    placeholder={!canSendMessages ? 'You have view-only access to this conversation' : attachment ? 'Add a caption (optional)...' : 'Type a message...'}
                    className="min-h-[40px] min-w-0 max-h-32 flex-1 resize-none rounded-none border-x-0 border-t-0 border-b border-gray-300 bg-transparent px-2 py-2 text-base outline-none focus:border-[#3acd32] focus:ring-0 disabled:cursor-not-allowed disabled:text-gray-400"
                    rows={1}
                  />

                  {canSendMessages && <div className="shrink-0">
                    <button
                      onClick={handleSend}
                      disabled={
                        (!messageInput.trim() && !attachment) ||
                        isPending ||
                        Boolean(attachment && exceedsMediaFileLimit(attachment.file))
                      }
                      className="flex items-center justify-center bg-transparent p-1.5 text-[#3acd32] disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#3acd32]"
                      title="Send message"
                      aria-label="Send message"
                    >
                      {isPending
                        ? <Loader2 className="w-5 h-5 animate-spin" />
                        : <img
                            src={sendIcon}
                            alt=""
                            aria-hidden="true"
                            className="h-7 w-7 object-contain"
                            style={{
                              filter: 'brightness(0) saturate(100%) invert(60%) sepia(93%) saturate(430%) hue-rotate(88deg) brightness(96%) contrast(96%)',
                            }}
                          />}
                    </button>
                  </div>}
                </div>
              </div>
            ) : (
              <div className="max-w-3xl mx-auto text-center p-4 bg-orange-50 border border-orange-200 rounded-lg">
                <p className="text-sm text-orange-800">
                  The 24-hour customer service window has closed. You can only send approved Template Messages until the customer replies.
                </p>
                {canSendMessages && canReadTemplates && <button
                  onClick={() => setShowTemplateDialog(true)}
                  className="mt-2 px-4 py-1.5 bg-white text-orange-700 text-sm font-medium border border-orange-200 rounded hover:bg-orange-100"
                >
                  Send Template
                </button>}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="flex-1 flex items-center justify-center bg-gray-50">
          <div className="text-center text-gray-400">
            <MessageSquare className="w-12 h-12 mx-auto mb-3 opacity-30" />
            <p className="font-medium">Select a conversation</p>
            <p className="text-sm mt-1">Choose a contact from the left to start chatting</p>
          </div>
        </div>
      )}
      {activeConv && rightPanelOpen && (
        <ContactProfilePanel
          contactId={activeConv.contactId}
          contactPhone={activeConv.contactPhone}
          lastActiveAt={activeConv.lastMessageAt}
          windowOpen={activeConv.windowOpen}
          conversationStatus={activeConv.status}
          onClose={() => setRightPanelOpen(false)}
        />
      )}
    </div>
  );
}
