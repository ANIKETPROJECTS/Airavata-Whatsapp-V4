// Read-only verification of existing tenant data. This is a developer check,
// not a migration: normal server startup performs migrations automatically.
import { build } from "esbuild";
const source = `
import mongoose from "mongoose";
import {compareConversationPaths} from "./src/lib/conversationParity";
await mongoose.connect(process.env.MONGODB_URI!, {autoIndex:false,autoCreate:false});
try {
  const users=await mongoose.connection.db!.collection("users").find(
    {tenantDatabaseName:{$type:"string"}},{projection:{tenantDatabaseName:1}},
  ).toArray();
  let largest:any;let total=-1;
  for(const user of users) {
    const count=await mongoose.connection.getClient().db(user.tenantDatabaseName).collection("contacts").countDocuments({});
    if(count>total){total=count;largest=user;}
  }
  if(!largest) throw Error("No tenant database found");
  const result=await compareConversationPaths(String(largest._id));
  console.log(JSON.stringify({largestTenantContacts:total,...result}));
  if(!result?.matches) process.exitCode=1;
} finally {await mongoose.disconnect();}
`;
await build({
  stdin: { contents: source, resolveDir: process.cwd(), sourcefile: "conversation-performance.ts", loader: "ts" },
  bundle: true, packages: "external", platform: "node", format: "esm",
  outfile: "node_modules/.cache/conversation-performance.mjs", logLevel: "silent",
});
await import("../node_modules/.cache/conversation-performance.mjs");
