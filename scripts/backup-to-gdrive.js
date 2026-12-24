#!/usr/bin/env node
/**
 * Zero-dependency Supabase -> Google Drive Weekly Backup Script (KALP)
 * - Pulls all rows from `kalp_store` and paginates `kalp_bills` (no 1,000-row truncation!)
 * - Outputs the exact JSON format accepted by the app's "Import Data" button
 * - Uploads to Google Drive API v3 using OAuth2 Refresh Token (works on personal Gmail)
 *   or optional Service Account JSON (for Google Workspace Shared Drives).
 *
 * Required Env Vars:
 *   SUPABASE_URL
 *   SUPABASE_ANON_KEY
 *   GDRIVE_FOLDER_ID
 *   Plus EITHER:
 *     GDRIVE_CLIENT_ID + GDRIVE_CLIENT_SECRET + GDRIVE_REFRESH_TOKEN  (recommended for Gmail)
 *   OR:
 *     GDRIVE_SERVICE_ACCOUNT_JSON  (for Workspace Shared Drives)
 * Optional:
 *   BACKUP_KEEP_COUNT  (e.g. 12 to retain only the newest 12 backups for this prefix)
 */

const crypto = require('crypto');

const SCALAR_SUFFIXES = ['_theme', '_bill_counter', '_barcode_counter'];

function isScalarKey(key) {
  return SCALAR_SUFFIXES.some(s => key.endsWith(s));
}

function getISTDateString() {
  // Format YYYY-MM-DD in Asia/Kolkata (IST)
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const y = parts.find(p => p.type === 'year').value;
  const m = parts.find(p => p.type === 'month').value;
  const d = parts.find(p => p.type === 'day').value;
  return `${y}-${m}-${d}`;
}

async function fetchAllRows(baseUrl, apiKey, table, selectCols = '*', orderBy = '') {
  const PAGE_SIZE = 1000;
  let offset = 0;
  const all = [];

  while (true) {
    const orderParam = orderBy ? `&order=${encodeURIComponent(orderBy)}` : '';
    const url = `${baseUrl}/rest/v1/${table}?select=${encodeURIComponent(selectCols)}${orderParam}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${apiKey}`,
        Range: `${offset}-${offset + PAGE_SIZE - 1}`,
        Prefer: 'count=exact'
      }
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Supabase GET ${table} (offset ${offset}) failed: HTTP ${res.status} - ${body.slice(0, 300)}`);
    }

    const batch = await res.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }

  return all;
}

async function buildAppCompatibleBackup({ name, url, key, tablePrefix, storagePrefix }) {
  const baseUrl = String(url || '').replace(/\/+$/, '');
  const storeTable = `${tablePrefix}store`;
  const billsTable = `${tablePrefix}bills`;

  const storeRows = await fetchAllRows(baseUrl, key, storeTable, 'key,value', 'key.asc');
  const billRows = await fetchAllRows(baseUrl, key, billsTable, 'id,bill_number,raw_data', 'bill_number.asc');

  const backupObj = {};
  let storeBills = [];

  for (const row of storeRows) {
    if (!row || !row.key || row.value === undefined || row.value === null) continue;
    let val = row.value;
    if (typeof val === 'string') {
      try { val = JSON.parse(val); } catch { /* keep raw string */ }
    }

    if (row.key === `${storagePrefix}_bills` && Array.isArray(val)) {
      storeBills = val;
      continue;
    }

    if (isScalarKey(row.key)) {
      backupObj[row.key] = String(val);
    } else {
      backupObj[row.key] = JSON.stringify(val);
    }
  }

  // Merge bills from store + dedicated bills table so no bill is ever lost
  const billMap = new Map();
  for (const b of storeBills) {
    if (b && (b.id !== undefined || b.billNumber !== undefined)) {
      billMap.set(String(b.billNumber ?? b.id), b);
    }
  }
  for (const r of billRows) {
    const b = r && r.raw_data ? r.raw_data : null;
    if (b && (b.id !== undefined || b.billNumber !== undefined)) {
      billMap.set(String(b.billNumber ?? b.id), b);
    }
  }

  const mergedBills = Array.from(billMap.values()).sort(
    (a, b) => (Number(a.billNumber) || 0) - (Number(b.billNumber) || 0)
  );
  backupObj[`${storagePrefix}_bills`] = JSON.stringify(mergedBills);

  return {
    name,
    jsonString: JSON.stringify(backupObj, null, 2),
    stats: {
      keys: Object.keys(backupObj).length,
      bills: mergedBills.length,
      storeRows: storeRows.length,
      tableBillRows: billRows.length
    }
  };
}

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

async function getGoogleAccessToken() {
  const clientId = (process.env.GDRIVE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GDRIVE_CLIENT_SECRET || '').trim();
  const refreshToken = (process.env.GDRIVE_REFRESH_TOKEN || '').trim();
  const serviceAccountRaw = (process.env.GDRIVE_SERVICE_ACCOUNT_JSON || '').trim();

  // Preferred for personal Gmail / standard Google Drive
  if (clientId && clientSecret && refreshToken) {
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token'
      })
    });
    const data = await res.json();
    if (!res.ok || !data.access_token) {
      throw new Error(`Google OAuth token exchange failed: HTTP ${res.status} - ${JSON.stringify(data)}`);
    }
    return data.access_token;
  }

  // Fallback for Google Workspace Shared Drives via Service Account
  if (serviceAccountRaw) {
    const sa = JSON.parse(serviceAccountRaw);
    const now = Math.floor(Date.now() / 1000);
    const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64Url(JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/drive.file',
      aud: 'https://oauth2.googleapis.com/token',
      exp: now + 3600,
      iat: now
    }));
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${header}.${payload}`);
    const signature = signer.sign(sa.private_key, 'base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${header}.${payload}.${signature}`
      })
    });
    const data = await res.json();
    if (!res.ok || !data.access_token) {
      throw new Error(`Service account token exchange failed: HTTP ${res.status} - ${JSON.stringify(data)}`);
    }
    return data.access_token;
  }

  throw new Error(
    'Missing Google Drive credentials. Set GDRIVE_CLIENT_ID + GDRIVE_CLIENT_SECRET + GDRIVE_REFRESH_TOKEN (recommended for Gmail) or GDRIVE_SERVICE_ACCOUNT_JSON.'
  );
}

async function uploadToGoogleDrive(accessToken, folderId, fileName, jsonContent) {
  const boundary = '----backup_boundary_' + Date.now();
  const metadata = {
    name: fileName,
    parents: [folderId],
    mimeType: 'application/json'
  };

  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${jsonContent}\r\n` +
    `--${boundary}--`;

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,size,webViewLink',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`
      },
      body
    }
  );

  const data = await res.json();
  if (!res.ok) {
    throw new Error(`Google Drive upload failed: HTTP ${res.status} - ${JSON.stringify(data)}`);
  }
  return data;
}

async function pruneOldBackups(accessToken, folderId, filePrefix, keepCount) {
  if (!keepCount || keepCount <= 0) return;
  const q = encodeURIComponent(`'${folderId}' in parents and name contains '${filePrefix}_backup_' and trashed = false`);
  const listRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=createdTime%20desc&fields=files(id,name,createdTime)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!listRes.ok) {
    console.warn(`Warning: could not list files for retention cleanup (HTTP ${listRes.status})`);
    return;
  }
  const { files = [] } = await listRes.json();
  const toDelete = files.slice(keepCount);
  for (const f of toDelete) {
    const delRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(f.id)}?supportsAllDrives=true`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (delRes.ok) console.log(`[PRUNE] Deleted old backup: ${f.name}`);
  }
}

(async () => {
  const url = (process.env.SUPABASE_URL || '').trim();
  const key = (process.env.SUPABASE_ANON_KEY || '').trim();
  const folderId = (process.env.GDRIVE_FOLDER_ID || '').trim();
  const keepCount = parseInt(process.env.BACKUP_KEEP_COUNT || '0', 10) || 0;

  if (!url || !key || !folderId) {
    console.error('Missing required secrets: SUPABASE_URL, SUPABASE_ANON_KEY, GDRIVE_FOLDER_ID.');
    process.exit(1);
  }

  const dateStr = getISTDateString();
  const filePrefix = 'kalp';
  const fileName = `${filePrefix}_backup_${dateStr}.json`;

  console.log(`Building backup ${fileName} ...`);
  const backup = await buildAppCompatibleBackup({
    name: 'KALP',
    url,
    key,
    tablePrefix: 'kalp_',
    storagePrefix: 'kalp'
  });
  console.log(`Backup ready: ${backup.stats.bills} bills (${backup.stats.tableBillRows} in table), ${backup.stats.keys} keys, ${Buffer.byteLength(backup.jsonString)} bytes.`);

  const accessToken = await getGoogleAccessToken();
  const uploaded = await uploadToGoogleDrive(accessToken, folderId, fileName, backup.jsonString);
  console.log(`[OK] Uploaded to Google Drive: ${uploaded.name} (id: ${uploaded.id})`);

  if (keepCount > 0) {
    await pruneOldBackups(accessToken, folderId, filePrefix, keepCount);
  }
})().catch(err => {
  console.error('[FAIL]', err.message);
  process.exit(1);
});
