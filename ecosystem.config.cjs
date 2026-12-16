const path = require("node:path");

try {
  process.loadEnvFile(path.join(__dirname, ".env"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

function requiredEnv(name) {
  const value = process.env[name];
  if (!value || !value.trim()) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

module.exports = {
  apps: [
    {
      name: "airavata-whatsapp-api",
      script: "./artifacts/api-server/dist/index.mjs",
      cwd: "/var/www/Airavata-Whatsapp-V1",
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: "512M",
      node_args: "--enable-source-maps --env-file=.env",
      env: {
        NODE_ENV: "production",
        PORT: process.env.PORT || "3014",

        MONGODB_URI: requiredEnv("MONGODB_URI"),
        SESSION_SECRET: requiredEnv("SESSION_SECRET"),
      },
    },
  ],
};
