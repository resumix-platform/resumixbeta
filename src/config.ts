// Runtime configuration. Every secret is read from the environment; see .env.example.

export type Config = {
  env: 'development' | 'test' | 'production';
  baseUrl: string;
  sessionSecret: string;
  adminPhones: string[];
  devShowOtp: boolean;
  /** Private beta on a real server: the whole site sits behind a password at the proxy. */
  privateBeta: boolean;
  whatsapp: {
    sendEnabled: boolean;
    phoneNumberId: string;
    accessToken: string;
    appSecret: string;
    verifyToken: string;
    displayNumber: string;
    graphVersion: string;
    /** Pending templates that Meta has since approved (comma list), so no code change is needed. */
    extraApproved: string[];
    /** Shared key for messages forwarded by Vezly to /webhooks/vezly. Empty keeps the route closed. */
    vezlyWebhookSecret: string;
  };
  razorpay: { keyId: string; keySecret: string; webhookSecret: string; enabled: boolean };
  turnstile: { secret: string; enabled: boolean };
  ai: {
    provider: 'rules' | 'anthropic' | 'workers-ai';
    anthropicKey: string;
    anthropicModel: string;
    dailyPaiseCap: number;
  };
  caps: { waMessagesPerHourPerAccount: number; waDailyPaiseCap: number };
};

const truthy = (v?: string) => v === '1' || v?.toLowerCase() === 'true';

export function loadConfig(e: Record<string, string | undefined>): Config {
  const env = (e.NODE_ENV as Config['env']) || 'development';
  const sessionSecret = e.SESSION_SECRET || (env === 'production' ? '' : 'dev-only-secret-change-me');
  if (!sessionSecret) throw new Error('SESSION_SECRET must be set in production');
  const waToken = e.WHATSAPP_ACCESS_TOKEN || '';
  const rzpKey = e.RAZORPAY_KEY_ID || '';
  return {
    env,
    baseUrl: e.BASE_URL || 'http://localhost:8787',
    sessionSecret,
    adminPhones: (e.ADMIN_PHONES || '').split(',').map((s) => s.trim()).filter(Boolean),
    // Shows the OTP on screen so you can sign in without WhatsApp: locally, or on a private beta
    // server whose whole site is behind the proxy's password. Never on an open production site.
    devShowOtp: (env !== 'production' || truthy(e.PRIVATE_BETA)) && !(truthy(e.WHATSAPP_SEND_ENABLED) && !!waToken),
    privateBeta: truthy(e.PRIVATE_BETA),
    whatsapp: {
      sendEnabled: truthy(e.WHATSAPP_SEND_ENABLED) && !!waToken,
      phoneNumberId: e.WHATSAPP_PHONE_NUMBER_ID || '',
      accessToken: waToken,
      appSecret: e.WHATSAPP_APP_SECRET || '',
      verifyToken: e.WHATSAPP_VERIFY_TOKEN || (env === 'production' ? '' : 'dev-verify-token'),
      displayNumber: e.WHATSAPP_DISPLAY_NUMBER || '918248969287',
      graphVersion: e.WHATSAPP_GRAPH_VERSION || 'v21.0',
      extraApproved: (e.WA_TEMPLATES_APPROVED || '').split(',').map((x) => x.trim()).filter(Boolean),
      vezlyWebhookSecret: e.VEZLY_WEBHOOK_SECRET || '',
    },
    razorpay: {
      keyId: rzpKey,
      keySecret: e.RAZORPAY_KEY_SECRET || '',
      webhookSecret: e.RAZORPAY_WEBHOOK_SECRET || '',
      enabled: !!rzpKey && !!e.RAZORPAY_KEY_SECRET,
    },
    turnstile: { secret: e.TURNSTILE_SECRET || '', enabled: !!e.TURNSTILE_SECRET },
    ai: {
      provider: (e.AI_PROVIDER as Config['ai']['provider']) || 'rules',
      anthropicKey: e.ANTHROPIC_API_KEY || '',
      anthropicModel: e.ANTHROPIC_MODEL || 'claude-opus-5-5',
      dailyPaiseCap: Number(e.AI_DAILY_CAP_INR || 500) * 100,
    },
    caps: {
      waMessagesPerHourPerAccount: Number(e.WA_MAX_PER_HOUR || 500),
      waDailyPaiseCap: Number(e.WA_DAILY_CAP_INR || 1000) * 100,
    },
  };
}
