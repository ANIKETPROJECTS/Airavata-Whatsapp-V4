import mongoose from "mongoose";
import contactsRouter from "../src/routes/contacts";
import dashboardRouter from "../src/routes/dashboard";
import { getReconciledCampaignCounts } from "../src/routes/campaigns";
import { CampaignModel } from "../src/models/Campaign";
import { legacyConversations } from "../src/routes/conversations";
import { fastConversations } from "../src/lib/fastConversations";
import { invalidatePerformanceCache } from "../src/lib/performanceCache";
import { runWithTenant } from "../src/lib/tenantDatabase";

type FakeResponse = {
  statusCode: number;
  body: any;
  status(code: number): FakeResponse;
  json(body: unknown): FakeResponse;
};

function response(): FakeResponse {
  return {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function request(userId: string, query: Record<string, string> = {}) {
  return { user: { userId }, query, params: {}, body: {}, headers: {} };
}

function routeHandler(router: any, routePath: string) {
  const route = router.stack.find((layer: any) =>
    layer.route?.path === routePath && layer.route?.methods?.get,
  )?.route;
  if (!route) throw new Error(`GET ${routePath} route was not found`);
  return route.stack.at(-1).handle as (req: any, res: any) => Promise<unknown>;
}

const contactsHandler = routeHandler(contactsRouter, "/contacts");
const dashboardHandler = routeHandler(dashboardRouter, "/dashboard/summary");
let activeMeasurement: { commands: number; mongoMs: number } | null = null;

async function measure(label: string, userId: string, handler: () => Promise<FakeResponse>) {
  const metrics = { label, requestMs: 0, mongoCommands: 0, mongoCommandMs: 0, resultCount: 0 };
  const counter = { commands: 0, mongoMs: 0 };
  activeMeasurement = counter;
  const startedAt = performance.now();
  try {
    const result = await runWithTenant(userId, handler);
    metrics.requestMs = Number((performance.now() - startedAt).toFixed(1));
    metrics.mongoCommands = counter.commands;
    metrics.mongoCommandMs = Number(counter.mongoMs.toFixed(1));
    metrics.resultCount = result.statusCode >= 400
      ? 0
      : result.body?.conversations?.length ?? result.body?.contacts?.length ?? result.body?.counts?.contacts ?? 0;
    if (result.statusCode >= 400) throw new Error(`${label} returned HTTP ${result.statusCode}`);
    return metrics;
  } finally {
    activeMeasurement = null;
  }
}

await mongoose.connect(process.env.MONGODB_URI!, { monitorCommands: true });
try {
  const client = mongoose.connection.getClient();
  client.on("commandStarted", () => {
    if (activeMeasurement) activeMeasurement.commands += 1;
  });
  client.on("commandSucceeded", (event: { duration?: number }) => {
    if (activeMeasurement) activeMeasurement.mongoMs += event.duration ?? 0;
  });
  const controlDb = mongoose.connection.db!;
  const users = await controlDb.collection("users")
    .find({ tenantDatabaseName: { $type: "string" } }, { projection: { tenantDatabaseName: 1 } })
    .toArray();
  const tenants = await Promise.all(users.map(async (user) => {
    const db = mongoose.connection.getClient().db(user.tenantDatabaseName);
    const [contacts, messages] = await Promise.all([
      db.collection("contacts").countDocuments({}),
      db.collection("messages").countDocuments({}),
    ]);
    return { userId: String(user._id), contacts, messages };
  }));
  const largestTenant = tenants.sort((a, b) => b.messages - a.messages)[0];
  if (!largestTenant) throw new Error("No tenant databases were found");
  const userId = largestTenant.userId;
  await runWithTenant(userId, async () => undefined);
  const query = { limit: "50" };

  const oldConversations = await measure("conversations legacy", userId, async () => {
    const res = response();
    await legacyConversations({ ...request(userId, query), user: { userId } } as any, res as any);
    return res;
  });
  const newConversations = await measure("conversations fast", userId, async () => {
    const res = response();
    res.body = await fastConversations(new mongoose.Types.ObjectId(userId), query);
    return res;
  });

  invalidatePerformanceCache(`dashboard:${userId}`);
  invalidatePerformanceCache(`contacts-total:${userId}`);
  const dashboardCold = await measure("dashboard cold", userId, async () => {
    const res = response();
    await dashboardHandler(request(userId), res);
    return res;
  });
  const campaignIds = await runWithTenant(userId, () =>
    CampaignModel.find({ userId: new mongoose.Types.ObjectId(userId) }).select("_id").lean(),
  );
  const dashboardOldReconciliation = await measure("dashboard old reconciliation", userId, async () => {
    await getReconciledCampaignCounts(
      new mongoose.Types.ObjectId(userId),
      campaignIds.map((campaign) => campaign._id as mongoose.Types.ObjectId),
    );
    const res = response();
    res.json({});
    return res;
  });
  const dashboardBeforeEstimate = {
    requestMs: Number((dashboardCold.requestMs + dashboardOldReconciliation.requestMs).toFixed(1)),
    mongoCommands: dashboardCold.mongoCommands + dashboardOldReconciliation.mongoCommands,
    mongoCommandMs: Number((dashboardCold.mongoCommandMs + dashboardOldReconciliation.mongoCommandMs).toFixed(1)),
    reconciliationQuery: dashboardOldReconciliation,
  };
  const dashboardWarm = await measure("dashboard warm", userId, async () => {
    const res = response();
    await dashboardHandler(request(userId), res);
    return res;
  });

  invalidatePerformanceCache(`contacts-total:${userId}`);
  const contactsCold = await measure("contacts cold", userId, async () => {
    const res = response();
    await contactsHandler(request(userId, { page: "1", limit: "30" }), res);
    return res;
  });
  const contactsWarm = await measure("contacts warm", userId, async () => {
    const res = response();
    await contactsHandler(request(userId, { page: "1", limit: "30" }), res);
    return res;
  });

  console.log(JSON.stringify({
    measurement: "Direct API-handler invocation; excludes HTTP/auth network overhead",
    largestTenant: { contacts: largestTenant.contacts, messages: largestTenant.messages },
    conversations: { old: oldConversations, new: newConversations },
    contacts: { cold: contactsCold, warm: contactsWarm },
    dashboard: { beforeEstimate: dashboardBeforeEstimate, after: dashboardCold, warm: dashboardWarm },
  }, null, 2));
} finally {
  await mongoose.disconnect();
}
