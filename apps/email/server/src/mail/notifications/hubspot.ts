import { z } from 'zod';
import { env } from '../../env';

export const hubspotOptions = z
  .strictObject({
    createContacts: z.boolean(),
    logIncoming: z.boolean(),
    logReplies: z.boolean(),
    tickets: z.boolean(),
    includeSubject: z.boolean(),
    includeBody: z.boolean(),
    includeAttachments: z.boolean(),
  })
  .refine((o) => (o.logIncoming || o.logReplies) && (!o.tickets || o.logIncoming));

export type HubSpotOptions = z.infer<typeof hubspotOptions>;
const id = z.string().regex(/^\d+$/);
const secret = z.string().min(1);
const tokens = z.object({ access: secret, refresh: secret, expiresAt: z.number() });

// Only the OAuth callback can construct this destination. Never add it to
// the client-supplied webhook / chat destination schema.
export const hubspot = z.strictObject({
  kind: z.literal('hubspot'),
  clientId: secret,
  account: id,
  options: hubspotOptions,
  tokens,
  pipeline: z.object({ id: secret, stage: secret, label: z.string() }).optional(),
  preferSent: z.boolean().optional(),
  sent: z.object({ uidValidity: z.string(), nextUid: z.number() }).optional(),
  // A work item can span several writes. Only save IDs and progress, never mail.
  progress: z
    .object({
      folder: z.enum(['INBOX', 'Sent']),
      uid: z.number(),
      posting: z.boolean(),
      fileIds: z.array(id),
      ticketId: id.optional(),
    })
    .optional(),
});

export type HubSpot = z.infer<typeof hubspot>;

export function publicHubSpot({ account, options, pipeline }: HubSpot) {
  return { account, options, stage: pipeline?.label };
}

export function scopes(options: HubSpotOptions) {
  const requested = ['oauth', 'crm.objects.contacts.read', 'crm.objects.contacts.write'];
  if (options.tickets) requested.push('tickets');
  if (options.includeAttachments) requested.push('files');
  return requested;
}

function request(path: string, init: RequestInit) {
  const origin = path === '/oauth/v3/token' ? 'https://api.hubspot.com' : 'https://api.hubapi.com';
  return fetch(origin + path, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
}

const tokenResponse = z.object({
  access_token: secret,
  refresh_token: secret.optional(),
  expires_in: z.number().positive(),
  hub_id: z.coerce.string().pipe(id),
  scopes: z.array(z.string()),
});

async function exchange(clientId: string, grant: Record<string, string>, options: HubSpotOptions) {
  if (!env.MAIL_HUBSPOT_CLIENT_SECRET || clientId !== env.MAIL_HUBSPOT_CLIENT_ID)
    throw new Error('HubSpot app unavailable');
  const response = await request('/oauth/v3/token', {
    method: 'POST',
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: env.MAIL_HUBSPOT_CLIENT_SECRET,
      ...grant,
    }),
  });
  if (!response.ok) throw new Error('HubSpot authorization failed');
  const data = tokenResponse.parse(await response.json());
  if (!scopes(options).every((scope) => data.scopes.includes(scope))) throw new Error('Insufficient scopes');
  return {
    account: data.hub_id,
    tokens: {
      access: data.access_token,
      refresh: secret.parse(data.refresh_token ?? grant.refresh_token),
      expiresAt: Date.now() + data.expires_in * 1000,
    },
  };
}

export async function authorizeHubSpot(
  clientId: string,
  code: string,
  redirect: string,
  options: HubSpotOptions,
) {
  const auth = await exchange(
    clientId,
    { grant_type: 'authorization_code', code, redirect_uri: redirect },
    options,
  );
  const destination: HubSpot = { kind: 'hubspot', clientId, options, ...auth };
  if (options.tickets) {
    const response = await request('/crm/v3/pipelines/tickets', {
      headers: { Authorization: 'Bearer ' + auth.tokens.access },
    });
    if (!response.ok) throw new Error('Cannot load pipelines');
    const stage = z.object({
      id: secret,
      label: z.string(),
      metadata: z.object({ ticketState: z.string() }),
    });
    const pipeline = z.object({ id: secret, label: z.string(), stages: z.array(stage) });
    const data = z.object({ results: z.array(pipeline) }).parse(await response.json());
    for (const item of data.results) {
      const open = item.stages.find((s) => s.metadata.ticketState === 'OPEN');
      if (!open) continue;
      destination.pipeline = { id: item.id, stage: open.id, label: item.label + ' / ' + open.label };
      break;
    }
    if (!destination.pipeline) throw new Error('No open ticket stage');
  }
  return destination;
}

function association(id: string, associationTypeId: number) {
  return { to: { id }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId }] };
}

export type MailEvent = {
  address: string;
  timestamp: number;
  inbound: boolean;
  reply: boolean;
  subject?: string;
  text?: string;
  files: File[];
};

export async function syncHubSpot(
  destination: HubSpot,
  mailbox: string,
  event: MailEvent,
  checkpoint: () => void,
) {
  const { options, pipeline } = destination;
  if (!destination.progress || destination.progress.posting) throw new Error('Invalid sync checkpoint');
  const progress = destination.progress;

  async function refresh() {
    checkpoint();
    const auth = await exchange(
      destination.clientId,
      {
        grant_type: 'refresh_token',
        refresh_token: destination.tokens.refresh,
      },
      options,
    );
    if (auth.account !== destination.account) throw new Error('HubSpot account changed');
    destination.tokens = auth.tokens;
    checkpoint();
  }

  async function send(path: string, body?: object, retry = true): Promise<Response> {
    checkpoint();
    const multipart = body instanceof FormData;
    const response = await request(path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + destination.tokens.access,
        ...(body && !multipart && { 'Content-Type': 'application/json' }),
      },
      body: multipart ? body : JSON.stringify(body),
    });
    if (retry && response.status === 401) {
      const posting = progress.posting;
      progress.posting = false;
      await refresh();
      progress.posting = posting;
      return send(path, body, false);
    }
    return response;
  }

  if (destination.tokens.expiresAt < Date.now() + 60_000) await refresh();
  const contacts = '/crm/v3/objects/contacts';
  const lookup = () => send(contacts + '/' + encodeURIComponent(event.address) + '?idProperty=email');
  let contact = await lookup();
  if (contact.status === 404) {
    if (!options.createContacts) return false;
    contact = await send(contacts, { properties: { email: event.address } });
    if (contact.status === 409) contact = await lookup();
  }
  if (!contact.ok) throw new Error('Contact unavailable');
  const record = z.object({ id });
  const contactId = record.parse(await contact.json()).id;

  // Persist intent *before* a non-idempotent write. A lost response, 5xx or
  // worker restart requires review. A definite rejection can safely retry.
  async function create(path: string, data: object) {
    progress.posting = true;
    const response = await send(path, data);
    if (response.status >= 400 && response.status < 500 && response.status !== 408) {
      progress.posting = false;
      checkpoint();
    }
    if (!response.ok) throw new Error('HubSpot write failed');
    const result = record.parse(await response.json());
    progress.posting = false;
    return result.id;
  }

  const subject =
    (options.includeSubject && event.subject) || (event.inbound ? 'Incoming email' : 'Outgoing reply');
  if (event.inbound && !event.reply && options.tickets && !progress.ticketId) {
    if (!pipeline) throw new Error('Missing ticket stage');
    progress.ticketId = await create('/crm/v3/objects/tickets', {
      properties: { subject, hs_pipeline: pipeline.id, hs_pipeline_stage: pipeline.stage },
      associations: [association(contactId, 16)],
    });
    checkpoint();
  }
  if (options.includeAttachments) {
    for (const file of event.files.slice(progress.fileIds.length)) {
      const form = new FormData();
      form.set('file', file);
      form.set('folderPath', '/OpenShip Mail');
      form.set('options', JSON.stringify({ access: 'PRIVATE' }));
      progress.fileIds.push(await create('/files/v3/files', form));
      checkpoint();
    }
  }
  const from = event.inbound ? event.address : mailbox;
  const to = event.inbound ? mailbox : event.address;
  await create('/crm/v3/objects/emails', {
    properties: {
      hs_timestamp: String(event.timestamp),
      hs_email_direction: event.inbound ? 'INCOMING_EMAIL' : 'EMAIL',
      hs_email_status: 'SENT',
      hs_email_headers: JSON.stringify({ from: { email: from }, to: [{ email: to }] }),
      hs_email_subject: subject,
      ...(options.includeBody && event.text && { hs_email_text: event.text }),
      ...(progress.fileIds.length && { hs_attachment_ids: progress.fileIds.join(';') }),
    },
    associations: [
      association(contactId, 198),
      ...(progress.ticketId ? [association(progress.ticketId, 224)] : []),
    ],
  });
  return true;
}
