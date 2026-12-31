import { Router } from "express";
import multer from "multer";
import mongoose from "mongoose";
import { TemplateModel } from "../models/Template";
import { ContactModel } from "../models/Contact";
import { MessageModel } from "../models/Message";
import { FlowModel } from "../models/Flow";
import { authenticate, type AuthRequest } from "../middlewares/authenticate";
import {
  MetaApiError,
  createMetaTemplate,
  deleteMetaTemplate,
  getMetaTemplates,
  sendTemplateMessage,
  uploadMedia,
  uploadTemplateSampleForMessage,
  uploadTemplateHeaderMedia,
  type TemplateCategory,
  type HeaderType,
  type CtaButtonParam,
  type CarouselButtonParam,
} from "../lib/whatsapp";
import {
  buildTemplateComponents,
  getTemplateMediaExample,
  getTemplateMessageMediaFields,
  getTemplateStructure,
  type TemplateParameterValues,
} from "../lib/templateComponents";
import {
  exceedsMetaTemplateBodyLimit,
  MAX_META_TEMPLATE_BODY_CHARACTERS,
} from "../lib/templateBodyLimit";
import { withCreditCharge } from "../lib/creditDeduction";
import { normalizeContactPhone } from "../lib/contactPhone";
import { findOrCreateContactForPhone } from "../lib/liveChatPersistence";
import { runWithTenant } from "../lib/tenantDatabase";

const router = Router();
const headerMediaUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 },
});
const CAROUSEL_IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const CAROUSEL_VIDEO_MIME_TYPES = new Set(["video/mp4", "video/3gpp"]);
const CAROUSEL_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const CAROUSEL_VIDEO_MAX_BYTES = 16 * 1024 * 1024;

// ── Helpers ────────────────────────────────────────────────────────────────────

function toUpper<T extends string>(v: unknown, fallback: T): T {
  return (typeof v === "string" ? v.toUpperCase() : fallback) as T;
}

function metaTemplateCategory(value: unknown): TemplateCategory | undefined {
  if (typeof value !== "string") return undefined;
  const category = value.toUpperCase();
  return category === "MARKETING" || category === "UTILITY" || category === "AUTHENTICATION"
    ? category
    : undefined;
}

function metaTemplateStatus(value: unknown): "PENDING" | "APPROVED" | "REJECTED" | undefined {
  if (typeof value !== "string") return undefined;
  const status = value.toUpperCase();
  return status === "PENDING" || status === "APPROVED" || status === "REJECTED"
    ? status
    : undefined;
}

function shape(t: Record<string, unknown> & { _id: unknown; createdAt?: unknown; updatedAt?: unknown }) {
  return {
    id: String(t._id),
    name: t.name,
    category: t.category,
    language: t.language,
    headerType: t.headerType,
    headerContent: t.headerContent,
    body: t.body,
    footer: t.footer,
    buttons: (t.buttons as unknown[] | undefined) ?? [],
    linkedChatbotFlowId: t.linkedChatbotFlowId ? String(t.linkedChatbotFlowId) : null,
    status: t.status,
    rejectionReason: t.rejectionReason,
    metaTemplateId: t.metaTemplateId,
    metaComponents: t.metaComponents,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

// ── Routes ─────────────────────────────────────────────────────────────────────

/**
 * POST /api/templates/header-media
 * Uploads a template header file to Meta's resumable template-media endpoint.
 */
router.post("/templates/header-media", authenticate, headerMediaUpload.single("file"), async (req: AuthRequest, res) => {
  try {
    const file = req.file;
    const headerType = String(req.body?.headerType ?? "").toUpperCase();
    const allowedTypes = new Set(["IMAGE", "VIDEO", "DOCUMENT"]);
    if (!file || !allowedTypes.has(headerType)) {
      return res.status(400).json({ error: "A valid image, video, or document header file is required" });
    }

    const allowedMimeTypes = headerType === "IMAGE"
      ? CAROUSEL_IMAGE_MIME_TYPES
      : headerType === "VIDEO"
        ? CAROUSEL_VIDEO_MIME_TYPES
        : null;
    const validMime = headerType === "DOCUMENT"
      ? !file.mimetype.startsWith("image/") &&
        !file.mimetype.startsWith("video/") &&
        !file.mimetype.startsWith("audio/")
      : allowedMimeTypes?.has(file.mimetype) ?? false;
    if (!validMime) {
      return res.status(400).json({ error: `The selected file does not match the ${headerType.toLowerCase()} header type` });
    }
    const maxBytes = headerType === "IMAGE"
      ? CAROUSEL_IMAGE_MAX_BYTES
      : headerType === "VIDEO"
        ? CAROUSEL_VIDEO_MAX_BYTES
        : 100 * 1024 * 1024;
    if (file.size > maxBytes) {
      return res.status(400).json({
        error: `${headerType === "IMAGE" ? "Image" : headerType === "VIDEO" ? "Video" : "Document"} exceeds its maximum allowed file size`,
      });
    }

    const mediaId = await uploadTemplateHeaderMedia(
      file.buffer,
      file.mimetype,
      file.originalname,
      req.user!.userId,
    );
    res.json({
      mediaId,
      fileName: file.originalname,
      mimeType: file.mimetype,
      size: file.size,
    });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Header media upload failed" });
  }
});

/**
 * GET /api/templates
 * Returns all templates for the user, syncing statuses from Meta in the background.
 */
const templateSyncTimes = new Map<string, number>();
const templateSyncs = new Map<string, Promise<void>>();
async function syncTenantTemplates(userId: string, force = false): Promise<void> {
  const running = templateSyncs.get(userId);
  if (running) return running;
  if (!force && Date.now() - (templateSyncTimes.get(userId) ?? 0) < 600_000) return;
  templateSyncTimes.set(userId, Date.now());
  const task = (async () => {
    let liveTemplates: Awaited<ReturnType<typeof getMetaTemplates>> = [];
      liveTemplates = await getMetaTemplates(userId);
      const metaByName = new Map(liveTemplates.map((t) => [t.name, t]));
      const dbTemplates = await TemplateModel.find({ userId }).lean();

      const ops = dbTemplates
        .filter((t) => {
          const metaTemplate = metaByName.get(t.name);
          return Boolean(metaTemplate);
        })
        .map((t) => {
          const live = metaByName.get(t.name)!;
          const category = metaTemplateCategory(live.category);
          const status = metaTemplateStatus(live.status);
          return {
            updateOne: {
              filter: { _id: t._id },
              update: {
                $set: {
                  ...(status ? { status } : {}),
                  ...(category ? { category } : {}),
                  metaComponents: live.components ?? [],
                },
              },
            },
          };
        });

      // This is a background status refresh, not a template edit. Keep it
      // from bumping updatedAt every time the Manage Templates page is opened.
      if (ops.length) await TemplateModel.bulkWrite(ops, { timestamps: false });
  })().finally(() => templateSyncs.delete(userId));
  templateSyncs.set(userId, task);
  return task;
}

router.post("/templates/sync", authenticate, async (req: AuthRequest, res) => {
  try {
    await syncTenantTemplates(req.user!.userId, true);
    res.json({ ok: true });
  } catch (err: unknown) {
    res.status(502).json({ error: err instanceof Error ? err.message : "Template sync failed" });
  }
});

router.get("/templates", authenticate, async (req: AuthRequest, res) => {
  try {
    // Local reads never wait on Meta. Single-flight throttles automatic sync.
    void syncTenantTemplates(req.user!.userId).catch(() => undefined);

    const templates = await TemplateModel.find({ userId: req.user!.userId })
      .sort({ createdAt: -1 })
      .lean();

    res.json({
      templates: templates.map(template => shape(template)),
    });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

/**
 * POST /api/templates
 * Submits a new template to Meta, then saves it to MongoDB.
 */
router.post("/templates", authenticate, async (req: AuthRequest, res) => {
  try {
    const {
      name, category, language, headerType, headerContent,
      body, footer, bodySamples, headerSample,
      carouselCards,
      // Authentication-only
      addSecurityRecommendation, codeExpirationMinutes, otpType,
      androidPackageName, androidSignatureHash, zeroTapTermsAccepted,
      // Flow button
      flowButton,
      // Quick-reply / CTA buttons
      quickReplies,
      ctaButtons,
      // Linked chatbot
      linkedChatbotFlowId,
    } = req.body as Record<string, unknown>;

    type FlowButtonInput = { flowId: string; flowName?: string; text: string; navigateScreen: string };
    const fb = flowButton as FlowButtonInput | undefined;
    const qr = Array.isArray(quickReplies) ? (quickReplies as string[]).filter((s) => s.trim()) : undefined;
    const cta = Array.isArray(ctaButtons) ? (ctaButtons as CtaButtonParam[]) : undefined;

    const cat = toUpper(category, "MARKETING") as TemplateCategory;
    const carousel = Array.isArray(carouselCards)
      ? (carouselCards as Array<{ format?: unknown; headerHandle?: unknown; body?: unknown; buttons?: unknown }>)
      : [];
    const cardBodies = carousel.map((card) => typeof card.body === "string" ? card.body.trim() : "");
    const rawCardButtons = carousel.map((card) =>
      Array.isArray(card.buttons) ? card.buttons as Array<Record<string, unknown>> : [],
    );

    if (!name || !category) {
      return res.status(400).json({ error: "name and category are required" });
    }
    if (cat !== "AUTHENTICATION" && !body) {
      return res.status(400).json({ error: "body is required for MARKETING and UTILITY templates" });
    }
    if (cat !== "AUTHENTICATION" && exceedsMetaTemplateBodyLimit(body)) {
      return res.status(400).json({
        error: `Template body must be ${MAX_META_TEMPLATE_BODY_CHARACTERS} characters or fewer`,
      });
    }
    if (carousel.length > 0) {
      if (cat !== "MARKETING" || carousel.length < 2 || carousel.length > 10) {
        return res.status(400).json({ error: "Carousel templates require 2–10 cards and the MARKETING category" });
      }
      if (
        carousel.some((card) =>
          !["IMAGE", "VIDEO"].includes(String(card.format)) ||
          typeof card.headerHandle !== "string" ||
          !card.headerHandle
        )
      ) {
        return res.status(400).json({ error: "Each carousel card needs a valid image or video format and uploaded media" });
      }
      if (cardBodies.some(Boolean) && cardBodies.some((cardBody) => !cardBody)) {
        return res.status(400).json({ error: "If one carousel card has text, every card must have text" });
      }
      if (cardBodies.some((cardBody) => cardBody.length > 160 || /\{\{\d+\}\}/.test(cardBody))) {
        return res.status(400).json({ error: "Card text must be 160 characters or less and cannot contain variables" });
      }
      const buttonStructure = rawCardButtons.map((buttons) => buttons.map((button) => String(button.type ?? "").toUpperCase()));
      if (buttonStructure.some((structure) => JSON.stringify(structure) !== JSON.stringify(buttonStructure[0]))) {
        return res.status(400).json({ error: "Every carousel card must use the same button types in the same order" });
      }
      for (const buttons of rawCardButtons) {
        if (buttons.length > 2) {
          return res.status(400).json({ error: "Each carousel card can have up to two buttons" });
        }
        for (const button of buttons) {
          const type = String(button.type ?? "").toUpperCase();
          const text = typeof button.text === "string" ? button.text.trim() : "";
          if (!["QUICK_REPLY", "URL", "PHONE_NUMBER"].includes(type) || !text || text.length > 25) {
            return res.status(400).json({ error: "Card buttons need a supported type and a label of 1–25 characters" });
          }
          if (type === "URL") {
            try {
              const value = String(button.value ?? "");
              const url = new URL(value);
              if (url.protocol !== "https:" || value.length > 2000 || /\{\{\d+\}\}/.test(value)) {
                throw new Error("URL must be a static HTTPS address under 2000 characters");
              }
            } catch {
              return res.status(400).json({ error: "Each URL button needs a valid HTTPS address" });
            }
          }
          if (type === "PHONE_NUMBER" && !/^\+?[1-9]\d{6,14}$/.test(String(button.value ?? ""))) {
            return res.status(400).json({ error: "Each phone button needs a valid international phone number" });
          }
        }
      }
      if (footer || flowButton || quickReplies || ctaButtons) {
        return res.status(400).json({ error: "Carousel buttons must be included on each card; shared footer and WhatsApp Flow buttons are not supported" });
      }
    }

    const metaResult = await createMetaTemplate({
      name: String(name),
      category: cat,
      language: String(language ?? "en_US"),
      headerType: carousel.length ? "NONE" : toUpper(headerType ?? "NONE", "NONE") as HeaderType,
      headerContent: headerContent ? String(headerContent) : undefined,
      ...(carousel.length
        ? {
            carouselCards: carousel.map((card, index) => ({
              format: String(card.format) as "IMAGE" | "VIDEO",
              headerHandle: String(card.headerHandle),
              ...(cardBodies[index] ? { body: cardBodies[index] } : {}),
              ...(rawCardButtons[index]!.length
                ? { buttons: rawCardButtons[index]!.map((button): CarouselButtonParam => {
                    const type = String(button.type).toUpperCase();
                    const text = String(button.text).trim();
                    if (type === "QUICK_REPLY") return { type, text };
                    if (type === "URL") return { type, text, value: String(button.value).trim() };
                    return { type: "PHONE_NUMBER", text, value: String(button.value).trim() };
                  }) }
                : {}),
            }))
          }
        : {}),
      body: body ? String(body) : undefined,
      footer: footer ? String(footer) : undefined,
      bodySamples: Array.isArray(bodySamples) ? bodySamples.map(String) : undefined,
      headerSample: headerSample ? String(headerSample) : undefined,
      addSecurityRecommendation: addSecurityRecommendation === true,
      codeExpirationMinutes: codeExpirationMinutes ? Number(codeExpirationMinutes) : undefined,
      otpType: otpType ? String(otpType) as import("../lib/whatsapp").OtpType : undefined,
      androidPackageName: androidPackageName ? String(androidPackageName) : undefined,
      androidSignatureHash: androidSignatureHash ? String(androidSignatureHash) : undefined,
      zeroTapTermsAccepted: zeroTapTermsAccepted === true,
      flowButton: fb ? { flowId: fb.flowId, text: fb.text, navigateScreen: fb.navigateScreen } : undefined,
      quickReplies: qr,
      ctaButtons: cta,
    }, req.user!.userId);

    // Build MongoDB buttons array from whichever mode is active
    let dbButtons: Array<{ type: string; text: string; value?: string; flowId?: string; flowName?: string; navigateScreen?: string }> = [];
    if (fb) {
      dbButtons = [{ type: "FLOW", text: fb.text, flowId: fb.flowId, flowName: fb.flowName, navigateScreen: fb.navigateScreen }];
    } else if (qr && qr.length > 0) {
      dbButtons = qr.slice(0, 3).map((text) => ({ type: "QUICK_REPLY", text }));
    } else if (cta && cta.length > 0) {
      dbButtons = cta.slice(0, 2).map((btn) => ({ type: btn.type, text: btn.text, value: btn.value }));
    }

    const template = await TemplateModel.create({
      userId: req.user!.userId,
      name,
      category: cat,
      language: language ?? "en_US",
      headerType: carousel.length ? "CAROUSEL" : toUpper(headerType ?? "NONE", "NONE"),
      headerContent,
      body: body ?? "(authentication template)",
      footer,
      status: metaResult.status ?? "PENDING",
      metaTemplateId: metaResult.id,
      buttons: dbButtons,
      ...(linkedChatbotFlowId ? { linkedChatbotFlowId } : {}),
    });

    res.status(201).json({ template: shape(template.toObject()) });
  } catch (err: unknown) {
    const status = err instanceof MetaApiError ? err.status : 500;
    res.status(status).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

/**
 * DELETE /api/templates/:id
 * Deletes from Meta (by name) then removes from MongoDB.
 */
router.delete("/templates/:id", authenticate, async (req: AuthRequest, res) => {
  try {
    const template = await TemplateModel.findOne({
      _id: req.params.id,
      userId: req.user!.userId,
    });
    if (!template) return res.status(404).json({ error: "Template not found" });

    try {
      await deleteMetaTemplate(template.name, req.user!.userId);
    } catch {
      // Non-fatal — the template may already be gone from Meta
    }

    await template.deleteOne();
    res.json({ ok: true });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

/**
 * POST /api/templates/send-test
 * Sends an APPROVED template as a test message.
 * Body: { templateId, to }
 */
router.post(
  "/templates/send-test",
  authenticate,
  headerMediaUpload.fields([
    { name: "file", maxCount: 1 },
    { name: "carouselFiles", maxCount: 10 },
  ]),
  async (req: AuthRequest, res): Promise<void> => {
  const tenantUserId = req.user!.userId;
  try {
    await runWithTenant(tenantUserId, async () => {
    const { templateId, to, contactId: requestedContactId } = req.body as {
      templateId: string;
      to: string;
      contactId?: string;
    };
    let variables: string[] | undefined;
    if (typeof req.body?.variables === "string") {
      try {
        const parsedVariables: unknown = JSON.parse(req.body.variables);
        if (Array.isArray(parsedVariables)) variables = parsedVariables.map(String);
      } catch {
        res.status(400).json({ error: "variables must be a valid JSON array" });
        return;
      }
    } else if (Array.isArray(req.body?.variables)) {
      variables = req.body.variables.map(String);
    }

    if (!templateId || !to) {
      res.status(400).json({ error: "templateId and to are required" });
      return;
    }

    const userId = new mongoose.Types.ObjectId(req.user!.userId);

    const template = await TemplateModel.findOne({ _id: templateId, userId });
    if (!template) {
      res.status(404).json({ error: "Template not found" });
      return;
    }

    if (String(template.status).toUpperCase() !== "APPROVED") {
      res.status(400).json({ error: "Only APPROVED templates can be sent" });
      return;
    }

    const phone = normalizeContactPhone(to);
    let verifiedContactId: mongoose.Types.ObjectId | null = null;
    if (requestedContactId) {
      if (!mongoose.isValidObjectId(requestedContactId)) {
        res.status(400).json({ error: "Invalid conversation contact" });
        return;
      }
      const targetContact = await ContactModel.findOne({
        _id: new mongoose.Types.ObjectId(requestedContactId),
        userId,
      }).select("_id phone").lean();
      if (!targetContact || normalizeContactPhone(targetContact.phone) !== phone) {
        res.status(404).json({ error: "The conversation contact could not be verified" });
        return;
      }
      verifiedContactId = targetContact._id;
    }

    // Authentication templates pass the OTP code as a button parameter, not a body parameter.
    // Meta error #132000 occurs when you send no components (or body components) for auth templates.
    const isAuth = String(template.category).toUpperCase() === "AUTHENTICATION";
    let components: Array<Record<string, unknown>> | undefined;
    const fileFields = req.files as Record<string, Express.Multer.File[]> | undefined;
    const uploadedDocument = fileFields?.file?.[0];
    const carouselFiles = fileFields?.carouselFiles ?? [];
    if (uploadedDocument && (isAuth || String(template.headerType).toUpperCase() !== "DOCUMENT")) {
      res.status(400).json({ error: "A replacement document can only be uploaded for a document-header template" });
      return;
    }
    if (uploadedDocument) {
      const documentMimeTypes = new Set([
        "application/pdf",
        "application/msword",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.ms-excel",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/vnd.ms-powerpoint",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "text/plain",
      ]);
      if (!documentMimeTypes.has(uploadedDocument.mimetype)) {
        res.status(400).json({ error: "Choose a supported document file (PDF, Word, Excel, PowerPoint, or TXT)" });
        return;
      }
    }

    if (isAuth) {
      // The OTP code is the first element of variables[] when sent from the frontend.
      const otpCode = variables?.[0]?.trim();
      if (!otpCode) {
        res.status(400).json({ error: "otpCode is required for authentication templates" });
        return;
      }
      // Authentication templates require the OTP in BOTH the body component ({{1}})
      // AND the button component. Sending only the button causes Meta error #132000:
      // "body: number of localizable_params (0) does not match the expected number of params (1)"
      components = [
        {
          type: "body",
          parameters: [{ type: "text", text: otpCode }],
        },
        {
          type: "button",
          sub_type: "url",
          index: "0",
          parameters: [{ type: "text", text: otpCode }],
        },
      ];
    } else {
      const structure = getTemplateStructure(template);
      const bodyValues: TemplateParameterValues = {};
      for (const [position, value] of (variables ?? []).entries()) {
        const index = structure.bodyVariableIndices[position] ?? position + 1;
        bodyValues[String(index)] = value;
      }

      const headerValues: TemplateParameterValues = {};
      if (structure.requiresMediaHeader) {
        if (uploadedDocument) {
          headerValues.media = await uploadMedia(
            uploadedDocument.buffer,
            uploadedDocument.mimetype,
            uploadedDocument.originalname,
            tenantUserId,
          );
          headerValues.mediaFilename = uploadedDocument.originalname;
        } else {
          // headerContent is Meta's resumable template-upload handle and cannot
          // be sent as a WhatsApp message media ID. Re-upload the live approved
          // sample and send the fresh phone-number media ID instead.
          const sampleUrl = getTemplateMediaExample(template);
          if (!sampleUrl) {
            res.status(400).json({
              error: "This template's media header sample is unavailable. Refresh templates from Meta and try again.",
            });
            return;
          }
          headerValues.media = await uploadTemplateSampleForMessage(
            sampleUrl,
            structure.headerFormat as "IMAGE" | "VIDEO" | "DOCUMENT",
            tenantUserId,
          );
          if (structure.headerFormat === "DOCUMENT") {
            headerValues.mediaFilename = `${template.name}.pdf`;
          }
        }
      }

      const renderedComponents = buildTemplateComponents(
        template,
        bodyValues,
        headerValues,
        { phone },
      );
      if (String(template.headerType).toUpperCase() === "CAROUSEL") {
        const metaComponents = Array.isArray(template.metaComponents) ? template.metaComponents as Array<Record<string, unknown>> : [];
        const carouselDefinition = metaComponents.find((component) => String(component.type).toUpperCase() === "CAROUSEL");
        const cards = Array.isArray(carouselDefinition?.cards) ? carouselDefinition.cards : [];
        if (cards.length < 2 || cards.length > 10 || carouselFiles.length !== cards.length) {
          res.status(400).json({ error: `Upload exactly ${cards.length} card media files for this carousel` });
          return;
        }
        const validatedCardFiles: Array<{ file: Express.Multer.File; index: number; mediaType: "IMAGE" | "VIDEO" }> = [];
        for (let index = 0; index < carouselFiles.length; index++) {
          const file = carouselFiles[index]!;
          const card = cards[index] as { components?: Array<{ type?: string; format?: string }> };
          const header = card.components?.find((component) => String(component.type).toUpperCase() === "HEADER");
          const mediaType = String(header?.format ?? "").toUpperCase();
          if (mediaType !== "IMAGE" && mediaType !== "VIDEO") {
            res.status(400).json({ error: `Carousel card ${index + 1} has an unsupported media type` });
            return;
          }
          const allowedMimeTypes = mediaType === "IMAGE" ? CAROUSEL_IMAGE_MIME_TYPES : CAROUSEL_VIDEO_MIME_TYPES;
          const maxBytes = mediaType === "IMAGE" ? CAROUSEL_IMAGE_MAX_BYTES : CAROUSEL_VIDEO_MAX_BYTES;
          if (!allowedMimeTypes.has(file.mimetype)) {
            res.status(400).json({
              error: `Carousel card ${index + 1} must be ${mediaType === "IMAGE" ? "JPEG, PNG, or WebP" : "MP4 or 3GPP"}`,
            });
            return;
          }
          if (file.size > maxBytes) {
            res.status(400).json({
              error: `Carousel card ${index + 1} exceeds the ${mediaType === "IMAGE" ? "5 MB image" : "16 MB video"} limit`,
            });
            return;
          }
          validatedCardFiles.push({ file, index, mediaType });
        }
        const cardComponents = await Promise.all(validatedCardFiles.map(async ({ file, index, mediaType }) => {
          const mediaId = await uploadMedia(file.buffer, file.mimetype, file.originalname, tenantUserId);
          const type = mediaType.toLowerCase();
          const card = cards[index] as { components?: Array<{ type?: string; format?: string; buttons?: Array<{ type?: string }> }> };
          const buttonComponent = card.components?.find((component) => String(component.type).toUpperCase() === "BUTTONS");
          const quickReplyComponents = (buttonComponent?.buttons ?? []).flatMap((button, buttonIndex) =>
            String(button.type).toUpperCase() === "QUICK_REPLY"
              ? [{
                  type: "button",
                  sub_type: "quick_reply",
                  index: String(buttonIndex),
                  parameters: [{ type: "payload", payload: `carousel-test-card-${index + 1}-button-${buttonIndex + 1}` }],
                }]
              : [],
          );
          return {
            card_index: index,
            components: [
              { type: "header", parameters: [{ type, [type]: { id: mediaId } }] },
              ...quickReplyComponents,
            ],
          };
        }));
        renderedComponents.push({ type: "carousel", cards: cardComponents });
      }

      // If the template has FLOW buttons, Meta requires a button component with
      // sub_type "flow" and a flow_token action parameter, even when there are no
      // body variables. Without it Meta returns: "Components sub_type invalid".
      // We encode our internal Flow._id in the token so the webhook can link
      // the submission back to the correct flow and surface it in Responses.
      const flowButtons = (template.buttons ?? []).filter(
        (b: { type: string }) => b.type === "FLOW",
      );

      const flowButtonComponents = await Promise.all(
        flowButtons.map(async (btn, i) => {
          // Look up internal MongoDB _id by metaFlowId so the webhook regex resolves it
          let flowToken = "unused";
          if (btn.flowId) {
            const internalFlow = await FlowModel.findOne({
              metaFlowId: btn.flowId,
              userId: new mongoose.Types.ObjectId(req.user!.userId),
            }).lean();
            if (internalFlow) {
              flowToken = `flow_${String(internalFlow._id)}_${Date.now()}`;
            }
          }
          return {
            type: "button",
            sub_type: "flow",
            index: String(i),
            parameters: [{ type: "action", action: { flow_token: flowToken } }],
          };
        }),
      );

      if (renderedComponents.length > 0 || flowButtonComponents.length > 0) {
        components = [
          ...renderedComponents,
          ...flowButtonComponents,
        ];
      }
    }

    const category = String(template.category).toUpperCase() as
      | "AUTHENTICATION"
      | "UTILITY"
      | "MARKETING";
    const result = await withCreditCharge({
      userId,
      category,
      description: `Template test send to ${phone}`,
      send: () =>
        sendTemplateMessage(
          phone,
          template.name,
          template.language ?? "en_US",
          components,
          tenantUserId,
        ),
    });
    const whatsappMessageId = result.messages?.[0]?.id ?? null;

    // ── Persist to Live Chat ───────────────────────────────────────────────────
    // Find or create the contact for this phone number
    const contactId = verifiedContactId
      ? String(verifiedContactId)
      : (await findOrCreateContactForPhone(userId, phone)).contactId;

    // Build the rendered body text for live chat display — match what WhatsApp shows.
    // Auth templates store a placeholder body; reconstruct the actual Meta-rendered text.
    let bodyText: string;
    if (isAuth) {
      const otpCode = variables![0]!;
      bodyText = `${otpCode} is your verification code. For your security, do not share this code.`;
    } else {
      bodyText = template.body ?? "";
      if (variables && variables.length > 0) {
        bodyText = bodyText.replace(/\{\{(\d+)\}\}/g, (_, idx: string) => {
          const val = variables[parseInt(idx, 10) - 1];
          return val ?? `{{${idx}}}`;
        });
      }
    }

    const savedMessage = await MessageModel.create({
      userId,
      contactId: new mongoose.Types.ObjectId(contactId),
      templateId: template._id,
      direction: "OUTBOUND",
      body: bodyText,
      whatsappMessageId,
      status: "SENT",
      sentAt: new Date(),
      sentByUserId: new mongoose.Types.ObjectId(req.actor?.id ?? req.user!.userId),
      sentByName: req.actor?.isSubUser ? req.actor.name : "Admin",
      ...getTemplateMessageMediaFields(components),
    });
    req.log.info(
      {
        tenantUserId,
        messageRecordId: String(savedMessage._id),
        whatsappMessageId,
        templateName: template.name,
        recipientLast4: phone.replace(/\D/g, "").slice(-4),
        status: savedMessage.status,
      },
      "Template test request accepted; delivery status pending",
    );

    // Keep lastContactedAt fresh
    await ContactModel.updateOne(
      { _id: new mongoose.Types.ObjectId(contactId), userId },
      { lastContactedAt: new Date() },
    );

    res.json({ ok: true, messageId: whatsappMessageId, messageRecordId: String(savedMessage._id) });
    });
    if (res.headersSent) return;
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

router.get(
  "/templates/send-test/:messageRecordId/status",
  authenticate,
  async (req: AuthRequest, res): Promise<void> => {
    const tenantUserId = req.user!.userId;
    const rawMessageRecordId = Array.isArray(req.params.messageRecordId)
      ? req.params.messageRecordId[0]
      : req.params.messageRecordId;
    if (!rawMessageRecordId || !mongoose.isValidObjectId(rawMessageRecordId)) {
      res.status(400).json({ error: "Invalid message record ID" });
      return;
    }

    try {
      await runWithTenant(tenantUserId, async () => {
        const message = await MessageModel.findOne({
          _id: new mongoose.Types.ObjectId(rawMessageRecordId),
          userId: new mongoose.Types.ObjectId(tenantUserId),
          direction: "OUTBOUND",
        })
          .select("_id status whatsappMessageId metaErrorCode metaErrorTitle metaErrorDetails metaFbTraceId failureReason updatedAt createdAt")
          .lean();
        if (!message) {
          res.status(404).json({ error: "Template send record not found" });
          return;
        }

        res.json({
          messageRecordId: String(message._id),
          messageId: message.whatsappMessageId ?? null,
          status: message.status,
          metaErrorCode: message.metaErrorCode ?? null,
          metaErrorTitle: message.metaErrorTitle ?? message.failureReason ?? null,
          metaErrorDetails: message.metaErrorDetails ?? null,
          fbtraceId: message.metaFbTraceId ?? null,
          updatedAt: message.updatedAt ?? message.createdAt,
        });
      });
    } catch (err: unknown) {
      req.log.error({ err }, "Unable to read template send delivery status");
      res.status(500).json({ error: "Unable to read template send delivery status" });
    }
  },
);

export default router;
