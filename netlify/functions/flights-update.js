// Netlify serverless function — Flights Dashboard cell editor
// Endpoint: POST /api/flights-update
// Body: { dealId: string, field: string, value: string | null }
//    or { dealIds: string[], field, value }  → same value on every deal (a whole program)
// Only the 7 whitelisted flight properties are writable. Caller must be signed
// in with access to the Flights dashboard (_shared/flights-access.mjs). Datetime fields
// accept either ISO 8601 strings (from datetime-local inputs) or epoch ms;
// everything else is sent through as a plain string.

import { requireFlightsUser } from './_shared/flights-access.mjs';

const HUBSPOT_API = 'https://api.hubapi.com';

// Whitelist: only these HubSpot deal properties can be patched by this endpoint.
// `type` tells the handler how to coerce / validate the incoming value.
const ALLOWED_FIELDS = {
  insurance_policy:               { type: 'text' },
  arrival_flight_number:          { type: 'text' },
  arrival_flight_time:            { type: 'datetime' },
  internal_flight_number:         { type: 'text' },
  internal_flight_departure_time: { type: 'datetime' },
  departure_flight_number:        { type: 'text' },
  departure_time:                 { type: 'datetime' },
  // Program arrival details (set per program from the Flights page, or per
  // student). Plain text; shown to the student in the portal.
  // Arrival window times are LOCAL TIME AT THE AIRPORT: stored as that
  // wall-clock time with a Z ("walltime") and always read back in UTC.
  program_arrival_window_start:   { type: 'walltime' },
  program_arrival_window_end:     { type: 'walltime' },
  program_arrival_airport:        { type: 'text', max: 120 },
  program_departure_date:         { type: 'date' },
  program_departure_airport:      { type: 'text', max: 120 },
};
const MAX_BULK = 300;

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
  });
}

// Coerce an incoming value to what HubSpot expects.
// HubSpot datetime properties accept ISO 8601 strings or epoch ms; we send ISO.
// Empty / null / undefined means "clear the field" → HubSpot wants an empty string.
export function coerceValue(field, raw) {
  if (raw === null || raw === undefined || raw === '') return '';
  const cfg = ALLOWED_FIELDS[field];

  if (cfg.type === 'walltime') {
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::00(?:\.000)?Z?)?$/.exec(String(raw));
    if (!m) throw new Error(`Invalid time for ${field}: ${raw}`);
    const iso = `${m[1]}T${m[2]}:${m[3]}:00.000Z`;
    if (isNaN(new Date(iso).getTime())) throw new Error(`Invalid time for ${field}: ${raw}`);
    return iso;
  }

  if (cfg.type === 'date') {
    // HubSpot date properties take midnight UTC as epoch ms.
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(raw));
    const ms = m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
    if (isNaN(ms) || new Date(ms).getUTCDate() !== +m[3]) throw new Error(`Invalid date for ${field}: ${raw}`);
    return String(ms);
  }

  if (cfg.type === 'datetime') {
    // Accept epoch ms (number or numeric string) or anything Date() can parse
    // (datetime-local: "2026-05-20T15:30"; ISO: "2026-05-20T15:30:00Z").
    let d;
    if (typeof raw === 'number' || /^\d+$/.test(String(raw))) {
      d = new Date(Number(raw));
    } else {
      d = new Date(String(raw));
    }
    if (isNaN(d.getTime())) {
      throw new Error(`Invalid datetime for ${field}: ${raw}`);
    }
    return d.toISOString();
  }

  const text = String(raw).trim();
  if (cfg.max && text.length > cfg.max) throw new Error(`${field} is too long (max ${cfg.max} characters)`);
  return text;
}

// Several deals at once (a whole program): HubSpot batch update, 100 per call.
async function batchUpdate(token, dealIds, properties) {
  for (let i = 0; i < dealIds.length; i += 100) {
    const part = dealIds.slice(i, i + 100);
    const resp = await fetch(`${HUBSPOT_API}/crm/v3/objects/deals/batch/update`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputs: part.map((id) => ({ id, properties })) })
    });
    if (!resp.ok) {
      const errBody = await resp.text();
      console.error(`HubSpot batch update failed: ${resp.status} ${errBody}`);
      return json(resp.status, { error: `HubSpot error (${resp.status})`, detail: errBody, updatedBefore: i });
    }
  }
  return json(200, { ok: true, properties, count: dealIds.length });
}

export default async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization'
      }
    });
  }
  if (req.method !== 'POST') return json(405, { error: 'POST only' });

  // /api/* bypasses the page's login gate, so check the caller here: signed in
  // and allowed on the Flights dashboard. (This endpoint used to be open.)
  const user = await requireFlightsUser(req, 'flights-update');
  if (user instanceof Response) return user;

  const token = process.env.HUBSPOT_TOKEN;
  if (!token) return json(500, { error: 'HUBSPOT_TOKEN not set' });

  let body;
  try { body = await req.json(); }
  catch { return json(400, { error: 'Invalid JSON body' }); }

  const { dealId, field } = body;
  const dealIds = Array.isArray(body.dealIds) ? [...new Set(body.dealIds.map(String))] : null;
  if (dealIds) {
    if (!dealIds.length || dealIds.length > MAX_BULK || !dealIds.every((id) => /^\d+$/.test(id))) {
      return json(400, { error: `dealIds must be 1–${MAX_BULK} deal ids` });
    }
  } else if (!dealId || typeof dealId !== 'string') return json(400, { error: 'dealId required' });
  // Either one field ({ field, value }) or several at once ({ properties }).
  const incoming = body.properties && typeof body.properties === 'object' ? body.properties : { [field]: body.value };
  const names = Object.keys(incoming);
  if (!names.length) return json(400, { error: 'Nothing to update' });
  const properties = {};
  for (const name of names) {
    if (!ALLOWED_FIELDS[name]) return json(400, { error: `Field "${name}" is not editable from the Flights dashboard` });
    try { properties[name] = coerceValue(name, incoming[name]); }
    catch (err) { return json(400, { error: err.message }); }
  }
  if (properties.program_arrival_window_start && properties.program_arrival_window_end &&
      properties.program_arrival_window_end <= properties.program_arrival_window_start) {
    return json(400, { error: 'The arrival window has to end after it starts' });
  }

  if (dealIds) {
    try { return await batchUpdate(token, dealIds, properties); }
    catch (err) { console.error(`flights-update batch error: ${err.message}`); return json(500, { error: err.message }); }
  }

  try {
    const resp = await fetch(
      `${HUBSPOT_API}/crm/v3/objects/deals/${encodeURIComponent(dealId)}`,
      {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ properties })
      }
    );

    if (!resp.ok) {
      const errBody = await resp.text();
      console.error(`HubSpot PATCH ${dealId} (${names.join(', ')}) failed: ${resp.status} ${errBody}`);
      return json(resp.status, { error: `HubSpot error (${resp.status})`, detail: errBody });
    }

    const updated = await resp.json();
    return json(200, {
      ok: true,
      dealId,
      properties,
      // Kept for older callers that sent one { field, value }.
      field: names.length === 1 ? names[0] : undefined,
      value: names.length === 1 ? properties[names[0]] : undefined,
      updatedAt: (updated.properties && updated.properties.hs_lastmodifieddate) || new Date().toISOString()
    });
  } catch (err) {
    console.error(`flights-update error: ${err.message}`);
    return json(500, { error: err.message });
  }
};

export const config = { path: '/api/flights-update' };
