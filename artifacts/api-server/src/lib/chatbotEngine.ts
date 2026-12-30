/**
 * Chatbot Execution Engine
 *
 * Walks a published ChatbotFlow node graph when a WhatsApp message arrives,
 * sends replies via the Meta Cloud API, and tracks per-contact session state
 * so multi-step interactive flows (buttons, lists) work correctly across
 * multiple messages.
 *
 * Entry point: runChatbotEngine()
 */

import mongoose from "mongoose";
import { ChatbotFlowModel } from "../models/ChatbotFlow";
import { ChatbotExecutionModel } from "../models/ChatbotExecution";
import { CHATBOT_EXECUTION_IDLE_TIMEOUT_MS } from "./chatbotExecutionStats";
import { ChatbotResponseModel } from "../models/ChatbotResponse";
import { ContactModel } from "../models/Contact";
import { MessageModel } from "../models/Message";
import { FlowModel } from "../models/Flow";
import { TemplateModel } from "../models/Template";
import { logger } from "./logger";
import {
  sendTextMessage,
  sendMediaByUrl,
  sendMediaMessage,
  sendInteractiveButtons,
  sendInteractiveList,
  sendLocationRequest,
  sendLocationMessage,
  sendTemplateMessage,
  uploadTemplateSampleForMessage,
  getCredentials,
  normalizeWhatsAppPhone,
} from "./whatsapp";
import {
  buildTemplateComponents,
  getTemplateMediaExample,
  getTemplateMessageMediaFields,
  getTemplateStructure,
  type TemplateParameterValues,
} from "./templateComponents";
import { resolvePricingLookupForUser } from "./pricing";
import { withCreditCharge, type MessageCategory } from "./creditDeduction";
import { runAtWassupSmartBot } from "./atWassupSmartBot";
import {
  collectChatbotResponseAnswers,
  getChatbotResponseFields,
  getExplicitChatbotResponseKeys,
  getInteractiveChatbotResponseValue,
} from "./chatbotResponseAnswers";
import { getChatbotQuestionValidationMessage } from "./chatbotQuestionValidation";

// ── Internal Types ─────────────────────────────────────────────────────────────

interface ChatbotNode {
  id: string;
  type: string;
  data: Record<string, unknown>;
}

interface ChatbotEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
}

function looksLikeCustomerQuestion(text: string): boolean {
  return /[?？¿؟]/u.test(text) ||
    /\b(what|who|where|when|why|how|which|can you|could you|do you|is there|are there|tell me about)\b/i.test(text);
}

async function resolveTemplateDetails(
  userId: mongoose.Types.ObjectId,
  templateName: string,
){
  const template = await TemplateModel.findOne({ userId, name: templateName })
    .lean();
  const category = String(template?.category ?? "").toUpperCase();
  if (!template || (category !== "AUTHENTICATION" && category !== "UTILITY" && category !== "MARKETING")) {
    throw new Error(`Template "${templateName}" was not found or has no valid category`);
  }
  return { category: category as MessageCategory, templateId: template._id, template };
}

interface ChatbotFlow {
  _id: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  name: string;
  status: string;
  nodes: ChatbotNode[];
  edges: ChatbotEdge[];
}

export const BHARAT_BOTANICS_CONFIRMATION_MESSAGE =
  "Thank you. We’ve noted your requirement and delivery details. Our team will review them and contact you shortly to confirm availability and share the next steps for payment. No payment has been collected at this stage.";
export const BHARAT_BOTANICS_FORM_CTA_LABEL = "Submit details";

interface Session {
  flowId: string;
  currentNodeId: string;
  variables: Record<string, unknown>;
  startedAt: Date;
  executionId?: string;
}

type ChatbotExecutionStatus = "ACTIVE" | "COMPLETED" | "INTERRUPTED" | "STOPPED" | "FAILED";
type ChatbotTriggerType = "KEYWORD" | "DEFAULT" | "TEMPLATE_LINK" | "LEGACY_SESSION";

export interface IncomingContext {
  /** Plain text body (for text messages) */
  text?: string;
  /** ID of the button/list row the user tapped — from button_reply / list_reply */
  interactiveReplyId?: string;
  /** Meta message ID, used to prevent duplicate activity rows on webhook retries */
  sourceMessageId?: string;
}

async function repairBharatBotanicsInterestBranches(
  flow: ChatbotFlow,
  userId: mongoose.Types.ObjectId,
): Promise<void> {
  if (
    flow.name !== "Bharat Botanics Chatbot" ||
    !flow.nodes.some((node) => node.id === "whatsapp-order-form" && node.type === "flowReply")
  ) return;

  const edges = [...flow.edges];
  let changed = false;
  const nodes = flow.nodes.map((node) => {
    if (node.id === "confirmation" && node.type === "textReply") {
      if (node.data["message"] !== BHARAT_BOTANICS_CONFIRMATION_MESSAGE) {
        changed = true;
        return {
          ...node,
          data: { ...node.data, message: BHARAT_BOTANICS_CONFIRMATION_MESSAGE },
        };
      }
    }
    if (node.id === "whatsapp-order-form" && node.type === "flowReply") {
      if (node.data["ctaLabel"] !== BHARAT_BOTANICS_FORM_CTA_LABEL) {
        changed = true;
        return {
          ...node,
          data: { ...node.data, ctaLabel: BHARAT_BOTANICS_FORM_CTA_LABEL },
        };
      }
    }
    return node;
  });
  for (const node of flow.nodes) {
    if (node.type !== "ctaButton") continue;
    const buttons = node.data["buttons"] as Array<{ id?: string }> | undefined;
    if (!buttons?.some((button) => button.id === "interested")) continue;
    const existingEdge = edges.find(
      (edge) => edge.source === node.id && edge.sourceHandle === "interested",
    );
    if (existingEdge) {
      if (existingEdge.target !== "whatsapp-order-form") {
        existingEdge.target = "whatsapp-order-form";
        changed = true;
      }
      continue;
    }
    edges.push({
      id: `${node.id}-interested-form`,
      source: node.id,
      sourceHandle: "interested",
      target: "whatsapp-order-form",
    });
    changed = true;
  }
  if (!changed) return;

  flow.edges = edges;
  flow.nodes = nodes;
  try {
    await ChatbotFlowModel.updateOne(
      { _id: flow._id, userId, status: "PUBLISHED" },
      { $set: { edges, nodes }, $inc: { version: 1 } },
      { timestamps: false },
    );
    logger.warn({ flowId: String(flow._id) }, "Repaired missing Bharat Botanics interested-button routes");
  } catch (error) {
    logger.error({ flowId: String(flow._id), error: String(error) }, "Could not persist Bharat Botanics route repair");
  }
}

export async function repairBharatBotanicsInterestBranchesForUser(
  userId: mongoose.Types.ObjectId,
  flowId?: string,
): Promise<void> {
  const query: Record<string, unknown> = {
    userId,
    name: "Bharat Botanics Chatbot",
    status: "PUBLISHED",
  };
  if (flowId) query["_id"] = new mongoose.Types.ObjectId(flowId);
  const flow = await ChatbotFlowModel.findOne(query).lean() as ChatbotFlow | null;
  if (flow) await repairBharatBotanicsInterestBranches(flow, userId);
}

// ── Constants ──────────────────────────────────────────────────────────────────

/** Hard cap on sequential node executions per message to prevent infinite loops */
const MAX_STEPS = 25;

// ── Public Entry Point ─────────────────────────────────────────────────────────

/**
 * Directly execute a specific published chatbot flow by its MongoDB ID,
 * bypassing trigger resolution. Used when a template's linked chatbot is set.
 */
export async function runChatbotFlowById(
  flowId: string,
  contactId: mongoose.Types.ObjectId,
  userId: mongoose.Types.ObjectId,
  ctx: IncomingContext,
): Promise<void> {
  const contact = await ContactModel.findById(contactId).lean() as Record<string, unknown> | null;
  if (!contact) return;

  const flow = await ChatbotFlowModel.findOne({
    _id: new mongoose.Types.ObjectId(flowId),
    userId,
    status: "PUBLISHED",
  }).lean() as ChatbotFlow | null;

  if (!flow) {
    logger.warn({ flowId }, "Linked chatbot flow not found or not published");
    return;
  }

  const phone = (contact["phone"] as string).replace(/\s+/g, "");

  // Clear any existing session so the linked flow starts fresh.
  await clearSession(contactId, userId, "INTERRUPTED");

  const startNode = flow.nodes.find((n) => n.type === "start");
  const firstEdge = flow.edges.find((e) => e.source === startNode?.id);
  const startNodeId = firstEdge?.target ?? startNode?.id;

  if (!startNodeId) {
    logger.warn({ flowId }, "Linked chatbot flow has no start node");
    return;
  }

  // Store the button text as a session variable so the flow can branch on intent
  const variables: Record<string, unknown> = {};
  if (ctx.text) variables["intent"] = ctx.text;

  const startedAt = new Date();
  const executionId = await createChatbotExecution(
    flow,
    userId,
    contactId,
    "TEMPLATE_LINK",
    ctx.sourceMessageId,
    startedAt,
  );
  await executeFlow(flow, startNodeId, phone, contact, userId, contactId, variables, executionId, startedAt);
}

/**
 * Called from the webhook after every inbound message that should be handled
 * by the chatbot (i.e. text messages and interactive button/list replies —
 * NOT WhatsApp Flow form submissions).
 */
export async function runChatbotEngine(
  contactId: mongoose.Types.ObjectId,
  userId: mongoose.Types.ObjectId,
  ctx: IncomingContext,
): Promise<void> {
  const contact = await ContactModel.findById(contactId).lean() as Record<string, unknown> | null;
  if (!contact) return;

  const phone = (contact["phone"] as string).replace(/\s+/g, "");
  let session = contact["chatbotSession"] as Session | undefined;

  if (
    session?.executionId &&
    mongoose.isValidObjectId(session.executionId) &&
    Date.now() - new Date(session.startedAt).getTime() >= CHATBOT_EXECUTION_IDLE_TIMEOUT_MS
  ) {
    try {
      const execution = await ChatbotExecutionModel.findOne({
        _id: new mongoose.Types.ObjectId(session.executionId),
        userId,
      }).select("status lastActivityAt").lean();
      const idleExpired = execution?.status === "ACTIVE" &&
        Date.now() - new Date(execution.lastActivityAt).getTime() >= CHATBOT_EXECUTION_IDLE_TIMEOUT_MS;
      if (idleExpired) {
        await clearSession(
          contactId,
          userId,
          "COMPLETED",
          session.executionId,
          session.flowId,
        );
        session = undefined;
      } else if (execution && execution.status !== "ACTIVE") {
        await ContactModel.updateOne(
          { _id: contactId, userId, "chatbotSession.executionId": session.executionId },
          { $unset: { chatbotSession: 1 } },
          { timestamps: false },
        );
        session = undefined;
      }
    } catch (error) {
      logger.warn(
        { executionId: session?.executionId, error: String(error) },
        "Could not check whether a chatbot session has expired",
      );
    }
  }

  // ── Resume existing session (contact mid-flow, waiting for button/list) ──
  if (session?.flowId && session?.currentNodeId) {
    const flow = await ChatbotFlowModel.findOne({
      _id: new mongoose.Types.ObjectId(session.flowId),
      userId,
      status: "PUBLISHED",
    }).lean() as ChatbotFlow | null;

    if (flow) {
      await repairBharatBotanicsInterestBranches(flow, userId);
      if (ctx.interactiveReplyId) {
        const replyVariables = { ...(session.variables ?? {}) };
        const waitingNode = flow.nodes.find((node) => node.id === session.currentNodeId);
        // Imported flows use the visible reply text in conditions and
        // attributes, while the ID is only used to resume the graph.
        if (ctx.text) {
          replyVariables["list_reply"] = ctx.text;
          replyVariables["button_reply"] = ctx.text;
          replyVariables["selected_option"] = ctx.text;
          replyVariables["selected_value"] = ctx.text;
        }
        replyVariables["list_reply_id"] = ctx.interactiveReplyId;
        replyVariables["button_reply_id"] = ctx.interactiveReplyId;
        replyVariables["selected_option_id"] = ctx.interactiveReplyId;
        replyVariables["selected_value_id"] = ctx.interactiveReplyId;
        const responseField = getChatbotResponseFields(flow).find(
          (field) => field.nodeId === session.currentNodeId,
        );
        if (waitingNode && responseField) {
          replyVariables[responseField.key] = getInteractiveChatbotResponseValue(
            waitingNode,
            ctx.interactiveReplyId,
            ctx.text,
          );
        }

        // Find the outgoing edge matching the button/row the user pressed
        const edge =
          flow.edges.find(
            (e) =>
              e.source === session.currentNodeId &&
              e.sourceHandle === ctx.interactiveReplyId,
          ) ??
          flow.edges.find((e) => e.source === session.currentNodeId); // fallback: first edge

        if (edge) {
          const executionId = session.executionId ?? await createChatbotExecution(
            flow,
            userId,
            contactId,
            "LEGACY_SESSION",
            ctx.sourceMessageId,
            new Date(session.startedAt),
          );
          if (responseField) {
            await persistQuestionResponseAnswers(
              flow,
              userId,
              contactId,
              executionId,
              replyVariables,
              "IN_PROGRESS",
            );
          }
          await executeFlow(
            flow, edge.target, phone, contact, userId, contactId, replyVariables,
            executionId,
            new Date(session.startedAt),
          );
          return;
        }
      }

      // User sent a plain text message while mid-flow.
      const waitingNode = flow.nodes.find((n) => n.id === session.currentNodeId);
      if (
        ctx.text &&
        !ctx.interactiveReplyId &&
        waitingNode?.type === "question" &&
        looksLikeCustomerQuestion(ctx.text) &&
        await runAtWassupSmartBot(contactId, userId, ctx.text)
      ) {
        return;
      }
      if (ctx.text && waitingNode?.type === "question") {
        const variable = String(waitingNode.data["variable"] ?? "").trim();
        const answer = ctx.text.trim();
        const isOptionalSkip =
          waitingNode.data["required"] === false &&
          answer.toLowerCase() === "skip";
        const validationMessage = getChatbotQuestionValidationMessage(
          flow.name,
          variable,
          answer,
          typeof waitingNode.data["validationType"] === "string"
            ? waitingNode.data["validationType"]
            : undefined,
        );
        if (validationMessage && !isOptionalSkip) {
          await saveSession(contactId, userId, {
            flowId: String(flow._id),
            currentNodeId: waitingNode.id,
            variables: session.variables ?? {},
            startedAt: new Date(session.startedAt),
            ...(session.executionId ? { executionId: session.executionId } : {}),
          });
          const result = await withCreditCharge({
            userId,
            description: `Chatbot validation prompt to ${phone}`,
            send: () => sendTextMessage(phone, validationMessage, userId.toString()),
          });
          const whatsappMessageId = result.messages?.[0]?.id;
          await storeOutbound(userId, contactId, validationMessage, {
            ...(whatsappMessageId ? { whatsappMessageId } : {}),
          });
          logger.info(
            { flowId: String(flow._id), nodeId: waitingNode.id, variable },
            "Chatbot answer rejected by question validation",
          );
          return;
        }
        const nextVariables = { ...(session.variables ?? {}) };
        if (variable) {
          nextVariables[variable] =
            waitingNode.data["required"] === false &&
            answer.toLowerCase() === "skip"
              ? ""
              : answer;
        }
        const edge = flow.edges.find((e) => e.source === session.currentNodeId);
        const executionId = session.executionId ?? await createChatbotExecution(
          flow,
          userId,
          contactId,
          "LEGACY_SESSION",
          ctx.sourceMessageId,
          new Date(session.startedAt),
        );
        await persistQuestionResponseAnswers(
          flow,
          userId,
          contactId,
          executionId,
          nextVariables,
          edge ? "IN_PROGRESS" : "COMPLETED",
        );
        if (edge) {
          await executeFlow(
            flow, edge.target, phone, contact, userId, contactId, nextVariables,
            executionId,
            new Date(session.startedAt),
          );
        } else {
          await clearSession(contactId, userId, "COMPLETED", executionId, String(flow._id));
        }
        return;
      }

      // Check if it matches a keyword trigger in any flow (allows flow switching).
      const published = await ChatbotFlowModel.find({ userId, status: "PUBLISHED" }).lean() as ChatbotFlow[];
      const kw = findKeywordTriggerInFlows(published, ctx.text);
      if (kw) {
        const legacyExecutionId = session.executionId ?? await createChatbotExecution(
          flow,
          userId,
          contactId,
          "LEGACY_SESSION",
          undefined,
          new Date(session.startedAt),
        );
        await clearSession(contactId, userId, "INTERRUPTED", legacyExecutionId, String(flow._id));
        await startTrackedFlow(
          kw.flow, kw.startNodeId, phone, contact, userId, contactId, {},
          "KEYWORD", ctx.sourceMessageId,
        );
        return;
      }

      // Give unmatched free text to the AI fallback while preserving the
      // flow state for a later valid button/list reply.
      if (ctx.text && !ctx.interactiveReplyId && await runAtWassupSmartBot(contactId, userId, ctx.text)) return;

      // A configured default fallback handles free-text messages that do not
      // match a keyword while the customer is paused at a menu/button node.
      // Question nodes were handled above so their answers remain intact.
      const fallbackMatch = findDefaultFallbackTrigger(published);
      if (ctx.text && !ctx.interactiveReplyId && fallbackMatch) {
        const legacyExecutionId = session.executionId ?? await createChatbotExecution(
          flow,
          userId,
          contactId,
          "LEGACY_SESSION",
          undefined,
          new Date(session.startedAt),
        );
        await clearSession(contactId, userId, "INTERRUPTED", legacyExecutionId, String(flow._id));
        await startTrackedFlow(
          fallbackMatch.flow, fallbackMatch.startNodeId, phone, contact, userId, contactId, {},
          "DEFAULT", ctx.sourceMessageId,
        );
        return;
      }

      // Stay in session, no action — wait for valid button press
      return;
    }

    // Flow no longer published — clear stale session and fall through
    await clearSession(contactId, userId, "STOPPED");
  }

  // ── Find a matching trigger in all published flows ────────────────────────
  const publishedFlows = await ChatbotFlowModel.find({ userId, status: "PUBLISHED" }).lean() as ChatbotFlow[];
  for (const flow of publishedFlows) {
    await repairBharatBotanicsInterestBranches(flow, userId);
  }

  // Priority 1 — keyword triggers (specific beats generic)
  const kwMatch = findKeywordTriggerInFlows(publishedFlows, ctx.text);
  if (kwMatch) {
    await ContactModel.updateOne(
      { _id: contactId, userId },
      { $unset: { aiSmartBotSessionStartedAt: 1, aiSmartBotLastActivityAt: 1 } },
    );
    await startTrackedFlow(
      kwMatch.flow, kwMatch.startNodeId, phone, contact, userId, contactId, {},
      "KEYWORD", ctx.sourceMessageId,
    );
    return;
  }

  // Unmatched messages may continue an AI conversation or start a new one.
  // Active chatbot flows and keyword matches always keep priority.
  if (await runAtWassupSmartBot(contactId, userId, ctx.text)) return;

  // Default start triggers run only when the AI fallback did not handle it.
  const startMatch = findStartTrigger(publishedFlows);
  if (startMatch) {
    await startTrackedFlow(
      startMatch.flow, startMatch.startNodeId, phone, contact, userId, contactId, {},
      "DEFAULT", ctx.sourceMessageId,
    );
    return;
  }
}

/**
 * Resume a chatbot after a user submits a WhatsApp Flow form.
 *
 * A Flow Reply node deliberately pauses the chatbot session. Meta sends the
 * completed form back as an nfm_reply webhook, so the next edge in the
 * chatbot graph is executed only after the form has been submitted.
 */
export async function resumeChatbotAfterFlowSubmission(
  contactId: mongoose.Types.ObjectId,
  userId: mongoose.Types.ObjectId,
  submittedData: Record<string, unknown>,
  sourceMessageId?: string,
): Promise<void> {
  const contact = await ContactModel.findById(contactId).lean() as Record<string, unknown> | null;
  if (!contact) return;

  const session = contact["chatbotSession"] as Session | undefined;
  if (!session?.flowId || !session.currentNodeId) {
    logger.warn({
      contactId: String(contactId),
      submittedKeys: Object.keys(submittedData),
    }, "Flow submitted without a paused chatbot session");
    return;
  }

  const flow = await ChatbotFlowModel.findOne({
    _id: new mongoose.Types.ObjectId(session.flowId),
    userId,
    status: "PUBLISHED",
  }).lean() as ChatbotFlow | null;

  if (!flow) {
    await clearSession(contactId, userId, "STOPPED");
    logger.warn({ flowId: session.flowId }, "Cannot resume chatbot after Flow submission");
    return;
  }

  // Meta may include submitted values under `data`; merge that object into the
  // top level so downstream chatbot nodes can use {{full_name}}, {{date}}, etc.
  const nestedData = submittedData["data"];
  const formValues =
    nestedData && typeof nestedData === "object" && !Array.isArray(nestedData)
      ? { ...submittedData, ...(nestedData as Record<string, unknown>) }
      : submittedData;
  const variables = { ...(session.variables ?? {}) };
  const internalKeys = new Set(["flow_token", "version", "source", "screen", "data"]);

  for (const [key, value] of Object.entries(formValues)) {
    if (!internalKeys.has(key)) variables[key] = value;
  }
  if (session.executionId && mongoose.isValidObjectId(session.executionId)) {
    const safeAnswers = Object.fromEntries(
      Object.entries(formValues)
        .filter(([key, value]) =>
          !internalKeys.has(key) &&
          /^[a-zA-Z0-9_-]{1,60}$/.test(key) &&
          ["string", "number", "boolean"].includes(typeof value),
        )
        .slice(0, 40)
        .map(([key, value]) => [key, typeof value === "string" ? value.slice(0, 1000) : value]),
    );
    await ChatbotResponseModel.updateOne(
      {
        userId,
        flowId: new mongoose.Types.ObjectId(session.flowId),
        executionId: new mongoose.Types.ObjectId(session.executionId),
      },
      {
        $setOnInsert: {
          userId,
          flowId: new mongoose.Types.ObjectId(session.flowId),
          executionId: new mongoose.Types.ObjectId(session.executionId),
          contactId,
          submittedAt: new Date(),
          answers: safeAnswers,
        },
      },
      { upsert: true },
    );
  }

  const nextEdge = flow.edges.find((edge) => edge.source === session.currentNodeId);
  if (!nextEdge) {
    logger.error({
      flowId: session.flowId,
      currentNodeId: session.currentNodeId,
      submittedKeys: Object.keys(submittedData),
    }, "Flow submission has no outgoing chatbot edge");
    await clearSession(contactId, userId, "FAILED", session.executionId, session.flowId);
    return;
  }

  const phone = String(contact["phone"] ?? "").replace(/\s+/g, "");
  logger.info({
    flowId: session.flowId,
    currentNodeId: session.currentNodeId,
    nextNodeId: nextEdge.target,
    variableKeys: Object.keys(variables),
  }, "Resuming chatbot after WhatsApp Flow submission");
  const executionId = session.executionId ?? await createChatbotExecution(
    flow,
    userId,
    contactId,
    "LEGACY_SESSION",
    sourceMessageId,
    new Date(session.startedAt),
  );
  await executeFlow(
    flow, nextEdge.target, phone, contact, userId, contactId, variables,
    executionId,
    new Date(session.startedAt),
  );
}

// ── Trigger Resolution ─────────────────────────────────────────────────────────

function findKeywordTriggerInFlows(
  flows: ChatbotFlow[],
  text: string | undefined,
): { flow: ChatbotFlow; startNodeId: string } | null {
  if (!text) return null;

  for (const flow of flows) {
    for (const node of flow.nodes) {
      if (node.type !== "keyword") continue;

      const keywords = (node.data["keywords"] as string[] | undefined) ?? [];
      const matchType = (node.data["matchType"] as string | undefined) ?? "contains";
      const caseSensitive = (node.data["caseSensitive"] as boolean | undefined) ?? false;

      const input = caseSensitive ? text.trim() : text.trim().toLowerCase();

      const matched = keywords.some((kw) => {
        const k = caseSensitive ? kw.trim() : kw.trim().toLowerCase();
        return matchType === "exact" ? input === k : input.includes(k);
      });

      if (matched) {
        // Jump directly to the first node after the keyword trigger
        const edge = flow.edges.find((e) => e.source === node.id);
        return { flow, startNodeId: edge?.target ?? node.id };
      }
    }
  }
  return null;
}

function findStartTrigger(
  flows: ChatbotFlow[],
): { flow: ChatbotFlow; startNodeId: string } | null {
  const fallback = findDefaultFallbackTrigger(flows);
  if (fallback) return fallback;

  for (const flow of flows) {
    const startNode = flow.nodes.find((n) => n.type === "start");
    if (startNode) {
      const edge = flow.edges.find((e) => e.source === startNode.id);
      return { flow, startNodeId: edge?.target ?? startNode.id };
    }
  }
  return null;
}

function findDefaultFallbackTrigger(
  flows: ChatbotFlow[],
): { flow: ChatbotFlow; startNodeId: string } | null {
  for (const flow of flows) {
    const startNode = flow.nodes.find(
      (node) => node.type === "start" && node.data["unmatchedMessageFallback"] === true,
    );
    if (!startNode) continue;

    const edge = flow.edges.find((item) => item.source === startNode.id);
    return { flow, startNodeId: edge?.target ?? startNode.id };
  }
  return null;
}

// ── Flow Execution Loop ────────────────────────────────────────────────────────

async function startTrackedFlow(
  flow: ChatbotFlow,
  startNodeId: string,
  phone: string,
  contact: Record<string, unknown>,
  userId: mongoose.Types.ObjectId,
  contactId: mongoose.Types.ObjectId,
  variables: Record<string, unknown>,
  triggerType: ChatbotTriggerType,
  sourceMessageId?: string,
): Promise<void> {
  const startedAt = new Date();
  const executionId = await createChatbotExecution(
    flow,
    userId,
    contactId,
    triggerType,
    sourceMessageId,
    startedAt,
  );
  await executeFlow(flow, startNodeId, phone, contact, userId, contactId, variables, executionId, startedAt);
}

async function createChatbotExecution(
  flow: ChatbotFlow,
  userId: mongoose.Types.ObjectId,
  contactId: mongoose.Types.ObjectId,
  triggerType: ChatbotTriggerType,
  sourceMessageId: string | undefined,
  startedAt: Date,
): Promise<string | undefined> {
  const run = {
    userId,
    flowId: flow._id,
    contactId,
    ...(sourceMessageId ? { sourceMessageId } : {}),
    triggerType,
    status: "ACTIVE" as const,
    startedAt,
    lastActivityAt: startedAt,
  };

  try {
    let executionId: string;
    let inserted = false;

    if (sourceMessageId) {
      const result = await ChatbotExecutionModel.updateOne(
        { userId, sourceMessageId },
        { $setOnInsert: run },
        { upsert: true, timestamps: false },
      );
      inserted = result.upsertedCount > 0;
      const existing = await ChatbotExecutionModel.findOne({ userId, sourceMessageId })
        .select("_id")
        .lean();
      if (!existing) throw new Error("Chatbot execution record was not available after upsert");
      executionId = String(existing._id);
    } else {
      const created = await ChatbotExecutionModel.create(run);
      executionId = String(created._id);
      inserted = true;
    }

    if (inserted) {
      try {
        await ChatbotFlowModel.updateOne(
          { _id: flow._id, userId },
          { $inc: { "analytics.triggered": 1 } },
          { timestamps: false },
        );
      } catch (error) {
        logger.warn(
          { flowId: String(flow._id), error: String(error) },
          "Chatbot run saved but lifetime trigger counter could not be updated",
        );
      }
    }

    return executionId;
  } catch (error) {
    if (sourceMessageId && (error as { code?: number }).code === 11000) {
      const existing = await ChatbotExecutionModel.findOne({ userId, sourceMessageId })
        .select("_id")
        .lean()
        .catch(() => null);
      if (existing) return String(existing._id);
    }

    // Activity tracking is best-effort so a history write never blocks a
    // customer-facing WhatsApp reply.
    logger.error(
      { flowId: String(flow._id), contactId: String(contactId), error: String(error) },
      "Could not record chatbot execution; continuing flow",
    );
    return undefined;
  }
}

async function executeFlow(
  flow: ChatbotFlow,
  startNodeId: string,
  phone: string,
  contact: Record<string, unknown>,
  userId: mongoose.Types.ObjectId,
  contactId: mongoose.Types.ObjectId,
  variables: Record<string, unknown>,
  executionId?: string,
  startedAt = new Date(),
): Promise<void> {
  if (executionId) {
    await ChatbotExecutionModel.updateOne(
      {
        _id: new mongoose.Types.ObjectId(executionId),
        userId,
        status: "ACTIVE",
      },
      { $set: { lastActivityAt: new Date() } },
      { timestamps: false },
    ).catch((error: unknown) => {
      logger.warn(
        { flowId: String(flow._id), executionId, error: String(error) },
        "Could not refresh chatbot execution activity time",
      );
    });
  }

  try {
    await executeFlowNodes(
      flow, startNodeId, phone, contact, userId, contactId, variables, executionId, startedAt,
    );
  } catch (error) {
    await clearSession(contactId, userId, "FAILED", executionId, String(flow._id)).catch((statusError: unknown) => {
      logger.warn(
        { flowId: String(flow._id), error: String(statusError) },
        "Could not finalize failed chatbot execution",
      );
    });
    throw error;
  }
}

async function executeFlowNodes(
  flow: ChatbotFlow,
  startNodeId: string,
  phone: string,
  contact: Record<string, unknown>,
  userId: mongoose.Types.ObjectId,
  contactId: mongoose.Types.ObjectId,
  variables: Record<string, unknown>,
  executionId?: string,
  startedAt = new Date(),
): Promise<void> {
  let currentNodeId: string | undefined = startNodeId;
  let steps = 0;
  let terminalStatus: ChatbotExecutionStatus = "COMPLETED";

  while (currentNodeId && steps < MAX_STEPS) {
    steps++;

    // Unpublishing must stop a flow that is already progressing through nodes,
    // not only prevent the next inbound message from starting it.
    const stillPublished = await ChatbotFlowModel.exists({
      _id: flow._id,
      userId,
      status: "PUBLISHED",
    });
    if (!stillPublished) {
      await clearSession(contactId, userId, "STOPPED", executionId, String(flow._id));
      logger.info({ flowId: String(flow._id) }, "Chatbot flow unpublished; stopping execution");
      return;
    }

    const node = flow.nodes.find((n) => n.id === currentNodeId);
    if (!node) {
      logger.warn({ nodeId: currentNodeId, flowId: String(flow._id) }, "Chatbot node not found");
      terminalStatus = "FAILED";
      break;
    }

    logger.info({ step: steps, nodeId: node.id, type: node.type }, "Chatbot executing node");

    // Re-fetch contact so attribute/tag changes made mid-flow are visible to conditions
    const freshContact =
      (await ContactModel.findById(contactId).lean()) as Record<string, unknown> | null;
    if (!freshContact) {
      terminalStatus = "INTERRUPTED";
      break;
    }

    const result = await executeNode(
      node, flow, phone, freshContact, userId, contactId, variables,
    );

    if (result.error) {
      logger.error({
        nodeId: node.id,
        nodeType: node.type,
        flowId: String(flow._id),
        error: result.error,
      }, "Chatbot node error — preserving session for retry");
      // Keep the session at the failed node. This is especially important for
      // Flow Reply nodes: if Meta rejects the outbound Flow message, a later
      // retry should not force the customer to restart the whole chatbot.
      await saveSession(contactId, userId, {
        flowId: String(flow._id),
        currentNodeId: node.id,
        variables,
        startedAt,
        ...(executionId ? { executionId } : {}),
      });
      return;
    }

    if (result.waitForInput) {
      // Save where we stopped so we can resume on the next message
      await saveSession(contactId, userId, {
        flowId: String(flow._id),
        currentNodeId: node.id,
        variables,
        startedAt,
        ...(executionId ? { executionId } : {}),
      });
      return;
    }

    // Advance to the next node via the appropriate outgoing edge
    const handle = result.edgeHandle; // set by branching nodes (condition, errorHandler)
    const outEdge = flow.edges.find(
      (e) =>
        e.source === currentNodeId &&
        (handle !== undefined ? e.sourceHandle === handle : true),
    );

    currentNodeId = outEdge?.target;
  }

  if (steps >= MAX_STEPS) {
    terminalStatus = "FAILED";
    logger.warn({ flowId: String(flow._id) }, "Chatbot max steps reached");
  }

  // Flow finished — clear the session and finalize its lightweight run record.
  if (terminalStatus === "COMPLETED" && executionId) {
    try {
      const explicitlySavedQuestionKeys = getExplicitChatbotResponseKeys(flow);
      const answers = collectChatbotResponseAnswers(flow, variables);
      const hasLegacyLeadDetails =
        ["customer_name", "delivery_address", "postal_code"].some((key) => answers[key] !== undefined);
      const hasExplicitlySavedAnswers =
        explicitlySavedQuestionKeys.some((key) => answers[key] !== undefined);
      if (!hasLegacyLeadDetails && !hasExplicitlySavedAnswers) {
        await clearSession(contactId, userId, terminalStatus, executionId, String(flow._id));
        return;
      }
      await ChatbotResponseModel.updateOne(
        {
          userId,
          flowId: flow._id,
          executionId: new mongoose.Types.ObjectId(executionId),
        },
        {
          $set: { answers, status: "COMPLETED", submittedAt: new Date() },
          $setOnInsert: {
            userId,
            flowId: flow._id,
            executionId: new mongoose.Types.ObjectId(executionId),
            contactId,
            submittedAt: new Date(),
          },
        },
        { upsert: true },
      );
    } catch (error) {
      logger.error(
        { flowId: String(flow._id), executionId, error: String(error) },
        "Chatbot response could not be saved",
      );
    }
  }
  await clearSession(contactId, userId, terminalStatus, executionId, String(flow._id));
}

async function persistQuestionResponseAnswers(
  flow: ChatbotFlow,
  userId: mongoose.Types.ObjectId,
  contactId: mongoose.Types.ObjectId,
  executionId: string | undefined,
  variables: Record<string, unknown>,
  status: "IN_PROGRESS" | "COMPLETED",
): Promise<void> {
  const responseKeys = getExplicitChatbotResponseKeys(flow);
  if (!responseKeys.length || !executionId || !mongoose.isValidObjectId(executionId)) return;

  const answers = collectChatbotResponseAnswers(flow, variables);
  if (!responseKeys.some((key) => answers[key] !== undefined)) return;

  try {
    await ChatbotResponseModel.updateOne(
      {
        userId,
        flowId: flow._id,
        executionId: new mongoose.Types.ObjectId(executionId),
      },
      {
        $set: { answers, status },
        $setOnInsert: {
          userId,
          flowId: flow._id,
          executionId: new mongoose.Types.ObjectId(executionId),
          contactId,
          submittedAt: new Date(),
        },
      },
      { upsert: true },
    );
  } catch (error) {
    logger.error(
      { flowId: String(flow._id), executionId, savedAnswerKeys: Object.keys(answers), error: String(error) },
      "Chatbot question answers could not be saved",
    );
  }
}

// ── Node Executor ──────────────────────────────────────────────────────────────

async function executeNode(
  node: ChatbotNode,
  _flow: ChatbotFlow,
  phone: string,
  contact: Record<string, unknown>,
  userId: mongoose.Types.ObjectId,
  contactId: mongoose.Types.ObjectId,
  variables: Record<string, unknown>,
): Promise<{ waitForInput?: boolean; edgeHandle?: string; error?: string }> {
  const d = node.data;

  try {
    switch (node.type) {

      // ── Triggers — pass-through, no action ──────────────────────────────
      case "start":
      case "keyword":
        return {};

      // ── Text Reply ────────────────────────────────────────────────────────
      case "textReply": {
        const message = interpolate(String(d["message"] ?? ""), variables, contact);
        if (message) {
          const ms = Number(d["typingDelay"] ?? 0);
          if (ms > 0 && ms <= 5000) await sleep(ms);
          const result = await withCreditCharge({
            userId,
            description: `Chatbot text message to ${phone}`,
            send: () => sendTextMessage(phone, message, userId.toString()),
          });
          const whatsappMessageId = result.messages?.[0]?.id;
          await storeOutbound(userId, contactId, message, {
            ...(whatsappMessageId ? { whatsappMessageId } : {}),
          });
        }
        return {};
      }

      // ── Media Reply ───────────────────────────────────────────────────────
      case "mediaReply": {
        const mediaType = (d["mediaType"] as "image" | "video" | "audio" | "document") ?? "image";
        const mediaUrl = String(d["mediaUrl"] ?? "");
        const mediaId = String(d["mediaId"] ?? "");
        const mediaFilename = d["mediaFilename"] ? String(d["mediaFilename"]) : undefined;
        const caption = d["caption"] ? String(d["caption"]) : undefined;
        if (mediaId || mediaUrl) {
          const result = await withCreditCharge({
            userId,
            description: `Chatbot media message to ${phone}`,
            send: () => mediaId
              ? sendMediaMessage(
                  phone,
                  mediaId,
                  mediaType,
                  mediaFilename,
                  userId.toString(),
                  caption,
                )
              : sendMediaByUrl(
                  phone,
                  mediaType,
                  mediaUrl,
                  caption,
                  mediaFilename,
                  userId.toString(),
                ),
          });
          const whatsappMessageId = result.messages?.[0]?.id;
          await storeOutbound(userId, contactId, caption || `[${mediaType}]`, {
            mediaType,
            ...(mediaId ? { mediaId, ...(mediaFilename ? { mediaFilename } : {}) } : { mediaUrl }),
            ...(whatsappMessageId ? { whatsappMessageId } : {}),
          });
        }
        return {};
      }

      // ── CTA Buttons — waits for user to press a button ───────────────────
      case "ctaButton": {
        const body = interpolate(String(d["body"] ?? ""), variables, contact);
        const footer = d["footer"] ? String(d["footer"]) : undefined;
        const buttons = (d["buttons"] as Array<{ id: string; title: string }> | undefined) ?? [];
        if (!body || buttons.length === 0) {
          logger.warn({ nodeId: node.id, body, buttonCount: buttons.length }, "ctaButton node skipped — body or buttons missing");
          return {}; // don't hang: advance to next node
        }
        logger.info({ nodeId: node.id, body, buttonCount: buttons.length }, "Sending interactive buttons");
        const result = await withCreditCharge({
          userId,
          description: `Chatbot button message to ${phone}`,
          send: () =>
            sendInteractiveButtons(
              phone,
              body,
              footer,
              buttons,
              userId.toString(),
            ),
        });
        const whatsappMessageId = result.messages?.[0]?.id;
        await storeOutbound(userId, contactId, body, {
          ...(whatsappMessageId ? { whatsappMessageId } : {}),
        });
        return { waitForInput: true };
      }

      // ── List Reply — waits for user to select a row ───────────────────────
      case "listReply": {
        const header = d["header"] ? String(d["header"]) : undefined;
        const body = interpolate(String(d["body"] ?? ""), variables, contact);
        const footer = d["footer"] ? String(d["footer"]) : undefined;
        const buttonText = String(d["buttonText"] ?? "Select");
        const rawSections = (d["sections"] as Array<{
          title: string;
          rows: Array<{ id: string; title: string; description?: string }>;
        }> | undefined) ?? [];

        // Sanitize: ensure every section has a non-empty title (Meta rejects blank titles)
        // and filter out rows with empty titles.
        const sections = rawSections
          .map((s, i) => ({
            title: s.title?.trim() || `Section ${i + 1}`,
            rows: (s.rows ?? []).filter((r) => r.title?.trim()),
          }))
          .filter((s) => s.rows.length > 0);

        if (!body || sections.length === 0) {
          logger.warn(
            { nodeId: node.id, body, sectionCount: rawSections.length, sanitizedCount: sections.length },
            "listReply node skipped — body or sections missing/empty after sanitization",
          );
          return {}; // don't hang: advance to next node
        }
        logger.info(
          { nodeId: node.id, body, sectionCount: sections.length, rowCounts: sections.map((s) => s.rows.length) },
          "Sending interactive list",
        );
        const result = await withCreditCharge({
          userId,
          description: `Chatbot list message to ${phone}`,
          send: () =>
            sendInteractiveList(
              phone,
              header,
              body,
              footer,
              buttonText,
              sections,
              userId.toString(),
            ),
        });
        const whatsappMessageId = result.messages?.[0]?.id;
        await storeOutbound(userId, contactId, body, {
          ...(whatsappMessageId ? { whatsappMessageId } : {}),
        });
        return { waitForInput: true };
      }

      // ── Template ──────────────────────────────────────────────────────────
      case "template": {
        const templateName = String(d["templateName"] ?? "");
        const language = String(d["language"] ?? "en_US");
        if (templateName) {
          const templateDetails = await resolveTemplateDetails(userId, templateName);
          const template = templateDetails.template;
          const structure = getTemplateStructure(template);
          const configuredVariables = (Array.isArray(d["variables"]) ? d["variables"] : []) as
            Array<string | { value?: unknown }>;
          const bodyValues: TemplateParameterValues = {};

          structure.bodyVariableIndices.forEach((index, position) => {
            const entry = configuredVariables[position];
            const rawValue = typeof entry === "string"
              ? entry
              : entry && typeof entry === "object"
                ? String(entry.value ?? "")
                : String(entry ?? "");
            bodyValues[String(index)] = interpolate(rawValue, variables, contact);
          });

          const headerValues: TemplateParameterValues = {};
          const headerVariable = String(d["headerVar"] ?? "").trim();
          if (headerVariable && structure.headerVariableIndices.length > 0) {
            const index = structure.headerVariableIndices[0];
            headerValues[String(index)] = interpolate(headerVariable, variables, contact);
          }

          if (structure.requiresMediaHeader) {
            const configuredMediaUrl = String(d["headerMediaUrl"] ?? "").trim();
            if (configuredMediaUrl) {
              headerValues.media = interpolate(configuredMediaUrl, variables, contact);
            } else {
              const sampleUrl = getTemplateMediaExample(template);
              if (!sampleUrl) {
                throw new Error(
                  "This template's media header sample is unavailable. Refresh templates or add a media URL in the chatbot node.",
                );
              }
              headerValues.media = await uploadTemplateSampleForMessage(
                sampleUrl,
                structure.headerFormat as "IMAGE" | "VIDEO" | "DOCUMENT",
                userId.toString(),
              );
              if (structure.headerFormat === "DOCUMENT") {
                headerValues.mediaFilename = `${templateName}.pdf`;
              }
            }
          }

          const components = buildTemplateComponents(template, bodyValues, headerValues, {
            name: String(contact.name ?? ""),
            phone,
          });
          const result = await withCreditCharge({
            userId,
            category: templateDetails.category,
            description: `Chatbot template message to ${phone}`,
            send: () =>
              sendTemplateMessage(
                phone,
                templateName,
                language,
                components,
                userId.toString(),
              ),
          });
          await storeOutbound(userId, contactId, `[template: ${templateName}]`, {
            templateId: templateDetails.templateId,
            ...(result.messages?.[0]?.id
              ? { whatsappMessageId: result.messages[0].id }
              : {}),
            ...getTemplateMessageMediaFields(components),
          });
        }
        return {};
      }

      // ── Location ──────────────────────────────────────────────────────────
      case "location": {
        const action = String(d["action"] ?? "request");
        if (action === "request") {
          const message = String(d["message"] ?? "Please share your location.");
          const result = await withCreditCharge({
            userId,
            description: `Chatbot location request to ${phone}`,
            send: () =>
              sendLocationRequest(phone, message, userId.toString()),
          });
          const whatsappMessageId = result.messages?.[0]?.id;
          await storeOutbound(userId, contactId, message, {
            ...(whatsappMessageId ? { whatsappMessageId } : {}),
          });
        } else {
          const lat = String(d["lat"] ?? "0");
          const lng = String(d["lng"] ?? "0");
          const name = d["locationName"] ? String(d["locationName"]) : undefined;
          const result = await withCreditCharge({
            userId,
            description: `Chatbot location message to ${phone}`,
            send: () =>
              sendLocationMessage(
                phone,
                lat,
                lng,
                name,
                userId.toString(),
              ),
          });
          const whatsappMessageId = result.messages?.[0]?.id;
          await storeOutbound(
            userId,
            contactId,
            `[location${name ? `: ${name}` : ""}]`,
            { ...(whatsappMessageId ? { whatsappMessageId } : {}) },
          );
        }
        return {};
      }

      // ── Flow Reply (send a WhatsApp Flow form) ────────────────────────────
      case "flowReply": {
        const metaFlowId = String(d["flowId"] ?? "");
        const headerText = d["headerText"] ? String(d["headerText"]) : undefined;
        const bodyText = String(d["bodyText"] ?? "Please complete the form below.");
        const ctaLabel = String(d["ctaLabel"] ?? "Open Form");
        if (metaFlowId) {
          const flowMessageId = await withCreditCharge({
            userId,
            description: `Chatbot Flow message to ${phone}`,
            send: () =>
              sendWhatsAppFlowMessage(
                phone,
                metaFlowId,
                userId,
                headerText,
                bodyText,
                ctaLabel,
              ),
          });
          await storeOutbound(userId, contactId, bodyText, {
            ...(mongoose.Types.ObjectId.isValid(metaFlowId)
              ? { flowId: new mongoose.Types.ObjectId(metaFlowId) }
              : {}),
            whatsappMessageId: flowMessageId,
          });
          // Do not advance yet. The webhook resumes this node's outgoing edge
          // once the user submits the form.
          return { waitForInput: true };
        }
        return {};
      }

      // ── Condition — branches on contact fields or session variables ────────
      case "condition": {
        const conditions =
          (d["conditions"] as Array<{ field: string; operator: string; value: unknown }> | undefined) ?? [];
        const logicType = String(d["logicType"] ?? "AND");
        const results = conditions.map((c) => evaluateCondition(c, contact, variables));
        const passed = logicType === "OR" ? results.some(Boolean) : results.every(Boolean);
        return { edgeHandle: passed ? "true" : "false" };
      }

      // ── Tag — add or remove contact tags ─────────────────────────────────
      case "tag": {
        // Tags are stored as ObjectId refs; log for now — full resolution
        // would require a TagModel lookup by name, which varies per project.
        logger.info(
          { action: d["action"], tags: d["tags"], contactId: String(contactId) },
          "Chatbot tag node (skipped — tag name→ID resolution not yet wired)",
        );
        return {};
      }

      // ── Attribute — set contact fields or session variables ───────────────
      case "attribute": {
        const attrs =
          (d["attributes"] as Array<{ name: string; operator: string; value: unknown }> | undefined) ?? [];
        const contactPatch: Record<string, unknown> = {};

        for (const attr of attrs) {
          const val = interpolate(String(attr.value ?? ""), variables, contact);
          if (attr.operator === "set") {
            if (attr.name === "name" || attr.name === "email") {
              contactPatch[attr.name] = val;
            } else {
              variables[attr.name] = val;
            }
          } else if (attr.operator === "inc") {
            variables[attr.name] = Number(variables[attr.name] ?? 0) + Number(val);
          } else if (attr.operator === "dec") {
            variables[attr.name] = Number(variables[attr.name] ?? 0) - Number(val);
          }
        }

        if (Object.keys(contactPatch).length > 0) {
          await ContactModel.findByIdAndUpdate(contactId, { $set: contactPatch });
        }
        return {};
      }

      // ── Custom API call ───────────────────────────────────────────────────
      case "customApi": {
        const method = String(d["method"] ?? "GET");
        const url = interpolate(String(d["url"] ?? ""), variables, contact);
        const rawHeaders = (d["headers"] as Array<{ key: string; value: string }> | undefined) ?? [];
        const bodyStr = d["body"]
          ? interpolate(String(d["body"]), variables, contact)
          : undefined;
        const responseMapping =
          (d["responseMapping"] as Array<Record<string, unknown>> | undefined) ?? [];

        const headers: Record<string, string> = {};
        rawHeaders.forEach(({ key, value }) => {
          if (key.trim()) headers[key.trim()] = value;
        });

        if (url) {
          try {
            const data = isBuiltInApiUrl(url)
              ? await executeBuiltInApi(url, bodyStr, variables, contact, userId)
              : await fetchExternalApi(url, method, headers, bodyStr);
            for (const m of responseMapping) {
              // Imported flows use path/variable; older saved flows used
              // responsePath/variableName. Accept both formats.
              const responsePath = String(
                m["path"] ?? m["responsePath"] ?? m["response_path"] ?? "",
              );
              const variableName = String(
                m["variable"] ?? m["variableName"] ?? m["variable_name"] ?? "",
              ).replace(/^\{\{|\}\}$/g, "").trim();
              if (!responsePath || !variableName) continue;
              const val = getNestedValue(data, responsePath);
              if (val !== undefined) variables[variableName] = val;
            }
          } catch (fetchErr) {
            logger.error({ fetchErr, url }, "Chatbot customApi node error");
          }
        }
        return {};
      }
      // ── Question — asks for free text and waits for the reply ────────────
      case "question": {
        const message = interpolate(String(d["question"] ?? ""), variables, contact);
        if (message) {
          const result = await withCreditCharge({
            userId,
            description: `Chatbot question message to ${phone}`,
            send: () => sendTextMessage(phone, message, userId.toString()),
          });
          const whatsappMessageId = result.messages?.[0]?.id;
          await storeOutbound(userId, contactId, message, {
            ...(whatsappMessageId ? { whatsappMessageId } : {}),
          });
        }
        return { waitForInput: true };
      }
      default:
        logger.info({ type: node.type }, "Chatbot node type not handled — skipping");
        return {};
    }
  } catch (err) {
    return { error: String(err) };
  }
}

// ── Condition Evaluator ────────────────────────────────────────────────────────

function evaluateCondition(
  condition: { field: string; operator: string; value: unknown },
  contact: Record<string, unknown>,
  variables: Record<string, unknown>,
): boolean {
  let actual: unknown;

  if (condition.field.startsWith("variable.")) {
    actual = variables[condition.field.slice("variable.".length)];
  } else if (condition.field.startsWith("contact.")) {
    actual = contact[condition.field.slice("contact.".length)];
  } else {
    actual = contact[condition.field] ?? variables[condition.field];
  }

  const aStr = String(actual ?? "").toLowerCase();
  const eStr = String(condition.value ?? "").toLowerCase();

  switch (condition.operator) {
    case "equals":       return aStr === eStr;
    case "not_equals":   return aStr !== eStr;
    case "contains":     return aStr.includes(eStr);
    case "not_contains": return !aStr.includes(eStr);
    case "starts_with":  return aStr.startsWith(eStr);
    case "ends_with":    return aStr.endsWith(eStr);
    case "is_empty":     return !actual || aStr === "";
    case "is_not_empty": return !!actual && aStr !== "";
    case "greater_than": return Number(actual) > Number(condition.value);
    case "less_than":    return Number(actual) < Number(condition.value);
    default:             return false;
  }
}

// ── WhatsApp Flow Message Sender ───────────────────────────────────────────────

async function sendWhatsAppFlowMessage(
  phone: string,
  flowReference: string,
  userId: mongoose.Types.ObjectId,
  headerText: string | undefined,
  bodyText: string,
  ctaLabel: string,
): Promise<string> {
  const { accessToken, phoneNumberId } = await getCredentials(userId.toString(), {
    allowEnvFallback: false,
  });

  // Look up internal flow to generate a trackable token
  // The chatbot UI stores our internal Flow document ID. Keep accepting a
  // Meta Flow ID as a backwards-compatible fallback for older saved nodes.
  const internalFlow = (
    mongoose.Types.ObjectId.isValid(flowReference)
      ? await FlowModel.findOne({ _id: new mongoose.Types.ObjectId(flowReference), userId, status: "PUBLISHED" }).lean()
      : null
  ) ?? await FlowModel.findOne({ metaFlowId: flowReference, userId, status: "PUBLISHED" }).lean() as {
    _id: mongoose.Types.ObjectId;
    metaFlowId?: string;
    screens?: Array<{ id: string }>;
  } | null;

  if (!internalFlow?.metaFlowId) {
    throw new Error("Select a published WhatsApp Flow before sending this chatbot node");
  }

  const flowToken = internalFlow
    ? `flow_${String(internalFlow._id)}_${Date.now()}`
    : "unused";
  const firstScreen = sanitizeFlowScreenId(internalFlow?.screens?.[0]?.id ?? "SCREEN_A");
  const normalizedPhone = normalizeWhatsAppPhone(phone);
  logger.info({
    to: normalizedPhone,
    flowReference,
    internalFlowId: String(internalFlow._id),
    metaFlowId: internalFlow.metaFlowId,
    firstScreen,
  }, "Sending WhatsApp Flow message to Meta");

  const res = await fetch(`https://graph.facebook.com/v22.0/${phoneNumberId}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: normalizedPhone,
      type: "interactive",
      interactive: {
        type: "flow",
        header: { type: "text", text: headerText ?? "Form" },
        body: { text: bodyText },
        footer: { text: "Powered by Airavata" },
        action: {
          name: "flow",
          parameters: {
            flow_message_version: "3",
            flow_token: flowToken,
            flow_id: internalFlow.metaFlowId,
            flow_cta: ctaLabel,
            flow_action: "navigate",
            flow_action_payload: { screen: firstScreen },
          },
        },
      },
    }),
  });

  const raw = await res.text();
  let responseData: { messages?: Array<{ id?: string }>; error?: { message?: string; code?: number; error_subcode?: number; fbtrace_id?: string } } = {};
  try {
    responseData = JSON.parse(raw) as typeof responseData;
  } catch {
    // Keep the raw response in the thrown error below.
  }

  if (!res.ok) {
    let err: { error?: { message?: string; code?: number; error_subcode?: number; fbtrace_id?: string } } = {};
    try {
      err = responseData;
    } catch {
      // Keep the raw response in the thrown error below.
    }
    logger.error({
      status: res.status,
      raw,
      metaError: err.error,
      to: normalizedPhone,
      metaFlowId: internalFlow.metaFlowId,
    }, "Meta rejected WhatsApp Flow message");
    throw new Error(`Meta flow message error: ${err.error?.message ?? raw ?? String(res.status)}`);
  }
  const messageId = responseData.messages?.[0]?.id;
  if (!messageId) {
    logger.error({ status: res.status, raw, to: normalizedPhone, metaFlowId: internalFlow.metaFlowId }, "Meta flow send returned no message ID");
    throw new Error("Meta accepted the Flow request but did not return a message ID");
  }
  logger.info({ to: normalizedPhone, metaFlowId: internalFlow.metaFlowId, messageId }, "Meta accepted WhatsApp Flow message");
  return messageId;
}

const FLOW_DIGIT_WORDS = ["ZERO", "ONE", "TWO", "THREE", "FOUR", "FIVE", "SIX", "SEVEN", "EIGHT", "NINE"];

function sanitizeFlowScreenId(id: string): string {
  return id.replace(/\d/g, (digit) => FLOW_DIGIT_WORDS[Number(digit)] ?? digit);
}

// ── Session Helpers ────────────────────────────────────────────────────────────

async function finishChatbotExecution(
  executionId: string,
  userId: mongoose.Types.ObjectId,
  flowId: string,
  status: ChatbotExecutionStatus,
) {
  if (!mongoose.isValidObjectId(executionId) || !mongoose.isValidObjectId(flowId)) return;
  const now = new Date();
  const finalized = await ChatbotExecutionModel.findOneAndUpdate(
    {
      _id: new mongoose.Types.ObjectId(executionId),
      userId,
      flowId: new mongoose.Types.ObjectId(flowId),
      status: "ACTIVE",
    },
    { $set: { status, endedAt: now, lastActivityAt: now } },
    { new: true, timestamps: false },
  ).select("_id").lean();

  if (finalized && status === "COMPLETED") {
    try {
      await ChatbotFlowModel.updateOne(
        { _id: new mongoose.Types.ObjectId(flowId), userId },
        { $inc: { "analytics.completed": 1 } },
        { timestamps: false },
      );
    } catch (error) {
      logger.warn(
        { flowId, error: String(error) },
        "Chatbot run completed but lifetime completion counter could not be updated",
      );
    }
  }
}

async function saveSession(
  contactId: mongoose.Types.ObjectId,
  userId: mongoose.Types.ObjectId,
  session: Session,
) {
  const lastActivityAt = new Date();
  await ContactModel.findOneAndUpdate(
    { _id: contactId, userId },
    { $set: { chatbotSession: session } },
  );

  if (session.executionId && mongoose.isValidObjectId(session.executionId)) {
    await ChatbotExecutionModel.updateOne(
      {
        _id: new mongoose.Types.ObjectId(session.executionId),
        userId,
        status: "ACTIVE",
      },
      { $set: { lastActivityAt } },
      { timestamps: false },
    ).catch((error: unknown) => {
      logger.warn(
        { executionId: session.executionId, error: String(error) },
        "Could not update chatbot run activity time",
      );
    });
  }
}

async function clearSession(
  contactId: mongoose.Types.ObjectId,
  userId: mongoose.Types.ObjectId,
  status: ChatbotExecutionStatus,
  executionId?: string,
  flowId?: string,
) {
  const contact = await ContactModel.findOne({ _id: contactId, userId })
    .select("chatbotSession")
    .lean();
  const session = contact?.chatbotSession as Session | undefined;
  const targetExecutionId = executionId ?? session?.executionId;
  const targetFlowId = flowId ?? session?.flowId;

  if (targetExecutionId && targetFlowId) {
    try {
      await finishChatbotExecution(targetExecutionId, userId, targetFlowId, status);
    } catch (error) {
      logger.warn(
        { flowId: targetFlowId, executionId: targetExecutionId, error: String(error) },
        "Could not finalize chatbot run history",
      );
    }
  }

  if (!session) return;
  if (executionId && session.executionId && executionId !== session.executionId) return;
  if (flowId && session.flowId !== flowId) return;

  const filter: Record<string, unknown> = { _id: contactId, userId };
  if (session.executionId) {
    filter["chatbotSession.executionId"] = session.executionId;
  } else {
    filter["chatbotSession.flowId"] = session.flowId;
    filter["chatbotSession.currentNodeId"] = session.currentNodeId;
    filter["chatbotSession.startedAt"] = session.startedAt;
  }

  await ContactModel.findOneAndUpdate(filter, { $unset: { chatbotSession: 1 } });
}

// ── Message Persistence ────────────────────────────────────────────────────────

async function storeOutbound(
  userId: mongoose.Types.ObjectId,
  contactId: mongoose.Types.ObjectId,
  body: string,
  extra?: Record<string, unknown>,
) {
  await MessageModel.create({
    userId,
    contactId,
    direction: "OUTBOUND",
    body,
    status: "SENT",
    sentAt: new Date(),
    ...extra,
  });
}

// ── Utilities ──────────────────────────────────────────────────────────────────

/** Replace {{key}} and {{contact.field}} placeholders with real values */
function interpolate(
  text: string,
  variables: Record<string, unknown>,
  contact: Record<string, unknown>,
): string {
  return text.replace(/\{\{([^}]+)\}\}/g, (_, key: string) => {
    key = key.trim();
    if (key.startsWith("contact.")) {
      return String(contact[key.slice("contact.".length)] ?? "");
    }
    return String(variables[key] ?? contact[key] ?? "");
  });
}

function getNestedValue(obj: Record<string, unknown>, path: string): unknown {
  const normalizedPath = path
    .trim()
    .replace(/^\$\.?/, "")
    .replace(/\[(\d+)\]/g, ".$1")
    .replace(/^\./, "");
  if (!normalizedPath) return obj;
  return normalizedPath.split(".").reduce((acc: unknown, key) => {
    if (acc !== null && typeof acc === "object") {
      return (acc as Record<string, unknown>)[key];
    }
    return undefined;
  }, obj);
}

function isBuiltInApiUrl(url: string): boolean {
  const normalized = url.trim().toLowerCase();
  return normalized === "airavata://pricing/lookup" ||
    normalized === "/api/chatbot/pricing/lookup" ||
    normalized.includes("your-backend.example.com/api/pricing/lookup") ||
    normalized.includes("webhook.site/your-unique-url");
}

async function executeBuiltInApi(
  url: string,
  bodyStr: string | undefined,
  variables: Record<string, unknown>,
  contact: Record<string, unknown>,
  userId: mongoose.Types.ObjectId,
): Promise<Record<string, unknown>> {
  const normalized = url.trim().toLowerCase();
  let body: Record<string, unknown> = {};
  if (bodyStr) {
    try {
      const parsed = JSON.parse(bodyStr) as unknown;
      if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
    } catch {
      logger.warn({ url }, "Built-in chatbot API received a non-JSON body");
    }
  }

  if (
    normalized === "airavata://pricing/lookup" ||
    normalized === "/api/chatbot/pricing/lookup" ||
    normalized.includes("your-backend.example.com/api/pricing/lookup")
  ) {
    return await resolvePricingLookupForUser(userId, {
      car_category: body["car_category"] ?? variables["car_category"] ?? contact["car_category"],
      service: body["service"] ?? body["selected_service"] ?? variables["selected_service"],
    }) as unknown as Record<string, unknown>;
  }

  // Keep imported demo booking flows usable without sending data to a fake
  // webhook.site URL. This is a local acknowledgement, not an external CRM.
  return {
    booking_id: `AD-${Date.now().toString(36).toUpperCase()}`,
    accepted: true,
  };
}

async function fetchExternalApi(
  url: string,
  method: string,
  headers: Record<string, string>,
  bodyStr: string | undefined,
): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method,
    headers,
    body: ["GET", "HEAD"].includes(method) ? undefined : bodyStr,
  });
  const contentType = res.headers.get("content-type") ?? "";
  const data = contentType.includes("json")
    ? await res.json()
    : { body: await res.text() };
  if (!res.ok) throw new Error(`Custom API returned ${res.status}`);
  return (data && typeof data === "object")
    ? data as Record<string, unknown>
    : { data };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
