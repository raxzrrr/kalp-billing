#!/usr/bin/env node
/**
 * Supabase -> Google Drive Weekly Full Backup Script (KALP)
 * Automatically uploads all 3 Dashboard exports into a dated subfolder (YYYY-MM-DD)
 * inside your Google Drive backup folder every Sunday at 11:59 PM IST:
 *   1. kalp_backup_YYYY-MM-DD.json          (Export Data — full app-restorable backup)
 *   2. All_Bills_Report_YYYY-MM-DD.csv      (Export Bills CSV — all bills)
 *   3. <Month>_<Year>_Bills_Report.xlsx     (GST Report .xlsx — with Payment Mode & summary)
 *      (On days 1-7 of a month, also generates the previous month's final closed GST report!)
 *
 * Uses built-in Node.js fetch/crypto + `exceljs` (installed in CI via `npm install --no-save exceljs@4.4.0`).
 */

const crypto = require('crypto');

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];
const SCALAR_SUFFIXES = ['_theme', '_bill_counter', '_barcode_counter'];

function isScalarKey(key) {
  return SCALAR_SUFFIXES.some(s => key.endsWith(s));
}

function getISTDateParts() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const year = parseInt(parts.find(p => p.type === 'year').value, 10);
  const month = parseInt(parts.find(p => p.type === 'month').value, 10); // 1-12
  const day = parseInt(parts.find(p => p.type === 'day').value, 10);
  const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { year, monthIdx: month - 1, day, dateStr };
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

async function buildAppCompatibleBackup({ url, key, tablePrefix, storagePrefix }) {
  const baseUrl = String(url || '').replace(/\/+$/, '');
  const storeTable = `${tablePrefix}store`;
  const billsTable = `${tablePrefix}bills`;

  const storeRows = await fetchAllRows(baseUrl, key, storeTable, 'key,value', 'key.asc');
  const billRows = await fetchAllRows(baseUrl, key, billsTable, 'id,bill_number,raw_data', 'bill_number.asc');

  const backupObj = {};
  let storeBills = [];
  let shopDetails = {};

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
    if (row.key === `${storagePrefix}_shop_details` && val && typeof val === 'object') {
      shopDetails = val;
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
    jsonString: JSON.stringify(backupObj, null, 2),
    bills: mergedBills,
    shopDetails,
    stats: {
      keys: Object.keys(backupObj).length,
      bills: mergedBills.length,
      tableBillRows: billRows.length
    }
  };
}

// Mirrors `exportBillsCSV()` in app.js
function buildBillsCSV(bills) {
  const headers = ['Bill Number', 'Date', 'Customer Name', 'Items', 'Total (Rs)'];
  const rows = [];
  let totalRevenue = 0;

  bills.forEach(bill => {
    const total = parseFloat(bill.grandTotal) || 0;
    totalRevenue += total;
    const itemNames = (bill.items || []).map(i => i.itemName).join('; ').replace(/"/g, '""');
    const row = [
      bill.billNumber,
      bill.date || '',
      (bill.customerName || 'Walk-in').replace(/"/g, '""'),
      itemNames,
      total
    ];
    rows.push('"' + row.join('","') + '"');
  });

  rows.push('');
  rows.push(`"Grand Total","","","","${totalRevenue}"`);
  return headers.join(',') + '\n' + rows.join('\n');
}

// Mirrors `generateGSTReport()` in app.js (including Payment Mode column + breakdown summary)
async function buildGSTReportBuffer(ExcelJS, bills, shop, monthIdx, year) {
  const monthName = MONTH_NAMES[monthIdx];
  const monthBills = bills.filter(b => {
    if (!b.date) return false;
    const d = new Date(b.date);
    return d.getMonth() === monthIdx && d.getFullYear() === year;
  });

  if (monthBills.length === 0) return null;

  monthBills.sort((a, b) => (Number(a.billNumber) || 0) - (Number(b.billNumber) || 0));

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'KALP Billing App';
  workbook.created = new Date();

  const ws = workbook.addWorksheet(`${monthName} ${year} Bills`);
  ws.columns = [
    { width: 15 }, // A: Bill Number
    { width: 13 }, // B: Date
    { width: 26 }, // C: Customer Name
    { width: 18 }, // D: Payment Mode
    { width: 20 }, // E: Taxable Value
    { width: 14 }, // F: CGST
    { width: 14 }, // G: SGST
    { width: 16 }  // H: Total Amount
  ];

  const NAVY = 'FF1F4E78';
  const ROYAL_BLUE = 'FF2F5597';
  const GRAY_TEXT = 'FF595959';
  const WHITE = 'FFFFFFFF';
  const LIGHT_GRAY = 'FFEAEAEA';
  const segoeUI = { name: 'Segoe UI', family: 2 };

  const shopName = shop.name || 'KALP';
  const shopAddress = shop.address || 'SHOP NUMBER 14, PRIDE ICON, GOKUL ROAD, HUBLI - 580030';
  const shopContact = `Phone: ${shop.phone || '8660213687'} | Email: ${shop.email || 'Kalphubli@gmail.com'} | GSTIN: ${shop.gstin || '29ABEFK9732A1ZB'}`;

  ws.getRow(1).getCell(1).value = shopName;
  ws.getRow(1).getCell(1).font = { ...segoeUI, size: 18, bold: true, color: { argb: NAVY } };

  ws.getRow(2).getCell(1).value = shopAddress;
  ws.getRow(2).getCell(1).font = { ...segoeUI, size: 9, color: { argb: GRAY_TEXT } };

  ws.getRow(3).getCell(1).value = shopContact;
  ws.getRow(3).getCell(1).font = { ...segoeUI, size: 9, color: { argb: GRAY_TEXT } };

  ws.mergeCells('A5:H5');
  const titleCell = ws.getCell('A5');
  titleCell.value = `BILLING & SALES REPORT - ${monthName.toUpperCase()} ${year}`;
  titleCell.font = { ...segoeUI, size: 12, bold: true, color: { argb: WHITE } };
  titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ROYAL_BLUE } };
  titleCell.alignment = { horizontal: 'center', vertical: 'middle' };

  const headers = ['Bill Number', 'Date', 'Customer Name', 'Payment Mode', 'Taxable Value (Rs)', 'CGST (2.5%)', 'SGST (2.5%)', 'Total Amount (Rs)'];
  const headerRow = ws.getRow(7);
  headers.forEach((h, i) => {
    const cell = headerRow.getCell(i + 1);
    cell.value = h;
    cell.font = { ...segoeUI, size: 11, bold: true, color: { argb: WHITE } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = { top: { style: 'thin' }, bottom: { style: 'thin' }, left: { style: 'thin' }, right: { style: 'thin' } };
  });

  const formatPaymentMode = (b) => {
    const method = (b.paymentMethod || '').trim();
    if (!method || method.toLowerCase() === 'cash') return 'Cash';
    const lower = method.toLowerCase();
    if (lower === 'phonepe' || lower === 'upi' || lower.includes('phonepe') || lower.includes('upi')) return 'UPI';
    if (lower === 'card') return 'Card';
    if (lower === 'split') {
      const cash = parseFloat(b.splitCash) || 0;
      const upi = parseFloat(b.splitPhonepe) || 0;
      return (cash > 0 && upi > 0) ? `Split (Cash ₹${cash.toFixed(0)} + UPI ₹${upi.toFixed(0)})` : 'Split (Cash + UPI)';
    }
    return method;
  };

  let cashTotal = 0, upiTotal = 0, cardTotal = 0, otherTotal = 0;
  let cashCount = 0, upiCount = 0, cardCount = 0, otherCount = 0;

  const dataStartRow = 8;
  monthBills.forEach((bill, idx) => {
    const row = ws.getRow(dataStartRow + idx);
    const grandTotal = parseFloat(bill.grandTotal) || 0;
    const payMode = formatPaymentMode(bill);

    const rawLower = (bill.paymentMethod || 'cash').toLowerCase();
    if (rawLower === 'split') {
      const sCash = parseFloat(bill.splitCash) || 0;
      const sUpi = parseFloat(bill.splitPhonepe) || 0;
      cashTotal += sCash;
      upiTotal += sUpi;
      if (sCash > 0) cashCount++;
      if (sUpi > 0) upiCount++;
    } else if (rawLower === 'cash' || !bill.paymentMethod) {
      cashTotal += grandTotal;
      cashCount++;
    } else if (rawLower === 'phonepe' || rawLower === 'upi' || rawLower.includes('phonepe') || rawLower.includes('upi')) {
      upiTotal += grandTotal;
      upiCount++;
    } else if (rawLower === 'card') {
      cardTotal += grandTotal;
      cardCount++;
    } else {
      otherTotal += grandTotal;
      otherCount++;
    }

    let taxableValue, cgstVal, sgstVal;
    if (bill.subtotal && bill.cgst && bill.sgst) {
      taxableValue = parseFloat(bill.subtotal);
      cgstVal = parseFloat(bill.cgst);
      sgstVal = parseFloat(bill.sgst);
    } else {
      taxableValue = grandTotal / 1.05;
      cgstVal = taxableValue * 0.025;
      sgstVal = taxableValue * 0.025;
    }

    const vals = [
      { v: bill.billNumber, align: 'center' },
      { v: bill.date || '', align: 'center' },
      { v: bill.customerName || 'Walk-in Customer', align: 'left' },
      { v: payMode, align: 'center' },
      { v: taxableValue, align: 'right', fmt: '#,##0.00' },
      { v: cgstVal, align: 'right', fmt: '#,##0.00' },
      { v: sgstVal, align: 'right', fmt: '#,##0.00' },
      { v: grandTotal, align: 'right', fmt: '#,##0.00' }
    ];
    vals.forEach((item, colIdx) => {
      const c = row.getCell(colIdx + 1);
      c.value = item.v;
      c.font = { ...segoeUI, size: 10 };
      if (item.fmt) c.numFmt = item.fmt;
      c.alignment = { horizontal: item.align };
      c.border = { left: { style: 'thin' }, right: { style: 'thin' }, bottom: { style: 'thin' } };
    });
  });

  const totalRowNum = dataStartRow + monthBills.length;
  const lastDataRow = totalRowNum - 1;

  ws.mergeCells(`A${totalRowNum}:D${totalRowNum}`);
  const totalLabelCell = ws.getCell(`A${totalRowNum}`);
  totalLabelCell.value = 'GRAND TOTAL';
  totalLabelCell.font = { ...segoeUI, size: 11, bold: true };
  totalLabelCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: LIGHT_GRAY } };
  totalLabelCell.alignment = { horizontal: 'right', vertical: 'middle' };
  totalLabelCell.border = { top: { style: 'thin' }, bottom: { style: 'double' }, left: { style: 'thin' }, right: { style: 'thin' } };

  ['E', 'F', 'G', 'H'].forEach(col => {
    const cell = ws.getCell(`${col}${totalRowNum}`);
    cell.value = { formula: `SUM(${col}${dataStartRow}:${col}${lastDataRow})` };
    cell.font = { ...segoeUI, size: 11, bold: true };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: LIGHT_GRAY } };
    cell.numFmt = '#,##0.00';
    cell.alignment = { horizontal: 'right' };
    cell.border = { top: { style: 'thin' }, bottom: { style: 'double' }, left: { style: 'thin' }, right: { style: 'thin' } };
  });

  // Payment Mode Breakdown Summary
  const sumStartRow = totalRowNum + 3;
  ws.mergeCells(`C${sumStartRow}:E${sumStartRow}`);
  const sumHeader = ws.getCell(`C${sumStartRow}`);
  sumHeader.value = 'PAYMENT MODE BREAKDOWN';
  sumHeader.font = { ...segoeUI, size: 11, bold: true, color: { argb: WHITE } };
  sumHeader.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ROYAL_BLUE } };
  sumHeader.alignment = { horizontal: 'center', vertical: 'middle' };

  const subHeaderRow = ws.getRow(sumStartRow + 1);
  [
    { col: 3, label: 'Payment Mode', align: 'left' },
    { col: 4, label: 'Bills / Parts', align: 'center' },
    { col: 5, label: 'Amount (Rs)', align: 'right' }
  ].forEach(sh => {
    const cell = subHeaderRow.getCell(sh.col);
    cell.value = sh.label;
    cell.font = { ...segoeUI, size: 10, bold: true, color: { argb: WHITE } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } };
    cell.alignment = { horizontal: sh.align, vertical: 'middle' };
    cell.border = { top: { style: 'thin' }, bottom: { style: 'thin' }, left: { style: 'thin' }, right: { style: 'thin' } };
  });

  const summaryItems = [
    { label: 'Cash', count: cashCount, amt: cashTotal },
    { label: 'UPI (PhonePe / QR)', count: upiCount, amt: upiTotal },
    { label: 'Card', count: cardCount, amt: cardTotal }
  ];
  if (otherTotal > 0) summaryItems.push({ label: 'Other', count: otherCount, amt: otherTotal });

  summaryItems.forEach((item, sIdx) => {
    const sRow = ws.getRow(sumStartRow + 2 + sIdx);
    const cellMode = sRow.getCell(3);
    cellMode.value = item.label;
    cellMode.font = { ...segoeUI, size: 10 };
    cellMode.alignment = { horizontal: 'left' };

    const cellCount = sRow.getCell(4);
    cellCount.value = item.count;
    cellCount.font = { ...segoeUI, size: 10 };
    cellCount.alignment = { horizontal: 'center' };

    const cellAmt = sRow.getCell(5);
    cellAmt.value = item.amt;
    cellAmt.font = { ...segoeUI, size: 10, bold: true };
    cellAmt.numFmt = '#,##0.00';
    cellAmt.alignment = { horizontal: 'right' };

    [cellMode, cellCount, cellAmt].forEach(c => {
      c.border = { top: { style: 'thin' }, bottom: { style: 'thin' }, left: { style: 'thin' }, right: { style: 'thin' } };
    });
  });

  const sTotalRow = ws.getRow(sumStartRow + 2 + summaryItems.length);
  const stLabel = sTotalRow.getCell(3);
  stLabel.value = 'Total Collected';
  stLabel.font = { ...segoeUI, size: 10, bold: true };
  stLabel.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: LIGHT_GRAY } };
  stLabel.alignment = { horizontal: 'right' };

  const stCount = sTotalRow.getCell(4);
  stCount.value = monthBills.length;
  stCount.font = { ...segoeUI, size: 10, bold: true };
  stCount.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: LIGHT_GRAY } };
  stCount.alignment = { horizontal: 'center' };

  const stAmt = sTotalRow.getCell(5);
  stAmt.value = { formula: `SUM(E${sumStartRow + 2}:E${sumStartRow + 1 + summaryItems.length})` };
  stAmt.font = { ...segoeUI, size: 10, bold: true };
  stAmt.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: LIGHT_GRAY } };
  stAmt.numFmt = '#,##0.00';
  stAmt.alignment = { horizontal: 'right' };

  [stLabel, stCount, stAmt].forEach(c => {
    c.border = { top: { style: 'thin' }, bottom: { style: 'double' }, left: { style: 'thin' }, right: { style: 'thin' } };
  });

  const buffer = await workbook.xlsx.writeBuffer();
  return {
    fileName: `${monthName}_${year}_Bills_Report.xlsx`,
    buffer: Buffer.from(buffer),
    count: monthBills.length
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

  throw new Error('Missing Google Drive credentials.');
}

async function getOrCreateSubfolder(accessToken, parentFolderId, folderName) {
  const safeName = folderName.replace(/'/g, "\\'");
  const q = encodeURIComponent(
    `'${parentFolderId}' in parents and name = '${safeName}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
  );
  const findRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (findRes.ok) {
    const { files = [] } = await findRes.json();
    if (files.length > 0) return files[0].id;
  }

  const createRes = await fetch(
    'https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id,name',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        name: folderName,
        mimeType: 'application/vnd.google-apps.folder',
        parents: [parentFolderId]
      })
    }
  );
  const created = await createRes.json();
  if (!createRes.ok || !created.id) {
    throw new Error(`Failed to create Drive folder "${folderName}": HTTP ${createRes.status} - ${JSON.stringify(created)}`);
  }
  return created.id;
}

async function uploadBufferToGoogleDrive(accessToken, folderId, fileName, mimeType, buffer) {
  const boundary = '----backup_boundary_' + Date.now() + '_' + Math.random().toString(16).slice(2);
  const metadata = { name: fileName, parents: [folderId], mimeType };

  const headerPart = Buffer.from(
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${mimeType}\r\n\r\n`,
    'utf8'
  );
  const footerPart = Buffer.from(`\r\n--${boundary}--`, 'utf8');
  const body = Buffer.concat([headerPart, buffer, footerPart]);

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,size',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
        'Content-Length': String(body.length)
      },
      body
    }
  );

  const data = await res.json();
  if (!res.ok) {
    throw new Error(`Google Drive upload "${fileName}" failed: HTTP ${res.status} - ${JSON.stringify(data)}`);
  }
  return data;
}

(async () => {
  const url = (process.env.SUPABASE_URL || '').trim();
  const key = (process.env.SUPABASE_ANON_KEY || '').trim();
  const rootFolderId = (process.env.GDRIVE_FOLDER_ID || '').trim();

  if (!url || !key || !rootFolderId) {
    console.error('Missing required secrets: SUPABASE_URL, SUPABASE_ANON_KEY, GDRIVE_FOLDER_ID.');
    process.exit(1);
  }

  let ExcelJS = null;
  try {
    ExcelJS = require('exceljs');
  } catch {
    console.warn('Warning: exceljs not installed — skipping .xlsx GST Report generation.');
  }

  const { year, monthIdx, day, dateStr } = getISTDateParts();
  console.log(`Building weekly backup bundle for ${dateStr} (IST) ...`);

  const data = await buildAppCompatibleBackup({
    url,
    key,
    tablePrefix: 'kalp_',
    storagePrefix: 'kalp'
  });
  console.log(`Fetched ${data.stats.bills} bills (${data.stats.tableBillRows} in table), ${data.stats.keys} keys.`);

  const accessToken = await getGoogleAccessToken();
  const runFolderId = await getOrCreateSubfolder(accessToken, rootFolderId, dateStr);
  console.log(`Target Drive subfolder: ${dateStr} (id: ${runFolderId})`);

  // 1) Export Data (.json)
  const jsonName = `kalp_backup_${dateStr}.json`;
  const upJson = await uploadBufferToGoogleDrive(
    accessToken,
    runFolderId,
    jsonName,
    'application/json',
    Buffer.from(data.jsonString, 'utf8')
  );
  console.log(`[OK] 1/3 JSON backup: ${upJson.name} (${upJson.size} bytes)`);

  // 2) Export Bills (.csv)
  const csvName = `All_Bills_Report_${dateStr}.csv`;
  const csvBuffer = Buffer.from(buildBillsCSV(data.bills), 'utf8');
  const upCsv = await uploadBufferToGoogleDrive(
    accessToken,
    runFolderId,
    csvName,
    'text/csv',
    csvBuffer
  );
  console.log(`[OK] 2/3 Bills CSV: ${upCsv.name} (${upCsv.size} bytes)`);

  // 3) GST Report (.xlsx) — current month (+ previous month on days 1-7 so month-end is always closed)
  if (ExcelJS) {
    const monthsToExport = [{ monthIdx, year }];
    if (day <= 7) {
      const prevMonth = monthIdx === 0 ? 11 : monthIdx - 1;
      const prevYear = monthIdx === 0 ? year - 1 : year;
      monthsToExport.push({ monthIdx: prevMonth, year: prevYear });
    }

    for (const target of monthsToExport) {
      const report = await buildGSTReportBuffer(ExcelJS, data.bills, data.shopDetails, target.monthIdx, target.year);
      if (!report) {
        console.log(`[SKIP] No bills for ${MONTH_NAMES[target.monthIdx]} ${target.year} GST report.`);
        continue;
      }
      const upXlsx = await uploadBufferToGoogleDrive(
        accessToken,
        runFolderId,
        report.fileName,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        report.buffer
      );
      console.log(`[OK] 3/3 GST Report (.xlsx): ${upXlsx.name} (${report.count} bills, ${upXlsx.size} bytes)`);
    }
  }

  console.log(`Weekly backup bundle complete for ${dateStr}!`);
})().catch(err => {
  console.error('[FAIL]', err.message);
  process.exit(1);
});
