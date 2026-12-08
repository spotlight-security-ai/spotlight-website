// Slack incoming webhook for the team alert. Visitor-supplied values go in
// plain_text fields so they cannot carry links, mentions or formatting.

export class SlackError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const plain = value => ({ type: 'plain_text', text: String(value).slice(0, 150) || '-', emoji: false });

export function leadAlert(lead, { pipedrive }) {
  const route = lead.audience === 'msp' ? 'MSP, for a client' : 'Their own company';
  const pipedriveText = {
    done: 'Lead added to the Pipedrive Leads Inbox.',
    failed: 'Pipedrive did not accept the lead yet; it will retry automatically.',
    gave_up: 'Pipedrive kept failing. Please add this lead by hand.',
  }[pipedrive] || 'Pipedrive status unknown.';
  const fields = [
    { type: 'mrkdwn', text: '*Name*' }, plain(lead.name),
    { type: 'mrkdwn', text: '*Company*' }, plain(lead.company),
    { type: 'mrkdwn', text: '*Email*' }, plain(lead.email),
    { type: 'mrkdwn', text: '*Route*' }, plain(lead.client_label ? `${route}: ${lead.client_label}` : route),
  ];
  return {
    text: `Website preview lead: ${escape(lead.name)} (${escape(lead.company)})`.slice(0, 300),
    unfurl_links: false,
    unfurl_media: false,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: 'Website preview lead (email confirmed)', emoji: false } },
      { type: 'section', fields },
      { type: 'context', elements: [{ type: 'mrkdwn', text: `Files: ${lead.files} · Findings: ${lead.findings} · Reference: ${lead.reference}\n${pipedriveText}` }] },
    ],
  };
}

export function manualFollowUpAlert(lead) {
  return {
    text: `Pipedrive could not take website preview lead ${lead.reference}. Please add it by hand.`,
    unfurl_links: false,
    unfurl_media: false,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `*Pipedrive kept failing for website preview ${lead.reference}.* Please add this lead by hand:` } },
      { type: 'section', fields: [plain(lead.name), plain(lead.company), plain(lead.email)] },
    ],
  };
}

export async function postSlack(settings, message, { fetchImpl = fetch, timeout } = {}) {
  let response;
  try {
    response = await fetchImpl(settings.webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(message),
      redirect: 'error',
      signal: AbortSignal.timeout(typeof timeout === 'function' ? timeout() : timeout ?? 8_000),
    });
  } catch (error) {
    throw error?.code === 'deadline' ? error : new SlackError('slack_unreachable');
  }
  await response.body?.cancel().catch(() => {});
  if (!response.ok) throw new SlackError(`slack_${response.status}`);
}
