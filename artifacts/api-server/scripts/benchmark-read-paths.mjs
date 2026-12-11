import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const apiServerDir = path.resolve(scriptDir, "..");
const tempDir = await mkdtemp(path.join(apiServerDir, ".read-path-benchmark-"));
const bundlePath = path.join(tempDir, "benchmark.mjs");
const entryPath = path.join(scriptDir, "benchmark-read-paths.entry.ts");

try {
  await build({
    entryPoints: [entryPath],
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
    outfile: bundlePath,
    logLevel: "silent",
    plugins: [{
      name: "avoid-external-meta-calls",
      setup(builder) {
        builder.onResolve({ filter: /^\.\/campaigns$/ }, (args) => {
          if (!args.importer.endsWith("/routes/dashboard.ts")) return;
          return { path: "campaign-stats-stub", namespace: "benchmark-stub" };
        });
        builder.onResolve({ filter: /^message-model$/ }, () => ({
          path: path.join(apiServerDir, "src/models/Message.ts"),
          namespace: "file",
        }));
        builder.onResolve({ filter: /^mongoose$/, namespace: "benchmark-stub" }, () => ({
          path: "mongoose",
          external: true,
        }));
        builder.onLoad({ filter: /^campaign-stats-stub$/, namespace: "benchmark-stub" }, () => ({
          contents: `
            import mongoose from "mongoose";
            import { MessageModel } from "message-model";
            export async function messageStatsSummary(req, res) {
              const userId = new mongoose.Types.ObjectId(req.user.userId);
              const [row] = await MessageModel.aggregate([
                { $match: { userId, direction: "OUTBOUND" } },
                { $group: { _id: null, totalSent: { $sum: 1 } } },
              ]);
              const totalReceived = await MessageModel.countDocuments({ userId, direction: "INBOUND" });
              res.json({ stats: { totalSent: row?.totalSent ?? 0, totalDelivered: 0, totalRead: 0, totalFailed: 0, totalReceived } });
            }
            export function statsForCampaign(campaign) {
              return {
                totalRecipients: campaign.totalRecipients ?? 0,
                sent: campaign.sent ?? 0,
                delivered: campaign.delivered ?? 0,
                read: campaign.read ?? 0,
                failed: campaign.failed ?? 0,
              };
            }
          `,
          loader: "js",
        }));
        builder.onResolve({ filter: /^\.\/phonenumbers$/ }, (args) => {
          if (!args.importer.endsWith("/routes/dashboard.ts")) return;
          return { path: "phone-numbers-stub", namespace: "benchmark-stub" };
        });
        builder.onLoad({ filter: /^phone-numbers-stub$/, namespace: "benchmark-stub" }, () => ({
          contents: "export async function getPhoneNumbers(_req, res) { res.json({ numbers: [] }); }",
          loader: "js",
        }));
      },
    }],
  });

  await import(pathToFileURL(bundlePath).href);
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
