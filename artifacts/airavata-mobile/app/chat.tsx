import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  ActivityIndicator,
  FlatList,
  Image,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { VideoView, useVideoPlayer } from 'expo-video';
import * as FileSystem from 'expo-file-system/legacy';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import * as Sharing from 'expo-sharing';
import * as Notifications from 'expo-notifications';
import { saveToAndroidDownloads } from '@/lib/saveToAndroidDownloads';
import { API_DOMAIN } from '@/lib/apiConfig';
import {
  getTenantNotificationSummary,
  listTenantCannedMessages,
  markTenantConversationRead,
  markAllTenantNotificationsRead,
  markTenantNotificationRead,
  listTenantConversationMessages,
  listTenantConversations,
  listTenantTemplates,
  registerTenantPushDevice,
  sendTenantConversationMessage,
  sendTenantTemplateMessage,
  unregisterTenantPushDevice,
} from '@workspace/api-client-react';
import { useColors } from '@/hooks/useColors';
import { clearAuthToken, getAuthToken } from '@/lib/tokenStorage';

type StatusTab = 'Sent' | 'Open' | 'Closed';
type Conversation = Awaited<ReturnType<typeof listTenantConversations>>['conversations'][number];
type Message = Awaited<ReturnType<typeof listTenantConversationMessages>>['messages'][number];
type TenantNotification = Awaited<ReturnType<typeof getTenantNotificationSummary>>['notifications'][number];
type CannedMessage = Awaited<ReturnType<typeof listTenantCannedMessages>>['messages'][number];
type MobileTemplate = Awaited<ReturnType<typeof listTenantTemplates>>['templates'][number];
type PickedAttachment = { uri: string; name: string; mimeType: string; size?: number };
const MAX_UPLOAD_SIZE_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_UPLOAD_SIZE_BYTES = 5 * 1024 * 1024;
const STATUS_TABS: StatusTab[] = ['Sent', 'Open', 'Closed'];
const QUICK_EMOJIS = ['😀', '😂', '😊', '😍', '🥰', '🙏', '👍', '👏', '🎉', '❤️', '💐', '✨', '🌿', '✅', '🙂', '🤝', '🔥', '💯', '😃', '🤗', '💚', '📍', '📞', '🎁'];

function getOversizeMessage(size: number): string {
  const maxMb = MAX_UPLOAD_SIZE_BYTES / (1024 * 1024);
  return `This file is ${(size / (1024 * 1024)).toFixed(1)} MB. The maximum allowed size is ${maxMb} MB.`;
}

function getTemplateVariableIndices(body: string): number[] {
  return [...new Set([...body.matchAll(/\{\{(\d+)\}\}/g)].map(match => Number(match[1])))].sort((a, b) => a - b);
}

function renderTemplatePreview(body: string, values: string[]): string {
  return body.replace(/\{\{(\d+)\}\}/g, (_, rawIndex: string) => {
    const value = values[Number(rawIndex) - 1]?.trim();
    return value || `{{${rawIndex}}}`;
  });
}

export default function LiveChatScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<StatusTab>('Open');
  const [selected, setSelected] = useState<Conversation | null>(null);
  const [draft, setDraft] = useState('');
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [cannedOpen, setCannedOpen] = useState(false);
  const [cannedSearch, setCannedSearch] = useState('');
  const [templateOpen, setTemplateOpen] = useState(false);
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [templateValues, setTemplateValues] = useState<string[]>([]);
  const [attachmentOpen, setAttachmentOpen] = useState(false);
  const [attachment, setAttachment] = useState<PickedAttachment | null>(null);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const uploadTaskRef = useRef<FileSystem.UploadTask | null>(null);
  const uploadCancelledRef = useRef(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const { width: screenWidth } = useWindowDimensions();
  const messageInputRef = useRef<TextInput>(null);

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    let active = true;

    const registerCurrentDevice = async (token: string) => {
      if (!token || !active) return;
      try {
        await registerTenantPushDevice({ token, platform: 'ANDROID' });
      } catch {
        // Push registration can retry the next time the signed-in chat opens.
      }
    };

    void (async () => {
      try {
        await Notifications.setNotificationChannelAsync('customer-replies', {
          name: 'Customer replies',
          importance: Notifications.AndroidImportance.MAX,
          vibrationPattern: [0, 250, 250, 250],
          sound: 'default',
        });
        let permission = await Notifications.getPermissionsAsync();
        if (!permission.granted) permission = await Notifications.requestPermissionsAsync();
        if (!permission.granted) return;
        const deviceToken = await Notifications.getDevicePushTokenAsync();
        await registerCurrentDevice(String(deviceToken.data));
      } catch {
        // Permission denial or unavailable device push services must not block chat.
      }
    })();

    const tokenSubscription = Notifications.addPushTokenListener((token) => {
      void registerCurrentDevice(String(token.data));
    });

    return () => {
      active = false;
      tokenSubscription.remove();
    };
  }, []);

  const conversationsQuery = useQuery({
    queryKey: ['mobile-live-chat-conversations'],
    queryFn: () => listTenantConversations({ cache: 'no-store' }),
    refetchInterval: 10000,
  });
  const conversations = conversationsQuery.data?.conversations ?? [];
  const totalUnreadMessages = conversations.reduce((total, conversation) => total + Math.max(0, conversation.unread), 0);
  const visibleConversations = useMemo(
    () => conversations.filter((conversation) => conversation.tabState === tab.toUpperCase()),
    [conversations, tab],
  );
  const messagesQuery = useQuery({
    queryKey: ['mobile-live-chat-messages', selected?.contactId],
    queryFn: () => listTenantConversationMessages(selected!.contactId, { cache: 'no-store' }),
    enabled: Boolean(selected),
    refetchInterval: 10000,
  });
  const cannedMessagesQuery = useQuery({
    queryKey: ['mobile-canned-messages'],
    queryFn: () => listTenantCannedMessages({ cache: 'no-store' }),
    enabled: Boolean(selected),
    staleTime: 300000,
  });
  const templatesQuery = useQuery({
    queryKey: ['mobile-live-chat-templates'],
    queryFn: () => listTenantTemplates({ cache: 'no-store' }),
    enabled: Boolean(selected),
    staleTime: 60000,
  });
  const cannedMessages = (cannedMessagesQuery.data?.messages ?? []).filter(item => {
    const term = cannedSearch.trim().toLowerCase();
    return !term || item.name.toLowerCase().includes(term) || item.message.toLowerCase().includes(term);
  });
  const approvedTemplates = (templatesQuery.data?.templates ?? []).filter(
    item => item.status.toUpperCase() === 'APPROVED',
  );
  const selectedTemplate = approvedTemplates.find(item => item.id === selectedTemplateId) ?? null;
  const templateVariableIndices = selectedTemplate
    ? getTemplateVariableIndices(selectedTemplate.body)
    : [];
  const notificationQuery = useQuery({
    queryKey: ['mobile-unread-notification-count'],
    queryFn: () => getTenantNotificationSummary({ cache: 'no-store' }),
    refetchInterval: 30000,
  });
  const markReadMutation = useMutation({
    mutationFn: (id: string) => markTenantNotificationRead(id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['mobile-unread-notification-count'] });
    },
  });
  const markConversationReadMutation = useMutation({
    mutationFn: (contactId: string) => markTenantConversationRead(contactId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['mobile-live-chat-conversations'] });
    },
  });
  const markAllReadMutation = useMutation({
    mutationFn: markAllTenantNotificationsRead,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['mobile-unread-notification-count'] });
    },
  });
  const messages = messagesQuery.data?.messages ?? [];
  const sendMutation = useMutation({
    mutationFn: (input: { contactId: string; body: string }) =>
      sendTenantConversationMessage(input.contactId, { body: input.body }),
    onSuccess: async () => {
      setDraft('');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['mobile-live-chat-conversations'] }),
        queryClient.invalidateQueries({ queryKey: ['mobile-live-chat-messages', selected?.contactId] }),
      ]);
    },
  });
  const mediaMutation = useMutation({
    mutationFn: async (input: { contactId: string; file: PickedAttachment; caption: string }) => {
      const fileInfo = await FileSystem.getInfoAsync(input.file.uri);
      const size = input.file.size ?? (fileInfo.exists ? fileInfo.size : undefined);
      if (typeof size !== 'number') {
        throw new Error('Could not determine this file’s size. Please choose it again.');
      }
      if (size > MAX_UPLOAD_SIZE_BYTES) throw new Error(getOversizeMessage(size));

      const token = await getAuthToken();
      if (!token) throw new Error('Your session has expired. Please sign in again.');

      uploadCancelledRef.current = false;
      setUploadProgress(0);
      const caption = input.caption.trim();
      const task = FileSystem.createUploadTask(
        `https://${API_DOMAIN}/api/conversations/${input.contactId}/media`,
        input.file.uri,
        {
          uploadType: FileSystem.FileSystemUploadType.MULTIPART,
          fieldName: 'file',
          mimeType: input.file.mimeType,
          headers: { Authorization: `Bearer ${token}` },
          ...(caption ? { parameters: { caption } } : {}),
        },
        progress => {
          if (progress.totalBytesExpectedToSend > 0) {
            setUploadProgress(Math.min(100, (progress.totalBytesSent / progress.totalBytesExpectedToSend) * 100));
          }
        },
      );
      uploadTaskRef.current = task;
      try {
        const result = await task.uploadAsync();
        if (!result) {
          throw new Error(uploadCancelledRef.current ? 'Upload cancelled.' : 'Upload did not return a response.');
        }

        let response: { error?: string } & Record<string, unknown> = {};
        try {
          response = JSON.parse(result.body) as typeof response;
        } catch {
          // Preserve the HTTP status if the server returned a non-JSON response.
        }
        if (result.status < 200 || result.status >= 300) {
          throw new Error(response.error || `Upload failed (HTTP ${result.status}).`);
        }
        return response;
      } finally {
        uploadTaskRef.current = null;
        setUploadProgress(null);
      }
    },
    onSuccess: async (_result, input) => {
      setDraft('');
      setAttachment(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['mobile-live-chat-conversations'] }),
        queryClient.invalidateQueries({ queryKey: ['mobile-live-chat-messages', input.contactId] }),
      ]);
    },
  });
  const templateMutation = useMutation({
    mutationFn: (input: { templateId: string; contactId: string; phone: string; variables: string[] }) =>
      sendTenantTemplateMessage({
        templateId: input.templateId,
        to: input.phone,
        variables: input.variables,
      }),
    onSuccess: async (_result, input) => {
      setTemplateOpen(false);
      setSelectedTemplateId('');
      setTemplateValues([]);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['mobile-live-chat-conversations'] }),
        queryClient.invalidateQueries({ queryKey: ['mobile-live-chat-messages', input.contactId] }),
      ]);
      Alert.alert('Template sent', 'WhatsApp accepted the template message.');
    },
  });
  const signOut = async () => {
    if (Platform.OS === 'android') {
      try {
        const token = await Notifications.getDevicePushTokenAsync();
        await unregisterTenantPushDevice({ token: String(token.data), platform: 'ANDROID' });
      } catch {
        // Sign-out must still complete if push-token removal is unavailable.
      }
    }
    await clearAuthToken();
    router.replace('/');
  };
  const send = () => {
    const body = draft.trim();
    if (!selected || !body || sendMutation.isPending || !selected.windowOpen) return;
    sendMutation.mutate({ contactId: selected.contactId, body });
  };
  const sendAttachment = () => {
    if (!selected || !attachment || !selected.windowOpen || mediaMutation.isPending) return;
    uploadCancelledRef.current = false;
    mediaMutation.mutate({ contactId: selected.contactId, file: attachment, caption: draft.trim() });
  };
  const cancelAttachmentUpload = () => {
    if (!uploadTaskRef.current) return;
    uploadCancelledRef.current = true;
    void uploadTaskRef.current.cancelAsync().catch(() => undefined);
  };
  const selectTemplate = (template: MobileTemplate) => {
    const indices = getTemplateVariableIndices(template.body);
    const isAuth = template.category.toUpperCase() === 'AUTHENTICATION';
    const values = isAuth
      ? [String(Math.floor(100000 + Math.random() * 900000))]
      : indices.map(() => '');
    setSelectedTemplateId(template.id);
    setTemplateValues(values);
  };
  const sendTemplate = () => {
    if (!selected || !selectedTemplate || templateMutation.isPending) return;
    const isAuth = selectedTemplate.category.toUpperCase() === 'AUTHENTICATION';
    const indices = isAuth ? [1] : templateVariableIndices;
    const missing = indices.findIndex((_index, position) => !templateValues[position]?.trim());
    if (missing >= 0) {
      Alert.alert('Missing template value', `Fill in variable {{${indices[missing]}}} before sending.`);
      return;
    }
    templateMutation.mutate({
      templateId: selectedTemplate.id,
      contactId: selected.contactId,
      phone: selected.contactPhone,
      variables: templateValues.map(value => value.trim()),
    });
  };
  const choosePhotoOrVideo = async () => {
    setAttachmentOpen(false);
    try {
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted) {
        Alert.alert('Permission needed', 'Allow photo and video access to attach media.');
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images', 'videos'],
        quality: 1,
        allowsEditing: false,
      });
      if (result.canceled || !result.assets[0]) return;
      const asset = result.assets[0];
      const mimeType = asset.mimeType ?? (asset.type === 'video' ? 'video/mp4' : 'image/jpeg');
      const maxBytes = mimeType.startsWith('image/') ? MAX_IMAGE_UPLOAD_SIZE_BYTES : MAX_UPLOAD_SIZE_BYTES;
      if (asset.fileSize && asset.fileSize > maxBytes) {
        Alert.alert('File too large', mimeType.startsWith('image/') ? 'WhatsApp images must be 5 MB or smaller.' : 'WhatsApp videos must be 16 MB or smaller.');
        return;
      }
      setAttachment({
        uri: asset.uri,
        name: asset.fileName ?? `attachment.${mimeType === 'video/mp4' ? 'mp4' : 'jpg'}`,
        mimeType,
        size: asset.fileSize ?? undefined,
      });
    } catch {
      Alert.alert('Could not open media', 'Please try selecting the photo or video again.');
    }
  };
  const chooseDocument = async () => {
    setAttachmentOpen(false);
    try {
      const result = await DocumentPicker.getDocumentAsync({ type: '*/*', copyToCacheDirectory: true });
      if (result.canceled || !result.assets[0]) return;
      const asset = result.assets[0];
      if (asset.size && asset.size > MAX_UPLOAD_SIZE_BYTES) {
        Alert.alert('File too large', getOversizeMessage(asset.size));
        return;
      }
      setAttachment({
        uri: asset.uri,
        name: asset.name,
        mimeType: asset.mimeType ?? 'application/octet-stream',
        size: asset.size ?? undefined,
      });
    } catch {
      Alert.alert('Could not open files', 'Please try selecting the attachment again.');
    }
  };
  const openConversation = (conversation: Conversation) => {
    setSelected(conversation);
    if (conversation.unread > 0) markConversationReadMutation.mutate(conversation.contactId);
  };
  const webInsets = Platform.OS === 'web' ? { paddingTop: 67, paddingBottom: 34 } : null;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.background }, webInsets]}>
      {selected ? (
        <KeyboardAvoidingView style={styles.fill} behavior="padding" keyboardVerticalOffset={0}>
          <View style={[styles.threadHeader, { borderBottomColor: colors.border, backgroundColor: colors.card }]}>
            <Pressable accessibilityLabel="Back to conversations" onPress={() => setSelected(null)} style={styles.iconButton}>
              <Feather name="arrow-left" size={21} color={colors.foreground} />
            </Pressable>
            <View style={styles.headerContact}>
              <Text numberOfLines={1} style={[styles.headerName, { color: colors.foreground }]}>{selected.contactName}</Text>
              <Text selectable numberOfLines={1} style={[styles.smallText, { color: selected.windowOpen ? colors.primary : colors.mutedForeground }]}>
                {selected.contactPhone} · {selected.windowOpen ? '24h window open' : '24h window closed'}
              </Text>
            </View>
            <NotificationCount count={totalUnreadMessages} colors={colors} onPress={() => setNotificationsOpen(true)} />
          </View>
          {messagesQuery.isError ? (
            <ErrorPanel message="Could not load this conversation." onRetry={() => void messagesQuery.refetch()} colors={colors} />
          ) : messagesQuery.isLoading ? (
            <View style={styles.center}><ActivityIndicator color={colors.primary} /></View>
          ) : messages.length === 0 ? (
            <View style={styles.center}><Text style={[styles.mutedText, { color: colors.mutedForeground }]}>No messages yet.</Text></View>
          ) : (
            <FlatList
              data={[...messages].reverse()}
              inverted
              keyExtractor={(message) => message.id}
              contentContainerStyle={styles.messageList}
              keyboardDismissMode="interactive"
              keyboardShouldPersistTaps="handled"
              renderItem={({ item }) => <MessageBubble message={item} colors={colors} />}
            />
          )}
          <View style={[styles.composer, { backgroundColor: colors.card, borderTopColor: colors.border, paddingBottom: Math.max(insets.bottom, 10) }]}>
            {!selected.windowOpen ? (
              <Text style={[styles.closedNotice, { color: colors.mutedForeground }]}>The 24-hour reply window is closed. Send an approved template to continue.</Text>
            ) : null}
            {attachment ? (
              <View style={[styles.attachmentPreview, { backgroundColor: colors.background, borderColor: colors.border }]}>
                <Feather name="paperclip" size={16} color={colors.primary} />
                <View style={styles.attachmentDetails}>
                  <Text numberOfLines={1} style={[styles.attachmentName, { color: colors.foreground }]}>{attachment.name}</Text>
                  <Text style={[styles.smallText, { color: colors.mutedForeground }]}>
                    {attachment.size ? `${(attachment.size / (1024 * 1024)).toFixed(1)} MB` : attachment.mimeType}
                  </Text>
                </View>
                {mediaMutation.isPending ? (
                  uploadProgress !== null ? (
                    <Pressable testID="cancel-media-upload" accessibilityRole="button" accessibilityLabel="Cancel upload" onPress={cancelAttachmentUpload} style={styles.cancelUploadButton}>
                      <Text style={{ color: colors.destructive, fontSize: 12, fontWeight: '600' }}>Cancel</Text>
                    </Pressable>
                  ) : <ActivityIndicator size="small" color={colors.primary} />
                ) : (
                  <Pressable accessibilityLabel="Remove attachment" onPress={() => setAttachment(null)} style={styles.iconButton}>
                    <Feather name="x" size={18} color={colors.mutedForeground} />
                  </Pressable>
                )}
              </View>
            ) : null}
            {uploadProgress !== null ? (
              <View style={styles.uploadProgressBlock}>
                <Text style={[styles.smallText, { color: colors.mutedForeground }]}>Uploading {Math.round(uploadProgress)}%</Text>
                <View style={styles.uploadProgressTrack}>
                  <View style={[styles.uploadProgressFill, { width: `${uploadProgress}%`, backgroundColor: colors.primary }]} />
                </View>
              </View>
            ) : null}
            <View style={styles.composerActions}>
              <Pressable testID="live-chat-emoji-button" accessibilityLabel="Open emoji picker" onPress={() => setEmojiOpen(true)} style={styles.composerIcon}>
                <Feather name="smile" size={21} color={colors.mutedForeground} />
              </Pressable>
              <Pressable testID="live-chat-quick-replies-button" accessibilityLabel="Open quick replies" onPress={() => { setCannedSearch(''); setCannedOpen(true); }} style={styles.composerIcon}>
                <Feather name="message-square" size={20} color={colors.mutedForeground} />
              </Pressable>
              <Pressable testID="live-chat-template-button" accessibilityLabel="Send template" onPress={() => { setSelectedTemplateId(''); setTemplateValues([]); setTemplateOpen(true); }} style={styles.composerIcon}>
                <Feather name="file-text" size={20} color={colors.mutedForeground} />
              </Pressable>
              <Pressable testID="live-chat-attachment-button" accessibilityLabel="Attach a file" disabled={!selected.windowOpen} onPress={() => setAttachmentOpen(true)} style={[styles.composerIcon, !selected.windowOpen && styles.disabledIcon]}>
                <Feather name="paperclip" size={20} color={colors.mutedForeground} />
              </Pressable>
            </View>
            <View style={styles.composerInputRow}>
              <TextInput
                accessibilityLabel="Type a message"
                ref={messageInputRef}
                editable={selected.windowOpen && !sendMutation.isPending && !mediaMutation.isPending}
                onChangeText={setDraft}
                onSubmitEditing={send}
                contextMenuHidden={false}
                placeholder={attachment ? 'Add a caption...' : 'Type a message...'}
                placeholderTextColor={colors.mutedForeground}
                returnKeyType="send"
                style={[styles.messageInput, { backgroundColor: colors.background, borderColor: colors.border, color: colors.foreground }]}
                value={draft}
              />
              <Pressable
                accessibilityLabel="Send message"
                disabled={(!draft.trim() && !attachment) || !selected.windowOpen || sendMutation.isPending || mediaMutation.isPending}
                onPress={attachment ? sendAttachment : send}
                style={[styles.sendButton, { backgroundColor: colors.primary, opacity: (!draft.trim() && !attachment) || !selected.windowOpen ? 0.45 : 1 }]}
              >
                {sendMutation.isPending || mediaMutation.isPending ? <ActivityIndicator size="small" color={colors.primaryForeground} /> : <Feather name="send" size={17} color={colors.primaryForeground} />}
              </Pressable>
            </View>
            {sendMutation.isError ? <Text style={[styles.sendError, { color: colors.destructive }]}>{sendMutation.error.message}</Text> : null}
            {mediaMutation.isError && !uploadCancelledRef.current ? <Text style={[styles.sendError, { color: colors.destructive }]}>{mediaMutation.error.message}</Text> : null}
          </View>
          <Modal visible={emojiOpen} transparent animationType="fade" onRequestClose={() => setEmojiOpen(false)}>
            <Pressable style={styles.modalScrim} onPress={() => setEmojiOpen(false)}>
              <Pressable onPress={event => event.stopPropagation()} style={[styles.bottomSheet, { backgroundColor: colors.card, borderColor: colors.border }]}>
                <SheetHeading title="Add an emoji" onClose={() => setEmojiOpen(false)} colors={colors} />
                <View style={styles.emojiGrid}>
                  {QUICK_EMOJIS.map(emoji => (
                    <Pressable key={emoji} accessibilityLabel={`Insert ${emoji}`} onPress={() => { setDraft(value => value + emoji); setEmojiOpen(false); }} style={styles.emojiCell}>
                      <Text style={styles.emojiText}>{emoji}</Text>
                    </Pressable>
                  ))}
                </View>
              </Pressable>
            </Pressable>
          </Modal>
          <Modal visible={cannedOpen} transparent animationType="slide" onRequestClose={() => setCannedOpen(false)}>
            <Pressable style={styles.modalScrim} onPress={() => setCannedOpen(false)}>
              <Pressable onPress={event => event.stopPropagation()} style={[styles.bottomSheet, { backgroundColor: colors.card, borderColor: colors.border }]}>
                <SheetHeading title="Quick replies" onClose={() => setCannedOpen(false)} colors={colors} />
                <TextInput value={cannedSearch} onChangeText={setCannedSearch} placeholder="Search saved replies" placeholderTextColor={colors.mutedForeground} style={[styles.sheetSearch, { color: colors.foreground, borderColor: colors.border }]} />
                {cannedMessagesQuery.isLoading ? <ActivityIndicator color={colors.primary} style={styles.sheetLoading} /> : cannedMessagesQuery.isError ? (
                  <Pressable onPress={() => void cannedMessagesQuery.refetch()} style={styles.sheetEmpty}><Text style={{ color: colors.destructive }}>Could not load replies. Tap to retry.</Text></Pressable>
                ) : cannedMessages.length === 0 ? (
                  <View style={styles.sheetEmpty}><Text style={{ color: colors.mutedForeground }}>No saved replies found.</Text></View>
                ) : (
                  <ScrollView keyboardShouldPersistTaps="handled" style={styles.sheetList}>
                    {cannedMessages.map(item => (
                      <Pressable key={item.id} onPress={() => { setDraft(value => value.trim() ? `${value.trim()}\n${item.message}` : item.message); setCannedOpen(false); }} style={[styles.listOption, { borderBottomColor: colors.border }]}>
                        <Text style={[styles.optionTitle, { color: colors.foreground }]}>{item.name}</Text>
                        <Text numberOfLines={2} style={[styles.optionBody, { color: colors.mutedForeground }]}>{item.message}</Text>
                      </Pressable>
                    ))}
                  </ScrollView>
                )}
              </Pressable>
            </Pressable>
          </Modal>
          <Modal visible={templateOpen} transparent animationType="slide" onRequestClose={() => setTemplateOpen(false)}>
            <Pressable style={styles.modalScrim} onPress={() => setTemplateOpen(false)}>
              <Pressable onPress={event => event.stopPropagation()} style={[styles.bottomSheet, styles.templateSheet, { backgroundColor: colors.card, borderColor: colors.border }]}>
                <SheetHeading title="Send template" onClose={() => setTemplateOpen(false)} colors={colors} />
                {templatesQuery.isLoading ? <ActivityIndicator color={colors.primary} style={styles.sheetLoading} /> : templatesQuery.isError ? (
                  <Pressable onPress={() => void templatesQuery.refetch()} style={styles.sheetEmpty}><Text style={{ color: colors.destructive }}>Could not load templates. Tap to retry.</Text></Pressable>
                ) : approvedTemplates.length === 0 ? (
                  <View style={styles.sheetEmpty}><Text style={{ color: colors.mutedForeground }}>No approved templates are available.</Text></View>
                ) : (
                  <ScrollView keyboardShouldPersistTaps="handled" style={styles.sheetList}>
                    {approvedTemplates.map(template => (
                      <Pressable key={template.id} onPress={() => selectTemplate(template)} style={[styles.listOption, { borderBottomColor: colors.border, backgroundColor: template.id === selectedTemplateId ? colors.secondary : 'transparent' }]}>
                        <Text style={[styles.optionTitle, { color: colors.foreground }]}>{template.name}</Text>
                        <Text style={[styles.optionBody, { color: colors.mutedForeground }]}>{template.category} · {template.language}</Text>
                      </Pressable>
                    ))}
                    {selectedTemplate ? (
                      <View style={[styles.templatePreview, { backgroundColor: colors.background, borderColor: colors.border }]}>
                        <Text style={[styles.optionTitle, { color: colors.foreground }]}>Preview</Text>
                        <Text style={[styles.optionBody, { color: colors.foreground }]}>{renderTemplatePreview(selectedTemplate.body, templateValues)}</Text>
                      </View>
                    ) : null}
                    {selectedTemplate && selectedTemplate.category.toUpperCase() !== 'AUTHENTICATION' ? templateVariableIndices.map((index, position) => (
                      <View key={`${selectedTemplate.id}-${index}`} style={styles.templateField}>
                        <Text style={[styles.optionBody, { color: colors.foreground }]}>Variable {`{{${index}}}`}</Text>
                        <TextInput value={templateValues[position] ?? ''} onChangeText={value => setTemplateValues(current => current.map((item, i) => i === position ? value : item))} placeholder={`Enter value for {{${index}}}`} placeholderTextColor={colors.mutedForeground} style={[styles.sheetSearch, { color: colors.foreground, borderColor: colors.border }]} />
                      </View>
                    )) : null}
                    {selectedTemplate?.category.toUpperCase() === 'AUTHENTICATION' ? (
                      <View style={styles.templateField}>
                        <Text style={[styles.optionBody, { color: colors.foreground }]}>One-time code</Text>
                        <TextInput value={templateValues[0] ?? ''} keyboardType="number-pad" onChangeText={value => setTemplateValues([value])} style={[styles.sheetSearch, { color: colors.foreground, borderColor: colors.border }]} />
                      </View>
                    ) : null}
                  </ScrollView>
                )}
                {templateMutation.isError ? <Text style={[styles.sendError, { color: colors.destructive }]}>{templateMutation.error.message}</Text> : null}
                <Pressable accessibilityRole="button" disabled={!selectedTemplate || templateMutation.isPending} onPress={sendTemplate} style={[styles.sheetPrimaryButton, { backgroundColor: colors.primary, opacity: selectedTemplate && !templateMutation.isPending ? 1 : 0.5 }]}>
                  {templateMutation.isPending ? <ActivityIndicator color={colors.primaryForeground} /> : <Text style={{ color: colors.primaryForeground, fontWeight: '700' }}>Send to {selected.contactName}</Text>}
                </Pressable>
              </Pressable>
            </Pressable>
          </Modal>
          <Modal visible={attachmentOpen} transparent animationType="slide" onRequestClose={() => setAttachmentOpen(false)}>
            <Pressable style={styles.modalScrim} onPress={() => setAttachmentOpen(false)}>
              <Pressable onPress={event => event.stopPropagation()} style={[styles.bottomSheet, { backgroundColor: colors.card, borderColor: colors.border }]}>
                <SheetHeading title="Attach a file" onClose={() => setAttachmentOpen(false)} colors={colors} />
                <Pressable onPress={() => void choosePhotoOrVideo()} style={[styles.listOption, { borderBottomColor: colors.border }]}>
                  <Text style={[styles.optionTitle, { color: colors.foreground }]}>Photos and videos</Text>
                  <Text style={[styles.optionBody, { color: colors.mutedForeground }]}>Choose from your photo library</Text>
                </Pressable>
                <Pressable onPress={() => void chooseDocument()} style={[styles.listOption, { borderBottomColor: colors.border }]}>
                  <Text style={[styles.optionTitle, { color: colors.foreground }]}>Documents and audio</Text>
                  <Text style={[styles.optionBody, { color: colors.mutedForeground }]}>Choose a file from this device</Text>
                </Pressable>
              </Pressable>
            </Pressable>
          </Modal>
        </KeyboardAvoidingView>
      ) : (
        <View style={styles.fill}>
          <View style={[styles.topHeader, { backgroundColor: colors.card, borderBottomColor: colors.border }]}>
            <View>
              <Text style={[styles.pageTitle, { color: colors.foreground }]}>Live Chat</Text>
              <Text style={[styles.smallText, { color: colors.mutedForeground }]}>WhatsApp conversations</Text>
            </View>
            <View style={styles.headerActions}>
              <NotificationCount count={totalUnreadMessages} colors={colors} onPress={() => setNotificationsOpen(true)} />
              <Pressable accessibilityLabel="Sign out" onPress={() => void signOut()} style={styles.iconButton}>
                <Feather name="log-out" size={20} color={colors.mutedForeground} />
              </Pressable>
            </View>
          </View>
          <View style={[styles.tabs, { backgroundColor: colors.card, borderBottomColor: colors.border }]}>
            {STATUS_TABS.map((status) => {
              const count = conversations.filter((conversation) => conversation.tabState === status.toUpperCase()).length;
              const active = tab === status;
              return (
                <Pressable key={status} accessibilityRole="tab" accessibilityState={{ selected: active }} onPress={() => setTab(status)} style={[styles.tab, active && { borderBottomColor: colors.primary }]}>
                  <Text style={[styles.tabText, { color: active ? colors.primary : colors.mutedForeground }]}>{status} ({count})</Text>
                </Pressable>
              );
            })}
          </View>
          {conversationsQuery.isLoading ? (
            <View style={styles.center}><ActivityIndicator color={colors.primary} /></View>
          ) : conversationsQuery.isError ? (
            <ErrorPanel message="Could not load conversations." onRetry={() => void conversationsQuery.refetch()} colors={colors} />
          ) : visibleConversations.length === 0 ? (
            <View style={styles.center}>
              <Feather name="message-circle" size={30} color={colors.mutedForeground} />
              <Text style={[styles.emptyTitle, { color: colors.foreground }]}>No {tab.toLowerCase()} conversations</Text>
              <Text style={[styles.mutedText, { color: colors.mutedForeground }]}>Conversations will appear here when they match this tab.</Text>
            </View>
          ) : (
            <FlatList
              data={visibleConversations}
              keyExtractor={(conversation) => conversation.contactId}
              refreshControl={<RefreshControl refreshing={conversationsQuery.isRefetching} onRefresh={() => void conversationsQuery.refetch()} tintColor={colors.primary} />}
              renderItem={({ item }) => (
                <Pressable onPress={() => openConversation(item)} style={({ pressed }) => [styles.conversationRow, { backgroundColor: colors.background, borderBottomColor: colors.border, opacity: pressed ? 0.7 : 1 }]}>
                  <View style={[styles.avatar, { backgroundColor: colors.secondary }]}><Text style={[styles.avatarText, { color: colors.primary }]}>{item.contactName.trim().charAt(0).toUpperCase() || '?'}</Text></View>
                  <View style={styles.conversationDetails}>
                    <View style={styles.conversationTitleRow}>
                      <Text numberOfLines={1} style={[styles.contactName, { color: colors.foreground }]}>{item.contactName}</Text>
                      <Text style={[styles.smallText, { color: colors.mutedForeground }]}>{formatTime(item.lastMessageAt)}</Text>
                    </View>
                    <View style={styles.conversationTitleRow}>
                      <Text numberOfLines={1} style={[styles.lastMessage, { color: colors.mutedForeground }]}>{item.lastMessage || item.contactPhone}</Text>
                      {item.unread > 0 ? <View style={[styles.unreadBadge, { backgroundColor: colors.primary }]}><Text style={[styles.unreadText, { color: colors.primaryForeground }]}>{item.unread}</Text></View> : null}
                    </View>
                  </View>
                </Pressable>
              )}
            />
          )}
        </View>
      )}
      <NotificationSheet
        visible={notificationsOpen}
        notifications={notificationQuery.data?.notifications ?? []}
        unreadCount={notificationQuery.data?.unreadCount ?? 0}
        loading={notificationQuery.isLoading}
        error={notificationQuery.isError}
        markingAll={markAllReadMutation.isPending}
        markingId={markReadMutation.variables}
        width={screenWidth}
        colors={colors}
        onClose={() => setNotificationsOpen(false)}
        onRetry={() => void notificationQuery.refetch()}
        onMarkRead={(id) => markReadMutation.mutate(id)}
        onMarkAllRead={() => markAllReadMutation.mutate(undefined)}
      />
    </SafeAreaView>
  );
}

function MessageBubble({ message, colors }: { message: Message; colors: ReturnType<typeof useColors> }) {
  const outgoing = message.direction === 'OUTBOUND';
  const mediaPlaceholder = Boolean(message.mediaType) && /^\[(image|video|document|audio)\]$/i.test(message.body.trim());
  return (
    <View style={[styles.messageRow, outgoing ? styles.outgoingRow : styles.incomingRow]}>
      <View style={[styles.bubble, { backgroundColor: outgoing ? colors.whatsappOutgoing : colors.whatsappIncoming, borderColor: colors.border }]}>
        {message.mediaType ? <MessageMedia message={message} colors={colors} /> : null}
        {message.body && !mediaPlaceholder ? <Text selectable style={[styles.messageText, { color: colors.foreground }]}>{message.body}</Text> : null}
        <Text style={[styles.timeText, { color: colors.mutedForeground }]}>{formatTime(message.createdAt)}</Text>
      </View>
    </View>
  );
}

function MessageMedia({ message, colors }: { message: Message; colors: ReturnType<typeof useColors> }) {
  const insets = useSafeAreaInsets();
  const { width: screenWidth } = useWindowDimensions();
  const attachmentWidth = Math.min(260, Math.max(180, screenWidth - 100));
  const [headers, setHeaders] = useState<Record<string, string>>({});
  const [imageOpen, setImageOpen] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [authReady, setAuthReady] = useState(false);
  const uri = getMessageMediaUrl(message);
  const type = message.mediaType?.toLowerCase() ?? 'document';
  const requiresAuth = Boolean(uri && isTenantApiUrl(uri, API_DOMAIN));

  useEffect(() => {
    if (!requiresAuth) {
      setAuthReady(true);
      return;
    }
    let mounted = true;
    void getAuthToken().then((token) => {
      if (!mounted) return;
      if (token) setHeaders({ Authorization: `Bearer ${token}` });
      setAuthReady(true);
    }).catch(() => {
      if (mounted) setAuthReady(true);
    });
    return () => { mounted = false; };
  }, [requiresAuth]);

  const downloadAndShare = async () => {
    if (!uri || (requiresAuth && !headers.Authorization)) {
      Alert.alert('Attachment unavailable', 'This file could not be loaded for this tenant.');
      return;
    }
    if (!FileSystem.cacheDirectory) {
      Alert.alert('Download unavailable', 'Local file storage is not available on this device.');
      return;
    }
    setDownloading(true);
    try {
      const extension = type === 'image' ? '.jpg' : type === 'video' ? '.mp4' : type === 'audio' ? '.m4a' : '.bin';
      let safeName = (message.mediaFilename || `${type}-attachment${extension}`).replace(/[^\w.-]/g, '_');
      if (!safeName.includes('.')) safeName += extension;
      const target = `${FileSystem.cacheDirectory}${Date.now()}-${safeName}`;
      const result = await FileSystem.downloadAsync(uri, target, { headers });
      if (Platform.OS === 'android') {
        const saveType = type === 'image' || type === 'video' || type === 'audio' ? type : 'document';
        const saveResult = await saveToAndroidDownloads(result.uri, safeName, saveType);
        if (saveResult === 'saved') {
          Alert.alert('Download complete', 'Saved to the folder you selected.');
        } else {
          Alert.alert('Download cancelled', 'Choose a folder, such as Downloads, to save this attachment.');
        }
        return;
      }
      if (!(await Sharing.isAvailableAsync())) {
        Alert.alert('Sharing unavailable', 'This device cannot open the downloaded attachment.');
        return;
      }
      await Sharing.shareAsync(result.uri, { dialogTitle: message.mediaFilename || 'Save attachment' });
    } catch {
      Alert.alert('Could not open attachment', 'Please try again when your connection is available.');
    } finally {
      setDownloading(false);
    }
  };

  if (!authReady) {
    return <View style={styles.mediaLoading}><ActivityIndicator size="small" color={colors.primary} /></View>;
  }

  if (type === 'image') {
    return uri ? (
      <View style={styles.mediaAttachment}>
        <Pressable accessibilityLabel={`Open image ${message.mediaFilename ?? ''}`} onPress={() => setImageOpen(true)}>
          <Image source={{ uri, headers }} resizeMode="contain" style={[styles.mediaImage, { width: attachmentWidth, height: Math.min(220, attachmentWidth * 0.85) }]} />
        </Pressable>
        <DownloadButton loading={downloading} colors={colors} onPress={() => void downloadAndShare()} />
        <Modal visible={imageOpen} transparent animationType="fade" onRequestClose={() => setImageOpen(false)}>
          <View style={[styles.imageModal, { backgroundColor: colors.foreground }]}>
            <Pressable accessibilityLabel="Close image preview" onPress={() => setImageOpen(false)} style={[styles.modalClose, { top: insets.top + 8, right: insets.right + 12 }]}>
              <Feather name="x" size={25} color={colors.primaryForeground} />
            </Pressable>
            <Image source={{ uri, headers }} resizeMode="contain" style={styles.fullImage} />
            {message.mediaFilename ? <Text numberOfLines={1} style={[styles.modalFilename, { color: colors.primaryForeground }]}>{message.mediaFilename}</Text> : null}
          </View>
        </Modal>
      </View>
    ) : <UnavailableAttachment label={message.mediaFilename || 'Image'} colors={colors} />;
  }

  if (type === 'video' && uri) {
    return (
      <View style={styles.mediaAttachment}>
        <VideoAttachment uri={uri} headers={headers} width={attachmentWidth} />
        <DownloadButton loading={downloading} colors={colors} onPress={() => void downloadAndShare()} />
      </View>
    );
  }
  if (type === 'audio' && uri) {
    return <AudioAttachment uri={uri} headers={headers} filename={message.mediaFilename} colors={colors} maxWidth={Math.max(190, screenWidth - 96)} downloading={downloading} onDownload={() => void downloadAndShare()} />;
  }

  const title = message.mediaFilename || `${type} attachment`;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Open ${title}`} onPress={() => void downloadAndShare()} style={[styles.fileCard, { borderColor: colors.border, maxWidth: Math.max(190, screenWidth - 96) }]}>
      <Feather name={type === 'video' ? 'video' : type === 'audio' ? 'volume-2' : 'file-text'} size={20} color={colors.primary} />
      <View style={styles.fileDetails}>
        <Text numberOfLines={1} style={[styles.fileName, { color: colors.foreground }]}>{title}</Text>
        <Text style={[styles.smallText, { color: colors.mutedForeground }]}>{downloading ? 'Saving…' : uri ? 'Tap to download' : 'File unavailable'}</Text>
      </View>
      {downloading ? <ActivityIndicator size="small" color={colors.primary} /> : <Feather name="download" size={18} color={colors.primary} />}
    </Pressable>
  );
}

function VideoAttachment({ uri, headers, width }: { uri: string; headers: Record<string, string>; width: number }) {
  const player = useVideoPlayer({ uri, headers }, (instance) => { instance.loop = false; });
  return <VideoView player={player} nativeControls contentFit="contain" style={[styles.video, { width, height: width * 0.72 }]} />;
}

function AudioAttachment({ uri, headers, filename, colors, maxWidth, downloading, onDownload }: {
  uri: string;
  headers: Record<string, string>;
  filename?: string | null;
  colors: ReturnType<typeof useColors>;
  maxWidth: number;
  downloading: boolean;
  onDownload: () => void;
}) {
  const player = useAudioPlayer({ uri, headers }, { updateInterval: 500 });
  const status = useAudioPlayerStatus(player);
  return (
    <View style={[styles.fileCard, { borderColor: colors.border, maxWidth }]}>
      <Pressable
        accessibilityLabel={status.playing ? 'Pause audio attachment' : 'Play audio attachment'}
        onPress={() => status.playing ? player.pause() : player.play()}
        style={styles.audioPlayButton}
      >
        <Feather name={status.playing ? 'pause' : 'play'} size={19} color={colors.primary} />
      </Pressable>
      <View style={styles.fileDetails}>
        <Text numberOfLines={1} style={[styles.fileName, { color: colors.foreground }]}>{filename || 'Audio message'}</Text>
        <Text style={[styles.smallText, { color: colors.mutedForeground }]}>
          {status.isLoaded ? `${formatDuration(status.currentTime)} / ${formatDuration(status.duration)}` : 'Loading audio…'}
        </Text>
      </View>
      <DownloadButton loading={downloading} colors={colors} onPress={onDownload} />
    </View>
  );
}

function DownloadButton({ loading, colors, onPress }: { loading: boolean; colors: ReturnType<typeof useColors>; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel="Download attachment" disabled={loading} onPress={onPress} style={styles.downloadButton}>
      {loading ? <ActivityIndicator size="small" color={colors.primary} /> : <Feather name="download" size={19} color={colors.primary} />}
    </Pressable>
  );
}

function UnavailableAttachment({ label, colors }: { label: string; colors: ReturnType<typeof useColors> }) {
  return (
    <View style={[styles.fileCard, { borderColor: colors.border }]}>
      <Feather name="image" size={20} color={colors.mutedForeground} />
      <Text numberOfLines={1} style={[styles.fileName, { color: colors.mutedForeground }]}>{label} unavailable</Text>
    </View>
  );
}

function getMessageMediaUrl(message: Message): string | null {
  if (message.mediaId) {
    return `https://${API_DOMAIN}/api/media/proxy?mediaId=${encodeURIComponent(message.mediaId)}`;
  }
  return message.mediaUrl && /^https?:\/\//i.test(message.mediaUrl) ? message.mediaUrl : null;
}

function isTenantApiUrl(uri: string, domain: string | undefined): boolean {
  if (!domain) return false;
  try {
    return new URL(uri).host === domain;
  } catch {
    return false;
  }
}

function ErrorPanel({ message, onRetry, colors }: { message: string; onRetry: () => void; colors: ReturnType<typeof useColors> }) {
  return (
    <View style={styles.center}>
      <Text style={[styles.mutedText, { color: colors.destructive }]}>{message}</Text>
      <Pressable onPress={onRetry} style={[styles.retryButton, { borderColor: colors.border }]}><Text style={{ color: colors.primary, fontWeight: '700' }}>Retry</Text></Pressable>
    </View>
  );
}

function SheetHeading({ title, onClose, colors }: { title: string; onClose: () => void; colors: ReturnType<typeof useColors> }) {
  return (
    <View style={[styles.sheetHeader, { borderBottomColor: colors.border }]}>
      <Text style={[styles.sheetTitle, { color: colors.foreground }]}>{title}</Text>
      <Pressable accessibilityLabel={`Close ${title}`} onPress={onClose} style={styles.iconButton}>
        <Feather name="x" size={22} color={colors.mutedForeground} />
      </Pressable>
    </View>
  );
}

function NotificationCount({ count, colors, onPress }: { count: number; colors: ReturnType<typeof useColors>; onPress: () => void }) {
  return (
    <Pressable accessibilityLabel={`Notifications, ${count} unread`} accessibilityRole="button" onPress={onPress} style={styles.notificationIcon}>
      <Feather name="bell" size={20} color={colors.foreground} />
      {count > 0 ? (
        <View style={[styles.notificationBadge, { backgroundColor: colors.destructive }]}>
          <Text style={[styles.notificationBadgeText, { color: colors.primaryForeground }]}>{count > 99 ? '99+' : count}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

function NotificationSheet({
  visible,
  notifications,
  unreadCount,
  loading,
  error,
  markingAll,
  markingId,
  width,
  colors,
  onClose,
  onRetry,
  onMarkRead,
  onMarkAllRead,
}: {
  visible: boolean;
  notifications: TenantNotification[];
  unreadCount: number;
  loading: boolean;
  error: boolean;
  markingAll: boolean;
  markingId?: string;
  width: number;
  colors: ReturnType<typeof useColors>;
  onClose: () => void;
  onRetry: () => void;
  onMarkRead: (id: string) => void;
  onMarkAllRead: () => void;
}) {
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.notificationOverlay}>
        <Pressable accessibilityLabel="Close notifications" onPress={onClose} style={[StyleSheet.absoluteFill, styles.notificationScrim, { backgroundColor: colors.foreground }]} />
        <View style={[styles.notificationSheet, {
          width: Math.min(width - 24, 480),
          maxHeight: '82%',
          backgroundColor: colors.card,
          borderColor: colors.border,
          paddingBottom: Math.max(insets.bottom, 12),
        }]}>
          <View style={[styles.notificationHeader, { borderBottomColor: colors.border }]}>
            <View style={styles.notificationHeading}>
              <Text style={[styles.notificationTitle, { color: colors.foreground }]}>Notifications</Text>
              <Text style={[styles.smallText, { color: colors.mutedForeground }]}>{unreadCount} unread</Text>
            </View>
            <Pressable accessibilityLabel="Close notifications" onPress={onClose} style={styles.iconButton}>
              <Feather name="x" size={22} color={colors.mutedForeground} />
            </Pressable>
          </View>
          {unreadCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              disabled={markingAll}
              onPress={onMarkAllRead}
              style={[styles.markAllButton, { borderBottomColor: colors.border }]}
            >
              {markingAll ? <ActivityIndicator size="small" color={colors.primary} /> : <Feather name="check-circle" size={17} color={colors.primary} />}
              <Text style={[styles.markAllText, { color: colors.primary }]}>{markingAll ? 'Marking as read…' : 'Mark all as read'}</Text>
            </Pressable>
          ) : null}
          {loading ? (
            <View style={styles.notificationEmpty}><ActivityIndicator color={colors.primary} /></View>
          ) : error ? (
            <View style={styles.notificationEmpty}>
              <Text style={[styles.mutedText, { color: colors.destructive }]}>Could not load notifications.</Text>
              <Pressable onPress={onRetry}><Text style={[styles.markAllText, { color: colors.primary }]}>Retry</Text></Pressable>
            </View>
          ) : notifications.length === 0 ? (
            <View style={styles.notificationEmpty}><Text style={[styles.mutedText, { color: colors.mutedForeground }]}>No notifications yet.</Text></View>
          ) : (
            <FlatList
              data={notifications}
              keyExtractor={(item) => item.id}
              keyboardShouldPersistTaps="handled"
              renderItem={({ item }) => (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${item.read ? 'Read' : 'Unread'} notification: ${item.title}`}
                  disabled={item.read || markingId === item.id}
                  onPress={() => onMarkRead(item.id)}
                  style={({ pressed }) => [styles.notificationRow, { borderBottomColor: colors.border, opacity: pressed ? 0.72 : 1 }]}
                >
                  <View style={[styles.notificationDot, { backgroundColor: item.read ? 'transparent' : colors.primary, borderColor: colors.primary }]} />
                  <View style={styles.notificationTextBlock}>
                    <Text numberOfLines={1} style={[styles.notificationItemTitle, { color: colors.foreground }]}>{item.title}</Text>
                    <Text numberOfLines={3} style={[styles.notificationMessage, { color: colors.mutedForeground }]}>{item.message}</Text>
                    <Text style={[styles.smallText, { color: colors.mutedForeground }]}>{formatTime(item.createdAt)}</Text>
                  </View>
                  {markingId === item.id ? <ActivityIndicator size="small" color={colors.primary} /> : null}
                </Pressable>
              )}
            />
          )}
        </View>
      </View>
    </Modal>
  );
}

function formatTime(value: string | null | undefined) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function formatDuration(value: number) {
  if (!Number.isFinite(value) || value <= 0) return '0:00';
  const seconds = Math.floor(value);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  fill: { flex: 1 },
  topHeader: { minHeight: 68, paddingHorizontal: 18, paddingVertical: 12, borderBottomWidth: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  notificationIcon: { width: 42, height: 42, alignItems: 'center', justifyContent: 'center', position: 'relative' },
  notificationBadge: { position: 'absolute', top: 2, right: 0, minWidth: 18, height: 18, borderRadius: 9, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4 },
  notificationBadgeText: { fontSize: 10, fontWeight: '700' },
  pageTitle: { fontSize: 22, fontWeight: '700' },
  smallText: { fontSize: 12, marginTop: 3 },
  iconButton: { width: 42, height: 42, alignItems: 'center', justifyContent: 'center' },
  tabs: { flexDirection: 'row', borderBottomWidth: 1, paddingHorizontal: 8 },
  tab: { flex: 1, paddingVertical: 14, alignItems: 'center', borderBottomWidth: 2, borderBottomColor: 'transparent' },
  tabText: { fontSize: 13, fontWeight: '700' },
  center: { flex: 1, padding: 28, gap: 10, alignItems: 'center', justifyContent: 'center' },
  emptyTitle: { fontSize: 16, fontWeight: '700' },
  mutedText: { fontSize: 14, lineHeight: 21, textAlign: 'center' },
  conversationRow: { minHeight: 76, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center', borderBottomWidth: StyleSheet.hairlineWidth, gap: 12 },
  avatar: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  avatarText: { fontSize: 18, fontWeight: '700' },
  conversationDetails: { flex: 1, gap: 5 },
  conversationTitleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  contactName: { flex: 1, fontSize: 15, fontWeight: '700' },
  lastMessage: { flex: 1, fontSize: 13 },
  unreadBadge: { minWidth: 20, height: 20, borderRadius: 10, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 5 },
  unreadText: { fontSize: 11, fontWeight: '700' },
  threadHeader: { minHeight: 64, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', borderBottomWidth: 1 },
  headerContact: { flex: 1, marginLeft: 4 },
  headerName: { fontSize: 16, fontWeight: '700' },
  messageList: { flexGrow: 1, justifyContent: 'flex-end', paddingHorizontal: 14, paddingVertical: 16, gap: 9 },
  messageRow: { width: '100%', flexDirection: 'row' },
  outgoingRow: { justifyContent: 'flex-end' },
  incomingRow: { justifyContent: 'flex-start' },
  bubble: { maxWidth: '84%', borderWidth: 1, borderRadius: 16, paddingHorizontal: 12, paddingVertical: 9 },
  mediaImage: { width: 240, height: 220, borderRadius: 10 },
  video: { width: 250, height: 190, borderRadius: 10 },
  mediaAttachment: { alignItems: 'flex-start', gap: 4 },
  downloadButton: { minWidth: 40, minHeight: 40, alignItems: 'center', justifyContent: 'center' },
  imageModal: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 16 },
  modalClose: { position: 'absolute', width: 44, height: 44, alignItems: 'center', justifyContent: 'center', zIndex: 2 },
  fullImage: { width: '100%', height: '82%' },
  modalFilename: { maxWidth: '90%', marginTop: 8, fontSize: 13 },
  fileCard: { minWidth: 190, maxWidth: 260, minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 10, borderWidth: 1, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8 },
  fileDetails: { flex: 1 },
  fileName: { flex: 1, fontSize: 13, fontWeight: '600' },
  audioPlayButton: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center' },
  mediaLoading: { width: 220, height: 70, alignItems: 'center', justifyContent: 'center' },
  notificationOverlay: { flex: 1, justifyContent: 'flex-end', alignItems: 'center' },
  notificationScrim: { opacity: 0.48 },
  notificationSheet: { borderTopLeftRadius: 18, borderTopRightRadius: 18, borderWidth: 1, overflow: 'hidden' },
  notificationHeader: { minHeight: 64, paddingHorizontal: 18, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderBottomWidth: 1 },
  notificationHeading: { gap: 3 },
  notificationTitle: { fontSize: 18, fontWeight: '700' },
  markAllButton: { minHeight: 48, paddingHorizontal: 18, flexDirection: 'row', alignItems: 'center', gap: 9, borderBottomWidth: 1 },
  markAllText: { fontSize: 13, fontWeight: '700' },
  notificationEmpty: { minHeight: 150, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 },
  notificationRow: { minHeight: 84, paddingHorizontal: 18, paddingVertical: 12, flexDirection: 'row', alignItems: 'center', gap: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  notificationDot: { width: 9, height: 9, borderRadius: 5, borderWidth: 1 },
  notificationTextBlock: { flex: 1, gap: 4 },
  notificationItemTitle: { fontSize: 14, fontWeight: '700' },
  notificationMessage: { fontSize: 13, lineHeight: 18 },
  messageText: { fontSize: 14, lineHeight: 20 },
  timeText: { textAlign: 'right', fontSize: 10, marginTop: 4 },
  composer: { paddingHorizontal: 12, paddingTop: 10, borderTopWidth: 1 },
  composerActions: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 6 },
  composerInputRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  composerIcon: { width: 40, height: 42, alignItems: 'center', justifyContent: 'center' },
  disabledIcon: { opacity: 0.35 },
  messageInput: { flex: 1, minHeight: 44, maxHeight: 96, borderWidth: 1, borderRadius: 22, paddingHorizontal: 15, fontSize: 14 },
  sendButton: { width: 42, height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center' },
  attachmentPreview: { minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 9, borderWidth: 1, borderRadius: 12, paddingHorizontal: 10, marginBottom: 8 },
  attachmentDetails: { flex: 1 },
  attachmentName: { fontSize: 13, fontWeight: '600' },
  cancelUploadButton: { minHeight: 40, justifyContent: 'center', paddingHorizontal: 8 },
  uploadProgressBlock: { gap: 5, marginBottom: 8 },
  uploadProgressTrack: { height: 4, overflow: 'hidden', borderRadius: 2, backgroundColor: '#d1d5db' },
  uploadProgressFill: { height: '100%', borderRadius: 2 },
  modalScrim: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.45)' },
  bottomSheet: { maxHeight: '82%', borderTopLeftRadius: 20, borderTopRightRadius: 20, borderWidth: 1, paddingBottom: 24, paddingHorizontal: 16, paddingTop: 8 },
  templateSheet: { minHeight: '64%' },
  sheetHeader: { minHeight: 56, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderBottomWidth: 1, marginBottom: 8 },
  sheetTitle: { fontSize: 18, fontWeight: '700' },
  sheetSearch: { minHeight: 44, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, marginVertical: 8, fontSize: 14 },
  sheetLoading: { paddingVertical: 28 },
  sheetEmpty: { minHeight: 100, alignItems: 'center', justifyContent: 'center', padding: 18 },
  sheetList: { flexGrow: 0, maxHeight: 360 },
  listOption: { minHeight: 58, paddingVertical: 11, paddingHorizontal: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderRadius: 10 },
  optionTitle: { fontSize: 14, fontWeight: '700' },
  optionBody: { fontSize: 12, lineHeight: 18, marginTop: 4 },
  templatePreview: { padding: 12, borderWidth: 1, borderRadius: 12, marginTop: 12 },
  templateField: { marginTop: 10 },
  sheetPrimaryButton: { minHeight: 48, borderRadius: 12, alignItems: 'center', justifyContent: 'center', marginTop: 12 },
  emojiGrid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', paddingVertical: 8 },
  emojiCell: { width: '16.5%', minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  emojiText: { fontSize: 26 },
  closedNotice: { fontSize: 12, lineHeight: 17, textAlign: 'center', marginBottom: 8 },
  sendError: { fontSize: 12, marginTop: 6 },
  retryButton: { paddingHorizontal: 18, paddingVertical: 9, borderWidth: 1, borderRadius: 18, marginTop: 4 },
});
