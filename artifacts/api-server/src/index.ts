import app from "./app";
import { logger } from "./lib/logger";
import { connectToDatabase } from "./lib/mongodb";
import { CreditSettingModel } from "./models/CreditSetting";
import { UserModel } from "./models/User";
import { startCampaignWorker } from "./lib/campaignWorker";
import { startChatbotIdleWorker } from "./lib/chatbotIdleWorker";
import { migrateAllExistingUsers } from "./lib/tenantMigration";
import { runPerformanceMigrations } from "./lib/performanceMigrations";
import { runWhatsAppOnboardingSweep } from "./routes/integration";
import {
  ensureEcosystemWebhookSubscription,
  ensureTenantWebhookSubscriptions,
} from "./lib/whatsapp";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

connectToDatabase()
  .then(() => {
    return CreditSettingModel.findOne({ key: "messageRates" }).then(async (setting) => {
      if (!setting) {
        const legacy = await CreditSettingModel.findOne({ key: "creditsPerMessage" }).lean();
        const legacyRate =
          legacy && Number.isInteger((legacy as { value?: number }).value)
            ? (legacy as { value: number }).value
            : 1;
        await CreditSettingModel.create({
          key: "messageRates",
          authenticationRate: legacyRate,
          utilityRate: legacyRate,
          marketingRate: 3,
        });
      } else {
        const updates: Record<string, number> = {};
        if (!Number.isInteger(setting.authenticationRate) || setting.authenticationRate < 1) updates.authenticationRate = 1;
        if (!Number.isInteger(setting.utilityRate) || setting.utilityRate < 1) updates.utilityRate = 1;
        if (!Number.isInteger(setting.marketingRate) || setting.marketingRate < 1) updates.marketingRate = 3;
        if (Object.keys(updates).length > 0) await CreditSettingModel.updateOne({ _id: setting._id }, { $set: updates });
      }
    });
  })
  .then(() => {
    return UserModel.updateMany(
      { billingMode: { $exists: false } },
      {
        $set: {
          billingMode: "unknown",
          billingModeSetAt: new Date(),
          billingModeSetSource: "system_default",
        },
      },
    );
  })
  .then(() => {
    app.listen(port, (err) => {
      if (err) {
        logger.error({ err }, "Error listening on port");
        process.exit(1);
      }

      logger.info({ port }, "Server listening");
      // Additive migration work begins only after requests can be served.
      let performanceMigrationRunning = false;
      const runPerformanceMaintenance = async (verifyCompleted = false) => {
        if (performanceMigrationRunning) return;
        performanceMigrationRunning = true;
        try { await runPerformanceMigrations({ verifyCompleted }); }
        catch (err) { logger.error({ err }, "Background performance maintenance failed"); }
        finally { performanceMigrationRunning = false; }
      };
      void migrateAllExistingUsers()
        .catch(err => logger.error({ err }, "Legacy additive migration failed"))
        // Keep previously parity-verified conversation summaries on the fast
        // path during normal restarts. New or incomplete tenants still backfill
        // and pass parity before the fast path is enabled.
        .then(() => runPerformanceMaintenance());
      const performanceTimer = setInterval(() => void runPerformanceMaintenance(), 300_000);
      performanceTimer.unref();
      startCampaignWorker();
      startChatbotIdleWorker();
      let onboardingSweepRunning = false;
      const runOnboardingSweep = async () => {
        if (onboardingSweepRunning) return;
        onboardingSweepRunning = true;
        try {
          const count = await runWhatsAppOnboardingSweep();
          if (count > 0) logger.info({ tenantCount: count }, "WhatsApp onboarding retry sweep completed");
        } catch (err) {
          logger.warn({ err: err instanceof Error ? err.message : String(err) }, "WhatsApp onboarding retry sweep failed");
        } finally {
          onboardingSweepRunning = false;
        }
      };
      const onboardingTimer = setInterval(() => void runOnboardingSweep(), 15 * 60_000);
      onboardingTimer.unref?.();
      void runOnboardingSweep();
       void ensureEcosystemWebhookSubscription()
         .then(() => logger.info("Ecosystem WhatsApp webhook subscription confirmed"))
         .catch((err: unknown) =>
           logger.warn({ err: err instanceof Error ? err.message : String(err) }, "Ecosystem WhatsApp webhook subscription could not be confirmed"),
         );
       void ensureTenantWebhookSubscriptions().catch((err: unknown) =>
         logger.warn(
           { err: err instanceof Error ? err.message : String(err) },
           "Tenant WhatsApp webhook subscription repair could not be completed",
         ),
       );
    });
  })
  .catch((err) => {
    logger.error({ err }, "Failed to start server due to database connection error");
    process.exit(1);
  });
