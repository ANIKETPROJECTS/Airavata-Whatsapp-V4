import { CampaignModel } from "../models/Campaign";
import { CampaignRecipientModel } from "../models/CampaignRecipient";
import { CampaignSendModel } from "../models/CampaignSend";
import { CampaignEnrollmentJobModel } from "../models/CampaignEnrollmentJob";
import { CampaignCsvImportModel } from "../models/CampaignCsvImport";
import { ContactModel } from "../models/Contact";
import { NotificationModel } from "../models/Notification";
import { UserModel } from "../models/User";
import mongoose from "mongoose";
import { executeCampaignSend } from "./campaignExecutor";
import { logger } from "./logger";
import { runWithTenant } from "./tenantDatabase";
import { checkMessagingLimitBeforeSend } from "./messagingLimit";
import { normalizeCampaignPhone, normalizeContactPhone } from "./contactPhone";
import { enrollNewContactsInTriggerCampaigns } from "./triggerEnrollment";
import { emitContactCreatedEvents } from "./clientWebhooks";

let running = false;
export const CAMPAIGN_SEND_PACING_MS = 350;
const ACTIVE_RECIPIENT_STALE_MS = 30 * 60_000;
const ENROLLMENT_BATCH_SIZE = 250;
const ENROLLMENT_LEASE_MS = 2 * 60_000;
const CSV_IMPORT_BATCH_SIZE = 250;
const CSV_IMPORT_LEASE_MS = 2 * 60_000;

async function processCampaignCsvImportBatchForTenant(userId: mongoose.Types.ObjectId) {
  const now = new Date();
  const job = await CampaignCsvImportModel.findOneAndUpdate(
    {
      userId,
      $or: [
        { status: "QUEUED" },
        { status: "PROCESSING", leaseExpiresAt: { $lte: now } },
      ],
    },
    {
      $set: {
        status: "PROCESSING",
        leaseExpiresAt: new Date(now.getTime() + CSV_IMPORT_LEASE_MS),
      },
    },
    { returnDocument: "after", sort: { createdAt: 1 } },
  ).lean();
  if (!job) return;

  const rows = job.rows.slice(job.processedCount, job.processedCount + CSV_IMPORT_BATCH_SIZE);
  const unique = new Map<string, { phone: string; name?: string; email?: string; attributes?: Record<string, string> }>();
  for (const value of rows) {
    const row = value as { phone?: unknown; name?: unknown; email?: unknown; attributes?: unknown };
    const phone = normalizeCampaignPhone(String(row.phone ?? "").trim());
    if (!phone) {
      await CampaignCsvImportModel.updateOne({ _id: job._id, userId }, { $set: { status: "FAILED", error: "The CSV contains an invalid phone number.", leaseExpiresAt: null } });
      await CampaignModel.updateOne({ _id: job.campaignId, userId }, { $set: { status: "FAILED" } });
      return;
    }
    const key = phone.replace(/\D/g, "");
    if (unique.has(key)) continue;
    const attributes = row.attributes && typeof row.attributes === "object"
      ? Object.fromEntries(Object.entries(row.attributes as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "").trim()]).filter(([, v]) => v))
      : undefined;
    const name = String(row.name ?? "").trim();
    const email = String(row.email ?? "").trim();
    unique.set(key, { phone, ...(name ? { name } : {}), ...(email ? { email } : {}), ...(attributes && Object.keys(attributes).length ? { attributes } : {}) });
  }

  const session = await mongoose.startSession();
  session.startTransaction();
  let createdIds: mongoose.Types.ObjectId[] = [];
  let eligibleRecipientCount: number | null = null;
  try {
    const entries = [...unique.values()];
    const variants = [...new Set(entries.flatMap(({ phone }) => [phone, phone.replace(/\D/g, "")]))];
    const existing = await ContactModel.find({ userId, phone: { $in: variants } })
      .select("_id phone status").session(session).lean();
    const byPhone = new Map(existing.map((c) => [normalizeContactPhone(c.phone).replace(/\D/g, ""), c]));
    const missing = entries.filter((entry) => !byPhone.has(entry.phone.replace(/\D/g, "")));
    if (missing.length) {
      const inserted = await ContactModel.insertMany(missing.map((entry) => ({
        userId, name: entry.name || entry.phone, phone: entry.phone,
        ...(entry.email ? { email: entry.email } : {}),
        ...(entry.attributes ? { attributes: entry.attributes } : {}),
        status: "active",
      })), { ordered: true, session });
      createdIds = inserted.map((contact) => contact._id as mongoose.Types.ObjectId);
      inserted.forEach((contact) => byPhone.set(contact.phone.replace(/\D/g, ""), contact));
      await enrollNewContactsInTriggerCampaigns(userId, createdIds, { session });
    }
    const activeIds = entries.map((entry) => byPhone.get(entry.phone.replace(/\D/g, "")))
      .filter((contact) => contact?.status === "active")
      .map((contact) => contact!._id as mongoose.Types.ObjectId);
    const nextCount = job.processedCount + rows.length;
    const complete = nextCount >= job.rows.length;
    await CampaignCsvImportModel.updateOne(
      { _id: job._id, userId, processedCount: job.processedCount },
      {
        $set: { processedCount: nextCount, status: complete ? "COMPLETED" : "QUEUED", leaseExpiresAt: null },
      },
      { session },
    );
    if (complete) {
      // Rebuild the final audience from the full CSV. This avoids losing
      // recipients if a persisted ID accumulator is incomplete across batches.
      const allPhones = [...new Set(job.rows.map((value) => {
        const row = value as { phone?: unknown };
        return normalizeCampaignPhone(String(row.phone ?? "").trim());
      }).filter((phone): phone is string => Boolean(phone)))];
      const allPhoneVariants = [...new Set(
        allPhones.flatMap((phone) => [phone, phone.replace(/\D/g, "")]),
      )];
      const eligibleContacts = allPhoneVariants.length
        ? await ContactModel.find({
            userId,
            status: "active",
            phone: { $in: allPhoneVariants },
          }).select("_id").session(session).lean()
        : [];
      const allIds = [...new Set(eligibleContacts.map((contact) => String(contact._id)))]
        .map((id) => new mongoose.Types.ObjectId(id));
      eligibleRecipientCount = allIds.length;
      if (!allIds.length) {
        await CampaignModel.updateOne({ _id: job.campaignId, userId }, { $set: { status: "FAILED" } }, { session });
      } else {
        await CampaignEnrollmentJobModel.create([{
          userId, campaignId: job.campaignId, contactIds: allIds, processedCount: 0, status: "QUEUED",
        }], { session });
        await CampaignModel.updateOne({ _id: job.campaignId, userId }, {
          $set: { "stats.totalRecipients": allIds.length, creditCost: allIds.length },
        }, { session });
      }
      await CampaignCsvImportModel.updateOne(
        { _id: job._id, userId },
        { $set: { rows: [], contactIds: [] } },
        { session },
      );
    }
    await session.commitTransaction();
    if (eligibleRecipientCount !== null) {
      logger.info(
        {
          userId: String(userId),
          campaignId: String(job.campaignId),
          csvRows: job.rows.length,
          eligibleRecipients: eligibleRecipientCount,
        },
        "CSV campaign contact import completed",
      );
    }
  } catch (error) {
    await session.abortTransaction().catch(() => {});
    const retriedJob = await CampaignCsvImportModel.findOneAndUpdate(
      { _id: job._id, userId, status: "PROCESSING" },
      { $inc: { attemptCount: 1 }, $set: { leaseExpiresAt: null } },
      { returnDocument: "after" },
    ).lean();
    if (retriedJob && retriedJob.attemptCount >= 5) {
      await CampaignCsvImportModel.updateOne(
        { _id: job._id, userId },
        { $set: { status: "FAILED", error: "The import could not be completed after several retries." } },
      );
      await CampaignModel.updateOne({ _id: job.campaignId, userId }, { $set: { status: "FAILED" } });
    } else if (retriedJob) {
      await CampaignCsvImportModel.updateOne(
        { _id: job._id, userId },
        { $set: { status: "QUEUED" } },
      );
    }
    logger.error({ err: error, userId: String(userId), campaignId: String(job.campaignId) }, "CSV campaign import batch failed");
  } finally {
    session.endSession();
  }
  if (createdIds.length) void emitContactCreatedEvents(userId, createdIds);
}

function sleep(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

async function recoverStaleActiveRecipientsForTenant(userId: mongoose.Types.ObjectId) {
  const staleBefore = new Date(Date.now() - ACTIVE_RECIPIENT_STALE_MS);
  const staleRecipients = await CampaignRecipientModel.find({
    userId,
    status: "ACTIVE",
    updatedAt: { $lte: staleBefore },
  }).limit(100).lean();

  for (const recipient of staleRecipients) {
    const stepId = recipient.currentStepId ?? "initial";
    const send = await CampaignSendModel.findOne({
      userId,
      campaignId: recipient.campaignId,
      contactId: recipient.contactId,
      stepId,
    }).lean();

    if (!send) {
      // The executor creates a send record before calling Meta. Without one,
      // no provider request was started, so this recipient is safe to requeue.
      await CampaignRecipientModel.updateOne(
        { _id: recipient._id, userId, status: "ACTIVE", updatedAt: { $lte: staleBefore } },
        { $set: { status: "QUEUED", nextActionAt: new Date() } },
      );
      continue;
    }

    let finalSendStatus = send.status;
    let reason = send.failureReason;
    if (send.status === "SENDING" || send.status === "RESERVED") {
      if (send.updatedAt && send.updatedAt > staleBefore) continue;
      reason = "The campaign worker stopped while this message was being submitted. Delivery is unconfirmed; check WhatsApp before retrying.";
      const recoveredSend = await CampaignSendModel.updateOne(
        { _id: send._id, userId, status: send.status, updatedAt: { $lte: staleBefore } },
        { $set: { status: "FAILED", failureReason: reason } },
      );
      if (!recoveredSend.modifiedCount) {
        const latestSend = await CampaignSendModel.findOne({ _id: send._id, userId }).lean();
        if (!latestSend) continue;
        finalSendStatus = latestSend.status;
        reason = latestSend.failureReason;
      } else {
        finalSendStatus = "FAILED";
      }
    }

    const nextStatus =
      finalSendStatus === "SENT" || finalSendStatus === "DELIVERED" || finalSendStatus === "READ"
        ? "COMPLETED"
        : finalSendStatus === "SKIPPED"
          ? "SKIPPED"
          : "FAILED";
    const recipientUpdate = await CampaignRecipientModel.updateOne(
      { _id: recipient._id, userId, status: "ACTIVE", updatedAt: { $lte: staleBefore } },
      {
        $set: {
          status: nextStatus,
          ...(nextStatus === "COMPLETED" ? { completedAt: new Date() } : {}),
          ...(nextStatus === "FAILED" ? { lastError: reason || "Campaign send failed" } : {}),
        },
      },
    );

    if (recipientUpdate.modifiedCount && (nextStatus === "COMPLETED" || nextStatus === "FAILED")) {
      await CampaignModel.updateOne(
        { _id: recipient.campaignId, userId },
        { $inc: { [`stats.${nextStatus === "COMPLETED" ? "sent" : "failed"}`]: 1 } },
      );
    }

    if (recipientUpdate.modifiedCount) {
      const remaining = await CampaignRecipientModel.exists({
        campaignId: recipient.campaignId,
        userId,
        status: { $in: ["QUEUED", "ACTIVE", "WAITING"] },
      });
      if (!remaining) {
        await CampaignModel.updateOne(
          { _id: recipient.campaignId, userId, status: { $in: ["SENDING", "SCHEDULED"] } },
          { $set: { status: "COMPLETED" } },
        );
      }
    }
  }
}

async function completeCampaignsWithNoOpenRecipients(userId: mongoose.Types.ObjectId) {
  const campaigns = await CampaignModel.find({
    userId,
    status: "SENDING",
    type: { $nin: ["DRIP", "TRIGGER"] },
  }).select("_id").lean();

  for (const campaign of campaigns) {
    const openRecipient = await CampaignRecipientModel.exists({
      userId,
      campaignId: campaign._id,
      status: { $in: ["QUEUED", "ACTIVE", "WAITING"] },
    });
    if (!openRecipient) {
      await CampaignModel.updateOne(
        { _id: campaign._id, userId, status: "SENDING" },
        { $set: { status: "COMPLETED" } },
      );
    }
  }
}

async function finishRecipientFromExistingSend(recipient: {
  _id: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  campaignId: mongoose.Types.ObjectId;
  contactId: mongoose.Types.ObjectId;
  currentStepId?: string | null;
}) {
  const send = await CampaignSendModel.findOne({
    userId: recipient.userId,
    campaignId: recipient.campaignId,
    contactId: recipient.contactId,
    stepId: recipient.currentStepId ?? "initial",
  }).lean();
  if (!send) return;

  const status =
    send.status === "SENT" || send.status === "DELIVERED" || send.status === "READ"
      ? "COMPLETED"
      : send.status === "FAILED"
        ? "FAILED"
        : send.status === "SKIPPED"
          ? "SKIPPED"
          : null;
  if (!status) return;

  await CampaignRecipientModel.updateOne(
    { _id: recipient._id, userId: recipient.userId, status: "ACTIVE" },
    {
      $set: {
        status,
        ...(status === "COMPLETED" ? { completedAt: new Date() } : {}),
        ...(status === "FAILED" ? { lastError: send.failureReason || "Campaign send failed" } : {}),
      },
    },
  );
}

/**
 * Large campaigns persist a durable enrollment job first, then materialize
 * recipient rows in bounded, restart-safe batches before sending can begin.
 */
async function processCampaignEnrollmentBatchForTenant(userId: mongoose.Types.ObjectId) {
  const now = new Date();
  const job = await CampaignEnrollmentJobModel.findOneAndUpdate(
    {
      userId,
      $or: [
        { status: "QUEUED" },
        { status: "PROCESSING", leaseExpiresAt: { $lte: now } },
      ],
    },
    {
      $set: {
        status: "PROCESSING",
        leaseExpiresAt: new Date(now.getTime() + ENROLLMENT_LEASE_MS),
      },
    },
    { returnDocument: "after", sort: { createdAt: 1 } },
  ).lean();
  if (!job) return;

  const contactIds = job.contactIds.slice(
    job.processedCount,
    job.processedCount + ENROLLMENT_BATCH_SIZE,
  );
  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const campaign = await CampaignModel.findOne({
      _id: job.campaignId,
      userId,
      status: "PREPARING",
    }).session(session).lean();
    if (!campaign) {
      await CampaignEnrollmentJobModel.updateOne(
        { _id: job._id, userId },
        { $set: { status: "COMPLETED", leaseExpiresAt: null } },
        { session },
      );
      await session.commitTransaction();
      return;
    }

    const nextProcessedCount = job.processedCount + contactIds.length;
    if (contactIds.length) {
      const scheduledAt = campaign.scheduledAt;
      await CampaignRecipientModel.bulkWrite(
        contactIds.map((contactId) => ({
          updateOne: {
            filter: { userId, campaignId: campaign._id, contactId },
            update: {
              $setOnInsert: {
                userId,
                campaignId: campaign._id,
                contactId,
                status: "QUEUED",
                currentStepId: "initial",
                ...(campaign.type === "TRIGGER"
                  ? {}
                  : { nextActionAt: scheduledAt ?? new Date() }),
              },
            },
            upsert: true,
          },
        })),
        { ordered: false, session },
      );
    }

    const isComplete = nextProcessedCount >= job.contactIds.length;
    await CampaignEnrollmentJobModel.updateOne(
      { _id: job._id, userId, processedCount: job.processedCount },
      {
        $set: {
          processedCount: nextProcessedCount,
          status: isComplete ? "COMPLETED" : "QUEUED",
          leaseExpiresAt: null,
        },
      },
      { session },
    );

    if (isComplete) {
      const isDeferred =
        (campaign.scheduledAt && campaign.scheduledAt > new Date()) ||
        campaign.type === "DRIP" ||
        campaign.type === "TRIGGER" ||
        campaign.type === "FLOW";
      await CampaignModel.updateOne(
        { _id: campaign._id, userId, status: "PREPARING" },
        { $set: { status: isDeferred ? "SCHEDULED" : "SENDING" } },
        { session },
      );
    }

    await session.commitTransaction();
    if (isComplete) {
      logger.info(
        {
          userId: String(userId),
          campaignId: String(job.campaignId),
          enrolledRecipients: nextProcessedCount,
          plannedRecipients: job.contactIds.length,
        },
        "Campaign recipient enrollment completed",
      );
    }
  } catch (error) {
    await session.abortTransaction().catch(() => {});
    logger.error(
      { err: error, userId: String(userId), campaignId: String(job.campaignId) },
      "Campaign recipient batch enrollment failed",
    );
  } finally {
    session.endSession();
  }
}

/**
 * Claims one due recipient at a time. The atomic claim prevents multiple API
 * instances from processing the same contact concurrently.
 */
async function processDueCampaignRecipientsForTenant(userId: mongoose.Types.ObjectId) {
    await processCampaignCsvImportBatchForTenant(userId);
    await processCampaignEnrollmentBatchForTenant(userId);
    await recoverStaleActiveRecipientsForTenant(userId);
    await completeCampaignsWithNoOpenRecipients(userId);
    const sendableCampaigns = await CampaignModel.find({
      userId,
      status: { $in: ["SENDING", "SCHEDULED"] },
    }).select("_id").lean();
    const sendableCampaignIds = sendableCampaigns.map(
      (campaign) => campaign._id as mongoose.Types.ObjectId,
    );
    if (sendableCampaignIds.length === 0) return;
    let lastSendStartedAt: number | undefined;
    for (;;) {
      const recipient = await CampaignRecipientModel.findOneAndUpdate(
        {
          userId,
          campaignId: { $in: sendableCampaignIds },
          status: "QUEUED",
          nextActionAt: { $lte: new Date() },
        },
        { $set: { status: "ACTIVE" } },
        { returnDocument: "after", sort: { nextActionAt: 1 } },
      ).lean();
      if (!recipient) break;

      const messagingLimit = await checkMessagingLimitBeforeSend(
        String(userId),
        recipient.contactId,
      );
      if (!messagingLimit.allowed) {
        let campaignName = "A campaign";
        try {
          const campaign = await CampaignModel.findOne({
            _id: recipient.campaignId,
            userId,
          }).select("name").lean();
          if (campaign?.name) campaignName = campaign.name;
        } catch (error) {
          logger.warn(
            { err: error, campaignId: String(recipient.campaignId) },
            "Unable to load campaign name for messaging-limit notification",
          );
        }
        const resetTime = new Intl.DateTimeFormat("en", {
          timeZone: messagingLimit.timezone,
          hour: "numeric",
          minute: "2-digit",
        }).format(messagingLimit.resumeAt);
        const dedupeKey =
          `messaging-limit:${recipient.campaignId}:${messagingLimit.resumeAt.toISOString()}`;
        try {
          await NotificationModel.updateOne(
            { userId, dedupeKey },
            {
              $setOnInsert: {
                userId,
                type: "CAMPAIGN",
                severity: "WARNING",
                title: "Campaign paused at today's messaging safety cap",
                message: `${campaignName} paused after reaching ${messagingLimit.uniqueContactsMessagedToday} of ${messagingLimit.limit} unique contacts today. The safety cap is ${messagingLimit.threshold}. Remaining recipients resume after the daily reset at ${resetTime} (${messagingLimit.timezone}).`,
                dedupeKey,
                actionUrl: "/campaigns-report",
                metadata: {
                  campaignId: String(recipient.campaignId),
                  usedUniqueContactsToday: messagingLimit.uniqueContactsMessagedToday,
                  safetyCap: messagingLimit.threshold,
                  metaLimit: messagingLimit.limit,
                  resetAt: messagingLimit.resumeAt,
                  timezone: messagingLimit.timezone,
                },
              },
            },
            { upsert: true },
          );
        } catch (error) {
          logger.warn(
            { err: error, campaignId: String(recipient.campaignId), userId: String(userId) },
            "Unable to persist campaign messaging-limit notification",
          );
        }
        await CampaignRecipientModel.updateOne(
          { _id: recipient._id, userId, status: "ACTIVE" },
          {
            $set: {
              status: "QUEUED",
              nextActionAt: messagingLimit.resumeAt,
              lastError: `Daily WhatsApp messaging limit safeguard reached (${messagingLimit.uniqueContactsMessagedToday}/${messagingLimit.limit}); resumes next day`,
            },
          },
        );
        logger.warn(
          {
            userId: String(userId),
            recipientId: String(recipient._id),
            uniqueContactsMessagedToday: messagingLimit.uniqueContactsMessagedToday,
            limit: messagingLimit.limit,
            threshold: messagingLimit.threshold,
            resumeAt: messagingLimit.resumeAt,
          },
          "Paused tenant campaign sends at WhatsApp messaging limit safeguard",
        );
        break;
      }

      if (lastSendStartedAt !== undefined) {
        const elapsed = Date.now() - lastSendStartedAt;
        const remaining = CAMPAIGN_SEND_PACING_MS - elapsed;
        if (remaining > 0) await sleep(remaining);
      }
      const sendStartedAt = Date.now();

      try {
        const result = await executeCampaignSend({
          userId: recipient.userId,
          campaignId: recipient.campaignId,
          recipientId: recipient._id,
          contactId: recipient.contactId,
          stepId: recipient.currentStepId ?? "initial",
        });
        if (result && "duplicate" in result && result.duplicate) {
          await finishRecipientFromExistingSend(recipient);
        }
        if (!("skipped" in result) && !("duplicate" in result) && !("deferred" in result)) {
          lastSendStartedAt = sendStartedAt;
        }
        const campaign = await CampaignModel.findOne({
          _id: recipient.campaignId,
          userId,
        }).lean();
        if (
          result &&
          "sent" in result &&
          result.sent &&
          campaign?.type === "DRIP" &&
          Array.isArray(campaign.steps)
        ) {
          const currentIndex = campaign.steps.findIndex((step) => step.id === (recipient.currentStepId ?? "initial"));
          const next = campaign.steps[currentIndex + 1];
          if (next) {
            const delayMinutes = Number(next.delayMinutes) || 0;
            await CampaignRecipientModel.updateOne(
              { _id: recipient._id, userId: recipient.userId },
              {
                $set: {
                  status: "QUEUED",
                  currentStepId: String(next.id ?? `step-${currentIndex + 2}`),
                  nextActionAt: new Date(Date.now() + delayMinutes * 60_000),
                },
              },
            );
          }
        }
      } catch (error) {
        lastSendStartedAt = sendStartedAt;
        const reason = error instanceof Error ? error.message : "Campaign send failed";
        const recovered = await CampaignRecipientModel.updateOne(
          {
            _id: recipient._id,
            userId: recipient.userId,
            status: "ACTIVE",
          },
          {
            $set: {
              status: "FAILED",
              lastError: reason,
            },
          },
        );
        if (recovered.modifiedCount > 0) {
          await CampaignModel.updateOne(
            { _id: recipient.campaignId, userId: recipient.userId },
            { $inc: { "stats.failed": 1 } },
          );
        }
        logger.error(
          {
            err: error,
            recipientId: String(recipient._id),
            recovered: recovered.modifiedCount > 0,
            reason,
          },
          "Scheduled campaign recipient failed",
        );
      }

      const remaining = await CampaignRecipientModel.exists({
        campaignId: recipient.campaignId,
        userId,
        status: { $in: ["QUEUED", "ACTIVE", "WAITING"] },
      });
      if (!remaining) {
        await CampaignModel.updateOne(
          { _id: recipient.campaignId, userId: recipient.userId },
          { $set: { status: "COMPLETED" } },
        );
      } else {
        await CampaignModel.updateOne(
          { _id: recipient.campaignId, userId: recipient.userId, status: "SCHEDULED" },
          { $set: { status: "SENDING" } },
        );
      }
    }
}

export async function processDueCampaignRecipients() {
  if (running) return;
  running = true;
  try {
    const users = await UserModel.find({
      active: { $ne: false },
      accountType: { $ne: "sub_user" },
    }).select("_id").lean();
    for (const user of users) {
      const userId = user._id as mongoose.Types.ObjectId;
      await runWithTenant(String(userId), () => processDueCampaignRecipientsForTenant(userId));
    }
  } finally {
    running = false;
  }
}

export function startCampaignWorker() {
  const interval = setInterval(() => {
    processDueCampaignRecipients().catch((error) =>
      logger.error({ err: error }, "Campaign worker iteration failed"),
    );
  }, 5_000);
  interval.unref();
  return interval;
}