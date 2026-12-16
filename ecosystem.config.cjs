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
      node_args: "--enable-source-maps",
      env: {
        NODE_ENV: "production",
        PORT: process.env.PORT || "3014",

        MONGODB_URI: requiredEnv("MONGODB_URI"),
        SESSION_SECRET: requiredEnv("SESSION_SECRET"),
        WHATSAPP_CREDENTIALS_KEY: requiredEnv("WHATSAPP_CREDENTIALS_KEY"),
        META_ACCESS_TOKEN: requiredEnv("META_ACCESS_TOKEN"),
        META_PHONE_NUMBER_ID: requiredEnv("META_PHONE_NUMBER_ID"),
        META_WABA_ID: requiredEnv("META_WABA_ID"),
        WEBHOOK_VERIFY_TOKEN: requiredEnv("WEBHOOK_VERIFY_TOKEN"),
        META_APP_ID: requiredEnv("META_APP_ID"),
        META_APP_SECRET: requiredEnv("META_APP_SECRET"),
        META_REDIRECT_URI: process.env.META_REDIRECT_URI || "https://app.atwassup.com/",
        WA_PIN_ENCRYPTION_KEY: requiredEnv("WA_PIN_ENCRYPTION_KEY"),

        AIRAVATA_INTEGRATION_URL:
          process.env.AIRAVATA_INTEGRATION_URL ||
          "https://newcrm.autogamma.in/api/integrations/airavata/whatsapp-inquiries",
        AIRAVATA_INTEGRATION_SECRET: process.env.AIRAVATA_INTEGRATION_SECRET,
        MASTER_ADMIN_EMAIL: requiredEnv("MASTER_ADMIN_EMAIL"),
        MASTER_ADMIN_PASSWORD: requiredEnv("MASTER_ADMIN_PASSWORD"),
      },
    },
  ],
};
