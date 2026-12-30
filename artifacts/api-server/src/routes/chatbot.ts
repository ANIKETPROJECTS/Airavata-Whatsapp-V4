import { Router } from "express";
import mongoose from "mongoose";
import { ChatbotFlowModel } from "../models/ChatbotFlow";
import { ChatbotExecutionModel } from "../models/ChatbotExecution";
import { ChatbotResponseModel } from "../models/ChatbotResponse";
import { FlowModel } from "../models/Flow";
import { ContactModel } from "../models/Contact";
import { MessageModel } from "../models/Message";
import { authenticate, type AuthRequest } from "../middlewares/authenticate";
import { resolvePricingLookupForUser } from "../lib/pricing";
import { logger } from "../lib/logger";
import { reconstructChatbotAnswers } from "../lib/chatbotResponseReconstruction";
import {
  completeIdleChatbotExecutionsForTenant,
  getChatbotExecutionStats,
  mergeChatbotExecutionStats,
} from "../lib/chatbotExecutionStats";
import {
  BHARAT_BOTANICS_CONFIRMATION_MESSAGE,
  BHARAT_BOTANICS_FORM_CTA_LABEL,
  repairBharatBotanicsInterestBranchesForUser,
} from "../lib/chatbotEngine";

const router = Router();

// ── GET /api/chatbot/flows ───────────────────────────────────────────────────
router.get("/chatbot/flows", authenticate, async (req: AuthRequest, res) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    await repairBharatBotanicsInterestBranchesForUser(userId);
    const flows = await ChatbotFlowModel.find({ userId: req.user!.userId })
      .select("name description status updatedAt analytics nodes")
      .sort({ updatedAt: -1 })
      .lean();
    const executionStats = await getChatbotExecutionStats(
      userId,
      flows.map((flow) => flow._id as mongoose.Types.ObjectId),
    );
    res.json({
      flows: flows.map((flow) => {
        const { nodes, ...summary } = flow;
        return {
          ...summary,
          hasResponseCapture: (nodes ?? []).some(
            (node) => node.type === "question" && node.data?.["saveToResponses"] === true,
          ),
          analytics: mergeChatbotExecutionStats(
            flow.analytics as { triggered?: number; completed?: number } | undefined,
            executionStats.get(String(flow._id)),
          ),
          id: String(flow._id),
        };
      }),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── POST /api/chatbot/flows ──────────────────────────────────────────────────
router.post("/chatbot/flows", authenticate, async (req: AuthRequest, res) => {
  try {
    const { name, description } = req.body as { name?: unknown; description?: unknown };
    const cleanName = name === undefined ? "Untitled Flow" : typeof name === "string" ? name.trim() : "";
    const cleanDescription = description === undefined ? "" : typeof description === "string" ? description.trim() : "";
    if (!cleanName || cleanName.length > 100 || typeof name === "object") {
      return res.status(400).json({ error: "A chatbot name of 1 to 100 characters is required." });
    }
    if (typeof description !== "undefined" && typeof description !== "string") {
      return res.status(400).json({ error: "description must be a string." });
    }
    if (cleanDescription.length > 500) {
      return res.status(400).json({ error: "description must be 500 characters or fewer." });
    }
    const flow = await ChatbotFlowModel.create({
      userId: req.user!.userId,
      name: cleanName,
      description: cleanDescription,
      nodes: [{ id: "start-1", type: "start", position: { x: 300, y: 150 }, data: { label: "Start", description: "" } }],
      edges: [],
    });
    res.status(201).json({ flow: { ...flow.toObject(), id: String(flow._id) } });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

router.post("/chatbot/flows/bharat-botanics-demo", authenticate, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const name = "Bharat Botanics Chatbot";
    const existing = await ChatbotFlowModel.findOne({ userId, name });
    if (existing) {
      res.json({ flow: { ...existing.toObject(), id: String(existing._id) } });
      return;
    }
    const products = [
      { id: "groundnut", name: "Wood Pressed Groundnut Oil", choice: "Groundnut Oil", image: "https://bharatbotanics.com/cdn/shop/files/pomelli_photoshoot_image_1_1_1016.png?v=1792129505&width=1500", details: "1L ₹320 · 5L ₹1,500 · 15L ₹4,200" },
      { id: "a2-ghee", name: "A2 Gir Cow Ghee", choice: "A2 Gir Cow Ghee", image: "https://bharatbotanics.com/cdn/shop/files/A2_Gir_Ghee_1.png?v=1774942830&width=1500", details: "250ml ₹450 · 500ml ₹850 · 1L ₹1,650" },
      { id: "bilona-ghee", name: "Desi Bilona Cow Ghee", choice: "Desi Bilona Ghee", image: "https://bharatbotanics.com/cdn/shop/files/Desi_Bilona_Cow_Ghee_10d50e7f-80c5-4048-a1db-7161718ca1f5.png?v=1774955950&width=1500", details: "250ml ₹300 · 500ml ₹470 · 1L ₹900 · 5L ₹4,300" },
      { id: "honey", name: "100% Natural Wild Forest Honey", choice: "Wild Forest Honey", image: "https://bharatbotanics.com/cdn/shop/files/Honey_Product.png?v=1774955024&width=1500", details: "250ml ₹190 · 500ml ₹300 · 1L ₹550" },
      { id: "sunflower", name: "Wood Pressed Sunflower Oil", choice: "Sunflower Oil", image: "https://bharatbotanics.com/cdn/shop/files/Sunflower_707011f9-a5e8-421e-a290-2010ae16d10e.png?v=1787055708&width=1500", details: "1L ₹320 · 5L ₹1,500" },
    ];
    const nodes: Array<Record<string, unknown>> = [
      { id: "start", type: "start", position: { x: 250, y: 30 }, data: { label: "Start" } },
      { id: "trigger", type: "keyword", position: { x: 250, y: 150 }, data: { label: "Product enquiry", keywords: ["product", "products", "buy", "price", "shop"], matchType: "contains", caseSensitive: false } },
      { id: "products", type: "listReply", position: { x: 250, y: 280 }, data: { label: "Choose a product", body: "Welcome to Bharat Botanics. Which product would you like to explore?", buttonText: "View products", sections: [{ title: "Bharat Botanics", rows: products.map((product) => ({ id: product.id, title: product.choice, description: "View sizes and prices" })) }] } },
      ...products.flatMap((product, index) => {
        const y = 450 + index * 210;
        return [
          { id: `${product.id}-image`, type: "mediaReply", position: { x: 650, y }, data: { label: `${product.name} image`, mediaType: "image", mediaUrl: product.image, caption: product.name } },
          { id: `${product.id}-details`, type: "textReply", position: { x: 650, y: y + 90 }, data: { label: `${product.name} sizes and prices`, message: `${product.name}\n${product.details}\nWhich size would you like?`, typingDelay: 0 } },
          { id: `${product.id}-interest`, type: "ctaButton", position: { x: 650, y: y + 180 }, data: { label: "Purchase interest", body: "Would you like to continue?", buttons: [{ id: "interested", title: "I’m interested" }, { id: "not-now", title: "Not now" }] } },
        ];
      }),
      { id: "customer-name", type: "question", position: { x: 1250, y: 450 }, data: { label: "Customer name", question: "Great. What name should we use for your order?", variable: "customer_name", required: true } },
      { id: "size", type: "question", position: { x: 1250, y: 570 }, data: { label: "Selected size", question: "Which product size would you like?", variable: "size", required: true } },
      { id: "delivery-address", type: "question", position: { x: 1250, y: 690 }, data: { label: "Delivery address", question: "What is your delivery address?", variable: "delivery_address", required: true } },
      { id: "postal-code", type: "question", position: { x: 1250, y: 810 }, data: { label: "Postal code", question: "What is your six-digit PIN code?", variable: "postal_code", required: true } },
      { id: "confirmation", type: "textReply", position: { x: 1250, y: 930 }, data: { label: "Order enquiry received", message: BHARAT_BOTANICS_CONFIRMATION_MESSAGE, typingDelay: 0 } },
      { id: "not-now", type: "textReply", position: { x: 1000, y: 360 }, data: { label: "Return to products", message: "No problem. Send “products” any time to browse again.", typingDelay: 0 } },
    ];
    const edges = [
      { id: "start-trigger", source: "start", target: "trigger" },
      { id: "trigger-products", source: "trigger", target: "products" },
      ...products.flatMap((product) => [
        { id: `select-${product.id}`, source: "products", sourceHandle: product.id, target: `${product.id}-image` },
        { id: `${product.id}-image-details`, source: `${product.id}-image`, target: `${product.id}-details` },
        { id: `${product.id}-details-interest`, source: `${product.id}-details`, target: `${product.id}-interest` },
        { id: `${product.id}-interested`, source: `${product.id}-interest`, sourceHandle: "interested", target: "customer-name" },
        { id: `${product.id}-not-now`, source: `${product.id}-interest`, sourceHandle: "not-now", target: "not-now" },
      ]),
      { id: "name-size", source: "customer-name", target: "size" },
      { id: "size-address", source: "size", target: "delivery-address" },
      { id: "address-pin", source: "delivery-address", target: "postal-code" },
      { id: "pin-confirmation", source: "postal-code", target: "confirmation" },
    ];
    const flow = await ChatbotFlowModel.create({
      userId,
      name,
      description: "Bharat Botanics product discovery, lead capture, and payment follow-up demo.",
      status: "DRAFT",
      nodes,
      edges,
    });
    res.status(201).json({ flow: { ...flow.toObject(), id: String(flow._id) } });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Could not create the Bharat Botanics demo." });
  }
});

router.post("/chatbot/flows/:id/connect-bharat-form", authenticate, async (req: AuthRequest, res) => {
  try {
    const chatbotId = req.params["id"];
    if (typeof chatbotId !== "string" || !mongoose.isValidObjectId(chatbotId)) {
      res.status(400).json({ error: "Invalid chatbot ID." });
      return;
    }
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const chatbot = await ChatbotFlowModel.findOne({ _id: new mongoose.Types.ObjectId(chatbotId), userId });
    if (!chatbot || chatbot.name !== "Bharat Botanics Chatbot") {
      res.status(404).json({ error: "Bharat Botanics Chatbot not found." });
      return;
    }

    let whatsappFlow = await FlowModel.findOne({ userId, name: "Bharat Botanics Order Details" });
    if (!whatsappFlow) {
      whatsappFlow = await FlowModel.create({
        userId,
        name: "Bharat Botanics Order Details",
        categories: ["SHOPPING"],
        status: "DRAFT",
        screens: [{
          id: "ORDER_DETAILS",
          title: "Order details",
          isTerminal: true,
          components: [
            { type: "TextHeading", text: "Complete your enquiry" },
            { type: "TextBody", text: "Choose a size for the product you selected, then share your delivery details. The team will confirm your order and payment request." },
            { type: "Dropdown", name: "size", label: "Product size", required: true, options: [
              { id: "groundnut_1l", title: "Groundnut Oil · 1L · ₹320" },
              { id: "groundnut_5l", title: "Groundnut Oil · 5L · ₹1,500" },
              { id: "groundnut_15l", title: "Groundnut Oil · 15L · ₹4,200" },
              { id: "a2_ghee_250ml", title: "A2 Gir Cow Ghee · 250ml · ₹450" },
              { id: "a2_ghee_500ml", title: "A2 Gir Cow Ghee · 500ml · ₹850" },
              { id: "a2_ghee_1l", title: "A2 Gir Cow Ghee · 1L · ₹1,650" },
              { id: "bilona_250ml", title: "Desi Bilona Ghee · 250ml · ₹300" },
              { id: "bilona_500ml", title: "Desi Bilona Ghee · 500ml · ₹470" },
              { id: "bilona_1l", title: "Desi Bilona Ghee · 1L · ₹900" },
              { id: "bilona_5l", title: "Desi Bilona Ghee · 5L · ₹4,300" },
              { id: "honey_250ml", title: "Wild Forest Honey · 250ml · ₹190" },
              { id: "honey_500ml", title: "Wild Forest Honey · 500ml · ₹300" },
              { id: "honey_1l", title: "Wild Forest Honey · 1L · ₹550" },
              { id: "sunflower_1l", title: "Sunflower Oil · 1L · ₹320" },
              { id: "sunflower_5l", title: "Sunflower Oil · 5L · ₹1,500" },
            ] },
            { type: "TextInput", name: "quantity", label: "Quantity", inputType: "number", required: true },
            { type: "TextInput", name: "customer_name", label: "Full name", inputType: "text", required: true },
            { type: "TextArea", name: "delivery_address", label: "Delivery address", required: true },
            { type: "TextInput", name: "postal_code", label: "PIN code", inputType: "text", required: true },
          ],
        }],
      });
    }

    const nodes = chatbot.nodes
      .map((node) => {
        const plain = node.toObject() as Record<string, unknown> & { id: string; type: string; data: Record<string, unknown> };
        if (plain.id === "confirmation" && plain.type === "textReply") {
          plain.data = { ...plain.data, message: BHARAT_BOTANICS_CONFIRMATION_MESSAGE };
        }
        return plain;
      })
      .filter((node) =>
      !["customer-name", "size", "delivery-address", "postal-code", "whatsapp-order-form"].includes(node.id),
    );
    nodes.push({
      id: "whatsapp-order-form",
      type: "flowReply",
      position: { x: 1250, y: 570 },
      data: {
        label: "Bharat Botanics order form",
        flowId: String(whatsappFlow._id),
        headerText: "Bharat Botanics",
        bodyText: "Complete this form to continue with your selected product.",
        ctaLabel: BHARAT_BOTANICS_FORM_CTA_LABEL,
      },
    });
    const questionNodeIds = new Set(["customer-name", "size", "delivery-address", "postal-code"]);
    const edges = chatbot.edges
      .map((edge) => edge.toObject() as Record<string, unknown> & { id: string; source: string; target: string; sourceHandle?: string | null })
      .map((edge) => edge.target === "customer-name" ? { ...edge, target: "whatsapp-order-form" } : edge)
      .filter((edge) => !questionNodeIds.has(edge.source) && !questionNodeIds.has(edge.target));
    if (!edges.some((edge) => edge.source === "whatsapp-order-form" && edge.target === "confirmation")) {
      edges.push({ id: "whatsapp-form-confirmation", source: "whatsapp-order-form", target: "confirmation" });
    }
    const snapshot = { version: chatbot.version, nodes: chatbot.nodes, edges: chatbot.edges, savedAt: new Date() };
    chatbot.set("history", [...(chatbot.history ?? []), snapshot].slice(-20));
    chatbot.set("version", chatbot.version + 1);
    chatbot.set("nodes", nodes);
    chatbot.set("edges", edges);
    const previousStatus = chatbot.status;
    chatbot.set("status", "DRAFT");
    await chatbot.save();
    if (previousStatus === "PUBLISHED") {
      await clearChatbotFlowSessions(String(chatbot._id), String(userId));
    }
    res.json({
      flow: { ...chatbot.toObject(), id: String(chatbot._id) },
      whatsappFlow: { id: String(whatsappFlow._id), name: whatsappFlow.name, status: whatsappFlow.status },
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Could not create and connect the Bharat Botanics form." });
  }
});

// ── POST /api/chatbot/flows/quick-faq ────────────────────────────────────────
// Create and publish a tenant-scoped location/contact auto-reply flow.
router.post("/chatbot/flows/quick-faq", authenticate, async (req: AuthRequest, res) => {
  try {
    const { businessName, location, contact } = req.body as {
      businessName?: unknown;
      location?: unknown;
      contact?: unknown;
    };

    const cleanBusinessName =
      typeof businessName === "string" ? businessName.trim() : "";
    const cleanLocation = typeof location === "string" ? location.trim() : "";
    const cleanContact = typeof contact === "string" ? contact.trim() : "";

    if (
      !cleanBusinessName ||
      cleanBusinessName.length > 100 ||
      !cleanLocation ||
      cleanLocation.length > 500 ||
      !cleanContact ||
      cleanContact.length > 200
    ) {
      return res.status(400).json({
        error: "Business name, location, and contact details are required and must fit the allowed lengths.",
      });
    }

    const userId = req.user!.userId;
    const name = `${cleanBusinessName} Location & Contact FAQ`;
    const existing = await ChatbotFlowModel.findOne({ userId, name }).select("_id").lean();
    if (existing) {
      return res.status(409).json({
        error: "A location and contact FAQ flow with this name already exists.",
        flowId: String(existing._id),
      });
    }

    const flow = await ChatbotFlowModel.create({
      userId,
      name,
      status: "PUBLISHED",
      nodes: [
        {
          id: "location-trigger",
          type: "keyword",
          position: { x: 120, y: 90 },
          data: {
            label: "Location question",
            keywords: ["location", "address", "where are you located", "where are you", "map", "directions"],
            matchType: "contains",
            caseSensitive: false,
          },
        },
        {
          id: "location-reply",
          type: "textReply",
          position: { x: 120, y: 250 },
          data: {
            label: "Send location",
            message: `Our location: ${cleanLocation}`,
            typingDelay: 0,
          },
        },
        {
          id: "contact-trigger",
          type: "keyword",
          position: { x: 480, y: 90 },
          data: {
            label: "Contact question",
            keywords: ["contact", "phone", "call", "reach you", "how can we contact", "how can i contact"],
            matchType: "contains",
            caseSensitive: false,
          },
        },
        {
          id: "contact-reply",
          type: "textReply",
          position: { x: 480, y: 250 },
          data: {
            label: "Send contact details",
            message: `You can contact ${cleanBusinessName} at ${cleanContact}.`,
            typingDelay: 0,
          },
        },
      ],
      edges: [
        { id: "location-to-reply", source: "location-trigger", target: "location-reply", animated: true },
        { id: "contact-to-reply", source: "contact-trigger", target: "contact-reply", animated: true },
      ],
    });

    res.status(201).json({ flow: { ...flow.toObject(), id: String(flow._id) } });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── GET /api/chatbot/flows/:id ───────────────────────────────────────────────
router.get("/chatbot/flows/:id", authenticate, async (req: AuthRequest, res) => {
  try {
    const flowIdParam = req.params["id"];
    const flowId = Array.isArray(flowIdParam) ? flowIdParam[0] : flowIdParam;
    await repairBharatBotanicsInterestBranchesForUser(
      new mongoose.Types.ObjectId(req.user!.userId),
      flowId,
    );
    const flow = await ChatbotFlowModel.findOne({
      _id: new mongoose.Types.ObjectId(flowId),
      userId: req.user!.userId,
    }).select("-logs").lean();
    if (!flow) return res.status(404).json({ error: "Flow not found" });
    res.json({ flow: { ...flow, id: String(flow._id) } });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

async function clearChatbotFlowSessions(flowId: string, userId: string) {
  const now = new Date();
  await ChatbotExecutionModel.updateMany(
    {
      userId: new mongoose.Types.ObjectId(userId),
      flowId: new mongoose.Types.ObjectId(flowId),
      status: "ACTIVE",
    },
    { $set: { status: "STOPPED", endedAt: now, lastActivityAt: now } },
    { timestamps: false },
  );
  await ContactModel.updateMany(
    { userId, "chatbotSession.flowId": flowId },
    { $unset: { chatbotSession: 1 } },
    { timestamps: false },
  );
}

// ── PUT /api/chatbot/flows/:id ───────────────────────────────────────────────
router.put("/chatbot/flows/:id", authenticate, async (req: AuthRequest, res) => {
  try {
    const { name, description, nodes, edges, status, variables } = req.body as {
      name?: unknown; description?: unknown; nodes?: unknown[]; edges?: unknown[]; status?: unknown; variables?: unknown[];
    };

    if (name !== undefined && (typeof name !== "string" || !name.trim() || name.trim().length > 100)) {
      res.status(400).json({ error: "name must contain 1 to 100 characters" });
      return;
    }
    if (description !== undefined && (typeof description !== "string" || description.trim().length > 500)) {
      res.status(400).json({ error: "description must be a string of 500 characters or fewer" });
      return;
    }
    if (status !== undefined && status !== "DRAFT" && status !== "PUBLISHED") {
      res.status(400).json({ error: "status must be DRAFT or PUBLISHED" });
      return;
    }

    const flow = await ChatbotFlowModel.findOne({
      _id: new mongoose.Types.ObjectId(req.params["id"]),
      userId: req.user!.userId,
    });
    if (!flow) return res.status(404).json({ error: "Flow not found" });
    const previousStatus = flow.status;

    // Snapshot current state into history before overwriting (max 20 versions)
    if (nodes !== undefined) {
      const snapshot = { version: flow.version, nodes: flow.nodes, edges: flow.edges, savedAt: new Date() };
      const history = [...(flow.history ?? []), snapshot].slice(-20);
      flow.set("history", history);
      flow.set("version", flow.version + 1);
    }

    if (name !== undefined) flow.set("name", (name as string).trim());
    if (description !== undefined) flow.set("description", (description as string).trim());
    if (nodes !== undefined) flow.set("nodes", nodes);
    if (edges !== undefined) flow.set("edges", edges);
    if (status !== undefined) flow.set("status", status);
    if (variables !== undefined) flow.set("variables", variables);

    await flow.save();
    if (status === "DRAFT" || (status === "PUBLISHED" && previousStatus !== "PUBLISHED")) {
      await clearChatbotFlowSessions(String(flow._id), req.user!.userId);
    }
    res.json({ flow: { ...flow.toObject(), id: String(flow._id) } });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── GET /api/chatbot/flows/:id/responses ────────────────────────────────────
router.get("/chatbot/flows/:id/responses", authenticate, async (req: AuthRequest, res) => {
  try {
    const flowId = req.params["id"];
    if (typeof flowId !== "string" || !mongoose.isValidObjectId(flowId)) {
      res.status(400).json({ error: "Invalid chatbot ID." });
      return;
    }
    const flowObjectId = new mongoose.Types.ObjectId(flowId);
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const ownedFlow = await ChatbotFlowModel.findOne({ _id: flowObjectId, userId })
      .select("nodes name")
      .lean() as {
        nodes?: Array<{ type?: string; data?: Record<string, unknown> }>;
        name?: string;
      } | null;
    if (!ownedFlow) {
      res.status(404).json({ error: "Chatbot not found." });
      return;
    }
    const responseFieldKeys = new Set<string>();
    const responseFields = (ownedFlow.nodes ?? [])
      .filter((node) => node.type === "question" && node.data?.["saveToResponses"] === true)
      .flatMap((node) => {
        const key = String(node.data?.["variable"] ?? "").trim();
        if (!/^[A-Za-z][A-Za-z0-9_]{0,59}$/.test(key) || responseFieldKeys.has(key)) return [];
        responseFieldKeys.add(key);
        const label = String(node.data?.["label"] ?? node.data?.["question"] ?? key).trim();
        return [{ key, label: label.slice(0, 100) || key }];
      })
      .slice(0, 40);
    const responseQuestionPrompts = (ownedFlow.nodes ?? [])
      .filter((node) => node.type === "question" && node.data?.["saveToResponses"] === true)
      .flatMap((node) => {
        const key = String(node.data?.["variable"] ?? "").trim();
        const prompt = String(node.data?.["question"] ?? "").trim();
        return responseFields.some((field) => field.key === key) && prompt
          ? [{ key, prompt }]
          : [];
      });
    const requestedLimit = Number(req.query["limit"] ?? 50);
    const limit = Number.isFinite(requestedLimit) ? Math.min(100, Math.max(1, Math.floor(requestedLimit))) : 50;
    const fromValue = typeof req.query["from"] === "string" ? req.query["from"] : "";
    const toValue = typeof req.query["to"] === "string" ? req.query["to"] : "";
    const from = fromValue ? new Date(fromValue) : undefined;
    const to = toValue ? new Date(toValue) : undefined;
    if ((from && Number.isNaN(from.getTime())) || (to && Number.isNaN(to.getTime()))) {
      res.status(400).json({ error: "Invalid date filter." });
      return;
    }
    const filter: Record<string, unknown> = { userId, flowId: flowObjectId };
    if (from || to) filter.submittedAt = { ...(from ? { $gte: from } : {}), ...(to ? { $lt: to } : {}) };
    const rows = await ChatbotResponseModel.find({
      ...filter,
      $or: [{ status: "COMPLETED" }, { status: { $exists: false } }],
    })
      .sort({ submittedAt: -1, _id: -1 })
      .limit(limit)
      .populate({ path: "contactId", select: "name phone", match: { userId } })
      .lean() as unknown as Array<Record<string, unknown>>;
    const executionIds = rows
      .map((row) => String(row["executionId"] ?? ""))
      .filter((id) => mongoose.isValidObjectId(id))
      .map((id) => new mongoose.Types.ObjectId(id));
    const executions = executionIds.length
      ? await ChatbotExecutionModel.find({ _id: { $in: executionIds }, userId, flowId: flowObjectId })
          .select("_id contactId startedAt endedAt")
          .lean() as unknown as Array<Record<string, unknown>>
      : [];
    const executionsById = new Map(executions.map((execution) => [String(execution["_id"]), execution]));
    const messageWindows = rows.flatMap((row) => {
      const contact = row["contactId"] as Record<string, unknown> | null;
      const executionId = String(row["executionId"] ?? "");
      const execution = executionsById.get(executionId);
      const startedAt = execution?.["startedAt"] ? new Date(execution["startedAt"] as string | Date) : null;
      const endedAt = execution?.["endedAt"]
        ? new Date(execution["endedAt"] as string | Date)
        : row["submittedAt"]
          ? new Date(row["submittedAt"] as string | Date)
          : null;
      if (!contact?._id || !startedAt || !endedAt || startedAt > endedAt) return [];
      return [{ executionId, contactId: contact._id, startedAt, endedAt }];
    });
    const transcriptMessages = messageWindows.length && responseQuestionPrompts.length
      ? await MessageModel.find({
          userId,
          $or: messageWindows.map((window) => ({
            contactId: window.contactId,
            createdAt: { $gte: window.startedAt, $lte: window.endedAt },
          })),
        })
          .select("contactId direction body createdAt")
          .sort({ createdAt: 1, _id: 1 })
          .lean() as unknown as Array<Record<string, unknown>>
      : [];
    const messagesByContact = new Map<string, Array<{ direction: string; body?: string; createdAt: Date }>>();
    for (const message of transcriptMessages) {
      const contactId = String(message["contactId"]);
      const createdAt = new Date(message["createdAt"] as string | Date);
      if (Number.isNaN(createdAt.getTime())) continue;
      const list = messagesByContact.get(contactId) ?? [];
      list.push({
        direction: String(message["direction"] ?? ""),
        ...(typeof message["body"] === "string" ? { body: message["body"] } : {}),
        createdAt,
      });
      messagesByContact.set(contactId, list);
    }
    const responses = [];
    for (const row of rows) {
      const contact = row["contactId"] as Record<string, unknown> | null;
      if (!contact?._id) continue;
      const executionId = String(row["executionId"] ?? "");
      const window = messageWindows.find((entry) => entry.executionId === executionId);
      const messages = window
        ? (messagesByContact.get(String(contact._id)) ?? [])
            .filter((message) => message.createdAt >= window.startedAt && message.createdAt <= window.endedAt)
        : [];
      const storedAnswers = row["answers"] as Record<string, unknown> | undefined;
      const answers = reconstructChatbotAnswers(
        responseQuestionPrompts,
        messages,
        storedAnswers ?? {},
      );
      const recoveredAnswers = responseFields.filter((field) => {
        const previous = storedAnswers?.[field.key];
        return (previous === undefined || previous === null || (typeof previous === "string" && !previous.trim())) &&
          answers[field.key] !== undefined;
      });
      if (recoveredAnswers.length) {
        try {
          await ChatbotResponseModel.updateOne(
            { _id: row["_id"], userId, flowId: flowObjectId },
            { $set: { answers } },
          );
        } catch (error) {
          logger.warn(
            { flowId, responseId: String(row["_id"]), answerKeys: recoveredAnswers.map((field) => field.key), error: String(error) },
            "Could not backfill chatbot response fields from Live Chat",
          );
        }
      }
      responses.push({
        id: String(row["_id"]),
        submittedAt: row["submittedAt"],
        answers: answers ?? {},
        contact: {
          id: String(contact._id),
          name: typeof contact["name"] === "string" ? contact["name"] : "",
          phone: typeof contact["phone"] === "string" ? contact["phone"] : "",
        },
      });
    }
    res.json({
      responses,
      responseFields,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Could not load chatbot responses." });
  }
});

// ── DELETE /api/chatbot/flows/:id ────────────────────────────────────────────
router.delete("/chatbot/flows/:id", authenticate, async (req: AuthRequest, res) => {
  try {
    const flowId = new mongoose.Types.ObjectId(req.params["id"]);
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    await clearChatbotFlowSessions(String(flowId), String(userId));
    await ChatbotExecutionModel.deleteMany({ flowId, userId });
    await ChatbotResponseModel.deleteMany({ flowId, userId });
    await ChatbotFlowModel.deleteOne({
      _id: flowId,
      userId,
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── GET /api/chatbot/flows/:id/history ───────────────────────────────────────
router.get("/chatbot/flows/:id/history", authenticate, async (req: AuthRequest, res) => {
  try {
    const flow = await ChatbotFlowModel.findOne({
      _id: new mongoose.Types.ObjectId(req.params["id"]),
      userId: req.user!.userId,
    }).select("history version name").lean();
    if (!flow) return res.status(404).json({ error: "Flow not found" });
    res.json({ history: (flow.history ?? []).slice().reverse(), currentVersion: flow.version });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── POST /api/chatbot/flows/:id/restore ──────────────────────────────────────
router.post("/chatbot/flows/:id/restore", authenticate, async (req: AuthRequest, res) => {
  try {
    const { version } = req.body as { version: number };
    const flow = await ChatbotFlowModel.findOne({
      _id: new mongoose.Types.ObjectId(req.params["id"]),
      userId: req.user!.userId,
    });
    if (!flow) return res.status(404).json({ error: "Flow not found" });
    const snap = (flow.history ?? []).find((h: { version: number }) => h.version === version);
    if (!snap) return res.status(404).json({ error: "Version not found" });
    flow.set("nodes", snap.nodes);
    flow.set("edges", snap.edges);
    await flow.save();
    res.json({ flow: { ...flow.toObject(), id: String(flow._id) } });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── POST /api/chatbot/pricing/lookup ─────────────────────────────────────────
// Built-in resolver used by imported demo flows. It is also available as a
// normal endpoint for testing or for flows configured with this URL.
router.post("/chatbot/pricing/lookup", authenticate, async (req: AuthRequest, res) => {
  res.json(await resolvePricingLookupForUser(req.user!.userId, req.body as {
    car_category?: unknown;
    category?: unknown;
    service?: unknown;
    selected_service?: unknown;
  }));
});

// ── GET /api/chatbot/flows/:id/analytics ─────────────────────────────────────
router.get("/chatbot/flows/:id/analytics", authenticate, async (req: AuthRequest, res) => {
  try {
    const flowIdParam = req.params["id"];
    if (typeof flowIdParam !== "string" || !mongoose.isValidObjectId(flowIdParam)) {
      res.status(400).json({ error: "Invalid chatbot ID." });
      return;
    }
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const flowId = new mongoose.Types.ObjectId(flowIdParam);
    const flow = await ChatbotFlowModel.findOne({
      _id: flowId,
      userId,
    }).select("analytics name status version createdAt updatedAt").lean();
    if (!flow) {
      res.status(404).json({ error: "Flow not found" });
      return;
    }

    const runStats = (await getChatbotExecutionStats(userId, [flowId])).get(String(flowId));
    const stats = mergeChatbotExecutionStats(
      flow.analytics as { triggered?: number; completed?: number } | undefined,
      runStats,
    );
    const triggered = stats.triggered;
    const completed = stats.completed;

    res.json({
      analytics: {
        triggered,
        completed,
        completionRate: triggered > 0 ? Math.round((completed / triggered) * 100) : 0,
        dropped: Math.max(0, triggered - completed),
        version: (flow as Record<string, unknown>).version,
        status: (flow as Record<string, unknown>).status,
        createdAt: (flow as Record<string, unknown>).createdAt,
        updatedAt: (flow as Record<string, unknown>).updatedAt,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── POST /api/chatbot/flows/:id/executions/query ─────────────────────────────
router.post("/chatbot/flows/:id/executions/query", authenticate, async (req: AuthRequest, res) => {
  try {
    const flowIdParam = req.params["id"];
    if (typeof flowIdParam !== "string" || !mongoose.isValidObjectId(flowIdParam)) {
      res.status(400).json({ error: "Invalid chatbot ID." });
      return;
    }

    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const flowId = new mongoose.Types.ObjectId(flowIdParam);
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? req.body as Record<string, unknown>
      : {};
    const limit = body.limit === undefined ? 25 : Number(body.limit);
    const validStatuses = new Set(["ACTIVE", "COMPLETED", "INTERRUPTED", "STOPPED", "FAILED"]);
    const validTriggerTypes = new Set(["KEYWORD", "DEFAULT", "TEMPLATE_LINK", "LEGACY_SESSION"]);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      res.status(400).json({ error: "limit must be an integer from 1 to 50." });
      return;
    }
    if (body.status !== undefined && (typeof body.status !== "string" || !validStatuses.has(body.status))) {
      res.status(400).json({ error: "Invalid execution status filter." });
      return;
    }
    if (body.triggerType !== undefined && (
      typeof body.triggerType !== "string" || !validTriggerTypes.has(body.triggerType)
    )) {
      res.status(400).json({ error: "Invalid execution trigger filter." });
      return;
    }
    if (body.search !== undefined && (typeof body.search !== "string" || body.search.length > 100)) {
      res.status(400).json({ error: "search must be a string of at most 100 characters." });
      return;
    }
    const parseDateBound = (value: unknown) => {
      if (typeof value !== "string" || !value.trim()) return undefined;
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? undefined : date;
    };
    const hasStartedAtFrom = body.startedAtFrom !== undefined;
    const hasStartedAtBefore = body.startedAtBefore !== undefined;
    const startedAtFrom = parseDateBound(body.startedAtFrom);
    const startedAtBefore = parseDateBound(body.startedAtBefore);
    if (
      (hasStartedAtFrom && !startedAtFrom) ||
      (hasStartedAtBefore && !startedAtBefore) ||
      (startedAtFrom && startedAtBefore && startedAtFrom.getTime() >= startedAtBefore.getTime())
    ) {
      res.status(400).json({ error: "Invalid run start date range." });
      return;
    }

    const flow = await ChatbotFlowModel.findOne({ _id: flowId, userId })
      .select("analytics")
      .lean();
    if (!flow) {
      res.status(404).json({ error: "Flow not found" });
      return;
    }

    await completeIdleChatbotExecutionsForTenant(userId, flowId);

    let cursor: { startedAt: Date; id: mongoose.Types.ObjectId } | undefined;
    if (body.cursor !== undefined) {
      if (typeof body.cursor !== "string" || body.cursor.length > 256) {
        res.status(400).json({ error: "Invalid activity cursor." });
        return;
      }
      try {
        const decoded = JSON.parse(Buffer.from(body.cursor, "base64url").toString("utf8")) as {
          startedAt?: unknown;
          id?: unknown;
        };
        const startedAt = new Date(String(decoded.startedAt ?? ""));
        if (
          Number.isNaN(startedAt.getTime()) ||
          typeof decoded.id !== "string" ||
          !mongoose.isValidObjectId(decoded.id)
        ) {
          res.status(400).json({ error: "Invalid activity cursor." });
          return;
        }
        cursor = { startedAt, id: new mongoose.Types.ObjectId(decoded.id) };
      } catch {
        res.status(400).json({ error: "Invalid activity cursor." });
        return;
      }
    }

    const filter: Record<string, unknown> = { userId, flowId };
    if (body.status) filter.status = body.status;
    if (body.triggerType) filter.triggerType = body.triggerType;
    const search = typeof body.search === "string" ? body.search.trim() : "";
    if (search) {
      const escapedSearch = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const nameOrPhone = new RegExp(escapedSearch, "i");
      const digitsSearch = search.replace(/\D/g, "");
      const phonePatterns = digitsSearch && digitsSearch !== search
        ? [new RegExp(digitsSearch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))]
        : [];
      const matchingContactIds = await ContactModel.distinct("_id", {
        userId,
        $or: [
          { name: nameOrPhone },
          { phone: nameOrPhone },
          ...phonePatterns.map((pattern) => ({ phone: pattern })),
        ],
      });
      filter.contactId = { $in: matchingContactIds };
    }
    if (startedAtFrom || startedAtBefore) {
      filter.startedAt = {
        ...(startedAtFrom ? { $gte: startedAtFrom } : {}),
        ...(startedAtBefore ? { $lt: startedAtBefore } : {}),
      };
    }
    if (cursor) {
      filter.$or = [
        { startedAt: { $lt: cursor.startedAt } },
        { startedAt: cursor.startedAt, _id: { $lt: cursor.id } },
      ];
    }

    const rows = await ChatbotExecutionModel.find(filter)
      .sort({ startedAt: -1, _id: -1 })
      .limit(limit + 1)
      .select("contactId triggerType status startedAt lastActivityAt endedAt")
      .populate({ path: "contactId", select: "name phone", match: { userId } })
      .lean() as unknown as Array<Record<string, unknown>>;

    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const executions = pageRows.map((row) => {
      const contact = row["contactId"] as Record<string, unknown> | null;
      return {
        id: String(row["_id"]),
        contactId: contact?._id ? String(contact._id) : null,
        contactName: typeof contact?.["name"] === "string" ? contact["name"] : null,
        contactPhone: typeof contact?.["phone"] === "string" ? contact["phone"] : null,
        triggerType: row["triggerType"],
        status: row["status"],
        startedAt: row["startedAt"],
        lastActivityAt: row["lastActivityAt"],
        endedAt: row["endedAt"] ?? null,
      };
    });

    const storedAnalytics = flow.analytics as { triggered?: number; completed?: number } | undefined;
    const runStats = (await getChatbotExecutionStats(userId, [flowId])).get(String(flowId));
    const stats = mergeChatbotExecutionStats(storedAnalytics, runStats);
    const lastRow = pageRows[pageRows.length - 1];
    const nextCursor = hasMore && lastRow
      ? Buffer.from(JSON.stringify({
          startedAt: new Date(String(lastRow["startedAt"])).toISOString(),
          id: String(lastRow["_id"]),
        })).toString("base64url")
      : null;

    res.json({ executions, stats, nextCursor });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Could not load chatbot activity" });
  }
});

// ── GET /api/chatbot/flows/:id/logs ──────────────────────────────────────────
router.get("/chatbot/flows/:id/logs", authenticate, async (req: AuthRequest, res) => {
  try {
    const flow = await ChatbotFlowModel.findOne({
      _id: new mongoose.Types.ObjectId(req.params["id"]),
      userId: req.user!.userId,
    }).select("logs").lean();
    if (!flow) return res.status(404).json({ error: "Flow not found" });

    // Return last 100 logs descending
    const logs = ((flow as Record<string, unknown>).logs as unknown[] | undefined) ?? [];
    res.json({ logs: (logs as unknown[]).slice(-100).reverse() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── POST /api/chatbot/flows/test-api ─────────────────────────────────────────
// Proxy API test calls from within the CustomApi node config
router.post("/chatbot/test-api", authenticate, async (req: AuthRequest, res) => {
  try {
    const { method, url, headers: rawHeaders, body } = req.body as {
      method: string;
      url: string;
      headers: Array<{ key: string; value: string }>;
      body?: string;
    };

    if (!url) return res.status(400).json({ error: "URL is required" });

    const headersObj: Record<string, string> = {};
    (rawHeaders ?? []).forEach(({ key, value }) => {
      if (key.trim()) headersObj[key.trim()] = value;
    });

    const isBuiltInPricing =
      String(url).trim().toLowerCase() === "airavata://pricing/lookup" ||
      String(url).trim().toLowerCase() === "/api/chatbot/pricing/lookup" ||
      String(url).toLowerCase().includes("your-backend.example.com/api/pricing/lookup");
    if (isBuiltInPricing) {
      let parsedBody: Record<string, unknown> = {};
      if (typeof body === "string" && body.trim()) {
        try {
          parsedBody = JSON.parse(body) as Record<string, unknown>;
        } catch {
          return res.status(400).json({ error: "Built-in pricing request body must be valid JSON" });
        }
      }
      return res.json({
        status: 200,
        statusText: "OK",
        elapsed: 0,
        headers: { "content-type": "application/json" },
        body: await resolvePricingLookupForUser(req.user!.userId, parsedBody),
      });
    }

    const start = Date.now();
    const fetchRes = await fetch(url, {
      method: method || "GET",
      headers: headersObj,
      body: ["GET", "HEAD"].includes(method) ? undefined : body || undefined,
    });

    const elapsed = Date.now() - start;
    let responseBody: unknown;
    const ct = fetchRes.headers.get("content-type") ?? "";
    if (ct.includes("json")) {
      responseBody = await fetchRes.json();
    } else {
      responseBody = await fetchRes.text();
    }

    res.json({
      status: fetchRes.status,
      statusText: fetchRes.statusText,
      elapsed,
      headers: Object.fromEntries(fetchRes.headers.entries()),
      body: responseBody,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Request failed" });
  }
});

export default router;
