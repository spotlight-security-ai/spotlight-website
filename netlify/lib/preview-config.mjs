// Delivery settings for the website preview, read from Netlify environment
// variables. Values never leave this module except to the provider they belong to;
// problems are reported by variable name only.

const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export const ENV = Object.freeze({
  enabled: 'SPOTLIGHT_PREVIEW_LEADS_ENABLED',
  from: 'SPOTLIGHT_PREVIEW_EMAIL_FROM',
  transport: 'SPOTLIGHT_PREVIEW_EMAIL_TRANSPORT',
  sesRegion: 'SPOTLIGHT_PREVIEW_SES_REGION',
  sesKeyId: 'SPOTLIGHT_PREVIEW_SES_ACCESS_KEY_ID',
  sesSecret: 'SPOTLIGHT_PREVIEW_SES_SECRET_ACCESS_KEY',
  smtpPassword: 'SPOTLIGHT_PREVIEW_SMTP_PASSWORD',
  smtpUsername: 'SPOTLIGHT_PREVIEW_SMTP_USERNAME',
  pipedriveDomain: 'SPOTLIGHT_PREVIEW_PIPEDRIVE_DOMAIN',
  pipedriveToken: 'SPOTLIGHT_PREVIEW_PIPEDRIVE_API_TOKEN',
  slackWebhook: 'SPOTLIGHT_PREVIEW_SLACK_WEBHOOK_URL',
  siteUrl: 'SPOTLIGHT_PREVIEW_SITE_URL',
  devOrigins: 'SPOTLIGHT_PREVIEW_DEV_ORIGINS',
});

export function validEmail(value) {
  return typeof value === 'string' && value.length <= 254 && EMAIL.test(value);
}

function pipedriveSlug(value) {
  return value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.pipedrive\.com$/, '');
}

function slackWebhook(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ['hooks.slack.com', 'hooks.slack-gov.com'].includes(url.hostname) &&
      url.pathname.startsWith('/services/') && !url.username && !url.password && !url.search && !url.hash && value.length <= 2048;
  } catch {
    return false;
  }
}

/** Read every setting once; `problems` lists missing or malformed variable names. */
export function readConfig(env = {}) {
  const get = name => String(env[name] ?? '').trim();
  const transport = (get(ENV.transport) || 'ses').toLowerCase();
  const from = get(ENV.from);
  const config = {
    enabled: ['1', 'true', 'yes', 'on'].includes(get(ENV.enabled).toLowerCase()),
    email: {
      transport: transport === 'smtp' ? 'google' : transport,
      from,
      fromName: 'Spotlight Security',
      ses: { region: get(ENV.sesRegion) || 'us-east-2', accessKeyId: get(ENV.sesKeyId), secretAccessKey: get(ENV.sesSecret) },
      // Google shows app passwords in groups of four; spaces are not part of the password.
      smtp: { host: 'smtp.gmail.com', port: 465, username: get(ENV.smtpUsername) || from, password: get(ENV.smtpPassword).replace(/\s+/g, '') },
    },
    pipedrive: { domain: pipedriveSlug(get(ENV.pipedriveDomain)), token: get(ENV.pipedriveToken) },
    slack: { webhookUrl: get(ENV.slackWebhook) },
    siteUrl: get(ENV.siteUrl),
    devOrigins: get(ENV.devOrigins).split(',').map(value => value.trim()).filter(Boolean),
    problems: [],
  };
  const problem = name => config.problems.push(name);
  if (!validEmail(from)) problem(ENV.from);
  if (config.email.transport === 'ses') {
    if (!/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(config.email.ses.region)) problem(ENV.sesRegion);
    // Long-term IAM user keys only: temporary (ASIA...) keys would also need a session token.
    if (!/^AKIA[A-Z0-9]{16}$/.test(config.email.ses.accessKeyId)) problem(ENV.sesKeyId);
    if (config.email.ses.secretAccessKey.length < 20) problem(ENV.sesSecret);
  } else if (config.email.transport === 'google') {
    if (!validEmail(config.email.smtp.username)) problem(ENV.smtpUsername);
    if (config.email.smtp.password.length < 8) problem(ENV.smtpPassword);
  } else problem(ENV.transport);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(config.pipedrive.domain)) problem(ENV.pipedriveDomain);
  if (!/^[A-Za-z0-9_-]{16,512}$/.test(config.pipedrive.token)) problem(ENV.pipedriveToken);
  if (!slackWebhook(config.slack.webhookUrl)) problem(ENV.slackWebhook);
  if (config.siteUrl) {
    try {
      if (new URL(config.siteUrl).protocol !== 'https:') problem(ENV.siteUrl);
    } catch {
      problem(ENV.siteUrl);
    }
  }
  config.ready = config.enabled && config.problems.length === 0;
  return config;
}
