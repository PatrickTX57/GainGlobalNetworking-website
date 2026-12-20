// Cloudflare Pages Function: POST /api/register
//
// Receives the Guest Registration form, checks the Cloudflare Turnstile token
// on the server, then creates or updates the guest as a contact in GoHighLevel
// (GainGlobal Networking sub-account).
//
// Environment variables (Cloudflare dashboard -> Workers & Pages ->
// gainglobalnetworking-website -> Settings -> Variables and Secrets):
//   TURNSTILE_SECRET_KEY  (Secret, required)  Turnstile widget secret key
//   GHL_PRIVATE_TOKEN     (Secret, required)  GHL Private Integration token for
//                                             the GainGlobal sub-account, with
//                                             contacts.write + contacts.readonly
//   GHL_LOCATION_ID       (Text, optional)    overrides the GainGlobal location id
//   GGN_APP_WEBHOOK_URL   (Text, optional)    the Gain Global member app's guest
//                                             endpoint; when set, every verified
//                                             submission is also forwarded there
//   GGN_APP_FORM_SECRET   (Secret, optional)  sent to the app as X-GGN-Form-Secret

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_ACTION = 'guest-registration';

const GHL_API = 'https://services.leadconnectorhq.com';
const GHL_VERSION = '2021-07-28';
const DEFAULT_GHL_LOCATION_ID = 'Bm6jL1sYONvDK5iKRUvj'; // Gain Global Networking
// GHL contact custom fields (GainGlobal sub-account)
const GHL_FIELD_PROFESSION = 'dbA5NJjrLUwwyk58aIfD'; // contact.profession
const GHL_FIELD_INVITED_BY = 'Vt1Yaqu5hsTqwdO2D2eI'; // contact.invited_by
// Tags added to every website guest, plus one per consent box ticked.
const TAG_GUEST = 'website guest registration';
const TAG_EMAIL_OPTIN = 'email opt-in (website)';
const TAG_SMS_OPTIN = 'sms consent - service (website)';
const TAG_SMS_MARKETING_OPTIN = 'sms consent - marketing (website)';

const REQUIRED = ['first_name', 'last_name', 'email', 'phone', 'profession'];
const MAX_LEN = 200;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function clean(value) {
  return typeof value === 'string' ? value.trim().slice(0, MAX_LEN) : '';
}

// GHL matches and texts by E.164 numbers, so turn a US number like
// (214) 555-0100 into +12145550100. Anything else is passed through as typed.
function toE164(value) {
  const digits = value.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return value;
}

function isOn(value) {
  return value === true || value === 'on' || value === 'true';
}

export async function onRequestPost({ request, env }) {
  let data;
  try {
    const type = request.headers.get('Content-Type') || '';
    if (type.includes('application/json')) {
      data = await request.json();
    } else {
      data = Object.fromEntries(await request.formData());
    }
  } catch {
    return json({ success: false, message: 'Invalid submission.' }, 400);
  }

  // Honeypot: real visitors never see or tick this box. Pretend it worked.
  if (isOn(data.botcheck)) return json({ success: true });

  for (const field of REQUIRED) {
    if (!clean(data[field])) {
      return json({ success: false, message: 'Please fill in all required fields.' }, 400);
    }
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean(data.email))) {
    return json({ success: false, message: 'Please enter a valid email address.' }, 400);
  }

  // --- Turnstile check ---
  const rawToken = data['cf-turnstile-response'];
  const token = typeof rawToken === 'string' ? rawToken.trim().slice(0, 2048) : '';
  if (!token) {
    return json({ success: false, message: 'Please complete the security check before sending.' }, 400);
  }
  if (!env.TURNSTILE_SECRET_KEY) {
    console.error('TURNSTILE_SECRET_KEY is not set');
    return json({ success: false, code: 'setup-turnstile', message: 'The form is not fully set up yet (code S1). Please email info@gainglobalnetworking.com.' }, 500);
  }

  const verifyBody = new FormData();
  verifyBody.append('secret', env.TURNSTILE_SECRET_KEY);
  verifyBody.append('response', token);
  const ip = request.headers.get('CF-Connecting-IP');
  if (ip) verifyBody.append('remoteip', ip);

  let outcome;
  try {
    const res = await fetch(SITEVERIFY_URL, { method: 'POST', body: verifyBody });
    outcome = await res.json();
  } catch (err) {
    console.error('Turnstile siteverify failed', err);
    return json({ success: false, message: 'Something went wrong. Please try again.' }, 502);
  }

  // The test secret keys return no action, so only check it when present.
  if (!outcome.success || (outcome.action && outcome.action !== TURNSTILE_ACTION)) {
    console.warn('Turnstile rejected', outcome['error-codes'], outcome.action);
    return json({ success: false, message: 'The security check failed. Please refresh the page and try again.' }, 403);
  }

  const payload = {
    firstName: clean(data.first_name),
    lastName: clean(data.last_name),
    email: clean(data.email),
    phone: clean(data.phone),
    profession: clean(data.profession),
    referredBy: clean(data.referred_by),
    emailOptIn: isOn(data.email_optin),
    smsOptIn: isOn(data.sms_optin),
    smsMarketingOptIn: isOn(data.sms_marketing_optin),
  };

  // --- Create or update the contact in GHL ---
  if (!env.GHL_PRIVATE_TOKEN) {
    console.error('GHL_PRIVATE_TOKEN is not set');
    return json({ success: false, code: 'setup-ghl', message: 'The form is not fully set up yet (code S2). Please email info@gainglobalnetworking.com.' }, 500);
  }

  const ghlHeaders = {
    Authorization: `Bearer ${env.GHL_PRIVATE_TOKEN}`,
    Version: GHL_VERSION,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  const customFields = [{ id: GHL_FIELD_PROFESSION, field_value: payload.profession }];
  if (payload.referredBy) customFields.push({ id: GHL_FIELD_INVITED_BY, field_value: payload.referredBy });

  let contactId;
  try {
    // Upsert matches an existing contact by email/phone. Tags are added in a
    // separate call below, because tags sent on upsert can replace the
    // contact's existing tags (e.g. a returning member's).
    const res = await fetch(`${GHL_API}/contacts/upsert`, {
      method: 'POST',
      headers: ghlHeaders,
      body: JSON.stringify({
        locationId: env.GHL_LOCATION_ID || DEFAULT_GHL_LOCATION_ID,
        firstName: payload.firstName,
        lastName: payload.lastName,
        email: payload.email,
        phone: toE164(payload.phone),
        source: 'Website guest registration',
        customFields,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`GHL upsert responded ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
    contactId = body?.contact?.id;
    if (!contactId) throw new Error('GHL upsert returned no contact id');
  } catch (err) {
    console.error('Creating the GHL contact failed', err);
    return json({ success: false, code: 'ghl-error', message: 'Something went wrong (code G1). Please try again, or email info@gainglobalnetworking.com.' }, 502);
  }

  const tags = [TAG_GUEST];
  if (payload.emailOptIn) tags.push(TAG_EMAIL_OPTIN);
  if (payload.smsOptIn) tags.push(TAG_SMS_OPTIN);
  if (payload.smsMarketingOptIn) tags.push(TAG_SMS_MARKETING_OPTIN);
  try {
    const res = await fetch(`${GHL_API}/contacts/${encodeURIComponent(contactId)}/tags`, {
      method: 'POST',
      headers: ghlHeaders,
      body: JSON.stringify({ tags }),
    });
    // The contact is already saved, so a tag hiccup is logged, not surfaced.
    if (!res.ok) console.error(`GHL add-tags responded ${res.status}`);
  } catch (err) {
    console.error('Adding GHL tags failed', err);
  }

  // --- Also register the guest in the Gain Global member app (optional) ---
  // Best effort: the visitor already got their confirmation path above, so a
  // hiccup here is logged, not surfaced.
  if (env.GGN_APP_WEBHOOK_URL) {
    const appHeaders = { 'Content-Type': 'application/json' };
    if (env.GGN_APP_FORM_SECRET) appHeaders['X-GGN-Form-Secret'] = env.GGN_APP_FORM_SECRET;
    try {
      const res = await fetch(env.GGN_APP_WEBHOOK_URL, {
        method: 'POST',
        headers: appHeaders,
        body: JSON.stringify(payload),
      });
      if (!res.ok) console.error(`GGN app responded ${res.status}`);
    } catch (err) {
      console.error('Forwarding to the GGN app failed', err);
    }
  }

  return json({ success: true });
}

export function onRequest() {
  return json({ success: false, message: 'Method not allowed.' }, 405);
}
