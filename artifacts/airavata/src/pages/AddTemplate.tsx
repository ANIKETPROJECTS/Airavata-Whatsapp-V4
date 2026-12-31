import { useState, useMemo, useRef, useEffect, type ReactNode } from 'react';
import { useLocation } from 'wouter';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MessageSquare, Image as ImageIcon, FileText, Video, AlertCircle, Loader2, Shield, Clock, Zap, ChevronDown, Plus, Trash2, Phone, Link, Smile, Bold, Italic, Strikethrough, Code2, Info } from 'lucide-react';
import { toast } from 'sonner';
import Picker from '@emoji-mart/react';
import emojiData from '@emoji-mart/data';
import { api } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { DevicePreviewFrame, DevicePreviewSelector, type PreviewDevice } from '../components/DevicePreview';

interface Flow {
  id: string;
  name: string;
  status: string;
  metaFlowId?: string;
  screens?: Array<{ id: string }>;
}

interface BusinessProfile {
  businessName?: string | null;
  logoUrl?: string | null;
  phoneNumber?: string | null;
}

const META_TEMPLATE_LANGUAGES = [
  ['af', 'Afrikaans'], ['sq', 'Albanian'], ['ar', 'Arabic'], ['az', 'Azerbaijani'],
  ['bn', 'Bengali'], ['bg', 'Bulgarian'], ['ca', 'Catalan'], ['zh_CN', 'Chinese (China)'],
  ['zh_HK', 'Chinese (Hong Kong)'], ['zh_TW', 'Chinese (Taiwan)'], ['hr', 'Croatian'],
  ['cs', 'Czech'], ['da', 'Danish'], ['nl', 'Dutch'], ['en_AU', 'English (Australia)'],
  ['en_GB', 'English (UK)'], ['en_IN', 'English (India)'], ['en_US', 'English (US)'],
  ['et', 'Estonian'], ['fi', 'Finnish'], ['fr', 'French'], ['de', 'German'],
  ['el', 'Greek'], ['gu', 'Gujarati'], ['he', 'Hebrew'], ['hi', 'Hindi'],
  ['hu', 'Hungarian'], ['id', 'Indonesian'], ['ga', 'Irish'], ['it', 'Italian'],
  ['ja', 'Japanese'], ['kn', 'Kannada'], ['kk', 'Kazakh'], ['km', 'Khmer'],
  ['ko', 'Korean'], ['lo', 'Lao'], ['lv', 'Latvian'], ['lt', 'Lithuanian'],
  ['mk', 'Macedonian'], ['ms', 'Malay'], ['ml', 'Malayalam'], ['mr', 'Marathi'],
  ['nb', 'Norwegian'], ['fa', 'Persian'], ['pl', 'Polish'], ['pt_BR', 'Portuguese (Brazil)'],
  ['pt_PT', 'Portuguese (Portugal)'], ['pa', 'Punjabi'], ['ro', 'Romanian'],
  ['ru', 'Russian'], ['sr', 'Serbian'], ['sk', 'Slovak'], ['sl', 'Slovenian'],
  ['es_AR', 'Spanish (Argentina)'], ['es_ES', 'Spanish (Spain)'], ['es_MX', 'Spanish (Mexico)'],
  ['sw', 'Swahili'], ['sv', 'Swedish'], ['ta', 'Tamil'], ['te', 'Telugu'],
  ['th', 'Thai'], ['tr', 'Turkish'], ['uk', 'Ukrainian'], ['ur', 'Urdu'],
  ['uz', 'Uzbek'], ['vi', 'Vietnamese'], ['zu', 'Zulu'],
] as const;

const HEADER_FILE_RULES = {
  IMAGE: { accept: 'image/jpeg,image/png,image/webp', mimeTypes: ['image/jpeg', 'image/png', 'image/webp'], maxBytes: 5 * 1024 * 1024, label: 'JPEG, PNG or static WEBP up to 5 MB' },
  VIDEO: { accept: 'video/mp4,video/3gpp', mimeTypes: ['video/mp4', 'video/3gpp'], maxBytes: 16 * 1024 * 1024, label: 'MP4 or 3GPP up to 16 MB' },
  DOCUMENT: { accept: '.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt', maxBytes: 100 * 1024 * 1024, label: 'PDF, Word, Excel or PowerPoint up to 100 MB' },
} as const;

const MAX_TEMPLATE_BODY_CHARACTERS = 1024;

/** Returns sorted unique variable numbers found in a string */
function extractVars(text: string): number[] {
  const matches = [...text.matchAll(/\{\{(\d+)\}\}/g)];
  return [...new Set(matches.map(m => parseInt(m[1]!, 10)))].sort((a, b) => a - b);
}

const DEFAULT_SAMPLE_VALUES: Record<number, string> = {
  1: 'Rahul',
  2: 'ORDER123',
  3: '3 Jan 2025',
};

/** Replace {{N}} with the entered sample, or an illustrative value for the live preview. */
function applySamples(text: string, samples: Record<number, string>): string {
  return text.replace(/\{\{(\d+)\}\}/g, (_, n) => {
    const index = parseInt(n, 10);
    return samples[index]?.trim() || DEFAULT_SAMPLE_VALUES[index] || `Example value ${index}`;
  });
}

/** Render the WhatsApp/Meta formatting syntax inside the phone preview. */
function renderMetaPreview(text: string, samples: Record<number, string>): ReactNode[] {
  const resolvedText = applySamples(text, samples);
  const formattedToken = /(```[\s\S]*?```|\*[^*\n]+\*|_[^_\n]+_|~[^~\n]+~)/g;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = formattedToken.exec(resolvedText)) !== null) {
    if (match.index > cursor) {
      nodes.push(<span key={`text-${key++}`}>{resolvedText.slice(cursor, match.index)}</span>);
    }

    const token = match[0];
    if (token.startsWith('```')) {
      nodes.push(
        <code key={`code-${key++}`} className="rounded bg-gray-100 px-1 font-mono text-[0.95em]">
          {token.slice(3, -3)}
        </code>,
      );
    } else if (token.startsWith('*')) {
      nodes.push(<strong key={`bold-${key++}`}>{token.slice(1, -1)}</strong>);
    } else if (token.startsWith('_')) {
      nodes.push(<em key={`italic-${key++}`}>{token.slice(1, -1)}</em>);
    } else {
      nodes.push(<del key={`strike-${key++}`}>{token.slice(1, -1)}</del>);
    }

    cursor = match.index + token.length;
  }

  if (cursor < resolvedText.length) {
    nodes.push(<span key={`text-${key++}`}>{resolvedText.slice(cursor)}</span>);
  }

  return nodes;
}

export default function AddTemplate() {
  const [, navigate] = useLocation();
  const qc = useQueryClient();
  const { user } = useAuth();

  // ── Shared fields ──────────────────────────────────────────────────────────
  const [name, setName] = useState('');
  const [category, setCategory] = useState('MARKETING');
  const [language, setLanguage] = useState('en_US');
  const [languageSearch, setLanguageSearch] = useState('');
  const [languageOpen, setLanguageOpen] = useState(false);

  // ── MARKETING / UTILITY fields ─────────────────────────────────────────────
  const [headerType, setHeaderType] = useState('NONE');
  const [headerContent, setHeaderContent] = useState('');
  const [headerFile, setHeaderFile] = useState<File | null>(null);
  const [headerPreviewUrl, setHeaderPreviewUrl] = useState<string | null>(null);
  const [headerDragActive, setHeaderDragActive] = useState(false);
  const headerFileInputRef = useRef<HTMLInputElement>(null);
  const [templateLayout, setTemplateLayout] = useState<'STANDARD' | 'CAROUSEL'>('STANDARD');
  const [carouselFormats, setCarouselFormats] = useState<Array<'IMAGE' | 'VIDEO'>>(['IMAGE', 'IMAGE']);
  const [carouselFiles, setCarouselFiles] = useState<(File | null)[]>([null, null]);
  const [carouselBodyEnabled, setCarouselBodyEnabled] = useState(false);
  const [carouselBodyTexts, setCarouselBodyTexts] = useState(['', '']);
  const [bodyText, setBodyText] = useState('Hi {{1}}, welcome to our service!');
  const [showBodyEmojiPicker, setShowBodyEmojiPicker] = useState(false);
  const [footerText, setFooterText] = useState('');
  const [samples, setSamples] = useState<Record<number, string>>({});
  const bodyTextareaRef = useRef<HTMLTextAreaElement>(null);
  const bodyEmojiPickerRef = useRef<HTMLDivElement>(null);
  const bodySelectionRef = useRef({ start: 0, end: 0 });

  // ── Buttons ────────────────────────────────────────────────────────────────
  type ButtonMode = 'NONE' | 'QUICK_REPLY' | 'CTA';
  const [buttonMode, setButtonMode] = useState<ButtonMode>('NONE');
  const [quickReplies, setQuickReplies] = useState(['', '', '']);
  const [ctaUrl, setCtaUrl] = useState({ enabled: false, text: 'Visit Website', url: '' });
  const [ctaPhone, setCtaPhone] = useState({ enabled: false, text: 'Call Us', phone: '' });
  const [previewDevice, setPreviewDevice] = useState<PreviewDevice>('ios');
  const [logoLoadFailed, setLogoLoadFailed] = useState(false);

  // ── Flow button fields ─────────────────────────────────────────────────────
  const [flowButtonEnabled, setFlowButtonEnabled] = useState(false);
  const [selectedFlowId, setSelectedFlowId] = useState('');
  const [flowButtonText, setFlowButtonText] = useState('Open Form');

  // ── Linked Chatbot ─────────────────────────────────────────────────────────
  const [linkedChatbotEnabled, setLinkedChatbotEnabled] = useState(false);
  const [linkedChatbotId, setLinkedChatbotId] = useState('');

  const { data: flowsData } = useQuery<{ flows: Flow[] }>({
    queryKey: ['whatsapp-flows'],
    queryFn: () => api.get('/flows'),
  });
  const publishedFlows = (flowsData?.flows ?? []).filter(f => f.status === 'PUBLISHED' && f.metaFlowId);
  const selectedFlow = publishedFlows.find(f => f.id === selectedFlowId);

  interface ChatbotFlow { id: string; name: string; status: string; }
  const { data: chatbotData } = useQuery<{ flows: ChatbotFlow[] }>({
    queryKey: ['chatbot-flows-picker'],
    queryFn: () => api.get('/chatbot/flows'),
  });
  const publishedChatbotFlows = (chatbotData?.flows ?? []).filter(f => f.status === 'PUBLISHED');

  const { data: businessProfile } = useQuery<BusinessProfile>({
    queryKey: ['whatsapp-business-profile'],
    queryFn: () => api.get('/whatsapp/business-profile'),
    enabled: Boolean(user?.metaWabaConnected),
    retry: false,
    staleTime: 5 * 60 * 1000,
  });
  const previewBusinessName = businessProfile?.businessName?.trim() || user?.businessName || 'Your Business';
  const previewLogoUrl = businessProfile?.logoUrl ?? null;
  useEffect(() => {
    setLogoLoadFailed(false);
  }, [previewLogoUrl]);

  const headerUploadMutation = useMutation<{ mediaId: string }, Error, File>({
    mutationFn: async file => {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('headerType', headerType);
      return api.upload('/templates/header-media', formData);
    },
    onSuccess: result => {
      setHeaderContent(result.mediaId);
      toast.success('Header media uploaded');
    },
    onError: error => {
      setHeaderContent('');
      toast.error(error.message);
    },
  });

  const clearHeaderFile = () => {
    if (headerPreviewUrl) URL.revokeObjectURL(headerPreviewUrl);
    setHeaderFile(null);
    setHeaderPreviewUrl(null);
    setHeaderContent('');
    if (headerFileInputRef.current) headerFileInputRef.current.value = '';
  };

  const selectHeaderFile = (file: File) => {
    if (headerType === 'NONE' || headerType === 'TEXT') return;
    const rules = HEADER_FILE_RULES[headerType as keyof typeof HEADER_FILE_RULES];
    const validMime = headerType === 'DOCUMENT'
      ? !file.type.startsWith('image/') && !file.type.startsWith('video/') && !file.type.startsWith('audio/')
      : (HEADER_FILE_RULES[headerType as 'IMAGE' | 'VIDEO'].mimeTypes as readonly string[]).includes(file.type);
    if (!validMime || file.size > rules.maxBytes) {
      toast.error(`Choose a valid ${headerType.toLowerCase()} file. ${rules.label}.`);
      return;
    }
    if (headerPreviewUrl) URL.revokeObjectURL(headerPreviewUrl);
    setHeaderFile(file);
    setHeaderPreviewUrl(URL.createObjectURL(file));
    setHeaderContent('');
    headerUploadMutation.mutate(file);
  };

  const selectHeaderType = (value: string) => {
    if (value !== headerType) clearHeaderFile();
    setHeaderType(value);
  };

  const selectedLanguage = META_TEMPLATE_LANGUAGES.find(([code]) => code === language) ?? META_TEMPLATE_LANGUAGES[0];
  const filteredLanguages = META_TEMPLATE_LANGUAGES.filter(([code, label]) =>
    `${label} ${code}`.toLowerCase().includes(languageSearch.toLowerCase().trim()),
  );

  // ── AUTHENTICATION fields ──────────────────────────────────────────────────
  const [addSecurityRec, setAddSecurityRec] = useState(true);
  const [codeExpiry, setCodeExpiry] = useState(5);
  const [enableExpiry, setEnableExpiry] = useState(true);
  const [otpType, setOtpType] = useState<'COPY_CODE' | 'ONE_TAP' | 'ZERO_TAP'>('COPY_CODE');
  const [androidPackageName, setAndroidPackageName] = useState('');
  const [androidSignatureHash, setAndroidSignatureHash] = useState('');
  const [zeroTapTermsAccepted, setZeroTapTermsAccepted] = useState(false);

  const isAuth = category === 'AUTHENTICATION';
  const isCarousel = category === 'MARKETING' && templateLayout === 'CAROUSEL';

  useEffect(() => {
    const closePicker = (event: MouseEvent) => {
      if (bodyEmojiPickerRef.current && !bodyEmojiPickerRef.current.contains(event.target as Node)) {
        setShowBodyEmojiPicker(false);
      }
    };
    document.addEventListener('mousedown', closePicker);
    return () => document.removeEventListener('mousedown', closePicker);
  }, []);

  const rememberBodySelection = () => {
    const textarea = bodyTextareaRef.current;
    if (textarea) {
      bodySelectionRef.current = {
        start: textarea.selectionStart,
        end: textarea.selectionEnd,
      };
    }
  };

  const insertBodyText = (value: string) => {
    const textarea = bodyTextareaRef.current;
    const start = textarea ? textarea.selectionStart : bodySelectionRef.current.start;
    const end = textarea ? textarea.selectionEnd : bodySelectionRef.current.end;
    const nextText = bodyText.slice(0, start) + value + bodyText.slice(end);
    if (nextText.length > MAX_TEMPLATE_BODY_CHARACTERS) {
      toast.error(`Template body can contain up to ${MAX_TEMPLATE_BODY_CHARACTERS} characters`);
      return;
    }
    const nextCursor = start + value.length;
    setBodyText(nextText);
    bodySelectionRef.current = { start: nextCursor, end: nextCursor };
    requestAnimationFrame(() => {
      const nextTextarea = bodyTextareaRef.current;
      if (nextTextarea) {
        nextTextarea.focus();
        nextTextarea.setSelectionRange(nextCursor, nextCursor);
      }
    });
  };

  const wrapBodySelection = (prefix: string, suffix = prefix) => {
    const textarea = bodyTextareaRef.current;
    const start = textarea ? textarea.selectionStart : bodySelectionRef.current.start;
    const end = textarea ? textarea.selectionEnd : bodySelectionRef.current.end;
    const selectedText = bodyText.slice(start, end);
    const replacement = `${prefix}${selectedText || 'text'}${suffix}`;
    const nextText = bodyText.slice(0, start) + replacement + bodyText.slice(end);
    if (nextText.length > MAX_TEMPLATE_BODY_CHARACTERS) {
      toast.error(`Template body can contain up to ${MAX_TEMPLATE_BODY_CHARACTERS} characters`);
      return;
    }
    const cursor = selectedText ? start + replacement.length : start + prefix.length;
    setBodyText(nextText);
    bodySelectionRef.current = { start: cursor, end: selectedText ? cursor : start + prefix.length };
    requestAnimationFrame(() => {
      const nextTextarea = bodyTextareaRef.current;
      if (nextTextarea) {
        nextTextarea.focus();
        nextTextarea.setSelectionRange(
          selectedText ? cursor : start + prefix.length,
          selectedText ? cursor : start + prefix.length + 4,
        );
      }
    });
  };

  const insertVariable = () => {
    const usedNumbers = extractVars(bodyText);
    let nextNum = 1;
    while (usedNumbers.includes(nextNum)) nextNum += 1;
    insertBodyText(`{{${nextNum}}}`);
  };

  const bodyVars = useMemo(() => extractVars(bodyText), [bodyText]);
  const headerVars = useMemo(
    () => (headerType === 'TEXT' ? extractVars(headerContent) : []),
    [headerType, headerContent],
  );
  const allVars = useMemo(
    () => [...new Set([...bodyVars, ...headerVars])].sort((a, b) => a - b),
    [bodyVars, headerVars],
  );
  const setSample = (idx: number, value: string) =>
    setSamples(prev => ({ ...prev, [idx]: value }));

  const submitMutation = useMutation({
    mutationFn: async () => {
      if (isAuth) {
        return api.post('/templates', {
          name,
          category,
          language,
          headerType: 'NONE',
          body: undefined,
          addSecurityRecommendation: addSecurityRec,
          codeExpirationMinutes: enableExpiry ? codeExpiry : undefined,
          otpType,
          androidPackageName: otpType === 'COPY_CODE' ? undefined : androidPackageName.trim(),
          androidSignatureHash: otpType === 'COPY_CODE' ? undefined : androidSignatureHash.trim(),
          zeroTapTermsAccepted: otpType === 'ZERO_TAP' ? zeroTapTermsAccepted : undefined,
        });
      }

      const bodySamples = bodyVars.map(i => samples[i] ?? '');
      const headerSample = headerVars.length > 0 ? (samples[headerVars[0]!] ?? '') : undefined;
      const qrButtons = !flowButtonEnabled && buttonMode === 'QUICK_REPLY'
        ? quickReplies.filter(r => r.trim()).slice(0, isCarousel ? 2 : 3)
        : undefined;
      const ctaButtonsList = !flowButtonEnabled && buttonMode === 'CTA'
        ? [
            ...(ctaUrl.enabled ? [{ type: 'URL', text: ctaUrl.text.trim() || 'Visit Website', value: ctaUrl.url }] : []),
            ...(ctaPhone.enabled ? [{ type: 'PHONE_NUMBER', text: ctaPhone.text.trim() || 'Call Us', value: ctaPhone.phone }] : []),
          ]
        : undefined;

      if (isCarousel) {
        const uploadedCards = await Promise.all(carouselFiles.map(async (file, index) => {
          const format = carouselFormats[index]!;
          const formData = new FormData();
          formData.append('file', file!);
          formData.append('headerType', format);
          const uploaded = await api.upload<{ mediaId: string }>('/templates/header-media', formData);
          return {
            format,
            headerHandle: uploaded.mediaId,
            ...(carouselBodyEnabled ? { body: carouselBodyTexts[index]?.trim() } : {}),
            buttons: [
              ...(qrButtons ?? []).map(text => ({ type: 'QUICK_REPLY', text })),
              ...(ctaButtonsList ?? []),
            ],
          };
        }));
        return api.post('/templates', {
          name, category: 'MARKETING', language, headerType: 'NONE',
          body: bodyText, bodySamples: bodySamples.length ? bodySamples : undefined,
          carouselCards: uploadedCards,
          linkedChatbotFlowId: linkedChatbotEnabled && linkedChatbotId ? linkedChatbotId : undefined,
        });
      }

      const DIGIT_WORDS = ['ZERO','ONE','TWO','THREE','FOUR','FIVE','SIX','SEVEN','EIGHT','NINE'];
      const sanitizeScreenId = (id: string) => id.replace(/\d/g, d => DIGIT_WORDS[parseInt(d)] ?? d);

      const fb = flowButtonEnabled && selectedFlow && selectedFlow.metaFlowId
        ? {
            flowId: selectedFlow.metaFlowId,
            flowName: selectedFlow.name,
            text: flowButtonText.trim() || 'Open Form',
            navigateScreen: sanitizeScreenId(selectedFlow.screens?.[0]?.id ?? 'SCREEN_A'),
          }
        : undefined;

      // Build button payload based on active mode
      const standardQrButtons = !fb ? qrButtons : undefined;
      const standardCtaButtons = !fb ? ctaButtonsList : undefined;

      return api.post('/templates', {
        name,
        category,
        language,
        headerType,
        headerContent: headerType !== 'NONE' ? headerContent : undefined,
        body: bodyText,
        footer: footerText || undefined,
        bodySamples: bodySamples.length > 0 ? bodySamples : undefined,
        headerSample: headerSample || undefined,
        flowButton: fb,
        quickReplies: standardQrButtons,
        ctaButtons: standardCtaButtons,
        linkedChatbotFlowId: linkedChatbotEnabled && linkedChatbotId ? linkedChatbotId : undefined,
      });
    },
    onSuccess: () => {
      toast.success('Template submitted to Meta for approval');
      qc.invalidateQueries({ queryKey: ['templates'] });
      navigate('/manage-templates');
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) { toast.error('Template name is required'); return; }
    if (isAuth && otpType !== 'COPY_CODE') {
      const packageNamePattern = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
      if (!packageNamePattern.test(androidPackageName.trim()) || androidPackageName.trim().length > 224) {
        toast.error('Enter a valid Android app package name, such as com.example.app');
        return;
      }
      if (!/^[A-Za-z0-9+/=]{11}$/.test(androidSignatureHash.trim())) {
        toast.error('Enter the 11-character Android signing hash from your app setup');
        return;
      }
      if (otpType === 'ZERO_TAP' && !zeroTapTermsAccepted) {
        toast.error('Accept the Zero-Tap terms before submitting');
        return;
      }
    }
    if (!isAuth) {
      if (!bodyText.trim()) { toast.error('Body is required'); return; }
      if (bodyText.length > MAX_TEMPLATE_BODY_CHARACTERS) {
        toast.error(`Template body can contain up to ${MAX_TEMPLATE_BODY_CHARACTERS} characters`);
        return;
      }
      if (isCarousel) {
        if (carouselFiles.length < 2 || carouselFiles.length > 10 || carouselFiles.some(file => !file)) {
          toast.error('Add media to each of 2–10 carousel cards');
          return;
        }
        if (carouselBodyEnabled && carouselBodyTexts.some(text => !text.trim() || text.length > 160 || /\{\{\d+\}\}/.test(text))) {
          toast.error('Enter text up to 160 characters on every card; card text variables are not supported yet');
          return;
        }
        if (footerText.trim() || flowButtonEnabled) {
          toast.error('Carousel templates support global buttons, but not a shared footer or Flow button');
          return;
        }
      }
      if (headerType !== 'NONE' && headerType !== 'TEXT' && !headerFile) {
        toast.error(`Add a ${headerType.toLowerCase()} header file before submitting`);
        return;
      }
      if (headerType !== 'NONE' && headerType !== 'TEXT' && headerUploadMutation.isPending) {
        toast.error('Wait for the header media upload to finish');
        return;
      }
      if (headerType !== 'NONE' && headerType !== 'TEXT' && !headerContent) {
        toast.error('The header media is still uploading');
        return;
      }
      for (const idx of allVars) {
        if (!samples[idx]?.trim()) {
          toast.error(`Please provide a sample value for {{${idx}}}`);
          return;
        }
      }
    }
    if (!isAuth && flowButtonEnabled && !selectedFlowId) {
      toast.error('Please select a flow to attach, or disable the flow button');
      return;
    }
    if (isCarousel && linkedChatbotEnabled && buttonMode !== 'QUICK_REPLY') {
      toast.error('Select Quick Reply buttons to link a chatbot to carousel replies');
      return;
    }
    if (linkedChatbotEnabled && !linkedChatbotId) {
      toast.error('Select a chatbot flow or turn off Linked Chatbot');
      return;
    }
    if (!isAuth && buttonMode === 'QUICK_REPLY') {
      const filled = quickReplies.slice(0, isCarousel ? 2 : 3).filter(r => r.trim());
      if (filled.length === 0) { toast.error('Add at least one Quick Reply button label'); return; }
      if (filled.some(reply => reply.trim().length > 25)) { toast.error('Quick Reply labels must be 25 characters or less'); return; }
    }
    if (!isAuth && buttonMode === 'CTA') {
      if (!ctaUrl.enabled && !ctaPhone.enabled) { toast.error('Enable at least one CTA button'); return; }
      if (ctaUrl.enabled && !ctaUrl.url.trim()) { toast.error('Enter a URL for the Website button'); return; }
      if (ctaPhone.enabled && !ctaPhone.phone.trim()) { toast.error('Enter a phone number for the Call button'); return; }
    }
    submitMutation.mutate();
  };

  const headerOptions = [
    { value: 'NONE', label: 'None' },
    { value: 'TEXT', label: 'Text' },
    { value: 'IMAGE', label: 'Image' },
    { value: 'VIDEO', label: 'Video' },
    { value: 'DOCUMENT', label: 'Document' },
  ];

  const PLACEHOLDERS: Record<number, string> = {
    1: 'e.g. Rahul', 2: 'e.g. ORDER123', 3: 'e.g. 3 Jan 2025',
  };

  return (
    <div className="add-template-page add-template-scroll h-full min-h-0 overflow-y-auto bg-white lg:overflow-hidden">
      <div className="w-full p-6 flex min-h-full flex-col lg:h-full lg:flex-row gap-8">
      {/* ── Form ─────────────────────────────────────────────────────────────── */}
      <div className="add-template-scroll flex-1 min-w-0 lg:min-h-0 lg:overflow-y-auto lg:pr-3 lg:pb-8">
        <form onSubmit={handleSubmit} className="space-y-6">
          <div className="grid gap-6 lg:grid-cols-2">
            {/* Name */}
            <div className="space-y-1.5">
              <label className="text-sm font-medium text-gray-700">Template name</label>
              <input
                type="text"
                value={name}
                onChange={e => setName(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_'))}
                placeholder="e.g. order_confirmation"
                required
                className="w-full px-3 py-2 border rounded-lg text-sm focus:ring-primary focus:border-primary outline-none"
              />
              <p className="text-xs text-gray-400">Lowercase and underscores only</p>
            </div>

            {/* Language */}
            <div className="space-y-1.5">
              <label className="text-sm font-medium text-gray-700">Language</label>
              <div className="relative w-full">
                <button
                  type="button"
                  onClick={() => setLanguageOpen(open => !open)}
                  className="flex w-full items-center justify-between rounded-lg border bg-white px-3 py-2 text-left text-sm outline-none transition-colors hover:border-gray-400 focus:border-primary focus:ring-2 focus:ring-primary/20"
                  aria-haspopup="listbox"
                  aria-expanded={languageOpen}
                >
                  <span>{selectedLanguage[1]} <span className="text-gray-400">({selectedLanguage[0]})</span></span>
                  <ChevronDown className={`h-4 w-4 text-gray-400 transition-transform ${languageOpen ? 'rotate-180' : ''}`} />
                </button>
                {languageOpen && (
                  <div className="absolute z-30 mt-2 w-full overflow-hidden rounded-xl border border-gray-200 bg-white shadow-xl">
                    <div className="border-b border-gray-100 p-2">
                      <input
                        autoFocus
                        type="search"
                        value={languageSearch}
                        onChange={e => setLanguageSearch(e.target.value)}
                        placeholder="Search languages or codes..."
                        className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
                      />
                    </div>
                    <div className="max-h-64 overflow-y-auto p-1" role="listbox">
                      {filteredLanguages.length > 0 ? filteredLanguages.map(([code, label]) => (
                        <button
                          key={code}
                          type="button"
                          onClick={() => {
                            setLanguage(code);
                            setLanguageOpen(false);
                            setLanguageSearch('');
                          }}
                          className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm hover:bg-gray-50 ${
                            language === code ? 'bg-primary/10 font-medium text-primary' : 'text-gray-700'
                          }`}
                          role="option"
                          aria-selected={language === code}
                        >
                          <span>{label}</span>
                          <span className="text-xs text-gray-400">{code}</span>
                        </button>
                      )) : (
                        <p className="px-3 py-4 text-center text-sm text-gray-500">No matching Meta languages</p>
                      )}
                    </div>
                  </div>
                )}
              </div>
              <p className="text-xs text-gray-400">Choose from Meta's supported template locales.</p>
            </div>
          </div>

          {/* Category */}
          <div className="space-y-1.5">
            <label className="text-sm font-medium text-gray-700">Category</label>
            <div className="flex flex-wrap gap-3">
              {[
                { value: 'MARKETING', label: 'Marketing', desc: 'Promotions & offers' },
                { value: 'UTILITY', label: 'Utility', desc: 'Order updates, alerts' },
                { value: 'AUTHENTICATION', label: 'Authentication', desc: 'OTP & verification' },
              ].map(opt => (
                <label
                  key={opt.value}
                  className={`flex items-start gap-3 px-4 py-3 border rounded-lg cursor-pointer transition-colors min-w-[140px] ${
                    category === opt.value
                      ? 'bg-primary/10 border-primary'
                      : 'hover:bg-gray-50'
                  }`}
                >
                  <input
                    type="radio" name="category" value={opt.value}
                    checked={category === opt.value}
                    onChange={() => {
                      setCategory(opt.value);
                      if (opt.value === 'UTILITY') setTemplateLayout('STANDARD');
                    }}
                    className="hidden"
                  />
                  <div>
                    <div className={`text-sm font-medium ${category === opt.value ? 'text-primary' : 'text-gray-800'}`}>
                      {opt.label}
                    </div>
                    <div className="text-xs text-gray-400 mt-0.5">{opt.desc}</div>
                  </div>
                </label>
              ))}
            </div>
          </div>

          {(category === 'MARKETING' || category === 'UTILITY') && (
            <div className="rounded-lg border bg-gray-50 p-4 space-y-2">
              <p className="text-sm font-medium text-gray-800">Template layout</p>
              <div className="flex gap-2">
                {([{ value: 'STANDARD', label: 'Single header media' }, { value: 'CAROUSEL', label: 'Media carousel' }] as const).map(option => (
                  <button
                    key={option.value}
                    type="button"
                    disabled={category === 'UTILITY' && option.value === 'CAROUSEL'}
                    title={category === 'UTILITY' && option.value === 'CAROUSEL' ? 'Meta supports media carousel templates only in Marketing' : undefined}
                    onClick={() => {
                      if (option.value === 'CAROUSEL' && category !== 'MARKETING') return;
                      setTemplateLayout(option.value);
                      if (option.value === 'CAROUSEL') {
                        setHeaderType('NONE');
                        clearHeaderFile();
                        setFooterText('');
                        setButtonMode('NONE');
                        setFlowButtonEnabled(false);
                        setLinkedChatbotEnabled(false);
                      }
                    }}
                    className={`rounded-lg border px-3 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-50 ${
                      (option.value === 'STANDARD' ? templateLayout === 'STANDARD' : templateLayout === 'CAROUSEL' && category === 'MARKETING')
                        ? 'border-primary bg-primary/10 text-primary font-medium'
                        : 'bg-white text-gray-700'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              <p className="text-xs text-gray-500">
                {category === 'UTILITY'
                  ? 'Meta only allows media carousel templates in the Marketing category, so Utility uses single header media.'
                  : 'Media carousel is a Marketing template with 2–10 cards. The single-header option remains available.'}
              </p>
            </div>
          )}

          <div className="border-t pt-6 space-y-6">
            {/* ── AUTHENTICATION-specific fields ─────────────────────────────── */}
            {isAuth ? (
              <div className="space-y-5">
                <div className="bg-blue-50 border border-blue-100 rounded-lg p-4 text-sm text-blue-800 space-y-1">
                  <p className="font-semibold">Authentication templates</p>
                  <p className="text-xs text-blue-700">
                    Meta auto-generates the OTP body text (e.g. "482913 is your verification code.").
                    You configure the security options and button type below.
                  </p>
                </div>

                {/* Security recommendation */}
                <label className="flex items-start gap-3 cursor-pointer group">
                  <input
                    type="checkbox"
                    checked={addSecurityRec}
                    onChange={e => setAddSecurityRec(e.target.checked)}
                    className="mt-0.5 accent-primary"
                  />
                  <div>
                    <div className="flex items-center gap-1.5 text-sm font-medium text-gray-800">
                      <Shield className="w-4 h-4 text-gray-400" />
                      Add security recommendation
                    </div>
                    <p className="text-xs text-gray-500 mt-0.5">
                      Appends "For your security, never share this code." to the message.
                    </p>
                  </div>
                </label>

                {/* Code expiry */}
                <div className="space-y-2">
                  <label className="flex items-center gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={enableExpiry}
                      onChange={e => setEnableExpiry(e.target.checked)}
                      className="accent-primary"
                    />
                    <div className="flex items-center gap-1.5 text-sm font-medium text-gray-800">
                      <Clock className="w-4 h-4 text-gray-400" />
                      Show code expiration
                    </div>
                  </label>
                  {enableExpiry && (
                    <div className="flex items-center gap-2 ml-7">
                      <input
                        type="number"
                        min={1} max={90}
                        value={codeExpiry}
                        onChange={e => setCodeExpiry(Number(e.target.value))}
                        className="w-20 px-3 py-1.5 border rounded-lg text-sm outline-none focus:ring-primary focus:border-primary"
                      />
                      <span className="text-sm text-gray-600">minutes</span>
                    </div>
                  )}
                </div>

                {/* OTP button type */}
                <div className="space-y-2">
                  <label className="text-sm font-medium text-gray-700">OTP button type</label>
                  <div className="flex flex-wrap gap-3">
                    {[
                      { value: 'COPY_CODE', label: 'Copy Code', desc: 'User taps to copy the OTP' },
                      { value: 'ONE_TAP', label: 'One Tap', desc: 'Opens app and fills the OTP' },
                      { value: 'ZERO_TAP', label: 'Zero Tap', desc: 'Delivers the code into your app' },
                    ].map(opt => (
                      <label
                        key={opt.value}
                        className={`flex flex-col px-4 py-2.5 border rounded-lg cursor-pointer transition-colors min-w-[120px] ${
                          otpType === opt.value ? 'bg-primary/10 border-primary' : 'hover:bg-gray-50'
                        }`}
                      >
                        <input
                          type="radio" name="otpType" value={opt.value}
                          checked={otpType === opt.value}
                          onChange={() => setOtpType(opt.value as typeof otpType)}
                          className="hidden"
                        />
                        <span className={`text-sm font-medium ${otpType === opt.value ? 'text-primary' : 'text-gray-800'}`}>
                          {opt.label}
                        </span>
                        <span className="text-xs text-gray-400 mt-0.5">{opt.desc}</span>
                      </label>
                    ))}
                  </div>
                </div>
                {otpType !== 'COPY_CODE' && (
                  <div className="space-y-3 rounded-lg border border-amber-200 bg-amber-50 p-4">
                    <div>
                      <p className="text-sm font-semibold text-amber-950">Android app details required by Meta</p>
                      <p className="mt-1 text-xs text-amber-900">
                        One Tap and Zero Tap require the Android app package name and its 11-character signing hash.
                        These options only support Android app integrations.
                      </p>
                    </div>
                    <label className="block space-y-1">
                      <span className="text-sm font-medium text-gray-700">Android package name</span>
                      <input
                        value={androidPackageName}
                        onChange={event => setAndroidPackageName(event.target.value.trim())}
                        maxLength={224}
                        placeholder="com.example.app"
                        autoComplete="off"
                        className="w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-primary"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-sm font-medium text-gray-700">Android signing hash</span>
                      <input
                        value={androidSignatureHash}
                        onChange={event => setAndroidSignatureHash(event.target.value.trim())}
                        maxLength={11}
                        placeholder="11-character hash"
                        autoComplete="off"
                        className="w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-primary"
                      />
                    </label>
                    {otpType === 'ZERO_TAP' && (
                      <label className="flex items-start gap-2 text-xs text-gray-700">
                        <input
                          type="checkbox"
                          checked={zeroTapTermsAccepted}
                          onChange={event => setZeroTapTermsAccepted(event.target.checked)}
                          className="mt-0.5 accent-primary"
                        />
                        <span>I accept Meta’s Zero-Tap terms and confirm my Android app is configured to receive OTPs.</span>
                      </label>
                    )}
                  </div>
                )}
              </div>
            ) : (
              /* ── MARKETING / UTILITY fields ─────────────────────────────────── */
              <>
                {isCarousel ? (
                  <section className="rounded-xl border border-indigo-100 bg-indigo-50/50 p-4 space-y-4">
                    <div>
                      <h3 className="text-sm font-semibold text-gray-900">Carousel media cards</h3>
                      <p className="text-xs text-gray-600 mt-1">Choose an image or video for each card. Add 2–10 cards; Meta fixes the card count when the template is submitted.</p>
                    </div>
                    <label className="flex items-start gap-2 text-sm">
                      <input type="checkbox" checked={carouselBodyEnabled} onChange={event => setCarouselBodyEnabled(event.target.checked)} className="mt-0.5" />
                      <span>Add text to every card <span className="block text-xs text-gray-500">All cards need text when enabled. Up to 160 characters; variables aren't supported yet.</span></span>
                    </label>
                    {carouselFiles.map((file, index) => (
                      <div key={index} className="block rounded-lg border bg-white p-3 space-y-2">
                        <span className="text-xs font-medium text-gray-700">Card {index + 1}</span>
                        <select value={carouselFormats[index] ?? 'IMAGE'}
                          onChange={event => {
                            const format = event.target.value as 'IMAGE' | 'VIDEO';
                            setCarouselFormats(formats => formats.map((current, idx) => idx === index ? format : current));
                            setCarouselFiles(files => files.map((current, idx) => idx === index ? null : current));
                          }}
                          className="w-full rounded-lg border bg-white px-3 py-2 text-sm">
                          <option value="IMAGE">Image</option>
                          <option value="VIDEO">Video</option>
                        </select>
                        <input type="file" accept={HEADER_FILE_RULES[carouselFormats[index] ?? 'IMAGE'].accept}
                          onChange={event => {
                            const nextFile = event.target.files?.[0] ?? null;
                            const format = carouselFormats[index] ?? 'IMAGE';
                            const rule = HEADER_FILE_RULES[format];
                            if (nextFile && (nextFile.size > rule.maxBytes || !(rule.mimeTypes as readonly string[]).includes(nextFile.type))) {
                              toast.error(`Choose a valid ${format.toLowerCase()} file. ${rule.label}.`);
                              event.target.value = '';
                              return;
                            }
                            setCarouselFiles(files => files.map((current, idx) => idx === index ? nextFile : current));
                          }}
                          className="w-full text-sm" />
                        {file && <span className="block truncate text-xs text-emerald-700">{file.name} · ready to upload to Meta</span>}
                        {carouselBodyEnabled && (
                          <textarea value={carouselBodyTexts[index] ?? ''} maxLength={160} rows={2} placeholder={`Text for card ${index + 1}`}
                            onChange={event => setCarouselBodyTexts(texts => texts.map((text, i) => i === index ? event.target.value : text))}
                            className="w-full rounded-lg border px-3 py-2 text-sm" />
                        )}
                      </div>
                    ))}
                    <div className="flex gap-2">
                      <button type="button" disabled={carouselFiles.length >= 10} onClick={() => {
                        setCarouselFiles(files => [...files, null]);
                        setCarouselFormats(formats => [...formats, 'IMAGE']);
                        setCarouselBodyTexts(texts => [...texts, '']);
                      }}
                        className="rounded-lg border bg-white px-3 py-1.5 text-sm disabled:opacity-50">Add card</button>
                      <button type="button" disabled={carouselFiles.length <= 2} onClick={() => {
                        setCarouselFiles(files => files.slice(0, -1));
                        setCarouselFormats(formats => formats.slice(0, -1));
                        setCarouselBodyTexts(texts => texts.slice(0, -1));
                      }}
                        className="rounded-lg border bg-white px-3 py-1.5 text-sm disabled:opacity-50">Remove last card</button>
                    </div>
                  </section>
                ) : (
                /* Header */
                <div className="space-y-3">
                  <label className="text-sm font-medium text-gray-700">
                    Header <span className="text-gray-400 font-normal">(Optional)</span>
                  </label>
                  <div className="flex flex-wrap gap-3">
                    {headerOptions.map(opt => (
                      <label
                        key={opt.value}
                        className={`px-4 py-2 border rounded-lg text-sm cursor-pointer transition-colors ${
                          headerType === opt.value
                            ? 'bg-primary/10 border-primary text-primary font-medium'
                            : 'hover:bg-gray-50 text-gray-700'
                        }`}
                      >
                        <input
                          type="radio" name="headerType" value={opt.value}
                          checked={headerType === opt.value}
                           onChange={() => selectHeaderType(opt.value)}
                          className="hidden"
                        />
                        {opt.label}
                      </label>
                    ))}
                  </div>
                  {headerType === 'TEXT' && (
                    <input
                      type="text"
                      value={headerContent}
                      onChange={e => setHeaderContent(e.target.value)}
                      placeholder="Header text (no emojis or special characters)"
                      maxLength={60}
                      className="w-full px-3 py-2 border rounded-lg text-sm focus:ring-primary focus:border-primary outline-none"
                    />
                  )}
                  {headerType !== 'NONE' && headerType !== 'TEXT' && (
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => headerFileInputRef.current?.click()}
                      onKeyDown={event => {
                        if (event.key === 'Enter' || event.key === ' ') headerFileInputRef.current?.click();
                      }}
                      onDragEnter={event => {
                        event.preventDefault();
                        setHeaderDragActive(true);
                      }}
                      onDragOver={event => event.preventDefault()}
                      onDragLeave={() => setHeaderDragActive(false)}
                      onDrop={event => {
                        event.preventDefault();
                        setHeaderDragActive(false);
                        const file = event.dataTransfer.files[0];
                        if (file) selectHeaderFile(file);
                      }}
                      className={`relative flex min-h-36 cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-5 py-6 text-center transition-colors ${
                        headerDragActive
                          ? 'border-primary bg-primary/5'
                          : 'border-gray-300 bg-gray-50/60 hover:border-primary/60 hover:bg-primary/[0.03]'
                      }`}
                    >
                      <input
                        ref={headerFileInputRef}
                        type="file"
                        accept={HEADER_FILE_RULES[headerType as keyof typeof HEADER_FILE_RULES].accept}
                        className="hidden"
                        onChange={event => {
                          const file = event.target.files?.[0];
                          if (file) selectHeaderFile(file);
                        }}
                      />
                      {headerFile ? (
                        <div className="flex w-full items-center gap-3 text-left">
                          {headerPreviewUrl && headerType === 'IMAGE' ? (
                            <img src={headerPreviewUrl} alt="" className="h-16 w-16 rounded-lg object-cover" />
                          ) : (
                            <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-lg bg-white text-primary shadow-sm">
                              {headerType === 'VIDEO' ? <Video className="h-7 w-7" /> : <FileText className="h-7 w-7" />}
                            </div>
                          )}
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium text-gray-800">{headerFile.name}</p>
                            <p className="text-xs text-gray-500">{(headerFile.size / (1024 * 1024)).toFixed(2)} MB</p>
                            <p className={`mt-1 text-xs ${headerUploadMutation.isPending ? 'text-amber-600' : headerContent ? 'text-emerald-600' : 'text-red-600'}`}>
                              {headerUploadMutation.isPending ? 'Uploading to Meta…' : headerContent ? 'Ready to use' : 'Upload failed — choose the file again'}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={event => {
                              event.stopPropagation();
                              clearHeaderFile();
                            }}
                            className="rounded-md px-2 py-1 text-xs font-medium text-gray-500 hover:bg-white hover:text-gray-800"
                          >
                            Remove
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="mb-2 rounded-full bg-white p-3 text-primary shadow-sm">
                            {headerType === 'IMAGE' ? <ImageIcon className="h-6 w-6" /> : headerType === 'VIDEO' ? <Video className="h-6 w-6" /> : <FileText className="h-6 w-6" />}
                          </div>
                          <p className="text-sm font-medium text-gray-700">Drop your {headerType.toLowerCase()} here or click to browse</p>
                          <p className="mt-1 text-xs text-gray-500">{HEADER_FILE_RULES[headerType as keyof typeof HEADER_FILE_RULES].label}</p>
                        </>
                      )}
                    </div>
                  )}
                </div>
                )}

                {/* Body */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="text-sm font-medium text-gray-700">Body</label>
                    <span className={`text-xs ${bodyText.length >= MAX_TEMPLATE_BODY_CHARACTERS ? 'font-semibold text-red-600' : 'text-gray-500'}`}>
                      {bodyText.length}/{MAX_TEMPLATE_BODY_CHARACTERS} characters
                    </span>
                  </div>
                  <div className="relative overflow-visible rounded-lg border border-gray-300 bg-white transition-colors focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/20">
                    <textarea
                      ref={bodyTextareaRef}
                      value={bodyText}
                      onChange={e => setBodyText(e.target.value)}
                      onSelect={rememberBodySelection}
                      onClick={rememberBodySelection}
                      onKeyUp={rememberBodySelection}
                      rows={5}
                      maxLength={MAX_TEMPLATE_BODY_CHARACTERS}
                      className="block w-full resize-y rounded-t-lg border-0 px-3 py-2 text-sm outline-none focus:ring-0"
                      placeholder="Type your message here..."
                      required
                    />
                    <div className="flex items-center justify-between border-t border-gray-100 px-2 py-1.5">
                      <div className="flex items-center gap-0.5">
                        <div className="relative" ref={bodyEmojiPickerRef}>
                          <button
                            type="button"
                            title="Add emoji"
                            aria-label="Add emoji"
                            onMouseDown={event => event.preventDefault()}
                            onClick={() => setShowBodyEmojiPicker(open => !open)}
                            className={`rounded-md p-1.5 transition-colors ${showBodyEmojiPicker ? 'bg-primary/10 text-primary' : 'text-gray-500 hover:bg-gray-100 hover:text-gray-800'}`}
                          >
                            <Smile className="h-4 w-4" />
                          </button>
                          {showBodyEmojiPicker && (
                            <div className="absolute bottom-10 left-0 z-50 overflow-hidden rounded-xl shadow-xl">
                              <Picker
                                data={emojiData}
                                onEmojiSelect={(emoji: { native: string }) => insertBodyText(emoji.native)}
                                theme="light"
                                previewPosition="none"
                                skinTonePosition="none"
                              />
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          title="Bold"
                          aria-label="Bold"
                          onMouseDown={event => event.preventDefault()}
                          onClick={() => wrapBodySelection('*')}
                          className="rounded-md p-1.5 text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-800"
                        >
                          <Bold className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          title="Italic"
                          aria-label="Italic"
                          onMouseDown={event => event.preventDefault()}
                          onClick={() => wrapBodySelection('_')}
                          className="rounded-md p-1.5 text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-800"
                        >
                          <Italic className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          title="Strikethrough"
                          aria-label="Strikethrough"
                          onMouseDown={event => event.preventDefault()}
                          onClick={() => wrapBodySelection('~')}
                          className="rounded-md p-1.5 text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-800"
                        >
                          <Strikethrough className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          title="Monospace"
                          aria-label="Monospace"
                          onMouseDown={event => event.preventDefault()}
                          onClick={() => wrapBodySelection('```', '```')}
                          className="rounded-md p-1.5 text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-800"
                        >
                          <Code2 className="h-4 w-4" />
                        </button>
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={insertVariable}
                          className="flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium text-gray-600 transition-colors hover:bg-primary/5 hover:text-primary"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          Add variable
                        </button>
                        <span
                          title="Meta formatting: *bold*, _italic_, ~strikethrough~, and ```monospace```"
                          className="inline-flex cursor-help p-1.5 text-gray-400"
                        >
                          <Info className="h-3.5 w-3.5" />
                        </span>
                      </div>
                    </div>
                  </div>
                  <p className="text-xs text-gray-400">
                    Use <code className="rounded bg-gray-100 px-1">{'{{1}}'}</code>,{' '}
                    <code className="rounded bg-gray-100 px-1">{'{{2}}'}</code> for variables. Formatting is sent using Meta's official template syntax.
                  </p>
                </div>

                {/* Sample Values */}
                {allVars.length > 0 && (
                  <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 space-y-3">
                    <div>
                      <p className="text-sm font-semibold text-amber-900">Sample Values Required</p>
                      <p className="text-xs text-amber-700 mt-0.5">
                        Meta requires an example value for every variable to review and approve your template.
                      </p>
                    </div>
                    <div className="space-y-2">
                      {allVars.map(idx => (
                        <div key={idx} className="flex items-center gap-3">
                          <code className="text-xs font-mono bg-amber-100 border border-amber-300 text-amber-800 px-2 py-1 rounded w-14 text-center shrink-0">
                            {`{{${idx}}}`}
                          </code>
                          <input
                            type="text"
                            value={samples[idx] ?? ''}
                            onChange={e => setSample(idx, e.target.value)}
                            placeholder={PLACEHOLDERS[idx] ?? `e.g. value_${idx}`}
                            className={`flex-1 px-3 py-1.5 text-sm border rounded-lg outline-none focus:ring-2 focus:ring-amber-400/40 focus:border-amber-400 bg-white ${
                              !samples[idx]?.trim() ? 'border-amber-300' : 'border-gray-300'
                            }`}
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Footer */}
                {isCarousel ? (
                  <div className="space-y-1.5">
                    <label className="text-sm font-medium text-gray-700">
                      Footer <span className="text-gray-400 font-normal">(Unavailable for carousel)</span>
                    </label>
                    <input
                      type="text"
                      disabled
                      data-testid="input-carousel-footer-unavailable"
                      placeholder="Meta's documented carousel format has no shared footer"
                      className="w-full px-3 py-2 border rounded-lg text-sm bg-gray-50 text-gray-400"
                    />
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <label className="text-sm font-medium text-gray-700">
                      Footer <span className="text-gray-400 font-normal">(Optional)</span>
                    </label>
                    <input
                      type="text"
                      value={footerText}
                      onChange={e => setFooterText(e.target.value)}
                      placeholder="e.g. Reply STOP to opt out"
                      maxLength={60}
                      className="w-full px-3 py-2 border rounded-lg text-sm focus:ring-primary focus:border-primary outline-none"
                    />
                  </div>
                )}

                {/* Buttons */}
                <div className="space-y-3">
                  <div>
                    <label className="text-sm font-medium text-gray-700">
                      Buttons <span className="text-gray-400 font-normal">(Optional)</span>
                    </label>
                    <p className="text-xs text-gray-400 mt-0.5">
                      {isCarousel
                        ? 'Set buttons once for every carousel card. Add up to 2 Quick Replies or CTA buttons (URL / Phone).'
                        : 'Add up to 3 Quick Reply buttons or CTA buttons (URL / Phone).'}
                    </p>
                  </div>

                  {/* Mode picker */}
                  <div className="flex flex-wrap gap-2">
                    {([
                      { value: 'NONE', label: 'None' },
                      { value: 'QUICK_REPLY', label: '⚡ Quick Reply' },
                      { value: 'CTA', label: '🔗 Call-to-Action' },
                    ] as { value: ButtonMode; label: string }[]).map(opt => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => {
                          setButtonMode(opt.value);
                          if (opt.value !== 'NONE') setFlowButtonEnabled(false);
                          if (isCarousel && opt.value !== 'QUICK_REPLY') setLinkedChatbotEnabled(false);
                        }}
                        className={`px-3 py-1.5 rounded-lg text-sm border transition-colors ${
                          buttonMode === opt.value
                            ? 'bg-primary/10 border-primary text-primary font-medium'
                            : 'hover:bg-gray-50 text-gray-600 border-gray-200'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>

                  {/* Quick Reply inputs */}
                  {buttonMode === 'QUICK_REPLY' && (
                    <div className="border rounded-lg p-4 space-y-2 bg-purple-50 border-purple-100">
                      <p className="text-xs text-purple-800 mb-3">
                        {isCarousel
                          ? 'The same Quick Reply buttons will appear on every carousel card.'
                          : 'When a customer taps a Quick Reply, the chatbot will be triggered automatically using the button text as the intent keyword.'}
                      </p>
                      {(isCarousel ? quickReplies.slice(0, 2) : quickReplies).map((reply, i) => (
                        <div key={i} className="flex items-center gap-2">
                          <span className="text-xs font-mono w-5 text-center text-gray-400">{i + 1}</span>
                          <input
                            type="text"
                            value={reply}
                            onChange={e => {
                              const next = [...quickReplies];
                              next[i] = e.target.value;
                              setQuickReplies(next);
                            }}
                            placeholder={['e.g. Interested', 'e.g. Buy Now', 'e.g. Talk to Sales'][i]}
                            maxLength={25}
                            className="flex-1 px-3 py-1.5 text-sm border rounded-lg outline-none focus:ring-primary focus:border-primary bg-white"
                          />
                          {reply && (
                            <button type="button" onClick={() => { const next = [...quickReplies]; next[i] = ''; setQuickReplies(next); }} className="text-gray-400 hover:text-gray-600">
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      ))}
                      <p className="text-xs text-gray-400 pt-1">Max 25 characters per button · Up to {isCarousel ? 2 : 3} buttons</p>
                    </div>
                  )}

                  {/* CTA inputs */}
                  {buttonMode === 'CTA' && (
                    <div className="border rounded-lg p-4 space-y-4 bg-blue-50 border-blue-100">
                      {/* URL button */}
                      <div className="space-y-2">
                        <label className="flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={ctaUrl.enabled}
                            onChange={e => setCtaUrl(v => ({ ...v, enabled: e.target.checked }))}
                            className="accent-primary"
                          />
                          <Link className="w-4 h-4 text-blue-500" />
                          <span className="text-sm font-medium text-gray-800">Website URL button</span>
                        </label>
                        {ctaUrl.enabled && (
                          <div className="ml-6 space-y-2">
                            <input
                              type="text"
                              value={ctaUrl.text}
                              onChange={e => setCtaUrl(v => ({ ...v, text: e.target.value }))}
                              placeholder="Button label"
                              maxLength={25}
                              className="w-full px-3 py-1.5 text-sm border rounded-lg outline-none focus:ring-primary focus:border-primary bg-white"
                            />
                            <input
                              type="url"
                              value={ctaUrl.url}
                              onChange={e => setCtaUrl(v => ({ ...v, url: e.target.value }))}
                              placeholder="https://yourwebsite.com"
                              className="w-full px-3 py-1.5 text-sm border rounded-lg outline-none focus:ring-primary focus:border-primary bg-white"
                            />
                          </div>
                        )}
                      </div>

                      {/* Phone button */}
                      <div className="space-y-2">
                        <label className="flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={ctaPhone.enabled}
                            onChange={e => setCtaPhone(v => ({ ...v, enabled: e.target.checked }))}
                            className="accent-primary"
                          />
                          <Phone className="w-4 h-4 text-green-500" />
                          <span className="text-sm font-medium text-gray-800">Phone Number button</span>
                        </label>
                        {ctaPhone.enabled && (
                          <div className="ml-6 space-y-2">
                            <input
                              type="text"
                              value={ctaPhone.text}
                              onChange={e => setCtaPhone(v => ({ ...v, text: e.target.value }))}
                              placeholder="Button label"
                              maxLength={25}
                              className="w-full px-3 py-1.5 text-sm border rounded-lg outline-none focus:ring-primary focus:border-primary bg-white"
                            />
                            <input
                              type="tel"
                              value={ctaPhone.phone}
                              onChange={e => setCtaPhone(v => ({ ...v, phone: e.target.value }))}
                              placeholder="+91 98765 43210"
                              className="w-full px-3 py-1.5 text-sm border rounded-lg outline-none focus:ring-primary focus:border-primary bg-white"
                            />
                          </div>
                        )}
                      </div>
                      <p className="text-xs text-gray-400">You can enable one or both CTA buttons.</p>
                    </div>
                  )}
                </div>

                {/* Linked Chatbot */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <label className="text-sm font-medium text-gray-700 flex items-center gap-1.5">
                      <MessageSquare className="w-4 h-4 text-indigo-500" />
                      Linked Chatbot
                      <span className="text-gray-400 font-normal">(Optional)</span>
                    </label>
                    <button
                      type="button"
                      data-testid="toggle-linked-chatbot"
                      onClick={() => {
                        const enabling = !linkedChatbotEnabled;
                        if (isCarousel && enabling) {
                          setButtonMode('QUICK_REPLY');
                          setQuickReplies(current => {
                            if (current.slice(0, 2).some(reply => reply.trim())) return current;
                            return ['Talk to us', ...current.slice(1)];
                          });
                        }
                        setLinkedChatbotEnabled(enabling);
                      }}
                      className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${linkedChatbotEnabled ? 'bg-indigo-500' : 'bg-gray-200'}`}
                    >
                      <span className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow-lg transition-transform ${linkedChatbotEnabled ? 'translate-x-5' : 'translate-x-0'}`} />
                    </button>
                  </div>
                  {isCarousel && (
                    <p className="text-xs text-gray-500">
                      Enabling Linked Chatbot selects Quick Reply buttons; tapping one will start the selected chatbot flow.
                    </p>
                  )}

                  {linkedChatbotEnabled && (
                    <div className="border rounded-lg p-4 space-y-3 bg-indigo-50 border-indigo-100">
                      <p className="text-xs text-indigo-800">
                        When a customer taps a Quick Reply button on this template, the selected chatbot flow will start automatically — skipping keyword matching.
                      </p>
                      <div className="space-y-1.5">
                        <label className="text-xs font-medium text-gray-700">Select Chatbot Flow</label>
                        {publishedChatbotFlows.length === 0 ? (
                          <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                            No published chatbot flows found. Build and publish a flow in the Chatbot Builder first.
                          </p>
                        ) : (
                          <div className="relative">
                            <select
                              value={linkedChatbotId}
                              onChange={e => setLinkedChatbotId(e.target.value)}
                              className="w-full px-3 py-2 pr-8 border rounded-lg text-sm bg-white outline-none appearance-none focus:ring-indigo-400 focus:border-indigo-400"
                            >
                              <option value="">— Choose a chatbot flow —</option>
                              {publishedChatbotFlows.map(f => (
                                <option key={f.id} value={f.id}>{f.name}</option>
                              ))}
                            </select>
                            <ChevronDown className="absolute right-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Flow Button */}
                {!isCarousel && <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <label className="text-sm font-medium text-gray-700 flex items-center gap-1.5">
                      <Zap className="w-4 h-4 text-green-500" />
                      Attach a WhatsApp Flow
                      <span className="text-gray-400 font-normal">(Optional)</span>
                    </label>
                    <button
                      type="button"
                      onClick={() => { setFlowButtonEnabled(v => !v); if (!flowButtonEnabled) setButtonMode('NONE'); }}
                      className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${flowButtonEnabled ? 'bg-primary' : 'bg-gray-200'}`}
                    >
                      <span className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow-lg transition-transform ${flowButtonEnabled ? 'translate-x-5' : 'translate-x-0'}`} />
                    </button>
                  </div>

                  {flowButtonEnabled && (
                    <div className="border rounded-lg p-4 space-y-3 bg-green-50 border-green-100">
                      <p className="text-xs text-green-800">
                        A button will be added to the template that opens the selected flow inside WhatsApp.
                      </p>

                      {/* Flow selector */}
                      <div className="space-y-1.5">
                        <label className="text-xs font-medium text-gray-700">Select Flow</label>
                        {publishedFlows.length === 0 ? (
                          <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                            No published flows found. Publish a flow in Flow Builder first.
                          </p>
                        ) : (
                          <div className="relative">
                            <select
                              value={selectedFlowId}
                              onChange={e => setSelectedFlowId(e.target.value)}
                              className="w-full px-3 py-2 pr-8 border rounded-lg text-sm bg-white outline-none appearance-none focus:ring-primary focus:border-primary"
                            >
                              <option value="">— Choose a flow —</option>
                              {publishedFlows.map(f => (
                                <option key={f.id} value={f.id}>{f.name}</option>
                              ))}
                            </select>
                            <ChevronDown className="absolute right-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
                          </div>
                        )}
                      </div>

                      {/* Button label */}
                      <div className="space-y-1.5">
                        <label className="text-xs font-medium text-gray-700">Button Label</label>
                        <input
                          type="text"
                          value={flowButtonText}
                          onChange={e => setFlowButtonText(e.target.value)}
                          placeholder="e.g. Book Appointment"
                          maxLength={25}
                          className="w-full px-3 py-2 border rounded-lg text-sm outline-none focus:ring-primary focus:border-primary"
                        />
                        <p className="text-xs text-gray-400">Max 25 characters</p>
                      </div>
                    </div>
                  )}
                </div>}
                {isCarousel && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <label className="text-sm font-medium text-gray-700 flex items-center gap-1.5">
                        <Zap className="w-4 h-4 text-green-500" />
                        Attach a WhatsApp Flow
                        <span className="text-gray-400 font-normal">(Unavailable for carousel)</span>
                      </label>
                      <button
                        type="button"
                        disabled
                        data-testid="toggle-carousel-flow-unavailable"
                        title="Meta carousel templates do not support WhatsApp Flow buttons"
                        className="relative inline-flex h-6 w-11 shrink-0 cursor-not-allowed rounded-full border-2 border-transparent bg-gray-200 opacity-50"
                      >
                        <span className="pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow-lg" />
                      </button>
                    </div>
                    <p className="text-xs text-gray-500">Meta carousel cards support Quick Reply, URL, and phone buttons, not WhatsApp Flow buttons.</p>
                  </div>
                )}
              </>
            )}

            {isCarousel && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
                Linked Chatbot works with the global Quick Reply buttons. Footer and WhatsApp Flow are shown as unavailable because Meta’s documented carousel format does not support them.
              </div>
            )}

            <div className="bg-blue-50 border border-blue-100 rounded-lg p-4 flex gap-3 text-sm text-blue-800">
              <AlertCircle className="w-5 h-5 shrink-0 text-blue-500" />
              <p>Meta requires approval for all templates. This usually takes a few minutes but can take up to 24 hours.</p>
            </div>
          </div>

          <div className="pt-4 border-t flex justify-end gap-3">
            <button
              type="button"
              onClick={() => navigate('/manage-templates')}
              className="px-4 py-2 border rounded-lg font-medium text-gray-700 hover:bg-gray-50"
              disabled={submitMutation.isPending}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitMutation.isPending}
              className="px-4 py-2 bg-primary text-white rounded-lg font-medium hover:bg-primary/90 shadow-sm flex items-center gap-2 disabled:opacity-60"
            >
              {submitMutation.isPending && <Loader2 className="w-4 h-4 animate-spin" />}
              Submit for Approval
            </button>
          </div>
        </form>
      </div>

      {/* ── Preview ───────────────────────────────────────────────────────────── */}
      <div className="w-full shrink-0 lg:w-[420px] lg:min-h-0 lg:overflow-hidden">
        <div className="space-y-4 lg:h-full lg:overflow-hidden">
          <div className="flex items-center justify-between gap-3">
            <h3 className="font-semibold text-gray-900">Preview</h3>
            <DevicePreviewSelector
              device={previewDevice}
              onChange={device => {
                setPreviewDevice(device);
                setLogoLoadFailed(false);
              }}
            />
          </div>

          <div className="mx-auto flex justify-center">
            <DevicePreviewFrame device={previewDevice}>
              <div className="flex h-full min-h-0 w-full flex-col bg-[#efeae2]">
              <div className="flex h-14 shrink-0 items-center bg-[#075e54] px-3 shadow-sm">
                {previewLogoUrl && !logoLoadFailed ? (
                  <img
                    key={`${previewDevice}-${previewLogoUrl}`}
                    src={previewLogoUrl}
                    alt=""
                    onError={() => setLogoLoadFailed(true)}
                    onLoad={() => setLogoLoadFailed(false)}
                    className="mr-2 h-8 w-8 rounded-full object-cover"
                  />
                ) : (
                  <div className="mr-2 flex h-8 w-8 items-center justify-center rounded-full bg-white/20 text-xs font-semibold text-white">
                    {previewBusinessName.charAt(0).toUpperCase()}
                  </div>
                )}
                <div className="min-w-0 text-white">
                  <div className="truncate text-sm font-medium">{previewBusinessName}</div>
                  <div className="truncate text-[10px] opacity-80">WhatsApp Business</div>
                </div>
              </div>

              <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3">
              <div className="self-start min-w-0 max-w-[90%]">
                {/* Message bubble */}
                <div className={`min-w-0 max-w-full bg-white p-3 text-sm text-gray-800 shadow-sm ${
                  !isAuth && buttonMode === 'CTA' && (ctaUrl.enabled || ctaPhone.enabled)
                    ? 'rounded-lg rounded-tl-none rounded-b-none'
                    : 'rounded-lg rounded-tl-none'
                }`}>
                  {isAuth ? (
                    /* Authentication preview */
                    <div className="space-y-2">
                      <p className="font-semibold text-gray-900">482913 is your verification code.</p>
                      {addSecurityRec && (
                        <p className="text-gray-500 text-xs">For your security, never share this code.</p>
                      )}
                      {enableExpiry && (
                        <p className="text-gray-400 text-xs">This code expires in {codeExpiry} minutes.</p>
                      )}
                      <div className="border-t pt-2 mt-2">
                      {otpType === 'ZERO_TAP' ? (
                        <p className="py-1 text-center text-xs text-gray-500">
                          Zero-Tap delivery to your configured Android app
                        </p>
                      ) : (
                        <button className="w-full py-1 text-center text-sm font-medium text-[#0084ff]">
                          {otpType === 'COPY_CODE' ? '📋 Copy Code' : '✅ Autofill'}
                        </button>
                      )}
                      </div>
                    </div>
                  ) : (
                    /* Marketing / Utility preview */
                    <>
                      {isCarousel && (
                        <div className="mb-2 flex gap-2 overflow-x-auto pb-1">
                          {carouselFiles.map((file, index) => (
                            <div key={index} className="flex h-20 min-w-24 flex-col items-center justify-center gap-1 rounded bg-gray-200 px-2 text-gray-500">
                              {carouselFormats[index] === 'IMAGE' ? <ImageIcon className="h-6 w-6" /> : <Video className="h-6 w-6" />}
                              <span className="max-w-24 truncate text-[9px]">{file?.name || `Card ${index + 1}`}</span>
                            </div>
                          ))}
                        </div>
                      )}
                      {!isCarousel && headerType !== 'NONE' && (
                        <div className="mb-2 w-full aspect-video bg-gray-200 rounded flex items-center justify-center text-gray-400">
                          {headerType === 'IMAGE' && headerPreviewUrl ? (
                            <img src={headerPreviewUrl} alt="Template header preview" className="h-full w-full rounded object-cover" />
                          ) : headerType === 'VIDEO' && headerPreviewUrl ? (
                            <video src={headerPreviewUrl} muted className="h-full w-full rounded object-cover" />
                          ) : headerType === 'DOCUMENT' && headerFile ? (
                            <div className="flex flex-col items-center gap-2 px-4 text-center text-gray-500">
                              <FileText className="h-8 w-8 text-primary" />
                              <span className="line-clamp-2 text-xs font-medium">{headerFile.name}</span>
                            </div>
                          ) : (
                            <>
                              {headerType === 'IMAGE' && <ImageIcon className="w-6 h-6" />}
                              {headerType === 'VIDEO' && <Video className="w-6 h-6" />}
                              {headerType === 'DOCUMENT' && <FileText className="w-6 h-6" />}
                            </>
                          )}
                          {headerType === 'TEXT' && (
                          <span className="break-words p-2 text-center font-bold text-gray-800 [overflow-wrap:anywhere]">
                              {applySamples(headerContent || 'HEADER TEXT', samples)}
                            </span>
                          )}
                        </div>
                      )}
                      <div className="whitespace-pre-wrap leading-relaxed break-words [overflow-wrap:anywhere]">
                        {renderMetaPreview(bodyText, samples)}
                      </div>
                      {footerText && (
                        <div className="mt-2 pt-2 border-t border-gray-100 text-[11px] text-gray-500">
                          {footerText}
                        </div>
                      )}
                    </>
                  )}
                  {!isAuth && flowButtonEnabled && (flowButtonText || selectedFlow) && (
                    <div className="mt-2 pt-2 border-t border-gray-100">
                      <button className="w-full text-center text-[#0084ff] text-sm font-medium py-1 flex items-center justify-center gap-1.5">
                        <Zap className="w-3.5 h-3.5" />
                        {flowButtonText || 'Open Form'}
                      </button>
                    </div>
                  )}
                  <div className="text-[10px] text-gray-400 text-right mt-1">12:00 PM</div>
                </div>

                {/* CTA buttons — attached below bubble with dividers */}
                {!isAuth && buttonMode === 'CTA' && (ctaUrl.enabled || ctaPhone.enabled) && (
                  <div className="bg-white rounded-b-lg shadow-sm overflow-hidden border-t border-gray-100">
                    {ctaUrl.enabled && (
                      <div className="px-3 py-2 text-xs text-[#0084ff] text-center flex items-center justify-center gap-1 border-t border-gray-100 first:border-t-0">
                        <Link className="w-3 h-3" />
                        {ctaUrl.text || 'Visit Website'}
                      </div>
                    )}
                    {ctaPhone.enabled && (
                      <div className="px-3 py-2 text-xs text-[#0084ff] text-center flex items-center justify-center gap-1 border-t border-gray-100">
                        <Phone className="w-3 h-3" />
                        {ctaPhone.text || 'Call Us'}
                      </div>
                    )}
                  </div>
                )}

                {/* Quick Reply pills — appear below bubble */}
                {!isAuth && buttonMode === 'QUICK_REPLY' && quickReplies.some(r => r.trim()) && (
                  <div className="flex flex-wrap gap-1 mt-1.5">
                    {quickReplies.filter(r => r.trim()).map((reply, i) => (
                      <div key={i} className="bg-white rounded-full px-3 py-1 text-[11px] text-[#0084ff] font-medium border border-white shadow-sm whitespace-nowrap">
                        {reply}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
            </div>
            </DevicePreviewFrame>
          </div>

        </div>
      </div>
    </div>
    </div>
  );
}
